import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  editorStart,
  isUtcSchedule,
  minuteOptions,
  nextRunFormat,
  nextUtcOccurrence,
  timeZoneOptions,
  zoneHasDst,
  type ScheduleTime,
} from "../../../frontend/src/services/schedule-time";
import { parseScheduleInput, slotAfter } from "../../src/services/audit-scheduler.js";

// LYNIS-UX-6b — the schedule editor: a local time (hour, minute by quarter-hours)
// in an IANA zone (the browser's by default), sent as such; the backend computes
// the slots. A schedule from before 6a (UTC) is flagged, and proposed in the
// browser's zone at the same instant. Plus: "Last activity" (lastHeartbeat is
// refreshed by any message since WS-ORDER), "List checked on" without seconds.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const T = (iso: string) => new Date(iso).getTime();
const PARIS = "Europe/Paris";
const KOLKATA = "Asia/Kolkata";
const ST_JOHNS = "America/St_Johns";

/** the backend's next slot of what the editor would save */
const backendNext = (s: ScheduleTime, now: number) => slotAfter(s, new Date(now)).getTime();

describe("LYNIS-UX-6b — the editor's starting point", () => {
  it("nothing yet: Monday 03:00 in the browser's zone", () => {
    expect(editorStart(null, T("2026-12-11T10:00:00Z"), KOLKATA)).toEqual({ cadence: "WEEKLY", dayOfWeek: 1, hour: 3, minute: 0, timeZone: KOLKATA });
  });

  it("a schedule in a zone: as stored, whatever the browser's zone", () => {
    const s = { cadence: "WEEKLY" as const, dayOfWeek: 5, hour: 11, minute: 15, timeZone: PARIS, enabled: true, id: "x" };
    expect(editorStart(s, T("2026-12-11T10:00:00Z"), ST_JOHNS)).toEqual({ cadence: "WEEKLY", dayOfWeek: 5, hour: 11, minute: 15, timeZone: PARIS });
    expect(isUtcSchedule(s, ST_JOHNS)).toBe(false);
  });

  it("an old UTC schedule: proposed in the browser's zone at the SAME instant — the backend's next slot does not move (Paris, Kolkata, St John's, winter and summer)", () => {
    const old = [
      { cadence: "WEEKLY" as const, dayOfWeek: 0, hour: 23, minute: 0, timeZone: "UTC" }, // Sunday 23:00 UTC
      { cadence: "DAILY" as const, dayOfWeek: null, hour: 3, minute: 0, timeZone: "UTC" },
      { cadence: "WEEKLY" as const, dayOfWeek: 1, hour: 1, minute: 0, timeZone: "UTC" }, // Monday 01:00 UTC = Sunday evening in St John's
    ];
    for (const now of [T("2026-12-11T10:17:00Z"), T("2027-06-09T10:17:00Z")]) {
      for (const tz of [PARIS, KOLKATA, ST_JOHNS]) {
        for (const u of old) {
          const p = editorStart(u, now, tz);
          expect(p.timeZone).toBe(tz);
          expect(MINUTES_OK(p.minute), `${tz} ${JSON.stringify(u)}`).toBe(true);
          expect(backendNext(p, now), `${tz} ${JSON.stringify(u)} at ${new Date(now).toISOString()}`).toBe(nextUtcOccurrence(u, now));
          expect(backendNext(u, now)).toBe(nextUtcOccurrence(u, now)); // the front's UTC reading = the backend's
        }
      }
    }
    // spelled out: Sunday 23:00 UTC in December
    const sun = old[0];
    expect(editorStart(sun, T("2026-12-11T10:17:00Z"), PARIS)).toMatchObject({ dayOfWeek: 1, hour: 0, minute: 0 }); // Monday 00:00 Paris
    expect(editorStart(old[1], T("2026-12-11T10:17:00Z"), KOLKATA)).toMatchObject({ hour: 8, minute: 30 }); // 08:30 Kolkata
    expect(editorStart(old[2], T("2026-12-11T10:17:00Z"), ST_JOHNS)).toMatchObject({ dayOfWeek: 0, hour: 21, minute: 30 }); // Sunday 21:30 St John's (UTC-3:30)
  });

  it("the browser itself in UTC: a UTC schedule is not flagged and stays UTC", () => {
    const u = { cadence: "DAILY" as const, dayOfWeek: null, hour: 3, minute: 0, timeZone: "UTC" };
    expect(isUtcSchedule(u, "UTC")).toBe(false);
    expect(editorStart(u, T("2026-12-11T10:00:00Z"), "UTC")).toEqual(u);
    expect(isUtcSchedule(u, PARIS)).toBe(true);
    expect(isUtcSchedule({ timeZone: undefined as unknown as string }, PARIS)).toBe(true); // a row read before 6a's column
  });
});
const MINUTES_OK = (m: number) => Number.isInteger(m) && m >= 0 && m <= 59;

