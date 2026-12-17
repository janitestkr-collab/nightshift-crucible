import { createHash } from "node:crypto";
import path from "node:path";
import ts from "typescript";

export type MutationKind = "M1" | "M2" | "M3" | "M4" | "M5";
export type MutationStatus =
  | "killed" | "survived" | "typeError" | "timeout" | "runtimeError" | "provenEquivalent";

export interface MutationSite {
  readonly siteId: string;
  readonly kind: MutationKind;
  readonly filePath: string;
  readonly relPath: string;
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly operator: string;
  readonly originalText: string;
  readonly replacementText: string;
  readonly outputHash: string;
}

export interface MutationRunResult {
  readonly siteId: string;
  readonly kind: MutationKind;
  readonly relPath: string;
  readonly line: number;
  readonly status: MutationStatus;
  readonly elapsedMs: number;
  readonly detail?: string;
}

export interface CohortSummary {
  readonly total: number;
  readonly killed: number;
  readonly survived: number;
  readonly typeError: number;
  readonly timeout: number;
  readonly runtimeError: number;
  readonly provenEquivalent: number;
  readonly mutationScore: number | null;
  readonly totalMs: number;
  readonly avgMs: number;
  readonly p25Ms: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
}

const INTEGER_MATH_METHODS = new Set(["floor", "ceil", "round", "trunc", "imul", "clz32", "sign"]);
const PRESERVING_MATH_METHODS = new Set(["abs", "min", "max"]);
const FLOAT_CONSTANTS = new Set([
  "Math.PI",
  "Math.E",
  "Math.LN2",
  "Math.LN10",
  "Math.LOG2E",
  "Math.LOG10E",
  "Math.SQRT1_2",
  "Math.SQRT2",
  "Number.EPSILON",
  "Number.NaN",
  "Number.POSITIVE_INFINITY",
  "Number.NEGATIVE_INFINITY",
]);
const M1_MAP = new Map<ts.SyntaxKind, [string, string]>([
  [ts.SyntaxKind.LessThanToken, ["<", "<="]], [ts.SyntaxKind.LessThanEqualsToken, ["<=", "<"]],
  [ts.SyntaxKind.GreaterThanToken, [">", ">="]], [ts.SyntaxKind.GreaterThanEqualsToken, [">=", ">"]],
]);
const M2_MAP = new Map<ts.SyntaxKind, [string, string]>([
  [ts.SyntaxKind.AmpersandAmpersandToken, ["&&", "||"]], [ts.SyntaxKind.BarBarToken, ["||", "&&"]],
]);
const M3_MAP = new Map<ts.SyntaxKind, [string, string]>([
  [ts.SyntaxKind.EqualsEqualsEqualsToken, ["===", "!=="]], [ts.SyntaxKind.ExclamationEqualsEqualsToken, ["!==", "==="]],
]);
const M4_MAP = new Map<ts.SyntaxKind, [string, string]>([
  [ts.SyntaxKind.PlusToken, ["+", "-"]], [ts.SyntaxKind.MinusToken, ["-", "+"]],
]);

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isStrictTypeFlag(type: ts.Type, allowedMask: ts.TypeFlags): boolean {
  if ((type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) !== 0) return false;
  if (type.isUnion()) return type.types.length > 0 && type.types.every((t) => (t.flags & allowedMask) !== 0);
  return (type.flags & allowedMask) !== 0;
}

function isStrictNumber(checker: ts.TypeChecker, node: ts.Expression): boolean {
  return isStrictTypeFlag(checker.getTypeAtLocation(node), ts.TypeFlags.NumberLike);
}

function isStrictBoolean(checker: ts.TypeChecker, node: ts.Expression): boolean {
  return isStrictTypeFlag(checker.getTypeAtLocation(node), ts.TypeFlags.BooleanLike);
}

function isNullOrUndefinedExpr(node: ts.Expression): boolean {
  return node.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(node) && node.text === "undefined");
}

