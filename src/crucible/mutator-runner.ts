import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  applyMutationOverlay,
  createOverlayTypeChecker,
  discoverMutationSites,
  summarizeCohort,
  type CohortSummary,
  type MutationKind,
  type MutationRunResult,
  type MutationSite,
} from "./mutator.js";
import { compareCodeUnits } from "./utils.js";

export interface RunnerOptions {
  readonly rootDir: string;
  readonly tmpParentDir: string;
  readonly timeoutMs?: number;
  readonly testFiles?: readonly string[];
}

export function loadProjectCompilerOptions(rootDir: string): ts.CompilerOptions {
  const cfgPath = path.join(rootDir, "tsconfig.json");
  const readRes = ts.readConfigFile(cfgPath, (p) => fs.readFileSync(p, "utf8"));
  if (readRes.error !== undefined) {
    throw new Error(`Failed to read tsconfig.json: ${ts.flattenDiagnosticMessageText(readRes.error.messageText, "\n")}`);
  }
  const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, rootDir);
  return parsed.options;
}

export function listDomainTargetFiles(rootDir: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts") && entry.name !== "index.ts") {
        files.push(path.relative(rootDir, full).replaceAll("\\", "/"));
      }
    }
  };
  walk(path.join(rootDir, "src", "domain"));
  walk(path.join(rootDir, "src", "cli"));
  return files.sort(compareCodeUnits);
}

export function selectStratifiedSample(sites: readonly MutationSite[], sampleSize: number): MutationSite[] {
  const kinds: MutationKind[] = ["M1", "M2", "M3", "M4", "M5"];
  const buckets = new Map<MutationKind, MutationSite[]>(kinds.map((k) => [k, []]));
  for (const s of sites) {
    buckets.get(s.kind)?.push(s);
  }
  const picked: MutationSite[] = [];
  const pickedIds = new Set<string>();
  const targetTotal = Math.min(sampleSize, sites.length);

  for (const k of kinds) {
    const list = buckets.get(k) ?? [];
    if (list.length === 0) continue;
    const quota = Math.max(1, Math.round((list.length / sites.length) * targetTotal));
    const step = Math.max(1, Math.floor(list.length / quota));
    for (let i = 0; i < list.length && picked.length < targetTotal; i += step) {
      if (picked.filter((p) => p.kind === k).length >= quota) break;
      const item = list[i];
      if (!pickedIds.has(item.siteId)) {
        pickedIds.add(item.siteId);
        picked.push(item);
      }
    }
  }

  for (const s of sites) {
    if (picked.length >= targetTotal) break;
    if (!pickedIds.has(s.siteId)) {
      pickedIds.add(s.siteId);
      picked.push(s);
    }
  }

  return picked.slice(0, targetTotal);
}

function transpileSingleModuleToJs(mutatedTs: string, fileName: string, options: ts.CompilerOptions): string {
  const res = ts.transpileModule(mutatedTs, {
    fileName,
    compilerOptions: {
      ...options,
      module: ts.ModuleKind.ES2022,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      sourceMap: false,
      declaration: false,
      inlineSourceMap: false,
    },
  });
  return res.outputText;
}

const ALLOWED_MUTATOR_ENV_EXACT = new Set([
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

const ALLOWED_MUTATOR_ENV_PREFIXES = [
  "NODE_",
  "TIRION_",
  "CRUCIBLE_",
  "OMEGA_",
  "OLLAMA_",
  "NPM_CONFIG_",
] as const;

function buildSanitizedMutatorEnv(): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (
      ALLOWED_MUTATOR_ENV_EXACT.has(upper) ||
      ALLOWED_MUTATOR_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
    ) {
      childEnv[k] = v;
    }
  }
  childEnv.NODE_NO_WARNINGS = "1";
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.NODE_TEST_WORKER_ID;
  delete childEnv.NODE_V8_COVERAGE;
  return childEnv;
}

