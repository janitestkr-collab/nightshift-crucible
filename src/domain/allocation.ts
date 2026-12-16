import {
  type AllocationLine,
  type AllocationPolicy,
  type HolidayWindow,
  type ReasonCode,
  type ResolvedAllocationPolicy,
  type WarehouseState,
} from "./types.js";
import {
  computeUsableStock,
  evaluateWarehouseSchedule,
  type ScheduleEvaluation,
} from "./schedule.js";

export interface CandidateWarehouse {
  readonly warehouse: WarehouseState;
  readonly evaluation: ScheduleEvaluation;
  readonly usableStock: number;
}

export interface AllocationPlan {
  readonly requestedQuantity: number;
  readonly allocatedQuantity: number;
  readonly shortageQuantity: number;
  readonly status: "ALLOCATED" | "PARTIAL" | "REJECTED";
  readonly reason: ReasonCode;
  readonly lines: readonly AllocationLine[];
  readonly evaluations: readonly ScheduleEvaluation[];
}

export function resolveAllocationPolicy(policy?: AllocationPolicy): ResolvedAllocationPolicy {
  const splitAllowed = policy?.splitAllowed ?? true;
  return {
    splitAllowed,
    allowPartial: policy?.allowPartial ?? true,
    maxWarehouses: splitAllowed ? (policy?.maxWarehouses ?? null) : 1,
    minLineQty: policy?.minLineQty ?? 1,
    requiredRegion: policy?.requiredRegion ?? null,
    preferEarliestCutoff: policy?.preferEarliestCutoff ?? false,
  };
}

