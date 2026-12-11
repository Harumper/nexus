// LYNIS-UX-1 — what Nexus can do about a Lynis finding, and in which order to
// show them. Pure, tested in backend/tests/e2e/lynis-ux-1.test.ts.
//
// The findings come normalized from the backend (GET …/security/findings,
// services/lynis-findings.ts). Here: the finding → remediation table, the
// per-setting coverage of the sshd drop-in and the sysctl file (the values the
// agent writes: agent/internal/actions/ssh_harden.go, security_harden.go), and
// simple, stated priority rules — no opaque score.

export interface LynisFindingView {
  key: string;
  testId: string;
  category: string;
  kind: "warning" | "suggestion";
  text: string;
  desc: string | null;
  detail: string | null;
  solution: string | null;
  field: string | null;
  value: string | null;
  prefval: string | null;
}

export interface FindingsAudit {
  requestId: string;
  finishedAt: string | null;
  lynisVersion: string | null;
  lynisPath: string | null;
  source: "report" | "legacy";
  findings: LynisFindingView[];
  lynisOutdated: boolean;
  vulnerablePackages: string[];
  /** LYNIS-AGENT — how Lynis ran (absent from backends before it) */
  execution?: import("../types").AuditExecutionView;
}

/** Nexus remediations of the Security tab (one row each). */
export type RemedyId = "fail2ban" | "autoUpdates" | "ssh" | "banner" | "coreDumps" | "loginDefs" | "sysctl" | "firewall";

export type Remedy =
  | { type: "action"; id: RemedyId }
  | { type: "updates" }
  | { type: "reboot" }
  | { type: "package"; pkg: string };

/** The state flags of the audit result that tell whether a remediation is in place. */
export interface PostureFlags {
  fail2ban_active?: boolean;
  auto_updates_active?: boolean;
  ssh_hardened?: boolean;
  login_banner_set?: boolean;
  core_dumps_disabled?: boolean;
  login_defs_hardened?: boolean;
  sysctl_network_hardened?: boolean;
  firewall_active?: boolean;
}

export const REMEDY_APPLIED: Record<RemedyId, keyof PostureFlags> = {
  fail2ban: "fail2ban_active",
  autoUpdates: "auto_updates_active",
  ssh: "ssh_hardened",
  banner: "login_banner_set",
  coreDumps: "core_dumps_disabled",
  loginDefs: "login_defs_hardened",
  sysctl: "sysctl_network_hardened",
  firewall: "firewall_active",
};

/** Whole-test remediations (the remediation fixes every finding of the test). */
const TEST_REMEDY: Record<string, Remedy> = {
  "DEB-0880": { type: "action", id: "fail2ban" },
  "PKGS-7420": { type: "action", id: "autoUpdates" },
  "BANN-7126": { type: "action", id: "banner" },
  "BANN-7130": { type: "action", id: "banner" },
  "AUTH-9230": { type: "action", id: "loginDefs" },
  "AUTH-9286": { type: "action", id: "loginDefs" },
  "AUTH-9328": { type: "action", id: "loginDefs" },
  "KRNL-5820": { type: "action", id: "coreDumps" },
  "FIRE-4512": { type: "action", id: "firewall" },
  "FIRE-4513": { type: "action", id: "firewall" },
  "FIRE-4590": { type: "action", id: "firewall" },
  "PKGS-7392": { type: "updates" },
  "KRNL-5830": { type: "reboot" },
  // "install package X" suggestions: the command is shown (Packages tab installs it)
  "DEB-0280": { type: "package", pkg: "libpam-tmpdir" },
  "DEB-0810": { type: "package", pkg: "apt-listbugs" },
  "DEB-0811": { type: "package", pkg: "apt-listchanges" },
  "DEB-0831": { type: "package", pkg: "needrestart" },
  "PKGS-7370": { type: "package", pkg: "debsums" },
  "PKGS-7394": { type: "package", pkg: "apt-show-versions" },
  "AUTH-9262": { type: "package", pkg: "libpam-passwdqc" },
  "HRDN-7230": { type: "package", pkg: "rkhunter" },
  "ACCT-9622": { type: "package", pkg: "acct" },
  "ACCT-9626": { type: "package", pkg: "sysstat" },
  "ACCT-9628": { type: "package", pkg: "auditd" },
};

