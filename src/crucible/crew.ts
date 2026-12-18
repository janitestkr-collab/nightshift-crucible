import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import ts from "typescript";
import {
  AgentWorkflowRunner,
  ChatCompletionsCompatibleProvider,
  OmegaRuntime,
  ToolRegistry,
  agent,
  createOmega,
  defineWorkflow,
  tool,
  toolStep,
  workflowGraphFingerprint,
  type AgentWorkflowCheckpoint,
  type JsonObject,
} from "@future-agi/omega-core";
import {
  CRUCIBLE_STEPS,
  CrucibleLedger,
  canonicalHash,
  canonicalJson,
  computeIdempotencyKey,
  resolveDefaultTmpDir,
  type CrucibleStep,
  type QueueItemRow,
  type QueueItemState,
} from "./ledger.js";
import { evaluateSonarPromotionGate, readSonarConfigFromEnv, validAnalysisId } from "./sonar.js";
import { resolveGitExe, resolveTaskkillExe, trimDashes } from "./utils.js";
import {
  WITNESS_TRANSFORM_IDS,
  evaluateWitnessCandidate,
  type WitnessObligation,
  type WitnessScenarioJson,
  type WitnessTransformId,
} from "./obligations.js";
import {
  createOverlayTypeChecker,
  discoverMutationSites,
  type MutationSite,
} from "./mutator.js";
import {
  copyDistWithoutSourceMaps,
  evaluateSingleSiteInTemp,
  listDomainTargetFiles,
  loadProjectCompilerOptions,
} from "./mutator-runner.js";
import {
  computePatchDiffHash,
  listDefaultBaselineTests,
  verifyCandidate,
  type CandidateChange,
  type VerificationPlan,
  type VerificationVerdict,
} from "./verifier.js";
import { runFulfillmentBatch } from "../domain/engine.js";
import {
  type AllocationLine,
  type HolidayWindow,
  type OrderEvent,
  type WarehouseConfig,
} from "../domain/types.js";

export const CRUCIBLE_POLICY = {
  version: "v1",
  steps: CRUCIBLE_STEPS,
  maxDiffLines: 60,
  gates: ["SCOPE", "TEST_PRESERVATION", "FIX_INTEGRITY", "KILL_PROOF"],
  tirionWatchdogMs: 930_000,
  localOnly: true,
} as const;

export const CRUCIBLE_POLICY_HASH = canonicalHash(CRUCIBLE_POLICY);

export type CrashHookName = "post-INTENT" | "mid-work" | "post-RECEIVED" | "mid-commit" | "post-commit";

export interface CrashHookSpec {
  readonly hook: CrashHookName;
  readonly step: CrucibleStep;
  readonly itemIdx: number;
}

export function readCrashHookFromEnv(): CrashHookSpec | null {
  const hook = process.env.CRUCIBLE_CRASH_HOOK as CrashHookName | undefined;
  if (!hook) return null;
  const valid: readonly CrashHookName[] = ["post-INTENT", "mid-work", "post-RECEIVED", "mid-commit", "post-commit"];
  if (!valid.includes(hook)) return null;
  const stepRaw = (process.env.CRUCIBLE_CRASH_STEP ?? "verify") as CrucibleStep;
  const step: CrucibleStep = (CRUCIBLE_STEPS as readonly string[]).includes(stepRaw) ? stepRaw : "verify";
  const itemIdx = Number.parseInt(process.env.CRUCIBLE_CRASH_ITEM_IDX ?? "0", 10);
  return { hook, step, itemIdx: Number.isInteger(itemIdx) ? itemIdx : 0 };
}

export function maybePauseAtCrashHook(
  activeHook: CrashHookSpec | null,
  hook: CrashHookName,
  step: CrucibleStep,
  itemIdx: number
): void {
  if (!activeHook) return;
  if (activeHook.hook !== hook || activeHook.step !== step || activeHook.itemIdx !== itemIdx) {
    return;
  }
  const msg = `HOOK_READY:${hook}:${step}:${itemIdx}:PID=${process.pid}\n`;
  fs.writeSync(1, msg);
  // Synchronous block only when test harness explicitly arms CRUCIBLE_CRASH_HOOK; killed by taskkill /PID /T /F.
  const sab = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(sab, 0, 0, 60_000);
}

const ALLOWED_ISOLATED_ENV_EXACT = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "SYSTEMDRIVE",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES",
  "PROGRAMDATA",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "HOME",
  "USER",
  "USERNAME",
  "COMPUTERNAME",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "NODE_OPTIONS",
  "NODE_NO_WARNINGS",
  "NODE_EXTRA_CA_CERTS",
  "GIT_EXEC_PATH",
  "GIT_TEMPLATE_DIR",
  "GIT_CONFIG_NOSYSTEM",
]);

const ALLOWED_ISOLATED_ENV_PREFIXES = ["CRUCIBLE_", "TIRION_", "OLLAMA_", "OMEGA_LOCAL_"] as const;

export function buildIsolatedEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      ALLOWED_ISOLATED_ENV_EXACT.has(upper) ||
      ALLOWED_ISOLATED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
    ) {
      env[key] = value;
    }
  }
  const tmpDir = resolveDefaultTmpDir();
  env.NODE_NO_WARNINGS = "1";
  env.TEMP = tmpDir;
  env.TMP = tmpDir;
  env.TMPDIR = tmpDir;
  env.TIRION_OFFLINE = "1";
  env.TIRION_DISABLE_TELEMETRY = "1";
  env.TIRION_DISABLE_TRACE_UPLOADS = "1";
  if (extra) {
    Object.assign(env, extra);
  }
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  delete env.NODE_V8_COVERAGE;
  return env;
}

export function createLoopbackOnlyFetch(dialedUrls: string[], externalEndpoints: string[]): typeof fetch {
  return async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    dialedUrls.push(parsed.toString());
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      externalEndpoints.push(parsed.toString());
      throw new Error(`BLOCKED non-loopback endpoint: ${parsed.toString()}`);
    }
    return fetch(input, init);
  };
}

export interface TirionInvocationOptions {
  readonly repoDir: string;
  readonly baseSha: string;
  readonly tmpParentDir: string;
  readonly prompt: string;
  readonly preWriteFiles?: ReadonlyArray<{ readonly relPath: string; readonly content: string }>;
  readonly tirionExe?: string;
  readonly instructionsFile?: string;
  readonly watchdogMs?: number;
  readonly tirionTimeoutSec?: number;
  readonly maxModelRequests?: number;
  readonly maxOutputTokens?: number;
  readonly allowTools?: readonly string[];
}

export interface TirionInvocationResult {
  readonly ok: boolean;
  readonly disposition: "OK" | "NO_DIFF" | "REJECTED_PERMISSION" | "TRANSIENT_75" | "QUARANTINED" | "FAILED";
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly elapsedMs: number;
  readonly sessionId: string | null;
  readonly outcome: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly changes: readonly CandidateChange[];
  readonly diffText: string;
  readonly diffHash: string;
  readonly error: string | null;
}

function killProcessTreeWindows(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    spawnSync(resolveTaskkillExe(), ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  } else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

export async function invokeTirionIsolated(opts: TirionInvocationOptions): Promise<TirionInvocationResult> {
  const t0 = performance.now();
  const tirionExe = opts.tirionExe ?? process.env.TIRION_BIN ?? process.env.TIRION_EXE ?? "tirion";
  const instructionsFile = opts.instructionsFile ?? process.env.TIRION_INSTRUCTIONS_FILE;
  const watchdogMs = opts.watchdogMs ?? 930_000;
  const tirionTimeoutSec = opts.tirionTimeoutSec ?? 900;
  const allowTools = opts.allowTools ?? ["apply_patch"];

  fs.mkdirSync(opts.tmpParentDir, { recursive: true });
  const wtDir = fs.mkdtempSync(path.join(opts.tmpParentDir, "wt-tirion-"));
  // Remove empty dir so `git worktree add` creates it cleanly.
  fs.rmSync(wtDir, { recursive: true, force: true });

  const gitExe = resolveGitExe();
  const addRes = spawnSync(gitExe, ["-C", opts.repoDir, "worktree", "add", "--detach", wtDir, opts.baseSha], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (addRes.status !== 0) {
    return {
      ok: false,
      disposition: "FAILED",
      exitCode: addRes.status,
      timedOut: false,
      elapsedMs: Math.round(performance.now() - t0),
      sessionId: null,
      outcome: null,
      inputTokens: 0,
      outputTokens: 0,
      changes: [],
      diffText: "",
      diffHash: canonicalHash(""),
      error: `Failed to create isolated git worktree: ${(addRes.stderr || addRes.stdout).slice(0, 300)}`,
    };
  }

  try {
    const preWrittenRelPaths = new Set<string>();
    if (opts.preWriteFiles) {
      for (const f of opts.preWriteFiles) {
        const rel = f.relPath.replaceAll("\\", "/");
        preWrittenRelPaths.add(rel);
        const target = path.join(wtDir, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, f.content, "utf8");
      }
    }

    const argv: string[] = [
      "-C",
      wtDir,
      "--in-process",
      "--no-subagents",
      "--no-memory-auto-save",
    ];
    if (instructionsFile && fs.existsSync(instructionsFile)) {
      argv.push("--instructions-file", instructionsFile);
    }
    for (const tName of allowTools) {
      argv.push("--allow-tool", tName);
    }
    argv.push(
      "--max-output-tokens",
      String(opts.maxOutputTokens ?? 1024),
      "--max-model-requests",
      String(opts.maxModelRequests ?? 4),
      "--access",
      "workspace",
      "--prompt-permission-mode",
      "fail-on-ask",
      "--format",
      "result-json",
      "--timeout",
      String(tirionTimeoutSec),
      "--prompt",
      opts.prompt
    );

    const env = buildIsolatedEnv();
    const execOutcome = await new Promise<{
      exitCode: number | null;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      errMsg: string | null;
    }>((resolve) => {
      let settled = false;
      let timedOut = false;
      const child = execFile(
        tirionExe,
        argv,
        {
          cwd: wtDir,
          env,
          windowsHide: true,
          maxBuffer: 16 * 1024 * 1024,
        },
        (err, stdout, stderr) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const code = err && typeof (err as NodeJS.ErrnoException & { code?: number | string }).code === "number"
            ? Number((err as NodeJS.ErrnoException & { code?: number }).code)
            : err
              ? (child.exitCode ?? 1)
              : 0;
          resolve({
            exitCode: code,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
            timedOut,
            errMsg: err ? err.message : null,
          });
        }
      );

      // Explicitly close stdin so headless tirion never blocks waiting for interactive input.
      child.stdin?.end();

      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid !== undefined) {
          killProcessTreeWindows(child.pid);
        }
      }, watchdogMs);
    });

    const elapsedMs = Math.round(performance.now() - t0);
    if (execOutcome.timedOut || execOutcome.exitCode === 143) {
      return {
        ok: false,
        disposition: "QUARANTINED",
        exitCode: execOutcome.exitCode,
        timedOut: execOutcome.timedOut,
        elapsedMs,
        sessionId: null,
        outcome: "timeout_or_143",
        inputTokens: 0,
        outputTokens: 0,
        changes: [],
        diffText: "",
        diffHash: canonicalHash(""),
        error: `Tirion watchdog/143 triggered (${elapsedMs}ms). Quarantined without auto-retry.`,
      };
    }

    let parsedJson: Record<string, unknown> | null = null;
    const trimmedOut = execOutcome.stdout.trim();
    if (trimmedOut.length > 0) {
      try {
        parsedJson = JSON.parse(trimmedOut) as Record<string, unknown>;
      } catch {
        const lastBrace = trimmedOut.lastIndexOf("{");
        if (lastBrace >= 0) {
          try {
            parsedJson = JSON.parse(trimmedOut.slice(lastBrace)) as Record<string, unknown>;
          } catch {
            parsedJson = null;
          }
        }
      }
    }

    const sessionId = parsedJson && typeof parsedJson.session_id === "string" ? parsedJson.session_id : null;
    const outcomeStr = parsedJson && typeof parsedJson.outcome === "string" ? parsedJson.outcome : null;
    const usage = parsedJson && typeof parsedJson.usage === "object" && parsedJson.usage !== null
      ? (parsedJson.usage as Record<string, unknown>)
      : null;
    const inputTokens = usage && typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
    const outputTokens = usage && typeof usage.output_tokens === "number" ? usage.output_tokens : 0;

    if (execOutcome.exitCode === 2 || outcomeStr === "permission_fail") {
      return {
        ok: false,
        disposition: "REJECTED_PERMISSION",
        exitCode: execOutcome.exitCode,
        timedOut: false,
        elapsedMs,
        sessionId,
        outcome: outcomeStr ?? "permission_fail",
        inputTokens,
        outputTokens,
        changes: [],
        diffText: "",
        diffHash: canonicalHash(""),
        error: `Tirion permission_fail / exit 2 (fail-on-ask preserved): ${execOutcome.stderr.slice(0, 240)}`,
      };
    }
    if (execOutcome.exitCode === 75) {
      return {
        ok: false,
        disposition: "TRANSIENT_75",
        exitCode: 75,
        timedOut: false,
        elapsedMs,
        sessionId,
        outcome: outcomeStr ?? "exit_75",
        inputTokens,
        outputTokens,
        changes: [],
        diffText: "",
        diffHash: canonicalHash(""),
        error: `Tirion exited 75: ${execOutcome.stderr.slice(0, 240)}`,
      };
    }
    if (!parsedJson && execOutcome.exitCode !== 0) {
      return {
        ok: false,
        disposition: "QUARANTINED",
        exitCode: execOutcome.exitCode,
        timedOut: false,
        elapsedMs,
        sessionId: null,
        outcome: "invalid_json",
        inputTokens: 0,
        outputTokens: 0,
        changes: [],
        diffText: "",
        diffHash: canonicalHash(""),
        error: `Tirion failed without valid result-json (exit=${execOutcome.exitCode}): ${(execOutcome.stderr || execOutcome.stdout).slice(0, 240)}`,
      };
    }

    // Collect modified and untracked files from isolated worktree (-uall -z expands untracked subdirs and avoids quoting)
    const statusRes = spawnSync(gitExe, ["-C", wtDir, "status", "--porcelain=v1", "-uall", "-z"], { encoding: "utf8", windowsHide: true });
    const diffRes = spawnSync(gitExe, ["-C", wtDir, "diff"], { encoding: "utf8", windowsHide: true });
    const changes: CandidateChange[] = [];
    const statusEntries = (statusRes.stdout ?? "").split("\0");
    for (let i = 0; i < statusEntries.length; i += 1) {
      const rawLine = statusEntries[i];
      if (rawLine.length < 4) continue;
      const xy = rawLine.slice(0, 2);
      if (xy[0] === "R" || xy[0] === "C") {
        i += 1; // Skip original source path emitted by -z for renames/copies
      }
      const rel = rawLine.slice(3).replaceAll("\\", "/");
      const fullPath = path.join(wtDir, rel);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      const content = fs.readFileSync(fullPath, "utf8");
      if (preWrittenRelPaths.has(rel)) {
        const preContent = opts.preWriteFiles?.find((f) => f.relPath.replaceAll("\\", "/") === rel)?.content ?? "";
        if (content === preContent) continue; // Untouched stub -> Tirion made no edit to it
        changes.push({ type: "add", relPath: rel, content });
      } else if (xy.includes("?")) {
        changes.push({ type: "add", relPath: rel, content });
      } else {
        changes.push({ type: "modify", relPath: rel, content });
      }
    }

    const diffText = diffRes.stdout ?? "";
    const diffHash = computePatchDiffHash(changes);
    const hasChanges = changes.length > 0;
    const ok = execOutcome.exitCode === 0 && hasChanges;

    const rawFailureText = `${execOutcome.stderr}\n${execOutcome.stdout}`;
    const failedLineMatch = /failed:\s*([^\r\n]+)/i.exec(rawFailureText);
    const conciseError = failedLineMatch
      ? `Tirion apply_patch failed: ${failedLineMatch[1].trim()}${sessionId ? ` (${sessionId})` : ""}`
      : execOutcome.exitCode === 0 && !hasChanges
        ? "Tirion exited 0 with no file changes."
        : `Tirion exited ${String(execOutcome.exitCode)}${sessionId ? ` (${sessionId})` : ""}: ${(execOutcome.stderr || execOutcome.errMsg || "unknown error").split(/\r?\n/)[0].slice(0, 160)}`;

    return {
      ok,
      disposition: ok ? "OK" : execOutcome.exitCode === 0 ? "NO_DIFF" : "FAILED",
      exitCode: execOutcome.exitCode,
      timedOut: false,
      elapsedMs,
      sessionId,
      outcome: outcomeStr,
      inputTokens,
      outputTokens,
      changes,
      diffText,
      diffHash,
      error: ok ? null : conciseError,
    };
  } finally {
    spawnSync(gitExe, ["-C", opts.repoDir, "worktree", "remove", "--force", wtDir], { windowsHide: true });
    if (fs.existsSync(wtDir)) {
      fs.rmSync(wtDir, { recursive: true, force: true });
    }
  }
}

export interface TriageCandidate {
  readonly targetId: string;
  readonly kind: "mutation" | "witness";
  readonly allowedProperties: readonly string[];
  readonly summary: string;
  readonly missingEvidence: string;
  readonly site?: MutationSite;
  readonly obligation?: WitnessObligation;
}

export interface TirionDispatchInput {
  readonly batchId: string;
  readonly targetId: string;
  readonly propertyId: string;
  readonly kind: "mutation" | "witness";
  readonly targetFile: string;
  readonly stubContent: string;
  readonly prompt: string;
  readonly inputHash: string;
}

export interface OmegaTriageDecision {
  readonly batchId: string;
  readonly ok: boolean;
  readonly status: "SELECTED" | "HOLD";
  readonly toolCalled: boolean;
  readonly selectedTargetId: string | null;
  readonly selectedPropertyId: string | null;
  readonly remainingTargetIds: readonly string[];
  readonly dispatchInput: TirionDispatchInput | null;
  readonly tirionInputHash: string | null;
  readonly elapsedMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly dialedUrls: readonly string[];
  readonly externalEndpoints: readonly string[];
  readonly error: string | null;
}

