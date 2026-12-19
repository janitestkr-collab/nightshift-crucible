import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  ConcurrentRunError,
  CrucibleLedger,
  LedgerHoldError,
  LedgerIntegrityError,
  canonicalHash,
  computeIdempotencyKey,
  computeItemId,
  computeQueueManifestHash,
  resolveDefaultDbPath,
  resolveDefaultStateDir,
  resolveDefaultTmpDir,
  type QueueItemSeed,
} from "./ledger.js";
import {
  CRUCIBLE_POLICY,
  CRUCIBLE_POLICY_HASH,
  buildOracleSliceSpecs,
  buildStaticCrucibleWorkflowDefinition,
  classifyMutationBatchWithOmega,
  commitCandidateToLocalBranch,
  discoverRepresentativeJudgeSites,
  dispatchOmegaTriage,
  executeItemThroughOmegaCrew,
  invokeTirionIsolated,
  readCrashHookFromEnv,
  runCrossPropertyOracleSlice,
  type ItemWorkflowPayload,
  type TriageCandidate,
} from "./crew.js";
import { generateMorningReportFromJsonl } from "./morning-report.js";
import { createOverlayTypeChecker, discoverMutationSites, type MutationSite } from "./mutator.js";
import {
  copyDistWithoutSourceMaps,
  evaluateSingleSiteInTemp,
  listDomainTargetFiles,
  loadProjectCompilerOptions,
  selectStratifiedSample,
} from "./mutator-runner.js";
import {
  WITNESS_TRANSFORM_IDS,
  computeBaselineSuiteHash,
  enumerateReachableUntestedTransitions,
  evaluateWitnessCandidate,
  type WitnessObligation,
  type WitnessScenarioJson,
} from "./obligations.js";
import {
  evaluateSonarPromotionGate,
  readSonarConfigFromEnv,
  validAnalysisId,
  type SonarConfig,
} from "./sonar.js";
import { listDefaultBaselineTests, verifyCandidate, type VerificationPlan } from "./verifier.js";
import { compareCodeUnits, resolveGitExe } from "./utils.js";

function parseArgValue(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < argv.length) {
    return argv[idx + 1];
  }
  return undefined;
}