// sshd options written by `sshd.harden` (99-nexus-hardening.conf).
const SSH_NEXUS: Record<string, string> = {
  maxauthtries: "4",
  logingracetime: "30",
  x11forwarding: "no",
  permitemptypasswords: "no",
  ignorerhosts: "yes",
  hostbasedauthentication: "no",
  permituserenvironment: "no",
  clientaliveinterval: "300",
  clientalivecountmax: "2",
  loglevel: "verbose",
};
// LYNIS-AGENT — options of the "Harden SSH" screen, UNCHECKED by default: when
// Lynis still reports them, the gap is deliberate (the reason is shown) and
// the option is there to close it. MUST match the agent (ssh_harden.go
// parseSshdParams / sshdHardeningDropin; drift guard in lynis-agent.test.ts).
export const SSH_OPTIONAL: Record<string, { option: SshOptionKey; value: string; reason: string }> = {
  maxauthtries: { option: "max_auth_tries_3", value: "3", reason: "maxAuthTries" },
  allowtcpforwarding: { option: "no_tcp_forwarding", value: "no", reason: "tcpForwarding" },
  allowagentforwarding: { option: "no_agent_forwarding", value: "no", reason: "agentForwarding" },
  maxsessions: { option: "max_sessions", value: "2", reason: "maxSessions" },
};
export type SshOptionKey = "max_auth_tries_3" | "no_tcp_forwarding" | "no_agent_forwarding" | "max_sessions";
export interface SshOptions {
  max_auth_tries_3: boolean;
  no_tcp_forwarding: boolean;
  no_agent_forwarding: boolean;
  /** null = not set (sshd's default, 10); else 1–10. */
  max_sessions: number | null;
}
export const SSH_OPTIONS_DEFAULT: SshOptions = { max_auth_tries_3: false, no_tcp_forwarding: false, no_agent_forwarding: false, max_sessions: null };
export const MAX_SESSIONS_RANGE = [1, 10] as const;

// Deliberately never changed by Nexus (anti lock-out golden rule).
const SSH_EXCLUDED: Record<string, string> = {
  permitrootlogin: "lockout",
  passwordauthentication: "lockout",
};

// sysctl keys written by `security.harden_sysctl_network` (99-nexus-network.conf)…
const SYSCTL_NEXUS: Record<string, string> = {
  "net.ipv4.tcp_syncookies": "1",
  "net.ipv4.conf.all.accept_redirects": "0",
  "net.ipv4.conf.default.accept_redirects": "0",
  "net.ipv4.conf.all.secure_redirects": "0",
  "net.ipv4.conf.default.secure_redirects": "0",
  "net.ipv6.conf.all.accept_redirects": "0",
  "net.ipv6.conf.default.accept_redirects": "0",
  "net.ipv4.conf.all.send_redirects": "0",
  "net.ipv4.conf.default.send_redirects": "0",
  "net.ipv4.conf.all.accept_source_route": "0",
  "net.ipv4.conf.default.accept_source_route": "0",
  "net.ipv6.conf.all.accept_source_route": "0",
  "net.ipv6.conf.default.accept_source_route": "0",
  "net.ipv4.conf.all.log_martians": "1",
  "net.ipv4.conf.default.log_martians": "1",
  "net.ipv4.icmp_echo_ignore_broadcasts": "1",
  "net.ipv4.icmp_ignore_bogus_error_responses": "1",
  "kernel.kptr_restrict": "2",
  "kernel.dmesg_restrict": "1",
  "fs.protected_hardlinks": "1",
  "fs.protected_symlinks": "1",
  "fs.protected_fifos": "2",
  "kernel.sysrq": "0",
  "kernel.unprivileged_bpf_disabled": "1",
};
// …and by `security.disable_core_dumps` (99-nexus-coredump.conf).
const SYSCTL_COREDUMP: Record<string, string> = { "fs.suid_dumpable": "0" };
// Not applied on purpose: the reason is shown.
const SYSCTL_EXCLUDED: Record<string, string> = {
  "kernel.modules_disabled": "modules",
  "net.ipv4.conf.all.forwarding": "forwarding",
  "net.ipv4.conf.all.rp_filter": "rpFilter",
  "net.ipv4.conf.default.rp_filter": "rpFilter",
};

