/**
 * Colombo-timezone date helpers. The business day runs in Asia/Colombo;
 * "today's sales" queries must use the UTC instant range of the Colombo
 * calendar day, not the server's local timezone.
 */

export const BUSINESS_TIMEZONE = 'Asia/Colombo';

/** ISO date (YYYY-MM-DD) of an instant in the business timezone. */
export function businessDateString(instant: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: BUSINESS_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(instant);
  return parts; // en-CA gives YYYY-MM-DD
}

/** [startInstant, endExclusiveInstant) of the given Colombo calendar day. */
export function businessDayRange(dateIso: string): { start: Date; end: Date } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateIso);
  if (!m) throw new Error(`Invalid date: ${dateIso}`);
  // Sri Lanka is UTC+5:30 year-round (no DST) — a fixed offset, but we still
  // compute via the formatter to stay correct if policy ever changes.
  const start = zonedTimeToUtc(`${dateIso}T00:00:00`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { start, end };
}

function zonedTimeToUtc(localWallClock: string): Date {
  // Iterate: guess UTC = wall clock − offset, refine once. Fixed-offset zones
  // converge immediately; DST zones converge in two passes.
  let guess = new Date(`${localWallClock}Z`);
  for (let i = 0; i < 2; i++) {
    const offsetMin = tzOffsetMinutes(guess);
    guess = new Date(new Date(`${localWallClock}Z`).getTime() - offsetMin * 60_000);
  }
  return guess;
}

function tzOffsetMinutes(instant: Date): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: BUSINESS_TIMEZONE,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts = dtf.formatToParts(instant);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? '0');
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour') % 24,
    get('minute'),
    get('second'),
  );
  return (asUtc - instant.getTime()) / 60_000;
}

/** Colombo-time wall clock display, e.g. "26 Nov 2026, 14:05". */
export function formatBusinessDateTime(instant: Date | string): string {
  const date = typeof instant === 'string' ? new Date(instant) : instant;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: BUSINESS_TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}
