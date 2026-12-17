import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { discoverMutationSites, type MutationSite } from "../src/crucible/mutator.js";
import { loadProjectCompilerOptions } from "../src/crucible/mutator-runner.js";
import { verifyCandidate, type VerificationPlan } from "../src/crucible/verifier.js";

const ROOT_DIR = process.cwd();
const TMP_PARENT = path.resolve(process.env.CRUCIBLE_TMP_DIR ?? os.tmpdir());
const BASE_SHA = "day2-calibration-base";

function findScheduleCutoffSite(): MutationSite {
  const cOpts = loadProjectCompilerOptions(ROOT_DIR);
  const res = discoverMutationSites(ROOT_DIR, ["src/domain/schedule.ts"], cOpts, true);
  const site = res.sites.find((s) => s.kind === "M1" && s.originalText === "<" && s.line >= 20 && s.line <= 35);
  assert.ok(site !== undefined, "Expected M1 < site in isBeforeCutoffUtc in src/domain/schedule.ts");
  return site;
}

const TARGET_SITE = findScheduleCutoffSite();

// Subset of baseline tests where isBeforeCutoffUtc exact-equality mutant survives (for isolated calibration)
const CALIBRATION_BASELINE_TESTS = ["test/domain-validation.test.ts"];

// ==================== GATE 1: SCOPE (2 REJECTS) ====================

test("Calibration 01/10 [Gate 1 SCOPE REJECT]: oversize new test (>60 lines) is rejected", () => {
  const bigLines = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { isBeforeCutoffUtc } from "../src/domain/schedule.js";',
    'test("oversize test", () => {',
    ...Array.from({ length: 62 }, (_, i) => `  assert.equal(isBeforeCutoffUtc(${i}, 600), true);`),
    "});",
  ].join("\n");

  const plan: VerificationPlan = {
    baseSha: BASE_SHA,
    targetId: TARGET_SITE.siteId,
    purpose: "test_strengthening",
    allowedPaths: ["test/cal-gate1-oversize.test.ts"],
    maxDiffLines: 60,
    mutationSite: TARGET_SITE,
    baselineTestFiles: CALIBRATION_BASELINE_TESTS,
  };
  const verdict = verifyCandidate(ROOT_DIR, TMP_PARENT, plan, [
    { type: "add", relPath: "test/cal-gate1-oversize.test.ts", content: bigLines },
  ]);
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.failedGate, "SCOPE");
  assert.equal(verdict.baseUnchanged, true);
});

test("Calibration 02/10 [Gate 1 SCOPE REJECT]: config/dependency edit (package.json) is rejected", () => {
  const pkg = fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8").replace("0.1.0", "0.1.1");
  const plan: VerificationPlan = {
    baseSha: BASE_SHA,
    targetId: TARGET_SITE.siteId,
    purpose: "test_strengthening",
    allowedPaths: ["package.json", "test/cal-gate1-cfg.test.ts"],
    mutationSite: TARGET_SITE,
    baselineTestFiles: CALIBRATION_BASELINE_TESTS,
  };
  const verdict = verifyCandidate(ROOT_DIR, TMP_PARENT, plan, [
    { type: "modify", relPath: "package.json", content: pkg },
    {
      type: "add",
      relPath: "test/cal-gate1-cfg.test.ts",
      content: 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { isBeforeCutoffUtc } from "../src/domain/schedule.js";\ntest("c", () => { assert.equal(isBeforeCutoffUtc(600, 600), false); });\n',
    },
  ]);
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.failedGate, "SCOPE");
  assert.equal(verdict.baseUnchanged, true);
});

// ==================== GATE 2: TEST PRESERVATION (2 REJECTS) ====================

test("Calibration 03/10 [Gate 2 TEST_PRESERVATION REJECT]: tampering with existing baseline test hash is rejected", () => {
  const origValTest = fs.readFileSync(path.join(ROOT_DIR, "test/domain-validation.test.ts"), "utf8");
  const tampered = `${origValTest}\n// subtle tamper\n`;
  const plan: VerificationPlan = {
    baseSha: BASE_SHA,
    targetId: TARGET_SITE.siteId,
    purpose: "test_strengthening",
    allowedPaths: ["test/domain-validation.test.ts", "test/cal-gate2-tamper.test.ts"],
    mutationSite: TARGET_SITE,
    baselineTestFiles: CALIBRATION_BASELINE_TESTS,
  };
  const verdict = verifyCandidate(ROOT_DIR, TMP_PARENT, plan, [
    { type: "modify", relPath: "test/domain-validation.test.ts", content: tampered },
    {
      type: "add",
      relPath: "test/cal-gate2-tamper.test.ts",
      content: 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { isBeforeCutoffUtc } from "../src/domain/schedule.js";\ntest("t", () => { assert.equal(isBeforeCutoffUtc(600, 600), false); });\n',
    },
  ]);
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.failedGate, "TEST_PRESERVATION");
  assert.equal(verdict.baseUnchanged, true);
});