export function compareWarehouseIdAsc(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function sortCandidatesDeterministically(
  candidates: readonly CandidateWarehouse[],
  preferEarliestCutoff: boolean
): CandidateWarehouse[] {
  return [...candidates].sort((left, right) => {
    if (left.warehouse.priority !== right.warehouse.priority) {
      return left.warehouse.priority - right.warehouse.priority;
    }
    if (preferEarliestCutoff && left.evaluation.effectiveCutoffMinuteUtc !== right.evaluation.effectiveCutoffMinuteUtc) {
      return left.evaluation.effectiveCutoffMinuteUtc - right.evaluation.effectiveCutoffMinuteUtc;
    }
    return compareWarehouseIdAsc(left.warehouse.id, right.warehouse.id);
  });
}

function classifyZeroAllocationReason(
  evaluations: readonly ScheduleEvaluation[],
  warehouses: readonly WarehouseState[],
  policy: ResolvedAllocationPolicy,
  flags: { minLine: boolean; splitLimit: boolean; allOrNothing: boolean }
): ReasonCode {
  if (flags.allOrNothing) return "ALL_OR_NOTHING_UNMET";
  if (flags.splitLimit) return "SPLIT_LIMIT_EXCEEDED";
  if (flags.minLine) return "MIN_LINE_QTY_UNMET";
  if (evaluations.length === 0) return "NO_ELIGIBLE_WAREHOUSE";

  let hasHoliday = false;
  let hasPastCutoff = false;
  let hasNoUsable = false;
  let hasSafetyProtected = false;
  let hasInactive = false;
  const byId = new Map(warehouses.map((w) => [w.id, w]));

  for (const ev of evaluations) {
    if (ev.status === "NO_USABLE_STOCK") {
      hasNoUsable = true;
      const wh = byId.get(ev.warehouseId);
      if (wh !== undefined && wh.available > 0 && wh.safetyStock > 0) hasSafetyProtected = true;
    } else if (ev.status === "HOLIDAY_CLOSED") hasHoliday = true;
    else if (ev.status === "PAST_CUTOFF") hasPastCutoff = true;
    else if (ev.status === "INACTIVE") hasInactive = true;
  }

  if (hasSafetyProtected) return "SAFETY_STOCK_PROTECTED";
  if (hasNoUsable) return "INSUFFICIENT_STOCK";
  if (hasPastCutoff) return "PAST_CUTOFF";
  if (hasHoliday) return "HOLIDAY_CLOSED";
  if (policy.requiredRegion !== null) return "NO_ELIGIBLE_WAREHOUSE";
  if (hasInactive) return "WAREHOUSE_INACTIVE";
  return "NO_ELIGIBLE_WAREHOUSE";
}

function planSingleWarehouseFill(
  sorted: readonly CandidateWarehouse[],
  quantity: number,
  policy: ResolvedAllocationPolicy
): { readonly lines: AllocationLine[]; readonly allocated: number; readonly blockedByMinLine: boolean } {
  for (const cand of sorted) {
    if (cand.usableStock >= quantity && quantity >= policy.minLineQty) {
      return { lines: [{ warehouseId: cand.warehouse.id, quantity }], allocated: quantity, blockedByMinLine: false };
    }
  }
  if (!policy.allowPartial) return { lines: [], allocated: 0, blockedByMinLine: false };

  let bestPartial: CandidateWarehouse | null = null;
  let sawSubMin = false;
  for (const cand of sorted) {
    const take = Math.min(cand.usableStock, quantity);
    if (take < policy.minLineQty) {
      sawSubMin = true;
      continue;
    }
    if (bestPartial === null || cand.usableStock > bestPartial.usableStock) {
      bestPartial = cand;
    }
  }
  if (bestPartial === null) return { lines: [], allocated: 0, blockedByMinLine: sawSubMin };
  const take = Math.min(bestPartial.usableStock, quantity);
  return { lines: [{ warehouseId: bestPartial.warehouse.id, quantity: take }], allocated: take, blockedByMinLine: false };
}

function planMultiWarehouseSplit(
  sorted: readonly CandidateWarehouse[],
  quantity: number,
  policy: ResolvedAllocationPolicy
): {
  readonly lines: AllocationLine[];
  readonly allocated: number;
  readonly blockedByMinLine: boolean;
  readonly blockedBySplitLimit: boolean;
} {
  const lines: AllocationLine[] = [];
  let remaining = quantity;
  let blockedByMinLine = false;
  let blockedBySplitLimit = false;

  for (const cand of sorted) {
    if (remaining === 0) break;
    if (policy.maxWarehouses !== null && lines.length >= policy.maxWarehouses) {
      blockedBySplitLimit = true;
      break;
    }
    if (cand.usableStock < policy.minLineQty) {
      blockedByMinLine = true;
      continue;
    }
    let take = Math.min(cand.usableStock, remaining);
    if (take < policy.minLineQty) {
      blockedByMinLine = true;
      continue;
    }
    const leftover = remaining - take;
    if (leftover > 0 && leftover < policy.minLineQty) {
      const adjustedTake = remaining - policy.minLineQty;
      if (adjustedTake >= policy.minLineQty && adjustedTake <= cand.usableStock) {
        take = adjustedTake;
      }
    }
    lines.push({ warehouseId: cand.warehouse.id, quantity: take });
    remaining -= take;
  }
  return { lines, allocated: quantity - remaining, blockedByMinLine, blockedBySplitLimit };
}

export function planOrderAllocation(
  warehouses: readonly WarehouseState[],
  holidays: readonly HolidayWindow[],
  eventMinuteUtc: number,
  quantity: number,
  rawPolicy?: AllocationPolicy
): AllocationPlan {
  const policy = resolveAllocationPolicy(rawPolicy);
  const evaluations: ScheduleEvaluation[] = [];
  const eligibleCandidates: CandidateWarehouse[] = [];

  for (const warehouse of warehouses) {
    const evaluation = evaluateWarehouseSchedule(warehouse, eventMinuteUtc, holidays, policy.requiredRegion);
    evaluations.push(evaluation);
    if (evaluation.eligible) {
      const usableStock = computeUsableStock(warehouse);
      if (usableStock > 0) eligibleCandidates.push({ warehouse, evaluation, usableStock });
    }
  }

  if (eligibleCandidates.length === 0) {
    const reason = classifyZeroAllocationReason(evaluations, warehouses, policy, {
      minLine: false,
      splitLimit: false,
      allOrNothing: false,
    });
    return { requestedQuantity: quantity, allocatedQuantity: 0, shortageQuantity: quantity, status: "REJECTED", reason, lines: [], evaluations };
  }

  const sorted = sortCandidatesDeterministically(eligibleCandidates, policy.preferEarliestCutoff);
  let lines: AllocationLine[];
  let allocated: number;
  let blockedByMinLine = false;
  let blockedBySplitLimit = false;

  if (!policy.splitAllowed) {
    const single = planSingleWarehouseFill(sorted, quantity, policy);
    lines = single.lines;
    allocated = single.allocated;
    blockedByMinLine = single.blockedByMinLine;
  } else {
    const multi = planMultiWarehouseSplit(sorted, quantity, policy);
    lines = multi.lines;
    allocated = multi.allocated;
    blockedByMinLine = multi.blockedByMinLine;
    blockedBySplitLimit = multi.blockedBySplitLimit;
  }

  const shortage = quantity - allocated;
  if (shortage === 0) {
    return { requestedQuantity: quantity, allocatedQuantity: allocated, shortageQuantity: 0, status: "ALLOCATED", reason: "OK", lines, evaluations };
  }
  if (!policy.allowPartial) {
    const reason = classifyZeroAllocationReason(evaluations, warehouses, policy, {
      minLine: blockedByMinLine,
      splitLimit: blockedBySplitLimit,
      allOrNothing: true,
    });
    return { requestedQuantity: quantity, allocatedQuantity: 0, shortageQuantity: quantity, status: "REJECTED", reason, lines: [], evaluations };
  }
  if (allocated > 0) {
    return {
      requestedQuantity: quantity,
      allocatedQuantity: allocated,
      shortageQuantity: shortage,
      status: "PARTIAL",
      reason: blockedBySplitLimit ? "SPLIT_LIMIT_EXCEEDED" : "PARTIAL_STOCK",
      lines,
      evaluations,
    };
  }
  const reason = classifyZeroAllocationReason(evaluations, warehouses, policy, {
    minLine: blockedByMinLine,
    splitLimit: blockedBySplitLimit,
    allOrNothing: false,
  });
  return { requestedQuantity: quantity, allocatedQuantity: 0, shortageQuantity: quantity, status: "REJECTED", reason, lines: [], evaluations };
}

export function applyDirectAllocationLines(
  warehouseMap: ReadonlyMap<string, WarehouseState>,
  lines: readonly AllocationLine[]
): void {
  for (const line of lines) {
    const wh = warehouseMap.get(line.warehouseId);
    if (wh === undefined) throw new Error(`Warehouse not found during allocation commit: ${line.warehouseId}`);
    if (wh.available < line.quantity) {
      throw new Error(`Insufficient available stock on ${line.warehouseId}: need ${line.quantity}, have ${wh.available}`);
    }
  }
  for (const line of lines) {
    const wh = warehouseMap.get(line.warehouseId);
    if (wh !== undefined) {
      wh.available -= line.quantity;
      wh.netShipped += line.quantity;
    }
  }
}

export function sumAllocationLines(lines: readonly AllocationLine[]): number {
  let total = 0;
  for (const line of lines) total += line.quantity;
  return total;
}

export function mergeAllocationLines(
  existing: readonly AllocationLine[],
  incoming: readonly AllocationLine[]
): AllocationLine[] {
  const totals = new Map<string, number>();
  for (const line of existing) totals.set(line.warehouseId, (totals.get(line.warehouseId) ?? 0) + line.quantity);
  for (const line of incoming) totals.set(line.warehouseId, (totals.get(line.warehouseId) ?? 0) + line.quantity);
  const merged: AllocationLine[] = [];
  for (const warehouseId of Array.from(totals.keys()).sort(compareWarehouseIdAsc)) {
    const qty = totals.get(warehouseId) ?? 0;
    if (qty > 0) merged.push({ warehouseId, quantity: qty });
  }
  return merged;
}