export function evaluateSingleSiteInTemp(
  site: MutationSite,
  checkOverlay: (filePath: string, mutatedSource: string) => readonly ts.Diagnostic[],
  compilerOptions: ts.CompilerOptions,
  tmpWorkspaceDir: string,
  testJsPaths: readonly string[],
  timeoutMs: number
): MutationRunResult {
  const t0 = performance.now();
  const originalTs = fs.readFileSync(site.filePath, "utf8");
  const mutatedTs = applyMutationOverlay(originalTs, site);

  const diags = checkOverlay(site.filePath, mutatedTs);
  if (diags.length > 0) {
    return {
      siteId: site.siteId,
      kind: site.kind,
      relPath: site.relPath,
      line: site.line,
      status: "typeError",
      elapsedMs: Math.round(performance.now() - t0),
      detail: ts.flattenDiagnosticMessageText(diags[0].messageText, " "),
    };
  }

  const relJs = site.relPath.replace(/\.ts$/, ".js");
  const targetJsPath = path.join(tmpWorkspaceDir, "dist", relJs);
  const originalJs = fs.readFileSync(targetJsPath, "utf8");
  const mutatedJs = transpileSingleModuleToJs(mutatedTs, site.filePath, compilerOptions);

  try {
    fs.writeFileSync(targetJsPath, mutatedJs, "utf8");
    const childEnv = buildSanitizedMutatorEnv();
    const run = spawnSync(process.execPath, ["--test", "--test-concurrency=2", ...testJsPaths], {
      cwd: tmpWorkspaceDir,
      encoding: "utf8",
      timeout: timeoutMs,
      env: childEnv,
      windowsHide: true,
    });
    const elapsedMs = Math.round(performance.now() - t0);

    if (run.error !== undefined && (run.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
      return { siteId: site.siteId, kind: site.kind, relPath: site.relPath, line: site.line, status: "timeout", elapsedMs };
    }
    if (run.status === 0) {
      return { siteId: site.siteId, kind: site.kind, relPath: site.relPath, line: site.line, status: "survived", elapsedMs };
    }
    const combined = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
    const isLoadCrash = /ERR_MODULE_NOT_FOUND|SyntaxError:/i.test(combined);
    const hasAssertionKill = /AssertionError|ERR_ASSERTION/i.test(combined) || (!isLoadCrash && /fail\s+[1-9]\d*/i.test(combined));
    if (!isLoadCrash && hasAssertionKill) {
      return { siteId: site.siteId, kind: site.kind, relPath: site.relPath, line: site.line, status: "killed", elapsedMs };
    }
    return {
      siteId: site.siteId,
      kind: site.kind,
      relPath: site.relPath,
      line: site.line,
      status: "runtimeError",
      elapsedMs,
      detail: combined.slice(0, 200),
    };
  } finally {
    fs.writeFileSync(targetJsPath, originalJs, "utf8");
  }
}

export function copyDistWithoutSourceMaps(srcDistDir: string, dstDistDir: string): void {
  fs.mkdirSync(dstDistDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDistDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDistDir, entry.name);
    const dstPath = path.join(dstDistDir, entry.name);
    if (entry.isDirectory()) {
      copyDistWithoutSourceMaps(srcPath, dstPath);
    } else if (entry.name.endsWith(".map")) {
      continue;
    } else if (entry.name.endsWith(".js")) {
      const content = fs.readFileSync(srcPath, "utf8").replace(/\r?\n?\/\/# sourceMappingURL=.*$/m, "");
      fs.writeFileSync(dstPath, content, "utf8");
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

export function runMutationCohort(
  sites: readonly MutationSite[],
  options: RunnerOptions
): { readonly results: readonly MutationRunResult[]; readonly summary: CohortSummary } {
  const compilerOptions = loadProjectCompilerOptions(options.rootDir);
  const allTargets = listDomainTargetFiles(options.rootDir).map((f) => path.resolve(options.rootDir, f));
  const baseProgram = ts.createProgram(allTargets, compilerOptions);
  const checkOverlay = createOverlayTypeChecker(baseProgram, compilerOptions);
  const timeoutMs = options.timeoutMs ?? 15_000;

  fs.mkdirSync(options.tmpParentDir, { recursive: true });
  const tmpWork = fs.mkdtempSync(path.join(options.tmpParentDir, "crucible-mut-"));

  try {
    copyDistWithoutSourceMaps(path.join(options.rootDir, "dist"), path.join(tmpWork, "dist"));
    fs.copyFileSync(path.join(options.rootDir, "package.json"), path.join(tmpWork, "package.json"));

    const testDir = path.join(tmpWork, "dist", "test");
    const testJsPaths = (
      options.testFiles
        ? options.testFiles.map((f) => path.join(tmpWork, "dist", f.replace(/\.ts$/, ".js")))
        : fs
            .readdirSync(testDir)
            .filter((name) => name.endsWith(".test.js") && !name.startsWith("crucible-"))
            .sort(compareCodeUnits)
            .map((name) => path.join(testDir, name))
    );

    // Preflight: verify clean baseline passes in temp workspace so load errors can never masquerade as kills
    const preflightEnv = buildSanitizedMutatorEnv();
    const preflight = spawnSync(process.execPath, ["--test", ...testJsPaths], {
      cwd: tmpWork,
      encoding: "utf8",
      timeout: timeoutMs,
      env: preflightEnv,
    });
    if (preflight.status !== 0) {
      throw new Error(`Clean baseline preflight failed in temp workspace: ${(preflight.stderr || preflight.stdout).slice(0, 300)}`);
    }

    const results: MutationRunResult[] = [];
    for (const site of sites) {
      results.push(evaluateSingleSiteInTemp(site, checkOverlay, compilerOptions, tmpWork, testJsPaths, timeoutMs));
    }
    return { results, summary: summarizeCohort(results) };
  } finally {
    fs.rmSync(tmpWork, { recursive: true, force: true });
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const rootDir = process.cwd();
  const sampleArgIdx = process.argv.indexOf("--sample");
  const sampleSize = sampleArgIdx !== -1 && process.argv[sampleArgIdx + 1]
    ? Number.parseInt(process.argv[sampleArgIdx + 1], 10)
    : 30;
  const discoverOnly = process.argv.includes("--discover-only");

  const compilerOptions = loadProjectCompilerOptions(rootDir);
  const targetFiles = listDomainTargetFiles(rootDir);
  const discovered = discoverMutationSites(rootDir, targetFiles, compilerOptions, true);

  const byKind: Record<MutationKind, number> = { M1: 0, M2: 0, M3: 0, M4: 0, M5: 0 };
  for (const s of discovered.sites) byKind[s.kind] += 1;

  if (discoverOnly) {
    console.log(JSON.stringify({
      totalValidSites: discovered.sites.length,
      byKind,
      skippedTypeErrors: discovered.skippedTypeErrors,
      deduplicated: discovered.deduplicated,
    }, null, 2));
    process.exit(0);
  }

  const sample = selectStratifiedSample(discovered.sites, sampleSize);
  const cohort = runMutationCohort(sample, {
    rootDir,
    tmpParentDir: path.resolve(process.env.CRUCIBLE_TMP_DIR ?? os.tmpdir()),
    timeoutMs: 15_000,
  });

  const survivedSites = cohort.results
    .filter((r) => r.status === "survived")
    .map((r) => {
      const s = sample.find((item) => item.siteId === r.siteId);
      return { siteId: r.siteId, kind: r.kind, relPath: r.relPath, line: r.line, orig: s?.originalText, repl: s?.replacementText };
    });

  console.log(JSON.stringify({
    totalValidSites: discovered.sites.length,
    byKind,
    skippedTypeErrors: discovered.skippedTypeErrors,
    deduplicated: discovered.deduplicated,
    sampleSize: sample.length,
    summary: cohort.summary,
    survivedSites,
  }, null, 2));
}
