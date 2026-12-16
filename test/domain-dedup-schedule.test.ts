import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canonicalizeValue,
  computeEventFingerprint,
  DedupLedger,
} from "../src/domain/dedup.js";
import {
  computeUsableStock,
  evaluateWarehouseSchedule,
  findActiveHolidays,
  findNextOpenDispatchMinute,
  isBeforeCutoffUtc,
  minuteOfUtcDay,
  utcDayIndex,
  utcDayStart,
} from "../src/domain/schedule.js";
import { initializeWarehouseState } from "../src/domain/engine.js";
import { makeEventDecision, type HolidayWindow, type OrderEvent } from "../src/domain/types.js";

test("dedup: canonicalizeValue is invariant to object key insertion order", () => {
  const a = canonicalizeValue({ b: 2, a: 1, nested: { y: true, x: "hi" } });
  const b = canonicalizeValue({ nested: { x: "hi", y: true }, a: 1, b: 2 });
  assert.equal(a, b);
});

test("dedup: exact replay returns cached decision with duplicate=true", () => {
  const ledger = new DedupLedger();
  const ev: OrderEvent = { eventId: "E-1", kind: "ALLOCATE", orderId: "O-1", quantity: 3, eventMinuteUtc: 500 };
  const first = ledger.inspect(ev);
  assert.equal(first.action, "PROCESS");
  const decision = makeEventDecision(ev, { orderId: "O-1", status: "ALLOCATED", reason: "OK", requestedQuantity: 3, appliedQuantity: 3 });
  ledger.record(ev, first.fingerprint, decision);

  const replay = ledger.inspect(ev);
  assert.equal(replay.action, "EXACT_REPLAY");
  assert.equal(replay.decision.duplicate, true);
  assert.equal(replay.decision.appliedQuantity, 3);
  assert.equal(ledger.getStats().exactReplays, 1);
});

test("dedup: conflicting payload on same eventId is flagged as CONFLICT", () => {
  const ledger = new DedupLedger();
  const ev1: OrderEvent = { eventId: "E-1", kind: "ALLOCATE", orderId: "O-1", quantity: 3, eventMinuteUtc: 500 };
  const ev2: OrderEvent = { eventId: "E-1", kind: "ALLOCATE", orderId: "O-1", quantity: 4, eventMinuteUtc: 500 };
  const first = ledger.inspect(ev1);
  assert.equal(first.action, "PROCESS");
  ledger.record(ev1, first.fingerprint, makeEventDecision(ev1, { status: "ALLOCATED", reason: "OK" }));

  const conflict = ledger.inspect(ev2);
  assert.equal(conflict.action, "CONFLICT");
  assert.equal(ledger.getStats().conflictingDuplicates, 1);
});

test("dedup: stale sequence per order is rejected while strictly increasing sequence is accepted", () => {
  const ledger = new DedupLedger();
  const ev1: OrderEvent = { eventId: "E-1", kind: "ALLOCATE", orderId: "O-1", quantity: 5, eventMinuteUtc: 500, sequence: 10 };
  const c1 = ledger.inspect(ev1);
  assert.equal(c1.action, "PROCESS");
  ledger.record(ev1, c1.fingerprint, makeEventDecision(ev1, { status: "ALLOCATED", reason: "OK" }));

  const stale = ledger.inspect({ eventId: "E-2", kind: "CANCEL", orderId: "O-1", quantity: 1, eventMinuteUtc: 501, sequence: 10 });
  assert.equal(stale.action, "STALE_SEQUENCE");
  assert.equal(ledger.getLastSequence("O-1"), 10);

  const fresh = ledger.inspect({ eventId: "E-3", kind: "CANCEL", orderId: "O-1", quantity: 1, eventMinuteUtc: 502, sequence: 11 });
  assert.equal(fresh.action, "PROCESS");
});

test("dedup: countEntriesInWindow uses half-open [start, end) interval", () => {
  const ledger = new DedupLedger();
  for (const [id, m] of [["e1", 100], ["e2", 150], ["e3", 200]] as const) {
    const ev: OrderEvent = { eventId: id, kind: "EXPIRE_RESERVATIONS", eventMinuteUtc: m };
    const fp = computeEventFingerprint(ev);
    ledger.record(ev, fp, makeEventDecision(ev, { status: "EXPIRED", reason: "OK" }));
  }
  assert.equal(ledger.countEntriesInWindow(100, 200), 2);
  assert.equal(ledger.hasEvent("e2"), true);
  assert.equal(ledger.getDecision("missing"), null);
});

