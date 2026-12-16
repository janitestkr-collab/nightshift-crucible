import { test } from "node:test";
import assert from "node:assert/strict";
import { runFulfillmentBatch } from "../src/domain/engine.js";
import { getActiveReservedQuantityForOrder } from "../src/domain/reservation.js";
import { type ReservationRecord, type WarehouseConfig } from "../src/domain/types.js";

const TWO_WH: WarehouseConfig[] = [
  { id: "WH-A", initialStock: 4, cutoffMinuteUtc: 600 },
  { id: "WH-B", initialStock: 4, cutoffMinuteUtc: 600 },
];

test("reservation: reserve holds stock and confirm moves reserved -> netShipped", () => {
  const res = runFulfillmentBatch({ warehouses: TWO_WH }, [
    { eventId: "r1", kind: "RESERVE", reservationId: "RES-1", orderId: "O1", quantity: 5, ttlMinutes: 30, eventMinuteUtc: 500 },
    { eventId: "c1", kind: "CONFIRM_RESERVATION", reservationId: "RES-1", eventMinuteUtc: 520 },
  ]);
  assert.equal(res.decisions[0].status, "RESERVED");
  assert.equal(res.decisions[1].status, "CONFIRMED");
  assert.equal(res.snapshot.warehouses[0].available, 0);
  assert.equal(res.snapshot.warehouses[0].reserved, 0);
  assert.equal(res.snapshot.warehouses[0].netShipped, 4);
  assert.equal(res.snapshot.warehouses[1].netShipped, 1);
  assert.equal(res.snapshot.reconciliation.ok, true);
});

test("reservation: duplicate reservationId is rejected", () => {
  const res = runFulfillmentBatch({ warehouses: TWO_WH }, [
    { eventId: "r1", kind: "RESERVE", reservationId: "RES-1", orderId: "O1", quantity: 2, ttlMinutes: 30, eventMinuteUtc: 500 },
    { eventId: "r2", kind: "RESERVE", reservationId: "RES-1", orderId: "O2", quantity: 2, ttlMinutes: 30, eventMinuteUtc: 505 },
  ]);
  assert.equal(res.decisions[1].status, "REJECTED");
  assert.equal(res.decisions[1].reason, "RESERVATION_ALREADY_CLOSED");
});

test("reservation: confirm at exact expiry auto-expires reservation and releases stock", () => {
  const res = runFulfillmentBatch({ warehouses: TWO_WH }, [
    { eventId: "r1", kind: "RESERVE", reservationId: "RES-1", orderId: "O1", quantity: 3, ttlMinutes: 30, eventMinuteUtc: 500 },
    { eventId: "c1", kind: "CONFIRM_RESERVATION", reservationId: "RES-1", eventMinuteUtc: 530 },
  ]);
  assert.equal(res.decisions[1].status, "REJECTED");
  assert.equal(res.decisions[1].reason, "RESERVATION_EXPIRED");
  assert.equal(res.snapshot.warehouses[0].available, 4);
  assert.equal(res.snapshot.warehouses[0].reserved, 0);
  assert.equal(res.snapshot.reservations[0].status, "EXPIRED");
  assert.equal(res.snapshot.reconciliation.ok, true);
});

test("reservation: confirm past cutoff is rejected when enforceCutoff=true and allowed when false", () => {
  const res = runFulfillmentBatch({ warehouses: TWO_WH }, [
    { eventId: "r1", kind: "RESERVE", reservationId: "RES-1", orderId: "O1", quantity: 2, ttlMinutes: 100, eventMinuteUtc: 550 },
    { eventId: "c1", kind: "CONFIRM_RESERVATION", reservationId: "RES-1", eventMinuteUtc: 600, enforceCutoff: true },
    { eventId: "c2", kind: "CONFIRM_RESERVATION", reservationId: "RES-1", eventMinuteUtc: 605, enforceCutoff: false },
  ]);
  assert.equal(res.decisions[1].status, "REJECTED");
  assert.equal(res.decisions[1].reason, "PAST_CUTOFF");
  assert.equal(res.decisions[2].status, "CONFIRMED");
  assert.equal(res.snapshot.reconciliation.ok, true);
});

