import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { compareCodeUnits, resolveGitExe } from "./utils.js";

export const CRUCIBLE_STEPS = ["scout", "plan", "patch", "verify", "gate", "handover"] as const;
export type CrucibleStep = (typeof CRUCIBLE_STEPS)[number];

export type StepStatus = "INTENT" | "RECEIVED" | "DONE" | "REJECTED" | "QUARANTINED" | "HOLD";
export type QueueItemKind = "mutation" | "witness" | "classify" | "patch" | "oracle_slice";
export type QueueItemState = "PENDING" | "ACTIVE" | "DONE" | "REJECTED" | "QUARANTINED" | "HOLD";
export type EventRole = CrucibleStep | "system" | "oracle";
export type EventPhase =
  | "RUN_START"
  | "RUN_RESUME"
  | "INTENT"
  | "START"
  | "RECEIVED"
  | "DONE"
  | "SKIPPED_DONE"
  | "REUSED_RECEIVED"
  | "REJECTED"
  | "QUARANTINED"
  | "HOLD"
  | "HEARTBEAT"
  | "RUN_COMPLETE";

export interface QueueItemSeed {
  readonly itemId: string;
  readonly idx: number;
  readonly kind: QueueItemKind;
  readonly targetKey: string;
  readonly payload: Record<string, unknown>;
}

export interface QueueItemRow {
  readonly runId: string;
  readonly itemId: string;
  readonly idx: number;
  readonly kind: QueueItemKind;
  readonly targetKey: string;
  readonly payloadJson: string;
  readonly currentStep: string;
  readonly state: QueueItemState;
  readonly outcomeJson: string | null;
}

export interface StepResultRow {
  readonly key: string;
  readonly runId: string;
  readonly itemId: string;
  readonly step: CrucibleStep;
  readonly inputHash: string;
  readonly status: StepStatus;
  readonly epoch: number;
  readonly outputJson: string | null;
  readonly outputHash: string | null;
  readonly artifactDir: string | null;
  readonly error: string | null;
  readonly startedUtc: string;
  readonly updatedUtc: string;
  readonly elapsedMs: number;
}

export interface CheckpointRecord {
  readonly runId: string;
  readonly seq: number;
  readonly baseSha: string;
  readonly workflowHash: string;
  readonly policyHash: string;
  readonly inputHash: string;
  readonly itemId: string;
  readonly step: string;
  readonly nextStep: string | null;
  readonly epoch: number;
  readonly key: string;
  readonly status: StepStatus;
  readonly omegaCheckpointJson: string | null;
  readonly outputHash: string | null;
  readonly prevHash: string;
  readonly rowHash: string;
  readonly utc: string;
  readonly elapsedMs: number;
}

export interface LedgerEvent {
  readonly runId: string;
  readonly seq: number;
  readonly utc: string;
  readonly monoElapsedS: number;
  readonly role: EventRole;
  readonly itemId: string | null;
  readonly key: string | null;
  readonly phase: EventPhase;
  readonly inputHash: string | null;
  readonly outputHash: string | null;
  readonly result: Record<string, unknown> | null;
  readonly error: string | null;
  readonly humanIntervention: boolean;
  readonly epoch: number;
  readonly elapsedMs: number;
}

export interface RunMetadataRow {
  readonly runId: string;
  readonly mode: string;
  readonly baseSha: string;
  readonly workflowHash: string;
  readonly policyHash: string;
  readonly initialInputHash: string;
  readonly expectedItems: number;
  readonly status: string;
  readonly activePid: number | null;
  readonly lockEpoch: number;
  readonly createdUtc: string;
  readonly updatedUtc: string;
  readonly completedUtc: string | null;
  readonly totalElapsedMs: number;
}

export interface AcquireRunResult {
  readonly resumed: boolean;
  readonly alreadyCompleted: boolean;
  readonly epoch: number;
  readonly run: RunMetadataRow;
}

export interface AuditReport {
  readonly runId: string;
  readonly passed: boolean;
  readonly checks: {
    readonly dbIntegrityOk: boolean;
    readonly runCompleted: boolean;
    readonly extraStartAfterDone: number;
    readonly resultHashInvariant: boolean;
    readonly maxDonePerKey: number;
    readonly maxEffectsPerKey: number;
    readonly missingOrDuplicateCheckpointSeq: number;
    readonly missingOrDuplicateEventSeq: number;
    readonly hashChainValid: boolean;
    readonly expectedItems: number;
    readonly doneItems: number;
    readonly rejectedItems: number;
    readonly heldOrQuarantinedItems: number;
    readonly activeItems: number;
    readonly accountingMatches: boolean;
    readonly mainUnchanged: boolean;
    readonly jsonlMatchesDb: boolean;
    readonly jsonlNoLocalPaths: boolean;
  };
  readonly failures: readonly string[];
}

export interface ShiftEligibilityReport {
  readonly runId: string;
  readonly shiftEligible: boolean;
  readonly auditPassed: boolean;
  readonly mode: string;
  readonly activeWorkSec: number;
  readonly wallSpanSec: number;
  readonly restarts: number;
  readonly humanInterventions: number;
  readonly maxUnexplainedGapSec: number;
  readonly reasons: readonly string[];
}

export class ConcurrentRunError extends Error {
  readonly code = "CONCURRENT_RUN_LOCKED";
  constructor(runId: string, activePid: number) {
    super(`Run ${runId} is already locked by active PID ${activePid}. Concurrent second runner rejected.`);
    this.name = "ConcurrentRunError";
  }
}

export class EpochFencingError extends Error {
  readonly code = "EPOCH_FENCED";
  constructor(runId: string, expectedEpoch: number) {
    super(`Write fenced out for run ${runId}: lock_epoch no longer matches ${expectedEpoch}.`);
    this.name = "EpochFencingError";
  }
}

export class LedgerHoldError extends Error {
  readonly code = "LEDGER_HOLD";
  constructor(message: string) {
    super(message);
    this.name = "LedgerHoldError";
  }
}

export class LedgerIntegrityError extends Error {
  readonly code = "LEDGER_INTEGRITY";
  constructor(message: string) {
    super(message);
    this.name = "LedgerIntegrityError";
  }
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort(compareCodeUnits)) {
    const v = obj[key];
    if (v !== undefined) {
      sorted[key] = canonicalize(v);
    }
  }
  return sorted;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function canonicalHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

export function computeItemId(
  baseSha: string,
  kind: string,
  targetKey: string,
  seed: string,
  policyHash: string
): string {
  return canonicalHash([baseSha, kind, targetKey, seed, policyHash]);
}

export function extractQueueSlotSignature(q: QueueItemSeed): Record<string, unknown> {
  const rawCands = Array.isArray(q.payload?.triageCandidates)
    ? (q.payload.triageCandidates as Array<Record<string, unknown>>)
    : [];
  const candidates = rawCands.map((c) => ({
    targetId: typeof c.targetId === "string" ? c.targetId : "",
    allowedProperties: Array.isArray(c.allowedProperties)
      ? c.allowedProperties.filter((p): p is string => typeof p === "string")
      : [],
  }));
  return {
    itemId: q.itemId,
    kind: q.kind,
    targetKey: q.targetKey,
    candidates,
  };
}

export function computeQueueManifestHash(queue: readonly QueueItemSeed[]): string {
  return canonicalHash(queue.map(extractQueueSlotSignature));
}

