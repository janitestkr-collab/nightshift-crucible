import {
  makeEventDecision,
  type AllocationLine,
  type CancelEvent,
  type CancellationRecord,
  type EventDecision,
  type OrderRecord,
  type RestockEvent,
  type WarehouseState,
} from "./types.js";
import { compareWarehouseIdAsc } from "./allocation.js";

export interface CancellationContext {
  readonly warehouses: Map<string, WarehouseState>;
  readonly orders: Map<string, OrderRecord>;
  readonly cancellations: CancellationRecord[];
}

export function getRemainingActiveOrderQuantity(order: OrderRecord): number {
  return order.allocatedQuantity - order.canceledQuantity;
}

function mapToSortedLines(totals: ReadonlyMap<string, number>): AllocationLine[] {
  const result: AllocationLine[] = [];
  for (const warehouseId of Array.from(totals.keys()).sort(compareWarehouseIdAsc)) {
    const qty = totals.get(warehouseId) ?? 0;
    if (qty > 0) result.push({ warehouseId, quantity: qty });
  }
  return result;
}

function computeCancelLines(
  order: OrderRecord,
  cancelQty: number,
  overrides?: readonly AllocationLine[]
): { readonly ok: boolean; readonly lines: AllocationLine[]; readonly remainingLines: AllocationLine[] } {
  const activeByWh = new Map<string, number>();
  for (const line of order.activeLines) {
    activeByWh.set(line.warehouseId, (activeByWh.get(line.warehouseId) ?? 0) + line.quantity);
  }

  if (overrides !== undefined) {
    for (const ov of overrides) {
      if (ov.quantity > (activeByWh.get(ov.warehouseId) ?? 0)) {
        return { ok: false, lines: [], remainingLines: [] };
      }
    }
    const canceledLines: AllocationLine[] = [];
    for (const ov of overrides) {
      activeByWh.set(ov.warehouseId, (activeByWh.get(ov.warehouseId) ?? 0) - ov.quantity);
      canceledLines.push({ warehouseId: ov.warehouseId, quantity: ov.quantity });
    }
    return {
      ok: true,
      lines: canceledLines.sort((a, b) => compareWarehouseIdAsc(a.warehouseId, b.warehouseId)),
      remainingLines: mapToSortedLines(activeByWh),
    };
  }

  let remainingToCancel = cancelQty;
  const canceledLines: AllocationLine[] = [];
  const nextLines: AllocationLine[] = [];

  for (const line of [...order.activeLines].reverse()) {
    if (remainingToCancel === 0) {
      nextLines.push({ warehouseId: line.warehouseId, quantity: line.quantity });
      continue;
    }
    const take = Math.min(line.quantity, remainingToCancel);
    const keep = line.quantity - take;
    if (take > 0) {
      canceledLines.push({ warehouseId: line.warehouseId, quantity: take });
      remainingToCancel -= take;
    }
    if (keep > 0) nextLines.push({ warehouseId: line.warehouseId, quantity: keep });
  }

  if (remainingToCancel > 0) return { ok: false, lines: [], remainingLines: [] };
  canceledLines.reverse();
  nextLines.reverse();
  return { ok: true, lines: canceledLines, remainingLines: nextLines };
}

