import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import ts from "typescript";
import {
  applyMutationOverlay,
  createOverlayTypeChecker,
  discoverMutationSites,
  type MutationKind,
  type MutationSite,
} from "./mutator.js";
import {
  evaluateSingleSiteInTemp,
  listDomainTargetFiles,
  loadProjectCompilerOptions,
} from "./mutator-runner.js";
import { compareCodeUnits, parseTapResultLine, stripTapDirective } from "./utils.js";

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
  readonly selectedPropertyId?: string;
  readonly baselineTestFiles?: readonly string[];
  readonly propertyTestFile?: string;
  readonly unseenSeeds?: readonly [string, string];
  readonly baselineKilledSites?: readonly MutationSite[];
  readonly priorKilledSiteIds?: readonly string[];
  readonly crossKillCandidateSites?: readonly MutationSite[];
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
  readonly crossKilledSiteIds?: readonly string[];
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

const NON_SUT_BUILTINS = new Set([
  "assert",
  "console",
  "Math",
  "Number",
  "String",
  "Boolean",
  "Object",
  "Array",
  "JSON",
  "Date",
  "RegExp",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Promise",
  "Symbol",
  "BigInt",
  "Error",
  "TypeError",
  "RangeError",
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "structuredClone",
  "test",
  "it",
  "describe",
  "suite",
]);

const MUTATING_ARRAY_OPS = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
]);

const TWO_ARG_ASSERTS = new Set([
  "equal",
  "strictEqual",
  "deepEqual",
  "deepStrictEqual",
  "notEqual",
  "notStrictEqual",
  "notDeepEqual",
  "notDeepStrictEqual",
]);

const ONE_ARG_ASSERTS = new Set(["ok", ""]);

type SimpleConst =
  | { readonly k: "n"; readonly v: number }
  | { readonly k: "s"; readonly v: string }
  | { readonly k: "b"; readonly v: boolean }
  | { readonly k: "z" }
  | { readonly k: "u" }
  | { readonly k: "i"; readonly v: bigint }
  | { readonly k: "a"; readonly v: ReadonlyArray<SimpleConst | null> }
  | { readonly k: "o"; readonly v: ReadonlyMap<string, SimpleConst | null> };

interface QualifyingLoopInfo {
  readonly loopNode: ts.Node;
  readonly relAssertCalls: readonly ts.CallExpression[];
}

interface LoopSyntaxSummary {
  readonly qualifyingLoops: readonly QualifyingLoopInfo[];
  readonly assertCallCount: number;
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function canonicalSimpleConst(c: SimpleConst | null): string | null {
  if (c === null) return null;
  if (c.k === "n") return `n:${Object.is(c.v, -0) ? 0 : c.v}`;
  if (c.k === "s") return `s:${JSON.stringify(c.v)}`;
  if (c.k === "b") return `b:${c.v}`;
  if (c.k === "z") return "null";
  if (c.k === "u") return "undef";
  if (c.k === "i") return `i:${c.v.toString()}`;
  if (c.k === "a") {
    const parts: string[] = [];
    for (const el of c.v) {
      const ck = canonicalSimpleConst(el);
      if (ck === null) return null;
      parts.push(ck);
    }
    return `a:[${parts.join(",")}]`;
  }
  const keys = [...c.v.keys()].sort(compareCodeUnits);
  const pairs: string[] = [];
  for (const key of keys) {
    const ck = canonicalSimpleConst(c.v.get(key) ?? null);
    if (ck === null) return null;
    pairs.push(`${JSON.stringify(key)}:${ck}`);
  }
  return `o:{${pairs.join(",")}}`;
}

function isAssignmentKind(kind: ts.SyntaxKind): boolean {
  return (
    kind === ts.SyntaxKind.EqualsToken ||
    kind === ts.SyntaxKind.PlusEqualsToken ||
    kind === ts.SyntaxKind.MinusEqualsToken ||
    kind === ts.SyntaxKind.AsteriskEqualsToken ||
    kind === ts.SyntaxKind.SlashEqualsToken ||
    kind === ts.SyntaxKind.PercentEqualsToken
  );
}

function collectUniqueConsts(sf: ts.SourceFile): Map<string, ts.Expression | null> {
  const map = new Map<string, ts.Expression | null>();
  const mutated = new Set<string>();
  const walk = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
      const isConst =
        ts.isVariableDeclarationList(n.parent) && (n.parent.flags & ts.NodeFlags.Const) !== 0;
      const name = n.name.text;
      if (!isConst || map.has(name) || !n.initializer) {
        map.set(name, null);
      } else {
        map.set(name, n.initializer);
      }
    } else if (ts.isBinaryExpression(n) && isAssignmentKind(n.operatorToken.kind)) {
      const lhs = unwrapExpr(n.left);
      if (ts.isIdentifier(lhs)) mutated.add(lhs.text);
      else if (ts.isElementAccessExpression(lhs) || ts.isPropertyAccessExpression(lhs)) {
        const base = unwrapExpr(lhs.expression);
        if (ts.isIdentifier(base)) mutated.add(base.text);
      }
    } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      if (MUTATING_ARRAY_OPS.has(n.expression.name.text)) {
        const base = unwrapExpr(n.expression.expression);
        if (ts.isIdentifier(base)) mutated.add(base.text);
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  for (const m of mutated) map.set(m, null);
  return map;
}

function evalSimpleConst(
  expr: ts.Expression,
  consts: ReadonlyMap<string, ts.Expression | null>,
  visiting = new Set<string>()
): SimpleConst | null {
  const cur = unwrapExpr(expr);
  if (ts.isNumericLiteral(cur)) {
    const n = Number(cur.text.replace(/_/g, ""));
    return Number.isFinite(n) ? { k: "n", v: Object.is(n, -0) ? 0 : n } : null;
  }
  if (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur)) return { k: "s", v: cur.text };
  if (cur.kind === ts.SyntaxKind.TrueKeyword) return { k: "b", v: true };
  if (cur.kind === ts.SyntaxKind.FalseKeyword) return { k: "b", v: false };
  if (cur.kind === ts.SyntaxKind.NullKeyword) return { k: "z" };
  if (ts.isBigIntLiteral(cur)) {
    try {
      const raw = cur.text.replace(/_/g, "");
      return { k: "i", v: BigInt(raw.endsWith("n") ? raw.slice(0, -1) : raw) };
    } catch {
      return null;
    }
  }
  if (ts.isIdentifier(cur)) {
    if (cur.text === "undefined") return { k: "u" };
    const init = consts.get(cur.text);
    if (!init || visiting.has(cur.text)) return null;
    visiting.add(cur.text);
    const out = evalSimpleConst(init, consts, visiting);
    visiting.delete(cur.text);
    return out;
  }
  if (ts.isPropertyAccessExpression(cur) && cur.name.text === "length") {
    const base = evalSimpleConst(cur.expression, consts, visiting);
    if (base && (base.k === "a" || base.k === "s")) return { k: "n", v: base.v.length };
  }
  if (ts.isPrefixUnaryExpression(cur)) {
    const ov = evalSimpleConst(cur.operand, consts, visiting);
    if (!ov) return null;
    if (cur.operator === ts.SyntaxKind.PlusToken && ov.k === "n") return ov;
    if (cur.operator === ts.SyntaxKind.MinusToken && ov.k === "n") return { k: "n", v: Object.is(-ov.v, -0) ? 0 : -ov.v };
    if (cur.operator === ts.SyntaxKind.ExclamationToken) {
      const truthy = ov.k === "b" ? ov.v : ov.k === "n" ? ov.v !== 0 : ov.k === "s" ? ov.v.length > 0 : ov.k === "i" ? ov.v !== 0n : ov.k === "a" || ov.k === "o";
      return { k: "b", v: !truthy };
    }
  }
  if (ts.isBinaryExpression(cur)) {
    const op = cur.operatorToken.kind;
    if (op === ts.SyntaxKind.CommaToken) return evalSimpleConst(cur.right, consts, visiting);
    const lv = evalSimpleConst(cur.left, consts, visiting);
    const rv = evalSimpleConst(cur.right, consts, visiting);
    if (lv?.k === "n" && rv?.k === "n") {
      let n: number | null = null;
      if (op === ts.SyntaxKind.PlusToken) n = lv.v + rv.v;
      else if (op === ts.SyntaxKind.MinusToken) n = lv.v - rv.v;
      else if (op === ts.SyntaxKind.AsteriskToken) n = lv.v * rv.v;
      else if (op === ts.SyntaxKind.SlashToken) n = rv.v === 0 ? null : lv.v / rv.v;
      else if (op === ts.SyntaxKind.PercentToken) n = rv.v === 0 ? null : lv.v % rv.v;
      else if (op === ts.SyntaxKind.AsteriskAsteriskToken) n = Math.abs(rv.v) <= 1000 ? lv.v ** rv.v : null;
      if (n !== null && Number.isFinite(n)) return { k: "n", v: Object.is(n, -0) ? 0 : n };
    }
  }
  if (ts.isArrayLiteralExpression(cur)) {
    const els: Array<SimpleConst | null> = [];
    for (const el of cur.elements) {
      if (ts.isSpreadElement(el) || ts.isOmittedExpression(el)) return null;
      els.push(evalSimpleConst(el, consts, visiting));
    }
    return { k: "a", v: els };
  }
  if (ts.isObjectLiteralExpression(cur)) {
    const entries = new Map<string, SimpleConst | null>();
    for (const prop of cur.properties) {
      if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) || ts.isNumericLiteral(prop.name))) {
        entries.set(prop.name.text, evalSimpleConst(prop.initializer, consts, visiting));
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        entries.set(prop.name.text, evalSimpleConst(prop.name, consts, visiting));
      } else {
        return null;
      }
    }
    return { k: "o", v: entries };
  }
  return null;
}

