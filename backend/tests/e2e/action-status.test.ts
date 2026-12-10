import { describe, it, expect, vi, beforeEach } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// ACTION-STATUS — HTTP status of an action that ends without data:
//   agent answered success:false → 502 ACTION_FAILED + the agent's error
//   no answer in time            → 408 ACTION_TIMEOUT
//   agent not connected          → 503 AGENT_NOT_CONNECTED (nothing sent)
// The real response path (action-response.ts) is used; only the dispatcher
// (which needs a WS session) is mocked.

const dispatch = vi.hoisted(() => ({ dispatchAction: vi.fn() }));
vi.mock("../../src/services/action-dispatcher.js", () => dispatch);
vi.mock("../../src/services/database.js", () => ({ prisma: {} }));
vi.mock("../../src/middleware/auth.js", () => ({
  requireAuth: async () => {},
  requireAdmin: async () => {},
  getUserFromRequest: () => ({ sub: "u1", role: "ADMIN" }),
}));

import { actionRoutes } from "../../src/routes/actions.js";
import { resolveResponse, waitForResponse, AgentActionError, ActionTimeoutError } from "../../src/services/action-response.js";

// CI: this file runs real processes / bcrypt / real timers, several seconds on a
// loaded runner — an explicit generous timeout (the default 5 s is a hang guard,
// not a performance budget).
vi.setConfig({ testTimeout: 30_000 });

let seq = 0;
async function app() {
  const a = Fastify();
  await actionRoutes(a);
  return a;
}
// The agent "answers" right after the dispatch (early-response buffer path).
function agentAnswers(payload: Record<string, unknown>) {
  dispatch.dispatchAction.mockImplementation(async () => {
    const requestId = `req_${++seq}`;
    setTimeout(() => resolveResponse(requestId, { request_id: requestId, ...payload }), 5);
    return { success: true, requestId };
  });
}
const post = async (url: string, body: Record<string, unknown>) =>
  (await app()).inject({ method: "POST", url, payload: body });

beforeEach(() => vi.clearAllMocks());

describe("POST /api/machines/:id/actions/sync", () => {
  it("agent refusal (success:false) → 502 ACTION_FAILED with the agent's error, verbatim", async () => {
    const agentError =
      "script signing key missing/invalid: execution refused: read /etc/nexus/script-signing.pub: open /etc/nexus/script-signing.pub: no such file or directory";
    agentAnswers({ action_id: "script.execute", success: false, error: agentError });
    const res = await post("/api/machines/m1/actions/sync", { action_id: "script.execute", params: { script: "id" }, timeout: 5000 });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ success: false, code: "ACTION_FAILED", error: agentError });
  });

  it("no answer within the delay → 408 ACTION_TIMEOUT", async () => {
    dispatch.dispatchAction.mockResolvedValue({ success: true, requestId: `req_${++seq}` });
    const res = await post("/api/machines/m1/actions/sync", { action_id: "system.info", timeout: 1000 });
    expect(res.statusCode).toBe(408);
    expect(res.json()).toEqual({ success: false, code: "ACTION_TIMEOUT", error: "Action response timeout" });
  });

  it("agent not connected → 503 AGENT_NOT_CONNECTED, message unchanged (the UI matches it)", async () => {
    dispatch.dispatchAction.mockResolvedValue({
      success: false, code: "AGENT_NOT_CONNECTED", error: "Agent is not connected (session not established)",
    });
    const res = await post("/api/machines/m1/actions/sync", { action_id: "system.info" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ success: false, code: "AGENT_NOT_CONNECTED", error: "Agent is not connected (session not established)" });
    expect(res.json().error).toMatch(/agent is not connected/i); // FirewallTab / AgentUpgradeDialog regex
  });

  it("success → 200 with the data; other dispatch refusals stay 400", async () => {
    agentAnswers({ action_id: "system.info", success: true, data: { hostname: "h" } });
    const ok = await post("/api/machines/m1/actions/sync", { action_id: "system.info", timeout: 5000 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ success: true, data: { hostname: "h" } });

    dispatch.dispatchAction.mockResolvedValue({ success: false, error: "Action 'script.execute' requires the ADMIN role" });
    const denied = await post("/api/machines/m1/actions/sync", { action_id: "script.execute" });
    expect(denied.statusCode).toBe(400);
  });
});

describe("POST /api/machines/:id/actions (async)", () => {
  it("agent not connected → 503 too", async () => {
    dispatch.dispatchAction.mockResolvedValue({ success: false, code: "AGENT_NOT_CONNECTED", error: "Agent is not connected (session not established)" });
    const res = await post("/api/machines/m1/actions", { action_id: "system.info" });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("AGENT_NOT_CONNECTED");
  });
});

describe("waitForResponse error types (bulk / alert-engine only read .message)", () => {
  it("agent failure → AgentActionError with the agent's message; timeout → ActionTimeoutError", async () => {
    const id = `req_${++seq}`;
    // the answer is resolved synchronously: a short delay is enough for the
    // two timeouts (was 2 × 1 s of real waiting)
    const p = waitForResponse(id, 1000);
    resolveResponse(id, { success: false, error: "boom" });
    await expect(p).rejects.toBeInstanceOf(AgentActionError);
    await expect(waitForResponse(id + "x", 100)).rejects.toBeInstanceOf(ActionTimeoutError);
    const again = waitForResponse(`req_${++seq}`, 100).catch((e) => e.message);
    expect(await again).toBe("Action response timeout");
  });
});

describe("structural: every 'agent not connected' answer is a 503", () => {
  it("dispatcher tags it, and no route answers it with 400 any more", () => {
    const src = (p: string) => readFileSync(join(__dirname, "../../src", p), "utf8");
    expect(src("services/action-dispatcher.ts")).toMatch(/code: "AGENT_NOT_CONNECTED", error: "Agent is not connected/);
    for (const r of ["actions", "security", "firewall", "ssh", "network"]) {
      const s = src(`routes/${r}.ts`);
      expect(s, r).not.toMatch(/code\(400\)\.send\(\{ error: "Agent is not connected" \}\)/);
      expect(s, r).toMatch(/sendAgentNotConnected\(reply\)|sendDispatchError\(reply, result\)/);
    }
  });
});
