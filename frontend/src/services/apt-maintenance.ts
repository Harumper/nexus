// UPD-2d — what the apt diagnosis shows and which repair it proposes. Display
// only: the agent decides (it refuses a repair with a lock held, and a
// fix-broken that would remove a critical package, whatever the button says).

export type AptRepairOperation = "configure" | "fix-broken" | "refresh-index";

export interface AptLock {
  path: string;
  pid: number;
  command?: string;
}

export interface AptFixPlan {
  ok?: boolean;
  install?: string[];
  remove?: string[];
  critical_remove?: string[];
  essential_warning?: boolean;
  error?: string;
}

export interface AptDiagnosis {
  locks?: AptLock[];
  dpkg_audit?: string[];
  apt_check_ok?: boolean;
  apt_check_output?: string;
  fix_broken?: AptFixPlan;
}

const list = <T,>(v: T[] | undefined | null): T[] => (Array.isArray(v) ? v : []);

/** fix-broken would remove something the agent refuses to remove. */
export function fixBrokenRefused(p: AptFixPlan | undefined): boolean {
  return !!p && (p.essential_warning === true || list(p.critical_remove).length > 0);
}

export interface AptProposal {
  op: AptRepairOperation;
  /** null = can be run; else why not (i18n key suffix). */
  blocked: null | "lock" | "critical";
}

/**
 * The repairs to propose, in the order to run them: finish configuring dpkg,
 * then fix the dependencies; refreshing the index is always offered. Any
 * held lock blocks every repair (Nexus never removes one: wait for it).
 */
export function aptProposals(d: AptDiagnosis | null): AptProposal[] {
  if (!d) return [];
  const locked = list(d.locks).length > 0;
  const out: AptProposal[] = [];
  if (list(d.dpkg_audit).length > 0) out.push({ op: "configure", blocked: locked ? "lock" : null });
  const brokenDeps = d.apt_check_ok === false || list(d.fix_broken?.install).length > 0 || list(d.fix_broken?.remove).length > 0;
  if (brokenDeps) out.push({ op: "fix-broken", blocked: locked ? "lock" : fixBrokenRefused(d.fix_broken) ? "critical" : null });
  out.push({ op: "refresh-index", blocked: locked ? "lock" : null });
  return out;
}

/** Nothing wrong: no lock, nothing half-configured, dependencies consistent. */
export function aptHealthy(d: AptDiagnosis | null): boolean {
  return !!d && list(d.locks).length === 0 && list(d.dpkg_audit).length === 0 && d.apt_check_ok !== false && list(d.fix_broken?.remove).length === 0 && list(d.fix_broken?.install).length === 0;
}
