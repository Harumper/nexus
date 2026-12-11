import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { enterExclusive, EXCLUSIVE_HOOK_TIMEOUT_MS } from "../helpers/exclusive.js";

// LYNIS-UX-5 — the Security tab's header (run an audit / Schedule…, the
// schedule's line, the Lynis detection in the footer), the audit drawer that
// closes at any time (the audit goes on: "Audit running…" reopens it), and the
// spread rule: within the hour for a GROUP schedule only — a machine's own
// schedule runs at the exact time asked.

vi.hoisted(() => {
  if (process.env.NEXUS_TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.NEXUS_TEST_DATABASE_URL;
});
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: () => {} }));

import { dueAt, machineOffsetMs, nextRun, scheduleOffsetMs, SPREAD_MS } from "../../src/services/audit-scheduler.js";

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const D = (iso: string) => new Date(iso);
const IDS = Array.from({ length: 40 }, (_, i) => `machine-${i}`);
const daily3 = { cadence: "DAILY" as const, dayOfWeek: null, hour: 3, createdAt: D("2026-12-01T00:00:00Z") };

describe("LYNIS-UX-5 — spread within the hour for a group only", () => {
  it("a machine's own schedule: the exact minute asked, for every machine", () => {
    const s = { ...daily3, scope: "MACHINE" as const };
    for (const id of IDS) {
      expect(scheduleOffsetMs("MACHINE", id)).toBe(0);
      expect(nextRun(s, id, D("2026-12-11T12:00:00Z")).toISOString()).toBe("2026-12-12T03:00:00.000Z");
      // due at 03:00 sharp — not a minute before, not later
      expect(dueAt(s, id, D("2026-12-10T05:00:00Z"), D("2026-12-11T02:59:59Z"))).toBeNull();
      expect(dueAt(s, id, D("2026-12-10T05:00:00Z"), D("2026-12-11T03:00:00Z"))!.toISOString()).toBe("2026-12-11T03:00:00.000Z");
    }
    const w = { cadence: "WEEKLY" as const, dayOfWeek: 1, hour: 22, scope: "MACHINE" as const };
    expect(nextRun(w, "machine-7", D("2026-12-11T12:00:00Z")).toISOString()).toBe("2026-12-14T22:00:00.000Z");
  });

  it("a group schedule: each machine at its own fixed minute within the following hour", () => {
    const s = { ...daily3, scope: "GROUP" as const };
    const runs = IDS.map((id) => nextRun(s, id, D("2026-12-11T12:00:00Z")).getTime());
    const base = D("2026-12-12T03:00:00Z").getTime();
    for (const [i, t] of runs.entries()) {
      expect(t - base).toBe(machineOffsetMs(IDS[i]));
      expect(t - base).toBeGreaterThanOrEqual(0);
      expect(t - base).toBeLessThan(SPREAD_MS);
      expect((t - base) % 60_000).toBe(0); // a whole minute
    }
    expect(new Set(runs).size).toBeGreaterThan(20); // spread, not all at once
    // the same machine, the same minute, every time
    expect(nextRun(s, "machine-7", D("2026-12-20T12:00:00Z")).getTime() % 3_600_000).toBe(runs[7] % 3_600_000);
    const id = IDS.find((x) => machineOffsetMs(x) > 0)!;
    // just before its minute: yesterday's slot is ~24 h late, beyond CATCH_UP_MAX_MS (LYNIS-UX-6a) → nothing
    expect(dueAt(s, id, null, new Date(D("2026-12-11T03:00:00Z").getTime() + machineOffsetMs(id) - 1))).toBeNull();
    expect(dueAt(s, id, null, new Date(D("2026-12-11T03:00:00Z").getTime() + machineOffsetMs(id)))!.toISOString().slice(0, 10)).toBe("2026-12-11");
    expect(dueAt(s, id, D("2026-12-10T05:00:00Z"), new Date(D("2026-12-11T03:00:00Z").getTime() + machineOffsetMs(id) - 1))).toBeNull();
  });
});

