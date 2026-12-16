import {
  type AllocationLine,
  type AllocationPolicy,
  type HolidayWindow,
  type OrderEvent,
  type ValidationIssue,
  type ValidationResult,
  type WarehouseConfig,
} from "./types.js";

export const MINUTES_PER_DAY = 1440;
export const MAX_UTC_MINUTE = 525_960_000;
export const MAX_QTY = 1_000_000_000;

function isNonEmptyString(val: unknown): val is string {
  return typeof val === "string" && val.trim().length > 0;
}

export function isNonNegativeInt(val: unknown): val is number {
  return typeof val === "number" && Number.isInteger(val) && val >= 0 && val <= MAX_QTY;
}

export function isPositiveInt(val: unknown): val is number {
  return typeof val === "number" && Number.isInteger(val) && val > 0 && val <= MAX_QTY;
}

export function isValidUtcMinute(val: unknown): val is number {
  return typeof val === "number" && Number.isInteger(val) && val >= 0 && val <= MAX_UTC_MINUTE;
}

function addIssue(issues: ValidationIssue[], code: string, field: string, message: string): void {
  issues.push({ code, field, message });
}

export function validateWarehouseConfig(config: WarehouseConfig, index: number): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const p = `warehouses[${index}]`;
  if (!isNonEmptyString(config.id)) addIssue(issues, "INVALID_WAREHOUSE_ID", `${p}.id`, "Non-empty id required.");
  if (!isNonNegativeInt(config.initialStock)) addIssue(issues, "INVALID_STOCK", `${p}.initialStock`, "Non-negative integer stock required.");
  const mode = config.cutoffMode ?? "ABSOLUTE";
  if (mode !== "ABSOLUTE" && mode !== "DAILY") addIssue(issues, "INVALID_CUTOFF_MODE", `${p}.cutoffMode`, "Invalid cutoffMode.");
  if (!isValidUtcMinute(config.cutoffMinuteUtc)) {
    addIssue(issues, "INVALID_CUTOFF", `${p}.cutoffMinuteUtc`, "Valid UTC minute required.");
  } else if (mode === "DAILY" && config.cutoffMinuteUtc > MINUTES_PER_DAY) {
    addIssue(issues, "DAILY_CUTOFF_OUT_OF_RANGE", `${p}.cutoffMinuteUtc`, "Daily cutoff must be 0..1440.");
  }
  if (config.priority !== undefined && (!Number.isInteger(config.priority) || config.priority < 0)) {
    addIssue(issues, "INVALID_PRIORITY", `${p}.priority`, "Non-negative integer priority required.");
  }
  if (config.safetyStock !== undefined) {
    if (!isNonNegativeInt(config.safetyStock)) {
      addIssue(issues, "INVALID_SAFETY_STOCK", `${p}.safetyStock`, "Non-negative integer safetyStock required.");
    } else if (isNonNegativeInt(config.initialStock) && config.safetyStock > config.initialStock) {
      addIssue(issues, "SAFETY_STOCK_EXCEEDS_INITIAL", `${p}.safetyStock`, "safetyStock exceeds initialStock.");
    }
  }
  if (config.maxCapacity !== undefined) {
    if (!isNonNegativeInt(config.maxCapacity)) {
      addIssue(issues, "INVALID_CAPACITY", `${p}.maxCapacity`, "Non-negative integer maxCapacity required.");
    } else if (isNonNegativeInt(config.initialStock) && config.initialStock > config.maxCapacity) {
      addIssue(issues, "INITIAL_EXCEEDS_CAPACITY", `${p}.maxCapacity`, "initialStock exceeds maxCapacity.");
    }
  }
  if (config.region !== undefined && !isNonEmptyString(config.region)) {
    addIssue(issues, "INVALID_REGION", `${p}.region`, "Non-empty region required.");
  }
  return issues;
}

export function validateWarehouseList(configs: readonly WarehouseConfig[]): ValidationResult {
  const issues: ValidationIssue[] = [];
  if (configs.length === 0) {
    addIssue(issues, "EMPTY_WAREHOUSES", "warehouses", "At least one warehouse is required.");
    return { valid: false, issues };
  }
  const seen = new Set<string>();
  for (let i = 0; i < configs.length; i += 1) {
    const cfg = configs[i];
    issues.push(...validateWarehouseConfig(cfg, i));
    if (isNonEmptyString(cfg.id)) {
      if (seen.has(cfg.id)) {
        addIssue(issues, "DUPLICATE_WAREHOUSE_ID", `warehouses[${i}].id`, `Duplicate warehouse id: ${cfg.id}`);
      } else {
        seen.add(cfg.id);
      }
    }
  }
  return { valid: issues.length === 0, issues };
}

