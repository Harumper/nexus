import { describe, it, expect, vi, beforeEach } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// PKG-SEARCH-1 — the machine searches and plans with its own apt (agent
// package.search / package.plan, read-only, in the agent's unit). The backend
// validates, relays, classifies the failures (offline, old agent, no apt) and
// adds its own critical-machine refusal to a removal plan.

const dispatch = vi.hoisted(() => ({ dispatchAction: vi.fn() }));
const db = vi.hoisted(() => ({ isCritical: false }));
const auth = vi.hoisted(() => ({ user: { sub: "u1", role: "READONLY" } as { sub: string; role: string } }));
vi.mock("../../src/services/action-dispatcher.js", () => dispatch);
vi.mock("../../src/services/database.js", () => ({
  prisma: { machine: { findUnique: async () => ({ isCritical: db.isCritical }) } },
}));
vi.mock("../../src/middleware/auth.js", () => ({
  requireAuth: async () => {},
  requireAdmin: async () => {},
  getUserFromRequest: () => auth.user,
}));

import { packageSearchRoutes } from "../../src/routes/package-search.js";
import { resolveResponse } from "../../src/services/action-response.js";
import {
  normalizeQuery, validPlanRequest, classifyAgentError, SEARCH_QUERY_MAX,
  acquirePlanSlot, resetPlanLimits, PLAN_RATE_MAX, PLAN_RATE_WINDOW_MS,
} from "../../src/services/package-search.js";
import { waitFor } from "../helpers/wait-for.js";
import { READ_ONLY_ACTIONS } from "../../src/services/machine-manager.js";
import { checkRoleForAction } from "../../src/services/privileged-actions.js";

vi.setConfig({ testTimeout: 30_000 });
const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

let seq = 0;
function agentAnswers(payload: Record<string, unknown>) {
  dispatch.dispatchAction.mockImplementation(async () => {
    const requestId = `req_${++seq}`;
    setTimeout(() => resolveResponse(requestId, { request_id: requestId, ...payload }), 5);
    return { success: true, requestId };
  });
}
async function get(url: string) {
  const a = Fastify();
  await packageSearchRoutes(a);
  return a.inject({ method: "GET", url });
}

beforeEach(() => {
  vi.clearAllMocks();
  db.isCritical = false;
  auth.user = { sub: "u1", role: "READONLY" };
  resetPlanLimits();
});

describe("validation — the same rules as the agent", () => {
  it("query: trimmed, lower-cased, a package name's characters, ≤ 64", () => {
    expect(normalizeQuery("  NGINX ")).toBe("nginx");
    expect(normalizeQuery("g++")).toBe("g++");
    for (const bad of [undefined, 3, "", "  ", "-oAPT::x=1", "a b", "ng*x", "$(id)", ".x", "x|y", "é", "a".repeat(SEARCH_QUERY_MAX + 1)]) {
      expect(normalizeQuery(bad), String(bad)).toBeNull();
    }
    // the agent's regex (pkgsearch.go) is the same
    expect(read("agent/internal/pkgsearch/pkgsearch.go")).toContain("regexp.MustCompile(`^[a-z0-9][a-z0-9+.\\-]*$`)");
    expect(read("agent/internal/pkgsearch/pkgsearch.go")).toContain(`const MaxQueryLen = ${SEARCH_QUERY_MAX}`);
  });

  it("plan: install | remove, a valid package name", () => {
    expect(validPlanRequest("install", "nginx")).toEqual({ operation: "install", package: "nginx" });
    expect(validPlanRequest("remove", "g++")).toEqual({ operation: "remove", package: "g++" });
    for (const [op, n] of [["purge", "nginx"], ["install", "-oDPkg::Pre-Invoke::=id"], ["install", "Nginx"], ["remove", ""], ["install", undefined], [undefined, "x"]]) {
      expect(validPlanRequest(op, n), `${op} ${n}`).toBeNull();
    }
  });

  it("agent errors → stable codes", () => {
    expect(classifyAgentError("unknown action")).toEqual({ status: 409, code: "AGENT_UPDATE_REQUIRED" });
    expect(classifyAgentError('UNSUPPORTED: package search needs apt (found "dnf")')).toEqual({ status: 422, code: "UNSUPPORTED" });
    expect(classifyAgentError("apt-cache search failed (exit 100): E: x")).toEqual({ status: 502, code: "ACTION_FAILED" });
    // every agent answers exactly "unknown action" for an action it does not have
    expect(read("agent/cmd/nexus-agent/main.go")).toContain('sendActionResponse(client, request.RequestID, request.ActionID, false, nil, "unknown action")');
  });
});