export function computeIdempotencyKey(
  runId: string,
  itemId: string,
  step: CrucibleStep,
  inputHash: string
): string {
  return `ns1/${runId}/${itemId}/${step}/${inputHash}`;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function resolveDefaultStateDir(baseDir: string = process.cwd()): string {
  return process.env.CRUCIBLE_STATE_DIR
    ? path.resolve(process.env.CRUCIBLE_STATE_DIR)
    : path.resolve(baseDir, ".crucible-state");
}

export function resolveDefaultTmpDir(): string {
  return path.resolve(process.env.CRUCIBLE_TMP_DIR ?? os.tmpdir());
}

export function resolveDefaultDbPath(runId?: string): string {
  const stateDir = resolveDefaultStateDir();
  if (process.env.CRUCIBLE_DB_PATH) {
    return path.resolve(process.env.CRUCIBLE_DB_PATH);
  }
  return runId ? path.join(stateDir, `crucible-${runId}.db`) : path.join(stateDir, "crucible.db");
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  workflow_hash TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  initial_input_json TEXT NOT NULL,
  initial_input_hash TEXT NOT NULL,
  expected_items INTEGER NOT NULL,
  status TEXT NOT NULL,
  active_pid INTEGER,
  lock_epoch INTEGER NOT NULL DEFAULT 0,
  created_utc TEXT NOT NULL,
  updated_utc TEXT NOT NULL,
  completed_utc TEXT,
  total_elapsed_ms INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS checkpoints (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  base_sha TEXT NOT NULL,
  workflow_hash TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  item_id TEXT NOT NULL,
  step TEXT NOT NULL,
  next_step TEXT,
  epoch INTEGER NOT NULL,
  key TEXT NOT NULL,
  status TEXT NOT NULL,
  omega_checkpoint_json TEXT,
  output_hash TEXT,
  prev_hash TEXT NOT NULL,
  row_hash TEXT NOT NULL,
  utc TEXT NOT NULL,
  elapsed_ms INTEGER NOT NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE IF NOT EXISTS step_results (
  key TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  step TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  output_json TEXT,
  output_hash TEXT,
  artifact_dir TEXT,
  error TEXT,
  started_utc TEXT NOT NULL,
  updated_utc TEXT NOT NULL,
  elapsed_ms INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS effect_receipts (
  key TEXT NOT NULL,
  effect_kind TEXT NOT NULL,
  run_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  step TEXT NOT NULL,
  artifact_path TEXT,
  output_hash TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  utc TEXT NOT NULL,
  PRIMARY KEY (key, effect_kind)
);

CREATE TABLE IF NOT EXISTS queue_items (
  run_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  kind TEXT NOT NULL,
  target_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  current_step TEXT NOT NULL,
  state TEXT NOT NULL,
  outcome_json TEXT,
  PRIMARY KEY (run_id, item_id)
);

CREATE TABLE IF NOT EXISTS events (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  utc TEXT NOT NULL,
  mono_elapsed_s REAL NOT NULL,
  role TEXT NOT NULL,
  item_id TEXT,
  key TEXT,
  phase TEXT NOT NULL,
  input_hash TEXT,
  output_hash TEXT,
  result_json TEXT,
  error TEXT,
  human_intervention INTEGER NOT NULL DEFAULT 0,
  epoch INTEGER NOT NULL,
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, seq)
);
`;

export class CrucibleLedger {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = FULL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.verifyIntegrityOrThrow();
    this.db.exec(SCHEMA_SQL);
  }

  verifyIntegrityOrThrow(): void {
    const row = this.db.prepare("PRAGMA integrity_check;").get() as Record<string, unknown> | undefined;
    const verdict = row ? String(Object.values(row)[0]) : "unknown";
    if (verdict.toLowerCase() !== "ok") {
      throw new LedgerIntegrityError(`SQLite PRAGMA integrity_check failed: ${verdict}`);
    }
  }

  private runTx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const res = fn();
      this.db.exec("COMMIT;");
      return res;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure if connection already rolled back.
      }
      throw err;
    }
  }

  private assertEpoch(runId: string, epoch: number): void {
    const row = this.db
      .prepare("SELECT lock_epoch, active_pid FROM runs WHERE run_id = ?")
      .get(runId) as { lock_epoch: number; active_pid: number | null } | undefined;
    if (!row || row.lock_epoch !== epoch) {
      throw new EpochFencingError(runId, epoch);
    }
  }

  private nextCheckpointSeqAndPrevHash(runId: string): { seq: number; prevHash: string } {
    const row = this.db
      .prepare("SELECT seq, row_hash FROM checkpoints WHERE run_id = ? ORDER BY seq DESC LIMIT 1")
      .get(runId) as { seq: number; row_hash: string } | undefined;
    return row ? { seq: row.seq + 1, prevHash: row.row_hash } : { seq: 1, prevHash: "GENESIS" };
  }

  private nextEventSeq(runId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events WHERE run_id = ?")
      .get(runId) as { max_seq: number };
    return Number(row.max_seq) + 1;
  }

  private insertCheckpointRow(params: {
    runId: string;
    baseSha: string;
    workflowHash: string;
    policyHash: string;
    inputHash: string;
    itemId: string;
    step: string;
    nextStep: string | null;
    epoch: number;
    key: string;
    status: StepStatus;
    omegaCheckpointJson: string | null;
    outputHash: string | null;
    elapsedMs: number;
    utc: string;
  }): number {
    const { seq, prevHash } = this.nextCheckpointSeqAndPrevHash(params.runId);
    const rowHash = canonicalHash([
      params.runId,
      seq,
      params.key,
      params.status,
      params.outputHash ?? "",
      prevHash,
    ]);
    this.db
      .prepare(
        `INSERT INTO checkpoints (
          run_id, seq, base_sha, workflow_hash, policy_hash, input_hash,
          item_id, step, next_step, epoch, key, status,
          omega_checkpoint_json, output_hash, prev_hash, row_hash, utc, elapsed_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        params.runId,
        seq,
        params.baseSha,
        params.workflowHash,
        params.policyHash,
        params.inputHash,
        params.itemId,
        params.step,
        params.nextStep,
        params.epoch,
        params.key,
        params.status,
        params.omegaCheckpointJson,
        params.outputHash,
        prevHash,
        rowHash,
        params.utc,
        params.elapsedMs
      );
    return seq;
  }

  private insertEventRow(params: {
    runId: string;
    utc: string;
    monoElapsedS: number;
    role: EventRole;
    itemId: string | null;
    key: string | null;
    phase: EventPhase;
    inputHash: string | null;
    outputHash: string | null;
    result: Record<string, unknown> | null;
    error: string | null;
    humanIntervention?: boolean;
    epoch: number;
    elapsedMs: number;
  }): number {
    const seq = this.nextEventSeq(params.runId);
    this.db
      .prepare(
        `INSERT INTO events (
          run_id, seq, utc, mono_elapsed_s, role, item_id, key, phase,
          input_hash, output_hash, result_json, error, human_intervention, epoch, elapsed_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        params.runId,
        seq,
        params.utc,
        Number(params.monoElapsedS.toFixed(3)),
        params.role,
        params.itemId,
        params.key,
        params.phase,
        params.inputHash,
        params.outputHash,
        params.result ? JSON.stringify(params.result) : null,
        params.error,
        params.humanIntervention ? 1 : 0,
        params.epoch,
        params.elapsedMs
      );
    return seq;
  }

  acquireOrResumeRun(params: {
    runId: string;
    mode: string;
    baseSha: string;
    workflowHash: string;
    policyHash: string;
    initialInput: Record<string, unknown>;
    queue: readonly QueueItemSeed[];
    monoElapsedS: number;
  }): AcquireRunResult {
    const now = new Date().toISOString();
    const queueManifestHash = computeQueueManifestHash(params.queue);
    const effectiveInitialInput =
      "queueManifestHash" in params.initialInput
        ? params.initialInput
        : { ...params.initialInput, queueManifestHash };
    const initialInputJson = canonicalJson(effectiveInitialInput);
    const initialInputHash = canonicalHash(effectiveInitialInput);

    return this.runTx(() => {
      const existing = this.db
        .prepare("SELECT * FROM runs WHERE run_id = ?")
        .get(params.runId) as Record<string, unknown> | undefined;

      if (existing) {
        const runRow = this.mapRunRow(existing);
        if (runRow.activePid !== null && runRow.activePid !== process.pid && isProcessAlive(runRow.activePid)) {
          throw new ConcurrentRunError(params.runId, runRow.activePid);
        }
        if (runRow.status === "HOLD") {
          throw new LedgerHoldError(`Run ${params.runId} is in HOLD status and cannot auto-resume.`);
        }
        if (
          runRow.baseSha !== params.baseSha ||
          runRow.workflowHash !== params.workflowHash ||
          runRow.policyHash !== params.policyHash ||
          runRow.initialInputHash !== initialInputHash
        ) {
          this.db
            .prepare("UPDATE runs SET status = 'HOLD', active_pid = NULL, updated_utc = ? WHERE run_id = ?")
            .run(now, params.runId);
          throw new LedgerHoldError(
            `Run ${params.runId} state/input hash mismatch on resume (expected baseSha=${runRow.baseSha}, workflowHash=${runRow.workflowHash}, policyHash=${runRow.policyHash}, inputHash=${runRow.initialInputHash}). Marked HOLD.`
          );
        }
        if (runRow.status === "COMPLETED") {
          return { resumed: true, alreadyCompleted: true, epoch: runRow.lockEpoch, run: runRow };
        }

        const nextEpoch = runRow.lockEpoch + 1;
        this.db
          .prepare(
            "UPDATE runs SET lock_epoch = ?, active_pid = ?, status = 'RUNNING', updated_utc = ? WHERE run_id = ?"
          )
          .run(nextEpoch, process.pid, now, params.runId);

        this.insertEventRow({
          runId: params.runId,
          utc: now,
          monoElapsedS: params.monoElapsedS,
          role: "system",
          itemId: null,
          key: null,
          phase: "RUN_RESUME",
          inputHash: initialInputHash,
          outputHash: null,
          result: { previousPid: runRow.activePid, newPid: process.pid, epoch: nextEpoch },
          error: null,
          epoch: nextEpoch,
          elapsedMs: 0,
        });

        const updated = this.mapRunRow(
          this.db.prepare("SELECT * FROM runs WHERE run_id = ?").get(params.runId) as Record<string, unknown>
        );
        return { resumed: true, alreadyCompleted: false, epoch: nextEpoch, run: updated };
      }

      const epoch = 1;
      this.db
        .prepare(
          `INSERT INTO runs (
            run_id, mode, base_sha, workflow_hash, policy_hash,
            initial_input_json, initial_input_hash, expected_items,
            status, active_pid, lock_epoch, created_utc, updated_utc, completed_utc, total_elapsed_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'RUNNING', ?, ?, ?, ?, NULL, 0)`
        )
        .run(
          params.runId,
          params.mode,
          params.baseSha,
          params.workflowHash,
          params.policyHash,
          initialInputJson,
          initialInputHash,
          params.queue.length,
          process.pid,
          epoch,
          now,
          now
        );

      const insertItem = this.db.prepare(
        `INSERT INTO queue_items (
          run_id, item_id, idx, kind, target_key, payload_json, current_step, state, outcome_json
        ) VALUES (?, ?, ?, ?, ?, ?, 'scout', 'PENDING', NULL)`
      );
      for (const item of params.queue) {
        insertItem.run(
          params.runId,
          item.itemId,
          item.idx,
          item.kind,
          item.targetKey,
          canonicalJson(item.payload)
        );
      }

      this.insertEventRow({
        runId: params.runId,
        utc: now,
        monoElapsedS: params.monoElapsedS,
        role: "system",
        itemId: null,
        key: null,
        phase: "RUN_START",
        inputHash: initialInputHash,
        outputHash: null,
        result: { mode: params.mode, expectedItems: params.queue.length, pid: process.pid, baseSha: params.baseSha },
        error: null,
        epoch,
        elapsedMs: 0,
      });

      const created = this.mapRunRow(
        this.db.prepare("SELECT * FROM runs WHERE run_id = ?").get(params.runId) as Record<string, unknown>
      );
      return { resumed: false, alreadyCompleted: false, epoch, run: created };
    });
  }

  getRun(runId: string): RunMetadataRow | null {
    const row = this.db.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRunRow(row) : null;
  }

  getQueueItems(runId: string): QueueItemRow[] {
    const rows = this.db
      .prepare("SELECT * FROM queue_items WHERE run_id = ? ORDER BY idx ASC")
      .all(runId) as Record<string, unknown>[];
    return rows.map((r) => ({
      runId: String(r.run_id),
      itemId: String(r.item_id),
      idx: Number(r.idx),
      kind: String(r.kind) as QueueItemKind,
      targetKey: String(r.target_key),
      payloadJson: String(r.payload_json),
      currentStep: String(r.current_step),
      state: String(r.state) as QueueItemState,
      outcomeJson: r.outcome_json === null ? null : String(r.outcome_json),
    }));
  }

  getStepResult(key: string): StepResultRow | null {
    const r = this.db.prepare("SELECT * FROM step_results WHERE key = ?").get(key) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    return {
      key: String(r.key),
      runId: String(r.run_id),
      itemId: String(r.item_id),
      step: String(r.step) as CrucibleStep,
      inputHash: String(r.input_hash),
      status: String(r.status) as StepStatus,
      epoch: Number(r.epoch),
      outputJson: r.output_json === null ? null : String(r.output_json),
      outputHash: r.output_hash === null ? null : String(r.output_hash),
      artifactDir: r.artifact_dir === null ? null : String(r.artifact_dir),
      error: r.error === null ? null : String(r.error),
      startedUtc: String(r.started_utc),
      updatedUtc: String(r.updated_utc),
      elapsedMs: Number(r.elapsed_ms),
    };
  }

  getLastValidOmegaCheckpoint(runId: string, itemId: string): CheckpointRecord | null {
    const r = this.db
      .prepare(
        `SELECT * FROM checkpoints
         WHERE run_id = ? AND item_id = ? AND status IN ('DONE', 'REJECTED', 'QUARANTINED')
           AND omega_checkpoint_json IS NOT NULL
         ORDER BY seq DESC LIMIT 1`
      )
      .get(runId, itemId) as Record<string, unknown> | undefined;
    return r ? this.mapCheckpointRow(r) : null;
  }

  /**
   * Rehydrate cumulative run progress directly from persisted SQLite step_results so
   * crash-resumed runs never reset prior confirmed baseline-killed sites, cross-killed sites,
   * per-site/per-key attempt caps, or Tirion patch budgets.
   */
  rehydrateRunProgress(
    runId: string,
    opts?: { readonly excludeItemId?: string }
  ): {
    readonly confirmedKilledSiteIds: readonly string[];
    readonly confirmedSurvivedSiteIds: readonly string[];
    readonly crossKilledSiteIds: readonly string[];
    readonly attemptedSiteIds: readonly string[];
    readonly attemptedWitnessKeys: readonly string[];
    readonly seenWitnessInputHashes: readonly string[];
    readonly acceptedPatchRecords: ReadonlyArray<{
      readonly siteId: string;
      readonly propertyId: string | null;
      readonly diffHash: string;
    }>;
    readonly tirionPatchAttempts: number;
  } {
    const killedSiteIds: string[] = [];
    const seenKilled = new Set<string>();
    const survivedSiteIds: string[] = [];
    const seenSurvived = new Set<string>();
    const crossKilledSiteIds: string[] = [];
    const seenCrossKilled = new Set<string>();
    const seenWitnessInputHashes: string[] = [];
    const seenWitnessInputHashSet = new Set<string>();
    const acceptedPatchRecords: Array<{
      readonly siteId: string;
      readonly propertyId: string | null;
      readonly diffHash: string;
    }> = [];

    const scoutRows = this.db
      .prepare(
        `SELECT output_json FROM step_results
         WHERE run_id = ? AND step = 'scout' AND status IN ('RECEIVED', 'DONE') AND output_json IS NOT NULL
         ORDER BY rowid ASC`
      )
      .all(runId) as Array<{ output_json: string }>;

    for (const row of scoutRows) {
      try {
        const parsed = JSON.parse(row.output_json) as Record<string, unknown>;
        if (Array.isArray(parsed.scoutKilledSiteIds)) {
          for (const rawId of parsed.scoutKilledSiteIds) {
            if (typeof rawId === "string" && rawId.trim().length > 0 && !seenKilled.has(rawId.trim())) {
              const id = rawId.trim();
              seenKilled.add(id);
              killedSiteIds.push(id);
            }
          }
        }
        if (Array.isArray(parsed.scoutSurvivedSiteIds)) {
          for (const rawId of parsed.scoutSurvivedSiteIds) {
            if (typeof rawId === "string" && rawId.trim().length > 0 && !seenSurvived.has(rawId.trim())) {
              const id = rawId.trim();
              seenSurvived.add(id);
              survivedSiteIds.push(id);
            }
          }
        }
        if (parsed.scoutStatus === "killed" && typeof parsed.siteId === "string") {
          const id = parsed.siteId.trim();
          if (id.length > 0 && !seenKilled.has(id)) {
            seenKilled.add(id);
            killedSiteIds.push(id);
          }
        } else if (parsed.scoutStatus === "survived" && typeof parsed.siteId === "string") {
          const id = parsed.siteId.trim();
          if (id.length > 0 && !seenSurvived.has(id)) {
            seenSurvived.add(id);
            survivedSiteIds.push(id);
          }
        }
      } catch {
        // Ignore malformed legacy output_json; integrity audit catches corruption separately.
      }
    }

    const verifyRows = this.db
      .prepare(
        `SELECT item_id, output_json FROM step_results
         WHERE run_id = ? AND step = 'verify' AND status IN ('RECEIVED', 'DONE') AND output_json IS NOT NULL
         ORDER BY rowid ASC`
      )
      .all(runId) as Array<{ item_id: string; output_json: string }>;
    for (const row of verifyRows) {
      try {
        const parsed = JSON.parse(row.output_json) as Record<string, unknown>;
        if (Array.isArray(parsed.crossKilledSiteIds)) {
          for (const rawId of parsed.crossKilledSiteIds) {
            if (typeof rawId === "string" && rawId.trim().length > 0 && !seenCrossKilled.has(rawId.trim())) {
              const id = rawId.trim();
              seenCrossKilled.add(id);
              crossKilledSiteIds.push(id);
            }
          }
        }
        if (opts?.excludeItemId === undefined || row.item_id !== opts.excludeItemId) {
          const wEval =
            parsed.witnessEval && typeof parsed.witnessEval === "object"
              ? (parsed.witnessEval as Record<string, unknown>)
              : null;
          const wHash =
            typeof parsed.witnessInputHash === "string"
              ? parsed.witnessInputHash.trim()
              : typeof wEval?.inputHash === "string"
                ? wEval.inputHash.trim()
                : "";
          if (wHash.length > 0 && (parsed.verified === true || wEval?.valid === true) && !seenWitnessInputHashSet.has(wHash)) {
            seenWitnessInputHashSet.add(wHash);
            seenWitnessInputHashes.push(wHash);
          }
          if (parsed.verified === true && parsed.isCodePatch === true && typeof parsed.diffHash === "string" && parsed.diffHash.trim().length > 0) {
            const siteId =
              typeof parsed.siteId === "string"
                ? parsed.siteId.trim()
                : typeof parsed.selectedTargetId === "string"
                  ? parsed.selectedTargetId.trim()
                  : "";
            const propertyId =
              typeof parsed.selectedPropertyId === "string" && parsed.selectedPropertyId.trim().length > 0
                ? parsed.selectedPropertyId.trim()
                : null;
            acceptedPatchRecords.push({
              siteId,
              propertyId,
              diffHash: parsed.diffHash.trim(),
            });
          }
        }
      } catch {
        // Ignore malformed output_json.
      }
    }

    const attemptedItemIds = new Set<string>();
    const attemptedSiteIdSet = new Set<string>();
    const attemptedWitnessKeySet = new Set<string>();
    const patchRows = this.db
      .prepare(
        `SELECT item_id, status, output_json, artifact_dir FROM step_results
         WHERE run_id = ? AND step = 'patch'
         ORDER BY rowid ASC`
      )
      .all(runId) as Array<{
      item_id: string;
      status: string;
      output_json: string | null;
      artifact_dir: string | null;
    }>;

    for (const row of patchRows) {
      let parsed: Record<string, unknown> | null = null;
      if (row.output_json !== null) {
        try {
          parsed = JSON.parse(row.output_json) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
      }
      const isTirionAttempt =
        row.status === "QUARANTINED" ||
        parsed?.tirionAttempt === true ||
        (row.status === "INTENT" &&
          row.artifact_dir !== null &&
          fs.existsSync(path.join(row.artifact_dir, "external.invoked")));
      const isExecutedPatch =
        isTirionAttempt ||
        (row.status !== "INTENT" && parsed?.stageExecuted === true && parsed?.patchSkipped !== true);

      if (isTirionAttempt) {
        attemptedItemIds.add(row.item_id);
      }
      if (isExecutedPatch && (opts?.excludeItemId === undefined || row.item_id !== opts.excludeItemId)) {
        const siteIdVal =
          typeof parsed?.siteId === "string"
            ? parsed.siteId.trim()
            : typeof parsed?.selectedTargetId === "string" && parsed?.isCodePatch === true
              ? parsed.selectedTargetId.trim()
              : "";
        if (siteIdVal.length > 0) {
          attemptedSiteIdSet.add(siteIdVal);
        }
        const witnessKeyVal =
          typeof parsed?.witnessKey === "string"
            ? parsed.witnessKey.trim()
            : typeof parsed?.selectedTargetId === "string" && parsed?.witnessCandidateJson !== undefined
              ? parsed.selectedTargetId.trim()
              : "";
        if (witnessKeyVal.length > 0) {
          attemptedWitnessKeySet.add(witnessKeyVal);
        }
      }
    }

    return {
      confirmedKilledSiteIds: killedSiteIds,
      confirmedSurvivedSiteIds: survivedSiteIds,
      crossKilledSiteIds,
      attemptedSiteIds: Array.from(attemptedSiteIdSet),
      attemptedWitnessKeys: Array.from(attemptedWitnessKeySet),
      seenWitnessInputHashes,
      acceptedPatchRecords,
      tirionPatchAttempts: attemptedItemIds.size,
    };
  }

  recordIntent(params: {
    runId: string;
    epoch: number;
    baseSha: string;
    workflowHash: string;
    policyHash: string;
    itemId: string;
    step: CrucibleStep;
    nextStep: string | null;
    inputHash: string;
    key: string;
    artifactDir: string;
    monoElapsedS: number;
  }): void {
    const now = new Date().toISOString();
    this.runTx(() => {
      this.assertEpoch(params.runId, params.epoch);
      const existing = this.getStepResult(params.key);
      if (existing && (existing.status === "DONE" || existing.status === "RECEIVED")) {
        return;
      }
      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO step_results (
              key, run_id, item_id, step, input_hash, status, epoch,
              output_json, output_hash, artifact_dir, error, started_utc, updated_utc, elapsed_ms
            ) VALUES (?, ?, ?, ?, ?, 'INTENT', ?, NULL, NULL, ?, NULL, ?, ?, 0)`
          )
          .run(
            params.key,
            params.runId,
            params.itemId,
            params.step,
            params.inputHash,
            params.epoch,
            params.artifactDir,
            now,
            now
          );
      } else {
        this.db
          .prepare(
            `UPDATE step_results SET status = 'INTENT', epoch = ?, artifact_dir = ?, updated_utc = ? WHERE key = ?`
          )
          .run(params.epoch, params.artifactDir, now, params.key);
      }

      this.db
        .prepare("UPDATE queue_items SET current_step = ?, state = 'ACTIVE' WHERE run_id = ? AND item_id = ?")
        .run(params.step, params.runId, params.itemId);

      this.insertCheckpointRow({
        runId: params.runId,
        baseSha: params.baseSha,
        workflowHash: params.workflowHash,
        policyHash: params.policyHash,
        inputHash: params.inputHash,
        itemId: params.itemId,
        step: params.step,
        nextStep: params.nextStep,
        epoch: params.epoch,
        key: params.key,
        status: "INTENT",
        omegaCheckpointJson: null,
        outputHash: null,
        elapsedMs: 0,
        utc: now,
      });

      this.insertEventRow({
        runId: params.runId,
        utc: now,
        monoElapsedS: params.monoElapsedS,
        role: params.step,
        itemId: params.itemId,
        key: params.key,
        phase: "INTENT",
        inputHash: params.inputHash,
        outputHash: null,
        result: { step: params.step, epoch: params.epoch },
        error: null,
        epoch: params.epoch,
        elapsedMs: 0,
      });

      this.insertEventRow({
        runId: params.runId,
        utc: now,
        monoElapsedS: params.monoElapsedS,
        role: params.step,
        itemId: params.itemId,
        key: params.key,
        phase: "START",
        inputHash: params.inputHash,
        outputHash: null,
        result: { step: params.step, epoch: params.epoch },
        error: null,
        epoch: params.epoch,
        elapsedMs: 0,
      });
    });
  }

  recordReceived(params: {
    runId: string;
    epoch: number;
    baseSha: string;
    workflowHash: string;
    policyHash: string;
    itemId: string;
    step: CrucibleStep;
    nextStep: string | null;
    inputHash: string;
    key: string;
    effectKind: string;
    output: Record<string, unknown>;
    outputHash: string;
    artifactPath: string | null;
    elapsedMs: number;
    monoElapsedS: number;
  }): void {
    const now = new Date().toISOString();
    const outputJson = canonicalJson(params.output);
    this.runTx(() => {
      this.assertEpoch(params.runId, params.epoch);
      this.db
        .prepare(
          `UPDATE step_results
           SET status = 'RECEIVED', epoch = ?, output_json = ?, output_hash = ?, updated_utc = ?, elapsed_ms = ?
           WHERE key = ?`
        )
        .run(params.epoch, outputJson, params.outputHash, now, params.elapsedMs, params.key);

      this.db
        .prepare(
          `INSERT OR IGNORE INTO effect_receipts (
            key, effect_kind, run_id, item_id, step, artifact_path, output_hash, epoch, utc
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          params.key,
          params.effectKind,
          params.runId,
          params.itemId,
          params.step,
          params.artifactPath,
          params.outputHash,
          params.epoch,
          now
        );

      this.insertCheckpointRow({
        runId: params.runId,
        baseSha: params.baseSha,
        workflowHash: params.workflowHash,
        policyHash: params.policyHash,
        inputHash: params.inputHash,
        itemId: params.itemId,
        step: params.step,
        nextStep: params.nextStep,
        epoch: params.epoch,
        key: params.key,
        status: "RECEIVED",
        omegaCheckpointJson: null,
        outputHash: params.outputHash,
        elapsedMs: params.elapsedMs,
        utc: now,
      });

      this.insertEventRow({
        runId: params.runId,
        utc: now,
        monoElapsedS: params.monoElapsedS,
        role: params.step,
        itemId: params.itemId,
        key: params.key,
        phase: "RECEIVED",
        inputHash: params.inputHash,
        outputHash: params.outputHash,
        result: params.output,
        error: null,
        epoch: params.epoch,
        elapsedMs: params.elapsedMs,
      });
    });
  }

  recordReusedReceivedEvent(params: {
    runId: string;
    epoch: number;
    itemId: string;
    step: CrucibleStep;
    key: string;
    inputHash: string;
    outputHash: string;
    monoElapsedS: number;
  }): void {
    const now = new Date().toISOString();
    this.runTx(() => {
      this.assertEpoch(params.runId, params.epoch);
      this.insertEventRow({
        runId: params.runId,
        utc: now,
        monoElapsedS: params.monoElapsedS,
        role: params.step,
        itemId: params.itemId,
        key: params.key,
        phase: "REUSED_RECEIVED",
        inputHash: params.inputHash,
        outputHash: params.outputHash,
        result: { reused: true },
        error: null,
        epoch: params.epoch,
        elapsedMs: 0,
      });
    });
  }

  commitStepDoneAtomic(
    params: {
      runId: string;
      epoch: number;
      baseSha: string;
      workflowHash: string;
      policyHash: string;
      itemId: string;
      step: CrucibleStep;
      nextStep: string | null;
      inputHash: string;
      key: string;
      effectKind: string;
      terminalStatus: "DONE" | "REJECTED" | "QUARANTINED";
      queueState: QueueItemState;
      omegaCheckpoint: unknown;
      output: Record<string, unknown>;
      outputHash: string;
      artifactPath: string | null;
      elapsedMs: number;
      monoElapsedS: number;
      error?: string | null;
    },
    onBeforeCommitHook?: () => void
  ): void {
    const now = new Date().toISOString();
    const outputJson = canonicalJson(params.output);
    const omegaJson = JSON.stringify(params.omegaCheckpoint);

    this.runTx(() => {
      this.assertEpoch(params.runId, params.epoch);
      this.db
        .prepare(
          `INSERT INTO step_results (
            key, run_id, item_id, step, input_hash, status, epoch,
            output_json, output_hash, artifact_dir, error, started_utc, updated_utc, elapsed_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET
            status = excluded.status,
            epoch = excluded.epoch,
            output_json = excluded.output_json,
            output_hash = excluded.output_hash,
            error = excluded.error,
            updated_utc = excluded.updated_utc,
            elapsed_ms = excluded.elapsed_ms`
        )
        .run(
          params.key,
          params.runId,
          params.itemId,
          params.step,
          params.inputHash,
          params.terminalStatus,
          params.epoch,
          outputJson,
          params.outputHash,
          params.artifactPath,
          params.error ?? null,
          now,
          now,
          params.elapsedMs
        );

      this.db
        .prepare(
          `INSERT OR IGNORE INTO effect_receipts (
            key, effect_kind, run_id, item_id, step, artifact_path, output_hash, epoch, utc
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          params.key,
          params.effectKind,
          params.runId,
          params.itemId,
          params.step,
          params.artifactPath,
          params.outputHash,
          params.epoch,
          now
        );

      this.insertCheckpointRow({
        runId: params.runId,
        baseSha: params.baseSha,
        workflowHash: params.workflowHash,
        policyHash: params.policyHash,
        inputHash: params.inputHash,
        itemId: params.itemId,
        step: params.step,
        nextStep: params.nextStep,
        epoch: params.epoch,
        key: params.key,
        status: params.terminalStatus,
        omegaCheckpointJson: omegaJson,
        outputHash: params.outputHash,
        elapsedMs: params.elapsedMs,
        utc: now,
      });

      this.db
        .prepare(
          `UPDATE queue_items
           SET current_step = ?, state = ?, outcome_json = ?
           WHERE run_id = ? AND item_id = ?`
        )
        .run(
          params.nextStep ?? params.step,
          params.queueState,
          params.queueState === "ACTIVE" || params.queueState === "PENDING" ? null : outputJson,
          params.runId,
          params.itemId
        );

      this.insertEventRow({
        runId: params.runId,
        utc: now,
        monoElapsedS: params.monoElapsedS,
        role: params.step,
        itemId: params.itemId,
        key: params.key,
        phase: params.terminalStatus,
        inputHash: params.inputHash,
        outputHash: params.outputHash,
        result: params.output,
        error: params.error ?? null,
        epoch: params.epoch,
        elapsedMs: params.elapsedMs,
      });

      if (onBeforeCommitHook) {
        onBeforeCommitHook();
      }
    });
  }

  recordHeartbeat(params: {
    runId: string;
    epoch: number;
    monoElapsedS: number;
    metrics: Record<string, unknown>;
  }): void {
    const now = new Date().toISOString();
    this.runTx(() => {
      this.assertEpoch(params.runId, params.epoch);
      this.insertEventRow({
        runId: params.runId,
        utc: now,
        monoElapsedS: params.monoElapsedS,
        role: "system",
        itemId: null,
        key: null,
        phase: "HEARTBEAT",
        inputHash: null,
        outputHash: null,
        result: params.metrics,
        error: null,
        epoch: params.epoch,
        elapsedMs: 0,
      });
    });
  }

  completeRun(runId: string, epoch: number, totalElapsedMs: number, monoElapsedS: number, summary: Record<string, unknown>): void {
    const now = new Date().toISOString();
    this.runTx(() => {
      this.assertEpoch(runId, epoch);
      this.db
        .prepare(
          `UPDATE runs
           SET status = 'COMPLETED', active_pid = NULL, updated_utc = ?, completed_utc = ?, total_elapsed_ms = ?
           WHERE run_id = ?`
        )
        .run(now, now, totalElapsedMs, runId);

      this.insertEventRow({
        runId,
        utc: now,
        monoElapsedS,
        role: "system",
        itemId: null,
        key: null,
        phase: "RUN_COMPLETE",
        inputHash: null,
        outputHash: canonicalHash(summary),
        result: summary,
        error: null,
        epoch,
        elapsedMs: totalElapsedMs,
      });
    });
  }

  releaseLockOnFailure(runId: string, epoch: number, status: "FAILED" | "HOLD", reason: string, monoElapsedS: number): void {
    const now = new Date().toISOString();
    try {
      this.runTx(() => {
        this.assertEpoch(runId, epoch);
        this.db
          .prepare("UPDATE runs SET status = ?, active_pid = NULL, updated_utc = ? WHERE run_id = ?")
          .run(status, now, runId);
        this.insertEventRow({
          runId,
          utc: now,
          monoElapsedS,
          role: "system",
          itemId: null,
          key: null,
          phase: status === "HOLD" ? "HOLD" : "REJECTED",
          inputHash: null,
          outputHash: null,
          result: { status },
          error: reason,
          epoch,
          elapsedMs: 0,
        });
      });
    } catch {
      // Best-effort lock release on error path.
    }
  }

  listEvents(runId: string): LedgerEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE run_id = ? ORDER BY seq ASC")
      .all(runId) as Record<string, unknown>[];
    return rows.map((r) => ({
      runId: String(r.run_id),
      seq: Number(r.seq),
      utc: String(r.utc),
      monoElapsedS: Number(r.mono_elapsed_s),
      role: String(r.role) as EventRole,
      itemId: r.item_id === null ? null : String(r.item_id),
      key: r.key === null ? null : String(r.key),
      phase: String(r.phase) as EventPhase,
      inputHash: r.input_hash === null ? null : String(r.input_hash),
      outputHash: r.output_hash === null ? null : String(r.output_hash),
      result: r.result_json === null ? null : (JSON.parse(String(r.result_json)) as Record<string, unknown>),
      error: r.error === null ? null : String(r.error),
      humanIntervention: Number(r.human_intervention) !== 0,
      epoch: Number(r.epoch),
      elapsedMs: Number(r.elapsed_ms),
    }));
  }

  exportJsonlAtomic(runId: string, outPath: string): void {
    const target = path.resolve(outPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const events = this.listEvents(runId);
    const body = events.map((ev) => JSON.stringify(ev)).join("\n") + (events.length > 0 ? "\n" : "");
    const tmpPath = `${target}.tmp.${process.pid}.${Date.now()}`;

    const fd = fs.openSync(tmpPath, "w");
    try {
      fs.writeFileSync(fd, body, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    let lastErr: unknown;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        fs.renameSync(tmpPath, target);
        return;
      } catch (err) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") {
          break;
        }
        // Bounded synchronous backoff via Atomics.wait on private buffer only for Windows rename sharing violation
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
      }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw lastErr;
  }

  auditRun(runId: string, repoDir: string, jsonlPath: string): AuditReport {
    const failures: string[] = [];

    let dbIntegrityOk = false;
    try {
      this.verifyIntegrityOrThrow();
      dbIntegrityOk = true;
    } catch (err) {
      failures.push(`DB integrity check failed: ${(err as Error).message}`);
    }

    const run = this.getRun(runId);
    if (!run) {
      return {
        runId,
        passed: false,
        checks: {
          dbIntegrityOk,
          runCompleted: false,
          extraStartAfterDone: -1,
          resultHashInvariant: false,
          maxDonePerKey: 0,
          maxEffectsPerKey: 0,
          missingOrDuplicateCheckpointSeq: -1,
          missingOrDuplicateEventSeq: -1,
          hashChainValid: false,
          expectedItems: 0,
          doneItems: 0,
          rejectedItems: 0,
          heldOrQuarantinedItems: 0,
          activeItems: 0,
          accountingMatches: false,
          mainUnchanged: false,
          jsonlMatchesDb: false,
          jsonlNoLocalPaths: false,
        },
        failures: [`Run ${runId} not found in ledger ${this.dbPath}`],
      };
    }

    const runCompleted = run.status === "COMPLETED" && run.activePid === null;
    if (!runCompleted) {
      failures.push(`Run status is ${run.status} (activePid=${String(run.activePid)}), expected COMPLETED with null activePid.`);
    }

    // Checkpoints sequence, hash chain, DONE count per key, result hash invariance
    const cpRows = (
      this.db.prepare("SELECT * FROM checkpoints WHERE run_id = ? ORDER BY seq ASC").all(runId) as Record<
        string,
        unknown
      >[]
    ).map((r) => this.mapCheckpointRow(r));

    let missingOrDuplicateCheckpointSeq = 0;
    let hashChainValid = true;
    let prevHash = "GENESIS";
    const doneCountByKey = new Map<string, number>();
    const doneHashByKey = new Map<string, string>();
    let resultHashInvariant = true;

    for (let i = 0; i < cpRows.length; i += 1) {
      const cp = cpRows[i];
      if (cp.seq !== i + 1) missingOrDuplicateCheckpointSeq += 1;
      const expectedRowHash = canonicalHash([
        cp.runId,
        cp.seq,
        cp.key,
        cp.status,
        cp.outputHash ?? "",
        prevHash,
      ]);
      if (cp.prevHash !== prevHash || cp.rowHash !== expectedRowHash) {
        hashChainValid = false;
      }
      prevHash = cp.rowHash;

      if (cp.status === "DONE" || cp.status === "REJECTED" || cp.status === "QUARANTINED") {
        doneCountByKey.set(cp.key, (doneCountByKey.get(cp.key) ?? 0) + 1);
        if (cp.outputHash === null || cp.outputHash.length === 0) {
          resultHashInvariant = false;
        } else {
          const prevOut = doneHashByKey.get(cp.key);
          if (prevOut !== undefined && prevOut !== cp.outputHash) {
            resultHashInvariant = false;
          }
          doneHashByKey.set(cp.key, cp.outputHash);
        }
      }
    }
    if (missingOrDuplicateCheckpointSeq > 0) {
      failures.push(`Checkpoint sequence has ${missingOrDuplicateCheckpointSeq} gap(s)/duplicate(s).`);
    }
    if (!hashChainValid) {
      failures.push("Checkpoint hash chain validation failed.");
    }

    // Verify every terminal checkpoint has a non-null step_results row whose recomputed canonical SHA-256 equals checkpoint.outputHash.
    const stepRows = this.db
      .prepare("SELECT key, status, output_json, output_hash FROM step_results WHERE run_id = ?")
      .all(runId) as Array<{ key: string; status: string; output_json: string | null; output_hash: string | null }>;
    const stepRowByKey = new Map<string, { status: string; output_json: string | null; output_hash: string | null }>();
    for (const sr of stepRows) {
      stepRowByKey.set(sr.key, sr);
      if (sr.status === "DONE" || sr.status === "REJECTED" || sr.status === "QUARANTINED") {
        if (sr.output_json === null || sr.output_hash === null) {
          resultHashInvariant = false;
        } else {
          try {
            const parsed = JSON.parse(sr.output_json) as unknown;
            if (canonicalHash(parsed) !== sr.output_hash) {
              resultHashInvariant = false;
            }
          } catch {
            resultHashInvariant = false;
          }
        }
      }
      const cpHash = doneHashByKey.get(sr.key);
      if (cpHash !== undefined && sr.output_hash !== cpHash) {
        resultHashInvariant = false;
      }
    }

    for (const [key, cpHash] of doneHashByKey.entries()) {
      const sr = stepRowByKey.get(key);
      if (!sr || sr.output_json === null || sr.output_hash === null) {
        resultHashInvariant = false;
        continue;
      }
      if (sr.output_hash !== cpHash) {
        resultHashInvariant = false;
        continue;
      }
      try {
        const parsed = JSON.parse(sr.output_json) as unknown;
        if (canonicalHash(parsed) !== cpHash) {
          resultHashInvariant = false;
        }
      } catch {
        resultHashInvariant = false;
      }
    }

    const receiptRows = this.db
      .prepare("SELECT key, effect_kind, output_hash, COUNT(*) AS cnt FROM effect_receipts WHERE run_id = ? GROUP BY key, effect_kind")
      .all(runId) as Array<{ key: string; effect_kind: string; output_hash: string; cnt: number }>;
    const effectsPerKey = new Map<string, number>();
    for (const rr of receiptRows) {
      effectsPerKey.set(rr.key, (effectsPerKey.get(rr.key) ?? 0) + Number(rr.cnt));
      const cpHash = doneHashByKey.get(rr.key);
      if (cpHash !== undefined && rr.output_hash !== cpHash) {
        resultHashInvariant = false;
      }
    }
    for (const key of doneHashByKey.keys()) {
      if (!effectsPerKey.has(key)) {
        resultHashInvariant = false;
      }
    }
    if (!resultHashInvariant) {
      failures.push(
        "Result body/hash invariant failed: missing or tampered step_results/effect_receipts output_json vs checkpoint output_hash."
      );
    }

    const maxDonePerKey = doneCountByKey.size === 0 ? 0 : Math.max(...doneCountByKey.values());
    const maxEffectsPerKey = effectsPerKey.size === 0 ? 0 : Math.max(...effectsPerKey.values());
    if (maxDonePerKey > 1) {
      failures.push(`Key recorded DONE more than once (maxDonePerKey=${maxDonePerKey}).`);
    }
    if (maxEffectsPerKey > 1) {
      failures.push(`Key recorded multiple effect receipts (maxEffectsPerKey=${maxEffectsPerKey}).`);
    }

    // Events sequence + zero extra START after DONE + event payload hash parity
    const events = this.listEvents(runId);
    let missingOrDuplicateEventSeq = 0;
    const seenDoneKeys = new Set<string>();
    let extraStartAfterDone = 0;
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      if (ev.seq !== i + 1) missingOrDuplicateEventSeq += 1;
      if (ev.key !== null) {
        if (ev.phase === "DONE" || ev.phase === "REJECTED" || ev.phase === "QUARANTINED") {
          seenDoneKeys.add(ev.key);
          if (ev.result === null || ev.outputHash === null || canonicalHash(ev.result) !== ev.outputHash) {
            resultHashInvariant = false;
          }
        } else if (ev.phase === "RECEIVED") {
          if (ev.result === null || ev.outputHash === null || canonicalHash(ev.result) !== ev.outputHash) {
            resultHashInvariant = false;
          }
        } else if (ev.phase === "START" && seenDoneKeys.has(ev.key)) {
          extraStartAfterDone += 1;
        }
      }
    }
    if (!resultHashInvariant && !failures.some((f) => f.includes("Result body/hash invariant"))) {
      failures.push("Event result payload hash mismatch against recorded output_hash.");
    }
    if (missingOrDuplicateEventSeq > 0) {
      failures.push(`Events sequence has ${missingOrDuplicateEventSeq} gap(s)/duplicate(s).`);
    }
    if (extraStartAfterDone > 0) {
      failures.push(`Detected ${extraStartAfterDone} extra START event(s) for already-DONE key(s).`);
    }

    // Queue accounting
    const queue = this.getQueueItems(runId);
    let doneItems = 0;
    let rejectedItems = 0;
    let heldOrQuarantinedItems = 0;
    let activeItems = 0;
    for (const q of queue) {
      if (q.state === "DONE") doneItems += 1;
      else if (q.state === "REJECTED") rejectedItems += 1;
      else if (q.state === "HOLD" || q.state === "QUARANTINED") heldOrQuarantinedItems += 1;
      else activeItems += 1;
    }
    const accountingMatches =
      doneItems + rejectedItems + heldOrQuarantinedItems === run.expectedItems && activeItems === 0;
    if (!accountingMatches) {
      failures.push(
        `Queue accounting mismatch: expected=${run.expectedItems}, done=${doneItems}, rejected=${rejectedItems}, hold/quarantined=${heldOrQuarantinedItems}, active=${activeItems}.`
      );
    }

    // Main branch immutability check (HEAD SHA equals run.baseSha and tracked src/test clean vs baseSha)
    let mainUnchanged = false;
    const gitExe = resolveGitExe();
    const headRes = spawnSync(gitExe, ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" });
    const diffRes = spawnSync(gitExe, ["-C", repoDir, "diff", "--name-only", run.baseSha, "--", "src/domain", "src/cli", "src/allocator.ts"], {
      encoding: "utf8",
    });
    if (headRes.status === 0 && diffRes.status === 0) {
      const currentHead = headRes.stdout.trim();
      const dirtyProduct = diffRes.stdout.trim();
      mainUnchanged = currentHead === run.baseSha && dirtyProduct.length === 0;
      if (!mainUnchanged) {
        failures.push(`Main branch/product changed: baseSha=${run.baseSha}, HEAD=${currentHead}, dirty="${dirtyProduct}".`);
      }
    } else {
      failures.push("Failed to inspect git HEAD / diff for main immutability check.");
    }

    // Derived JSONL full event payload parity against DB rows + repo-relative POSIX path hygiene
    let jsonlMatchesDb = false;
    let jsonlNoLocalPaths = false;
    const localPathRe = /(^|[^A-Za-z0-9_])([A-Za-z]:\\|[A-Za-z]:\/(?!\/)|\/Users\/|\/home\/)/;
    if (fs.existsSync(jsonlPath)) {
      const lines = fs
        .readFileSync(jsonlPath, "utf8")
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0);
      jsonlNoLocalPaths = lines.every((line) => !localPathRe.test(line));
      if (lines.length === events.length) {
        jsonlMatchesDb = lines.every((line, idx) => {
          try {
            const parsed = JSON.parse(line) as LedgerEvent;
            if (canonicalJson(parsed) !== canonicalJson(events[idx])) {
              return false;
            }
            if (
              parsed.key !== null &&
              (parsed.phase === "RECEIVED" ||
                parsed.phase === "DONE" ||
                parsed.phase === "REJECTED" ||
                parsed.phase === "QUARANTINED")
            ) {
              if (parsed.result === null || parsed.outputHash === null) {
                return false;
              }
              if (canonicalHash(parsed.result) !== parsed.outputHash) {
                return false;
              }
            }
            return true;
          } catch {
            return false;
          }
        });
      }
    }
    if (!jsonlMatchesDb) {
      failures.push(`Derived JSONL at ${jsonlPath} is missing or out of sync with SQLite events table (full payload parity check failed).`);
    }
    if (!jsonlNoLocalPaths) {
      failures.push(`Derived JSONL at ${jsonlPath} contains non-portable local filesystem path(s).`);
    }

    return {
      runId,
      passed: failures.length === 0,
      checks: {
        dbIntegrityOk,
        runCompleted,
        extraStartAfterDone,
        resultHashInvariant,
        maxDonePerKey,
        maxEffectsPerKey,
        missingOrDuplicateCheckpointSeq,
        missingOrDuplicateEventSeq,
        hashChainValid,
        expectedItems: run.expectedItems,
        doneItems,
        rejectedItems,
        heldOrQuarantinedItems,
        activeItems,
        accountingMatches,
        mainUnchanged,
        jsonlMatchesDb,
        jsonlNoLocalPaths,
      },
      failures,
    };
  }

  /**
   * Separates integrity audit (auditRun) from official 6-hour unattended shift eligibility (R06).
   * Short runs, non-shift runs (judge/calibrate/pilot), resumed runs, human interventions,
   * or unexplained >= 5 minute gaps MUST evaluate shiftEligible = false even when auditRun passes.
   */
  evaluateShiftEligibility(
    runId: string,
    repoDir: string,
    jsonlPath: string,
    opts?: { readonly minActiveSec?: number; readonly maxGapSec?: number }
  ): ShiftEligibilityReport {
    const minActiveSec = opts?.minActiveSec ?? 21_600;
    const maxGapSec = opts?.maxGapSec ?? 300;
    const audit = this.auditRun(runId, repoDir, jsonlPath);
    const run = this.getRun(runId);
    const events = this.listEvents(runId);
    const reasons: string[] = [];

    if (!audit.passed) {
      reasons.push(...audit.failures.map((f) => `auditRun failed: ${f}`));
    }

    const mode = run?.mode ?? "unknown";
    if (mode !== "shift") {
      reasons.push(`Mode "${mode}" is not an unattended "shift" run.`);
    }

    let restarts = 0;
    let humanInterventions = 0;
    let maxUnexplainedGapSec = 0;
    const epochSet = new Set<number>();

    const firstMs = events.length > 0 ? Date.parse(events[0].utc) : Number.NaN;
    const lastMs = events.length > 0 ? Date.parse(events[events.length - 1].utc) : Number.NaN;
    const wallSpanSec =
      Number.isFinite(firstMs) && Number.isFinite(lastMs) && lastMs >= firstMs
        ? (lastMs - firstMs) / 1000
        : 0;

    let prevEventMs: number | null = null;
    for (const ev of events) {
      epochSet.add(ev.epoch);
      if (ev.phase === "RUN_RESUME") restarts += 1;
      if (ev.humanIntervention) humanInterventions += 1;
      const ts = Date.parse(ev.utc);
      if (prevEventMs !== null && Number.isFinite(ts) && ts >= prevEventMs) {
        const gapSec = (ts - prevEventMs) / 1000;
        const accountedWorkSec = Math.max(0, Number(ev.elapsedMs ?? 0)) / 1000;
        const unexplained = Math.max(0, gapSec - accountedWorkSec);
        if (unexplained > maxUnexplainedGapSec) {
          maxUnexplainedGapSec = unexplained;
        }
      }
      if (Number.isFinite(ts)) {
        prevEventMs = ts;
      }
    }
    const activeWorkSec = computeMergedActiveWorkSeconds(events);

    if (restarts > 0 || epochSet.size > 1) {
      reasons.push(`Run was resumed across ${Math.max(epochSet.size, restarts + 1)} epochs (restarts=${restarts}); continuous single-epoch run required.`);
    }
    if (humanInterventions > 0) {
      reasons.push(`Detected ${humanInterventions} human intervention(s); 0 required.`);
    }
    if (maxUnexplainedGapSec >= maxGapSec) {
      reasons.push(`Unexplained gap of ${maxUnexplainedGapSec.toFixed(1)}s reached/exceeded ${maxGapSec}s limit.`);
    }
    if (activeWorkSec < minActiveSec) {
      reasons.push(`Active work ${activeWorkSec.toFixed(1)}s is below required ${minActiveSec}s (6h) unattended floor.`);
    }

    return {
      runId,
      shiftEligible: reasons.length === 0,
      auditPassed: audit.passed,
      mode,
      activeWorkSec: Number(activeWorkSec.toFixed(3)),
      wallSpanSec: Number(wallSpanSec.toFixed(3)),
      restarts,
      humanInterventions,
      maxUnexplainedGapSec: Number(maxUnexplainedGapSec.toFixed(3)),
      reasons,
    };
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  private mapRunRow(r: Record<string, unknown>): RunMetadataRow {
    return {
      runId: String(r.run_id),
      mode: String(r.mode),
      baseSha: String(r.base_sha),
      workflowHash: String(r.workflow_hash),
      policyHash: String(r.policy_hash),
      initialInputHash: String(r.initial_input_hash),
      expectedItems: Number(r.expected_items),
      status: String(r.status),
      activePid: r.active_pid === null ? null : Number(r.active_pid),
      lockEpoch: Number(r.lock_epoch),
      createdUtc: String(r.created_utc),
      updatedUtc: String(r.updated_utc),
      completedUtc: r.completed_utc === null ? null : String(r.completed_utc),
      totalElapsedMs: Number(r.total_elapsed_ms),
    };
  }

  private mapCheckpointRow(r: Record<string, unknown>): CheckpointRecord {
    return {
      runId: String(r.run_id),
      seq: Number(r.seq),
      baseSha: String(r.base_sha),
      workflowHash: String(r.workflow_hash),
      policyHash: String(r.policy_hash),
      inputHash: String(r.input_hash),
      itemId: String(r.item_id),
      step: String(r.step),
      nextStep: r.next_step === null ? null : String(r.next_step),
      epoch: Number(r.epoch),
      key: String(r.key),
      status: String(r.status) as StepStatus,
      omegaCheckpointJson: r.omega_checkpoint_json === null ? null : String(r.omega_checkpoint_json),
      outputHash: r.output_hash === null ? null : String(r.output_hash),
      prevHash: String(r.prev_hash),
      rowHash: String(r.row_hash),
      utc: String(r.utc),
      elapsedMs: Number(r.elapsed_ms),
    };
  }
}

