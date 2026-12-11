import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// LYNIS-UX-1 — findings of a Lynis audit: one per test AND setting, normalized
// on the backend from the raw report (agent LYNIS-AGENT) or the legacy
// {id, text} lists (agents ≤ 0.4.0); the Security tab maps them to Nexus
// remediations and sorts them by stated rules. Fixtures = the finding lines of
// REAL reports (Lynis 3.0.9 / Ubuntu 24.04 and 3.1.6 / Ubuntu 26.04, sshd with
// weak settings), nothing about the host.

const m = vi.hoisted(() => {
  if (process.env.NEXUS_TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.NEXUS_TEST_DATABASE_URL;
  return {};
});
vi.mock("../../src/middleware/auth.js", () => ({
  requireAuth: async () => {},
  requireOperator: async () => {},
  requireAdmin: async () => {},
  getUserFromRequest: () => ({ sub: "u1", role: "READONLY" }),
}));
vi.mock("../../src/middleware/audit.js", () => ({ logAudit: async () => {} }));
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: () => {} }));
void m;

import { normalizeAudit, parseFindingValue, parseDetailsValue, findingKey } from "../../src/services/lynis-findings.js";
import {
  coverageOf,
  groupFindings,
  isOneClick,
  lynisVersionNote,
  remediesOf,
  cisofyUrl,
  KNOWN_CATEGORIES,
  EXPLAINED_TESTS,
  LYNIS_LATEST_KNOWN,
  type LynisFindingView,
} from "../../../frontend/src/services/lynis-remediation";
import { requestIds } from "../helpers/request-id.js";

const rid = requestIds();

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const fixture = (v: "2404" | "2604") => readFileSync(join(__dirname, `../fixtures/lynis-${v}-weak-ssh.dat`), "utf8").split("\n").filter(Boolean);