describe("GET /api/machines/:id/packages/search", () => {
  it("relays the normalized query to package.search, as the user (READONLY may search)", async () => {
    const data = { query: "nginx", total: 54, results: [{ name: "nginx", match: "exact", state: "not-installed", candidate_version: "1.24" }], index_updated_at: "2026-12-14T08:30:00Z" };
    agentAnswers({ action_id: "package.search", success: true, data });
    const r = await get("/api/machines/m1/packages/search?q=%20NGINX%20");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ success: true, data });
    expect(dispatch.dispatchAction).toHaveBeenCalledWith("m1", { action_id: "package.search", params: { query: "nginx" } }, "u1", "READONLY");
  });

  it("an invalid query is refused before anything is sent", async () => {
    const r = await get("/api/machines/m1/packages/search?q=ng*x");
    expect(r.statusCode).toBe(400);
    expect(r.json().code).toBe("INVALID_QUERY");
    expect(dispatch.dispatchAction).not.toHaveBeenCalled();
  });

  it("machine offline → 503 AGENT_NOT_CONNECTED; old agent → 409 AGENT_UPDATE_REQUIRED; no apt → 422; other failure → 502", async () => {
    dispatch.dispatchAction.mockResolvedValue({ success: false, code: "AGENT_NOT_CONNECTED", error: "Agent is not connected (session not established)" });
    let r = await get("/api/machines/m1/packages/search?q=nginx");
    expect(r.statusCode).toBe(503);
    expect(r.json()).toMatchObject({ code: "AGENT_NOT_CONNECTED", error: "Machine offline: the agent is not connected" });

    agentAnswers({ action_id: "package.search", success: false, error: "unknown action" });
    r = await get("/api/machines/m1/packages/search?q=nginx");
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: "AGENT_UPDATE_REQUIRED" });
    expect(r.json().error).toMatch(/update the agent/);

    agentAnswers({ action_id: "package.search", success: false, error: 'UNSUPPORTED: package search needs apt (found "dnf")' });
    r = await get("/api/machines/m1/packages/search?q=nginx");
    expect(r.statusCode).toBe(422);

    agentAnswers({ action_id: "package.search", success: false, error: "apt-cache search failed (exit 100): E: broken" });
    r = await get("/api/machines/m1/packages/search?q=nginx");
    expect(r.statusCode).toBe(502);
    expect(r.json()).toEqual({ success: false, code: "ACTION_FAILED", error: "apt-cache search failed (exit 100): E: broken" });

    dispatch.dispatchAction.mockResolvedValue({ success: false, code: "AGENT_UNSUPPORTED", error: "Agent 0.0.1 is older than…" });
    r = await get("/api/machines/m1/packages/search?q=nginx");
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe("AGENT_UNSUPPORTED");
  });
});

