import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import Fastify from "fastify";

// INSTALL-4a — AGENT_BACKEND_URL validated: the add-machine wizard is disabled
// (with the reason) while the URL is not usable, never a refusal at boot; the
// setup page explains an Origin refusal instead of a generic 403.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const m = vi.hoisted(() => ({
  prisma: { machine: { findUnique: vi.fn() } },
  createMachineWithEnrollment: vi.fn(),
  regenerateEnrollmentToken: vi.fn(),
  disconnectAgent: vi.fn(),
  invalidateInstallTokens: vi.fn(),
  generateBootstrapToken: vi.fn(),
  logAudit: vi.fn(),
}));
vi.mock("../../src/services/database.js", () => ({ prisma: m.prisma }));
vi.mock("../../src/services/enrollment.js", () => ({
  createMachineWithEnrollment: m.createMachineWithEnrollment,
  regenerateEnrollmentToken: m.regenerateEnrollmentToken,
}));
vi.mock("../../src/websocket/sessions.js", () => ({
  disconnectAgent: m.disconnectAgent,
  getAgentSession: () => undefined,
  getConnectedMachineIds: () => [],
}));
vi.mock("../../src/middleware/auth.js", () => ({
  requireAuth: async () => {},
  requireAdmin: async () => {},
  getUserFromRequest: () => ({ sub: "admin-1" }),
}));
vi.mock("../../src/middleware/audit.js", () => ({ logAudit: m.logAudit }));
vi.mock("../../src/services/bootstrap.js", () => ({
  generateBootstrapToken: m.generateBootstrapToken,
  invalidateInstallTokens: m.invalidateInstallTokens,
}));
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: () => {} }));
// INSTALL-4d: no TLS handshake to the test URLs (install-4d.test.ts covers the probe)
vi.mock("../../src/services/agent-tls.js", () => ({ probeAgentTls: async () => ({ mode: "public" }) }));

import { agentInstallUrlProblem } from "../../src/services/agent-install-url.js";
import { machineRoutes } from "../../src/routes/machines.js";
import { registerOriginCheck } from "../../src/services/origin-check.js";

