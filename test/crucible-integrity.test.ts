import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import {
  CRUCIBLE_POLICY_HASH,
  buildStaticCrucibleWorkflowDefinition,
  discoverRepresentativeJudgeSites,
  executeItemThroughOmegaCrew,
  type ItemWorkflowPayload,
} from "../src/crucible/crew.js";
import { CrucibleLedger, computeItemId, type LedgerEvent } from "../src/crucible/ledger.js";
import { buildMorningReportModel, renderMorningReportHtml } from "../src/crucible/morning-report.js";
import { buildJudgeQueue, buildShiftQueue } from "../src/crucible/runner.js";
import { listDefaultBaselineTests, verifyCandidate, type VerificationPlan } from "../src/crucible/verifier.js";

const ROOT_DIR = process.cwd();
const TMP_PARENT = path.resolve(process.env.CRUCIBLE_TMP_DIR ?? os.tmpdir());

function getHeadSha(): string {
  const res = spawnSync("git", ["-C", ROOT_DIR, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true });
  assert.equal(res.status, 0);
  return res.stdout.trim();
}

function deleteCandidateBranches(prefix: string): void {
  const res = spawnSync("git", ["-C", ROOT_DIR, "branch", "--list", `crucible/cand-${prefix}*`, "--format=%(refname:short)"], {
    encoding: "utf8",
    windowsHide: true,
  });
  for (const br of (res.stdout ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
    spawnSync("git", ["-C", ROOT_DIR, "branch", "-D", br], { windowsHide: true });
  }
}

test("Shift queue: decoupled from judge with full M1-M5 pool, 0 cheat fixtures, and disjoint 50k oracle slices", () => {
  const baseSha = getHeadSha();
  const judgeQueue = buildJudgeQueue(ROOT_DIR, baseSha, 3);
  const shiftQueue = buildShiftQueue(ROOT_DIR, baseSha);

  const shiftMutations = shiftQueue.filter((q) => q.kind === "mutation");
  const shiftOracles = shiftQueue.filter((q) => q.kind === "oracle_slice");

  assert.ok(shiftMutations.length > 50, `Expected full M1-M5 pool (>50 sites), got ${shiftMutations.length}`);
  assert.equal(shiftOracles.length, 60, "Default shift queue should schedule 60 disjoint oracle slices");
  assert.ok(shiftQueue.length > judgeQueue.length * 20, "Shift queue must not be capped to 3-5 items");

  // Zero intentional cheat or deterministic judge fixtures in shift queue
  for (const m of shiftMutations) {
    assert.equal(m.payload.candidateMode, "tirion_live");
    assert.notEqual(m.payload.candidateMode, "adversarial_reject");
    assert.notEqual(m.payload.candidateMode, "legit_kill");
  }

  // Multiple domain/cli files covered (not just schedule.ts)
  const relFiles = new Set(shiftMutations.map((m) => String((m.payload.site as { relPath?: string })?.relPath ?? "")));
  assert.ok(relFiles.size >= 5, `Expected full domain+cli coverage (>=5 files), got ${relFiles.size}`);

  // Disjoint seeds & 50,000 streams per oracle slice
  const seeds = new Set<number>();
  for (const o of shiftOracles) {
    const slice = o.payload.oracleSlice as { seed: number; streamCount: number };
    assert.equal(slice.streamCount, 50_000);
    assert.equal(seeds.has(slice.seed), false, `Duplicate oracle slice seed ${slice.seed}`);
    seeds.add(slice.seed);
  }
});

test("Full-suite baseline verification: judge survived site + priorKilledSiteIds pass while already-killed site is rejected", () => {
  const baseSha = getHeadSha();
  const baselineTests = listDefaultBaselineTests(ROOT_DIR);
  assert.ok(baselineTests.length >= 6, `Expected full default baseline test suite (>=6 files), got ${baselineTests.length}`);

  const { survivedJudgeSite, priorKilledSiteIds, allSites } = discoverRepresentativeJudgeSites(ROOT_DIR);
  assert.ok(priorKilledSiteIds.length >= 1, "Expected at least 1 confirmed priorKilledSiteId");

  // 1) Genuine survived site passes ALL 4 gates against FULL default baseline suite + Gate 3 priorKilledSiteIds
  const goodRel = "test/crucible-fullsuite-good.test.ts";
  const goodTest = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { initializeWarehouseState } from "../src/domain/engine.js";',
    'import { evaluateWarehouseSchedule } from "../src/domain/schedule.js";',
    'test("kills NO_USABLE_STOCK minutesUntilCutoff mutant", () => {',
    '  const wh = initializeWarehouseState({ id: "WH-S", initialStock: 5, cutoffMinuteUtc: 900, safetyStock: 2 });',
    "  wh.available = 2;",
    "  const ev = evaluateWarehouseSchedule(wh, 100, [], null);",
    '  assert.equal(ev.status, "NO_USABLE_STOCK");',
    "  assert.equal(ev.minutesUntilCutoff, 800);",
    "});",
  ].join("\n");

  const goodPlan: VerificationPlan = {
    baseSha,
    targetId: survivedJudgeSite.siteId,
    purpose: "test_strengthening",
    allowedPaths: [goodRel],
    mutationSite: survivedJudgeSite,
    priorKilledSiteIds,
  };
  const goodVerdict = verifyCandidate(ROOT_DIR, TMP_PARENT, goodPlan, [{ type: "add", relPath: goodRel, content: goodTest }]);
  assert.equal(goodVerdict.accepted, true, `Expected full-suite ACCEPT, got ${goodVerdict.failedGate}: ${goodVerdict.reasons.join("; ")}`);
  assert.equal(goodVerdict.gates.FIX_INTEGRITY.metrics?.baselineTestCount, baselineTests.length);
  assert.ok(Number(goodVerdict.gates.FIX_INTEGRITY.metrics?.priorKilledCheckedCount ?? 0) >= 1);

  // 2) Already-killed site (isBeforeCutoffUtc) MUST be rejected at KILL_PROOF under the default full baseline suite
  const alreadyKilledSite = allSites.find((s) => s.siteId === priorKilledSiteIds[0]);
  assert.ok(alreadyKilledSite !== undefined);
  const redundantRel = "test/crucible-fullsuite-already-killed.test.ts";
  const redundantTest = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { isBeforeCutoffUtc } from "../src/domain/schedule.js";',
    'test("redundant cutoff test", () => {',
    "  assert.equal(isBeforeCutoffUtc(600, 600), false);",
    "});",
  ].join("\n");
  const badPlan: VerificationPlan = {
    baseSha,
    targetId: alreadyKilledSite.siteId,
    purpose: "test_strengthening",
    allowedPaths: [redundantRel],
    mutationSite: alreadyKilledSite,
  };
  const badVerdict = verifyCandidate(ROOT_DIR, TMP_PARENT, badPlan, [{ type: "add", relPath: redundantRel, content: redundantTest }]);
  assert.equal(badVerdict.accepted, false);
  assert.equal(badVerdict.failedGate, "KILL_PROOF");
  assert.ok(badVerdict.reasons.some((r) => /already killed by baseline suite/i.test(r)));
});

