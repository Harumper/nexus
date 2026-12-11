// LYNIS-UX-3 — the fleet's security posture in one table: per machine the last
// audit's hardening index and its change since the previous audit, the OPEN
// findings (accepted ones excluded, LYNIS-UX-2), the Lynis version and the
// distribution, the date of the last audit (stale past STALE_AFTER_DAYS), and
// the findings shared by several machines (one fix → several machines).
//
// Read-only, database only: no agent call.

import { prisma } from "./database.js";
import { covers } from "./finding-acceptances.js";
import { pickComparison, type AuditExecution, type ComparisonStatus } from "./audit-baseline.js";
import { scheduleSummaries, type ScheduleSummary } from "./audit-scheduler.js";

/** An audit older than this is flagged as stale (a weekly schedule + 1 day margin). */
export const STALE_AFTER_DAYS = 8;
/** Findings shown in the "shared by several machines" list. */
export const COMMON_FINDINGS_LIMIT = 30;

export interface FleetScan {
  machineId: string;
  hardeningIndex: number;
  warningCount: number;
  suggestionCount: number;
  lynisVersion: string | null;
  scannedAt: Date;
  findingsSource: string | null;
  /** LYNIS-AGENT — how Lynis ran (absent = LEGACY_AGENT) */
  execution?: AuditExecution;
}

export interface FleetFinding {
  machineId: string;
  key: string;
  testId: string;
  kind: string;
  text: string;
  detail: string | null;
  field: string | null;
}

export interface FleetMachine {
  id: string;
  name: string;
  os: string | null;
  osVersion: string | null;
  status: string;
}

export interface FleetRow {
  machineId: string;
  name: string;
  status: string;
  distro: string | null;
  lynisVersion: string | null;
  lastAuditAt: string | null;
  stale: boolean;
  /** null = no audit, or the audit had no score */
  hardeningIndex: number | null;
  /** index change since the reference audit (audit-baseline.ts); null = not compared (see deltaStatus) */
  delta: number | null;
  /** LYNIS-AGENT — why there is (no) delta: compared | fallback | method_changed | none */
  deltaStatus: ComparisonStatus;
  /** how the last audit ran; null = no audit */
  execution: AuditExecution | null;
  /** open findings (accepted excluded); null = the last audit predates LYNIS-UX-2 (see raw) */
  open: { warnings: number; suggestions: number } | null;
  /** Lynis' own counts of the last audit (accepted included) */
  raw: { warnings: number; suggestions: number } | null;
  accepted: number;
  /** LYNIS-UX-4 — the schedule that governs the machine (own or group), or null */
  schedule: ScheduleSummary | null;
}

export interface CommonFinding {
  key: string;
  testId: string;
  kind: string;
  text: string;
  setting: string | null;
  machines: Array<{ id: string; name: string }>;
}

export interface FleetView {
  generatedAt: string;
  staleAfterDays: number;
  rows: FleetRow[];
  common: CommonFinding[];
}

type Acceptance = { machineId: string; testId: string; key: string | null };