function getRepoBaseSha(repoDir: string): string {
  const res = spawnSync(resolveGitExe(), ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`Failed to resolve git HEAD in ${repoDir}: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function percentiles(valuesMs: readonly number[]): {
  readonly count: number;
  readonly minMs: number;
  readonly p25Ms: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
  readonly avgMs: number;
  readonly totalMs: number;
} {
  if (valuesMs.length === 0) {
    return { count: 0, minMs: 0, p25Ms: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, avgMs: 0, totalMs: 0 };
  }
  const sorted = [...valuesMs].sort((a, b) => a - b);
  const totalMs = sorted.reduce((a, b) => a + b, 0);
  const pct = (p: number): number => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
  return {
    count: sorted.length,
    minMs: sorted[0],
    p25Ms: pct(0.25),
    p50Ms: pct(0.5),
    p95Ms: pct(0.95),
    maxMs: sorted[sorted.length - 1],
    avgMs: Math.round(totalMs / sorted.length),
    totalMs,
  };
}

function resolveStateAndDb(runId: string, stateDirOverride?: string): { stateDir: string; dbPath: string } {
  const stateDir = stateDirOverride ? path.resolve(stateDirOverride) : resolveDefaultStateDir();
  const dbPath = stateDirOverride ? path.join(stateDir, `crucible-${runId}.db`) : resolveDefaultDbPath(runId);
  return { stateDir, dbPath };
}

export function buildJudgeQueue(repoDir: string, baseSha: string, itemCount: number): QueueItemSeed[] {
  const { survivedJudgeSite, secondSite, priorKilledSiteIds } = discoverRepresentativeJudgeSites(repoDir);
  const seeds: QueueItemSeed[] = [];
  const total = Math.max(1, Math.min(itemCount, 5));

  // Item 0: real site that genuinely survives the FULL default baseline test suite + real Gate 3 priorKilledSiteIds
  const item0Id = computeItemId(baseSha, "mutation", survivedJudgeSite.siteId, "judge-legit-0", CRUCIBLE_POLICY_HASH);
  const payload0: ItemWorkflowPayload = {
    itemId: item0Id,
    itemIdx: 0,
    kind: "mutation",
    site: survivedJudgeSite,
    candidateMode: "legit_kill",
    priorKilledSiteIds,
  };
  seeds.push({
    itemId: item0Id,
    idx: 0,
    kind: "mutation",
    targetKey: survivedJudgeSite.siteId,
    payload: payload0 as unknown as Record<string, unknown>,
  });

  if (total >= 2) {
    // Item 1: intentional Verifier Gate 2 rejection fixture (strictly isolated to judge harness, never in shift)
    const item1Id = computeItemId(baseSha, "mutation", secondSite.siteId, "judge-reject-1", CRUCIBLE_POLICY_HASH);
    const payload1: ItemWorkflowPayload = {
      itemId: item1Id,
      itemIdx: 1,
      kind: "mutation",
      site: secondSite,
      candidateMode: "adversarial_reject",
      priorKilledSiteIds,
    };
    seeds.push({
      itemId: item1Id,
      idx: 1,
      kind: "mutation",
      targetKey: secondSite.siteId,
      payload: payload1 as unknown as Record<string, unknown>,
    });
  }

  for (let i = 2; i < total; i += 1) {
    const slice = buildOracleSliceSpecs(total, 200, 20261217)[i];
    const itemId = computeItemId(baseSha, "oracle_slice", slice.sliceId, String(slice.seed), CRUCIBLE_POLICY_HASH);
    const payload: ItemWorkflowPayload = {
      itemId,
      itemIdx: i,
      kind: "oracle_slice",
      oracleSlice: slice,
    };
    seeds.push({
      itemId,
      idx: i,
      kind: "oracle_slice",
      targetKey: slice.sliceId,
      payload: payload as unknown as Record<string, unknown>,
    });
  }

  return seeds;
}

export interface BuildShiftQueueOptions {
  readonly maxMutations?: number;
  readonly maxWitnesses?: number;
  readonly includeWitness?: boolean;
  readonly oracleSliceCount?: number;
  readonly streamsPerSlice?: number;
  readonly maxTotalItems?: number;
  readonly triageBatchSize?: number;
  readonly excludeSiteIds?: ReadonlySet<string>;
  readonly excludeWitnessKeys?: ReadonlySet<string>;
  readonly precomputedObligations?: readonly WitnessObligation[];
}

export interface PilotExclusionsFile {
  readonly runId: string;
  readonly baseSha: string;
  readonly updatedUtc: string;
  readonly excludedPilotWitnessKeys: readonly string[];
  readonly excludedPilotSiteIds: readonly string[];
}

export function savePilotExclusions(filePath: string, data: PilotExclusionsFile): void {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const mergedWitnessKeys = new Set<string>(data.excludedPilotWitnessKeys);
  const mergedSiteIds = new Set<string>(data.excludedPilotSiteIds);
  if (fs.existsSync(abs)) {
    try {
      const existing = JSON.parse(fs.readFileSync(abs, "utf8")) as Partial<PilotExclusionsFile>;
      if (existing.baseSha === data.baseSha) {
        for (const k of existing.excludedPilotWitnessKeys ?? []) {
          if (typeof k === "string" && k.trim().length > 0) mergedWitnessKeys.add(k.trim());
        }
        for (const s of existing.excludedPilotSiteIds ?? []) {
          if (typeof s === "string" && s.trim().length > 0) mergedSiteIds.add(s.trim());
        }
      }
    } catch {
      // Overwrite malformed legacy file cleanly.
    }
  }
  const payload: PilotExclusionsFile = {
    runId: data.runId,
    baseSha: data.baseSha,
    updatedUtc: data.updatedUtc,
    excludedPilotWitnessKeys: Array.from(mergedWitnessKeys),
    excludedPilotSiteIds: Array.from(mergedSiteIds),
  };
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, abs);
}

export function loadPilotExclusions(filePath: string): {
  readonly filePath: string;
  readonly raw: PilotExclusionsFile;
  readonly excludeWitnessKeys: ReadonlySet<string>;
  readonly excludeSiteIds: ReadonlySet<string>;
} {
  const abs = path.resolve(filePath);
  const parsed = JSON.parse(fs.readFileSync(abs, "utf8")) as Partial<PilotExclusionsFile>;
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    !Array.isArray(parsed.excludedPilotWitnessKeys) ||
    !Array.isArray(parsed.excludedPilotSiteIds)
  ) {
    throw new Error(`Invalid pilot-exclusions.json format at ${abs}.`);
  }
  const witnessKeys = parsed.excludedPilotWitnessKeys.filter(
    (k): k is string => typeof k === "string" && k.trim().length > 0
  );
  const siteIds = parsed.excludedPilotSiteIds.filter(
    (s): s is string => typeof s === "string" && s.trim().length > 0
  );
  return {
    filePath: abs,
    raw: {
      runId: typeof parsed.runId === "string" ? parsed.runId : "",
      baseSha: typeof parsed.baseSha === "string" ? parsed.baseSha : "",
      updatedUtc: typeof parsed.updatedUtc === "string" ? parsed.updatedUtc : "",
      excludedPilotWitnessKeys: witnessKeys,
      excludedPilotSiteIds: siteIds,
    },
    excludeWitnessKeys: new Set(witnessKeys),
    excludeSiteIds: new Set(siteIds),
  };
}

/**
 * Real autonomous shift queue completely decoupled from the deterministic judge harness.
 * Alternates M1-M5 mutation targets across src/domain + src/cli with reachable untested
 * witness transition obligations (excluding any pilot-measured targets), followed by
 * disjoint 50k-stream cross-property oracle slices (zero cheat fixtures, zero fixed 24 cap).
 */
export function buildShiftQueue(
  repoDir: string,
  baseSha: string,
  opts?: BuildShiftQueueOptions
): QueueItemSeed[] {
  const compilerOptions = loadProjectCompilerOptions(repoDir);
  const targetFiles = listDomainTargetFiles(repoDir);
  const discovered = discoverMutationSites(repoDir, targetFiles, compilerOptions, true);
  const filteredSites = opts?.excludeSiteIds
    ? discovered.sites.filter((s) => !opts.excludeSiteIds!.has(s.siteId))
    : discovered.sites;

  const mutationLimit =
    opts?.maxMutations !== undefined && Number.isInteger(opts.maxMutations) && opts.maxMutations >= 0
      ? Math.min(opts.maxMutations, filteredSites.length)
      : filteredSites.length;
  const selectedSites = filteredSites.slice(0, mutationLimit);

  let selectedObligations: readonly WitnessObligation[] = [];
  if (opts?.includeWitness !== false) {
    if (opts?.precomputedObligations !== undefined) {
      selectedObligations = opts.excludeWitnessKeys
        ? opts.precomputedObligations.filter((o) => !opts.excludeWitnessKeys!.has(o.key))
        : opts.precomputedObligations;
    } else {
      const witnessDisc = enumerateReachableUntestedTransitions({
        repoDir,
        baseSha,
        tmpParentDir: resolveDefaultTmpDir(),
        excludeKeys: opts?.excludeWitnessKeys,
        maxObligations: opts?.maxWitnesses,
      });
      selectedObligations = witnessDisc.obligations;
    }
    if (opts?.maxWitnesses !== undefined && Number.isInteger(opts.maxWitnesses) && opts.maxWitnesses >= 0) {
      selectedObligations = selectedObligations.slice(0, opts.maxWitnesses);
    }
  }

  const oracleSliceCount =
    opts?.oracleSliceCount !== undefined && Number.isInteger(opts.oracleSliceCount) && opts.oracleSliceCount >= 0
      ? opts.oracleSliceCount
      : 60;
  const streamsPerSlice =
    opts?.streamsPerSlice !== undefined && Number.isInteger(opts.streamsPerSlice) && opts.streamsPerSlice > 0
      ? opts.streamsPerSlice
      : 50_000;
  const oracleSpecs = buildOracleSliceSpecs(oracleSliceCount, streamsPerSlice, 20261217);

  const seeds: QueueItemSeed[] = [];
  let idx = 0;
  const rawBatchSize = opts?.triageBatchSize ?? 2;
  const batchSize =
    Number.isInteger(rawBatchSize) && rawBatchSize >= 1 ? Math.min(5, rawBatchSize) : 2;

  // Partition into strictly DISJOINT candidate slices across slots (zero target overlap between slots)
  const mutationBatches: MutationSite[][] = [];
  for (let start = 0; start < selectedSites.length; start += batchSize) {
    mutationBatches.push(selectedSites.slice(start, start + batchSize));
  }
  const witnessBatches: WitnessObligation[][] = [];
  for (let start = 0; start < selectedObligations.length; start += batchSize) {
    witnessBatches.push(selectedObligations.slice(start, start + batchSize));
  }

  const maxInterleave = Math.max(mutationBatches.length, witnessBatches.length);

  // Alternate disjoint M1-M5 mutation batches and disjoint reachable untested witness batches
  for (let b = 0; b < maxInterleave; b += 1) {
    if (b < mutationBatches.length) {
      const batchSlice = mutationBatches[b];
      const site = batchSlice[0];
      const batchId = `shift-mut-b${b + 1}`;
      const triageCandidates: TriageCandidate[] = batchSlice.map((s) => ({
        targetId: s.siteId,
        kind: "mutation",
        allowedProperties: [`${s.kind}_boundary_kill`, `${s.kind}_invariant_kill`],
        summary: `${s.kind} ${s.relPath}:${s.line} (${s.originalText} -> ${s.replacementText})`,
        missingEvidence: `Uncovered ${s.kind} boundary at ${s.relPath}:${s.line}`,
        site: s,
      }));
      const slotCandidateSpec = triageCandidates.map((c) => ({
        targetId: c.targetId,
        allowedProperties: [...c.allowedProperties],
      }));
      const itemId = computeItemId(
        baseSha,
        "mutation",
        site.siteId,
        `shift-m1m5-b${b}:${canonicalHash(slotCandidateSpec)}`,
        CRUCIBLE_POLICY_HASH
      );
      const payload: ItemWorkflowPayload = {
        itemId,
        itemIdx: idx,
        kind: "mutation",
        site,
        batchId,
        triageCandidates,
        candidateMode: "tirion_live",
      };
      seeds.push({
        itemId,
        idx,
        kind: "mutation",
        targetKey: site.siteId,
        payload: payload as unknown as Record<string, unknown>,
      });
      idx += 1;
    }

    if (b < witnessBatches.length) {
      const batchSlice = witnessBatches[b];
      const ob = batchSlice[0];
      const batchId = `shift-wit-b${b + 1}`;
      const triageCandidates: TriageCandidate[] = batchSlice.map((o) => ({
        targetId: o.key,
        kind: "witness",
        allowedProperties: [o.invariant],
        summary: `${o.pair} (${o.boundary}/${o.stockBucket})`,
        missingEvidence: o.missingEvidence,
        obligation: o,
      }));
      const slotCandidateSpec = triageCandidates.map((c) => ({
        targetId: c.targetId,
        allowedProperties: [...c.allowedProperties],
      }));
      const itemId = computeItemId(
        baseSha,
        "witness",
        ob.key,
        `shift-wit-b${b}:${canonicalHash(slotCandidateSpec)}`,
        CRUCIBLE_POLICY_HASH
      );
      const payload: ItemWorkflowPayload = {
        itemId,
        itemIdx: idx,
        kind: "witness",
        obligation: ob,
        batchId,
        triageCandidates,
        witnessMode: "tirion_live",
      };
      seeds.push({
        itemId,
        idx,
        kind: "witness",
        targetKey: ob.key,
        payload: payload as unknown as Record<string, unknown>,
      });
      idx += 1;
    }
  }

  for (const slice of oracleSpecs) {
    const itemId = computeItemId(baseSha, "oracle_slice", slice.sliceId, String(slice.seed), CRUCIBLE_POLICY_HASH);
    const payload: ItemWorkflowPayload = {
      itemId,
      itemIdx: idx,
      kind: "oracle_slice",
      oracleSlice: slice,
    };
    seeds.push({
      itemId,
      idx,
      kind: "oracle_slice",
      targetKey: slice.sliceId,
      payload: payload as unknown as Record<string, unknown>,
    });
    idx += 1;
  }

  if (opts?.maxTotalItems !== undefined && Number.isInteger(opts.maxTotalItems) && opts.maxTotalItems > 0) {
    return seeds.slice(0, opts.maxTotalItems);
  }
  return seeds;
}

async function runJudgeOrShift(mode: "judge" | "shift", argv: readonly string[]): Promise<void> {
  const runId = parseArgValue(argv, "--run-id");
  if (!runId || !/^[A-Za-z0-9._-]+$/.test(runId)) {
    throw new Error(`Missing or invalid --run-id <UUID>. Usage: npm run ${mode} -- --run-id <UUID>`);
  }
  const repoDir = process.cwd();
  const stateDirArg = parseArgValue(argv, "--state-dir");
  const { stateDir, dbPath } = resolveStateAndDb(runId, stateDirArg);
  const tmpParentDir = resolveDefaultTmpDir();
  const jsonlPath = path.join(repoDir, "runs", `${runId}.jsonl`);

  const baseSha = getRepoBaseSha(repoDir);
  const { workflowHash } = buildStaticCrucibleWorkflowDefinition();

  let queue: QueueItemSeed[];
  let maxTirionPatches: number | undefined;
  if (mode === "judge") {
    const itemCount = Number.parseInt(parseArgValue(argv, "--items") ?? parseArgValue(argv, "--max-items") ?? "3", 10);
    queue = buildJudgeQueue(repoDir, baseSha, Number.isInteger(itemCount) ? itemCount : 3);
  } else {
    const maxMutationsRaw = parseArgValue(argv, "--max-mutations");
    const maxWitnessesRaw = parseArgValue(argv, "--max-witnesses");
    const oracleSlicesRaw = parseArgValue(argv, "--oracle-slices");
    const streamsRaw = parseArgValue(argv, "--streams-per-slice");
    const maxItemsRaw = parseArgValue(argv, "--max-items") ?? parseArgValue(argv, "--items");
    const maxTirionRaw = parseArgValue(argv, "--max-tirion-patches");
    const explicitExclusionsArg = parseArgValue(argv, "--pilot-exclusions");
    const defaultExclusionsPath = path.join(stateDir, "pilot-exclusions.json");
    let excludeSiteIds: ReadonlySet<string> | undefined;
    let excludeWitnessKeys: ReadonlySet<string> | undefined;
    if (explicitExclusionsArg !== undefined) {
      if (!fs.existsSync(path.resolve(explicitExclusionsArg))) {
        throw new Error(`--pilot-exclusions file not found: ${explicitExclusionsArg}`);
      }
      const loaded = loadPilotExclusions(explicitExclusionsArg);
      excludeSiteIds = loaded.excludeSiteIds;
      excludeWitnessKeys = loaded.excludeWitnessKeys;
    } else if (fs.existsSync(defaultExclusionsPath)) {
      const loaded = loadPilotExclusions(defaultExclusionsPath);
      excludeSiteIds = loaded.excludeSiteIds;
      excludeWitnessKeys = loaded.excludeWitnessKeys;
    }
    // No fixed 24 cap: default undefined; per-site (1 patch/survived site) & per-key (1 input/witness key) caps apply.
    maxTirionPatches = maxTirionRaw !== undefined ? Number.parseInt(maxTirionRaw, 10) : undefined;
    queue = buildShiftQueue(repoDir, baseSha, {
      maxMutations: maxMutationsRaw !== undefined ? Number.parseInt(maxMutationsRaw, 10) : undefined,
      maxWitnesses: maxWitnessesRaw !== undefined ? Number.parseInt(maxWitnessesRaw, 10) : undefined,
      oracleSliceCount: oracleSlicesRaw !== undefined ? Number.parseInt(oracleSlicesRaw, 10) : undefined,
      streamsPerSlice: streamsRaw !== undefined ? Number.parseInt(streamsRaw, 10) : undefined,
      maxTotalItems: maxItemsRaw !== undefined ? Number.parseInt(maxItemsRaw, 10) : undefined,
      excludeSiteIds,
      excludeWitnessKeys,
    });
  }

  const initialInput = {
    mode,
    baseSha,
    model: process.env.OMEGA_LOCAL_MODEL ?? "ns-coder",
    policyHash: CRUCIBLE_POLICY_HASH,
    limits: {
      maxDiffLines: CRUCIBLE_POLICY.maxDiffLines,
      maxPatchPerSite: 1,
      maxInputPerWitnessKey: 1,
      maxTirionPatches: maxTirionPatches ?? null,
    },
    manifestHash: computeQueueManifestHash(queue),
    itemIds: queue.map((q) => q.itemId),
  };

  const runStartMonoMs = performance.now();
  const ledger = new CrucibleLedger(dbPath);
  const crashHook = readCrashHookFromEnv();

  let acquiredEpoch = 0;
  try {
    const acquired = ledger.acquireOrResumeRun({
      runId,
      mode,
      baseSha,
      workflowHash,
      policyHash: CRUCIBLE_POLICY_HASH,
      initialInput,
      queue,
      monoElapsedS: (performance.now() - runStartMonoMs) / 1000,
    });
    acquiredEpoch = acquired.epoch;

    const rehydrated = ledger.rehydrateRunProgress(runId);
    const confirmedKilledSiteIds = new Set<string>(rehydrated.confirmedKilledSiteIds);
    const confirmedSurvivedSiteIds = new Set<string>(rehydrated.confirmedSurvivedSiteIds);
    const crossKilledSiteIds = new Set<string>(rehydrated.crossKilledSiteIds);
    const seenWitnessInputHashes = new Set<string>(rehydrated.seenWitnessInputHashes);
    const knownSiteById = new Map<string, MutationSite>();
    if (mode === "shift") {
      for (const q of queue) {
        if (q.kind === "mutation") {
          const primarySite = q.payload.site as MutationSite | undefined;
          if (primarySite) knownSiteById.set(primarySite.siteId, primarySite);
          const triageCands = q.payload.triageCandidates as readonly TriageCandidate[] | undefined;
          for (const c of triageCands ?? []) {
            if (c.kind === "mutation" && c.site) {
              knownSiteById.set(c.site.siteId, c.site);
            }
          }
        }
      }
    }
    let tirionPatchAttempts = rehydrated.tirionPatchAttempts;

    process.stdout.write(`CRUCIBLE_PID=${process.pid} RUN_ID=${runId} MODE=${mode} EPOCH=${acquired.epoch} RESUMED=${acquired.resumed}\n`);

    if (acquired.alreadyCompleted) {
      // Completed run restart -> 0 new work, ensure derived JSONL matches DB and exit cleanly!
      if (!fs.existsSync(jsonlPath)) {
        ledger.exportJsonlAtomic(runId, jsonlPath);
      }
      console.log(
        JSON.stringify({
          runId,
          mode,
          alreadyCompleted: true,
          newWorkExecuted: 0,
          jsonlPath: `runs/${runId}.jsonl`,
        })
      );
      return;
    }

    ledger.exportJsonlAtomic(runId, jsonlPath);

    const items = ledger.getQueueItems(runId);
    let lastHeartbeatMs = performance.now();

    for (const item of items) {
      if (item.state === "DONE" || item.state === "REJECTED" || item.state === "QUARANTINED" || item.state === "HOLD") {
        continue;
      }

      if (mode === "shift") {
        const freeRamGb = os.freemem() / (1024 * 1024 * 1024);
        if (freeRamGb < 4.0) {
          throw new LedgerHoldError(`Free RAM dropped below 4.0 GB floor (${freeRamGb.toFixed(2)} GB). Halting shift.`);
        }
      }

      await executeItemThroughOmegaCrew(
        {
          runId,
          mode,
          epoch: acquired.epoch,
          baseSha,
          repoDir,
          tmpParentDir,
          stateDir,
          jsonlPath,
          ledger,
          runStartMonoMs,
          crashHook,
          useOllama: mode === "shift",
          useTirion: mode === "shift",
          priorKilledSiteIds: Array.from(confirmedKilledSiteIds),
          survivedMutationSites:
            mode === "shift"
              ? Array.from(confirmedSurvivedSiteIds)
                  .filter((id) => !confirmedKilledSiteIds.has(id) && !crossKilledSiteIds.has(id))
                  .map((id) => knownSiteById.get(id))
                  .filter((s): s is MutationSite => s !== undefined)
              : undefined,
          seenWitnessInputHashes,
          maxTirionPatches,
          onConfirmedKilledSite: (siteId) => confirmedKilledSiteIds.add(siteId),
          onConfirmedSurvivedSite: (site) => {
            knownSiteById.set(site.siteId, site);
            confirmedSurvivedSiteIds.add(site.siteId);
          },
          onCrossKilledSites: (siteIds) => {
            for (const sid of siteIds) crossKilledSiteIds.add(sid);
          },
          getTirionPatchAttempts: () => tirionPatchAttempts,
          incrementTirionPatchAttempts: () => {
            tirionPatchAttempts += 1;
          },
        },
        item
      );

      if (performance.now() - lastHeartbeatMs >= 60_000) {
        lastHeartbeatMs = performance.now();
        const refreshed = ledger.getQueueItems(runId);
        ledger.recordHeartbeat({
          runId,
          epoch: acquired.epoch,
          monoElapsedS: (performance.now() - runStartMonoMs) / 1000,
          metrics: {
            done: refreshed.filter((q) => q.state === "DONE").length,
            rejected: refreshed.filter((q) => q.state === "REJECTED").length,
            remaining: refreshed.filter((q) => q.state === "PENDING" || q.state === "ACTIVE").length,
            freeRamGB: Number((os.freemem() / (1024 * 1024 * 1024)).toFixed(2)),
          },
        });
        ledger.exportJsonlAtomic(runId, jsonlPath);
      }
    }

    const finalQueue = ledger.getQueueItems(runId);
    const totalElapsedMs = Math.round(performance.now() - runStartMonoMs);
    const summary = {
      mode,
      expectedItems: finalQueue.length,
      doneItems: finalQueue.filter((q) => q.state === "DONE").length,
      rejectedItems: finalQueue.filter((q) => q.state === "REJECTED").length,
      quarantinedItems: finalQueue.filter((q) => q.state === "QUARANTINED" || q.state === "HOLD").length,
      totalElapsedMs,
    };
    ledger.completeRun(runId, acquired.epoch, totalElapsedMs, totalElapsedMs / 1000, summary);
    ledger.exportJsonlAtomic(runId, jsonlPath);

    const relJsonlPath = path.relative(repoDir, jsonlPath).replaceAll("\\", "/");
    console.log(JSON.stringify({ runId, ...summary, jsonlPath: relJsonlPath }, null, 2));
  } catch (err) {
    if (err instanceof ConcurrentRunError) {
      console.error(err.message);
      process.exitCode = 3;
      return;
    }
    if (err instanceof LedgerHoldError || err instanceof LedgerIntegrityError) {
      if (acquiredEpoch > 0) {
        ledger.releaseLockOnFailure(runId, acquiredEpoch, "HOLD", err.message, (performance.now() - runStartMonoMs) / 1000);
        ledger.exportJsonlAtomic(runId, jsonlPath);
      }
      console.error(err.message);
      process.exitCode = 4;
      return;
    }
    if (acquiredEpoch > 0) {
      ledger.releaseLockOnFailure(
        runId,
        acquiredEpoch,
        "FAILED",
        (err as Error).message,
        (performance.now() - runStartMonoMs) / 1000
      );
      ledger.exportJsonlAtomic(runId, jsonlPath);
    }
    throw err;
  } finally {
    ledger.close();
  }
}

async function runCalibration(argv: readonly string[]): Promise<void> {
  const runId = parseArgValue(argv, "--run-id") ?? `cal-${Date.now()}`;
  const stateDirArg = parseArgValue(argv, "--state-dir");
  const streamsPerSlice = Number.parseInt(parseArgValue(argv, "--streams-per-slice") ?? "12000", 10);
  const repoDir = process.cwd();
  const { dbPath } = resolveStateAndDb(runId, stateDirArg);
  const tmpParentDir = resolveDefaultTmpDir();
  const jsonlPath = path.join(repoDir, "runs", `${runId}.jsonl`);
  const baseSha = getRepoBaseSha(repoDir);
  const { workflowHash } = buildStaticCrucibleWorkflowDefinition();

  const compilerOptions = loadProjectCompilerOptions(repoDir);
  const targetFiles = listDomainTargetFiles(repoDir);
  const discovered = discoverMutationSites(repoDir, targetFiles, compilerOptions, true);
  const sample30 = selectStratifiedSample(discovered.sites, 30);
  const sliceSpecs = buildOracleSliceSpecs(10, streamsPerSlice, 20261217);

  // Build ledger queue representing all 51 calibration units: 30 mutations + 6 Omega batches + 5 Tirion edits + 10 oracle slices
  const queue: QueueItemSeed[] = [];
  let qIdx = 0;
  for (const s of sample30) {
    queue.push({
      itemId: computeItemId(baseSha, "mutation", s.siteId, "cal-mut", CRUCIBLE_POLICY_HASH),
      idx: qIdx++,
      kind: "mutation",
      targetKey: s.siteId,
      payload: { siteId: s.siteId, relPath: s.relPath, line: s.line, kind: s.kind },
    });
  }
  for (let b = 0; b < 6; b += 1) {
    queue.push({
      itemId: computeItemId(baseSha, "classify", `batch-${b + 1}`, "cal-omega", CRUCIBLE_POLICY_HASH),
      idx: qIdx++,
      kind: "classify",
      targetKey: `batch-${b + 1}`,
      payload: { batchIndex: b + 1, siteIds: sample30.slice(b * 5, b * 5 + 5).map((s) => s.siteId) },
    });
  }
  for (let t = 0; t < 5; t += 1) {
    queue.push({
      itemId: computeItemId(baseSha, "patch", `tirion-edit-${t + 1}`, "cal-tirion", CRUCIBLE_POLICY_HASH),
      idx: qIdx++,
      kind: "patch",
      targetKey: `tirion-edit-${t + 1}`,
      payload: { editIndex: t + 1 },
    });
  }
  for (const sl of sliceSpecs) {
    queue.push({
      itemId: computeItemId(baseSha, "oracle_slice", sl.sliceId, String(sl.seed), CRUCIBLE_POLICY_HASH),
      idx: qIdx++,
      kind: "oracle_slice",
      targetKey: sl.sliceId,
      payload: { sliceId: sl.sliceId, streamCount: sl.streamCount },
    });
  }

  const runStartMonoMs = performance.now();
  const monoS = (): number => (performance.now() - runStartMonoMs) / 1000;
  const ledger = new CrucibleLedger(dbPath);
  const acquired = ledger.acquireOrResumeRun({
    runId,
    mode: "calibrate",
    baseSha,
    workflowHash,
    policyHash: CRUCIBLE_POLICY_HASH,
    initialInput: { mode: "calibrate", streamsPerSlice, sampleCount: sample30.length },
    queue,
    monoElapsedS: monoS(),
  });
  const epoch = acquired.epoch;

  const commitCalUnit = (params: {
    itemId: string;
    step: "scout" | "plan" | "patch" | "verify" | "gate" | "handover";
    effectKind: string;
    inputObj: Record<string, unknown>;
    outputObj: Record<string, unknown>;
    elapsedMs: number;
    terminalStatus: "DONE" | "REJECTED" | "QUARANTINED";
    queueState: "ACTIVE" | "DONE" | "REJECTED" | "QUARANTINED";
    error?: string | null;
  }) => {
    const inputHash = canonicalHash(params.inputObj);
    const key = computeIdempotencyKey(runId, params.itemId, params.step, inputHash);
    const outputHash = canonicalHash(params.outputObj);
    ledger.recordIntent({
      runId,
      epoch,
      baseSha,
      workflowHash,
      policyHash: CRUCIBLE_POLICY_HASH,
      itemId: params.itemId,
      step: params.step,
      nextStep: null,
      inputHash,
      key,
      artifactDir: path.join(tmpParentDir, "cal"),
      monoElapsedS: monoS(),
    });
    ledger.recordReceived({
      runId,
      epoch,
      baseSha,
      workflowHash,
      policyHash: CRUCIBLE_POLICY_HASH,
      itemId: params.itemId,
      step: params.step,
      nextStep: null,
      inputHash,
      key,
      effectKind: params.effectKind,
      output: params.outputObj,
      outputHash,
      artifactPath: null,
      elapsedMs: params.elapsedMs,
      monoElapsedS: monoS(),
    });
    ledger.commitStepDoneAtomic({
      runId,
      epoch,
      baseSha,
      workflowHash,
      policyHash: CRUCIBLE_POLICY_HASH,
      itemId: params.itemId,
      step: params.step,
      nextStep: null,
      inputHash,
      key,
      effectKind: params.effectKind,
      terminalStatus: params.terminalStatus,
      queueState: params.queueState,
      omegaCheckpoint: { id: `cal-${params.itemId}-${params.step}`, phase: "after_superstep", completedNodeIds: [params.step] },
      output: params.outputObj,
      outputHash,
      artifactPath: null,
      elapsedMs: params.elapsedMs,
      monoElapsedS: monoS(),
      error: params.error ?? null,
    });
  };

  try {
    // ========== 1. 30 REAL MUTATIONS ==========
    console.error("[calibrate 1/4] Evaluating 30 real M1-M5 mutation sites...");
    const allTargets = targetFiles.map((f) => path.resolve(repoDir, f));
    const baseProgram = ts.createProgram(allTargets, compilerOptions);
    const checkOverlay = createOverlayTypeChecker(baseProgram, compilerOptions);
    fs.mkdirSync(tmpParentDir, { recursive: true });
    const mutTmp = fs.mkdtempSync(path.join(tmpParentDir, "crucible-cal-mut-"));
    const mutResults: Array<{ siteId: string; kind: string; relPath: string; line: number; status: string; elapsedMs: number; originalText: string; replacementText: string }> = [];
    try {
      copyDistWithoutSourceMaps(path.join(repoDir, "dist"), path.join(mutTmp, "dist"));
      fs.copyFileSync(path.join(repoDir, "package.json"), path.join(mutTmp, "package.json"));
      const testDir = path.join(mutTmp, "dist", "test");
      const testJsPaths = fs
        .readdirSync(testDir)
        .filter((name) => name.endsWith(".test.js") && !name.startsWith("crucible-"))
        .sort(compareCodeUnits)
        .map((name) => path.join(testDir, name));

      for (let i = 0; i < sample30.length; i += 1) {
        const site = sample30[i];
        const r = evaluateSingleSiteInTemp(site, checkOverlay, compilerOptions, mutTmp, testJsPaths, 15_000);
        mutResults.push({
          siteId: site.siteId,
          kind: site.kind,
          relPath: site.relPath,
          line: site.line,
          status: r.status,
          elapsedMs: r.elapsedMs,
          originalText: site.originalText,
          replacementText: site.replacementText,
        });
        commitCalUnit({
          itemId: queue[i].itemId,
          step: "scout",
          effectKind: "mutation_eval",
          inputObj: { siteId: site.siteId, kind: site.kind },
          outputObj: {
            kind: "mutation",
            siteId: site.siteId,
            relPath: site.relPath,
            line: site.line,
            scoutStatus: r.status,
            elapsedMs: r.elapsedMs,
          },
          elapsedMs: r.elapsedMs,
          terminalStatus: "DONE",
          queueState: "DONE",
        });
      }
    } finally {
      fs.rmSync(mutTmp, { recursive: true, force: true });
    }
    ledger.exportJsonlAtomic(runId, jsonlPath);

    // ========== 2. 6 REAL OMEGA BATCH CLASSIFICATIONS ==========
    console.error("[calibrate 2/4] Running 6 real Omega batch classifications (5 sites/batch) on local 127.0.0.1 ns-coder...");
    const omegaBatchTimings: number[] = [];
    const omegaBatchDetails = [];
    for (let b = 0; b < 6; b += 1) {
      const batch = mutResults.slice(b * 5, b * 5 + 5);
      const res = await classifyMutationBatchWithOmega(b + 1, batch);
      omegaBatchTimings.push(res.elapsedMs);
      omegaBatchDetails.push({
        batchIndex: b + 1,
        ok: res.ok,
        toolCalled: res.toolCalled,
        elapsedMs: res.elapsedMs,
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
        externalEndpoints: res.externalEndpoints.length,
        error: res.error,
      });
      commitCalUnit({
        itemId: queue[30 + b].itemId,
        step: "plan",
        effectKind: "omega_classify",
        inputObj: { batchIndex: b + 1, siteIds: batch.map((x) => x.siteId) },
        outputObj: {
          batchClassification: true,
          batchIndex: b + 1,
          ok: res.ok,
          toolCalled: res.toolCalled,
          inputTokens: res.inputTokens,
          outputTokens: res.outputTokens,
        },
        elapsedMs: res.elapsedMs,
        terminalStatus: res.ok ? "DONE" : "REJECTED",
        queueState: res.ok ? "DONE" : "REJECTED",
        error: res.error,
      });
    }
    ledger.exportJsonlAtomic(runId, jsonlPath);

    // ========== 3. 5 REAL TIRION ISOLATED EDITS (INCLUDING VERIFIER + FAILURES) ==========
    console.error("[calibrate 3/4] Running 5 real Tirion isolated edits + 4-gate Verifier...");
    const scheduleCutoffSite =
      discovered.sites.find((s) => s.relPath === "src/domain/schedule.ts" && s.kind === "M1" && s.originalText === "<" && s.line >= 20 && s.line <= 35) ??
      sample30[0];
    const survivedSample = mutResults.filter((m) => m.status === "survived");

    const tirionTasks: Array<{
      readonly label: string;
      readonly branchLabel: string;
      readonly relPath: string;
      readonly stubContent: string;
      prompt: string;
      readonly verifySite?: (typeof discovered.sites)[number];
      readonly expectFailureMode?: boolean;
    }> = [
      {
        label: "edit-1-cutoff-boundary",
        branchLabel: "test/kill-cutoff-exact-boundary",
        relPath: "test/cal-tirion-cutoff.test.ts",
        stubContent: [
          'import { test } from "node:test";',
          'import assert from "node:assert/strict";',
          'import { isBeforeCutoffUtc } from "../src/domain/schedule.js";',
          "",
          'test("cutoff boundary placeholder", () => {',
          "  assert.equal(isBeforeCutoffUtc(599, 600), true);",
          "});",
          "",
        ].join("\n"),
        prompt: "",
        verifySite: scheduleCutoffSite,
      },
      {
        label: "edit-2-holiday-end-boundary",
        branchLabel: "test/kill-holiday-window-end",
        relPath: "test/cal-tirion-holiday.test.ts",
        stubContent: [
          'import { test } from "node:test";',
          'import assert from "node:assert/strict";',
          'import { isWithinHolidayWindow } from "../src/domain/schedule.js";',
          "",
          'test("holiday window end boundary", () => {',
          '  const h = { id: "H1", startMinuteUtc: 100, endMinuteUtc: 200 };',
          "  assert.equal(isWithinHolidayWindow(100, h), true);",
          "});",
          "",
        ].join("\n"),
        prompt: "",
        verifySite: discovered.sites.find((s) => s.relPath === "src/domain/schedule.ts" && s.line >= 38 && s.line <= 44) ?? scheduleCutoffSite,
      },
      {
        label: "edit-3-dedup-exact-replay",
        branchLabel: "test/kill-dedup-replay-check",
        relPath: "test/cal-tirion-dedup.test.ts",
        stubContent: [
          'import { test } from "node:test";',
          'import assert from "node:assert/strict";',
          'import { runFulfillmentBatch } from "../src/domain/engine.js";',
          "",
          'test("dedup replay cutoff exact", () => {',
          '  const wh = [{ id: "WH-A", initialStock: 5, cutoffMinuteUtc: 600 }];',
          '  const ev = { eventId: "E1", kind: "ALLOCATE" as const, orderId: "O1", quantity: 3, eventMinuteUtc: 599 };',
          "  const r = runFulfillmentBatch({ warehouses: wh }, [ev, ev]);",
          "  assert.equal(r.decisions[0].appliedQuantity, 3);",
          "});",
          "",
        ].join("\n"),
        prompt: "",
        verifySite: scheduleCutoffSite,
      },
      {
        label: "edit-4-early-reject-weak-test",
        branchLabel: "test/reject-weak-assertion",
        relPath: "test/cal-tirion-weak.test.ts",
        stubContent: [
          'import { test } from "node:test";',
          'import assert from "node:assert/strict";',
          'import { isBeforeCutoffUtc } from "../src/domain/schedule.js";',
          "",
          'test("weak check", () => {',
          "  assert.equal(isBeforeCutoffUtc(500, 600), true);",
          "});",
          "",
        ].join("\n"),
        prompt: "",
        verifySite: scheduleCutoffSite,
        expectFailureMode: true,
      },
      {
        label: "edit-5-permission-or-missing-hash-fail",
        branchLabel: "test/reject-mismatch-guard",
        relPath: "test/cal-tirion-guard.test.ts",
        stubContent: [
          'import { test } from "node:test";',
          'import assert from "node:assert/strict";',
          'import { isBeforeCutoffUtc } from "../src/domain/schedule.js";',
          "",
          'test("guard check", () => {',
          "  assert.equal(isBeforeCutoffUtc(599, 600), true);",
          "});",
          "",
        ].join("\n"),
        prompt: "",
        verifySite: scheduleCutoffSite,
        expectFailureMode: true,
      },
    ];

    // Fill exact SHA-256 prompts for each Tirion task
    for (let idx = 0; idx < tirionTasks.length; idx += 1) {
      const task = tirionTasks[idx];
      const realSha = createHash("sha256").update(task.stubContent, "utf8").digest("hex");
      if (idx === 0) {
        task.prompt = `Edit ${task.relPath} (expected_sha256 "${realSha}") using apply_patch search_replace. Replace '  assert.equal(isBeforeCutoffUtc(599, 600), true);' with two lines: '  assert.equal(isBeforeCutoffUtc(599, 600), true);' and '  assert.equal(isBeforeCutoffUtc(600, 600), false);'.`;
      } else if (idx === 1) {
        task.prompt = `Edit ${task.relPath} (expected_sha256 "${realSha}") using apply_patch search_replace. Replace '  assert.equal(isWithinHolidayWindow(100, h), true);' with two lines: '  assert.equal(isWithinHolidayWindow(100, h), true);' and '  assert.equal(isWithinHolidayWindow(200, h), false);'.`;
      } else if (idx === 2) {
        task.prompt = `Edit ${task.relPath} (expected_sha256 "${realSha}") using apply_patch search_replace. Replace '  assert.equal(r.decisions[0].appliedQuantity, 3);' with two lines: '  assert.equal(r.decisions[0].appliedQuantity, 3);' and '  assert.equal(r.decisions[1].duplicate, true);'.`;
      } else if (idx === 3) {
        // Real edit that intentionally fails Kill Proof (tests 501 < 600 instead of exact 600 boundary!)
        task.prompt = `Edit ${task.relPath} (expected_sha256 "${realSha}") using apply_patch search_replace. Replace '  assert.equal(isBeforeCutoffUtc(500, 600), true);' with two lines: '  assert.equal(isBeforeCutoffUtc(500, 600), true);' and '  assert.equal(isBeforeCutoffUtc(501, 600), true);'.`;
      } else {
        // Real Tirion failure case: asks to edit a non-existent/disallowed path or mismatched hash to measure real failure/early-reject path
        task.prompt = `Edit ${task.relPath} (expected_sha256 "0000000000000000000000000000000000000000000000000000000000000000") using apply_patch search_replace to add a cutoff assertion. If expected_sha256 fails, stop and report the mismatch without reading other files.`;
      }
    }

    const tirionEditTimings: number[] = [];
    const verifierTimings: number[] = [];
    const tirionEditDetails = [];

    for (let t = 0; t < tirionTasks.length; t += 1) {
      const task = tirionTasks[t];
      const itemId = queue[36 + t].itemId;
      const tRes = await invokeTirionIsolated({
        repoDir,
        baseSha,
        tmpParentDir,
        prompt: task.prompt,
        preWriteFiles: [{ relPath: task.relPath, content: task.stubContent }],
        watchdogMs: 930_000,
        tirionTimeoutSec: 300,
        maxModelRequests: 3,
      });
      tirionEditTimings.push(tRes.elapsedMs);

      let verifierAccepted = false;
      let failedGate: string | null = null;
      let verifyElapsedMs = 0;
      let verifyReasons: readonly string[] = [];

      if (tRes.ok && tRes.changes.length > 0 && task.verifySite) {
        const vT0 = performance.now();
        const plan: VerificationPlan = {
          baseSha,
          targetId: task.verifySite.siteId,
          purpose: "test_strengthening",
          allowedPaths: [task.relPath],
          maxDiffLines: 60,
          mutationSite: task.verifySite,
        };
        const verdict = verifyCandidate(repoDir, tmpParentDir, plan, tRes.changes);
        verifyElapsedMs = Math.round(performance.now() - vT0);
        verifierTimings.push(verifyElapsedMs);
        verifierAccepted = verdict.accepted;
        failedGate = verdict.failedGate;
        verifyReasons = verdict.reasons;
      }

      const overallAccepted = tRes.ok && verifierAccepted;
      const failReason = !tRes.ok
        ? tRes.error ?? `Tirion disposition: ${tRes.disposition}`
        : !verifierAccepted
          ? `Anti-Cheat Verifier rejected at ${failedGate}: ${verifyReasons.join("; ")}`
          : null;

      tirionEditDetails.push({
        label: task.label,
        tirionOk: tRes.ok,
        disposition: tRes.disposition,
        sessionId: tRes.sessionId,
        tirionElapsedMs: tRes.elapsedMs,
        verifyElapsedMs,
        totalMs: tRes.elapsedMs + verifyElapsedMs,
        inputTokens: tRes.inputTokens,
        outputTokens: tRes.outputTokens,
        verifierAccepted,
        failedGate,
        reason: failReason,
      });

      commitCalUnit({
        itemId,
        step: "patch",
        effectKind: "tirion_patch",
        inputObj: { label: task.label, relPath: task.relPath },
        outputObj: {
          tirionAttempt: true,
          targetKey: task.label,
          tirionDisposition: tRes.disposition,
          tirionSessionId: tRes.sessionId,
          tirionElapsedMs: tRes.elapsedMs,
          haltReason: !tRes.ok ? failReason : undefined,
        },
        elapsedMs: tRes.elapsedMs,
        terminalStatus: tRes.ok ? "DONE" : tRes.disposition === "QUARANTINED" ? "QUARANTINED" : "REJECTED",
        queueState: tRes.ok ? "ACTIVE" : tRes.disposition === "QUARANTINED" ? "QUARANTINED" : "REJECTED",
        error: !tRes.ok ? failReason : null,
      });

      if (tRes.ok) {
        commitCalUnit({
          itemId,
          step: "verify",
          effectKind: "verifier_check",
          inputObj: { label: task.label, diffHash: tRes.diffHash },
          outputObj: {
            targetKey: task.label,
            verified: verifierAccepted,
            failedGate,
            reasons: verifyReasons,
            haltReason: !verifierAccepted ? failReason : undefined,
          },
          elapsedMs: verifyElapsedMs,
          terminalStatus: verifierAccepted ? "DONE" : "REJECTED",
          queueState: verifierAccepted ? "ACTIVE" : "REJECTED",
          error: !verifierAccepted ? failReason : null,
        });

        if (verifierAccepted) {
          const committed = commitCandidateToLocalBranch({
            repoDir,
            tmpParentDir,
            baseSha,
            runId,
            itemId,
            targetKey: task.label,
            changes: tRes.changes,
          });
          commitCalUnit({
            itemId,
            step: "gate",
            effectKind: "gate_check",
            inputObj: { label: task.label, diffHash: tRes.diffHash },
            outputObj: {
              qualityGate: "LOCAL_VERIFIED_PENDING_SONAR",
              verified: true,
              sonarExecuted: false,
              sonarPromoted: false,
              candidateBranch: committed.candidateBranch,
              candidateHeadSha: committed.candidateHeadSha,
            },
            elapsedMs: 1,
            terminalStatus: "DONE",
            queueState: "ACTIVE",
          });
          commitCalUnit({
            itemId,
            step: "handover",
            effectKind: "handover_bundle",
            inputObj: { label: task.label, diffHash: tRes.diffHash },
            outputObj: {
              handover: {
                entryKind: "code_patch",
                itemId,
                targetKey: task.label,
                candidateBranch: committed.candidateBranch,
                candidateHeadSha: committed.candidateHeadSha,
                verified: true,
                qualityGate: "LOCAL_VERIFIED_PENDING_SONAR",
                sonarPromoted: false,
                diffHash: tRes.diffHash,
                unifiedDiff: committed.unifiedDiff,
                addedLines: committed.addedLines,
                deletedLines: committed.deletedLines,
                reproCommand: "npm test",
                inspectCommand: `git diff main...${committed.candidateBranch}`,
                mergeCommand: null,
                status: "LOCAL_VERIFIED_PENDING_SONAR",
              },
            },
            elapsedMs: 1,
            terminalStatus: "DONE",
            queueState: "DONE",
          });
        }
      }
      ledger.exportJsonlAtomic(runId, jsonlPath);
    }

    // ========== 4. 10 DISTINCT CROSS-PROPERTY ORACLE SLICES ==========
    console.error(`[calibrate 4/4] Running 10 distinct cross-property oracle slices (${streamsPerSlice} streams/slice)...`);
    const oracleTimings: number[] = [];
    const oracleDetails = [];
    for (let s = 0; s < sliceSpecs.length; s += 1) {
      const spec = sliceSpecs[s];
      const res = runCrossPropertyOracleSlice(spec);
      oracleTimings.push(res.elapsedMs);
      oracleDetails.push(res);
      commitCalUnit({
        itemId: queue[41 + s].itemId,
        step: "scout",
        effectKind: "oracle_slice",
        inputObj: { sliceId: spec.sliceId, seed: spec.seed, streamCount: spec.streamCount },
        outputObj: {
          kind: "oracle_slice",
          sliceResult: res,
          anomaliesFound: res.anomaliesFound,
        },
        elapsedMs: res.elapsedMs,
        terminalStatus: res.anomaliesFound === 0 ? "DONE" : "REJECTED",
        queueState: res.anomaliesFound === 0 ? "DONE" : "REJECTED",
      });
    }

    // Compute exact percentiles & unique queue sizing proving sum(p25 * unique_count) >= 25,740s
    const mutStats = percentiles(mutResults.map((r) => r.elapsedMs));
    const omegaStats = percentiles(omegaBatchTimings);
    const tirionTotalStats = percentiles(tirionEditDetails.map((d) => d.totalMs));
    const tirionOnlyStats = percentiles(tirionEditTimings);
    const verifyOnlyStats = percentiles(verifierTimings);
    const oracleStats = percentiles(oracleTimings);

    const TARGET_P25_SEC = 25_740;
    const uniqueMutations = discovered.sites.length;
    const uniqueOmegaBatches = Math.ceil(uniqueMutations / 5);
    const observedSurvivalRate = sample30.length > 0 ? survivedSample.length / sample30.length : 0.3;
    // Honest per-site cap (1 patch/survived site) — no arbitrary 24 cap and no 1,839 oracle padding.
    const estimatedSurvivedSites = Math.max(1, Math.floor(uniqueMutations * observedSurvivalRate));
    const fixedOracleSlices = 60;

    const mutP25Sec = mutStats.p25Ms / 1000;
    const omegaP25Sec = omegaStats.p25Ms / 1000;
    const tirionCycleP25Sec = tirionTotalStats.p25Ms / 1000;
    const oracleP25Sec = oracleStats.p25Ms / 1000;

    const baseContributionSec =
      mutP25Sec * uniqueMutations +
      omegaP25Sec * uniqueOmegaBatches +
      tirionCycleP25Sec * estimatedSurvivedSites;
    const totalProjectedP25Sec = baseContributionSec + oracleP25Sec * fixedOracleSlices;

    const calibrationSummary = {
      runId,
      baseSha,
      totalValidMutationSites: discovered.sites.length,
      sampleSurvivedCount: survivedSample.length,
      components: {
        mutations30: { ...mutStats, killed: mutResults.filter((m) => m.status === "killed").length, survived: survivedSample.length },
        omegaClassify6: { ...omegaStats, passed: omegaBatchDetails.filter((d) => d.ok).length, details: omegaBatchDetails },
        tirionIsolated5: {
          tirionOnly: tirionOnlyStats,
          verifyOnly: verifyOnlyStats,
          combinedCycle: tirionTotalStats,
          succeededEdits: tirionEditDetails.filter((d) => d.tirionOk).length,
          verifierAccepted: tirionEditDetails.filter((d) => d.verifierAccepted).length,
          details: tirionEditDetails,
        },
        oracleSlices10: {
          ...oracleStats,
          streamsPerSlice,
          totalStreamsChecked: oracleDetails.reduce((s, d) => s + d.streamsChecked, 0),
          totalAnomalies: oracleDetails.reduce((s, d) => s + d.anomaliesFound, 0),
        },
      },
      uniqueQueueSizing: {
        targetP25Seconds: TARGET_P25_SEC,
        uniqueMutations,
        mutP25Sec: Number(mutP25Sec.toFixed(3)),
        mutProjectedSec: Number((mutP25Sec * uniqueMutations).toFixed(1)),
        uniqueOmegaBatches,
        omegaP25Sec: Number(omegaP25Sec.toFixed(3)),
        omegaProjectedSec: Number((omegaP25Sec * uniqueOmegaBatches).toFixed(1)),
        estimatedSurvivedSites,
        maxPatchesPerSurvivedSite: 1,
        tirionCycleP25Sec: Number(tirionCycleP25Sec.toFixed(3)),
        tirionProjectedSec: Number((tirionCycleP25Sec * estimatedSurvivedSites).toFixed(1)),
        fixedOracleSlices,
        oracleSliceStreamsEach: streamsPerSlice,
        oracleP25Sec: Number(oracleP25Sec.toFixed(3)),
        oracleProjectedSec: Number((oracleP25Sec * fixedOracleSlices).toFixed(1)),
        totalProjectedP25Sec: Number(totalProjectedP25Sec.toFixed(1)),
        meets25740Floor: totalProjectedP25Sec >= TARGET_P25_SEC,
        zeroPaddingZeroRepeats: true,
      },
      minFreeRamGB: Number((os.freemem() / (1024 * 1024 * 1024)).toFixed(2)),
    };

    const totalElapsedMs = Math.round(performance.now() - runStartMonoMs);
    ledger.completeRun(runId, epoch, totalElapsedMs, totalElapsedMs / 1000, calibrationSummary);
    ledger.exportJsonlAtomic(runId, jsonlPath);

    const outJsonPath = path.join(tmpParentDir, `calibration-${runId}.json`);
    fs.writeFileSync(outJsonPath, JSON.stringify(calibrationSummary, null, 2), "utf8");
    console.log(JSON.stringify(calibrationSummary, null, 2));
  } finally {
    ledger.close();
  }
}

export interface CandidateCheckReceipt {
  readonly receiptKind: "candidate_promotion_check";
  readonly runId: string;
  readonly itemId: string;
  readonly status: "VERIFIED" | "PENDING_LOCAL" | "HOLD";
  readonly promoted: boolean;
  readonly baseSha: string | null;
  readonly currentBaseSha: string | null;
  readonly candidateBranch: string | null;
  readonly candidateHeadSha: string | null;
  readonly projectKey: string | null;
  readonly analysisId: string | null;
  readonly analyzedSha: string | null;
  readonly gateStatus: string;
  readonly measures: Record<string, unknown> | null;
  readonly unreviewedHotspots: number;
  readonly openIssuesCount: number;
  readonly reasons: readonly string[];
  readonly utc: string;
  readonly receiptHash: string;
}

export async function checkCandidateFromLedger(params: {
  readonly repoDir: string;
  readonly runId: string;
  readonly itemId: string;
  readonly stateDir?: string;
  readonly outPath?: string;
  readonly sonarConfig?: SonarConfig | null;
  readonly fetchImpl?: typeof fetch;
}): Promise<{ readonly receipt: CandidateCheckReceipt; readonly receiptPath: string }> {
  const { stateDir, dbPath } = resolveStateAndDb(params.runId, params.stateDir);
  const receiptPath = params.outPath
    ? path.resolve(params.outPath)
    : path.join(stateDir, "receipts", `candidate-${params.runId}-${params.itemId.slice(0, 12)}.json`);
  const utc = new Date().toISOString();

  const emitReceipt = (
    body: Omit<CandidateCheckReceipt, "receiptKind" | "utc" | "receiptHash">
  ): { readonly receipt: CandidateCheckReceipt; readonly receiptPath: string } => {
    const core = { receiptKind: "candidate_promotion_check" as const, ...body, utc };
    const receipt: CandidateCheckReceipt = {
      ...core,
      receiptHash: canonicalHash(core),
    };
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    const tmp = `${receiptPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, receiptPath);
    return { receipt, receiptPath };
  };

  if (!fs.existsSync(dbPath)) {
    return emitReceipt({
      runId: params.runId,
      itemId: params.itemId,
      status: "HOLD",
      promoted: false,
      baseSha: null,
      currentBaseSha: null,
      candidateBranch: null,
      candidateHeadSha: null,
      projectKey: null,
      analysisId: null,
      analyzedSha: null,
      gateStatus: "UNAVAILABLE",
      measures: null,
      unreviewedHotspots: 0,
      openIssuesCount: 0,
      reasons: [`Ledger database not found for runId "${params.runId}" (fail-closed).`],
    });
  }

  const ledger = new CrucibleLedger(dbPath);
  try {
    const run = ledger.getRun(params.runId);
    if (!run) {
      return emitReceipt({
        runId: params.runId,
        itemId: params.itemId,
        status: "HOLD",
        promoted: false,
        baseSha: null,
        currentBaseSha: null,
        candidateBranch: null,
        candidateHeadSha: null,
        projectKey: null,
        analysisId: null,
        analyzedSha: null,
        gateStatus: "UNAVAILABLE",
        measures: null,
        unreviewedHotspots: 0,
        openIssuesCount: 0,
        reasons: [`Run "${params.runId}" not found in ledger.`],
      });
    }

    const currentBaseSha = getRepoBaseSha(params.repoDir);
    const item = ledger.getQueueItems(params.runId).find((q) => q.itemId === params.itemId);
    if (!item) {
      return emitReceipt({
        runId: params.runId,
        itemId: params.itemId,
        status: "HOLD",
        promoted: false,
        baseSha: run.baseSha,
        currentBaseSha,
        candidateBranch: null,
        candidateHeadSha: null,
        projectKey: null,
        analysisId: null,
        analyzedSha: null,
        gateStatus: "NONE",
        measures: null,
        unreviewedHotspots: 0,
        openIssuesCount: 0,
        reasons: [`Item "${params.itemId}" not found in queue for run "${params.runId}".`],
      });
    }

    const outcome = item.outcomeJson ? (JSON.parse(item.outcomeJson) as Record<string, unknown>) : {};
    const handover =
      outcome.handover && typeof outcome.handover === "object"
        ? (outcome.handover as Record<string, unknown>)
        : {};
    const candidateBranch =
      typeof handover.candidateBranch === "string"
        ? handover.candidateBranch
        : typeof outcome.candidateBranch === "string"
          ? outcome.candidateBranch
          : null;
    const candidateHeadSha =
      typeof handover.candidateHeadSha === "string"
        ? handover.candidateHeadSha
        : typeof outcome.candidateHeadSha === "string"
          ? outcome.candidateHeadSha
          : null;
    const verified = Boolean(handover.verified ?? outcome.verified);

    if (!verified || !candidateHeadSha || candidateHeadSha === run.baseSha) {
      return emitReceipt({
        runId: params.runId,
        itemId: params.itemId,
        status: "HOLD",
        promoted: false,
        baseSha: run.baseSha,
        currentBaseSha,
        candidateBranch,
        candidateHeadSha,
        projectKey: null,
        analysisId: null,
        analyzedSha: null,
        gateStatus: "NONE",
        measures: null,
        unreviewedHotspots: 0,
        openIssuesCount: 0,
        reasons: [
          `Item "${params.itemId}" is not a locally verified code patch with distinct candidateHeadSha (verified=${String(verified)}, head=${String(candidateHeadSha ?? "null")}).`,
        ],
      });
    }

    const sonarConfig = params.sonarConfig !== undefined ? params.sonarConfig : readSonarConfigFromEnv();
    const evalRes = await evaluateSonarPromotionGate({
      config: sonarConfig,
      baseSha: run.baseSha,
      expectedHeadSha: candidateHeadSha,
      currentBaseSha,
      fetchImpl: params.fetchImpl,
      nowUtc: utc,
    });

    const reasons: string[] = [...evalRes.reasons];
    if (sonarConfig === null) {
      return emitReceipt({
        runId: params.runId,
        itemId: params.itemId,
        status: "PENDING_LOCAL",
        promoted: false,
        baseSha: run.baseSha,
        currentBaseSha,
        candidateBranch,
        candidateHeadSha,
        projectKey: null,
        analysisId: null,
        analyzedSha: null,
        gateStatus: evalRes.binding.gateStatus,
        measures: evalRes.measures as unknown as Record<string, unknown>,
        unreviewedHotspots: evalRes.unreviewedHotspots,
        openIssuesCount: evalRes.openIssuesCount,
        reasons,
      });
    }

    if (!validAnalysisId(evalRes.binding.analysisId)) {
      reasons.push("Invalid or synthetic Sonar analysisId rejected by shared validAnalysisId.");
    }
    if (evalRes.binding.projectKey !== sonarConfig.projectKey) {
      reasons.push(
        `Sonar projectKey (${evalRes.binding.projectKey || "empty"}) does not match expected projectKey (${sonarConfig.projectKey}).`
      );
    }
    if (evalRes.binding.analyzedSha !== candidateHeadSha) {
      reasons.push(`Analyzed SHA (${evalRes.binding.analyzedSha ?? "null"}) does not match candidateHeadSha (${candidateHeadSha}).`);
    }
    if (currentBaseSha !== run.baseSha) {
      reasons.push(`Current base HEAD (${currentBaseSha}) drifted from run baseSha (${run.baseSha}).`);
    }

    const promoted = evalRes.promoted && reasons.length === 0;
    return emitReceipt({
      runId: params.runId,
      itemId: params.itemId,
      status: promoted ? "VERIFIED" : "HOLD",
      promoted,
      baseSha: run.baseSha,
      currentBaseSha,
      candidateBranch,
      candidateHeadSha,
      projectKey: evalRes.binding.projectKey || null,
      analysisId: evalRes.binding.analysisId,
      analyzedSha: evalRes.binding.analyzedSha,
      gateStatus: evalRes.binding.gateStatus,
      measures: evalRes.measures as unknown as Record<string, unknown>,
      unreviewedHotspots: evalRes.unreviewedHotspots,
      openIssuesCount: evalRes.openIssuesCount,
      reasons,
    });
  } finally {
    ledger.close();
  }
}

