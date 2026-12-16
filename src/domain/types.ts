export type CutoffMode = "ABSOLUTE" | "DAILY";
export type EventKind =
  | "ALLOCATE" | "RESERVE" | "CONFIRM_RESERVATION" | "RELEASE_RESERVATION"
  | "CANCEL" | "RESTOCK" | "EXPIRE_RESERVATIONS";
export type DecisionStatus =
  | "ALLOCATED" | "PARTIAL" | "RESERVED" | "CONFIRMED"
  | "RELEASED" | "CANCELED" | "RESTOCKED" | "EXPIRED" | "REJECTED";
export type ReasonCode =
  | "OK" | "PARTIAL_STOCK" | "INSUFFICIENT_STOCK" | "PAST_CUTOFF" | "HOLIDAY_CLOSED"
  | "WAREHOUSE_INACTIVE" | "ALL_OR_NOTHING_UNMET" | "SPLIT_LIMIT_EXCEEDED"
  | "MIN_LINE_QTY_UNMET" | "SAFETY_STOCK_PROTECTED" | "NO_ELIGIBLE_WAREHOUSE"
  | "INVALID_EVENT" | "DUPLICATE_REPLAY" | "CONFLICTING_DUPLICATE_EVENT" | "STALE_SEQUENCE"
  | "RESERVATION_NOT_FOUND" | "RESERVATION_ALREADY_CLOSED" | "RESERVATION_EXPIRED"
  | "EXCEEDS_RESERVED_QTY" | "ORDER_NOT_FOUND" | "ORDER_ALREADY_EXISTS"
  | "EXCEEDS_ALLOCATED_QTY" | "EXCEEDS_CANCELED_QTY" | "WAREHOUSE_NOT_FOUND"
  | "NO_EXPIRED_RESERVATIONS";
export type WarehouseEligibilityStatus =
  | "ELIGIBLE" | "INACTIVE" | "HOLIDAY_CLOSED" | "PAST_CUTOFF" | "NO_USABLE_STOCK" | "REGION_MISMATCH";

export interface WarehouseConfig {
  readonly id: string;
  readonly initialStock: number;
  readonly cutoffMinuteUtc: number;
  readonly cutoffMode?: CutoffMode;
  readonly priority?: number;
  readonly safetyStock?: number;
  readonly active?: boolean;
  readonly region?: string;
  readonly maxCapacity?: number;
}

export interface WarehouseState {
  readonly id: string;
  readonly initialStock: number;
  available: number;
  reserved: number;
  netShipped: number;
  quarantined: number;
  readonly cutoffMinuteUtc: number;
  readonly cutoffMode: CutoffMode;
  readonly priority: number;
  readonly safetyStock: number;
  readonly active: boolean;
  readonly region: string | null;
  readonly maxCapacity: number | null;
}

export interface HolidayWindow {
  readonly id: string;
  readonly startMinuteUtc: number;
  readonly endMinuteUtc: number;
  readonly warehouseIds?: readonly string[];
  readonly overrideCutoffMinuteUtc?: number;
  readonly reason?: string;
}

export interface AllocationPolicy {
  readonly splitAllowed?: boolean;
  readonly allowPartial?: boolean;
  readonly maxWarehouses?: number;
  readonly minLineQty?: number;
  readonly requiredRegion?: string;
  readonly preferEarliestCutoff?: boolean;
}

export interface ResolvedAllocationPolicy {
  readonly splitAllowed: boolean;
  readonly allowPartial: boolean;
  readonly maxWarehouses: number | null;
  readonly minLineQty: number;
  readonly requiredRegion: string | null;
  readonly preferEarliestCutoff: boolean;
}

export interface AllocationLine {
  readonly warehouseId: string;
  readonly quantity: number;
}

interface BaseEvent {
  readonly eventId: string;
  readonly kind: EventKind;
  readonly eventMinuteUtc: number;
  readonly sequence?: number;
}

export interface AllocateEvent extends BaseEvent {
  readonly kind: "ALLOCATE";
  readonly orderId: string;
  readonly quantity: number;
  readonly policy?: AllocationPolicy;
}

export interface ReserveEvent extends BaseEvent {
  readonly kind: "RESERVE";
  readonly reservationId: string;
  readonly orderId: string;
  readonly quantity: number;
  readonly ttlMinutes: number;
  readonly policy?: AllocationPolicy;
}

export interface ConfirmReservationEvent extends BaseEvent {
  readonly kind: "CONFIRM_RESERVATION";
  readonly reservationId: string;
  readonly enforceCutoff?: boolean;
}

export interface ReleaseReservationEvent extends BaseEvent {
  readonly kind: "RELEASE_RESERVATION";
  readonly reservationId: string;
  readonly quantity?: number;
}

export interface CancelEvent extends BaseEvent {
  readonly kind: "CANCEL";
  readonly orderId: string;
  readonly quantity: number;
  readonly damagedQuantity?: number;
  readonly restockImmediately?: boolean;
  readonly warehouseOverrides?: readonly AllocationLine[];
}