describe("GET /api/machines/:id/packages/plan", () => {
  const plan = { operation: "remove", package: "nginx", ok: true, install: [], remove: [{ name: "nginx", version: "1.24" }], refused: [] };
  beforeEach(() => { auth.user = { sub: "u1", role: "OPERATOR" }; });

  it("relays package.plan; no critical refusal on a normal machine", async () => {
    agentAnswers({ action_id: "package.plan", success: true, data: plan });
    const r = await get("/api/machines/m1/packages/plan?operation=remove&package=nginx");
    expect(r.statusCode).toBe(200);
    expect(r.json().data).toEqual({ ...plan, critical_refusal: null });
    expect(dispatch.dispatchAction).toHaveBeenCalledWith("m1", { action_id: "package.plan", params: { operation: "remove", package: "nginx" } }, "u1", "OPERATOR");
  });

  it("a critical machine: the removal of a critical package is refused in the plan, with the reason (the task would refuse it too)", async () => {
    db.isCritical = true;
    agentAnswers({ action_id: "package.plan", success: true, data: plan });
    const r = await get("/api/machines/m1/packages/plan?operation=remove&package=nginx");
    expect(r.json().data.critical_refusal).toMatchObject({ code: "CRITICAL_PROTECTED" });
    expect(r.json().data.critical_refusal.reason).toMatch(/nginx/);
    // installing on a critical machine stays allowed
    agentAnswers({ action_id: "package.plan", success: true, data: { ...plan, operation: "install" } });
    const i = await get("/api/machines/m1/packages/plan?operation=install&package=nginx");
    expect(i.json().data.critical_refusal).toBeNull();
  });

  it("a plan starts a root task: OPERATOR or ADMIN only (the install's role) — READONLY gets 403, nothing sent, no quota used", async () => {
    auth.user = { sub: "u1", role: "READONLY" };
    for (let i = 0; i < PLAN_RATE_MAX + 2; i++) {
      const r = await get("/api/machines/m1/packages/plan?operation=install&package=nginx");
      expect(r.statusCode).toBe(403);
      expect(r.json().code).toBe("FORBIDDEN");
    }
    expect(dispatch.dispatchAction).not.toHaveBeenCalled();
    auth.user = { sub: "u1", role: "ADMIN" };
    agentAnswers({ action_id: "package.plan", success: true, data: plan });
    expect((await get("/api/machines/m1/packages/plan?operation=install&package=nginx")).statusCode).toBe(200);
  });

  it("one plan at a time per machine: 429 PLAN_RUNNING while one runs; another machine is free; the slot is freed by the answer", async () => {
    let n = 0;
    dispatch.dispatchAction.mockImplementation(async () => ({ success: true, requestId: `req_slot_${++n}` }));
    const first = get("/api/machines/m1/packages/plan?operation=install&package=nginx");
    await waitFor("the first plan dispatched", () => expect(dispatch.dispatchAction).toHaveBeenCalledTimes(1));
    const busy = await get("/api/machines/m1/packages/plan?operation=install&package=htop");
    expect(busy.statusCode).toBe(429);
    expect(busy.json().code).toBe("PLAN_RUNNING");
    expect(dispatch.dispatchAction).toHaveBeenCalledTimes(1);
    const other = get("/api/machines/m2/packages/plan?operation=install&package=htop");
    await waitFor("the other machine's plan dispatched", () => expect(dispatch.dispatchAction).toHaveBeenCalledTimes(2));
    resolveResponse("req_slot_1", { request_id: "req_slot_1", action_id: "package.plan", success: true, data: plan });
    resolveResponse("req_slot_2", { request_id: "req_slot_2", action_id: "package.plan", success: true, data: plan });
    expect((await first).statusCode).toBe(200);
    expect((await other).statusCode).toBe(200);
    // freed: the next plan on m1 goes through — and a failed one frees it too
    dispatch.dispatchAction.mockResolvedValue({ success: false, code: "AGENT_NOT_CONNECTED", error: "x" });
    expect((await get("/api/machines/m1/packages/plan?operation=install&package=htop")).statusCode).toBe(503);
    expect((await get("/api/machines/m1/packages/plan?operation=install&package=htop")).statusCode).toBe(503);
  });

  it(`at most ${PLAN_RATE_MAX} plans per minute per user: 429 PLAN_RATE_LIMITED + Retry-After, nothing sent; another user is not affected`, async () => {
    agentAnswers({ action_id: "package.plan", success: true, data: plan });
    for (let i = 0; i < PLAN_RATE_MAX; i++) {
      expect((await get(`/api/machines/m${i}/packages/plan?operation=install&package=nginx`)).statusCode, `plan ${i}`).toBe(200);
    }
    const r = await get("/api/machines/m99/packages/plan?operation=install&package=nginx");
    expect(r.statusCode).toBe(429);
    expect(r.json().code).toBe("PLAN_RATE_LIMITED");
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    expect(Number(r.headers["retry-after"])).toBeLessThanOrEqual(60);
    expect(dispatch.dispatchAction).toHaveBeenCalledTimes(PLAN_RATE_MAX);
    auth.user = { sub: "u2", role: "OPERATOR" };
    expect((await get("/api/machines/m99/packages/plan?operation=install&package=nginx")).statusCode).toBe(200);
    // the search is not counted
    agentAnswers({ action_id: "package.search", success: true, data: { results: [] } });
    auth.user = { sub: "u1", role: "OPERATOR" };
    expect((await get("/api/machines/m1/packages/search?q=nginx")).statusCode).toBe(200);
  });

  it("the window slides: the quota comes back a minute after the oldest plan", () => {
    const t0 = 1_000_000;
    for (let i = 0; i < PLAN_RATE_MAX; i++) {
      const s = acquirePlanSlot(`m${i}`, "u", t0 + i * 1000);
      expect(s.ok).toBe(true);
      if (s.ok) s.release();
    }
    const refused = acquirePlanSlot("mx", "u", t0 + 30_000);
    expect(refused).toMatchObject({ ok: false, code: "PLAN_RATE_LIMITED", retryAfterSec: 30 });
    expect(acquirePlanSlot("mx", "u", t0 + PLAN_RATE_WINDOW_MS - 1).ok).toBe(false);
    expect(acquirePlanSlot("mx", "u", t0 + PLAN_RATE_WINDOW_MS).ok).toBe(true);
  });

  it("invalid request → 400 INVALID_PLAN, nothing sent", async () => {
    for (const q of ["operation=purge&package=nginx", "operation=install&package=-oX", "operation=install"]) {
      const r = await get(`/api/machines/m1/packages/plan?${q}`);
      expect(r.statusCode, q).toBe(400);
      expect(r.json().code).toBe("INVALID_PLAN");
    }
    expect(dispatch.dispatchAction).not.toHaveBeenCalled();
  });
});

