import {
  makeEventDecision,
  type AllocationLine,
  type ConfirmReservationEvent,
  type EventDecision,
  type ExpireReservationsEvent,
  type HolidayWindow,
  type OrderRecord,
  type ReleaseReservationEvent,
  type ReservationRecord,
  type ReserveEvent,
  type WarehouseState,
} from "./types.js";
import { compareWarehouseIdAsc, mergeAllocationLines, planOrderAllocation } from "./allocation.js";
import { evaluateWarehouseSchedule } from "./schedule.js";

export interface ReservationContext {
  readonly warehouses: Map<string, WarehouseState>;
  readonly holidays: readonly HolidayWindow[];
  readonly orders: Map<string, OrderRecord>;
  readonly reservations: Map<string, ReservationRecord>;
}

export function isReservationExpiredAt(reservation: ReservationRecord, minuteUtc: number): boolean {
  return minuteUtc >= reservation.expiresAtMinuteUtc;
}

export function createReservation(ctx: ReservationContext, event: ReserveEvent): EventDecision {
  if (ctx.reservations.has(event.reservationId)) {
    return makeEventDecision(event, {
      orderId: event.orderId,
      reservationId: event.reservationId,
      status: "REJECTED",
      reason: "RESERVATION_ALREADY_CLOSED",
      requestedQuantity: event.quantity,
    });
  }

  const plan = planOrderAllocation(
    Array.from(ctx.warehouses.values()),
    ctx.holidays,
    event.eventMinuteUtc,
    event.quantity,
    event.policy
  );
  if (plan.allocatedQuantity === 0) {
    return makeEventDecision(event, {
      orderId: event.orderId,
      reservationId: event.reservationId,
      status: "REJECTED",
      reason: plan.reason,
      requestedQuantity: event.quantity,
    });
  }

  for (const line of plan.lines) {
    const wh = ctx.warehouses.get(line.warehouseId);
    if (wh !== undefined) {
      wh.available -= line.quantity;
      wh.reserved += line.quantity;
    }
  }

  const lines = plan.lines.map((line) => ({ warehouseId: line.warehouseId, quantity: line.quantity }));
  const record: ReservationRecord = {
    reservationId: event.reservationId,
    orderId: event.orderId,
    initialQuantity: plan.allocatedQuantity,
    remainingQuantity: plan.allocatedQuantity,
    lines,
    createdMinuteUtc: event.eventMinuteUtc,
    expiresAtMinuteUtc: event.eventMinuteUtc + event.ttlMinutes,
    status: "ACTIVE",
  };
  ctx.reservations.set(record.reservationId, record);

  return makeEventDecision(event, {
    orderId: event.orderId,
    reservationId: event.reservationId,
    status: plan.shortageQuantity === 0 ? "RESERVED" : "PARTIAL",
    reason: plan.reason,
    requestedQuantity: event.quantity,
    appliedQuantity: plan.allocatedQuantity,
    shortageQuantity: plan.shortageQuantity,
    lines: lines.map((line) => ({ ...line })),
    affectedIds: [record.reservationId],
  });
}