test("reservation: confirming unknown or already-closed reservation is rejected", () => {
  const res = runFulfillmentBatch({ warehouses: TWO_WH }, [
    { eventId: "c0", kind: "CONFIRM_RESERVATION", reservationId: "NOPE", eventMinuteUtc: 500 },
    { eventId: "r1", kind: "RESERVE", reservationId: "RES-1", orderId: "O1", quantity: 2, ttlMinutes: 30, eventMinuteUtc: 500 },
    { eventId: "c1", kind: "CONFIRM_RESERVATION", reservationId: "RES-1", eventMinuteUtc: 510 },
    { eventId: "c2", kind: "CONFIRM_RESERVATION", reservationId: "RES-1", eventMinuteUtc: 511 },
  ]);
  assert.equal(res.decisions[0].reason, "RESERVATION_NOT_FOUND");
  assert.equal(res.decisions[3].reason, "RESERVATION_ALREADY_CLOSED");
});

test("reservation: partial release unwinds from trailing warehouse and keeps reservation ACTIVE", () => {
  const res = runFulfillmentBatch({ warehouses: TWO_WH }, [
    { eventId: "r1", kind: "RESERVE", reservationId: "RES-1", orderId: "O1", quantity: 6, ttlMinutes: 30, eventMinuteUtc: 500 },
    { eventId: "rel1", kind: "RELEASE_RESERVATION", reservationId: "RES-1", quantity: 3, eventMinuteUtc: 510 },
  ]);
  assert.equal(res.decisions[1].status, "RELEASED");
  assert.deepEqual(res.decisions[1].lines, [
    { warehouseId: "WH-A", quantity: 1 },
    { warehouseId: "WH-B", quantity: 2 },
  ]);
  assert.equal(res.snapshot.reservations[0].status, "ACTIVE");
  assert.equal(res.snapshot.reservations[0].remainingQuantity, 3);
  assert.equal(res.snapshot.reconciliation.ok, true);
});

test("reservation: full release closes reservation and release > reserved is rejected", () => {
  const res = runFulfillmentBatch({ warehouses: TWO_WH }, [
    { eventId: "r1", kind: "RESERVE", reservationId: "RES-1", orderId: "O1", quantity: 3, ttlMinutes: 30, eventMinuteUtc: 500 },
    { eventId: "rel-bad", kind: "RELEASE_RESERVATION", reservationId: "RES-1", quantity: 4, eventMinuteUtc: 505 },
    { eventId: "rel-all", kind: "RELEASE_RESERVATION", reservationId: "RES-1", eventMinuteUtc: 506 },
  ]);
  assert.equal(res.decisions[1].reason, "EXCEEDS_RESERVED_QTY");
  assert.equal(res.decisions[2].status, "RELEASED");
  assert.equal(res.snapshot.reservations[0].status, "RELEASED");
  assert.equal(res.snapshot.warehouses[0].available, 4);
});

test("reservation: EXPIRE_RESERVATIONS sweeps only due reservations deterministically", () => {
  const res = runFulfillmentBatch({ warehouses: TWO_WH }, [
    { eventId: "r1", kind: "RESERVE", reservationId: "RES-B", orderId: "O1", quantity: 2, ttlMinutes: 10, eventMinuteUtc: 500 },
    { eventId: "r2", kind: "RESERVE", reservationId: "RES-A", orderId: "O2", quantity: 2, ttlMinutes: 10, eventMinuteUtc: 500 },
    { eventId: "r3", kind: "RESERVE", reservationId: "RES-LATE", orderId: "O3", quantity: 2, ttlMinutes: 50, eventMinuteUtc: 500 },
    { eventId: "exp1", kind: "EXPIRE_RESERVATIONS", eventMinuteUtc: 510 },
    { eventId: "exp2", kind: "EXPIRE_RESERVATIONS", eventMinuteUtc: 515 },
  ]);
  assert.equal(res.decisions[3].reason, "OK");
  assert.deepEqual(res.decisions[3].affectedIds, ["RES-A", "RES-B"]);
  assert.equal(res.decisions[3].appliedQuantity, 4);
  assert.equal(res.decisions[4].reason, "NO_EXPIRED_RESERVATIONS");
  assert.equal(res.snapshot.reconciliation.ok, true);
});

test("reservation: autoExpireBeforeAllocation frees expired holds before new ALLOCATE", () => {
  const res = runFulfillmentBatch({ warehouses: [{ id: "WH-A", initialStock: 3, cutoffMinuteUtc: 600 }], autoExpireBeforeAllocation: true }, [
    { eventId: "r1", kind: "RESERVE", reservationId: "RES-1", orderId: "O1", quantity: 3, ttlMinutes: 10, eventMinuteUtc: 500 },
    { eventId: "a1", kind: "ALLOCATE", orderId: "O2", quantity: 3, eventMinuteUtc: 510 },
  ]);
  assert.equal(res.decisions[1].status, "ALLOCATED");
  assert.equal(res.snapshot.reservations[0].status, "EXPIRED");
  assert.equal(res.snapshot.reconciliation.ok, true);
});

