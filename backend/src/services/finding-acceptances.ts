// LYNIS-UX-2 — comparison between the last two audits, and accepted findings.
//
// Comparison: the findings of the two most recent audits that recorded them
// (SecurityScan.findingsSource set). Same identity on both sides (key =
// `ID|setting`), except when one side came from an agent without per-setting
// detail ("legacy") and the other with it: then by test ID only ("partial").
//
// Acceptance: per machine; key = one finding, null = every finding of the test.
// Revoked = kept with revokedAt/revokedBy (the audit log has both acts).

import { prisma } from "./database.js";
import { logAudit } from "../middleware/audit.js";
import { pickComparison, REFERENCE_LOOKBACK, type ComparisonStatus } from "./audit-baseline.js";

export interface ScanFindings {
  scannedAt: Date;
  source: string;
  findings: Array<{ key: string; testId: string; kind: string; text: string; detail: string | null }>;
}

export interface FindingsDiff {
  previousAt: string;
  /** Compared by test ID only (one of the two audits has no per-setting detail). */
  partial: boolean;
  /** Keys of the current findings absent from the previous audit. */
  newKeys: string[];
  /** Findings of the previous audit gone from the current one. */
  resolved: Array<{ key: string; testId: string; text: string; detail: string | null }>;
}

/** Pure: what changed between two audits. */
export function diffScans(current: ScanFindings, previous: ScanFindings): FindingsDiff {
  const partial = current.source !== previous.source;
  const id = (f: { key: string; testId: string }) => (partial ? f.testId : f.key);
  const prev = new Set(previous.findings.map(id));
  const cur = new Set(current.findings.map(id));
  const resolvedSeen = new Set<string>();
  return {
    previousAt: previous.scannedAt.toISOString(),
    partial,
    newKeys: current.findings.filter((f) => !prev.has(id(f))).map((f) => f.key),
    resolved: previous.findings
      .filter((f) => !cur.has(id(f)) && !resolvedSeen.has(id(f)) && resolvedSeen.add(id(f)))
      .map((f) => ({ key: f.key, testId: f.testId, text: f.text, detail: f.detail })),
  };
}

/**
 * LYNIS-AGENT — the comparison of the machine's last audit with findings and
 * its reference (audit-baseline.ts: a fallback audit is never compared nor a
 * reference; a change of method is not compared). Findings are loaded for the
 * two audits only.
 */
export async function latestComparison(
  machineId: string,
): Promise<{ status: ComparisonStatus; pair: [ScanFindings, ScanFindings] | null }> {
  const heads = await prisma.securityScan.findMany({
    where: { machineId, findingsSource: { not: null } },
    orderBy: { scannedAt: "desc" },
    take: REFERENCE_LOOKBACK,
    select: { id: true, execution: true },
  });
  const c = pickComparison(heads);
  if (c.status !== "compared" || !c.current || !c.reference) return { status: c.status, pair: null };
  const rows = await prisma.securityScan.findMany({
    where: { id: { in: [c.current.id, c.reference.id] } },
    select: { id: true, scannedAt: true, findingsSource: true, findings: { select: { key: true, testId: true, kind: true, text: true, detail: true } } },
  });
  const of = (id: string): ScanFindings => {
    const r = rows.find((x) => x.id === id)!;
    return { scannedAt: r.scannedAt, source: r.findingsSource as string, findings: r.findings };
  };
  return { status: "compared", pair: [of(c.current.id), of(c.reference.id)] };
}

/** The sheet's comparison: the diff when compared, and why not otherwise. */
export async function latestDiff(machineId: string): Promise<{ status: ComparisonStatus; diff: FindingsDiff | null }> {
  const c = await latestComparison(machineId);
  return { status: c.status, diff: c.pair ? diffScans(c.pair[0], c.pair[1]) : null };
}

// ── acceptances ─────────────────────────────────────────────────────────────

export const ACCEPTANCE_STATUSES = ["ACCEPTED", "NOT_APPLICABLE"] as const;
export type AcceptanceStatus = (typeof ACCEPTANCE_STATUSES)[number];
const TEST_ID_RE = /^[A-Z][A-Z0-9]*-[A-Z0-9]+$/;
export const REASON_MIN = 3;
export const REASON_MAX = 500;
const KEY_MAX = 300;

export interface AcceptanceInput {
  testId: string;
  key: string | null;
  status: AcceptanceStatus;
  reason: string;
}

/** Validates a request body; a string = the refusal. */
export function parseAcceptance(body: unknown): AcceptanceInput | string {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const testId = typeof b.testId === "string" ? b.testId.trim() : "";
  if (!TEST_ID_RE.test(testId)) return "testId must be a Lynis test ID (e.g. FILE-6310)";
  let key: string | null = null;
  if (b.key !== undefined && b.key !== null) {
    if (typeof b.key !== "string" || b.key.length > KEY_MAX || !b.key.startsWith(`${testId}|`)) return "key must be a finding key of this test";
    key = b.key;
  }
  if (!(ACCEPTANCE_STATUSES as readonly unknown[]).includes(b.status)) return "status must be ACCEPTED or NOT_APPLICABLE";
  const reason = typeof b.reason === "string" ? b.reason.trim() : "";
  if (reason.length < REASON_MIN || reason.length > REASON_MAX) return `reason is required (${REASON_MIN}-${REASON_MAX} characters)`;
  return { testId, key, status: b.status as AcceptanceStatus, reason };
}

