import type { TimeLog } from '../types';

const DAY_MS = 86_400_000;

// Count calendar dates rather than elapsed 24-hour periods across DST changes.
export function calendarDayDistance(left: Date, right: Date): number {
  const ordinal = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
  return ordinal(left) - ordinal(right);
}

export function calendarTimelineBounds(logs: TimeLog[], now = new Date()): { start: Date; end: Date } {
  let first = now.getTime();
  let last = first;
  for (const log of logs) {
    for (const timestamp of [log.start_time, log.end_time]) {
      if (!timestamp) continue;
      const time = Date.parse(timestamp);
      if (!Number.isFinite(time)) continue;
      first = Math.min(first, time);
      last = Math.max(last, time);
    }
  }

  // Whole years include leap days and at least ten years beyond every log.
  const start = new Date(new Date(first).getFullYear() - 10, 0, 1);
  const end = new Date(new Date(last).getFullYear() + 10, 11, 31);
  return { start, end };
}

export function visibleCalendarRange(
  scrollLeft: number, viewportWidth: number, dayWidth: number, totalDays: number
): { start: number; end: number } {
  const overscanDays = 7;
  const offset = Math.max(0, scrollLeft);
  const first = Math.min(totalDays - 1, Math.floor(offset / dayWidth));
  return {
    start: Math.max(0, first - overscanDays),
    end: Math.min(totalDays, Math.ceil((offset + viewportWidth) / dayWidth) + overscanDays)
  };
}
