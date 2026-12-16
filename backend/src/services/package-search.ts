// PKG-SEARCH — searching and planning packages ON the machine (agent
// `package.search` / `package.plan`, read-only, agent 0.6.0+): the machine's
// own apt answers — its distribution, its sources, its candidate versions.
// The search shows a candidate for an ABSENT package only (an installed one's
// is subject to phasing, which apt ignores from the agent's unit). The plan is
// computed by the agent's pkg-plan transient task, as root like the install /
// remove task (phasing included); `execution` = "task", or "unit-fallback"
// when that task could not start (computed in the agent's unit).
// Nothing is installed from here: the plan is what the confirmation shows
// before `POST /packages/install|remove` (the PACKAGE_INSTALL / PACKAGE_REMOVE
// task, which runs the very step the plan simulated).
//
// HTTP (routes/package-search.ts):
//   400 INVALID_QUERY / INVALID_PLAN  : refused before anything is sent
//   403 FORBIDDEN                     : a plan needs OPERATOR or ADMIN (the
//                                       install's role: it starts a root task)
//   429 PLAN_RUNNING                  : a plan is already running on this machine
//   429 PLAN_RATE_LIMITED             : > PLAN_RATE_MAX plans / minute for this
//                                       user (Retry-After); nothing sent
//   503 AGENT_NOT_CONNECTED           : machine offline (nothing sent)
//   409 AGENT_UPDATE_REQUIRED         : the agent does not know the action (before 0.6.0)
//   409 AGENT_UNSUPPORTED             : below MIN_AGENT_VERSION
//   422 UNSUPPORTED                   : no apt on the machine
//   502 ACTION_FAILED / 408 ACTION_TIMEOUT
import { dispatchAction } from "./action-dispatcher.js";
import { ActionTimeoutError, AgentActionError, waitForResponse } from "./action-response.js";
import { checkCriticalProtection } from "./machine-protection.js";
import { PACKAGE_NAME_RE } from "./apt-repair-ops.js";
import { prisma } from "./database.js";
import { checkRoleForAction } from "./privileged-actions.js";

/** Same rule as the agent (pkgsearch.NormalizeQuery): a package name or part of one. */
export const SEARCH_QUERY_RE = /^[a-z0-9][a-z0-9+.-]*$/;
export const SEARCH_QUERY_MAX = 64;
export const PLAN_OPERATIONS = ["install", "remove"] as const;
export type PlanOperation = (typeof PLAN_OPERATIONS)[number];

/**
 * The agent runs up to 3 commands of ≤ 30 s each (package_search.go
 * pkgCmdTimeout); the plan's task is killed by systemd after its limit
 * (privhelper taskTypes["pkg-plan"]) — both under these waits (tested).
 */
export const SEARCH_WAIT_MS = 100_000;
export const PLAN_WAIT_MS = 100_000;

export const AGENT_UPDATE_REQUIRED = "AGENT_UPDATE_REQUIRED";

export function normalizeQuery(q: unknown): string | null {
  if (typeof q !== "string") return null;
  const n = q.trim().toLowerCase();
  if (n.length === 0 || n.length > SEARCH_QUERY_MAX || !SEARCH_QUERY_RE.test(n)) return null;
  return n;
}

export function validPlanRequest(op: unknown, name: unknown): { operation: PlanOperation; package: string } | null {
  if (typeof op !== "string" || !(PLAN_OPERATIONS as readonly string[]).includes(op)) return null;
  if (typeof name !== "string" || name.length > 128 || !PACKAGE_NAME_RE.test(name)) return null;
  return { operation: op as PlanOperation, package: name };
}

export type PackageCallResult =
  | { ok: true; data: any }
  | { ok: false; status: number; code: string; error: string; retryAfterSec?: number };

// ---- plan limits: each plan is a root transient task on the machine ----------
// In this backend's memory (one backend process per deployment): one plan at a
// time per machine, at most PLAN_RATE_MAX started per user per window.
export const PLAN_RATE_MAX = 10;
export const PLAN_RATE_WINDOW_MS = 60_000;
const plansRunning = new Set<string>();
const planStarts = new Map<string, number[]>();

export type PlanSlot =
  | { ok: true; release: () => void }
  | { ok: false; status: 429; code: "PLAN_RUNNING" | "PLAN_RATE_LIMITED"; error: string; retryAfterSec?: number };