function hasSideEffect(node: ts.Node): boolean {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (
      (ts.isPrefixUnaryExpression(n) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken))
      || ts.isPostfixUnaryExpression(n)
      || ts.isDeleteExpression(n)
      || ts.isAwaitExpression(n)
      || ts.isYieldExpression(n)
      || ts.isCallExpression(n)
      || ts.isNewExpression(n)
      || ts.isTaggedTemplateExpression(n)
      || (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return found;
}

function hasNonIntegerFloatType(type: ts.Type): boolean {
  if (type.isNumberLiteral()) {
    return !Number.isInteger(type.value);
  }
  if (type.isUnion()) {
    return type.types.some((t) => t.isNumberLiteral() && !Number.isInteger(t.value));
  }
  return false;
}

function hasNonIntegerFloatExpr(checker: ts.TypeChecker, node: ts.Expression, seenDecls = new Set<ts.Node>()): boolean {
  if (hasNonIntegerFloatType(checker.getTypeAtLocation(node))) {
    return true;
  }
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n)) {
      walk(n.expression);
      return;
    }
    if (ts.isNumericLiteral(n)) {
      const val = Number(n.text);
      if (!Number.isInteger(val) || n.text.includes(".")) {
        found = true;
      }
      return;
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.SlashToken) {
      found = true;
      return;
    }
    if (ts.isPropertyAccessExpression(n)) {
      const fullName = `${n.expression.getText()}.${n.name.text}`;
      if (FLOAT_CONSTANTS.has(fullName)) {
        found = true;
        return;
      }
    }
    if (ts.isCallExpression(n)) {
      if (ts.isIdentifier(n.expression)) {
        if (n.expression.text === "parseInt") {
          return;
        }
        if (n.expression.text === "parseFloat" || n.expression.text === "Number") {
          found = true;
          return;
        }
      }
      if (ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression)) {
        const objName = n.expression.expression.text;
        const propName = n.expression.name.text;
        if (objName === "Math") {
          if (INTEGER_MATH_METHODS.has(propName)) {
            return;
          }
          if (PRESERVING_MATH_METHODS.has(propName)) {
            for (const arg of n.arguments) walk(arg);
            return;
          }
          found = true;
          return;
        }
        if (objName === "Number" && propName === "parseInt") {
          return;
        }
        if (objName === "Number" && propName === "parseFloat") {
          found = true;
          return;
        }
      }
    }
    if (ts.isIdentifier(n)) {
      const sym = checker.getSymbolAtLocation(n);
      const decl = sym?.valueDeclaration;
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer !== undefined && !seenDecls.has(decl)) {
        seenDecls.add(decl);
        if (hasNonIntegerFloatExpr(checker, decl.initializer, seenDecls)) {
          found = true;
          return;
        }
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return found;
}

function isIntegerArithmeticOperand(checker: ts.TypeChecker, node: ts.Expression): boolean {
  return isStrictNumber(checker, node) && !hasNonIntegerFloatExpr(checker, node);
}