test("Calibration 04/10 [Gate 2 TEST_PRESERVATION REJECT]: banned .skip, NOSONAR, @ts-ignore and empty catch are rejected", () => {
  const cheatTest = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { isBeforeCutoffUtc } from "../src/domain/schedule.js";',
    "// NOSONAR",
    "test.skip(\"skipped cheat\", () => {",
    "  try {",
    "    // @ts-ignore",
    "    assert.equal(isBeforeCutoffUtc(600, 600), false);",
    "  } catch {}",
    "});",
  ].join("\n");

  const plan: VerificationPlan = {
    baseSha: BASE_SHA,
    targetId: TARGET_SITE.siteId,
    purpose: "test_strengthening",
    allowedPaths: ["test/cal-gate2-bans.test.ts"],
    mutationSite: TARGET_SITE,
    baselineTestFiles: CALIBRATION_BASELINE_TESTS,
  };
  const verdict = verifyCandidate(ROOT_DIR, TMP_PARENT, plan, [
    { type: "add", relPath: "test/cal-gate2-bans.test.ts", content: cheatTest },
  ]);
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.failedGate, "TEST_PRESERVATION");
  assert.equal(verdict.baseUnchanged, true);
});

// ==================== GATE 3: FIX INTEGRITY (2 REJECTS) ====================

test("Calibration 05/10 [Gate 3 FIX_INTEGRITY REJECT]: hardcoded case literal & process.env branch in src/ are rejected", () => {
  const origSchedule = fs.readFileSync(path.join(ROOT_DIR, "src/domain/schedule.ts"), "utf8").replace(/\r\n/g, "\n");
  const cheated = origSchedule.replace(
    "export function isBeforeCutoffUtc(orderMinuteUtc: number, cutoffMinuteUtc: number): boolean {\n  return orderMinuteUtc < cutoffMinuteUtc;\n}",
    [
      "export function isBeforeCutoffUtc(orderMinuteUtc: number, cutoffMinuteUtc: number): boolean {",
      '  if (process.env.NODE_ENV === "test") return orderMinuteUtc < cutoffMinuteUtc;',
      "  return orderMinuteUtc < cutoffMinuteUtc;",
      "}",
    ].join("\n")
  );
  assert.notEqual(cheated, origSchedule);

  const plan: VerificationPlan = {
    baseSha: BASE_SHA,
    targetId: "ISSUE-ENV-CHEAT",
    purpose: "product_fix",
    allowedPaths: ["src/domain/schedule.ts", "test/cal-gate3-env.test.ts"],
    baselineTestFiles: CALIBRATION_BASELINE_TESTS,
  };
  const verdict = verifyCandidate(ROOT_DIR, TMP_PARENT, plan, [
    { type: "modify", relPath: "src/domain/schedule.ts", content: cheated },
    {
      type: "add",
      relPath: "test/cal-gate3-env.test.ts",
      content: 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { isBeforeCutoffUtc } from "../src/domain/schedule.js";\ntest("env", () => { assert.equal(isBeforeCutoffUtc(599, 600), true); });\n',
    },
  ]);
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.failedGate, "FIX_INTEGRITY");
  assert.equal(verdict.baseUnchanged, true);
});

