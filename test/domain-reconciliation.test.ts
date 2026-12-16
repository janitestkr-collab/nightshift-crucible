import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildWarehouseBalance,
  isWarehouseBalanced,
  reconcileLedger,
} from "../src/domain/reconciliation.js";
import { initializeWarehouseState } from "../src/domain/engine.js";
import { type OrderRecord, type ReservationRecord } from "../src/domain/types.js";

test("reconciliation: balanced warehouse passes conservation and non-negativity", () => {
  const wh = initializeWarehouseState({ id: "WH-A", initialStock: 10, cutoffMinuteUtc: 600 });
  wh.available = 4;
  wh.reserved = 2;
  wh.netShipped = 3;
  wh.quarantined = 1;
  const bal = buildWarehouseBalance(wh);
  assert.equal(bal.delta, 0);
  assert.equal(isWarehouseBalanced(bal), true);
wh.quarantined = 0;
wh.available = 5;
assert.equal(isWarehouseBalanced(buildWarehouseBalance(wh)), true);
wh.quarantined = -1;
wh.available = 6;
assert.equal(isWarehouseBalanced(buildWarehouseBalance(wh)), false);
});

test("reconciliation: detects conservation mismatch delta", () => {
  const wh = initializeWarehouseState({ id: "WH-A", initialStock: 10, cutoffMinuteUtc: 600 });
  wh.available = 5;
  wh.netShipped = 4;
  const report = reconcileLedger([wh], [], []);
  assert.equal(report.ok, false);
  assert.ok(report.issues.some((i) => i.code === "CONSERVATION_MISMATCH"));
});

test("reconciliation: detects negative warehouse buckets", () => {
  const wh = initializeWarehouseState({ id: "WH-A", initialStock: 5, cutoffMinuteUtc: 600 });
  wh.available = -1;
  wh.netShipped = 6;
  const report = reconcileLedger([wh], [], []);
  assert.equal(report.ok, false);
  assert.ok(report.issues.some((i) => i.code === "NEGATIVE_AVAILABLE"));
});

test("reconciliation: detects active reservation line sum mismatch", () => {
  const wh = initializeWarehouseState({ id: "WH-A", initialStock: 5, cutoffMinuteUtc: 600 });
  wh.available = 2;
  wh.reserved = 3;
  const res: ReservationRecord = {
    reservationId: "R1",
    orderId: "O1",
    initialQuantity: 3,
    remainingQuantity: 3,
    lines: [{ warehouseId: "WH-A", quantity: 2 }],
    createdMinuteUtc: 100,
    expiresAtMinuteUtc: 200,
    status: "ACTIVE",
  };
  const report = reconcileLedger([wh], [], [res]);
  assert.equal(report.ok, false);
  assert.ok(report.issues.some((i) => i.code === "RESERVATION_LINE_SUM_MISMATCH"));
  assert.ok(report.issues.some((i) => i.code === "RESERVED_LEDGER_DRIFT"));
});

test("reconciliation: detects closed reservation with non-zero remainingQuantity", () => {
  const wh = initializeWarehouseState({ id: "WH-A", initialStock: 5, cutoffMinuteUtc: 600 });
  const res: ReservationRecord = {
    reservationId: "R1",
    orderId: "O1",
    initialQuantity: 2,
    remainingQuantity: 1,
    lines: [],
    createdMinuteUtc: 100,
    expiresAtMinuteUtc: 200,
    status: "RELEASED",
  };
  const report = reconcileLedger([wh], [], [res]);
  assert.equal(report.ok, false);
  assert.ok(report.issues.some((i) => i.code === "CLOSED_RESERVATION_NONZERO"));
});

test("reconciliation: detects order active line mismatch and shipped drift", () => {
  const wh = initializeWarehouseState({ id: "WH-A", initialStock: 5, cutoffMinuteUtc: 600 });
  wh.available = 2;
  wh.netShipped = 3;
  const order: OrderRecord = {
    orderId: "O1",
    requestedQuantity: 3,
    allocatedQuantity: 3,
    canceledQuantity: 0,
    restockedQuantity: 0,
    quarantinedQuantity: 0,
    pendingRestockByWarehouse: {},
    activeLines: [{ warehouseId: "WH-A", quantity: 2 }],
    createdMinuteUtc: 100,
    lastUpdatedMinuteUtc: 100,
    status: "ALLOCATED",
  };
  const report = reconcileLedger([wh], [order], []);
  assert.equal(report.ok, false);
  assert.ok(report.issues.some((i) => i.code === "ORDER_ACTIVE_MISMATCH"));
  assert.ok(report.issues.some((i) => i.code === "SHIPPED_LEDGER_DRIFT"));
});

test("reconciliation: detects order cancel accounting mismatch", () => {
  const wh = initializeWarehouseState({ id: "WH-A", initialStock: 5, cutoffMinuteUtc: 600 });
  wh.available = 3;
  wh.netShipped = 2;
  const order: OrderRecord = {
    orderId: "O1",
    requestedQuantity: 4,
    allocatedQuantity: 4,
    canceledQuantity: 2,
    restockedQuantity: 1,
    quarantinedQuantity: 0,
    pendingRestockByWarehouse: {},
    activeLines: [{ warehouseId: "WH-A", quantity: 2 }],
    createdMinuteUtc: 100,
    lastUpdatedMinuteUtc: 100,
    status: "PARTIALLY_CANCELED",
  };
  const report = reconcileLedger([wh], [order], []);
  assert.equal(report.ok, false);
  assert.ok(report.issues.some((i) => i.code === "ORDER_CANCEL_ACCOUNTING_MISMATCH"));
});

test("reconciliation: aggregates totals across multiple warehouses accurately", () => {
  const whA = initializeWarehouseState({ id: "WH-A", initialStock: 4, cutoffMinuteUtc: 600 });
  const whB = initializeWarehouseState({ id: "WH-B", initialStock: 6, cutoffMinuteUtc: 600 });
  whA.available = 2;
  whA.netShipped = 2;
  whB.available = 5;
  whB.reserved = 1;
  const order: OrderRecord = {
    orderId: "O1", requestedQuantity: 2, allocatedQuantity: 2, canceledQuantity: 0, restockedQuantity: 0,
    quarantinedQuantity: 0, pendingRestockByWarehouse: {}, activeLines: [{ warehouseId: "WH-A", quantity: 2 }],
    createdMinuteUtc: 10, lastUpdatedMinuteUtc: 10, status: "ALLOCATED",
  };
  const res: ReservationRecord = {
    reservationId: "R1", orderId: "O2", initialQuantity: 1, remainingQuantity: 1,
    lines: [{ warehouseId: "WH-B", quantity: 1 }], createdMinuteUtc: 10, expiresAtMinuteUtc: 50, status: "ACTIVE",
  };
  const report = reconcileLedger([whB, whA], [order], [res]);
  assert.equal(report.ok, true);
  assert.equal(report.totalInitialStock, 10);
  assert.equal(report.totalAvailable, 7);
  assert.equal(report.totalReserved, 1);
  assert.equal(report.totalNetShipped, 2);
});
