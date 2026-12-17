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
  discoverRepresentativeJudgeSites,
  executeItemThroughOmegaCrew,
  type ItemWorkflowPayload,
} from "../src/crucible/crew.js";
import { CrucibleLedger, computeItemId } from "../src/crucible/ledger.js";
import {
  evaluateSonarPromotionGate,
  fetchSonarIssues,
  readSonarConfigFromEnv,
  validAnalysisId,
  type SonarConfig,
} from "../src/crucible/sonar.js";
import { checkCandidateFromLedger } from "../src/crucible/runner.js";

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
            key: "nightshift-crucible-demo",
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
  const baseSha = "ccc3333333333333333333333333333333333330";
  const headSha = "ccc3333333333333333333333333333333333333";
  const healthy = makeHealthyHandler(headSha);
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
      baseSha,
      expectedHeadSha: headSha,
    });
    assert.equal(res.promoted, false);
    assert.equal(res.status, "BLOCKED");
    assert.equal(res.binding.gateStatus, "ERROR");
    assert.ok(res.reasons.some((r) => r.includes("ERROR")));
    assert.ok(res.reasons.some((r) => r.includes("new_bugs")));
  });
});

test("Sonar 3/8: Quality Gate NONE and NOT_COMPUTED both block promotion fail-closed", async () => {
  const baseSha = "ddd4444444444444444444444444444444444440";
  const headSha = "ddd4444444444444444444444444444444444444";
  const healthy = makeHealthyHandler(headSha);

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
        baseSha,
        expectedHeadSha: headSha,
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
  const baseSha = "1117777777777777777777777777777777777770";
  const headSha = "1117777777777777777777777777777777777777";
  const healthy = makeHealthyHandler(headSha);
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
      baseSha,
      expectedHeadSha: headSha,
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
  const baseSha = "444aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0";
  const headSha = "444aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  await withLoopbackSonarServer(() => ({ statusCode: 503, body: { errors: [{ msg: "Service Unavailable" }] } }), async (baseUrl) => {
    const res = await evaluateSonarPromotionGate({
      config: makeConfig(baseUrl),
      baseSha,
      expectedHeadSha: headSha,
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
    baseSha,
    expectedHeadSha: headSha,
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
  const baseSha = "555bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb0";
  const headSha = "555bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const healthy = makeHealthyHandler(headSha);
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
            key: "nightshift-crucible-demo",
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
      baseSha,
      expectedHeadSha: headSha,
    });
    assert.equal(evalRes.promoted, false);
    assert.equal(evalRes.status, "BLOCKED");
    assert.equal(evalRes.openIssuesCount, 1);
    assert.ok(evalRes.reasons.some((r) => /72\.0%.*below 80\.0%/i.test(r)));
  });
});

test("Sonar baseSha guard: refuses promotion when expectedHeadSha equals baseSha (0 network calls)", async () => {
  const baseSha = "666ccccccccccccccccccccccccccccccccccccc";
  let dialed = 0;
  const res = await evaluateSonarPromotionGate({
    config: makeConfig("http://127.0.0.1:9"),
    baseSha,
    expectedHeadSha: baseSha,
    fetchImpl: async () => {
      dialed += 1;
      throw new Error("Must fail closed before dialing Sonar when expectedHeadSha === baseSha");
    },
  });
  assert.equal(dialed, 0);
  assert.equal(res.promoted, false);
  assert.equal(res.status, "BLOCKED");
  assert.ok(res.reasons.some((r) => /distinct from baseSha/i.test(r)));
});