describe("LYNIS-UX-1 — report parsing (real Lynis reports)", () => {
  it("SSH-7408: one finding per sshd option, with its setting, current and preferred values (both versions)", () => {
    for (const v of ["2404", "2604"] as const) {
      const n = normalizeAudit({ report_lines: fixture(v) });
      expect(n.source).toBe("report");
      const ssh = n.findings.filter((f) => f.testId === "SSH-7408");
      expect(ssh.map((f) => f.field).sort()).toEqual(
        ["AllowAgentForwarding", "AllowTcpForwarding", "ClientAliveCountMax", "LogLevel", "MaxAuthTries", "MaxSessions", "PermitRootLogin", "Port", "TCPKeepAlive", "X11Forwarding"].sort(),
      );
      const mat = ssh.find((f) => f.field === "MaxAuthTries")!;
      expect(mat).toMatchObject({ value: "6", prefval: "3", kind: "suggestion", category: "SSH", detail: "MaxAuthTries (set 6 to 3)" });
      // the detail contains `|` — not split into a solution
      const prl = ssh.find((f) => f.field === "PermitRootLogin")!;
      expect(prl.detail).toBe("PermitRootLogin (set YES to (FORCED-COMMANDS-ONLY|NO|PROHIBIT-PASSWORD|WITHOUT-PASSWORD))");
      expect(prl.solution).toBeNull();
      expect(prl.prefval).toBe("(FORCED-COMMANDS-ONLY|NO|PROHIBIT-PASSWORD|WITHOUT-PASSWORD)");
      expect(ssh.find((f) => f.field === "Port")).toMatchObject({ value: "22", prefval: "" });
      // keys are unique
      expect(new Set(n.findings.map((f) => f.key)).size).toBe(n.findings.length);
    }
  });

  it("KRNL-6000: the summary is expanded into one finding per sysctl key (details[])", () => {
    const n = normalizeAudit({ report_lines: fixture("2604") });
    const k = n.findings.filter((f) => f.testId === "KRNL-6000");
    expect(k.length).toBeGreaterThan(5);
    expect(k.find((f) => f.field === "fs.suid_dumpable")).toMatchObject({ value: "2", prefval: "0", desc: "Restrict core dumps" });
    // the group keeps Lynis' summary as its title
    expect(new Set(k.map((f) => f.text))).toEqual(new Set(["One or more sysctl values differ from the scan profile and could be tweaked"]));
    expect(groupFindings(n.findings as LynisFindingView[], {}).find((g) => g.testId === "KRNL-6000")!.text).toMatch(/^One or more sysctl values differ/);
    expect(k.every((f) => f.solution?.startsWith("Change sysctl value"))).toBe(true);
  });

  it("FILE-6310: one finding per mount point; warnings, vulnerable packages, Lynis' own 'old release' notice", () => {
    const a = normalizeAudit({ report_lines: fixture("2404") });
    const b = normalizeAudit({ report_lines: fixture("2604") });
    expect(a.findings.filter((f) => f.testId === "FILE-6310")).toHaveLength(3);
    expect(b.findings.filter((f) => f.kind === "warning").map((f) => f.testId).sort()).toEqual(["LOGG-2138", "PKGS-7392"]);
    expect(b.vulnerablePackages.length).toBeGreaterThan(0);
    // 3.0.9 writes `suggestion[]=LYNIS|…old…`: not a finding of the machine
    expect(a.lynisOutdated).toBe(true);
    expect(a.findings.some((f) => f.testId === "LYNIS")).toBe(false);
    expect(b.lynisOutdated).toBe(false);
    // "text:" solutions lose their prefix
    expect(b.findings.find((f) => f.testId === "FILE-7524")?.solution).toBe("Use chmod to change file permissions");
  });

  it("legacy results (agent ≤ 0.4.0): the 10 identical SSH-7408 lines become ONE finding; LYNIS is a notice", () => {
    const warnings = [{ id: "PKGS-7392", text: "Found one or more vulnerable packages." }];
    const suggestions = [
      ...Array.from({ length: 10 }, () => ({ id: "SSH-7408", text: "Consider hardening SSH configuration" })),
      { id: "FILE-6310", text: "place /tmp on a separate partition" },
      { id: "FILE-6310", text: "place /var on a separate partition" },
      { id: "LYNIS", text: "This release is more than 4 months old" },
      { id: "", text: "no id" },
    ];
    const n = normalizeAudit({ warnings, suggestions });
    expect(n.source).toBe("legacy");
    expect(n.findings.map((f) => f.testId)).toEqual(["PKGS-7392", "SSH-7408", "FILE-6310", "FILE-6310"]);
    expect(n.lynisOutdated).toBe(true);
    expect(n.findings[1]).toMatchObject({ field: null, detail: null, key: "SSH-7408|consider hardening ssh configuration" });
    expect(normalizeAudit(null).findings).toEqual([]);
    // an old agent's SSH-7408 (setting unknown) stays on top while "Harden SSH" is not applied
    const g = groupFindings(n.findings as LynisFindingView[], {});
    expect(g.find((x) => x.testId === "SSH-7408")).toMatchObject({ priority: 1, reasons: ["oneClick"] });
    expect(groupFindings(n.findings as LynisFindingView[], { ssh_hardened: true }).find((x) => x.testId === "SSH-7408")!.priority).toBe(3);
  });

  it("line parsing edge cases", () => {
    expect(parseFindingValue("KRNL-6000|One or more sysctl values differ||Change sysctl value|")).toEqual({ testId: "KRNL-6000", text: "One or more sysctl values differ", detail: null, solution: "Change sysctl value" });
    expect(parseFindingValue("X-1|t|d")).toEqual({ testId: "X-1", text: "t", detail: "d", solution: null });
    expect(parseFindingValue("|t|-|-|")).toBeNull();
    expect(parseDetailsValue("SSH-7408|sshd|desc:x;field:PermitRootLogin;prefval:(A|B);value:YES;|")).toEqual({ testId: "SSH-7408", desc: "x", field: "PermitRootLogin", prefval: "(A|B)", value: "YES" });
    expect(parseDetailsValue("SSH-7408|sshd|desc:x;|")).toBeNull();
    expect(findingKey("SSH-7408", "MaxAuthTries", "MaxAuthTries (set 6 to 3)", "x")).toBe("SSH-7408|maxauthtries");
  });
});

