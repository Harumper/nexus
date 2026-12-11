import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// LYNIS-AGENT — the execution mode of each audit (transient task, fallback
// inside the agent's sandbox, agent up to 0.4.0) decides what it is compared
// with: a fallback audit never alerts and is never a reference; a change of
// mode is not compared and starts a new reference. Same rule for the alerts,
// the sheet's "since the previous audit", the trend and the fleet's Δ.

vi.hoisted(() => {
  if (process.env.NEXUS_TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.NEXUS_TEST_DATABASE_URL;
});
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: () => {} }));
vi.mock("../../src/middleware/auth.js", () => ({
  requireAuth: async () => {},
  requireOperator: async () => {},
  requireAdmin: async () => {},
  getUserFromRequest: () => ({ sub: "u1", username: "alice", role: "ADMIN" }),
}));

import { executionOf, pickComparison, type AuditExecution } from "../../src/services/audit-baseline.js";
import { buildFleetView, type FleetScan } from "../../src/services/security-fleet.js";
import { requestIds } from "../helpers/request-id.js";

const rid = requestIds();

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const S = (execution: AuditExecution, hardeningIndex = 60, id = execution + hardeningIndex) => ({ id, execution, hardeningIndex });

describe("LYNIS-AGENT — the reference audit (pure)", () => {
  it("execution mode from the agent's answer", () => {
    expect(executionOf({ execution: "task" })).toBe("TRANSIENT");
    expect(executionOf({ execution: "agent-unit" })).toBe("UNIT_FALLBACK");
    expect(executionOf({ hardening_index: 61 })).toBe("LEGACY_AGENT");
    expect(executionOf(null)).toBe("LEGACY_AGENT");
  });

  it("same mode: compared with the previous one", () => {
    const c = pickComparison([S("TRANSIENT", 59, "b"), S("TRANSIENT", 61, "a")]);
    expect(c).toMatchObject({ status: "compared", current: { id: "b" }, reference: { id: "a" } });
    expect(pickComparison([S("LEGACY_AGENT", 1, "b"), S("LEGACY_AGENT", 2, "a")]).status).toBe("compared");
  });

  it("a fallback audit is never compared, and never a reference: the next one goes back to the last clean audit", () => {
    expect(pickComparison([S("UNIT_FALLBACK", 40), S("TRANSIENT", 59)])).toMatchObject({ status: "fallback", reference: null });
    const c = pickComparison([S("TRANSIENT", 50, "c"), S("UNIT_FALLBACK", 40, "f1"), S("UNIT_FALLBACK", 41, "f2"), S("TRANSIENT", 59, "a")]);
    expect(c).toMatchObject({ status: "compared", reference: { id: "a" } });
    expect(pickComparison([S("TRANSIENT"), S("UNIT_FALLBACK")]).status).toBe("none");
  });

  it("a change of mode is not compared; the new audit is the next one's reference", () => {
    expect(pickComparison([S("TRANSIENT", 59, "t1"), S("LEGACY_AGENT", 61, "l")])).toMatchObject({ status: "method_changed", reference: null });
    expect(pickComparison([S("TRANSIENT", 58, "t2"), S("TRANSIENT", 59, "t1"), S("LEGACY_AGENT", 61, "l")])).toMatchObject({ status: "compared", reference: { id: "t1" } });
    // legacy → fallback → transient: the fallback is skipped, the method still changed
    expect(pickComparison([S("TRANSIENT"), S("UNIT_FALLBACK"), S("LEGACY_AGENT")]).status).toBe("method_changed");
    expect(pickComparison([]).status).toBe("none");
  });

  it("fleet Δ follows the same rule", () => {
    const at = (h: number) => new Date(Date.UTC(2026, 11, 11, h));
    const scan = (machineId: string, h: number, idx: number, execution?: AuditExecution): FleetScan => ({
      machineId, hardeningIndex: idx, warningCount: 0, suggestionCount: 0, lynisVersion: "3.1.6", scannedAt: at(h), findingsSource: "report", execution,
    });
    const machines = ["same", "changed", "fallback", "old"].map((id) => ({ id, name: id, os: null, osVersion: null, status: "ONLINE" }));
    const v = buildFleetView(machines, [
      scan("same", 2, 55, "TRANSIENT"), scan("same", 1, 59, "TRANSIENT"),
      scan("changed", 2, 59, "TRANSIENT"), scan("changed", 1, 61, "LEGACY_AGENT"),
      scan("fallback", 2, 40, "UNIT_FALLBACK"), scan("fallback", 1, 59, "TRANSIENT"),
      scan("old", 2, 60), scan("old", 1, 63), // rows without the field: LEGACY_AGENT
    ], [], [], at(3));
    const row = (id: string) => v.rows.find((r) => r.machineId === id)!;
    expect(row("same")).toMatchObject({ delta: -4, deltaStatus: "compared", execution: "TRANSIENT" });
    expect(row("changed")).toMatchObject({ delta: null, deltaStatus: "method_changed" });
    expect(row("fallback")).toMatchObject({ delta: null, deltaStatus: "fallback", execution: "UNIT_FALLBACK", hardeningIndex: 40 });
    expect(row("old")).toMatchObject({ delta: -3, deltaStatus: "compared", execution: "LEGACY_AGENT" });
  });

  it("the migration: one enum, existing audits = LEGACY_AGENT; the screens say it", () => {
    const sql = read("backend/prisma/migrations/20261211030000_audit_execution/migration.sql");
    expect(sql).toContain(`CREATE TYPE "AuditExecution" AS ENUM ('TRANSIENT', 'UNIT_FALLBACK', 'LEGACY_AGENT');`);
    expect(sql).toContain(`ADD COLUMN "execution" "AuditExecution" NOT NULL DEFAULT 'LEGACY_AGENT';`);
    for (const l of ["fr", "en"]) {
      const s = JSON.parse(read(`frontend/src/i18n/locales/${l}/security.json`));
      expect(s.auditFallback.banner).toBeTruthy();
      expect(s.lynisFindings.diff.methodChanged && s.lynisFindings.diff.fallback && s.trend.methodChanged).toBeTruthy();
      expect(s.fleet.delta.method_changed && s.fleet.delta.fallback).toBeTruthy();
    }
    expect(JSON.parse(read("frontend/src/i18n/locales/fr/security.json")).auditFallback.banner).toBe(
      "Audit lancé dans le bac à sable de l'agent : résultat possiblement faussé.",
    );
    const tab = read("frontend/src/components/SecurityTab.tsx");
    expect(tab).toContain('{result.execution === "agent-unit" && (');
    expect(tab).toContain('execution: p.execution === "UNIT_FALLBACK" ? "agent-unit"');
    expect(read("frontend/src/components/LynisFindings.tsx")).toContain('{audit.execution === "UNIT_FALLBACK" && (');
  });
});

