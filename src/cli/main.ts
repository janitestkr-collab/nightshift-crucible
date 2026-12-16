import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runFulfillmentBatch } from "../domain/engine.js";
import { type EventDecision } from "../domain/types.js";
import {
  CliUsageError,
  EXIT_DOMAIN_ERROR,
  EXIT_OK,
  formatCliError,
  ReconciliationFailureError,
} from "./errors.js";
import {
  formatJsonlRecords,
  parseHolidayConfigJson,
  parseJsonlEvents,
  parseWarehouseConfigJson,
} from "./jsonl.js";

export interface CliOptions {
  readonly warehousesPath: string;
  readonly eventsPath: string;
  readonly holidaysPath: string | null;
  readonly outPath: string | null;
  readonly reconcile: boolean;
  readonly summary: boolean;
  readonly strict: boolean;
  readonly autoExpire: boolean;
  readonly help: boolean;
}

export interface CliIo {
  readonly readFile: (filePath: string) => string;
  readonly writeFile: (filePath: string, content: string) => void;
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
}

const HELP_TEXT =
  "Usage: crucible-cli --warehouses <file.json> --events <file.jsonl> [--holidays <file.json>] [--out <file.jsonl>] [--reconcile] [--summary] [--strict] [--auto-expire] [--help]";

function requireArgValue(argv: readonly string[], index: number, flag: string): string {
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("--")) {
    throw new CliUsageError(`Flag ${flag} requires a value.`);
  }
  return next;
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  let warehousesPath: string | null = null;
  let eventsPath: string | null = null;
  let holidaysPath: string | null = null;
  let outPath: string | null = null;
  let reconcile = false;
  let summary = false;
  let strict = false;
  let autoExpire = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") help = true;
    else if (token === "--warehouses") { warehousesPath = requireArgValue(argv, i, "--warehouses"); i += 1; }
    else if (token === "--events") { eventsPath = requireArgValue(argv, i, "--events"); i += 1; }
    else if (token === "--holidays") { holidaysPath = requireArgValue(argv, i, "--holidays"); i += 1; }
    else if (token === "--out") { outPath = requireArgValue(argv, i, "--out"); i += 1; }
    else if (token === "--reconcile") reconcile = true;
    else if (token === "--summary") summary = true;
    else if (token === "--strict") strict = true;
    else if (token === "--auto-expire") autoExpire = true;
    else throw new CliUsageError(`Unknown argument: ${token}`);
  }

  if (help) {
    return { warehousesPath: "", eventsPath: "", holidaysPath: null, outPath: null, reconcile: false, summary: false, strict: false, autoExpire: false, help: true };
  }
  if (warehousesPath === null) throw new CliUsageError("Missing required flag: --warehouses <file.json>");
  if (eventsPath === null) throw new CliUsageError("Missing required flag: --events <file.jsonl>");
  return { warehousesPath, eventsPath, holidaysPath, outPath, reconcile, summary, strict, autoExpire, help: false };
}

function summarizeDecisions(decisions: readonly EventDecision[]): Record<string, unknown> {
  let allocated = 0;
  let partial = 0;
  let rejected = 0;
  let duplicates = 0;
  let canceled = 0;
  for (const d of decisions) {
    if (d.duplicate) duplicates += 1;
    if (d.status === "ALLOCATED") allocated += 1;
    else if (d.status === "PARTIAL") partial += 1;
    else if (d.status === "REJECTED") rejected += 1;
    else if (d.status === "CANCELED") canceled += 1;
  }
  return { recordType: "SUMMARY", totalEvents: decisions.length, allocated, partial, canceled, rejected, duplicates };
}

export function createDefaultCliIo(): CliIo {
  return {
    readFile: (filePath: string) => fs.readFileSync(filePath, "utf8"),
    writeFile: (filePath: string, content: string) => fs.writeFileSync(filePath, content, "utf8"),
    writeStdout: (text: string) => { process.stdout.write(text); },
    writeStderr: (text: string) => { process.stderr.write(text); },
  };
}

export function runCli(argv: readonly string[], io: CliIo = createDefaultCliIo()): number {
  try {
    const opts = parseCliArgs(argv);
    if (opts.help) {
      io.writeStdout(`${HELP_TEXT}\n`);
      return EXIT_OK;
    }

    const warehouses = parseWarehouseConfigJson(io.readFile(opts.warehousesPath));
    const holidays = opts.holidaysPath !== null ? parseHolidayConfigJson(io.readFile(opts.holidaysPath)) : [];
    const events = parseJsonlEvents(io.readFile(opts.eventsPath));

    const result = runFulfillmentBatch({ warehouses, holidays, autoExpireBeforeAllocation: opts.autoExpire }, events);
    const outputRecords: unknown[] = result.decisions.map((decision) => ({ recordType: "DECISION", ...decision }));

    if (opts.reconcile) outputRecords.push({ recordType: "RECONCILIATION", ...result.snapshot.reconciliation });
    if (opts.summary) outputRecords.push(summarizeDecisions(result.decisions));

    const serialized = formatJsonlRecords(outputRecords);
    if (opts.outPath !== null) io.writeFile(opts.outPath, serialized);
    else io.writeStdout(serialized);

    if (!result.snapshot.reconciliation.ok) {
      throw new ReconciliationFailureError(result.snapshot.reconciliation.issues.length);
    }
    if (opts.strict && result.decisions.some((d) => d.status === "REJECTED")) {
      return EXIT_DOMAIN_ERROR;
    }
    return EXIT_OK;
  } catch (err) {
    const formatted = formatCliError(err);
    io.writeStderr(`${formatted.message}\n`);
    return formatted.exitCode;
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  process.exit(runCli(process.argv.slice(2)));
}