test("schedule: UTC day index, day start, and minute of day arithmetic", () => {
  assert.equal(utcDayIndex(0), 0);
  assert.equal(utcDayIndex(1439), 0);
  assert.equal(utcDayIndex(1440), 1);
  assert.equal(utcDayStart(2000), 1440);
  assert.equal(minuteOfUtcDay(2000), 560);
});

test("schedule: strict cutoff rule before/exact/after", () => {
  assert.equal(isBeforeCutoffUtc(599, 600), true);
  assert.equal(isBeforeCutoffUtc(600, 600), false);
  assert.equal(isBeforeCutoffUtc(601, 600), false);
});

test("schedule: DAILY cutoff evaluates relative to UTC day start", () => {
  const wh = initializeWarehouseState({ id: "WH-D", initialStock: 5, cutoffMinuteUtc: 600, cutoffMode: "DAILY" });
  const day2Before = evaluateWarehouseSchedule(wh, 1440 + 599, [], null);
  const day2Exact = evaluateWarehouseSchedule(wh, 1440 + 600, [], null);
  assert.equal(day2Before.eligible, true);
  assert.equal(day2Before.minutesUntilCutoff, 1);
  assert.equal(day2Exact.eligible, false);
  assert.equal(day2Exact.status, "PAST_CUTOFF");
});

test("schedule: global and scoped holiday blackout windows", () => {
  const whA = initializeWarehouseState({ id: "WH-A", initialStock: 5, cutoffMinuteUtc: 1000 });
  const whB = initializeWarehouseState({ id: "WH-B", initialStock: 5, cutoffMinuteUtc: 1000 });
  const holidays: HolidayWindow[] = [
    { id: "HOL-A", startMinuteUtc: 400, endMinuteUtc: 500, warehouseIds: ["WH-A"] },
  ];
  assert.equal(evaluateWarehouseSchedule(whA, 400, holidays, null).status, "HOLIDAY_CLOSED");
  assert.equal(evaluateWarehouseSchedule(whA, 500, holidays, null).status, "ELIGIBLE");
  assert.equal(evaluateWarehouseSchedule(whB, 450, holidays, null).status, "ELIGIBLE");
  assert.equal(findActiveHolidays(450, "WH-A", holidays).length, 1);
});

test("schedule: holiday early-cutoff override tightens effective cutoff", () => {
  const wh = initializeWarehouseState({ id: "WH-A", initialStock: 5, cutoffMinuteUtc: 900 });
  const holidays: HolidayWindow[] = [
    { id: "HALF-DAY", startMinuteUtc: 0, endMinuteUtc: 1440, overrideCutoffMinuteUtc: 720 },
  ];
  const beforeOverride = evaluateWarehouseSchedule(wh, 719, holidays, null);
  const atOverride = evaluateWarehouseSchedule(wh, 720, holidays, null);
  assert.equal(beforeOverride.eligible, true);
  assert.equal(beforeOverride.effectiveCutoffMinuteUtc, 720);
  assert.equal(atOverride.eligible, false);
  assert.equal(atOverride.status, "PAST_CUTOFF");
});

test("schedule: holiday override never relaxes an already-earlier base cutoff", () => {
  const wh = initializeWarehouseState({ id: "WH-A", initialStock: 5, cutoffMinuteUtc: 600 });
  const holidays: HolidayWindow[] = [
    { id: "LATE-OV", startMinuteUtc: 0, endMinuteUtc: 1440, overrideCutoffMinuteUtc: 800 },
  ];
  const ev = evaluateWarehouseSchedule(wh, 600, holidays, null);
  assert.equal(ev.eligible, false);
  assert.equal(ev.effectiveCutoffMinuteUtc, 600);
});

test("schedule: inactive warehouse and region mismatch return proper statuses", () => {
  const inactive = initializeWarehouseState({ id: "WH-OFF", initialStock: 5, cutoffMinuteUtc: 900, active: false });
  const eu = initializeWarehouseState({ id: "WH-EU", initialStock: 5, cutoffMinuteUtc: 900, region: "EU" });
  assert.equal(evaluateWarehouseSchedule(inactive, 100, [], null).status, "INACTIVE");
  assert.equal(evaluateWarehouseSchedule(eu, 100, [], "US").status, "REGION_MISMATCH");
  assert.equal(evaluateWarehouseSchedule(eu, 100, [], "EU").status, "ELIGIBLE");
});

test("schedule: computeUsableStock protects safety stock floor", () => {
  const wh = initializeWarehouseState({ id: "WH-S", initialStock: 5, cutoffMinuteUtc: 900, safetyStock: 2 });
  assert.equal(computeUsableStock(wh), 3);
  wh.available = 2;
  assert.equal(computeUsableStock(wh), 0);
  assert.equal(evaluateWarehouseSchedule(wh, 100, [], null).status, "NO_USABLE_STOCK");
});

