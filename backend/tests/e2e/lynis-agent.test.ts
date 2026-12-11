import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// LYNIS-AGENT — agent 0.5.0: the audit answer carries the report's raw lines
// (fixed keys, never interpreted by the agent; the backend derives the
// summary), Lynis and `ss -tlnp` run as transient tasks outside the agent's
// sandbox, "Harden SSH" offers unchecked options, three more sysctl keys, and
// IP forwarding is marked "not applicable" automatically when Docker is there.

const m = vi.hoisted(() => {
  if (process.env.NEXUS_TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.NEXUS_TEST_DATABASE_URL;
  return {};
});
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: () => {} }));
void m;

import { expandAuditData, normalizeAudit } from "../../src/services/lynis-findings.js";
import { relaySecurityAuditResponse } from "../../src/services/security-audit-relay.js";
import { autoAcceptancesFor, AUTO_NOT_APPLICABLE, AUTO_USERNAME } from "../../src/services/finding-acceptances.js";
import { TASK_RULES } from "../../src/services/machine-tasks.js";
import { waitFor } from "../helpers/wait-for.js";
import {
  coverageOf,
  SSH_OPTIONAL,
  SSH_OPTIONS_DEFAULT,
  MAX_SESSIONS_RANGE,
  NOT_APPLICABLE_PROPOSALS,
  AUTO_USERNAME as FRONT_AUTO_USERNAME,
  isAutomatic,
  type LynisFindingView,
} from "../../../frontend/src/services/lynis-remediation";

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const fixture = (v: "2404" | "2604") => read(`backend/tests/fixtures/lynis-${v}-weak-ssh.dat`).split("\n").filter(Boolean);

// what agent 0.5.0 sends: the fixture's finding lines + the scalar keys it keeps
const header = [
  "report_datetime_start=2026-12-11 08:00:00",
  "report_datetime_end=2026-12-11 08:03:12",
  "lynis_version=3.0.9",
  "os_fullname=Ubuntu 26.04 LTS",
  "hardening_index=63",
  "tests_executed=ACCT-9622|AUTH-9230|SSH-7408|",
  "tests_skipped=BOOT-5104|",
  "firewall_active=0",
  "firewall_empty_ruleset=1",
  "exception_event[]=LOGG-2154|syslog|",
];
// the real report's own scalars (hardening_index=56, lynis_version=3.1.6) are dropped: the header's win
const findingLines = (v: "2404" | "2604") => fixture(v).filter((l) => /^(warning|suggestion|details|vulnerable_package)\[\]=/.test(l));
const agentAnswer = (lines = [...header, ...findingLines("2604")], extra: Record<string, unknown> = {}) => ({
  report_lines: lines,
  execution: "task",
  lynis_exit_code: 0,
  lynis_path: "/usr/sbin/lynis",
  ssh_hardened: true,
  sysctl_network_hardened: false,
  docker_present: true,
  ...extra,
});