/** Takes the machine's plan slot and counts one start for the user (pure but for the two maps). */
export function acquirePlanSlot(machineId: string, userKey: string, now: number = Date.now()): PlanSlot {
  if (plansRunning.has(machineId)) {
    return { ok: false, status: 429, code: "PLAN_RUNNING", error: "A plan is already being computed on this machine: wait for it" };
  }
  const recent = (planStarts.get(userKey) ?? []).filter((t) => now - t < PLAN_RATE_WINDOW_MS);
  if (recent.length >= PLAN_RATE_MAX) {
    planStarts.set(userKey, recent);
    const retryAfterSec = Math.max(1, Math.ceil((recent[0] + PLAN_RATE_WINDOW_MS - now) / 1000));
    return { ok: false, status: 429, code: "PLAN_RATE_LIMITED", error: `At most ${PLAN_RATE_MAX} plans per minute: retry in ${retryAfterSec} s`, retryAfterSec };
  }
  recent.push(now);
  planStarts.set(userKey, recent);
  plansRunning.add(machineId);
  let released = false;
  return {
    ok: true,
    release: () => {
      if (!released) plansRunning.delete(machineId);
      released = true;
    },
  };
}

/** Tests only. */
export function resetPlanLimits(): void {
  plansRunning.clear();
  planStarts.clear();
}

/** An agent error → the stable code the UI reads. */
export function classifyAgentError(message: string): { status: number; code: string } {
  // every agent version answers exactly this for an action it does not have (main.go)
  if (message === "unknown action") return { status: 409, code: AGENT_UPDATE_REQUIRED };
  if (message.startsWith("UNSUPPORTED:")) return { status: 422, code: "UNSUPPORTED" };
  return { status: 502, code: "ACTION_FAILED" };
}

async function call(
  machineId: string,
  actionId: "package.search" | "package.plan",
  params: Record<string, unknown>,
  user: { sub?: string; role?: string },
  waitMs: number,
): Promise<PackageCallResult> {
  const sent = await dispatchAction(machineId, { action_id: actionId, params }, user.sub, user.role);
  if (!sent.success || !sent.requestId) {
    if (sent.code === "AGENT_NOT_CONNECTED") return { ok: false, status: 503, code: sent.code, error: "Machine offline: the agent is not connected" };
    if (sent.code === "AGENT_UNSUPPORTED") return { ok: false, status: 409, code: sent.code, error: sent.error ?? "agent unsupported" };
    return { ok: false, status: 400, code: sent.code ?? "REFUSED", error: sent.error ?? "refused" };
  }
  try {
    return { ok: true, data: await waitForResponse(sent.requestId, waitMs) };
  } catch (err) {
    if (err instanceof AgentActionError) {
      const c = classifyAgentError(err.message);
      const error = c.code === AGENT_UPDATE_REQUIRED
        ? "The agent of this machine cannot search packages: update the agent (0.6.0 or later)"
        : err.message;
      return { ok: false, status: c.status, code: c.code, error };
    }
    if (err instanceof ActionTimeoutError) return { ok: false, status: 408, code: err.code, error: err.message };
    throw err;
  }
}

export async function searchPackages(machineId: string, rawQuery: unknown, user: { sub?: string; role?: string }): Promise<PackageCallResult> {
  const query = normalizeQuery(rawQuery);
  if (!query) {
    return { ok: false, status: 400, code: "INVALID_QUERY", error: `A search is 1 to ${SEARCH_QUERY_MAX} characters among a-z, 0-9, '+', '.', '-', starting with a letter or digit` };
  }
  return call(machineId, "package.search", { query }, user, SEARCH_WAIT_MS);
}

/**
 * The plan, plus — for a removal — the backend's own refusal on a critical
 * machine (isCritical, the same check the PACKAGE_REMOVE task makes before
 * starting): the window shows it before the operator confirms.
 */
export async function planPackage(machineId: string, op: unknown, name: unknown, user: { sub?: string; role?: string }): Promise<PackageCallResult> {
  const req = validPlanRequest(op, name);
  if (!req) return { ok: false, status: 400, code: "INVALID_PLAN", error: "operation must be install or remove, package a valid package name" };
  // the role first (a refused user never uses the slot nor the quota);
  // dispatchAction checks it again
  const role = checkRoleForAction("package.plan", user.role);
  if (!role.allowed) return { ok: false, status: 403, code: "FORBIDDEN", error: role.reason ?? "forbidden" };
  const slot = acquirePlanSlot(machineId, user.sub ?? "system");
  if (!slot.ok) return slot;
  let r: PackageCallResult;
  try {
    r = await call(machineId, "package.plan", req, user, PLAN_WAIT_MS);
  } finally {
    slot.release();
  }
  if (!r.ok) return r;
  const machine = await prisma.machine.findUnique({ where: { id: machineId }, select: { isCritical: true } });
  const actionId = req.operation === "remove" ? "package.remove" : "package.install";
  const protection = checkCriticalProtection(!!machine?.isCritical, actionId, { packages: [req.package] });
  return {
    ok: true,
    data: { ...r.data, critical_refusal: protection.allowed ? null : { code: "CRITICAL_PROTECTED", reason: protection.reason } },
  };
}