test("reservation: getActiveReservedQuantityForOrder sums only ACTIVE holds for target order", () => {
  const map = new Map<string, ReservationRecord>([
    ["R1", { reservationId: "R1", orderId: "O1", initialQuantity: 3, remainingQuantity: 2, lines: [], createdMinuteUtc: 0, expiresAtMinuteUtc: 10, status: "ACTIVE" }],
    ["R2", { reservationId: "R2", orderId: "O1", initialQuantity: 4, remainingQuantity: 0, lines: [], createdMinuteUtc: 0, expiresAtMinuteUtc: 10, status: "CONFIRMED" }],
    ["R3", { reservationId: "R3", orderId: "O2", initialQuantity: 5, remainingQuantity: 5, lines: [], createdMinuteUtc: 0, expiresAtMinuteUtc: 10, status: "ACTIVE" }],
  ]);
  assert.equal(getActiveReservedQuantityForOrder(map, "O1"), 2);
});

test("cancellation: full cancel with immediate restock restores initial stock", () => {
  const res = runFulfillmentBatch({ warehouses: TWO_WH }, [
    { eventId: "a1", kind: "ALLOCATE", orderId: "O1", quantity: 5, eventMinuteUtc: 500 },
    { eventId: "c1", kind: "CANCEL", orderId: "O1", quantity: 5, eventMinuteUtc: 510 },
  ]);
  assert.equal(res.decisions[1].status, "CANCELED");
  assert.equal(res.snapshot.orders[0].status, "CANCELED");
  assert.equal(res.snapshot.warehouses[0].available, 4);
  assert.equal(res.snapshot.warehouses[1].available, 4);
  assert.equal(res.snapshot.reconciliation.ok, true);
});

test("cancellation: partial cancel unwinds in reverse warehouse order", () => {
  const res = runFulfillmentBatch({ warehouses: TWO_WH }, [
    { eventId: "a1", kind: "ALLOCATE", orderId: "O1", quantity: 6, eventMinuteUtc: 500 },
    { eventId: "c1", kind: "CANCEL", orderId: "O1", quantity: 3, eventMinuteUtc: 510 },
  ]);
  assert.equal(res.decisions[1].status, "CANCELED");
  assert.deepEqual(res.decisions[1].lines, [
    { warehouseId: "WH-A", quantity: 1 },
    { warehouseId: "WH-B", quantity: 2 },
  ]);
  assert.equal(res.snapshot.orders[0].status, "PARTIALLY_CANCELED");
  assert.deepEqual(res.snapshot.orders[0].activeLines, [{ warehouseId: "WH-A", quantity: 3 }]);
  assert.equal(res.snapshot.reconciliation.ok, true);
});

test("cancellation: duplicate cancel event replay is applied only once", () => {
  const res = runFulfillmentBatch({ warehouses: TWO_WH }, [
    { eventId: "a1", kind: "ALLOCATE", orderId: "O1", quantity: 5, eventMinuteUtc: 500 },
    { eventId: "c1", kind: "CANCEL", orderId: "O1", quantity: 2, eventMinuteUtc: 510 },
    { eventId: "c1", kind: "CANCEL", orderId: "O1", quantity: 2, eventMinuteUtc: 510 },
  ]);
  assert.equal(res.decisions[1].duplicate, false);
  assert.equal(res.decisions[2].duplicate, true);
  assert.equal(res.snapshot.orders[0].canceledQuantity, 2);
  assert.equal(res.snapshot.cancellations.length, 1);
  assert.equal(res.snapshot.reconciliation.ok, true);
});

