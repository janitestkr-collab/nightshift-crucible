import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isNonNegativeInt,
  isPositiveInt,
  isValidUtcMinute,
  validateEvent,
  validateHolidayWindows,
  validatePolicy,
  validateWarehouseList,
} from "../src/domain/validation.js";
import { type OrderEvent, type WarehouseConfig } from "../src/domain/types.js";

test("validation: integer and UTC minute boundary helpers", () => {
  assert.equal(isNonNegativeInt(0), true);
  assert.equal(isNonNegativeInt(-1), false);
  assert.equal(isNonNegativeInt(1.5), false);
  assert.equal(isPositiveInt(1), true);
  assert.equal(isPositiveInt(0), false);
  assert.equal(isValidUtcMinute(0), true);
  assert.equal(isValidUtcMinute(-1), false);
  assert.equal(isValidUtcMinute(1000.2), false);
assert.equal(isValidUtcMinute(525_960_000), true);
assert.equal(isValidUtcMinute(525_960_001), false);
});

test("validation: empty warehouse list fails", () => {
  const res = validateWarehouseList([]);
  assert.equal(res.valid, false);
  assert.equal(res.issues[0].code, "EMPTY_WAREHOUSES");
});

test("validation: valid warehouse list passes", () => {
  const configs: WarehouseConfig[] = [
    { id: "WH-A", initialStock: 10, cutoffMinuteUtc: 600, priority: 1, safetyStock: 2, maxCapacity: 20, region: "US-EAST" },
    { id: "WH-B", initialStock: 5, cutoffMinuteUtc: 1440, cutoffMode: "DAILY" },
  ];
  const res = validateWarehouseList(configs);
  assert.equal(res.valid, true);
  assert.equal(res.issues.length, 0);
});

test("validation: duplicate warehouse id is rejected", () => {
  const res = validateWarehouseList([
    { id: "WH-A", initialStock: 5, cutoffMinuteUtc: 600 },
    { id: "WH-A", initialStock: 3, cutoffMinuteUtc: 700 },
  ]);
  assert.equal(res.valid, false);
  assert.ok(res.issues.some((i) => i.code === "DUPLICATE_WAREHOUSE_ID"));
});

test("validation: daily cutoff out of 0..1440 range is rejected", () => {
  const res = validateWarehouseList([{ id: "WH-A", initialStock: 5, cutoffMinuteUtc: 1441, cutoffMode: "DAILY" }]);
  assert.equal(res.valid, false);
  assert.ok(res.issues.some((i) => i.code === "DAILY_CUTOFF_OUT_OF_RANGE"));
});

test("validation: safetyStock exceeding initialStock and initialStock exceeding maxCapacity are rejected", () => {
  const res = validateWarehouseList([
    { id: "WH-A", initialStock: 5, cutoffMinuteUtc: 600, safetyStock: 6, maxCapacity: 4, priority: -1 },
  ]);
  assert.equal(res.valid, false);
  assert.ok(res.issues.some((i) => i.code === "SAFETY_STOCK_EXCEEDS_INITIAL"));
  assert.ok(res.issues.some((i) => i.code === "INITIAL_EXCEEDS_CAPACITY"));
  assert.ok(res.issues.some((i) => i.code === "INVALID_PRIORITY"));
});

test("validation: holiday window rejects inverted range and unknown warehouse", () => {
  const known = new Set(["WH-A"]);
  const res = validateHolidayWindows(
    [
      { id: "H1", startMinuteUtc: 500, endMinuteUtc: 500, warehouseIds: ["WH-UNKNOWN"] },
      { id: "H1", startMinuteUtc: 100, endMinuteUtc: 200, warehouseIds: [] },
    ],
    known
  );
  assert.equal(res.valid, false);
  assert.ok(res.issues.some((i) => i.code === "INVALID_HOLIDAY_RANGE"));
  assert.ok(res.issues.some((i) => i.code === "UNKNOWN_WAREHOUSE_ID"));
  assert.ok(res.issues.some((i) => i.code === "DUPLICATE_HOLIDAY_ID"));
  assert.ok(res.issues.some((i) => i.code === "EMPTY_HOLIDAY_SCOPE"));
});

