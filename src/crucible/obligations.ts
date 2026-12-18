import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { runFulfillmentBatch, type BatchRunResult, type FulfillmentEngineOptions } from "../domain/engine.js";
import {
  type EventDecision,
  type HolidayWindow,
  type OrderEvent,
  type WarehouseConfig,
} from "../domain/types.js";
import { validateEvent, validateHolidayWindows, validateWarehouseList } from "../domain/validation.js";
import { canonicalHash, canonicalJson } from "./ledger.js";
import { copyDistWithoutSourceMaps } from "./mutator-runner.js";
import { listDefaultBaselineTests } from "./verifier.js";
import { compareCodeUnits } from "./utils.js";

export type TimeBoundary = "BEFORE" | "EXACT" | "AFTER" | "NONE";
export type StockBucket = "SHORT" | "EXACT" | "SURPLUS";
export type WitnessTransformId = "redelivery" | "warehouse_reversal" | "conservation";

export const WITNESS_TRANSFORM_IDS: readonly WitnessTransformId[] = [
  "redelivery",
  "warehouse_reversal",
  "conservation",
] as const;

export interface WitnessScenarioJson {
  readonly warehouses: readonly WarehouseConfig[];
  readonly holidays?: readonly HolidayWindow[];
  readonly events: readonly OrderEvent[];
  readonly transformId: WitnessTransformId;
}

export interface ObservedTransition {
  readonly pair: string;
  readonly boundary: TimeBoundary;
  readonly stockBucket: StockBucket;
  readonly observedFields: readonly string[];
}

export interface WitnessObligation {
  readonly key: string;
  readonly baseSha: string;
  readonly pair: string;
  readonly boundary: TimeBoundary;
  readonly stockBucket: StockBucket;
  readonly invariant: WitnessTransformId;
  readonly observedFields: readonly string[];
  readonly label: string;
  readonly missingEvidence: string;
  readonly seedScenario: WitnessScenarioJson;
}

export interface BaselineObservationSummary {
  readonly observedKeys: ReadonlySet<string>;
  readonly observedPairs: ReadonlySet<string>;
  readonly observedTransitionCount: number;
  readonly baselineTestCount: number;
  readonly suiteHash: string;
}

export interface WitnessDiscoveryResult {
  readonly obligations: readonly WitnessObligation[];
  readonly observedBaselineCount: number;
  readonly totalReachableEnumerated: number;
  readonly deduplicatedCount: number;
  readonly suiteHash: string;
}

export interface WitnessSchemaValidation {
  readonly valid: boolean;
  readonly reasons: readonly string[];
  readonly scenario?: WitnessScenarioJson;
}

export interface WitnessBeforeAfter {
  readonly warehouseCount: number;
  readonly eventCount: number;
  readonly eventSummary: readonly string[];
  readonly initialTotalStock: number;
  readonly finalAvailable: number;
  readonly finalReserved: number;
  readonly finalNetShipped: number;
  readonly finalQuarantined: number;
  readonly reconciliationOk: boolean;
  readonly lastDecisionStatus: string;
  readonly lastDecisionReason: string;
}

export interface WitnessEvaluationResult {
  readonly valid: boolean;
  readonly status:
    | "VIOLATION_CONFIRMED"
    | "GAP_CLOSED"
    | "REJECTED_SCHEMA"
    | "REJECTED_DUPLICATE_INPUT"
    | "REJECTED_UNREACHABLE"
    | "HOLD_FLAKY_VIOLATION";
  readonly witnessKey: string;
  readonly inputHash: string;
  readonly transformId: WitnessTransformId | null;
  readonly reachedPair: string | null;
  readonly matchedObligationKey: boolean;
  readonly violationKind: string | null;
  readonly expectedSummary: string | null;
  readonly observedSummary: string | null;
  readonly reproCount: number;
  readonly minimalScenario: WitnessScenarioJson | null;
  readonly beforeAfter: WitnessBeforeAfter | null;
  readonly reasons: readonly string[];
}

export type BatchExecutor = (
  options: FulfillmentEngineOptions,
  events: readonly OrderEvent[]
) => BatchRunResult;

export function computeObligationKey(
  baseSha: string,
  pair: string,
  boundary: TimeBoundary,
  stockBucket: StockBucket,
  invariant: WitnessTransformId,
  observedFields: readonly string[]
): string {
  const sortedFields = Array.from(new Set(observedFields)).sort(compareCodeUnits);
  return canonicalHash([baseSha, pair, boundary, stockBucket, invariant, sortedFields]);
}

function classifyTimeBoundary(
  minuteUtc: number,
  options: FulfillmentEngineOptions,
  reservationExpiries: readonly number[]
): TimeBoundary {
  const boundaries: number[] = [];
  for (const wh of options.warehouses) {
    boundaries.push(wh.cutoffMinuteUtc);
  }
  for (const h of options.holidays ?? []) {
    boundaries.push(h.startMinuteUtc, h.endMinuteUtc);
    if (h.overrideCutoffMinuteUtc !== undefined) {
      boundaries.push(h.overrideCutoffMinuteUtc);
    }
  }
  for (const exp of reservationExpiries) {
    boundaries.push(exp);
  }

  let hasBefore = false;
  let hasAfter = false;
  for (const b of boundaries) {
    if (minuteUtc === b) return "EXACT";
    if (minuteUtc === b - 1) hasBefore = true;
    if (minuteUtc === b + 1) hasAfter = true;
  }
  if (hasBefore) return "BEFORE";
  if (hasAfter) return "AFTER";
  return "NONE";
}

function classifyStockBucket(options: FulfillmentEngineOptions, events: readonly OrderEvent[]): StockBucket {
  const totalUsable = options.warehouses.reduce(
    (sum, w) => sum + Math.max(0, w.initialStock - (w.safetyStock ?? 0)),
    0
  );
  let targetQty = 0;
  for (const ev of events) {
    if ("quantity" in ev && typeof ev.quantity === "number" && ev.quantity > 0) {
      targetQty = Math.max(targetQty, ev.quantity);
    }
  }
  if (targetQty === 0) return "EXACT";
  if (totalUsable < targetQty) return "SHORT";
  if (totalUsable === targetQty) return "EXACT";
  return "SURPLUS";
}

