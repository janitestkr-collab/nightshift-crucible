import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { buildIsolatedEnv, type CrashHookName } from "../src/crucible/crew.js";
import { isProcessAlive, resolveDefaultStateDir, type AuditReport, type LedgerEvent } from "../src/crucible/ledger.js";

const ROOT_DIR = process.cwd();
const RUNNER_JS = path.join(ROOT_DIR, "dist", "src", "crucible", "runner.js");
const TEST_STATE_DIR = path.join(resolveDefaultStateDir(), "test-recovery");

const HOOKS: readonly CrashHookName[] = [
  "post-INTENT",
  "mid-work",
  "post-RECEIVED",
  "mid-commit",
  "post-commit",
];

function cleanupRunArtifacts(runId: string): void {
  const targets = [
    path.join(TEST_STATE_DIR, `crucible-${runId}.db`),
    path.join(TEST_STATE_DIR, `crucible-${runId}.db-wal`),
    path.join(TEST_STATE_DIR, `crucible-${runId}.db-shm`),
    path.join(TEST_STATE_DIR, "artifacts", runId),
    path.join(ROOT_DIR, "runs", `${runId}.jsonl`),
  ];
  for (const t of targets) {
    try {
      fs.rmSync(t, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
  const runSeg = runId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 12);
  const brRes = spawnSync("git", ["-C", ROOT_DIR, "branch", "--list", `crucible/cand-${runSeg}-*`, "--format=%(refname:short)"], {
    encoding: "utf8",
    windowsHide: true,
  });
  for (const branchName of (brRes.stdout ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
    spawnSync("git", ["-C", ROOT_DIR, "branch", "-D", branchName], { windowsHide: true });
  }
}

function killPidHard(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  } else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already dead
    }
  }
}

function waitForProcessDead(pid: number, timeoutMs = 5000): void {
  const deadline = Date.now() + timeoutMs;
  const sab = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return;
    Atomics.wait(sab, 0, 0, 50);
  }
  assert.equal(isProcessAlive(pid), false, `Process ${pid} still alive after kill`);
}

function spawnUntilHookReady(
  runId: string,
  hook: CrashHookName,
  step = "verify",
  items = 2
): Promise<{ readonly child: ReturnType<typeof spawn>; readonly pid: number; readonly exitPromise: Promise<number | null> }> {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(TEST_STATE_DIR, { recursive: true });
    const env = buildIsolatedEnv({
      CRUCIBLE_CRASH_HOOK: hook,
      CRUCIBLE_CRASH_STEP: step,
      CRUCIBLE_CRASH_ITEM_IDX: "0",
    });
    const child = spawn(
      process.execPath,
      [RUNNER_JS, "judge", "--run-id", runId, "--items", String(items), "--state-dir", TEST_STATE_DIR],
      { cwd: ROOT_DIR, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
    );

    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;

    const exitPromise = new Promise<number | null>((resExit) => {
      child.on("close", (code) => {
        resExit(code);
        if (!settled) {
          settled = true;
          reject(new Error(`Child exited (${String(code)}) before HOOK_READY:${hook}. stdout=${stdoutBuf} stderr=${stderrBuf}`));
        }
      });
    });

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        if (child.pid) killPidHard(child.pid);
        reject(new Error(`Timed out waiting for HOOK_READY:${hook}. stdout=${stdoutBuf} stderr=${stderrBuf}`));
      }
    }, 180_000);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const match = new RegExp(`HOOK_READY:${hook}:${step}:0:PID=(\\d+)`).exec(stdoutBuf);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ child, pid: Number.parseInt(match[1], 10), exitPromise });
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });
  });
}