export function validateHolidayWindows(
  holidays: readonly HolidayWindow[],
  knownWarehouseIds?: ReadonlySet<string>
): ValidationResult {
  const issues: ValidationIssue[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < holidays.length; i += 1) {
    const h = holidays[i];
    const p = `holidays[${i}]`;
    if (!isNonEmptyString(h.id)) {
      addIssue(issues, "INVALID_HOLIDAY_ID", `${p}.id`, "Non-empty holiday id required.");
    } else if (seenIds.has(h.id)) {
      addIssue(issues, "DUPLICATE_HOLIDAY_ID", `${p}.id`, `Duplicate holiday id: ${h.id}`);
    } else {
      seenIds.add(h.id);
    }
    if (!isValidUtcMinute(h.startMinuteUtc)) addIssue(issues, "INVALID_HOLIDAY_START", `${p}.startMinuteUtc`, "Valid startMinuteUtc required.");
    if (!isValidUtcMinute(h.endMinuteUtc)) addIssue(issues, "INVALID_HOLIDAY_END", `${p}.endMinuteUtc`, "Valid endMinuteUtc required.");
    if (isValidUtcMinute(h.startMinuteUtc) && isValidUtcMinute(h.endMinuteUtc) && h.endMinuteUtc <= h.startMinuteUtc) {
      addIssue(issues, "INVALID_HOLIDAY_RANGE", p, "endMinuteUtc must exceed startMinuteUtc.");
    }
    if (h.overrideCutoffMinuteUtc !== undefined && !isValidUtcMinute(h.overrideCutoffMinuteUtc)) {
      addIssue(issues, "INVALID_OVERRIDE_CUTOFF", `${p}.overrideCutoffMinuteUtc`, "Valid overrideCutoffMinuteUtc required.");
    }
    if (h.warehouseIds !== undefined) {
      if (h.warehouseIds.length === 0) addIssue(issues, "EMPTY_HOLIDAY_SCOPE", `${p}.warehouseIds`, "warehouseIds cannot be empty.");
      for (let j = 0; j < h.warehouseIds.length; j += 1) {
        const wid = h.warehouseIds[j];
        if (!isNonEmptyString(wid)) addIssue(issues, "INVALID_WAREHOUSE_ID", `${p}.warehouseIds[${j}]`, "Non-empty warehouseId required.");
        else if (knownWarehouseIds !== undefined && !knownWarehouseIds.has(wid)) {
          addIssue(issues, "UNKNOWN_WAREHOUSE_ID", `${p}.warehouseIds[${j}]`, `Unknown warehouse id: ${wid}`);
        }
      }
    }
  }
  return { valid: issues.length === 0, issues };
}

export function validatePolicy(policy: AllocationPolicy | undefined, prefix: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (policy === undefined) return issues;
  if (policy.maxWarehouses !== undefined && !isPositiveInt(policy.maxWarehouses)) {
    addIssue(issues, "INVALID_MAX_WAREHOUSES", `${prefix}.maxWarehouses`, "Positive integer maxWarehouses required.");
  }
  if (policy.minLineQty !== undefined && !isPositiveInt(policy.minLineQty)) {
    addIssue(issues, "INVALID_MIN_LINE_QTY", `${prefix}.minLineQty`, "Positive integer minLineQty required.");
  }
  if (policy.splitAllowed === false && policy.maxWarehouses !== undefined && policy.maxWarehouses > 1) {
    addIssue(issues, "CONFLICTING_SPLIT_POLICY", `${prefix}.maxWarehouses`, "maxWarehouses > 1 invalid when splitAllowed is false.");
  }
  if (policy.requiredRegion !== undefined && !isNonEmptyString(policy.requiredRegion)) {
    addIssue(issues, "INVALID_REQUIRED_REGION", `${prefix}.requiredRegion`, "Non-empty requiredRegion required.");
  }
  return issues;
}

function validateOverrideLines(lines: readonly AllocationLine[], prefix: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!isNonEmptyString(line.warehouseId)) addIssue(issues, "INVALID_WAREHOUSE_ID", `${prefix}[${i}].warehouseId`, "Non-empty warehouseId required.");
    else if (seen.has(line.warehouseId)) addIssue(issues, "DUPLICATE_OVERRIDE_WAREHOUSE", `${prefix}[${i}].warehouseId`, "Duplicate override warehouse.");
    else seen.add(line.warehouseId);
    if (!isPositiveInt(line.quantity)) addIssue(issues, "INVALID_OVERRIDE_QTY", `${prefix}[${i}].quantity`, "Positive override quantity required.");
  }
  return issues;
}

