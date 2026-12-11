// LYNIS-AGENT — which audit a new audit is compared with.
//
// The agent says how Lynis ran (`execution`): "task" = transient unit outside
// the agent's sandbox (agent 0.5.0+), "agent-unit" = the fallback inside it
// (the sandbox hides mounts and processes: possibly skewed), nothing = an
// agent up to 0.4.0 (always inside the sandbox).
//
// Rules (alerts HARDENING_INDEX_DROP / NEW_LYNIS_WARNING, the sheet's "since
// the previous audit", the fleet view's Δ):
//   - a fallback audit is never compared, alerts on nothing, and is never a
//     reference: the next audit is compared with the last clean one;
//   - when the method changed between the audit and its reference (first audit
//     with agent 0.5.0), nothing is compared ("new audit method: difference not
//     compared") and this audit becomes the reference of the next one.

export const AUDIT_EXECUTIONS = ["TRANSIENT", "UNIT_FALLBACK", "LEGACY_AGENT"] as const;
export type AuditExecution = (typeof AUDIT_EXECUTIONS)[number];

/** The execution mode an agent answer stands for. */
export function executionOf(data: unknown): AuditExecution {
  const e = data && typeof data === "object" ? (data as Record<string, unknown>).execution : undefined;
  if (e === "task") return "TRANSIENT";
  if (e === "agent-unit") return "UNIT_FALLBACK";
  return "LEGACY_AGENT";
}

export type ComparisonStatus = "compared" | "fallback" | "method_changed" | "none";

export interface Comparison<S> {
  status: ComparisonStatus;
  current: S | null;
  /** The audit compared with (only when status = "compared"). */
  reference: S | null;
}

/**
 * Pure: the comparison of the most recent audit of `scans` (most recent
 * first, already filtered by the caller: scored ones for the index, ones with
 * findings for the findings).
 */
export function pickComparison<S extends { execution: AuditExecution }>(scans: readonly S[]): Comparison<S> {
  const current = scans[0] ?? null;
  if (!current) return { status: "none", current: null, reference: null };
  if (current.execution === "UNIT_FALLBACK") return { status: "fallback", current, reference: null };
  const reference = scans.slice(1).find((s) => s.execution !== "UNIT_FALLBACK") ?? null;
  if (!reference) return { status: "none", current, reference: null };
  if (reference.execution !== current.execution) return { status: "method_changed", current, reference: null };
  return { status: "compared", current, reference };
}

/** How many recent audits are looked at to find a reference (findings are kept for FINDINGS_KEEP_PER_MACHINE). */
export const REFERENCE_LOOKBACK = 100;
