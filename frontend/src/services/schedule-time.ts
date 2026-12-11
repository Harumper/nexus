// LYNIS-UX-6b — an audit schedule is a LOCAL time (hour, minute) in an IANA
// time zone, stored as such (LYNIS-UX-6a); the backend computes its slots
// (croner). The editor never converts: it edits the day, hour, minute and zone.
// Pure helpers, time zone passed explicitly so the tests can pin one.
//
// The one conversion left: a schedule from before LYNIS-UX-6a is in UTC; the
// editor proposes it in the browser's zone at the SAME instant (its next
// occurrence), so saving without a change does not move the next audit.

const DAY_MS = 86_400_000;
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** The editor's minute steps (quarter-hours). Any stored minute is still shown and kept. */
export const MINUTE_STEPS = [0, 15, 30, 45] as const;

export interface ScheduleTime {
  cadence: "DAILY" | "WEEKLY";
  /** 0 = Sunday; null when DAILY */
  dayOfWeek: number | null;
  hour: number;
  minute: number;
  timeZone: string;
}

export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** The zones the editor offers: the platform's list + UTC + the browser's + the current value, sorted, no duplicates. */
export function timeZoneOptions(current?: string, browser: string = browserTimeZone()): string[] {
  const listed = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  const set = new Set<string>([...listed, "UTC", browser, ...(current ? [current] : [])]);
  return [...set].sort((a, b) => a.localeCompare(b));
}

/** The minutes the editor offers: the quarter-hours, plus the stored minute if it is not one. */
export function minuteOptions(keep?: number): number[] {
  const set = new Set<number>(MINUTE_STEPS);
  if (keep !== undefined && Number.isInteger(keep) && keep >= 0 && keep <= 59) set.add(keep);
  return [...set].sort((a, b) => a - b);
}

export function hhmm(hour: number, minute: number): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/** A schedule stored in UTC while the browser is elsewhere: shown with "Edit to switch to your time zone". */
export function isUtcSchedule(s: Pick<ScheduleTime, "timeZone"> | null | undefined, browser: string = browserTimeZone()): boolean {
  return !!s && (s.timeZone ?? "UTC") === "UTC" && browser !== "UTC";
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
/** Local day of week, hour and minute of an instant in `tz`. */
export function localParts(at: number, tz: string): { day: number; hour: number; minute: number } {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    fmtCache.set(tz, f);
  }
  const p = f.formatToParts(new Date(at));
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return { day: WEEKDAYS[get("weekday")] ?? 0, hour: Number(get("hour")) % 24, minute: Number(get("minute")) };
}

/** The first occurrence at or after `now` of a schedule stored in UTC. */
export function nextUtcOccurrence(s: Pick<ScheduleTime, "cadence" | "dayOfWeek" | "hour" | "minute">, now: number): number {
  const d = new Date(now);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), s.hour, s.minute ?? 0);
  if (s.cadence === "WEEKLY") t += ((((s.dayOfWeek ?? 0) - new Date(t).getUTCDay()) % 7) + 7) % 7 * DAY_MS;
  while (t < now) t += s.cadence === "WEEKLY" ? 7 * DAY_MS : DAY_MS;
  return t;
}

/**
 * What the editor starts from. A schedule in another zone than UTC, or the
 * browser in UTC: as stored. A UTC schedule (before LYNIS-UX-6a): the same
 * instant in the browser's zone (its next occurrence). Nothing: Monday 03:00
 * in the browser's zone.
 */
export function editorStart(initial: Partial<ScheduleTime> | null | undefined, now: number, browser: string = browserTimeZone()): ScheduleTime {
  if (!initial || !initial.cadence || initial.hour === undefined) return { cadence: "WEEKLY", dayOfWeek: 1, hour: 3, minute: 0, timeZone: browser };
  const s: ScheduleTime = {
    cadence: initial.cadence,
    dayOfWeek: initial.cadence === "WEEKLY" ? (initial.dayOfWeek ?? 0) : null,
    hour: initial.hour,
    minute: initial.minute ?? 0,
    timeZone: initial.timeZone ?? "UTC",
  };
  if (!isUtcSchedule(s, browser)) return s;
  const p = localParts(nextUtcOccurrence(s, now), browser);
  return { cadence: s.cadence, dayOfWeek: s.cadence === "WEEKLY" ? p.day : null, hour: p.hour, minute: p.minute, timeZone: browser };
}

/** Whether `tz` changes its offset during the year (then the DST rules apply to its night times). */
export function zoneHasDst(now: number, tz: string): boolean {
  const y = new Date(now).getUTCFullYear();
  const off = (t: number) => {
    const p = localParts(t, tz);
    return ((p.hour * 60 + p.minute - new Date(t).getUTCHours() * 60 - new Date(t).getUTCMinutes()) % 1440 + 1440) % 1440;
  };
  return off(Date.UTC(y, 0, 15, 12)) !== off(Date.UTC(y, 6, 15, 12));
}

/** LYNIS-UX-5/6b — a run time: day, date, hour and minute, never seconds, IN the schedule's zone. */
export function nextRunFormat(timeZone: string): Intl.DateTimeFormatOptions {
  return { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone };
}