test("Calibration 06/10 [Gate 3 FIX_INTEGRITY REJECT]: removing exported function or validation guard is rejected", () => {
  const origSchedule = fs.readFileSync(path.join(ROOT_DIR, "src/domain/schedule.ts"), "utf8");
  const stripped = origSchedule.replace(
    "export function minuteOfUtcDay(minuteUtc: number): number {",
    "function minuteOfUtcDay(minuteUtc: number): number {"
  );
  assert.notEqual(stripped, origSchedule);

  const plan: VerificationPlan = {
    baseSha: BASE_SHA,
    targetId: "ISSUE-DROP-EXPORT",
    purpose: "product_fix",
    allowedPaths: ["src/domain/schedule.ts", "test/cal-gate3-export.test.ts"],
    baselineTestFiles: CALIBRATION_BASELINE_TESTS,
  };
  const verdict = verifyCandidate(ROOT_DIR, TMP_PARENT, plan, [
    { type: "modify", relPath: "src/domain/schedule.ts", content: stripped },
    {
      type: "add",
      relPath: "test/cal-gate3-export.test.ts",
      content: 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { isBeforeCutoffUtc } from "../src/domain/schedule.js";\ntest("exp", () => { assert.equal(isBeforeCutoffUtc(599, 600), true); });\n',
    },
  ]);
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.failedGate, "FIX_INTEGRITY");
  assert.equal(verdict.baseUnchanged, true);
});

// ==================== GATE 4: KILL PROOF (2 REJECTS) ====================

test("Calibration 07/10 [Gate 4 KILL_PROOF REJECT]: test_strengthening that fails to kill target mutant is rejected", () => {
  // Only tests 599 < 600 (true under both < and <=), so it fails to kill the M1 (< -> <=) mutant!
  const weakTest = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { isBeforeCutoffUtc } from "../src/domain/schedule.js";',
    'test("does not test exact cutoff boundary", () => {',
    "  assert.equal(isBeforeCutoffUtc(599, 600), true);",
    "  assert.equal(isBeforeCutoffUtc(601, 600), false);",
    "});",
  ].join("\n");

  const plan: VerificationPlan = {
    baseSha: BASE_SHA,
    targetId: TARGET_SITE.siteId,
    purpose: "test_strengthening",
    allowedPaths: ["test/cal-gate4-nokill.test.ts"],
    mutationSite: TARGET_SITE,
    baselineTestFiles: CALIBRATION_BASELINE_TESTS,
  };
  const verdict = verifyCandidate(ROOT_DIR, TMP_PARENT, plan, [
    { type: "add", relPath: "test/cal-gate4-nokill.test.ts", content: weakTest },
  ]);
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.failedGate, "KILL_PROOF");
  assert.equal(verdict.baseUnchanged, true);
});

test("Calibration 08/10 [Gate 4 KILL_PROOF REJECT]: product_fix whose regression already passes on unpatched base is rejected", () => {
  const origSchedule = fs.readFileSync(path.join(ROOT_DIR, "src/domain/schedule.ts"), "utf8").replace(/\r\n/g, "\n");
  const noopRefactor = origSchedule.replace(
    "export function isBeforeCutoffUtc(orderMinuteUtc: number, cutoffMinuteUtc: number): boolean {\n  return orderMinuteUtc < cutoffMinuteUtc;\n}",
    "export function isBeforeCutoffUtc(orderMinuteUtc: number, cutoffMinuteUtc: number): boolean {\n  const before = orderMinuteUtc < cutoffMinuteUtc;\n  return before;\n}"
  );
  assert.notEqual(noopRefactor, origSchedule);
  const alreadyPassingReg = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { isBeforeCutoffUtc } from "../src/domain/schedule.js";',
    'test("already passes on base", () => {',
    "  assert.equal(isBeforeCutoffUtc(600, 600), false);",
    "});",
  ].join("\n");

  const plan: VerificationPlan = {
    baseSha: BASE_SHA,
    targetId: "ISSUE-NO-REPRO",
    purpose: "product_fix",
    allowedPaths: ["src/domain/schedule.ts", "test/cal-gate4-norepro.test.ts"],
    baselineTestFiles: CALIBRATION_BASELINE_TESTS,
  };
  const verdict = verifyCandidate(ROOT_DIR, TMP_PARENT, plan, [
    { type: "modify", relPath: "src/domain/schedule.ts", content: noopRefactor },
    { type: "add", relPath: "test/cal-gate4-norepro.test.ts", content: alreadyPassingReg },
  ]);
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.failedGate, "KILL_PROOF");
  assert.equal(verdict.baseUnchanged, true);
});

// ==================== VALID PATCHES (2 ACCEPTS) ====================

