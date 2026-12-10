import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// LYNIS-UX-3 — the fleet security view: one row per machine (index, Δ since the
// previous audit, open findings = accepted excluded, Lynis version, distro,
// last audit + stale flag) and the open findings shared by several machines.
// Read-only, database only.

vi.hoisted(() => {
  if (process.env.NEXUS_TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.NEXUS_TEST_DATABASE_URL;
});
vi.mock("../../src/middleware/auth.js", () => ({
  requireAuth: async () => {},
  requireAdmin: async () => {},
  requireOperator: async () => {},
  getUserFromRequest: () => ({ sub: "u1", username: "ro", role: "READONLY" }),
}));
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: () => {} }));

import { buildFleetView, STALE_AFTER_DAYS, type FleetScan, type FleetFinding } from "../../src/services/security-fleet.js";
import { sortFleetRows, warningsOf, type FleetRow } from "../../../frontend/src/services/security-fleet";

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const NOW = new Date("2026-12-11T12:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
const scan = (machineId: string, idx: number, d: number, source: string | null = "report", extra: Partial<FleetScan> = {}): FleetScan => ({
  machineId, hardeningIndex: idx, warningCount: 2, suggestionCount: 40, lynisVersion: "3.1.6", scannedAt: daysAgo(d), findingsSource: source, ...extra,
});
const fnd = (machineId: string, key: string, kind = "suggestion"): FleetFinding => ({ machineId, key, testId: key.split("|")[0], kind, text: `text ${key}`, detail: null, field: key.split("|")[1] ?? null });
const machines = [
  { id: "a", name: "alpha", os: "Ubuntu", osVersion: "24.04", status: "ONLINE" },
  { id: "b", name: "bravo", os: "Ubuntu", osVersion: "26.04", status: "ONLINE" },
  { id: "c", name: "charlie", os: null, osVersion: null, status: "OFFLINE" },
  { id: "d", name: "delta", os: "Debian", osVersion: "12", status: "ONLINE" },
];

describe("LYNIS-UX-3 — fleet view rules", () => {
  const view = buildFleetView(
    machines,
    [scan("a", 60, 1), scan("a", 64, 8), scan("b", 70, 2), scan("b", -1, 9), scan("d", 55, STALE_AFTER_DAYS + 1, null, { warningCount: 3, suggestionCount: 33, lynisVersion: "3.0.9" })],
    [fnd("a", "SSH-7408|port"), fnd("a", "PKGS-7392|x", "warning"), fnd("a", "FILE-6310|/tmp"), fnd("b", "SSH-7408|port"), fnd("b", "FILE-6310|/tmp"), fnd("b", "PKGS-7392|x", "warning")],
    [{ machineId: "b", testId: "FILE-6310", key: null }],
    NOW
  );
  const row = (id: string) => view.rows.find((r) => r.machineId === id)!;

  it("index and Δ from the last two SCORED audits; distro; Lynis version", () => {
    expect(row("a")).toMatchObject({ hardeningIndex: 60, delta: -4, distro: "Ubuntu 24.04", lynisVersion: "3.1.6", stale: false });
    expect(row("b")).toMatchObject({ hardeningIndex: 70, delta: null }); // the previous audit had no score
    expect(row("c")).toMatchObject({ hardeningIndex: null, delta: null, distro: null, lastAuditAt: null, stale: true, open: null, raw: null });
  });

  it("open findings exclude the accepted ones (counted apart); an audit before findings tracking shows Lynis' raw counts", () => {
    expect(row("a")).toMatchObject({ open: { warnings: 1, suggestions: 2 }, accepted: 0 });
    expect(row("b")).toMatchObject({ open: { warnings: 1, suggestions: 1 }, accepted: 1 });
    expect(row("d")).toMatchObject({ open: null, raw: { warnings: 3, suggestions: 33 }, stale: true, lynisVersion: "3.0.9" });
    expect(warningsOf(row("d") as FleetRow)).toBe(3);
  });

  it("shared findings: open on 2+ machines, warnings first; an accepted one is not shared", () => {
    expect(view.common.map((c) => [c.key, c.machines.map((m) => m.name)])).toEqual([
      ["PKGS-7392|x", ["alpha", "bravo"]],
      ["SSH-7408|port", ["alpha", "bravo"]],
    ]);
    expect(view.common[0].kind).toBe("warning");
    // a warning on 2 machines comes before a suggestion on 3
    const v2 = buildFleetView(machines, [scan("a", 60, 1), scan("b", 60, 1), scan("d", 60, 1)],
      [fnd("a", "AAA-0001|s"), fnd("b", "AAA-0001|s"), fnd("d", "AAA-0001|s"), fnd("a", "ZZZ-0001|w", "warning"), fnd("b", "ZZZ-0001|w", "warning")], [], NOW);
    expect(v2.common.map((c) => c.key)).toEqual(["ZZZ-0001|w", "AAA-0001|s"]);
  });

  it("table sort: weakest first by default; machines without the value always last", () => {
    const names = (by: Parameters<typeof sortFleetRows>[1], dir: "asc" | "desc") => sortFleetRows(view.rows as FleetRow[], by, dir).map((r) => r.name);
    expect(names("index", "asc")).toEqual(["delta", "alpha", "bravo", "charlie"]);
    expect(names("index", "desc")).toEqual(["bravo", "alpha", "delta", "charlie"]);
    expect(names("delta", "asc")).toEqual(["alpha", "bravo", "charlie", "delta"]);
    expect(names("lastAudit", "asc")[3]).toBe("charlie");
    expect(names("warnings", "desc")).toEqual(["delta", "alpha", "bravo", "charlie"]);
  });

  it("wiring: route, page, nav, deep link to the machine's Security tab", () => {
    expect(read("backend/src/routes/security.ts")).toMatch(/"\/api\/security\/fleet",\s*\{ preHandler: \[requireAuth\] \}/);
    expect(read("frontend/src/App.tsx")).toContain('<Route path="/security" element={<SecurityFleet />} />');
    expect(read("frontend/src/components/Layout.tsx")).toContain('{ to: "/security", icon: ShieldCheck, label: t("nav.security") }');
    expect(read("frontend/src/pages/MachineDetail.tsx")).toContain('searchParams.get("tab") === "security" ? "security" : "overview"');
    expect(read("frontend/src/pages/SecurityFleet.tsx")).toContain("sortFleetRows(view.rows, sort.by, sort.dir)");
    // read-only page: no agent action from it
    expect(read("frontend/src/pages/SecurityFleet.tsx")).not.toMatch(/dispatch|startToolAction|runAction/);
  });
});

const URL = process.env.NEXUS_TEST_DATABASE_URL;
describe.skipIf(!URL)("LYNIS-UX-3 — GET /api/security/fleet on a real PostgreSQL", () => {
  const A = "m-ux3-a", B = "m-ux3-b";
  let prisma: typeof import("../../src/services/database.js").prisma;
  let app: ReturnType<typeof Fastify>;
  beforeAll(async () => {
    prisma = (await import("../../src/services/database.js")).prisma;
    for (const [id, name] of [[A, "ux3-alpha"], [B, "ux3-bravo"]]) await prisma.machine.upsert({ where: { id }, create: { id, name, status: "ONLINE", os: "Ubuntu", osVersion: "24.04" }, update: {} });
    const { securityRoutes } = await import("../../src/routes/security.js");
    app = Fastify();
    await securityRoutes(app);
  });
  beforeEach(async () => {
    await prisma.securityScan.deleteMany({ where: { machineId: { in: [A, B] } } });
    await prisma.findingAcceptance.deleteMany({ where: { machineId: { in: [A, B] } } });
  });
  afterAll(async () => {
    await prisma.machine.deleteMany({ where: { id: { in: [A, B] } } });
    await prisma.$disconnect();
  });

  it("last two audits per machine, the LAST one's findings, acceptances applied", async () => {
    const { recordSecurityScan } = await import("../../src/services/security-scan.js");
    const sug = (ids: string[]) => ids.map((id) => ({ id, text: `t ${id}` }));
    await recordSecurityScan(A, { hardening_index: 61, lynis_version: "3.0.9", suggestions: sug(["SSH-7408", "FILE-6310", "OLD-0001"]) });
    await new Promise((r) => setTimeout(r, 5));
    await recordSecurityScan(A, { hardening_index: 58, lynis_version: "3.0.9", warnings: [{ id: "PKGS-7392", text: "vuln" }], suggestions: sug(["SSH-7408", "FILE-6310"]) });
    await recordSecurityScan(B, { hardening_index: 72, lynis_version: "3.1.6", warnings: [{ id: "PKGS-7392", text: "vuln" }], suggestions: sug(["SSH-7408", "FILE-6310"]) });
    await prisma.findingAcceptance.create({ data: { machineId: B, testId: "FILE-6310", status: "NOT_APPLICABLE", reason: "VM" } });
    // a REVOKED acceptance hides nothing
    await prisma.findingAcceptance.create({ data: { machineId: A, testId: "SSH-7408", status: "ACCEPTED", reason: "old", revokedAt: new Date(), revokedBy: "alice" } });
    const v = (await app.inject({ method: "GET", url: "/api/security/fleet" })).json();
    const r = (id: string) => v.rows.find((x: { machineId: string }) => x.machineId === id);
    expect(r(A)).toMatchObject({ hardeningIndex: 58, delta: -3, lynisVersion: "3.0.9", open: { warnings: 1, suggestions: 2 }, accepted: 0, stale: false, distro: "Ubuntu 24.04" });
    expect(r(B)).toMatchObject({ hardeningIndex: 72, delta: null, open: { warnings: 1, suggestions: 1 }, accepted: 1 });
    const mine = v.common.filter((c: { machines: Array<{ id: string }> }) => c.machines.some((m) => m.id === A || m.id === B));
    expect(mine.map((c: { testId: string }) => c.testId)).toEqual(["PKGS-7392", "SSH-7408"]); // FILE-6310 accepted on B; OLD-0001 was in A's previous audit only
  });
});