export function extractObservedTransitions(
  options: FulfillmentEngineOptions,
  events: readonly OrderEvent[],
  result: BatchRunResult
): ObservedTransition[] {
  const transitions: ObservedTransition[] = [];
  if (events.length === 0 || result.decisions.length === 0) return transitions;

  const reservationExpiries: number[] = [];
  const stockBucket = classifyStockBucket(options, events);
  const multiWarehouse = options.warehouses.length >= 2;
  const tieBreak =
    multiWarehouse &&
    options.warehouses.every((w) => (w.priority ?? 0) === (options.warehouses[0].priority ?? 0));
  const hasHoliday = (options.holidays?.length ?? 0) > 0;
  const hasQuarantined = result.snapshot.reconciliation.totalQuarantined > 0;

  for (let i = 0; i < events.length && i < result.decisions.length; i += 1) {
    const currEv = events[i];
    const currDec = result.decisions[i];

    const prevEv = i > 0 ? events[i - 1] : null;
    const prevDec = i > 0 ? result.decisions[i - 1] : null;
    const pair = prevEv && prevDec
      ? `${prevEv.kind}:${prevDec.status}->${currEv.kind}:${currDec.status}`
      : `INIT->${currEv.kind}:${currDec.status}`;

    const boundary = classifyTimeBoundary(currEv.eventMinuteUtc, options, reservationExpiries);
    const fields = new Set<string>([`reason:${currDec.reason}`]);
    if (prevDec) fields.add(`prevReason:${prevDec.reason}`);
    if (currDec.duplicate) fields.add("duplicate");
    if (multiWarehouse) fields.add("multiWarehouse");
    if (tieBreak) fields.add("tieBreak");
    if (hasHoliday) fields.add("hasHoliday");
    if (hasQuarantined) fields.add("quarantinedPositive");
    if (options.autoExpireBeforeAllocation) fields.add("autoExpire");
    if (
      prevEv?.kind === "RELEASE_RESERVATION" &&
      prevEv.quantity !== undefined &&
      prevDec?.status === "RELEASED"
    ) {
      fields.add("partialRelease");
    }
    if (prevEv?.kind === "CANCEL" && (prevEv.damagedQuantity ?? 0) > 0) {
      fields.add("damagedCancel");
    }
    if (currEv.kind === "CANCEL" && (currEv.damagedQuantity ?? 0) > 0) {
      fields.add("damagedCancel");
    }
    if (currEv.kind === "CANCEL" && currEv.restockImmediately === false) {
      fields.add("delayedRestock");
    }
    if (currEv.kind === "RESTOCK") {
      fields.add(currEv.fromQuarantine ? "restockFromQuarantine" : "restockPending");
    }
    if (currEv.kind === "CONFIRM_RESERVATION" && currEv.enforceCutoff === false) {
      fields.add("bypassCutoff");
    }

    transitions.push({
      pair,
      boundary,
      stockBucket,
      observedFields: Array.from(fields).sort(compareCodeUnits),
    });

    if (currEv.kind === "RESERVE" && (currDec.status === "RESERVED" || currDec.status === "PARTIAL")) {
      reservationExpiries.push(currEv.eventMinuteUtc + currEv.ttlMinutes);
    }
  }

  return transitions;
}

const ALLOWED_OBS_ENV_EXACT = new Set([
  "PATH",
  "SYSTEMROOT",
  "COMSPEC",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
]);

const ALLOWED_OBS_ENV_PREFIXES = [
  "NODE_",
  "TIRION_",
  "CRUCIBLE_",
  "OMEGA_",
  "OLLAMA_",
  "NPM_CONFIG_",
] as const;

function buildSanitizedObsEnv(obsLogPath: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (
      ALLOWED_OBS_ENV_EXACT.has(upper) ||
      ALLOWED_OBS_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
    ) {
      env[k] = v;
    }
  }
  env.NODE_NO_WARNINGS = "1";
  env.CRUCIBLE_OBS_LOG = obsLogPath;
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  delete env.NODE_V8_COVERAGE;
  return env;
}

/**
 * Canonical semantic novelty hash for a witness scenario:
 * strips raw eventId strings (preserving only intra-batch replay linkage)
 * so renaming eventIds cannot bypass duplicate detection.
 */
export function canonicalWitnessInputHash(scenario: WitnessScenarioJson): string {
  const seenEventIds = new Map<string, number>();
  let nextSlot = 0;
  const normalizedEvents = scenario.events.map((ev) => {
    const rawId = typeof ev.eventId === "string" ? ev.eventId : "";
    let slot = seenEventIds.get(rawId);
    if (slot === undefined) {
      slot = nextSlot;
      nextSlot += 1;
      seenEventIds.set(rawId, slot);
    }
    const rest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(ev)) {
      if (k === "eventId" || v === undefined) continue;
      rest[k] = v;
    }
    return { ...rest, __replaySlot: slot };
  });
  return canonicalHash({
    warehouses: scenario.warehouses,
    holidays: scenario.holidays ?? [],
    events: normalizedEvents,
    transformId: scenario.transformId,
  });
}

export function computeBaselineSuiteHash(repoDir: string): string {
  const baselineTests = listDefaultBaselineTests(repoDir);
  const hash = createHash("sha256");
  for (const rel of baselineTests) {
    const abs = path.join(repoDir, rel);
    hash.update(rel);
    hash.update("\0");
    hash.update(fs.readFileSync(abs));
    hash.update("\0");
  }
  return hash.digest("hex");
}

const BASELINE_OBS_CACHE = new Map<string, BaselineObservationSummary>();

export function parseObservedBaselineLog(
  obsLogPath: string,
  baseSha: string
): {
  readonly observedKeys: ReadonlySet<string>;
  readonly observedPairs: ReadonlySet<string>;
  readonly observedTransitionCount: number;
} {
  if (!fs.existsSync(obsLogPath)) {
    throw new Error(
      `Baseline observation log is missing at ${obsLogPath}; refusing to continue with 0 observed baseline keys.`
    );
  }
  const rawContent = fs.readFileSync(obsLogPath, "utf8");
  const lines = rawContent
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    throw new Error(
      `Baseline observation log at ${obsLogPath} is empty; refusing to continue with 0 observed baseline keys.`
    );
  }

  const observedKeys = new Set<string>();
  const observedPairs = new Set<string>();
  let observedTransitionCount = 0;

  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as ObservedTransition;
      if (
        typeof parsed.pair !== "string" ||
        typeof parsed.boundary !== "string" ||
        typeof parsed.stockBucket !== "string" ||
        !Array.isArray(parsed.observedFields)
      ) {
        continue;
      }
      observedTransitionCount += 1;
      observedPairs.add(parsed.pair);
      for (const inv of WITNESS_TRANSFORM_IDS) {
        observedKeys.add(
          computeObligationKey(
            baseSha,
            parsed.pair,
            parsed.boundary,
            parsed.stockBucket,
            inv,
            parsed.observedFields
          )
        );
      }
    } catch {
      // Skip malformed log line if any
    }
  }

  if (observedTransitionCount === 0 || observedKeys.size === 0) {
    throw new Error(
      `Baseline observation log at ${obsLogPath} contained 0 valid transitions; refusing to continue with 0 observed baseline keys.`
    );
  }

  return { observedKeys, observedPairs, observedTransitionCount };
}

/**
 * Runs the baseline domain tests in an isolated temp workspace with non-invasive
 * instrumentation on the copied dist/src/domain/engine.js only (main repo stays 100% untouched).
 * Deduplicates observations in memory inside each test process and flushes once on process exit.
 */