test("Sonar required measures: missing any of the 5 required new-code metrics blocks fail-closed even on OK small diff", async () => {
  const baseSha = "777dddddddddddddddddddddddddddddddddddd0";
  const headSha = "777ddddddddddddddddddddddddddddddddddddd";
  const healthy = makeHealthyHandler(headSha, "AX-small-8lines");

  // 1) All 5 metrics missing on an 8-line OK gate with 0 conditions -> MUST fail closed!
  await withLoopbackSonarServer((pathname, params, auth) => {
    if (pathname === "/api/qualitygates/project_status") {
      return {
        body: {
          projectStatus: { status: "OK", ignoredConditions: false, conditions: [] },
        },
      };
    }
    if (pathname === "/api/measures/component") {
      return {
        body: {
          component: {
            key: "nightshift-crucible-demo",
            measures: [{ metric: "new_lines", period: { value: "8" } }],
          },
        },
      };
    }
    return healthy(pathname, params, auth);
  }, async (baseUrl) => {
    const res = await evaluateSonarPromotionGate({
      config: makeConfig(baseUrl),
      baseSha,
      expectedHeadSha: headSha,
    });
    assert.equal(res.promoted, false);
    assert.equal(res.status, "BLOCKED");
    assert.ok(res.reasons.some((r) => r.includes("new_coverage")));
    assert.ok(res.reasons.some((r) => r.includes("new_duplicated_lines_density")));
    assert.ok(res.reasons.some((r) => r.includes("new_bugs")));
    assert.ok(res.reasons.some((r) => r.includes("new_vulnerabilities")));
    assert.ok(res.reasons.some((r) => r.includes("new_maintainability_rating")));
  });

  // 2) Single missing metric (new_bugs omitted) -> MUST fail closed!
  await withLoopbackSonarServer((pathname, params, auth) => {
    if (pathname === "/api/measures/component") {
      return {
        body: {
          component: {
            key: "nightshift-crucible-demo",
            measures: [
              { metric: "new_coverage", period: { value: "95.0" } },
              { metric: "new_duplicated_lines_density", period: { value: "0.0" } },
              { metric: "new_vulnerabilities", period: { value: "0" } },
              { metric: "new_maintainability_rating", period: { value: "1" } },
              { metric: "new_lines", period: { value: "18" } },
            ],
          },
        },
      };
    }
    return healthy(pathname, params, auth);
  }, async (baseUrl) => {
    const res = await evaluateSonarPromotionGate({
      config: makeConfig(baseUrl),
      baseSha,
      expectedHeadSha: headSha,
    });
    assert.equal(res.promoted, false);
    assert.equal(res.status, "BLOCKED");
    assert.ok(res.reasons.some((r) => r.includes("new_bugs")));
  });

  // 3) Mid-flight analysisId drift -> MUST fail closed!
  let analysesCalls = 0;
  await withLoopbackSonarServer((pathname, params, auth) => {
    if (pathname === "/api/project_analyses/search") {
      analysesCalls += 1;
      return {
        body: {
          analyses: [
            { key: analysesCalls === 1 ? "AX-before" : "AX-after-drift", date: "2026-12-17T06:00:00+0000", revision: headSha },
          ],
        },
      };
    }
    return healthy(pathname, params, auth);
  }, async (baseUrl) => {
    const res = await evaluateSonarPromotionGate({
      config: makeConfig(baseUrl),
      baseSha,
      expectedHeadSha: headSha,
    });
    assert.equal(res.promoted, false);
    assert.equal(res.status, "BLOCKED");
    assert.ok(res.reasons.some((r) => /Inconsistent Sonar analysisId/i.test(r)));
  });
});

