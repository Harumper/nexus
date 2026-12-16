// PKG-SEARCH-2 — the Packages tab's rules (pure, tested in
// backend/tests/e2e/pkg-search-2.test.ts). The machine answers (agent
// package.search / package.plan through the backend): this file only reads
// those answers — it never re-decides what apt or SAFE-APT decided.

export type PackageState = "installed" | "config-files" | "incomplete" | "not-installed";

/** One search result (agent pkgsearch.Result). */
export interface PackageSearchResult {
  name: string;
  summary: string;
  match: "exact" | "prefix" | "contains" | "provides";
  state: PackageState;
  held: boolean;
  dpkg_status?: string;
  installed_version?: string;
  /** Given for an ABSENT package only (not installed / rc): an installed one's is subject to phasing. */
  candidate_version?: string;
}

export interface PackageSearchResponse {
  query: string;
  total: number;
  results: PackageSearchResult[];
  /** RFC 3339; "" = apt's index never downloaded on this machine. */
  index_updated_at: string;
}

export interface PlanPackage {
  name: string;
  version: string;
  from?: string;
  origins?: string[];
  arch?: string;
  download_bytes?: number;
  installed_kib?: number;
  critical?: boolean;
}

/** The plan (agent package.plan + the backend's critical-machine refusal). */
export interface PackagePlan {
  operation: "install" | "remove";
  package: string;
  ok: boolean;
  error?: string;
  nothing_to_do: boolean;
  target?: PlanPackage;
  install: PlanPackage[];
  remove: PlanPackage[];
  refused: string[];
  refusal_code?: string;
  download_bytes: number;
  installed_delta_kib: number;
  index_updated_at: string;
  simulation_error?: string;
  /** "task" = computed as root like the task; "unit-fallback" = in the agent's unit (phasing ignored). */
  execution?: string;
  critical_refusal: { code: string; reason: string } | null;
}

export const SEARCH_MIN_LEN = 1;
export const SEARCH_MAX_LEN = 64;
/** Same rule as the backend / agent: a package name's characters. */
export const SEARCH_QUERY_RE = /^[a-z0-9][a-z0-9+.-]*$/;

/** The query as the machine will read it, or null when it cannot be sent. */
export function normalizeSearch(q: string): string | null {
  const n = q.trim().toLowerCase();
  if (n.length < SEARCH_MIN_LEN || n.length > SEARCH_MAX_LEN || !SEARCH_QUERY_RE.test(n)) return null;
  return n;
}

/** What a failed search / plan call means for the screen (i18n key under `packages:errors.call`). */
export type CallErrorKind =
  | "offline"
  | "agentUpdate"
  | "agentUnsupported"
  | "noApt"
  | "invalid"
  | "forbidden"
  | "planRunning"
  | "rateLimited"
  | "timeout"
  | "failed";

export function callErrorKind(err: unknown): CallErrorKind {
  const e = (err ?? {}) as { status?: unknown; body?: { code?: unknown } };
  const code = typeof e.body?.code === "string" ? e.body.code : "";
  switch (code) {
    case "AGENT_NOT_CONNECTED":
      return "offline";
    case "AGENT_UPDATE_REQUIRED":
      return "agentUpdate";
    case "AGENT_UNSUPPORTED":
      return "agentUnsupported";
    case "UNSUPPORTED":
      return "noApt";
    case "INVALID_QUERY":
    case "INVALID_PLAN":
      return "invalid";
    case "FORBIDDEN":
      return "forbidden";
    case "PLAN_RUNNING":
      return "planRunning";
    case "PLAN_RATE_LIMITED":
      return "rateLimited";
    case "ACTION_TIMEOUT":
      return "timeout";
  }
  if (e.status === 503) return "offline";
  if (e.status === 403) return "forbidden";
  if (e.status === 408) return "timeout";
  return "failed";
}

/** The Retry-After of a 429, in seconds (the backend also puts it in the message). */
export function retryAfterSeconds(err: unknown): number | null {
  const m = /retry in (\d+) s/.exec(String((err as { message?: unknown })?.message ?? ""));
  return m ? Number(m[1]) : null;
}

/** Why the plan's button is disabled, or null when the operation can run. */
export type PlanBlock = "simulationError" | "nothingToDo" | "refused" | "criticalMachine" | null;

export function planBlock(plan: PackagePlan): PlanBlock {
  if (!plan.ok) return "simulationError";
  if (plan.critical_refusal) return "criticalMachine";
  if (plan.refused.length > 0) return "refused";
  if (plan.nothing_to_do) return "nothingToDo";
  return null;
}

/** The plan's lists for the window: what is newly installed, what is upgraded, what is removed. */
export function planLists(plan: PackagePlan): { added: PlanPackage[]; upgraded: PlanPackage[]; removed: PlanPackage[] } {
  return {
    added: plan.install.filter((p) => !p.from),
    upgraded: plan.install.filter((p) => !!p.from),
    removed: plan.remove,
  };
}

/** The buttons of a result row. Nexus installs the machine's candidate; it never picks a version. */
export interface RowActions {
  install: boolean;
  remove: boolean;
  /** dpkg left it half-installed / half-configured: the apt diagnosis is the way out. */
  diagnose: boolean;
}

export function rowActions(r: PackageSearchResult, canOperate: boolean): RowActions {
  const diagnose = r.state === "incomplete";
  if (!canOperate) return { install: false, remove: false, diagnose };
  return {
    install: r.state === "not-installed" || r.state === "config-files",
    remove: r.state === "installed" || r.state === "incomplete",
    diagnose,
  };
}

/** The version shown on a row: the installed one, else (absent package) the candidate apt would install. */
export function rowVersion(r: PackageSearchResult): { kind: "installed" | "candidate" | "none"; version: string } {
  if (r.state === "installed" || r.state === "incomplete") return { kind: "installed", version: r.installed_version ?? "" };
  if (r.candidate_version) return { kind: "candidate", version: r.candidate_version };
  return { kind: "none", version: "" };
}

/** The journal's live lines: the agent's made-up "Done." is not a line of the task's log. */
export function journalLine(line: unknown): string | null {
  return typeof line === "string" && line !== "" && line !== "Done." ? line : null;
}