function isKnownUnderTwoDistinct(expr: ts.Expression, consts: ReadonlyMap<string, ts.Expression | null>): boolean {
  const c = evalSimpleConst(expr, consts);
  if (!c || c.k !== "a") return false;
  const set = new Set<string>();
  for (const el of c.v) {
    const ck = canonicalSimpleConst(el);
    if (ck === null) return false;
    set.add(ck);
  }
  return set.size < 2;
}

function getAssertMethod(callee: ts.LeftHandSideExpression): string | null {
  const u = unwrapExpr(callee);
  if (ts.isIdentifier(u) && u.text === "assert") return "";
  if (ts.isPropertyAccessExpression(u)) {
    const base = unwrapExpr(u.expression);
    if (ts.isIdentifier(base) && base.text === "assert") return u.name.text;
  }
  return null;
}

function collectBoundNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
  } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) collectBoundNames(el.name, out);
    }
  }
}

function getRootIdentName(expr: ts.Expression): string | null {
  let cur = unwrapExpr(expr);
  while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
    cur = unwrapExpr(cur.expression);
  }
  return ts.isIdentifier(cur) ? cur.text : null;
}

function isNonBuiltinCall(node: ts.Node): boolean {
  if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return false;
  const root = getRootIdentName(node.expression);
  return root !== null && !NON_SUT_BUILTINS.has(root);
}

function isInfinityNode(expr: ts.Expression): boolean {
  const u = unwrapExpr(expr);
  if (ts.isPrefixUnaryExpression(u)) return isInfinityNode(u.operand);
  if (ts.isIdentifier(u)) return u.text === "Infinity" || u.text === "NaN";
  if (ts.isPropertyAccessExpression(u) && ts.isIdentifier(u.expression) && u.expression.text === "Number") {
    return u.name.text === "POSITIVE_INFINITY" || u.name.text === "NEGATIVE_INFINITY" || u.name.text === "NaN";
  }
  return false;
}

function isStringLit(expr: ts.Expression): boolean {
  const u = unwrapExpr(expr);
  return ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u) || ts.isTemplateExpression(u);
}

function normText(node: ts.Node, sf: ts.SourceFile): string {
  return node.getText(sf).replace(/\s+/g, "");
}

function isMathOrOrderToken(op: ts.SyntaxKind): boolean {
  return (
    op === ts.SyntaxKind.PlusToken ||
    op === ts.SyntaxKind.MinusToken ||
    op === ts.SyntaxKind.AsteriskToken ||
    op === ts.SyntaxKind.SlashToken ||
    op === ts.SyntaxKind.PercentToken ||
    op === ts.SyntaxKind.LessThanToken ||
    op === ts.SyntaxKind.LessThanEqualsToken ||
    op === ts.SyntaxKind.GreaterThanToken ||
    op === ts.SyntaxKind.GreaterThanEqualsToken
  );
}

function exprRefsAny(node: ts.Node, names: ReadonlySet<string>, consts: ReadonlyMap<string, ts.Expression | null>): boolean {
  const u = ts.isExpression(node) ? unwrapExpr(node) : node;
  if (ts.isFunctionLike(u)) return false;
  if (ts.isIdentifier(u)) return names.has(u.text);
  if (ts.isBinaryExpression(u)) {
    const op = u.operatorToken.kind;
    if (op === ts.SyntaxKind.CommaToken) return exprRefsAny(u.right, names, consts);
    const lc = evalSimpleConst(u.left, consts);
    const rc = evalSimpleConst(u.right, consts);
    if (op === ts.SyntaxKind.AsteriskToken && ((lc?.k === "n" && lc.v === 0) || (rc?.k === "n" && rc.v === 0))) return false;
    if (op === ts.SyntaxKind.SlashToken && lc?.k === "n" && lc.v === 0) return false;
    if (op === ts.SyntaxKind.PercentToken && rc?.k === "n" && (rc.v === 1 || rc.v === -1)) return false;
    if (op === ts.SyntaxKind.AsteriskAsteriskToken && rc?.k === "n" && rc.v === 0) return false;
    if (op === ts.SyntaxKind.AmpersandToken && ((lc?.k === "n" && lc.v === 0) || (rc?.k === "n" && rc.v === 0))) return false;
    if (op === ts.SyntaxKind.BarToken && ((lc?.k === "n" && lc.v === -1) || (rc?.k === "n" && rc.v === -1))) return false;
    if ((op === ts.SyntaxKind.MinusToken || op === ts.SyntaxKind.CaretToken) && u.left.getSourceFile() && u.left.getText().replace(/\s+/g, "") === u.right.getText().replace(/\s+/g, "")) {
      return false;
    }
  }
  if (ts.isConditionalExpression(u)) {
    const tc = canonicalSimpleConst(evalSimpleConst(u.whenTrue, consts));
    const fc = canonicalSimpleConst(evalSimpleConst(u.whenFalse, consts));
    if (tc !== null && tc === fc) return false;
  }
  let found = false;
  ts.forEachChild(u, (ch) => {
    if (!found && exprRefsAny(ch, names, consts)) found = true;
  });
  return found;
}

function collectResultAtoms(
  node: ts.Node,
  sf: ts.SourceFile,
  resultVars: ReadonlySet<string>,
  consts: ReadonlyMap<string, ts.Expression | null>,
  out: Set<string>
): void {
  const u = ts.isExpression(node) ? unwrapExpr(node) : node;
  if (ts.isFunctionLike(u)) return;
  if (isNonBuiltinCall(u) && exprRefsAny(u, new Set([...resultVars]), consts)) {
    out.add(normText(u, sf));
    return;
  }
  if (ts.isPropertyAccessExpression(u) || ts.isElementAccessExpression(u)) {
    const root = getRootIdentName(u);
    if (root && resultVars.has(root)) {
      out.add(normText(u, sf));
      return;
    }
  }
  if (ts.isIdentifier(u) && resultVars.has(u.text)) {
    out.add(u.text);
    return;
  }
  if (isNonBuiltinCall(u)) {
    out.add(normText(u, sf));
    return;
  }
  ts.forEachChild(u, (ch) => collectResultAtoms(ch, sf, resultVars, consts, out));
}