export function collectObservedBaselineTransitions(
  repoDir: string,
  baseSha: string,
  tmpParentDir: string,
  timeoutMs = 30_000
): BaselineObservationSummary {
  const baselineTests = listDefaultBaselineTests(repoDir);
  if (baselineTests.length === 0) {
    throw new Error("No baseline domain test files found; refusing to continue with 0 observed baseline keys.");
  }
  const suiteHash = computeBaselineSuiteHash(repoDir);
  const cacheKey = `${path.resolve(repoDir)}::${baseSha}::${suiteHash}`;
  const cached = BASELINE_OBS_CACHE.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  fs.mkdirSync(tmpParentDir, { recursive: true });
  const tmpWork = fs.mkdtempSync(path.join(tmpParentDir, "crucible-obs-"));
  const obsLogPath = path.join(tmpWork, "baseline-obs.ndjson");

  try {
    copyDistWithoutSourceMaps(path.join(repoDir, "dist"), path.join(tmpWork, "dist"));
    fs.copyFileSync(path.join(repoDir, "package.json"), path.join(tmpWork, "package.json"));

    // Instrument ONLY the isolated temp copy of dist/src/domain/engine.js to log real domain transitions.
    // Buffers deduplicated transitions in memory and flushes once on process exit (O(1) per event, 1 write/process).
    const tmpEngineJs = path.join(tmpWork, "dist", "src", "domain", "engine.js");
    const origEngineJs = fs.readFileSync(tmpEngineJs, "utf8");
    const hookSnippet = `
import __obsFs from "node:fs";
const __obsState = new WeakMap();
const __obsSeen = new Map();
let __obsHookRegistered = false;
function __obsEnsureFlush() {
  if (__obsHookRegistered) return;
  __obsHookRegistered = true;
  process.on("exit", () => {
    const logFile = process.env.CRUCIBLE_OBS_LOG;
    if (!logFile || __obsSeen.size === 0) return;
    try {
      const lines = Array.from(__obsSeen.values()).join("\\n") + "\\n";
      __obsFs.appendFileSync(logFile, lines, "utf8");
    } catch {}
  });
}
const __obsOrigProcess = FulfillmentEngine.prototype.processEvent;
FulfillmentEngine.prototype.processEvent = function (event) {
  const dec = __obsOrigProcess.call(this, event);
  const logFile = process.env.CRUCIBLE_OBS_LOG;
  if (logFile) {
    __obsEnsureFlush();
    let rec = __obsState.get(this);
    if (!rec) {
      const whs = Array.from(this.warehouses.values()).map((w) => ({
        id: w.id,
        initialStock: w.initialStock,
        cutoffMinuteUtc: w.cutoffMinuteUtc,
        cutoffMode: w.cutoffMode,
        priority: w.priority,
        safetyStock: w.safetyStock,
        active: w.active,
      }));
      const holidays = Array.isArray(this.holidays) ? this.holidays : [];
      const boundarySet = new Set();
      let totalUsable = 0;
      for (const w of whs) {
        boundarySet.add(w.cutoffMinuteUtc);
        totalUsable += Math.max(0, w.initialStock - (w.safetyStock ?? 0));
      }
      for (const h of holidays) {
        boundarySet.add(h.startMinuteUtc);
        boundarySet.add(h.endMinuteUtc);
        if (h.overrideCutoffMinuteUtc !== undefined) {
          boundarySet.add(h.overrideCutoffMinuteUtc);
        }
      }
      const multiWarehouse = whs.length >= 2;
      const tieBreak =
        multiWarehouse &&
        whs.every((w) => (w.priority ?? 0) === (whs[0].priority ?? 0));
      rec = {
        options: {
          warehouses: whs,
          holidays,
          autoExpireBeforeAllocation: Boolean(this.autoExpireBeforeAllocation),
        },
        boundarySet,
        totalUsable,
        multiWarehouse,
        tieBreak,
        hasHoliday: holidays.length > 0,
        maxQty: 0,
        prevEv: null,
        prevDec: null,
      };
      __obsState.set(this, rec);
    }
    if (typeof event.quantity === "number" && event.quantity > rec.maxQty) {
      rec.maxQty = event.quantity;
    }
    const pair = rec.prevEv && rec.prevDec
      ? rec.prevEv.kind + ":" + rec.prevDec.status + "->" + event.kind + ":" + dec.status
      : "INIT->" + event.kind + ":" + dec.status;
    const m = event.eventMinuteUtc;
    const boundary = rec.boundarySet.has(m)
      ? "EXACT"
      : rec.boundarySet.has(m + 1)
        ? "BEFORE"
        : rec.boundarySet.has(m - 1)
          ? "AFTER"
          : "NONE";
    const stockBucket =
      rec.maxQty === 0
        ? "EXACT"
        : rec.totalUsable < rec.maxQty
          ? "SHORT"
          : rec.totalUsable === rec.maxQty
            ? "EXACT"
            : "SURPLUS";
    let totalQuar = 0;
    for (const w of this.warehouses.values()) totalQuar += w.quarantined;
    const fields = ["reason:" + dec.reason];
    if (rec.prevDec) fields.push("prevReason:" + rec.prevDec.reason);
    if (dec.duplicate) fields.push("duplicate");
    if (rec.multiWarehouse) fields.push("multiWarehouse");
    if (rec.tieBreak) fields.push("tieBreak");
    if (rec.hasHoliday) fields.push("hasHoliday");
    if (totalQuar > 0) fields.push("quarantinedPositive");
    if (rec.options.autoExpireBeforeAllocation) fields.push("autoExpire");
    if (rec.prevEv && rec.prevEv.kind === "RELEASE_RESERVATION" && rec.prevEv.quantity !== undefined && rec.prevDec && rec.prevDec.status === "RELEASED") {
      fields.push("partialRelease");
    }
    if (rec.prevEv && rec.prevEv.kind === "CANCEL" && (rec.prevEv.damagedQuantity ?? 0) > 0) {
      fields.push("damagedCancel");
    }
    if (event.kind === "CANCEL" && (event.damagedQuantity ?? 0) > 0) {
      if (!fields.includes("damagedCancel")) fields.push("damagedCancel");
    }
    if (event.kind === "CANCEL" && event.restockImmediately === false) {
      fields.push("delayedRestock");
    }
    if (event.kind === "RESTOCK") {
      fields.push(event.fromQuarantine ? "restockFromQuarantine" : "restockPending");
    }
    if (event.kind === "CONFIRM_RESERVATION" && event.enforceCutoff === false) {
      fields.push("bypassCutoff");
    }
    fields.sort();
    const sig = JSON.stringify([pair, boundary, stockBucket, fields]);
    if (!__obsSeen.has(sig)) {
      __obsSeen.set(sig, JSON.stringify({
        pair,
        boundary,
        stockBucket,
        observedFields: fields,
      }));
    }
    if (event.kind === "RESERVE" && (dec.status === "RESERVED" || dec.status === "PARTIAL")) {
      rec.boundarySet.add(event.eventMinuteUtc + event.ttlMinutes);
    }
    rec.prevEv = event;
    rec.prevDec = dec;
  }
  return dec;
};
`;
    fs.writeFileSync(tmpEngineJs, `${origEngineJs}\n${hookSnippet}`, "utf8");

    const testJsPaths = baselineTests.map((rel) => path.join(tmpWork, "dist", rel.replace(/\.ts$/, ".js")));
    const run = spawnSync(process.execPath, ["--test", ...testJsPaths], {
      cwd: tmpWork,
      encoding: "utf8",
      timeout: timeoutMs,
      env: buildSanitizedObsEnv(obsLogPath),
      windowsHide: true,
    });
    if (run.status !== 0) {
      throw new Error(`Isolated baseline observation failed (exit=${String(run.status)}): ${(run.stderr || run.stdout).slice(0, 300)}`);
    }

    const { observedKeys, observedPairs, observedTransitionCount } = parseObservedBaselineLog(obsLogPath, baseSha);

    const summary: BaselineObservationSummary = {
      observedKeys,
      observedPairs,
      observedTransitionCount,
      baselineTestCount: baselineTests.length,
      suiteHash,
    };
    BASELINE_OBS_CACHE.set(cacheKey, summary);
    return summary;
  } finally {
    fs.rmSync(tmpWork, { recursive: true, force: true });
  }
}

interface CandidateTemplate {
  readonly label: string;
  readonly missingEvidence: string;
  readonly scenario: WitnessScenarioJson;
}

/**
 * Deterministic bounded small-world candidate pool:
 * - <= 4 events
 * - qty / stock in 1..2
 * - warehouses 1..2
 * - boundaries at -1 / exact / +1 around cutoff, holiday end, and reservation expiry
 */
