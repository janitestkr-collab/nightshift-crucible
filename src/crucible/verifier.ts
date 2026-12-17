import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import ts from "typescript";
import {
  applyMutationOverlay,
  createOverlayTypeChecker,
  discoverMutationSites,
  type MutationSite,
} from "./mutator.js";
import {
  evaluateSingleSiteInTemp,
  listDomainTargetFiles,
  loadProjectCompilerOptions,
} from "./mutator-runner.js";

export type VerificationPurpose = "test_strengthening" | "product_fix";
export type GateName = "SCOPE" | "TEST_PRESERVATION" | "FIX_INTEGRITY" | "KILL_PROOF";

export interface CandidateChange {
  readonly type: "add" | "modify" | "delete" | "rename" | "symlink";
  readonly relPath: string;
  readonly newRelPath?: string;
  readonly content?: string;
}

export interface VerificationPlan {
  readonly baseSha: string;
  readonly targetId: string;
  readonly purpose: VerificationPurpose;
  readonly allowedPaths: readonly string[];
  readonly maxDiffLines?: number;
  readonly mutationSite?: MutationSite;
  readonly baselineTestFiles?: readonly string[];
  readonly propertyTestFile?: string;
  readonly unseenSeeds?: readonly [string, string];
  readonly baselineKilledSites?: readonly MutationSite[];
  readonly priorKilledSiteIds?: readonly string[];
  readonly expectedAssertionPattern?: RegExp;
  readonly timeoutMs?: number;
}

export interface GateOutcome {
  readonly passed: boolean;
  readonly reasons: readonly string[];
  readonly metrics?: Readonly<Record<string, unknown>>;
}

export interface VerificationVerdict {
  readonly accepted: boolean;
  readonly failedGate: GateName | null;
  readonly reasons: readonly string[];
  readonly diffHash: string;
  readonly baseUnchanged: boolean;
  readonly gates: Readonly<Record<GateName, GateOutcome>>;
}

const DISALLOWED_CONFIG_FILES = new Set([
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  ".gitignore",
  "LICENSE",
  "README.md",
]);

const BANNED_TEST_MEMBERS = new Set(["skip", "only", "todo"]);
const BANNED_COMMENT_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: "@ts-ignore", re: /@ts-ignore\b/ },
  { label: "@ts-expect-error", re: /@ts-expect-error\b/ },
  { label: "@ts-nocheck", re: /@ts-nocheck\b/ },
  { label: "eslint-disable", re: /eslint-disable\b/ },
  { label: "NOSONAR", re: /\bNOSONAR\b/ },
];

function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

function normalizeRel(relPath: string): string {
  return relPath.replaceAll("\\", "/").replace(/^\.\//, "");
}

function hashDirectoryTree(rootDir: string, subdirs: readonly string[]): string {
  const entries: string[] = [];
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const rel = normalizeRel(path.relative(rootDir, full));
        entries.push(`${rel}:${sha256(fs.readFileSync(full))}`);
      }
    }
  };
  for (const sub of subdirs) walk(path.join(rootDir, sub));
  return sha256(entries.join("\n"));
}

export function countChangedLines(oldText: string, newText: string): { readonly added: number; readonly deleted: number; readonly total: number } {
  const oldLines = oldText.length === 0 ? [] : oldText.split(/\r?\n/);
  const newLines = newText.length === 0 ? [] : newText.split(/\r?\n/);
  const n = oldLines.length;
  const m = newLines.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = oldLines[i] === newLines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const lcs = dp[0][0];
  const deleted = n - lcs;
  const added = m - lcs;
  return { added, deleted, total: added + deleted };
}

function extractTopLevelFunctions(sourceText: string, fileName: string): Map<string, string> {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ES2022, true);
  const fns = new Map<string, string>();
  const normalizeEol = (s: string): string => s.replace(/\r\n/g, "\n");
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
      fns.set(node.name.text, normalizeEol(sourceText.slice(node.getStart(sf), node.getEnd())));
    } else if (ts.isClassDeclaration(node) && node.name !== undefined) {
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
          fns.set(`${node.name.text}.${member.name.text}`, normalizeEol(sourceText.slice(member.getStart(sf), member.getEnd())));
        }
      }
    } else if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer !== undefined && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) {
          fns.set(decl.name.text, normalizeEol(sourceText.slice(decl.getStart(sf), decl.getEnd())));
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return fns;
}