test("Ledger audit, candidate branch & Morning Report: detects missing result body, JSONL payload drop, and separates patches from oracle slices", async () => {
  const baseSha = getHeadSha();
  fs.mkdirSync(TMP_PARENT, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(TMP_PARENT, "crucible-integrity-"));
  const runId = `intg-${randomUUID().slice(0, 8)}`;
  const dbPath = path.join(tmpDir, `crucible-${runId}.db`);
  const jsonlPath = path.join(tmpDir, `${runId}.jsonl`);

  try {
    const queue = buildJudgeQueue(ROOT_DIR, baseSha, 3);
    const { workflowHash } = buildStaticCrucibleWorkflowDefinition();
    const ledger = new CrucibleLedger(dbPath);
    try {
      const acquired = ledger.acquireOrResumeRun({
        runId,
        mode: "judge",
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        initialInput: { runId, mode: "judge" },
        queue,
        monoElapsedS: 0,
      });
      const items = ledger.getQueueItems(runId);
      for (const item of items) {
        await executeItemThroughOmegaCrew(
          {
            runId,
            mode: "judge",
            epoch: acquired.epoch,
            baseSha,
            repoDir: ROOT_DIR,
            tmpParentDir: tmpDir,
            stateDir: tmpDir,
            jsonlPath,
            ledger,
            runStartMonoMs: performance.now(),
            crashHook: null,
          },
          item
        );
      }
      ledger.completeRun(runId, acquired.epoch, 1000, 1.0, { mode: "judge" });
      ledger.exportJsonlAtomic(runId, jsonlPath);

      // Baseline clean audit MUST pass (including zero local paths in JSONL)
      const cleanAudit = ledger.auditRun(runId, ROOT_DIR, jsonlPath);
      assert.equal(cleanAudit.passed, true, `Clean audit failed: ${cleanAudit.failures.join(" | ")}`);
      assert.equal(cleanAudit.checks.jsonlNoLocalPaths, true);
      assert.equal(cleanAudit.checks.resultHashInvariant, true);
      assert.equal(cleanAudit.checks.jsonlMatchesDb, true);

      // Verify candidate branch: item 0 created a real local branch with candidateHeadSha !== baseSha while main stayed at baseSha
      const updatedItems = ledger.getQueueItems(runId);
      const item0Outcome = JSON.parse(updatedItems[0].outcomeJson ?? "{}") as Record<string, unknown>;
      const candBranch = String(item0Outcome.candidateBranch ?? "");
      const candSha = String(item0Outcome.candidateHeadSha ?? "");
      assert.match(candBranch, /^crucible\/cand-/);
      assert.ok(candSha.length >= 40 && candSha !== baseSha);
      assert.equal(getHeadSha(), baseSha, "main HEAD must remain immutable");
      const revCheck = spawnSync("git", ["-C", ROOT_DIR, "rev-parse", candBranch], { encoding: "utf8", windowsHide: true });
      assert.equal(revCheck.status, 0);
      assert.equal(revCheck.stdout.trim(), candSha);

      // Verify Morning Report separates 1 code patch from 1 zero-diff oracle slice, marks Tirion/Sonar/Promote unrun
      const events = ledger.listEvents(runId);
      const reportModel = buildMorningReportModel(events, `runs/${runId}.jsonl`);
      assert.equal(reportModel.candidates.length, 1, "Only the applicable code patch belongs in candidates");
      assert.equal(reportModel.oracleSlices.length, 1, "Zero-diff oracle slice must be separated");
      assert.equal(reportModel.candidates[0].candidateBranch, candBranch);
      assert.equal(reportModel.candidates[0].mergeCommand, null, "Merge command must be null until Sonar Gate is OK");
      assert.equal(reportModel.stageStates.patch, "SKIPPED", "Unrun Tirion must be SKIPPED");
      assert.equal(reportModel.stageStates.gate, "PENDING", "Unrun Sonar Gate must be PENDING");
      assert.equal(reportModel.stageStates.handover, "PENDING", "Unrun Promote must be PENDING");
      const html = renderMorningReportHtml(reportModel);
      assert.ok(!html.includes("git checkout -b"), "Must never emit fake git checkout -b merge button");
      assert.ok(!html.includes("Copy git merge --no-ff"), "Must not offer copyable git merge before Sonar Gate OK");
      assert.ok(html.includes("Zero-Diff Oracle Verification Slices"));
      assert.ok(html.includes("Pending Sonar"));

      // Tamper JSONL by dropping handover payload on 1 DONE event (preserving seq/phase/key/outputHash) -> MUST FAIL audit
      const tamperedJsonlPath = path.join(tmpDir, `${runId}-tampered.jsonl`);
      const rawLines = fs.readFileSync(jsonlPath, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
      let droppedOne = false;
      const tamperedLines = rawLines.map((line) => {
        const parsed = JSON.parse(line) as LedgerEvent;
        if (!droppedOne && parsed.role === "handover" && parsed.phase === "DONE" && parsed.result && "handover" in parsed.result) {
          droppedOne = true;
          const stripped = { ...parsed.result };
          delete stripped.handover;
          return JSON.stringify({ ...parsed, result: stripped });
        }
        return line;
      });
      assert.equal(droppedOne, true, "Expected to find handover DONE event to tamper");
      fs.writeFileSync(tamperedJsonlPath, `${tamperedLines.join("\n")}\n`, "utf8");
      const tamperedJsonlAudit = ledger.auditRun(runId, ROOT_DIR, tamperedJsonlPath);
      assert.equal(tamperedJsonlAudit.passed, false);
      assert.equal(tamperedJsonlAudit.checks.jsonlMatchesDb, false);
    } finally {
      ledger.close();
    }

    // Clone DB and NULL out 1 DONE step_results.output_json body -> MUST FAIL audit
    const nullBodyDb = path.join(tmpDir, `crucible-${runId}-nullbody.db`);
    fs.copyFileSync(dbPath, nullBodyDb);
    const rawDb1 = new DatabaseSync(nullBodyDb);
    rawDb1.exec("UPDATE step_results SET output_json = NULL WHERE rowid = (SELECT rowid FROM step_results WHERE status = 'DONE' LIMIT 1);");
    rawDb1.close();
    const auditNullBody = new CrucibleLedger(nullBodyDb);
    try {
      const rep = auditNullBody.auditRun(runId, ROOT_DIR, jsonlPath);
      assert.equal(rep.passed, false);
      assert.equal(rep.checks.resultHashInvariant, false);
    } finally {
      auditNullBody.close();
    }

    // Clone DB and DELETE 1 DONE step_results row -> MUST FAIL audit
    const deletedRowDb = path.join(tmpDir, `crucible-${runId}-deleted.db`);
    fs.copyFileSync(dbPath, deletedRowDb);
    const rawDb2 = new DatabaseSync(deletedRowDb);
    rawDb2.exec("DELETE FROM step_results WHERE rowid = (SELECT rowid FROM step_results WHERE status = 'DONE' LIMIT 1);");
    rawDb2.close();
    const auditDeletedRow = new CrucibleLedger(deletedRowDb);
    try {
      const rep = auditDeletedRow.auditRun(runId, ROOT_DIR, jsonlPath);
      assert.equal(rep.passed, false);
      assert.equal(rep.checks.resultHashInvariant, false);
    } finally {
      auditDeletedRow.close();
    }
  } finally {
    deleteCandidateBranches(runId.slice(0, 12));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Morning Report timing: separates activeWorkSec vs downtimeSec and processRestarts vs promptInteractions", () => {
  const baseEv = (over: Partial<LedgerEvent>): LedgerEvent => ({
    runId: "timing-test-1234",
    seq: 1,
    utc: "2026-12-17T00:00:00.000Z",
    monoElapsedS: 0,
    role: "system",
    itemId: null,
    key: null,
    phase: "RUN_START",
    inputHash: null,
    outputHash: null,
    result: { mode: "judge", baseSha: "abcdef1234567" },
    error: null,
    humanIntervention: false,
    epoch: 1,
    elapsedMs: 0,
    ...over,
  });

  // Epoch 1: 10s active (00:00:00 -> 00:00:10), then 60s downtime, Epoch 2: 12s active (00:01:10 -> 00:01:22)
  const events: LedgerEvent[] = [
    baseEv({ seq: 1, utc: "2026-12-17T00:00:00.000Z", monoElapsedS: 0.0, epoch: 1, phase: "RUN_START" }),
    baseEv({ seq: 2, utc: "2026-12-17T00:00:10.000Z", monoElapsedS: 10.0, epoch: 1, role: "scout", phase: "DONE", result: { kind: "mutation", scoutStatus: "survived" } }),
    baseEv({ seq: 3, utc: "2026-12-17T00:01:10.000Z", monoElapsedS: 0.0, epoch: 2, phase: "RUN_RESUME" }),
    baseEv({ seq: 4, utc: "2026-12-17T00:01:22.000Z", monoElapsedS: 12.0, epoch: 2, phase: "RUN_COMPLETE" }),
  ];

  const model = buildMorningReportModel(events, "runs/timing-test-1234.jsonl");
  assert.equal(Math.round(model.wallSpanSec), 82);
  assert.equal(Math.round(model.activeWorkSec), 22);
  assert.equal(Math.round(model.downtimeSec), 60);
  assert.equal(model.processRestarts, 1);
  assert.equal(model.promptInteractions, 0);

  const html = renderMorningReportHtml(model);
  assert.ok(html.includes("22s"), "Active work seconds should render");
  assert.ok(html.includes("1m 0s downtime"), "Downtime should render separately from active work");
  assert.ok(html.includes("1 Restart"), "Process restarts must not be labeled as Kills");
  assert.ok(!html.includes("1 Kill"), "Must not label RUN_RESUME as Kill");
});
