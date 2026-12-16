import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import {
  CRUCIBLE_POLICY_HASH,
  buildStaticCrucibleWorkflowDefinition,
  executeItemThroughOmegaCrew,
  type ItemWorkflowPayload,
} from "../src/crucible/crew.js";
import { CrucibleLedger, computeItemId } from "../src/crucible/ledger.js";
import {
  evaluateSonarPromotionGate,
  fetchSonarIssues,
  readSonarConfigFromEnv,
  type SonarConfig,
} from "../src/crucible/sonar.js";

interface MockHandlerResult {
  readonly statusCode?: number;
  readonly body: unknown;
}

type RouteHandler = (
  pathname: string,
  searchParams: URLSearchParams,
  authHeader: string | undefined
) => MockHandlerResult;

async function withLoopbackSonarServer<T>(
  handler: RouteHandler,
  fn: (baseUrl: string, requests: Array<{ path: string; auth: string | undefined }>) => Promise<T>
): Promise<T> {
  const requests: Array<{ path: string; auth: string | undefined }> = [];
  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const auth = req.headers.authorization;
    requests.push({ path: `${parsed.pathname}${parsed.search}`, auth });
    const out = handler(parsed.pathname, parsed.searchParams, auth);
    res.writeHead(out.statusCode ?? 200, { "Content-Type": "application/json" });
    res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function makeConfig(hostUrl: string, overrides?: Partial<SonarConfig>): SonarConfig {
  return {
    hostUrl,
    projectKey: "nightshift-crucible-demo",
    token: "local-mock-token-123",
    branch: "main",
    timeoutMs: 5_000,
    ...overrides,
  };
}

function makeHealthyHandler(headSha: string, analysisId = "AX-analysis-001"): RouteHandler {
  return (pathname) => {
    if (pathname === "/api/qualitygates/project_status") {
      return {
        body: {
          projectStatus: {
            status: "OK",
            ignoredConditions: false,
            conditions: [
              { status: "OK", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "88.5" },
              { status: "OK", metricKey: "new_duplicated_lines_density", comparator: "GT", errorThreshold: "3", actualValue: "0.4" },
              { status: "OK", metricKey: "new_security_hotspots_reviewed", comparator: "LT", errorThreshold: "100", actualValue: "100" },
            ],
          },
        },
      };
    }
    if (pathname === "/api/project_analyses/search") {
      return {
        body: {
          analyses: [
            { key: analysisId, date: "2026-12-17T06:00:00+0000", revision: headSha },
          ],
        },
      };
    }
    if (pathname === "/api/issues/search") {
      return { body: { total: 0, issues: [] } };
    }
    if (pathname === "/api/hotspots/search") {
      return { body: { paging: { total: 0 }, hotspots: [] } };
    }
    if (pathname === "/api/measures/component") {
      return {
        body: {
          component: {
            measures: [
              { metric: "new_coverage", period: { value: "88.5" } },
              { metric: "new_duplicated_lines_density", period: { value: "0.4" } },
              { metric: "new_bugs", period: { value: "0" } },
              { metric: "new_vulnerabilities", period: { value: "0" } },
              { metric: "new_maintainability_rating", period: { value: "1" } },
              { metric: "new_lines", period: { value: "42" } },
            ],
          },
        },
      };
    }
    return { statusCode: 404, body: { error: "not found" } };
  };
}

test("Sonar 1/8: valid OK gate with matching projectKey+baseSha+headSha+analysisId+utc promotes cleanly", async () => {
  const baseSha = "aaa1111111111111111111111111111111111111";
  const headSha = "bbb2222222222222222222222222222222222222";
  await withLoopbackSonarServer(makeHealthyHandler(headSha, "AX-valid-77"), async (baseUrl, requests) => {
    const res = await evaluateSonarPromotionGate({
      config: makeConfig(baseUrl),
      baseSha,
      expectedHeadSha: headSha,
      currentBaseSha: baseSha,
      nowUtc: "2026-12-17T06:15:00.000Z",
    });

    assert.equal(res.promoted, true);
    assert.equal(res.status, "OK");
    assert.equal(res.reasons.length, 0);
    assert.equal(res.binding.projectKey, "nightshift-crucible-demo");
    assert.equal(res.binding.baseSha, baseSha);
    assert.equal(res.binding.headSha, headSha);
    assert.equal(res.binding.analyzedSha, headSha);
    assert.equal(res.binding.analysisId, "AX-valid-77");
    assert.equal(res.binding.gateStatus, "OK");
    assert.equal(res.binding.utc, "2026-12-17T06:15:00.000Z");
    assert.equal(res.unreviewedHotspots, 0);
    assert.equal(res.measures.newCoverage, 88.5);
    assert.ok(requests.length >= 5);
    assert.ok(requests.every((r) => r.auth === "Bearer local-mock-token-123"));
  });
});

test("Sonar 2/8: Quality Gate ERROR blocks promotion with exact failing condition", async () => {
  const sha = "ccc3333333333333333333333333333333333333";
  const healthy = makeHealthyHandler(sha);
  await withLoopbackSonarServer((pathname, params, auth) => {
    if (pathname === "/api/qualitygates/project_status") {
      return {
        body: {
          projectStatus: {
            status: "ERROR",
            ignoredConditions: false,
            conditions: [
              { status: "ERROR", metricKey: "new_bugs", comparator: "GT", errorThreshold: "0", actualValue: "2" },
            ],
          },
        },
      };
    }
    return healthy(pathname, params, auth);
  }, async (baseUrl) => {
    const res = await evaluateSonarPromotionGate({
      config: makeConfig(baseUrl),
      baseSha: sha,
      expectedHeadSha: sha,
    });
    assert.equal(res.promoted, false);
    assert.equal(res.status, "BLOCKED");
    assert.equal(res.binding.gateStatus, "ERROR");
    assert.ok(res.reasons.some((r) => r.includes("ERROR")));
    assert.ok(res.reasons.some((r) => r.includes("new_bugs")));
  });
});

test("Sonar 3/8: Quality Gate NONE and NOT_COMPUTED both block promotion fail-closed", async () => {
  const sha = "ddd4444444444444444444444444444444444444";
  const healthy = makeHealthyHandler(sha);

  for (const rawStatus of ["NONE", "NOT_COMPUTED"] as const) {
    await withLoopbackSonarServer((pathname, params, auth) => {
      if (pathname === "/api/qualitygates/project_status") {
        return {
          body: {
            projectStatus: { status: rawStatus, ignoredConditions: true, conditions: [] },
          },
        };
      }
      return healthy(pathname, params, auth);
    }, async (baseUrl) => {
      const res = await evaluateSonarPromotionGate({
        config: makeConfig(baseUrl),
        baseSha: sha,
        expectedHeadSha: sha,
      });
      assert.equal(res.promoted, false);
      assert.equal(res.status, "BLOCKED");
      assert.equal(res.binding.gateStatus, rawStatus);
      assert.ok(res.reasons.some((r) => r.includes(rawStatus)));
    });
  }
});

test("Sonar 4/8: stale analysis SHA (old main green) is blocked", async () => {
  const baseSha = "eee5555555555555555555555555555555555555";
  const expectedHead = "fff6666666666666666666666666666666666666";
  const staleMainSha = "0001111111111111111111111111111111111111";

  await withLoopbackSonarServer(makeHealthyHandler(staleMainSha, "AX-stale-main"), async (baseUrl) => {
    const res = await evaluateSonarPromotionGate({
      config: makeConfig(baseUrl),
      baseSha,
      expectedHeadSha: expectedHead,
    });
    assert.equal(res.promoted, false);
    assert.equal(res.status, "BLOCKED");
    assert.equal(res.binding.analyzedSha, staleMainSha);
    assert.equal(res.binding.headSha, expectedHead);
    assert.ok(res.reasons.some((r) => /Stale analysis SHA/i.test(r)));
  });
});

test("Sonar 5/8: unreviewed security hotspots (TO_REVIEW) block promotion even when gate reports OK", async () => {
  const sha = "1117777777777777777777777777777777777777";
  const healthy = makeHealthyHandler(sha);
  await withLoopbackSonarServer((pathname, params, auth) => {
    if (pathname === "/api/hotspots/search") {
      return {
        body: {
          paging: { total: 2 },
          hotspots: [
            {
              key: "AY-hs-1",
              ruleKey: "typescript:S2092",
              component: "nightshift-crucible-demo:src/crucible/runner.ts",
              line: 52,
              message: "Review child process invocation",
              status: "TO_REVIEW",
              vulnerabilityProbability: "MEDIUM",
            },
            {
              key: "AY-hs-2",
              ruleKey: "typescript:S4036",
              component: "nightshift-crucible-demo:src/crucible/crew.ts",
              line: 194,
              message: "Review PATH command resolution",
              status: "TO_REVIEW",
              vulnerabilityProbability: "LOW",
            },
          ],
        },
      };
    }
    return healthy(pathname, params, auth);
  }, async (baseUrl) => {
    const res = await evaluateSonarPromotionGate({
      config: makeConfig(baseUrl),
      baseSha: sha,
      expectedHeadSha: sha,
    });
    assert.equal(res.promoted, false);
    assert.equal(res.status, "BLOCKED");
    assert.equal(res.unreviewedHotspots, 2);
    assert.equal(res.hotspots.length, 2);
    assert.ok(res.reasons.some((r) => /unreviewed security hotspot/i.test(r)));
  });
});

test("Sonar 6/8: pullRequest binding resolves PR commit SHA and blocks on base SHA drift", async () => {
  const baseSha = "2228888888888888888888888888888888888888";
  const prHeadSha = "3339999999999999999999999999999999999999";
  const healthy = makeHealthyHandler(prHeadSha);

  await withLoopbackSonarServer((pathname, params, auth) => {
    if (pathname === "/api/project_analyses/search") {
      return { body: { analyses: [] } };
    }
    if (pathname === "/api/project_pull_requests/list") {
      return {
        body: {
          pullRequests: [
            {
              key: "42",
              branch: "test/kill-cutoff",
              base: "main",
              analysisDate: "2026-12-17T06:20:00+0000",
              analysisId: "AX-pr-42",
              commit: { sha: prHeadSha },
              status: { qualityGateStatus: "OK" },
            },
          ],
        },
      };
    }
    return healthy(pathname, params, auth);
  }, async (baseUrl) => {
    const prConfig = makeConfig(baseUrl, { pullRequest: "42", branch: undefined });
    const okRes = await evaluateSonarPromotionGate({
      config: prConfig,
      baseSha,
      expectedHeadSha: prHeadSha,
      currentBaseSha: baseSha,
    });
    assert.equal(okRes.promoted, true);
    assert.equal(okRes.binding.refKind, "pullRequest");
    assert.equal(okRes.binding.refValue, "42");
    assert.equal(okRes.binding.analyzedSha, prHeadSha);
    assert.equal(okRes.binding.analysisId, "AX-pr-42");

    // Same PR config but base branch drifted -> must block without promoting
    const driftRes = await evaluateSonarPromotionGate({
      config: prConfig,
      baseSha,
      expectedHeadSha: prHeadSha,
      currentBaseSha: "9999999999999999999999999999999999999999",
    });
    assert.equal(driftRes.promoted, false);
    assert.equal(driftRes.status, "BLOCKED");
    assert.ok(driftRes.reasons.some((r) => /Base SHA drifted/i.test(r)));
  });
});

test("Sonar 7/8: HTTP 503 failure blocks fail-closed and unconfigured env makes 0 network calls", async () => {
  const sha = "444aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  await withLoopbackSonarServer(() => ({ statusCode: 503, body: { errors: [{ msg: "Service Unavailable" }] } }), async (baseUrl) => {
    const res = await evaluateSonarPromotionGate({
      config: makeConfig(baseUrl),
      baseSha: sha,
      expectedHeadSha: sha,
    });
    assert.equal(res.promoted, false);
    assert.equal(res.status, "BLOCKED");
    assert.equal(res.binding.gateStatus, "UNAVAILABLE");
    assert.ok(res.reasons.some((r) => /503/.test(r)));
  });

  // Unconfigured env -> null config -> PENDING_LOCAL with 0 fetch invocations
  assert.equal(readSonarConfigFromEnv({}), null);
  let fetchCalled = 0;
  const offlineRes = await evaluateSonarPromotionGate({
    config: null,
    baseSha: sha,
    expectedHeadSha: sha,
    fetchImpl: async () => {
      fetchCalled += 1;
      throw new Error("Should never dial network when unconfigured");
    },
  });
  assert.equal(fetchCalled, 0);
  assert.equal(offlineRes.promoted, false);
  assert.equal(offlineRes.status, "PENDING_LOCAL");
  assert.equal(offlineRes.binding.gateStatus, "NONE");
});

