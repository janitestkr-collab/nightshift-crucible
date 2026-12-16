import { createHash } from "node:crypto";
import { makeEventDecision, type DedupStats, type EventDecision, type OrderEvent } from "./types.js";

export type DedupCheckResult =
  | { readonly action: "PROCESS"; readonly fingerprint: string }
  | { readonly action: "EXACT_REPLAY"; readonly decision: EventDecision; readonly fingerprint: string }
  | { readonly action: "CONFLICT"; readonly expectedFingerprint: string; readonly actualFingerprint: string }
  | { readonly action: "STALE_SEQUENCE"; readonly lastSequence: number; readonly receivedSequence: number };

interface DedupEntry {
  readonly eventId: string;
  readonly fingerprint: string;
  readonly decision: EventDecision;
  readonly recordedMinuteUtc: number;
}

export function canonicalizeValue(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeValue(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeValue(record[k])}`).join(",")}}`;
  }
  return "null";
}

export function computeEventFingerprint(event: OrderEvent): string {
  return createHash("sha256").update(canonicalizeValue(event), "utf8").digest("hex");
}

function extractOrderKey(event: OrderEvent): string | null {
  switch (event.kind) {
    case "ALLOCATE":
    case "RESERVE":
    case "CANCEL":
    case "RESTOCK":
      return event.orderId;
    case "CONFIRM_RESERVATION":
    case "RELEASE_RESERVATION":
      return `res:${event.reservationId}`;
    case "EXPIRE_RESERVATIONS":
      return null;
  }
}

export function cloneDecisionAsReplay(original: EventDecision): EventDecision {
  return {
    ...original,
    duplicate: true,
    lines: original.lines.map((line) => ({ warehouseId: line.warehouseId, quantity: line.quantity })),
    affectedIds: [...original.affectedIds],
    ...(original.validationIssues !== undefined ? { validationIssues: [...original.validationIssues] } : {}),
  };
}

export class DedupLedger {
  private readonly entries = new Map<string, DedupEntry>();
  private readonly lastSequenceByEntity = new Map<string, number>();
  private uniqueAccepted = 0;
  private exactReplays = 0;
  private conflictingDuplicates = 0;
  private staleSequences = 0;

  public inspect(event: OrderEvent): DedupCheckResult {
    const fingerprint = computeEventFingerprint(event);
    const existing = this.entries.get(event.eventId);
    if (existing !== undefined) {
      if (existing.fingerprint === fingerprint) {
        this.exactReplays += 1;
        return { action: "EXACT_REPLAY", decision: cloneDecisionAsReplay(existing.decision), fingerprint };
      }
      this.conflictingDuplicates += 1;
      return { action: "CONFLICT", expectedFingerprint: existing.fingerprint, actualFingerprint: fingerprint };
    }

    const entityKey = extractOrderKey(event);
    if (entityKey !== null && event.sequence !== undefined) {
      const prevSeq = this.lastSequenceByEntity.get(entityKey);
      if (prevSeq !== undefined && event.sequence <= prevSeq) {
        this.staleSequences += 1;
        return { action: "STALE_SEQUENCE", lastSequence: prevSeq, receivedSequence: event.sequence };
      }
    }
    return { action: "PROCESS", fingerprint };
  }

  public record(event: OrderEvent, fingerprint: string, decision: EventDecision): void {
    this.entries.set(event.eventId, {
      eventId: event.eventId,
      fingerprint,
      decision: {
        ...decision,
        lines: decision.lines.map((line) => ({ warehouseId: line.warehouseId, quantity: line.quantity })),
        affectedIds: [...decision.affectedIds],
      },
      recordedMinuteUtc: event.eventMinuteUtc,
    });
    this.uniqueAccepted += 1;
    const entityKey = extractOrderKey(event);
    if (entityKey !== null && event.sequence !== undefined) {
      const prevSeq = this.lastSequenceByEntity.get(entityKey);
      if (prevSeq === undefined || event.sequence > prevSeq) {
        this.lastSequenceByEntity.set(entityKey, event.sequence);
      }
    }
  }

  public hasEvent(eventId: string): boolean {
    return this.entries.has(eventId);
  }

  public getDecision(eventId: string): EventDecision | null {
    const entry = this.entries.get(eventId);
    if (entry === undefined) return null;
    return cloneDecisionAsReplay(entry.decision);
  }

  public getLastSequence(entityKey: string): number | null {
    const seq = this.lastSequenceByEntity.get(entityKey);
    return seq !== undefined ? seq : null;
  }

  public countEntriesInWindow(startMinuteUtc: number, endMinuteUtc: number): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.recordedMinuteUtc >= startMinuteUtc && entry.recordedMinuteUtc < endMinuteUtc) {
        count += 1;
      }
    }
    return count;
  }

  public getStats(): DedupStats {
    return {
      uniqueAccepted: this.uniqueAccepted,
      exactReplays: this.exactReplays,
      conflictingDuplicates: this.conflictingDuplicates,
      staleSequences: this.staleSequences,
    };
  }
}

export function buildConflictDecision(event: OrderEvent): EventDecision {
  const qty = "quantity" in event && event.quantity !== undefined ? event.quantity : 0;
  return makeEventDecision(event, {
    orderId: "orderId" in event ? event.orderId : null,
    reservationId: "reservationId" in event ? event.reservationId : null,
    status: "REJECTED",
    reason: "CONFLICTING_DUPLICATE_EVENT",
    duplicate: true,
    requestedQuantity: qty,
  });
}

export function buildStaleSequenceDecision(event: OrderEvent): EventDecision {
  const qty = "quantity" in event && event.quantity !== undefined ? event.quantity : 0;
  return makeEventDecision(event, {
    orderId: "orderId" in event ? event.orderId : null,
    reservationId: "reservationId" in event ? event.reservationId : null,
    status: "REJECTED",
    reason: "STALE_SEQUENCE",
    requestedQuantity: qty,
  });
}