describe("LYNIS-AGENT — the backend derives the summary from the raw lines", () => {
  it("summary fields = what the old agent computed, from the lines only", () => {
    const lines = [...header, ...findingLines("2604")];
    const d = expandAuditData(agentAnswer(lines)) as Record<string, any>;
    const w = lines.filter((l) => l.startsWith("warning[]=")).length;
    const s = lines.filter((l) => l.startsWith("suggestion[]=")).length;
    expect(d).toMatchObject({
      hardening_index: 63,
      lynis_version: "3.0.9",
      os_fullname: "Ubuntu 26.04 LTS",
      scan_date: "2026-12-11 08:00:00",
      scan_end: "2026-12-11 08:03:12",
      warning_count: w,
      suggestion_count: s,
      firewall_active: false,
      firewall_empty_ruleset: true,
      tests_executed: 3,
      tests_skipped: 1,
      exception_events: ["LOGG-2154|syslog|"],
      // the agent's own facts are kept
      execution: "task",
      ssh_hardened: true,
      docker_present: true,
    });
    expect(w).toBeGreaterThan(0);
    // legacy {id, text} lists (dialog, old screens): the ID and the line's text
    expect(d.warnings[0]).toEqual({ id: expect.stringMatching(/^[A-Z]+-[0-9A-Z]+$/), text: expect.any(String) });
    expect(d.suggestions.find((x: any) => x.id === "SSH-7408").text).toBe("Consider hardening SSH configuration");
  });

  it("no hardening index → -1; an old agent's answer is left untouched; a clean report is still a 'report' source", () => {
    expect((expandAuditData(agentAnswer(["lynis_version=3.1.6"])) as any).hardening_index).toBe(-1);
    expect((expandAuditData(agentAnswer(["hardening_index=abc"])) as any).hardening_index).toBe(-1);
    const old = { hardening_index: 61, warnings: [{ id: "X-1", text: "t" }], warning_count: 1 };
    expect(expandAuditData(old)).toBe(old);
    expect(expandAuditData(null)).toBeNull();
    expect(normalizeAudit(agentAnswer(["hardening_index=90", "lynis_version=3.1.6"])).source).toBe("report");
    expect(normalizeAudit(old).source).toBe("legacy");
  });

  it("the relay stores, finishes the task and broadcasts the DERIVED result", async () => {
    const recorded: any[] = [];
    const finished: any[] = [];
    const sent: any[] = [];
    relaySecurityAuditResponse("m1", { action_id: "security.audit", request_id: "req_1", success: true, data: agentAnswer() }, {
      broadcast: (msg) => sent.push(msg),
      record: async (_id, data) => void recorded.push(data),
      finishTask: async (_rid, o) => void finished.push(o),
    });
    await waitFor("the relay to record, finish the task and broadcast", () => recorded.length === 1 && finished.length === 1 && sent.length === 1);
    expect(recorded[0].hardening_index).toBe(63);
    expect(finished[0].result.hardening_index).toBe(63);
    expect(sent[0]).toMatchObject({ type: "security.audit.result", data: { hardening_index: 63, lynis_version: "3.0.9", request_id: "req_1" } });
  });

  it("the agent keeps exactly the keys the backend reads (lynisreport.Filter)", () => {
    const go = read("agent/internal/lynisreport/report.go");
    for (const k of ["warning[]", "suggestion[]", "details[]", "vulnerable_package[]", "exception_event[]", "manual_event[]", "hardening_index", "lynis_version", "os_fullname", "firewall_active", "firewall_empty_ruleset"]) {
      expect(go).toContain(`"${k}":`);
    }
    expect(go).toContain('var prefixKeys = []string{"report_datetime_", "tests_"}');
    // never interpreted by the agent
    const audit = read("agent/internal/actions/security_audit.go");
    expect(audit).not.toMatch(/hardening_index|splitLynisItem|parseLynisReport/);
    expect(audit).toContain('"report_lines":');
  });
});