/** How Nexus covers ONE finding. */
export type Coverage =
  | { status: "nexus"; remedy: RemedyId } // Nexus sets Lynis' preferred value
  | { status: "nexusDiffers"; remedy: RemedyId; nexusValue: string } // Nexus sets another value
  | { status: "excluded"; reason: string } // deliberately not changed
  | { status: "optional"; remedy: "ssh"; reason: string; nexusValue: string | null; option: SshOptionKey } // deliberate gap, an unchecked option closes it
  | { status: "none" } // nothing in Nexus for it
  | { status: "unknown"; remedy?: RemedyId }; // old agent: no setting detail

function sameValue(a: string, b: string | null): boolean {
  if (b == null) return false;
  // preferred value may be a list: "(FORCED-COMMANDS-ONLY|NO|…)"
  const wanted = b.replace(/^\(|\)$/g, "").split("|").map((x) => x.trim().toLowerCase());
  return wanted.includes(a.toLowerCase());
}

export function coverageOf(f: LynisFindingView): Coverage {
  if (f.testId === "SSH-7408") {
    if (!f.field) return { status: "unknown", remedy: "ssh" };
    const k = f.field.toLowerCase();
    if (SSH_EXCLUDED[k]) return { status: "excluded", reason: SSH_EXCLUDED[k] };
    const opt = SSH_OPTIONAL[k];
    if (opt && !sameValue(SSH_NEXUS[k] ?? "", f.prefval)) return { status: "optional", remedy: "ssh", reason: opt.reason, nexusValue: SSH_NEXUS[k] ?? null, option: opt.option };
    const v = SSH_NEXUS[k];
    if (v === undefined) return { status: "none" };
    return sameValue(v, f.prefval) ? { status: "nexus", remedy: "ssh" } : { status: "nexusDiffers", remedy: "ssh", nexusValue: v };
  }
  if (f.testId === "KRNL-6000") {
    if (!f.field) return { status: "unknown", remedy: "sysctl" };
    const k = f.field.toLowerCase();
    if (SYSCTL_EXCLUDED[k]) return { status: "excluded", reason: SYSCTL_EXCLUDED[k] };
    for (const [table, remedy] of [
      [SYSCTL_NEXUS, "sysctl"],
      [SYSCTL_COREDUMP, "coreDumps"],
    ] as const) {
      const v = table[k];
      if (v !== undefined) return sameValue(v, f.prefval) ? { status: "nexus", remedy } : { status: "nexusDiffers", remedy, nexusValue: v };
    }
    return { status: "none" };
  }
  const r = TEST_REMEDY[f.testId];
  if (r?.type === "action") return { status: "nexus", remedy: r.id };
  return { status: "none" };
}

/** The remediations offered for a test (distinct; per-setting tests may need two: sysctl + core dumps). */
export function remediesOf(testId: string, findings: LynisFindingView[]): Remedy[] {
  const r = TEST_REMEDY[testId];
  if (r) return [r];
  const ids: RemedyId[] = [];
  for (const f of findings) {
    const c = coverageOf(f);
    if ((c.status === "nexus" || c.status === "nexusDiffers" || c.status === "unknown" || c.status === "optional") && c.remedy && !ids.includes(c.remedy)) ids.push(c.remedy);
  }
  return ids.map((id) => ({ type: "action", id }));
}

export type PriorityReason = "oneClick" | "lynisWarning" | "vulnerablePackages" | "rebootRequired" | "noFirewall" | "rootLogin";

export interface FindingGroup {
  testId: string;
  category: string;
  kind: "warning" | "suggestion";
  text: string;
  findings: LynisFindingView[];
  remedies: Remedy[];
  /** 1 = fixable in one click by Nexus, 2 = high impact, 3 = the rest. */
  priority: 1 | 2 | 3;
  reasons: PriorityReason[];
}