export function computeMergedActiveWorkSeconds(events: readonly LedgerEvent[]): number {
  let currentEpoch: number | null = null;
  let lastEpochTs: number | null = null;
  const openWorkSpans = new Map<string, number>();
  const workIntervals: Array<[number, number]> = [];

  for (const ev of events) {
    const ts = Date.parse(ev.utc);
    if (currentEpoch !== null && (ev.epoch !== currentEpoch || ev.phase === "RUN_RESUME")) {
      if (lastEpochTs !== null) {
        for (const startMs of openWorkSpans.values()) {
          if (lastEpochTs >= startMs) {
            workIntervals.push([startMs, lastEpochTs]);
          }
        }
      }
      openWorkSpans.clear();
      currentEpoch = ev.epoch;
      lastEpochTs = Number.isFinite(ts) ? ts : null;
    } else if (currentEpoch === null) {
      currentEpoch = ev.epoch;
    }

    if (Number.isFinite(ts)) {
      lastEpochTs = ts;
    }

    if (ev.itemId !== null && ev.role !== "system" && Number.isFinite(ts)) {
      const spanKey = ev.key ?? `${ev.itemId}:${ev.role}`;
      if (ev.phase === "INTENT" || ev.phase === "START") {
        const existingStart = openWorkSpans.get(spanKey);
        if (existingStart === undefined || ts < existingStart) {
          openWorkSpans.set(spanKey, ts);
        }
      } else if (
        ev.phase === "DONE" ||
        ev.phase === "HOLD" ||
        ev.phase === "REJECTED" ||
        ev.phase === "QUARANTINED"
      ) {
        const startMs = openWorkSpans.get(spanKey);
        if (startMs !== undefined) {
          openWorkSpans.delete(spanKey);
          if (ts >= startMs) {
            workIntervals.push([startMs, ts]);
          }
        }
      }
    }
  }

  workIntervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let mergedWorkMs = 0;
  if (workIntervals.length > 0) {
    let curStart = workIntervals[0][0];
    let curEnd = workIntervals[0][1];
    for (let i = 1; i < workIntervals.length; i += 1) {
      const [s, e] = workIntervals[i];
      if (s <= curEnd) {
        curEnd = Math.max(curEnd, e);
      } else {
        mergedWorkMs += curEnd - curStart;
        curStart = s;
        curEnd = e;
      }
    }
    mergedWorkMs += curEnd - curStart;
  }
  return mergedWorkMs / 1000;
}
