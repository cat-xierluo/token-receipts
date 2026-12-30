/** Date labels must match the local calendar used by the session scanners. */
export function localMonth(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

export function localDay(date: Date): string {
  return `${localMonth(date)}-${String(date.getDate()).padStart(2, "0")}`;
}

/** Reject impossible dates before the scanner can normalize them silently. */
export function isCalendarDay(input: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) return false;
  const [year, month, day] = input.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function isCalendarMonth(input: string): boolean {
  return /^\d{4}-\d{2}$/.test(input) && isCalendarDay(`${input}-01`);
}

/** Use one local-clock snapshot for both daily receipt renderers. */
export function dailyReceiptBounds(targetDay: string, now: Date = new Date()): {
  dayStart: Date;
  dayEnd: Date;
} {
  const [year, month, day] = targetDay.split("-").map(Number);
  return {
    dayStart: new Date(year, month - 1, day),
    dayEnd: targetDay === localDay(now)
      ? now
      : new Date(year, month - 1, day, 23, 59),
  };
}