describe("LYNIS-AGENT — transient tasks lynis-audit and listening-ports", () => {
  const task = read("agent/internal/privhelper/task.go");
  it("fixed binaries and argv; limits tied to the backend's task expiry", () => {
    expect(task).toContain('lynisBins = []string{"/usr/sbin/lynis", "/usr/bin/lynis"}');
    expect(task).toContain('ssBins    = []string{"/usr/sbin/ss", "/usr/bin/ss"}');
    expect(task).toContain('argv: []string{firstPresent(lynisBins), "audit", "system", "--quick", "--no-colors"}');
    expect(task).toContain('argv: []string{firstPresent(ssBins), "-Htlnp"}');
    const lynisSec = Number(task.match(/"lynis-audit":\s+(\d+) \* 60,/)![1]) * 60;
    expect(TASK_RULES.SECURITY_AUDIT.maxMs).toBe(lynisSec * 1000 + 60_000);
    const goLimit = read("agent/internal/actions/security_audit.go").match(/lynisTimeout\s*=\s*(\d+) \* time\.Minute/)![1];
    expect(Number(goLimit) * 60).toBe(lynisSec);
  });

  it("the agent goes through the task first, falls back to the in-unit path only if it cannot start", () => {
    const audit = read("agent/internal/actions/security_audit.go");
    expect(audit).toContain('RunTask(rid, a.ID(), "lynis-audit", nil)');
    expect(audit).toContain("return a.inUnitAudit(rid)");
    const ls = read("agent/internal/actions/network_listening.go");
    expect(ls).toContain('RunTask(rid, a.ID(), "listening-ports", nil)');
    expect(ls).toContain("return inUnitListening()");
    // the audit's lines keep the Security tab's channel
    const main = read("agent/cmd/nexus-agent/main.go");
    expect(main).toMatch(/if actionID == "security\.audit" \{\s+typ = transport\.TypeSecurityProgress/);
    // no new sudoers line: covered by `privhelper *`; never a systemd-run line
    const sudoers = read("scripts/install-agent.sh");
    expect(sudoers).not.toMatch(/NOPASSWD: \S*systemd-run/);
  });
});

describe("LYNIS-AGENT — sshd options (unchecked) and the Lynis sheet", () => {
  const ssh = normalizeAudit({ report_lines: fixture("2604") }).findings as LynisFindingView[];
  const field = (name: string) => ssh.find((f) => f.field === name)!;

  it("each option the screen offers is one the agent accepts and writes", () => {
    const go = read("agent/internal/actions/ssh_harden.go");
    for (const o of Object.values(SSH_OPTIONAL)) expect(go).toContain(`"${o.option}"`);
    expect(go).toContain('extra.WriteString("AllowTcpForwarding no\\n")');
    expect(go).toContain('extra.WriteString("AllowAgentForwarding no\\n")');
    expect(go).toContain('"MaxAuthTries 4\\n", "MaxAuthTries 3\\n"');
    expect(go).toContain('fmt.Fprintf(&extra, "MaxSessions %d\\n", o.MaxSessions)');
    expect(go).toContain(`maxSessionsMin = ${MAX_SESSIONS_RANGE[0]}`);
    expect(go).toContain(`maxSessionsMax = ${MAX_SESSIONS_RANGE[1]}`);
    expect(Object.values(SSH_OPTIONS_DEFAULT)).toEqual([false, false, false, null]); // all unchecked
  });

  it("SSH-7408 setting by setting: fixed / deliberate gap (with its reason) / never touched", () => {
    expect(coverageOf(field("LogLevel")).status).toBe("nexus");
    for (const [f, reason] of [
      ["MaxAuthTries", "maxAuthTries"],
      ["AllowTcpForwarding", "tcpForwarding"],
      ["AllowAgentForwarding", "agentForwarding"],
      ["MaxSessions", "maxSessions"],
    ] as const) {
      expect(coverageOf(field(f))).toMatchObject({ status: "optional", remedy: "ssh", reason });
    }
    expect(coverageOf(field("PermitRootLogin"))).toEqual({ status: "excluded", reason: "lockout" });
    for (const l of ["fr", "en"]) {
      const s = JSON.parse(read(`frontend/src/i18n/locales/${l}/security.json`));
      for (const r of ["maxAuthTries", "tcpForwarding", "agentForwarding", "maxSessions"]) expect(s.lynisFindings.optional[r], `${l} ${r}`).toBeTruthy();
      expect(s.lynisFindings.coverage.optional).toContain("{{reason}}");
      for (const k of ["max_auth_tries_3", "no_tcp_forwarding", "no_agent_forwarding"]) expect(s.sshOptions[k].hint).toBeTruthy();
    }
  });

  it("the screen sends the options to the preview and to the apply", () => {
    const tab = read("frontend/src/components/SecurityTab.tsx");
    expect(tab).toContain('api.remediationPreview(machineId, "sshd.harden", { options: next })');
    expect(tab).toContain("api.sshdHarden(machineId, sshOptsRef.current)");
    const api = read("frontend/src/services/api.ts");
    expect(api).toContain('params: options ? { options } : {}');
  });
});

describe("LYNIS-AGENT — sysctl keys and 'not applicable'", () => {
  const ssh = normalizeAudit({ report_lines: fixture("2604") }).findings as LynisFindingView[];
  const field = (name: string) => ssh.find((f) => f.field === name)!;

  it("the three new keys are written by the agent and shown as fixed by Nexus", () => {
    const go = read("agent/internal/actions/security_harden.go");
    for (const [k, v] of [["fs.protected_fifos", "2"], ["kernel.sysrq", "0"], ["kernel.unprivileged_bpf_disabled", "1"]]) {
      expect(go).toContain(`${k} = ${v}\n`);
      expect(coverageOf(field(k))).toEqual({ status: "nexus", remedy: "sysctl" });
    }
    expect(go).not.toMatch(/^kernel\.modules_disabled|^net\.ipv4\.conf\.all\.forwarding/m);
  });

  it("automatic 'not applicable': forwarding with Docker present, once, never against the operator", () => {
    const fw = { testId: "KRNL-6000", key: "KRNL-6000|net.ipv4.conf.all.forwarding" };
    const other = { testId: "KRNL-6000", key: "KRNL-6000|kernel.sysrq" };
    expect(autoAcceptancesFor([fw, other], { docker_present: true }, [])).toEqual([{ testId: fw.testId, key: fw.key, reason: expect.stringContaining("Docker") }]);
    expect(autoAcceptancesFor([fw], { docker_present: false }, [])).toEqual([]);
    expect(autoAcceptancesFor([fw], {}, [])).toEqual([]); // agents up to 0.4.0: no fact, nothing automatic
    expect(autoAcceptancesFor([other], { docker_present: true }, [])).toEqual([]);
    // already had one (active, or revoked by the operator) → never again
    expect(autoAcceptancesFor([fw], { docker_present: true }, [{ testId: fw.testId, key: fw.key, revokedAt: null }])).toEqual([]);
    expect(autoAcceptancesFor([fw], { docker_present: true }, [{ testId: fw.testId, key: fw.key, revokedAt: new Date() }])).toEqual([]);
    // the whole test already accepted → covered
    expect(autoAcceptancesFor([fw], { docker_present: true }, [{ testId: "KRNL-6000", key: null, revokedAt: null }])).toEqual([]);
    expect(autoAcceptancesFor([fw], { docker_present: true }, [{ testId: "KRNL-6000", key: null, revokedAt: new Date() }])).toHaveLength(1);
  });

  it("front and back agree: proposals, the automatic marker, the translated reasons", () => {
    expect(FRONT_AUTO_USERNAME).toBe(AUTO_USERNAME);
    expect(isAutomatic({ username: AUTO_USERNAME })).toBe(true);
    expect(isAutomatic({ username: "alice" })).toBe(false);
    for (const r of AUTO_NOT_APPLICABLE) expect(NOT_APPLICABLE_PROPOSALS[r.key]).toBeTruthy();
    expect(NOT_APPLICABLE_PROPOSALS["KRNL-6000|kernel.modules_disabled"]).toBe("modules");
    for (const l of ["fr", "en"]) {
      const s = JSON.parse(read(`frontend/src/i18n/locales/${l}/security.json`)).lynisFindings;
      for (const p of Object.values(NOT_APPLICABLE_PROPOSALS)) {
        expect(s.proposal[p].length).toBeGreaterThanOrEqual(3);
        expect(s.auto[p]).toBeTruthy();
      }
      expect(s.accept.proposeNA).toBeTruthy();
      expect(s.accept.byNexus).toContain("{{date}}");
    }
    expect(read("frontend/src/components/LynisFindings.tsx")).toContain("t(`lynisFindings.proposal.${target.proposal}`)");
  });
});

const URL = process.env.NEXUS_TEST_DATABASE_URL;
describe.skipIf(!URL)("LYNIS-AGENT — on a real PostgreSQL", () => {
  const ID = "m-lynis-agent";
  let prisma: typeof import("../../src/services/database.js").prisma;
  beforeAll(async () => {
    prisma = (await import("../../src/services/database.js")).prisma;
    await prisma.machine.upsert({ where: { id: ID }, create: { id: ID, name: ID, status: "ONLINE" }, update: {} });
  });
  beforeEach(async () => {
    await prisma.findingAcceptance.deleteMany({ where: { machineId: ID } });
    await prisma.securityScan.deleteMany({ where: { machineId: ID } });
    await prisma.auditLog.deleteMany({ where: { machineId: ID } });
  });
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { machineId: ID } });
    await prisma.machine.deleteMany({ where: { id: ID } });
    await prisma.$disconnect();
  });

  it("an audit with Docker present: forwarding becomes 'not applicable' (Nexus, audited), once; a revocation stays", async () => {
    const { recordSecurityScan } = await import("../../src/services/security-scan.js");
    const { revokeAcceptance } = await import("../../src/services/finding-acceptances.js");
    const data = expandAuditData(agentAnswer());
    await recordSecurityScan(ID, data as any);
    const scan = await prisma.securityScan.findFirst({ where: { machineId: ID } });
    expect(scan).toMatchObject({ hardeningIndex: 63, findingsSource: "report", lynisVersion: "3.0.9" });
    let acc = await prisma.findingAcceptance.findMany({ where: { machineId: ID } });
    expect(acc).toHaveLength(1);
    expect(acc[0]).toMatchObject({ key: "KRNL-6000|net.ipv4.conf.all.forwarding", status: "NOT_APPLICABLE", userId: null, username: AUTO_USERNAME, revokedAt: null });
    const log = await prisma.auditLog.findMany({ where: { machineId: ID, action: "FINDING_ACCEPTED" } });
    expect(log).toHaveLength(1);
    expect(log[0].details).toMatchObject({ automatic: true, testId: "KRNL-6000", status: "NOT_APPLICABLE" }); // `key` is masked by the audit redaction (as for any acceptance)

    await recordSecurityScan(ID, data as any); // second audit: no duplicate
    expect(await prisma.findingAcceptance.count({ where: { machineId: ID } })).toBe(1);

    await revokeAcceptance(ID, acc[0].id, { sub: undefined, username: "alice" });
    await recordSecurityScan(ID, data as any); // the operator revoked it: Nexus does not put it back
    acc = await prisma.findingAcceptance.findMany({ where: { machineId: ID } });
    expect(acc).toHaveLength(1);
    expect(acc[0].revokedBy).toBe("alice");

    // no Docker → nothing automatic
    await prisma.findingAcceptance.deleteMany({ where: { machineId: ID } });
    await recordSecurityScan(ID, expandAuditData(agentAnswer(undefined, { docker_present: false })) as any);
    expect(await prisma.findingAcceptance.count({ where: { machineId: ID } })).toBe(0);
  });
});
