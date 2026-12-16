import {
  type HolidayWindow,
  type WarehouseEligibilityStatus,
  type WarehouseState,
} from "./types.js";
import { MINUTES_PER_DAY } from "./validation.js";

export interface ScheduleEvaluation {
  readonly warehouseId: string;
  readonly eligible: boolean;
  readonly status: WarehouseEligibilityStatus;
  readonly effectiveCutoffMinuteUtc: number;
  readonly minutesUntilCutoff: number;
  readonly matchedHolidayId: string | null;
}

export function utcDayIndex(minuteUtc: number): number {
  return Math.floor(minuteUtc / MINUTES_PER_DAY);
}

export function utcDayStart(minuteUtc: number): number {
  return utcDayIndex(minuteUtc) * MINUTES_PER_DAY;
}

export function minuteOfUtcDay(minuteUtc: number): number {
  return minuteUtc - utcDayStart(minuteUtc);
}

export function isBeforeCutoffUtc(orderMinuteUtc: number, cutoffMinuteUtc: number): boolean {
  return orderMinuteUtc < cutoffMinuteUtc;
}

export function holidayAppliesToWarehouse(holiday: HolidayWindow, warehouseId: string): boolean {
  if (holiday.warehouseIds === undefined) {
    return true;
  }
  return holiday.warehouseIds.includes(warehouseId);
}

export function isWithinHolidayWindow(minuteUtc: number, holiday: HolidayWindow): boolean {
  return minuteUtc >= holiday.startMinuteUtc && minuteUtc < holiday.endMinuteUtc;
}

