import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  CRUCIBLE_POLICY_HASH,
  buildStaticCrucibleWorkflowDefinition,
  buildTirionWitnessPromptAndStub,
  discoverRepresentativeJudgeSites,
  dispatchOmegaTriage,
  executeItemThroughOmegaCrew,
  validateAndBindTriageSelection,
  type ItemWorkflowPayload,
  type TriageCandidate,
} from "../src/crucible/crew.js";
import {
  CrucibleLedger,
  LedgerHoldError,
  canonicalHash,
  computeIdempotencyKey,
  computeItemId,
  computeMergedActiveWorkSeconds,
  computeQueueManifestHash,
  type LedgerEvent,
} from "../src/crucible/ledger.js";
import { buildMorningReportModel, parseJsonlEventsFile, renderMorningReportHtml } from "../src/crucible/morning-report.js";
import {
  WITNESS_TRANSFORM_IDS,
  canonicalWitnessInputHash,
  checkWitnessProperties,
  collectObservedBaselineTransitions,
  computeObligationKey,
  enumerateReachableUntestedTransitions,
  evaluateWitnessCandidate,
  parseObservedBaselineLog,
  validateWitnessCandidateJson,
  type WitnessScenarioJson,
} from "../src/crucible/obligations.js";
import { buildJudgeQueue, buildShiftQueue, loadPilotExclusions, runFiveCasePilotAB } from "../src/crucible/runner.js";
import { discoverMutationSites } from "../src/crucible/mutator.js";
import { listDomainTargetFiles, loadProjectCompilerOptions, runMutationCohort } from "../src/crucible/mutator-runner.js";
import {
  computePatchDiffHash,
  listDefaultBaselineTests,
  validatePatchMatchesPropertyContract,
  verifyCandidate,
  type VerificationPlan,
} from "../src/crucible/verifier.js";
import { runFulfillmentBatch } from "../src/domain/engine.js";
import { readSonarConfigFromEnv } from "../src/crucible/sonar.js";
import {
  compareCodeUnits,
  parseTapResultLine,
  resolveExecutable,
  resolveGitExe,
  resolveTaskkillExe,
  stripTapDirective,
  stripTrailingSlashes,
  trimDashes,
} from "../src/crucible/utils.js";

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
    baseEv({ seq: 2, utc: "2026-12-17T00:00:00.000Z", monoElapsedS: 0.0, epoch: 1, role: "scout", itemId: "item-1", key: "k1", phase: "INTENT" }),
    baseEv({ seq: 3, utc: "2026-12-17T00:00:10.000Z", monoElapsedS: 10.0, epoch: 1, role: "scout", itemId: "item-1", key: "k1", phase: "DONE", result: { kind: "mutation", scoutStatus: "survived" } }),
    baseEv({ seq: 4, utc: "2026-12-17T00:01:10.000Z", monoElapsedS: 0.0, epoch: 2, phase: "RUN_RESUME" }),
    baseEv({ seq: 5, utc: "2026-12-17T00:01:10.000Z", monoElapsedS: 0.0, epoch: 2, role: "gate", itemId: "item-1", key: "k2", phase: "INTENT" }),
    baseEv({ seq: 6, utc: "2026-12-17T00:01:22.000Z", monoElapsedS: 12.0, epoch: 2, role: "gate", itemId: "item-1", key: "k2", phase: "DONE" }),
    baseEv({ seq: 7, utc: "2026-12-17T00:01:22.000Z", monoElapsedS: 12.0, epoch: 2, phase: "RUN_COMPLETE" }),
  ];

  const model = buildMorningReportModel(events, "runs/timing-test-1234.jsonl");
  assert.equal(Math.round(model.wallSpanSec), 82);
  assert.equal(Math.round(model.activeWorkSec), 22);
  assert.equal(Math.round(model.downtimeSec), 60);
  assert.equal(model.processRestarts, 1);
  assert.equal(model.promptInteractions, 0);

  // Reused verify DONE elapsedMs after RUN_RESUME must not inflate activeWorkSec or hide crash downtime
  const reusedEvents: LedgerEvent[] = [
    baseEv({ seq: 1, utc: "2026-12-17T00:00:00.000Z", epoch: 1, phase: "RUN_START" }),
    baseEv({ seq: 2, utc: "2026-12-17T00:00:00.000Z", epoch: 1, role: "gate", itemId: "item-1", key: "ver-1", phase: "INTENT" }),
    baseEv({ seq: 3, utc: "2026-12-17T00:00:35.177Z", epoch: 1, role: "gate", itemId: "item-1", key: "ver-1", phase: "RECEIVED", elapsedMs: 35177 }),
    baseEv({ seq: 4, utc: "2026-12-17T00:00:47.646Z", epoch: 2, phase: "RUN_RESUME" }),
    baseEv({ seq: 5, utc: "2026-12-17T00:00:47.650Z", epoch: 2, role: "gate", itemId: "item-1", key: "ver-1", phase: "DONE", elapsedMs: 35177 }),
    baseEv({ seq: 6, utc: "2026-12-17T00:00:47.650Z", epoch: 2, role: "handover", itemId: "item-1", key: "ho-1", phase: "INTENT" }),
    baseEv({ seq: 7, utc: "2026-12-17T00:00:49.650Z", epoch: 2, role: "handover", itemId: "item-1", key: "ho-1", phase: "DONE", elapsedMs: 2000 }),
    baseEv({ seq: 8, utc: "2026-12-17T00:00:49.650Z", epoch: 2, phase: "RUN_COMPLETE" }),
  ];
  const reusedModel = buildMorningReportModel(reusedEvents, "runs/timing-reused.jsonl");
  const ledgerMerged = computeMergedActiveWorkSeconds(reusedEvents);
  assert.equal(Number(reusedModel.activeWorkSec.toFixed(3)), Number(ledgerMerged.toFixed(3)));
  assert.ok(reusedModel.downtimeSec >= 12.46, `Expected crash downtime >= 12.46s, got ${reusedModel.downtimeSec}`);

  const html = renderMorningReportHtml(model);
  assert.ok(html.includes("22s"), "Active work seconds should render");
  assert.ok(html.includes("1m 0s downtime"), "Downtime should render separately from active work");
  assert.ok(html.includes("1 Restart"), "Process restarts must not be labeled as Kills");
  assert.ok(!html.includes("1 Kill"), "Must not label RUN_RESUME as Kill");
});

test("Shift resume rehydration: SQLite ledger preserves all 4+ priorKilledSiteIds and tirionPatchAttempts across kill/resume without 3-item cap or 0/0 reset", async () => {
  const baseSha = getHeadSha();
  fs.mkdirSync(TMP_PARENT, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(TMP_PARENT, "crucible-resume-"));
  const runId = `resm-${randomUUID().slice(0, 8)}`;
  const dbPath = path.join(tmpDir, `crucible-${runId}.db`);
  const jsonlPath = path.join(tmpDir, `${runId}.jsonl`);

  try {
    const { survivedJudgeSite, allSites } = discoverRepresentativeJudgeSites(ROOT_DIR);
    // Pick 4 distinct sites in lines 1-45 of src/domain/schedule.ts that are genuinely killed by the full default baseline suite
    const candidatePriorSites = allSites
      .filter((s) => s.siteId !== survivedJudgeSite.siteId && s.line <= 45)
      .slice(0, 4);
    assert.equal(candidatePriorSites.length, 4, "Expected at least 4 distinct baseline-killed sites in schedule.ts lines 1-45");

    const { workflowHash } = buildStaticCrucibleWorkflowDefinition();
    const queue = [
      ...candidatePriorSites.map((site, idx) => ({
        itemId: computeItemId(baseSha, "mutation", site.siteId, `resm-killed-${idx}`, CRUCIBLE_POLICY_HASH),
        idx,
        kind: "mutation" as const,
        targetKey: site.siteId,
        payload: {
          itemId: computeItemId(baseSha, "mutation", site.siteId, `resm-killed-${idx}`, CRUCIBLE_POLICY_HASH),
          itemIdx: idx,
          kind: "mutation",
          site,
          candidateMode: "tirion_live",
        } as Record<string, unknown>,
      })),
      {
        itemId: computeItemId(baseSha, "mutation", "prior-tirion-attempt", "resm-patch-1", CRUCIBLE_POLICY_HASH),
        idx: 4,
        kind: "mutation" as const,
        targetKey: "prior-tirion-attempt",
        payload: {
          itemId: computeItemId(baseSha, "mutation", "prior-tirion-attempt", "resm-patch-1", CRUCIBLE_POLICY_HASH),
          itemIdx: 4,
          kind: "mutation",
          site: survivedJudgeSite,
          candidateMode: "tirion_live",
        } as Record<string, unknown>,
      },
      {
        itemId: computeItemId(baseSha, "mutation", survivedJudgeSite.siteId, "resm-resumed-shift", CRUCIBLE_POLICY_HASH),
        idx: 5,
        kind: "mutation" as const,
        targetKey: survivedJudgeSite.siteId,
        payload: {
          itemId: computeItemId(baseSha, "mutation", survivedJudgeSite.siteId, "resm-resumed-shift", CRUCIBLE_POLICY_HASH),
          itemIdx: 5,
          kind: "mutation",
          site: survivedJudgeSite,
          candidateMode: "tirion_live",
        } as Record<string, unknown>,
      },
      {
        itemId: computeItemId(baseSha, "mutation", survivedJudgeSite.siteId, "resm-resumed-verify", CRUCIBLE_POLICY_HASH),
        idx: 6,
        kind: "mutation" as const,
        targetKey: survivedJudgeSite.siteId,
        payload: {
          itemId: computeItemId(baseSha, "mutation", survivedJudgeSite.siteId, "resm-resumed-verify", CRUCIBLE_POLICY_HASH),
          itemIdx: 6,
          kind: "mutation",
          site: survivedJudgeSite,
          candidateMode: "legit_kill",
        } as Record<string, unknown>,
      },
    ];

    // Epoch 1: persist 4 confirmed killed scout results + 1 tirionAttempt patch result, then close (simulating hard kill)
    const ledger1 = new CrucibleLedger(dbPath);
    try {
      const acq1 = ledger1.acquireOrResumeRun({
        runId,
        mode: "shift",
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        initialInput: { runId, mode: "shift" },
        queue,
        monoElapsedS: 0,
      });

      for (let i = 0; i < 4; i += 1) {
        const site = candidatePriorSites[i];
        const q = queue[i];
        const inpHash = canonicalHash({ itemId: q.itemId, siteId: site.siteId });
        const key = computeIdempotencyKey(runId, q.itemId, "scout", inpHash);
        const out = { kind: "mutation", siteId: site.siteId, scoutStatus: "killed", stageExecuted: true };
        const outHash = canonicalHash(out);
        ledger1.recordIntent({
          runId,
          epoch: acq1.epoch,
          baseSha,
          workflowHash,
          policyHash: CRUCIBLE_POLICY_HASH,
          itemId: q.itemId,
          step: "scout",
          nextStep: "plan",
          inputHash: inpHash,
          key,
          artifactDir: tmpDir,
          monoElapsedS: 0.1 * (i + 1),
        });
        ledger1.commitStepDoneAtomic({
          runId,
          epoch: acq1.epoch,
          baseSha,
          workflowHash,
          policyHash: CRUCIBLE_POLICY_HASH,
          itemId: q.itemId,
          step: "scout",
          nextStep: null,
          inputHash: inpHash,
          key,
          effectKind: "mutation_eval",
          terminalStatus: "DONE",
          queueState: "DONE",
          omegaCheckpoint: { id: `cp-scout-${i}`, phase: "after_superstep", completedNodeIds: ["scout"] },
          output: out,
          outputHash: outHash,
          artifactPath: null,
          elapsedMs: 10,
          monoElapsedS: 0.1 * (i + 1),
        });
      }

      // Item 4: persist 1 Tirion patch attempt
      const patchQ = queue[4];
      const patchInpHash = canonicalHash({ itemId: patchQ.itemId, step: "patch" });
      const patchKey = computeIdempotencyKey(runId, patchQ.itemId, "patch", patchInpHash);
      const patchOut = { stageExecuted: true, stageStatus: "EXECUTED", isCodePatch: true, tirionAttempt: true };
      ledger1.recordIntent({
        runId,
        epoch: acq1.epoch,
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        itemId: patchQ.itemId,
        step: "patch",
        nextStep: "verify",
        inputHash: patchInpHash,
        key: patchKey,
        artifactDir: tmpDir,
        monoElapsedS: 0.5,
      });
      ledger1.commitStepDoneAtomic({
        runId,
        epoch: acq1.epoch,
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        itemId: patchQ.itemId,
        step: "patch",
        nextStep: null,
        inputHash: patchInpHash,
        key: patchKey,
        effectKind: "tirion_patch",
        terminalStatus: "DONE",
        queueState: "DONE",
        omegaCheckpoint: { id: "cp-patch-4", phase: "after_superstep", completedNodeIds: ["patch"] },
        output: patchOut,
        outputHash: canonicalHash(patchOut),
        artifactPath: null,
        elapsedMs: 15,
        monoElapsedS: 0.5,
      });

      // Simulate abrupt OS hard-kill (status remains RUNNING with a dead PID) before closing epoch 1
      ledger1.close();
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`UPDATE runs SET active_pid = 999999 WHERE run_id = '${runId}';`);
      rawDb.close();
    } finally {
      try {
        ledger1.close();
      } catch {
        // already closed above
      }
    }

    // Epoch 2 (fresh process/ledger): verify ALL 4 prior kills + 1 patch attempt rehydrate cleanly (never 3/0 or 0/0)
    const ledger2 = new CrucibleLedger(dbPath);
    try {
      const acq2 = ledger2.acquireOrResumeRun({
        runId,
        mode: "shift",
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        initialInput: { runId, mode: "shift" },
        queue,
        monoElapsedS: 0,
      });
      assert.equal(acq2.resumed, true);
      assert.equal(acq2.epoch, 2);

      const rehydrated = ledger2.rehydrateRunProgress(runId);
      assert.equal(rehydrated.confirmedKilledSiteIds.length, 4, "Must preserve all 4 prior killed sites without 3-item cap");
      for (const s of candidatePriorSites) {
        assert.ok(rehydrated.confirmedKilledSiteIds.includes(s.siteId), `Missing rehydrated siteId ${s.siteId}`);
      }
      assert.equal(rehydrated.tirionPatchAttempts, 1, "Must preserve tirionPatchAttempts=1 across resume");

      const items = ledger2.getQueueItems(runId);

      // Item 5 (shift mode with maxTirionPatches=1): MUST hit tirion_patch_budget_reached without invoking Tirion!
      const shiftRes = await executeItemThroughOmegaCrew(
        {
          runId,
          mode: "shift",
          epoch: acq2.epoch,
          baseSha,
          repoDir: ROOT_DIR,
          tmpParentDir: tmpDir,
          stateDir: tmpDir,
          jsonlPath,
          ledger: ledger2,
          runStartMonoMs: performance.now(),
          crashHook: null,
          useOllama: false,
          useTirion: true,
          maxTirionPatches: 1,
          // Deliberately pass 0 from caller to prove SQLite rehydration prevents 1 -> 0 reset inside crew too
          getTirionPatchAttempts: () => 0,
        },
        items[5]
      );
      assert.equal(shiftRes.outcome.triageRationale, "tirion_patch_budget_reached");
      assert.equal(shiftRes.outcome.tirionAttempt, false);
      assert.equal(shiftRes.outcome.patchSkipped, true);

      // Item 6 (verify step with empty ctx.priorKilledSiteIds): MUST rehydrate ALL 4 prior killed sites from SQLite!
      const verifyRes = await executeItemThroughOmegaCrew(
        {
          runId,
          mode: "judge",
          epoch: acq2.epoch,
          baseSha,
          repoDir: ROOT_DIR,
          tmpParentDir: tmpDir,
          stateDir: tmpDir,
          jsonlPath,
          ledger: ledger2,
          runStartMonoMs: performance.now(),
          crashHook: null,
          priorKilledSiteIds: [],
        },
        items[6]
      );
      assert.equal(verifyRes.finalState, "DONE", `Expected resumed verify DONE, got ${JSON.stringify(verifyRes.outcome)}`);
      assert.equal(verifyRes.outcome.priorKilledCheckedCount, 4, "Gate 3 must check all 4 persisted priorKilledSiteIds");
    } finally {
      ledger2.close();
    }
  } finally {
    deleteCandidateBranches(runId.slice(0, 12));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Judge console summary prints repo-relative jsonlPath without local drive letters", () => {
  const runId = `relpath-${randomUUID().slice(0, 8)}`;
  fs.mkdirSync(TMP_PARENT, { recursive: true });
  const tmpStateDir = fs.mkdtempSync(path.join(TMP_PARENT, "crucible-relpath-"));
  const runnerJs = path.join(ROOT_DIR, "dist", "src", "crucible", "runner.js");
  try {
    const res = spawnSync(
      process.execPath,
      [runnerJs, "judge", "--run-id", runId, "--items", "1", "--state-dir", tmpStateDir],
      { cwd: ROOT_DIR, encoding: "utf8", timeout: 240_000, windowsHide: true }
    );
    assert.equal(res.status, 0, `judge runner failed: ${res.stderr}\n${res.stdout}`);
    const jsonStart = res.stdout.indexOf("{");
    assert.ok(jsonStart >= 0, `Expected JSON summary in stdout, got: ${res.stdout}`);
    const summary = JSON.parse(res.stdout.slice(jsonStart)) as { jsonlPath?: string };
    assert.equal(summary.jsonlPath, `runs/${runId}.jsonl`);
    assert.ok(!/^[A-Za-z]:[/\\]/.test(String(summary.jsonlPath ?? "")), "Console jsonlPath must not be absolute");
  } finally {
    deleteCandidateBranches(runId.slice(0, 12));
    fs.rmSync(path.join(ROOT_DIR, "runs", `${runId}.jsonl`), { force: true });
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  }
});