describe("read-only, agent side and wiring", () => {
  it("package.search is a read-only action (READONLY allowed); package.plan (a root task) and install/remove are not", () => {
    expect(READ_ONLY_ACTIONS).toEqual(expect.arrayContaining(["package.search"]));
    expect([...READ_ONLY_ACTIONS]).not.toContain("package.plan");
    expect(checkRoleForAction("package.search", "READONLY").allowed).toBe(true);
    expect(checkRoleForAction("package.plan", "READONLY").allowed).toBe(false);
    expect(checkRoleForAction("package.plan", "OPERATOR").allowed).toBe(true);
    expect(checkRoleForAction("package.install", "READONLY").allowed).toBe(false);
  });

  it("the agent's actions: same ids; the search in its own unit (no sudo, no task); the plan = the pkg-plan task (as root, like the install task), privhelper's simulation of the task step", () => {
    const go = read("agent/internal/actions/package_search.go");
    expect(go).toContain('func (a *PackageSearchAction) ID() string         { return "package.search" }');
    expect(go).toContain('func (a *PackagePlanAction) ID() string         { return "package.plan" }');
    expect(go).not.toMatch(/"sudo"|\/usr\/bin\/sudo/);
    const search = go.slice(go.indexOf("func (a *PackageSearchAction) Execute("), go.indexOf("// ---- package.plan"));
    expect(search).not.toMatch(/RunTask\(|privhelper\./);
    expect(go).toContain('RunTask(rid, a.ID(), "pkg-plan", []string{op, name})');
    expect(go).toContain('PlanExecUnitFallback = "unit-fallback"');
    expect(go).toContain("privhelper.PlanSimArgv(op, name)");
    expect(go).toContain("privhelper.PlanVerdict(op, name, out, privhelper.KernelRelease())");
    // an installed package's candidate is subject to phasing: only an absent one's is shown
    expect(read("agent/internal/pkgsearch/pkgsearch.go")).toContain("if r.State == StateNotInstalled || r.State == StateConfigFiles {");
    const plan = read("agent/internal/privhelper/pkg_plan.go");
    expect(plan).toContain("sim := PlanSimArgv(m.Target, m.Packages[0])");
    const sa = read("agent/internal/privhelper/safe_apt.go");
    expect(sa).toContain("steps := taskSteps(&TaskMeta{Type: typ, Packages: []string{name}})");
    expect(sa).toContain("return simulateStep(steps[0]).argv");
    // never `apt` itself (APT-STABLE)
    expect(go).not.toMatch(/"\/usr\/bin\/apt"/);
  });

  it("routes registered; the agent's command timeout fits the backend's wait", () => {
    expect(read("backend/src/index.ts")).toContain("await app.register(packageSearchRoutes); // PKG-SEARCH");
    const go = read("agent/internal/actions/package_search.go");
    const sec = Number(/pkgCmdTimeout = (\d+) \* time\.Second/.exec(go)![1]);
    const svc = read("backend/src/services/package-search.ts");
    const wait = Number(/SEARCH_WAIT_MS = ([\d_]+);/.exec(svc)![1].replace(/_/g, ""));
    expect(wait).toBeGreaterThan(3 * sec * 1000); // up to 3 commands
    // the plan's task: its systemd limit + the agent's grace for a vanished unit
    const planWait = Number(/PLAN_WAIT_MS = ([\d_]+);/.exec(svc)![1].replace(/_/g, ""));
    const limit = Number(/"pkg-plan": (\d+),/.exec(read("agent/internal/privhelper/task.go"))![1]);
    const grace = Number(/taskGoneGrace = (\d+) \* time\.Second/.exec(read("agent/internal/actions/tasks.go"))![1]);
    expect(planWait).toBeGreaterThan((limit + grace) * 1000);
    expect(planWait).toBeGreaterThan(3 * sec * 1000); // the in-unit fallback
  });
});
