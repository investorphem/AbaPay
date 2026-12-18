// The festive snow on the consumer app (/) and the NIM mini app (/nim) falls every year between
// these two dates, inclusive, in the visitor's local time. The window repeats on its own each year
// and wraps over New Year, so nothing needs changing next December. Edit the dates here to move it.
export const SNOW_START = { month: 12, day: 15 }; // 15 December
export const SNOW_END = { month: 1, day: 6 }; // 6 January (Epiphany)

const key = (month: number, day: number) => month * 100 + day;

/** True when `now` falls in the yearly snow window (15 Dec → 6 Jan by default). */
export function isSnowSeason(now: Date = new Date(), start = SNOW_START, end = SNOW_END): boolean {
  const today = key(now.getMonth() + 1, now.getDate());
  const from = key(start.month, start.day);
  const to = key(end.month, end.day);
  // A window that crosses New Year (from > to) is "on or after start, or on or before end".
  return from <= to ? today >= from && today <= to : today >= from || today <= to;
}