function buildBoundedTransitionCandidates(): CandidateTemplate[] {
  const templates: CandidateTemplate[] = [];
  const SINGLE_WH_TRANSFORMS: readonly WitnessTransformId[] = ["redelivery", "conservation"];

  // 1. Partial reservation release -> confirm at exact expiry / before / after (1 warehouse: no warehouse_reversal)
  for (const [bLabel, confirmMin] of [
    ["before-expiry", 119],
    ["exact-expiry", 120],
    ["after-expiry", 121],
  ] as const) {
    for (const transformId of SINGLE_WH_TRANSFORMS) {
      templates.push({
        label: `partial-release-to-confirm-${bLabel}-${transformId}`,
        missingEvidence: `Partial reservation release followed by CONFIRM_RESERVATION at ${bLabel} (min=${confirmMin}) under ${transformId}.`,
        scenario: {
          warehouses: [
            { id: "WH-A", initialStock: 2, cutoffMinuteUtc: 600 },
          ],
          holidays: [],
          events: [
            { eventId: "e1", kind: "RESERVE", reservationId: "R1", orderId: "O1", quantity: 2, ttlMinutes: 20, eventMinuteUtc: 100 },
            { eventId: "e2", kind: "RELEASE_RESERVATION", reservationId: "R1", quantity: 1, eventMinuteUtc: 110 },
            { eventId: "e3", kind: "CONFIRM_RESERVATION", reservationId: "R1", eventMinuteUtc: confirmMin },
          ],
          transformId,
        },
      });
    }
  }

  // 2. Partial reservation release -> EXPIRE_RESERVATIONS at exact expiry -> ALLOCATE
  for (const [bLabel, expMin] of [
    ["before-expiry", 119],
    ["exact-expiry", 120],
    ["after-expiry", 121],
  ] as const) {
    for (const transformId of WITNESS_TRANSFORM_IDS) {
      templates.push({
        label: `partial-release-expire-allocate-${bLabel}-${transformId}`,
        missingEvidence: `Partial release then EXPIRE_RESERVATIONS (${bLabel}) then ALLOCATE full stock under ${transformId}.`,
        scenario: {
          warehouses: [
            { id: "WH-A", initialStock: 1, cutoffMinuteUtc: 600, priority: 1 },
            { id: "WH-B", initialStock: 1, cutoffMinuteUtc: 600, priority: 1 },
          ],
          holidays: [],
          events: [
            { eventId: "e1", kind: "RESERVE", reservationId: "R1", orderId: "O1", quantity: 2, ttlMinutes: 20, eventMinuteUtc: 100 },
            { eventId: "e2", kind: "RELEASE_RESERVATION", reservationId: "R1", quantity: 1, eventMinuteUtc: 110 },
            { eventId: "e3", kind: "EXPIRE_RESERVATIONS", eventMinuteUtc: expMin },
            { eventId: "e4", kind: "ALLOCATE", orderId: "O2", quantity: 2, eventMinuteUtc: expMin + 1 },
          ],
          transformId,
        },
      });
    }
  }

  // 3. Damaged cancel -> RESTOCK from quarantine -> redelivery / re-allocate (1 warehouse: no warehouse_reversal)
  for (const fromQuarantine of [true, false] as const) {
    for (const transformId of SINGLE_WH_TRANSFORMS) {
      templates.push({
        label: `damaged-cancel-restock-${fromQuarantine ? "quarantine" : "pending"}-${transformId}`,
        missingEvidence: `Damaged cancel followed by RESTOCK (fromQuarantine=${String(fromQuarantine)}) and re-allocation under ${transformId}.`,
        scenario: {
          warehouses: [
            { id: "WH-A", initialStock: 2, cutoffMinuteUtc: 600 },
          ],
          holidays: [],
          events: [
            { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 2, eventMinuteUtc: 500 },
            {
              eventId: "e2",
              kind: "CANCEL",
              orderId: "O1",
              quantity: 2,
              damagedQuantity: 1,
              restockImmediately: false,
              eventMinuteUtc: 510,
            },
            {
              eventId: "e3",
              kind: "RESTOCK",
              orderId: "O1",
              warehouseId: "WH-A",
              quantity: 1,
              fromQuarantine,
              eventMinuteUtc: 520,
            },
            { eventId: "e4", kind: "ALLOCATE", orderId: "O2", quantity: 1, eventMinuteUtc: 530 },
          ],
          transformId,
        },
      });
    }
  }

  // 4. Holiday blackout end (before / exact / after) -> tie-break allocation across 2 equal-priority warehouses
  for (const [bLabel, allocMin] of [
    ["before-holiday-end", 599],
    ["exact-holiday-end", 600],
    ["after-holiday-end", 601],
  ] as const) {
    for (const transformId of WITNESS_TRANSFORM_IDS) {
      templates.push({
        label: `holiday-end-tiebreak-${bLabel}-${transformId}`,
        missingEvidence: `Holiday blackout ending at 600 followed by tie-break allocation at ${bLabel} (min=${allocMin}) under ${transformId}.`,
        scenario: {
          warehouses: [
            { id: "WH-A", initialStock: 1, cutoffMinuteUtc: 700, priority: 1 },
            { id: "WH-B", initialStock: 1, cutoffMinuteUtc: 700, priority: 1 },
          ],
          holidays: [
            { id: "HOL-1", startMinuteUtc: 590, endMinuteUtc: 600, warehouseIds: ["WH-A"] },
          ],
          events: [
            { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 1, eventMinuteUtc: 595 },
            { eventId: "e2", kind: "ALLOCATE", orderId: "O2", quantity: 1, eventMinuteUtc: allocMin },
          ],
          transformId,
        },
      });
    }
  }

  // 5. Holiday override cutoff boundary (-1 / exact / +1) -> reserve -> confirm (1 warehouse: no warehouse_reversal)
  for (const [bLabel, confirmMin] of [
    ["before-override-cutoff", 549],
    ["exact-override-cutoff", 550],
    ["after-override-cutoff", 551],
  ] as const) {
    for (const enforceCutoff of [true, false] as const) {
      for (const transformId of SINGLE_WH_TRANSFORMS) {
        templates.push({
          label: `holiday-override-confirm-${bLabel}-enforce-${String(enforceCutoff)}-${transformId}`,
          missingEvidence: `Reserve before override cutoff then CONFIRM_RESERVATION at ${bLabel} (enforceCutoff=${String(enforceCutoff)}) under ${transformId}.`,
          scenario: {
            warehouses: [
              { id: "WH-A", initialStock: 2, cutoffMinuteUtc: 600 },
            ],
            holidays: [
              { id: "HOL-OV", startMinuteUtc: 500, endMinuteUtc: 580, warehouseIds: ["WH-A"], overrideCutoffMinuteUtc: 550 },
            ],
            events: [
              { eventId: "e1", kind: "RESERVE", reservationId: "R1", orderId: "O1", quantity: 1, ttlMinutes: 70, eventMinuteUtc: 510 },
              { eventId: "e2", kind: "CONFIRM_RESERVATION", reservationId: "R1", enforceCutoff, eventMinuteUtc: confirmMin },
            ],
            transformId,
          },
        });
      }
    }
  }

  // 6. Safety-stock exact protection -> cancel -> re-allocate across 2 warehouses
  for (const [bLabel, evMin] of [
    ["before-cutoff", 599],
    ["exact-cutoff", 600],
  ] as const) {
    for (const transformId of WITNESS_TRANSFORM_IDS) {
      templates.push({
        label: `safety-stock-cancel-realloc-${bLabel}-${transformId}`,
        missingEvidence: `Safety-stock protected allocation at ${bLabel} followed by cancel and re-allocation under ${transformId}.`,
        scenario: {
          warehouses: [
            { id: "WH-A", initialStock: 2, cutoffMinuteUtc: 600, safetyStock: 1, priority: 1 },
            { id: "WH-B", initialStock: 2, cutoffMinuteUtc: 610, safetyStock: 1, priority: 2 },
          ],
          holidays: [],
          events: [
            { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 2, eventMinuteUtc: evMin },
            { eventId: "e2", kind: "CANCEL", orderId: "O1", quantity: 1, damagedQuantity: 1, eventMinuteUtc: evMin + 1 },
            { eventId: "e3", kind: "ALLOCATE", orderId: "O2", quantity: 1, eventMinuteUtc: evMin + 2 },
          ],
          transformId,
        },
      });
    }
  }

  // 7. Split-limit / all-or-nothing rejection -> release -> allocate
  for (const transformId of WITNESS_TRANSFORM_IDS) {
    templates.push({
      label: `split-all-or-nothing-release-alloc-${transformId}`,
      missingEvidence: `All-or-nothing rejection while reserved, then release and allocate across 2 warehouses under ${transformId}.`,
      scenario: {
        warehouses: [
          { id: "WH-A", initialStock: 1, cutoffMinuteUtc: 600, priority: 1 },
          { id: "WH-B", initialStock: 1, cutoffMinuteUtc: 600, priority: 1 },
        ],
        holidays: [],
        events: [
          { eventId: "e1", kind: "RESERVE", reservationId: "R1", orderId: "O1", quantity: 1, ttlMinutes: 30, eventMinuteUtc: 580 },
          { eventId: "e2", kind: "ALLOCATE", orderId: "O2", quantity: 2, policy: { allowPartial: false }, eventMinuteUtc: 585 },
          { eventId: "e3", kind: "RELEASE_RESERVATION", reservationId: "R1", quantity: 1, eventMinuteUtc: 590 },
          { eventId: "e4", kind: "ALLOCATE", orderId: "O3", quantity: 2, policy: { allowPartial: false }, eventMinuteUtc: 599 },
        ],
        transformId,
      },
    });
  }

  // 8. Reserve -> confirm -> partial damaged cancel -> quarantine restock -> redelivery
  for (const transformId of WITNESS_TRANSFORM_IDS) {
    templates.push({
      label: `reserve-confirm-damaged-restock-${transformId}`,
      missingEvidence: `Reserve then confirm then damaged cancel then quarantine restock across 2 warehouses under ${transformId}.`,
      scenario: {
        warehouses: [
          { id: "WH-A", initialStock: 1, cutoffMinuteUtc: 600, priority: 1 },
          { id: "WH-B", initialStock: 2, cutoffMinuteUtc: 600, priority: 2 },
        ],
        holidays: [],
        events: [
          { eventId: "e1", kind: "RESERVE", reservationId: "R1", orderId: "O1", quantity: 2, ttlMinutes: 30, eventMinuteUtc: 570 },
          { eventId: "e2", kind: "CONFIRM_RESERVATION", reservationId: "R1", eventMinuteUtc: 580 },
          { eventId: "e3", kind: "CANCEL", orderId: "O1", quantity: 2, damagedQuantity: 1, restockImmediately: true, eventMinuteUtc: 585 },
          { eventId: "e4", kind: "RESTOCK", orderId: "O1", warehouseId: "WH-A", quantity: 1, fromQuarantine: true, eventMinuteUtc: 590 },
        ],
        transformId,
      },
    });
  }

  return templates;
}

