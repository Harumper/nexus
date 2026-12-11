import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// LYNIS-UX-2 — each audit keeps its findings (SecurityFinding), the Security
// tab shows what changed since the previous audit, and a finding can be
// accepted ("risk accepted" / "not applicable") with a reason and an author:
// hidden by default, revocable, both acts in the audit log.

const m = vi.hoisted(() => {
  if (process.env.NEXUS_TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.NEXUS_TEST_DATABASE_URL;
  return { user: { sub: "u-op", username: "alice", role: "OPERATOR" } as { sub: string; username: string; role: string } };
});
vi.mock("../../src/middleware/auth.js", () => ({
  requireAuth: async () => {},
  requireAdmin: async () => {},
  requireOperator: async (_req: unknown, reply: { code: (n: number) => { send: (b: unknown) => void } }) => {
    if (m.user.role !== "ADMIN" && m.user.role !== "OPERATOR") reply.code(403).send({ error: "Operator access required" });
  },
  getUserFromRequest: () => m.user,
}));
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: () => {} }));

import { diffScans, parseAcceptance, covers } from "../../src/services/finding-acceptances.js";
import { acceptanceFor, splitAccepted, isNewFinding, type AcceptanceView } from "../../../frontend/src/services/lynis-remediation";

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const fixture = (v: "2404" | "2604") => readFileSync(join(__dirname, `../fixtures/lynis-${v}-weak-ssh.dat`), "utf8").split("\n").filter(Boolean);
const F = (testId: string, key: string, text = "t", detail: string | null = null) => ({ key, testId, kind: "suggestion", text, detail });

describe("LYNIS-UX-2 — comparison and acceptance rules", () => {
  it("diff by finding key: new, resolved; partial (by test ID) when one audit had no per-setting detail", () => {
    const prev = { scannedAt: new Date("2026-12-01T00:00:00Z"), source: "report", findings: [F("SSH-7408", "SSH-7408|maxauthtries"), F("SSH-7408", "SSH-7408|loglevel"), F("FILE-6310", "FILE-6310|/tmp")] };
    const cur = { scannedAt: new Date("2026-12-08T00:00:00Z"), source: "report", findings: [F("SSH-7408", "SSH-7408|maxauthtries"), F("DEB-0880", "DEB-0880|install fail2ban")] };
    expect(diffScans(cur, prev)).toEqual({
      previousAt: "2026-12-01T00:00:00.000Z",
      partial: false,
      newKeys: ["DEB-0880|install fail2ban"],
      resolved: [
        { key: "SSH-7408|loglevel", testId: "SSH-7408", text: "t", detail: null },
        { key: "FILE-6310|/tmp", testId: "FILE-6310", text: "t", detail: null },
      ],
    });
    // legacy before, report now: SSH-7408 is NOT "new" (same test), only by test ID
    const legacy = { scannedAt: prev.scannedAt, source: "legacy", findings: [F("SSH-7408", "SSH-7408|consider hardening ssh configuration"), F("AUTH-9230", "AUTH-9230|x"), F("AUTH-9230", "AUTH-9230|y")] };
    const d = diffScans(cur, legacy);
    expect(d.partial).toBe(true);
    expect(d.newKeys).toEqual(["DEB-0880|install fail2ban"]);
    expect(d.resolved.map((r) => r.testId)).toEqual(["AUTH-9230"]); // once per test
  });

  it("acceptance input: Lynis test ID, key of THAT test, status, reason 3-500", () => {
    expect(parseAcceptance({ testId: "FILE-6310", key: null, status: "NOT_APPLICABLE", reason: "VM: one disk" })).toEqual({ testId: "FILE-6310", key: null, status: "NOT_APPLICABLE", reason: "VM: one disk" });
    expect(parseAcceptance({ testId: "SSH-7408", key: "SSH-7408|port", status: "ACCEPTED", reason: "  port 22 kept  " })).toMatchObject({ key: "SSH-7408|port", reason: "port 22 kept" });
    expect(typeof parseAcceptance({ testId: "ssh-7408", status: "ACCEPTED", reason: "abc" })).toBe("string");
    expect(typeof parseAcceptance({ testId: "SSH-7408", key: "FILE-6310|/tmp", status: "ACCEPTED", reason: "abc" })).toBe("string");
    expect(typeof parseAcceptance({ testId: "SSH-7408", status: "IGNORED", reason: "abc" })).toBe("string");
    expect(typeof parseAcceptance({ testId: "SSH-7408", status: "ACCEPTED", reason: "ab" })).toBe("string");
    expect(typeof parseAcceptance({ testId: "SSH-7408", status: "ACCEPTED", reason: "x".repeat(501) })).toBe("string");
    expect(typeof parseAcceptance(null)).toBe("string");
    expect(covers({ testId: "SSH-7408", key: null }, { testId: "SSH-7408", key: "SSH-7408|port" })).toBe(true);
    expect(covers({ testId: "SSH-7408", key: "SSH-7408|port" }, { testId: "SSH-7408", key: "SSH-7408|loglevel" })).toBe(false);
  });

  it("UI: the finding's own acceptance first, else the whole test's; accepted findings leave the list; 'new' needs a comparison", () => {
    const acc = (id: string, testId: string, key: string | null): AcceptanceView => ({ id, testId, key, status: "ACCEPTED", reason: "r", username: "alice", createdAt: "2026-12-10T00:00:00Z" });
    const list = [acc("a1", "SSH-7408", null), acc("a2", "SSH-7408", "SSH-7408|port")];
    expect(acceptanceFor({ testId: "SSH-7408", key: "SSH-7408|port" }, list)!.id).toBe("a2");
    expect(acceptanceFor({ testId: "SSH-7408", key: "SSH-7408|loglevel" }, list)!.id).toBe("a1");
    expect(acceptanceFor({ testId: "FILE-6310", key: "FILE-6310|/tmp" }, list)).toBeNull();
    const s = splitAccepted([{ testId: "SSH-7408", key: "SSH-7408|port" }, { testId: "FILE-6310", key: "FILE-6310|/tmp" }], [acc("a2", "SSH-7408", "SSH-7408|port")]);
    expect(s.open.map((f) => f.key)).toEqual(["FILE-6310|/tmp"]);
    expect(s.accepted.map((x) => x.acceptance.id)).toEqual(["a2"]);
    expect(isNewFinding({ key: "k" }, null)).toBe(false);
    expect(isNewFinding({ key: "k" }, { previousAt: "", partial: false, newKeys: ["k"], resolved: [] })).toBe(true);
  });

  it("wiring: priorities are computed on the OPEN findings only; accept/revoke are OPERATOR routes; the tab gates the buttons the same way", () => {
    const ui = read("frontend/src/components/LynisFindings.tsx");
    expect(ui).toContain("groupFindings(split.open, flags)");
    const routes = read("backend/src/routes/security.ts");
    expect(routes).toMatch(/"\/api\/machines\/:id\/security\/acceptances",\s*\{ preHandler: \[requireOperator\] \}/);
    expect(routes).toMatch(/"\/api\/machines\/:id\/security\/acceptances\/:acceptanceId",\s*\{ preHandler: \[requireOperator\] \}/);
    expect(read("frontend/src/components/SecurityTab.tsx")).toContain('const canAccept = user?.role === "ADMIN" || user?.role === "OPERATOR";');
    const sql = read("backend/prisma/migrations/20261211010000_lynis_findings_acceptances/migration.sql");
    expect(sql).toContain(`ALTER TYPE "AuditAction" ADD VALUE 'FINDING_ACCEPTED';`);
    expect(sql).not.toContain("AptPackage"); // never touch the generated tsvector column
  });
});

