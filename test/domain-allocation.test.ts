import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mergeAllocationLines,
  planOrderAllocation,
  sumAllocationLines,
} from "../src/domain/allocation.js";
import { initializeWarehouseState, runFulfillmentBatch } from "../src/domain/engine.js";
import { type HolidayWindow, type WarehouseConfig } from "../src/domain/types.js";

test("allocation: golden example 3+2 stock, order 5 at 599 allocates 5 across WH-A then WH-B", () => {
  const warehouses: WarehouseConfig[] = [
    { id: "WH-B", initialStock: 3, cutoffMinuteUtc: 600 },
    { id: "WH-A", initialStock: 2, cutoffMinuteUtc: 600 },
  ];
  const res = runFulfillmentBatch({ warehouses }, [
    { eventId: "e1", kind: "ALLOCATE", orderId: "ORD-1", quantity: 5, eventMinuteUtc: 599 },
  ]);
  const d = res.decisions[0];
  assert.equal(d.status, "ALLOCATED");
  assert.equal(d.reason, "OK");
  assert.equal(d.appliedQuantity, 5);
  assert.deepEqual(d.lines, [
    { warehouseId: "WH-A", quantity: 2 },
    { warehouseId: "WH-B", quantity: 3 },
  ]);
});

test("allocation: golden example exact cutoff 600 allocates 0 with PAST_CUTOFF", () => {
  const warehouses: WarehouseConfig[] = [
    { id: "WH-B", initialStock: 3, cutoffMinuteUtc: 600 },
    { id: "WH-A", initialStock: 2, cutoffMinuteUtc: 600 },
  ];
  const res = runFulfillmentBatch({ warehouses }, [
    { eventId: "e1", kind: "ALLOCATE", orderId: "ORD-2", quantity: 5, eventMinuteUtc: 600 },
  ]);
  assert.equal(res.decisions[0].status, "REJECTED");
  assert.equal(res.decisions[0].reason, "PAST_CUTOFF");
  assert.equal(res.decisions[0].appliedQuantity, 0);
  assert.equal(res.snapshot.warehouses[0].available, 2);
});

test("allocation: deterministic tie-break by warehouseId regardless of input order", () => {
  const whOrder1: WarehouseConfig[] = [
    { id: "WH-C", initialStock: 4, cutoffMinuteUtc: 600 },
    { id: "WH-A", initialStock: 4, cutoffMinuteUtc: 600 },
    { id: "WH-B", initialStock: 4, cutoffMinuteUtc: 600 },
  ];
  const whOrder2 = [whOrder1[1], whOrder1[2], whOrder1[0]];
  const ev = [{ eventId: "e1", kind: "ALLOCATE" as const, orderId: "O1", quantity: 6, eventMinuteUtc: 500 }];
  const r1 = runFulfillmentBatch({ warehouses: whOrder1 }, ev);
  const r2 = runFulfillmentBatch({ warehouses: whOrder2 }, ev);
  assert.deepEqual(r1.decisions[0].lines, [
    { warehouseId: "WH-A", quantity: 4 },
    { warehouseId: "WH-B", quantity: 2 },
  ]);
  assert.deepEqual(r1.decisions[0].lines, r2.decisions[0].lines);
});

test("allocation: priority tier takes precedence over warehouseId", () => {
  const warehouses: WarehouseConfig[] = [
    { id: "WH-A", initialStock: 5, cutoffMinuteUtc: 600, priority: 2 },
    { id: "WH-Z", initialStock: 5, cutoffMinuteUtc: 600, priority: 1 },
  ];
  const res = runFulfillmentBatch({ warehouses }, [
    { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 4, eventMinuteUtc: 500 },
  ]);
  assert.deepEqual(res.decisions[0].lines, [{ warehouseId: "WH-Z", quantity: 4 }]);
});

test("allocation: preferEarliestCutoff picks sooner cutoff within same priority", () => {
  const warehouses: WarehouseConfig[] = [
    { id: "WH-A", initialStock: 5, cutoffMinuteUtc: 800 },
    { id: "WH-B", initialStock: 5, cutoffMinuteUtc: 600 },
  ];
  const res = runFulfillmentBatch({ warehouses }, [
    { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 3, eventMinuteUtc: 500, policy: { preferEarliestCutoff: true } },
  ]);
  assert.deepEqual(res.decisions[0].lines, [{ warehouseId: "WH-B", quantity: 3 }]);
});