export function enumerateReachableUntestedTransitions(params: {
  readonly repoDir: string;
  readonly baseSha: string;
  readonly tmpParentDir: string;
  readonly observedBaselineKeys?: ReadonlySet<string>;
  readonly suiteHash?: string;
  readonly excludeKeys?: ReadonlySet<string>;
  readonly maxObligations?: number;
}): WitnessDiscoveryResult {
  const baseline =
    params.observedBaselineKeys !== undefined
      ? {
          observedKeys: params.observedBaselineKeys,
          suiteHash: params.suiteHash ?? computeBaselineSuiteHash(params.repoDir),
        }
      : collectObservedBaselineTransitions(params.repoDir, params.baseSha, params.tmpParentDir);

  const candidates = buildBoundedTransitionCandidates();
  const seenKeys = new Set<string>();
  const seenSemanticInputs = new Set<string>();
  const obligations: WitnessObligation[] = [];
  let totalReachableEnumerated = 0;
  let deduplicatedCount = 0;

  for (const cand of candidates) {
    const schema = validateWitnessCandidateJson(cand.scenario);
    if (!schema.valid) continue;

    // Deduplicate seed obligations by canonical semantic call sequence + transformId
    const semanticSig = canonicalWitnessInputHash(cand.scenario);
    if (seenSemanticInputs.has(semanticSig)) {
      deduplicatedCount += 1;
      continue;
    }

    // Prove reachability directly through the real domain API
    let res: BatchRunResult;
    try {
      res = runFulfillmentBatch(
        { warehouses: cand.scenario.warehouses, holidays: cand.scenario.holidays ?? [] },
        cand.scenario.events
      );
    } catch {
      continue;
    }

    const transitions = extractObservedTransitions(
      { warehouses: cand.scenario.warehouses, holidays: cand.scenario.holidays ?? [] },
      cand.scenario.events,
      res
    );
    if (transitions.length === 0) continue;

    // Register the final (most specific) transition observed by the domain API for this bounded sequence
    const targetTransition = transitions[transitions.length - 1];
    totalReachableEnumerated += 1;

    const key = computeObligationKey(
      params.baseSha,
      targetTransition.pair,
      targetTransition.boundary,
      targetTransition.stockBucket,
      cand.scenario.transformId,
      targetTransition.observedFields
    );

    if (baseline.observedKeys.has(key)) continue;
    if (params.excludeKeys?.has(key)) continue;
    if (seenKeys.has(key)) {
      deduplicatedCount += 1;
      continue;
    }
    seenKeys.add(key);
    seenSemanticInputs.add(semanticSig);

    obligations.push({
      key,
      baseSha: params.baseSha,
      pair: targetTransition.pair,
      boundary: targetTransition.boundary,
      stockBucket: targetTransition.stockBucket,
      invariant: cand.scenario.transformId,
      observedFields: targetTransition.observedFields,
      label: cand.label,
      missingEvidence: cand.missingEvidence,
      seedScenario: cand.scenario,
    });

    if (params.maxObligations !== undefined && obligations.length >= params.maxObligations) {
      break;
    }
  }

  return {
    obligations,
    observedBaselineCount: baseline.observedKeys.size,
    totalReachableEnumerated,
    deduplicatedCount,
    suiteHash: baseline.suiteHash,
  };
}