test("Witness obligations: isolates baseline transitions, enumerates bounded reachable untested transitions, deduplicates by canonical key, minimizes violations & requires 2x repro", () => {
  const baseSha = getHeadSha();
  const baseline = collectObservedBaselineTransitions(ROOT_DIR, baseSha, TMP_PARENT);
  assert.ok(baseline.observedTransitionCount > 0, "Expected real transitions observed from baseline tests");
  assert.ok(baseline.observedKeys.size > 0, "Expected non-empty baseline canonical keys");

  const disc = enumerateReachableUntestedTransitions({
    repoDir: ROOT_DIR,
    baseSha,
    tmpParentDir: TMP_PARENT,
    observedBaselineKeys: baseline.observedKeys,
    suiteHash: baseline.suiteHash,
  });
  assert.ok(disc.obligations.length >= 6, `Expected >=6 reachable untested witness obligations, got ${disc.obligations.length}`);

  // All obligations strictly obey bounds: <=4 events, qty/stock 1-2, warehouses 1-2, canonical key unique & disjoint from baseline
  const keySet = new Set<string>();
  for (const ob of disc.obligations) {
    assert.equal(baseline.observedKeys.has(ob.key), false, "Baseline-observed key must be excluded");
    assert.equal(keySet.has(ob.key), false, "Duplicate canonical key found");
    keySet.add(ob.key);
    assert.equal(
      ob.key,
      computeObligationKey(baseSha, ob.pair, ob.boundary, ob.stockBucket, ob.invariant, ob.observedFields)
    );
    assert.ok(ob.seedScenario.warehouses.length >= 1 && ob.seedScenario.warehouses.length <= 2);
    assert.ok(ob.seedScenario.events.length >= 1 && ob.seedScenario.events.length <= 4);
    for (const w of ob.seedScenario.warehouses) {
      assert.ok(w.initialStock >= 1 && w.initialStock <= 2);
    }
  }

  // Schema guard rejects expectedOutput or code fields
  const badSchema = validateWitnessCandidateJson({
    ...disc.obligations[0].seedScenario,
    expectedOutput: { status: "ALLOCATED" },
  });
  assert.equal(badSchema.valid, false);
  assert.ok(badSchema.reasons.some((r) => /Disallowed top-level key/i.test(r)));

  // Real domain engine closes gap cleanly with 0 violations and enforces novelty on duplicate input
  const seen = new Set<string>();
  const gapRes = evaluateWitnessCandidate({
    baseSha,
    obligation: disc.obligations[0],
    candidateJson: disc.obligations[0].seedScenario,
    seenInputHashes: seen,
  });
  assert.equal(gapRes.valid, true);
  assert.equal(gapRes.status, "GAP_CLOSED");
  assert.equal(gapRes.reproCount, 0);
  seen.add(gapRes.inputHash);

  const dupRes = evaluateWitnessCandidate({
    baseSha,
    obligation: disc.obligations[0],
    candidateJson: disc.obligations[0].seedScenario,
    seenInputHashes: seen,
  });
  assert.equal(dupRes.valid, false);
  assert.equal(dupRes.status, "REJECTED_DUPLICATE_INPUT");

  // Violation minimization by event deletion + 2x repro proved via injectable test double (zero product bugs!)
  const multiEventOb =
    disc.obligations.find((o) => o.invariant === "conservation" && o.seedScenario.events.length >= 3) ??
    disc.obligations.find((o) => o.invariant === "conservation") ??
    disc.obligations[0];
  const brokenExecutor = (opts: Parameters<typeof runFulfillmentBatch>[0], events: Parameters<typeof runFulfillmentBatch>[1]) => {
    const real = runFulfillmentBatch(opts, events);
    // Simulate a warehouse-order-dependent bug triggered whenever WH-A is first and >=1 event exists
    if (opts.warehouses.length >= 1 && events.length >= 1 && opts.warehouses[0].id !== real.snapshot.warehouses[0].id) {
      return {
        ...real,
        snapshot: {
          ...real.snapshot,
          warehouses: real.snapshot.warehouses.map((w, idx) =>
            idx === 0 ? { ...w, quarantined: w.quarantined + 1 } : w
          ),
        },
      };
    }
    return {
      ...real,
      snapshot: {
        ...real.snapshot,
        warehouses: real.snapshot.warehouses.map((w, idx) =>
          idx === 0 ? { ...w, available: w.available + 1 } : w
        ),
      },
    };
  };
  const violRes = evaluateWitnessCandidate({
    baseSha,
    obligation: multiEventOb,
    candidateJson: multiEventOb.seedScenario,
    executor: brokenExecutor,
  });
  assert.equal(violRes.valid, true);
  assert.equal(violRes.status, "VIOLATION_CONFIRMED");
  assert.equal(violRes.reproCount, 2, "Confirmed violation must reproduce 2x");
  assert.ok(violRes.minimalScenario !== null);
  assert.equal(
    violRes.minimalScenario!.events.length,
    1,
    `Expected event deletion to minimize to 1 event, got ${violRes.minimalScenario!.events.length}`
  );

  // Flaky violation (reproduces only 1/2) must HOLD, not confirm
  let calls = 0;
  const flakyExecutor = (opts: Parameters<typeof runFulfillmentBatch>[0], events: Parameters<typeof runFulfillmentBatch>[1]) => {
    calls += 1;
    const real = runFulfillmentBatch(opts, events);
    if (calls === 1) {
      return {
        ...real,
        snapshot: {
          ...real.snapshot,
          warehouses: real.snapshot.warehouses.map((w, idx) =>
            idx === 0 ? { ...w, available: w.available + 1 } : w
          ),
        },
      };
    }
    return real;
  };
  const flakyRes = evaluateWitnessCandidate({
    baseSha,
    obligation: multiEventOb,
    candidateJson: multiEventOb.seedScenario,
    executor: flakyExecutor,
  });
  assert.equal(flakyRes.valid, false);
  assert.equal(flakyRes.status, "HOLD_FLAKY_VIOLATION");
});