describe("agentInstallUrlProblem", () => {
  it("accepts a real https URL (domain or IP, with port/path)", () => {
    for (const u of [
      "https://nexus.mydomain.fr",
      "https://nexus.mydomain.fr/",
      "https://10.0.10.102:26033",
      "https://nexus.lan:8443/nexus",
      "https://[2001:db8::5]:26033", // documentation prefix, but a real address shape
    ]) expect(agentInstallUrlProblem(u, false), u).toBeNull();
  });

  it("refuses unset / unparsable / credentials / query, with the reason", () => {
    expect(agentInstallUrlProblem(undefined, false)?.reason).toBe("unset");
    expect(agentInstallUrlProblem("   ", false)?.reason).toBe("unset");
    expect(agentInstallUrlProblem("nexus.mydomain.fr", false)?.reason).toBe("unparsable");
    expect(agentInstallUrlProblem("ftp://nexus.mydomain.fr", false)?.reason).toBe("unparsable");
    expect(agentInstallUrlProblem("wss://nexus.mydomain.fr", false)?.reason).toBe("unparsable");
    const cred = agentInstallUrlProblem("https://u:p@nexus.mydomain.fr", false);
    expect(cred?.reason).toBe("credentials");
    expect(cred?.url).not.toContain("p@"); // never echoed back
    expect(agentInstallUrlProblem("https://nexus.mydomain.fr/?x=1", false)?.reason).toBe("query");
    expect(agentInstallUrlProblem("https://nexus.mydomain.fr/#a", false)?.reason).toBe("query");
  });

  it("refuses http:// and loopback addresses — unless ALLOW_INSECURE_AGENT_URL", () => {
    expect(agentInstallUrlProblem("http://nexus.mydomain.fr", false)?.reason).toBe("not_https");
    for (const u of [
      "https://localhost:26033",
      "https://LOCALHOST.",
      "https://nexus.localhost",
      "https://127.0.0.1",
      "https://127.10.0.3:443",
      "https://0.0.0.0",
      "https://[::1]:26033",
      "https://[::]",
      "https://[::ffff:127.0.0.1]",
    ]) expect(agentInstallUrlProblem(u, false)?.reason, u).toBe("loopback");
    // compose's former default, accepted only with the dev opt-in
    expect(agentInstallUrlProblem("http://localhost:26031", false)?.reason).toBe("not_https");
    expect(agentInstallUrlProblem("http://localhost:26031", true)).toBeNull();
    expect(agentInstallUrlProblem("https://127.0.0.1", true)).toBeNull();
  });

  it("refuses documentation placeholders — even with the dev opt-in", () => {
    for (const u of [
      "https://nexus.example.com", // .env.example
      "https://example.com",
      "https://nexus.example.net",
      "https://a.b.example.org",
      "https://nexus.example",
      "https://nexus.invalid",
    ]) {
      expect(agentInstallUrlProblem(u, false)?.reason, u).toBe("placeholder");
      expect(agentInstallUrlProblem(u, true)?.reason, u).toBe("placeholder");
    }
    expect(agentInstallUrlProblem("https://example.community", false)).toBeNull(); // not a placeholder
    expect(agentInstallUrlProblem("https://myexample.com", false)).toBeNull();
  });

  it("reads AGENT_BACKEND_URL / ALLOW_INSECURE_AGENT_URL from the environment by default", () => {
    const save = { u: process.env.AGENT_BACKEND_URL, i: process.env.ALLOW_INSECURE_AGENT_URL };
    try {
      process.env.AGENT_BACKEND_URL = "http://localhost:26031";
      delete process.env.ALLOW_INSECURE_AGENT_URL;
      expect(agentInstallUrlProblem()?.reason).toBe("not_https");
      process.env.ALLOW_INSECURE_AGENT_URL = "1"; // only the exact "true" opts in
      expect(agentInstallUrlProblem()?.reason).toBe("not_https");
      process.env.ALLOW_INSECURE_AGENT_URL = "true";
      expect(agentInstallUrlProblem()).toBeNull();
    } finally {
      if (save.u === undefined) delete process.env.AGENT_BACKEND_URL; else process.env.AGENT_BACKEND_URL = save.u;
      if (save.i === undefined) delete process.env.ALLOW_INSECURE_AGENT_URL; else process.env.ALLOW_INSECURE_AGENT_URL = save.i;
    }
  });
});