const ALLOWED_WITNESS_TOP_KEYS = new Set(["warehouses", "holidays", "events", "transformId"]);
const ALLOWED_WAREHOUSE_KEYS = new Set([
  "id",
  "initialStock",
  "cutoffMinuteUtc",
  "cutoffMode",
  "priority",
  "safetyStock",
  "active",
  "region",
  "maxCapacity",
]);
const ALLOWED_HOLIDAY_KEYS = new Set([
  "id",
  "startMinuteUtc",
  "endMinuteUtc",
  "warehouseIds",
  "overrideCutoffMinuteUtc",
  "reason",
]);
const ALLOWED_ALLOCATION_POLICY_KEYS = new Set([
  "splitAllowed",
  "allowPartial",
  "maxWarehouses",
  "minLineQty",
  "requiredRegion",
  "preferEarliestCutoff",
]);
const ALLOWED_ALLOCATION_LINE_KEYS = new Set(["warehouseId", "quantity"]);
const ALLOWED_EVENT_KEYS_BY_KIND: Readonly<Record<string, ReadonlySet<string>>> = {
  ALLOCATE: new Set(["eventId", "kind", "eventMinuteUtc", "sequence", "orderId", "quantity", "policy"]),
  RESERVE: new Set(["eventId", "kind", "eventMinuteUtc", "sequence", "reservationId", "orderId", "quantity", "ttlMinutes", "policy"]),
  CONFIRM_RESERVATION: new Set(["eventId", "kind", "eventMinuteUtc", "sequence", "reservationId", "enforceCutoff"]),
  RELEASE_RESERVATION: new Set(["eventId", "kind", "eventMinuteUtc", "sequence", "reservationId", "quantity"]),
  CANCEL: new Set(["eventId", "kind", "eventMinuteUtc", "sequence", "orderId", "quantity", "damagedQuantity", "restockImmediately", "warehouseOverrides"]),
  RESTOCK: new Set(["eventId", "kind", "eventMinuteUtc", "sequence", "orderId", "warehouseId", "quantity", "fromQuarantine"]),
  EXPIRE_RESERVATIONS: new Set(["eventId", "kind", "eventMinuteUtc", "sequence"]),
};
const FORBIDDEN_NESTED_KEYS = new Set([
  "expectedOutput",
  "code",
  "__proto__",
  "constructor",
  "prototype",
]);

function checkAllowedKeys(
  node: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  pathLabel: string,
  reasons: string[]
): void {
  for (const key of Object.getOwnPropertyNames(node)) {
    if (!allowed.has(key)) {
      reasons.push(`Disallowed key "${key}" at ${pathLabel}.${key}.`);
    }
  }
}

function scanForbiddenKeysRecursive(
  node: unknown,
  pathLabel: string,
  reasons: string[],
  seen = new WeakSet<object>()
): void {
  if (node === null || typeof node !== "object") return;
  if (seen.has(node)) return;
  seen.add(node);

  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      scanForbiddenKeysRecursive(node[i], `${pathLabel}[${i}]`, reasons, seen);
    }
    return;
  }

  for (const key of Object.getOwnPropertyNames(node)) {
    if (FORBIDDEN_NESTED_KEYS.has(key)) {
      reasons.push(`Disallowed nested key "${key}" at ${pathLabel}.${key}.`);
      continue;
    }
    const val = (node as Record<string, unknown>)[key];
    scanForbiddenKeysRecursive(val, `${pathLabel}.${key}`, reasons, seen);
  }
}

export function validateWitnessCandidateJson(raw: unknown): WitnessSchemaValidation {
  const reasons: string[] = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, reasons: ["Witness candidate must be a JSON object."] };
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.getOwnPropertyNames(obj)) {
    if (!ALLOWED_WITNESS_TOP_KEYS.has(k)) {
      reasons.push(`Disallowed top-level key "${k}" in witness JSON (no expected output or code fields permitted).`);
    }
  }
  scanForbiddenKeysRecursive(obj, "$", reasons);

  const transformId = obj.transformId;
  if (
    typeof transformId !== "string" ||
    !(WITNESS_TRANSFORM_IDS as readonly string[]).includes(transformId)
  ) {
    reasons.push(`Invalid transformId "${String(transformId)}"; expected one of ${WITNESS_TRANSFORM_IDS.join(", ")}.`);
  }

  let warehousesValidObjects = false;
  if (!Array.isArray(obj.warehouses) || obj.warehouses.length < 1 || obj.warehouses.length > 2) {
    reasons.push("warehouses must contain 1 to 2 warehouse entries.");
  } else {
    let allWhObjects = true;
    for (let i = 0; i < obj.warehouses.length; i += 1) {
      const w = obj.warehouses[i];
      if (w === null || typeof w !== "object" || Array.isArray(w)) {
        reasons.push(`warehouses[${i}] must be a non-null warehouse object.`);
        allWhObjects = false;
      } else {
        checkAllowedKeys(w as Record<string, unknown>, ALLOWED_WAREHOUSE_KEYS, `$.warehouses[${i}]`, reasons);
      }
    }
    if (allWhObjects) {
      warehousesValidObjects = true;
      const whs = obj.warehouses as WarehouseConfig[];
      const whVal = validateWarehouseList(whs);
      if (!whVal.valid) {
        reasons.push(...whVal.issues.map((i) => `warehouse.${i.field}: ${i.message}`));
      }
      for (const w of whs) {
        if (!Number.isInteger(w.initialStock) || w.initialStock < 1 || w.initialStock > 2) {
          reasons.push(`Warehouse ${String(w.id)} initialStock (${String(w.initialStock)}) must be an integer in 1..2.`);
        }
      }
      if (transformId === "warehouse_reversal" && whs.length < 2) {
        reasons.push('transformId "warehouse_reversal" requires at least 2 warehouses.');
      }
    }
  }

  const holidaysRaw = obj.holidays === undefined ? [] : obj.holidays;
  if (!Array.isArray(holidaysRaw) || holidaysRaw.length > 2) {
    reasons.push("holidays must be an array of at most 2 windows.");
  } else {
    let allHolObjects = true;
    for (let i = 0; i < holidaysRaw.length; i += 1) {
      const h = holidaysRaw[i];
      if (h === null || typeof h !== "object" || Array.isArray(h)) {
        reasons.push(`holidays[${i}] must be a non-null holiday object.`);
        allHolObjects = false;
      } else {
        checkAllowedKeys(h as Record<string, unknown>, ALLOWED_HOLIDAY_KEYS, `$.holidays[${i}]`, reasons);
      }
    }
    if (allHolObjects && warehousesValidObjects) {
      const knownIds = new Set((obj.warehouses as WarehouseConfig[]).map((w) => w.id));
      const holVal = validateHolidayWindows(holidaysRaw as HolidayWindow[], knownIds);
      if (!holVal.valid) {
        reasons.push(...holVal.issues.map((i) => `holiday.${i.field}: ${i.message}`));
      }
    }
  }

  if (!Array.isArray(obj.events) || obj.events.length < 1 || obj.events.length > 4) {
    reasons.push("events must contain 1 to 4 OrderEvent entries.");
  } else {
    const evs = obj.events as unknown[];
    for (let i = 0; i < evs.length; i += 1) {
      const rawEv = evs[i];
      if (rawEv === null || typeof rawEv !== "object" || Array.isArray(rawEv)) {
        reasons.push(`events[${i}] must be a non-null OrderEvent object.`);
        continue;
      }
      const evRecord = rawEv as Record<string, unknown>;
      const evKind = typeof evRecord.kind === "string" ? evRecord.kind : "";
      const allowedEventKeys = ALLOWED_EVENT_KEYS_BY_KIND[evKind];
      if (allowedEventKeys !== undefined) {
        checkAllowedKeys(evRecord, allowedEventKeys, `$.events[${i}]`, reasons);
      }
      if (evRecord.policy !== undefined) {
        if (evRecord.policy === null || typeof evRecord.policy !== "object" || Array.isArray(evRecord.policy)) {
          reasons.push(`events[${i}].policy must be a non-null object.`);
        } else {
          checkAllowedKeys(evRecord.policy as Record<string, unknown>, ALLOWED_ALLOCATION_POLICY_KEYS, `$.events[${i}].policy`, reasons);
        }
      }
      if (evRecord.warehouseOverrides !== undefined) {
        if (!Array.isArray(evRecord.warehouseOverrides)) {
          reasons.push(`events[${i}].warehouseOverrides must be an array.`);
        } else {
          for (let j = 0; j < evRecord.warehouseOverrides.length; j += 1) {
            const lineObj = evRecord.warehouseOverrides[j];
            if (lineObj === null || typeof lineObj !== "object" || Array.isArray(lineObj)) {
              reasons.push(`events[${i}].warehouseOverrides[${j}] must be a non-null object.`);
            } else {
              checkAllowedKeys(
                lineObj as Record<string, unknown>,
                ALLOWED_ALLOCATION_LINE_KEYS,
                `$.events[${i}].warehouseOverrides[${j}]`,
                reasons
              );
            }
          }
        }
      }
      const ev = rawEv as OrderEvent;
      try {
        const evVal = validateEvent(ev);
        if (!evVal.valid) {
          reasons.push(...evVal.issues.map((iss) => `events[${i}].${iss.field}: ${iss.message}`));
        }
      } catch (err) {
        reasons.push(`events[${i}] validation failed: ${(err as Error).message}`);
      }
      if ("quantity" in ev && ev.quantity !== undefined) {
        if (!Number.isInteger(ev.quantity) || ev.quantity < 1 || ev.quantity > 2) {
          reasons.push(`events[${i}].quantity (${String(ev.quantity)}) must be an integer in 1..2.`);
        }
      }
    }
  }

  if (reasons.length > 0) {
    return { valid: false, reasons };
  }

  return {
    valid: true,
    reasons: [],
    scenario: {
      warehouses: obj.warehouses as WarehouseConfig[],
      holidays: (holidaysRaw as HolidayWindow[]) ?? [],
      events: obj.events as OrderEvent[],
      transformId: transformId as WitnessTransformId,
    },
  };
}