export function confirmReservation(ctx: ReservationContext, event: ConfirmReservationEvent): EventDecision {
  const reservation = ctx.reservations.get(event.reservationId);
  if (reservation === undefined) {
    return makeEventDecision(event, { reservationId: event.reservationId, status: "REJECTED", reason: "RESERVATION_NOT_FOUND" });
  }

  if (reservation.status !== "ACTIVE") {
    return makeEventDecision(event, {
      orderId: reservation.orderId,
      reservationId: reservation.reservationId,
      status: "REJECTED",
      reason: reservation.status === "EXPIRED" ? "RESERVATION_EXPIRED" : "RESERVATION_ALREADY_CLOSED",
      requestedQuantity: reservation.remainingQuantity,
    });
  }

  if (isReservationExpiredAt(reservation, event.eventMinuteUtc)) {
    releaseLinesToAvailable(ctx.warehouses, reservation.lines);
    const expiredQty = reservation.remainingQuantity;
    reservation.remainingQuantity = 0;
    reservation.lines = [];
    reservation.status = "EXPIRED";
    return makeEventDecision(event, {
      orderId: reservation.orderId,
      reservationId: reservation.reservationId,
      status: "REJECTED",
      reason: "RESERVATION_EXPIRED",
      requestedQuantity: expiredQty,
      affectedIds: [reservation.reservationId],
    });
  }

  if (event.enforceCutoff ?? true) {
    for (const line of reservation.lines) {
      const wh = ctx.warehouses.get(line.warehouseId);
      if (wh === undefined) {
        return makeEventDecision(event, {
          orderId: reservation.orderId,
          reservationId: reservation.reservationId,
          status: "REJECTED",
          reason: "WAREHOUSE_NOT_FOUND",
          requestedQuantity: reservation.remainingQuantity,
        });
      }
      const evalRes = evaluateWarehouseSchedule(wh, event.eventMinuteUtc, ctx.holidays, null);
      if (evalRes.status === "PAST_CUTOFF" || evalRes.status === "HOLIDAY_CLOSED" || evalRes.status === "INACTIVE") {
        return makeEventDecision(event, {
          orderId: reservation.orderId,
          reservationId: reservation.reservationId,
          status: "REJECTED",
          reason: evalRes.status === "INACTIVE" ? "WAREHOUSE_INACTIVE" : evalRes.status,
          requestedQuantity: reservation.remainingQuantity,
        });
      }
    }
  }

  const confirmedLines = reservation.lines.map((line) => ({ warehouseId: line.warehouseId, quantity: line.quantity }));
  const confirmedQty = reservation.remainingQuantity;
  for (const line of confirmedLines) {
    const wh = ctx.warehouses.get(line.warehouseId);
    if (wh !== undefined) {
      wh.reserved -= line.quantity;
      wh.netShipped += line.quantity;
    }
  }
  reservation.remainingQuantity = 0;
  reservation.lines = [];
  reservation.status = "CONFIRMED";

  const existingOrder = ctx.orders.get(reservation.orderId);
  if (existingOrder === undefined) {
    ctx.orders.set(reservation.orderId, {
      orderId: reservation.orderId,
      requestedQuantity: confirmedQty,
      allocatedQuantity: confirmedQty,
      canceledQuantity: 0,
      restockedQuantity: 0,
      quarantinedQuantity: 0,
      pendingRestockByWarehouse: {},
      activeLines: confirmedLines,
      createdMinuteUtc: event.eventMinuteUtc,
      lastUpdatedMinuteUtc: event.eventMinuteUtc,
      status: "ALLOCATED",
    });
  } else {
    existingOrder.allocatedQuantity += confirmedQty;
    existingOrder.activeLines = mergeAllocationLines(existingOrder.activeLines, confirmedLines);
    existingOrder.lastUpdatedMinuteUtc = event.eventMinuteUtc;
    if (existingOrder.canceledQuantity === 0) existingOrder.status = "ALLOCATED";
  }

  return makeEventDecision(event, {
    orderId: reservation.orderId,
    reservationId: reservation.reservationId,
    status: "CONFIRMED",
    reason: "OK",
    requestedQuantity: confirmedQty,
    appliedQuantity: confirmedQty,
    lines: confirmedLines,
    affectedIds: [reservation.reservationId, reservation.orderId],
  });
}