describe("machine routes: the wizard is disabled BEFORE any state change", () => {
  const save = { u: process.env.AGENT_BACKEND_URL, i: process.env.ALLOW_INSECURE_AGENT_URL };
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    vi.clearAllMocks();
    delete process.env.ALLOW_INSECURE_AGENT_URL;
    app = Fastify();
    await app.register(machineRoutes);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    if (save.u === undefined) delete process.env.AGENT_BACKEND_URL; else process.env.AGENT_BACKEND_URL = save.u;
    if (save.i === undefined) delete process.env.ALLOW_INSECURE_AGENT_URL; else process.env.ALLOW_INSECURE_AGENT_URL = save.i;
  });

  const UNAVAILABLE = {
    error: expect.stringContaining("documentation placeholder"),
    code: "AGENT_INSTALL_UNAVAILABLE",
    reason: "placeholder",
    url: "https://nexus.example.com",
  };

  it("install-readiness: not ready with the reason, then ready", async () => {
    process.env.AGENT_BACKEND_URL = "https://nexus.example.com";
    let res = await app.inject({ method: "GET", url: "/api/machines/install-readiness" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ready: false, ...UNAVAILABLE });
    process.env.AGENT_BACKEND_URL = "https://nexus.mydomain.fr";
    res = await app.inject({ method: "GET", url: "/api/machines/install-readiness" });
    expect(res.json()).toEqual({ ready: true });
  });

  it("create: 409, no machine created, no install token", async () => {
    process.env.AGENT_BACKEND_URL = "https://nexus.example.com";
    const res = await app.inject({ method: "POST", url: "/api/machines", payload: { name: "web-01" } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual(UNAVAILABLE);
    expect(m.createMachineWithEnrollment).not.toHaveBeenCalled();
    expect(m.generateBootstrapToken).not.toHaveBeenCalled();
    expect(m.logAudit).not.toHaveBeenCalled();
  });

  it("regenerate: 409, old install tokens NOT invalidated", async () => {
    process.env.AGENT_BACKEND_URL = "";
    const res = await app.inject({ method: "POST", url: "/api/machines/m1/bootstrap/regenerate" });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "AGENT_INSTALL_UNAVAILABLE", reason: "unset" });
    expect(m.invalidateInstallTokens).not.toHaveBeenCalled();
    expect(m.generateBootstrapToken).not.toHaveBeenCalled();
  });

  it("re-enroll: 409, the agent is NOT disconnected and its identity NOT regenerated", async () => {
    process.env.AGENT_BACKEND_URL = "http://10.0.10.102:26031";
    m.prisma.machine.findUnique.mockResolvedValue({ id: "m1", name: "web-01" });
    const res = await app.inject({ method: "POST", url: "/api/machines/m1/re-enroll" });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "AGENT_INSTALL_UNAVAILABLE", reason: "not_https" });
    expect(m.regenerateEnrollmentToken).not.toHaveBeenCalled();
    expect(m.disconnectAgent).not.toHaveBeenCalled();
    expect(m.invalidateInstallTokens).not.toHaveBeenCalled();
  });

  it("re-enroll of an unknown machine still answers 404 first", async () => {
    process.env.AGENT_BACKEND_URL = "";
    m.prisma.machine.findUnique.mockResolvedValue(null);
    const res = await app.inject({ method: "POST", url: "/api/machines/nope/re-enroll" });
    expect(res.statusCode).toBe(404);
  });

  it("a usable URL: create goes through and returns the install commands", async () => {
    process.env.AGENT_BACKEND_URL = "https://nexus.mydomain.fr";
    m.createMachineWithEnrollment.mockResolvedValue({
      id: "m1", name: "web-01", enrollmentToken: "etok", backendPublicKey: "PEM", expiresAt: new Date().toISOString(),
    });
    m.generateBootstrapToken.mockResolvedValue({ rawToken: "btok", expiresAt: new Date(Date.now() + 3600_000) });
    const res = await app.inject({ method: "POST", url: "/api/machines", payload: { name: "web-01" } });
    expect(res.statusCode).toBe(201);
    expect(res.json().bootstrap.installCommand).toContain('--server-url "wss://nexus.mydomain.fr/ws/agent"');
    expect(res.json().bootstrap.installCommand).not.toContain("--insecure");
  });

  const created = () => {
    m.createMachineWithEnrollment.mockResolvedValue({
      id: "m1", name: "web-01", enrollmentToken: "etok", backendPublicKey: "PEM", expiresAt: new Date().toISOString(),
    });
    m.generateBootstrapToken.mockResolvedValue({ rawToken: "btok", expiresAt: new Date(Date.now() + 3600_000) });
  };
  const runStep = async () => {
    const res = await app.inject({ method: "POST", url: "/api/machines", payload: { name: "web-01" } });
    expect(res.statusCode).toBe(201);
    return res.json().bootstrap.installSteps.find((x: { id: string }) => x.id === "run").command as string;
  };

  it("dev opt-in + http:// → the generated command adds --insecure (ws:// server URL)", async () => {
    process.env.AGENT_BACKEND_URL = "http://localhost:26031";
    process.env.ALLOW_INSECURE_AGENT_URL = "true";
    created();
    const run = await runStep();
    expect(run).toContain('--server-url "ws://localhost:26031/ws/agent"');
    expect(run).toMatch(/--binary \/tmp\/nexus-agent \\\n  --insecure$/);
  });

  it("dev opt-in but https:// → no --insecure (TLS is there, nothing to relax)", async () => {
    process.env.AGENT_BACKEND_URL = "https://127.0.0.1:26033";
    process.env.ALLOW_INSECURE_AGENT_URL = "true";
    created();
    expect(await runStep()).not.toContain("--insecure");
  });

  it("re-enroll in dev: --insecure before --reenroll, both present", async () => {
    process.env.AGENT_BACKEND_URL = "http://10.0.30.11:26031";
    process.env.ALLOW_INSECURE_AGENT_URL = "true";
    m.prisma.machine.findUnique.mockResolvedValue({ id: "m1", name: "web-01" });
    m.regenerateEnrollmentToken.mockResolvedValue({ enrollmentToken: "etok2", backendPublicKey: "PEM2", expiresAt: new Date().toISOString() });
    m.generateBootstrapToken.mockResolvedValue({ rawToken: "btok", expiresAt: new Date(Date.now() + 3600_000) });
    const res = await app.inject({ method: "POST", url: "/api/machines/m1/re-enroll" });
    expect(res.statusCode).toBe(200);
    expect(res.json().bootstrap.installCommand).toMatch(/--binary \/tmp\/nexus-agent \\\n  --insecure \\\n  --reenroll$/);
  });
});