function runRunnerSync(args: readonly string[]): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const res = spawnSync(process.execPath, [RUNNER_JS, ...args], {
    cwd: ROOT_DIR,
    env: buildIsolatedEnv(),
    encoding: "utf8",
    timeout: 240_000,
    windowsHide: true,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function runAuditAndParse(runId: string): AuditReport {
  const res = runRunnerSync(["audit", "--run-id", runId, "--state-dir", TEST_STATE_DIR]);
  assert.equal(res.status, 0, `audit failed for ${runId}: stdout=${res.stdout} stderr=${res.stderr}`);
  return JSON.parse(res.stdout) as AuditReport;
}

function readJsonlEvents(runId: string): LedgerEvent[] {
  const p = path.join(ROOT_DIR, "runs", `${runId}.jsonl`);
  return fs
    .readFileSync(p, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as LedgerEvent);
}

// ==================== 15/15 CRASH-RECOVERY MATRIX (5 HOOKS x 3 REPS) ====================

let caseNum = 0;
for (const hook of HOOKS) {
  for (let rep = 1; rep <= 3; rep += 1) {
    caseNum += 1;
    const labelNum = String(caseNum).padStart(2, "0");
    test(`Recovery ${labelNum}/17 [${hook} rep ${rep}/3]: real taskkill /T /F -> resume -> audit PASS`, async () => {
      const runId = `rec-${hook.toLowerCase()}-r${rep}-${randomUUID().slice(0, 8)}`;
      try {
        const { pid, exitPromise } = await spawnUntilHookReady(runId, hook, "verify", 2);
        assert.ok(pid > 0, "Expected valid child PID");

        // Real OS hard termination via taskkill.exe /PID <PID> /T /F
        killPidHard(pid);
        await exitPromise;
        waitForProcessDead(pid);

        // Resume with exact same runId
        const resumed = runRunnerSync(["judge", "--run-id", runId, "--items", "2", "--state-dir", TEST_STATE_DIR]);
        assert.equal(resumed.status, 0, `Resume failed for ${runId}: ${resumed.stderr}\n${resumed.stdout}`);

        // Verify via independent CLI audit
        const audit = runAuditAndParse(runId);
        assert.equal(audit.passed, true, `Audit failed for ${runId}: ${audit.failures.join(" | ")}`);
        assert.equal(audit.checks.dbIntegrityOk, true);
        assert.equal(audit.checks.runCompleted, true);
        assert.equal(audit.checks.extraStartAfterDone, 0);
        assert.equal(audit.checks.resultHashInvariant, true);
        assert.ok(audit.checks.maxDonePerKey <= 1);
        assert.ok(audit.checks.maxEffectsPerKey <= 1);
        assert.equal(audit.checks.missingOrDuplicateCheckpointSeq, 0);
        assert.equal(audit.checks.missingOrDuplicateEventSeq, 0);
        assert.equal(audit.checks.hashChainValid, true);
        assert.equal(audit.checks.accountingMatches, true);
        assert.equal(audit.checks.activeItems, 0);
        assert.equal(audit.checks.mainUnchanged, true);
        assert.equal(audit.checks.jsonlMatchesDb, true);
        assert.equal(audit.checks.jsonlNoLocalPaths, true);

        // Verify hook-specific recovery semantics on item 0 verify step
        const events = readJsonlEvents(runId);
        const resumeEvents = events.filter((e) => e.phase === "RUN_RESUME");
        assert.equal(resumeEvents.length, 1, "Expected exactly 1 RUN_RESUME event");

        const item0Id = events.find((e) => e.role === "scout" && e.itemId !== null)?.itemId ?? null;
        assert.ok(item0Id !== null);
        const item0VerifyStarts = events.filter((e) => e.itemId === item0Id && e.role === "verify" && e.phase === "START");
        const item0VerifyReused = events.filter((e) => e.itemId === item0Id && e.role === "verify" && e.phase === "REUSED_RECEIVED");

        if (hook === "post-RECEIVED" || hook === "mid-commit") {
          assert.equal(item0VerifyStarts.length, 1, `Expected verify START=1 for ${hook} (no re-execution)`);
          assert.equal(item0VerifyReused.length, 1, `Expected REUSED_RECEIVED=1 for ${hook}`);
        } else if (hook === "post-commit") {
          assert.equal(item0VerifyStarts.length, 1, "Expected verify START=1 for post-commit (resumed at gate)");
          assert.equal(item0VerifyReused.length, 0, "Expected REUSED_RECEIVED=0 for post-commit");
        }
      } finally {
        cleanupRunArtifacts(runId);
      }
    });
  }
}

// ==================== 16/17: COMPLETED-RUN RESTART = 0 NEW WORK ====================

test("Recovery 16/17 [completed-run restart]: restarting completed run executes 0 new work", () => {
  const runId = `rec-completed-${randomUUID().slice(0, 8)}`;
  try {
    fs.mkdirSync(TEST_STATE_DIR, { recursive: true });
    const first = runRunnerSync(["judge", "--run-id", runId, "--items", "2", "--state-dir", TEST_STATE_DIR]);
    assert.equal(first.status, 0, `Initial run failed: ${first.stderr}`);

    const jsonlPath = path.join(ROOT_DIR, "runs", `${runId}.jsonl`);
    const beforeBytes = fs.readFileSync(jsonlPath, "utf8");
    const beforeHash = createHash("sha256").update(beforeBytes, "utf8").digest("hex");
    const beforeCount = readJsonlEvents(runId).length;

    // Restart with exact same runId
    const second = runRunnerSync(["judge", "--run-id", runId, "--items", "2", "--state-dir", TEST_STATE_DIR]);
    assert.equal(second.status, 0, `Restart failed: ${second.stderr}`);
    assert.match(second.stdout, /"alreadyCompleted":\s*true/);
    assert.match(second.stdout, /"newWorkExecuted":\s*0/);

    const afterBytes = fs.readFileSync(jsonlPath, "utf8");
    const afterHash = createHash("sha256").update(afterBytes, "utf8").digest("hex");
    const afterCount = readJsonlEvents(runId).length;
    assert.equal(afterCount, beforeCount, "Completed-run restart must append 0 events");
    assert.equal(afterHash, beforeHash, "Completed-run restart must leave JSONL byte-identical");

    const audit = runAuditAndParse(runId);
    assert.equal(audit.passed, true, `Audit failed: ${audit.failures.join(" | ")}`);
  } finally {
    cleanupRunArtifacts(runId);
  }
});

// ==================== 17/17: CONCURRENT 2ND-RUNNER REJECTION ====================

test("Recovery 17/17 [concurrent 2nd-runner rejection]: second runner on active runId is rejected", async () => {
  const runId = `rec-concurrent-${randomUUID().slice(0, 8)}`;
  let activePid = 0;
  try {
    const { pid, exitPromise } = await spawnUntilHookReady(runId, "mid-work", "verify", 2);
    activePid = pid;
    assert.equal(isProcessAlive(activePid), true);

    // Launch 2nd concurrent runner with identical runId while 1st runner holds active lock
    const second = runRunnerSync(["judge", "--run-id", runId, "--items", "2", "--state-dir", TEST_STATE_DIR]);
    assert.equal(second.status, 3, `Expected exit code 3 for concurrent 2nd runner, got ${second.status}: ${second.stderr}`);
    assert.match(second.stderr, /Concurrent second runner rejected/i);

    // Terminate 1st runner cleanly, then verify a subsequent resume completes & passes audit
    killPidHard(activePid);
    await exitPromise;
    waitForProcessDead(activePid);
    activePid = 0;

    const third = runRunnerSync(["judge", "--run-id", runId, "--items", "2", "--state-dir", TEST_STATE_DIR]);
    assert.equal(third.status, 0, `Post-rejection resume failed: ${third.stderr}`);

    const audit = runAuditAndParse(runId);
    assert.equal(audit.passed, true, `Audit failed: ${audit.failures.join(" | ")}`);
  } finally {
    if (activePid > 0) killPidHard(activePid);
    cleanupRunArtifacts(runId);
  }
});