/** Pure: builds the fleet view from the latest two scans per machine, the latest scan's findings and the active acceptances. */
export function buildFleetView(
  machines: FleetMachine[],
  scans: FleetScan[],
  findings: FleetFinding[],
  acceptances: Acceptance[],
  now: Date,
  schedules: Map<string, ScheduleSummary> = new Map()
): FleetView {
  const byMachine = new Map<string, FleetScan[]>();
  for (const s of [...scans].sort((a, b) => b.scannedAt.getTime() - a.scannedAt.getTime())) {
    const l = byMachine.get(s.machineId) ?? [];
    l.push(s);
    byMachine.set(s.machineId, l);
  }
  const accBy = new Map<string, Acceptance[]>();
  for (const a of acceptances) accBy.set(a.machineId, [...(accBy.get(a.machineId) ?? []), a]);
  const openBy = new Map<string, FleetFinding[]>();
  const acceptedCount = new Map<string, number>();
  for (const f of findings) {
    const acc = accBy.get(f.machineId) ?? [];
    if (acc.some((a) => covers(a, f))) {
      acceptedCount.set(f.machineId, (acceptedCount.get(f.machineId) ?? 0) + 1);
      continue;
    }
    openBy.set(f.machineId, [...(openBy.get(f.machineId) ?? []), f]);
  }
  const staleMs = STALE_AFTER_DAYS * 86_400_000;

  const rows: FleetRow[] = machines.map((m) => {
    const list = byMachine.get(m.id) ?? [];
    const last = list[0];
    const scored = (s?: FleetScan) => (s && s.hardeningIndex >= 0 ? s.hardeningIndex : null);
    const idx = scored(last);
    // LYNIS-AGENT — the reference: last clean SCORED audit, same method
    const cmp = pickComparison(
      list.filter((s, i) => i === 0 || s.hardeningIndex >= 0).map((s) => ({ ...s, execution: s.execution ?? ("LEGACY_AGENT" as const) })),
    );
    const prevIdx = cmp.status === "compared" ? scored(cmp.reference ?? undefined) : null;
    const open = last && last.findingsSource ? openBy.get(m.id) ?? [] : null;
    return {
      machineId: m.id,
      name: m.name,
      status: m.status,
      distro: [m.os, m.osVersion].filter(Boolean).join(" ") || null,
      lynisVersion: last?.lynisVersion ?? null,
      lastAuditAt: last ? last.scannedAt.toISOString() : null,
      stale: !last || now.getTime() - last.scannedAt.getTime() > staleMs,
      hardeningIndex: idx,
      delta: idx !== null && prevIdx !== null ? idx - prevIdx : null,
      deltaStatus: cmp.status,
      execution: last ? last.execution ?? "LEGACY_AGENT" : null,
      open: open ? { warnings: open.filter((f) => f.kind === "warning").length, suggestions: open.filter((f) => f.kind !== "warning").length } : null,
      raw: last ? { warnings: last.warningCount, suggestions: last.suggestionCount } : null,
      accepted: acceptedCount.get(m.id) ?? 0,
      schedule: schedules.get(m.id) ?? null,
    };
  });

  // shared open findings: same key on 2+ machines; warnings first, then the most machines
  const names = new Map(machines.map((m) => [m.id, m.name]));
  const shared = new Map<string, CommonFinding>();
  for (const [mid, list] of openBy) {
    for (const f of list) {
      const c = shared.get(f.key) ?? { key: f.key, testId: f.testId, kind: f.kind, text: f.text, setting: f.field ?? f.detail, machines: [] };
      if (!c.machines.some((x) => x.id === mid)) c.machines.push({ id: mid, name: names.get(mid) ?? mid });
      if (f.kind === "warning") c.kind = "warning";
      shared.set(f.key, c);
    }
  }
  const common = [...shared.values()]
    .filter((c) => c.machines.length >= 2)
    .sort((a, b) => Number(b.kind === "warning") - Number(a.kind === "warning") || b.machines.length - a.machines.length || a.key.localeCompare(b.key))
    .slice(0, COMMON_FINDINGS_LIMIT)
    .map((c) => ({ ...c, machines: [...c.machines].sort((a, b) => a.name.localeCompare(b.name)) }));

  return { generatedAt: now.toISOString(), staleAfterDays: STALE_AFTER_DAYS, rows, common };
}

/** Loads what buildFleetView needs: a fixed number of queries (+ one per group schedule), never one per machine. */
export async function loadFleetView(now = new Date()): Promise<FleetView> {
  const machines = await prisma.machine.findMany({
    select: { id: true, name: true, os: true, osVersion: true, status: true },
    orderBy: { name: "asc" },
  });
  const sel = { id: true, machineId: true, hardeningIndex: true, warningCount: true, suggestionCount: true, lynisVersion: true, scannedAt: true, findingsSource: true, execution: true } as const;
  // latest scan per machine, then its possible reference: the latest earlier
  // SCORED audit not run in the fallback (audit-baseline.ts)
  const latest = await prisma.securityScan.findMany({ distinct: ["machineId"], orderBy: [{ machineId: "asc" }, { scannedAt: "desc" }], select: sel });
  const previous = latest.length
    ? await prisma.securityScan.findMany({
        where: { id: { notIn: latest.map((s) => s.id) }, hardeningIndex: { gte: 0 }, execution: { not: "UNIT_FALLBACK" } },
        distinct: ["machineId"],
        orderBy: [{ machineId: "asc" }, { scannedAt: "desc" }],
        select: sel,
      })
    : [];
  const findings = await prisma.securityFinding.findMany({
    where: { scanId: { in: latest.map((s) => s.id) } },
    select: { machineId: true, key: true, testId: true, kind: true, text: true, detail: true, field: true },
  });
  const acceptances = await prisma.findingAcceptance.findMany({ where: { revokedAt: null }, select: { machineId: true, testId: true, key: true } });
  const schedules = await scheduleSummaries(now);
  return buildFleetView(machines, [...latest, ...previous], findings, acceptances, now, schedules);
}