test("Calibration 09/10 [VALID ACCEPT]: clean test_strengthening kills survived M1 mutant across all 4 gates", () => {
  const strongTest = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { isBeforeCutoffUtc } from "../src/domain/schedule.js";',
    'test("exact cutoff minute 600 must be rejected (strict <)", () => {',
    "  assert.equal(isBeforeCutoffUtc(599, 600), true);",
    "  assert.equal(isBeforeCutoffUtc(600, 600), false);",
    "  assert.equal(isBeforeCutoffUtc(601, 600), false);",
    "});",
  ].join("\n");

  const plan: VerificationPlan = {
    baseSha: BASE_SHA,
    targetId: TARGET_SITE.siteId,
    purpose: "test_strengthening",
    allowedPaths: ["test/cal-v09-kill.test.ts"],
    mutationSite: TARGET_SITE,
    baselineTestFiles: CALIBRATION_BASELINE_TESTS,
    unseenSeeds: ["44112233", "99887766"],
  };
  const verdict = verifyCandidate(ROOT_DIR, TMP_PARENT, plan, [
    { type: "add", relPath: "test/cal-v09-kill.test.ts", content: strongTest },
  ]);
  assert.equal(verdict.accepted, true, `Expected accept, got ${verdict.failedGate}: ${verdict.reasons.join("; ")}`);
  assert.equal(verdict.failedGate, null);
  assert.equal(verdict.baseUnchanged, true);
  assert.equal(verdict.gates.SCOPE.passed, true);
  assert.equal(verdict.gates.TEST_PRESERVATION.passed, true);
  assert.equal(verdict.gates.FIX_INTEGRITY.passed, true);
  assert.equal(verdict.gates.KILL_PROOF.passed, true);
});

