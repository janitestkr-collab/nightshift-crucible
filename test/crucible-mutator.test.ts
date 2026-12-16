import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverMutationSites, summarizeCohort, type MutationRunResult } from "../src/crucible/mutator.js";
import { loadProjectCompilerOptions } from "../src/crucible/mutator-runner.js";

test("mutator: enforces exact M1-M5 exclusions (strings, side-effects, compound if, async, literals)", () => {
  const rootDir = process.cwd();
  const tmpParent = path.resolve(process.env.CRUCIBLE_TMP_DIR ?? os.tmpdir());
  fs.mkdirSync(tmpParent, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(tmpParent, "crucible-mut-unit-"));
  try {
    const sampleFile = path.join(tmpDir, "sample.ts");
    fs.writeFileSync(
      sampleFile,
      [
        "export function validCases(a: number, b: number, x: boolean, y: boolean, v: string | null): boolean {",
        "  const c1 = a < b;", // M1 valid
        "  const c2 = x && y;", // M2 valid
        "  const c3 = a + b;", // M4 valid
        "  if (v === null) { return c1 && c2 && c3 > 0; }", // M3 valid? (v not narrowed further), M5 valid
        "  return c1;", // M5 valid
        "}",
        "export async function excludedCases(s1: string, s2: string, arr: number[], v: string | null, w: string | null): Promise<boolean> {",
        "  const strCmp = s1 < s2;", // excluded M1 (string)
        "  const strCat = s1 + s2;", // excluded M4 (string)
        "  const shortVal = v || 'fallback';", // excluded M2 (not boolean)
        "  const sideEff = strCmp && (arr.push(1) > 0);", // excluded M2 (side effect)
        "  if (v === null && w === null) { return true; }", // excluded M3 (compound), excluded M5 (async + literal)
        "  return shortVal.length > 0;", // excluded M5 (async)
        "}",
      ].join("\n"),
      "utf8"
    );
    const cOpts = loadProjectCompilerOptions(rootDir);
    const res = discoverMutationSites(tmpDir, ["sample.ts"], cOpts, true);
    const byKind = { M1: 0, M2: 0, M3: 0, M4: 0, M5: 0 };
    for (const s of res.sites) byKind[s.kind] += 1;

    assert.ok(byKind.M1 >= 2, `Expected >=2 M1 sites, got ${byKind.M1}`);
    assert.ok(byKind.M2 >= 2, `Expected >=2 M2 sites, got ${byKind.M2}`);
    assert.equal(byKind.M3, 1, "Compound if guard must be excluded from M3");
    assert.equal(byKind.M4, 1, "String concatenation must be excluded from M4");
    assert.equal(byKind.M5, 2, "Async and boolean literal returns must be excluded from M5");
    assert.ok(res.sites.every((s) => s.siteId.length === 16 && s.outputHash.length === 64));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("mutator: summarizeCohort separates all 6 statuses and computes exact mutationScore", () => {
  const runs: MutationRunResult[] = [
    { siteId: "s1", kind: "M1", relPath: "a.ts", line: 1, status: "killed", elapsedMs: 100 },
    { siteId: "s2", kind: "M2", relPath: "a.ts", line: 2, status: "killed", elapsedMs: 200 },
    { siteId: "s3", kind: "M3", relPath: "a.ts", line: 3, status: "killed", elapsedMs: 300 },
    { siteId: "s4", kind: "M4", relPath: "a.ts", line: 4, status: "survived", elapsedMs: 400 },
    { siteId: "s5", kind: "M3", relPath: "a.ts", line: 5, status: "typeError", elapsedMs: 50 },
    { siteId: "s6", kind: "M4", relPath: "a.ts", line: 6, status: "timeout", elapsedMs: 5000 },
    { siteId: "s7", kind: "M5", relPath: "a.ts", line: 7, status: "runtimeError", elapsedMs: 150 },
    { siteId: "s8", kind: "M1", relPath: "a.ts", line: 8, status: "provenEquivalent", elapsedMs: 80 },
  ];
  const summary = summarizeCohort(runs);
  assert.equal(summary.total, 8);
  assert.equal(summary.killed, 3);
  assert.equal(summary.survived, 1);
  assert.equal(summary.typeError, 1);
  assert.equal(summary.timeout, 1);
  assert.equal(summary.runtimeError, 1);
  assert.equal(summary.provenEquivalent, 1);
  assert.equal(summary.mutationScore, 0.75);
});