const URL = process.env.NEXUS_TEST_DATABASE_URL;
describe.skipIf(!URL)("LYNIS-UX-2 — on a real PostgreSQL", () => {
  const M = "m-lynis-ux2";
  let prisma: typeof import("../../src/services/database.js").prisma;
  let app: ReturnType<typeof Fastify>;
  beforeAll(async () => {
    prisma = (await import("../../src/services/database.js")).prisma;
    await prisma.machine.upsert({ where: { id: M }, create: { id: M, name: "lynis-ux2", status: "ONLINE" }, update: {} });
    // AuditLog.userId references User: the authors must exist, as in real use
    for (const [id, username, role] of [["u-op", "alice", "OPERATOR"], ["u-ro", "bob", "READONLY"]] as const)
      await prisma.user.upsert({ where: { id }, create: { id, username: `ux2-${username}`, email: `${username}@ux2.test`, password: "x", role }, update: {} });
    const { securityRoutes } = await import("../../src/routes/security.js");
    app = Fastify();
    await securityRoutes(app);
  });
  beforeEach(async () => {
    await prisma.securityScan.deleteMany({ where: { machineId: M } });
    await prisma.findingAcceptance.deleteMany({ where: { machineId: M } });
    await prisma.machineTask.deleteMany({ where: { machineId: M } });
    m.user = { sub: "u-op", username: "alice", role: "OPERATOR" };
  });
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { machineId: M } });
    await prisma.machine.deleteMany({ where: { id: M } });
    await prisma.user.deleteMany({ where: { id: { in: ["u-op", "u-ro"] } } });
    await prisma.$disconnect();
  });

  it("each audit keeps its findings; the comparison of the last two (legacy → report = partial)", async () => {
    const { recordSecurityScan } = await import("../../src/services/security-scan.js");
    const { latestDiff } = await import("../../src/services/finding-acceptances.js");
    await recordSecurityScan(M, { hardening_index: 50, suggestions: [{ id: "SSH-7408", text: "Consider hardening SSH configuration" }, { id: "BOOT-5122", text: "grub password" }] });
    expect(await latestDiff(M)).toEqual({ status: "none", diff: null }); // one audit only
    await new Promise((r) => setTimeout(r, 5));
    await recordSecurityScan(M, { hardening_index: 56, report_lines: fixture("2604") });
    const scans = await prisma.securityScan.findMany({ where: { machineId: M }, orderBy: { scannedAt: "asc" }, include: { _count: { select: { findings: true } } } });
    expect(scans.map((s) => [s.findingsSource, s._count.findings > 0])).toEqual([["legacy", true], ["report", true]]);
    const d = (await latestDiff(M)).diff!;
    expect(d.partial).toBe(true);
    expect(d.resolved.map((r) => r.testId)).toEqual(["BOOT-5122"]);
    expect(d.newKeys.some((k) => k.startsWith("SSH-7408|"))).toBe(false);
    // a third audit (report again): compared setting by setting
    await new Promise((r) => setTimeout(r, 5));
    await recordSecurityScan(M, { hardening_index: 57, report_lines: fixture("2604").filter((l) => !l.includes("MaxAuthTries")) });
    const d2 = (await latestDiff(M)).diff!;
    expect(d2.partial).toBe(false);
    expect(d2.resolved.map((r) => r.key)).toEqual(["SSH-7408|maxauthtries"]);
    expect(d2.newKeys).toEqual([]);
  });

  it("findings are pruned beyond the last N audits; the scans stay (trend)", async () => {
    const { recordSecurityScan, pruneOldFindings } = await import("../../src/services/security-scan.js");
    for (let i = 0; i < 3; i++) {
      await recordSecurityScan(M, { hardening_index: 50 + i, suggestions: [{ id: "FILE-6310", text: `x${i}` }] });
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(await pruneOldFindings(M, 2)).toBe(1);
    const scans = await prisma.securityScan.findMany({ where: { machineId: M }, orderBy: { scannedAt: "asc" }, include: { _count: { select: { findings: true } } } });
    expect(scans.map((s) => s._count.findings)).toEqual([0, 1, 1]);
  });

  it("accept (OPERATOR, reason, author, audited) → listed with the findings → revoke (audited) → 404 the second time; READONLY refused", async () => {
    const post = (body: unknown) => app.inject({ method: "POST", url: `/api/machines/${M}/security/acceptances`, payload: body as object });
    m.user = { sub: "u-ro", username: "bob", role: "READONLY" };
    expect((await post({ testId: "FILE-6310", status: "NOT_APPLICABLE", reason: "VM" })).statusCode).toBe(403);
    m.user = { sub: "u-op", username: "alice", role: "OPERATOR" };
    expect((await post({ testId: "FILE-6310", status: "NOT_APPLICABLE", reason: "x" })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: `/api/machines/nope/security/acceptances`, payload: { testId: "FILE-6310", status: "NOT_APPLICABLE", reason: "VM disk" } })).statusCode).toBe(404);
    const r = await post({ testId: "FILE-6310", key: null, status: "NOT_APPLICABLE", reason: "VM: single virtual disk" });
    expect(r.statusCode).toBe(201);
    const a = r.json().acceptance;
    expect(a).toMatchObject({ machineId: M, testId: "FILE-6310", key: null, status: "NOT_APPLICABLE", userId: "u-op", username: "alice", revokedAt: null });
    const view = (await app.inject({ method: "GET", url: `/api/machines/${M}/security/findings` })).json();
    expect(view.acceptances.map((x: { id: string }) => x.id)).toEqual([a.id]);
    const del = () => app.inject({ method: "DELETE", url: `/api/machines/${M}/security/acceptances/${a.id}` });
    const d1 = await del();
    expect(d1.statusCode).toBe(200);
    expect(d1.json().acceptance).toMatchObject({ revokedBy: "alice" });
    expect((await del()).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/api/machines/${M}/security/findings` })).json().acceptances).toEqual([]);
    const logs = await prisma.auditLog.findMany({ where: { machineId: M }, orderBy: { createdAt: "asc" } });
    expect(logs.map((l) => l.action)).toEqual(["FINDING_ACCEPTED", "FINDING_REVOKED"]);
    expect(logs[0].details).toMatchObject({ testId: "FILE-6310", status: "NOT_APPLICABLE", reason: "VM: single virtual disk" });
    // another machine's acceptance cannot be revoked through this one
    const other = await prisma.findingAcceptance.create({ data: { machineId: M, testId: "SSH-7408", status: "ACCEPTED", reason: "r" } });
    expect((await app.inject({ method: "DELETE", url: `/api/machines/m-other/security/acceptances/${other.id}` })).statusCode).toBe(404);
  });
});