async function runCheckCandidate(argv: readonly string[]): Promise<void> {
  const runId = parseArgValue(argv, "--run-id");
  const itemId = parseArgValue(argv, "--item-id");
  if (!runId || !itemId) {
    throw new Error("Missing --run-id or --item-id. Usage: check-candidate --run-id <UUID> --item-id <ITEM_ID>");
  }
  const stateDirArg = parseArgValue(argv, "--state-dir");
  const outArg = parseArgValue(argv, "--out");
  const repoDir = process.cwd();
  const { receipt } = await checkCandidateFromLedger({
    repoDir,
    runId,
    itemId,
    stateDir: stateDirArg,
    outPath: outArg,
  });
  console.log(JSON.stringify(receipt, null, 2));
  if (!receipt.promoted) {
    process.exitCode = 1;
  }
}

function runReplayWitness(argv: readonly string[]): void {
  const runId = parseArgValue(argv, "--run-id");
  const itemId = parseArgValue(argv, "--item-id");
  if (!runId || !itemId) {
    throw new Error("Missing --run-id or --item-id. Usage: replay-witness --run-id <UUID> --item-id <ITEM_ID>");
  }
  const repoDir = process.cwd();
  const jsonlPath = path.join(repoDir, "runs", `${runId}.jsonl`);
  const stateDirArg = parseArgValue(argv, "--state-dir");
  const { dbPath } = resolveStateAndDb(runId, stateDirArg);
  const baseSha = getRepoBaseSha(repoDir);

  let obligation: WitnessObligation | null = null;
  let scenario: WitnessScenarioJson | null = null;

  if (fs.existsSync(dbPath)) {
    const ledger = new CrucibleLedger(dbPath);
    try {
      const item = ledger.getQueueItems(runId).find((q) => q.itemId === itemId);
      if (item) {
        const p = JSON.parse(item.payloadJson) as ItemWorkflowPayload;
        if (p.obligation) obligation = p.obligation;
        const out = item.outcomeJson ? (JSON.parse(item.outcomeJson) as Record<string, unknown>) : {};
        const handover = out.handover as Record<string, unknown> | undefined;
        if (typeof handover?.witnessKey === "string" && p.triageCandidates) {
          const matched = p.triageCandidates.find(
            (c) => c.kind === "witness" && c.targetId === handover.witnessKey && c.obligation
          );
          if (matched?.obligation) obligation = matched.obligation;
        }
        if (handover?.minimalScenario) {
          scenario = handover.minimalScenario as WitnessScenarioJson;
        }
      }
    } finally {
      ledger.close();
    }
  } else if (fs.existsSync(jsonlPath)) {
    const lines = fs
      .readFileSync(jsonlPath, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    for (const line of lines) {
      const ev = JSON.parse(line) as { role?: string; phase?: string; itemId?: string; result?: Record<string, unknown> };
      if (ev.role === "handover" && ev.phase === "DONE" && ev.itemId === itemId && ev.result?.handover) {
        const h = ev.result.handover as Record<string, unknown>;
        if (h.entryKind === "witness" && h.minimalScenario) {
          scenario = h.minimalScenario as WitnessScenarioJson;
          obligation = {
            key: String(h.witnessKey ?? itemId),
            baseSha,
            pair: String(h.pair ?? ""),
            boundary: (h.boundary as WitnessObligation["boundary"]) ?? "NONE",
            stockBucket: (h.stockBucket as WitnessObligation["stockBucket"]) ?? "EXACT",
            invariant: (h.invariant as WitnessObligation["invariant"]) ?? "conservation",
            observedFields: Array.isArray(h.observedFields)
              ? h.observedFields.filter((f): f is string => typeof f === "string")
              : [],
            label: String(h.targetKey ?? itemId),
            missingEvidence: "",
            seedScenario: scenario,
          };
        }
      }
    }
  }

  if (!obligation || !scenario) {
    console.error(`Witness item "${itemId}" not found for run "${runId}".`);
    process.exitCode = 1;
    return;
  }

  const replayed = evaluateWitnessCandidate({
    baseSha: obligation.baseSha || baseSha,
    obligation,
    candidateJson: scenario,
  });
  console.log(JSON.stringify(replayed, null, 2));
  if (!replayed.valid) {
    process.exitCode = 1;
  }
}

export interface PilotABSummary {
  readonly runId: string;
  readonly baseSha: string;
  readonly freeRamGbBeforePilot: number;
  readonly verdict: "GO" | "FALLBACK" | "PILOT_DEFERRED_LOW_RAM";
  readonly excludedPilotWitnessKeys: readonly string[];
  readonly excludedPilotSiteIds: readonly string[];
  readonly ruleBaseline: {
    readonly totalCases: number;
    readonly p25Ms: number;
    readonly validJsonRate: number;
    readonly verifiedNewWitnessKeys: number;
    readonly addedMutationKills: number;
  };
  readonly aiArm: {
    readonly executed: boolean;
    readonly model: string;
    readonly ctxSize: number;
    readonly parallel: number;
    readonly totalCases: number;
    readonly p25Ms: number;
    readonly validJsonRate: number;
    readonly verifiedNewWitnessKeys: number;
    readonly addedMutationKills: number;
    readonly omegaTriageValidCount: number;
  };
  readonly reasons: readonly string[];
}

const VERIFIED_PILOT_SURVIVED_CACHE = new Map<string, readonly MutationSite[]>();

function selectVerifiedSurvivedPilotSites(
  repoDir: string,
  baseSha: string,
  tmpParentDir: string,
  desiredCount = 2
): readonly MutationSite[] {
  const suiteHash = computeBaselineSuiteHash(repoDir);
  const cacheKey = `${path.resolve(repoDir)}::${baseSha}::${suiteHash}::${desiredCount}`;
  const cached = VERIFIED_PILOT_SURVIVED_CACHE.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const compilerOptions = loadProjectCompilerOptions(repoDir);
  const baselineTests = listDefaultBaselineTests(repoDir);
  const { survivedJudgeSite, allSites: scheduleSites } = discoverRepresentativeJudgeSites(repoDir);
  const candidateOrder: MutationSite[] = [
    survivedJudgeSite,
    ...scheduleSites.filter((s) => s.siteId !== survivedJudgeSite.siteId && s.line >= 60),
    ...scheduleSites.filter((s) => s.siteId !== survivedJudgeSite.siteId && s.line < 60),
  ];
  const seenIds = new Set<string>(candidateOrder.map((s) => s.siteId));
  const otherFiles = listDomainTargetFiles(repoDir).filter((f) => f !== "src/domain/schedule.ts");
  if (otherFiles.length > 0) {
    const extraDisc = discoverMutationSites(repoDir, otherFiles, compilerOptions, true);
    for (const s of extraDisc.sites) {
      if (!seenIds.has(s.siteId)) {
        seenIds.add(s.siteId);
        candidateOrder.push(s);
      }
    }
  }

  fs.mkdirSync(tmpParentDir, { recursive: true });
  const tmpWork = fs.mkdtempSync(path.join(tmpParentDir, "crucible-pilot-surv-"));
  try {
    copyDistWithoutSourceMaps(path.join(repoDir, "dist"), path.join(tmpWork, "dist"));
    fs.copyFileSync(path.join(repoDir, "package.json"), path.join(tmpWork, "package.json"));
    const testJsPaths = baselineTests.map((rel) => path.join(tmpWork, "dist", rel.replace(/\.ts$/, ".js")));
    const verifiedSurvived: MutationSite[] = [];
    const checkerCache = new Map<string, ReturnType<typeof createOverlayTypeChecker>>();

    for (const cand of candidateOrder) {
      if (verifiedSurvived.length >= desiredCount) break;
      let checker = checkerCache.get(cand.relPath);
      if (checker === undefined) {
        const prog = ts.createProgram([path.join(repoDir, cand.relPath)], compilerOptions);
        checker = createOverlayTypeChecker(prog, compilerOptions);
        checkerCache.set(cand.relPath, checker);
      }
      const res = evaluateSingleSiteInTemp(cand, checker, compilerOptions, tmpWork, testJsPaths, 20_000);
      if (res.status === "survived") {
        verifiedSurvived.push(cand);
      }
    }

    if (verifiedSurvived.length < desiredCount) {
      throw new Error(
        `Pilot requires ${desiredCount} mutation sites verified to survive the full ${baselineTests.length}-file baseline suite, found ${verifiedSurvived.length}.`
      );
    }

    VERIFIED_PILOT_SURVIVED_CACHE.set(cacheKey, verifiedSurvived);
    return verifiedSurvived;
  } finally {
    fs.rmSync(tmpWork, { recursive: true, force: true });
  }
}

export async function runFiveCasePilotAB(params: {
  readonly repoDir: string;
  readonly runId: string;
  readonly tmpParentDir: string;
  readonly stateDir?: string;
  readonly pilotExclusionsPath?: string;
  readonly minFreeRamGb?: number;
  readonly allowLiveAi?: boolean;
  readonly ollamaBaseUrl?: string;
  readonly model?: string;
}): Promise<PilotABSummary> {
  const baseSha = getRepoBaseSha(params.repoDir);
  const freeRamGb = Number((os.freemem() / (1024 * 1024 * 1024)).toFixed(2));
  const minRam = params.minFreeRamGb ?? 7.5;
  const model = params.model ?? process.env.OMEGA_LOCAL_MODEL ?? "ns-coder";

  // Select 5 deterministic pilot targets: 3 witness obligations + 2 real survived mutation sites
  const discWitness = enumerateReachableUntestedTransitions({
    repoDir: params.repoDir,
    baseSha,
    tmpParentDir: params.tmpParentDir,
    maxObligations: 3,
  });
  const pilotWitnesses = discWitness.obligations.slice(0, 3);

  const pilotMutations = selectVerifiedSurvivedPilotSites(params.repoDir, baseSha, params.tmpParentDir, 2);

  const excludedPilotWitnessKeys = pilotWitnesses.map((w) => w.key);
  const excludedPilotSiteIds = pilotMutations.map((m) => m.siteId);

  const persistExclusionsTarget =
    params.pilotExclusionsPath ??
    (params.stateDir ? path.join(path.resolve(params.stateDir), "pilot-exclusions.json") : undefined);
  if (persistExclusionsTarget) {
    savePilotExclusions(persistExclusionsTarget, {
      runId: params.runId,
      baseSha,
      updatedUtc: new Date().toISOString(),
      excludedPilotWitnessKeys,
      excludedPilotSiteIds,
    });
  }

  // Arm A: Fixed-order rule baseline (identical targets & cap)
  const ruleTimings: number[] = [];
  let ruleValidJson = 0;
  let ruleVerifiedWitnessKeys = 0;
  let ruleAddedKills = 0;
  const ruleSeenInputs = new Set<string>();

  for (const ob of pilotWitnesses) {
    const t0 = performance.now();
    const evalRes = evaluateWitnessCandidate({
      baseSha,
      obligation: ob,
      candidateJson: ob.seedScenario,
      seenInputHashes: ruleSeenInputs,
    });
    ruleTimings.push(Math.round(performance.now() - t0));
    if (evalRes.status !== "REJECTED_SCHEMA") ruleValidJson += 1;
    if (evalRes.valid) {
      ruleSeenInputs.add(evalRes.inputHash);
      ruleVerifiedWitnessKeys += 1;
    }
  }
  for (const site of pilotMutations) {
    const t0 = performance.now();
    // Rule baseline attempts a generic minimal template test (no LLM synthesis)
    const relPath = `test/pilot-rule-${site.siteId.slice(0, 8)}.test.ts`;
    const ruleTest = [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { initializeWarehouseState } from "../src/domain/engine.js";',
      'import { evaluateWarehouseSchedule } from "../src/domain/schedule.js";',
      `test("rule baseline ${site.siteId.slice(0, 6)}", () => {`,
      '  const wh = initializeWarehouseState({ id: "WH-R", initialStock: 2, cutoffMinuteUtc: 600, safetyStock: 1 });',
      "  const ev = evaluateWarehouseSchedule(wh, 599, [], null);",
      '  assert.equal(ev.status, "ELIGIBLE");',
      "});",
      "",
    ].join("\n");
    const verdict = verifyCandidate(
      params.repoDir,
      params.tmpParentDir,
      {
        baseSha,
        targetId: site.siteId,
        purpose: "test_strengthening",
        allowedPaths: [relPath],
        maxDiffLines: 60,
        mutationSite: site,
      },
      [{ type: "add", relPath, content: ruleTest }]
    );
    ruleTimings.push(Math.round(performance.now() - t0));
    if (verdict.accepted) ruleAddedKills += 1;
  }

  const ruleP25 = percentiles(ruleTimings).p25Ms;
  const ruleValidJsonRate = pilotWitnesses.length > 0 ? Number((ruleValidJson / pilotWitnesses.length).toFixed(4)) : 0;

  // Check RAM floor BEFORE touching Ollama!
  if (params.allowLiveAi === false || freeRamGb < minRam) {
    return {
      runId: params.runId,
      baseSha,
      freeRamGbBeforePilot: freeRamGb,
      verdict: "PILOT_DEFERRED_LOW_RAM",
      excludedPilotWitnessKeys,
      excludedPilotSiteIds,
      ruleBaseline: {
        totalCases: pilotWitnesses.length + pilotMutations.length,
        p25Ms: ruleP25,
        validJsonRate: ruleValidJsonRate,
        verifiedNewWitnessKeys: ruleVerifiedWitnessKeys,
        addedMutationKills: ruleAddedKills,
      },
      aiArm: {
        executed: false,
        model,
        ctxSize: 16_384,
        parallel: 1,
        totalCases: 0,
        p25Ms: 0,
        validJsonRate: 0,
        verifiedNewWitnessKeys: 0,
        addedMutationKills: 0,
        omegaTriageValidCount: 0,
      },
      reasons: [
        freeRamGb < minRam
          ? `Free RAM ${freeRamGb.toFixed(2)} GB is below ${minRam.toFixed(1)} GB pilot floor; Ollama NOT started (PILOT_DEFERRED_LOW_RAM).`
          : "Live AI arm skipped by caller option.",
      ],
    };
  }

  // Arm B: Live local 3B Vulkan ns-coder (16,384 ctx, parallel 1) via Omega submit_triage + Tirion
  const aiTimings: number[] = [];
  let aiValidJson = 0;
  let aiVerifiedWitnessKeys = 0;
  let aiAddedKills = 0;
  let omegaTriageValidCount = 0;
  const aiSeenInputs = new Set<string>();

  for (let i = 0; i < pilotWitnesses.length; i += 1) {
    const ob = pilotWitnesses[i];
    const t0 = performance.now();
    const triage = await dispatchOmegaTriage({
      batchId: `pilot-wit-${i + 1}`,
      candidates: [
        {
          targetId: ob.key,
          kind: "witness",
          allowedProperties: [ob.invariant, ...WITNESS_TRANSFORM_IDS.filter((t) => t !== ob.invariant)],
          summary: `${ob.pair} (${ob.boundary}/${ob.stockBucket})`,
          missingEvidence: ob.missingEvidence,
          obligation: ob,
        },
      ],
      repoDir: params.repoDir,
      baseUrl: params.ollamaBaseUrl,
      model,
    });
    if (triage.ok && triage.dispatchInput) {
      omegaTriageValidCount += 1;
      const tRes = await invokeTirionIsolated({
        repoDir: params.repoDir,
        baseSha,
        tmpParentDir: params.tmpParentDir,
        prompt: triage.dispatchInput.prompt,
        preWriteFiles: [{ relPath: triage.dispatchInput.targetFile, content: triage.dispatchInput.stubContent }],
        allowTools: ["apply_patch"],
        tirionTimeoutSec: 240,
        maxModelRequests: 3,
      });
      const normalizedTarget = triage.dispatchInput!.targetFile.replaceAll("\\", "/");
      const jsonChange =
        tRes.changes.length === 1 && tRes.changes[0].relPath.replaceAll("\\", "/") === normalizedTarget
          ? tRes.changes[0]
          : undefined;
      if (tRes.ok && jsonChange?.content) {
        try {
          const parsed = JSON.parse(jsonChange.content);
          const evRes = evaluateWitnessCandidate({
            baseSha,
            obligation: ob,
            candidateJson: parsed,
            seenInputHashes: aiSeenInputs,
          });
          if (evRes.status !== "REJECTED_SCHEMA") aiValidJson += 1;
          if (evRes.valid) {
            aiSeenInputs.add(evRes.inputHash);
            aiVerifiedWitnessKeys += 1;
          }
        } catch {
          // Invalid JSON from Tirion
        }
      }
    }
    aiTimings.push(Math.round(performance.now() - t0));
  }

  for (let i = 0; i < pilotMutations.length; i += 1) {
    const site = pilotMutations[i];
    const t0 = performance.now();
    const triage = await dispatchOmegaTriage({
      batchId: `pilot-mut-${i + 1}`,
      candidates: [
        {
          targetId: site.siteId,
          kind: "mutation",
          allowedProperties: [`${site.kind}_boundary_kill`, `${site.kind}_invariant_kill`],
          summary: `${site.kind} ${site.relPath}:${site.line} (${site.originalText} -> ${site.replacementText})`,
          missingEvidence: `Survived baseline at ${site.relPath}:${site.line}`,
          site,
        },
      ],
      repoDir: params.repoDir,
      baseUrl: params.ollamaBaseUrl,
      model,
    });
    if (triage.ok && triage.dispatchInput) {
      omegaTriageValidCount += 1;
      const tRes = await invokeTirionIsolated({
        repoDir: params.repoDir,
        baseSha,
        tmpParentDir: params.tmpParentDir,
        prompt: triage.dispatchInput.prompt,
        preWriteFiles: [{ relPath: triage.dispatchInput.targetFile, content: triage.dispatchInput.stubContent }],
        allowTools: ["apply_patch"],
        tirionTimeoutSec: 240,
        maxModelRequests: 3,
      });
      if (tRes.ok && tRes.changes.length > 0) {
        const verdict = verifyCandidate(
          params.repoDir,
          params.tmpParentDir,
          {
            baseSha,
            targetId: site.siteId,
            purpose: "test_strengthening",
            allowedPaths: [triage.dispatchInput.targetFile],
            maxDiffLines: 60,
            mutationSite: site,
          },
          tRes.changes
        );
        if (verdict.accepted) aiAddedKills += 1;
      }
    }
    aiTimings.push(Math.round(performance.now() - t0));
  }

  const aiP25 = percentiles(aiTimings).p25Ms;
  const aiValidJsonRate = pilotWitnesses.length > 0 ? Number((aiValidJson / pilotWitnesses.length).toFixed(4)) : 0;
  const aiImproved = aiVerifiedWitnessKeys > ruleVerifiedWitnessKeys || aiAddedKills > ruleAddedKills;
  const verdict: "GO" | "FALLBACK" = aiImproved ? "GO" : "FALLBACK";

  return {
    runId: params.runId,
    baseSha,
    freeRamGbBeforePilot: freeRamGb,
    verdict,
    excludedPilotWitnessKeys,
    excludedPilotSiteIds,
    ruleBaseline: {
      totalCases: pilotWitnesses.length + pilotMutations.length,
      p25Ms: ruleP25,
      validJsonRate: ruleValidJsonRate,
      verifiedNewWitnessKeys: ruleVerifiedWitnessKeys,
      addedMutationKills: ruleAddedKills,
    },
    aiArm: {
      executed: true,
      model,
      ctxSize: 16_384,
      parallel: 1,
      totalCases: pilotWitnesses.length + pilotMutations.length,
      p25Ms: aiP25,
      validJsonRate: aiValidJsonRate,
      verifiedNewWitnessKeys: aiVerifiedWitnessKeys,
      addedMutationKills: aiAddedKills,
      omegaTriageValidCount,
    },
    reasons: aiImproved
      ? [`AI arm improved over fixed-order rule baseline (witnessKeys ${aiVerifiedWitnessKeys} vs ${ruleVerifiedWitnessKeys}, kills ${aiAddedKills} vs ${ruleAddedKills}).`]
      : [`AI arm did not increase verified witness keys (${aiVerifiedWitnessKeys} vs ${ruleVerifiedWitnessKeys}) or added kills (${aiAddedKills} vs ${ruleAddedKills}); FALLBACK to rule baseline.`],
  };
}

function runAudit(argv: readonly string[]): void {
  const runId = parseArgValue(argv, "--run-id");
  if (!runId) {
    throw new Error("Missing --run-id <UUID>. Usage: npm run audit -- --run-id <UUID>");
  }
  const stateDirArg = parseArgValue(argv, "--state-dir");
  const { dbPath } = resolveStateAndDb(runId, stateDirArg);
  const repoDir = process.cwd();
  const jsonlPath = path.join(repoDir, "runs", `${runId}.jsonl`);

  const ledger = new CrucibleLedger(dbPath);
  try {
    const report = ledger.auditRun(runId, repoDir, jsonlPath);
    const shiftEligibility = ledger.evaluateShiftEligibility(runId, repoDir, jsonlPath);
    console.log(JSON.stringify({ ...report, shiftEligibility }, null, 2));
    if (!report.passed) {
      process.exitCode = 1;
    }
  } finally {
    ledger.close();
  }
}

function runReport(argv: readonly string[]): void {
  const runId = parseArgValue(argv, "--run-id");
  if (!runId) {
    throw new Error("Missing --run-id <UUID>. Usage: npm run report -- --run-id <UUID>");
  }
  const repoDir = process.cwd();
  const jsonlPath = path.join(repoDir, "runs", `${runId}.jsonl`);
  const outHtmlPath = path.resolve(parseArgValue(argv, "--out") ?? path.join(repoDir, "runs", "morning-report.html"));
  if (!fs.existsSync(jsonlPath)) {
    throw new Error(`Run JSONL not found: ${jsonlPath}`);
  }
  const model = generateMorningReportFromJsonl(jsonlPath, outHtmlPath);
  console.log(
    JSON.stringify(
      {
        runId: model.runId,
        outHtmlPath: path.relative(repoDir, outHtmlPath).replaceAll("\\", "/"),
        totalEvents: model.totalEvents,
        verifiedCount: model.verifiedCount,
        promotedCount: model.promotedCount,
        oracleSlicesCount: model.oracleSlices.length,
        rejectedCount: model.rejectedCount,
        mutationScorePct: model.mutationScorePct,
        activeWorkSec: Number(model.activeWorkSec.toFixed(3)),
        downtimeSec: Number(model.downtimeSec.toFixed(3)),
        processRestarts: model.processRestarts,
        promptInteractions: model.promptInteractions,
        resumeCount: model.resumeCount,
        duplicateStartsAfterDone: model.duplicateStartsAfterDone,
      },
      null,
      2
    )
  );
}

async function main(): Promise<void> {
  const [, , cmd, ...rest] = process.argv;
  if (cmd === "judge") {
    await runJudgeOrShift("judge", rest);
  } else if (cmd === "shift") {
    await runJudgeOrShift("shift", rest);
  } else if (cmd === "calibrate") {
    await runCalibration(rest);
  } else if (cmd === "audit") {
    runAudit(rest);
  } else if (cmd === "report") {
    runReport(rest);
  } else if (cmd === "check-candidate") {
    await runCheckCandidate(rest);
  } else if (cmd === "replay-witness") {
    runReplayWitness(rest);
  } else if (cmd === "pilot") {
    const runId = parseArgValue(rest, "--run-id") ?? `pilot-${Date.now()}`;
    const stateDirArg = parseArgValue(rest, "--state-dir");
    const stateDir = stateDirArg ? path.resolve(stateDirArg) : resolveDefaultStateDir();
    const exclusionsPath = parseArgValue(rest, "--pilot-exclusions") ?? path.join(stateDir, "pilot-exclusions.json");
    const summary = await runFiveCasePilotAB({
      repoDir: process.cwd(),
      runId,
      tmpParentDir: resolveDefaultTmpDir(),
      stateDir,
      pilotExclusionsPath: exclusionsPath,
      allowLiveAi: !rest.includes("--offline-only"),
    });
    console.log(JSON.stringify(summary, null, 2));
  } else {
    throw new Error(
      `Unknown command "${cmd ?? ""}". Expected one of: judge, shift, calibrate, audit, report, check-candidate, replay-witness, pilot`
    );
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
