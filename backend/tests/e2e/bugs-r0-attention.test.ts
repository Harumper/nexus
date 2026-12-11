import { describe, it, expect, vi, beforeEach } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// BUGS-R0 2e — the machine page shows the health / certificate signals the
// BACKEND last saw, instead of running system.health_summary + ssl.scan on the
// agent every 60 s per open page (even in a hidden tab).

// UPD-2b — the route adds THE update count (last check, DB): fixed here
vi.mock("../../src/services/update-count.js", () => ({ machineUpdateCounts: async (id: string) => (id === "m1" ? { pending: 3, security: 1, deferred: 15, listed: 18, checkedAt: "2026-12-10T09:00:00.000Z" } : null) }));
vi.mock("../../src/middleware/auth.js", () => ({ requireAuth: async () => {}, getUserFromRequest: () => ({ sub: "u", role: "READONLY" }) }));

import { forgetSignals, getSignals, recordSignalFromResponse } from "../../src/services/machine-signals.js";
import { signalsRoutes } from "../../src/routes/signals.js";
import { ATTENTION_READ_MS, shouldPoll, signalsToFetch } from "../../../frontend/src/services/attention-policy";

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const HEALTH = { services: { failed: [{ unit: "nginx.service" }], count: 1 }, updates: { count: 4, security: 1 } };
// UPD-2b — health_summary's `updates` is dropped when kept (not a source)
const { updates: _u, ...HEALTH_KEPT } = HEALTH;
void _u;
const SSL = { certs: [{ path: "/etc/ssl/a.pem", days_remaining: 12 }], count: 1, min_days: 12 };

beforeEach(() => {
  forgetSignals("m1");
  forgetSignals("m2");
});

describe("BUGS-R0 2e — the backend keeps the last answers", () => {
  it("keeps successful system.health_summary / ssl.scan answers, with their date, per machine", () => {
    const t = new Date("2026-12-10T10:00:00Z");
    expect(recordSignalFromResponse("m1", { action_id: "system.health_summary", success: true, data: HEALTH }, t)).toBe(true);
    expect(recordSignalFromResponse("m1", { action_id: "ssl.scan", success: true, data: SSL }, t)).toBe(true);
    expect(getSignals("m1")).toEqual({ health: { data: HEALTH_KEPT, at: t.toISOString() }, ssl: { data: SSL, at: t.toISOString() } });
    expect(getSignals("m2")).toEqual({ health: null, ssl: null });
  });

  it("a failed answer or another action never replaces what is known", () => {
    recordSignalFromResponse("m1", { action_id: "system.health_summary", success: true, data: HEALTH });
    expect(recordSignalFromResponse("m1", { action_id: "system.health_summary", success: false, data: { services: {} } })).toBe(false);
    expect(recordSignalFromResponse("m1", { action_id: "system.health_summary", success: true })).toBe(false);
    expect(recordSignalFromResponse("m1", { action_id: "service.list", success: true, data: {} })).toBe(false);
    expect(getSignals("m1").health?.data).toEqual(HEALTH_KEPT);
  });

  it("GET /api/machines/:id/signals answers from memory (no agent call)", async () => {
    recordSignalFromResponse("m1", { action_id: "ssl.scan", success: true, data: SSL });
    const app = Fastify();
    await signalsRoutes(app);
    const res = await app.inject({ method: "GET", url: "/api/machines/m1/signals" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ health: null, ssl: { data: SSL }, updates: { pending: 3, deferred: 15 } });
    expect(read("backend/src/routes/signals.ts")).not.toMatch(/dispatchAction|waitForResponse/);
  });

  it("both actions are read-only, so any role may read their last answer", () => {
    const mm = read("backend/src/services/machine-manager.ts");
    const ro = mm.slice(mm.indexOf("READ_ONLY_ACTIONS"));
    expect(ro).toContain('"system.health_summary"');
    expect(ro).toContain('"ssl.scan"');
  });

  it("wiring: every action response feeds the store; route registered; a deleted machine is forgotten", () => {
    const h = read("backend/src/websocket/handler.ts");
    const fn = h.slice(h.indexOf("async function handleActionResponse("));
    expect(fn).toContain("recordSignalFromResponse(machineId, payload);");
    expect(read("backend/src/index.ts")).toContain("await app.register(signalsRoutes);");
    expect(read("backend/src/routes/machines.ts")).toContain("forgetSignals(id);");
    expect(read("backend/src/services/machine-lifecycle.ts")).toContain("deleteIds.forEach(forgetSignals);");
  });
});

describe("BUGS-R0 2e — the page", () => {
  it("asks the agent only for what the backend does not know", () => {
    expect(signalsToFetch(null)).toEqual({ health: true, ssl: true });
    expect(signalsToFetch({ health: { data: HEALTH, at: "x" }, ssl: null })).toEqual({ health: false, ssl: true });
    expect(signalsToFetch({ health: { data: HEALTH, at: "x" }, ssl: { data: SSL, at: "x" } })).toEqual({ health: false, ssl: false });
  });

  it("re-reads only while the tab is visible", () => {
    expect(shouldPoll("visible")).toBe(true);
    expect(shouldPoll("hidden")).toBe(false);
    expect(ATTENTION_READ_MS).toBeGreaterThanOrEqual(60_000);
  });

  it("the periodic tick reads the backend only, never the agent; reload() asks the agent", () => {
    const hook = read("frontend/src/hooks/useMachineAttention.tsx");
    const tick = hook.slice(hook.indexOf("const tick = () => {"), hook.indexOf("return {\n    alerts,"));
    expect(tick).toContain("if (shouldPoll(document.visibilityState) && !busy.current) void readKnown();");
    expect(tick).toContain('document.addEventListener("visibilitychange", tick);');
    expect(tick).toContain('document.removeEventListener("visibilitychange", tick);');
    expect(tick).not.toMatch(/askAgent|dispatchActionSync|sslScan/);
    const readKnown = hook.slice(hook.indexOf("const readKnown = useCallback("), hook.indexOf("const askAgent = useCallback("));
    expect(readKnown).not.toMatch(/dispatchActionSync|sslScan/);
    expect(hook).toMatch(/const missing = signalsToFetch\(known\);\s*if \(missing\.health \|\| missing\.ssl\) await askAgent\(missing\);/);
    expect(hook).toContain("await Promise.all([loadAlerts(), askAgent({ health: true, ssl: true })]);");
    expect(hook).not.toContain("setInterval(reload");
  });

  it("the panel says when the signals were obtained (fr/en)", () => {
    expect(read("frontend/src/components/AttentionPanel.tsx")).toContain('t("checkedAt", { date: formatDateTime(checkedAt, NO_SECONDS) })');
    for (const l of ["fr", "en"]) expect(JSON.parse(read(`frontend/src/i18n/locales/${l}/attention.json`)).checkedAt).toContain("{{date}}");
  });
});