test("Sonar 8/8: fetchSonarIssues reads real issues and small-diff (<20 lines) coverage <80% is blocked independently", async () => {
  const sha = "555bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const healthy = makeHealthyHandler(sha);
  await withLoopbackSonarServer((pathname, params, auth) => {
    if (pathname === "/api/issues/search") {
      return {
        body: {
          total: 1,
          issues: [
            {
              key: "AY-issue-99",
              rule: "typescript:S3776",
              severity: "CRITICAL",
              type: "CODE_SMELL",
              component: "nightshift-crucible-demo:src/domain/allocation.ts",
              line: 112,
              message: "Refactor this function to reduce its Cognitive Complexity.",
            },
          ],
        },
      };
    }
    if (pathname === "/api/measures/component") {
      return {
        body: {
          component: {
            measures: [
              { metric: "new_coverage", period: { value: "72.0" } },
              { metric: "new_duplicated_lines_density", period: { value: "0.0" } },
              { metric: "new_bugs", period: { value: "0" } },
              { metric: "new_vulnerabilities", period: { value: "0" } },
              { metric: "new_maintainability_rating", period: { value: "1" } },
              { metric: "new_lines", period: { value: "12" } },
            ],
          },
        },
      };
    }
    return healthy(pathname, params, auth);
  }, async (baseUrl) => {
    const cfg = makeConfig(baseUrl);
    const issues = await fetchSonarIssues(cfg, { inNewCodePeriod: true });
    assert.equal(issues.length, 1);
    assert.equal(issues[0].key, "AY-issue-99");
    assert.equal(issues[0].rule, "typescript:S3776");
    assert.equal(issues[0].line, 112);

    const evalRes = await evaluateSonarPromotionGate({
      config: cfg,
      baseSha: sha,
      expectedHeadSha: sha,
    });
    assert.equal(evalRes.promoted, false);
    assert.equal(evalRes.status, "BLOCKED");
    assert.equal(evalRes.openIssuesCount, 1);
    assert.ok(evalRes.reasons.some((r) => /72\.0%.*below 80\.0%/i.test(r)));
  });
});