/** Pure: does an acceptance cover this finding (same key, or the whole test)? */
export function covers(a: { testId: string; key: string | null }, f: { testId: string; key: string }): boolean {
  return a.testId === f.testId && (a.key === null || a.key === f.key);
}

export function activeAcceptances(machineId: string) {
  return prisma.findingAcceptance.findMany({
    where: { machineId, revokedAt: null },
    orderBy: { createdAt: "desc" },
  });
}

export async function createAcceptance(machineId: string, input: AcceptanceInput, user: { sub?: string; username?: string } | null) {
  const a = await prisma.findingAcceptance.create({
    data: { machineId, testId: input.testId, key: input.key, status: input.status, reason: input.reason, userId: user?.sub ?? null, username: user?.username ?? null },
  });
  await logAudit({
    action: "FINDING_ACCEPTED",
    resource: "finding",
    resourceId: a.id,
    userId: user?.sub,
    machineId,
    details: { testId: a.testId, key: a.key, status: a.status, reason: a.reason },
  });
  return a;
}

/** Revokes an active acceptance of this machine; null if there is none with this id. */
export async function revokeAcceptance(machineId: string, id: string, user: { sub?: string; username?: string } | null) {
  const r = await prisma.findingAcceptance.updateMany({
    where: { id, machineId, revokedAt: null },
    data: { revokedAt: new Date(), revokedBy: user?.username ?? user?.sub ?? null },
  });
  if (r.count === 0) return null;
  const a = await prisma.findingAcceptance.findUnique({ where: { id } });
  await logAudit({
    action: "FINDING_REVOKED",
    resource: "finding",
    resourceId: id,
    userId: user?.sub,
    machineId,
    details: { testId: a?.testId, key: a?.key, status: a?.status },
  });
  return a;
}

/**
 * LYNIS-AGENT — findings Nexus marks "not applicable" by itself, from a fact
 * the agent reports with the audit. Stored as a normal acceptance (no user,
 * `username` = AUTO_USERNAME), audited, revocable like any other. Never
 * re-created once the machine has had one for that finding (active OR
 * revoked): a revocation is the operator's decision and stays.
 */
export const AUTO_USERNAME = "Nexus (automatic)";
export const AUTO_NOT_APPLICABLE: ReadonlyArray<{ key: string; testId: string; when: "docker_present"; reason: string }> = [
  {
    testId: "KRNL-6000",
    key: "KRNL-6000|net.ipv4.conf.all.forwarding",
    when: "docker_present",
    reason: "Docker is present on this machine: it needs IP forwarding (net.ipv4.conf.all.forwarding = 1) for its containers' networks.",
  },
];

/** Pure: the automatic acceptances to create for this audit. */
export function autoAcceptancesFor(
  findings: ReadonlyArray<{ testId: string; key: string }>,
  facts: Record<string, unknown>,
  existing: ReadonlyArray<{ testId: string; key: string | null; revokedAt: Date | null }>,
): Array<{ testId: string; key: string; reason: string }> {
  const out: Array<{ testId: string; key: string; reason: string }> = [];
  for (const rule of AUTO_NOT_APPLICABLE) {
    if (facts[rule.when] !== true) continue;
    if (!findings.some((f) => f.key === rule.key)) continue;
    const had = existing.some((a) => a.testId === rule.testId && (a.key === rule.key || (a.key === null && a.revokedAt === null)));
    if (!had) out.push({ testId: rule.testId, key: rule.key, reason: rule.reason });
  }
  return out;
}

export async function applyAutoAcceptances(machineId: string, findings: ReadonlyArray<{ testId: string; key: string }>, facts: Record<string, unknown>): Promise<number> {
  const testIds = [...new Set(AUTO_NOT_APPLICABLE.map((r) => r.testId))];
  const existing = await prisma.findingAcceptance.findMany({
    where: { machineId, testId: { in: testIds } },
    select: { testId: true, key: true, revokedAt: true },
  });
  const todo = autoAcceptancesFor(findings, facts, existing);
  for (const t of todo) {
    const a = await prisma.findingAcceptance.create({
      data: { machineId, testId: t.testId, key: t.key, status: "NOT_APPLICABLE", reason: t.reason, userId: null, username: AUTO_USERNAME },
    });
    await logAudit({
      action: "FINDING_ACCEPTED",
      resource: "finding",
      resourceId: a.id,
      machineId,
      details: { testId: a.testId, key: a.key, status: a.status, reason: a.reason, automatic: true },
    });
  }
  return todo.length;
}
