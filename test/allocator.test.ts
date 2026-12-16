import { test } from "node:test";
import assert from "node:assert/strict";
import {
  allocateOrder,
  isBeforeCutoff,
  sortWarehousesForAllocation,
  validateOrderQuantity,
  summarizeReason,
  type Warehouse,
} from "../src/allocator.js";

const SAMPLE_WAREHOUSES: Warehouse[] = [
  { id: "WH-B", stock: 3, cutoffMinuteUtc: 600 },
  { id: "WH-A", stock: 2, cutoffMinuteUtc: 600 },
];

test("1 minute before cutoff allocates full order 5 across stock 3+2", () => {
  const res = allocateOrder({ orderId: "ORD-1", quantity: 5, orderMinuteUtc: 599 }, SAMPLE_WAREHOUSES);
  assert.equal(res.allocated, 5);
  assert.equal(res.shortage, 0);
  assert.equal(res.status, "ALLOCATED");
  assert.equal(res.reason, "OK");
  assert.equal(res.lines.length, 2);
});

test("exact cutoff allocates 0 and rejects with PAST_CUTOFF", () => {
  const res = allocateOrder({ orderId: "ORD-2", quantity: 5, orderMinuteUtc: 600 }, SAMPLE_WAREHOUSES);
  assert.equal(res.allocated, 0);
  assert.equal(res.shortage, 5);
  assert.equal(res.status, "REJECTED");
  assert.equal(res.reason, "PAST_CUTOFF");
  assert.equal(res.lines.length, 0);
});

test("after cutoff allocates 0 and rejects with PAST_CUTOFF", () => {
  const res = allocateOrder({ orderId: "ORD-3", quantity: 5, orderMinuteUtc: 601 }, SAMPLE_WAREHOUSES);
  assert.equal(res.allocated, 0);
  assert.equal(res.shortage, 5);
  assert.equal(res.status, "REJECTED");
  assert.equal(res.reason, "PAST_CUTOFF");
});

test("isBeforeCutoff handles before, exact, and after", () => {
  assert.equal(isBeforeCutoff(599, 600), true);
  assert.equal(isBeforeCutoff(600, 600), false);
  assert.equal(isBeforeCutoff(601, 600), false);
});

test("baseline helpers work", () => {
  assert.equal(validateOrderQuantity(5), null);
  assert.equal(validateOrderQuantity(0), "INVALID_QUANTITY");
  assert.equal(summarizeReason(5, 0, 2), "OK");
  assert.equal(sortWarehousesForAllocation(SAMPLE_WAREHOUSES).length, 2);
});
