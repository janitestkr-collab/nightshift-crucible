import { type AllocationLine, type OrderEvent, type WarehouseConfig } from "../../src/domain/types.js";

export interface OracleWarehouse {
  readonly id: string;
  readonly initialStock: number;
  available: number;
  shipped: number;
  readonly cutoffMinuteUtc: number;
}

export interface OracleDecision {
  readonly eventId: string;
  readonly status: "ALLOCATED" | "PARTIAL" | "CANCELED" | "REJECTED";
  readonly appliedQuantity: number;
  readonly shortageQuantity: number;
  readonly duplicate: boolean;
  readonly lines: readonly AllocationLine[];
}

export interface OracleResult {
  readonly decisions: readonly OracleDecision[];
  readonly warehouses: readonly OracleWarehouse[];
}

/**
 * Independent first-principles reference model for small worlds
 * (1-3 warehouses, 0-5 stock, 1-12 orders with cutoffs, cancels, and exact replays).
 * Intentionally shares zero implementation code with src/domain/*.
 */
export function runSmallWorldOracle(
  configs: readonly WarehouseConfig[],
  events: readonly OrderEvent[]
): OracleResult {
  const warehouses: OracleWarehouse[] = [...configs]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((c) => ({
      id: c.id,
      initialStock: c.initialStock,
      available: c.initialStock,
      shipped: 0,
      cutoffMinuteUtc: c.cutoffMinuteUtc,
    }));

  const seenEvents = new Map<string, { payload: string; decision: OracleDecision }>();
  const orderLines = new Map<string, AllocationLine[]>();
  const decisions: OracleDecision[] = [];

  for (const ev of events) {
    const payload = JSON.stringify(ev);
    const prev = seenEvents.get(ev.eventId);
    if (prev !== undefined) {
      if (prev.payload === payload) {
        decisions.push({ ...prev.decision, duplicate: true });
      } else {
        decisions.push({
          eventId: ev.eventId,
          status: "REJECTED",
          appliedQuantity: 0,
          shortageQuantity: "quantity" in ev && typeof ev.quantity === "number" ? ev.quantity : 0,
          duplicate: true,
          lines: [],
        });
      }
      continue;
    }

    if (ev.kind === "ALLOCATE") {
      if (orderLines.has(ev.orderId) || !Number.isInteger(ev.quantity) || ev.quantity <= 0) {
        const d: OracleDecision = {
          eventId: ev.eventId,
          status: "REJECTED",
          appliedQuantity: 0,
          shortageQuantity: ev.quantity,
          duplicate: false,
          lines: [],
        };
        seenEvents.set(ev.eventId, { payload, decision: d });
        decisions.push(d);
        continue;
      }

      const allowPartial = ev.policy?.allowPartial ?? true;
      let rem = ev.quantity;
      const picked: AllocationLine[] = [];
      for (const w of warehouses) {
        if (rem === 0) break;
        if (ev.eventMinuteUtc < w.cutoffMinuteUtc && w.available > 0) {
          const take = w.available < rem ? w.available : rem;
          picked.push({ warehouseId: w.id, quantity: take });
          rem -= take;
        }
      }

      const applied = ev.quantity - rem;
      if (applied === 0 || (rem > 0 && !allowPartial)) {
        const d: OracleDecision = {
          eventId: ev.eventId,
          status: "REJECTED",
          appliedQuantity: 0,
          shortageQuantity: ev.quantity,
          duplicate: false,
          lines: [],
        };
        seenEvents.set(ev.eventId, { payload, decision: d });
        decisions.push(d);
        continue;
      }

      for (const line of picked) {
        const w = warehouses.find((item) => item.id === line.warehouseId)!;
        w.available -= line.quantity;
        w.shipped += line.quantity;
      }
      orderLines.set(ev.orderId, picked.map((l) => ({ ...l })));
      const d: OracleDecision = {
        eventId: ev.eventId,
        status: rem === 0 ? "ALLOCATED" : "PARTIAL",
        appliedQuantity: applied,
        shortageQuantity: rem,
        duplicate: false,
        lines: picked,
      };
      seenEvents.set(ev.eventId, { payload, decision: d });
      decisions.push(d);
      continue;
    }

    if (ev.kind === "CANCEL") {
      const current = orderLines.get(ev.orderId);
      const activeTotal = current ? current.reduce((s, l) => s + l.quantity, 0) : 0;
      if (!current || ev.quantity > activeTotal) {
        const d: OracleDecision = {
          eventId: ev.eventId,
          status: "REJECTED",
          appliedQuantity: 0,
          shortageQuantity: ev.quantity,
          duplicate: false,
          lines: [],
        };
        seenEvents.set(ev.eventId, { payload, decision: d });
        decisions.push(d);
        continue;
      }

      let rem = ev.quantity;
      const unwound: AllocationLine[] = [];
      const kept: AllocationLine[] = [];
      for (let i = current.length - 1; i >= 0; i -= 1) {
        const line = current[i];
        const take = line.quantity < rem ? line.quantity : rem;
        const left = line.quantity - take;
        if (take > 0) {
          unwound.unshift({ warehouseId: line.warehouseId, quantity: take });
          rem -= take;
        }
        if (left > 0) kept.unshift({ warehouseId: line.warehouseId, quantity: left });
      }
      for (const line of unwound) {
        const w = warehouses.find((item) => item.id === line.warehouseId)!;
        w.shipped -= line.quantity;
        w.available += line.quantity;
      }
      orderLines.set(ev.orderId, kept);
      const d: OracleDecision = {
        eventId: ev.eventId,
        status: "CANCELED",
        appliedQuantity: ev.quantity,
        shortageQuantity: 0,
        duplicate: false,
        lines: unwound,
      };
      seenEvents.set(ev.eventId, { payload, decision: d });
      decisions.push(d);
      continue;
    }

    throw new Error(`Small-world oracle does not support event kind: ${ev.kind}`);
  }

  return { decisions, warehouses };
}