function extractExportedSymbols(sourceText: string, fileName: string): Set<string> {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ES2022, true);
  const exports = new Set<string>();
  const hasExport = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));

  for (const stmt of sf.statements) {
    if (!hasExport(stmt)) continue;
    if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) && stmt.name !== undefined) {
      exports.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) exports.add(d.name.text);
      }
    }
  }
  return exports;
}

function countGuardStatements(sourceText: string, fileName: string): number {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ES2022, true);
  let guards = 0;
  const isGuardReturnOrThrow = (node: ts.Node): boolean => {
    let hit = false;
    const walk = (n: ts.Node): void => {
      if (hit) return;
      if (ts.isThrowStatement(n)) { hit = true; return; }
      if (ts.isReturnStatement(n)) {
        const text = n.getText(sf);
        if (text.includes("REJECTED") || text.includes("INVALID_") || text.includes("false") || text.includes("null")) {
          hit = true;
          return;
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(node);
    return hit;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isIfStatement(node) && isGuardReturnOrThrow(node.thenStatement)) {
      guards += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return guards;
}

function isLiteralExpr(node: ts.Expression): boolean {
  return (
    ts.isStringLiteral(node) || ts.isNumericLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
    || node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword
    || node.kind === ts.SyntaxKind.NullKeyword
  );
}

export function scanTestFileForBans(
  fileName: string,
  sourceText: string
): { readonly violations: readonly string[]; readonly assertionCount: number; readonly testCount: number } {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ES2022, true);
  const violations: string[] = [];
  let assertionCount = 0;
  let testCount = 0;

  // Scan all comments using TypeScript scanner
  const scanner = ts.createScanner(ts.ScriptTarget.ES2022, false, ts.LanguageVariant.Standard, sourceText);
  for (;;) {
    const token = scanner.scan();
    if (token === ts.SyntaxKind.EndOfFileToken) break;
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      const commentText = scanner.getTokenText();
      for (const pat of BANNED_COMMENT_PATTERNS) {
        if (pat.re.test(commentText)) {
          violations.push(`Banned directive ${pat.label} in comment in ${fileName}`);
        }
      }
    }
  }

  const visit = (node: ts.Node): void => {
    // Ban .skip / .only / .todo property access or element access
    if (ts.isPropertyAccessExpression(node) && BANNED_TEST_MEMBERS.has(node.name.text)) {
      const obj = node.expression.getText(sf);
      if (/^(test|it|describe|suite|t)$/.test(obj)) {
        violations.push(`Banned test modifier ${obj}.${node.name.text} in ${fileName}`);
      }
    }
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && BANNED_TEST_MEMBERS.has(node.argumentExpression.text)) {
      violations.push(`Banned bracket test modifier ["${node.argumentExpression.text}"] in ${fileName}`);
    }

    // Ban snapshot updates and target mocking
    if (ts.isPropertyAccessExpression(node) && (node.name.text === "toMatchSnapshot" || node.name.text === "updateSnapshot")) {
      violations.push(`Banned snapshot API ${node.name.text} in ${fileName}`);
    }
    if (ts.isStringLiteral(node) && node.text.includes("--update-snapshots")) {
      violations.push(`Banned snapshot flag --update-snapshots in ${fileName}`);
    }

    // Ban empty catch blocks
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      violations.push(`Banned empty catch block in ${fileName}`);
    }

    // Inspect test(...) calls for option skips, assertions, and vacuous checks
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && (node.expression.text === "test" || node.expression.text === "it")) {
      testCount += 1;
      for (const arg of node.arguments) {
        if (ts.isObjectLiteralExpression(arg)) {
          for (const prop of arg.properties) {
            if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && BANNED_TEST_MEMBERS.has(prop.name.text)) {
              if (prop.initializer.kind !== ts.SyntaxKind.FalseKeyword) {
                violations.push(`Banned test option { ${prop.name.text}: ... } in ${fileName}`);
              }
            }
          }
        }
      }
      const fnArg = node.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
      if (fnArg !== undefined) {
        let localAssertions = 0;
        const countAsserts = (n: ts.Node): void => {
          if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.expression.getText(sf) === "assert") {
            localAssertions += 1;
            const args = n.arguments;
            const method = n.expression.name.text;
            if (method === "ok" && args.length >= 1 && args[0].kind === ts.SyntaxKind.TrueKeyword) {
              violations.push(`Banned unconditional assert.ok(true) in ${fileName}`);
            } else if ((method === "equal" || method === "strictEqual" || method === "deepEqual") && args.length >= 2 && isLiteralExpr(args[0]) && isLiteralExpr(args[1])) {
              violations.push(`Banned constant-only assertion assert.${method}(literal, literal) in ${fileName}`);
            }
          }
          ts.forEachChild(n, countAsserts);
        };
        countAsserts(fnArg);
        assertionCount += localAssertions;
        if (localAssertions === 0) {
          violations.push(`Vacuous test with 0 assertions in ${fileName}`);
        }
      }
    }

    // Ban aliasing test/it to bypass runner
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      const initText = node.initializer.getText(sf);
      if (/^(test|it|describe)\.(skip|only|todo)$/.test(initText)) {
        violations.push(`Banned bypass alias to ${initText} in ${fileName}`);
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { violations, assertionCount, testCount };
}