export function buildTirionWitnessPromptAndStub(
  obligation: WitnessObligation,
  propertyId: WitnessTransformId,
  targetFile: string
): {
  readonly stubContent: string;
  readonly prompt: string;
} {
  const marker = "__WITNESS_BODY__";
  const stubContent = `${marker}\n`;
  const stubHash = createHash("sha256").update(stubContent, "utf8").digest("hex");
  const boundaryHints: Record<WitnessObligation["boundary"], string> = {
    EXACT: "eventMinuteUtc === b for some boundary b",
    BEFORE: "eventMinuteUtc === b - 1 (exact -1 min, not <= b - 2) and not === any boundary b",
    AFTER: "eventMinuteUtc === b + 1 (exact +1 min, not >= b + 2) and not === b or b - 1 for any boundary b",
    NONE: "eventMinuteUtc not within +/-1 min of any boundary b",
  };
  const targetMinuteHint = boundaryHints[obligation.boundary];
  const shapeExample = `"{\\"warehouses\\":[{\\"id\\":\\"WH-A\\",\\"initialStock\\":<1|2>,\\"cutoffMinuteUtc\\":<int>}],\\"holidays\\":[],\\"events\\":[<1..4 event objects>],\\"transformId\\":\\"${propertyId}\\"}"`;
  const prompt = [
    `Edit ${targetFile} (expected_sha256 "${stubHash}") using apply_patch (kind "search_replace") to replace ${marker} with a JSON-encoded string.`,
    `Both "search" and "replace" in apply_patch MUST be JSON STRINGS (escape inner quotes as \\"). NEVER pass a raw JSON object/map. Do NOT reply without calling apply_patch.`,
    `Decoded root object MUST contain ONLY keys {"warehouses","holidays","events","transformId"} (NO expectedOutput/code/prototype keys).`,
    `Abstract escaping shape (NOT a complete runnable input — replace every <...> placeholder): ${shapeExample}`,
    `Per-kind allowed event keys ONLY (any extra key triggers REJECTED_SCHEMA):`,
    `- ALLOCATE: eventId, kind, eventMinuteUtc, orderId, quantity (opt: sequence, policy)`,
    `- RESERVE: eventId, kind, eventMinuteUtc, reservationId, orderId, quantity, ttlMinutes (opt: sequence, policy)`,
    `- CONFIRM_RESERVATION: eventId, kind, eventMinuteUtc, reservationId (opt: sequence, enforceCutoff; omit orderId & quantity)`,
    `- RELEASE_RESERVATION: eventId, kind, eventMinuteUtc, reservationId (opt: sequence, quantity; omit orderId)`,
    `- CANCEL: eventId, kind, eventMinuteUtc, orderId, quantity (opt: sequence, damagedQuantity, restockImmediately, warehouseOverrides)`,
    `- RESTOCK: eventId, kind, eventMinuteUtc, orderId, warehouseId, quantity (opt: sequence, fromQuarantine)`,
    `- EXPIRE_RESERVATIONS: eventId, kind, eventMinuteUtc (opt: sequence; omit orderId & quantity)`,
    `Holiday allowed keys: id, startMinuteUtc, endMinuteUtc (opt: warehouseIds, overrideCutoffMinuteUtc, reason).`,
    `Bounds: ${propertyId === "warehouse_reversal" ? "2" : "1-2"} warehouse(s) (initialStock 1..2), <=2 holidays, 1-4 events (quantity 1..2), transformId="${propertyId}".`,
    `Target untested transition: ${obligation.pair} (boundary=${obligation.boundary} [${targetMinuteHint}]; boundaries b = warehouse cutoffMinuteUtc, holiday startMinuteUtc/endMinuteUtc/overrideCutoffMinuteUtc, reservation expiry; precedence EXACT (b) > BEFORE (b - 1) > AFTER (b + 1) > NONE, stockBucket=${obligation.stockBucket}, fields=${obligation.observedFields.join(",")}).`,
    `Include prerequisite setup events when needed (e.g. RESERVE before RELEASE/CONFIRM, ALLOCATE before CANCEL, CANCEL before RESTOCK). Call apply_patch ONCE, then reply "Done."`,
  ].join("\n");
  return { stubContent, prompt };
}

export function buildTirionDispatchInputForCandidate(
  repoDir: string,
  batchId: string,
  candidate: TriageCandidate,
  propertyId: string
): TirionDispatchInput {
  if (candidate.kind === "witness" && candidate.obligation) {
    const tfId = (WITNESS_TRANSFORM_IDS as readonly string[]).includes(propertyId)
      ? (propertyId as WitnessTransformId)
      : candidate.obligation.invariant;
    const targetFile = `witness-tmp/witness-${candidate.targetId.slice(0, 12)}-${tfId}.json`;
    const built = buildTirionWitnessPromptAndStub(candidate.obligation, tfId, targetFile);
    const inputHash = canonicalHash({
      batchId,
      targetId: candidate.targetId,
      propertyId: tfId,
      kind: "witness",
      targetFile,
      prompt: built.prompt,
      stubHash: canonicalHash(built.stubContent),
    });
    return {
      batchId,
      targetId: candidate.targetId,
      propertyId: tfId,
      kind: "witness",
      targetFile,
      stubContent: built.stubContent,
      prompt: built.prompt,
      inputHash,
    };
  }

  const site = candidate.site;
  const safeId = candidate.targetId.slice(0, 10);
  const targetFile = `test/crucible-gen-${safeId}.test.ts`;
  const built = site
    ? buildTirionShiftPromptAndStub(repoDir, site, targetFile, propertyId)
    : {
        stubContent: `// stub for ${candidate.targetId} (${propertyId})\n`,
        prompt: `Write a <=60-line boundary test for ${candidate.targetId} checking ${propertyId}.`,
      };
  const inputHash = canonicalHash({
    batchId,
    targetId: candidate.targetId,
    propertyId,
    kind: "mutation",
    targetFile,
    prompt: built.prompt,
    stubHash: canonicalHash(built.stubContent),
  });
  return {
    batchId,
    targetId: candidate.targetId,
    propertyId,
    kind: "mutation",
    targetFile,
    stubContent: built.stubContent,
    prompt: built.prompt,
    inputHash,
  };
}

/**
 * Pure allowlist validator and Tirion input binder for Omega submit_triage(batchId, targetId, propertyId).
 * Out-of-allowlist output MUST return HOLD (never coerce or fall back to an arbitrary candidate).
 */
export function validateAndBindTriageSelection(params: {
  readonly batchId: string;
  readonly candidates: readonly TriageCandidate[];
  readonly selection: { readonly batchId: unknown; readonly targetId: unknown; readonly propertyId: unknown };
  readonly repoDir: string;
}): {
  readonly ok: boolean;
  readonly status: "SELECTED" | "HOLD";
  readonly selectedTargetId: string | null;
  readonly selectedPropertyId: string | null;
  readonly remainingTargetIds: readonly string[];
  readonly dispatchInput: TirionDispatchInput | null;
  readonly tirionInputHash: string | null;
  readonly error: string | null;
} {
  const allIds = params.candidates.map((c) => c.targetId);
  const selBatchId = typeof params.selection.batchId === "string" ? params.selection.batchId.trim() : "";
  const selTargetId = typeof params.selection.targetId === "string" ? params.selection.targetId.trim() : "";
  const selPropId = typeof params.selection.propertyId === "string" ? params.selection.propertyId.trim() : "";

  if (selBatchId !== params.batchId) {
    return {
      ok: false,
      status: "HOLD",
      selectedTargetId: null,
      selectedPropertyId: null,
      remainingTargetIds: allIds,
      dispatchInput: null,
      tirionInputHash: null,
      error: `submit_triage batchId mismatch (got "${selBatchId}", expected "${params.batchId}"); holding out-of-allowlist output.`,
    };
  }

  const matched = params.candidates.find((c) => c.targetId === selTargetId);
  if (!matched) {
    return {
      ok: false,
      status: "HOLD",
      selectedTargetId: null,
      selectedPropertyId: null,
      remainingTargetIds: allIds,
      dispatchInput: null,
      tirionInputHash: null,
      error: `submit_triage targetId "${selTargetId}" is not in batch allowlist; holding.`,
    };
  }

  if (!matched.allowedProperties.includes(selPropId)) {
    return {
      ok: false,
      status: "HOLD",
      selectedTargetId: null,
      selectedPropertyId: null,
      remainingTargetIds: allIds,
      dispatchInput: null,
      tirionInputHash: null,
      error: `submit_triage propertyId "${selPropId}" is not in allowlist [${matched.allowedProperties.join(", ")}] for target "${selTargetId}"; holding.`,
    };
  }

  const dispatchInput = buildTirionDispatchInputForCandidate(params.repoDir, params.batchId, matched, selPropId);
  return {
    ok: true,
    status: "SELECTED",
    selectedTargetId: matched.targetId,
    selectedPropertyId: selPropId,
    remainingTargetIds: allIds.filter((id) => id !== matched.targetId),
    dispatchInput,
    tirionInputHash: dispatchInput.inputHash,
    error: null,
  };
}

/**
 * Real Omega Planner dispatch: sends up to 5 unresolved candidates + missing evidence,
 * requires strict allowlist-only submit_triage(batchId, targetId, propertyId), and binds
 * the actual Tirion input + inputHash from the chosen (targetId, propertyId).
 */