const URL = process.env.NEXUS_TEST_DATABASE_URL;
describe.skipIf(!URL)("LYNIS-AGENT — reference audits on a real PostgreSQL", () => {
  const A = "m-lynis-baseline";
  let prisma: typeof import("../../src/services/database.js").prisma;
  const rules: string[] = [];
  beforeAll(async () => {
    prisma = (await import("../../src/services/database.js")).prisma;
    await prisma.machine.upsert({ where: { id: A }, create: { id: A, name: A, status: "ONLINE" }, update: {} });
  });
  beforeEach(async () => {
    await prisma.alertState.deleteMany({ where: { machineId: A } });
    await prisma.securityScan.deleteMany({ where: { machineId: A } });
    await prisma.machineTask.deleteMany({ where: { machineId: A } });
  });
  afterAll(async () => {
    await prisma.alertState.deleteMany({ where: { machineId: A } });
    await prisma.alertRule.deleteMany({ where: { id: { in: rules } } });
    await prisma.auditLog.deleteMany({ where: { machineId: A } });
    await prisma.machine.deleteMany({ where: { id: A } });
    await prisma.$disconnect();
  });

  // an audit as the relay stores it; execution: undefined = agent ≤ 0.4.0
  const scan = async (idx: number, warnings: string[], execution?: "task" | "agent-unit") => {
    const { recordSecurityScan } = await import("../../src/services/security-scan.js");
    await recordSecurityScan(A, {
      hardening_index: idx,
      warnings: warnings.map((id) => ({ id, text: `w ${id}` })),
      suggestions: [{ id: "SSH-7408", text: "s" }],
      ...(execution ? { execution } : {}),
    });
    await new Promise((r) => setTimeout(r, 5));
  };

  it("alerts: change of mode = no alert + new reference; fallback = no alert, never a reference", async () => {
    const { initAlertState, invalidateAlertRulesCache } = await import("../../src/services/alert-engine.js");
    const drop = await prisma.alertRule.create({ data: { name: "la-drop", conditionType: "HARDENING_INDEX_DROP", threshold: 5, machineIds: [A] } });
    const warn = await prisma.alertRule.create({ data: { name: "la-warn", conditionType: "NEW_LYNIS_WARNING", machineIds: [A] } });
    rules.push(drop.id, warn.id);
    invalidateAlertRulesCache();
    await initAlertState();
    const state = async (ruleId: string) => (await prisma.alertState.findFirst({ where: { ruleId, machineId: A }, orderBy: { firedAt: "desc" } }))?.status ?? null;
    const both = async () => [await state(drop.id), await state(warn.id)];

    await scan(70, ["PKGS-7392"]); // agent 0.4.0
    await scan(61, ["PKGS-7392", "AUTH-9308"], "task"); // first 0.5.0 audit: -9 and a new warning, but a new method
    expect(await both()).toEqual([null, null]);
    expect((await prisma.securityScan.findMany({ where: { machineId: A }, orderBy: { scannedAt: "asc" } })).map((s) => s.execution)).toEqual(["LEGACY_AGENT", "TRANSIENT"]);

    await scan(40, ["PKGS-7392", "AUTH-9308", "FIRE-4512"], "agent-unit"); // fallback: -21 and a new warning, ignored
    expect(await both()).toEqual([null, null]);

    await scan(60, ["PKGS-7392", "AUTH-9308"], "task"); // vs the TRANSIENT 61 (not the fallback 40): -1, nothing new
    expect(await both()).toEqual([null, null]);

    await scan(52, ["PKGS-7392", "AUTH-9308", "BOOT-5122"], "task"); // -8 and a new warning vs the last clean audit
    expect(await both()).toEqual(["FIRING", "FIRING"]);
    const fired = await prisma.alertState.findFirst({ where: { ruleId: drop.id, machineId: A, status: "FIRING" } });
    expect(fired!.details).toMatchObject({ previousIndex: 60, hardeningIndex: 52, delta: -8 });

    // a fallback audit right after leaves the alerts as the last clean audit set them
    await scan(80, ["PKGS-7392"], "agent-unit");
    expect(await both()).toEqual(["FIRING", "FIRING"]);
  });

  it("fleet view from the database: Δ against the last clean audit, skipping the fallback in between", async () => {
    const { loadFleetView } = await import("../../src/services/security-fleet.js");
    await scan(59, ["PKGS-7392"], "task");
    await scan(40, ["PKGS-7392"], "agent-unit");
    await scan(55, ["PKGS-7392"], "task");
    const row = (await loadFleetView()).rows.find((r) => r.machineId === A)!;
    expect(row).toMatchObject({ hardeningIndex: 55, delta: -4, deltaStatus: "compared", execution: "TRANSIENT" });
  });

  it("the sheet and the trend: why there is (no) comparison", async () => {
    const { securityRoutes } = await import("../../src/routes/security.js");
    const app = Fastify();
    await app.register(securityRoutes);
    await app.ready();
    const get = async (p: string) => (await app.inject({ method: "GET", url: `/api/machines/${A}/security/${p}` })).json();
    const auditTask = async (execution: string | undefined, idx: number) =>
      prisma.machineTask.create({
        data: { machineId: A, kind: "SECURITY_AUDIT", lockKey: "lynis", status: "SUCCEEDED", requestId: rid(), progress: 100, expiresAt: new Date(), finishedAt: new Date(), result: { hardening_index: idx, report_lines: [`hardening_index=${idx}`], ...(execution ? { execution } : {}) } },
      });

    await scan(70, ["PKGS-7392"]);
    await scan(61, ["PKGS-7392"], "task");
    await auditTask("task", 61);
    let f = await get("findings");
    expect(f).toMatchObject({ diff: null, comparison: "method_changed", audit: { execution: "TRANSIENT" } });
    expect((await get("scans")).trend).toEqual({ status: "method_changed", delta: null });

    await scan(40, ["PKGS-7392", "X-1"], "agent-unit");
    await auditTask("agent-unit", 40);
    f = await get("findings");
    expect(f).toMatchObject({ diff: null, comparison: "fallback", audit: { execution: "UNIT_FALLBACK" } });
    expect((await get("scans")).trend).toEqual({ status: "fallback", delta: null });

    await scan(58, ["PKGS-7392"], "task");
    await auditTask("task", 58);
    f = await get("findings");
    expect(f.comparison).toBe("compared");
    expect(f.diff).toMatchObject({ partial: false, newKeys: [] });
    expect((await get("scans")).trend).toEqual({ status: "compared", delta: -3 }); // vs 61, not 40
    await app.close();
  });
});
