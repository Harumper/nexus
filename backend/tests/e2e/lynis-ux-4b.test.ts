import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fromLocal, toLocal, localTimeOptions, nextOccurrence, slotToSave, zoneHasDst, hhmm, type UtcSlot } from "../../../frontend/src/services/schedule-time";

// LYNIS-UX-4b — audit schedules entered and shown in the browser's local time,
// stored in UTC (unchanged); daylight saving handled by converting at the
// slot's next occurrence, never with a fixed offset.

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const T = (iso: string) => new Date(iso).getTime();
const PARIS = "Europe/Paris";

const allSlots = (): UtcSlot[] => [
  ...Array.from({ length: 24 }, (_, hour) => ({ cadence: "DAILY" as const, dayOfWeek: null, hour })),
  ...Array.from({ length: 7 * 24 }, (_, i) => ({ cadence: "WEEKLY" as const, dayOfWeek: Math.floor(i / 24), hour: i % 24 })),
];

describe("LYNIS-UX-4b — local time ↔ UTC slot", () => {
  it("next occurrence of a UTC slot: same day if not passed, else next day / week", () => {
    expect(nextOccurrence({ cadence: "DAILY", dayOfWeek: null, hour: 12 }, T("2026-12-11T10:00:00Z"))).toBe(T("2026-12-11T12:00:00Z"));
    expect(nextOccurrence({ cadence: "DAILY", dayOfWeek: null, hour: 10 }, T("2026-12-11T10:00:00Z"))).toBe(T("2026-12-11T10:00:00Z"));
    expect(nextOccurrence({ cadence: "DAILY", dayOfWeek: null, hour: 9 }, T("2026-12-11T10:00:00Z"))).toBe(T("2026-12-12T09:00:00Z"));
    // 2026-12-11 is a Friday (5)
    expect(nextOccurrence({ cadence: "WEEKLY", dayOfWeek: 1, hour: 3 }, T("2026-12-11T10:00:00Z"))).toBe(T("2026-12-14T03:00:00Z"));
    expect(nextOccurrence({ cadence: "WEEKLY", dayOfWeek: 5, hour: 9 }, T("2026-12-11T10:00:00Z"))).toBe(T("2026-12-18T09:00:00Z"));
    expect(nextOccurrence({ cadence: "WEEKLY", dayOfWeek: 5, hour: 11 }, T("2026-12-11T10:00:00Z"))).toBe(T("2026-12-11T11:00:00Z"));
  });

  it("Paris, winter (UTC+1) and summer (UTC+2): 03:00 local = 02:00 / 01:00 UTC, both ways", () => {
    const winter = T("2026-12-11T10:00:00Z");
    expect(fromLocal({ cadence: "DAILY", day: null, minutes: 180 }, winter, PARIS)).toEqual({ cadence: "DAILY", dayOfWeek: null, hour: 2 });
    expect(toLocal({ cadence: "DAILY", dayOfWeek: null, hour: 2 }, winter, PARIS)).toEqual({ cadence: "DAILY", day: null, minutes: 180 });
    const summer = T("2027-07-01T10:00:00Z");
    expect(fromLocal({ cadence: "DAILY", day: null, minutes: 180 }, summer, PARIS)).toEqual({ cadence: "DAILY", dayOfWeek: null, hour: 1 });
    expect(toLocal({ cadence: "DAILY", dayOfWeek: null, hour: 1 }, summer, PARIS).minutes).toBe(180);
  });

  it("weekly: the UTC day follows the hour (Monday 00:00 Paris = Sunday 23:00 UTC; Sunday 20:00 New York = Monday 01:00 UTC)", () => {
    const now = T("2026-12-11T10:00:00Z");
    expect(fromLocal({ cadence: "WEEKLY", day: 1, minutes: 0 }, now, PARIS)).toEqual({ cadence: "WEEKLY", dayOfWeek: 0, hour: 23 });
    expect(toLocal({ cadence: "WEEKLY", dayOfWeek: 0, hour: 23 }, now, PARIS)).toEqual({ cadence: "WEEKLY", day: 1, minutes: 0 });
    expect(fromLocal({ cadence: "WEEKLY", day: 0, minutes: 20 * 60 }, now, "America/New_York")).toEqual({ cadence: "WEEKLY", dayOfWeek: 1, hour: 1 });
  });

  it("DST: the local time shown is the one of the NEXT occurrence (spring forward / fall back), never today's offset", () => {
    // Paris moves to summer time on 2027-03-28 at 01:00 UTC
    const slot: UtcSlot = { cadence: "DAILY", dayOfWeek: null, hour: 2 };
    expect(hhmm(toLocal(slot, T("2027-03-27T00:00:00Z"), PARIS).minutes)).toBe("03:00"); // next = 27th, still winter
    expect(hhmm(toLocal(slot, T("2027-03-27T12:00:00Z"), PARIS).minutes)).toBe("04:00"); // next = 28th, summer
    // a local 03:00 asked the day before: 02:00–03:00 does not exist on the 28th; 03:00 CEST = 01:00 UTC
    expect(fromLocal({ cadence: "DAILY", day: null, minutes: 180 }, T("2027-03-27T12:00:00Z"), PARIS)).toEqual({ cadence: "DAILY", dayOfWeek: null, hour: 1 });
    // Sunday 02:00 local does not exist on the 28th: the next real one, Sunday 04/04 02:00 CEST = 00:00 UTC
    expect(fromLocal({ cadence: "WEEKLY", day: 0, minutes: 120 }, T("2027-03-27T12:00:00Z"), PARIS)).toEqual({ cadence: "WEEKLY", dayOfWeek: 0, hour: 0 });
    // back to winter on 2027-10-31 at 01:00 UTC: 01:00 UTC shows 03:00 before, 02:00 after
    const s1: UtcSlot = { cadence: "DAILY", dayOfWeek: null, hour: 1 };
    expect(hhmm(toLocal(s1, T("2027-10-30T00:00:00Z"), PARIS).minutes)).toBe("03:00");
    expect(hhmm(toLocal(s1, T("2027-10-30T12:00:00Z"), PARIS).minutes)).toBe("02:00");
  });

  it("round trip: every stored slot is found back from its local time, in several zones, around DST changes", () => {
    const zones = [PARIS, "America/New_York", "Asia/Kolkata", "Australia/Sydney", "UTC"];
    const nows = ["2026-12-11T10:00:00Z", "2027-03-27T12:00:00Z", "2027-07-01T10:00:00Z", "2027-10-30T12:00:00Z", "2027-04-03T12:00:00Z"].map(T);
    const misses: string[] = [];
    for (const tz of zones)
      for (const now of nows)
        for (const s of allSlots()) {
          const back = fromLocal(toLocal(s, now, tz), now, tz);
          // slotToSave (what the editor sends) must ALWAYS give the stored slot back when nothing was changed
          expect(slotToSave(toLocal(s, now, tz), now, tz, s)).toEqual(s);
          if (JSON.stringify(back) !== JSON.stringify(s)) misses.push(`${tz} ${new Date(now).toISOString()} ${JSON.stringify(s)} → ${JSON.stringify(back)}`);
        }
    // misses only on the eve of a clock change (Paris 28/03 and 31/10, Sydney 04/04): the local time
    // then exists on both sides of the change — the editor keeps the stored slot (slotToSave above)
    for (const m of misses) expect(m).toMatch(/^(Europe\/Paris 2027-03-27|Europe\/Paris 2027-10-30|Australia\/Sydney 2027-04-03)/);
    expect(misses.length).toBe(6);
  }, 30_000); // ~5 000 conversions; shared CI runners are several times slower than a workstation

  it("half-hour zone (Kolkata, UTC+05:30): the options are the local times of the 24 UTC hours", () => {
    const now = T("2026-12-11T10:00:00Z");
    const opts = localTimeOptions(now, "Asia/Kolkata");
    expect(opts).toHaveLength(24);
    expect(opts.every((m) => m % 60 === 30)).toBe(true);
    expect(fromLocal({ cadence: "DAILY", day: null, minutes: 8 * 60 + 30 }, now, "Asia/Kolkata")).toEqual({ cadence: "DAILY", dayOfWeek: null, hour: 3 });
    expect(fromLocal({ cadence: "DAILY", day: null, minutes: 8 * 60 }, now, "Asia/Kolkata")).toBeNull();
    expect(localTimeOptions(now, PARIS)).toEqual(Array.from({ length: 24 }, (_, h) => h * 60));
    expect(localTimeOptions(now, PARIS, 125)).toContain(125);
  });

  it("DST note only for zones that change offset", () => {
    const now = T("2026-12-11T10:00:00Z");
    expect(zoneHasDst(now, PARIS)).toBe(true);
    expect(zoneHasDst(now, "Australia/Sydney")).toBe(true);
    expect(zoneHasDst(now, "Asia/Kolkata")).toBe(false);
    expect(zoneHasDst(now, "UTC")).toBe(false);
  });

  it("wiring: the editor and the text go through schedule-time; no 'UTC' hard-coded in the local labels", () => {
    const card = read("frontend/src/components/AuditScheduleCard.tsx");
    expect(card).toContain("slotToSave(l, now, tz, initial)");
    expect(card).toContain("toLocal(s, Date.now())");
    expect(card).not.toContain(":00 UTC`}");
    for (const l of ["fr", "en"]) {
      const s = JSON.parse(read(`frontend/src/i18n/locales/${l}/security.json`)).schedule;
      expect(s.daily).not.toContain("UTC");
      expect(s.weekly).not.toContain("UTC");
      for (const k of ["utc", "utcDay", "localZone", "dstShift"]) expect(s[k]).toBeTruthy();
    }
  });
});