export function findActiveHolidays(
  minuteUtc: number,
  warehouseId: string,
  holidays: readonly HolidayWindow[]
): HolidayWindow[] {
  const matched: HolidayWindow[] = [];
  for (const holiday of holidays) {
    if (holidayAppliesToWarehouse(holiday, warehouseId) && isWithinHolidayWindow(minuteUtc, holiday)) {
      matched.push(holiday);
    }
  }
  return matched.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function computeOverrideCandidateCutoff(
  warehouse: WarehouseState,
  eventMinuteUtc: number,
  holiday: HolidayWindow
): number {
  const overrideCutoff = holiday.overrideCutoffMinuteUtc!;
  return warehouse.cutoffMode === "DAILY" && overrideCutoff <= MINUTES_PER_DAY
    ? utcDayStart(eventMinuteUtc) + overrideCutoff
    : overrideCutoff;
}

export function resolveEffectiveCutoffMinute(
  warehouse: WarehouseState,
  eventMinuteUtc: number,
  activeHolidays: readonly HolidayWindow[]
): { readonly effectiveCutoff: number; readonly blackoutHolidayId: string | null; readonly overrideHolidayId: string | null } {
  const baseCutoff =
    warehouse.cutoffMode === "DAILY"
      ? utcDayStart(eventMinuteUtc) + warehouse.cutoffMinuteUtc
      : warehouse.cutoffMinuteUtc;

  let effectiveCutoff = baseCutoff;
  let overrideHolidayId: string | null = null;

  for (const holiday of activeHolidays) {
    if (holiday.overrideCutoffMinuteUtc === undefined) {
      return {
        effectiveCutoff: baseCutoff,
        blackoutHolidayId: holiday.id,
        overrideHolidayId: null,
      };
    }
    const candidateCutoff = computeOverrideCandidateCutoff(warehouse, eventMinuteUtc, holiday);
    if (candidateCutoff < effectiveCutoff) {
      effectiveCutoff = candidateCutoff;
      overrideHolidayId = holiday.id;
    }
  }

  return {
    effectiveCutoff,
    blackoutHolidayId: null,
    overrideHolidayId,
  };
}

export function evaluateWarehouseSchedule(
  warehouse: WarehouseState,
  eventMinuteUtc: number,
  holidays: readonly HolidayWindow[],
  requiredRegion: string | null
): ScheduleEvaluation {
  if (!warehouse.active) {
    return {
      warehouseId: warehouse.id,
      eligible: false,
      status: "INACTIVE",
      effectiveCutoffMinuteUtc: warehouse.cutoffMinuteUtc,
      minutesUntilCutoff: 0,
      matchedHolidayId: null,
    };
  }

  if (requiredRegion !== null && warehouse.region !== requiredRegion) {
    return {
      warehouseId: warehouse.id,
      eligible: false,
      status: "REGION_MISMATCH",
      effectiveCutoffMinuteUtc: warehouse.cutoffMinuteUtc,
      minutesUntilCutoff: 0,
      matchedHolidayId: null,
    };
  }

  const activeHolidays = findActiveHolidays(eventMinuteUtc, warehouse.id, holidays);
  const resolved = resolveEffectiveCutoffMinute(warehouse, eventMinuteUtc, activeHolidays);

  if (resolved.blackoutHolidayId !== null) {
    return {
      warehouseId: warehouse.id,
      eligible: false,
      status: "HOLIDAY_CLOSED",
      effectiveCutoffMinuteUtc: resolved.effectiveCutoff,
      minutesUntilCutoff: 0,
      matchedHolidayId: resolved.blackoutHolidayId,
    };
  }

  if (!isBeforeCutoffUtc(eventMinuteUtc, resolved.effectiveCutoff)) {
    return {
      warehouseId: warehouse.id,
      eligible: false,
      status: "PAST_CUTOFF",
      effectiveCutoffMinuteUtc: resolved.effectiveCutoff,
      minutesUntilCutoff: 0,
      matchedHolidayId: resolved.overrideHolidayId,
    };
  }

  const usable = computeUsableStock(warehouse);
  if (usable <= 0) {
    return {
      warehouseId: warehouse.id,
      eligible: false,
      status: "NO_USABLE_STOCK",
      effectiveCutoffMinuteUtc: resolved.effectiveCutoff,
      minutesUntilCutoff: resolved.effectiveCutoff - eventMinuteUtc,
      matchedHolidayId: resolved.overrideHolidayId,
    };
  }

  return {
    warehouseId: warehouse.id,
    eligible: true,
    status: "ELIGIBLE",
    effectiveCutoffMinuteUtc: resolved.effectiveCutoff,
    minutesUntilCutoff: resolved.effectiveCutoff - eventMinuteUtc,
    matchedHolidayId: resolved.overrideHolidayId,
  };
}

export function computeUsableStock(warehouse: WarehouseState): number {
  const usable = warehouse.available - warehouse.safetyStock;
  return usable > 0 ? usable : 0;
}

export function findNextOpenDispatchMinute(
  warehouse: WarehouseState,
  fromMinuteUtc: number,
  holidays: readonly HolidayWindow[],
  maxLookaheadDays = 14
): number | null {
  if (!warehouse.active) {
    return null;
  }

  if (warehouse.cutoffMode === "ABSOLUTE") {
    let cursor = fromMinuteUtc;
    const limit = warehouse.cutoffMinuteUtc;
    while (cursor < limit) {
      const active = findActiveHolidays(cursor, warehouse.id, holidays);
      const blackouts = active.filter((h) => h.overrideCutoffMinuteUtc === undefined);
      if (blackouts.length === 0) {
        const resolved = resolveEffectiveCutoffMinute(warehouse, cursor, active);
        if (isBeforeCutoffUtc(cursor, resolved.effectiveCutoff)) {
          return cursor;
        }
        const blockingOverrides = active.filter(
          (h) =>
            h.overrideCutoffMinuteUtc !== undefined &&
            !isBeforeCutoffUtc(cursor, computeOverrideCandidateCutoff(warehouse, cursor, h))
        );
        if (blockingOverrides.length === 0) {
          return null;
        }
        const nextOverrideEnd = Math.max(...blockingOverrides.map((h) => h.endMinuteUtc));
        if (nextOverrideEnd <= cursor) {
          return null;
        }
        cursor = nextOverrideEnd;
        continue;
      }
      const nextEnd = Math.max(...blackouts.map((h) => h.endMinuteUtc));
      if (nextEnd <= cursor) {
        return null;
      }
      cursor = nextEnd;
    }
    return null;
  }

  const startDay = utcDayIndex(fromMinuteUtc);
  for (let offset = 0; offset <= maxLookaheadDays; offset += 1) {
    const dayStart = (startDay + offset) * MINUTES_PER_DAY;
    let cursor = offset === 0 ? fromMinuteUtc : dayStart;
    const dayCutoff = dayStart + warehouse.cutoffMinuteUtc;
    while (cursor < dayCutoff) {
      const active = findActiveHolidays(cursor, warehouse.id, holidays);
      const blackouts = active.filter((h) => h.overrideCutoffMinuteUtc === undefined);
      if (blackouts.length === 0) {
        const resolved = resolveEffectiveCutoffMinute(warehouse, cursor, active);
        if (isBeforeCutoffUtc(cursor, resolved.effectiveCutoff)) {
          return cursor;
        }
        const blockingOverrides = active.filter(
          (h) =>
            h.overrideCutoffMinuteUtc !== undefined &&
            !isBeforeCutoffUtc(cursor, computeOverrideCandidateCutoff(warehouse, cursor, h))
        );
        if (blockingOverrides.length === 0) {
          break;
        }
        const nextOverrideEnd = Math.max(...blockingOverrides.map((h) => h.endMinuteUtc));
        if (nextOverrideEnd <= cursor) {
          break;
        }
        cursor = nextOverrideEnd;
        continue;
      }
      const nextEnd = Math.max(...blackouts.map((h) => h.endMinuteUtc));
      if (nextEnd <= cursor) {
        break;
      }
      cursor = nextEnd;
    }
  }
  return null;
}