describe("LYNIS-UX-5 — the Security tab", () => {
  const tab = read("frontend/src/components/SecurityTab.tsx");
  const sched = read("frontend/src/components/AuditScheduleCard.tsx");

  it("header: run an audit + Schedule… side by side, the schedule's line below, the Lynis detection in the footer", () => {
    const head = tab.slice(tab.indexOf('data-testid="security-header"'), tab.indexOf("</AuditScheduleControl>"));
    const actions = head.slice(head.indexOf('data-testid="security-header-actions"'));
    expect(actions.indexOf("{actions}")).toBeGreaterThan(0);
    expect(actions.indexOf("{scheduleButton}")).toBeGreaterThan(actions.indexOf("{actions}"));
    expect(head.indexOf("{scheduleLine}")).toBeGreaterThan(head.indexOf("{scheduleButton}"));
    expect(head).toContain('data-testid="security-header-footer">{detection}</div>');
    expect(tab).not.toContain("<AuditScheduleCard"); // no separate card at the bottom any more
    // the rules are in a tooltip of the line, the editor in a dialog
    expect(sched).toContain('<Tooltip content={<span className="block max-w-[22rem] whitespace-normal" data-testid="audit-schedule-rules">{t("schedule.hint")}</span>}>');
    expect(sched).toContain('<Dialog open={editing} onClose={() => setEditing(false)} title={t("schedule.dialogTitle")}');
  });

  it("the next run: exact for a machine ('on'), approximate for a group ('around'); never seconds", () => {
    expect(sched).toContain('t(eff.source === "GROUP" ? "schedule.nextAround" : "schedule.nextAt", { date: formatNextRun(eff.nextRunAt) })');
    const opts = /NEXT_RUN_FORMAT: Intl\.DateTimeFormatOptions = (\{[^}]*\})/.exec(sched)![1];
    const o = Function(`return (${opts});`)() as Intl.DateTimeFormatOptions;
    expect(o.second).toBeUndefined();
    for (const locale of ["fr-FR", "en-GB", "en-US"]) {
      const s = new Date("2026-12-14T03:07:45Z").toLocaleString(locale, { ...o, timeZone: "UTC" });
      expect(s, locale).not.toMatch(/45/);
      expect(s, locale).toMatch(/0?3:07/);
    }
    for (const l of ["fr", "en"]) {
      const j = JSON.parse(read(`frontend/src/i18n/locales/${l}/security.json`));
      for (const k of ["button", "nextAt", "nextAround", "rulesLabel", "dialogTitle", "hint"]) expect(j.schedule[k], `${l} ${k}`).toBeTruthy();
      expect(j.auditIndicator.running && j.auditIndicator.failed && j.auditIndicator.done).toBeTruthy();
    }
    expect(JSON.parse(read("frontend/src/i18n/locales/fr/security.json")).schedule.hint).toContain("à l'heure exacte demandée");
    // the header's other times (last detection, last audit): no seconds either
    expect(read("frontend/src/lib/format.ts")).toContain('NO_SECONDS: Intl.DateTimeFormatOptions = { dateStyle: "short", timeStyle: "short" }');
    expect(read("frontend/src/components/LynisControl.tsx")).toContain("formatDateTime(state.detectedAt, NO_SECONDS)");
    expect(tab).toContain("formatDateTime(resultAt, NO_SECONDS)");
    expect(new Date("2026-12-14T03:07:45Z").toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short", timeZone: "UTC" })).toBe("14/12/2026 03:07");
  });

  it("the audit drawer closes at any time; the tab follows the audit and reopens it", () => {
    const dlg = read("frontend/src/components/SecurityAuditDialog.tsx");
    expect(dlg).not.toContain("closable={false}");
    expect(dlg).toContain('onClose={() => (status === "working" ? (onHide ?? onClose)() : onClose())}');
    expect(tab).toContain("open={auditVisible}");
    expect(tab).toContain("onHide={() => setAuditVisible(false)}");
    expect(tab).toMatch(/\{auditOpen && !auditVisible && auditStatus !== "success" && \(\s*<button\s+type="button"\s+onClick=\{\(\) => setAuditVisible\(true\)\}/);
    // a new audit never reuses a finished (failed) one's journal
    expect(tab).toContain("key={auditKey}");
  });
});

const URL = process.env.NEXUS_TEST_DATABASE_URL;
describe.skipIf(!URL)("LYNIS-UX-5 — next runs on a real PostgreSQL", () => {
  const OWN = "m-ux5-own";
  const MEMBERS = ["m-ux5-g1", "m-ux5-g2", "m-ux5-g3", "m-ux5-g4", "m-ux5-g5", "m-ux5-g6"];
  const G = "g-ux5";
  let prisma: typeof import("../../src/services/database.js").prisma;
  let release = () => {};
  beforeAll(async () => {
    release = await enterExclusive("audit-schedules"); // the sweep sees every schedule: one file at a time
    prisma = (await import("../../src/services/database.js")).prisma;
    for (const id of [OWN, ...MEMBERS]) await prisma.machine.upsert({ where: { id }, create: { id, name: id, status: "ONLINE" }, update: {} });
  }, EXCLUSIVE_HOOK_TIMEOUT_MS);
  beforeEach(async () => {
    await prisma.securityAuditSchedule.deleteMany({ where: { OR: [{ machineId: { in: [OWN, ...MEMBERS] } }, { groupId: G }] } });
    await prisma.machineGroup.deleteMany({ where: { id: G } });
  });
  afterAll(async () => {
    await prisma.securityAuditSchedule.deleteMany({ where: { OR: [{ machineId: { in: [OWN, ...MEMBERS] } }, { groupId: G }] } });
    await prisma.machineGroup.deleteMany({ where: { id: G } });
    await prisma.machine.deleteMany({ where: { id: { in: [OWN, ...MEMBERS] } } });
    await prisma.$disconnect();
    release();
  });

  it("machine → the exact minute; group → spread within the hour", async () => {
    const { scheduleSummaries } = await import("../../src/services/audit-scheduler.js");
    await prisma.securityAuditSchedule.create({ data: { scope: "MACHINE", machineId: OWN, cadence: "DAILY", hour: 3 } });
    await prisma.machineGroup.create({ data: { id: G, name: "ux5-group", type: "STATIC", members: { create: [OWN, ...MEMBERS].map((machineId) => ({ machineId })) } } });
    await prisma.securityAuditSchedule.create({ data: { scope: "GROUP", groupId: G, cadence: "DAILY", hour: 3 } });
    const sum = await scheduleSummaries(D("2026-12-11T12:00:00Z"));
    expect(sum.get(OWN)).toMatchObject({ source: "MACHINE", nextRunAt: "2026-12-12T03:00:00.000Z" }); // its own overrides the group's
    const minutes = MEMBERS.map((id) => {
      const s = sum.get(id)!;
      expect(s.source).toBe("GROUP");
      const t = D(s.nextRunAt!).getTime() - D("2026-12-12T03:00:00Z").getTime();
      expect(t).toBe(machineOffsetMs(id));
      return t / 60_000;
    });
    expect(new Set(minutes).size).toBeGreaterThan(1);
  });
});
