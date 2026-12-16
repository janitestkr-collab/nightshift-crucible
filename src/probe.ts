import os from "node:os";
import { performance } from "node:perf_hooks";
import { createOmega, agent, tool } from "@future-agi/omega-sdk";
import { ChatCompletionsCompatibleProvider, type JsonObject } from "@future-agi/omega-core";
import { allocateOrder, type AllocationResult, type Warehouse } from "./allocator.js";

const BASE_URL = process.env.CRUCIBLE_OLLAMA_URL ?? process.env.OMEGA_LOCAL_BASE_URL ?? "http://127.0.0.1:11434/v1";
const MODEL_NAME = process.env.OMEGA_LOCAL_MODEL ?? "ns-coder";

const PROBE_WAREHOUSES: readonly Warehouse[] = [
  { id: "WH-B", stock: 3, cutoffMinuteUtc: 600 },
  { id: "WH-A", stock: 2, cutoffMinuteUtc: 600 },
];

interface ProbeCase {
  readonly label: "before" | "exact" | "after";
  readonly orderId: string;
  readonly quantity: number;
  readonly orderMinuteUtc: number;
  readonly expectedAllocated: number;
  readonly expectedShortage: number;
  readonly expectedStatus: AllocationResult["status"];
  readonly expectedReason: string;
}

const CASES: readonly ProbeCase[] = [
  {
    label: "before",
    orderId: "PROBE-BEFORE",
    quantity: 5,
    orderMinuteUtc: 599,
    expectedAllocated: 5,
    expectedShortage: 0,
    expectedStatus: "ALLOCATED",
    expectedReason: "OK",
  },
  {
    label: "exact",
    orderId: "PROBE-EXACT",
    quantity: 5,
    orderMinuteUtc: 600,
    expectedAllocated: 0,
    expectedShortage: 5,
    expectedStatus: "REJECTED",
    expectedReason: "PAST_CUTOFF",
  },
  {
    label: "after",
    orderId: "PROBE-AFTER",
    quantity: 5,
    orderMinuteUtc: 601,
    expectedAllocated: 0,
    expectedShortage: 5,
    expectedStatus: "REJECTED",
    expectedReason: "PAST_CUTOFF",
  },
];

function parseCaseCount(argv: readonly string[]): number {
  const idx = argv.indexOf("--cases");
  if (idx !== -1 && argv[idx + 1]) {
    const n = Number.parseInt(argv[idx + 1], 10);
    if (Number.isInteger(n) && n >= 1 && n <= CASES.length) {
      return n;
    }
    throw new Error(`Invalid --cases value: ${argv[idx + 1]} (expected 1..${CASES.length})`);
  }
  return CASES.length;
}

function isValidAllocationSchema(val: unknown): val is AllocationResult {
  if (typeof val !== "object" || val === null) return false;
  const r = val as Record<string, unknown>;
  return (
    typeof r.orderId === "string" &&
    typeof r.allocated === "number" &&
    Number.isInteger(r.allocated) &&
    typeof r.shortage === "number" &&
    Number.isInteger(r.shortage) &&
    (r.status === "ALLOCATED" || r.status === "PARTIAL" || r.status === "REJECTED") &&
    typeof r.reason === "string" &&
    Array.isArray(r.lines) &&
    r.lines.every(
      (l) =>
        typeof l === "object" &&
        l !== null &&
        typeof (l as Record<string, unknown>).warehouseId === "string" &&
        typeof (l as Record<string, unknown>).quantity === "number"
    )
  );
}