test("Sonar 9/9: gate stage in Omega crew requires real candidateHeadSha !== baseSha and enforces fail-closed promotion", async () => {
  const repoDir = process.cwd();
  const headRes = spawnSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true });
  assert.equal(headRes.status, 0);
  const baseSha = headRes.stdout.trim();
  const tmpParent = path.resolve(process.env.CRUCIBLE_TMP_DIR ?? os.tmpdir());
  fs.mkdirSync(tmpParent, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(tmpParent, "crucible-sonar-gate-"));
  const { survivedJudgeSite, priorKilledSiteIds } = discoverRepresentativeJudgeSites(repoDir);
  const createdBranches: string[] = [];

  const runWithGateMode = async (gateMode: "ERROR" | "OK" | "STALE_BASE") => {
    const runId = `sg-${gateMode.toLowerCase().slice(0, 3)}-${randomUUID().slice(0, 5)}`;
    const branchPattern = `crucible/cand-${runId.slice(0, 12)}-*`;
    let observedCandSha: string | null = null;
    return withLoopbackSonarServer((pathname, params, auth) => {
      // For OK/ERROR, resolve the exact candidate branch commit SHA created for THIS runId.
      if (!observedCandSha) {
        const listRes = spawnSync("git", ["-C", repoDir, "branch", "--list", branchPattern, "--format=%(refname:short) %(objectname)"], {
          encoding: "utf8",
          windowsHide: true,
        });
        const lines = (listRes.stdout ?? "").split(/\r?\n/).filter((l) => l.trim().length > 0);
        if (lines.length > 0) {
          const [bName, sha] = lines[lines.length - 1].trim().split(/\s+/);
          if (bName && !createdBranches.includes(bName)) createdBranches.push(bName);
          observedCandSha = sha ?? null;
        }
      }
      const analyzedSha = gateMode === "STALE_BASE" ? baseSha : (observedCandSha ?? baseSha);
      const healthy = makeHealthyHandler(analyzedSha, `AX-crew-${gateMode}`);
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

      const dbPath = path.join(tmpDir, `${runId}.db`);
      const jsonlPath = path.join(tmpDir, `${runId}.jsonl`);
      const ledger = new CrucibleLedger(dbPath);
      try {
        const { workflowHash } = buildStaticCrucibleWorkflowDefinition();
        const itemId = computeItemId(baseSha, "mutation", survivedJudgeSite.siteId, `sonar-${gateMode}`, CRUCIBLE_POLICY_HASH);
        const payload: ItemWorkflowPayload = {
          itemId,
          itemIdx: 0,
          kind: "mutation",
          site: survivedJudgeSite,
          candidateMode: "legit_kill",
          priorKilledSiteIds,
        };
        const acquired = ledger.acquireOrResumeRun({
          runId,
          mode: "judge",
          baseSha,
          workflowHash,
          policyHash: CRUCIBLE_POLICY_HASH,
          initialInput: { runId, gateMode },
          queue: [{ itemId, idx: 0, kind: "mutation", targetKey: survivedJudgeSite.siteId, payload: payload as unknown as Record<string, unknown> }],
          monoElapsedS: 0,
        });
        const [itemRow] = ledger.getQueueItems(runId);
        const result = await executeItemThroughOmegaCrew(
          {
            runId,
            mode: "judge",
            epoch: acquired.epoch,
            baseSha,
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
        const candBranch = typeof result.outcome.candidateBranch === "string" ? result.outcome.candidateBranch : null;
        if (candBranch && !createdBranches.includes(candBranch)) {
          createdBranches.push(candBranch);
        }
        return result;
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

    const stale = await runWithGateMode("STALE_BASE");
    assert.equal(stale.finalState, "REJECTED");
    assert.equal(stale.outcome.qualityGate, "BLOCKED");
    assert.equal(stale.outcome.sonarPromoted, false);

    const promoted = await runWithGateMode("OK");
    assert.equal(promoted.finalState, "DONE");
    assert.equal(promoted.outcome.qualityGate, "SONAR_OK");
    assert.equal(promoted.outcome.sonarPromoted, true);
    assert.notEqual(promoted.outcome.candidateHeadSha, baseSha);
    const handover = promoted.outcome.handover as Record<string, unknown>;
    assert.match(String(handover.mergeCommand), /^git merge --no-ff crucible\/cand-/);
  } finally {
    for (const b of createdBranches) {
      spawnSync("git", ["-C", repoDir, "branch", "-D", b], { windowsHide: true });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Sonar analysis binding: rejects mixed analysis A (no SHA) + PR analysis B (candidate SHA) and date-only PR ID synthesis", async () => {
  const baseSha = "888eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee0";
  const headSha = "888eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const healthy = makeHealthyHandler(headSha, "AX-A");

  // 1) Mixed PR/analysis: analyses[0] has key "AX-A" with missing revision, PR list has analysisId "AX-B" with headSha -> MUST BLOCK
  await withLoopbackSonarServer((pathname, params, auth) => {
    if (pathname === "/api/project_analyses/search") {
      return {
        body: {
          analyses: [{ key: "AX-A", date: "2026-12-17T06:00:00+0000" }],
        },
      };
    }
    if (pathname === "/api/project_pull_requests/list") {
      return {
        body: {
          pullRequests: [
            {
              key: "42",
              branch: "test/mixed",
              base: "main",
              analysisDate: "2026-12-17T06:05:00+0000",
              analysisId: "AX-B",
              commit: { sha: headSha },
              status: { qualityGateStatus: "OK" },
            },
          ],
        },
      };
    }
    return healthy(pathname, params, auth);
  }, async (baseUrl) => {
    const res = await evaluateSonarPromotionGate({
      config: makeConfig(baseUrl, { pullRequest: "42", branch: undefined }),
      baseSha,
      expectedHeadSha: headSha,
      currentBaseSha: baseSha,
    });
    assert.equal(res.promoted, false);
    assert.equal(res.status, "BLOCKED");
    assert.equal(res.binding.analysisId, null);
    assert.equal(res.binding.analyzedSha, null);
    assert.ok(res.reasons.some((r) => /incomplete|refusing to mix/i.test(r)));
  });

  // 2) Date-only synthesis: analyses=[] and PR record has analysisDate + commit.sha but NO analysisId -> MUST BLOCK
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
              branch: "test/date-only",
              base: "main",
              analysisDate: "2026-12-17T06:10:00+0000",
              commit: { sha: headSha },
              status: { qualityGateStatus: "OK" },
            },
          ],
        },
      };
    }
    return healthy(pathname, params, auth);
  }, async (baseUrl) => {
    const res = await evaluateSonarPromotionGate({
      config: makeConfig(baseUrl, { pullRequest: "42", branch: undefined }),
      baseSha,
      expectedHeadSha: headSha,
      currentBaseSha: baseSha,
    });
    assert.equal(res.promoted, false);
    assert.equal(res.status, "BLOCKED");
    assert.equal(res.binding.analysisId, null);
    assert.ok(res.reasons.some((r) => /date-synthesized IDs are forbidden|Missing SonarQube Cloud analysisId/i.test(r)));
  });

  // 3) Whitespace-only analysisId on PR record -> MUST BLOCK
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
              analysisId: "   ",
              analysisDate: "2026-12-17T06:12:00+0000",
              commit: { sha: headSha },
              status: { qualityGateStatus: "OK" },
            },
          ],
        },
      };
    }
    return healthy(pathname, params, auth);
  }, async (baseUrl) => {
    const res = await evaluateSonarPromotionGate({
      config: makeConfig(baseUrl, { pullRequest: "42", branch: undefined }),
      baseSha,
      expectedHeadSha: headSha,
      currentBaseSha: baseSha,
    });
    assert.equal(res.promoted, false);
    assert.equal(res.status, "BLOCKED");
    assert.equal(res.binding.analysisId, null);
  });
});