const HIGH: Record<string, PriorityReason> = {
  "PKGS-7392": "vulnerablePackages",
  "KRNL-5830": "rebootRequired",
  "FIRE-4590": "noFirewall",
  "FIRE-4512": "noFirewall",
  "FIRE-4513": "noFirewall",
};

/**
 * A finding a Nexus remediation addresses right now: the remediation sets
 * Lynis' preferred value — or, for an old agent that did not say which setting
 * (status "unknown"), the test has a remediation — and it is not applied yet.
 */
export function isOneClick(f: LynisFindingView, flags: PostureFlags): boolean {
  const c = coverageOf(f);
  if (c.status === "nexus") return !flags[REMEDY_APPLIED[c.remedy]];
  if (c.status === "unknown" && c.remedy) return !flags[REMEDY_APPLIED[c.remedy]];
  return false;
}

/**
 * One group per Lynis test, its findings (one per setting) inside. Rules, in order:
 * 1. one click — at least one finding Nexus fixes now (remediation not applied yet);
 * 2. high impact — a Lynis WARNING, vulnerable packages, reboot required, no
 *    firewall, root login over SSH allowed;
 * 3. the rest.
 */
export function groupFindings(findings: LynisFindingView[], flags: PostureFlags): FindingGroup[] {
  const by = new Map<string, LynisFindingView[]>();
  for (const f of findings) by.set(f.testId, [...(by.get(f.testId) ?? []), f]);
  const groups: FindingGroup[] = [];
  for (const [testId, list] of by) {
    const kind = list.some((f) => f.kind === "warning") ? "warning" : "suggestion";
    const reasons: PriorityReason[] = [];
    if (list.some((f) => isOneClick(f, flags))) reasons.push("oneClick");
    if (kind === "warning") reasons.push("lynisWarning");
    if (HIGH[testId]) reasons.push(HIGH[testId]);
    if (testId === "SSH-7408" && list.some((f) => f.field?.toLowerCase() === "permitrootlogin" && f.value?.toLowerCase() === "yes")) reasons.push("rootLogin");
    const priority = reasons.includes("oneClick") ? 1 : reasons.length > 0 ? 2 : 3;
    groups.push({ testId, category: list[0].category, kind, text: list[0].text, findings: list, remedies: remediesOf(testId, list), priority, reasons });
  }
  return groups.sort((a, b) => a.priority - b.priority || (a.kind === b.kind ? 0 : a.kind === "warning" ? -1 : 1) || a.testId.localeCompare(b.testId));
}

/** The CISOfy control page of a test (well-formed IDs only). */
export function cisofyUrl(testId: string): string | null {
  return /^[A-Z][A-Z0-9]*-[A-Z0-9]+$/.test(testId) ? `https://cisofy.com/lynis/controls/${testId}/` : null;
}

/** Categories with a translated label (security:lynisFindings.categories.*); others show the raw prefix. */
export const KNOWN_CATEGORIES = [
  "ACCT", "AUTH", "BANN", "BOOT", "CONT", "CRYP", "DBS", "DEB", "FILE", "FINT", "FIRE", "HOME", "HRDN", "HTTP",
  "INSE", "KRB", "KRNL", "LDAP", "LOGG", "MACF", "MAIL", "MALW", "NAME", "NETW", "PKGS", "PRNT", "PROC", "SCHD",
  "SHLL", "SNMP", "SSH", "STRG", "TIME", "TOOL", "USB",
] as const;

/** Tests with a short Nexus explanation (security:lynisFindings.explain.<ID>). */
export const EXPLAINED_TESTS = [
  "SSH-7408", "KRNL-6000", "DEB-0880", "PKGS-7420", "BANN-7126", "BANN-7130", "AUTH-9230", "AUTH-9286",
  "AUTH-9328", "KRNL-5820", "FIRE-4590", "PKGS-7392", "KRNL-5830", "FILE-6310",
] as const;