test("validation: policy rejects splitAllowed=false with maxWarehouses > 1 and bad minLineQty", () => {
  const issues = validatePolicy({ splitAllowed: false, maxWarehouses: 2, minLineQty: 0, requiredRegion: "   " }, "policy");
  assert.ok(issues.some((i) => i.code === "CONFLICTING_SPLIT_POLICY"));
  assert.ok(issues.some((i) => i.code === "INVALID_MIN_LINE_QTY"));
  assert.ok(issues.some((i) => i.code === "INVALID_REQUIRED_REGION"));
});

test("validation: ALLOCATE event rejects non-positive quantity and empty ids", () => {
  const res = validateEvent({ eventId: " ", kind: "ALLOCATE", orderId: "", quantity: 0, eventMinuteUtc: -5 });
  assert.equal(res.valid, false);
  assert.ok(res.issues.some((i) => i.code === "INVALID_EVENT_ID"));
  assert.ok(res.issues.some((i) => i.code === "INVALID_ORDER_ID"));
  assert.ok(res.issues.some((i) => i.code === "INVALID_QUANTITY"));
  assert.ok(res.issues.some((i) => i.code === "INVALID_EVENT_MINUTE"));
});

test("validation: RESERVE event rejects non-positive ttlMinutes", () => {
  const res = validateEvent({
    eventId: "e1", kind: "RESERVE", reservationId: "R1", orderId: "O1", quantity: 3, ttlMinutes: 0, eventMinuteUtc: 100,
  });
  assert.equal(res.valid, false);
  assert.ok(res.issues.some((i) => i.code === "INVALID_TTL"));
});

test("validation: CANCEL rejects damagedQuantity > quantity and mismatched warehouseOverrides sum", () => {
  const res = validateEvent({
    eventId: "c1",
    kind: "CANCEL",
    orderId: "O1",
    quantity: 3,
    damagedQuantity: 4,
    warehouseOverrides: [{ warehouseId: "WH-A", quantity: 2 }],
    eventMinuteUtc: 100,
  });
  assert.equal(res.valid, false);
  assert.ok(res.issues.some((i) => i.code === "DAMAGED_EXCEEDS_CANCEL"));
  assert.ok(res.issues.some((i) => i.code === "OVERRIDE_SUM_MISMATCH"));
});

test("validation: CANCEL rejects duplicate override warehouse", () => {
  const res = validateEvent({
    eventId: "c2",
    kind: "CANCEL",
    orderId: "O1",
    quantity: 4,
    warehouseOverrides: [
      { warehouseId: "WH-A", quantity: 2 },
      { warehouseId: "WH-A", quantity: 2 },
    ],
    eventMinuteUtc: 100,
  });
  assert.equal(res.valid, false);
  assert.ok(res.issues.some((i) => i.code === "DUPLICATE_OVERRIDE_WAREHOUSE"));
});

test("validation: RESTOCK and RELEASE_RESERVATION validate required fields", () => {
  const r1 = validateEvent({ eventId: "r1", kind: "RESTOCK", orderId: "O1", warehouseId: "", quantity: 0, eventMinuteUtc: 100 });
  assert.equal(r1.valid, false);
  assert.ok(r1.issues.some((i) => i.code === "INVALID_WAREHOUSE_ID"));
  assert.ok(r1.issues.some((i) => i.code === "INVALID_QUANTITY"));

  const r2 = validateEvent({ eventId: "r2", kind: "RELEASE_RESERVATION", reservationId: "RES-1", quantity: 0, eventMinuteUtc: 100 });
  assert.equal(r2.valid, false);
  assert.ok(r2.issues.some((i) => i.code === "INVALID_QUANTITY"));
});

test("validation: valid EXPIRE_RESERVATIONS and CONFIRM_RESERVATION events pass", () => {
  const e1: OrderEvent = { eventId: "exp-1", kind: "EXPIRE_RESERVATIONS", eventMinuteUtc: 500 };
  const e2: OrderEvent = { eventId: "cnf-1", kind: "CONFIRM_RESERVATION", reservationId: "R-1", eventMinuteUtc: 500 };
  assert.equal(validateEvent(e1).valid, true);
  assert.equal(validateEvent(e2).valid, true);
});
