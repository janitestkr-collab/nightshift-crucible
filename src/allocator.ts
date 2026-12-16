export interface Warehouse {
  id: string;
  stock: number;
  cutoffMinuteUtc: number;
}

export interface OrderRequest {
  orderId: string;
  quantity: number;
  orderMinuteUtc: number;
}

export interface AllocationLine {
  warehouseId: string;
  quantity: number;
}

export interface AllocationResult {
  orderId: string;
  allocated: number;
  shortage: number;
  status: "ALLOCATED" | "PARTIAL" | "REJECTED";
  reason: string;
  lines: AllocationLine[];
}

export function isBeforeCutoff(orderMinuteUtc: number, cutoffMinuteUtc: number): boolean {
  return orderMinuteUtc < cutoffMinuteUtc;
}

export function sortWarehousesForAllocation(warehouses: readonly Warehouse[]): Warehouse[] {
  return [...warehouses].sort((a, b) => a.id.localeCompare(b.id));
}

export function validateOrderQuantity(quantity: number): string | null {
  if (!Number.isInteger(quantity) || quantity <= 0) {
    return "INVALID_QUANTITY";
  }
  return null;
}

export function summarizeReason(allocated: number, shortage: number, eligibleCount: number): string {
  if (shortage === 0) {
    return "OK";
  }
  if (eligibleCount === 0) {
    return "PAST_CUTOFF";
  }
  if (allocated > 0) {
    return "PARTIAL_STOCK";
  }
  return "INSUFFICIENT_STOCK";
}

export function allocateOrder(order: OrderRequest, warehouses: readonly Warehouse[]): AllocationResult {
  const err = validateOrderQuantity(order.quantity);
  if (err !== null) {
    return {
      orderId: order.orderId,
      allocated: 0,
      shortage: order.quantity,
      status: "REJECTED",
      reason: err,
      lines: [],
    };
  }

  let allocated = 0;
  let shortage = order.quantity;
  let eligibleCount = 0;
  const lines: AllocationLine[] = [];

  for (const w of sortWarehousesForAllocation(warehouses)) {
    if (isBeforeCutoff(order.orderMinuteUtc, w.cutoffMinuteUtc) && w.stock > 0) {
      eligibleCount += 1;
      const take = Math.min(w.stock, shortage);
      if (take > 0) {
        allocated += take;
        shortage -= take;
        lines.push({ warehouseId: w.id, quantity: take });
      }
      if (shortage === 0) {
        break;
      }
    }
  }

  const status: AllocationResult["status"] =
    shortage === 0 ? "ALLOCATED" : allocated > 0 ? "PARTIAL" : "REJECTED";
  const reason = summarizeReason(allocated, shortage, eligibleCount);

  return { orderId: order.orderId, allocated, shortage, status, reason, lines };
}