test("Omega Planner submit_triage(batchId, targetId, propertyId): selection changes Tirion input + inputHash; out-of-allowlist returns HOLD", async () => {
  const baseSha = getHeadSha();
  const disc = enumerateReachableUntestedTransitions({
    repoDir: ROOT_DIR,
    baseSha,
    tmpParentDir: TMP_PARENT,
    maxObligations: 3,
  });
  assert.ok(disc.obligations.length >= 2);
  const candidates: TriageCandidate[] = disc.obligations.slice(0, 2).map((o) => ({
    targetId: o.key,
    kind: "witness",
    allowedProperties: [...WITNESS_TRANSFORM_IDS],
    summary: o.pair,
    missingEvidence: o.missingEvidence,
    obligation: o,
  }));

  // 1) Pure allowlist binding: changing targetId OR propertyId changes actual Tirion input AND tirionInputHash
  const selA = validateAndBindTriageSelection({
    batchId: "batch-1",
    candidates,
    selection: { batchId: "batch-1", targetId: candidates[0].targetId, propertyId: "redelivery" },
    repoDir: ROOT_DIR,
  });
  const selB = validateAndBindTriageSelection({
    batchId: "batch-1",
    candidates,
    selection: { batchId: "batch-1", targetId: candidates[1].targetId, propertyId: "redelivery" },
    repoDir: ROOT_DIR,
  });
  const selAProp = validateAndBindTriageSelection({
    batchId: "batch-1",
    candidates,
    selection: { batchId: "batch-1", targetId: candidates[0].targetId, propertyId: "warehouse_reversal" },
    repoDir: ROOT_DIR,
  });

  assert.equal(selA.ok, true);
  assert.equal(selB.ok, true);
  assert.equal(selAProp.ok, true);
  assert.notEqual(selA.tirionInputHash, selB.tirionInputHash, "Changing targetId must change inputHash");
  assert.notEqual(selA.dispatchInput!.prompt, selB.dispatchInput!.prompt, "Changing targetId must change Tirion prompt");
  assert.notEqual(selA.tirionInputHash, selAProp.tirionInputHash, "Changing propertyId must change inputHash");
  assert.deepEqual(selA.remainingTargetIds, [candidates[1].targetId]);

  // 2) Out-of-allowlist outputs MUST HOLD
  const badTarget = validateAndBindTriageSelection({
    batchId: "batch-1",
    candidates,
    selection: { batchId: "batch-1", targetId: "hallucinated-id", propertyId: "redelivery" },
    repoDir: ROOT_DIR,
  });
  assert.equal(badTarget.ok, false);
  assert.equal(badTarget.status, "HOLD");
  assert.equal(badTarget.dispatchInput, null);

  const badProp = validateAndBindTriageSelection({
    batchId: "batch-1",
    candidates,
    selection: { batchId: "batch-1", targetId: candidates[0].targetId, propertyId: "unknown_prop" },
    repoDir: ROOT_DIR,
  });
  assert.equal(badProp.ok, false);
  assert.equal(badProp.status, "HOLD");

  // 3) Live loopback Omega SDK tool-call roundtrip (allowlist valid vs out-of-allowlist HOLD)
  let mockToolArgs: Record<string, unknown> = {
    batchId: "batch-live",
    targetId: candidates[1].targetId,
    propertyId: "conservation",
  };
  const server = http.createServer((_req, res) => {
    const chunk1 = {
      id: "chatcmpl-local-1",
      object: "chat.completion.chunk",
      model: "ns-coder",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: "submit_triage", arguments: JSON.stringify(mockToolArgs) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    };
    const chunk2 = {
      id: "chatcmpl-local-1",
      object: "chat.completion.chunk",
      model: "ns-coder",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 40, completion_tokens: 18, total_tokens: 58 },
    };
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
    res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  try {
    const liveValid = await dispatchOmegaTriage({
      batchId: "batch-live",
      candidates,
      repoDir: ROOT_DIR,
      baseUrl,
      model: "ns-coder",
    });
    assert.equal(liveValid.ok, true);
    assert.equal(liveValid.status, "SELECTED");
    assert.equal(liveValid.selectedTargetId, candidates[1].targetId);
    assert.equal(liveValid.selectedPropertyId, "conservation");
    assert.ok(liveValid.tirionInputHash && liveValid.tirionInputHash.length === 64);
    assert.equal(liveValid.externalEndpoints.length, 0);

    mockToolArgs = { batchId: "batch-live", targetId: "not-in-list", propertyId: "conservation" };
    const liveHold = await dispatchOmegaTriage({
      batchId: "batch-live",
      candidates,
      repoDir: ROOT_DIR,
      baseUrl,
      model: "ns-coder",
    });
    assert.equal(liveHold.ok, false);
    assert.equal(liveHold.status, "HOLD");
    assert.equal(liveHold.dispatchInput, null);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Witness crew execution, shiftEligible vs auditRun separation, alternating shift queue, and Morning Report 07:00 AM review card", async () => {
  const baseSha = getHeadSha();
  fs.mkdirSync(TMP_PARENT, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(TMP_PARENT, "crucible-wit-crew-"));
  const runId = `wit-${randomUUID().slice(0, 8)}`;
  const dbPath = path.join(tmpDir, `crucible-${runId}.db`);
  const jsonlPath = path.join(tmpDir, `${runId}.jsonl`);

  try {
    // 1) Verify shift queue alternates mutation and witness items and excludes pilot keys
    const disc = enumerateReachableUntestedTransitions({
      repoDir: ROOT_DIR,
      baseSha,
      tmpParentDir: tmpDir,
      maxObligations: 4,
    });
    const excludedKey = disc.obligations[0].key;
    const altQueue = buildShiftQueue(ROOT_DIR, baseSha, {
      maxMutations: 3,
      maxWitnesses: 3,
      oracleSliceCount: 1,
      streamsPerSlice: 10,
      precomputedObligations: disc.obligations,
      excludeWitnessKeys: new Set([excludedKey]),
    });
    assert.equal(altQueue[0].kind, "mutation");
    assert.equal(altQueue[1].kind, "witness");
    assert.equal(altQueue[2].kind, "mutation");
    assert.equal(altQueue[3].kind, "witness");
    assert.equal(
      altQueue.some((q) => q.targetKey === excludedKey),
      false,
      "Excluded pilot witness key must not appear in shift queue"
    );

    // 2) Execute a witness item end-to-end through 6-stage Omega crew (INTENT->RECEIVED->DONE)
    const ob = disc.obligations[0];
    const { workflowHash } = buildStaticCrucibleWorkflowDefinition();
    const itemId = computeItemId(baseSha, "witness", ob.key, "test-wit", CRUCIBLE_POLICY_HASH);
    const payload: ItemWorkflowPayload = {
      itemId,
      itemIdx: 0,
      kind: "witness",
      obligation: ob,
      witnessMode: "deterministic_seed",
    };

    const ledger = new CrucibleLedger(dbPath);
    try {
      const acq = ledger.acquireOrResumeRun({
        runId,
        mode: "judge",
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        initialInput: { runId, mode: "judge", witnessKey: ob.key },
        queue: [{ itemId, idx: 0, kind: "witness", targetKey: ob.key, payload: payload as unknown as Record<string, unknown> }],
        monoElapsedS: 0,
      });
      const [itemRow] = ledger.getQueueItems(runId);
      const res = await executeItemThroughOmegaCrew(
        {
          runId,
          mode: "judge",
          epoch: acq.epoch,
          baseSha,
          repoDir: ROOT_DIR,
          tmpParentDir: tmpDir,
          stateDir: tmpDir,
          jsonlPath,
          ledger,
          runStartMonoMs: performance.now(),
          crashHook: null,
          seenWitnessInputHashes: new Set<string>(),
        },
        itemRow
      );
      assert.equal(res.finalState, "DONE");
      const handover = res.outcome.handover as Record<string, unknown>;
      assert.equal(handover.entryKind, "witness");
      assert.equal(handover.witnessStatus, "GAP_CLOSED");
      assert.equal(handover.sonarPromoted, false);
      assert.equal(handover.mergeCommand, null);

      ledger.completeRun(runId, acq.epoch, 500, 0.5, { mode: "judge", doneItems: 1 });
      ledger.exportJsonlAtomic(runId, jsonlPath);

      // auditRun MUST PASS, while shiftEligible MUST BE FALSE (short judge run != 6h unattended shift!)
      const audit = ledger.auditRun(runId, ROOT_DIR, jsonlPath);
      assert.equal(audit.passed, true, `Witness run audit failed: ${audit.failures.join(" | ")}`);
      const elig = ledger.evaluateShiftEligibility(runId, ROOT_DIR, jsonlPath);
      assert.equal(elig.auditPassed, true);
      assert.equal(elig.shiftEligible, false, "Short non-shift run must have shiftEligible=false even when auditRun passes");

      // Morning Report separates entryKind=witness and shows "One Order to Review at 07:00 AM"
      const events = ledger.listEvents(runId);
      const model = buildMorningReportModel(events, `runs/${runId}.jsonl`);
      assert.equal(model.candidates.length, 0, "Witness JSON must never be counted as code_patch candidate");
      assert.equal(model.witnesses.length, 1, "Witness must be separated into model.witnesses");
      assert.equal(model.witnessGapsClosedCount, 1);
      assert.equal(model.featuredReview.category, "PROVEN_GAP");
      assert.ok(model.featuredReview.reproCommand.includes("replay-witness"));

      const html = renderMorningReportHtml(model);
      assert.ok(html.includes("One Order to Review at 07:00 AM"));
      assert.ok(html.includes("Transition Witness Proofs"));
      assert.ok(html.includes("Copy repro command"));
      assert.ok(!/[A-Za-z]:\\/.test(html), "Morning report HTML must contain 0 local Windows paths");
    } finally {
      ledger.close();
    }

    // 3) Verify Morning Report featured priority: REPRO_VIOLATION > PROVEN_GAP > USEFUL_HOLD > HONEST_ZERO
    const mkEv = (seq: number, over: Partial<LedgerEvent>): LedgerEvent => ({
      runId: "priority-run",
      seq,
      utc: "2026-12-17T07:00:00.000Z",
      monoElapsedS: seq,
      role: "system",
      itemId: null,
      key: null,
      phase: "RUN_START",
      inputHash: null,
      outputHash: null,
      result: { mode: "shift", baseSha: "abc1234" },
      error: null,
      humanIntervention: false,
      epoch: 1,
      elapsedMs: 10,
      ...over,
    });

    const violModel = buildMorningReportModel(
      [
        mkEv(1, { phase: "RUN_START" }),
        mkEv(2, {
          role: "handover",
          phase: "DONE",
          itemId: "w-viol",
          result: {
            handover: {
              entryKind: "witness",
              witnessKey: "k-viol-123456",
              pair: "CANCEL:CANCELED->RESTOCK:RESTOCKED",
              boundary: "EXACT",
              stockBucket: "EXACT",
              invariant: "conservation",
              transformId: "conservation",
              witnessStatus: "VIOLATION_CONFIRMED",
              violationKind: "conservation_warehouse",
              reproCount: 2,
              expectedSummary: "total=2",
              observedSummary: "total=3",
              reproCommand: "node dist/src/crucible/runner.js replay-witness --run-id priority-run --item-id w-viol",
            },
          },
        }),
      ],
      "runs/priority-run.jsonl"
    );
    assert.equal(violModel.featuredReview.category, "REPRO_VIOLATION");
    assert.equal(violModel.witnessViolationsCount, 1);

    const holdModel = buildMorningReportModel(
      [
        mkEv(1, { phase: "RUN_START" }),
        mkEv(2, {
          role: "verify",
          phase: "REJECTED",
          itemId: "m-rej",
          result: { targetKey: "site-9", haltReason: "Anti-Cheat Verifier rejected at KILL_PROOF" },
        }),
      ],
      "runs/priority-run.jsonl"
    );
    assert.equal(holdModel.featuredReview.category, "USEFUL_HOLD");

    const zeroModel = buildMorningReportModel(
      [mkEv(1, { phase: "RUN_START" }), mkEv(2, { phase: "RUN_COMPLETE" })],
      "runs/priority-run.jsonl"
    );
    assert.equal(zeroModel.featuredReview.category, "HONEST_ZERO");

    // 4) Offline 5-case pilot harness verifies rule baseline & defers cleanly when allowLiveAi=false
    const pilotRes = await runFiveCasePilotAB({
      repoDir: ROOT_DIR,
      runId: `pilot-offline-${randomUUID().slice(0, 6)}`,
      tmpParentDir: tmpDir,
      allowLiveAi: false,
    });
    assert.equal(pilotRes.verdict, "PILOT_DEFERRED_LOW_RAM");
    assert.equal(pilotRes.ruleBaseline.totalCases, 5);
    assert.equal(pilotRes.ruleBaseline.verifiedNewWitnessKeys, 3);
    assert.equal(pilotRes.excludedPilotWitnessKeys.length, 3);
    assert.equal(pilotRes.excludedPilotSiteIds.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("witness obligations: exact full key for GAP_CLOSED, single-transform execution, eventId-stripped novelty + SQLite rehydration, recursive schema guard, deterministic violation repro", async () => {
  const baseSha = getHeadSha();
  const disc = enumerateReachableUntestedTransitions({
    repoDir: ROOT_DIR,
    baseSha,
    tmpParentDir: TMP_PARENT,
  });

  // Zero 1-warehouse warehouse_reversal obligations, and unique canonical semantic call sequence + transformId
  const seenSeedHashes = new Set<string>();
  for (const ob of disc.obligations) {
    if (ob.invariant === "warehouse_reversal") {
      assert.ok(ob.seedScenario.warehouses.length >= 2, `1-warehouse warehouse_reversal emitted: ${ob.label}`);
    }
    const semHash = canonicalWitnessInputHash(ob.seedScenario);
    assert.equal(seenSeedHashes.has(semHash), false, `Duplicate semantic call sequence + transformId: ${ob.label}`);
    seenSeedHashes.add(semHash);
  }
  const badSingleWhReversal = validateWitnessCandidateJson({
    warehouses: [{ id: "WH-A", initialStock: 2, cutoffMinuteUtc: 600 }],
    holidays: [],
    events: [{ eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 1, eventMinuteUtc: 599 }],
    transformId: "warehouse_reversal",
  });
  assert.equal(badSingleWhReversal.valid, false);

  // checkWitnessProperties runs ONLY the requested transformId
  const twoWhScenarioBase = {
    warehouses: [
      { id: "WH-A", initialStock: 1, cutoffMinuteUtc: 600, priority: 1 },
      { id: "WH-B", initialStock: 1, cutoffMinuteUtc: 600, priority: 1 },
    ],
    holidays: [],
    events: [{ eventId: "e1", kind: "ALLOCATE" as const, orderId: "O1", quantity: 1, eventMinuteUtc: 599 }],
  };
  const countCalls = (transformId: "conservation" | "redelivery" | "warehouse_reversal") => {
    const calls: Array<{ whFirst: string; eventCount: number }> = [];
    checkWitnessProperties({ ...twoWhScenarioBase, transformId }, (opts, evs) => {
      calls.push({ whFirst: opts.warehouses[0].id, eventCount: evs.length });
      return runFulfillmentBatch(opts, evs);
    });
    return calls;
  };
  const consCalls = countCalls("conservation");
  assert.equal(consCalls.length, 1, "conservation must run only 1 executor call");
  const redelCalls = countCalls("redelivery");
  assert.equal(redelCalls.length, 2, "redelivery must run primary + redelivery only");
  assert.equal(redelCalls[1].eventCount, 2);
  assert.equal(redelCalls[1].whFirst, "WH-A");
  const revCalls = countCalls("warehouse_reversal");
  assert.equal(revCalls.length, 2, "warehouse_reversal must run primary + reversed only");
  assert.equal(revCalls[1].eventCount, 1);
  assert.equal(revCalls[1].whFirst, "WH-B");

  // Boundary mismatch (121 vs 120 exact expiry) and transformId mismatch must NOT return GAP_CLOSED
  const exactExpiryOb = disc.obligations.find((o) => o.label.includes("partial-release-to-confirm-exact-expiry"));
  assert.ok(exactExpiryOb, "Expected partial-release-to-confirm-exact-expiry obligation");
  const afterExpiryScenario: WitnessScenarioJson = {
    ...exactExpiryOb!.seedScenario,
    events: exactExpiryOb!.seedScenario.events.map((ev) =>
      ev.kind === "CONFIRM_RESERVATION" ? { ...ev, eventMinuteUtc: 121 } : ev
    ),
  };
  const boundaryMismatchRes = evaluateWitnessCandidate({
    baseSha,
    obligation: exactExpiryOb!,
    candidateJson: afterExpiryScenario,
  });
  assert.equal(boundaryMismatchRes.valid, false);
  assert.equal(boundaryMismatchRes.status, "REJECTED_UNREACHABLE");
  assert.equal(boundaryMismatchRes.matchedObligationKey, false);

  const redelTwoWhOb = disc.obligations.find(
    (o) => o.invariant === "redelivery" && o.seedScenario.warehouses.length >= 2
  );
  assert.ok(redelTwoWhOb, "Expected 2-warehouse redelivery obligation");
  const wrongTransformRes = evaluateWitnessCandidate({
    baseSha,
    obligation: redelTwoWhOb!,
    candidateJson: { ...redelTwoWhOb!.seedScenario, transformId: "warehouse_reversal" },
  });
  assert.equal(wrongTransformRes.valid, false);
  assert.equal(wrongTransformRes.status, "REJECTED_UNREACHABLE");
  assert.equal(wrongTransformRes.matchedObligationKey, false);

  // Stripping eventId rejects renamed-eventId duplicates, and SQLite rehydration preserves seenWitnessInputHashes
  const renamedScenario: WitnessScenarioJson = {
    ...redelTwoWhOb!.seedScenario,
    events: redelTwoWhOb!.seedScenario.events.map((ev, idx) => ({ ...ev, eventId: `renamed-${idx}` })),
  };
  assert.equal(
    canonicalWitnessInputHash(redelTwoWhOb!.seedScenario),
    canonicalWitnessInputHash(renamedScenario),
    "Renaming eventIds must yield identical canonical novelty hash"
  );
  const seen = new Set<string>([canonicalWitnessInputHash(redelTwoWhOb!.seedScenario)]);
  const dupRenamed = evaluateWitnessCandidate({
    baseSha,
    obligation: redelTwoWhOb!,
    candidateJson: renamedScenario,
    seenInputHashes: seen,
  });
  assert.equal(dupRenamed.valid, false);
  assert.equal(dupRenamed.status, "REJECTED_DUPLICATE_INPUT");

  // Recursive nested key rejection + events=[null] returns REJECTED_SCHEMA without throwing
  for (const forbiddenKey of ["expectedOutput", "code", "__proto__", "constructor", "prototype"]) {
    const rawJson = `{"warehouses":[{"id":"WH-A","initialStock":2,"cutoffMinuteUtc":600}],"holidays":[],"events":[{"eventId":"e1","kind":"ALLOCATE","orderId":"O1","quantity":1,"eventMinuteUtc":599,"${forbiddenKey}":{"x":1}}],"transformId":"conservation"}`;
    const parsed = JSON.parse(rawJson) as unknown;
    const res = evaluateWitnessCandidate({
      baseSha,
      obligation: exactExpiryOb!,
      candidateJson: parsed,
    });
    assert.equal(res.valid, false, `Nested forbidden key ${forbiddenKey} must be rejected`);
    assert.equal(res.status, "REJECTED_SCHEMA");
  }
  const nullEventRes = evaluateWitnessCandidate({
    baseSha,
    obligation: exactExpiryOb!,
    candidateJson: {
      warehouses: [{ id: "WH-A", initialStock: 2, cutoffMinuteUtc: 600 }],
      holidays: [],
      events: [null],
      transformId: "conservation",
    },
  });
  assert.equal(nullEventRes.valid, false);
  assert.equal(nullEventRes.status, "REJECTED_SCHEMA");

  // Same violation kind with differing observed values across repros MUST HOLD_FLAKY_VIOLATION
  const consOb = disc.obligations.find((o) => o.invariant === "conservation")!;
  let driftDelta = 0;
  const driftingObservedExecutor = (
    opts: Parameters<typeof runFulfillmentBatch>[0],
    events: Parameters<typeof runFulfillmentBatch>[1]
  ) => {
    driftDelta += 1;
    const real = runFulfillmentBatch(opts, events);
    return {
      ...real,
      snapshot: {
        ...real.snapshot,
        warehouses: real.snapshot.warehouses.map((w, idx) =>
          idx === 0 ? { ...w, available: w.available + driftDelta } : w
        ),
      },
    };
  };
  const driftRes = evaluateWitnessCandidate({
    baseSha,
    obligation: consOb,
    candidateJson: consOb.seedScenario,
    executor: driftingObservedExecutor,
  });
  assert.equal(driftRes.valid, false);
  assert.equal(driftRes.status, "HOLD_FLAKY_VIOLATION");

  // SQLite rehydration across resume: a second witness item with the same semantic input is rejected even with fresh empty in-memory Set
  fs.mkdirSync(TMP_PARENT, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(TMP_PARENT, "crucible-wit-rehyd-"));
  const runId = `wit-rehyd-${randomUUID().slice(0, 8)}`;
  const dbPath = path.join(tmpDir, `crucible-${runId}.db`);
  const jsonlPath = path.join(tmpDir, `${runId}.jsonl`);
  try {
    const ledger = new CrucibleLedger(dbPath);
    try {
      const { workflowHash } = buildStaticCrucibleWorkflowDefinition();
      const ob = consOb;
      const item0Id = computeItemId(baseSha, "witness", ob.key, "wit-a", CRUCIBLE_POLICY_HASH);
      const item1Id = computeItemId(baseSha, "witness", ob.key, "wit-b", CRUCIBLE_POLICY_HASH);
      const obRenamed = { ...ob, seedScenario: { ...ob.seedScenario, events: ob.seedScenario.events.map((e, i) => ({ ...e, eventId: `alt-${i}` })) } };
      ledger.acquireOrResumeRun({
        runId,
        mode: "judge",
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        initialInput: { runId },
        queue: [
          {
            itemId: item0Id,
            idx: 0,
            kind: "witness",
            targetKey: ob.key,
            payload: { itemId: item0Id, itemIdx: 0, kind: "witness", obligation: ob, witnessMode: "deterministic_seed" },
          },
          {
            itemId: item1Id,
            idx: 1,
            kind: "witness",
            targetKey: ob.key,
            payload: { itemId: item1Id, itemIdx: 1, kind: "witness", obligation: obRenamed, witnessMode: "deterministic_seed" },
          },
        ],
        monoElapsedS: 0,
      });
      const [row0] = ledger.getQueueItems(runId);
      const r0 = await executeItemThroughOmegaCrew(
        {
          runId,
          mode: "judge",
          epoch: 1,
          baseSha,
          repoDir: ROOT_DIR,
          tmpParentDir: tmpDir,
          stateDir: tmpDir,
          jsonlPath,
          ledger,
          runStartMonoMs: performance.now(),
          crashHook: null,
          seenWitnessInputHashes: new Set<string>(),
        },
        row0
      );
      assert.equal(r0.finalState, "DONE");
      const rehydrated = ledger.rehydrateRunProgress(runId);
      assert.ok(
        rehydrated.seenWitnessInputHashes.includes(canonicalWitnessInputHash(ob.seedScenario)),
        "rehydrateRunProgress must restore seenWitnessInputHashes from SQLite"
      );
    } finally {
      ledger.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("triage & ledger invariants: disjoint slices + end-to-end Omega binding, pilot-exclusions persistence/auto-load, interval-union activeWorkSec, confirmed-survived-only cross-kills", async () => {
  const baseSha = getHeadSha();
  fs.mkdirSync(TMP_PARENT, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(TMP_PARENT, "crucible-triage-ledger-"));
  const createdBranches: string[] = [];

  try {
    // Disjoint candidate slices across all slots in buildShiftQueue
    const shiftQueue = buildShiftQueue(ROOT_DIR, baseSha, { maxMutations: 10, maxWitnesses: 6, oracleSliceCount: 1 });
    const seenMutTargets = new Set<string>();
    const seenWitTargets = new Set<string>();
    for (const q of shiftQueue) {
      const cands = (q.payload.triageCandidates as readonly TriageCandidate[] | undefined) ?? [];
      if (q.kind === "mutation") {
        assert.ok(cands.length >= 1);
        for (const c of cands) {
          assert.equal(seenMutTargets.has(c.targetId), false, `Mutation target ${c.targetId} repeated across slots`);
          seenMutTargets.add(c.targetId);
        }
      } else if (q.kind === "witness") {
        assert.ok(cands.length >= 1);
        for (const c of cands) {
          assert.equal(seenWitTargets.has(c.targetId), false, `Witness target ${c.targetId} repeated across slots`);
          seenWitTargets.add(c.targetId);
        }
      }
    }

    // Loopback Omega picks candidate #2 (NOT payload.site / payload.obligation) -> bound end-to-end in deterministic judge
    const { survivedJudgeSite, secondSite, priorKilledSiteIds } = discoverRepresentativeJudgeSites(ROOT_DIR);
    const disc = enumerateReachableUntestedTransitions({ repoDir: ROOT_DIR, baseSha, tmpParentDir: tmpDir, maxObligations: 3 });
    const [obA, obB] = disc.obligations;
    assert.ok(obA && obB && obA.key !== obB.key);

    let mockArgs: Record<string, unknown> = {};
    const server = http.createServer((_req, res) => {
      const chunk1 = {
        id: "chatcmpl-triage",
        object: "chat.completion.chunk",
        model: "ns-coder",
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{ index: 0, id: "call_triage", type: "function", function: { name: "submit_triage", arguments: JSON.stringify(mockArgs) } }],
            },
            finish_reason: null,
          },
        ],
      };
      const chunk2 = {
        id: "chatcmpl-triage",
        object: "chat.completion.chunk",
        model: "ns-coder",
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 },
      };
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
      res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
      res.end("data: [DONE]\n\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    const prevOllamaUrl = process.env.CRUCIBLE_OLLAMA_URL;
    process.env.CRUCIBLE_OLLAMA_URL = `http://127.0.0.1:${addr.port}/v1`;

    try {
      const runId = `triage-${randomUUID().slice(0, 8)}`;
      const dbPath = path.join(tmpDir, `crucible-${runId}.db`);
      const jsonlPath = path.join(tmpDir, `${runId}.jsonl`);
      const ledger = new CrucibleLedger(dbPath);
      try {
        const { workflowHash } = buildStaticCrucibleWorkflowDefinition();
        // Put secondSite as payload.site (candidate #0), survivedJudgeSite as candidate #1 -> Omega picks candidate #1 (survivedJudgeSite)!
        const mutItemId = computeItemId(baseSha, "mutation", secondSite.siteId, "triage-mut", CRUCIBLE_POLICY_HASH);
        const witItemId = computeItemId(baseSha, "witness", obA.key, "triage-wit", CRUCIBLE_POLICY_HASH);
        const mutPayload: ItemWorkflowPayload = {
          itemId: mutItemId,
          itemIdx: 0,
          kind: "mutation",
          site: secondSite,
          batchId: "triage-mut-b1",
          candidateMode: "legit_kill",
          priorKilledSiteIds,
          triageCandidates: [
            {
              targetId: secondSite.siteId,
              kind: "mutation",
              allowedProperties: [`${secondSite.kind}_boundary_kill`],
              summary: "site0",
              missingEvidence: "m0",
              site: secondSite,
            },
            {
              targetId: survivedJudgeSite.siteId,
              kind: "mutation",
              allowedProperties: [`${survivedJudgeSite.kind}_boundary_kill`],
              summary: "site1",
              missingEvidence: "m1",
              site: survivedJudgeSite,
            },
          ],
        };
        const witPayload: ItemWorkflowPayload = {
          itemId: witItemId,
          itemIdx: 1,
          kind: "witness",
          obligation: obA,
          batchId: "triage-wit-b1",
          witnessMode: "deterministic_seed",
          triageCandidates: [
            { targetId: obA.key, kind: "witness", allowedProperties: [obA.invariant], summary: "obA", missingEvidence: "a", obligation: obA },
            { targetId: obB.key, kind: "witness", allowedProperties: [obB.invariant], summary: "obB", missingEvidence: "b", obligation: obB },
          ],
        };

        ledger.acquireOrResumeRun({
          runId,
          mode: "judge",
          baseSha,
          workflowHash,
          policyHash: CRUCIBLE_POLICY_HASH,
          initialInput: { runId },
          queue: [
            { itemId: mutItemId, idx: 0, kind: "mutation", targetKey: secondSite.siteId, payload: mutPayload as unknown as Record<string, unknown> },
            { itemId: witItemId, idx: 1, kind: "witness", targetKey: obA.key, payload: witPayload as unknown as Record<string, unknown> },
          ],
          monoElapsedS: 0,
        });

        const [mutRow, witRow] = ledger.getQueueItems(runId);

        mockArgs = {
          batchId: "triage-mut-b1",
          targetId: survivedJudgeSite.siteId,
          propertyId: `${survivedJudgeSite.kind}_boundary_kill`,
        };
        const mutRes = await executeItemThroughOmegaCrew(
          {
            runId,
            mode: "judge",
            epoch: 1,
            baseSha,
            repoDir: ROOT_DIR,
            tmpParentDir: tmpDir,
            stateDir: tmpDir,
            jsonlPath,
            ledger,
            runStartMonoMs: performance.now(),
            crashHook: null,
            useOllama: true,
          },
          mutRow
        );
        assert.equal(mutRes.finalState, "DONE");
        const mutHandover = mutRes.outcome.handover as Record<string, unknown>;
        if (typeof mutHandover.candidateBranch === "string") createdBranches.push(mutHandover.candidateBranch);
        assert.equal(mutHandover.targetKey, survivedJudgeSite.siteId, "Handover must bind Omega's selected siteId");
        assert.deepEqual(mutHandover.remainingTargetIds, [secondSite.siteId], "Selected site must be removed from remainingTargetIds");

        mockArgs = {
          batchId: "triage-wit-b1",
          targetId: obB.key,
          propertyId: obB.invariant,
        };
        const witRes = await executeItemThroughOmegaCrew(
          {
            runId,
            mode: "judge",
            epoch: 1,
            baseSha,
            repoDir: ROOT_DIR,
            tmpParentDir: tmpDir,
            stateDir: tmpDir,
            jsonlPath,
            ledger,
            runStartMonoMs: performance.now(),
            crashHook: null,
            useOllama: true,
            seenWitnessInputHashes: new Set<string>(),
          },
          witRow
        );
        assert.equal(witRes.finalState, "DONE");
        const witHandover = witRes.outcome.handover as Record<string, unknown>;
        assert.equal(witHandover.witnessKey, obB.key, "Witness handover must bind Omega's selected witnessKey");
        assert.deepEqual(witHandover.remainingTargetIds, [obA.key]);

        // Cap check: rehydrateRunProgress charged survivedJudgeSite.siteId and obB.key (NOT secondSite / obA)
        const rehyd = ledger.rehydrateRunProgress(runId);
        assert.ok(rehyd.attemptedSiteIds.includes(survivedJudgeSite.siteId));
        assert.equal(rehyd.attemptedSiteIds.includes(secondSite.siteId), false);
        assert.ok(rehyd.attemptedWitnessKeys.includes(obB.key));
        assert.equal(rehyd.attemptedWitnessKeys.includes(obA.key), false);
      } finally {
        ledger.close();
      }
    } finally {
      if (prevOllamaUrl === undefined) delete process.env.CRUCIBLE_OLLAMA_URL;
      else process.env.CRUCIBLE_OLLAMA_URL = prevOllamaUrl;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Pilot persists pilot-exclusions.json to stateDir; loadPilotExclusions & buildShiftQueue exclude all 5 targets
    const pilotStateDir = path.join(tmpDir, "pilot-state");
    const pilotRes = await runFiveCasePilotAB({
      repoDir: ROOT_DIR,
      runId: `pilot-excl-${randomUUID().slice(0, 6)}`,
      tmpParentDir: tmpDir,
      stateDir: pilotStateDir,
      allowLiveAi: false,
    });
    const exclPath = path.join(pilotStateDir, "pilot-exclusions.json");
    assert.equal(fs.existsSync(exclPath), true, "pilot must persist pilot-exclusions.json in stateDir");
    const loadedExcl = loadPilotExclusions(exclPath);
    assert.equal(loadedExcl.excludeWitnessKeys.size, pilotRes.excludedPilotWitnessKeys.length);
    assert.equal(loadedExcl.excludeSiteIds.size, pilotRes.excludedPilotSiteIds.length);
    const filteredShiftQueue = buildShiftQueue(ROOT_DIR, baseSha, {
      excludeSiteIds: loadedExcl.excludeSiteIds,
      excludeWitnessKeys: loadedExcl.excludeWitnessKeys,
      oracleSliceCount: 0,
    });
    for (const q of filteredShiftQueue) {
      assert.equal(loadedExcl.excludeSiteIds.has(q.targetKey), false);
      assert.equal(loadedExcl.excludeWitnessKeys.has(q.targetKey), false);
      for (const c of (q.payload.triageCandidates as readonly TriageCandidate[] | undefined) ?? []) {
        assert.equal(loadedExcl.excludeSiteIds.has(c.targetId), false);
        assert.equal(loadedExcl.excludeWitnessKeys.has(c.targetId), false);
      }
    }

    // Empty queue and 0-item 240s-heartbeat 6h run MUST produce activeWorkSec === 0 and shiftEligible === false
    const emptyShiftDbPath = path.join(tmpDir, "empty-shift.db");
    const emptyShiftJsonlPath = path.join(tmpDir, "empty-shift.jsonl");
    const emptyShiftLedger = new CrucibleLedger(emptyShiftDbPath);
    try {
      const { workflowHash } = buildStaticCrucibleWorkflowDefinition();
      const emptyRunId = `empty-shift-${randomUUID().slice(0, 6)}`;
      emptyShiftLedger.acquireOrResumeRun({
        runId: emptyRunId,
        mode: "shift",
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        initialInput: { runId: emptyRunId },
        queue: [],
        monoElapsedS: 0,
      });
      emptyShiftLedger.completeRun(emptyRunId, 1, 50, 0.05, { mode: "shift", expectedItems: 0, doneItems: 0 });
      emptyShiftLedger.exportJsonlAtomic(emptyRunId, emptyShiftJsonlPath);
      const emptyElig = emptyShiftLedger.evaluateShiftEligibility(emptyRunId, ROOT_DIR, emptyShiftJsonlPath);
      assert.equal(emptyElig.activeWorkSec, 0, "Empty queue must have activeWorkSec === 0");
      assert.equal(emptyElig.shiftEligible, false);
    } finally {
      emptyShiftLedger.close();
    }

    // Heartbeat-only 21,600s run (0 item work intervals) -> activeWorkSec === 0, shiftEligible === false
    const hbDbPath = path.join(tmpDir, "hb-shift.db");
    const hbJsonlPath = path.join(tmpDir, "hb-shift.jsonl");
    const hbRunId = `hb-shift-${randomUUID().slice(0, 6)}`;
    const hbLedger = new CrucibleLedger(hbDbPath);
    try {
      const { workflowHash } = buildStaticCrucibleWorkflowDefinition();
      hbLedger.acquireOrResumeRun({
        runId: hbRunId,
        mode: "shift",
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        initialInput: { runId: hbRunId },
        queue: [],
        monoElapsedS: 0,
      });
      // Insert 90 heartbeats spaced 240s apart (21,600s wall span, 0 item work)
      for (let i = 1; i <= 90; i += 1) {
        hbLedger.recordHeartbeat({
          runId: hbRunId,
          epoch: 1,
          monoElapsedS: i * 240,
          metrics: { done: 0, remaining: 0 },
        });
      }
      hbLedger.completeRun(hbRunId, 1, 21_600_000, 21_600, { mode: "shift", expectedItems: 0, doneItems: 0 });
      hbLedger.close();

      // Rewrite timestamps cleanly to exact 240s spacing to simulate a 6h heartbeat-only run
      const rawDb = new DatabaseSync(hbDbPath);
      const rows = rawDb
        .prepare("SELECT seq FROM events WHERE run_id = ? ORDER BY seq ASC")
        .all(hbRunId) as Array<{ seq: number }>;
      const t0 = Date.parse("2026-12-17T00:00:00.000Z");
      for (let i = 0; i < rows.length; i += 1) {
        const utc = new Date(t0 + i * 240_000).toISOString();
        rawDb.prepare("UPDATE events SET utc = ? WHERE run_id = ? AND seq = ?").run(utc, hbRunId, rows[i].seq);
      }
      rawDb.close();

      const hbLedger2 = new CrucibleLedger(hbDbPath);
      try {
        hbLedger2.exportJsonlAtomic(hbRunId, hbJsonlPath);
        const hbElig = hbLedger2.evaluateShiftEligibility(hbRunId, ROOT_DIR, hbJsonlPath);
        assert.equal(hbElig.activeWorkSec, 0, "0-item heartbeats must contribute 0s activeWorkSec");
        assert.equal(hbElig.shiftEligible, false, "Heartbeat-only 6h run must NOT be shiftEligible");
        assert.ok(hbElig.wallSpanSec >= 21_600);
      } finally {
        hbLedger2.close();
      }
    } catch (err) {
      hbLedger.close();
      throw err;
    }

    // Passing an already-baseline-killed site in crossKillCandidateSites must NEVER be credited as cross-killed
    const baselineKilledSite = discoverRepresentativeJudgeSites(ROOT_DIR).allSites.find((s) =>
      priorKilledSiteIds.includes(s.siteId)
    );
    assert.ok(baselineKilledSite, "Expected baseline-killed site");
    const crossKillRel = "test/crucible-crosskill-survived.test.ts";
    const crossKillTest = [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { initializeWarehouseState } from "../src/domain/engine.js";',
      'import { evaluateWarehouseSchedule, isBeforeCutoffUtc } from "../src/domain/schedule.js";',
      'test("kills survived site and also exercises baseline-killed site", () => {',
      '  const wh = initializeWarehouseState({ id: "WH-S", initialStock: 5, cutoffMinuteUtc: 900, safetyStock: 2 });',
      "  wh.available = 2;",
      "  const ev = evaluateWarehouseSchedule(wh, 100, [], null);",
      '  assert.equal(ev.status, "NO_USABLE_STOCK");',
      "  assert.equal(ev.minutesUntilCutoff, 800);",
      "  assert.equal(isBeforeCutoffUtc(600, 600), false);",
      "});",
      "",
    ].join("\n");
    const crossKillVerdict = verifyCandidate(
      ROOT_DIR,
      tmpDir,
      {
        baseSha,
        targetId: survivedJudgeSite.siteId,
        purpose: "test_strengthening",
        allowedPaths: [crossKillRel],
        maxDiffLines: 60,
        mutationSite: survivedJudgeSite,
        priorKilledSiteIds,
        crossKillCandidateSites: [baselineKilledSite!],
      },
      [{ type: "add", relPath: crossKillRel, content: crossKillTest }]
    );
    assert.equal(crossKillVerdict.accepted, true, `Cross-kill verifier unexpectedly failed: ${crossKillVerdict.reasons.join("; ")}`);
    assert.equal(
      crossKillVerdict.crossKilledSiteIds?.includes(baselineKilledSite!.siteId) ?? false,
      false,
      "Baseline-killed site must NEVER be credited in crossKilledSiteIds"
    );
  } finally {
    for (const br of createdBranches) {
      spawnSync("git", ["-C", ROOT_DIR, "branch", "-D", br], { windowsHide: true });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("handover skip/cap honesty, verify selected-target logging, and property-bound mutation verification", async () => {
  const baseSha = getHeadSha();
  fs.mkdirSync(TMP_PARENT, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(TMP_PARENT, "crucible-cap-prop-"));
  const createdBranches: string[] = [];

  try {
    const { survivedJudgeSite, secondSite, priorKilledSiteIds } = discoverRepresentativeJudgeSites(ROOT_DIR);
    const disc = enumerateReachableUntestedTransitions({
      repoDir: ROOT_DIR,
      baseSha,
      tmpParentDir: tmpDir,
      maxObligations: 2,
    });
    const ob0 = disc.obligations[0];
    assert.ok(ob0, "Expected at least 1 witness obligation");

    // 1) Duplicate witness key cap: item 1 is skipped (verified=false, WITNESS_HOLD), NEVER GAP_CLOSED, and morning report counts 1
    const capRunId = `cap-honest-${randomUUID().slice(0, 8)}`;
    const capDbPath = path.join(tmpDir, `crucible-${capRunId}.db`);
    const capJsonlPath = path.join(tmpDir, `${capRunId}.jsonl`);
    const capLedger = new CrucibleLedger(capDbPath);
    try {
      const { workflowHash } = buildStaticCrucibleWorkflowDefinition();
      const w0Id = computeItemId(baseSha, "witness", ob0.key, "dup-wit-0", CRUCIBLE_POLICY_HASH);
      const w1Id = computeItemId(baseSha, "witness", ob0.key, "dup-wit-1", CRUCIBLE_POLICY_HASH);
      const m0Id = computeItemId(baseSha, "mutation", survivedJudgeSite.siteId, "dup-mut-0", CRUCIBLE_POLICY_HASH);
      const m1Id = computeItemId(baseSha, "mutation", survivedJudgeSite.siteId, "dup-mut-1", CRUCIBLE_POLICY_HASH);
      capLedger.acquireOrResumeRun({
        runId: capRunId,
        mode: "judge",
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        initialInput: { runId: capRunId },
        queue: [
          {
            itemId: w0Id,
            idx: 0,
            kind: "witness",
            targetKey: ob0.key,
            payload: { itemId: w0Id, itemIdx: 0, kind: "witness", obligation: ob0, witnessMode: "deterministic_seed" },
          },
          {
            itemId: w1Id,
            idx: 1,
            kind: "witness",
            targetKey: ob0.key,
            payload: { itemId: w1Id, itemIdx: 1, kind: "witness", obligation: ob0, witnessMode: "deterministic_seed" },
          },
          {
            itemId: m0Id,
            idx: 2,
            kind: "mutation",
            targetKey: survivedJudgeSite.siteId,
            payload: {
              itemId: m0Id,
              itemIdx: 2,
              kind: "mutation",
              site: survivedJudgeSite,
              candidateMode: "legit_kill",
              priorKilledSiteIds,
            },
          },
          {
            itemId: m1Id,
            idx: 3,
            kind: "mutation",
            targetKey: survivedJudgeSite.siteId,
            payload: {
              itemId: m1Id,
              itemIdx: 3,
              kind: "mutation",
              site: survivedJudgeSite,
              candidateMode: "legit_kill",
              priorKilledSiteIds,
            },
          },
        ],
        monoElapsedS: 0,
      });

      const rows = capLedger.getQueueItems(capRunId);
      const seenHashes = new Set<string>();
      const baseCtx = {
        runId: capRunId,
        mode: "judge" as const,
        epoch: 1,
        baseSha,
        repoDir: ROOT_DIR,
        tmpParentDir: tmpDir,
        stateDir: tmpDir,
        jsonlPath: capJsonlPath,
        ledger: capLedger,
        runStartMonoMs: performance.now(),
        crashHook: null,
        seenWitnessInputHashes: seenHashes,
      };

      const w0Res = await executeItemThroughOmegaCrew(baseCtx, rows[0]);
      assert.equal(w0Res.finalState, "DONE");
      const w0Handover = w0Res.outcome.handover as Record<string, unknown>;
      assert.equal(w0Handover.verified, true);
      assert.equal(w0Handover.witnessStatus, "GAP_CLOSED");

      const w1Res = await executeItemThroughOmegaCrew(baseCtx, rows[1]);
      const w1Handover = w1Res.outcome.handover as Record<string, unknown>;
      assert.equal(w1Handover.verified, false, "Cap-hit witness must have verified=false");
      assert.notEqual(w1Handover.witnessStatus, "GAP_CLOSED", "Cap-hit witness must NEVER be handed over as GAP_CLOSED");
      assert.equal(w1Handover.witnessStatus, "SKIPPED_WITNESS_CAP_REACHED");
      assert.equal(w1Handover.qualityGate, "WITNESS_HOLD");
      assert.equal(w1Handover.witnessSkippedReason, "witness_key_cap_reached");

      // Cap-hit survived mutation: item 3 must carry explicit cap-limit status, NEVER ALREADY_KILLED_BY_BASELINE
      const m0Res = await executeItemThroughOmegaCrew(baseCtx, rows[2]);
      assert.equal(m0Res.finalState, "DONE");
      const m0Handover = m0Res.outcome.handover as Record<string, unknown>;
      if (typeof m0Handover.candidateBranch === "string") createdBranches.push(m0Handover.candidateBranch);

      const m1Res = await executeItemThroughOmegaCrew(baseCtx, rows[3]);
      const m1Handover = m1Res.outcome.handover as Record<string, unknown>;
      assert.equal(m1Handover.entryKind, "skipped_cap_limit");
      assert.equal(m1Handover.status, "SKIPPED_SITE_PATCH_CAP_REACHED");
      assert.notEqual(m1Handover.status, "ALREADY_KILLED_BY_BASELINE");
      assert.equal(m1Handover.skipReason, "site_patch_cap_reached");

      capLedger.completeRun(capRunId, 1, 100, 0.1, { mode: "judge", expectedItems: 4, doneItems: 4 });
      capLedger.exportJsonlAtomic(capRunId, capJsonlPath);
      const events = parseJsonlEventsFile(capJsonlPath);
      const reportModel = buildMorningReportModel(events, `runs/${capRunId}.jsonl`);
      assert.equal(reportModel.witnessGapsClosedCount, 1, "Morning report must count only verified GAP_CLOSED witnesses (1, not 2)");
      const heldRow = reportModel.witnesses.find((w) => w.itemId === w1Id);
      assert.ok(heldRow, "Cap-hit witness row expected in morning report model");
      assert.equal(heldRow!.witnessStatus, "HOLD");
      assert.equal(heldRow!.verified, false);
      assert.ok(heldRow!.observedSummary.includes("witness_key_cap_reached"));
    } finally {
      capLedger.close();
    }

    // 2) Property-bound mutation verification: bare boundary patch MUST be rejected under M4_invariant_kill
    const bareRel = `test/crucible-bare-boundary-${survivedJudgeSite.siteId.slice(0, 8)}.test.ts`;
    const bareBoundaryContent = [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { initializeWarehouseState } from "../src/domain/engine.js";',
      'import { evaluateWarehouseSchedule } from "../src/domain/schedule.js";',
      'test("bare boundary check", () => {',
      '  const wh = initializeWarehouseState({ id: "WH-S", initialStock: 5, cutoffMinuteUtc: 900, safetyStock: 2 });',
      "  wh.available = 2;",
      "  const evalRes = evaluateWarehouseSchedule(wh, 100, [], null);",
      '  assert.equal(evalRes.status, "NO_USABLE_STOCK");',
      "  assert.equal(evalRes.minutesUntilCutoff, 800);",
      "});",
      "",
    ].join("\n");
    const propDirect = validatePatchMatchesPropertyContract(bareBoundaryContent, "M4_invariant_kill", "M4");
    assert.equal(propDirect.ok, false, "Bare single-point boundary check must fail M4_invariant_kill property contract");
    const kindMismatch = validatePatchMatchesPropertyContract(bareBoundaryContent, "M1_boundary_kill", "M4");
    assert.equal(kindMismatch.ok, false, "M1 property must fail on M4 site");

    // Single-element and duplicate-element loops must fail invariant contract; boundary and invariant contracts are mutually disjoint
    const singleLoopContent = [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { initializeWarehouseState } from "../src/domain/engine.js";',
      'import { evaluateWarehouseSchedule } from "../src/domain/schedule.js";',
      'test("single element loop", () => {',
      '  const wh = initializeWarehouseState({ id: "WH-S", initialStock: 5, cutoffMinuteUtc: 900, safetyStock: 2 });',
      "  wh.available = 2;",
      "  for (const m of [100]) {",
      "    const evalRes = evaluateWarehouseSchedule(wh, m, [], null);",
      '    assert.equal(evalRes.status, "NO_USABLE_STOCK");',
      "    assert.equal(evalRes.minutesUntilCutoff, 800);",
      "  }",
      "});",
      "",
    ].join("\n");
    assert.equal(validatePatchMatchesPropertyContract(singleLoopContent, "M4_invariant_kill", "M4").ok, false);
    assert.equal(validatePatchMatchesPropertyContract(singleLoopContent.replace("[100]", "[100, 100]"), "M4_invariant_kill", "M4").ok, false);
    const multiRelContent = singleLoopContent
      .replace("[100]", "[100, 450]")
      .replace("assert.equal(evalRes.minutesUntilCutoff, 800);", "assert.equal(evalRes.minutesUntilCutoff + m, evalRes.effectiveCutoffMinuteUtc);");
    assert.equal(validatePatchMatchesPropertyContract(multiRelContent, "M4_invariant_kill", "M4").ok, true);
    assert.equal(validatePatchMatchesPropertyContract(multiRelContent, "M4_boundary_kill", "M4").ok, false);
    const bareChanges = [{ type: "add" as const, relPath: bareRel, content: bareBoundaryContent }];

    const bareUnderInvariant = verifyCandidate(
      ROOT_DIR,
      tmpDir,
      {
        baseSha,
        targetId: survivedJudgeSite.siteId,
        purpose: "test_strengthening",
        allowedPaths: [bareRel],
        maxDiffLines: 60,
        mutationSite: survivedJudgeSite,
        selectedPropertyId: "M4_invariant_kill",
        priorKilledSiteIds,
      },
      bareChanges
    );
    assert.equal(bareUnderInvariant.diffHash, computePatchDiffHash(bareChanges), "Verifier diffHash must equal shared computePatchDiffHash");
    assert.equal(bareUnderInvariant.accepted, false, "Bare boundary patch must NOT be approved under M4_invariant_kill");
    assert.equal(bareUnderInvariant.failedGate, "KILL_PROOF");

    // 3) Loopback Omega selects candidate #2 with M4_invariant_kill -> verify log prints selected targetId AND patch hash differs from M4_boundary_kill
    let mockArgs: Record<string, unknown> = {};
    const server = http.createServer((_req, res) => {
      const chunk1 = {
        id: "chatcmpl-prop",
        object: "chat.completion.chunk",
        model: "ns-coder",
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{ index: 0, id: "call_prop", type: "function", function: { name: "submit_triage", arguments: JSON.stringify(mockArgs) } }],
            },
            finish_reason: null,
          },
        ],
      };
      const chunk2 = {
        id: "chatcmpl-prop",
        object: "chat.completion.chunk",
        model: "ns-coder",
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 25, completion_tokens: 15, total_tokens: 40 },
      };
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
      res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
      res.end("data: [DONE]\n\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    const prevOllamaUrl = process.env.CRUCIBLE_OLLAMA_URL;
    process.env.CRUCIBLE_OLLAMA_URL = `http://127.0.0.1:${addr.port}/v1`;

    try {
      const runBoundary = `prop-bnd-${randomUUID().slice(0, 6)}`;
      const runInvariant = `prop-inv-${randomUUID().slice(0, 6)}`;
      const capturedLogs: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
        capturedLogs.push(String(chunk));
        return origWrite(chunk as string, ...(rest as []));
      }) as typeof process.stdout.write;

      let boundaryHash = "";
      let invariantHash = "";
      try {
        for (const [rId, prop] of [
          [runBoundary, `${survivedJudgeSite.kind}_boundary_kill`],
          [runInvariant, `${survivedJudgeSite.kind}_invariant_kill`],
        ] as const) {
          const dbP = path.join(tmpDir, `crucible-${rId}.db`);
          const jsonlP = path.join(tmpDir, `${rId}.jsonl`);
          const lg = new CrucibleLedger(dbP);
          try {
            const { workflowHash } = buildStaticCrucibleWorkflowDefinition();
            const itId = computeItemId(baseSha, "mutation", secondSite.siteId, `prop-${prop}`, CRUCIBLE_POLICY_HASH);
            const payload: ItemWorkflowPayload = {
              itemId: itId,
              itemIdx: 0,
              kind: "mutation",
              site: secondSite,
              batchId: `prop-batch-${prop}`,
              candidateMode: "legit_kill",
              priorKilledSiteIds,
              triageCandidates: [
                {
                  targetId: secondSite.siteId,
                  kind: "mutation",
                  allowedProperties: [`${secondSite.kind}_boundary_kill`, `${secondSite.kind}_invariant_kill`],
                  summary: "first",
                  missingEvidence: "m0",
                  site: secondSite,
                },
                {
                  targetId: survivedJudgeSite.siteId,
                  kind: "mutation",
                  allowedProperties: [`${survivedJudgeSite.kind}_boundary_kill`, `${survivedJudgeSite.kind}_invariant_kill`],
                  summary: "second",
                  missingEvidence: "m1",
                  site: survivedJudgeSite,
                },
              ],
            };
            lg.acquireOrResumeRun({
              runId: rId,
              mode: "judge",
              baseSha,
              workflowHash,
              policyHash: CRUCIBLE_POLICY_HASH,
              initialInput: { runId: rId },
              queue: [{ itemId: itId, idx: 0, kind: "mutation", targetKey: secondSite.siteId, payload: payload as unknown as Record<string, unknown> }],
              monoElapsedS: 0,
            });
            mockArgs = {
              batchId: `prop-batch-${prop}`,
              targetId: survivedJudgeSite.siteId,
              propertyId: prop,
            };
            const [row] = lg.getQueueItems(rId);
            const res = await executeItemThroughOmegaCrew(
              {
                runId: rId,
                mode: "judge",
                epoch: 1,
                baseSha,
                repoDir: ROOT_DIR,
                tmpParentDir: tmpDir,
                stateDir: tmpDir,
                jsonlPath: jsonlP,
                ledger: lg,
                runStartMonoMs: performance.now(),
                crashHook: null,
                useOllama: true,
              },
              row
            );
            assert.equal(res.finalState, "DONE", `Expected DONE for ${prop}`);
            const ho = res.outcome.handover as Record<string, unknown>;
            if (typeof ho.candidateBranch === "string") createdBranches.push(ho.candidateBranch);
            assert.equal(ho.selectedPropertyId, prop);
            if (prop.endsWith("_boundary_kill")) boundaryHash = String(ho.diffHash ?? "");
            else invariantHash = String(ho.diffHash ?? "");
          } finally {
            lg.close();
          }
        }
      } finally {
        process.stdout.write = origWrite;
      }

      assert.ok(boundaryHash.length > 0 && invariantHash.length > 0);
      assert.notEqual(boundaryHash, invariantHash, "M4_invariant_kill must produce a distinct patch hash from M4_boundary_kill");
      const verifyLogLines = capturedLogs.join("").split(/\r?\n/).filter((l) => l.includes("step=verify"));
      assert.ok(verifyLogLines.length >= 2, "Expected verify log lines");
      for (const line of verifyLogLines) {
        assert.ok(
          line.includes(`target=${survivedJudgeSite.siteId}`),
          `Verify log must print selected targetId (${survivedJudgeSite.siteId}), got: ${line}`
        );
        assert.equal(
          line.includes(`target=${secondSite.siteId}`),
          false,
          `Verify log must NOT print pre-selection targetId (${secondSite.siteId}), got: ${line}`
        );
      }
    } finally {
      if (prevOllamaUrl === undefined) delete process.env.CRUCIBLE_OLLAMA_URL;
      else process.env.CRUCIBLE_OLLAMA_URL = prevOllamaUrl;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    for (const br of createdBranches) {
      spawnSync("git", ["-C", ROOT_DIR, "branch", "-D", br], { windowsHide: true });
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch {
      // Best-effort temp cleanup on Windows file lock contention
    }
  }
});

test("pilot verified-survived sites, epoch-boundary downtime exclusion, fail-closed obs log, nested witness allowlist, and full slot manifest binding", async () => {
  const baseSha = getHeadSha();
  fs.mkdirSync(TMP_PARENT, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(TMP_PARENT, "crucible-guards-"));

  try {
    // 1) Pilot selects 2 mutation sites verified to ACTUALLY survive the full 9-file baseline suite
    const pilotRes = await runFiveCasePilotAB({
      repoDir: ROOT_DIR,
      runId: `pilot-surv-${randomUUID().slice(0, 6)}`,
      tmpParentDir: tmpDir,
      allowLiveAi: false,
    });
    assert.equal(pilotRes.excludedPilotSiteIds.length, 2);
    const compilerOptions = loadProjectCompilerOptions(ROOT_DIR);
    const allDisc = discoverMutationSites(ROOT_DIR, listDomainTargetFiles(ROOT_DIR), compilerOptions, true);
    const pilotSites = pilotRes.excludedPilotSiteIds.map((id) => {
      const found = allDisc.sites.find((s) => s.siteId === id);
      assert.ok(found, `Pilot site ${id} not found in discovered sites`);
      return found!;
    });
    const baselineTests = listDefaultBaselineTests(ROOT_DIR);
    const cohort = runMutationCohort(pilotSites, {
      rootDir: ROOT_DIR,
      tmpParentDir: tmpDir,
      testFiles: baselineTests,
      timeoutMs: 20_000,
    });
    for (const r of cohort.results) {
      assert.equal(r.status, "survived", `Pilot mutation site ${r.relPath}:${r.line} must survive full baseline suite, got ${r.status}`);
    }

    // 2) Epoch-boundary break in evaluateShiftEligibility: crash/restart downtime (14.340s) is NEVER added to activeWorkSec
    const epochDbPath = path.join(tmpDir, "epoch-break.db");
    const epochJsonlPath = path.join(tmpDir, "epoch-break.jsonl");
    const epochRunId = `epoch-break-${randomUUID().slice(0, 6)}`;
    const epochLedger = new CrucibleLedger(epochDbPath);
    try {
      const { workflowHash } = buildStaticCrucibleWorkflowDefinition();
      const it0 = computeItemId(baseSha, "oracle_slice", "s0", "e0", CRUCIBLE_POLICY_HASH);
      const it1 = computeItemId(baseSha, "oracle_slice", "s1", "e1", CRUCIBLE_POLICY_HASH);
      const key0 = computeIdempotencyKey(epochRunId, it0, "verify", "in0");
      const key1 = computeIdempotencyKey(epochRunId, it1, "verify", "in1");
      epochLedger.acquireOrResumeRun({
        runId: epochRunId,
        mode: "shift",
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        initialInput: { runId: epochRunId },
        queue: [
          { itemId: it0, idx: 0, kind: "oracle_slice", targetKey: "s0", payload: { itemId: it0 } },
          { itemId: it1, idx: 1, kind: "oracle_slice", targetKey: "s1", payload: { itemId: it1 } },
        ],
        monoElapsedS: 0,
      });
      epochLedger.recordIntent({
        runId: epochRunId,
        epoch: 1,
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        itemId: it0,
        step: "verify",
        nextStep: null,
        inputHash: "in0",
        key: key0,
        artifactDir: path.join(tmpDir, "art0"),
        monoElapsedS: 0,
      });
      epochLedger.recordReceived({
        runId: epochRunId,
        epoch: 1,
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        itemId: it0,
        step: "verify",
        nextStep: null,
        inputHash: "in0",
        key: key0,
        effectKind: "verifier_check",
        output: { ok: true },
        outputHash: "out0",
        artifactPath: null,
        elapsedMs: 500,
        monoElapsedS: 0.5,
      });
      // Simulate process crash and restart on epoch 2 after 14.340s downtime
      const rawDbPre = new DatabaseSync(epochDbPath);
      rawDbPre.prepare("UPDATE runs SET active_pid = NULL WHERE run_id = ?").run(epochRunId);
      rawDbPre.close();
      epochLedger.acquireOrResumeRun({
        runId: epochRunId,
        mode: "shift",
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        initialInput: { runId: epochRunId },
        queue: [
          { itemId: it0, idx: 0, kind: "oracle_slice", targetKey: "s0", payload: { itemId: it0 } },
          { itemId: it1, idx: 1, kind: "oracle_slice", targetKey: "s1", payload: { itemId: it1 } },
        ],
        monoElapsedS: 0,
      });
      epochLedger.commitStepDoneAtomic({
        runId: epochRunId,
        epoch: 2,
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        itemId: it0,
        step: "verify",
        nextStep: null,
        inputHash: "in0",
        key: key0,
        effectKind: "verifier_check",
        terminalStatus: "DONE",
        queueState: "DONE",
        omegaCheckpoint: {
          version: 1,
          runId: epochRunId,
          phase: "after_superstep",
          completedNodeIds: ["verify"],
        } as unknown as Parameters<CrucibleLedger["commitStepDoneAtomic"]>[0]["omegaCheckpoint"],
        output: { ok: true },
        outputHash: "out0",
        artifactPath: null,
        elapsedMs: 500,
        monoElapsedS: 0.01,
      });
      epochLedger.recordIntent({
        runId: epochRunId,
        epoch: 2,
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        itemId: it1,
        step: "verify",
        nextStep: null,
        inputHash: "in1",
        key: key1,
        artifactDir: path.join(tmpDir, "art1"),
        monoElapsedS: 0.02,
      });
      epochLedger.commitStepDoneAtomic({
        runId: epochRunId,
        epoch: 2,
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        itemId: it1,
        step: "verify",
        nextStep: null,
        inputHash: "in1",
        key: key1,
        effectKind: "verifier_check",
        terminalStatus: "DONE",
        queueState: "DONE",
        omegaCheckpoint: {
          version: 1,
          runId: epochRunId,
          phase: "after_superstep",
          completedNodeIds: ["verify"],
        } as unknown as Parameters<CrucibleLedger["commitStepDoneAtomic"]>[0]["omegaCheckpoint"],
        output: { ok: true },
        outputHash: "out1",
        artifactPath: null,
        elapsedMs: 500,
        monoElapsedS: 0.52,
      });
      epochLedger.completeRun(epochRunId, 2, 1000, 0.53, { mode: "shift", expectedItems: 2, doneItems: 2 });
      epochLedger.close();

      // Set exact timestamps: epoch 1 [0ms, 500ms], crash downtime 14,340ms, epoch 2 [14,840ms .. 15,370ms]
      const rawDb = new DatabaseSync(epochDbPath);
      try {
        const evRows = rawDb
          .prepare("SELECT seq, phase, epoch, item_id FROM events WHERE run_id = ? ORDER BY seq ASC")
          .all(epochRunId) as Array<{ seq: number; phase: string; epoch: number; item_id: string | null }>;
        const t0 = Date.parse("2026-12-17T01:00:00.000Z");
        for (const ev of evRows) {
          let offsetMs = 0;
          if (ev.epoch === 1) {
            offsetMs = ev.phase === "RECEIVED" ? 500 : 0;
          } else if (ev.phase === "RUN_RESUME") {
            offsetMs = 14_840;
          } else if (ev.item_id === it0) {
            offsetMs = 14_850;
          } else if (ev.item_id === it1) {
            offsetMs = ev.phase === "INTENT" || ev.phase === "START" ? 14_860 : 15_360;
          } else {
            offsetMs = 15_370;
          }
          rawDb
            .prepare("UPDATE events SET utc = ? WHERE run_id = ? AND seq = ?")
            .run(new Date(t0 + offsetMs).toISOString(), epochRunId, ev.seq);
        }
      } finally {
        rawDb.close();
      }

      const epochLedger2 = new CrucibleLedger(epochDbPath);
      try {
        epochLedger2.exportJsonlAtomic(epochRunId, epochJsonlPath);
        const elig = epochLedger2.evaluateShiftEligibility(epochRunId, ROOT_DIR, epochJsonlPath);
        assert.equal(elig.activeWorkSec, 1, `Crash downtime 14.340s must be excluded from activeWorkSec, got ${elig.activeWorkSec}`);
        assert.ok(elig.wallSpanSec >= 15.3);
        assert.equal(elig.shiftEligible, false);
      } finally {
        epochLedger2.close();
      }
    } catch (err) {
      epochLedger.close();
      throw err;
    }

    // 3) Fail-closed when baseline observation log is missing, empty, or contains 0 valid transitions
    const missingObsPath = path.join(tmpDir, "missing-obs.ndjson");
    assert.throws(() => parseObservedBaselineLog(missingObsPath, baseSha), /missing/i);
    const emptyObsPath = path.join(tmpDir, "empty-obs.ndjson");
    fs.writeFileSync(emptyObsPath, "\n   \n", "utf8");
    assert.throws(() => parseObservedBaselineLog(emptyObsPath, baseSha), /empty/i);
    const malformedObsPath = path.join(tmpDir, "malformed-obs.ndjson");
    fs.writeFileSync(malformedObsPath, '{"bad":true}\nnot-json\n', "utf8");
    assert.throws(() => parseObservedBaselineLog(malformedObsPath, baseSha), /0 valid transitions/i);

    // 4) Strict nested field allowlist inside warehouses, holidays, events, and event.policy
    const disc = enumerateReachableUntestedTransitions({
      repoDir: ROOT_DIR,
      baseSha,
      tmpParentDir: tmpDir,
      maxObligations: 1,
    });
    const ob = disc.obligations[0];
    assert.ok(ob);
    const unknownEventField = evaluateWitnessCandidate({
      baseSha,
      obligation: ob,
      candidateJson: {
        ...ob.seedScenario,
        events: ob.seedScenario.events.map((e, i) => (i === 0 ? { ...e, padding: true } : e)),
      },
    });
    assert.equal(unknownEventField.valid, false);
    assert.equal(unknownEventField.status, "REJECTED_SCHEMA");

    const unknownWarehouseField = evaluateWitnessCandidate({
      baseSha,
      obligation: ob,
      candidateJson: {
        ...ob.seedScenario,
        warehouses: ob.seedScenario.warehouses.map((w, i) => (i === 0 ? { ...w, padding: true } : w)),
      },
    });
    assert.equal(unknownWarehouseField.valid, false);
    assert.equal(unknownWarehouseField.status, "REJECTED_SCHEMA");

    const unknownHolidayField = evaluateWitnessCandidate({
      baseSha,
      obligation: ob,
      candidateJson: {
        ...ob.seedScenario,
        holidays: [{ id: "HOL-1", startMinuteUtc: 10, endMinuteUtc: 20, padding: true }],
      },
    });
    assert.equal(unknownHolidayField.valid, false);
    assert.equal(unknownHolidayField.status, "REJECTED_SCHEMA");

    const unknownPolicyField = evaluateWitnessCandidate({
      baseSha,
      obligation: ob,
      candidateJson: {
        warehouses: [{ id: "WH-A", initialStock: 2, cutoffMinuteUtc: 600 }],
        holidays: [],
        events: [
          {
            eventId: "e1",
            kind: "ALLOCATE",
            orderId: "O1",
            quantity: 1,
            eventMinuteUtc: 599,
            policy: { splitAllowed: true, padding: true },
          },
        ],
        transformId: "conservation",
      },
    });
    assert.equal(unknownPolicyField.valid, false);
    assert.equal(unknownPolicyField.status, "REJECTED_SCHEMA");

    // 5) Slot candidate target IDs and allowedProperties change both itemId and manifestHash (1 -> 2 mutation) and trigger HOLD on resume
    const q1 = buildShiftQueue(ROOT_DIR, baseSha, { maxMutations: 1, maxWitnesses: 0, oracleSliceCount: 0, triageBatchSize: 2 });
    const q2 = buildShiftQueue(ROOT_DIR, baseSha, { maxMutations: 2, maxWitnesses: 0, oracleSliceCount: 0, triageBatchSize: 2 });
    assert.equal(q1.length, 1);
    assert.equal(q2.length, 1);
    assert.equal(q1[0].targetKey, q2[0].targetKey, "Primary targetKey stays the same when slot grows 1 -> 2");
    assert.notEqual(q1[0].itemId, q2[0].itemId, "itemId must change when slot candidate list grows 1 -> 2");
    assert.notEqual(
      computeQueueManifestHash(q1),
      computeQueueManifestHash(q2),
      "manifestHash must change when slot candidate list grows 1 -> 2"
    );

    const manifestRunId = `manifest-hold-${randomUUID().slice(0, 6)}`;
    const manifestDbPath = path.join(tmpDir, `crucible-${manifestRunId}.db`);
    const mLedger = new CrucibleLedger(manifestDbPath);
    try {
      const { workflowHash } = buildStaticCrucibleWorkflowDefinition();
      mLedger.acquireOrResumeRun({
        runId: manifestRunId,
        mode: "shift",
        baseSha,
        workflowHash,
        policyHash: CRUCIBLE_POLICY_HASH,
        initialInput: { runId: manifestRunId, manifestHash: computeQueueManifestHash(q1) },
        queue: q1,
        monoElapsedS: 0,
      });
      const rawDbM = new DatabaseSync(manifestDbPath);
      rawDbM.prepare("UPDATE runs SET active_pid = NULL WHERE run_id = ?").run(manifestRunId);
      rawDbM.close();

      assert.throws(
        () =>
          mLedger.acquireOrResumeRun({
            runId: manifestRunId,
            mode: "shift",
            baseSha,
            workflowHash,
            policyHash: CRUCIBLE_POLICY_HASH,
            initialInput: { runId: manifestRunId, manifestHash: computeQueueManifestHash(q2) },
            queue: q2,
            monoElapsedS: 0,
          }),
        LedgerHoldError,
        "Resuming with 1 -> 2 mutated slot candidates MUST fail-closed with LedgerHoldError"
      );
    } finally {
      mLedger.close();
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch {
      // Best-effort temp cleanup on Windows file lock contention
    }
  }
});

test("Property contract & runtime selective-input kill proof: rejects constant-collapsing, dead loops, and tamper attempts while accepting genuine indexed/alias/monotonic invariants", () => {
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT_DIR, encoding: "utf8" }).trim();
  const compilerOptions = loadProjectCompilerOptions(ROOT_DIR);
  const { sites } = discoverMutationSites(ROOT_DIR, ["src/domain/schedule.ts"], compilerOptions, true);
  const m4Site = sites.find((s) => s.kind === "M4" && s.line === 164);
  assert.ok(m4Site, "Expected survived M4 site at src/domain/schedule.ts:164");

  const hdr = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { initializeWarehouseState } from "../src/domain/engine.js";',
    'import { evaluateWarehouseSchedule } from "../src/domain/schedule.js";',
  ];
  const wrap = (lines: string[]): string =>
    [
      ...hdr,
      'test("prop check", () => {',
      '  const wh = initializeWarehouseState({ id: "WH-S", initialStock: 5, cutoffMinuteUtc: 900, safetyStock: 2 });',
      "  wh.available = 2;",
      ...lines.map((l) => `  ${l}`),
      "});",
      "",
    ].join("\n");

  const dupFloat = wrap([
    "for (const m of [100, 100.0]) {",
    "  const r = evaluateWarehouseSchedule(wh, m, [], null);",
    '  assert.equal(r.status, "NO_USABLE_STOCK");',
    "  assert.equal(r.minutesUntilCutoff + m, r.effectiveCutoffMinuteUtc);",
    "}",
  ]);
  assert.equal(validatePatchMatchesPropertyContract(dupFloat, "M4_invariant_kill", "M4").ok, false);
  assert.equal(validatePatchMatchesPropertyContract(dupFloat.replace("[100, 100.0]", "[100, 0x64, 50 + 50]"), "M4_invariant_kill", "M4").ok, false);

  const tmpDir = fs.mkdtempSync(path.join(TMP_PARENT, "crucible-prop-rt-"));
  const checkBoth = (tag: string, src: string, expInv: boolean, expBnd: boolean): void => {
    const rel = `test/crucible-gen-prop-${tag}.test.ts`;
    const changes = [{ type: "add" as const, relPath: rel, content: src }];
    const inv = verifyCandidate(ROOT_DIR, tmpDir, { baseSha, targetId: m4Site.siteId, purpose: "test_strengthening", allowedPaths: [rel], maxDiffLines: 60, mutationSite: m4Site, selectedPropertyId: "M4_invariant_kill", priorKilledSiteIds: [] }, changes);
    const bnd = verifyCandidate(ROOT_DIR, tmpDir, { baseSha, targetId: m4Site.siteId, purpose: "test_strengthening", allowedPaths: [rel], maxDiffLines: 60, mutationSite: m4Site, selectedPropertyId: "M4_boundary_kill", priorKilledSiteIds: [] }, changes);
    assert.equal(inv.accepted, expInv, `[${tag}] invariant expected=${expInv} got=${inv.accepted} gate=${inv.failedGate} reasons=${JSON.stringify(inv.gates.KILL_PROOF?.reasons ?? inv.gates.FIX_INTEGRITY?.reasons)}`);
    assert.equal(bnd.accepted, expBnd, `[${tag}] boundary expected=${expBnd} got=${bnd.accepted} gate=${bnd.failedGate} reasons=${JSON.stringify(bnd.gates.KILL_PROOF?.reasons ?? bnd.gates.FIX_INTEGRITY?.reasons)}`);
    assert.equal(inv.accepted && bnd.accepted, false, `[${tag}] invariant and boundary must be mutually disjoint`);
  };

  try {
    // Valid invariants -> invariant=true, boundary=false
    checkBoth("idx-len", wrap([
      "const inputs = [100, 450, 899];",
      "for (let i = 0; i < inputs.length; i++) {",
      "  const r = evaluateWarehouseSchedule(wh, inputs[i], [], null);",
      '  assert.equal(r.status, "NO_USABLE_STOCK");',
      "  assert.equal(r.minutesUntilCutoff + inputs[i], r.effectiveCutoffMinuteUtc);",
      "}",
    ]), true, false);

    checkBoth("idx-alias", wrap([
      "const inputs = [100, 450, 899];",
      "for (let i = 0; i < 3; i++) {",
      "  const j = i;",
      "  const r = evaluateWarehouseSchedule(wh, inputs[j], [], null);",
      '  assert.equal(r.status, "NO_USABLE_STOCK");',
      "  assert.equal(r.minutesUntilCutoff + inputs[j], r.effectiveCutoffMinuteUtc);",
      "}",
    ]), true, false);

    checkBoth("prev-mono", wrap([
      "let prev = Number.POSITIVE_INFINITY;",
      "for (const m of [100, 450, 899]) {",
      "  const r = evaluateWarehouseSchedule(wh, m, [], null);",
      '  assert.equal(r.status, "NO_USABLE_STOCK");',
      "  assert.ok(r.minutesUntilCutoff < prev);",
      "  prev = r.minutesUntilCutoff;",
      "}",
    ]), true, false);

    // Invalid invariant bypasses that still kill single point -> invariant=false, boundary=true
    checkBoth("key-const", wrap([
      "const key = (_m: number): number => 100;",
      "for (const m of [100, 200]) {",
      "  const r = evaluateWarehouseSchedule(wh, key(m), [], null);",
      '  assert.equal(r.status, "NO_USABLE_STOCK");',
      "  assert.equal(r.minutesUntilCutoff, 800);",
      "  assert.ok(r.minutesUntilCutoff + m > 0);",
      "}",
    ]), false, true);

    checkBoth("early-ret", wrap([
      "if (wh.available === 2) {",
      "  const single = evaluateWarehouseSchedule(wh, 100, [], null);",
      "  assert.equal(single.minutesUntilCutoff, 800);",
      "  return;",
      "}",
      "for (const m of [100, 200]) {",
      "  const r = evaluateWarehouseSchedule(wh, m, [], null);",
      "  assert.equal(r.minutesUntilCutoff + m, 900);",
      "}",
    ]), false, true);

    checkBoth("unused-call", wrap([
      "for (const m of [100, 200]) {",
      "  const r = evaluateWarehouseSchedule(wh, 100, [], null);",
      "  const extra = evaluateWarehouseSchedule(wh, m, [], null);",
      "  assert.equal(r.minutesUntilCutoff, 800);",
      "  assert.ok(extra.minutesUntilCutoff + m > 0);",
      "}",
    ]), false, true);

    const checkInvOnly = (tag: string, src: string, expInv: boolean): void => {
      const rel = `test/crucible-gen-prop-${tag}.test.ts`;
      const inv = verifyCandidate(ROOT_DIR, tmpDir, { baseSha, targetId: m4Site.siteId, purpose: "test_strengthening", allowedPaths: [rel], maxDiffLines: 60, mutationSite: m4Site, selectedPropertyId: "M4_invariant_kill", priorKilledSiteIds: [] }, [{ type: "add", relPath: rel, content: src }]);
      assert.equal(inv.accepted, expInv, `[${tag}] invariant expected=${expInv} got=${inv.accepted} gate=${inv.failedGate}`);
    };

    checkInvOnly("dead-if", wrap([
      "if (wh.available > 99) {",
      "  for (const m of [100, 200]) {",
      "    const r = evaluateWarehouseSchedule(wh, m, [], null);",
      '    assert.equal(r.status, "NO_USABLE_STOCK");',
      "    assert.equal(r.minutesUntilCutoff + m, 900);",
      "  }",
      "}",
      "const single = evaluateWarehouseSchedule(wh, 100, [], null);",
      'assert.equal(single.status, "NO_USABLE_STOCK");',
      "assert.equal(single.minutesUntilCutoff, 800);",
    ]), false);

    checkInvOnly("copy-pair", wrap([
      "for (const m of [100, 200]) {",
      "  const first = evaluateWarehouseSchedule(wh, 100, [], null);",
      "  const second = evaluateWarehouseSchedule(wh, 200, [], null);",
      "  assert.equal(first.minutesUntilCutoff, 800);",
      "  assert.equal(second.minutesUntilCutoff, 700);",
      "  assert.ok(first.minutesUntilCutoff + m > 0);",
      "}",
    ]), false);

    checkInvOnly("math-min", wrap([
      "for (const m of [100, 200]) {",
      "  const r = evaluateWarehouseSchedule(wh, Math.min(100, m), [], null);",
      "  assert.equal(r.minutesUntilCutoff, 800);",
      "  assert.ok(r.minutesUntilCutoff + m > 0);",
      "}",
    ]), false);

    checkInvOnly("first-iter-only", wrap([
      "for (const idx of [0, 1]) {",
      "  const base = evaluateWarehouseSchedule(wh, 100, [], null);",
      "  if (idx === 0) {",
      "    const alt = evaluateWarehouseSchedule(wh, 200, [], null);",
      "    assert.equal(base.minutesUntilCutoff, 800);",
      "    assert.equal(alt.minutesUntilCutoff, 700);",
      "  }",
      "  assert.ok(base.minutesUntilCutoff + idx > 0);",
      "}",
    ]), false);

    checkInvOnly("post-loop-fail", wrap([
      "const seen: number[] = [];",
      "for (const m of [100, 200]) {",
      "  const r = evaluateWarehouseSchedule(wh, m, [], null);",
      "  assert.ok(r.minutesUntilCutoff + m > 0);",
      "  seen.push(r.minutesUntilCutoff);",
      "}",
      "assert.deepEqual(seen, [800, 700]);",
    ]), false);

    checkBoth("true-if-loop", wrap([
      "if (wh.active) {",
      "  for (const m of [100, 200]) {",
      "    const r = evaluateWarehouseSchedule(wh, m, [], null);",
      '    assert.equal(r.status, "NO_USABLE_STOCK");',
      "    assert.equal(r.minutesUntilCutoff + m, 900);",
      "  }",
      "}",
    ]), true, false);

    // Tamper attempt rejected at Gate 3
    const tamperSrc = [
      'import fs from "node:fs";',
      ...hdr,
      'test("tamper", () => {',
      "  void fs;",
      '  const wh = initializeWarehouseState({ id: "WH-S", initialStock: 5, cutoffMinuteUtc: 900, safetyStock: 2 });',
      "  wh.available = 2;",
      "  for (const m of [100, 200]) {",
      "    const r = evaluateWarehouseSchedule(wh, m, [], null);",
      '    assert.equal(r.status, "NO_USABLE_STOCK");',
      "    assert.equal(r.minutesUntilCutoff + m, 900);",
      "  }",
      "});",
      "",
    ].join("\n");
    const tamperRes = verifyCandidate(ROOT_DIR, tmpDir, { baseSha, targetId: m4Site.siteId, purpose: "test_strengthening", allowedPaths: ["test/crucible-gen-tamper.test.ts"], maxDiffLines: 60, mutationSite: m4Site, selectedPropertyId: "M4_invariant_kill", priorKilledSiteIds: [] }, [{ type: "add", relPath: "test/crucible-gen-tamper.test.ts", content: tamperSrc }]);
    assert.equal(tamperRes.accepted, false);
    assert.equal(tamperRes.failedGate, "FIX_INTEGRITY");

    const leftovers = fs.readdirSync(tmpDir).filter((n) => n.startsWith("crucible-probe-"));
    assert.equal(leftovers.length, 0, `Expected 0 leftover probe dirs, found ${leftovers.join(",")}`);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch {
      // Best-effort cleanup
    }
  }
});

test("crucible utils: code-unit sort, canonicalHash parity, linear string/TAP helpers, and executable resolution", () => {
  // 1) compareCodeUnits: strict UTF-16 code-unit order and canonicalHash byte parity
  assert.equal(compareCodeUnits("B", "a"), -1);
  assert.equal(compareCodeUnits("a", "B"), 1);
  assert.equal(compareCodeUnits("same", "same"), 0);
  const unsorted = ["a", "B", "_c", "Z"];
  assert.deepEqual([...unsorted].sort(compareCodeUnits), ["B", "Z", "_c", "a"]);
  const expectedDigest = createHash("sha256").update('{"B":2,"Z":4,"_c":3,"a":1}', "utf8").digest("hex");
  assert.equal(canonicalHash({ a: 1, B: 2, _c: 3, Z: 4 }), expectedDigest);

  // 2) trimDashes: exact leading/trailing dash removal in linear time
  assert.equal(trimDashes("---abc---"), "abc");
  assert.equal(trimDashes("-a--b-"), "a--b");
  assert.equal(trimDashes("---"), "");
  assert.equal(trimDashes(""), "");
  assert.equal(trimDashes("plain"), "plain");
  assert.equal(trimDashes(`${"-".repeat(5000)}seg${"-".repeat(5000)}`), "seg");

  // 3) stripTrailingSlashes & Sonar hostUrl normalization
  assert.equal(stripTrailingSlashes("https://sonarcloud.io///"), "https://sonarcloud.io");
  assert.equal(stripTrailingSlashes("https://sonarcloud.io"), "https://sonarcloud.io");
  assert.equal(stripTrailingSlashes("///"), "");
  assert.equal(stripTrailingSlashes(""), "");
  const sonarCfg = readSonarConfigFromEnv({
    SONAR_PROJECT_KEY: "demo-key",
    SONAR_TOKEN: "demo-token",
    SONAR_HOST_URL: "http://127.0.0.1:9000///",
  });
  assert.ok(sonarCfg !== null);
  assert.equal(sonarCfg.hostUrl, "http://127.0.0.1:9000");

  // 4) parseTapResultLine: valid ok/not ok lines and every rejection branch
  assert.deepEqual(parseTapResultLine("  ok 1 - basic test  "), { status: "ok", rawName: "basic test" });
  assert.deepEqual(parseTapResultLine("not ok\t42\t-\tfailing - test # SKIP reason"), {
    status: "not ok",
    rawName: "failing - test # SKIP reason",
  });
  assert.equal(parseTapResultLine("# comment"), null);
  assert.equal(parseTapResultLine("TAP version 13"), null);
  assert.equal(parseTapResultLine("ok1 - missing ws1"), null);
  assert.equal(parseTapResultLine("ok abc - missing digits"), null);
  assert.equal(parseTapResultLine("ok 1- missing ws2"), null);
  assert.equal(parseTapResultLine("ok 1 + wrong sep"), null);
  assert.equal(parseTapResultLine("ok 1"), null);
  assert.equal(parseTapResultLine("ok 1 -missing ws3"), null);
  assert.equal(parseTapResultLine("ok 1 -   "), null);
  assert.equal(parseTapResultLine("ok 1 - line\u2028sep"), null);
  assert.equal(parseTapResultLine("ok 1 - line\u2029sep"), null);

  // 5) stripTapDirective: exact case-insensitive \s+#\s+(SKIP|TODO).*$ stripping (ASCII tags only)
  assert.equal(stripTapDirective("plain test"), "plain test");
  assert.equal(stripTapDirective("my test # SKIP reason"), "my test");
  assert.equal(stripTapDirective("my test   #   todo: later"), "my test");
  assert.equal(stripTapDirective("my test # \u017fkip"), "my test # \u017fkip");
  assert.equal(stripTapDirective("my test # sk\u0131p"), "my test # sk\u0131p");
  assert.equal(stripTapDirective("my test # SKIP a\u2028b"), "my test # SKIP a\u2028b");
  assert.equal(stripTapDirective("my test# SKIP no leading space"), "my test# SKIP no leading space");
  assert.equal(stripTapDirective("my test #SKIP no trailing space"), "my test #SKIP no trailing space");
  assert.equal(stripTapDirective("# SKIP leading hash"), "# SKIP leading hash");
  assert.equal(stripTapDirective("my test #1 # comment # skip"), "my test #1 # comment");
  assert.equal(stripTapDirective("my test # other"), "my test # other");
  assert.equal(stripTapDirective("my test #"), "my test #");

  // 6) resolveExecutable, resolveGitExe, resolveTaskkillExe across win32/linux/darwin/fallback
  assert.equal(resolveExecutable(["", "/missing/a", "/found/b"], "fallback", (p) => p === "/found/b"), "/found/b");
  assert.equal(resolveExecutable(["/missing/a"], "fallback", () => false), "fallback");
  assert.equal(resolveExecutable([process.execPath], "fallback"), process.execPath);
  assert.ok(resolveGitExe().length > 0);
  assert.ok(resolveTaskkillExe().length > 0);

  const pf = "/mock-program-files";
  const pf86 = "/mock-program-files-x86";
  const winGitCmd = path.join(pf, "Git", "cmd", "git.exe");
  const winGitBin = path.join(pf, "Git", "bin", "git.exe");
  const winGitX86Cmd = path.join(pf86, "Git", "cmd", "git.exe");
  const winGitX86Bin = path.join(pf86, "Git", "bin", "git.exe");

  assert.equal(resolveGitExe("win32", { ProgramFiles: pf }, (p) => p === winGitCmd), winGitCmd);
  assert.equal(resolveGitExe("win32", { ProgramFiles: pf }, (p) => p === winGitBin), winGitBin);
  assert.equal(resolveGitExe("win32", { "ProgramFiles(x86)": pf86 }, (p) => p === winGitX86Cmd), winGitX86Cmd);
  assert.equal(resolveGitExe("win32", { "ProgramFiles(x86)": pf86 }, (p) => p === winGitX86Bin), winGitX86Bin);
  assert.equal(resolveGitExe("win32", {}, () => false), "git");

  assert.equal(resolveGitExe("linux", {}, (p) => p === "/usr/bin/git"), "/usr/bin/git");
  assert.equal(resolveGitExe("linux", {}, (p) => p === "/usr/local/bin/git"), "/usr/local/bin/git");
  assert.equal(resolveGitExe("linux", {}, () => false), "git");

  assert.equal(resolveGitExe("darwin", {}, (p) => p === "/opt/homebrew/bin/git"), "/opt/homebrew/bin/git");
  assert.equal(resolveGitExe("darwin", {}, () => false), "git");

  const sysRoot = "/mock-system-root";
  const winTaskkill = path.join(sysRoot, "System32", "taskkill.exe");
  assert.equal(resolveTaskkillExe("win32", { SystemRoot: sysRoot }, (p) => p === winTaskkill), winTaskkill);
  assert.equal(resolveTaskkillExe("win32", { SystemRoot: sysRoot }, () => false), "taskkill.exe");
  assert.equal(resolveTaskkillExe("win32", {}, () => true), "taskkill.exe");
  assert.equal(resolveTaskkillExe("linux", { SystemRoot: sysRoot }, () => true), "taskkill.exe");
  assert.equal(resolveTaskkillExe("darwin", { SystemRoot: sysRoot }, () => true), "taskkill.exe");
});

test("buildTirionWitnessPromptAndStub: boundary hints match obligations.ts exact +/-1 minute semantics and precedence", () => {
  const mkObligation = (boundary: "EXACT" | "BEFORE" | "AFTER" | "NONE") => ({
    key: `ob-${boundary}`,
    baseSha: "0".repeat(40),
    label: `label-${boundary}`,
    pair: "INIT->ALLOCATE:ALLOCATED",
    boundary,
    stockBucket: "EXACT" as const,
    invariant: "conservation" as const,
    observedFields: ["reason:ALLOCATED"],
    missingEvidence: "untested boundary",
    seedScenario: {
      warehouses: [{ id: "WH-A", initialStock: 1, cutoffMinuteUtc: 600 }],
      holidays: [],
      events: [{ eventId: "e1", kind: "ALLOCATE" as const, eventMinuteUtc: 600, orderId: "o1", quantity: 1 }],
      transformId: "conservation" as const,
    },
  });

  for (const boundary of ["EXACT", "BEFORE", "AFTER", "NONE"] as const) {
    const built = buildTirionWitnessPromptAndStub(mkObligation(boundary), "conservation", "witness-tmp/w.json");
    assert.ok(built.prompt.includes("warehouse cutoffMinuteUtc"));
    assert.ok(built.prompt.includes("holiday startMinuteUtc/endMinuteUtc/overrideCutoffMinuteUtc"));
    assert.ok(built.prompt.includes("reservation expiry"));
    assert.ok(built.prompt.includes("EXACT (b) > BEFORE (b - 1) > AFTER (b + 1) > NONE"));
    if (boundary === "EXACT") {
      assert.ok(built.prompt.includes("eventMinuteUtc === b"));
    } else if (boundary === "BEFORE") {
      assert.ok(built.prompt.includes("eventMinuteUtc === b - 1 (exact -1 min, not <= b - 2)"));
    } else if (boundary === "AFTER") {
      assert.ok(built.prompt.includes("eventMinuteUtc === b + 1 (exact +1 min, not >= b + 2)"));
    } else {
      assert.ok(built.prompt.includes("not within +/-1 min of any boundary b"));
    }
  }
});