test("schedule: findNextOpenDispatchMinute skips blackout on ABSOLUTE cutoff", () => {
  const wh = initializeWarehouseState({ id: "WH-A", initialStock: 5, cutoffMinuteUtc: 600 });
  const holidays: HolidayWindow[] = [{ id: "H1", startMinuteUtc: 300, endMinuteUtc: 500 }];
  assert.equal(findNextOpenDispatchMinute(wh, 350, holidays), 500);
  assert.equal(findNextOpenDispatchMinute(wh, 600, holidays), null);
});

test("schedule: findNextOpenDispatchMinute advances to next UTC day on DAILY cutoff", () => {
  const wh = initializeWarehouseState({ id: "WH-D", initialStock: 5, cutoffMinuteUtc: 600, cutoffMode: "DAILY" });
  const holidays: HolidayWindow[] = [{ id: "DAY1-FULL", startMinuteUtc: 1440, endMinuteUtc: 2880 }];
  assert.equal(findNextOpenDispatchMinute(wh, 700, holidays), 2880);
});

test("schedule: inactive warehouse has null next open dispatch minute", () => {
  const wh = initializeWarehouseState({ id: "WH-OFF", initialStock: 5, cutoffMinuteUtc: 600, active: false });
  assert.equal(findNextOpenDispatchMinute(wh, 100, []), null);
});

test("schedule: findNextOpenDispatchMinute re-evaluates at override window end for ABSOLUTE and DAILY", () => {
  const absWh = initializeWarehouseState({ id: "WH-ABS", initialStock: 5, cutoffMinuteUtc: 600, cutoffMode: "ABSOLUTE" });
  const dailyWh = initializeWarehouseState({ id: "WH-DAY", initialStock: 5, cutoffMinuteUtc: 600, cutoffMode: "DAILY" });
  const holidays: HolidayWindow[] = [
    { id: "OV-EARLY", startMinuteUtc: 100, endMinuteUtc: 300, overrideCutoffMinuteUtc: 200 },
  ];

  // At minute 220, OV-EARLY blocks dispatch (220 >= 200), but at minute 300 OV-EARLY ends and base cutoff 600 applies.
  assert.equal(evaluateWarehouseSchedule(absWh, 220, holidays, null).status, "PAST_CUTOFF");
  assert.equal(evaluateWarehouseSchedule(absWh, 300, holidays, null).status, "ELIGIBLE");
  assert.equal(findNextOpenDispatchMinute(absWh, 220, holidays), 300);
  assert.equal(findNextOpenDispatchMinute(dailyWh, 220, holidays), 300);

  // Overlapping overrides: blocking override B [100,400) cutoff 250 extends block to 400; non-blocking override C [100,500) cutoff 450 allows 300.
  const nestedBlocking: HolidayWindow[] = [
    { id: "OV-A", startMinuteUtc: 100, endMinuteUtc: 300, overrideCutoffMinuteUtc: 200 },
    { id: "OV-B", startMinuteUtc: 100, endMinuteUtc: 400, overrideCutoffMinuteUtc: 250 },
  ];
  assert.equal(findNextOpenDispatchMinute(absWh, 220, nestedBlocking), 400);
  assert.equal(findNextOpenDispatchMinute(dailyWh, 220, nestedBlocking), 400);

  const nonBlockingOverlap: HolidayWindow[] = [
    { id: "OV-A", startMinuteUtc: 100, endMinuteUtc: 300, overrideCutoffMinuteUtc: 200 },
    { id: "OV-C", startMinuteUtc: 100, endMinuteUtc: 500, overrideCutoffMinuteUtc: 450 },
  ];
  assert.equal(findNextOpenDispatchMinute(absWh, 220, nonBlockingOverlap), 300);
  assert.equal(findNextOpenDispatchMinute(dailyWh, 220, nonBlockingOverlap), 300);

  // Override extending past base cutoff falls back to null (ABSOLUTE) or next UTC day (DAILY).
  const fullDayOverride: HolidayWindow[] = [
    { id: "OV-LONG", startMinuteUtc: 100, endMinuteUtc: 700, overrideCutoffMinuteUtc: 200 },
  ];
  assert.equal(findNextOpenDispatchMinute(absWh, 220, fullDayOverride), null);
  assert.equal(findNextOpenDispatchMinute(dailyWh, 220, fullDayOverride), 1440);
});