function hasNonDegenerateMathOrOrder(
  node: ts.Node,
  sf: ts.SourceFile,
  relevant: ReadonlySet<string>,
  consts: ReadonlyMap<string, ts.Expression | null>
): boolean {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found || ts.isFunctionLike(n)) return;
    if (ts.isBinaryExpression(n) && isMathOrOrderToken(n.operatorToken.kind)) {
      const op = n.operatorToken.kind;
      const l = unwrapExpr(n.left);
      const r = unwrapExpr(n.right);
      const lc = evalSimpleConst(l, consts);
      const rc = evalSimpleConst(r, consts);
      const sameText = normText(l, sf) === normText(r, sf);
      const isStrConcat = op === ts.SyntaxKind.PlusToken && (isStringLit(l) || isStringLit(r));
      const isInf = isInfinityNode(l) || isInfinityNode(r);
      const isIdZero = (op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.MinusToken) && ((lc?.k === "n" && lc.v === 0) || (rc?.k === "n" && rc.v === 0));
      const isIdOne = (op === ts.SyntaxKind.AsteriskToken || op === ts.SyntaxKind.SlashToken) && ((lc?.k === "n" && lc.v === 1) || (rc?.k === "n" && rc.v === 1));
      const isMulZero = op === ts.SyntaxKind.AsteriskToken && ((lc?.k === "n" && lc.v === 0) || (rc?.k === "n" && rc.v === 0));
      const isSelfTrivial = sameText && op !== ts.SyntaxKind.PlusToken && op !== ts.SyntaxKind.AsteriskToken;
      if (!isStrConcat && !isInf && !isIdZero && !isIdOne && !isMulZero && !isSelfTrivial) {
        if (exprRefsAny(l, relevant, consts) || exprRefsAny(r, relevant, consts)) {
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

function getArrayMethodCallback(
  node: ts.CallExpression
): { readonly collection: ts.Expression; readonly callback: ts.ArrowFunction | ts.FunctionExpression } | null {
  if (!ts.isPropertyAccessExpression(node.expression)) return null;
  const m = node.expression.name.text;
  if ((m !== "forEach" && m !== "every" && m !== "map") || node.arguments.length < 1) return null;
  const cb = unwrapExpr(node.arguments[0]);
  if (!ts.isArrowFunction(cb) && !ts.isFunctionExpression(cb)) return null;
  if (cb.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.AsyncKeyword)) return null;
  return { collection: node.expression.expression, callback: cb };
}

function isStaticallySingleOrZeroFor(node: ts.ForStatement, consts: ReadonlyMap<string, ts.Expression | null>): boolean {
  if (!node.initializer || !ts.isVariableDeclarationList(node.initializer) || node.initializer.declarations.length !== 1) {
    return false;
  }
  const decl = node.initializer.declarations[0];
  if (!ts.isIdentifier(decl.name) || !decl.initializer || !node.condition || !ts.isBinaryExpression(node.condition)) {
    return false;
  }
  const idx = decl.name.text;
  const startC = evalSimpleConst(decl.initializer, consts);
  if (!startC || startC.k !== "n") return false;
  const cond = node.condition;
  let op = cond.operatorToken.kind;
  let boundExpr: ts.Expression | null = null;
  const cl = unwrapExpr(cond.left);
  const cr = unwrapExpr(cond.right);
  if (ts.isIdentifier(cl) && cl.text === idx) {
    boundExpr = cr;
  } else if (ts.isIdentifier(cr) && cr.text === idx) {
    boundExpr = cl;
    if (op === ts.SyntaxKind.LessThanToken) op = ts.SyntaxKind.GreaterThanToken;
    else if (op === ts.SyntaxKind.LessThanEqualsToken) op = ts.SyntaxKind.GreaterThanEqualsToken;
    else if (op === ts.SyntaxKind.GreaterThanToken) op = ts.SyntaxKind.LessThanToken;
    else if (op === ts.SyntaxKind.GreaterThanEqualsToken) op = ts.SyntaxKind.LessThanEqualsToken;
  }
  if (!boundExpr) return false;
  if (ts.isPropertyAccessExpression(boundExpr) && boundExpr.name.text === "length" && isKnownUnderTwoDistinct(boundExpr.expression, consts)) {
    return true;
  }
  const boundC = evalSimpleConst(boundExpr, consts);
  if (!boundC || boundC.k !== "n") return false;
  let step: number | null = null;
  const inc = node.incrementor ? unwrapExpr(node.incrementor) : null;
  if (inc && (ts.isPostfixUnaryExpression(inc) || ts.isPrefixUnaryExpression(inc)) && ts.isIdentifier(inc.operand) && inc.operand.text === idx) {
    step = inc.operator === ts.SyntaxKind.PlusPlusToken ? 1 : inc.operator === ts.SyntaxKind.MinusMinusToken ? -1 : null;
  } else if (inc && ts.isBinaryExpression(inc) && ts.isIdentifier(inc.left) && inc.left.text === idx) {
    const rc = evalSimpleConst(inc.right, consts);
    if (rc?.k === "n") {
      if (inc.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) step = rc.v;
      else if (inc.operatorToken.kind === ts.SyntaxKind.MinusEqualsToken) step = -rc.v;
    }
  }
  if (step === null || step === 0) return false;
  if ((op === ts.SyntaxKind.LessThanToken || op === ts.SyntaxKind.LessThanEqualsToken) && step < 0) return true;
  if ((op === ts.SyntaxKind.GreaterThanToken || op === ts.SyntaxKind.GreaterThanEqualsToken) && step > 0) return true;
  let count = 0;
  for (let v = startC.v; count < 2; v += step) {
    const ok =
      op === ts.SyntaxKind.LessThanToken ? v < boundC.v :
      op === ts.SyntaxKind.LessThanEqualsToken ? v <= boundC.v :
      op === ts.SyntaxKind.GreaterThanToken ? v > boundC.v :
      op === ts.SyntaxKind.GreaterThanEqualsToken ? v >= boundC.v : false;
    if (!ok) break;
    count += 1;
  }
  return count < 2;
}

function findRelationalAssertsInLoop(
  loopNode: ts.Node,
  body: ts.Node,
  initialInputVars: ReadonlySet<string>,
  sf: ts.SourceFile,
  consts: ReadonlyMap<string, ts.Expression | null>
): ts.CallExpression[] {
  const inputVars = new Set<string>(initialInputVars);
  const resultVars = new Set<string>();
  const localDeclared = new Set<string>(initialInputVars);
  const loopCarriedVars = new Set<string>();
  const pending: Array<{
    readonly call: ts.CallExpression;
    readonly method: string;
    readonly inputs: Set<string>;
    readonly results: Set<string>;
  }> = [];

  const isLoopOrBoundary = (n: ts.Node): boolean =>
    n !== body &&
    (ts.isFunctionLike(n) ||
      ts.isForOfStatement(n) ||
      ts.isForStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n) ||
      ts.isSwitchStatement(n));

  const walk = (n: ts.Node): void => {
    if (isLoopOrBoundary(n)) return;
    if (ts.isTryStatement(n) && n.catchClause !== undefined) {
      if (n.finallyBlock) walk(n.finallyBlock);
      return;
    }
    if (ts.isIfStatement(n)) {
      const cc = evalSimpleConst(n.expression, consts);
      if (cc?.k === "b") {
        if (cc.v) walk(n.thenStatement);
        else if (n.elseStatement) walk(n.elseStatement);
        return;
      }
      walk(n.expression);
      const savedIn = new Set(inputVars);
      const savedRes = new Set(resultVars);
      const savedDecl = new Set(localDeclared);
      walk(n.thenStatement);
      inputVars.clear(); for (const x of savedIn) inputVars.add(x);
      resultVars.clear(); for (const x of savedRes) resultVars.add(x);
      localDeclared.clear(); for (const x of savedDecl) localDeclared.add(x);
      if (n.elseStatement) {
        walk(n.elseStatement);
        inputVars.clear(); for (const x of savedIn) inputVars.add(x);
        resultVars.clear(); for (const x of savedRes) resultVars.add(x);
        localDeclared.clear(); for (const x of savedDecl) localDeclared.add(x);
      }
      return;
    }
    if (ts.isVariableDeclaration(n)) {
      collectBoundNames(n.name, localDeclared);
      if (n.initializer) {
        const init = unwrapExpr(n.initializer);
        if (isNonBuiltinCall(init) || exprRefsAny(init, resultVars, consts)) {
          collectBoundNames(n.name, resultVars);
        } else if (exprRefsAny(init, inputVars, consts)) {
          collectBoundNames(n.name, inputVars);
        }
      }
      return;
    }
    if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
        walk(n.left);
        return;
      }
      if (isAssignmentKind(op)) {
        const lhs = unwrapExpr(n.left);
        if (ts.isIdentifier(lhs) && !localDeclared.has(lhs.text) && !initialInputVars.has(lhs.text)) {
          const rhsAtoms = new Set<string>();
          collectResultAtoms(n.right, sf, resultVars, consts, rhsAtoms);
          if (rhsAtoms.size > 0) loopCarriedVars.add(lhs.text);
        }
      }
    }
    if (ts.isConditionalExpression(n)) {
      const cc = evalSimpleConst(n.condition, consts);
      walk(n.condition);
      if (cc?.k === "b") walk(cc.v ? n.whenTrue : n.whenFalse);
      return;
    }
    if (ts.isCallExpression(n)) {
      const method = getAssertMethod(n.expression);
      if (method !== null && (ONE_ARG_ASSERTS.has(method) || TWO_ARG_ASSERTS.has(method))) {
        pending.push({ call: n, method, inputs: new Set(inputVars), results: new Set(resultVars) });
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(body);

  // Reject trivial break/continue directly inside the loop body (outside nested functions/loops)
  let hasEarlyJump = false;
  const scanJump = (n: ts.Node): void => {
    if (hasEarlyJump || isLoopOrBoundary(n)) return;
    if (ts.isBreakStatement(n) || ts.isContinueStatement(n)) {
      hasEarlyJump = true;
      return;
    }
    ts.forEachChild(n, scanJump);
  };
  scanJump(body);
  if (hasEarlyJump || pending.length === 0) return [];
  void loopNode;

  const matched: ts.CallExpression[] = [];
  for (const item of pending) {
    const arity = TWO_ARG_ASSERTS.has(item.method) ? 2 : 1;
    const checked = item.call.arguments.slice(0, arity);
    if (checked.length === 0) continue;
    if (arity === 2 && checked.length === 2 && normText(checked[0], sf) === normText(checked[1], sf)) continue;

    const atoms = new Set<string>();
    for (const arg of checked) collectResultAtoms(arg, sf, item.results, consts, atoms);
    if (atoms.size === 0) continue;

    const linksInput = checked.some((a) => exprRefsAny(a, item.inputs, consts));
    const linksCarried = checked.some((a) => exprRefsAny(a, loopCarriedVars, consts));
    const linksTwoResults = atoms.size >= 2;
    if (!linksInput && !linksCarried && !linksTwoResults) continue;

    const relevant = new Set<string>([...item.results, ...item.inputs, ...loopCarriedVars]);
    const hasInlineCall = checked.some((a) => {
      let ok = false;
      const w = (x: ts.Node): void => {
        if (!ok && isNonBuiltinCall(x)) ok = true;
        if (!ok && !ts.isFunctionLike(x)) ts.forEachChild(x, w);
      };
      w(a);
      return ok;
    });
    const hasMath =
      checked.some((a) => hasNonDegenerateMathOrOrder(a, sf, relevant, consts)) ||
      (hasInlineCall &&
        checked.some((a) => {
          let ok = false;
          const w = (x: ts.Node): void => {
            if (!ok && ts.isBinaryExpression(x) && isMathOrOrderToken(x.operatorToken.kind)) {
              const l = unwrapExpr(x.left);
              const r = unwrapExpr(x.right);
              if (!(x.operatorToken.kind === ts.SyntaxKind.PlusToken && (isStringLit(l) || isStringLit(r)))) {
                ok = true;
              }
            }
            if (!ok && !ts.isFunctionLike(x)) ts.forEachChild(x, w);
          };
          w(a);
          return ok;
        }));
    if (hasMath) matched.push(item.call);
  }
  return matched;
}

function analyzeLoopSyntax(sf: ts.SourceFile): LoopSyntaxSummary {
  const consts = collectUniqueConsts(sf);
  const qualifyingLoops: QualifyingLoopInfo[] = [];
  let assertCallCount = 0;

  const visit = (node: ts.Node, testCtx: ReadonlySet<string>): void => {
    if (ts.isFunctionLike(node) || ts.isClassDeclaration(node)) return;
    if (ts.isTryStatement(node) && node.catchClause !== undefined) {
      if (node.finallyBlock) visit(node.finallyBlock, testCtx);
      return;
    }
    if (ts.isIfStatement(node)) {
      const cc = evalSimpleConst(node.expression, consts);
      if (cc?.k === "b") {
        if (cc.v) visit(node.thenStatement, testCtx);
        else if (node.elseStatement) visit(node.elseStatement, testCtx);
        return;
      }
      visit(node.expression, testCtx);
      visit(node.thenStatement, testCtx);
      if (node.elseStatement) visit(node.elseStatement, testCtx);
      return;
    }
    if (ts.isForOfStatement(node)) {
      if (!isKnownUnderTwoDistinct(node.expression, consts) && ts.isVariableDeclarationList(node.initializer) && node.initializer.declarations.length === 1) {
        const initVars = new Set<string>();
        collectBoundNames(node.initializer.declarations[0].name, initVars);
        const rel = findRelationalAssertsInLoop(node, node.statement, initVars, sf, consts);
        if (rel.length > 0) qualifyingLoops.push({ loopNode: node, relAssertCalls: rel });
      }
      visit(node.statement, testCtx);
      return;
    }
    if (ts.isForStatement(node)) {
      if (!isStaticallySingleOrZeroFor(node, consts)) {
        const initVars = new Set<string>();
        if (node.initializer && ts.isVariableDeclarationList(node.initializer)) {
          for (const d of node.initializer.declarations) collectBoundNames(d.name, initVars);
        }
        const rel = findRelationalAssertsInLoop(node, node.statement, initVars, sf, consts);
        if (rel.length > 0) qualifyingLoops.push({ loopNode: node, relAssertCalls: rel });
      }
      visit(node.statement, testCtx);
      return;
    }
    if (ts.isForInStatement(node)) {
      const initVars = new Set<string>();
      if (ts.isVariableDeclarationList(node.initializer)) {
        for (const d of node.initializer.declarations) collectBoundNames(d.name, initVars);
      }
      const rel = findRelationalAssertsInLoop(node, node.statement, initVars, sf, consts);
      if (rel.length > 0) qualifyingLoops.push({ loopNode: node, relAssertCalls: rel });
      visit(node.statement, testCtx);
      return;
    }
    if (ts.isCallExpression(node)) {
      const ce = unwrapExpr(node.expression);
      const isRunner =
        (ts.isIdentifier(ce) && (ce.text === "test" || ce.text === "it" || ce.text === "describe" || ce.text === "suite")) ||
        (ts.isPropertyAccessExpression(ce) && ts.isIdentifier(ce.expression) && testCtx.has(ce.expression.text) && ce.name.text === "test");
      if (isRunner) {
        for (const arg of node.arguments) {
          const u = unwrapExpr(arg);
          if (ts.isArrowFunction(u) || ts.isFunctionExpression(u)) {
            const nextCtx = new Set(testCtx);
            if (u.parameters.length >= 1 && ts.isIdentifier(u.parameters[0].name)) nextCtx.add(u.parameters[0].name.text);
            visit(u.body, nextCtx);
          }
        }
        return;
      }
      const arrCall = getArrayMethodCallback(node);
      if (arrCall !== null) {
        if (!isKnownUnderTwoDistinct(arrCall.collection, consts)) {
          const initVars = new Set<string>();
          for (const p of arrCall.callback.parameters.slice(0, 2)) collectBoundNames(p.name, initVars);
          const rel = findRelationalAssertsInLoop(node, arrCall.callback.body, initVars, sf, consts);
          if (rel.length > 0) qualifyingLoops.push({ loopNode: node, relAssertCalls: rel });
        }
        visit(arrCall.callback.body, testCtx);
        return;
      }
      if (getAssertMethod(node.expression) !== null) {
        assertCallCount += 1;
      }
    }
    ts.forEachChild(node, (ch) => visit(ch, testCtx));
  };
  visit(sf, new Set());
  return { qualifyingLoops, assertCallCount };
}

/**
 * Fast syntactic prefilter checking that a candidate test matches the requested property contract.
 * During verifyCandidate (Gate 4), *_invariant_kill and *_boundary_kill are additionally verified
 * at runtime by selective per-input mutant execution proving >=2 runtime-distinct inputs across
 * >=2 distinct loop iterations independently trigger an AssertionError inside a qualifying loop.
 */
export function validatePatchMatchesPropertyContract(
  sourceText: string,
  propertyId: string,
  mutationKind?: MutationKind
): { readonly ok: boolean; readonly reasons: readonly string[]; readonly satisfiesInvariantSyntax?: boolean; readonly assertCallCount?: number } {
  const reasons: string[] = [];
  const trimmedProp = propertyId.trim();
  if (trimmedProp.length === 0) {
    return { ok: false, reasons: ["selectedPropertyId must be a non-empty string."], satisfiesInvariantSyntax: false, assertCallCount: 0 };
  }

  const kindMatch = /^(M[1-5])_/.exec(trimmedProp);
  if (mutationKind !== undefined && kindMatch !== null && kindMatch[1] !== mutationKind) {
    reasons.push(
      `Property "${trimmedProp}" targets mutation kind ${kindMatch[1]}, which mismatches site kind ${mutationKind}.`
    );
  }

  const sf = ts.createSourceFile("candidate.test.ts", sourceText, ts.ScriptTarget.ES2022, true);
  const { qualifyingLoops, assertCallCount } = analyzeLoopSyntax(sf);
  const satisfiesInvariantSyntax = qualifyingLoops.length >= 1 && assertCallCount >= 2;

  if (trimmedProp.endsWith("_invariant_kill")) {
    if (!satisfiesInvariantSyntax) {
      reasons.push(
        `Property "${trimmedProp}" requires an active multi-point loop over >=2 distinct inputs and a result-bound relational/arithmetic invariant assertion (plus >=2 assertions total).`
      );
    }
  } else if (trimmedProp.endsWith("_boundary_kill")) {
    if (assertCallCount < 1) {
      reasons.push(`Property "${trimmedProp}" requires at least one concrete boundary assertion.`);
    } else if (satisfiesInvariantSyntax) {
      reasons.push(
        `Property "${trimmedProp}" expects a concrete boundary check rather than a multi-point relational invariant loop (select the invariant property instead).`
      );
    }
  }

  return { ok: reasons.length === 0, reasons, satisfiesInvariantSyntax, assertCallCount };
}

function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

function normalizeRel(relPath: string): string {
  return relPath.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function computePatchDiffHash(changes: readonly CandidateChange[]): string {
  const normalized = changes
    .map((c) => {
      const entry: Record<string, string> = {
        relPath: normalizeRel(c.relPath),
        type: c.type,
      };
      if (c.content !== undefined) entry.content = c.content;
      if (c.newRelPath !== undefined) entry.newRelPath = normalizeRel(c.newRelPath);
      return entry;
    })
    .sort((a, b) => a.relPath.localeCompare(b.relPath) || a.type.localeCompare(b.type));
  return sha256(JSON.stringify(normalized));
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

const DISALLOWED_CANDIDATE_IMPORTS = new Set([
  "fs",
  "node:fs",
  "fs/promises",
  "node:fs/promises",
  "child_process",
  "node:child_process",
  "module",
  "node:module",
  "vm",
  "node:vm",
  "worker_threads",
  "node:worker_threads",
]);

function scanTestForTargetMocking(fileName: string, sourceText: string): string[] {
  const reasons: string[] = [];
  if (/\bmock\.(module|method)\b|\bsinon\b/.test(sourceText)) {
    reasons.push(`Mocking/stubbing target module forbidden in ${fileName}`);
  }
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ES2022, true);
  const checkSpec = (spec: string): void => {
    if (DISALLOWED_CANDIDATE_IMPORTS.has(spec) || /(?:\.__c[omp]_|__crucible_)/.test(spec)) {
      reasons.push(`Disallowed candidate test import "${spec}" in ${fileName}`);
    }
  };
  const walk = (n: ts.Node): void => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      checkSpec(n.moduleSpecifier.text);
    } else if (ts.isCallExpression(n)) {
      if (n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        reasons.push(`Dynamic import() forbidden in candidate test ${fileName}`);
      } else if (ts.isIdentifier(n.expression) && n.expression.text === "eval") {
        reasons.push(`eval() forbidden in candidate test ${fileName}`);
      }
    } else if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "Function") {
      reasons.push(`new Function() forbidden in candidate test ${fileName}`);
    } else if (ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword && n.name.text === "meta") {
      reasons.push(`import.meta forbidden in candidate test ${fileName}`);
    } else if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "process") {
      if (n.name.text === "env" || n.name.text === "binding") {
        reasons.push(`process.${n.name.text} forbidden in candidate test ${fileName}`);
      }
    } else if (ts.isIdentifier(n) && n.text === "globalThis") {
      reasons.push(`globalThis forbidden in candidate test ${fileName}`);
    } else if (ts.isAsExpression(n) && n.type.kind === ts.SyntaxKind.AnyKeyword) {
      reasons.push(`"as any" cast forbidden in candidate test ${fileName}`);
    } else if (
      ts.isAsExpression(n) &&
      ts.isAsExpression(n.expression) &&
      n.expression.type.kind === ts.SyntaxKind.UnknownKeyword
    ) {
      reasons.push(`"as unknown as" cast forbidden in candidate test ${fileName}`);
    } else if (
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === "Object" &&
      (n.name.text === "defineProperty" || n.name.text === "defineProperties" || n.name.text === "setPrototypeOf")
    ) {
      reasons.push(`Object.${n.name.text} forbidden in candidate test ${fileName}`);
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return reasons;
}

const CRUCIBLE_HARNESS_TESTS = new Set([
  "test/crucible-integrity.test.ts",
  "test/crucible-mutator.test.ts",
  "test/crucible-recovery.test.ts",
  "test/crucible-sonar.test.ts",
  "test/crucible-verifier.test.ts",
]);

function compileTempWorkspace(
  tmpWork: string,
  changes: readonly CandidateChange[]
): { readonly ok: boolean; readonly errors: readonly string[] } {
  const compilerOptions: ts.CompilerOptions = {
    ...loadProjectCompilerOptions(tmpWork),
    sourceMap: false,
    inlineSourceMap: false,
  };
  const cfgPath = path.join(tmpWork, "tsconfig.json");
  const readRes = ts.readConfigFile(cfgPath, (p) => fs.readFileSync(p, "utf8"));
  const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, tmpWork);
  const touchesHarness = changes.some((ch) => {
    const rel = normalizeRel(ch.relPath);
    return rel.startsWith("src/crucible/") || CRUCIBLE_HARNESS_TESTS.has(rel);
  });
  const fileNames = touchesHarness
    ? parsed.fileNames
    : parsed.fileNames.filter((abs) => {
        const rel = normalizeRel(path.relative(tmpWork, abs));
        return !rel.startsWith("src/crucible/") && !CRUCIBLE_HARNESS_TESTS.has(rel);
      });
  const program = ts.createProgram(fileNames, compilerOptions);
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
  const run = spawnSync(process.execPath, ["--test", "--test-concurrency=2", "--test-reporter=tap", ...testJsFiles], {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    env: buildCleanChildEnv(extraEnv),
    windowsHide: true,
  });
  const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
  const testIds: string[] = [];
  let failedCount = 0;
  let skippedCount = 0;
  for (const line of output.split(/\r?\n/)) {
    const parsed = parseTapResultLine(line);
    if (parsed !== null) {
      const name = stripTapDirective(parsed.rawName).trim();
      testIds.push(name);
      if (parsed.status === "not ok") failedCount += 1;
      if (/#\s+(SKIP|TODO)/i.test(line)) skippedCount += 1;
    }
  }
  return { exitCode: run.status ?? 1, testIds, failedCount, skippedCount, output };
}

function extractJsExportNames(jsText: string): { readonly names: readonly string[]; readonly hasDefault: boolean; readonly hasStar: boolean } {
  const sf = ts.createSourceFile("target.js", jsText, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const names = new Set<string>();
  let hasDefault = false;
  let hasStar = false;
  for (const st of sf.statements) {
    const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined;
    const isExp = mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    const isDef = mods?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) ?? false;
    if (isDef) hasDefault = true;
    if (ts.isExportAssignment(st)) hasDefault = true;
    if (ts.isExportDeclaration(st)) {
      if (!st.exportClause) hasStar = true;
      else if (ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) {
          if (el.name.text === "default") hasDefault = true;
          else names.add(el.name.text);
        }
      }
    } else if (isExp && !isDef) {
      if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) {
        names.add(st.name.text);
      } else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name)) names.add(d.name.text);
        }
      }
    }
  }
  return { names: [...names], hasDefault, hasStar };
}

