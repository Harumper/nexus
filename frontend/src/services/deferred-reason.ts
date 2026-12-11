// UPD-2c — why a listed update is not installed now, as the agent said it
// (apt-check: held / phased N% / kept back). Display only: the count is the
// backend's (UPD-2b), never re-computed here.

export type DeferredReason = "held" | "phased" | "kept_back";

export interface DeferredInfo {
  deferred?: boolean;
  deferred_reason?: string;
  phased_percent?: number;
}

/** The i18n key suffix and params of a package's badge (null = not deferred). */
export function deferredBadge(p: DeferredInfo, held: boolean): { key: string; params: Record<string, unknown> } | null {
  if (held || p.deferred_reason === "held") return { key: "held", params: {} };
  if (!p.deferred) return null;
  if (p.deferred_reason === "phased") {
    return typeof p.phased_percent === "number" ? { key: "phasedPct", params: { pct: p.phased_percent } } : { key: "phased", params: {} };
  }
  if (p.deferred_reason === "kept_back") return { key: "keptBack", params: {} };
  return { key: "unknown", params: {} }; // an agent from before UPD-2c
}

const ORDER: DeferredReason[] = ["phased", "held", "kept_back"];

/** The non-zero reasons, in a fixed order (empty = the agent gave none). */
export function reasonParts(by: Record<string, unknown> | undefined | null): { reason: DeferredReason; count: number }[] {
  if (!by || typeof by !== "object") return [];
  return ORDER.map((reason) => ({ reason, count: Math.max(0, Number(by[reason]) || 0) })).filter((x) => x.count > 0);
}

/**
 * The check ran in the agent's own unit (its apt-check task could not start):
 * apt does not apply phasing there — phased updates may show as installable.
 */
export function unitFallback(r: { execution?: string } | null | undefined): boolean {
  return !!r && r.execution === "unit-fallback";
}

/** apt's simulation failed: deferred updates could not be told apart. */
export function simulationFailed(r: { package_manager?: string; simulation_ok?: boolean } | null | undefined): boolean {
  return !!r && r.package_manager === "apt" && r.simulation_ok === false;
}