export function validateEvent(event: OrderEvent): ValidationResult {
  const issues: ValidationIssue[] = [];
  if (!isNonEmptyString(event.eventId)) addIssue(issues, "INVALID_EVENT_ID", "eventId", "Non-empty eventId required.");
  if (!isValidUtcMinute(event.eventMinuteUtc)) addIssue(issues, "INVALID_EVENT_MINUTE", "eventMinuteUtc", "Valid UTC minute required.");
  if (event.sequence !== undefined && !isNonNegativeInt(event.sequence)) addIssue(issues, "INVALID_SEQUENCE", "sequence", "Non-negative sequence required.");

  switch (event.kind) {
    case "ALLOCATE":
      if (!isNonEmptyString(event.orderId)) addIssue(issues, "INVALID_ORDER_ID", "orderId", "Non-empty orderId required.");
      if (!isPositiveInt(event.quantity)) addIssue(issues, "INVALID_QUANTITY", "quantity", "Positive integer quantity required.");
      issues.push(...validatePolicy(event.policy, "policy"));
      break;
    case "RESERVE":
      if (!isNonEmptyString(event.reservationId)) addIssue(issues, "INVALID_RESERVATION_ID", "reservationId", "Non-empty reservationId required.");
      if (!isNonEmptyString(event.orderId)) addIssue(issues, "INVALID_ORDER_ID", "orderId", "Non-empty orderId required.");
      if (!isPositiveInt(event.quantity)) addIssue(issues, "INVALID_QUANTITY", "quantity", "Positive integer quantity required.");
      if (!isPositiveInt(event.ttlMinutes)) addIssue(issues, "INVALID_TTL", "ttlMinutes", "Positive integer ttlMinutes required.");
      issues.push(...validatePolicy(event.policy, "policy"));
      break;
    case "CONFIRM_RESERVATION":
      if (!isNonEmptyString(event.reservationId)) addIssue(issues, "INVALID_RESERVATION_ID", "reservationId", "Non-empty reservationId required.");
      break;
    case "RELEASE_RESERVATION":
      if (!isNonEmptyString(event.reservationId)) addIssue(issues, "INVALID_RESERVATION_ID", "reservationId", "Non-empty reservationId required.");
      if (event.quantity !== undefined && !isPositiveInt(event.quantity)) addIssue(issues, "INVALID_QUANTITY", "quantity", "Positive release quantity required.");
      break;
    case "CANCEL":
      if (!isNonEmptyString(event.orderId)) addIssue(issues, "INVALID_ORDER_ID", "orderId", "Non-empty orderId required.");
      if (!isPositiveInt(event.quantity)) addIssue(issues, "INVALID_QUANTITY", "quantity", "Positive cancel quantity required.");
      if (event.damagedQuantity !== undefined) {
        if (!isNonNegativeInt(event.damagedQuantity)) addIssue(issues, "INVALID_DAMAGED_QTY", "damagedQuantity", "Non-negative damagedQuantity required.");
        else if (isPositiveInt(event.quantity) && event.damagedQuantity > event.quantity) {
          addIssue(issues, "DAMAGED_EXCEEDS_CANCEL", "damagedQuantity", "damagedQuantity exceeds cancel quantity.");
        }
      }
      if (event.warehouseOverrides !== undefined) {
        issues.push(...validateOverrideLines(event.warehouseOverrides, "warehouseOverrides"));
        if (isPositiveInt(event.quantity)) {
          const sum = event.warehouseOverrides.reduce((acc, item) => acc + item.quantity, 0);
          if (sum !== event.quantity) addIssue(issues, "OVERRIDE_SUM_MISMATCH", "warehouseOverrides", "Override sum must equal cancel quantity.");
        }
      }
      break;
    case "RESTOCK":
      if (!isNonEmptyString(event.orderId)) addIssue(issues, "INVALID_ORDER_ID", "orderId", "Non-empty orderId required.");
      if (!isNonEmptyString(event.warehouseId)) addIssue(issues, "INVALID_WAREHOUSE_ID", "warehouseId", "Non-empty warehouseId required.");
      if (!isPositiveInt(event.quantity)) addIssue(issues, "INVALID_QUANTITY", "quantity", "Positive restock quantity required.");
      break;
    case "EXPIRE_RESERVATIONS":
      break;
    default:
      addIssue(issues, "UNKNOWN_EVENT_KIND", "kind", "Unsupported event kind.");
  }
  return { valid: issues.length === 0, issues };
}
