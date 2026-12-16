import {
  makeEventDecision,
  type AllocateEvent,
  type CancellationRecord,
  type EngineSnapshot,
  type EventDecision,
  type HolidayWindow,
  type OrderEvent,
  type OrderRecord,
  type ReconciliationReport,
  type ReservationRecord,
  type WarehouseConfig,
  type WarehouseState,
} from "./types.js";
import { validateEvent, validateHolidayWindows, validateWarehouseList } from "./validation.js";
import { buildConflictDecision, buildStaleSequenceDecision, DedupLedger } from "./dedup.js";
import { applyDirectAllocationLines, compareWarehouseIdAsc, planOrderAllocation } from "./allocation.js";
import {
  confirmReservation,
  createReservation,
  expireReservations,
  releaseReservation,
  type ReservationContext,
} from "./reservation.js";
import { cancelOrder, restockOrder, type CancellationContext } from "./cancellation.js";
import { reconcileLedger } from "./reconciliation.js";

export interface FulfillmentEngineOptions {
  readonly warehouses: readonly WarehouseConfig[];
  readonly holidays?: readonly HolidayWindow[];
  readonly autoExpireBeforeAllocation?: boolean;
}

export interface BatchRunResult {
  readonly decisions: readonly EventDecision[];
  readonly snapshot: EngineSnapshot;
}

export function initializeWarehouseState(config: WarehouseConfig): WarehouseState {
  return {
    id: config.id,
    initialStock: config.initialStock,
    available: config.initialStock,
    reserved: 0,
    netShipped: 0,
    quarantined: 0,
    cutoffMinuteUtc: config.cutoffMinuteUtc,
    cutoffMode: config.cutoffMode ?? "ABSOLUTE",
    priority: config.priority ?? 0,
    safetyStock: config.safetyStock ?? 0,
    active: config.active ?? true,
    region: config.region ?? null,
    maxCapacity: config.maxCapacity ?? null,
  };
}

export class FulfillmentEngine {
  private readonly warehouses = new Map<string, WarehouseState>();
  private readonly holidays: readonly HolidayWindow[];
  private readonly orders = new Map<string, OrderRecord>();
  private readonly reservations = new Map<string, ReservationRecord>();
  private readonly cancellations: CancellationRecord[] = [];
  private readonly dedup = new DedupLedger();
  private readonly autoExpireBeforeAllocation: boolean;

  constructor(options: FulfillmentEngineOptions) {
    const whValidation = validateWarehouseList(options.warehouses);
    if (!whValidation.valid) {
      throw new Error(`Invalid warehouse configuration: ${whValidation.issues.map((i) => `${i.field}: ${i.message}`).join("; ")}`);
    }

    const knownIds = new Set<string>();
    for (const cfg of [...options.warehouses].sort((a, b) => compareWarehouseIdAsc(a.id, b.id))) {
      this.warehouses.set(cfg.id, initializeWarehouseState(cfg));
      knownIds.add(cfg.id);
    }

    const holidays = options.holidays ?? [];
    const holValidation = validateHolidayWindows(holidays, knownIds);
    if (!holValidation.valid) {
      throw new Error(`Invalid holiday configuration: ${holValidation.issues.map((i) => `${i.field}: ${i.message}`).join("; ")}`);
    }
    this.holidays = [...holidays].sort((a, b) => compareWarehouseIdAsc(a.id, b.id));
    this.autoExpireBeforeAllocation = options.autoExpireBeforeAllocation ?? false;
  }

  public processEvent(event: OrderEvent): EventDecision {
    const validation = validateEvent(event);
    if (!validation.valid) {
      const qty = "quantity" in event && typeof event.quantity === "number" ? event.quantity : 0;
      return makeEventDecision(
        { eventId: typeof event.eventId === "string" ? event.eventId : "", kind: event.kind },
        {
          orderId: "orderId" in event && typeof event.orderId === "string" ? event.orderId : null,
          reservationId: "reservationId" in event && typeof event.reservationId === "string" ? event.reservationId : null,
          status: "REJECTED",
          reason: "INVALID_EVENT",
          requestedQuantity: qty,
          validationIssues: validation.issues,
        }
      );
    }

    const dedupCheck = this.dedup.inspect(event);
    if (dedupCheck.action === "EXACT_REPLAY") return dedupCheck.decision;
    if (dedupCheck.action === "CONFLICT") return buildConflictDecision(event);
    if (dedupCheck.action === "STALE_SEQUENCE") return buildStaleSequenceDecision(event);

    if (this.autoExpireBeforeAllocation && (event.kind === "ALLOCATE" || event.kind === "RESERVE")) {
      expireReservations(this.getReservationContext(), {
        eventId: `__auto_expire_${event.eventId}`,
        kind: "EXPIRE_RESERVATIONS",
        eventMinuteUtc: event.eventMinuteUtc,
      });
    }

    const decision = this.dispatchEvent(event);
    this.dedup.record(event, dedupCheck.fingerprint, decision);
    return decision;
  }