export function releaseReservation(ctx: ReservationContext, event: ReleaseReservationEvent): EventDecision {
  const reservation = ctx.reservations.get(event.reservationId);
  if (reservation === undefined) {
    return makeEventDecision(event, {
      reservationId: event.reservationId,
      status: "REJECTED",
      reason: "RESERVATION_NOT_FOUND",
      requestedQuantity: event.quantity ?? 0,
    });
  }
  if (reservation.status !== "ACTIVE") {
    return makeEventDecision(event, {
      orderId: reservation.orderId,
      reservationId: reservation.reservationId,
      status: "REJECTED",
      reason: reservation.status === "EXPIRED" ? "RESERVATION_EXPIRED" : "RESERVATION_ALREADY_CLOSED",
      requestedQuantity: event.quantity ?? 0,
    });
  }

  const releaseQty = event.quantity ?? reservation.remainingQuantity;
  if (releaseQty > reservation.remainingQuantity) {
    return makeEventDecision(event, {
      orderId: reservation.orderId,
      reservationId: reservation.reservationId,
      status: "REJECTED",
      reason: "EXCEEDS_RESERVED_QTY",
      requestedQuantity: releaseQty,
    });
  }

  const releasedLines: AllocationLine[] = [];
  const nextLines: AllocationLine[] = [];
  let remainingToRelease = releaseQty;

  for (const line of [...reservation.lines].reverse()) {
    if (remainingToRelease === 0) {
      nextLines.push({ warehouseId: line.warehouseId, quantity: line.quantity });
      continue;
    }
    const take = Math.min(line.quantity, remainingToRelease);
    const keep = line.quantity - take;
    if (take > 0) {
      releasedLines.push({ warehouseId: line.warehouseId, quantity: take });
      remainingToRelease -= take;
    }
    if (keep > 0) nextLines.push({ warehouseId: line.warehouseId, quantity: keep });
  }

  releaseLinesToAvailable(ctx.warehouses, releasedLines);
  nextLines.reverse();
  releasedLines.reverse();
  reservation.lines = nextLines;
  reservation.remainingQuantity -= releaseQty;
  if (reservation.remainingQuantity === 0) reservation.status = "RELEASED";

  return makeEventDecision(event, {
    orderId: reservation.orderId,
    reservationId: reservation.reservationId,
    status: "RELEASED",
    reason: "OK",
    requestedQuantity: releaseQty,
    appliedQuantity: releaseQty,
    lines: releasedLines,
    affectedIds: [reservation.reservationId],
  });
}

export function expireReservations(ctx: ReservationContext, event: ExpireReservationsEvent): EventDecision {
  const candidates = Array.from(ctx.reservations.values())
    .filter((res) => res.status === "ACTIVE" && isReservationExpiredAt(res, event.eventMinuteUtc))
    .sort((a, b) =>
      a.expiresAtMinuteUtc !== b.expiresAtMinuteUtc
        ? a.expiresAtMinuteUtc - b.expiresAtMinuteUtc
        : compareWarehouseIdAsc(a.reservationId, b.reservationId)
    );

  if (candidates.length === 0) {
    return makeEventDecision(event, { status: "EXPIRED", reason: "NO_EXPIRED_RESERVATIONS" });
  }

  let totalReleased = 0;
  const affectedIds: string[] = [];
  const releasedTotals = new Map<string, number>();

  for (const res of candidates) {
    releaseLinesToAvailable(ctx.warehouses, res.lines);
    for (const line of res.lines) {
      releasedTotals.set(line.warehouseId, (releasedTotals.get(line.warehouseId) ?? 0) + line.quantity);
    }
    totalReleased += res.remainingQuantity;
    res.remainingQuantity = 0;
    res.lines = [];
    res.status = "EXPIRED";
    affectedIds.push(res.reservationId);
  }

  const aggregatedLines: AllocationLine[] = Array.from(releasedTotals.keys())
    .sort(compareWarehouseIdAsc)
    .map((warehouseId) => ({ warehouseId, quantity: releasedTotals.get(warehouseId) ?? 0 }));

  return makeEventDecision(event, {
    status: "EXPIRED",
    reason: "OK",
    requestedQuantity: totalReleased,
    appliedQuantity: totalReleased,
    lines: aggregatedLines,
    affectedIds,
  });
}

function releaseLinesToAvailable(
  warehouses: ReadonlyMap<string, WarehouseState>,
  lines: readonly AllocationLine[]
): void {
  for (const line of lines) {
    const wh = warehouses.get(line.warehouseId);
    if (wh !== undefined) {
      wh.reserved -= line.quantity;
      wh.available += line.quantity;
    }
  }
}

export function getActiveReservedQuantityForOrder(
  reservations: ReadonlyMap<string, ReservationRecord>,
  orderId: string
): number {
  let total = 0;
  for (const res of reservations.values()) {
    if (res.status === "ACTIVE" && res.orderId === orderId) total += res.remainingQuantity;
  }
  return total;
}