// ── Lynis version ────────────────────────────────────────────────────────────

/** Latest Lynis release Nexus knows of (updated with Nexus releases; no network call). */
export const LYNIS_LATEST_KNOWN = "3.1.6";

function cmpVersion(a: string, b: string): number {
  const pa = a.split(".").map((x) => parseInt(x, 10) || 0);
  const pb = b.split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export interface LynisVersionNote {
  version: string | null;
  /** distro = the Debian/Ubuntu package (/usr/sbin/lynis). */
  origin: "distro" | "other" | "unknown";
  /** A newer release exists upstream (CISOfy): Nexus knows a newer one, or Lynis said so. */
  newerUpstream: boolean;
}

export function lynisVersionNote(version: string | null, path: string | null, lynisOutdated: boolean): LynisVersionNote {
  const v = version && /^\d+(\.\d+)*$/.test(version.trim()) ? version.trim() : null;
  return {
    version: v,
    origin: path === "/usr/sbin/lynis" ? "distro" : path ? "other" : "unknown",
    newerUpstream: lynisOutdated || (v !== null && cmpVersion(v, LYNIS_LATEST_KNOWN) < 0),
  };
}

// ── LYNIS-UX-2: comparison with the previous audit, accepted findings ────────

export interface FindingsDiffView {
  previousAt: string;
  /** Compared by test ID only (one of the two audits had no per-setting detail). */
  partial: boolean;
  newKeys: string[];
  resolved: Array<{ key: string; testId: string; text: string; detail: string | null }>;
}

export interface AcceptanceView {
  id: string;
  testId: string;
  /** null = every finding of the test. */
  key: string | null;
  status: "ACCEPTED" | "NOT_APPLICABLE";
  reason: string;
  username: string | null;
  createdAt: string;
}

/**
 * LYNIS-AGENT — settings Nexus proposes to mark "not applicable" (one click
 * opens the acceptance dialog, reason prefilled; the operator confirms). IP
 * forwarding is marked automatically by the backend when Docker is present
 * (finding-acceptances.ts AUTO_NOT_APPLICABLE, username AUTO_USERNAME).
 */
export const NOT_APPLICABLE_PROPOSALS: Record<string, string> = {
  "KRNL-6000|kernel.modules_disabled": "modules",
  "KRNL-6000|net.ipv4.conf.all.forwarding": "forwarding",
};
export const AUTO_USERNAME = "Nexus (automatic)";

/** An acceptance Nexus created itself (no user). */
export function isAutomatic(a: Pick<AcceptanceView, "username">): boolean {
  return a.username === AUTO_USERNAME;
}

export interface FindingsResponse {
  audit: FindingsAudit | null;
  diff: FindingsDiffView | null;
  /** LYNIS-AGENT — why diff is null: fallback audit, new audit method, no reference */
  comparison?: import("../types").ComparisonStatusView;
  acceptances: AcceptanceView[];
}

/** The acceptance covering a finding (its own, else the whole test's), if any. */
export function acceptanceFor(f: { testId: string; key: string }, acceptances: AcceptanceView[]): AcceptanceView | null {
  return acceptances.find((a) => a.testId === f.testId && a.key === f.key) ?? acceptances.find((a) => a.testId === f.testId && a.key === null) ?? null;
}

/** Open findings (shown, prioritized) and accepted ones (hidden by default). */
export function splitAccepted<T extends { testId: string; key: string }>(findings: T[], acceptances: AcceptanceView[]): { open: T[]; accepted: Array<{ finding: T; acceptance: AcceptanceView }> } {
  const open: T[] = [];
  const accepted: Array<{ finding: T; acceptance: AcceptanceView }> = [];
  for (const f of findings) {
    const a = acceptanceFor(f, acceptances);
    if (a) accepted.push({ finding: f, acceptance: a });
    else open.push(f);
  }
  return { open, accepted };
}

/** A finding new since the previous audit (only when there is a comparison). */
export function isNewFinding(f: { key: string }, diff: FindingsDiffView | null): boolean {
  return !!diff && diff.newKeys.includes(f.key);
}