test("allocation: splitAllowed=false picks first single warehouse that can fulfill completely", () => {
  const warehouses: WarehouseConfig[] = [
    { id: "WH-A", initialStock: 3, cutoffMinuteUtc: 600 },
    { id: "WH-B", initialStock: 6, cutoffMinuteUtc: 600 },
  ];
  const res = runFulfillmentBatch({ warehouses }, [
    { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 5, eventMinuteUtc: 500, policy: { splitAllowed: false } },
  ]);
  assert.equal(res.decisions[0].status, "ALLOCATED");
  assert.deepEqual(res.decisions[0].lines, [{ warehouseId: "WH-B", quantity: 5 }]);
});

test("allocation: splitAllowed=false with allowPartial=true picks largest single warehouse on shortage", () => {
  const warehouses: WarehouseConfig[] = [
    { id: "WH-A", initialStock: 2, cutoffMinuteUtc: 600 },
    { id: "WH-B", initialStock: 4, cutoffMinuteUtc: 600 },
  ];
  const res = runFulfillmentBatch({ warehouses }, [
    { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 5, eventMinuteUtc: 500, policy: { splitAllowed: false, allowPartial: true } },
  ]);
  assert.equal(res.decisions[0].status, "PARTIAL");
  assert.equal(res.decisions[0].appliedQuantity, 4);
  assert.deepEqual(res.decisions[0].lines, [{ warehouseId: "WH-B", quantity: 4 }]);
});

test("allocation: allowPartial=false rejects atomically without mutating warehouse stock", () => {
  const warehouses: WarehouseConfig[] = [
    { id: "WH-A", initialStock: 2, cutoffMinuteUtc: 600 },
    { id: "WH-B", initialStock: 2, cutoffMinuteUtc: 600 },
  ];
  const res = runFulfillmentBatch({ warehouses }, [
    { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 5, eventMinuteUtc: 500, policy: { allowPartial: false } },
  ]);
  assert.equal(res.decisions[0].status, "REJECTED");
  assert.equal(res.decisions[0].reason, "ALL_OR_NOTHING_UNMET");
  assert.equal(res.snapshot.warehouses[0].available, 2);
  assert.equal(res.snapshot.warehouses[1].available, 2);
  assert.equal(res.snapshot.orders.length, 0);
});

test("allocation: maxWarehouses caps split count and reports SPLIT_LIMIT_EXCEEDED on partial", () => {
  const warehouses: WarehouseConfig[] = [
    { id: "WH-A", initialStock: 2, cutoffMinuteUtc: 600 },
    { id: "WH-B", initialStock: 2, cutoffMinuteUtc: 600 },
    { id: "WH-C", initialStock: 2, cutoffMinuteUtc: 600 },
  ];
  const res = runFulfillmentBatch({ warehouses }, [
    { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 5, eventMinuteUtc: 500, policy: { maxWarehouses: 2 } },
  ]);
  assert.equal(res.decisions[0].status, "PARTIAL");
  assert.equal(res.decisions[0].reason, "SPLIT_LIMIT_EXCEEDED");
  assert.equal(res.decisions[0].lines.length, 2);
  assert.equal(res.decisions[0].appliedQuantity, 4);
});

test("allocation: minLineQty rebalances split so trailing line meets minimum", () => {
  const warehouses: WarehouseConfig[] = [
    { id: "WH-A", initialStock: 4, cutoffMinuteUtc: 600 },
    { id: "WH-B", initialStock: 4, cutoffMinuteUtc: 600 },
  ];
  const res = runFulfillmentBatch({ warehouses }, [
    { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 5, eventMinuteUtc: 500, policy: { minLineQty: 2 } },
  ]);
  assert.equal(res.decisions[0].status, "ALLOCATED");
  assert.deepEqual(res.decisions[0].lines, [
    { warehouseId: "WH-A", quantity: 3 },
    { warehouseId: "WH-B", quantity: 2 },
  ]);
});

