import type { DateRange } from "./calc";

const DAY_MS = 86_400_000;
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

export type ReportBounds = { from: string; to: string };

function wibParts(now: Date) {
  const shifted = new Date(now.getTime() + WIB_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
  };
}

function wibStartOfDay(now: Date): number {
  const { year, month, day } = wibParts(now);
  return Date.UTC(year, month, day) - WIB_OFFSET_MS;
}

/**
 * Report/dashboard ranges are calendar ranges in Asia/Jakarta (UTC+7, no DST),
 * independent of the browser timezone. Boundaries are sent as ISO-8601 UTC.
 */
export function reportRangeBounds(
  range: DateRange,
  now = new Date(),
): ReportBounds | undefined {
  if (range === "ALL") return undefined;

  const today = wibStartOfDay(now);
  const { year, month } = wibParts(now);
  const monthStart = Date.UTC(year, month, 1) - WIB_OFFSET_MS;
  const start =
    range === "TODAY"
      ? today
      : range === "7DAYS"
        ? today - 6 * DAY_MS
        : monthStart;
  const end = today + DAY_MS - 1;

  return {
    from: new Date(start).toISOString(),
    to: new Date(end).toISOString(),
  };
}