interface PropertyViolation {
  readonly kind: string;
  readonly expected: string;
  readonly observed: string;
}

function warehouseStockSignature(res: BatchRunResult): string {
  return canonicalJson(
    res.snapshot.warehouses.map((w) => ({
      id: w.id,
      available: w.available,
      reserved: w.reserved,
      netShipped: w.netShipped,
      quarantined: w.quarantined,
    }))
  );
}

export function checkWitnessProperties(
  scenario: WitnessScenarioJson,
  executor: BatchExecutor = runFulfillmentBatch
): { readonly primary: BatchRunResult; readonly violation: PropertyViolation | null } {
  const opts: FulfillmentEngineOptions = {
    warehouses: scenario.warehouses,
    holidays: scenario.holidays ?? [],
  };
  const primary = executor(opts, scenario.events);

  if (scenario.transformId === "conservation") {
    // 1. Conservation (including quarantined stock) + non-negativity + ledger reconciliation
    if (!primary.snapshot.reconciliation.ok) {
      return {
        primary,
        violation: {
          kind: "conservation_reconciliation",
          expected: "reconciliation.ok === true",
          observed: primary.snapshot.reconciliation.issues.map((i) => i.message).join("; ") || "reconciliation failed",
        },
      };
    }
    let totalInit = 0;
    let totalAccounted = 0;
    for (const wh of primary.snapshot.warehouses) {
      const sum = wh.available + wh.reserved + wh.netShipped + wh.quarantined;
      totalInit += wh.initialStock;
      totalAccounted += sum;
      if (wh.available < 0 || wh.reserved < 0 || wh.netShipped < 0 || wh.quarantined < 0 || sum !== wh.initialStock) {
        return {
          primary,
          violation: {
            kind: "conservation_warehouse",
            expected: `${wh.id} total=${wh.initialStock} (non-negative available+reserved+netShipped+quarantined)`,
            observed: `${wh.id} available=${wh.available}, reserved=${wh.reserved}, netShipped=${wh.netShipped}, quarantined=${wh.quarantined} (sum=${sum})`,
          },
        };
      }
    }
    if (totalAccounted !== totalInit) {
      return {
        primary,
        violation: {
          kind: "conservation_total",
          expected: `totalStock=${totalInit}`,
          observed: `accounted=${totalAccounted}`,
        },
      };
    }
    return { primary, violation: null };
  }

  const baseSig = warehouseStockSignature(primary);

  if (scenario.transformId === "redelivery") {
    // 2. Metamorphic redelivery check (exact duplicate inserted after each event)
    const redeliveredEvents: OrderEvent[] = [];
    for (const ev of scenario.events) {
      redeliveredEvents.push(ev, { ...ev });
    }
    const redeliveryRes = executor(opts, redeliveredEvents);
    const redeliverySig = warehouseStockSignature(redeliveryRes);
    if (redeliverySig !== baseSig) {
      return {
        primary,
        violation: {
          kind: "metamorphic_redelivery",
          expected: baseSig,
          observed: redeliverySig,
        },
      };
    }
    return { primary, violation: null };
  }

  // 3. Metamorphic warehouse-reversal check (requires >= 2 warehouses)
  if (scenario.warehouses.length < 2) {
    return { primary, violation: null };
  }
  const reversedOpts: FulfillmentEngineOptions = {
    warehouses: [...scenario.warehouses].reverse(),
    holidays: scenario.holidays ?? [],
  };
  const reversedRes = executor(reversedOpts, scenario.events);
  const reversedSig = warehouseStockSignature(reversedRes);
  if (reversedSig !== baseSig) {
    return {
      primary,
      violation: {
        kind: "metamorphic_warehouse_reversal",
        expected: baseSig,
        observed: reversedSig,
      },
    };
  }

  return { primary, violation: null };
}

function canonicalViolationSignature(v: PropertyViolation): string {
  return canonicalJson({
    kind: v.kind,
    expected: v.expected,
    observed: v.observed,
  });
}

function minimizeViolatingEvents(
  scenario: WitnessScenarioJson,
  initialViolation: PropertyViolation,
  executor: BatchExecutor
): { readonly scenario: WitnessScenarioJson; readonly violation: PropertyViolation } {
  let current = scenario;
  let currentViolation = initialViolation;
  let improved = true;
  while (improved && current.events.length > 1) {
    improved = false;
    for (let i = current.events.length - 1; i >= 0; i -= 1) {
      const reducedEvents = current.events.filter((_, idx) => idx !== i);
      const reduced: WitnessScenarioJson = { ...current, events: reducedEvents };
      try {
        const check = checkWitnessProperties(reduced, executor);
        if (check.violation !== null && check.violation.kind === initialViolation.kind) {
          current = reduced;
          currentViolation = check.violation;
          improved = true;
          break;
        }
      } catch {
        // Ignore invalid reduced sequence
      }
    }
  }
  return { scenario: current, violation: currentViolation };
}