describe("LYNIS-UX-1 — remediations and priorities", () => {
  const ssh = normalizeAudit({ report_lines: fixture("2604") }).findings as LynisFindingView[];
  const field = (name: string) => ssh.find((f) => f.field === name)!;

  it("SSH coverage per setting = what sshd.harden really writes", () => {
    expect(coverageOf(field("LogLevel"))).toEqual({ status: "nexus", remedy: "ssh" });
    expect(coverageOf(field("X11Forwarding"))).toEqual({ status: "nexus", remedy: "ssh" });
    expect(coverageOf(field("ClientAliveCountMax"))).toEqual({ status: "nexus", remedy: "ssh" });
    // LYNIS-AGENT: a deliberate gap, closed by an unchecked option of "Harden SSH"
    expect(coverageOf(field("MaxAuthTries"))).toEqual({ status: "optional", remedy: "ssh", reason: "maxAuthTries", nexusValue: "4", option: "max_auth_tries_3" });
    expect(coverageOf(field("PermitRootLogin"))).toEqual({ status: "excluded", reason: "lockout" });
    expect(coverageOf(field("AllowTcpForwarding"))).toEqual({ status: "optional", remedy: "ssh", reason: "tcpForwarding", nexusValue: null, option: "no_tcp_forwarding" });
    expect(coverageOf(field("fs.suid_dumpable"))).toEqual({ status: "nexus", remedy: "coreDumps" });
    expect(coverageOf(field("kernel.kptr_restrict"))).toEqual({ status: "nexus", remedy: "sysctl" });
    expect(coverageOf(field("net.ipv4.conf.all.forwarding"))).toEqual({ status: "excluded", reason: "forwarding" });
    expect(coverageOf(field("kernel.sysrq"))).toEqual({ status: "nexus", remedy: "sysctl" }); // LYNIS-AGENT
    // legacy: setting unknown
    expect(coverageOf({ ...field("LogLevel"), field: null })).toEqual({ status: "unknown", remedy: "ssh" });
    expect(remediesOf("KRNL-6000", ssh.filter((f) => f.testId === "KRNL-6000")).map((r) => (r.type === "action" ? r.id : r.type)).sort()).toEqual(["coreDumps", "sysctl"]);
  });

  it("the coverage tables match the agent's files (drift guard)", () => {
    const drop = read("agent/internal/actions/ssh_harden.go");
    const tail = drop.slice(drop.indexOf("const sshdDropinTail = `"), drop.indexOf("`", drop.indexOf("const sshdDropinTail = `") + 26));
    const src = read("frontend/src/services/lynis-remediation.ts");
    const sshTable = src.slice(src.indexOf("const SSH_NEXUS"), src.indexOf("};", src.indexOf("const SSH_NEXUS")));
    for (const line of tail.split("\n")) {
      const mm = /^([A-Z][A-Za-z0-9]+) (\S+)$/.exec(line.trim());
      if (!mm || mm[1] === "Ciphers" || mm[1] === "MACs") continue;
      expect(sshTable).toContain(`${mm[1].toLowerCase()}: "${mm[2].toLowerCase()}"`);
    }
    const harden = read("agent/internal/actions/security_harden.go");
    const net = harden.slice(harden.indexOf("const networkSysctlConf = `"), harden.indexOf("`\n", harden.indexOf("const networkSysctlConf = `") + 30));
    const keys = [...net.matchAll(/^([a-z0-9_.]+) = (\S+)$/gm)];
    expect(keys.length).toBeGreaterThan(15);
    for (const [, k, v] of keys) expect(src).toContain(`"${k}": "${v}"`);
    expect(harden).toContain("fs.suid_dumpable = 0");
  });

  it("priorities: one click (remediation not applied) > high impact > the rest; applied → no longer one click", () => {
    const n = normalizeAudit({ report_lines: fixture("2604") }).findings as LynisFindingView[];
    const none = {};
    const g = groupFindings(n, none);
    const by = (id: string) => g.find((x) => x.testId === id)!;
    expect(by("DEB-0880")).toMatchObject({ priority: 1, reasons: ["oneClick"] });
    expect(by("SSH-7408").priority).toBe(1);
    expect(by("SSH-7408").reasons).toEqual(["oneClick", "rootLogin"]);
    expect(by("PKGS-7392")).toMatchObject({ priority: 2, kind: "warning", reasons: ["lynisWarning", "vulnerablePackages"] });
    expect(by("FIRE-4590").priority).toBe(1); // the firewall wizard, not applied yet
    expect(by("FILE-6310")).toMatchObject({ priority: 3, reasons: [] });
    // sorted by priority
    expect(g.map((x) => x.priority)).toEqual([...g.map((x) => x.priority)].sort());
    const applied = groupFindings(n, { fail2ban_active: true, ssh_hardened: true, firewall_active: true });
    expect(applied.find((x) => x.testId === "DEB-0880")!.priority).toBe(3);
    expect(applied.find((x) => x.testId === "SSH-7408")).toMatchObject({ priority: 2, reasons: ["rootLogin"] });
    expect(applied.find((x) => x.testId === "FIRE-4590")).toMatchObject({ priority: 2, reasons: ["noFirewall"] });
    expect(isOneClick(field("MaxAuthTries"), none)).toBe(false); // Nexus does not set Lynis' value
    expect(remediesOf("PKGS-7392", [])).toEqual([{ type: "updates" }]);
    expect(remediesOf("KRNL-5830", [])).toEqual([{ type: "reboot" }]);
    expect(remediesOf("DEB-0831", [])).toEqual([{ type: "package", pkg: "needrestart" }]);
  });

  it("Lynis version: distribution package, newer release upstream (known version or Lynis' own notice)", () => {
    expect(lynisVersionNote("3.0.9", "/usr/sbin/lynis", false)).toEqual({ version: "3.0.9", origin: "distro", newerUpstream: true });
    expect(lynisVersionNote(LYNIS_LATEST_KNOWN, "/usr/sbin/lynis", false).newerUpstream).toBe(false);
    expect(lynisVersionNote(LYNIS_LATEST_KNOWN, "/usr/local/bin/lynis", true)).toEqual({ version: LYNIS_LATEST_KNOWN, origin: "other", newerUpstream: true });
    expect(lynisVersionNote("garbage", null, false)).toEqual({ version: null, origin: "unknown", newerUpstream: false });
    expect(cisofyUrl("SSH-7408")).toBe("https://cisofy.com/lynis/controls/SSH-7408/");
    expect(cisofyUrl("../x")).toBeNull();
  });

  it("every category / explanation / reason / remedy has its fr and en text", () => {
    for (const lang of ["fr", "en"]) {
      const lf = JSON.parse(read(`frontend/src/i18n/locales/${lang}/security.json`)).lynisFindings;
      for (const c of KNOWN_CATEGORIES) expect(lf.categories[c], `${lang} ${c}`).toBeTruthy();
      for (const e of EXPLAINED_TESTS) expect(lf.explain[e], `${lang} ${e}`).toBeTruthy();
      for (const r of ["oneClick", "lynisWarning", "vulnerablePackages", "rebootRequired", "noFirewall", "rootLogin"]) expect(lf.reason[r]).toBeTruthy();
      for (const r of ["fail2ban", "autoUpdates", "ssh", "banner", "coreDumps", "loginDefs", "sysctl", "firewall"]) expect(lf.remedy[r]).toBeTruthy();
      for (const r of ["lockout", "modules", "forwarding", "rpFilter"]) expect(lf.excluded[r]).toBeTruthy();
    }
  });

  it("wiring: the tab reads the normalized findings; a fix button only brings the remediation row into view", () => {
    const tab = read("frontend/src/components/SecurityTab.tsx");
    expect(tab).toContain("api\n      .securityFindings(machineId)");
    // read on mount (machine change) and after each live audit result
    expect(tab).toContain("liveResultRef.current = false;\n    setFindingsResp(null);\n    void loadFindings();");
    expect(tab).toContain("loadHistory();\n            void loadFindings();");
    for (const id of ["fail2ban", "autoUpdates", "ssh", "banner", "coreDumps", "loginDefs", "sysctl", "firewall"]) expect(tab).toContain(`"remediation-${id}"`);
    expect(tab).toContain("scrollIntoView(");
    expect(read("frontend/src/pages/MachineDetail.tsx")).toContain('onOpenTab={(tab) => setActiveTab(tab)} onReboot={handleReboot}');
  });
});