describe("LYNIS-UX-6b — the editor's choices", () => {
  it("minutes by quarter-hours; a stored minute that is not one is shown and kept", () => {
    expect(minuteOptions()).toEqual([0, 15, 30, 45]);
    expect(minuteOptions(7)).toEqual([0, 7, 15, 30, 45]);
    expect(minuteOptions(30)).toEqual([0, 15, 30, 45]);
    expect(minuteOptions(60)).toEqual([0, 15, 30, 45]);
  });

  it("zones: the platform's list + UTC + the browser's + the current one, sorted, no duplicates", () => {
    // the platform's list may name a zone by its old alias (Node, Chrome: Asia/Calcutta): the browser's own and the stored one are always offered
    const z = timeZoneOptions(KOLKATA, "America/Argentina/ComodRivadavia");
    for (const k of ["UTC", "America/Argentina/ComodRivadavia", KOLKATA, PARIS, ST_JOHNS]) expect(z, k).toContain(k);
    expect(new Set(z).size).toBe(z.length);
    expect([...z].sort((a, b) => a.localeCompare(b))).toEqual(z);
  });

  it("the DST rules are shown only for zones that change offset", () => {
    const now = T("2026-12-11T10:00:00Z");
    expect(zoneHasDst(now, PARIS)).toBe(true);
    expect(zoneHasDst(now, ST_JOHNS)).toBe(true);
    expect(zoneHasDst(now, "Australia/Sydney")).toBe(true);
    expect(zoneHasDst(now, KOLKATA)).toBe(false);
    expect(zoneHasDst(now, "UTC")).toBe(false);
  });

  it("what the editor sends is accepted as is by the backend (minute, zone)", () => {
    expect(parseScheduleInput({ cadence: "WEEKLY", dayOfWeek: 5, hour: 11, minute: 45, timeZone: KOLKATA, enabled: true })).toEqual({ cadence: "WEEKLY", dayOfWeek: 5, hour: 11, minute: 45, timeZone: KOLKATA, enabled: true });
    expect(parseScheduleInput({ cadence: "DAILY", dayOfWeek: null, hour: 23, minute: 30, timeZone: ST_JOHNS, enabled: false })).toMatchObject({ minute: 30, timeZone: ST_JOHNS });
    // a browser in Kolkata names its zone by the old alias (Chrome: Asia/Calcutta): accepted, same slots
    expect(parseScheduleInput({ cadence: "DAILY", dayOfWeek: null, hour: 4, minute: 15, timeZone: "Asia/Calcutta", enabled: true })).toMatchObject({ timeZone: "Asia/Calcutta" });
    const now = T("2026-12-11T10:00:00Z");
    const s = { cadence: "DAILY" as const, dayOfWeek: null, hour: 4, minute: 15 };
    expect(backendNext({ ...s, timeZone: "Asia/Calcutta" }, now)).toBe(backendNext({ ...s, timeZone: KOLKATA }, now));
  });

  it("the next run is shown in the schedule's zone, without seconds", () => {
    const o = nextRunFormat(KOLKATA);
    expect(o.second).toBeUndefined();
    expect(o.timeZone).toBe(KOLKATA);
    expect(new Date("2026-12-14T10:00:45Z").toLocaleString("fr-FR", o)).toMatch(/15:30$/);
    expect(new Date("2026-12-14T10:00:45Z").toLocaleString("fr-FR", nextRunFormat(ST_JOHNS))).toMatch(/06:30$/);
  });
});