export interface RestockEvent extends BaseEvent {
  readonly kind: "RESTOCK";
  readonly orderId: string;
  readonly warehouseId: string;
  readonly quantity: number;
  readonly fromQuarantine?: boolean;
}

export interface ExpireReservationsEvent extends BaseEvent {
  readonly kind: "EXPIRE_RESERVATIONS";
}

export type OrderEvent =
  | AllocateEvent | ReserveEvent | ConfirmReservationEvent | ReleaseReservationEvent
  | CancelEvent | RestockEvent | ExpireReservationsEvent;

export interface OrderRecord {
  readonly orderId: string;
  readonly requestedQuantity: number;
  allocatedQuantity: number;
  canceledQuantity: number;
  restockedQuantity: number;
  quarantinedQuantity: number;
  pendingRestockByWarehouse: Record<string, number>;
  activeLines: AllocationLine[];
  readonly createdMinuteUtc: number;
  lastUpdatedMinuteUtc: number;
  status: "ALLOCATED" | "PARTIAL" | "CANCELED" | "PARTIALLY_CANCELED";
}

export type ReservationStatus = "ACTIVE" | "CONFIRMED" | "RELEASED" | "EXPIRED";

export interface ReservationRecord {
  readonly reservationId: string;
  readonly orderId: string;
  readonly initialQuantity: number;
  remainingQuantity: number;
  lines: AllocationLine[];
  readonly createdMinuteUtc: number;
  expiresAtMinuteUtc: number;
  status: ReservationStatus;
}

export interface CancellationRecord {
  readonly eventId: string;
  readonly orderId: string;
  readonly canceledQuantity: number;
  readonly restockedQuantity: number;
  readonly quarantinedQuantity: number;
  readonly pendingRestockQuantity: number;
  readonly lines: readonly AllocationLine[];
  readonly minuteUtc: number;
}

export interface ValidationIssue {
  readonly code: string;
  readonly field: string;
  readonly message: string;
}

export interface ValidationResult {
  readonly valid: boolean;
  readonly issues: readonly ValidationIssue[];
}

export interface EventDecision {
  readonly eventId: string;
  readonly kind: EventKind;
  readonly orderId: string | null;
  readonly reservationId: string | null;
  readonly status: DecisionStatus;
  readonly reason: ReasonCode;
  readonly duplicate: boolean;
  readonly requestedQuantity: number;
  readonly appliedQuantity: number;
  readonly shortageQuantity: number;
  readonly lines: readonly AllocationLine[];
  readonly affectedIds: readonly string[];
  readonly validationIssues?: readonly ValidationIssue[];
}

export interface WarehouseBalance {
  readonly warehouseId: string;
  readonly initialStock: number;
  readonly available: number;
  readonly reserved: number;
  readonly netShipped: number;
  readonly quarantined: number;
  readonly accountedTotal: number;
  readonly delta: number;
  readonly balanced: boolean;
}

export interface ReconciliationIssue {
  readonly scope: "WAREHOUSE" | "RESERVATION" | "ORDER" | "LEDGER";
  readonly entityId: string;
  readonly code: string;
  readonly expected: number;
  readonly actual: number;
  readonly message: string;
}

export interface ReconciliationReport {
  readonly ok: boolean;
  readonly balances: readonly WarehouseBalance[];
  readonly issues: readonly ReconciliationIssue[];
  readonly totalInitialStock: number;
  readonly totalAvailable: number;
  readonly totalReserved: number;
  readonly totalNetShipped: number;
  readonly totalQuarantined: number;
}

export interface DedupStats {
  readonly uniqueAccepted: number;
  readonly exactReplays: number;
  readonly conflictingDuplicates: number;
  readonly staleSequences: number;
}

export interface EngineSnapshot {
  readonly warehouses: readonly WarehouseState[];
  readonly orders: readonly OrderRecord[];
  readonly reservations: readonly ReservationRecord[];
  readonly cancellations: readonly CancellationRecord[];
  readonly reconciliation: ReconciliationReport;
  readonly dedupStats: DedupStats;
}

export function makeEventDecision(
  event: Pick<OrderEvent, "eventId" | "kind">,
  fields: {
    orderId?: string | null;
    reservationId?: string | null;
    status: DecisionStatus;
    reason: ReasonCode;
    duplicate?: boolean;
    requestedQuantity?: number;
    appliedQuantity?: number;
    shortageQuantity?: number;
    lines?: readonly AllocationLine[];
    affectedIds?: readonly string[];
    validationIssues?: readonly ValidationIssue[];
  }
): EventDecision {
  const req = fields.requestedQuantity ?? 0;
  const app = fields.appliedQuantity ?? 0;
  return {
    eventId: event.eventId,
    kind: event.kind,
    orderId: fields.orderId ?? null,
    reservationId: fields.reservationId ?? null,
    status: fields.status,
    reason: fields.reason,
    duplicate: fields.duplicate ?? false,
    requestedQuantity: req,
    appliedQuantity: app,
    shortageQuantity: fields.shortageQuantity ?? req - app,
    lines: fields.lines ?? [],
    affectedIds: fields.affectedIds ?? [],
    ...(fields.validationIssues !== undefined ? { validationIssues: fields.validationIssues } : {}),
  };
}