test("Sonar measure parsing: rejects null, empty string, and whitespace-only values before Number() conversion", async () => {
  const baseSha = "999ffffffffffffffffffffffffffffffffffff0";
  const headSha = "999fffffffffffffffffffffffffffffffffffff";
  const healthy = makeHealthyHandler(headSha, "AX-null-check");

  const requiredMetrics = [
    "new_bugs",
    "new_vulnerabilities",
    "new_duplicated_lines_density",
    "new_coverage",
    "new_maintainability_rating",
  ] as const;

  const baseMeasures: Record<string, string> = {
    new_coverage: "92.0",
    new_duplicated_lines_density: "0.0",
    new_bugs: "0",
    new_vulnerabilities: "0",
    new_maintainability_rating: "1",
    new_lines: "25",
  };

  const badValues: ReadonlyArray<{ readonly label: string; readonly makeEntry: (metric: string) => Record<string, unknown> }> = [
    { label: "top-level value: null", makeEntry: (metric) => ({ metric, value: null }) },
    { label: "period.value: null", makeEntry: (metric) => ({ metric, period: { value: null } }) },
    { label: "empty string", makeEntry: (metric) => ({ metric, period: { value: "" } }) },
    { label: "whitespace-only string", makeEntry: (metric) => ({ metric, period: { value: "   \t " } }) },
  ];

  for (const metric of requiredMetrics) {
    for (const bad of badValues) {
      await withLoopbackSonarServer((pathname, params, auth) => {
        if (pathname === "/api/measures/component") {
          const measures = Object.entries(baseMeasures).map(([k, v]) =>
            k === metric ? bad.makeEntry(k) : { metric: k, period: { value: v } }
          );
          return { body: { component: { key: "nightshift-crucible-demo", measures } } };
        }
        return healthy(pathname, params, auth);
      }, async (baseUrl) => {
        const res = await evaluateSonarPromotionGate({
          config: makeConfig(baseUrl),
          baseSha,
          expectedHeadSha: headSha,
          currentBaseSha: baseSha,
        });
        assert.equal(res.promoted, false, `Expected BLOCKED for ${metric} with ${bad.label}`);
        assert.equal(res.status, "BLOCKED", `Expected BLOCKED status for ${metric} with ${bad.label}`);
        assert.ok(
          res.reasons.some((r) => r.includes(metric)),
          `Expected reason mentioning ${metric} for ${bad.label}, got: ${res.reasons.join("; ")}`
        );
      });
    }
  }
});

