import {
  type OrderRecord,
  type ReconciliationIssue,
  type ReconciliationReport,
  type ReservationRecord,
  type WarehouseBalance,
  type WarehouseState,
} from "./types.js";
import { compareWarehouseIdAsc } from "./allocation.js";

function pushRecIssue(
  issues: ReconciliationIssue[],
  scope: ReconciliationIssue["scope"],
  entityId: string,
  code: string,
  expected: number,
  actual: number,
  message: string
): void {
  issues.push({ scope, entityId, code, expected, actual, message });
}

export function isWarehouseBalanced(balance: WarehouseBalance): boolean {
  return (
    balance.delta === 0 &&
    balance.available >= 0 &&
    balance.reserved >= 0 &&
    balance.netShipped >= 0 &&
    balance.quarantined >= 0
  );
}

export function buildWarehouseBalance(warehouse: WarehouseState): WarehouseBalance {
  const accountedTotal =
    warehouse.available + warehouse.reserved + warehouse.netShipped + warehouse.quarantined;
  const delta = accountedTotal - warehouse.initialStock;
  const balanced =
    delta === 0 &&
    warehouse.available >= 0 &&
    warehouse.reserved >= 0 &&
    warehouse.netShipped >= 0 &&
    warehouse.quarantined >= 0;

  return {
    warehouseId: warehouse.id,
    initialStock: warehouse.initialStock,
    available: warehouse.available,
    reserved: warehouse.reserved,
    netShipped: warehouse.netShipped,
    quarantined: warehouse.quarantined,
    accountedTotal,
    delta,
    balanced,
  };
}

function checkNegativeBuckets(warehouse: WarehouseState, issues: ReconciliationIssue[]): void {
  const buckets: Array<{ readonly name: string; readonly value: number }> = [
    { name: "available", value: warehouse.available },
    { name: "reserved", value: warehouse.reserved },
    { name: "netShipped", value: warehouse.netShipped },
    { name: "quarantined", value: warehouse.quarantined },
  ];
  for (const b of buckets) {
    if (b.value < 0) {
      pushRecIssue(issues, "WAREHOUSE", warehouse.id, `NEGATIVE_${b.name.toUpperCase()}`, 0, b.value, `Negative ${b.name} on ${warehouse.id}.`);
    }
  }
}

export function reconcileLedger(
  warehouses: readonly WarehouseState[],
  orders: readonly OrderRecord[],
  reservations: readonly ReservationRecord[]
): ReconciliationReport {
  const sortedWarehouses = [...warehouses].sort((a, b) => compareWarehouseIdAsc(a.id, b.id));
  const balances: WarehouseBalance[] = [];
  const issues: ReconciliationIssue[] = [];
  let totalInitialStock = 0;
  let totalAvailable = 0;
  let totalReserved = 0;
  let totalNetShipped = 0;
  let totalQuarantined = 0;

  for (const warehouse of sortedWarehouses) {
    const balance = buildWarehouseBalance(warehouse);
    balances.push(balance);
    totalInitialStock += balance.initialStock;
    totalAvailable += balance.available;
    totalReserved += balance.reserved;
    totalNetShipped += balance.netShipped;
    totalQuarantined += balance.quarantined;
    checkNegativeBuckets(warehouse, issues);
    if (balance.delta !== 0) {
      pushRecIssue(issues, "WAREHOUSE", warehouse.id, "CONSERVATION_MISMATCH", balance.initialStock, balance.accountedTotal, `Conservation mismatch on ${warehouse.id}.`);
    }
  }

  const expectedReservedByWh = new Map<string, number>();
  for (const res of reservations) {
    if (res.status === "ACTIVE") {
      let lineSum = 0;
      for (const line of res.lines) {
        if (line.quantity < 0) {
          pushRecIssue(issues, "RESERVATION", res.reservationId, "NEGATIVE_RESERVATION_LINE", 0, line.quantity, `Negative reservation line on ${res.reservationId}.`);
        }
        lineSum += line.quantity;
        expectedReservedByWh.set(line.warehouseId, (expectedReservedByWh.get(line.warehouseId) ?? 0) + line.quantity);
      }
      if (lineSum !== res.remainingQuantity) {
        pushRecIssue(issues, "RESERVATION", res.reservationId, "RESERVATION_LINE_SUM_MISMATCH", res.remainingQuantity, lineSum, `Reservation line sum mismatch on ${res.reservationId}.`);
      }
    } else if (res.remainingQuantity !== 0) {
      pushRecIssue(issues, "RESERVATION", res.reservationId, "CLOSED_RESERVATION_NONZERO", 0, res.remainingQuantity, `Closed reservation ${res.reservationId} has non-zero remaining.`);
    }
  }

  const expectedShippedByWh = new Map<string, number>();
  for (const order of orders) {
    let activeLineSum = 0;
    for (const line of order.activeLines) {
      if (line.quantity < 0) {
        pushRecIssue(issues, "ORDER", order.orderId, "NEGATIVE_ORDER_LINE", 0, line.quantity, `Negative order line on ${order.orderId}.`);
      }
      activeLineSum += line.quantity;
      expectedShippedByWh.set(line.warehouseId, (expectedShippedByWh.get(line.warehouseId) ?? 0) + line.quantity);
    }

    let pendingSum = 0;
    for (const [whId, pendingQty] of Object.entries(order.pendingRestockByWarehouse)) {
      if (pendingQty < 0) {
        pushRecIssue(issues, "ORDER", order.orderId, "NEGATIVE_PENDING_RESTOCK", 0, pendingQty, `Negative pending restock on ${order.orderId}.`);
      }
      if (pendingQty > 0) {
        pendingSum += pendingQty;
        expectedShippedByWh.set(whId, (expectedShippedByWh.get(whId) ?? 0) + pendingQty);
      }
    }

    const expectedActive = order.allocatedQuantity - order.canceledQuantity;
    if (activeLineSum !== expectedActive) {
      pushRecIssue(issues, "ORDER", order.orderId, "ORDER_ACTIVE_MISMATCH", expectedActive, activeLineSum, `Order active line mismatch on ${order.orderId}.`);
    }
    const accountedCanceled = order.restockedQuantity + order.quarantinedQuantity + pendingSum;
    if (accountedCanceled !== order.canceledQuantity) {
      pushRecIssue(issues, "ORDER", order.orderId, "ORDER_CANCEL_ACCOUNTING_MISMATCH", order.canceledQuantity, accountedCanceled, `Order cancel accounting mismatch on ${order.orderId}.`);
    }
  }

  for (const warehouse of sortedWarehouses) {
    const expReserved = expectedReservedByWh.get(warehouse.id) ?? 0;
    if (warehouse.reserved !== expReserved) {
      pushRecIssue(issues, "LEDGER", warehouse.id, "RESERVED_LEDGER_DRIFT", expReserved, warehouse.reserved, `Reserved ledger drift on ${warehouse.id}.`);
    }
    const expShipped = expectedShippedByWh.get(warehouse.id) ?? 0;
    if (warehouse.netShipped !== expShipped) {
      pushRecIssue(issues, "LEDGER", warehouse.id, "SHIPPED_LEDGER_DRIFT", expShipped, warehouse.netShipped, `Shipped ledger drift on ${warehouse.id}.`);
    }
  }

  return {
    ok: issues.length === 0,
    balances,
    issues,
    totalInitialStock,
    totalAvailable,
    totalReserved,
    totalNetShipped,
    totalQuarantined,
  };
}
