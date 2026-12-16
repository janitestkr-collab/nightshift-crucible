import { test } from "node:test";
import assert from "node:assert/strict";
import { runFulfillmentBatch } from "../src/domain/engine.js";
import { type OrderEvent, type WarehouseConfig } from "../src/domain/types.js";
import { runSmallWorldOracle } from "./helpers/small-world-oracle.js";

function createPrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function getBaseSeed(): number {
  const raw = process.env.CRUCIBLE_PROP_SEED;
  if (raw !== undefined && /^\d+$/.test(raw.trim())) {
    return Number.parseInt(raw.trim(), 10) >>> 0;
  }
  return 20261217;
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function generateRandomStream(
  rng: () => number,
  whCount: number,
  maxStock: number,
  eventCount: number,
  includeReservations: boolean
): { warehouses: WarehouseConfig[]; events: OrderEvent[] } {
  const warehouses: WarehouseConfig[] = [];
  for (let i = 0; i < whCount; i += 1) {
    warehouses.push({
      id: `WH-${String.fromCharCode(65 + i)}`,
      initialStock: randInt(rng, 0, maxStock),
      cutoffMinuteUtc: randInt(rng, 580, 620),
    });
  }

  const events: OrderEvent[] = [];
  const allocatedOrders: string[] = [];
  const activeReservations: string[] = [];
  let minute = 560;

  for (let i = 0; i < eventCount; i += 1) {
    minute += randInt(rng, 0, 5);
    const roll = rng();

    if (events.length > 0 && roll < 0.12) {
      const replay = events[randInt(rng, 0, events.length - 1)];
      events.push({ ...replay });
      continue;
    }

    if (includeReservations && roll < 0.30) {
      const resId = `RES-${i}`;
      const orderId = `ORD-R-${i}`;
      activeReservations.push(resId);
      events.push({
        eventId: `ev-${i}`,
        kind: "RESERVE",
        reservationId: resId,
        orderId,
        quantity: randInt(rng, 1, 5),
        ttlMinutes: randInt(rng, 5, 25),
        eventMinuteUtc: minute,
      });
      continue;
    }

    if (includeReservations && activeReservations.length > 0 && roll < 0.44) {
      const resId = activeReservations[randInt(rng, 0, activeReservations.length - 1)];
      const kind = rng() < 0.55 ? "CONFIRM_RESERVATION" : "RELEASE_RESERVATION";
      if (kind === "CONFIRM_RESERVATION") {
        events.push({ eventId: `ev-${i}`, kind, reservationId: resId, eventMinuteUtc: minute });
      } else {
        events.push({ eventId: `ev-${i}`, kind, reservationId: resId, quantity: randInt(rng, 1, 3), eventMinuteUtc: minute });
      }
      continue;
    }

    if (includeReservations && roll < 0.50) {
      events.push({ eventId: `ev-${i}`, kind: "EXPIRE_RESERVATIONS", eventMinuteUtc: minute });
      continue;
    }

    if (allocatedOrders.length > 0 && roll < 0.72) {
      const orderId = allocatedOrders[randInt(rng, 0, allocatedOrders.length - 1)];
      const qty = randInt(rng, 1, 3);
      const damaged = includeReservations && rng() < 0.25 ? randInt(rng, 0, qty) : 0;
      events.push({
        eventId: `ev-${i}`,
        kind: "CANCEL",
        orderId,
        quantity: qty,
        ...(includeReservations ? { damagedQuantity: damaged } : {}),
        eventMinuteUtc: minute,
      });
      continue;
    }

    const orderId = `ORD-${i}`;
    allocatedOrders.push(orderId);
    events.push({
      eventId: `ev-${i}`,
      kind: "ALLOCATE",
      orderId,
      quantity: randInt(rng, 1, 5),
      eventMinuteUtc: minute,
    });
  }

  return { warehouses, events };
}

test("property 1: conservation law holds across 120 random mixed fulfillment streams", () => {
  const rng = createPrng(getBaseSeed() + 1);
  for (let trial = 0; trial < 120; trial += 1) {
    const { warehouses, events } = generateRandomStream(rng, randInt(rng, 1, 4), 10, randInt(rng, 5, 25), true);
    const res = runFulfillmentBatch({ warehouses, autoExpireBeforeAllocation: trial % 2 === 0 }, events);
    assert.equal(res.snapshot.reconciliation.ok, true, `Trial ${trial} failed reconciliation`);
    for (const wh of res.snapshot.warehouses) {
      assert.equal(wh.available + wh.reserved + wh.netShipped + wh.quarantined, wh.initialStock);
    }
  }
});

test("property 2: non-negativity holds for all warehouse buckets and lines across 120 random streams", () => {
  const rng = createPrng(getBaseSeed() + 2);
  for (let trial = 0; trial < 120; trial += 1) {
    const { warehouses, events } = generateRandomStream(rng, randInt(rng, 1, 4), 8, randInt(rng, 4, 20), true);
    const res = runFulfillmentBatch({ warehouses }, events);
    for (const wh of res.snapshot.warehouses) {
      assert.ok(wh.available >= 0);
      assert.ok(wh.reserved >= 0);
      assert.ok(wh.netShipped >= 0);
      assert.ok(wh.quarantined >= 0);
    }
    for (const order of res.snapshot.orders) {
      assert.ok(order.allocatedQuantity >= order.canceledQuantity);
      for (const line of order.activeLines) assert.ok(line.quantity > 0);
    }
  }
});

test("property 3: exact duplicate replay invariance across 100 random streams", () => {
  const rng = createPrng(getBaseSeed() + 3);
  for (let trial = 0; trial < 100; trial += 1) {
    const { warehouses, events } = generateRandomStream(rng, randInt(rng, 1, 3), 8, randInt(rng, 4, 15), true);
    const withReplays: OrderEvent[] = [];
    for (const ev of events) {
      withReplays.push(ev);
      if (rng() < 0.5) withReplays.push({ ...ev });
    }
    const baseRes = runFulfillmentBatch({ warehouses }, events);
    const replayRes = runFulfillmentBatch({ warehouses }, withReplays);
    assert.deepEqual(replayRes.snapshot.warehouses, baseRes.snapshot.warehouses);
    assert.deepEqual(replayRes.snapshot.orders, baseRes.snapshot.orders);
  }
});

test("property 4: warehouse input order permutation invariance across 100 random streams", () => {
  const rng = createPrng(getBaseSeed() + 4);
  for (let trial = 0; trial < 100; trial += 1) {
    const { warehouses, events } = generateRandomStream(rng, randInt(rng, 2, 4), 7, randInt(rng, 4, 14), true);
    const shuffled = [...warehouses];
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = randInt(rng, 0, i);
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    const r1 = runFulfillmentBatch({ warehouses }, events);
    const r2 = runFulfillmentBatch({ warehouses: shuffled }, events);
    assert.deepEqual(r1.decisions, r2.decisions);
    assert.deepEqual(r1.snapshot.warehouses, r2.snapshot.warehouses);
  }
});

test("property 5: cutoff monotonicity (later minute never increases single-order allocation)", () => {
  const rng = createPrng(getBaseSeed() + 5);
  for (let trial = 0; trial < 120; trial += 1) {
    const warehouses: WarehouseConfig[] = Array.from({ length: randInt(rng, 1, 4) }, (_, i) => ({
      id: `WH-${i}`,
      initialStock: randInt(rng, 0, 10),
      cutoffMinuteUtc: randInt(rng, 500, 700),
    }));
    const qty = randInt(rng, 1, 15);
    const tEarly = randInt(rng, 480, 620);
    const tLate = tEarly + randInt(rng, 0, 100);
    const rEarly = runFulfillmentBatch({ warehouses }, [{ eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: qty, eventMinuteUtc: tEarly }]);
    const rLate = runFulfillmentBatch({ warehouses }, [{ eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: qty, eventMinuteUtc: tLate }]);
    assert.ok(rEarly.decisions[0].appliedQuantity >= rLate.decisions[0].appliedQuantity);
  }
});

test("property 6: splitAllowed=true always allocates >= splitAllowed=false", () => {
  const rng = createPrng(getBaseSeed() + 6);
  for (let trial = 0; trial < 120; trial += 1) {
    const warehouses: WarehouseConfig[] = Array.from({ length: randInt(rng, 1, 4) }, (_, i) => ({
      id: `WH-${i}`,
      initialStock: randInt(rng, 0, 8),
      cutoffMinuteUtc: 600,
    }));
    const qty = randInt(rng, 1, 15);
    const rSplit = runFulfillmentBatch({ warehouses }, [
      { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: qty, eventMinuteUtc: 500, policy: { splitAllowed: true } },
    ]);
    const rSingle = runFulfillmentBatch({ warehouses }, [
      { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: qty, eventMinuteUtc: 500, policy: { splitAllowed: false } },
    ]);
    assert.ok(rSplit.decisions[0].appliedQuantity >= rSingle.decisions[0].appliedQuantity);
  }
});

test("property 7: reserve-then-confirm equals direct allocation when before expiry and cutoff", () => {
  const rng = createPrng(getBaseSeed() + 7);
  for (let trial = 0; trial < 100; trial += 1) {
    const warehouses: WarehouseConfig[] = Array.from({ length: randInt(rng, 1, 3) }, (_, i) => ({
      id: `WH-${i}`,
      initialStock: randInt(rng, 0, 8),
      cutoffMinuteUtc: 600,
    }));
    const qty = randInt(rng, 1, 12);
    const direct = runFulfillmentBatch({ warehouses }, [
      { eventId: "a1", kind: "ALLOCATE", orderId: "O1", quantity: qty, eventMinuteUtc: 500 },
    ]);
    const twoPhase = runFulfillmentBatch({ warehouses }, [
      { eventId: "r1", kind: "RESERVE", reservationId: "R1", orderId: "O1", quantity: qty, ttlMinutes: 30, eventMinuteUtc: 500 },
      { eventId: "c1", kind: "CONFIRM_RESERVATION", reservationId: "R1", eventMinuteUtc: 510 },
    ]);
    assert.deepEqual(twoPhase.snapshot.warehouses, direct.snapshot.warehouses);
  }
});

test("property 8: full cancel with immediate restock restores initial available stock", () => {
  const rng = createPrng(getBaseSeed() + 8);
  for (let trial = 0; trial < 100; trial += 1) {
    const warehouses: WarehouseConfig[] = Array.from({ length: randInt(rng, 1, 4) }, (_, i) => ({
      id: `WH-${i}`,
      initialStock: randInt(rng, 1, 8),
      cutoffMinuteUtc: 600,
    }));
    const qty = randInt(rng, 1, 15);
    const alloc = runFulfillmentBatch({ warehouses }, [
      { eventId: "a1", kind: "ALLOCATE", orderId: "O1", quantity: qty, eventMinuteUtc: 500 },
    ]);
    const applied = alloc.decisions[0].appliedQuantity;
    if (applied === 0) continue;
    const roundtrip = runFulfillmentBatch({ warehouses }, [
      { eventId: "a1", kind: "ALLOCATE", orderId: "O1", quantity: qty, eventMinuteUtc: 500 },
      { eventId: "c1", kind: "CANCEL", orderId: "O1", quantity: applied, restockImmediately: true, eventMinuteUtc: 510 },
    ]);
    for (const wh of roundtrip.snapshot.warehouses) {
      assert.equal(wh.available, wh.initialStock);
      assert.equal(wh.netShipped, 0);
    }
  }
});

test("property 9: safetyStock floor is never breached by ALLOCATE or RESERVE", () => {
  const rng = createPrng(getBaseSeed() + 9);
  for (let trial = 0; trial < 100; trial += 1) {
    const warehouses: WarehouseConfig[] = Array.from({ length: randInt(rng, 1, 3) }, (_, i) => {
      const init = randInt(rng, 2, 10);
      return { id: `WH-${i}`, initialStock: init, safetyStock: randInt(rng, 0, init), cutoffMinuteUtc: 600 };
    });
    const events: OrderEvent[] = Array.from({ length: randInt(rng, 3, 10) }, (_, idx) =>
      idx % 2 === 0
        ? { eventId: `e-${idx}`, kind: "ALLOCATE", orderId: `O-${idx}`, quantity: randInt(rng, 1, 6), eventMinuteUtc: 500 }
        : { eventId: `e-${idx}`, kind: "RESERVE", reservationId: `R-${idx}`, orderId: `OR-${idx}`, quantity: randInt(rng, 1, 6), ttlMinutes: 20, eventMinuteUtc: 500 }
    );
    const res = runFulfillmentBatch({ warehouses }, events);
    for (const wh of res.snapshot.warehouses) {
      assert.ok(wh.available >= wh.safetyStock);
    }
  }
});

test("property 10: random small-world streams (1-3 wh, 0-5 stock, 1-12 orders) match independent oracle", () => {
  const rng = createPrng(getBaseSeed() + 10);
  for (let trial = 0; trial < 120; trial += 1) {
    const { warehouses, events } = generateRandomStream(rng, randInt(rng, 1, 3), 5, randInt(rng, 1, 12), false);
    const actual = runFulfillmentBatch({ warehouses }, events);
    const expected = runSmallWorldOracle(warehouses, events);

    assert.equal(actual.snapshot.reconciliation.ok, true);
    assert.equal(actual.decisions.length, expected.decisions.length);
    for (let i = 0; i < expected.decisions.length; i += 1) {
      assert.equal(actual.decisions[i].status, expected.decisions[i].status);
      assert.equal(actual.decisions[i].appliedQuantity, expected.decisions[i].appliedQuantity);
      assert.equal(actual.decisions[i].shortageQuantity, expected.decisions[i].shortageQuantity);
      assert.deepEqual(actual.decisions[i].lines, expected.decisions[i].lines);
    }
    for (let w = 0; w < expected.warehouses.length; w += 1) {
      assert.equal(actual.snapshot.warehouses[w].available, expected.warehouses[w].available);
      assert.equal(actual.snapshot.warehouses[w].netShipped, expected.warehouses[w].shipped);
    }
  }
});