test("Sonar 9/9: gate stage in Omega crew enforces fail-closed SonarQube Cloud promotion", async () => {
  const repoDir = process.cwd();
  const headRes = spawnSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true });
  assert.equal(headRes.status, 0);
  const headSha = headRes.stdout.trim();
  const tmpParent = path.resolve(process.env.CRUCIBLE_TMP_DIR ?? os.tmpdir());
  fs.mkdirSync(tmpParent, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(tmpParent, "crucible-sonar-gate-"));

  const runWithGateMode = async (gateMode: "ERROR" | "OK") => {
    const healthy = makeHealthyHandler(headSha, `AX-crew-${gateMode}`);
    return withLoopbackSonarServer((pathname, params, auth) => {
      if (gateMode === "ERROR" && pathname === "/api/qualitygates/project_status") {
        return {
          body: {
            projectStatus: {
              status: "ERROR",
              ignoredConditions: false,
              conditions: [
                { status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "45.0" },
              ],
            },
          },
        };
      }
      return healthy(pathname, params, auth);
    }, async (baseUrl) => {
      const prevEnv = {
        SONAR_HOST_URL: process.env.SONAR_HOST_URL,
        SONAR_PROJECT_KEY: process.env.SONAR_PROJECT_KEY,
        SONAR_TOKEN: process.env.SONAR_TOKEN,
        SONAR_BRANCH: process.env.SONAR_BRANCH,
        SONAR_PR: process.env.SONAR_PR,
      };
      process.env.SONAR_HOST_URL = baseUrl;
      process.env.SONAR_PROJECT_KEY = "nightshift-crucible-demo";
      process.env.SONAR_TOKEN = "local-mock-token-123";
      process.env.SONAR_BRANCH = "main";
      delete process.env.SONAR_PR;

      const runId = `sonar-gate-${gateMode.toLowerCase()}-${randomUUID().slice(0, 8)}`;
      const dbPath = path.join(tmpDir, `${runId}.db`);
      const jsonlPath = path.join(tmpDir, `${runId}.jsonl`);
      const ledger = new CrucibleLedger(dbPath);
      try {
        const { workflowHash } = buildStaticCrucibleWorkflowDefinition();
        const itemId = computeItemId(headSha, "oracle_slice", "slice-sonar-1", "999", CRUCIBLE_POLICY_HASH);
        const payload: ItemWorkflowPayload = {
          itemId,
          itemIdx: 0,
          kind: "oracle_slice",
          oracleSlice: {
            sliceId: "slice-sonar-1",
            sliceIndex: 0,
            seed: 999,
            warehouseCount: 2,
            maxStock: 4,
            eventLength: 6,
            includeHolidays: false,
            includeReservations: false,
            replayProbability: 0.2,
            streamCount: 5,
          },
        };
        const acquired = ledger.acquireOrResumeRun({
          runId,
          mode: "judge",
          baseSha: headSha,
          workflowHash,
          policyHash: CRUCIBLE_POLICY_HASH,
          initialInput: { runId, gateMode },
          queue: [{ itemId, idx: 0, kind: "oracle_slice", targetKey: "slice-sonar-1", payload: payload as unknown as Record<string, unknown> }],
          monoElapsedS: 0,
        });
        const [itemRow] = ledger.getQueueItems(runId);
        return await executeItemThroughOmegaCrew(
          {
            runId,
            mode: "judge",
            epoch: acquired.epoch,
            baseSha: headSha,
            repoDir,
            tmpParentDir: tmpDir,
            stateDir: tmpDir,
            jsonlPath,
            ledger,
            runStartMonoMs: performance.now(),
            crashHook: null,
          },
          itemRow
        );
      } finally {
        ledger.close();
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });
  };

  try {
    const blocked = await runWithGateMode("ERROR");
    assert.equal(blocked.finalState, "REJECTED");
    assert.equal(blocked.outcome.qualityGate, "BLOCKED");
    assert.equal(blocked.outcome.sonarPromoted, false);

    const promoted = await runWithGateMode("OK");
    assert.equal(promoted.finalState, "DONE");
    assert.equal(promoted.outcome.qualityGate, "SONAR_OK");
    assert.equal(promoted.outcome.sonarPromoted, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