test("cancellation: warehouseOverrides unwinds explicit warehouse quantities and rejects invalid override", () => {
  const res = runFulfillmentBatch({ warehouses: TWO_WH }, [
    { eventId: "a1", kind: "ALLOCATE", orderId: "O1", quantity: 6, eventMinuteUtc: 500 },
    { eventId: "c-bad", kind: "CANCEL", orderId: "O1", quantity: 3, warehouseOverrides: [{ warehouseId: "WH-B", quantity: 3 }], eventMinuteUtc: 505 },
    { eventId: "c-ok", kind: "CANCEL", orderId: "O1", quantity: 2, warehouseOverrides: [{ warehouseId: "WH-A", quantity: 2 }], eventMinuteUtc: 506 },
  ]);
  assert.equal(res.decisions[1].status, "REJECTED");
  assert.equal(res.decisions[1].reason, "EXCEEDS_ALLOCATED_QTY");
  assert.equal(res.decisions[2].status, "CANCELED");
  assert.deepEqual(res.snapshot.orders[0].activeLines, [
    { warehouseId: "WH-A", quantity: 2 },
    { warehouseId: "WH-B", quantity: 2 },
  ]);
  assert.equal(res.snapshot.reconciliation.ok, true);
});

test("cancellation: damagedQuantity moves stock to quarantined and standalone RESTOCK recovers it", () => {
  const res = runFulfillmentBatch({ warehouses: TWO_WH }, [
    { eventId: "a1", kind: "ALLOCATE", orderId: "O1", quantity: 4, eventMinuteUtc: 500 },
    { eventId: "c1", kind: "CANCEL", orderId: "O1", quantity: 3, damagedQuantity: 2, eventMinuteUtc: 510 },
    { eventId: "rs1", kind: "RESTOCK", orderId: "O1", warehouseId: "WH-A", quantity: 1, fromQuarantine: true, eventMinuteUtc: 520 },
  ]);
  assert.equal(res.snapshot.warehouses[0].quarantined, 1);
  assert.equal(res.snapshot.warehouses[0].available, 2);
  assert.equal(res.snapshot.warehouses[0].netShipped, 1);
  assert.equal(res.snapshot.reconciliation.ok, true);
});

test("cancellation: deferred restock (restockImmediately=false) followed by RESTOCK event", () => {
  const res = runFulfillmentBatch({ warehouses: TWO_WH }, [
    { eventId: "a1", kind: "ALLOCATE", orderId: "O1", quantity: 4, eventMinuteUtc: 500 },
    { eventId: "c1", kind: "CANCEL", orderId: "O1", quantity: 2, restockImmediately: false, eventMinuteUtc: 510 },
    { eventId: "rs1", kind: "RESTOCK", orderId: "O1", warehouseId: "WH-A", quantity: 2, eventMinuteUtc: 520 },
  ]);
  assert.equal(res.decisions[2].status, "RESTOCKED");
  assert.equal(res.snapshot.warehouses[0].available, 2);
  assert.equal(res.snapshot.warehouses[0].netShipped, 2);
  assert.equal(res.snapshot.reconciliation.ok, true);
});

test("cancellation: unknown order and over-cancellation are rejected", () => {
  const res = runFulfillmentBatch({ warehouses: TWO_WH }, [
    { eventId: "c0", kind: "CANCEL", orderId: "UNKNOWN", quantity: 1, eventMinuteUtc: 500 },
    { eventId: "a1", kind: "ALLOCATE", orderId: "O1", quantity: 2, eventMinuteUtc: 501 },
    { eventId: "c1", kind: "CANCEL", orderId: "O1", quantity: 3, eventMinuteUtc: 502 },
  ]);
  assert.equal(res.decisions[0].reason, "ORDER_NOT_FOUND");
  assert.equal(res.decisions[2].reason, "EXCEEDS_ALLOCATED_QTY");
});

test("cancellation: RESTOCK rejects unknown order, unknown warehouse, and excess restock", () => {
  const res = runFulfillmentBatch({ warehouses: TWO_WH }, [
    { eventId: "a1", kind: "ALLOCATE", orderId: "O1", quantity: 3, eventMinuteUtc: 500 },
    { eventId: "rs-no-ord", kind: "RESTOCK", orderId: "NOPE", warehouseId: "WH-A", quantity: 1, eventMinuteUtc: 501 },
    { eventId: "rs-no-wh", kind: "RESTOCK", orderId: "O1", warehouseId: "WH-Z", quantity: 1, eventMinuteUtc: 502 },
    { eventId: "rs-excess", kind: "RESTOCK", orderId: "O1", warehouseId: "WH-A", quantity: 1, eventMinuteUtc: 503 },
  ]);
  assert.equal(res.decisions[1].reason, "ORDER_NOT_FOUND");
  assert.equal(res.decisions[2].reason, "WAREHOUSE_NOT_FOUND");
  assert.equal(res.decisions[3].reason, "EXCEEDS_CANCELED_QTY");
});