function buildProbeHelperSource(envOut: string, envSel: string): string {
  return [
    'import fs from "node:fs";',
    'import { createHash } from "node:crypto";',
    `const __out = process.env[${JSON.stringify(envOut)}] || "";`,
    `const __sel = process.env[${JSON.stringify(envSel)}] || "";`,
    `delete process.env[${JSON.stringify(envOut)}];`,
    `delete process.env[${JSON.stringify(envSel)}];`,
    "const __stack = [];",
    "const __iters = new Map();",
    "const __lines = new Set();",
    "let __selLoop = -1;",
    "let __selIter = -1;",
    'let __selHash = "";',
    "if (__sel) {",
    '  const parts = __sel.split(":");',
    "  if (parts.length === 3) { __selLoop = Number(parts[0]); __selIter = Number(parts[1]); __selHash = parts[2]; }",
    "}",
    'if (__out && __selLoop < 0) { process.on("exit", () => { if (__lines.size > 0) fs.appendFileSync(__out, [...__lines].join("\\n") + "\\n", "utf8"); }); }',
    "function __canon(v, seen) {",
    '  if (v === null) return "null";',
    "  const t = typeof v;",
    '  if (t === "undefined") return "undef";',
    '  if (t === "number") return Number.isNaN(v) ? "NaN" : !Number.isFinite(v) ? (v > 0 ? "Inf" : "-Inf") : "n:" + (Object.is(v, -0) ? 0 : v);',
    '  if (t === "bigint") return "i:" + v.toString();',
    '  if (t === "boolean") return "b:" + v;',
    '  if (t === "string") return "s:" + JSON.stringify(v);',
    '  if (t === "symbol") return "sym:" + String(v);',
    '  if (t === "function") return "fn:" + (v.name || "anon");',
    '  if (seen.has(v)) return "ref:" + seen.get(v);',
    "  seen.set(v, seen.size);",
    '  if (v instanceof Date) return "d:" + v.toISOString();',
    '  if (v instanceof RegExp) return "re:" + v.toString();',
    '  if (Array.isArray(v)) return "[" + v.map((x) => __canon(x, seen)).join(",") + "]";',
    '  if (v instanceof Set) return "Set([" + [...v].map((x) => __canon(x, seen)).sort().join(",") + "])";',
    '  if (v instanceof Map) return "Map([" + [...v.entries()].map(([k, val]) => __canon(k, seen) + "=>" + __canon(val, seen)).sort().join(",") + "])";',
    "  const keys = Object.keys(v).sort();",
    '  return "{" + keys.map((k) => JSON.stringify(k) + ":" + __canon(v[k], seen)).join(",") + "}";',
    "}",
    "function __hashCall(name, args) {",
    '  return createHash("sha256").update(name + "|" + __canon(args, new Map())).digest("hex").slice(0, 32);',
    "}",
    "export function enter(loopId) {",
    "  const iter = __iters.get(loopId) || 0;",
    "  __iters.set(loopId, iter + 1);",
    "  const frame = { l: loopId, i: iter };",
    "  __stack.push(frame);",
    "  return frame;",
    "}",
    "export function exit(frame) {",
    "  const idx = __stack.lastIndexOf(frame);",
    "  if (idx !== -1) __stack.splice(idx, 1);",
    "}",
    "export function hitRel(loopId) {",
    "  if (!__out || __selLoop >= 0) return;",
    "  for (let k = __stack.length - 1; k >= 0; k--) {",
    "    if (__stack[k].l === loopId) { __lines.add(`r:${loopId}:${__stack[k].i}`); return; }",
    "  }",
    "}",
    "export function fail(frame, err) {",
    "  if (!__out || __selLoop < 0 || !frame || frame.l !== __selLoop) return;",
    '  if (err && (err.name === "AssertionError" || err.code === "ERR_ASSERTION")) {',
    '    fs.appendFileSync(__out, `f:${frame.l}:${frame.i}\\n`, "utf8");',
    "  }",
    "}",
    "function __pickMut(name, args) {",
    "  if (__stack.length === 0) return false;",
    "  const h = __hashCall(name, args);",
    "  if (__out && __selLoop < 0) { for (const f of __stack) __lines.add(`c:${f.l}:${f.i}:${h}`); }",
    "  if (__selLoop >= 0 && h === __selHash) {",
    "    for (const f of __stack) { if (f.l === __selLoop && f.i === __selIter) return true; }",
    "  }",
    "  return false;",
    "}",
    "export function wrap(name, origFn, mutFn) {",
    "  if (origFn.prototype instanceof Error) return origFn;",
    "  return new Proxy(origFn, {",
    "    apply(_t, thisArg, args) {",
    "      return Reflect.apply(__pickMut(name, args) ? mutFn : origFn, thisArg, args);",
    "    },",
    "    construct(_t, args, newTarget) {",
    "      const mut = __pickMut(`new:${name}`, args);",
    "      const inst = Reflect.construct(mut ? mutFn : origFn, args, mut ? mutFn : newTarget);",
    "      return new Proxy(inst, {",
    "        get(target, prop) {",
    "          const ov = Reflect.get(target, prop, target);",
    '          if (typeof ov !== "function" || typeof prop !== "string") return ov;',
    "          const mv = mutFn.prototype && mutFn.prototype[prop];",
    "          const ovProto = origFn.prototype && origFn.prototype[prop];",
    '          if (typeof mv !== "function" || typeof ovProto !== "function") return ov.bind(target);',
    "          return function (...mArgs) {",
    "            const useMut = __pickMut(`${name}.${prop}`, mArgs);",
    "            return Reflect.apply(useMut ? mv : ovProto, target, mArgs);",
    "          };",
    "        },",
    "      });",
    "    },",
    "  });",
    "}",
    "",
  ].join("\n");
}

