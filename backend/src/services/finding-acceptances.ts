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

/** The machine's last two audits that recorded findings (most recent first), or null (fewer than two). */
export async function latestTwoScans(machineId: string): Promise<[ScanFindings, ScanFindings] | null> {
  const scans = await prisma.securityScan.findMany({
    where: { machineId, findingsSource: { not: null } },
    orderBy: { scannedAt: "desc" },
    take: 2,
    select: { scannedAt: true, findingsSource: true, findings: { select: { key: true, testId: true, kind: true, text: true, detail: true } } },
  });
  if (scans.length < 2) return null;
  const [cur, prev] = scans.map((s) => ({ scannedAt: s.scannedAt, source: s.findingsSource as string, findings: s.findings }));
  return [cur, prev];
}

/** The comparison of the machine's last two audits with findings, or null (fewer than two). */
export async function latestDiff(machineId: string): Promise<FindingsDiff | null> {
  const two = await latestTwoScans(machineId);
  return two ? diffScans(two[0], two[1]) : null;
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
