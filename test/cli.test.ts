import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseCliArgs, runCli, type CliIo } from "../src/cli/main.js";
import { EXIT_DOMAIN_ERROR, EXIT_OK, EXIT_USAGE_ERROR } from "../src/cli/errors.js";
import { formatJsonlRecords, parseJsonlEvents } from "../src/cli/jsonl.js";

function makeMemoryIo(files: Record<string, string>): {
  io: CliIo;
  stdout: string[];
  stderr: string[];
  written: Record<string, string>;
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const written: Record<string, string> = {};
  const io: CliIo = {
    readFile: (p: string) => {
      if (!(p in files)) throw new Error(`ENOENT: ${p}`);
      return files[p];
    },
    writeFile: (p: string, content: string) => {
      written[p] = content;
    },
    writeStdout: (text: string) => {
      stdout.push(text);
    },
    writeStderr: (text: string) => {
      stderr.push(text);
    },
  };
  return { io, stdout, stderr, written };
}

test("cli: --help prints usage and returns EXIT_OK", () => {
  const mem = makeMemoryIo({});
  const code = runCli(["--help"], mem.io);
  assert.equal(code, EXIT_OK);
  assert.ok(mem.stdout.join("").includes("--warehouses"));
});

test("cli: missing --warehouses returns EXIT_USAGE_ERROR", () => {
  const mem = makeMemoryIo({});
  const code = runCli(["--events", "events.jsonl"], mem.io);
  assert.equal(code, EXIT_USAGE_ERROR);
  assert.ok(mem.stderr.join("").includes("CLI_USAGE_ERROR"));
});

test("cli: missing --events returns EXIT_USAGE_ERROR", () => {
  const mem = makeMemoryIo({});
  const code = runCli(["--warehouses", "wh.json"], mem.io);
  assert.equal(code, EXIT_USAGE_ERROR);
});

test("cli: unknown argument returns EXIT_USAGE_ERROR", () => {
  assert.throws(() => parseCliArgs(["--warehouses", "w.json", "--events", "e.jsonl", "--bogus"]));
});

test("cli: flag without value returns EXIT_USAGE_ERROR", () => {
  assert.throws(() => parseCliArgs(["--warehouses", "--events", "e.jsonl"]));
});

test("cli: parseJsonlEvents skips blank lines and reports exact line number on syntax error", () => {
  const events = parseJsonlEvents('\n{"eventId":"e1","kind":"EXPIRE_RESERVATIONS","eventMinuteUtc":10}\n\n');
  assert.equal(events.length, 1);
  assert.throws(() => parseJsonlEvents('{"eventId":"e1"}\n{broken json'), /Line 2:/);
});

test("cli: parseJsonlEvents rejects non-object JSON line", () => {
  assert.throws(() => parseJsonlEvents("[1,2,3]\n"), /Line 1: Event line must be a JSON object/);
});

test("cli: formatJsonlRecords outputs compact newline-delimited JSON", () => {
  assert.equal(formatJsonlRecords([]), "");
  assert.equal(formatJsonlRecords([{ a: 1 }, { b: 2 }]), '{"a":1}\n{"b":2}\n');
});

test("cli: golden 3+2=5 cutoff & duplicate cancel flow via JSONL", () => {
  const wh = JSON.stringify([
    { id: "WH-B", initialStock: 3, cutoffMinuteUtc: 600 },
    { id: "WH-A", initialStock: 2, cutoffMinuteUtc: 600 },
  ]);
  const ev = [
    JSON.stringify({ eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 5, eventMinuteUtc: 599 }),
    JSON.stringify({ eventId: "e2", kind: "CANCEL", orderId: "O1", quantity: 2, eventMinuteUtc: 599 }),
    JSON.stringify({ eventId: "e2", kind: "CANCEL", orderId: "O1", quantity: 2, eventMinuteUtc: 599 }),
    JSON.stringify({ eventId: "e3", kind: "ALLOCATE", orderId: "O2", quantity: 2, eventMinuteUtc: 600 }),
  ].join("\n");
  const mem = makeMemoryIo({ "wh.json": wh, "ev.jsonl": ev });
  const code = runCli(["--warehouses", "wh.json", "--events", "ev.jsonl", "--reconcile", "--summary"], mem.io);
  assert.equal(code, EXIT_OK);
  const rows = mem.stdout.join("").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(rows.length, 6);
  assert.equal(rows[0].status, "ALLOCATED");
  assert.equal(rows[1].status, "CANCELED");
  assert.equal(rows[2].duplicate, true);
  assert.equal(rows[3].reason, "PAST_CUTOFF");
  assert.equal(rows[4].recordType, "RECONCILIATION");
  assert.equal(rows[4].ok, true);
  assert.equal(rows[5].recordType, "SUMMARY");
  assert.equal(rows[5].duplicates, 1);
});