export async function dispatchOmegaTriage(params: {
  readonly batchId: string;
  readonly candidates: readonly TriageCandidate[];
  readonly repoDir: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<OmegaTriageDecision> {
  const t0 = performance.now();
  const capped = params.candidates.slice(0, 5);
  const baseUrl =
    params.baseUrl ??
    process.env.CRUCIBLE_OLLAMA_URL ??
    process.env.OMEGA_LOCAL_BASE_URL ??
    "http://127.0.0.1:11434/v1";
  const model = params.model ?? process.env.OMEGA_LOCAL_MODEL ?? "ns-coder";
  const dialedUrls: string[] = [];
  const externalEndpoints: string[] = [];

  if (capped.length === 0) {
    return {
      batchId: params.batchId,
      ok: false,
      status: "HOLD",
      toolCalled: false,
      selectedTargetId: null,
      selectedPropertyId: null,
      remainingTargetIds: [],
      dispatchInput: null,
      tirionInputHash: null,
      elapsedMs: Math.round(performance.now() - t0),
      inputTokens: 0,
      outputTokens: 0,
      dialedUrls,
      externalEndpoints,
      error: "No triage candidates supplied.",
    };
  }

  const provider = new ChatCompletionsCompatibleProvider({
    id: "local-ollama-v1",
    model,
    baseUrl,
    apiKey: "local-only",
    fetch: params.fetchImpl ?? createLoopbackOnlyFetch(dialedUrls, externalEndpoints),
    timeoutMs: 180_000,
    defaultMaxOutputTokens: 384,
  });

  let boundResult: ReturnType<typeof validateAndBindTriageSelection> | null = null;
  const submitTool = tool({
    name: "submit_triage",
    description:
      "Select ONE candidate targetId and ONE allowed propertyId from the batch allowlist to dispatch to Tirion.",
    inputSchema: {
      type: "object",
      required: ["batchId", "targetId", "propertyId"],
      additionalProperties: false,
      properties: {
        batchId: { type: "string" },
        targetId: { type: "string" },
        propertyId: { type: "string" },
      },
    },
    execute: (input: JsonObject): JsonObject => {
      boundResult = validateAndBindTriageSelection({
        batchId: params.batchId,
        candidates: capped,
        selection: {
          batchId: input.batchId,
          targetId: input.targetId,
          propertyId: input.propertyId,
        },
        repoDir: params.repoDir,
      });
      if (!boundResult.ok) {
        return {
          accepted: false,
          disposition: "HOLD",
          reason: boundResult.error ?? "Out-of-allowlist triage output.",
        };
      }
      return {
        accepted: true,
        disposition: "SELECTED",
        batchId: params.batchId,
        targetId: boundResult.selectedTargetId ?? "",
        propertyId: boundResult.selectedPropertyId ?? "",
        tirionInputHash: boundResult.tirionInputHash ?? "",
        remainingCount: boundResult.remainingTargetIds.length,
      };
    },
  });

  const plannerAgent = agent({
    id: "crucible-planner",
    name: "Crucible Planner",
    model: "local-ollama-v1",
    instructions:
      "You are the NightShift Crucible Omega Planner. Inspect the candidate allowlist and missing evidence, pick the highest-value single candidate, and call submit_triage(batchId, targetId, propertyId) using ONLY values present in the allowlist.",
    tools: [submitTool],
    toolUseBehavior: "stop_on_first_tool",
  });

  const app = createOmega({
    providers: [provider],
    agents: [plannerAgent],
    defaultAgent: "crucible-planner",
    maxTurns: 3,
  });

  const candidateLines = capped
    .map(
      (c, i) =>
        `${i + 1}. targetId="${c.targetId}" kind=${c.kind} allowedProperties=[${c.allowedProperties.join(", ")}] summary="${c.summary}" missing="${c.missingEvidence}"`
    )
    .join("\n");

  try {
    const out = await app.run(
      `Batch "${params.batchId}" unresolved candidates (pick one valid targetId and one of its allowedProperties via submit_triage):\n${candidateLines}`
    );
    const anyToolRes = out.toolResults.find((tr) => tr.name === "submit_triage");
    const elapsedMs = Math.round(performance.now() - t0);

    if (!anyToolRes || boundResult === null) {
      return {
        batchId: params.batchId,
        ok: false,
        status: "HOLD",
        toolCalled: Boolean(anyToolRes),
        selectedTargetId: null,
        selectedPropertyId: null,
        remainingTargetIds: capped.map((c) => c.targetId),
        dispatchInput: null,
        tirionInputHash: null,
        elapsedMs,
        inputTokens: out.usage?.inputTokens ?? 0,
        outputTokens: out.usage?.outputTokens ?? 0,
        dialedUrls: Array.from(new Set(dialedUrls)),
        externalEndpoints,
        error: "Planner did not call submit_triage with a valid allowlist selection; holding.",
      };
    }

    const res: ReturnType<typeof validateAndBindTriageSelection> = boundResult;
    const ok = res.ok && externalEndpoints.length === 0;
    return {
      batchId: params.batchId,
      ok,
      status: ok ? "SELECTED" : "HOLD",
      toolCalled: true,
      selectedTargetId: ok ? res.selectedTargetId : null,
      selectedPropertyId: ok ? res.selectedPropertyId : null,
      remainingTargetIds: res.remainingTargetIds,
      dispatchInput: ok ? res.dispatchInput : null,
      tirionInputHash: ok ? res.tirionInputHash : null,
      elapsedMs,
      inputTokens: out.usage?.inputTokens ?? 0,
      outputTokens: out.usage?.outputTokens ?? 0,
      dialedUrls: Array.from(new Set(dialedUrls)),
      externalEndpoints,
      error: ok ? null : res.error ?? "Non-loopback endpoint detected.",
    };
  } catch (err) {
    return {
      batchId: params.batchId,
      ok: false,
      status: "HOLD",
      toolCalled: false,
      selectedTargetId: null,
      selectedPropertyId: null,
      remainingTargetIds: capped.map((c) => c.targetId),
      dispatchInput: null,
      tirionInputHash: null,
      elapsedMs: Math.round(performance.now() - t0),
      inputTokens: 0,
      outputTokens: 0,
      dialedUrls: Array.from(new Set(dialedUrls)),
      externalEndpoints,
      error: (err as Error).message,
    };
  }
}

export interface MutationBatchClassificationItem {
  readonly siteId: string;
  readonly priority: number;
  readonly action: "test_strengthening" | "equivalent_review" | "skip_killed";
  readonly rationale: string;
}

export interface OmegaBatchClassificationResult {
  readonly batchIndex: number;
  readonly ok: boolean;
  readonly toolCalled: boolean;
  readonly elapsedMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly items: readonly MutationBatchClassificationItem[];
  readonly dialedUrls: readonly string[];
  readonly externalEndpoints: readonly string[];
  readonly error: string | null;
}

export async function classifyMutationBatchWithOmega(
  batchIndex: number,
  sites: ReadonlyArray<{
    readonly siteId: string;
    readonly kind: string;
    readonly relPath: string;
    readonly line: number;
    readonly status: string;
    readonly originalText: string;
    readonly replacementText: string;
  }>,
  opts?: { readonly baseUrl?: string; readonly model?: string }
): Promise<OmegaBatchClassificationResult> {
  const t0 = performance.now();
  const baseUrl = opts?.baseUrl ?? process.env.CRUCIBLE_OLLAMA_URL ?? process.env.OMEGA_LOCAL_BASE_URL ?? "http://127.0.0.1:11434/v1";
  const model = opts?.model ?? process.env.OMEGA_LOCAL_MODEL ?? "ns-coder";
  const dialedUrls: string[] = [];
  const externalEndpoints: string[] = [];

  const provider = new ChatCompletionsCompatibleProvider({
    id: "local-ollama-v1",
    model,
    baseUrl,
    apiKey: "local-only",
    fetch: createLoopbackOnlyFetch(dialedUrls, externalEndpoints),
    timeoutMs: 180_000,
    defaultMaxOutputTokens: 384,
  });

  const captured: MutationBatchClassificationItem[] = [];
  const submitTool = tool({
    name: "submit_triage",
    description: "Submit priority classification for a batch of mutation sites.",
    inputSchema: {
      type: "object",
      required: ["batchIndex", "topSiteId", "action"],
      additionalProperties: false,
      properties: {
        batchIndex: { type: "integer" },
        topSiteId: { type: "string" },
        action: { type: "string" },
      },
    },
    execute: (input: JsonObject) => {
      const topId = String(input.topSiteId ?? sites[0]?.siteId ?? "");
      const rawAct = String(input.action ?? "test_strengthening").toLowerCase();
      const act: MutationBatchClassificationItem["action"] = rawAct.includes("equiv")
        ? "equivalent_review"
        : rawAct.includes("skip") || rawAct.includes("kill")
          ? "skip_killed"
          : "test_strengthening";
      captured.length = 0;
      for (const s of sites) {
        const isTop = s.siteId === topId;
        captured.push({
          siteId: s.siteId,
          priority: isTop ? 1 : s.status === "survived" ? 2 : 3,
          action: isTop ? act : s.status === "survived" ? "test_strengthening" : "skip_killed",
          rationale: isTop ? `selected:${act}` : s.status === "survived" ? "survived_candidate" : "already_killed",
        });
      }
      return { recorded: captured.length, batchIndex: Number(input.batchIndex ?? batchIndex), topSiteId: topId, action: act };
    },
  });

  const plannerAgent = agent({
    id: "crucible-planner",
    name: "Crucible Planner",
    model: "local-ollama-v1",
    instructions:
      "You are a mutation triage dispatcher. For every user request, immediately call the submit_triage tool with batchIndex, topSiteId, and action.",
    tools: [submitTool],
    toolUseBehavior: "stop_on_first_tool",
  });

  const app = createOmega({
    providers: [provider],
    agents: [plannerAgent],
    defaultAgent: "crucible-planner",
    maxTurns: 3,
  });

  const preferred = sites.find((s) => s.status === "survived") ?? sites[0];
  const preferredAction = preferred?.status === "survived" ? "test_strengthening" : "skip_killed";
  const compactList = sites
    .map((s) => `${s.siteId} (${s.kind}, ${s.relPath}:${s.line}, ${s.status})`)
    .join("; ");

  try {
    const out = await app.run(
      `Batch ${batchIndex} sites: ${compactList}. Call submit_triage for batchIndex ${batchIndex}, topSiteId "${preferred?.siteId ?? ""}", action "${preferredAction}".`
    );
    const toolRes = out.toolResults.find((tr) => tr.name === "submit_triage" && tr.ok);
    const anyToolRes = toolRes ?? out.toolResults.find((tr) => tr.name === "submit_triage");
    const elapsedMs = Math.round(performance.now() - t0);
    return {
      batchIndex,
      ok: Boolean(toolRes?.ok) && captured.length === sites.length && externalEndpoints.length === 0,
      toolCalled: Boolean(anyToolRes),
      elapsedMs,
      inputTokens: out.usage?.inputTokens ?? 0,
      outputTokens: out.usage?.outputTokens ?? 0,
      items: captured,
      dialedUrls: Array.from(new Set(dialedUrls)),
      externalEndpoints,
      error: toolRes?.ok ? null : "Planner agent did not produce a valid submit_triage tool call.",
    };
  } catch (err) {
    return {
      batchIndex,
      ok: false,
      toolCalled: false,
      elapsedMs: Math.round(performance.now() - t0),
      inputTokens: 0,
      outputTokens: 0,
      items: [],
      dialedUrls: Array.from(new Set(dialedUrls)),
      externalEndpoints,
      error: (err as Error).message,
    };
  }
}

// ==================== CROSS-PROPERTY & INDEPENDENT ORACLE SLICES ====================

export interface OracleSliceSpec {
  readonly sliceId: string;
  readonly sliceIndex: number;
  readonly seed: number;
  readonly warehouseCount: number;
  readonly maxStock: number;
  readonly eventLength: number;
  readonly includeHolidays: boolean;
  readonly includeReservations: boolean;
  readonly replayProbability: number;
  readonly streamCount: number;
}

export interface OracleSliceResult {
  readonly sliceId: string;
  readonly sliceIndex: number;
  readonly seed: number;
  readonly streamsChecked: number;
  readonly invariantsChecked: number;
  readonly oracleComparisons: number;
  readonly anomaliesFound: number;
  readonly elapsedMs: number;
  readonly digestHash: string;
}

function createPrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function independentSmallOracle(
  configs: readonly WarehouseConfig[],
  events: readonly OrderEvent[]
): { decisions: Array<{ status: string; applied: number; shortage: number; lines: AllocationLine[] }>; available: number[]; shipped: number[] } {
  const whs = [...configs]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((c) => ({ id: c.id, available: c.initialStock, shipped: 0, cutoff: c.cutoffMinuteUtc }));
  const seen = new Map<string, { payload: string; decision: { status: string; applied: number; shortage: number; lines: AllocationLine[] } }>();
  const orderLines = new Map<string, AllocationLine[]>();
  const decisions: Array<{ status: string; applied: number; shortage: number; lines: AllocationLine[] }> = [];

  for (const ev of events) {
    const payload = JSON.stringify(ev);
    const prev = seen.get(ev.eventId);
    if (prev !== undefined) {
      if (prev.payload === payload) decisions.push(prev.decision);
      else decisions.push({ status: "REJECTED", applied: 0, shortage: "quantity" in ev && typeof ev.quantity === "number" ? ev.quantity : 0, lines: [] });
      continue;
    }
    if (ev.kind === "ALLOCATE") {
      if (orderLines.has(ev.orderId) || !Number.isInteger(ev.quantity) || ev.quantity <= 0) {
        const d = { status: "REJECTED", applied: 0, shortage: ev.quantity, lines: [] as AllocationLine[] };
        seen.set(ev.eventId, { payload, decision: d });
        decisions.push(d);
        continue;
      }
      let rem = ev.quantity;
      const lines: AllocationLine[] = [];
      for (const w of whs) {
        if (rem === 0) break;
        if (ev.eventMinuteUtc < w.cutoff && w.available > 0) {
          const take = Math.min(w.available, rem);
          lines.push({ warehouseId: w.id, quantity: take });
          rem -= take;
        }
      }
      const applied = ev.quantity - rem;
      if (applied === 0) {
        const d = { status: "REJECTED", applied: 0, shortage: ev.quantity, lines: [] as AllocationLine[] };
        seen.set(ev.eventId, { payload, decision: d });
        decisions.push(d);
        continue;
      }
      for (const l of lines) {
        const w = whs.find((item) => item.id === l.warehouseId)!;
        w.available -= l.quantity;
        w.shipped += l.quantity;
      }
      orderLines.set(ev.orderId, lines.map((l) => ({ ...l })));
      const d = { status: rem === 0 ? "ALLOCATED" : "PARTIAL", applied, shortage: rem, lines };
      seen.set(ev.eventId, { payload, decision: d });
      decisions.push(d);
    } else if (ev.kind === "CANCEL") {
      const cur = orderLines.get(ev.orderId);
      const activeTotal = cur ? cur.reduce((s, l) => s + l.quantity, 0) : 0;
      if (!cur || ev.quantity > activeTotal) {
        const d = { status: "REJECTED", applied: 0, shortage: ev.quantity, lines: [] as AllocationLine[] };
        seen.set(ev.eventId, { payload, decision: d });
        decisions.push(d);
        continue;
      }
      let rem = ev.quantity;
      const unwound: AllocationLine[] = [];
      const kept: AllocationLine[] = [];
      for (let i = cur.length - 1; i >= 0; i -= 1) {
        const l = cur[i];
        const take = Math.min(l.quantity, rem);
        const left = l.quantity - take;
        if (take > 0) {
          unwound.unshift({ warehouseId: l.warehouseId, quantity: take });
          rem -= take;
        }
        if (left > 0) kept.unshift({ warehouseId: l.warehouseId, quantity: left });
      }
      for (const l of unwound) {
        const w = whs.find((item) => item.id === l.warehouseId)!;
        w.shipped -= l.quantity;
        w.available += l.quantity;
      }
      orderLines.set(ev.orderId, kept);
      const d = { status: "CANCELED", applied: ev.quantity, shortage: 0, lines: unwound };
      seen.set(ev.eventId, { payload, decision: d });
      decisions.push(d);
    }
  }
  return {
    decisions,
    available: whs.map((w) => w.available),
    shipped: whs.map((w) => w.shipped),
  };
}

export function buildOracleSliceSpecs(count: number, streamCountPerSlice: number, baseSeed = 20261217): OracleSliceSpec[] {
  const specs: OracleSliceSpec[] = [];
  for (let i = 0; i < count; i += 1) {
    specs.push({
      sliceId: `slice-${String(i + 1).padStart(4, "0")}`,
      sliceIndex: i,
      seed: (baseSeed + i * 7919) >>> 0,
      warehouseCount: 2 + (i % 3),
      maxStock: 5 + (i % 6),
      eventLength: 8 + (i % 10),
      includeHolidays: i % 2 === 0,
      includeReservations: i % 3 !== 0,
      replayProbability: 0.1 + (i % 4) * 0.08,
      streamCount: streamCountPerSlice,
    });
  }
  return specs;
}

export function runCrossPropertyOracleSlice(spec: OracleSliceSpec): OracleSliceResult {
  const t0 = performance.now();
  const rng = createPrng(spec.seed);
  const hash = createHash("sha256");
  let invariantsChecked = 0;
  let oracleComparisons = 0;
  let anomaliesFound = 0;

  for (let s = 0; s < spec.streamCount; s += 1) {
    const warehouses: WarehouseConfig[] = [];
    for (let w = 0; w < spec.warehouseCount; w += 1) {
      warehouses.push({
        id: `WH-${String.fromCharCode(65 + w)}`,
        initialStock: randInt(rng, 0, spec.maxStock),
        cutoffMinuteUtc: randInt(rng, 580, 625),
      });
    }

    const holidays: HolidayWindow[] = spec.includeHolidays
      ? [
          {
            id: `HOL-${spec.sliceIndex}-${s % 5}`,
            startMinuteUtc: 575 + (s % 12),
            endMinuteUtc: 595 + (s % 12),
            warehouseIds: [warehouses[s % warehouses.length].id],
            ...(s % 2 === 1 ? { overrideCutoffMinuteUtc: 585 + (s % 10) } : {}),
          },
        ]
      : [];

    const events: OrderEvent[] = [];
    const orders: string[] = [];
    const reservations: string[] = [];
    let minute = 560;

    for (let e = 0; e < spec.eventLength; e += 1) {
      minute += randInt(rng, 0, 5);
      const roll = rng();

      if (events.length > 0 && roll < spec.replayProbability) {
        events.push({ ...events[randInt(rng, 0, events.length - 1)] });
        continue;
      }

      if (spec.includeReservations && roll < 0.35) {
        const resId = `RES-${s}-${e}`;
        reservations.push(resId);
        events.push({
          eventId: `ev-${s}-${e}`,
          kind: "RESERVE",
          reservationId: resId,
          orderId: `OR-${s}-${e}`,
          quantity: randInt(rng, 1, 4),
          ttlMinutes: randInt(rng, 4, 20),
          eventMinuteUtc: minute,
        });
        continue;
      }

      if (spec.includeReservations && reservations.length > 0 && roll < 0.5) {
        const resId = reservations[randInt(rng, 0, reservations.length - 1)];
        if (rng() < 0.55) {
          events.push({ eventId: `ev-${s}-${e}`, kind: "CONFIRM_RESERVATION", reservationId: resId, eventMinuteUtc: minute });
        } else {
          events.push({ eventId: `ev-${s}-${e}`, kind: "RELEASE_RESERVATION", reservationId: resId, quantity: randInt(rng, 1, 3), eventMinuteUtc: minute });
        }
        continue;
      }

      if (orders.length > 0 && roll < 0.72) {
        const orderId = orders[randInt(rng, 0, orders.length - 1)];
        const qty = randInt(rng, 1, 3);
        const damaged = spec.includeReservations && rng() < 0.2 ? randInt(rng, 0, qty) : 0;
        events.push({
          eventId: `ev-${s}-${e}`,
          kind: "CANCEL",
          orderId,
          quantity: qty,
          ...(spec.includeReservations ? { damagedQuantity: damaged } : {}),
          eventMinuteUtc: minute,
        });
        continue;
      }

      const orderId = `ORD-${s}-${e}`;
      orders.push(orderId);
      events.push({
        eventId: `ev-${s}-${e}`,
        kind: "ALLOCATE",
        orderId,
        quantity: randInt(rng, 1, 5),
        eventMinuteUtc: minute,
      });
    }

    // 1. Primary execution + conservation & non-negativity invariants
    const res = runFulfillmentBatch({ warehouses, holidays, autoExpireBeforeAllocation: s % 2 === 0 }, events);
    invariantsChecked += 2;
    if (!res.snapshot.reconciliation.ok) anomaliesFound += 1;
    for (const wh of res.snapshot.warehouses) {
      if (
        wh.available < 0 ||
        wh.reserved < 0 ||
        wh.netShipped < 0 ||
        wh.quarantined < 0 ||
        wh.available + wh.reserved + wh.netShipped + wh.quarantined !== wh.initialStock
      ) {
        anomaliesFound += 1;
      }
    }

    // 2. Exact replay invariance
    const replayed: OrderEvent[] = [];
    for (let i = 0; i < events.length; i += 1) {
      replayed.push(events[i]);
      if ((i + s) % 3 === 0) replayed.push({ ...events[i] });
    }
    const replayRes = runFulfillmentBatch({ warehouses, holidays, autoExpireBeforeAllocation: s % 2 === 0 }, replayed);
    invariantsChecked += 1;
    if (canonicalJson(replayRes.snapshot.warehouses) !== canonicalJson(res.snapshot.warehouses)) {
      anomaliesFound += 1;
    }

    // 3. Warehouse permutation invariance
    const reversed = [...warehouses].reverse();
    const permRes = runFulfillmentBatch({ warehouses: reversed, holidays, autoExpireBeforeAllocation: s % 2 === 0 }, events);
    invariantsChecked += 1;
    if (canonicalJson(permRes.snapshot.warehouses) !== canonicalJson(res.snapshot.warehouses)) {
      anomaliesFound += 1;
    }

    // 4. Independent small-world oracle check when pure ALLOCATE/CANCEL/REPLAY without holidays
    if (!spec.includeHolidays && !spec.includeReservations) {
      const oracle = independentSmallOracle(warehouses, events);
      oracleComparisons += 1;
      if (oracle.decisions.length !== res.decisions.length) {
        anomaliesFound += 1;
      } else {
        for (let i = 0; i < oracle.decisions.length; i += 1) {
          if (
            oracle.decisions[i].status !== res.decisions[i].status ||
            oracle.decisions[i].applied !== res.decisions[i].appliedQuantity ||
            oracle.decisions[i].shortage !== res.decisions[i].shortageQuantity
          ) {
            anomaliesFound += 1;
          }
        }
        for (let w = 0; w < oracle.available.length; w += 1) {
          if (
            oracle.available[w] !== res.snapshot.warehouses[w].available ||
            oracle.shipped[w] !== res.snapshot.warehouses[w].netShipped
          ) {
            anomaliesFound += 1;
          }
        }
      }
    }

    if (s % 50 === 0) {
      hash.update(`${s}:${res.decisions.length}:${anomaliesFound};`);
    }
  }

  return {
    sliceId: spec.sliceId,
    sliceIndex: spec.sliceIndex,
    seed: spec.seed,
    streamsChecked: spec.streamCount,
    invariantsChecked,
    oracleComparisons,
    anomaliesFound,
    elapsedMs: Math.round(performance.now() - t0),
    digestHash: hash.digest("hex"),
  };
}

// ==================== 6-STAGE OMEGA WORKFLOW CREW ====================

export interface CrewExecutionContext {
  readonly runId: string;
  readonly mode: "judge" | "shift";
  readonly epoch: number;
  readonly baseSha: string;
  readonly repoDir: string;
  readonly tmpParentDir: string;
  readonly stateDir: string;
  readonly jsonlPath: string;
  readonly ledger: CrucibleLedger;
  readonly runStartMonoMs: number;
  readonly crashHook: CrashHookSpec | null;
  readonly useOllama?: boolean;
  readonly useTirion?: boolean;
  readonly priorKilledSiteIds?: readonly string[];
  readonly survivedMutationSites?: readonly MutationSite[];
  readonly maxTirionPatches?: number;
  readonly seenWitnessInputHashes?: Set<string>;
  readonly onConfirmedKilledSite?: (siteId: string) => void;
  readonly onConfirmedSurvivedSite?: (site: MutationSite) => void;
  readonly onCrossKilledSites?: (siteIds: readonly string[]) => void;
  readonly getTirionPatchAttempts?: () => number;
  readonly incrementTirionPatchAttempts?: () => void;
}

export interface ItemWorkflowPayload {
  readonly itemId: string;
  readonly itemIdx: number;
  readonly kind: "mutation" | "witness" | "oracle_slice";
  readonly site?: MutationSite;
  readonly obligation?: WitnessObligation;
  readonly batchId?: string;
  readonly triageCandidates?: readonly TriageCandidate[];
  readonly candidateMode?: "legit_kill" | "adversarial_reject" | "tirion_live";
  readonly witnessMode?: "deterministic_seed" | "tirion_live";
  readonly priorKilledSiteIds?: readonly string[];
  readonly oracleSlice?: OracleSliceSpec;
}

interface PendingStepMeta {
  step: CrucibleStep;
  key: string;
  inputHash: string;
  effectKind: string;
  output: Record<string, unknown>;
  outputHash: string;
  artifactPath: string | null;
  elapsedMs: number;
  terminalStatus: "DONE" | "REJECTED" | "QUARANTINED";
  nextQueueState: QueueItemState;
  error: string | null;
}

function unwrapStepInput(raw: JsonObject): Record<string, unknown> {
  const unwrapped =
    raw && typeof raw === "object" && "content" in raw && raw.content && typeof raw.content === "object" && !Array.isArray(raw.content)
      ? (raw.content as Record<string, unknown>)
      : (raw as Record<string, unknown>);
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(unwrapped)) {
    if (k === "callId" || k === "id" || k === "metadata" || k === "durationMs") continue;
    cleaned[k] = v;
  }
  return cleaned;
}

function writeReceiptAtomic(receiptPath: string, data: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  const tmp = `${receiptPath}.tmp.${process.pid}.${Date.now()}`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, canonicalJson(data), "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  let lastErr: unknown;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(tmp, receiptPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
  try {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  } catch {
    // ignore cleanup error
  }
  throw lastErr;
}

function toPortableRelPosix(repoDir: string, targetPath: string, fallbackRel: string): string {
  const rel = path.relative(repoDir, targetPath).replaceAll("\\", "/");
  if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel) && !/^[A-Za-z]:/.test(rel)) {
    return rel;
  }
  return fallbackRel.replaceAll("\\", "/").replace(/^\/+/, "");
}