async function main(): Promise<void> {
  const caseCount = parseCaseCount(process.argv.slice(2));
  const selectedCases = CASES.slice(0, caseCount);

  const dialedUrls: string[] = [];
  const externalEndpoints: string[] = [];

  const loopbackFetch: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    dialedUrls.push(parsed.toString());
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      externalEndpoints.push(parsed.toString());
      throw new Error(`BLOCKED non-loopback endpoint: ${parsed.toString()}`);
    }
    return fetch(input, init);
  };

  let peakRssBytes = process.memoryUsage().rss;
  let minSystemFreeBytes = os.freemem();
  const sampleMem = (): void => {
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
    minSystemFreeBytes = Math.min(minSystemFreeBytes, os.freemem());
  };

  const provider = new ChatCompletionsCompatibleProvider({
    id: "local-ollama-v1",
    model: MODEL_NAME,
    baseUrl: BASE_URL,
    apiKey: "local-only",
    fetch: loopbackFetch,
    timeoutMs: 120_000,
    defaultMaxOutputTokens: 256,
  });

  const allocateTool = tool({
    name: "allocate_order",
    description: "Allocate an integer order quantity against warehouse stock and UTC-minute cutoff schedules.",
    inputSchema: {
      type: "object",
      required: ["orderId", "quantity", "orderMinuteUtc"],
      additionalProperties: false,
      properties: {
        orderId: { type: "string" },
        quantity: { type: "integer" },
        orderMinuteUtc: { type: "integer" },
      },
    },
    execute: (input: JsonObject) => {
      const orderId = String(input.orderId);
      const quantity = Number(input.quantity);
      const orderMinuteUtc = Number(input.orderMinuteUtc);
      const res = allocateOrder({ orderId, quantity, orderMinuteUtc }, PROBE_WAREHOUSES);
      return {
        orderId: res.orderId,
        allocated: res.allocated,
        shortage: res.shortage,
        status: res.status,
        reason: res.reason,
        lines: res.lines.map((l) => ({ warehouseId: l.warehouseId, quantity: l.quantity })),
      };
    },
  });

  const allocatorAgent = agent({
    id: "cutoff-allocator",
    name: "Cutoff Allocator",
    model: "local-ollama-v1",
    instructions:
      "You are an order allocation dispatcher. For every user request, immediately call the allocate_order tool with the exact orderId, quantity, and orderMinuteUtc from the request.",
    tools: [allocateTool],
  });

  const app = createOmega({
    providers: [provider],
    agents: [allocatorAgent],
    defaultAgent: "cutoff-allocator",
    maxTurns: 3,
  });

  const totalStart = performance.now();
  const results = [];
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let passedCount = 0;

  for (const c of selectedCases) {
    sampleMem();
    const t0 = performance.now();
    const out = await app.run(
      `Call allocate_order for orderId "${c.orderId}", quantity ${c.quantity}, orderMinuteUtc ${c.orderMinuteUtc}.`
    );
    const elapsedMs = Math.round(performance.now() - t0);
    sampleMem();

    const toolRes = out.toolResults.find((tr) => tr.name === "allocate_order");
    const rawOutput = toolRes?.content;
    const schemaValid = Boolean(toolRes?.ok) && isValidAllocationSchema(rawOutput);
    const matched =
      schemaValid &&
      rawOutput.orderId === c.orderId &&
      rawOutput.allocated === c.expectedAllocated &&
      rawOutput.shortage === c.expectedShortage &&
      rawOutput.status === c.expectedStatus &&
      rawOutput.reason === c.expectedReason;

    if (matched) passedCount += 1;

    const inTok = out.usage?.inputTokens ?? 0;
    const outTok = out.usage?.outputTokens ?? 0;
    totalInputTokens += inTok;
    totalOutputTokens += outTok;

    results.push({
      label: c.label,
      orderId: c.orderId,
      orderMinuteUtc: c.orderMinuteUtc,
      toolCalled: Boolean(toolRes),
      toolOk: Boolean(toolRes?.ok),
      schemaValid,
      matched,
      output: rawOutput ?? null,
      elapsedMs,
      inputTokens: inTok,
      outputTokens: outTok,
    });
  }

  const totalElapsedMs = Math.round(performance.now() - totalStart);
  const report = {
    probe: "omega-local-tool-calling",
    provider: {
      id: provider.id,
      class: "ChatCompletionsCompatibleProvider",
      baseUrl: BASE_URL,
      model: MODEL_NAME,
    },
    casesRequested: caseCount,
    casesPassed: passedCount,
    allPassed: passedCount === caseCount && externalEndpoints.length === 0,
    totalElapsedMs,
    peakProcessRssMB: Number((peakRssBytes / (1024 * 1024)).toFixed(2)),
    minSystemFreeRamGB: Number((minSystemFreeBytes / (1024 * 1024 * 1024)).toFixed(2)),
    tokens: {
      input: totalInputTokens,
      output: totalOutputTokens,
      total: totalInputTokens + totalOutputTokens,
    },
    dialedUrls: Array.from(new Set(dialedUrls)),
    externalEndpoints,
    cases: results,
  };

  console.log(JSON.stringify(report, null, 2));
  if (!report.allPassed) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