function summarizeBeforeAfter(scenario: WitnessScenarioJson, res: BatchRunResult): WitnessBeforeAfter {
  const lastDec = res.decisions[res.decisions.length - 1];
  return {
    warehouseCount: scenario.warehouses.length,
    eventCount: scenario.events.length,
    eventSummary: scenario.events.map((ev, idx) => {
      const dec = res.decisions[idx];
      return `${ev.kind}@${ev.eventMinuteUtc} -> ${dec ? `${dec.status}(${dec.reason})` : "NONE"}`;
    }),
    initialTotalStock: res.snapshot.reconciliation.totalInitialStock,
    finalAvailable: res.snapshot.reconciliation.totalAvailable,
    finalReserved: res.snapshot.reconciliation.totalReserved,
    finalNetShipped: res.snapshot.reconciliation.totalNetShipped,
    finalQuarantined: res.snapshot.reconciliation.totalQuarantined,
    reconciliationOk: res.snapshot.reconciliation.ok,
    lastDecisionStatus: lastDec?.status ?? "NONE",
    lastDecisionReason: lastDec?.reason ?? "NONE",
  };
}

export function evaluateWitnessCandidate(params: {
  readonly baseSha: string;
  readonly obligation: WitnessObligation;
  readonly candidateJson: unknown;
  readonly seenInputHashes?: ReadonlySet<string>;
  readonly executor?: BatchExecutor;
}): WitnessEvaluationResult {
  const executor = params.executor ?? runFulfillmentBatch;
  const schema = validateWitnessCandidateJson(params.candidateJson);
  if (!schema.valid || !schema.scenario) {
    return {
      valid: false,
      status: "REJECTED_SCHEMA",
      witnessKey: params.obligation.key,
      inputHash: canonicalHash(params.candidateJson ?? null),
      transformId: null,
      reachedPair: null,
      matchedObligationKey: false,
      violationKind: null,
      expectedSummary: null,
      observedSummary: null,
      reproCount: 0,
      minimalScenario: null,
      beforeAfter: null,
      reasons: schema.reasons,
    };
  }

  const scenario = schema.scenario;
  const inputHash = canonicalWitnessInputHash(scenario);
  if (params.seenInputHashes?.has(inputHash)) {
    return {
      valid: false,
      status: "REJECTED_DUPLICATE_INPUT",
      witnessKey: params.obligation.key,
      inputHash,
      transformId: scenario.transformId,
      reachedPair: null,
      matchedObligationKey: false,
      violationKind: null,
      expectedSummary: null,
      observedSummary: null,
      reproCount: 0,
      minimalScenario: scenario,
      beforeAfter: null,
      reasons: ["Witness candidate input is a duplicate of a previously evaluated input."],
    };
  }

  const check = checkWitnessProperties(scenario, executor);
  const transitions = extractObservedTransitions(
    { warehouses: scenario.warehouses, holidays: scenario.holidays ?? [] },
    scenario.events,
    check.primary
  );
  const reachedTargetPair = transitions.find((t) => t.pair === params.obligation.pair) ?? null;
  const matchedKey = transitions.some(
    (t) =>
      computeObligationKey(
        params.baseSha,
        t.pair,
        t.boundary,
        t.stockBucket,
        scenario.transformId,
        t.observedFields
      ) === params.obligation.key
  );

  // For GAP_CLOSED (no violation), require EXACT full obligation key match (pair + boundary + stockBucket + transformId + fields).
  if (check.violation === null && !matchedKey) {
    const mismatchReasons: string[] = [];
    if (scenario.transformId !== params.obligation.invariant) {
      mismatchReasons.push(
        `Witness transformId "${scenario.transformId}" does not match target obligation invariant "${params.obligation.invariant}".`
      );
    }
    if (!reachedTargetPair) {
      mismatchReasons.push(
        `Witness input did not reach target transition "${params.obligation.pair}" (observed: ${transitions.map((t) => t.pair).join(", ") || "none"}).`
      );
    } else {
      mismatchReasons.push(
        `Witness input reached pair "${params.obligation.pair}" but did not match full obligation key (expected boundary=${params.obligation.boundary}, stockBucket=${params.obligation.stockBucket}, invariant=${params.obligation.invariant}).`
      );
    }
    return {
      valid: false,
      status: "REJECTED_UNREACHABLE",
      witnessKey: params.obligation.key,
      inputHash,
      transformId: scenario.transformId,
      reachedPair: reachedTargetPair?.pair ?? transitions[transitions.length - 1]?.pair ?? null,
      matchedObligationKey: false,
      violationKind: null,
      expectedSummary: null,
      observedSummary: null,
      reproCount: 0,
      minimalScenario: scenario,
      beforeAfter: summarizeBeforeAfter(scenario, check.primary),
      reasons: mismatchReasons,
    };
  }

  if (check.violation !== null) {
    const minimized = minimizeViolatingEvents(scenario, check.violation, executor);
    const targetSig = canonicalViolationSignature(minimized.violation);
    let reproCount = 0;
    let lastCheck = check;
    let mismatchDetail: string | null = null;
    for (let r = 0; r < 2; r += 1) {
      const recheck = checkWitnessProperties(minimized.scenario, executor);
      if (recheck.violation !== null && canonicalViolationSignature(recheck.violation) === targetSig) {
        reproCount += 1;
        lastCheck = recheck;
      } else if (recheck.violation !== null) {
        mismatchDetail = `run ${r + 1} produced kind=${recheck.violation.kind} expected=${recheck.violation.expected} observed=${recheck.violation.observed}`;
      }
    }
    if (reproCount < 2) {
      return {
        valid: false,
        status: "HOLD_FLAKY_VIOLATION",
        witnessKey: params.obligation.key,
        inputHash,
        transformId: scenario.transformId,
        reachedPair: reachedTargetPair?.pair ?? transitions[transitions.length - 1]?.pair ?? null,
        matchedObligationKey: matchedKey,
        violationKind: minimized.violation.kind,
        expectedSummary: minimized.violation.expected,
        observedSummary: minimized.violation.observed,
        reproCount,
        minimalScenario: minimized.scenario,
        beforeAfter: summarizeBeforeAfter(minimized.scenario, lastCheck.primary),
        reasons: [
          `Violation ${minimized.violation.kind} failed 2x deterministic reproduction matching kind + canonical expected/observed values (reproduced ${reproCount}/2${mismatchDetail ? `; ${mismatchDetail}` : ""}).`,
        ],
      };
    }

    return {
      valid: true,
      status: "VIOLATION_CONFIRMED",
      witnessKey: params.obligation.key,
      inputHash,
      transformId: scenario.transformId,
      reachedPair: reachedTargetPair?.pair ?? transitions[transitions.length - 1]?.pair ?? null,
      matchedObligationKey: matchedKey,
      violationKind: minimized.violation.kind,
      expectedSummary: lastCheck.violation?.expected ?? minimized.violation.expected,
      observedSummary: lastCheck.violation?.observed ?? minimized.violation.observed,
      reproCount,
      minimalScenario: minimized.scenario,
      beforeAfter: summarizeBeforeAfter(minimized.scenario, lastCheck.primary),
      reasons: [],
    };
  }

  return {
    valid: true,
    status: "GAP_CLOSED",
    witnessKey: params.obligation.key,
    inputHash,
    transformId: scenario.transformId,
    reachedPair: reachedTargetPair?.pair ?? transitions[transitions.length - 1]?.pair ?? null,
    matchedObligationKey: true,
    violationKind: null,
    expectedSummary: `Invariant "${scenario.transformId}" holds on exact obligation key`,
    observedSummary: `Verified ${scenario.transformId} with 0 anomalies`,
    reproCount: 0,
    minimalScenario: scenario,
    beforeAfter: summarizeBeforeAfter(scenario, check.primary),
    reasons: [],
  };
}