export function cancelOrder(ctx: CancellationContext, event: CancelEvent): EventDecision {
  const order = ctx.orders.get(event.orderId);
  if (order === undefined) {
    return makeEventDecision(event, { orderId: event.orderId, status: "REJECTED", reason: "ORDER_NOT_FOUND", requestedQuantity: event.quantity });
  }

  if (event.quantity > getRemainingActiveOrderQuantity(order)) {
    return makeEventDecision(event, { orderId: event.orderId, status: "REJECTED", reason: "EXCEEDS_ALLOCATED_QTY", requestedQuantity: event.quantity });
  }

  const unwind = computeCancelLines(order, event.quantity, event.warehouseOverrides);
  if (!unwind.ok) {
    return makeEventDecision(event, { orderId: event.orderId, status: "REJECTED", reason: "EXCEEDS_ALLOCATED_QTY", requestedQuantity: event.quantity });
  }

  for (const line of unwind.lines) {
    if (!ctx.warehouses.has(line.warehouseId)) {
      return makeEventDecision(event, { orderId: event.orderId, status: "REJECTED", reason: "WAREHOUSE_NOT_FOUND", requestedQuantity: event.quantity });
    }
  }

  let damagedRemaining = event.damagedQuantity ?? 0;
  const restockImmediately = event.restockImmediately ?? true;
  let totalRestocked = 0;
  let totalQuarantined = 0;
  let totalPending = 0;

  for (const line of unwind.lines) {
    const wh = ctx.warehouses.get(line.warehouseId);
    if (wh === undefined) continue;
    const lineDamaged = Math.min(line.quantity, damagedRemaining);
    const lineGood = line.quantity - lineDamaged;
    damagedRemaining -= lineDamaged;

    if (lineDamaged > 0) {
      wh.netShipped -= lineDamaged;
      wh.quarantined += lineDamaged;
      totalQuarantined += lineDamaged;
    }
    if (lineGood > 0) {
      if (restockImmediately) {
        wh.netShipped -= lineGood;
        wh.available += lineGood;
        totalRestocked += lineGood;
      } else {
        order.pendingRestockByWarehouse[line.warehouseId] = (order.pendingRestockByWarehouse[line.warehouseId] ?? 0) + lineGood;
        totalPending += lineGood;
      }
    }
  }

  order.canceledQuantity += event.quantity;
  order.restockedQuantity += totalRestocked;
  order.quarantinedQuantity += totalQuarantined;
  order.activeLines = unwind.remainingLines;
  order.lastUpdatedMinuteUtc = event.eventMinuteUtc;
  order.status = order.canceledQuantity === order.allocatedQuantity ? "CANCELED" : "PARTIALLY_CANCELED";

  ctx.cancellations.push({
    eventId: event.eventId,
    orderId: order.orderId,
    canceledQuantity: event.quantity,
    restockedQuantity: totalRestocked,
    quarantinedQuantity: totalQuarantined,
    pendingRestockQuantity: totalPending,
    lines: unwind.lines,
    minuteUtc: event.eventMinuteUtc,
  });

  return makeEventDecision(event, {
    orderId: order.orderId,
    status: "CANCELED",
    reason: "OK",
    requestedQuantity: event.quantity,
    appliedQuantity: event.quantity,
    lines: unwind.lines,
    affectedIds: [order.orderId],
  });
}

export function restockOrder(ctx: CancellationContext, event: RestockEvent): EventDecision {
  const order = ctx.orders.get(event.orderId);
  if (order === undefined) {
    return makeEventDecision(event, { orderId: event.orderId, status: "REJECTED", reason: "ORDER_NOT_FOUND", requestedQuantity: event.quantity });
  }
  const wh = ctx.warehouses.get(event.warehouseId);
  if (wh === undefined) {
    return makeEventDecision(event, { orderId: event.orderId, status: "REJECTED", reason: "WAREHOUSE_NOT_FOUND", requestedQuantity: event.quantity });
  }

  if (event.fromQuarantine ?? false) {
    if (event.quantity > order.quarantinedQuantity || event.quantity > wh.quarantined) {
      return makeEventDecision(event, { orderId: order.orderId, status: "REJECTED", reason: "EXCEEDS_CANCELED_QTY", requestedQuantity: event.quantity });
    }
    wh.quarantined -= event.quantity;
    wh.available += event.quantity;
    order.quarantinedQuantity -= event.quantity;
  } else {
    const pendingForWh = order.pendingRestockByWarehouse[event.warehouseId] ?? 0;
    if (event.quantity > pendingForWh || event.quantity > wh.netShipped) {
      return makeEventDecision(event, { orderId: order.orderId, status: "REJECTED", reason: "EXCEEDS_CANCELED_QTY", requestedQuantity: event.quantity });
    }
    order.pendingRestockByWarehouse[event.warehouseId] = pendingForWh - event.quantity;
    wh.netShipped -= event.quantity;
    wh.available += event.quantity;
  }

  order.restockedQuantity += event.quantity;
  order.lastUpdatedMinuteUtc = event.eventMinuteUtc;

  return makeEventDecision(event, {
    orderId: order.orderId,
    status: "RESTOCKED",
    reason: "OK",
    requestedQuantity: event.quantity,
    appliedQuantity: event.quantity,
    lines: [{ warehouseId: event.warehouseId, quantity: event.quantity }],
    affectedIds: [order.orderId, event.warehouseId],
  });
}