describe("LYNIS-UX-6b — wiring", () => {
  const card = read("frontend/src/components/AuditScheduleCard.tsx");
  const fleet = read("frontend/src/pages/SecurityFleet.tsx");

  it("the editor edits day, hour, minute and zone, and sends them as such — no UTC conversion any more", () => {
    expect(card).toContain("useState<ScheduleTime>(() => editorStart(initial, now, browser))");
    expect(card).toContain("onSave({ ...v, dayOfWeek: v.cadence === \"WEEKLY\" ? v.dayOfWeek : null, enabled })");
    expect(card).toMatch(/data-testid=\{`\$\{testid\}-minute`\}/);
    expect(card).toMatch(/data-testid=\{`\$\{testid\}-zone`\}/);
    expect(card).toContain("minuteOptions(v.minute)");
    expect(card).toContain("timeZoneOptions(v.timeZone, browser)");
    for (const gone of ["fromLocal", "toLocal", "slotToSave", "localTimeOptions", "UtcEquiv"]) expect(card, gone).not.toContain(gone);
    const svc = read("frontend/src/services/schedule-time.ts");
    for (const gone of ["fromLocal", "slotToSave", "localTimeOptions"]) expect(svc, gone).not.toContain(`function ${gone}`);
  });

  it("the schedule is named with its zone; the next run in that zone; an old UTC schedule is flagged where it is shown", () => {
    expect(card).toContain('data-testid="schedule-zone">({s.timeZone ?? "UTC"})');
    expect(card).toContain("formatNextRun(eff.nextRunAt, eff.timeZone)");
    expect(card).toContain('<UtcScheduleNote s={eff} onEdit={canEdit ? () => setEditing(true) : undefined} testid="audit-schedule-utc" />');
    expect(fleet).toContain("<UtcScheduleNote s={g.auditSchedule} onEdit={() => setEditing(g.id)}");
    expect(read("frontend/src/services/security-fleet.ts")).toMatch(/minute: number;\s*timeZone: string;/);
  });

  it("texts: the UTC banner, the editor's labels, the rules (every minute, 12 h catch-up, DST), both languages", () => {
    for (const l of ["fr", "en"]) {
      const s = JSON.parse(read(`frontend/src/i18n/locales/${l}/security.json`)).schedule;
      for (const k of ["utcLegacy", "utcLegacyEdit", "utcProposed", "hourLabel", "minuteLabel", "zoneLabel", "localZone", "dstRules", "hint"]) expect(s[k], `${l} ${k}`).toBeTruthy();
      for (const k of ["utc", "utcDay", "dstShift"]) expect(s[k], `${l} ${k}`).toBeUndefined();
      expect(s.localZone).not.toMatch(/UTC/);
    }
    const fr = JSON.parse(read("frontend/src/i18n/locales/fr/security.json")).schedule;
    expect(fr.utcLegacy).toBe("Ancien planning en UTC");
    expect(fr.utcLegacyEdit).toBe("Modifier pour passer à votre fuseau ({{tz}})");
    expect(fr.hint).toContain("chaque minute");
    expect(fr.hint).toContain("12 heures");
    expect(fr.hint).not.toContain("n'est pas rattrapé");
    expect(fr.dstRules).toContain("première heure valide");
    const en = JSON.parse(read("frontend/src/i18n/locales/en/security.json")).schedule;
    expect(en.hint).toContain("every minute");
    expect(en.hint).toContain("12 hours");
  });

  it("'List checked on …' without seconds (updates panel, attention panel)", () => {
    expect(read("frontend/src/components/UpdatePanel.tsx")).toContain('t("checkedAt", { date: formatDateTime(checkedAt, NO_SECONDS) })');
    expect(read("frontend/src/components/AttentionPanel.tsx")).toContain('t("checkedAt", { date: formatDateTime(checkedAt, NO_SECONDS) })');
  });

  it("'Last activity' wherever lastHeartbeat is shown (any message refreshes it since WS-ORDER)", () => {
    const j = (l: string, f: string) => JSON.parse(read(`frontend/src/i18n/locales/${l}/${f}.json`));
    expect(j("fr", "machineDetail").overview.info.lastSignal).toBe("Dernière activité");
    expect(j("fr", "machines").card.lastSignal).toBe("Dernière activité : {{time}}");
    expect(j("fr", "machines").card.noSignal).toBe("Aucune activité reçue");
    expect(j("fr", "enroll").status.noHeartbeat).toBe("Pas encore d'activité reçue");
    expect(j("en", "machineDetail").overview.info.lastSignal).toBe("Last activity");
    expect(j("en", "machines").card.lastSignal).toBe("Last activity: {{time}}");
    // the screens that show lastHeartbeat use those keys
    expect(read("frontend/src/pages/MachineDetail.tsx")).toContain('t("overview.info.lastSignal")} value={timeAgo(machine.lastHeartbeat)}');
    expect(read("frontend/src/components/MachineCard.tsx")).toContain('t("card.lastSignal", { time: timeAgo(machine.lastHeartbeat) }) : t("card.noSignal")');
    for (const l of ["fr", "en"]) {
      for (const f of ["machineDetail", "machines", "enroll"]) expect(read(`frontend/src/i18n/locales/${l}/${f}.json`), `${l}/${f}`).not.toMatch(/[Dd]ernier (signal|heartbeat)|[Ll]ast (signal|heartbeat)/);
    }
  });

  it("CLAUDE.md: no 'until UX-6b' left, the editor's rule stated", () => {
    const c = read("CLAUDE.md");
    expect(c).not.toContain("until UX-6b");
    expect(c).toContain("**LYNIS-UX-6b**");
  });
});