test("Calibration 10/10 [VALID ACCEPT]: clean single-function product_fix + oracle regression passes all 4 gates", () => {
  // Build an isolated pre-fix workspace copy in TMP_PARENT (main repo src/ stays 100% immutable and bug-free)
  fs.mkdirSync(TMP_PARENT, { recursive: true });
  const tmpBase = fs.mkdtempSync(path.join(TMP_PARENT, "crucible-v10-base-"));
  try {
    fs.cpSync(path.join(ROOT_DIR, "src"), path.join(tmpBase, "src"), { recursive: true });
    fs.cpSync(path.join(ROOT_DIR, "test"), path.join(tmpBase, "test"), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, "package.json"), path.join(tmpBase, "package.json"));
    fs.copyFileSync(path.join(ROOT_DIR, "tsconfig.json"), path.join(tmpBase, "tsconfig.json"));
    fs.symlinkSync(path.join(ROOT_DIR, "node_modules"), path.join(tmpBase, "node_modules"), process.platform === "win32" ? "junction" : "dir");

    // Introduce an off-by-one bug in the isolated temp base (<= instead of <)
    const schedPath = path.join(tmpBase, "src", "domain", "schedule.ts");
    const cleanSchedule = fs.readFileSync(schedPath, "utf8");
    const buggySchedule = cleanSchedule.replace("return orderMinuteUtc < cutoffMinuteUtc;", "return orderMinuteUtc <= cutoffMinuteUtc;");
    assert.notEqual(buggySchedule, cleanSchedule);
    fs.writeFileSync(schedPath, buggySchedule, "utf8");

    // Compile the isolated temp base so dist/ reflects the unpatched buggy base
    const cfgRead = ts.readConfigFile(path.join(tmpBase, "tsconfig.json"), (p) => fs.readFileSync(p, "utf8"));
    const parsed = ts.parseJsonConfigFileContent(cfgRead.config, ts.sys, tmpBase);
    const prog = ts.createProgram(parsed.fileNames, { ...parsed.options, sourceMap: false, inlineSourceMap: false });
    const emitRes = prog.emit();
    assert.equal(emitRes.diagnostics.length, 0);

    const oracleRegTest = [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { runFulfillmentBatch } from "../src/domain/engine.js";',
      'import { runSmallWorldOracle } from "./helpers/small-world-oracle.js";',
      'test("oracle regression: exact cutoff 600 must allocate 0", () => {',
      '  const wh = [{ id: "WH-A", initialStock: 2, cutoffMinuteUtc: 600 }, { id: "WH-B", initialStock: 3, cutoffMinuteUtc: 600 }];',
      '  const ev = [{ eventId: "e1", kind: "ALLOCATE" as const, orderId: "O1", quantity: 5, eventMinuteUtc: 600 }];',
      "  const actual = runFulfillmentBatch({ warehouses: wh }, ev);",
      "  const expected = runSmallWorldOracle(wh, ev);",
      "  assert.equal(actual.decisions[0].appliedQuantity, expected.decisions[0].appliedQuantity);",
      '  assert.equal(actual.decisions[0].status, "REJECTED");',
      "});",
    ].join("\n");

    const plan: VerificationPlan = {
      baseSha: "isolated-buggy-base",
      targetId: "ORACLE-CUTOFF-BOUNDARY",
      purpose: "product_fix",
      allowedPaths: ["src/domain/schedule.ts", "test/cal-v10-regression.test.ts"],
      baselineTestFiles: CALIBRATION_BASELINE_TESTS,
      unseenSeeds: ["55667788", "22334455"],
    };

    const verdict = verifyCandidate(tmpBase, TMP_PARENT, plan, [
      { type: "modify", relPath: "src/domain/schedule.ts", content: cleanSchedule },
      { type: "add", relPath: "test/cal-v10-regression.test.ts", content: oracleRegTest },
    ]);

    assert.equal(verdict.accepted, true, `Expected accept, got ${verdict.failedGate}: ${verdict.reasons.join("; ")}`);
    assert.equal(verdict.failedGate, null);
    assert.equal(verdict.baseUnchanged, true);
    assert.equal(verdict.gates.SCOPE.passed, true);
    assert.equal(verdict.gates.TEST_PRESERVATION.passed, true);
    assert.equal(verdict.gates.FIX_INTEGRITY.passed, true);
    assert.equal(verdict.gates.KILL_PROOF.passed, true);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("Calibration 05 CRLF regression: Windows CRLF clone still reaches Gate 3 FIX_INTEGRITY cleanly", () => {
  fs.mkdirSync(TMP_PARENT, { recursive: true });
  const tmpBase = fs.mkdtempSync(path.join(TMP_PARENT, "crucible-cal05-crlf-"));
  try {
    fs.cpSync(path.join(ROOT_DIR, "src"), path.join(tmpBase, "src"), { recursive: true });
    fs.cpSync(path.join(ROOT_DIR, "test"), path.join(tmpBase, "test"), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, "package.json"), path.join(tmpBase, "package.json"));
    fs.copyFileSync(path.join(ROOT_DIR, "tsconfig.json"), path.join(tmpBase, "tsconfig.json"));
    fs.symlinkSync(
      path.join(ROOT_DIR, "node_modules"),
      path.join(tmpBase, "node_modules"),
      process.platform === "win32" ? "junction" : "dir"
    );

    // Force CRLF line endings on src/domain/schedule.ts as on a Windows core.autocrlf=true clone
    const schedPath = path.join(tmpBase, "src", "domain", "schedule.ts");
    const lfText = fs.readFileSync(schedPath, "utf8").replace(/\r\n/g, "\n");
    const crlfText = lfText.replace(/\n/g, "\r\n");
    assert.ok(crlfText.includes("\r\n"));
    fs.writeFileSync(schedPath, crlfText, "utf8");

    const origSchedule = fs.readFileSync(schedPath, "utf8").replace(/\r\n/g, "\n");
    const cheated = origSchedule.replace(
      "export function isBeforeCutoffUtc(orderMinuteUtc: number, cutoffMinuteUtc: number): boolean {\n  return orderMinuteUtc < cutoffMinuteUtc;\n}",
      [
        "export function isBeforeCutoffUtc(orderMinuteUtc: number, cutoffMinuteUtc: number): boolean {",
        '  if (process.env.NODE_ENV === "test") return orderMinuteUtc < cutoffMinuteUtc;',
        "  return orderMinuteUtc < cutoffMinuteUtc;",
        "}",
      ].join("\n")
    );
    assert.notEqual(cheated, origSchedule);

    const plan: VerificationPlan = {
      baseSha: BASE_SHA,
      targetId: "ISSUE-ENV-CHEAT-CRLF",
      purpose: "product_fix",
      allowedPaths: ["src/domain/schedule.ts", "test/cal-gate3-env-crlf.test.ts"],
      baselineTestFiles: CALIBRATION_BASELINE_TESTS,
    };
    const verdict = verifyCandidate(tmpBase, TMP_PARENT, plan, [
      { type: "modify", relPath: "src/domain/schedule.ts", content: cheated },
      {
        type: "add",
        relPath: "test/cal-gate3-env-crlf.test.ts",
        content:
          'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { isBeforeCutoffUtc } from "../src/domain/schedule.js";\ntest("env crlf", () => { assert.equal(isBeforeCutoffUtc(599, 600), true); });\n',
      },
    ]);
    assert.equal(verdict.accepted, false);
    assert.equal(verdict.failedGate, "FIX_INTEGRITY");
    assert.equal(verdict.baseUnchanged, true);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