test("Sonar promotion parity: shared validAnalysisId enforces identical verdict in evaluateSonarPromotionGate and crew.ts across valid/synthetic/wrong-SHA/mixed/missing-metric", async () => {
  // Direct shared helper assertions
  assert.equal(validAnalysisId("AX-real-analysis-42"), true);
  assert.equal(validAnalysisId(""), false);
  assert.equal(validAnalysisId("   \t"), false);
  assert.equal(validAnalysisId("pr-4-2026-12-17"), false);
  assert.equal(validAnalysisId("PR-42-2026-12-17T06:00:00Z"), false);
  assert.equal(validAnalysisId("2026-12-17"), false);
  assert.equal(validAnalysisId(null), false);

  const repoDir = process.cwd();
  const headRes = spawnSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true });
  assert.equal(headRes.status, 0);
  const baseSha = headRes.stdout.trim();
  const tmpParent = path.resolve(process.env.CRUCIBLE_TMP_DIR ?? os.tmpdir());
  fs.mkdirSync(tmpParent, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(tmpParent, "crucible-sonar-parity-"));
  const { survivedJudgeSite, priorKilledSiteIds } = discoverRepresentativeJudgeSites(repoDir);
  const createdBranches: string[] = [];

  type ParityCase = "valid_pr" | "synthetic_date_id" | "wrong_sha" | "mixed_analysis" | "missing_metric";
  const cases: ReadonlyArray<{ readonly name: ParityCase; readonly expectPromoted: boolean }> = [
    { name: "valid_pr", expectPromoted: true },
    { name: "synthetic_date_id", expectPromoted: false },
    { name: "wrong_sha", expectPromoted: false },
    { name: "mixed_analysis", expectPromoted: false },
    { name: "missing_metric", expectPromoted: false },
  ];

  const buildCaseHandler = (c: ParityCase, resolveCandSha: () => string): RouteHandler => {
    return (pathname, params, auth) => {
      const candSha = resolveCandSha();
      const healthy = makeHealthyHandler(candSha, "AX-pr-valid-4");
      if (c === "valid_pr") {
        if (pathname === "/api/project_analyses/search") return { body: { analyses: [] } };
        if (pathname === "/api/project_pull_requests/list") {
          return {
            body: {
              pullRequests: [
                {
                  key: "4",
                  branch: "crucible/cand",
                  base: "main",
                  analysisDate: "2026-12-17T06:20:00+0000",
                  analysisId: "AX-pr-valid-4",
                  commit: { sha: candSha },
                  status: { qualityGateStatus: "OK" },
                },
              ],
            },
          };
        }
        return healthy(pathname, params, auth);
      }
      if (c === "synthetic_date_id") {
        if (pathname === "/api/project_analyses/search") return { body: { analyses: [] } };
        if (pathname === "/api/project_pull_requests/list") {
          return {
            body: {
              pullRequests: [
                {
                  key: "4",
                  analysisDate: "2026-12-17T06:20:00+0000",
                  analysisId: "pr-4-2026-12-17",
                  commit: { sha: candSha },
                  status: { qualityGateStatus: "OK" },
                },
              ],
            },
          };
        }
        return healthy(pathname, params, auth);
      }
      if (c === "wrong_sha") {
        if (pathname === "/api/project_analyses/search") return { body: { analyses: [] } };
        if (pathname === "/api/project_pull_requests/list") {
          return {
            body: {
              pullRequests: [
                {
                  key: "4",
                  analysisDate: "2026-12-17T06:20:00+0000",
                  analysisId: "AX-pr-wrong-sha",
                  commit: { sha: baseSha },
                  status: { qualityGateStatus: "OK" },
                },
              ],
            },
          };
        }
        return healthy(pathname, params, auth);
      }
      if (c === "mixed_analysis") {
        if (pathname === "/api/project_analyses/search") {
          return { body: { analyses: [{ key: "AX-missing-sha", date: "2026-12-17T06:00:00+0000" }] } };
        }
        if (pathname === "/api/project_pull_requests/list") {
          return {
            body: {
              pullRequests: [
                {
                  key: "4",
                  analysisDate: "2026-12-17T06:20:00+0000",
                  analysisId: "AX-other-pr",
                  commit: { sha: candSha },
                  status: { qualityGateStatus: "OK" },
                },
              ],
            },
          };
        }
        return healthy(pathname, params, auth);
      }
      // missing_metric
      if (pathname === "/api/project_analyses/search") return { body: { analyses: [] } };
      if (pathname === "/api/project_pull_requests/list") {
        return {
          body: {
            pullRequests: [
              {
                key: "4",
                analysisDate: "2026-12-17T06:20:00+0000",
                analysisId: "AX-pr-missing-metric",
                commit: { sha: candSha },
                status: { qualityGateStatus: "OK" },
              },
            ],
          },
        };
      }
      if (pathname === "/api/measures/component") {
        return {
          body: {
            component: {
              key: "nightshift-crucible-demo",
              measures: [
                { metric: "new_coverage", period: { value: "90.0" } },
                { metric: "new_duplicated_lines_density", period: { value: "0.0" } },
                { metric: "new_vulnerabilities", period: { value: "0" } },
                { metric: "new_maintainability_rating", period: { value: "1" } },
              ],
            },
          },
        };
      }
      return healthy(pathname, params, auth);
    };
  };

  try {
    for (const tc of cases) {
      const runId = `par-${tc.name.slice(0, 5)}-${randomUUID().slice(0, 4)}`;
      const branchPattern = `crucible/cand-${runId.slice(0, 12)}-*`;
      let observedCandSha: string | null = null;
      const resolveSha = (): string => {
        if (!observedCandSha) {
          const listRes = spawnSync(
            "git",
            ["-C", repoDir, "branch", "--list", branchPattern, "--format=%(refname:short) %(objectname)"],
            { encoding: "utf8", windowsHide: true }
          );
          const lines = (listRes.stdout ?? "").split(/\r?\n/).filter((l) => l.trim().length > 0);
          if (lines.length > 0) {
            const [bName, sha] = lines[lines.length - 1].trim().split(/\s+/);
            if (bName && !createdBranches.includes(bName)) createdBranches.push(bName);
            observedCandSha = sha ?? null;
          }
        }
        return observedCandSha ?? "1111111111111111111111111111111111111111";
      };

      await withLoopbackSonarServer(buildCaseHandler(tc.name, resolveSha), async (baseUrl) => {
        const prevEnv = {
          SONAR_HOST_URL: process.env.SONAR_HOST_URL,
          SONAR_PROJECT_KEY: process.env.SONAR_PROJECT_KEY,
          SONAR_TOKEN: process.env.SONAR_TOKEN,
          SONAR_PR: process.env.SONAR_PR,
          SONAR_BRANCH: process.env.SONAR_BRANCH,
        };
        process.env.SONAR_HOST_URL = baseUrl;
        process.env.SONAR_PROJECT_KEY = "nightshift-crucible-demo";
        process.env.SONAR_TOKEN = "local-mock-token-123";
        process.env.SONAR_PR = "4";
        delete process.env.SONAR_BRANCH;

        const dbPath = path.join(tmpDir, `crucible-${runId}.db`);
        const jsonlPath = path.join(tmpDir, `${runId}.jsonl`);
        const ledger = new CrucibleLedger(dbPath);
        try {
          const { workflowHash } = buildStaticCrucibleWorkflowDefinition();
          const itemId = computeItemId(baseSha, "mutation", survivedJudgeSite.siteId, `par-${tc.name}`, CRUCIBLE_POLICY_HASH);
          const payload: ItemWorkflowPayload = {
            itemId,
            itemIdx: 0,
            kind: "mutation",
            site: survivedJudgeSite,
            candidateMode: "legit_kill",
            priorKilledSiteIds,
          };
          const acquired = ledger.acquireOrResumeRun({
            runId,
            mode: "judge",
            baseSha,
            workflowHash,
            policyHash: CRUCIBLE_POLICY_HASH,
            initialInput: { runId, case: tc.name },
            queue: [{ itemId, idx: 0, kind: "mutation", targetKey: survivedJudgeSite.siteId, payload: payload as unknown as Record<string, unknown> }],
            monoElapsedS: 0,
          });
          const [itemRow] = ledger.getQueueItems(runId);
          const crewRes = await executeItemThroughOmegaCrew(
            {
              runId,
              mode: "judge",
              epoch: acquired.epoch,
              baseSha,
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
          const candBranch = typeof crewRes.outcome.candidateBranch === "string" ? crewRes.outcome.candidateBranch : null;
          if (candBranch && !createdBranches.includes(candBranch)) createdBranches.push(candBranch);

          const candSha = resolveSha();
          const directRes = await evaluateSonarPromotionGate({
            config: makeConfig(baseUrl, { pullRequest: "4", branch: undefined }),
            baseSha,
            expectedHeadSha: candSha,
            currentBaseSha: baseSha,
          });

          // Exact parity between sonar.ts and crew.ts
          assert.equal(directRes.promoted, tc.expectPromoted, `sonar.ts mismatch on ${tc.name}`);
          assert.equal(Boolean(crewRes.outcome.sonarPromoted), tc.expectPromoted, `crew.ts mismatch on ${tc.name}`);
          assert.equal(directRes.promoted, Boolean(crewRes.outcome.sonarPromoted), `parity broken on ${tc.name}`);

          // Also verify check-candidate receipt on valid_pr & synthetic_date_id
          if (tc.name === "valid_pr" || tc.name === "synthetic_date_id") {
            const checked = await checkCandidateFromLedger({
              repoDir,
              runId,
              itemId,
              stateDir: tmpDir,
              sonarConfig: makeConfig(baseUrl, { pullRequest: "4", branch: undefined }),
            });
            assert.equal(fs.existsSync(checked.receiptPath), true, "Separate verified receipt file must exist");
            assert.equal(checked.receipt.promoted, tc.expectPromoted);
            assert.equal(checked.receipt.status, tc.expectPromoted ? "VERIFIED" : "HOLD");
            assert.equal(checked.receipt.receiptHash.length, 64);
          }
        } finally {
          ledger.close();
          for (const [k, v] of Object.entries(prevEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
          }
        }
      });
    }

    // Fail-closed offline check-candidate (missing run + offline unconfigured)
    const missingCheck = await checkCandidateFromLedger({
      repoDir,
      runId: "nonexistent-run-000",
      itemId: "nonexistent-item",
      stateDir: tmpDir,
      sonarConfig: null,
    });
    assert.equal(missingCheck.receipt.promoted, false);
    assert.equal(missingCheck.receipt.status, "HOLD");
    assert.equal(fs.existsSync(missingCheck.receiptPath), true);
  } finally {
    for (const b of createdBranches) {
      spawnSync("git", ["-C", repoDir, "branch", "-D", b], { windowsHide: true });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Sonar fail-closed gate: HOLD on empty/malformed hotspots JSON {} and missing/mismatched component.key", async () => {
  const baseSha = "888eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee0";
  const headSha = "888eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const healthy = makeHealthyHandler(headSha, "AX-hotspots-analysis-1");

  // 1) Empty hotspots JSON {} -> BLOCKED
  await withLoopbackSonarServer((pathname, params, auth) => {
    if (pathname === "/api/hotspots/search") {
      return { body: {} };
    }
    return healthy(pathname, params, auth);
  }, async (baseUrl) => {
    const res = await evaluateSonarPromotionGate({
      config: makeConfig(baseUrl),
      baseSha,
      expectedHeadSha: headSha,
      currentBaseSha: baseSha,
    });
    assert.equal(res.promoted, false);
    assert.equal(res.status, "BLOCKED");
    assert.ok(res.reasons.some((r) => /hotspots/i.test(r)), `Expected hotspots reason, got: ${res.reasons.join("; ")}`);
  });

  // 2) Malformed hotspots (missing paging.total or non-array hotspots) -> BLOCKED
  for (const badBody of [{ hotspots: [] }, { paging: { total: 0 } }, { paging: { total: -1 }, hotspots: [] }]) {
    await withLoopbackSonarServer((pathname, params, auth) => {
      if (pathname === "/api/hotspots/search") return { body: badBody };
      return healthy(pathname, params, auth);
    }, async (baseUrl) => {
      const res = await evaluateSonarPromotionGate({
        config: makeConfig(baseUrl),
        baseSha,
        expectedHeadSha: headSha,
        currentBaseSha: baseSha,
      });
      assert.equal(res.promoted, false);
      assert.equal(res.status, "BLOCKED");
    });
  }

  // 3) Missing component.key -> BLOCKED
  await withLoopbackSonarServer((pathname, params, auth) => {
    if (pathname === "/api/measures/component") {
      const orig = healthy(pathname, params, auth).body as { component: { measures: unknown[] } };
      return { body: { component: { measures: orig.component.measures } } };
    }
    return healthy(pathname, params, auth);
  }, async (baseUrl) => {
    const res = await evaluateSonarPromotionGate({
      config: makeConfig(baseUrl),
      baseSha,
      expectedHeadSha: headSha,
      currentBaseSha: baseSha,
    });
    assert.equal(res.promoted, false);
    assert.equal(res.status, "BLOCKED");
    assert.ok(res.reasons.some((r) => /component\.key/i.test(r)));
  });

  // 4) Mismatched component.key -> BLOCKED
  await withLoopbackSonarServer((pathname, params, auth) => {
    if (pathname === "/api/measures/component") {
      const orig = healthy(pathname, params, auth).body as { component: { measures: unknown[] } };
      return { body: { component: { key: "different-project-key", measures: orig.component.measures } } };
    }
    return healthy(pathname, params, auth);
  }, async (baseUrl) => {
    const res = await evaluateSonarPromotionGate({
      config: makeConfig(baseUrl),
      baseSha,
      expectedHeadSha: headSha,
      currentBaseSha: baseSha,
    });
    assert.equal(res.promoted, false);
    assert.equal(res.status, "BLOCKED");
    assert.ok(res.reasons.some((r) => /component\.key mismatch/i.test(r)));
  });

  // 5) check-candidate with recorded verified candidate returns HOLD on empty hotspots {} and mismatched component.key
  const repoDir = process.cwd();
  const realBaseSha = spawnSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true }).stdout.trim();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "crucible-sonar-check-"));
  const runId = `sonar-chk-${randomUUID().slice(0, 8)}`;
  const itemId = "item-sonar-chk-0";
  const candSha = "999fffffffffffffffffffffffffffffffffffff";
  try {
    const dbPath = path.join(tmpDir, `crucible-${runId}.db`);
    const ledger = new CrucibleLedger(dbPath);
    try {
      const { workflowHash } = buildStaticCrucibleWorkflowDefinition();
      ledger.acquireOrResumeRun({
        runId,
        mode: "judge",
        baseSha: realBaseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        initialInput: { runId },
        queue: [{ itemId, idx: 0, kind: "mutation", targetKey: "site-sonar-chk", payload: { itemId } }],
        monoElapsedS: 0,
      });
      ledger.commitStepDoneAtomic({
        runId,
        epoch: 1,
        baseSha: realBaseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        itemId,
        step: "handover",
        nextStep: null,
        inputHash: "sonar-chk-in",
        key: `ns1/${runId}/${itemId}/handover/sonar-chk-in`,
        effectKind: "handover_bundle",
        terminalStatus: "DONE",
        queueState: "DONE",
        omegaCheckpoint: {
          version: 1,
          runId,
          phase: "after_superstep",
          completedNodeIds: ["handover"],
        } as unknown as Parameters<CrucibleLedger["commitStepDoneAtomic"]>[0]["omegaCheckpoint"],
        output: {
          verified: true,
          candidateBranch: "crucible/cand-sonar-mock",
          candidateHeadSha: candSha,
          handover: {
            verified: true,
            candidateBranch: "crucible/cand-sonar-mock",
            candidateHeadSha: candSha,
          },
        },
        outputHash: "sonar-chk-out",
        artifactPath: null,
        elapsedMs: 10,
        monoElapsedS: 0.1,
      });
    } finally {
      ledger.close();
    }

    const candHealthy = makeHealthyHandler(candSha, "AX-sonar-cand");
    await withLoopbackSonarServer((pathname, params, auth) => {
      if (pathname === "/api/hotspots/search") return { body: {} };
      return candHealthy(pathname, params, auth);
    }, async (baseUrl) => {
      const checked = await checkCandidateFromLedger({
        repoDir,
        runId,
        itemId,
        stateDir: tmpDir,
        sonarConfig: makeConfig(baseUrl),
      });
      assert.equal(checked.receipt.status, "HOLD");
      assert.equal(checked.receipt.promoted, false);
    });

    await withLoopbackSonarServer((pathname, params, auth) => {
      if (pathname === "/api/measures/component") {
        const orig = candHealthy(pathname, params, auth).body as { component: { measures: unknown[] } };
        return { body: { component: { key: "other-project", measures: orig.component.measures } } };
      }
      return candHealthy(pathname, params, auth);
    }, async (baseUrl) => {
      const checked = await checkCandidateFromLedger({
        repoDir,
        runId,
        itemId,
        stateDir: tmpDir,
        sonarConfig: makeConfig(baseUrl),
      });
      assert.equal(checked.receipt.status, "HOLD");
      assert.equal(checked.receipt.promoted, false);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