test("allocation: minLineQty rejects with MIN_LINE_QTY_UNMET when no warehouse meets floor", () => {
  const warehouses: WarehouseConfig[] = [
    { id: "WH-A", initialStock: 2, cutoffMinuteUtc: 600 },
    { id: "WH-B", initialStock: 2, cutoffMinuteUtc: 600 },
  ];
  const res = runFulfillmentBatch({ warehouses }, [
    { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 4, eventMinuteUtc: 500, policy: { minLineQty: 3 } },
  ]);
  assert.equal(res.decisions[0].status, "REJECTED");
  assert.equal(res.decisions[0].reason, "MIN_LINE_QTY_UNMET");
});

test("allocation: safetyStock prevents draining protected reserve and reports SAFETY_STOCK_PROTECTED", () => {
  const warehouses: WarehouseConfig[] = [
    { id: "WH-A", initialStock: 5, cutoffMinuteUtc: 600, safetyStock: 5 },
  ];
  const res = runFulfillmentBatch({ warehouses }, [
    { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 1, eventMinuteUtc: 500 },
  ]);
  assert.equal(res.decisions[0].status, "REJECTED");
  assert.equal(res.decisions[0].reason, "SAFETY_STOCK_PROTECTED");
  assert.equal(res.snapshot.warehouses[0].available, 5);
});

test("allocation: requiredRegion filters eligible warehouses", () => {
  const warehouses: WarehouseConfig[] = [
    { id: "WH-EU", initialStock: 10, cutoffMinuteUtc: 600, region: "EU" },
    { id: "WH-US", initialStock: 3, cutoffMinuteUtc: 600, region: "US" },
  ];
  const res = runFulfillmentBatch({ warehouses }, [
    { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 5, eventMinuteUtc: 500, policy: { requiredRegion: "US" } },
  ]);
  assert.equal(res.decisions[0].status, "PARTIAL");
  assert.deepEqual(res.decisions[0].lines, [{ warehouseId: "WH-US", quantity: 3 }]);
});

test("allocation: holiday blackout classifies HOLIDAY_CLOSED and inactive classifies WAREHOUSE_INACTIVE", () => {
  const wh1 = [initializeWarehouseState({ id: "WH-A", initialStock: 5, cutoffMinuteUtc: 600 })];
  const holidays: HolidayWindow[] = [{ id: "H1", startMinuteUtc: 0, endMinuteUtc: 1000 }];
  assert.equal(planOrderAllocation(wh1, holidays, 500, 2).reason, "HOLIDAY_CLOSED");

  const wh2 = [initializeWarehouseState({ id: "WH-A", initialStock: 5, cutoffMinuteUtc: 600, active: false })];
  assert.equal(planOrderAllocation(wh2, [], 500, 2).reason, "WAREHOUSE_INACTIVE");
});

test("allocation: duplicate orderId on distinct eventId is rejected with ORDER_ALREADY_EXISTS", () => {
  const warehouses: WarehouseConfig[] = [{ id: "WH-A", initialStock: 10, cutoffMinuteUtc: 600 }];
  const res = runFulfillmentBatch({ warehouses }, [
    { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 3, eventMinuteUtc: 500 },
    { eventId: "e2", kind: "ALLOCATE", orderId: "O1", quantity: 2, eventMinuteUtc: 501 },
  ]);
  assert.equal(res.decisions[0].status, "ALLOCATED");
  assert.equal(res.decisions[1].status, "REJECTED");
  assert.equal(res.decisions[1].reason, "ORDER_ALREADY_EXISTS");
});

test("allocation: sumAllocationLines and mergeAllocationLines aggregate deterministically", () => {
  const merged = mergeAllocationLines(
    [{ warehouseId: "WH-B", quantity: 2 }, { warehouseId: "WH-A", quantity: 1 }],
    [{ warehouseId: "WH-A", quantity: 3 }]
  );
  assert.deepEqual(merged, [
    { warehouseId: "WH-A", quantity: 4 },
    { warehouseId: "WH-B", quantity: 2 },
  ]);
  assert.equal(sumAllocationLines(merged), 6);
});