function instrumentCompiledTestJs(
  jsText: string,
  helperRelImport: string,
  nonce: string
): { readonly code: string; readonly loopCount: number } {
  const sf = ts.createSourceFile("cand.js", jsText, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const { qualifyingLoops } = analyzeLoopSyntax(sf);
  if (qualifyingLoops.length === 0) return { code: jsText, loopCount: 0 };

  const loopIdByNode = new Map<ts.Node, number>();
  const relAssertLoopId = new Map<ts.CallExpression, number>();
  qualifyingLoops.forEach((ql, idx) => {
    loopIdByNode.set(ql.loopNode, idx);
    for (const c of ql.relAssertCalls) relAssertLoopId.set(c, idx);
  });

  const cpIdent = `__cp_${nonce}`;
  const wrapBody = (f: ts.NodeFactory, loopId: number, body: ts.ConciseBody | ts.Statement, isExprBody: boolean): ts.Block => {
    const tokName = `__ct_${nonce}_${loopId}`;
    const enterCall = f.createCallExpression(
      f.createPropertyAccessExpression(f.createIdentifier(cpIdent), "enter"),
      undefined,
      [f.createNumericLiteral(loopId)]
    );
    const exitCall = f.createCallExpression(
      f.createPropertyAccessExpression(f.createIdentifier(cpIdent), "exit"),
      undefined,
      [f.createIdentifier(tokName)]
    );
    const tokDecl = f.createVariableStatement(
      undefined,
      f.createVariableDeclarationList([f.createVariableDeclaration(tokName, undefined, undefined, enterCall)], ts.NodeFlags.Const)
    );
    const innerBlock = isExprBody
      ? f.createBlock([f.createReturnStatement(body as ts.Expression)], true)
      : ts.isBlock(body as ts.Statement)
        ? (body as ts.Block)
        : f.createBlock([body as ts.Statement], true);
    const errName = `__ce_${nonce}_${loopId}`;
    const failCall = f.createCallExpression(
      f.createPropertyAccessExpression(f.createIdentifier(cpIdent), "fail"),
      undefined,
      [f.createIdentifier(tokName), f.createIdentifier(errName)]
    );
    const catchClause = f.createCatchClause(
      f.createVariableDeclaration(errName),
      f.createBlock([f.createExpressionStatement(failCall), f.createThrowStatement(f.createIdentifier(errName))], true)
    );
    const tryStmt = f.createTryStatement(innerBlock, catchClause, f.createBlock([f.createExpressionStatement(exitCall)], true));
    return f.createBlock([tokDecl, tryStmt], true);
  };

  const transformer: ts.TransformerFactory<ts.SourceFile> = (context) => {
    const f = context.factory;
    const visit = (node: ts.Node): ts.Node => {
      const visited = ts.visitEachChild(node, visit, context);
      if (ts.isCallExpression(node)) {
        const hitId = relAssertLoopId.get(node);
        if (hitId !== undefined) {
          const hitCall = f.createCallExpression(
            f.createPropertyAccessExpression(f.createIdentifier(cpIdent), "hitRel"),
            undefined,
            [f.createNumericLiteral(hitId)]
          );
          return f.createParenthesizedExpression(f.createBinaryExpression(visited as ts.CallExpression, ts.SyntaxKind.CommaToken, hitCall));
        }
      }
      const loopId = loopIdByNode.get(node);
      if (loopId === undefined) return visited;
      if (ts.isForOfStatement(visited)) {
        return f.updateForOfStatement(visited, visited.awaitModifier, visited.initializer, visited.expression, wrapBody(f, loopId, visited.statement, false));
      }
      if (ts.isForStatement(visited)) {
        return f.updateForStatement(visited, visited.initializer, visited.condition, visited.incrementor, wrapBody(f, loopId, visited.statement, false));
      }
      if (ts.isForInStatement(visited)) {
        return f.updateForInStatement(visited, visited.initializer, visited.expression, wrapBody(f, loopId, visited.statement, false));
      }
      if (ts.isCallExpression(visited) && visited.arguments.length >= 1) {
        const cb = unwrapExpr(visited.arguments[0]);
        if (ts.isArrowFunction(cb)) {
          const newBody = wrapBody(f, loopId, cb.body, !ts.isBlock(cb.body));
          const newCb = f.updateArrowFunction(cb, cb.modifiers, cb.typeParameters, cb.parameters, cb.type, cb.equalsGreaterThanToken, newBody);
          return f.updateCallExpression(visited, visited.expression, visited.typeArguments, [newCb, ...visited.arguments.slice(1)]);
        }
        if (ts.isFunctionExpression(cb)) {
          const newBody = wrapBody(f, loopId, cb.body, false);
          const newCb = f.updateFunctionExpression(cb, cb.modifiers, cb.asteriskToken, cb.name, cb.typeParameters, cb.parameters, cb.type, newBody);
          return f.updateCallExpression(visited, visited.expression, visited.typeArguments, [newCb, ...visited.arguments.slice(1)]);
        }
      }
      return visited;
    };
    return (root) => ts.visitNode(root, visit) as ts.SourceFile;
  };

  const result = ts.transform(sf, [transformer]);
  const printed = ts.createPrinter().printFile(result.transformed[0]);
  result.dispose();
  return {
    code: `import * as ${cpIdent} from ${JSON.stringify(helperRelImport)};\n${printed}`,
    loopCount: qualifyingLoops.length,
  };
}

function measureIndependentKilledInputs(params: {
  readonly tmpWork: string;
  readonly tmpParentDir: string;
  readonly targetJsPath: string;
  readonly originalJs: string;
  readonly mutatedJs: string;
  readonly newTestJs: string;
  readonly timeoutMs: number;
}): { readonly proven: boolean; readonly bestKilled: number; readonly detail: string } {
  const { tmpWork, tmpParentDir, targetJsPath, originalJs, mutatedJs, newTestJs, timeoutMs } = params;
  const originalTestJs = fs.readFileSync(newTestJs, "utf8");
  const exportsInfo = extractJsExportNames(originalJs);
  if (exportsInfo.hasStar) {
    return { proven: false, bestKilled: 0, detail: "target module uses wildcard re-export" };
  }

  const nonce = randomBytes(16).toString("hex");
  const targetDir = path.dirname(targetJsPath);
  const baseName = path.basename(targetJsPath, ".js");
  const origPath = path.join(targetDir, `${baseName}.__co_${nonce}.js`);
  const mutPath = path.join(targetDir, `${baseName}.__cm_${nonce}.js`);
  const helperPath = path.join(targetDir, `.__cp_${nonce}.js`);
  const probeDir = fs.mkdtempSync(path.join(tmpParentDir, "crucible-probe-"));
  const traceFile = path.join(probeDir, "trace.log");
  const envOut = `CRUCIBLE_P_${nonce}_OUT`;
  const envSel = `CRUCIBLE_P_${nonce}_SEL`;

  let relImport = path.relative(path.dirname(newTestJs), helperPath).replaceAll("\\", "/");
  if (!relImport.startsWith(".")) relImport = `./${relImport}`;
  const instrumented = instrumentCompiledTestJs(originalTestJs, relImport, nonce);
  if (instrumented.loopCount === 0) {
    fs.rmSync(probeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    return { proven: false, bestKilled: 0, detail: "no qualifying invariant loop found in compiled test" };
  }

  const stripMap = (s: string): string => s.replace(/\r?\n?\/\/# sourceMappingURL=.*$/m, "");
  const wrapperLines = [
    `import * as __o from "./${baseName}.__co_${nonce}.js";`,
    `import * as __m from "./${baseName}.__cm_${nonce}.js";`,
    `import * as __cp from "./.__cp_${nonce}.js";`,
    ...exportsInfo.names.map(
      (n) => `export const ${n} = typeof __o.${n} === "function" ? __cp.wrap(${JSON.stringify(n)}, __o.${n}, __m.${n}) : __o.${n};`
    ),
  ];
  if (exportsInfo.hasDefault) {
    wrapperLines.push(`const __def = typeof __o.default === "function" ? __cp.wrap("default", __o.default, __m.default) : __o.default;`);
    wrapperLines.push("export default __def;");
  }

  try {
    fs.writeFileSync(origPath, stripMap(originalJs), "utf8");
    fs.writeFileSync(mutPath, stripMap(mutatedJs), "utf8");
    fs.writeFileSync(helperPath, buildProbeHelperSource(envOut, envSel), "utf8");
    fs.writeFileSync(targetJsPath, `${wrapperLines.join("\n")}\n`, "utf8");
    fs.writeFileSync(newTestJs, instrumented.code, "utf8");

    const traceRun = runNodeTestTap(tmpWork, [newTestJs], timeoutMs, { [envOut]: traceFile });
    if (traceRun.exitCode !== 0 || traceRun.failedCount > 0) {
      return { proven: false, bestKilled: 0, detail: "instrumented clean trace run failed" };
    }
    if (!fs.existsSync(traceFile)) {
      return { proven: false, bestKilled: 0, detail: "no qualifying loop iterations recorded at runtime" };
    }

    const relItersByLoop = new Map<number, Set<number>>();
    const itersByLoopHash = new Map<number, Map<string, Set<number>>>();
    for (const line of fs.readFileSync(traceFile, "utf8").split(/\r?\n/)) {
      if (!line) continue;
      const parts = line.split(":");
      const loopId = Number(parts[1]);
      const iter = Number(parts[2]);
      if (!Number.isInteger(loopId) || !Number.isInteger(iter)) continue;
      if (parts[0] === "r") {
        let s = relItersByLoop.get(loopId);
        if (!s) { s = new Set(); relItersByLoop.set(loopId, s); }
        s.add(iter);
      } else if (parts[0] === "c" && parts[3]) {
        let hm = itersByLoopHash.get(loopId);
        if (!hm) { hm = new Map(); itersByLoopHash.set(loopId, hm); }
        let s = hm.get(parts[3]);
        if (!s) { s = new Set(); hm.set(parts[3], s); }
        s.add(iter);
      }
    }

    const setsEqual = (a: ReadonlySet<number>, b: ReadonlySet<number>): boolean => {
      if (a.size !== b.size) return false;
      for (const x of a) if (!b.has(x)) return false;
      return true;
    };

    let bestKilled = 0;
    let probeIdx = 0;
    for (const [loopId, hashMap] of itersByLoopHash.entries()) {
      const relIters = relItersByLoop.get(loopId);
      if (!relIters || relIters.size < 2) continue;
      if (hashMap.size < 2) continue;

      const primary: Array<{ readonly iter: number; readonly hash: string; readonly allIters: Set<number> }> = [];
      const secondary: Array<{ readonly iter: number; readonly hash: string; readonly allIters: Set<number> }> = [];
      for (const [hash, iters] of hashMap.entries()) {
        const sorted = [...iters].sort((x, y) => x - y);
        const picked = sorted.length <= 4 ? sorted : [sorted[0], sorted[1], sorted[sorted.length - 2], sorted[sorted.length - 1]];
        const seenPicked = new Set<number>();
        for (const it of picked) {
          if (seenPicked.has(it)) continue;
          seenPicked.add(it);
          const entry = { iter: it, hash, allIters: iters };
          if (seenPicked.size === 1) primary.push(entry);
          else secondary.push(entry);
        }
      }
      const candidates = [...primary, ...secondary].slice(0, 32);

      const killed: Array<{ readonly iter: number; readonly hash: string; readonly failIter: number; readonly allIters: Set<number> }> = [];
      for (const cand of candidates) {
        const failFile = path.join(probeDir, `fail-${probeIdx++}.log`);
        const probeRun = runNodeTestTap(tmpWork, [newTestJs], timeoutMs, {
          [envSel]: `${loopId}:${cand.iter}:${cand.hash}`,
          [envOut]: failFile,
        });
        if (probeRun.exitCode === 0 || probeRun.failedCount === 0 || !/AssertionError|ERR_ASSERTION/i.test(probeRun.output)) {
          continue;
        }
        if (!fs.existsSync(failFile)) continue;
        let failIter = -1;
        for (const fl of fs.readFileSync(failFile, "utf8").split(/\r?\n/)) {
          const fp = fl.split(":");
          if (fp[0] === "f" && Number(fp[1]) === loopId && Number.isInteger(Number(fp[2]))) {
            failIter = Number(fp[2]);
            break;
          }
        }
        if (failIter < 0 || !relIters.has(failIter)) continue;
        killed.push({ iter: cand.iter, hash: cand.hash, failIter, allIters: cand.allIters });
        for (let a = 0; a < killed.length - 1; a++) {
          const prev = killed[a];
          if (
            prev.hash !== cand.hash &&
            prev.iter !== cand.iter &&
            prev.failIter !== failIter &&
            !setsEqual(prev.allIters, cand.allIters)
          ) {
            return {
              proven: true,
              bestKilled: 2,
              detail: `killed independently inside loop ${loopId} at iterations ${prev.iter}->fail@${prev.failIter} and ${cand.iter}->fail@${failIter} on distinct runtime inputs`,
            };
          }
        }
        bestKilled = Math.max(bestKilled, 1);
      }
    }
    return { proven: false, bestKilled, detail: `observed ${bestKilled} independently killed runtime-distinct input(s) across >=2 iterations with active relational assertions` };
  } finally {
    fs.writeFileSync(targetJsPath, originalJs, "utf8");
    fs.writeFileSync(newTestJs, originalTestJs, "utf8");
    for (const p of [origPath, mutPath, helperPath]) {
      try { fs.rmSync(p, { force: true, maxRetries: 8, retryDelay: 50 }); } catch { /* ignore */ }
    }
    try { fs.rmSync(probeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); } catch { /* ignore */ }
  }
}

export function listDefaultBaselineTests(rootDir: string): string[] {
  return fs
    .readdirSync(path.join(rootDir, "test"))
    .filter((name) => name.endsWith(".test.ts") && !name.startsWith("crucible-"))
    .sort(compareCodeUnits)
    .map((name) => `test/${name}`);
}

export function verifyCandidate(
  baseDir: string,
  tmpParentDir: string,
  plan: VerificationPlan,
  changes: readonly CandidateChange[]
): VerificationVerdict {
  const baseHashBefore = hashDirectoryTree(baseDir, ["src", "test"]);
  const diffHash = computePatchDiffHash(changes);
  const maxDiffLines = plan.maxDiffLines ?? 60;
  const timeoutMs = plan.timeoutMs ?? 90_000;
  const allowedSet = new Set(plan.allowedPaths.map(normalizeRel));

  const emptyGate = (): GateOutcome => ({ passed: false, reasons: ["Not reached due to earlier gate failure."] });
  const gates: Record<GateName, GateOutcome> = {
    SCOPE: emptyGate(),
    TEST_PRESERVATION: emptyGate(),
    FIX_INTEGRITY: emptyGate(),
    KILL_PROOF: emptyGate(),
  };

  const finish = (
    accepted: boolean,
    failedGate: GateName | null,
    reasons: readonly string[],
    crossKilledSiteIds?: readonly string[]
  ): VerificationVerdict => {
    const baseHashAfter = hashDirectoryTree(baseDir, ["src", "test"]);
    return {
      accepted,
      failedGate,
      reasons,
      diffHash,
      baseUnchanged: baseHashBefore === baseHashAfter,
      gates,
      ...(crossKilledSiteIds !== undefined ? { crossKilledSiteIds } : {}),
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
    const compileRes = compileTempWorkspace(tmpWork, changes);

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

        const trimmedProp = plan.selectedPropertyId?.trim();
        let propSyntaxOk = false;
        if (trimmedProp !== undefined) {
          const propContract = validatePatchMatchesPropertyContract(
            addedTestFiles[0].content ?? "",
            trimmedProp,
            site.kind
          );
          propSyntaxOk = propContract.satisfiesInvariantSyntax === true;
          const isBoundary = trimmedProp.endsWith("_boundary_kill");
          if (!isBoundary && !propContract.ok) {
            killReasons.push(...propContract.reasons);
          } else if (isBoundary) {
            const kindMatch = /^(M[1-5])_/.exec(trimmedProp);
            if (kindMatch !== null && kindMatch[1] !== site.kind) {
              killReasons.push(
                `Property "${trimmedProp}" targets mutation kind ${kindMatch[1]}, which mismatches site kind ${site.kind}.`
              );
            }
            if ((propContract.assertCallCount ?? 0) < 1) {
              killReasons.push(`Property "${trimmedProp}" requires at least one concrete boundary assertion.`);
            }
          }
        }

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

        // 4d. Runtime selective-input kill proof for invariant vs boundary property partition
        if (
          trimmedProp !== undefined &&
          propSyntaxOk &&
          killReasons.length === 0 &&
          (trimmedProp.endsWith("_invariant_kill") || trimmedProp.endsWith("_boundary_kill"))
        ) {
          const probe = measureIndependentKilledInputs({
            tmpWork,
            tmpParentDir,
            targetJsPath,
            originalJs,
            mutatedJs,
            newTestJs,
            timeoutMs,
          });
          if (trimmedProp.endsWith("_invariant_kill") && !probe.proven) {
            killReasons.push(
              `Property "${trimmedProp}" requires independently killing the mutant on >=2 runtime-distinct inputs across >=2 iterations of an active qualifying loop (${probe.detail}).`
            );
          } else if (trimmedProp.endsWith("_boundary_kill") && probe.proven) {
            killReasons.push(
              `Property "${trimmedProp}" expects a concrete boundary check rather than a multi-point relational invariant loop (${probe.detail}; select the invariant property instead).`
            );
          }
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

    // Cross-kill detection: check if the newly verified test also kills other sites confirmed to survive the full baseline suite
    const crossKilledSiteIds: string[] = [];
    if (
      plan.purpose === "test_strengthening" &&
      addedTestFiles.length === 1 &&
      plan.crossKillCandidateSites !== undefined &&
      plan.crossKillCandidateSites.length > 0
    ) {
      const newTestRel = normalizeRel(addedTestFiles[0].relPath);
      const newTestJs = path.join(tmpWork, "dist", newTestRel.replace(/\.ts$/, ".js"));
      const baseTestJs = baselineTests.map((t) => path.join(tmpWork, "dist", t.replace(/\.ts$/, ".js")));
      const cOpts = loadProjectCompilerOptions(tmpWork);
      const others = plan.crossKillCandidateSites.filter((s) => s.siteId !== plan.mutationSite?.siteId);
      if (others.length > 0) {
        const targetPaths = Array.from(new Set(others.map((s) => path.join(tmpWork, s.relPath))));
        const prog = ts.createProgram(targetPaths, cOpts);
        const checker = createOverlayTypeChecker(prog, cOpts);
        for (const cand of others) {
          const candSite: MutationSite = { ...cand, filePath: path.join(tmpWork, cand.relPath) };
          const res = evaluateSingleSiteInTemp(candSite, checker, cOpts, tmpWork, [newTestJs], timeoutMs);
          if (res.status === "killed") {
            const baseRes = evaluateSingleSiteInTemp(candSite, checker, cOpts, tmpWork, baseTestJs, timeoutMs);
            if (baseRes.status === "survived") {
              crossKilledSiteIds.push(cand.siteId);
            }
          }
        }
      }
    }

    return finish(true, null, [], crossKilledSiteIds);
  } finally {
    try {
      fs.rmSync(tmpWork, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Best-effort temp cleanup on Windows file lock contention
    }
  }
}