describe("Origin refusal carries a code the setup page explains", () => {
  it("403 { code: ORIGIN_NOT_ALLOWED } — the configured list is not echoed", async () => {
    const app = Fastify();
    registerOriginCheck(app, ["https://nexus.mydomain.fr"]);
    app.post("/api/setup/admin", async () => ({ ok: true }));
    await app.ready();
    const res = await app.inject({
      method: "POST", url: "/api/setup/admin", headers: { origin: "https://10.0.10.102:26033" }, payload: {},
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "Forbidden origin", code: "ORIGIN_NOT_ALLOWED" });
    expect(res.body).not.toContain("nexus.mydomain.fr");
    await app.close();
  });

  it("Login.tsx explains it the same way (fr + en)", () => {
    const login = read("frontend/src/pages/Login.tsx");
    expect(login).toContain('err.code === "ORIGIN_NOT_ALLOWED"');
    expect(login).toContain("window.location.origin");
    for (const lang of ["fr", "en"]) {
      const e = JSON.parse(read(`frontend/src/i18n/locales/${lang}/auth.json`)).errors;
      for (const k of ["ORIGIN_NOT_ALLOWED", "originFix", "originRestart"]) expect(e[k], `${lang} ${k}`).toBeTruthy();
      expect(e.originFix).toContain("FRONTEND_URL={{origin}}");
    }
  });

  it("Setup.tsx explains it with the origin actually used (fr + en)", () => {
    const setup = read("frontend/src/pages/Setup.tsx");
    expect(setup).toContain('body.code === "ORIGIN_NOT_ALLOWED"');
    expect(setup).toContain("window.location.origin");
    for (const lang of ["fr", "en"]) {
      const e = JSON.parse(read(`frontend/src/i18n/locales/${lang}/auth.json`)).setup.errors;
      for (const k of ["ORIGIN_NOT_ALLOWED", "originFix", "originRestart"]) expect(e[k], `${lang} ${k}`).toBeTruthy();
      expect(e.originFix).toContain("FRONTEND_URL={{origin}}");
    }
  });
});

describe("wiring: UI, boot, compose", () => {
  it("MachineEnroll reads install-readiness, disables create, never re-enrolls when not ready", () => {
    const s = read("frontend/src/pages/MachineEnroll.tsx");
    expect(s).toMatch(/api\s*\.getInstallReadiness\(\)/);
    expect(s).toContain("disabled={loading || !name || !readiness?.ready}");
    expect(s).toContain("if (!isRegenerateMode || !paramId || !readiness?.ready) return;");
    expect(s).toContain('err.code === "AGENT_INSTALL_UNAVAILABLE"');
  });

  it("every reason has a message in fr and en", () => {
    const reasons = ["unset", "unparsable", "credentials", "query", "not_https", "loopback", "placeholder"];
    for (const lang of ["fr", "en"]) {
      const u = JSON.parse(read(`frontend/src/i18n/locales/${lang}/enroll.json`)).installUnavailable;
      expect(u.title && u.fix, lang).toBeTruthy();
      expect(Object.keys(u.reasons).sort()).toEqual([...reasons].sort());
    }
  });

  it("boot warns but never refuses; compose has no localhost default any more", () => {
    const idx = read("backend/src/index.ts");
    const warn = idx.indexOf("const agentUrlProblem = agentInstallUrlProblem();");
    expect(warn).toBeGreaterThan(0);
    expect(idx.slice(warn, warn + 600)).not.toMatch(/process\.exit|throw /);
    const compose = read("docker-compose.yml");
    expect(compose).toContain("AGENT_BACKEND_URL: ${AGENT_BACKEND_URL:-}");
    expect(compose).not.toContain("http://localhost:26031");
    expect(compose).toContain("ALLOW_INSECURE_AGENT_URL: ${ALLOW_INSECURE_AGENT_URL:-false}");
  });
});