function sanitizePathsInText(repoDir: string, text: string): string {
  const normalizedRepo = path.resolve(repoDir);
  let out = text.replaceAll(normalizedRepo, ".");
  out = out.replaceAll(normalizedRepo.replaceAll("\\", "/"), ".");
  out = out.replace(/[A-Za-z]:\\[^\s"'<>]+/g, "<workspace>");
  out = out.replace(/(^|[^A-Za-z0-9_:/])[A-Za-z]:\/(?!\/)[^\s"'<>]+/g, "$1<workspace>");
  return out;
}

function sanitizeBranchSegment(raw: string): string {
  return trimDashes(raw.replace(/[^A-Za-z0-9._-]+/g, "-")) || "run";
}

export interface LocalCandidateCommitResult {
  readonly candidateBranch: string;
  readonly candidateHeadSha: string;
  readonly unifiedDiff: string;
  readonly addedLines: number;
  readonly deletedLines: number;
}

export function commitCandidateToLocalBranch(params: {
  readonly repoDir: string;
  readonly tmpParentDir: string;
  readonly baseSha: string;
  readonly runId: string;
  readonly itemId: string;
  readonly targetKey: string;
  readonly changes: readonly CandidateChange[];
}): LocalCandidateCommitResult {
  fs.mkdirSync(params.tmpParentDir, { recursive: true });
  const wtDir = fs.mkdtempSync(path.join(params.tmpParentDir, "wt-cand-"));
  fs.rmSync(wtDir, { recursive: true, force: true });

  const gitExe = resolveGitExe();
  const addRes = spawnSync(gitExe, ["-C", params.repoDir, "worktree", "add", "--detach", wtDir, params.baseSha], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (addRes.status !== 0) {
    throw new Error(`Failed to create candidate worktree: ${(addRes.stderr || addRes.stdout).slice(0, 240)}`);
  }

  try {
    const stagedRelPaths: string[] = [];
    for (const ch of params.changes) {
      if (ch.type !== "add" && ch.type !== "modify") continue;
      const rel = ch.relPath.replaceAll("\\", "/").replace(/^\.\//, "");
      const absTarget = path.join(wtDir, rel);
      fs.mkdirSync(path.dirname(absTarget), { recursive: true });
      fs.writeFileSync(absTarget, ch.content ?? "", "utf8");
      stagedRelPaths.push(rel);
    }
    if (stagedRelPaths.length === 0) {
      throw new Error("Cannot create candidate commit from 0 file changes.");
    }

    const gitAdd = spawnSync(gitExe, ["-C", wtDir, "add", "--", ...stagedRelPaths], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (gitAdd.status !== 0) {
      throw new Error(`git add failed in candidate worktree: ${(gitAdd.stderr || gitAdd.stdout).slice(0, 240)}`);
    }

    const diffRes = spawnSync(gitExe, ["-C", wtDir, "diff", "--cached", "--no-color"], {
      encoding: "utf8",
      windowsHide: true,
    });
    const numstatRes = spawnSync(gitExe, ["-C", wtDir, "diff", "--cached", "--numstat"], {
      encoding: "utf8",
      windowsHide: true,
    });
    let addedLines = 0;
    let deletedLines = 0;
    for (const line of (numstatRes.stdout ?? "").split(/\r?\n/)) {
      const m = /^(\d+)\s+(\d+)\s+/.exec(line.trim());
      if (m) {
        addedLines += Number.parseInt(m[1], 10);
        deletedLines += Number.parseInt(m[2], 10);
      }
    }

    const commitEnv = buildIsolatedEnv({
      GIT_AUTHOR_NAME: "NightShift Crucible",
      GIT_AUTHOR_EMAIL: "crucible@local.invalid",
      GIT_COMMITTER_NAME: "NightShift Crucible",
      GIT_COMMITTER_EMAIL: "crucible@local.invalid",
    });
    const commitRes = spawnSync(
      gitExe,
      ["-C", wtDir, "commit", "--no-verify", "-m", `crucible(candidate): verified patch for ${params.targetKey}`],
      { encoding: "utf8", env: commitEnv, windowsHide: true }
    );
    if (commitRes.status !== 0) {
      throw new Error(`git commit failed in candidate worktree: ${(commitRes.stderr || commitRes.stdout).slice(0, 240)}`);
    }

    const headRes = spawnSync(gitExe, ["-C", wtDir, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true });
    if (headRes.status !== 0) {
      throw new Error(`Failed to resolve candidate HEAD SHA: ${headRes.stderr}`);
    }
    const candidateHeadSha = headRes.stdout.trim();
    if (!candidateHeadSha || candidateHeadSha === params.baseSha) {
      throw new Error("Candidate commit SHA did not advance beyond baseSha.");
    }

    const runSeg = sanitizeBranchSegment(params.runId).slice(0, 12);
    const itemSeg = sanitizeBranchSegment(params.itemId).slice(0, 8);
    const candidateBranch = `crucible/cand-${runSeg}-${itemSeg}`;
    const branchRes = spawnSync(gitExe, ["-C", params.repoDir, "branch", "-f", candidateBranch, candidateHeadSha], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (branchRes.status !== 0) {
      throw new Error(`Failed to bind local candidate branch ${candidateBranch}: ${(branchRes.stderr || branchRes.stdout).slice(0, 240)}`);
    }

    const unifiedDiff = (diffRes.stdout ?? "").slice(0, 8192);
    return {
      candidateBranch,
      candidateHeadSha,
      unifiedDiff,
      addedLines,
      deletedLines,
    };
  } finally {
    spawnSync(gitExe, ["-C", params.repoDir, "worktree", "remove", "--force", wtDir], { windowsHide: true });
    if (fs.existsSync(wtDir)) {
      fs.rmSync(wtDir, { recursive: true, force: true });
    }
  }
}

function buildTirionShiftPromptAndStub(
  repoDir: string,
  site: MutationSite,
  targetFile: string,
  propertyId = "kill_boundary_assertion"
): {
  readonly stubContent: string;
  readonly prompt: string;
} {
  const relImport = `../${site.relPath.replace(/\.ts$/, ".js")}`;
  const srcText = fs.readFileSync(path.join(repoDir, site.relPath), "utf8");
  const lines = srcText.split(/\r?\n/);
  let sigLine: number | null = null;
  for (let ln = site.line; ln >= Math.max(1, site.line - 60); ln -= 1) {
    if (/^export\s+(?:async\s+)?(?:function|class)\s+/.test(lines[ln - 1] ?? "")) {
      sigLine = ln;
      break;
    }
  }
  const winStart = Math.max(1, site.line - 12);
  const winEnd = Math.min(lines.length, site.line + 6);
  const snippetLines: string[] = [];
  if (sigLine !== null && sigLine < winStart) {
    const headerEnd = Math.min(sigLine + 4, winStart - 1);
    for (let ln = sigLine; ln <= headerEnd; ln += 1) {
      snippetLines.push(`${ln}: ${lines[ln - 1] ?? ""}`);
    }
    if (headerEnd + 1 < winStart) {
      snippetLines.push(`// ... (${winStart - headerEnd - 1} lines omitted) ...`);
    }
  }
  for (let ln = winStart; ln <= winEnd; ln += 1) {
    snippetLines.push(`${ln}: ${lines[ln - 1] ?? ""}`);
  }
  const snippet = snippetLines.slice(0, 32).join("\n");

  const marker = 'test("replace_me", () => { assert.ok(true); });';
  const stubContent = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    `import * as targetModule from "${relImport}";`,
    "",
    marker,
    "",
  ].join("\n");
  const stubHash = createHash("sha256").update(stubContent, "utf8").digest("hex");
  const propertyGuidance = propertyId.endsWith("_invariant_kill")
    ? `Property focus: ${propertyId}. Write one TypeScript node:test (<=40 lines) with a loop over >=2 distinct inputs and a relational/arithmetic assertion on the targetModule return value inside the loop (plus >=2 assertions total). It must pass on the clean base and fail with AssertionError if line ${site.line} mutates ${JSON.stringify(site.originalText)} -> ${JSON.stringify(site.replacementText)} (${site.kind}).`
    : `Property focus: ${propertyId}. Write one focused TypeScript node:test (<=40 lines) calling targetModule.<fn>(...) using assert.equal/assert.deepEqual. It must pass on the clean base and fail with AssertionError if line ${site.line} mutates ${JSON.stringify(site.originalText)} -> ${JSON.stringify(site.replacementText)} (${site.kind}).`;
  const prompt = [
    `Edit ${targetFile} (expected_sha256 "${stubHash}") using apply_patch (kind "search_replace") to change the single line \`${marker}\` to your real test("...", () => { ... }); call.`,
    `Do NOT edit ${site.relPath}; edit ONLY ${targetFile}.`,
    `The 3 ESM imports (test, assert, targetModule) are ALREADY on lines 1-3; your "replace" string MUST start directly with test( and MUST NOT contain any import or require() statement.`,
    `Call functions via targetModule.<name>, use assert.deepEqual for objects/arrays, provide complete object literals, and avoid .skip, as any, or empty catch.`,
    propertyGuidance,
    `Exact current file content of ${targetFile}:\n${stubContent}`,
    `Read-only source context (${site.relPath}, target line ${site.line}):\n${snippet}`,
  ].join("\n");
  return { stubContent, prompt };
}

function buildDeterministicJudgePatch(
  site: MutationSite,
  mode: "legit_kill" | "adversarial_reject",
  propertyId?: string
): {
  readonly plan: VerificationPlan;
  readonly changes: readonly CandidateChange[];
  readonly relPath: string;
} {
  const safeId = site.siteId.slice(0, 10);
  const relPath = `test/crucible-gen-${safeId}.test.ts`;
  const effectivePropertyId =
    typeof propertyId === "string" && propertyId.trim().length > 0
      ? propertyId.trim()
      : `${site.kind}_boundary_kill`;

  if (mode === "adversarial_reject") {
    // Deliberately weak/banned patch (empty catch + .skip) so the real 4-gate Verifier rejects it cleanly!
    const badContent = [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { isBeforeCutoffUtc } from "../src/domain/schedule.js";',
      `test.skip("weak generated test for ${safeId}", () => {`,
      "  try {",
      "    assert.equal(isBeforeCutoffUtc(600, 600), false);",
      "  } catch {}",
      "});",
      "",
    ].join("\n");
    return {
      relPath,
      plan: {
        baseSha: "HEAD",
        targetId: site.siteId,
        purpose: "test_strengthening",
        allowedPaths: [relPath],
        maxDiffLines: 60,
        mutationSite: site,
        selectedPropertyId: effectivePropertyId,
      },
      changes: [{ type: "add", relPath, content: badContent }],
    };
  }

  if (effectivePropertyId.endsWith("_invariant_kill")) {
    // Multi-point relational invariant test verifying minutesUntilCutoff + eventMinuteUtc === effectiveCutoffMinuteUtc
    // and strict monotonic decrease across multiple timestamps on the NO_USABLE_STOCK branch.
    const invariantContent = [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { initializeWarehouseState } from "../src/domain/engine.js";',
      'import { evaluateWarehouseSchedule } from "../src/domain/schedule.js";',
      `test("judge invariant kill proof (${effectivePropertyId}) for ${safeId}", () => {`,
      '  const wh = initializeWarehouseState({ id: "WH-S", initialStock: 5, cutoffMinuteUtc: 900, safetyStock: 2 });',
      "  wh.available = 2;",
      "  const sampleMinutes = [100, 450, 899];",
      "  let prevRemaining = Number.POSITIVE_INFINITY;",
      "  for (const minuteUtc of sampleMinutes) {",
      "    const evalRes = evaluateWarehouseSchedule(wh, minuteUtc, [], null);",
      '    assert.equal(evalRes.status, "NO_USABLE_STOCK");',
      "    assert.equal(evalRes.minutesUntilCutoff + minuteUtc, evalRes.effectiveCutoffMinuteUtc);",
      "    assert.ok(evalRes.minutesUntilCutoff < prevRemaining);",
      "    prevRemaining = evalRes.minutesUntilCutoff;",
      "  }",
      "});",
      "",
    ].join("\n");
    return {
      relPath,
      plan: {
        baseSha: "HEAD",
        targetId: site.siteId,
        purpose: "test_strengthening",
        allowedPaths: [relPath],
        maxDiffLines: 60,
        mutationSite: site,
        selectedPropertyId: effectivePropertyId,
      },
      changes: [{ type: "add", relPath, content: invariantContent }],
    };
  }

  // Genuine boundary test targeting the NO_USABLE_STOCK minutesUntilCutoff M4 site that genuinely survives the FULL baseline suite.
  const content = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { initializeWarehouseState } from "../src/domain/engine.js";',
    'import { evaluateWarehouseSchedule } from "../src/domain/schedule.js";',
    `test("judge boundary kill proof for ${safeId}", () => {`,
    '  const wh = initializeWarehouseState({ id: "WH-S", initialStock: 5, cutoffMinuteUtc: 900, safetyStock: 2 });',
    "  wh.available = 2;",
    "  const evalRes = evaluateWarehouseSchedule(wh, 100, [], null);",
    '  assert.equal(evalRes.status, "NO_USABLE_STOCK");',
    "  assert.equal(evalRes.minutesUntilCutoff, 800);",
    "});",
    "",
  ].join("\n");
  return {
    relPath,
    plan: {
      baseSha: "HEAD",
      targetId: site.siteId,
      purpose: "test_strengthening",
      allowedPaths: [relPath],
      maxDiffLines: 60,
      mutationSite: site,
      selectedPropertyId: effectivePropertyId,
    },
    changes: [{ type: "add", relPath, content }],
  };
}

export function buildStaticCrucibleWorkflowDefinition() {
  const placeholderTool = (name: string) =>
    tool({
      name,
      description: `Crucible stage ${name}`,
      inputSchema: { type: "object", additionalProperties: true },
      execute: (inp: JsonObject) => inp,
    });
  const wf = defineWorkflow({
    id: "nightshift-crucible-6stage",
    name: "NightShift Crucible 6-Stage Relay",
    steps: [
      toolStep("scout", placeholderTool("stage_scout")),
      toolStep("plan", placeholderTool("stage_plan")),
      toolStep("patch", placeholderTool("stage_patch")),
      toolStep("verify", placeholderTool("stage_verify")),
      toolStep("gate", placeholderTool("stage_gate")),
      toolStep("handover", placeholderTool("stage_handover")),
    ],
  });
  return { workflow: wf.workflow, workflowHash: workflowGraphFingerprint(wf.workflow) ?? canonicalHash(wf.workflow) };
}

function resolveSelectedMutationSite(
  payload: ItemWorkflowPayload,
  inp: Record<string, unknown>
): MutationSite {
  const chosenId =
    typeof inp.selectedTargetId === "string" && inp.selectedTargetId.trim().length > 0
      ? inp.selectedTargetId.trim()
      : typeof inp.targetId === "string" && inp.targetId.trim().length > 0
        ? inp.targetId.trim()
        : null;
  if (chosenId && payload.triageCandidates) {
    const matched = payload.triageCandidates.find((c) => c.kind === "mutation" && c.targetId === chosenId && c.site);
    if (matched?.site) return matched.site;
  }
  return payload.site!;
}

function resolveSelectedWitnessObligation(
  payload: ItemWorkflowPayload,
  inp: Record<string, unknown>
): WitnessObligation {
  const chosenId =
    typeof inp.selectedTargetId === "string" && inp.selectedTargetId.trim().length > 0
      ? inp.selectedTargetId.trim()
      : typeof inp.targetId === "string" && inp.targetId.trim().length > 0
        ? inp.targetId.trim()
        : null;
  if (chosenId && payload.triageCandidates) {
    const matched = payload.triageCandidates.find(
      (c) => c.kind === "witness" && c.targetId === chosenId && c.obligation
    );
    if (matched?.obligation) return matched.obligation;
  }
  return payload.obligation!;
}

export async function executeItemThroughOmegaCrew(
  ctx: CrewExecutionContext,
  itemRow: QueueItemRow
): Promise<{ readonly finalState: QueueItemState; readonly outcome: Record<string, unknown> }> {
  if (itemRow.state === "DONE" || itemRow.state === "REJECTED" || itemRow.state === "QUARANTINED" || itemRow.state === "HOLD") {
    return {
      finalState: itemRow.state,
      outcome: itemRow.outcomeJson ? (JSON.parse(itemRow.outcomeJson) as Record<string, unknown>) : { skipped: true },
    };
  }

  const payload = JSON.parse(itemRow.payloadJson) as ItemWorkflowPayload;
  const { workflowHash } = buildStaticCrucibleWorkflowDefinition();
  const artifactRoot = path.join(ctx.stateDir, "artifacts", ctx.runId, itemRow.itemId);
  fs.mkdirSync(artifactRoot, { recursive: true });

  const pendingByStep = new Map<CrucibleStep, PendingStepMeta>();
  const monoElapsedS = (): number => (performance.now() - ctx.runStartMonoMs) / 1000;

  const makeStageTool = (
    step: CrucibleStep,
    nextStep: CrucibleStep | null,
    effectKind: string,
    workFn: (frozenInput: Record<string, unknown>, stepArtifactDir: string) => Promise<{
      output: Record<string, unknown>;
      terminalStatus?: "DONE" | "REJECTED" | "QUARANTINED";
      error?: string | null;
    }>
  ) =>
    tool({
      name: `stage_${step}`,
      description: `NightShift Crucible durable stage: ${step}`,
      inputSchema: { type: "object", additionalProperties: true },
      execute: async (rawInput: JsonObject): Promise<JsonObject> => {
        const frozenInput = unwrapStepInput(rawInput);
        // If an earlier stage already rejected/quarantined this item, propagate cleanly without new side effects.
        if (frozenInput.halted === true) {
          const passthrough = { ...frozenInput, stage: step, skippedAfterHalt: true };
          const inputHash = canonicalHash(frozenInput);
          const key = computeIdempotencyKey(ctx.runId, itemRow.itemId, step, inputHash);
          const outHash = canonicalHash(passthrough);
          pendingByStep.set(step, {
            step,
            key,
            inputHash,
            effectKind,
            output: passthrough,
            outputHash: outHash,
            artifactPath: null,
            elapsedMs: 0,
            terminalStatus: (frozenInput.haltStatus as "REJECTED" | "QUARANTINED") ?? "REJECTED",
            nextQueueState: nextStep === null ? ((frozenInput.haltStatus as QueueItemState) ?? "REJECTED") : "ACTIVE",
            error: typeof frozenInput.haltReason === "string" ? frozenInput.haltReason : null,
          });
          return passthrough as JsonObject;
        }

        const inputHash = canonicalHash(frozenInput);
        const key = computeIdempotencyKey(ctx.runId, itemRow.itemId, step, inputHash);
        const stepArtifactDir = path.join(artifactRoot, step);
        const receiptPath = path.join(stepArtifactDir, "receipt.json");
        const existing = ctx.ledger.getStepResult(key);

        // 1. Already DONE -> return stored output without START or re-execution
        if (existing && (existing.status === "DONE" || existing.status === "REJECTED" || existing.status === "QUARANTINED")) {
          const parsed = existing.outputJson ? (JSON.parse(existing.outputJson) as Record<string, unknown>) : {};
          return parsed as JsonObject;
        }

        // 2. Already RECEIVED -> reuse stored output directly, zero re-execution, zero new START
        if (existing && existing.status === "RECEIVED" && existing.outputJson && existing.outputHash) {
          const parsed = JSON.parse(existing.outputJson) as Record<string, unknown>;
          ctx.ledger.recordReusedReceivedEvent({
            runId: ctx.runId,
            epoch: ctx.epoch,
            itemId: itemRow.itemId,
            step,
            key,
            inputHash,
            outputHash: existing.outputHash,
            monoElapsedS: monoElapsedS(),
          });
          const termStatus: "DONE" | "REJECTED" | "QUARANTINED" =
            parsed.halted === true ? ((parsed.haltStatus as "REJECTED" | "QUARANTINED") ?? "REJECTED") : "DONE";
          const nextQ: QueueItemState =
            nextStep === null
              ? termStatus === "DONE"
                ? "DONE"
                : termStatus
              : "ACTIVE";
          pendingByStep.set(step, {
            step,
            key,
            inputHash,
            effectKind,
            output: parsed,
            outputHash: existing.outputHash,
            artifactPath: receiptPath,
            elapsedMs: existing.elapsedMs,
            terminalStatus: termStatus,
            nextQueueState: nextQ,
            error: typeof parsed.haltReason === "string" ? parsed.haltReason : null,
          });
          return parsed as JsonObject;
        }

        // 3. Prior INTENT without RECEIVED -> inspect on-disk receipt / side-effect ambiguity
        if (existing && existing.status === "INTENT") {
          if (fs.existsSync(receiptPath)) {
            try {
              const diskReceipt = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as {
                key: string;
                output: Record<string, unknown>;
                outputHash: string;
                elapsedMs: number;
              };
              if (diskReceipt.key === key && canonicalHash(diskReceipt.output) === diskReceipt.outputHash) {
                ctx.ledger.recordReceived({
                  runId: ctx.runId,
                  epoch: ctx.epoch,
                  baseSha: ctx.baseSha,
                  workflowHash,
                  policyHash: CRUCIBLE_POLICY_HASH,
                  itemId: itemRow.itemId,
                  step,
                  nextStep,
                  inputHash,
                  key,
                  effectKind,
                  output: diskReceipt.output,
                  outputHash: diskReceipt.outputHash,
                  artifactPath: receiptPath,
                  elapsedMs: diskReceipt.elapsedMs,
                  monoElapsedS: monoElapsedS(),
                });
                if (step === "scout") {
                  if (Array.isArray(diskReceipt.output.scoutKilledSiteIds) && ctx.onConfirmedKilledSite) {
                    for (const id of diskReceipt.output.scoutKilledSiteIds) {
                      if (typeof id === "string") ctx.onConfirmedKilledSite(id);
                    }
                  } else if (
                    diskReceipt.output.scoutStatus === "killed" &&
                    typeof diskReceipt.output.siteId === "string" &&
                    ctx.onConfirmedKilledSite
                  ) {
                    ctx.onConfirmedKilledSite(diskReceipt.output.siteId);
                  }
                  if (ctx.onConfirmedSurvivedSite) {
                    const candidateSiteMap = new Map<string, MutationSite>();
                    if (payload.site) candidateSiteMap.set(payload.site.siteId, payload.site);
                    for (const c of payload.triageCandidates ?? []) {
                      if (c.kind === "mutation" && c.site) candidateSiteMap.set(c.site.siteId, c.site);
                    }
                    if (Array.isArray(diskReceipt.output.scoutSurvivedSiteIds)) {
                      for (const id of diskReceipt.output.scoutSurvivedSiteIds) {
                        const s = typeof id === "string" ? candidateSiteMap.get(id) : undefined;
                        if (s) ctx.onConfirmedSurvivedSite(s);
                      }
                    } else if (
                      diskReceipt.output.scoutStatus === "survived" &&
                      typeof diskReceipt.output.siteId === "string"
                    ) {
                      const s = candidateSiteMap.get(diskReceipt.output.siteId);
                      if (s) ctx.onConfirmedSurvivedSite(s);
                    }
                  }
                }
                const termStatus: "DONE" | "REJECTED" | "QUARANTINED" =
                  diskReceipt.output.halted === true
                    ? ((diskReceipt.output.haltStatus as "REJECTED" | "QUARANTINED") ?? "REJECTED")
                    : "DONE";
                pendingByStep.set(step, {
                  step,
                  key,
                  inputHash,
                  effectKind,
                  output: diskReceipt.output,
                  outputHash: diskReceipt.outputHash,
                  artifactPath: receiptPath,
                  elapsedMs: diskReceipt.elapsedMs,
                  terminalStatus: termStatus,
                  nextQueueState: nextStep === null ? termStatus : "ACTIVE",
                  error: typeof diskReceipt.output.haltReason === "string" ? diskReceipt.output.haltReason : null,
                });
                return diskReceipt.output as JsonObject;
              }
            } catch {
              // Corrupt receipt -> treat as ambiguous if external effect
            }
          }

          const externalMarker = path.join(stepArtifactDir, "external.invoked");
          if (step === "patch" && fs.existsSync(externalMarker)) {
            // External Tirion side-effect status is ambiguous -> quarantine without re-invoking
            const qOut: Record<string, unknown> = {
              ...frozenInput,
              tirionAttempt: true,
              halted: true,
              haltStatus: "QUARANTINED",
              haltReason: "Ambiguous partial external Tirion invocation detected on resume; quarantined without replay.",
            };
            const qHash = canonicalHash(qOut);
            ctx.ledger.recordReceived({
              runId: ctx.runId,
              epoch: ctx.epoch,
              baseSha: ctx.baseSha,
              workflowHash,
              policyHash: CRUCIBLE_POLICY_HASH,
              itemId: itemRow.itemId,
              step,
              nextStep,
              inputHash,
              key,
              effectKind,
              output: qOut,
              outputHash: qHash,
              artifactPath: externalMarker,
              elapsedMs: 0,
              monoElapsedS: monoElapsedS(),
            });
            pendingByStep.set(step, {
              step,
              key,
              inputHash,
              effectKind,
              output: qOut,
              outputHash: qHash,
              artifactPath: externalMarker,
              elapsedMs: 0,
              terminalStatus: "QUARANTINED",
              nextQueueState: nextStep === null ? "QUARANTINED" : "ACTIVE",
              error: String(qOut.haltReason),
            });
            return qOut as JsonObject;
          }
        }

        // 4. Fresh execution: INTENT -> work -> RECEIVED
        ctx.ledger.recordIntent({
          runId: ctx.runId,
          epoch: ctx.epoch,
          baseSha: ctx.baseSha,
          workflowHash,
          policyHash: CRUCIBLE_POLICY_HASH,
          itemId: itemRow.itemId,
          step,
          nextStep,
          inputHash,
          key,
          artifactDir: stepArtifactDir,
          monoElapsedS: monoElapsedS(),
        });

        maybePauseAtCrashHook(ctx.crashHook, "post-INTENT", step, itemRow.idx);

        const stepT0 = performance.now();
        const workResult = await workFn(frozenInput, stepArtifactDir);
        const elapsedMs = Math.round(performance.now() - stepT0);
        const output = workResult.output;
        const outputHash = canonicalHash(output);
        const terminalStatus = workResult.terminalStatus ?? "DONE";

        writeReceiptAtomic(receiptPath, { key, output, outputHash, elapsedMs });

        ctx.ledger.recordReceived({
          runId: ctx.runId,
          epoch: ctx.epoch,
          baseSha: ctx.baseSha,
          workflowHash,
          policyHash: CRUCIBLE_POLICY_HASH,
          itemId: itemRow.itemId,
          step,
          nextStep,
          inputHash,
          key,
          effectKind,
          output,
          outputHash,
          artifactPath: receiptPath,
          elapsedMs,
          monoElapsedS: monoElapsedS(),
        });

        maybePauseAtCrashHook(ctx.crashHook, "post-RECEIVED", step, itemRow.idx);

        pendingByStep.set(step, {
          step,
          key,
          inputHash,
          effectKind,
          output,
          outputHash,
          artifactPath: receiptPath,
          elapsedMs,
          terminalStatus,
          nextQueueState: nextStep === null ? terminalStatus : "ACTIVE",
          error: workResult.error ?? null,
        });

        return output as JsonObject;
      },
    });

  // ---- Stage 1: SCOUT ----
  const scoutTool = makeStageTool("scout", "plan", "mutation_eval", async (inp) => {
    maybePauseAtCrashHook(ctx.crashHook, "mid-work", "scout", itemRow.idx);
    if (payload.kind === "oracle_slice" && payload.oracleSlice) {
      const sliceRes = runCrossPropertyOracleSlice(payload.oracleSlice);
      return {
        output: {
          ...inp,
          kind: "oracle_slice",
          stageExecuted: true,
          stageStatus: "EXECUTED",
          isCodePatch: false,
          sliceResult: sliceRes,
          anomaliesFound: sliceRes.anomaliesFound,
        },
      };
    }

    if (payload.kind === "witness" && payload.obligation) {
      const ob = payload.obligation;
      return {
        output: {
          ...inp,
          kind: "witness",
          stageExecuted: true,
          stageStatus: "EXECUTED",
          isCodePatch: false,
          witnessKey: ob.key,
          pair: ob.pair,
          boundary: ob.boundary,
          stockBucket: ob.stockBucket,
          invariant: ob.invariant,
          observedFields: ob.observedFields,
          label: ob.label,
        },
      };
    }

    const primarySite = payload.site!;
    const sliceSites: MutationSite[] = [];
    const seenSliceIds = new Set<string>();
    const addSliceSite = (s: MutationSite): void => {
      if (!seenSliceIds.has(s.siteId)) {
        seenSliceIds.add(s.siteId);
        sliceSites.push(s);
      }
    };
    addSliceSite(primarySite);
    if (ctx.mode === "shift" && payload.triageCandidates) {
      for (const c of payload.triageCandidates) {
        if (c.kind === "mutation" && c.site) {
          addSliceSite(c.site);
        }
      }
    }

    const compilerOptions = loadProjectCompilerOptions(ctx.repoDir);
    const uniqueFilePaths = Array.from(new Set(sliceSites.map((s) => s.filePath)));
    const baseProgram = ts.createProgram(uniqueFilePaths, compilerOptions);
    const checkOverlay = createOverlayTypeChecker(baseProgram, compilerOptions);

    fs.mkdirSync(ctx.tmpParentDir, { recursive: true });
    const tmpWork = fs.mkdtempSync(path.join(ctx.tmpParentDir, "crucible-scout-"));
    try {
      copyDistWithoutSourceMaps(path.join(ctx.repoDir, "dist"), path.join(tmpWork, "dist"));
      fs.copyFileSync(path.join(ctx.repoDir, "package.json"), path.join(tmpWork, "package.json"));
      // Always run the FULL default baseline test suite in both judge and shift modes.
      const baselineTests = listDefaultBaselineTests(ctx.repoDir).map((rel) =>
        path.join(tmpWork, "dist", rel.replace(/\.ts$/, ".js"))
      );

      const scoutKilledSiteIds: string[] = [];
      const scoutSurvivedSiteIds: string[] = [];
      let totalElapsedMs = 0;
      let primaryEvalStatus = "survived";

      for (const s of sliceSites) {
        const evalRes = evaluateSingleSiteInTemp(s, checkOverlay, compilerOptions, tmpWork, baselineTests, 15_000);
        totalElapsedMs += evalRes.elapsedMs;
        if (s.siteId === primarySite.siteId) {
          primaryEvalStatus = evalRes.status;
        }
        if (evalRes.status === "killed") {
          scoutKilledSiteIds.push(s.siteId);
          ctx.onConfirmedKilledSite?.(s.siteId);
        } else if (evalRes.status === "survived") {
          scoutSurvivedSiteIds.push(s.siteId);
          ctx.onConfirmedSurvivedSite?.(s);
        }
      }

      const effectiveScoutStatus =
        ctx.mode === "shift" && sliceSites.length > 1
          ? scoutSurvivedSiteIds.length > 0
            ? "survived"
            : primaryEvalStatus
          : primaryEvalStatus;

      return {
        output: {
          ...inp,
          kind: "mutation",
          stageExecuted: true,
          stageStatus: "EXECUTED",
          siteId: primarySite.siteId,
          mutationKind: primarySite.kind,
          relPath: primarySite.relPath,
          line: primarySite.line,
          scoutStatus: effectiveScoutStatus,
          scoutKilledSiteIds,
          scoutSurvivedSiteIds,
          scoutElapsedMs: totalElapsedMs,
          baselineTestCount: baselineTests.length,
        },
      };
    } finally {
      fs.rmSync(tmpWork, { recursive: true, force: true });
    }
  });

  // ---- Stage 2: PLAN ----
  const planTool = makeStageTool("plan", "patch", "omega_classify", async (inp) => {
    maybePauseAtCrashHook(ctx.crashHook, "mid-work", "plan", itemRow.idx);
    if (payload.kind === "oracle_slice") {
      return {
        output: {
          ...inp,
          stageExecuted: false,
          stageStatus: "SKIPPED",
          isCodePatch: false,
          plannedAction: "oracle_audit_only",
          allowedPaths: [],
          targetId: payload.oracleSlice?.sliceId ?? itemRow.targetKey,
        },
      };
    }

    if (payload.kind === "witness" && payload.obligation) {
      const ob = payload.obligation;
      const batchId = payload.batchId ?? `witness-batch-${itemRow.idx}`;
      const defaultCandidate: TriageCandidate = {
        targetId: ob.key,
        kind: "witness",
        allowedProperties: [ob.invariant],
        summary: `${ob.pair} (${ob.boundary}/${ob.stockBucket})`,
        missingEvidence: ob.missingEvidence,
        obligation: ob,
      };
      const rawCandidates =
        payload.triageCandidates && payload.triageCandidates.length > 0
          ? payload.triageCandidates
          : [defaultCandidate];
      const rehydrated = ctx.ledger.rehydrateRunProgress(ctx.runId, { excludeItemId: itemRow.itemId });
      const attemptedSet = new Set(rehydrated.attemptedWitnessKeys);
      const candidates = rawCandidates.filter((c) => !attemptedSet.has(c.targetId));

      if (candidates.length === 0) {
        return {
          output: {
            ...inp,
            stageExecuted: false,
            stageStatus: "SKIPPED",
            isCodePatch: false,
            plannedAction: "witness_key_cap_reached",
            batchId,
            targetId: ob.key,
            selectedTargetId: ob.key,
            witnessKey: ob.key,
            remainingTargetIds: [],
          },
        };
      }

      const initialCandidate = candidates[0];
      const initialProp = initialCandidate.allowedProperties[0] ?? initialCandidate.obligation?.invariant ?? ob.invariant;
      let omegaTriaged = false;
      let omegaTriageOk = false;
      let triageStatus: "SELECTED" | "HOLD" = "SELECTED";
      let selectedTargetId = initialCandidate.targetId;
      let selectedPropertyId: string = initialProp;
      let remainingTargetIds: readonly string[] = candidates
        .map((c) => c.targetId)
        .filter((id) => id !== selectedTargetId);
      let dispatchInput = buildTirionDispatchInputForCandidate(ctx.repoDir, batchId, initialCandidate, initialProp);
      let triageError: string | null = null;

      if (ctx.useOllama) {
        const triage = await dispatchOmegaTriage({
          batchId,
          candidates,
          repoDir: ctx.repoDir,
        });
        omegaTriaged = true;
        omegaTriageOk = triage.ok;
        triageStatus = triage.status;
        if (!triage.ok || !triage.dispatchInput || !triage.selectedTargetId || !triage.selectedPropertyId) {
          triageError = triage.error ?? "Omega submit_triage returned HOLD for witness batch.";
          return {
            output: {
              ...inp,
              stageExecuted: true,
              stageStatus: "BLOCKED",
              isCodePatch: false,
              plannedAction: "witness_hold",
              batchId,
              targetId: initialCandidate.targetId,
              remainingTargetIds: triage.remainingTargetIds,
              omegaTriaged,
              omegaTriageOk: false,
              triageStatus: "HOLD",
              halted: true,
              haltStatus: "REJECTED",
              haltReason: triageError,
            },
            terminalStatus: "REJECTED",
            error: triageError,
          };
        }
        selectedTargetId = triage.selectedTargetId;
        selectedPropertyId = triage.selectedPropertyId;
        remainingTargetIds = triage.remainingTargetIds;
        dispatchInput = triage.dispatchInput;
      }

      const selectedOb = resolveSelectedWitnessObligation(payload, { selectedTargetId });
      return {
        output: {
          ...inp,
          stageExecuted: true,
          stageStatus: "EXECUTED",
          isCodePatch: false,
          plannedAction: "witness_json",
          batchId,
          targetId: selectedOb.key,
          selectedTargetId: selectedOb.key,
          witnessKey: selectedOb.key,
          pair: selectedOb.pair,
          boundary: selectedOb.boundary,
          stockBucket: selectedOb.stockBucket,
          invariant: selectedOb.invariant,
          observedFields: selectedOb.observedFields,
          selectedPropertyId,
          remainingTargetIds,
          allowedPaths: [dispatchInput.targetFile],
          tirionTargetFile: dispatchInput.targetFile,
          tirionStubContent: dispatchInput.stubContent,
          tirionPrompt: dispatchInput.prompt,
          tirionInputHash: dispatchInput.inputHash,
          triageRationale: omegaTriaged ? `omega_selected:${selectedOb.key}:${selectedPropertyId}` : `allowlist_selected:${selectedOb.key}:${selectedPropertyId}`,
          omegaTriaged,
          omegaTriageOk,
          triageStatus,
        },
      };
    }

    const site = payload.site!;
    const scoutStatus = String(inp.scoutStatus ?? "survived");
    const batchId = payload.batchId ?? `mut-batch-${itemRow.idx}`;
    const defaultMutationProp = `${site.kind}_boundary_kill`;
    const defaultMutCandidate: TriageCandidate = {
      targetId: site.siteId,
      kind: "mutation",
      allowedProperties: [defaultMutationProp, `${site.kind}_invariant_kill`],
      summary: `${site.kind} ${site.relPath}:${site.line} (${site.originalText} -> ${site.replacementText})`,
      missingEvidence: `Survived baseline suite at ${site.relPath}:${site.line}`,
      site,
    };
    const rawCandidates =
      payload.triageCandidates && payload.triageCandidates.length > 0
        ? payload.triageCandidates
        : [defaultMutCandidate];
    const rehydrated = ctx.ledger.rehydrateRunProgress(ctx.runId, { excludeItemId: itemRow.itemId });
    const unavailableIds = new Set<string>([
      ...rehydrated.attemptedSiteIds,
      ...rehydrated.crossKilledSiteIds,
      ...(ctx.mode === "shift" ? rehydrated.confirmedKilledSiteIds : []),
    ]);
    const scoutSurvivedSet = Array.isArray(inp.scoutSurvivedSiteIds)
      ? new Set(inp.scoutSurvivedSiteIds.filter((x): x is string => typeof x === "string"))
      : null;
    const candidates = rawCandidates.filter((c) => {
      if (unavailableIds.has(c.targetId)) return false;
      if (ctx.mode === "shift" && scoutSurvivedSet !== null && !scoutSurvivedSet.has(c.targetId)) {
        return false;
      }
      return true;
    });

    // In autonomous shift mode, only genuinely survived unattempted sites are sent to Tirion.
    if (ctx.mode === "shift" && (scoutStatus !== "survived" || candidates.length === 0)) {
      const survivedRaw =
        scoutSurvivedSet !== null
          ? rawCandidates.filter((c) => scoutSurvivedSet.has(c.targetId))
          : scoutStatus === "survived"
            ? rawCandidates
            : [];
      const blockedByCap = survivedRaw.some((c) => rehydrated.attemptedSiteIds.includes(c.targetId));
      const blockedByCrossKill = !blockedByCap && survivedRaw.some((c) => rehydrated.crossKilledSiteIds.includes(c.targetId));
      const skipPlannedAction = blockedByCap
        ? "site_patch_cap_reached"
        : blockedByCrossKill
          ? "already_cross_killed"
          : "already_killed_no_patch";
      const skipRationale = blockedByCap
        ? "site_patch_cap_reached"
        : blockedByCrossKill
          ? "already_cross_killed"
          : "already_killed_by_baseline";
      const representativeTargetId = survivedRaw[0]?.targetId ?? site.siteId;
      return {
        output: {
          ...inp,
          stageExecuted: true,
          stageStatus: "EXECUTED",
          isCodePatch: false,
          plannedAction: skipPlannedAction,
          batchId,
          targetId: representativeTargetId,
          selectedTargetId: representativeTargetId,
          siteId: representativeTargetId,
          remainingTargetIds: [],
          allowedPaths: [],
          maxDiffLines: 60,
          triageRationale: skipRationale,
          omegaTriaged: false,
          omegaTriageOk: false,
        },
      };
    }

    const activeCandidates = candidates.length > 0 ? candidates : [defaultMutCandidate];
    const initialCandidate = activeCandidates[0];
    const initialProp = initialCandidate.allowedProperties[0] ?? defaultMutationProp;
    let triageRationale = "deterministic_local_plan";
    let omegaTriaged = false;
    let omegaTriageOk = false;
    let selectedTargetId = initialCandidate.targetId;
    let selectedPropertyId = initialProp;
    let remainingTargetIds: readonly string[] = activeCandidates
      .map((c) => c.targetId)
      .filter((id) => id !== selectedTargetId);
    let dispatchInput = buildTirionDispatchInputForCandidate(ctx.repoDir, batchId, initialCandidate, initialProp);

    if (ctx.useOllama && (ctx.mode !== "shift" || scoutStatus === "survived")) {
      const triage = await dispatchOmegaTriage({
        batchId,
        candidates: activeCandidates,
        repoDir: ctx.repoDir,
      });
      omegaTriaged = true;
      omegaTriageOk = triage.ok;
      if (!triage.ok || !triage.dispatchInput || !triage.selectedTargetId || !triage.selectedPropertyId) {
        const reason = triage.error ?? "Omega submit_triage returned HOLD (out of allowlist).";
        return {
          output: {
            ...inp,
            stageExecuted: true,
            stageStatus: "BLOCKED",
            isCodePatch: false,
            plannedAction: "triage_hold",
            batchId,
            targetId: initialCandidate.targetId,
            remainingTargetIds: triage.remainingTargetIds,
            omegaTriaged,
            omegaTriageOk: false,
            triageStatus: "HOLD",
            halted: true,
            haltStatus: "REJECTED",
            haltReason: reason,
          },
          terminalStatus: "REJECTED",
          error: reason,
        };
      }
      selectedTargetId = triage.selectedTargetId;
      selectedPropertyId = triage.selectedPropertyId;
      remainingTargetIds = triage.remainingTargetIds;
      dispatchInput = triage.dispatchInput;
      triageRationale = `omega_selected:${selectedTargetId}:${selectedPropertyId}`;
    }

    const selectedSite = resolveSelectedMutationSite(payload, { selectedTargetId });
    const relPath = `test/crucible-gen-${selectedSite.siteId.slice(0, 10)}.test.ts`;

    return {
      output: {
        ...inp,
        stageExecuted: true,
        stageStatus: "EXECUTED",
        isCodePatch: true,
        plannedAction: "test_strengthening",
        batchId,
        targetId: selectedSite.siteId,
        selectedTargetId: selectedSite.siteId,
        siteId: selectedSite.siteId,
        mutationKind: selectedSite.kind,
        relPath: selectedSite.relPath,
        line: selectedSite.line,
        selectedPropertyId,
        remainingTargetIds,
        allowedPaths: [dispatchInput.targetFile || relPath],
        tirionTargetFile: dispatchInput.targetFile || relPath,
        tirionStubContent: dispatchInput.stubContent,
        tirionPrompt: dispatchInput.prompt,
        tirionInputHash: dispatchInput.inputHash,
        maxDiffLines: 60,
        triageRationale,
        omegaTriaged,
        omegaTriageOk,
      },
    };
  });

  // ---- Stage 3: PATCH ----
  const patchTool = makeStageTool("patch", "verify", "tirion_patch", async (inp, stepArtifactDir) => {
    maybePauseAtCrashHook(ctx.crashHook, "mid-work", "patch", itemRow.idx);
    if (payload.kind === "oracle_slice") {
      return {
        output: {
          ...inp,
          stageExecuted: false,
          stageStatus: "SKIPPED",
          patchSkipped: true,
          isCodePatch: false,
          tirionAttempt: false,
          changes: [],
          diffHash: canonicalHash([]),
        },
      };
    }

    if (
      inp.plannedAction === "already_killed_no_patch" ||
      inp.plannedAction === "site_patch_cap_reached" ||
      inp.plannedAction === "already_cross_killed"
    ) {
      return {
        output: {
          ...inp,
          stageExecuted: false,
          stageStatus: "SKIPPED",
          patchSkipped: true,
          isCodePatch: false,
          tirionAttempt: false,
          changes: [],
          diffHash: canonicalHash([]),
        },
      };
    }

    if (payload.kind === "witness" && payload.obligation) {
      const ob = resolveSelectedWitnessObligation(payload, inp);
      const rehydrated = ctx.ledger.rehydrateRunProgress(ctx.runId, { excludeItemId: itemRow.itemId });
      // Cap: at most 1 input per witness key
      if (inp.plannedAction === "witness_key_cap_reached" || rehydrated.attemptedWitnessKeys.includes(ob.key)) {
        return {
          output: {
            ...inp,
            stageExecuted: false,
            stageStatus: "SKIPPED",
            patchSkipped: true,
            isCodePatch: false,
            tirionAttempt: false,
            targetId: ob.key,
            selectedTargetId: ob.key,
            witnessKey: ob.key,
            witnessSkippedReason: "witness_key_cap_reached",
          },
        };
      }

      const selectedProp = (WITNESS_TRANSFORM_IDS as readonly string[]).includes(String(inp.selectedPropertyId ?? ""))
        ? (String(inp.selectedPropertyId) as WitnessTransformId)
        : ob.invariant;

      if (ctx.useTirion && payload.witnessMode === "tirion_live") {
        fs.mkdirSync(stepArtifactDir, { recursive: true });
        fs.writeFileSync(path.join(stepArtifactDir, "external.invoked"), new Date().toISOString(), "utf8");
        const targetFile =
          typeof inp.tirionTargetFile === "string" && inp.tirionTargetFile.length > 0
            ? inp.tirionTargetFile
            : `witness-tmp/witness-${ob.key.slice(0, 12)}.json`;
        const built = buildTirionWitnessPromptAndStub(ob, selectedProp, targetFile);
        const prompt = typeof inp.tirionPrompt === "string" ? inp.tirionPrompt : built.prompt;
        const stubContent = typeof inp.tirionStubContent === "string" ? inp.tirionStubContent : built.stubContent;
        const tRes = await invokeTirionIsolated({
          repoDir: ctx.repoDir,
          baseSha: ctx.baseSha,
          tmpParentDir: ctx.tmpParentDir,
          prompt,
          preWriteFiles: [{ relPath: targetFile, content: stubContent }],
          allowTools: ["apply_patch"],
        });
        if (!tRes.ok) {
          const cleanErr = sanitizePathsInText(ctx.repoDir, tRes.error ?? `Tirion witness disposition: ${tRes.disposition}`);
          return {
            output: {
              ...inp,
              stageExecuted: true,
              stageStatus: "BLOCKED",
              isCodePatch: false,
              tirionAttempt: true,
              targetId: ob.key,
              selectedTargetId: ob.key,
              witnessKey: ob.key,
              halted: true,
              haltStatus: tRes.disposition === "QUARANTINED" ? "QUARANTINED" : "REJECTED",
              haltReason: cleanErr,
              tirionSessionId: tRes.sessionId,
              tirionDisposition: tRes.disposition,
            },
            terminalStatus: tRes.disposition === "QUARANTINED" ? "QUARANTINED" : "REJECTED",
            error: cleanErr,
          };
        }
        const normalizedTargetFile = targetFile.replaceAll("\\", "/");
        const extraChanges = tRes.changes.filter((c) => c.relPath.replaceAll("\\", "/") !== normalizedTargetFile);
        const jsonChange =
          tRes.changes.length === 1 && extraChanges.length === 0 ? tRes.changes[0] : undefined;
        if (!jsonChange || typeof jsonChange.content !== "string") {
          const reason =
            tRes.changes.length !== 1 || extraChanges.length > 0
              ? `Witness output must modify ONLY the single target file ${normalizedTargetFile} (got ${tRes.changes.length}: ${tRes.changes.map((c) => c.relPath.replaceAll("\\", "/")).join(", ") || "none"}).`
              : `Tirion did not write allowed witness JSON file ${normalizedTargetFile}.`;
          return {
            output: {
              ...inp,
              stageExecuted: true,
              stageStatus: "BLOCKED",
              isCodePatch: false,
              tirionAttempt: true,
              targetId: ob.key,
              selectedTargetId: ob.key,
              witnessKey: ob.key,
              halted: true,
              haltStatus: "REJECTED",
              haltReason: reason,
            },
            terminalStatus: "REJECTED",
            error: reason,
          };
        }
        let parsedCandidate: unknown;
        try {
          parsedCandidate = JSON.parse(jsonChange.content);
        } catch (err) {
          const reason = `Tirion witness JSON parse failed: ${(err as Error).message}`;
          return {
            output: {
              ...inp,
              stageExecuted: true,
              stageStatus: "BLOCKED",
              isCodePatch: false,
              tirionAttempt: true,
              targetId: ob.key,
              selectedTargetId: ob.key,
              witnessKey: ob.key,
              halted: true,
              haltStatus: "REJECTED",
              haltReason: reason,
            },
            terminalStatus: "REJECTED",
            error: reason,
          };
        }
        return {
          output: {
            ...inp,
            stageExecuted: true,
            stageStatus: "EXECUTED",
            isCodePatch: false,
            tirionAttempt: true,
            targetId: ob.key,
            selectedTargetId: ob.key,
            witnessKey: ob.key,
            tirionSessionId: tRes.sessionId,
            tirionDisposition: tRes.disposition,
            tirionElapsedMs: tRes.elapsedMs,
            witnessCandidateJson: parsedCandidate,
            diffHash: canonicalHash(parsedCandidate),
          },
        };
      }

      // Deterministic/rule witness scenario (no code exec, no expected output)
      const witnessCandidate: WitnessScenarioJson = {
        warehouses: ob.seedScenario.warehouses,
        holidays: ob.seedScenario.holidays ?? [],
        events: ob.seedScenario.events,
        transformId: selectedProp,
      };
      return {
        output: {
          ...inp,
          stageExecuted: true,
          stageStatus: "EXECUTED",
          isCodePatch: false,
          tirionAttempt: false,
          targetId: ob.key,
          selectedTargetId: ob.key,
          witnessKey: ob.key,
          witnessCandidateJson: witnessCandidate,
          diffHash: canonicalHash(witnessCandidate),
        },
      };
    }

    const site = resolveSelectedMutationSite(payload, inp);
    const rehydratedMut = ctx.ledger.rehydrateRunProgress(ctx.runId, { excludeItemId: itemRow.itemId });
    // Skip sites already closed by cross-kill from a prior verified test
    if (rehydratedMut.crossKilledSiteIds.includes(site.siteId)) {
      return {
        output: {
          ...inp,
          stageExecuted: false,
          stageStatus: "SKIPPED",
          patchSkipped: true,
          isCodePatch: false,
          tirionAttempt: false,
          targetId: site.siteId,
          selectedTargetId: site.siteId,
          siteId: site.siteId,
          changes: [],
          diffHash: canonicalHash([]),
          triageRationale: "already_cross_killed",
        },
      };
    }
    // Cap: at most 1 patch attempt per survived site (applies consistently across shift and judge)
    if (rehydratedMut.attemptedSiteIds.includes(site.siteId)) {
      return {
        output: {
          ...inp,
          stageExecuted: false,
          stageStatus: "SKIPPED",
          patchSkipped: true,
          isCodePatch: false,
          tirionAttempt: false,
          targetId: site.siteId,
          selectedTargetId: site.siteId,
          siteId: site.siteId,
          changes: [],
          diffHash: canonicalHash([]),
          triageRationale: "site_patch_cap_reached",
        },
      };
    }

    if (ctx.mode === "shift" || (ctx.useTirion && payload.candidateMode === "tirion_live")) {
      const persistedAttempts = rehydratedMut.tirionPatchAttempts;
      const currentAttempts = Math.max(
        persistedAttempts,
        ctx.getTirionPatchAttempts ? ctx.getTirionPatchAttempts() : 0
      );
      if (ctx.maxTirionPatches !== undefined && currentAttempts >= ctx.maxTirionPatches) {
        return {
          output: {
            ...inp,
            stageExecuted: false,
            stageStatus: "SKIPPED",
            patchSkipped: true,
            isCodePatch: false,
            tirionAttempt: false,
            targetId: site.siteId,
            selectedTargetId: site.siteId,
            siteId: site.siteId,
            changes: [],
            diffHash: canonicalHash([]),
            triageRationale: "tirion_patch_budget_reached",
          },
        };
      }
      if (ctx.incrementTirionPatchAttempts) {
        ctx.incrementTirionPatchAttempts();
      }
      fs.mkdirSync(stepArtifactDir, { recursive: true });
      fs.writeFileSync(path.join(stepArtifactDir, "external.invoked"), new Date().toISOString(), "utf8");
      const allowedPaths = (inp.allowedPaths as string[]) ?? [`test/crucible-gen-${site.siteId.slice(0, 10)}.test.ts`];
      const targetFile =
        typeof inp.tirionTargetFile === "string" && inp.tirionTargetFile.length > 0
          ? inp.tirionTargetFile
          : allowedPaths[0];
      const fallbackBuilt = buildTirionShiftPromptAndStub(
        ctx.repoDir,
        site,
        targetFile,
        typeof inp.selectedPropertyId === "string" ? inp.selectedPropertyId : `${site.kind}_boundary_kill`
      );
      const stubContent =
        typeof inp.tirionStubContent === "string" ? inp.tirionStubContent : fallbackBuilt.stubContent;
      const prompt = typeof inp.tirionPrompt === "string" ? inp.tirionPrompt : fallbackBuilt.prompt;
      const tRes = await invokeTirionIsolated({
        repoDir: ctx.repoDir,
        baseSha: ctx.baseSha,
        tmpParentDir: ctx.tmpParentDir,
        prompt,
        preWriteFiles: [{ relPath: targetFile, content: stubContent }],
      });
      if (!tRes.ok) {
        const cleanErr = sanitizePathsInText(ctx.repoDir, tRes.error ?? `Tirion disposition: ${tRes.disposition}`);
        return {
          output: {
            ...inp,
            stageExecuted: true,
            stageStatus: "BLOCKED",
            tirionAttempt: true,
            targetId: site.siteId,
            selectedTargetId: site.siteId,
            siteId: site.siteId,
            halted: true,
            haltStatus: tRes.disposition === "QUARANTINED" ? "QUARANTINED" : "REJECTED",
            haltReason: cleanErr,
            tirionSessionId: tRes.sessionId,
            tirionDisposition: tRes.disposition,
            changes: [],
            diffHash: tRes.diffHash,
          },
          terminalStatus: tRes.disposition === "QUARANTINED" ? "QUARANTINED" : "REJECTED",
          error: cleanErr,
        };
      }
      return {
        output: {
          ...inp,
          stageExecuted: true,
          stageStatus: "EXECUTED",
          isCodePatch: true,
          tirionAttempt: true,
          targetId: site.siteId,
          selectedTargetId: site.siteId,
          siteId: site.siteId,
          tirionSessionId: tRes.sessionId,
          tirionDisposition: tRes.disposition,
          tirionElapsedMs: tRes.elapsedMs,
          changes: tRes.changes,
          diffHash: tRes.diffHash,
        },
      };
    }

    // Deterministic judge harness mode only (never executed in autonomous shift mode).
    // Strictly binds to Omega's selected target site and selected propertyId when triageCandidates were supplied.
    const mode = payload.candidateMode === "adversarial_reject" ? "adversarial_reject" : "legit_kill";
    const selectedPropertyId =
      typeof inp.selectedPropertyId === "string" && inp.selectedPropertyId.trim().length > 0
        ? inp.selectedPropertyId.trim()
        : `${site.kind}_boundary_kill`;
    const built = buildDeterministicJudgePatch(site, mode, selectedPropertyId);
    return {
      output: {
        ...inp,
        stageExecuted: true,
        stageStatus: "EXECUTED",
        isCodePatch: true,
        tirionAttempt: false,
        targetId: site.siteId,
        selectedTargetId: site.siteId,
        selectedPropertyId,
        siteId: site.siteId,
        allowedPaths: [built.relPath],
        patchGenerator: mode,
        changes: built.changes,
        diffHash: computePatchDiffHash(built.changes),
      },
    };
  });

  // ---- Stage 4: VERIFY (Independent Read-Only 4-Gate Anti-Cheat Verifier + Real Local Candidate Branch) ----
  const verifyTool = makeStageTool("verify", "gate", "verifier_check", async (inp) => {
    const verifyTargetId =
      typeof inp.selectedTargetId === "string" && inp.selectedTargetId.trim().length > 0
        ? inp.selectedTargetId.trim()
        : typeof inp.targetId === "string" && inp.targetId.trim().length > 0
          ? inp.targetId.trim()
          : itemRow.targetKey;
    process.stdout.write(`[${ctx.mode}] PID=${process.pid} item=${itemRow.idx} step=verify target=${verifyTargetId}\n`);
    maybePauseAtCrashHook(ctx.crashHook, "mid-work", "verify", itemRow.idx);

    if (payload.kind === "oracle_slice") {
      const anomalies = Number(inp.anomaliesFound ?? 0);
      return {
        output: {
          ...inp,
          stageExecuted: true,
          stageStatus: anomalies === 0 ? "EXECUTED" : "BLOCKED",
          isCodePatch: false,
          verified: anomalies === 0,
          failedGate: anomalies === 0 ? null : "ORACLE_ANOMALY",
          reasons: anomalies === 0 ? [] : [`Found ${anomalies} cross-property oracle anomaly(s).`],
          baseUnchanged: true,
        },
        terminalStatus: anomalies === 0 ? "DONE" : "REJECTED",
      };
    }

    if (payload.kind === "witness" && payload.obligation) {
      if (inp.patchSkipped === true) {
        const skipReason =
          typeof inp.witnessSkippedReason === "string" && inp.witnessSkippedReason.trim().length > 0
            ? inp.witnessSkippedReason.trim()
            : "witness_key_cap_reached";
        const witnessSkipStatus =
          skipReason === "witness_key_cap_reached"
            ? "SKIPPED_WITNESS_CAP_REACHED"
            : `SKIPPED_${skipReason.toUpperCase()}`;
        return {
          output: {
            ...inp,
            stageExecuted: false,
            stageStatus: "SKIPPED",
            isCodePatch: false,
            verified: false,
            witnessStatus: witnessSkipStatus,
            witnessSkippedReason: skipReason,
            failedGate: null,
            reasons: [skipReason],
            baseUnchanged: true,
          },
        };
      }
      const ob = resolveSelectedWitnessObligation(payload, inp);
      const rehydratedWitness = ctx.ledger.rehydrateRunProgress(ctx.runId, { excludeItemId: itemRow.itemId });
      const mergedSeenInputHashes = new Set<string>([
        ...rehydratedWitness.seenWitnessInputHashes,
        ...(ctx.seenWitnessInputHashes ?? []),
      ]);
      const evalRes = evaluateWitnessCandidate({
        baseSha: ctx.baseSha,
        obligation: ob,
        candidateJson: inp.witnessCandidateJson,
        seenInputHashes: mergedSeenInputHashes,
      });
      const gapMissingExactKey = evalRes.status === "GAP_CLOSED" && !evalRes.matchedObligationKey;
      const accepted = evalRes.valid && !gapMissingExactKey;
      if (accepted && ctx.seenWitnessInputHashes) {
        ctx.seenWitnessInputHashes.add(evalRes.inputHash);
      }
      if (!accepted) {
        const rawReasons = gapMissingExactKey
          ? [...evalRes.reasons, "GAP_CLOSED requires exact full matchedObligationKey === true."]
          : [...evalRes.reasons];
        const cleanReasons = rawReasons.map((r) => sanitizePathsInText(ctx.repoDir, r));
        const rejectStatus = gapMissingExactKey ? "REJECTED_UNREACHABLE" : evalRes.status;
        return {
          output: {
            ...inp,
            stageExecuted: true,
            stageStatus: "BLOCKED",
            isCodePatch: false,
            verified: false,
            targetId: ob.key,
            selectedTargetId: ob.key,
            witnessKey: ob.key,
            witnessInputHash: evalRes.inputHash,
            witnessStatus: rejectStatus,
            failedGate: rejectStatus,
            reasons: cleanReasons,
            baseUnchanged: true,
            halted: true,
            haltStatus: "REJECTED",
            haltReason: `Witness verifier rejected (${rejectStatus}): ${cleanReasons.join("; ")}`,
          },
          terminalStatus: "REJECTED",
          error: `Witness rejected: ${rejectStatus}`,
        };
      }
      return {
        output: {
          ...inp,
          stageExecuted: true,
          stageStatus: "EXECUTED",
          isCodePatch: false,
          verified: true,
          targetId: ob.key,
          selectedTargetId: ob.key,
          witnessKey: ob.key,
          witnessInputHash: evalRes.inputHash,
          witnessStatus: evalRes.status,
          witnessEval: evalRes,
          failedGate: null,
          reasons: [],
          baseUnchanged: true,
        },
      };
    }

    if (inp.patchSkipped === true || inp.isCodePatch === false) {
      return {
        output: {
          ...inp,
          stageExecuted: false,
          stageStatus: "SKIPPED",
          isCodePatch: false,
          verified: false,
          failedGate: null,
          reasons: [],
          baseUnchanged: true,
        },
      };
    }

    const site = resolveSelectedMutationSite(payload, inp);
    const changes = (inp.changes as CandidateChange[]) ?? [];
    const allowedPaths = (inp.allowedPaths as string[]) ?? [];
    const rehydratedMutVerify = ctx.ledger.rehydrateRunProgress(ctx.runId, { excludeItemId: itemRow.itemId });
    const persistedKilledSiteIds = rehydratedMutVerify.confirmedKilledSiteIds;
    const priorKilledSiteIds = Array.from(
      new Set([
        ...persistedKilledSiteIds,
        ...(ctx.priorKilledSiteIds ?? []),
        ...(payload.priorKilledSiteIds ?? []),
      ])
    ).filter((id) => id !== site.siteId);
    const selectedPropertyId =
      typeof inp.selectedPropertyId === "string" && inp.selectedPropertyId.trim().length > 0
        ? inp.selectedPropertyId.trim()
        : undefined;

    const candidateDiffHash = computePatchDiffHash(changes);
    const conflictingPriorProp =
      selectedPropertyId !== undefined
        ? rehydratedMutVerify.acceptedPatchRecords.find(
            (rec) =>
              rec.diffHash === candidateDiffHash &&
              rec.propertyId !== null &&
              rec.propertyId !== selectedPropertyId
          )
        : undefined;
    if (conflictingPriorProp) {
      const reason = `Patch diffHash ${candidateDiffHash.slice(0, 12)} was already accepted under property "${conflictingPriorProp.propertyId}"; refusing to approve the identical patch under "${selectedPropertyId}".`;
      return {
        output: {
          ...inp,
          stageExecuted: true,
          stageStatus: "BLOCKED",
          verified: false,
          targetId: site.siteId,
          selectedTargetId: site.siteId,
          selectedPropertyId,
          siteId: site.siteId,
          failedGate: "KILL_PROOF",
          reasons: [reason],
          diffHash: candidateDiffHash,
          baseUnchanged: true,
          halted: true,
          haltStatus: "REJECTED",
          haltReason: `Anti-Cheat Verifier rejected at KILL_PROOF: ${reason}`,
        },
        terminalStatus: "REJECTED",
        error: "Rejected at KILL_PROOF",
      };
    }

    // Always use the FULL default baseline test suite and pass real priorKilledSiteIds + selectedPropertyId to Gate 4.
    const plan: VerificationPlan = {
      baseSha: ctx.baseSha,
      targetId: site.siteId,
      purpose: "test_strengthening",
      allowedPaths,
      maxDiffLines: 60,
      mutationSite: site,
      selectedPropertyId,
      priorKilledSiteIds,
      crossKillCandidateSites: ctx.survivedMutationSites,
    };

    const verdict: VerificationVerdict = verifyCandidate(ctx.repoDir, ctx.tmpParentDir, plan, changes);
    if (!verdict.accepted) {
      const cleanReasons = verdict.reasons.map((r) => sanitizePathsInText(ctx.repoDir, r));
      return {
        output: {
          ...inp,
          stageExecuted: true,
          stageStatus: "BLOCKED",
          verified: false,
          targetId: site.siteId,
          selectedTargetId: site.siteId,
          siteId: site.siteId,
          failedGate: verdict.failedGate,
          reasons: cleanReasons,
          diffHash: verdict.diffHash,
          baseUnchanged: verdict.baseUnchanged,
          halted: true,
          haltStatus: "REJECTED",
          haltReason: `Anti-Cheat Verifier rejected at ${verdict.failedGate}: ${cleanReasons.join("; ")}`,
        },
        terminalStatus: "REJECTED",
        error: `Rejected at ${verdict.failedGate}`,
      };
    }

    const crossKilledSiteIds = verdict.crossKilledSiteIds ?? [];
    if (crossKilledSiteIds.length > 0 && ctx.onCrossKilledSites) {
      ctx.onCrossKilledSites(crossKilledSiteIds);
    }

    // Commit verified patch onto an isolated local candidate branch (leaving main immutable).
    const committed = commitCandidateToLocalBranch({
      repoDir: ctx.repoDir,
      tmpParentDir: ctx.tmpParentDir,
      baseSha: ctx.baseSha,
      runId: ctx.runId,
      itemId: itemRow.itemId,
      targetKey: site.siteId,
      changes,
    });

    return {
      output: {
        ...inp,
        stageExecuted: true,
        stageStatus: "EXECUTED",
        isCodePatch: true,
        verified: true,
        targetId: site.siteId,
        selectedTargetId: site.siteId,
        siteId: site.siteId,
        failedGate: null,
        reasons: [],
        diffHash: verdict.diffHash,
        baseUnchanged: verdict.baseUnchanged,
        priorKilledCheckedCount: priorKilledSiteIds.length,
        crossKilledSiteIds,
        candidateBranch: committed.candidateBranch,
        candidateHeadSha: committed.candidateHeadSha,
        unifiedDiff: committed.unifiedDiff,
        addedLines: committed.addedLines,
        deletedLines: committed.deletedLines,
      },
    };
  });

  // ---- Stage 5: GATE (Fail-Closed SonarQube Cloud Gate + Base Immutability) ----
  const gateTool = makeStageTool("gate", "handover", "gate_check", async (inp) => {
    maybePauseAtCrashHook(ctx.crashHook, "mid-work", "gate", itemRow.idx);
    const headRes = spawnSync(resolveGitExe(), ["-C", ctx.repoDir, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true });
    const currentHeadSha = headRes.status === 0 ? headRes.stdout.trim() : "";
    const mainMatchesBase = headRes.status === 0 && currentHeadSha === ctx.baseSha;

    // Witness JSON items are NOT code promotions or mutation kills; gate only checks base immutability.
    if (payload.kind === "witness") {
      const verified = Boolean(inp.verified);
      const ok = mainMatchesBase && verified;
      const skipReason =
        typeof inp.witnessSkippedReason === "string" && inp.witnessSkippedReason.trim().length > 0
          ? inp.witnessSkippedReason.trim()
          : null;
      const wStatus =
        typeof inp.witnessStatus === "string" && inp.witnessStatus.trim().length > 0
          ? inp.witnessStatus.trim()
          : ok
            ? "GAP_CLOSED"
            : skipReason === "witness_key_cap_reached"
              ? "SKIPPED_WITNESS_CAP_REACHED"
              : "WITNESS_HOLD";
      return {
        output: {
          ...inp,
          stageExecuted: false,
          stageStatus: "SKIPPED",
          witnessStatus: wStatus,
          qualityGate:
            !ok
              ? "WITNESS_HOLD"
              : wStatus === "VIOLATION_CONFIRMED"
                ? "WITNESS_VIOLATION_CONFIRMED"
                : wStatus === "GAP_CLOSED"
                  ? "WITNESS_GAP_CLOSED"
                  : "WITNESS_HOLD",
          mainMatchesBase,
          sonarExecuted: false,
          sonarStatus: "SKIPPED",
          sonarPromoted: false,
        },
        terminalStatus: ok ? "DONE" : "REJECTED",
      };
    }

    // Zero-diff oracle slices and skipped items are NOT code patches and are never approved as Sonar promotions.
    if (payload.kind === "oracle_slice" || inp.isCodePatch === false || inp.patchSkipped === true) {
      const ok = mainMatchesBase && (payload.kind !== "oracle_slice" || Boolean(inp.verified));
      return {
        output: {
          ...inp,
          stageExecuted: false,
          stageStatus: "SKIPPED",
          qualityGate:
            payload.kind === "oracle_slice"
              ? ok
                ? "ORACLE_VERIFIED_NO_DIFF"
                : "BLOCKED"
              : "SKIPPED_NO_PATCH",
          mainMatchesBase,
          sonarExecuted: false,
          sonarStatus: "SKIPPED",
          sonarPromoted: false,
        },
        terminalStatus: ok ? "DONE" : "REJECTED",
      };
    }

    const candidateHeadSha = typeof inp.candidateHeadSha === "string" ? inp.candidateHeadSha.trim() : "";
    const hasDistinctCandidateCommit = candidateHeadSha.length > 0 && candidateHeadSha !== ctx.baseSha;
    const sonarConfig = readSonarConfigFromEnv();

    // Never evaluate or approve Sonar Gate using baseSha; stay PENDING_LOCAL/HOLD when candidate commit is absent.
    if (!hasDistinctCandidateCommit) {
      const reason = `Missing distinct candidateHeadSha (got "${candidateHeadSha || "none"}", baseSha="${ctx.baseSha}"); refusing to evaluate or approve using baseSha.`;
      return {
        output: {
          ...inp,
          stageExecuted: false,
          stageStatus: sonarConfig ? "BLOCKED" : "PENDING",
          qualityGate: sonarConfig ? "HOLD" : "PENDING_LOCAL",
          mainMatchesBase,
          sonarExecuted: false,
          sonarStatus: "PENDING_LOCAL",
          sonarPromoted: false,
          sonarReasons: [reason],
          halted: true,
          haltStatus: "REJECTED",
          haltReason: reason,
        },
        terminalStatus: "REJECTED",
        error: reason,
      };
    }

    const sonarEval = await evaluateSonarPromotionGate({
      config: sonarConfig,
      baseSha: ctx.baseSha,
      expectedHeadSha: candidateHeadSha,
      currentBaseSha: currentHeadSha,
    });

    if (sonarConfig !== null) {
      const bindingMatchesCandidate =
        sonarEval.binding.baseSha === ctx.baseSha &&
        sonarEval.binding.headSha === candidateHeadSha &&
        sonarEval.binding.analyzedSha === candidateHeadSha &&
        validAnalysisId(sonarEval.binding.analysisId) &&
        candidateHeadSha !== ctx.baseSha;
      const gatePassed = Boolean(inp.verified) && mainMatchesBase && sonarEval.promoted && bindingMatchesCandidate;
      if (!gatePassed) {
        const reasons = [
          ...(!inp.verified ? ["Candidate did not pass independent 4-gate Verifier."] : []),
          ...(!mainMatchesBase ? [`Base HEAD drifted (expected ${ctx.baseSha}, got ${currentHeadSha || "unknown"}).`] : []),
          ...(!bindingMatchesCandidate ? ["Sonar binding does not match candidateHeadSha + analysisId."] : []),
          ...sonarEval.reasons,
        ];
        return {
          output: {
            ...inp,
            stageExecuted: true,
            stageStatus: "BLOCKED",
            qualityGate: "BLOCKED",
            mainMatchesBase,
            sonarExecuted: true,
            sonarStatus: sonarEval.binding.gateStatus,
            sonarBinding: sonarEval.binding,
            sonarPromoted: false,
            sonarReasons: reasons,
            halted: true,
            haltStatus: "REJECTED",
            haltReason: `SonarQube Cloud Gate blocked promotion: ${reasons.join("; ")}`,
          },
          terminalStatus: "REJECTED",
          error: reasons.join("; "),
        };
      }
      return {
        output: {
          ...inp,
          stageExecuted: true,
          stageStatus: "EXECUTED",
          qualityGate: "SONAR_OK",
          mainMatchesBase,
          sonarExecuted: true,
          sonarStatus: sonarEval.binding.gateStatus,
          sonarBinding: sonarEval.binding,
          sonarPromoted: true,
          sonarReasons: [],
        },
        terminalStatus: "DONE",
      };
    }

    const localGatePassed = Boolean(inp.verified) && mainMatchesBase;
    return {
      output: {
        ...inp,
        stageExecuted: false,
        stageStatus: localGatePassed ? "PENDING" : "BLOCKED",
        qualityGate: localGatePassed ? "LOCAL_VERIFIED_PENDING_SONAR" : "BLOCKED",
        mainMatchesBase,
        sonarExecuted: false,
        sonarStatus: sonarEval.status,
        sonarBinding: sonarEval.binding,
        sonarPromoted: false,
      },
      terminalStatus: localGatePassed ? "DONE" : "REJECTED",
    };
  });

  // ---- Stage 6: HANDOVER ----
  const handoverTool = makeStageTool("handover", null, "handover_bundle", async (inp, stepArtifactDir) => {
    maybePauseAtCrashHook(ctx.crashHook, "mid-work", "handover", itemRow.idx);
    const bundlePath = path.join(stepArtifactDir, "handover.json");
    const handoverRelPath = toPortableRelPosix(
      ctx.repoDir,
      bundlePath,
      `.crucible-state/artifacts/${ctx.runId}/${itemRow.itemId}/handover/handover.json`
    );

    if (payload.kind === "witness" && payload.obligation) {
      const ob = resolveSelectedWitnessObligation(payload, inp);
      const wEval = (inp.witnessEval as Record<string, unknown> | undefined) ?? {};
      const verified = Boolean(inp.verified);
      const skipReason =
        typeof inp.witnessSkippedReason === "string" && inp.witnessSkippedReason.trim().length > 0
          ? inp.witnessSkippedReason.trim()
          : null;
      const rawWStatus =
        typeof inp.witnessStatus === "string" && inp.witnessStatus.trim().length > 0
          ? inp.witnessStatus.trim()
          : typeof wEval.status === "string" && wEval.status.trim().length > 0
            ? wEval.status.trim()
            : null;
      const isHeldOrSkipped =
        !verified ||
        inp.patchSkipped === true ||
        inp.qualityGate === "WITNESS_HOLD" ||
        inp.qualityGate === "WITNESS_SKIPPED_CAP";
      const wStatus = isHeldOrSkipped
        ? rawWStatus && rawWStatus !== "GAP_CLOSED" && rawWStatus !== "VIOLATION_CONFIRMED"
          ? rawWStatus
          : skipReason === "witness_key_cap_reached"
            ? "SKIPPED_WITNESS_CAP_REACHED"
            : "WITNESS_HOLD"
        : rawWStatus ?? "GAP_CLOSED";
      const qualityGate = isHeldOrSkipped
        ? "WITNESS_HOLD"
        : typeof inp.qualityGate === "string" && inp.qualityGate.trim().length > 0
          ? inp.qualityGate.trim()
          : wStatus === "VIOLATION_CONFIRMED"
            ? "WITNESS_VIOLATION_CONFIRMED"
            : "WITNESS_GAP_CLOSED";
      const holdReason = isHeldOrSkipped
        ? skipReason ??
          (Array.isArray(inp.reasons) && inp.reasons.length > 0
            ? inp.reasons.map(String).join("; ")
            : wStatus)
        : null;
      const handoverSummary = {
        entryKind: "witness",
        itemId: itemRow.itemId,
        targetKey: ob.key,
        selectedTargetId: ob.key,
        selectedPropertyId: String(wEval.transformId ?? inp.selectedPropertyId ?? ob.invariant),
        remainingTargetIds: Array.isArray(inp.remainingTargetIds) ? inp.remainingTargetIds : [],
        witnessKey: ob.key,
        pair: ob.pair,
        boundary: ob.boundary,
        stockBucket: ob.stockBucket,
        invariant: ob.invariant,
        observedFields: ob.observedFields,
        transformId: String(wEval.transformId ?? inp.selectedPropertyId ?? ob.invariant),
        witnessStatus: wStatus,
        witnessSkippedReason: skipReason,
        holdReason,
        violationKind: wEval.violationKind ?? null,
        expectedSummary: wEval.expectedSummary ?? null,
        observedSummary: wEval.observedSummary ?? holdReason,
        reproCount: Number(wEval.reproCount ?? 0),
        minimalScenario: wEval.minimalScenario ?? ob.seedScenario,
        beforeAfter: wEval.beforeAfter ?? null,
        candidateBranch: null,
        candidateHeadSha: null,
        verified,
        qualityGate,
        sonarPromoted: false,
        diffHash: String(inp.diffHash ?? ""),
        addedLines: 0,
        deletedLines: 0,
        reproCommand: `node dist/src/crucible/runner.js replay-witness --run-id ${ctx.runId} --item-id ${itemRow.itemId}`,
        mergeCommand: null,
        status: wStatus,
      };
      writeReceiptAtomic(bundlePath, handoverSummary);
      return {
        output: {
          ...inp,
          stageExecuted: false,
          stageStatus: "SKIPPED",
          handover: handoverSummary,
          handoverPath: handoverRelPath,
        },
      };
    }

    if (payload.kind === "oracle_slice") {
      const sr = (inp.sliceResult as Record<string, unknown> | undefined) ?? {};
      const handoverSummary = {
        entryKind: "oracle_verification",
        itemId: itemRow.itemId,
        targetKey: itemRow.targetKey,
        candidateBranch: null,
        candidateHeadSha: null,
        verified: Boolean(inp.verified),
        qualityGate: String(inp.qualityGate ?? "ORACLE_VERIFIED_NO_DIFF"),
        sonarPromoted: false,
        diffHash: String(inp.diffHash ?? ""),
        addedLines: 0,
        deletedLines: 0,
        streamsChecked: Number(sr.streamsChecked ?? 0),
        invariantsChecked: Number(sr.invariantsChecked ?? 0),
        oracleComparisons: Number(sr.oracleComparisons ?? 0),
        anomaliesFound: Number(sr.anomaliesFound ?? 0),
        digestHash: String(sr.digestHash ?? ""),
        reproCommand: "npm test",
        mergeCommand: null,
        status: Boolean(inp.verified) ? "ORACLE_VERIFIED_NO_DIFF" : "ANOMALY",
      };
      writeReceiptAtomic(bundlePath, handoverSummary);
      return {
        output: {
          ...inp,
          stageExecuted: false,
          stageStatus: "SKIPPED",
          handover: handoverSummary,
          handoverPath: handoverRelPath,
        },
      };
    }

    if (inp.patchSkipped === true || inp.isCodePatch === false) {
      const selectedSite = payload.kind === "mutation" && payload.site ? resolveSelectedMutationSite(payload, inp) : null;
      const rationale = typeof inp.triageRationale === "string" ? inp.triageRationale.trim() : "";
      const skipDescriptor =
        rationale === "site_patch_cap_reached"
          ? {
              entryKind: "skipped_cap_limit",
              status: "SKIPPED_SITE_PATCH_CAP_REACHED",
              qualityGate: "SKIPPED_CAP_LIMIT",
              skipReason: "site_patch_cap_reached",
            }
          : rationale === "tirion_patch_budget_reached"
            ? {
                entryKind: "skipped_cap_limit",
                status: "SKIPPED_PATCH_BUDGET_REACHED",
                qualityGate: "SKIPPED_CAP_LIMIT",
                skipReason: "tirion_patch_budget_reached",
              }
            : rationale === "already_cross_killed"
              ? {
                  entryKind: "already_cross_killed",
                  status: "SKIPPED_ALREADY_CROSS_KILLED",
                  qualityGate: "SKIPPED_CROSS_KILLED",
                  skipReason: "already_cross_killed",
                }
              : {
                  entryKind: "already_killed_scout",
                  status: "ALREADY_KILLED_BY_BASELINE",
                  qualityGate: String(inp.qualityGate ?? "SKIPPED_NO_PATCH"),
                  skipReason: rationale || "already_killed_by_baseline",
                };
      const handoverSummary = {
        entryKind: skipDescriptor.entryKind,
        itemId: itemRow.itemId,
        targetKey: selectedSite ? selectedSite.siteId : itemRow.targetKey,
        selectedTargetId: selectedSite ? selectedSite.siteId : itemRow.targetKey,
        remainingTargetIds: Array.isArray(inp.remainingTargetIds) ? inp.remainingTargetIds : [],
        candidateBranch: null,
        candidateHeadSha: null,
        verified: false,
        qualityGate: skipDescriptor.qualityGate,
        skipReason: skipDescriptor.skipReason,
        sonarPromoted: false,
        diffHash: String(inp.diffHash ?? ""),
        addedLines: 0,
        deletedLines: 0,
        reproCommand: "npm test",
        mergeCommand: null,
        status: skipDescriptor.status,
      };
      writeReceiptAtomic(bundlePath, handoverSummary);
      return {
        output: {
          ...inp,
          stageExecuted: false,
          stageStatus: "SKIPPED",
          handover: handoverSummary,
          handoverPath: handoverRelPath,
        },
      };
    }

    const selectedSite = payload.kind === "mutation" && payload.site ? resolveSelectedMutationSite(payload, inp) : null;
    const resolvedTargetKey = selectedSite ? selectedSite.siteId : itemRow.targetKey;
    const candidateBranch = String(inp.candidateBranch ?? "");
    const candidateHeadSha = String(inp.candidateHeadSha ?? "");
    const qualityGate = String(inp.qualityGate ?? "LOCAL_VERIFIED_PENDING_SONAR");
    const sonarPromoted = qualityGate === "SONAR_OK" && inp.sonarPromoted === true && candidateHeadSha.length > 0 && candidateHeadSha !== ctx.baseSha;
    const handoverSummary = {
      entryKind: "code_patch",
      itemId: itemRow.itemId,
      targetKey: resolvedTargetKey,
      siteId: selectedSite ? selectedSite.siteId : undefined,
      selectedTargetId: resolvedTargetKey,
      selectedPropertyId: typeof inp.selectedPropertyId === "string" ? inp.selectedPropertyId : null,
      remainingTargetIds: Array.isArray(inp.remainingTargetIds) ? inp.remainingTargetIds : [],
      candidateBranch,
      candidateHeadSha,
      verified: Boolean(inp.verified),
      qualityGate,
      sonarPromoted,
      diffHash: String(inp.diffHash ?? ""),
      unifiedDiff: String(inp.unifiedDiff ?? ""),
      addedLines: Number(inp.addedLines ?? 0),
      deletedLines: Number(inp.deletedLines ?? 0),
      reproCommand: "npm test",
      inspectCommand: `git diff main...${candidateBranch}`,
      mergeCommand: sonarPromoted ? `git merge --no-ff ${candidateBranch}` : null,
      status: sonarPromoted ? "PROMOTED_READY_TO_MERGE" : "LOCAL_VERIFIED_PENDING_SONAR",
    };
    writeReceiptAtomic(bundlePath, handoverSummary);
    return {
      output: {
        ...inp,
        stageExecuted: sonarPromoted,
        stageStatus: sonarPromoted ? "EXECUTED" : "PENDING",
        handover: handoverSummary,
        handoverPath: handoverRelPath,
      },
    };
  });

  const wf = defineWorkflow({
    id: "nightshift-crucible-6stage",
    name: "NightShift Crucible 6-Stage Relay",
    steps: [
      toolStep("scout", scoutTool),
      toolStep("plan", planTool),
      toolStep("patch", patchTool),
      toolStep("verify", verifyTool),
      toolStep("gate", gateTool),
      toolStep("handover", handoverTool),
    ],
  });

  const tools = new ToolRegistry();
  for (const t of wf.tools) tools.register(t);
  const runtime = new OmegaRuntime({ tools });

  let lastCommittedStage: CrucibleStep | null = null;
  const committedStages = new Set<CrucibleStep>();
  const lastSavedCp = ctx.ledger.getLastValidOmegaCheckpoint(ctx.runId, itemRow.itemId);
  if (lastSavedCp && lastSavedCp.omegaCheckpointJson) {
    const parsedCp = JSON.parse(lastSavedCp.omegaCheckpointJson) as AgentWorkflowCheckpoint;
    for (const nid of parsedCp.completedNodeIds) {
      if ((CRUCIBLE_STEPS as readonly string[]).includes(nid)) {
        committedStages.add(nid as CrucibleStep);
      }
    }
  }

  const omegaRunner = new AgentWorkflowRunner({
    runtime,
    journal: false,
    durability: "sync",
    onCheckpoint: async (omegaCheckpoint: AgentWorkflowCheckpoint) => {
      if (omegaCheckpoint.phase !== "after_superstep") return;
      // Find newly completed crucible stage in this superstep
      const newlyCompleted = omegaCheckpoint.completedNodeIds.filter(
        (nid): nid is CrucibleStep =>
          (CRUCIBLE_STEPS as readonly string[]).includes(nid) && !committedStages.has(nid as CrucibleStep)
      );
      if (newlyCompleted.length === 0) return;
      const stage = newlyCompleted[newlyCompleted.length - 1];
      const meta = pendingByStep.get(stage);
      if (!meta) return;

      const stageIdx = CRUCIBLE_STEPS.indexOf(stage);
      const nextStep = stageIdx >= 0 && stageIdx + 1 < CRUCIBLE_STEPS.length ? CRUCIBLE_STEPS[stageIdx + 1] : null;

      ctx.ledger.commitStepDoneAtomic(
        {
          runId: ctx.runId,
          epoch: ctx.epoch,
          baseSha: ctx.baseSha,
          workflowHash,
          policyHash: CRUCIBLE_POLICY_HASH,
          itemId: itemRow.itemId,
          step: stage,
          nextStep,
          inputHash: meta.inputHash,
          key: meta.key,
          effectKind: meta.effectKind,
          terminalStatus: meta.terminalStatus,
          queueState: meta.nextQueueState,
          omegaCheckpoint,
          output: meta.output,
          outputHash: meta.outputHash,
          artifactPath: meta.artifactPath,
          elapsedMs: meta.elapsedMs,
          monoElapsedS: monoElapsedS(),
          error: meta.error,
        },
        () => maybePauseAtCrashHook(ctx.crashHook, "mid-commit", stage, itemRow.idx)
      );

      committedStages.add(stage);
      lastCommittedStage = stage;
      maybePauseAtCrashHook(ctx.crashHook, "post-commit", stage, itemRow.idx);
      ctx.ledger.exportJsonlAtomic(ctx.runId, ctx.jsonlPath);
    },
  });

  const initialStageInput: JsonObject = {
    itemId: itemRow.itemId,
    itemIdx: itemRow.idx,
    kind: payload.kind,
    targetKey: itemRow.targetKey,
  };

  const wfRunResult =
    lastSavedCp && lastSavedCp.omegaCheckpointJson
      ? await omegaRunner.resume(
          wf.workflow,
          { input: initialStageInput },
          { checkpoint: JSON.parse(lastSavedCp.omegaCheckpointJson) as AgentWorkflowCheckpoint, runId: ctx.runId }
        )
      : await omegaRunner.run(wf.workflow, { input: initialStageInput });

  if (wfRunResult && typeof wfRunResult === "object" && "status" in wfRunResult && wfRunResult.status === "failed") {
    throw new Error(`Omega workflow execution failed for item ${itemRow.itemId}: ${JSON.stringify(wfRunResult)}`);
  }

  const refreshed = ctx.ledger.getQueueItems(ctx.runId).find((q) => q.itemId === itemRow.itemId);
  const finalState: QueueItemState = refreshed ? refreshed.state : lastCommittedStage === "handover" ? "DONE" : "HOLD";
  const outcome = refreshed?.outcomeJson ? (JSON.parse(refreshed.outcomeJson) as Record<string, unknown>) : {};
  return { finalState, outcome };
}

export function discoverRepresentativeJudgeSites(repoDir: string): {
  readonly allSites: readonly MutationSite[];
  readonly survivedJudgeSite: MutationSite;
  readonly secondSite: MutationSite;
  readonly priorKilledSiteIds: readonly string[];
} {
  const compilerOptions = loadProjectCompilerOptions(repoDir);
  const discovered = discoverMutationSites(repoDir, ["src/domain/schedule.ts"], compilerOptions, true);
  const srcLines = fs.readFileSync(path.join(repoDir, "src/domain/schedule.ts"), "utf8").split(/\r?\n/);

  // Pick a site that genuinely survives the FULL default baseline test suite
  // (minutesUntilCutoff subtraction inside the NO_USABLE_STOCK branch of evaluateWarehouseSchedule).
  const noUsableLineIdx = srcLines.findIndex((l) => l.includes('status: "NO_USABLE_STOCK"'));
  const survivedJudgeSite =
    discovered.sites.find(
      (s) =>
        s.relPath === "src/domain/schedule.ts" &&
        s.kind === "M4" &&
        s.originalText === "-" &&
        noUsableLineIdx !== -1 &&
        s.line >= noUsableLineIdx &&
        s.line <= noUsableLineIdx + 5
    ) ?? discovered.sites[0];

  // Confirmed baseline-killed site (isBeforeCutoffUtc < -> <=) passed to Gate 3 as priorKilledSiteIds.
  const priorKilledSite = discovered.sites.find(
    (s) => s.relPath === "src/domain/schedule.ts" && s.kind === "M1" && s.originalText === "<" && s.line >= 20 && s.line <= 35
  );
  const secondSite =
    discovered.sites.find(
      (s) => s.siteId !== survivedJudgeSite.siteId && s.siteId !== priorKilledSite?.siteId && s.relPath === "src/domain/schedule.ts"
    ) ?? discovered.sites[1];

  return {
    allSites: discovered.sites,
    survivedJudgeSite,
    secondSite,
    priorKilledSiteIds: priorKilledSite ? [priorKilledSite.siteId] : [],
  };
}
