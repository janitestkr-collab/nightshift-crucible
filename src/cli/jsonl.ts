import { type HolidayWindow, type OrderEvent, type WarehouseConfig } from "../domain/types.js";
import { JsonlParseError } from "./errors.js";

export function parseJsonlEvents(rawText: string): OrderEvent[] {
  const lines = rawText.split(/\r?\n/);
  const events: OrderEvent[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].charCodeAt(0) === 65279 ? lines[i].slice(1).trim() : lines[i].trim();
    if (trimmed.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid JSON";
      throw new JsonlParseError(i + 1, msg);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new JsonlParseError(i + 1, "Event line must be a JSON object.");
    }
    events.push(parsed as OrderEvent);
  }

  return events;
}

export function formatJsonlRecords(records: readonly unknown[]): string {
  if (records.length === 0) {
    return "";
  }
  return `${records.map((rec) => JSON.stringify(rec)).join("\n")}\n`;
}

export function parseWarehouseConfigJson(rawText: string): WarehouseConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid JSON";
    throw new JsonlParseError(1, `Failed to parse warehouses JSON: ${msg}`);
  }
  if (!Array.isArray(parsed)) {
    throw new JsonlParseError(1, "Warehouses JSON must be an array.");
  }
  return parsed as WarehouseConfig[];
}

export function parseHolidayConfigJson(rawText: string): HolidayWindow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid JSON";
    throw new JsonlParseError(1, `Failed to parse holidays JSON: ${msg}`);
  }
  if (!Array.isArray(parsed)) {
    throw new JsonlParseError(1, "Holidays JSON must be an array.");
  }
  return parsed as HolidayWindow[];
}