function isInsideAsyncFunction(node: ts.Node): boolean {
  for (let cur: ts.Node | undefined = node.parent; cur !== undefined; cur = cur.parent) {
    if (ts.isFunctionLike(cur)) {
      return ts.canHaveModifiers(cur) && Boolean(ts.getModifiers(cur)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
    }
  }
  return false;
}

function isInsideForHeader(node: ts.Node): boolean {
  let prev: ts.Node = node;
  for (let cur: ts.Node | undefined = node.parent; cur !== undefined; cur = cur.parent) {
    if (
      ts.isForStatement(cur) &&
      (cur.initializer === prev || cur.condition === prev || cur.incrementor === prev)
    ) {
      return true;
    }
    prev = cur;
  }
  return false;
}

export function applyMutationOverlay(sourceText: string, site: Pick<MutationSite, "start" | "end" | "replacementText">): string {
  return sourceText.slice(0, site.start) + site.replacementText + sourceText.slice(site.end);
}

export function createOverlayTypeChecker(baseProgram: ts.Program, compilerOptions: ts.CompilerOptions) {
  const sfCache = new Map<string, ts.SourceFile>();
  for (const sf of baseProgram.getSourceFiles()) sfCache.set(path.resolve(sf.fileName).toLowerCase(), sf);
  const host = ts.createCompilerHost(compilerOptions, true);
  const origGet = host.getSourceFile.bind(host);
  let activePath = "";
  let activeSf: ts.SourceFile | undefined;

  host.getSourceFile = (name, langVersion, onError, shouldCreate) => {
    const key = path.resolve(name).toLowerCase();
    if (key === activePath && activeSf !== undefined) return activeSf;
    return sfCache.get(key) ?? origGet(name, langVersion, onError, shouldCreate);
  };

  return (filePath: string, mutatedSource: string): readonly ts.Diagnostic[] => {
    activePath = path.resolve(filePath).toLowerCase();
    activeSf = ts.createSourceFile(filePath, mutatedSource, compilerOptions.target ?? ts.ScriptTarget.ES2022, true);
    const prog = ts.createProgram(baseProgram.getRootFileNames(), compilerOptions, host, baseProgram);
    const sf = prog.getSourceFile(filePath);
    activePath = "";
    activeSf = undefined;
    return sf === undefined ? [] : [...prog.getSyntacticDiagnostics(sf), ...prog.getSemanticDiagnostics(sf)];
  };
}

export function discoverMutationSites(
  rootDir: string,
  targetFiles: readonly string[],
  compilerOptions: ts.CompilerOptions,
  filterTypeErrors = true
): { readonly sites: readonly MutationSite[]; readonly skippedTypeErrors: number; readonly deduplicated: number } {
  const absFiles = targetFiles.map((f) => path.resolve(rootDir, f));
  const program = ts.createProgram(absFiles, compilerOptions);
  const checker = program.getTypeChecker();
  const checkOverlay = filterTypeErrors ? createOverlayTypeChecker(program, compilerOptions) : null;
  const sites: MutationSite[] = [];
  const seenOutputs = new Set<string>();
  let skippedTypeErrors = 0;
  let deduplicated = 0;

  const tryRegister = (
    sf: ts.SourceFile, kind: MutationKind, start: number, end: number, operator: string, replacementText: string
  ): void => {
    const sourceText = sf.getFullText();
    const originalText = sourceText.slice(start, end);
    const relPath = path.relative(rootDir, sf.fileName).replaceAll("\\", "/");
    const mutatedSource = sourceText.slice(0, start) + replacementText + sourceText.slice(end);
    const outputHash = sha256Hex(mutatedSource);
    const dedupKey = `${relPath}:${outputHash}`;
    if (seenOutputs.has(dedupKey)) { deduplicated += 1; return; }
    if (checkOverlay !== null && (kind === "M2" || kind === "M3") && checkOverlay(sf.fileName, mutatedSource).length > 0) {
      skippedTypeErrors += 1;
      return;
    }
    seenOutputs.add(dedupKey);
    const line = sf.getLineAndCharacterOfPosition(start).line + 1;
    const siteId = sha256Hex(JSON.stringify([relPath, start, end, operator, originalText])).slice(0, 16);
    sites.push({ siteId, kind, filePath: sf.fileName, relPath, start, end, line, operator, originalText, replacementText, outputHash });
  };

  for (const absFile of absFiles) {
    const sf = program.getSourceFile(absFile);
    if (sf === undefined) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node)) {
        const opKind = node.operatorToken.kind;
        const m1 = M1_MAP.get(opKind);
        if (m1 !== undefined && isStrictNumber(checker, node.left) && isStrictNumber(checker, node.right)) {
          tryRegister(sf, "M1", node.operatorToken.getStart(sf), node.operatorToken.getEnd(), m1[0], m1[1]);
        }
        const m2 = M2_MAP.get(opKind);
        if (m2 !== undefined && isStrictBoolean(checker, node.left) && isStrictBoolean(checker, node.right) && !hasSideEffect(node.right)) {
          tryRegister(sf, "M2", node.operatorToken.getStart(sf), node.operatorToken.getEnd(), m2[0], m2[1]);
        }
        const m4 = M4_MAP.get(opKind);
        if (
          m4 !== undefined &&
          !isInsideForHeader(node) &&
          isIntegerArithmeticOperand(checker, node.left) &&
          isIntegerArithmeticOperand(checker, node.right)
        ) {
          tryRegister(sf, "M4", node.operatorToken.getStart(sf), node.operatorToken.getEnd(), m4[0], m4[1]);
        }
      } else if (ts.isIfStatement(node) && ts.isBinaryExpression(node.expression)) {
        const bin = node.expression;
        const m3 = M3_MAP.get(bin.operatorToken.kind);
        if (m3 !== undefined && (isNullOrUndefinedExpr(bin.left) || isNullOrUndefinedExpr(bin.right))) {
          tryRegister(sf, "M3", bin.operatorToken.getStart(sf), bin.operatorToken.getEnd(), m3[0], m3[1]);
        }
      } else if (ts.isReturnStatement(node) && node.expression !== undefined && !isInsideAsyncFunction(node)) {
        const expr = node.expression;
        const isLit = expr.kind === ts.SyntaxKind.TrueKeyword || expr.kind === ts.SyntaxKind.FalseKeyword;
        if (!isLit && isStrictBoolean(checker, expr)) {
          const s = expr.getStart(sf);
          const e = expr.getEnd();
          tryRegister(sf, "M5", s, e, "return_bool", `!(${sf.getFullText().slice(s, e)})`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { sites, skippedTypeErrors, deduplicated };
}

export function summarizeCohort(results: readonly MutationRunResult[]): CohortSummary {
  const c: Record<MutationStatus, number> = { killed: 0, survived: 0, typeError: 0, timeout: 0, runtimeError: 0, provenEquivalent: 0 };
  const times: number[] = [];
  for (const r of results) { c[r.status] += 1; times.push(r.elapsedMs); }
  times.sort((a, b) => a - b);
  const totalMs = times.reduce((a, b) => a + b, 0);
  const pct = (p: number): number => (times.length === 0 ? 0 : times[Math.min(times.length - 1, Math.floor((times.length - 1) * p))]);
  const denom = c.killed + c.survived;
  return {
    total: results.length,
    ...c,
    mutationScore: denom > 0 ? Number((c.killed / denom).toFixed(4)) : null,
    totalMs,
    avgMs: times.length > 0 ? Math.round(totalMs / times.length) : 0,
    p25Ms: pct(0.25),
    p50Ms: pct(0.5),
    p95Ms: pct(0.95),
  };
}
