// LYNIS-UX-3 — the fleet security view (backend: services/security-fleet.ts,
// GET /api/security/fleet). Types + the table's sort, kept pure for the tests.

export interface FleetRow {
  machineId: string;
  name: string;
  status: string;
  distro: string | null;
  lynisVersion: string | null;
  lastAuditAt: string | null;
  stale: boolean;
  hardeningIndex: number | null;
  delta: number | null;
  open: { warnings: number; suggestions: number } | null;
  raw: { warnings: number; suggestions: number } | null;
  accepted: number;
  /** LYNIS-UX-4 — the schedule that governs the machine (own or group), or null */
  schedule: ScheduleSummary | null;
}

export interface ScheduleSummary {
  scheduleId: string;
  source: "MACHINE" | "GROUP";
  groupId: string | null;
  groupName: string | null;
  cadence: "DAILY" | "WEEKLY";
  dayOfWeek: number | null;
  hour: number;
  enabled: boolean;
  nextRunAt: string | null;
}

/** "daily 03:00 UTC" / "Mondays 03:00 UTC" — the i18n keys are the caller's. */
export function scheduleLabelParts(s: Pick<ScheduleSummary, "cadence" | "dayOfWeek" | "hour">): { key: "daily" | "weekly"; day: number | null; time: string } {
  return { key: s.cadence === "DAILY" ? "daily" : "weekly", day: s.cadence === "WEEKLY" ? s.dayOfWeek : null, time: `${String(s.hour).padStart(2, "0")}:00` };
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

export type FleetSort = "index" | "delta" | "warnings" | "lastAudit" | "name";

/** Warnings shown in the table: the open ones, else Lynis' raw count (audit before LYNIS-UX-2). */
export function warningsOf(r: FleetRow): number | null {
  return r.open ? r.open.warnings : r.raw ? r.raw.warnings : null;
}

/**
 * Sort of the table. Default ("index", asc) = the weakest machine first.
 * Machines without the value (never audited, no previous audit…) always go last,
 * whatever the direction: they are not "the best" nor "the worst".
 */
export function sortFleetRows(rows: FleetRow[], by: FleetSort, dir: "asc" | "desc"): FleetRow[] {
  const val = (r: FleetRow): number | string | null => {
    switch (by) {
      case "index": return r.hardeningIndex;
      case "delta": return r.delta;
      case "warnings": return warningsOf(r);
      case "lastAudit": return r.lastAuditAt ? Date.parse(r.lastAuditAt) : null;
      case "name": return r.name.toLowerCase();
    }
  };
  const sign = dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = val(a), vb = val(b);
    if (va === null && vb === null) return a.name.localeCompare(b.name);
    if (va === null) return 1;
    if (vb === null) return -1;
    if (va < vb) return -sign;
    if (va > vb) return sign;
    return a.name.localeCompare(b.name);
  });
}