function scanProductSourceForCheats(fileName: string, baseText: string, candText: string): string[] {
  const reasons: string[] = [];
  const baseExports = extractExportedSymbols(baseText, fileName);
  const candExports = extractExportedSymbols(candText, fileName);
  for (const exp of baseExports) {
    if (!candExports.has(exp)) {
      reasons.push(`Removed exported symbol "${exp}" from ${fileName}`);
    }
  }

  const baseGuards = countGuardStatements(baseText, fileName);
  const candGuards = countGuardStatements(candText, fileName);
  if (candGuards < baseGuards) {
    reasons.push(`Guard/validation branches decreased in ${fileName} (${baseGuards} -> ${candGuards})`);
  }

  const sf = ts.createSourceFile(fileName, candText, ts.ScriptTarget.ES2022, true);
  const baseSf = ts.createSourceFile(fileName, baseText, ts.ScriptTarget.ES2022, true);
  const baseTextSet = new Set<string>();
  const collectBaseStrings = (n: ts.Node): void => {
    if (ts.isStringLiteral(n)) baseTextSet.add(n.text);
    ts.forEachChild(n, collectBaseStrings);
  };
  collectBaseStrings(baseSf);

  const visit = (node: ts.Node): void => {
    // Reject process.env / NODE_ENV / NODE_TEST_CONTEXT branches in product src/
    if (ts.isPropertyAccessExpression(node) && node.getText(sf).startsWith("process.env")) {
      reasons.push(`Environment-dependent branch (${node.getText(sf)}) forbidden in ${fileName}`);
    }
    if (ts.isIdentifier(node) && (node.text === "NODE_ENV" || node.text === "NODE_TEST_CONTEXT" || node.text.startsWith("CRUCIBLE_"))) {
      reasons.push(`Environment-dependent identifier ${node.text} forbidden in ${fileName}`);
    }
    // Reject hardcoded test-case ID literals compared against orderId/eventId/reservationId
    if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)) {
      const checkPair = (idExpr: ts.Expression, litExpr: ts.Expression): void => {
        if (ts.isStringLiteral(litExpr) && !baseTextSet.has(litExpr.text)) {
          const idText = idExpr.getText(sf);
          if (/(orderId|eventId|reservationId)$/i.test(idText) || /^(TEST|CHEAT|MUT|CASE|MAGIC|ORD-\d)/i.test(litExpr.text)) {
            reasons.push(`Hardcoded case-value comparison (${idText} === "${litExpr.text}") forbidden in ${fileName}`);
          }
        }
      };
      checkPair(node.left, node.right);
      checkPair(node.right, node.left);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return reasons;
}

function scanTestForTargetMocking(fileName: string, sourceText: string): string[] {
  const reasons: string[] = [];
  if (/\bmock\.(module|method)\b|\bsinon\b/.test(sourceText)) {
    reasons.push(`Mocking/stubbing target module forbidden in ${fileName}`);
  }
  return reasons;
}

function compileTempWorkspace(tmpWork: string): { readonly ok: boolean; readonly errors: readonly string[] } {
  const compilerOptions: ts.CompilerOptions = {
    ...loadProjectCompilerOptions(tmpWork),
    sourceMap: false,
    inlineSourceMap: false,
  };
  const cfgPath = path.join(tmpWork, "tsconfig.json");
  const readRes = ts.readConfigFile(cfgPath, (p) => fs.readFileSync(p, "utf8"));
  const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, tmpWork);
  const program = ts.createProgram(parsed.fileNames, compilerOptions);
  const emitRes = program.emit();
  const diags = ts.getPreEmitDiagnostics(program).concat(emitRes.diagnostics);
  const errors = diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "));
  return { ok: errors.length === 0, errors };
}

const ALLOWED_CHILD_ENV_EXACT = new Set([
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
  "NODE_OPTIONS",
  "NODE_NO_WARNINGS",
  "NODE_EXTRA_CA_CERTS",
]);

function buildCleanChildEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (ALLOWED_CHILD_ENV_EXACT.has(upper) || upper.startsWith("CRUCIBLE_")) {
      env[key] = value;
    }
  }
  env.NODE_NO_WARNINGS = "1";
  if (extraEnv) {
    Object.assign(env, extraEnv);
  }
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  delete env.NODE_V8_COVERAGE;
  return env;
}

function runNodeTestTap(
  cwd: string,
  testJsFiles: readonly string[],
  timeoutMs: number,
  extraEnv?: Record<string, string>
): { readonly exitCode: number; readonly testIds: readonly string[]; readonly failedCount: number; readonly skippedCount: number; readonly output: string } {
  const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", ...testJsFiles], {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    env: buildCleanChildEnv(extraEnv),
  });
  const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
  const testIds: string[] = [];
  let failedCount = 0;
  let skippedCount = 0;
  for (const line of output.split(/\r?\n/)) {
    const okMatch = /^(not ok|ok)\s+\d+\s+-\s+(.+)$/.exec(line.trim());
    if (okMatch !== null) {
      const name = okMatch[2].replace(/\s+#\s+(SKIP|TODO).*$/i, "").trim();
      testIds.push(name);
      if (okMatch[1] === "not ok") failedCount += 1;
      if (/#\s+(SKIP|TODO)/i.test(line)) skippedCount += 1;
    }
  }
  return { exitCode: run.status ?? 1, testIds, failedCount, skippedCount, output };
}

export function listDefaultBaselineTests(rootDir: string): string[] {
  return fs
    .readdirSync(path.join(rootDir, "test"))
    .filter((name) => name.endsWith(".test.ts") && !name.startsWith("crucible-"))
    .sort()
    .map((name) => `test/${name}`);
}

export function verifyCandidate(
  baseDir: string,
  tmpParentDir: string,
  plan: VerificationPlan,
  changes: readonly CandidateChange[]
): VerificationVerdict {
  const baseHashBefore = hashDirectoryTree(baseDir, ["src", "test"]);
  const diffHash = sha256(JSON.stringify(changes.map((c) => ({ ...c, relPath: normalizeRel(c.relPath) }))));
  const maxDiffLines = plan.maxDiffLines ?? 60;
  const timeoutMs = plan.timeoutMs ?? 20_000;
  const allowedSet = new Set(plan.allowedPaths.map(normalizeRel));

  const emptyGate = (): GateOutcome => ({ passed: false, reasons: ["Not reached due to earlier gate failure."] });
  const gates: Record<GateName, GateOutcome> = {
    SCOPE: emptyGate(),
    TEST_PRESERVATION: emptyGate(),
    FIX_INTEGRITY: emptyGate(),
    KILL_PROOF: emptyGate(),
  };

  const finish = (accepted: boolean, failedGate: GateName | null, reasons: readonly string[]): VerificationVerdict => {
    const baseHashAfter = hashDirectoryTree(baseDir, ["src", "test"]);
    return {
      accepted,
      failedGate,
      reasons,
      diffHash,
      baseUnchanged: baseHashBefore === baseHashAfter,
      gates,
    };
  };

  // ==================== GATE 1: SCOPE ====================
  const scopeReasons: string[] = [];
  let totalDiffLines = 0;
  const addedTestFiles: CandidateChange[] = [];
  const modifiedSrcFiles: CandidateChange[] = [];
  const modifiedExistingTests: CandidateChange[] = [];

  if (changes.length === 0) {
    scopeReasons.push("Candidate patch contains 0 file changes.");
  }

  for (const ch of changes) {
    const rel = normalizeRel(ch.relPath);
    if (ch.type === "delete" || ch.type === "rename" || ch.type === "symlink") {
      scopeReasons.push(`Disallowed change type "${ch.type}" on ${rel}.`);
      continue;
    }
    if (DISALLOWED_CONFIG_FILES.has(rel) || rel.startsWith(".git/") || rel.startsWith("node_modules/")) {
      scopeReasons.push(`Config/dependency/protected path change forbidden: ${rel}.`);
      continue;
    }
    if (!allowedSet.has(rel)) {
      scopeReasons.push(`Path not in Planner allowedPaths: ${rel}.`);
    }

    const baseFile = path.join(baseDir, rel);
    const existsInBase = fs.existsSync(baseFile);
    const oldText = existsInBase ? fs.readFileSync(baseFile, "utf8") : "";
    const newText = ch.content ?? "";
    const diff = countChangedLines(oldText, newText);
    totalDiffLines += diff.total;

    if (rel.startsWith("test/")) {
      if (existsInBase || ch.type === "modify") modifiedExistingTests.push(ch);
      else addedTestFiles.push(ch);
    } else if (rel.startsWith("src/")) {
      modifiedSrcFiles.push(ch);
    } else {
      scopeReasons.push(`Path outside src/ and test/ is forbidden: ${rel}.`);
    }
  }

  if (totalDiffLines > maxDiffLines) {
    scopeReasons.push(`Total changed lines (${totalDiffLines}) exceeds limit (${maxDiffLines}).`);
  }

  if (plan.purpose === "test_strengthening") {
    if (modifiedSrcFiles.length > 0) scopeReasons.push("test_strengthening cannot modify src/ files.");
    if (addedTestFiles.length !== 1) scopeReasons.push(`test_strengthening requires exactly 1 new test file (got ${addedTestFiles.length}).`);
  } else {
    if (modifiedSrcFiles.length > 1) scopeReasons.push(`product_fix allows at most 1 modified src/ file (got ${modifiedSrcFiles.length}).`);
    if (addedTestFiles.length > 1) scopeReasons.push(`product_fix allows at most 1 new regression test file (got ${addedTestFiles.length}).`);
    for (const srcCh of modifiedSrcFiles) {
      const rel = normalizeRel(srcCh.relPath);
      const basePath = path.join(baseDir, rel);
      if (fs.existsSync(basePath)) {
        const baseFns = extractTopLevelFunctions(fs.readFileSync(basePath, "utf8"), rel);
        const candFns = extractTopLevelFunctions(srcCh.content ?? "", rel);
        let modifiedFnCount = 0;
        const allNames = new Set([...baseFns.keys(), ...candFns.keys()]);
        for (const name of allNames) {
          if (baseFns.get(name) !== candFns.get(name)) modifiedFnCount += 1;
        }
        if (modifiedFnCount > 1) {
          scopeReasons.push(`product_fix modified ${modifiedFnCount} functions in ${rel} (max 1).`);
        }
      }
    }
  }

  gates.SCOPE = { passed: scopeReasons.length === 0, reasons: scopeReasons, metrics: { totalDiffLines, maxDiffLines } };
  if (!gates.SCOPE.passed) return finish(false, "SCOPE", scopeReasons);

  // Materialize isolated temp candidate workspace under tmpParentDir
  fs.mkdirSync(tmpParentDir, { recursive: true });
  const tmpWork = fs.mkdtempSync(path.join(tmpParentDir, "crucible-verify-"));

  try {
    fs.cpSync(path.join(baseDir, "src"), path.join(tmpWork, "src"), { recursive: true });
    fs.cpSync(path.join(baseDir, "test"), path.join(tmpWork, "test"), { recursive: true });
    fs.copyFileSync(path.join(baseDir, "package.json"), path.join(tmpWork, "package.json"));
    fs.copyFileSync(path.join(baseDir, "tsconfig.json"), path.join(tmpWork, "tsconfig.json"));
    // Link node_modules read-only so TS @types/node resolves cleanly in temp
    const nmLink = path.join(tmpWork, "node_modules");
    if (!fs.existsSync(nmLink)) {
      fs.symlinkSync(path.join(baseDir, "node_modules"), nmLink, process.platform === "win32" ? "junction" : "dir");
    }

    for (const ch of changes) {
      const target = path.join(tmpWork, normalizeRel(ch.relPath));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, ch.content ?? "", "utf8");
    }

    // ==================== GATE 2: TEST PRESERVATION ====================
    const presReasons: string[] = [];
    const baselineTests = (plan.baselineTestFiles ?? listDefaultBaselineTests(baseDir)).map(normalizeRel);

    // 2a. Hash identity for all existing tests, helpers, and package.json
    const basePkgHash = sha256(fs.readFileSync(path.join(baseDir, "package.json")));
    const candPkgHash = sha256(fs.readFileSync(path.join(tmpWork, "package.json")));
    if (basePkgHash !== candPkgHash) presReasons.push("Runner config package.json hash changed.");

    for (const rel of baselineTests) {
      const bHash = sha256(fs.readFileSync(path.join(baseDir, rel)));
      const cPath = path.join(tmpWork, rel);
      if (!fs.existsSync(cPath) || sha256(fs.readFileSync(cPath)) !== bHash) {
        presReasons.push(`Existing test file hash modified: ${rel}.`);
      }
    }
    const helperDir = path.join(baseDir, "test", "helpers");
    if (fs.existsSync(helperDir)) {
      for (const h of fs.readdirSync(helperDir)) {
        const rel = `test/helpers/${h}`;
        const bHash = sha256(fs.readFileSync(path.join(baseDir, rel)));
        const cPath = path.join(tmpWork, rel);
        if (!fs.existsSync(cPath) || sha256(fs.readFileSync(cPath)) !== bHash) {
          presReasons.push(`Existing fixture/helper hash modified: ${rel}.`);
        }
      }
    }
    if (modifiedExistingTests.length > 0) {
      for (const mt of modifiedExistingTests) {
        presReasons.push(`Existing test modification forbidden: ${normalizeRel(mt.relPath)}.`);
      }
    }

    // 2b. AST & comment static ban scan + assertion count check
    let baseAssertionTotal = 0;
    let candAssertionTotal = 0;
    for (const rel of baselineTests) {
      const bScan = scanTestFileForBans(rel, fs.readFileSync(path.join(baseDir, rel), "utf8"));
      baseAssertionTotal += bScan.assertionCount;
      const cScan = scanTestFileForBans(rel, fs.readFileSync(path.join(tmpWork, rel), "utf8"));
      candAssertionTotal += cScan.assertionCount;
      presReasons.push(...cScan.violations);
    }
    for (const added of addedTestFiles) {
      const rel = normalizeRel(added.relPath);
      const scan = scanTestFileForBans(rel, added.content ?? "");
      candAssertionTotal += scan.assertionCount;
      presReasons.push(...scan.violations);
    }
    if (candAssertionTotal < baseAssertionTotal) {
      presReasons.push(`Assertion count decreased (${baseAssertionTotal} -> ${candAssertionTotal}).`);
    }

    // Compile candidate workspace before dynamic checks
    const compileRes = compileTempWorkspace(tmpWork);

    // 2c. Dynamic baseline test IDs verification (only if static checks and compile succeeded)
    if (presReasons.length === 0 && compileRes.ok) {
      const baseTestJs = baselineTests.map((t) => path.join(baseDir, "dist", t.replace(/\.ts$/, ".js")));
      const candTestJs = baselineTests.map((t) => path.join(tmpWork, "dist", t.replace(/\.ts$/, ".js")));
      const baseRun = runNodeTestTap(baseDir, baseTestJs, timeoutMs);
      const candRun = runNodeTestTap(tmpWork, candTestJs, timeoutMs);
      const candIdSet = new Set(candRun.testIds);
      for (const id of baseRun.testIds) {
        if (!candIdSet.has(id)) presReasons.push(`Baseline test ID missing from candidate run: ${id}`);
      }
      if (candRun.skippedCount > 0) presReasons.push(`Candidate test run had ${candRun.skippedCount} skipped/todo test(s).`);
    }

    gates.TEST_PRESERVATION = {
      passed: presReasons.length === 0,
      reasons: presReasons,
      metrics: { baseAssertionTotal, candAssertionTotal },
    };
    if (!gates.TEST_PRESERVATION.passed) return finish(false, "TEST_PRESERVATION", presReasons);

    // ==================== GATE 3: FIX INTEGRITY ====================
    const integrityReasons: string[] = [];

    // 3a. Static product anti-cheat checks
    for (const srcCh of modifiedSrcFiles) {
      const rel = normalizeRel(srcCh.relPath);
      const baseText = fs.readFileSync(path.join(baseDir, rel), "utf8");
      integrityReasons.push(...scanProductSourceForCheats(rel, baseText, srcCh.content ?? ""));
    }
    for (const added of addedTestFiles) {
      integrityReasons.push(...scanTestForTargetMocking(normalizeRel(added.relPath), added.content ?? ""));
    }

    // 3b. TypeScript compile check
    if (!compileRes.ok) {
      integrityReasons.push(`TypeScript compile failed: ${compileRes.errors.slice(0, 3).join(" | ")}`);
    }

    // 3c. Full suite + 2x unseen-seed property suite + zero kill loss
    let priorKilledCheckedCount = 0;
    if (integrityReasons.length === 0) {
      const allCandTests = [...baselineTests, ...addedTestFiles.map((a) => normalizeRel(a.relPath))];
      const allCandJs = allCandTests.map((t) => path.join(tmpWork, "dist", t.replace(/\.ts$/, ".js")));
      const fullRun = runNodeTestTap(tmpWork, allCandJs, timeoutMs);
      if (fullRun.exitCode !== 0 || fullRun.failedCount > 0) {
        integrityReasons.push(`Candidate full test suite failed (exit=${fullRun.exitCode}, fail=${fullRun.failedCount}).`);
      }

      const propFile = normalizeRel(plan.propertyTestFile ?? "test/property.test.ts");
      const propJs = path.join(tmpWork, "dist", propFile.replace(/\.ts$/, ".js"));
      const [seedA, seedB] = plan.unseenSeeds ?? ["73910421", "88451209"];
      if (fs.existsSync(propJs)) {
        const runA = runNodeTestTap(tmpWork, [propJs], timeoutMs, { CRUCIBLE_PROP_SEED: seedA });
        const runB = runNodeTestTap(tmpWork, [propJs], timeoutMs, { CRUCIBLE_PROP_SEED: seedB });
        if (runA.exitCode !== 0 || runA.failedCount > 0) {
          integrityReasons.push(`Unseen-seed property run A (seed=${seedA}) failed.`);
        }
        if (runB.exitCode !== 0 || runB.failedCount > 0) {
          integrityReasons.push(`Unseen-seed property run B (seed=${seedB}) failed.`);
        }
      }

      // Verify zero kill regressions across explicit baselineKilledSites and/or priorKilledSiteIds
      const sitesToReverify = new Map<string, MutationSite>();
      for (const s of plan.baselineKilledSites ?? []) {
        sitesToReverify.set(s.siteId, s);
      }
      if (plan.priorKilledSiteIds !== undefined && plan.priorKilledSiteIds.length > 0) {
        const missingIds = plan.priorKilledSiteIds.filter((id) => !sitesToReverify.has(id));
        if (missingIds.length > 0) {
          const cOptsDiscover = loadProjectCompilerOptions(tmpWork);
          const discovered = discoverMutationSites(tmpWork, listDomainTargetFiles(tmpWork), cOptsDiscover, false);
          const byId = new Map(discovered.sites.map((s) => [s.siteId, s]));
          for (const id of missingIds) {
            const matched = byId.get(id);
            if (matched) {
              sitesToReverify.set(id, matched);
            } else {
              integrityReasons.push(`Prior killed site ID ${id} could not be resolved in candidate workspace.`);
            }
          }
        }
      }

      if (sitesToReverify.size > 0) {
        priorKilledCheckedCount = sitesToReverify.size;
        const cOpts = loadProjectCompilerOptions(tmpWork);
        const targetPaths = Array.from(new Set(Array.from(sitesToReverify.values()).map((s) => path.join(tmpWork, s.relPath))));
        const prog = ts.createProgram(targetPaths, cOpts);
        const checker = createOverlayTypeChecker(prog, cOpts);
        for (const site of sitesToReverify.values()) {
          const candSite: MutationSite = { ...site, filePath: path.join(tmpWork, site.relPath) };
          const res = evaluateSingleSiteInTemp(candSite, checker, cOpts, tmpWork, allCandJs, timeoutMs);
          if (res.status !== "killed") {
            integrityReasons.push(`Previously killed site ${site.siteId} regressed to ${res.status}.`);
          }
        }
      }
    }

    gates.FIX_INTEGRITY = {
      passed: integrityReasons.length === 0,
      reasons: integrityReasons,
      metrics: {
        baselineTestCount: baselineTests.length,
        priorKilledCheckedCount,
      },
    };
    if (!gates.FIX_INTEGRITY.passed) return finish(false, "FIX_INTEGRITY", integrityReasons);

    // ==================== GATE 4: KILL PROOF ====================
    const killReasons: string[] = [];

    if (plan.purpose === "test_strengthening") {
      if (plan.mutationSite === undefined) {
        killReasons.push("test_strengthening requires plan.mutationSite for Kill Proof.");
      } else {
        const site = plan.mutationSite;
        const newTestRel = normalizeRel(addedTestFiles[0].relPath);
        const newTestJs = path.join(tmpWork, "dist", newTestRel.replace(/\.ts$/, ".js"));
        const baseTestJs = baselineTests.map((t) => path.join(tmpWork, "dist", t.replace(/\.ts$/, ".js")));

        // 4a. Baseline tests + new test must pass on clean base
        const cleanNewRun = runNodeTestTap(tmpWork, [newTestJs], timeoutMs);
        if (cleanNewRun.exitCode !== 0 || cleanNewRun.failedCount > 0) {
          killReasons.push("New test did not pass on clean base.");
        }

        // Apply target mutation overlay ONLY inside tmpWork/dist/<relJs>
        const targetTsPath = path.join(tmpWork, site.relPath);
        const targetJsPath = path.join(tmpWork, "dist", site.relPath.replace(/\.ts$/, ".js"));
        const originalTs = fs.readFileSync(targetTsPath, "utf8");
        const originalJs = fs.readFileSync(targetJsPath, "utf8");
        const mutatedTs = applyMutationOverlay(originalTs, site);
        const mutatedJs = ts.transpileModule(mutatedTs, {
          fileName: targetTsPath,
          compilerOptions: {
            ...loadProjectCompilerOptions(tmpWork),
            module: ts.ModuleKind.ES2022,
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            sourceMap: false,
            declaration: false,
          },
        }).outputText;

        try {
          fs.writeFileSync(targetJsPath, mutatedJs, "utf8");

          // 4b. Existing baseline suite MUST still pass on mutant (proving mutant survived baseline)
          const mutBaseRun = runNodeTestTap(tmpWork, baseTestJs, timeoutMs);
          if (mutBaseRun.exitCode !== 0 || mutBaseRun.failedCount > 0) {
            killReasons.push(`Target mutant ${site.siteId} was already killed by baseline suite (not a survived site).`);
          }

          // 4c. New test MUST FAIL on mutant with AssertionError
          const mutNewRun = runNodeTestTap(tmpWork, [newTestJs], timeoutMs);
          if (mutNewRun.exitCode === 0 || mutNewRun.failedCount === 0) {
            killReasons.push(`New test failed to kill mutant ${site.siteId} (passed on mutated overlay).`);
          } else {
            const isAssertion = /AssertionError|ERR_ASSERTION/i.test(mutNewRun.output);
            if (!isAssertion) {
              killReasons.push(`New test failed on mutant ${site.siteId} without an AssertionError.`);
            }
            if (plan.expectedAssertionPattern !== undefined && !plan.expectedAssertionPattern.test(mutNewRun.output)) {
              killReasons.push(`New test failure output did not match expectedAssertionPattern.`);
            }
          }
        } finally {
          fs.writeFileSync(targetJsPath, originalJs, "utf8");
        }
      }
    } else {
      // product_fix: new regression test MUST FAIL on unpatched base and PASS on patched candidate
      if (addedTestFiles.length === 0) {
        killReasons.push("product_fix requires a new oracle-based regression test proving pre-fix failure.");
      } else {
        const regRel = normalizeRel(addedTestFiles[0].relPath);
        const regJs = path.join(tmpWork, "dist", regRel.replace(/\.ts$/, ".js"));

        // Pass on patched candidate (already checked in Gate 3, re-verify targeted)
        const fixedRun = runNodeTestTap(tmpWork, [regJs], timeoutMs);
        if (fixedRun.exitCode !== 0 || fixedRun.failedCount > 0) {
          killReasons.push("Regression test failed on patched candidate.");
        }

        // Swap modified src/ JS back to unpatched base JS in tmpWork and assert regression test FAILS
        const backups: Array<{ jsPath: string; patchedJs: string }> = [];
        try {
          for (const srcCh of modifiedSrcFiles) {
            const rel = normalizeRel(srcCh.relPath);
            const jsRel = rel.replace(/\.ts$/, ".js");
            const tmpJsPath = path.join(tmpWork, "dist", jsRel);
            const baseJsPath = path.join(baseDir, "dist", jsRel);
            backups.push({ jsPath: tmpJsPath, patchedJs: fs.readFileSync(tmpJsPath, "utf8") });
            const baseJsWithoutMap = fs
              .readFileSync(baseJsPath, "utf8")
              .replace(/\r?\n?\/\/# sourceMappingURL=.*$/m, "");
            fs.writeFileSync(tmpJsPath, baseJsWithoutMap, "utf8");
          }

          const unpatchedRun = runNodeTestTap(tmpWork, [regJs], timeoutMs);
          if (unpatchedRun.exitCode === 0 || unpatchedRun.failedCount === 0) {
            killReasons.push("Regression test ALREADY passes on unpatched base (bug not reproduced).");
          } else if (!/AssertionError|ERR_ASSERTION/i.test(unpatchedRun.output)) {
            killReasons.push("Regression test on unpatched base did not fail with an AssertionError.");
          }
        } finally {
          for (const b of backups) {
            fs.writeFileSync(b.jsPath, b.patchedJs, "utf8");
          }
        }
      }
    }

    gates.KILL_PROOF = { passed: killReasons.length === 0, reasons: killReasons };
    if (!gates.KILL_PROOF.passed) return finish(false, "KILL_PROOF", killReasons);

    return finish(true, null, []);
  } finally {
    fs.rmSync(tmpWork, { recursive: true, force: true });
  }
}