test("cli: --holidays applies blackout schedule from JSON file", () => {
  const mem = makeMemoryIo({
    "wh.json": JSON.stringify([{ id: "WH-A", initialStock: 5, cutoffMinuteUtc: 600 }]),
    "hol.json": JSON.stringify([{ id: "H1", startMinuteUtc: 400, endMinuteUtc: 500 }]),
    "ev.jsonl": JSON.stringify({ eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 2, eventMinuteUtc: 450 }),
  });
  const code = runCli(["--warehouses", "wh.json", "--holidays", "hol.json", "--events", "ev.jsonl"], mem.io);
  assert.equal(code, EXIT_OK);
  const row = JSON.parse(mem.stdout.join("").trim()) as Record<string, unknown>;
  assert.equal(row.reason, "HOLIDAY_CLOSED");
});

test("cli: --strict returns EXIT_DOMAIN_ERROR when any event is rejected", () => {
  const mem = makeMemoryIo({
    "wh.json": JSON.stringify([{ id: "WH-A", initialStock: 1, cutoffMinuteUtc: 600 }]),
    "ev.jsonl": JSON.stringify({ eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 1, eventMinuteUtc: 600 }),
  });
  const code = runCli(["--warehouses", "wh.json", "--events", "ev.jsonl", "--strict"], mem.io);
  assert.equal(code, EXIT_DOMAIN_ERROR);
});

test("cli: --out writes serialized JSONL to destination file", () => {
  const mem = makeMemoryIo({
    "wh.json": JSON.stringify([{ id: "WH-A", initialStock: 5, cutoffMinuteUtc: 600 }]),
    "ev.jsonl": JSON.stringify({ eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 3, eventMinuteUtc: 500 }),
  });
  const code = runCli(["--warehouses", "wh.json", "--events", "ev.jsonl", "--out", "out.jsonl"], mem.io);
  assert.equal(code, EXIT_OK);
  assert.equal(mem.stdout.join(""), "");
  assert.ok(mem.written["out.jsonl"].includes('"status":"ALLOCATED"'));
});

test("cli: invalid warehouse JSON file returns EXIT_USAGE_ERROR", () => {
  const mem = makeMemoryIo({ "wh.json": '{"not":"an-array"}', "ev.jsonl": "" });
  const code = runCli(["--warehouses", "wh.json", "--events", "ev.jsonl"], mem.io);
  assert.equal(code, EXIT_USAGE_ERROR);
  assert.ok(mem.stderr.join("").includes("JSONL_PARSE_ERROR"));
});

test("cli: real node subprocess execution on dist/src/cli/main.js succeeds", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "crucible-cli-test-"));
  try {
    const whPath = path.join(tmpDir, "wh.json");
    const evPath = path.join(tmpDir, "ev.jsonl");
    fs.writeFileSync(whPath, JSON.stringify([{ id: "WH-A", initialStock: 5, cutoffMinuteUtc: 600 }]), "utf8");
    fs.writeFileSync(
      evPath,
      `${JSON.stringify({ eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 4, eventMinuteUtc: 599 })}\n`,
      "utf8"
    );
    const cliEntry = path.resolve("dist/src/cli/main.js");
    const out = execFileSync(process.execPath, [cliEntry, "--warehouses", whPath, "--events", evPath, "--reconcile"], {
      encoding: "utf8",
    });
    const rows = out.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].status, "ALLOCATED");
    assert.equal(rows[1].ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