  public processBatch(events: readonly OrderEvent[]): BatchRunResult {
    const decisions = events.map((event) => this.processEvent(event));
    return { decisions, snapshot: this.getSnapshot() };
  }

  public reconcile(): ReconciliationReport {
    return reconcileLedger(
      Array.from(this.warehouses.values()),
      Array.from(this.orders.values()),
      Array.from(this.reservations.values())
    );
  }

  public getSnapshot(): EngineSnapshot {
    const warehouses = Array.from(this.warehouses.values())
      .sort((a, b) => compareWarehouseIdAsc(a.id, b.id))
      .map((w) => ({ ...w }));
    const orders = Array.from(this.orders.values())
      .sort((a, b) => compareWarehouseIdAsc(a.orderId, b.orderId))
      .map((o) => ({
        ...o,
        pendingRestockByWarehouse: { ...o.pendingRestockByWarehouse },
        activeLines: o.activeLines.map((line) => ({ ...line })),
      }));
    const reservations = Array.from(this.reservations.values())
      .sort((a, b) => compareWarehouseIdAsc(a.reservationId, b.reservationId))
      .map((r) => ({ ...r, lines: r.lines.map((line) => ({ ...line })) }));
    const cancellations = this.cancellations.map((c) => ({ ...c, lines: c.lines.map((line) => ({ ...line })) }));
    return {
      warehouses,
      orders,
      reservations,
      cancellations,
      reconciliation: this.reconcile(),
      dedupStats: this.dedup.getStats(),
    };
  }

  private getReservationContext(): ReservationContext {
    return { warehouses: this.warehouses, holidays: this.holidays, orders: this.orders, reservations: this.reservations };
  }

  private getCancellationContext(): CancellationContext {
    return { warehouses: this.warehouses, orders: this.orders, cancellations: this.cancellations };
  }

  private dispatchEvent(event: OrderEvent): EventDecision {
    switch (event.kind) {
      case "ALLOCATE":
        return this.handleAllocate(event);
      case "RESERVE":
        return createReservation(this.getReservationContext(), event);
      case "CONFIRM_RESERVATION":
        return confirmReservation(this.getReservationContext(), event);
      case "RELEASE_RESERVATION":
        return releaseReservation(this.getReservationContext(), event);
      case "CANCEL":
        return cancelOrder(this.getCancellationContext(), event);
      case "RESTOCK":
        return restockOrder(this.getCancellationContext(), event);
      case "EXPIRE_RESERVATIONS":
        return expireReservations(this.getReservationContext(), event);
    }
  }

  private handleAllocate(event: AllocateEvent): EventDecision {
    if (this.orders.has(event.orderId)) {
      return makeEventDecision(event, { orderId: event.orderId, status: "REJECTED", reason: "ORDER_ALREADY_EXISTS", requestedQuantity: event.quantity });
    }

    const plan = planOrderAllocation(Array.from(this.warehouses.values()), this.holidays, event.eventMinuteUtc, event.quantity, event.policy);
    if (plan.allocatedQuantity > 0) {
      applyDirectAllocationLines(this.warehouses, plan.lines);
      this.orders.set(event.orderId, {
        orderId: event.orderId,
        requestedQuantity: event.quantity,
        allocatedQuantity: plan.allocatedQuantity,
        canceledQuantity: 0,
        restockedQuantity: 0,
        quarantinedQuantity: 0,
        pendingRestockByWarehouse: {},
        activeLines: plan.lines.map((line) => ({ warehouseId: line.warehouseId, quantity: line.quantity })),
        createdMinuteUtc: event.eventMinuteUtc,
        lastUpdatedMinuteUtc: event.eventMinuteUtc,
        status: plan.shortageQuantity === 0 ? "ALLOCATED" : "PARTIAL",
      });
    }

    return makeEventDecision(event, {
      orderId: event.orderId,
      status: plan.status,
      reason: plan.reason,
      requestedQuantity: event.quantity,
      appliedQuantity: plan.allocatedQuantity,
      shortageQuantity: plan.shortageQuantity,
      lines: plan.lines.map((line) => ({ warehouseId: line.warehouseId, quantity: line.quantity })),
      affectedIds: plan.allocatedQuantity > 0 ? [event.orderId] : [],
    });
  }
}

export function runFulfillmentBatch(options: FulfillmentEngineOptions, events: readonly OrderEvent[]): BatchRunResult {
  const engine = new FulfillmentEngine(options);
  return engine.processBatch(events);
}