const URL = process.env.NEXUS_TEST_DATABASE_URL;
describe.skipIf(!URL)("LYNIS-UX-1 — GET /security/findings on a real PostgreSQL", () => {
  const M = "m-lynis-ux1";
  let prisma: typeof import("../../src/services/database.js").prisma;
  beforeAll(async () => {
    prisma = (await import("../../src/services/database.js")).prisma;
    await prisma.machine.upsert({ where: { id: M }, create: { id: M, name: "lynis-ux1", status: "ONLINE" }, update: {} });
    await prisma.machineTask.deleteMany({ where: { machineId: M } });
  });
  afterAll(async () => {
    await prisma.machine.deleteMany({ where: { id: M } });
    await prisma.$disconnect();
  });

  it("no audit → null; the LAST successful audit, normalized (a failed one after it is ignored)", async () => {
    const { securityRoutes } = await import("../../src/routes/security.js");
    const app = Fastify();
    await securityRoutes(app);
    const get = async () => (await app.inject({ method: "GET", url: `/api/machines/${M}/security/findings` })).json();
    expect(await get()).toEqual({ audit: null, diff: null, comparison: "none", acceptances: [] });
    const base = { machineId: M, kind: "SECURITY_AUDIT", lockKey: null, expiresAt: new Date(Date.now() + 60_000) };
    await prisma.machineTask.create({ data: { ...base, requestId: rid(1), status: "SUCCEEDED", finishedAt: new Date(Date.now() - 2000), result: { lynis_version: "3.1.6", lynis_path: "/usr/sbin/lynis", report_lines: fixture("2604") } } });
    await prisma.machineTask.create({ data: { ...base, requestId: rid(2), status: "FAILED", finishedAt: new Date(), errorCode: "AUDIT_FAILED", error: "x" } });
    const { audit } = await get();
    expect(audit).toMatchObject({ requestId: rid(1), lynisVersion: "3.1.6", lynisPath: "/usr/sbin/lynis", source: "report", lynisOutdated: false });
    expect(audit.findings.filter((f: { testId: string }) => f.testId === "SSH-7408")).toHaveLength(10);
  });
});
