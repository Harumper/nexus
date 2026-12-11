// LYNIS-UX-4b — audit schedules are STORED in UTC (cadence, dayOfWeek, hour);
// they are entered and shown in the browser's local time. Pure, time zone
// passed explicitly (the browser's by default) so the tests can pin one.
//
// Daylight saving: a stored UTC slot does not follow the local clock, so the
// local equivalent is always computed at the slot's NEXT occurrence (never with
// today's offset), and a local time is turned into the UTC slot of its next
// occurrence. Non-whole-hour zones (UTC+05:30…) get the local times of the 24
// UTC hours, never an hour that no UTC slot can hold.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export interface UtcSlot {
  cadence: "DAILY" | "WEEKLY";
  dayOfWeek: number | null;
  hour: number;
}

export interface LocalSlot {
  cadence: "DAILY" | "WEEKLY";
  /** local day of week (0 = Sunday), null when DAILY */
  day: number | null;
  /** local minutes since midnight */
  minutes: number;
}

export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    fmtCache.set(tz, f);
  }
  return f;
}

// formatToParts is slow and the editor (and the tests) ask the same instants
// again and again: memoized, bounded.
const partsCache = new Map<string, { day: number; minutes: number }>();
const PARTS_CACHE_MAX = 20_000;

/** Local day of week + minutes since midnight of an instant in `tz`. */
export function localParts(at: number, tz: string): { day: number; minutes: number } {
  const key = `${tz}|${at}`;
  const hit = partsCache.get(key);
  if (hit) return hit;
  const p = fmt(tz).formatToParts(new Date(at));
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  const r = { day: WEEKDAYS[get("weekday")] ?? 0, minutes: (Number(get("hour")) % 24) * 60 + Number(get("minute")) };
  if (partsCache.size >= PARTS_CACHE_MAX) partsCache.clear();
  partsCache.set(key, r);
  return r;
}

/** The first occurrence of a UTC slot at or after `now`. */
export function nextOccurrence(s: UtcSlot, now: number): number {
  const d = new Date(now);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + s.hour * HOUR_MS;
  if (s.cadence === "WEEKLY") t += ((((s.dayOfWeek ?? 0) - new Date(t).getUTCDay()) % 7) + 7) % 7 * DAY_MS;
  while (t < now) t += s.cadence === "WEEKLY" ? 7 * DAY_MS : DAY_MS;
  return t;
}

/** The local slot a stored UTC slot falls on, at its next occurrence. */
export function toLocal(s: UtcSlot, now: number, tz: string = browserTimeZone()): LocalSlot {
  const p = localParts(nextOccurrence(s, now), tz);
  return { cadence: s.cadence, day: s.cadence === "WEEKLY" ? p.day : null, minutes: p.minutes };
}

/** The UTC slot whose next occurrence falls on this local slot; null if the local time never comes within two weeks. */
export function fromLocal(l: LocalSlot, now: number, tz: string = browserTimeZone()): UtcSlot | null {
  const start = Math.ceil(now / HOUR_MS) * HOUR_MS;
  for (let t = start; t < start + 15 * DAY_MS; t += HOUR_MS) {
    const p = localParts(t, tz);
    if (p.minutes !== l.minutes) continue;
    if (l.cadence === "WEEKLY" && p.day !== l.day) continue;
    const d = new Date(t);
    return { cadence: l.cadence, dayOfWeek: l.cadence === "WEEKLY" ? d.getUTCDay() : null, hour: d.getUTCHours() };
  }
  return null;
}

/** The local times the 24 UTC hours fall on over the next day, sorted (plus `keep`, the value being edited). */
export function localTimeOptions(now: number, tz: string = browserTimeZone(), keep?: number): number[] {
  const start = Math.ceil(now / HOUR_MS) * HOUR_MS;
  const set = new Set<number>();
  for (let i = 0; i < 24; i++) set.add(localParts(start + i * HOUR_MS, tz).minutes);
  if (keep !== undefined) set.add(keep);
  return [...set].sort((a, b) => a - b);
}

/** Whether `tz` changes its offset during the year (the local time of a UTC slot then moves by the shift). */
export function zoneHasDst(now: number, tz: string = browserTimeZone()): boolean {
  const y = new Date(now).getUTCFullYear();
  const off = (t: number) => ((localParts(t, tz).minutes - new Date(t).getUTCHours() * 60) % 1440 + 1440) % 1440;
  return off(Date.UTC(y, 0, 15, 12)) !== off(Date.UTC(y, 6, 15, 12));
}

export function hhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/**
 * What the editor saves: the stored slot when the local values were not
 * changed (a local hour can be ambiguous on the night clocks go back; saving
 * without a change must not move the slot), else `fromLocal`.
 */
export function slotToSave(l: LocalSlot, now: number, tz: string = browserTimeZone(), initial?: UtcSlot | null): UtcSlot | null {
  if (initial) {
    const i = toLocal(initial, now, tz);
    if (i.cadence === l.cadence && i.day === l.day && i.minutes === l.minutes) return { cadence: initial.cadence, dayOfWeek: initial.cadence === "WEEKLY" ? initial.dayOfWeek : null, hour: initial.hour };
  }
  return fromLocal(l, now, tz);
}
