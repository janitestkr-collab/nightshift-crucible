import { test } from "node:test";
import assert from "node:assert/strict";
import { runFulfillmentBatch } from "../src/domain/engine.js";
import { type OrderEvent, type WarehouseConfig } from "../src/domain/types.js";
import { runSmallWorldOracle } from "./helpers/small-world-oracle.js";

test("small-world exhaustive oracle: 1 warehouse, stock 0..5, single & multi-order cutoff sweep", () => {
  let checked = 0;
  for (let stock = 0; stock <= 5; stock += 1) {
    for (let qty1 = 1; qty1 <= 5; qty1 += 1) {
      for (let qty2 = 1; qty2 <= 4; qty2 += 1) {
        for (const minute of [599, 600]) {
          const warehouses: WarehouseConfig[] = [{ id: "WH-1", initialStock: stock, cutoffMinuteUtc: 600 }];
          const events: OrderEvent[] = [
            { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: qty1, eventMinuteUtc: minute },
            { eventId: "e2", kind: "ALLOCATE", orderId: "O2", quantity: qty2, eventMinuteUtc: 599 },
          ];
          const actual = runFulfillmentBatch({ warehouses }, events);
          const expected = runSmallWorldOracle(warehouses, events);

          assert.equal(actual.snapshot.reconciliation.ok, true);
          assert.equal(actual.decisions.length, expected.decisions.length);
          for (let i = 0; i < expected.decisions.length; i += 1) {
            assert.equal(actual.decisions[i].status, expected.decisions[i].status);
            assert.equal(actual.decisions[i].appliedQuantity, expected.decisions[i].appliedQuantity);
            assert.deepEqual(actual.decisions[i].lines, expected.decisions[i].lines);
          }
          assert.equal(actual.snapshot.warehouses[0].available, expected.warehouses[0].available);
          assert.equal(actual.snapshot.warehouses[0].netShipped, expected.warehouses[0].shipped);
          checked += 1;
        }
      }
    }
  }
  assert.equal(checked, 6 * 5 * 4 * 2);
});

test("small-world exhaustive oracle: 2 warehouses, stock 0..5 x 0..5, split + partial cancel + duplicate replay", () => {
  let checked = 0;
  for (let sA = 0; sA <= 5; sA += 1) {
    for (let sB = 0; sB <= 5; sB += 1) {
      const warehouses: WarehouseConfig[] = [
        { id: "WH-B", initialStock: sB, cutoffMinuteUtc: 600 },
        { id: "WH-A", initialStock: sA, cutoffMinuteUtc: 600 },
      ];
      const events: OrderEvent[] = [
        { eventId: "e1", kind: "ALLOCATE", orderId: "O1", quantity: 5, eventMinuteUtc: 599 },
        { eventId: "e2", kind: "CANCEL", orderId: "O1", quantity: 2, eventMinuteUtc: 599 },
        { eventId: "e2", kind: "CANCEL", orderId: "O1", quantity: 2, eventMinuteUtc: 599 },
        { eventId: "e3", kind: "ALLOCATE", orderId: "O2", quantity: 4, eventMinuteUtc: 599 },
      ];
      const actual = runFulfillmentBatch({ warehouses }, events);
      const expected = runSmallWorldOracle(warehouses, events);

      assert.equal(actual.snapshot.reconciliation.ok, true);
      for (let i = 0; i < expected.decisions.length; i += 1) {
        assert.equal(actual.decisions[i].status, expected.decisions[i].status);
        assert.equal(actual.decisions[i].appliedQuantity, expected.decisions[i].appliedQuantity);
        assert.equal(actual.decisions[i].duplicate, expected.decisions[i].duplicate);
        assert.deepEqual(actual.decisions[i].lines, expected.decisions[i].lines);
      }
      for (let w = 0; w < expected.warehouses.length; w += 1) {
        assert.equal(actual.snapshot.warehouses[w].available, expected.warehouses[w].available);
        assert.equal(actual.snapshot.warehouses[w].netShipped, expected.warehouses[w].shipped);
      }
      checked += 1;
    }
  }
  assert.equal(checked, 36);
});

test("small-world exhaustive oracle: 3 warehouses (0..5 stock) with 12-order interleaved stream", () => {
  const stockCombos: Array<[number, number, number]> = [
    [0, 0, 0], [1, 0, 2], [2, 3, 1], [3, 2, 5], [5, 5, 5], [4, 1, 3], [0, 5, 2], [5, 0, 4],
  ];
  for (const [s1, s2, s3] of stockCombos) {
    const warehouses: WarehouseConfig[] = [
      { id: "WH-C", initialStock: s3, cutoffMinuteUtc: 610 },
      { id: "WH-A", initialStock: s1, cutoffMinuteUtc: 600 },
      { id: "WH-B", initialStock: s2, cutoffMinuteUtc: 605 },
    ];
    const events: OrderEvent[] = [
      { eventId: "ev-01", kind: "ALLOCATE", orderId: "ORD-01", quantity: 3, eventMinuteUtc: 595 },
      { eventId: "ev-02", kind: "ALLOCATE", orderId: "ORD-02", quantity: 2, eventMinuteUtc: 599 },
      { eventId: "ev-03", kind: "ALLOCATE", orderId: "ORD-03", quantity: 4, eventMinuteUtc: 600 },
      { eventId: "ev-04", kind: "CANCEL", orderId: "ORD-01", quantity: 1, eventMinuteUtc: 601 },
      { eventId: "ev-04", kind: "CANCEL", orderId: "ORD-01", quantity: 1, eventMinuteUtc: 601 },
      { eventId: "ev-05", kind: "ALLOCATE", orderId: "ORD-04", quantity: 2, eventMinuteUtc: 604 },
      { eventId: "ev-06", kind: "ALLOCATE", orderId: "ORD-05", quantity: 3, eventMinuteUtc: 605 },
      { eventId: "ev-07", kind: "CANCEL", orderId: "ORD-02", quantity: 2, eventMinuteUtc: 606 },
      { eventId: "ev-08", kind: "ALLOCATE", orderId: "ORD-06", quantity: 1, eventMinuteUtc: 609 },
      { eventId: "ev-09", kind: "ALLOCATE", orderId: "ORD-07", quantity: 2, eventMinuteUtc: 610 },
      { eventId: "ev-10", kind: "ALLOCATE", orderId: "ORD-08", quantity: 2, eventMinuteUtc: 598, policy: { allowPartial: false } },
      { eventId: "ev-11", kind: "ALLOCATE", orderId: "ORD-09", quantity: 1, eventMinuteUtc: 599 },
      { eventId: "ev-12", kind: "ALLOCATE", orderId: "ORD-10", quantity: 3, eventMinuteUtc: 602 },
      { eventId: "ev-13", kind: "ALLOCATE", orderId: "ORD-11", quantity: 1, eventMinuteUtc: 608 },
      { eventId: "ev-14", kind: "ALLOCATE", orderId: "ORD-12", quantity: 2, eventMinuteUtc: 597 },
    ];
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
      assert.equal(
        actual.snapshot.warehouses[w].available + actual.snapshot.warehouses[w].netShipped,
        actual.snapshot.warehouses[w].initialStock
      );
    }
  }
});
