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
import { evaluateSonarPromotionGate, readSonarConfigFromEnv } from "./sonar.js";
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
    spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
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

  const addRes = spawnSync("git", ["-C", opts.repoDir, "worktree", "add", "--detach", wtDir, opts.baseSha], {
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

    // Collect modified and untracked files from isolated worktree
    const statusRes = spawnSync("git", ["-C", wtDir, "status", "--porcelain"], { encoding: "utf8", windowsHide: true });
    const diffRes = spawnSync("git", ["-C", wtDir, "diff"], { encoding: "utf8", windowsHide: true });
    const changes: CandidateChange[] = [];
    for (const rawLine of (statusRes.stdout ?? "").split(/\r?\n/)) {
      if (rawLine.trim().length === 0) continue;
      const xy = rawLine.slice(0, 2);
      const rel = rawLine.slice(3).trim().replaceAll("\\", "/");
      const fullPath = path.join(wtDir, rel);
      if (!fs.existsSync(fullPath)) continue;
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
    const diffHash = canonicalHash(changes);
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
    spawnSync("git", ["-C", opts.repoDir, "worktree", "remove", "--force", wtDir], { windowsHide: true });
    if (fs.existsSync(wtDir)) {
      fs.rmSync(wtDir, { recursive: true, force: true });
    }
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
}

export interface ItemWorkflowPayload {
  readonly itemId: string;
  readonly itemIdx: number;
  readonly kind: "mutation" | "oracle_slice";
  readonly site?: MutationSite;
  readonly candidateMode?: "legit_kill" | "adversarial_reject" | "tirion_live";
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
  fs.renameSync(tmp, receiptPath);
}

function buildDeterministicJudgePatch(site: MutationSite, mode: "legit_kill" | "adversarial_reject"): {
  readonly plan: VerificationPlan;
  readonly changes: readonly CandidateChange[];
  readonly relPath: string;
} {
  const safeId = site.siteId.slice(0, 10);
  const relPath = `test/crucible-gen-${safeId}.test.ts`;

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
        baselineTestFiles: ["test/domain-validation.test.ts"],
      },
      changes: [{ type: "add", relPath, content: badContent }],
    };
  }

  // Genuine boundary test targeting schedule cutoff site (or general domain site)
  const content = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { isBeforeCutoffUtc } from "../src/domain/schedule.js";',
    `test("judge boundary kill proof for ${safeId}", () => {`,
    "  assert.equal(isBeforeCutoffUtc(599, 600), true);",
    "  assert.equal(isBeforeCutoffUtc(600, 600), false);",
    "  assert.equal(isBeforeCutoffUtc(601, 600), false);",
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
      baselineTestFiles: ["test/domain-validation.test.ts"],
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

        // 3. Prior INTENT without RECEIVED -> inspect on-disk receipt / side-effect ambiguity (L74)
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
            // External Tirion side-effect status is ambiguous -> quarantine without re-invoking (L74)!
            const qOut: Record<string, unknown> = {
              ...frozenInput,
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
          sliceResult: sliceRes,
          anomaliesFound: sliceRes.anomaliesFound,
        },
      };
    }

    const site = payload.site!;
    const compilerOptions = loadProjectCompilerOptions(ctx.repoDir);
    const baseProgram = ts.createProgram([site.filePath], compilerOptions);
    const checkOverlay = createOverlayTypeChecker(baseProgram, compilerOptions);

    fs.mkdirSync(ctx.tmpParentDir, { recursive: true });
    const tmpWork = fs.mkdtempSync(path.join(ctx.tmpParentDir, "crucible-scout-"));
    try {
      copyDistWithoutSourceMaps(path.join(ctx.repoDir, "dist"), path.join(tmpWork, "dist"));
      fs.copyFileSync(path.join(ctx.repoDir, "package.json"), path.join(tmpWork, "package.json"));
      const baselineTests =
        ctx.mode === "judge"
          ? [path.join(tmpWork, "dist", "test", "domain-validation.test.js")]
          : fs
              .readdirSync(path.join(tmpWork, "dist", "test"))
              .filter((n) => n.endsWith(".test.js") && !n.startsWith("crucible-"))
              .sort()
              .map((n) => path.join(tmpWork, "dist", "test", n));

      const evalRes = evaluateSingleSiteInTemp(site, checkOverlay, compilerOptions, tmpWork, baselineTests, 15_000);
      return {
        output: {
          ...inp,
          kind: "mutation",
          siteId: site.siteId,
          mutationKind: site.kind,
          relPath: site.relPath,
          line: site.line,
          scoutStatus: evalRes.status,
          scoutElapsedMs: evalRes.elapsedMs,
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
          plannedAction: "oracle_audit_only",
          allowedPaths: [],
          targetId: payload.oracleSlice?.sliceId ?? itemRow.targetKey,
        },
      };
    }

    const site = payload.site!;
    const relPath = `test/crucible-gen-${site.siteId.slice(0, 10)}.test.ts`;
    let triageRationale = "deterministic_local_plan";
    if (ctx.useOllama) {
      const triage = await classifyMutationBatchWithOmega(itemRow.idx, [
        {
          siteId: site.siteId,
          kind: site.kind,
          relPath: site.relPath,
          line: site.line,
          status: String(inp.scoutStatus ?? "survived"),
          originalText: site.originalText,
          replacementText: site.replacementText,
        },
      ]);
      if (triage.ok && triage.items.length > 0) {
        triageRationale = triage.items[0].rationale;
      }
    }

    return {
      output: {
        ...inp,
        plannedAction: "test_strengthening",
        targetId: site.siteId,
        allowedPaths: [relPath],
        maxDiffLines: 60,
        triageRationale,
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
          patchSkipped: true,
          changes: [],
          diffHash: canonicalHash([]),
          branchLabel: `oracle/${payload.oracleSlice?.sliceId ?? "slice"}`,
        },
      };
    }

    const site = payload.site!;
    if (ctx.useTirion && payload.candidateMode === "tirion_live") {
      fs.mkdirSync(stepArtifactDir, { recursive: true });
      fs.writeFileSync(path.join(stepArtifactDir, "external.invoked"), new Date().toISOString(), "utf8");
      const allowedPaths = (inp.allowedPaths as string[]) ?? [`test/crucible-gen-${site.siteId.slice(0, 10)}.test.ts`];
      const targetFile = allowedPaths[0];
      const stubContent = [
        'import { test } from "node:test";',
        'import assert from "node:assert/strict";',
        'import { isBeforeCutoffUtc } from "../src/domain/schedule.js";',
        "",
        "// TODO: add cutoff boundary test",
        "",
      ].join("\n");
      const stubHash = createHash("sha256").update(stubContent, "utf8").digest("hex");
      const prompt = `Edit ${targetFile} (expected_sha256 "${stubHash}") using apply_patch search_replace. Replace "// TODO: add cutoff boundary test" with a node:test test asserting isBeforeCutoffUtc(599, 600) === true and isBeforeCutoffUtc(600, 600) === false.`;
      const tRes = await invokeTirionIsolated({
        repoDir: ctx.repoDir,
        baseSha: ctx.baseSha,
        tmpParentDir: ctx.tmpParentDir,
        prompt,
        preWriteFiles: [{ relPath: targetFile, content: stubContent }],
      });
      if (!tRes.ok) {
        return {
          output: {
            ...inp,
            halted: true,
            haltStatus: tRes.disposition === "QUARANTINED" ? "QUARANTINED" : "REJECTED",
            haltReason: tRes.error ?? `Tirion disposition: ${tRes.disposition}`,
            tirionSessionId: tRes.sessionId,
            tirionDisposition: tRes.disposition,
            changes: [],
            diffHash: tRes.diffHash,
          },
          terminalStatus: tRes.disposition === "QUARANTINED" ? "QUARANTINED" : "REJECTED",
          error: tRes.error,
        };
      }
      return {
        output: {
          ...inp,
          tirionSessionId: tRes.sessionId,
          tirionDisposition: tRes.disposition,
          tirionElapsedMs: tRes.elapsedMs,
          changes: tRes.changes,
          diffHash: tRes.diffHash,
          branchLabel: `test/kill-${site.siteId.slice(0, 8)}`,
        },
      };
    }

    const mode = payload.candidateMode === "adversarial_reject" ? "adversarial_reject" : "legit_kill";
    const built = buildDeterministicJudgePatch(site, mode);
    return {
      output: {
        ...inp,
        patchGenerator: mode,
        changes: built.changes,
        diffHash: canonicalHash(built.changes),
        branchLabel: `test/${mode === "adversarial_reject" ? "rejected" : "kill"}-${site.siteId.slice(0, 8)}`,
      },
    };
  });

  // ---- Stage 4: VERIFY (Independent Read-Only 4-Gate Anti-Cheat Verifier) ----
  const verifyTool = makeStageTool("verify", "gate", "verifier_check", async (inp) => {
    process.stdout.write(`[${ctx.mode}] PID=${process.pid} item=${itemRow.idx} step=verify target=${itemRow.targetKey}\n`);
    maybePauseAtCrashHook(ctx.crashHook, "mid-work", "verify", itemRow.idx);

    if (payload.kind === "oracle_slice") {
      const anomalies = Number(inp.anomaliesFound ?? 0);
      return {
        output: {
          ...inp,
          verified: anomalies === 0,
          failedGate: anomalies === 0 ? null : "ORACLE_ANOMALY",
          reasons: anomalies === 0 ? [] : [`Found ${anomalies} cross-property oracle anomaly(s).`],
          baseUnchanged: true,
        },
        terminalStatus: anomalies === 0 ? "DONE" : "REJECTED",
      };
    }

    const site = payload.site!;
    const changes = (inp.changes as CandidateChange[]) ?? [];
    const allowedPaths = (inp.allowedPaths as string[]) ?? [];
    const plan: VerificationPlan = {
      baseSha: ctx.baseSha,
      targetId: site.siteId,
      purpose: "test_strengthening",
      allowedPaths,
      maxDiffLines: 60,
      mutationSite: site,
      baselineTestFiles: ["test/domain-validation.test.ts"],
    };

    const verdict: VerificationVerdict = verifyCandidate(ctx.repoDir, ctx.tmpParentDir, plan, changes);
    if (!verdict.accepted) {
      return {
        output: {
          ...inp,
          verified: false,
          failedGate: verdict.failedGate,
          reasons: verdict.reasons,
          diffHash: verdict.diffHash,
          baseUnchanged: verdict.baseUnchanged,
          halted: true,
          haltStatus: "REJECTED",
          haltReason: `Anti-Cheat Verifier rejected at ${verdict.failedGate}: ${verdict.reasons.join("; ")}`,
        },
        terminalStatus: "REJECTED",
        error: `Rejected at ${verdict.failedGate}`,
      };
    }

    return {
      output: {
        ...inp,
        verified: true,
        failedGate: null,
        reasons: [],
        diffHash: verdict.diffHash,
        baseUnchanged: verdict.baseUnchanged,
        addedLines: changes.reduce((sum, c) => sum + (c.content ? c.content.split(/\r?\n/).length : 0), 0),
        deletedLines: 0,
      },
    };
  });

  // ---- Stage 5: GATE (Fail-Closed SonarQube Cloud Gate + Base Immutability) ----
  const gateTool = makeStageTool("gate", "handover", "gate_check", async (inp) => {
    maybePauseAtCrashHook(ctx.crashHook, "mid-work", "gate", itemRow.idx);
    const headRes = spawnSync("git", ["-C", ctx.repoDir, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true });
    const currentHeadSha = headRes.status === 0 ? headRes.stdout.trim() : "";
    const mainMatchesBase = headRes.status === 0 && currentHeadSha === ctx.baseSha;
    const expectedHeadSha = typeof inp.candidateHeadSha === "string" && inp.candidateHeadSha.length > 0
      ? inp.candidateHeadSha
      : currentHeadSha;
    const sonarConfig = readSonarConfigFromEnv();
    const sonarEval = await evaluateSonarPromotionGate({
      config: sonarConfig,
      baseSha: ctx.baseSha,
      expectedHeadSha,
      currentBaseSha: currentHeadSha,
    });

    if (sonarConfig !== null) {
      const gatePassed = Boolean(inp.verified) && mainMatchesBase && sonarEval.promoted;
      if (!gatePassed) {
        const reasons = [
          ...(!inp.verified ? ["Candidate did not pass independent 4-gate Verifier."] : []),
          ...(!mainMatchesBase ? [`Base HEAD drifted (expected ${ctx.baseSha}, got ${currentHeadSha || "unknown"}).`] : []),
          ...sonarEval.reasons,
        ];
        return {
          output: {
            ...inp,
            qualityGate: "BLOCKED",
            mainMatchesBase,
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
          qualityGate: "SONAR_OK",
          mainMatchesBase,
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
        qualityGate: localGatePassed ? "LOCAL_VERIFIED_PENDING_SONAR" : "BLOCKED",
        mainMatchesBase,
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
    const branchLabel = String(inp.branchLabel ?? `candidate/${itemRow.targetKey}`);
    const handoverSummary = {
      itemId: itemRow.itemId,
      targetKey: itemRow.targetKey,
      branchLabel,
      verified: Boolean(inp.verified),
      qualityGate: String(inp.qualityGate ?? "LOCAL_VERIFIED_PENDING_SONAR"),
      diffHash: String(inp.diffHash ?? ""),
      addedLines: Number(inp.addedLines ?? 0),
      deletedLines: Number(inp.deletedLines ?? 0),
      reproCommand: "npm test",
      mergeCommand: `git checkout -b ${branchLabel}`,
      status: "READY_FOR_MORNING_REVIEW",
    };
    writeReceiptAtomic(bundlePath, handoverSummary);
    return {
      output: {
        ...inp,
        handover: handoverSummary,
        handoverPath: bundlePath,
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

  if (lastSavedCp && lastSavedCp.omegaCheckpointJson) {
    const resumeCp = JSON.parse(lastSavedCp.omegaCheckpointJson) as AgentWorkflowCheckpoint;
    await omegaRunner.resume(
      wf.workflow,
      { input: initialStageInput },
      { checkpoint: resumeCp, runId: ctx.runId }
    );
  } else {
    await omegaRunner.run(wf.workflow, { input: initialStageInput });
  }

  const refreshed = ctx.ledger.getQueueItems(ctx.runId).find((q) => q.itemId === itemRow.itemId);
  const finalState: QueueItemState = refreshed ? refreshed.state : lastCommittedStage === "handover" ? "DONE" : "HOLD";
  const outcome = refreshed?.outcomeJson ? (JSON.parse(refreshed.outcomeJson) as Record<string, unknown>) : {};
  return { finalState, outcome };
}

export function discoverRepresentativeJudgeSites(repoDir: string): {
  readonly allSites: readonly MutationSite[];
  readonly scheduleCutoffSite: MutationSite;
  readonly secondSite: MutationSite;
} {
  const compilerOptions = loadProjectCompilerOptions(repoDir);
  const discovered = discoverMutationSites(repoDir, ["src/domain/schedule.ts"], compilerOptions, true);
  const scheduleCutoffSite =
    discovered.sites.find((s) => s.relPath === "src/domain/schedule.ts" && s.kind === "M1" && s.originalText === "<" && s.line >= 20 && s.line <= 35) ??
    discovered.sites[0];
  const secondSite =
    discovered.sites.find((s) => s.siteId !== scheduleCutoffSite.siteId && s.relPath === "src/domain/schedule.ts") ??
    discovered.sites[1];
  return { allSites: discovered.sites, scheduleCutoffSite, secondSite };
}
