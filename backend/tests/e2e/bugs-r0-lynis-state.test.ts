import { describe, it, expect, vi, beforeEach } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// BUGS-R0 2b — the Security tab shows the right button for the KNOWN Lynis
// state, without sending anything to the agent at each visit. Run through the
// real routes (security.ts), the real services (lynis-ops, machine-tools,
// security-audit-relay) and the real response path (action-response.ts). Only
// the agent (a fake machine with a filesystem and apt), the database (in
// memory) and the WS broadcast are replaced.

const m = vi.hoisted(() => {
  // ---- in-memory MachineTool table ----
  const rows = new Map<string, any>();
  const key = (w: any) => `${w.machineId_name.machineId}/${w.machineId_name.name}`;
  const prisma = {
    machineTool: {
      upsert: async ({ where, create, update }: any) => {
        const k = key(where);
        const row = rows.has(k) ? { ...rows.get(k), ...update } : { id: k, ...create };
        rows.set(k, row);
        return row;
      },
      findUnique: async ({ where }: any) => rows.get(key(where)) ?? null,
    },
  };
  // ---- a fake machine: its files and apt ----
  const machine = {
    files: new Map<string, string>(), // path -> content
    symlinks: new Set<string>(),
    aptKnowsLynis: true,
    aptIndexFresh: true,
    calls: [] as string[],
  };
  const broadcasts: any[] = [];
  const user = { sub: "u1", role: "OPERATOR" as string };
  return { rows, prisma, machine, broadcasts, user, dispatch: { dispatchAction: (() => {}) as any } };
});

vi.mock("../../src/services/database.js", () => ({ prisma: m.prisma }));
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: (msg: any) => m.broadcasts.push(msg) }));
vi.mock("../../src/middleware/auth.js", () => ({
  requireAuth: async () => {},
  requireOperator: async () => {},
  requireAdmin: async () => {},
  getUserFromRequest: () => m.user,
}));
vi.mock("../../src/services/action-dispatcher.js", () => ({
  dispatchAction: (...args: any[]) => m.dispatch.dispatchAction(...args),
}));
// BUGS-R0 2c — the install / index refresh are apt tasks (their DB side is
// tested in bugs-r0-package-tasks.test.ts): here they go straight to the fake agent.
vi.mock("../../src/services/lynis-ops-deps.js", async () => {
  const { waitForResponse } = await import("../../src/services/action-response.js");
  const { recordToolState } = await import("../../src/services/machine-tools.js");
  const send = async (machineId: string, action: any, user: any) => {
    const r = await m.dispatch.dispatchAction(machineId, action, user?.sub, user?.role);
    return r.success && r.requestId ? { ok: true, taskId: "task-" + r.requestId, requestId: r.requestId } : { ok: false, reason: "refused", refusal: r };
  };
  return {
    lynisDeps: {
      dispatch: (...a: any[]) => m.dispatch.dispatchAction(...a),
      wait: waitForResponse,
      record: (id: string, s: any) => recordToolState(id, "lynis", s),
      broadcast: (msg: any) => m.broadcasts.push(msg),
      startInstall: (id: string, user: any) => send(id, { action_id: "package.install", params: { packages: ["lynis"] } }, user),
      refreshIndex: async (id: string, user: any) => {
        const r: any = await send(id, { action_id: "system.package_list", params: {} }, user);
        if (r.ok) await waitForResponse(r.requestId, 5_000);
        return r;
      },
    },
  };
});

import { securityRoutes } from "../../src/routes/security.js";
import { resolveResponse } from "../../src/services/action-response.js";
import { relaySecurityAuditResponse, classifySecurityAuditError } from "../../src/services/security-audit-relay.js";
import {
  classifyReadError,
  LYNIS_PATHS,
  lynisStateFromPackageAction,
  parseLynisVersion,
  recordToolState,
} from "../../src/services/machine-tools.js";
import { lynisView, offersAudit, canInstallLynis } from "../../../frontend/src/services/lynis-state";
import { auditErrorKey } from "../../../frontend/src/services/security-audit";
import { waitFor } from "../helpers/wait-for.js";

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
// The top of the real /usr/sbin/lynis of Ubuntu 24.04 (lynis 3.0.9-1), lines 44-49.
const LYNIS_SCRIPT = '#!/bin/sh\n#\n    PROGRAM_NAME="Lynis"\n    PROGRAM_RELEASE_DATE="2023-08-03"\n    PROGRAM_RELEASE_TIMESTAMP=1691053154\n    PROGRAM_VERSION="3.0.9"\n';

let seq = 0;
// The fake agent: answers like agent 0.3.0 (fs.read errors, package.install
// with apt's outcome in data.success, system.package_list refreshing the index).
function agent(machineId: string, action: { action_id: string; params?: any }, _u?: string, role?: string) {
  if (action.action_id === "package.install" && role === "READONLY") {
    return Promise.resolve({ success: false, error: "Role READONLY cannot run package.install" });
  }
  const requestId = `req_${++seq}`;
  m.machine.calls.push(`${action.action_id}${action.params?.path ? " " + action.params.path : ""}`);
  const answer = (payload: any) => setTimeout(() => resolveResponse(requestId, { request_id: requestId, action_id: action.action_id, ...payload }), 2);
  switch (action.action_id) {
    case "fs.read": {
      const p = action.params.path;
      if (m.machine.symlinks.has(p)) answer({ success: false, error: "symlink read refused (resolve target manually)" });
      else if (!m.machine.files.has(p)) answer({ success: false, error: `stat: lstat ${p}: no such file or directory` });
      else answer({ success: true, data: { path: p, content_base64: Buffer.from(m.machine.files.get(p)!).toString("base64") } });
      break;
    }
    case "package.install": {
      if (!m.machine.aptIndexFresh || !m.machine.aptKnowsLynis) {
        answer({ success: true, data: { success: false, output: "E: Unable to locate package lynis\n", packages: ["lynis"] } });
      } else {
        const already = m.machine.files.has("/usr/sbin/lynis");
        m.machine.files.set("/usr/sbin/lynis", LYNIS_SCRIPT);
        answer({ success: true, data: { success: true, output: already ? "lynis is already the newest version (3.0.9-1).\n" : "Setting up lynis (3.0.9-1) ...\n", packages: ["lynis"] } });
      }
      break;
    }
    case "system.package_list":
      m.machine.aptIndexFresh = true;
      answer({ success: true, data: { total_updates: 0, packages: [] } });
      break;
    default:
      answer({ success: false, error: "unexpected action " + action.action_id });
  }
  return Promise.resolve({ success: true, requestId });
}

async function api(method: "GET" | "POST", url: string) {
  const a = Fastify();
  await securityRoutes(a);
  const res = await a.inject({ method, url });
  return { status: res.statusCode, body: res.json() };
}
const stateOf = async () => (await api("GET", "/api/machines/m1/security/lynis")).body.state;
const installOutcome = () =>
  waitFor("the security.lynis.install broadcast", () => m.broadcasts.find((b) => b.type === "security.lynis.install") ?? false);

beforeEach(() => {
  m.rows.clear();
  m.broadcasts.length = 0;
  m.machine.files.clear();
  m.machine.symlinks.clear();
  m.machine.aptKnowsLynis = true;
  m.machine.aptIndexFresh = true;
  m.machine.calls = [];
  m.user.role = "OPERATOR";
  m.dispatch.dispatchAction = agent;
});

describe("BUGS-R0 2b — the known state, never polled", () => {
  it("a visit reads the database only: nothing is sent to the agent", async () => {
    expect(await stateOf()).toBeNull();
    expect(m.machine.calls).toEqual([]);
    expect(lynisView(null)).toBe("unknown");
    expect(offersAudit("unknown")).toBe(true); // LYNIS_NOT_INSTALLED (2a) is the net
  });

  it("a successful audit records present + version; LYNIS_NOT_INSTALLED records absent", async () => {
    const deps = { broadcast: () => {}, record: async () => {}, recordLynis: (id: string, s: any) => recordToolState(id, "lynis", s) };
    relaySecurityAuditResponse("m1", { action_id: "security.audit", request_id: "a", success: true, data: { lynis_version: "3.0.9" } }, deps);
    await waitFor("lynis recorded present (AUDIT)", async () =>
      expect(await stateOf()).toMatchObject({ installed: true, version: "3.0.9", usable: true, source: "AUDIT" }));
    relaySecurityAuditResponse("m1", { action_id: "security.audit", request_id: "b", success: false, error: "lynis not installed: audit unavailable." }, deps);
    await waitFor("lynis recorded absent (AUDIT_NOT_INSTALLED)", async () =>
      expect(await stateOf()).toMatchObject({ installed: false, version: null, source: "AUDIT_NOT_INSTALLED" }));
  });
});

describe("BUGS-R0 2b — case 1: Lynis installed BY HAND while the known state says absent", () => {
  beforeEach(async () => {
    await recordToolState("m1", "lynis", { installed: false, source: "AUDIT_NOT_INSTALLED" });
    m.machine.files.set("/usr/sbin/lynis", LYNIS_SCRIPT); // apt install lynis, on the host
  });

  it("the tab still offers 'Install Lynis'; installing is harmless (apt: already installed → success), then 'Run the audit' + version", async () => {
    expect(lynisView(await stateOf())).toBe("absent");
    const res = await api("POST", "/api/machines/m1/security/lynis/install");
    expect(res.status).toBe(202);
    const ev = await installOutcome();
    expect(ev.data).toMatchObject({ operation_id: res.body.operation_id, success: true });
    expect(ev.data.state).toMatchObject({ installed: true, version: "3.0.9", path: "/usr/sbin/lynis", usable: true, source: "RECHECK" });
    expect(lynisView(await stateOf())).toBe("present");
    expect(m.machine.calls).toEqual(["package.install", "fs.read /usr/sbin/lynis"]);
  });

  it("'Check again' alone finds it: present, version, date of detection", async () => {
    const before = Date.now();
    const res = await api("POST", "/api/machines/m1/security/lynis/recheck");
    expect(res.status).toBe(200);
    expect(res.body.state).toMatchObject({ installed: true, version: "3.0.9", path: "/usr/sbin/lynis", source: "RECHECK" });
    expect(Date.parse(res.body.state.detectedAt)).toBeGreaterThanOrEqual(before - 5);
    expect(lynisView(res.body.state)).toBe("present");
  });
});

describe("BUGS-R0 2b — case 2: Lynis removed BY HAND while the known state says present", () => {
  it("the audit's LYNIS_NOT_INSTALLED answer updates the state: the tab flips to 'Install Lynis'", async () => {
    await recordToolState("m1", "lynis", { installed: true, version: "3.0.9", path: "/usr/sbin/lynis", source: "RECHECK" });
    expect(lynisView(await stateOf())).toBe("present");
    // apt remove lynis on the host, then the audit: agent 0.3.0's real answer
    const agentError = read("agent/internal/actions/security_audit.go").match(/(?:fmt\.Errorf\(|Msg = )"(lynis not installed[^"]*)"/)![1];
    expect(classifySecurityAuditError(agentError).code).toBe("LYNIS_NOT_INSTALLED");
    relaySecurityAuditResponse(
      "m1",
      { action_id: "security.audit", request_id: "x", success: false, error: agentError },
      { broadcast: () => {}, record: async () => {}, recordLynis: (id, s) => recordToolState(id, "lynis", s) },
    );
    const s = await waitFor("lynis recorded absent after the agent's error", async () => {
      const s = await stateOf();
      expect(s).toMatchObject({ installed: false, version: null, path: null, source: "AUDIT_NOT_INSTALLED" });
      return s;
    });
    expect(lynisView(s)).toBe("absent");
    expect(offersAudit(lynisView(s))).toBe(false);
  });

  it("'Check again' also sees it gone: the three fixed paths are read, absent", async () => {
    await recordToolState("m1", "lynis", { installed: true, version: "3.0.9", path: "/usr/sbin/lynis", source: "RECHECK" });
    const res = await api("POST", "/api/machines/m1/security/lynis/recheck");
    expect(res.body.state).toMatchObject({ installed: false, source: "RECHECK" });
    expect(m.machine.calls).toEqual(LYNIS_PATHS.map((p) => "fs.read " + p));
  });
});

describe("BUGS-R0 2b — detection and install details", () => {
  it("fixed paths, in order; /usr/local/bin/lynis is found but NOT runnable by agent 0.3.0 → 'Install Lynis'", async () => {
    expect([...LYNIS_PATHS]).toEqual(["/usr/sbin/lynis", "/usr/bin/lynis", "/usr/local/bin/lynis"]);
    m.machine.files.set("/usr/local/bin/lynis", LYNIS_SCRIPT);
    const s = (await api("POST", "/api/machines/m1/security/lynis/recheck")).body.state;
    expect(s).toMatchObject({ installed: true, path: "/usr/local/bin/lynis", usable: false });
    expect(lynisView(s)).toBe("unusable");
    // the agent's runnable paths are exactly the sudoers ones
    expect(read("scripts/install-agent.sh")).toContain("/usr/sbin/lynis audit system --quick --no-colors");
    expect(read("scripts/install-agent.sh")).toContain("/usr/bin/lynis audit system --quick --no-colors");
    expect(read("agent/internal/actions/security_audit.go")).toContain('var lynisPaths = []string{"/usr/sbin/lynis", "/usr/bin/lynis"}');
  });

  it("a symlink (fs.read refuses it) = present, version unknown", async () => {
    m.machine.symlinks.add("/usr/bin/lynis");
    const s = (await api("POST", "/api/machines/m1/security/lynis/recheck")).body.state;
    expect(s).toMatchObject({ installed: true, version: null, path: "/usr/bin/lynis", usable: true });
  });

  it("a read error other than 'missing' (agent offline, timeout) leaves the known state untouched", async () => {
    await recordToolState("m1", "lynis", { installed: true, version: "3.0.9", path: "/usr/sbin/lynis", source: "AUDIT" });
    m.dispatch.dispatchAction = async () => ({ success: false, code: "AGENT_NOT_CONNECTED", error: "Agent is not connected" });
    const res = await api("POST", "/api/machines/m1/security/lynis/recheck");
    expect(res.status).toBe(503);
    expect(await stateOf()).toMatchObject({ installed: true, source: "AUDIT" });
  });

  it("an agent error on a read (neither 'missing' nor a symlink) is NOT taken for 'absent': 502, state untouched", async () => {
    await recordToolState("m1", "lynis", { installed: true, version: "3.0.9", path: "/usr/sbin/lynis", source: "AUDIT" });
    m.dispatch.dispatchAction = async (_id: string, action: any) => {
      const requestId = `req_${++seq}`;
      setTimeout(() => resolveResponse(requestId, { request_id: requestId, action_id: action.action_id, success: false, error: "open: permission denied" }), 2);
      return { success: true, requestId };
    };
    const res = await api("POST", "/api/machines/m1/security/lynis/recheck");
    expect(res.status).toBe(502);
    expect(await stateOf()).toMatchObject({ installed: true, version: "3.0.9", source: "AUDIT" });
  });

  it("an install seen elsewhere (Packages tab, no version) keeps the version known so far", async () => {
    await recordToolState("m1", "lynis", { installed: true, version: "3.0.9", path: "/usr/sbin/lynis", source: "AUDIT" });
    await recordToolState("m1", "lynis", { installed: true, source: "INSTALL", path: null });
    expect(await stateOf()).toMatchObject({ installed: true, version: "3.0.9", source: "INSTALL", usable: true });
  });

  it("stale apt index: one index refresh (apt-get update via system.package_list), one retry", async () => {
    m.machine.aptIndexFresh = false;
    const res = await api("POST", "/api/machines/m1/security/lynis/install");
    expect(res.status).toBe(202);
    expect((await installOutcome()).data).toMatchObject({ success: true, state: { installed: true, version: "3.0.9" } });
    expect(m.machine.calls).toEqual(["package.install", "system.package_list", "package.install", "fs.read /usr/sbin/lynis"]);
  });

  it("package not in the repositories even after refresh → LYNIS_NOT_AVAILABLE, state untouched", async () => {
    m.machine.aptKnowsLynis = false;
    await api("POST", "/api/machines/m1/security/lynis/install");
    expect((await installOutcome()).data).toMatchObject({ success: false, code: "LYNIS_NOT_AVAILABLE" });
    expect(await stateOf()).toBeNull();
  });

  it("apt's outcome is read in data.success (agent 0.3.0's top-level success only means 'the action ran')", () => {
    expect(lynisStateFromPackageAction({ action_id: "package.install", success: true, data: { success: false, packages: ["lynis"] } })).toBeNull();
    expect(lynisStateFromPackageAction({ action_id: "package.install", success: true, data: { success: true, packages: ["lynis"] } }))
      .toMatchObject({ installed: true, source: "INSTALL" });
    expect(lynisStateFromPackageAction({ action_id: "package.remove", success: true, data: { success: true, packages: ["curl", "lynis"] } }))
      .toMatchObject({ installed: false, source: "REMOVE" });
    expect(lynisStateFromPackageAction({ action_id: "package.install", success: true, data: { success: true, packages: ["curl"] } })).toBeNull();
  });

  it("READONLY: the install is refused before anything is sent; the UI does not offer it", async () => {
    m.user.role = "READONLY";
    const res = await api("POST", "/api/machines/m1/security/lynis/install");
    expect(res.status).toBe(400);
    expect(m.machine.calls).toEqual([]);
    expect(m.broadcasts).toEqual([]);
    expect(canInstallLynis("READONLY")).toBe(false);
    expect(canInstallLynis("OPERATOR")).toBe(true);
  });

  it("version parsing (the real script's line) and fs.read error classification (the agent's real messages)", () => {
    expect(parseLynisVersion(LYNIS_SCRIPT)).toBe("3.0.9");
    expect(parseLynisVersion('PROGRAM_VERSION="$(rm -rf /)"')).toBeNull();
    const files = read("agent/internal/actions/files.go");
    expect(files).toContain('return "", nil, fmt.Errorf("stat: %w", err)');
    expect(files).toContain('errors.New("symlink read refused (resolve target manually)")');
    expect(classifyReadError("stat: lstat /usr/sbin/lynis: no such file or directory")).toEqual({ kind: "missing" });
    expect(classifyReadError("symlink read refused (resolve target manually)")).toEqual({ kind: "symlink" });
    expect(classifyReadError("path denied by security policy: /x")).toBeNull();
  });
});

describe("BUGS-R0 2b — wiring", () => {
  it("handler: generic install/remove record the state, the tab's own install is not recorded twice", () => {
    const h = read("backend/src/websocket/handler.ts");
    const fn = h.slice(h.indexOf("async function handleActionResponse("));
    expect(fn.indexOf("const ownLynisInstall = isLynisInstallRequest(payload.request_id);")).toBeLessThan(fn.indexOf("resolveResponse(payload.request_id, payload);"));
    expect(fn).toContain("const lynisChange = ownLynisInstall ? null : lynisStateFromPackageAction(payload);");
    expect(fn).toContain('recordLynis: (id, s) => recordToolState(id, "lynis", s),');
  });

  it("the tab: LynisControl replaces the audit button, re-reads the state when an audit ends; strings in fr and en", () => {
    const tab = read("frontend/src/components/SecurityTab.tsx");
    const ctl = read("frontend/src/components/LynisControl.tsx");
    expect(tab).toContain("<LynisControl");
    expect(tab).toMatch(/setAuditOpen\(false\);\s*(?:setAuditAttach\(null\);\s*)?setLynisReloadKey\(\(k\) => k \+ 1\);/);
    expect(ctl).toContain("offersAudit(view) ? (");
    expect(ctl).toContain("canInstall ? (");
    expect(ctl).toContain('t("lynis.detectedAt", { date: formatDateTime(state.detectedAt, NO_SECONDS) })');
    expect(ctl).toContain("onClick={recheck}");
    expect(ctl).toMatch(/await confirm\(\{[\s\S]*?lynis\.confirmTitle/);
    for (const lang of ["fr", "en"]) {
      const l = JSON.parse(read(`frontend/src/i18n/locales/${lang}/security.json`)).lynis;
      for (const k of ["absent", "unusable", "install", "confirmTitle", "confirmDesc", "detectedAt", "neverDetected", "recheck", "version", "askOperator"]) {
        expect(l?.[k], `${lang}.${k}`).toBeTruthy();
      }
      for (const c of ["LYNIS_INSTALL_FAILED", "LYNIS_NOT_AVAILABLE", "LYNIS_INSTALL_TIMEOUT"]) expect(l.errors?.[c], `${lang}.${c}`).toBeTruthy();
    }
    expect(JSON.parse(read("frontend/src/i18n/locales/fr/security.json")).lynis.install).toBe("Installer Lynis");
  });

  it("Lynis absent: no 'run an audit' empty state under the install button", () => {
    const tab = read("frontend/src/components/SecurityTab.tsx");
    expect(tab).toContain("{!result && !auditOpen && offersAudit(lynisView) && (");
    expect(tab).toContain("onViewChange={setLynisView}");
    expect(read("frontend/src/components/LynisControl.tsx")).toMatch(/useEffect\(\(\) => \{\s*onViewChange\?\.\(view\);/);
    expect(offersAudit("absent")).toBe(false);
    expect(offersAudit("unusable")).toBe(false);
  });

  it("the audit's 'Lynis not installed' message: the install button for OPERATOR/ADMIN, the apt command for READONLY", () => {
    expect(auditErrorKey("LYNIS_NOT_INSTALLED", true)).toBe("auditDialog.errors.LYNIS_NOT_INSTALLED_INSTALL_BUTTON");
    expect(auditErrorKey("LYNIS_NOT_INSTALLED", false)).toBe("auditDialog.errors.LYNIS_NOT_INSTALLED");
    expect(auditErrorKey("LYNIS_TIMEOUT", true)).toBe("auditDialog.errors.LYNIS_TIMEOUT");
    expect(read("frontend/src/components/SecurityAuditDialog.tsx")).toContain("t(auditErrorKey(d.code, canInstall), { error })");
    for (const lang of ["fr", "en"]) {
      const e = JSON.parse(read(`frontend/src/i18n/locales/${lang}/security.json`)).auditDialog.errors;
      expect(e.LYNIS_NOT_INSTALLED_INSTALL_BUTTON).not.toContain("apt install");
      expect(e.LYNIS_NOT_INSTALLED).toContain("apt install lynis");
    }
    expect(JSON.parse(read("frontend/src/i18n/locales/fr/security.json")).auditDialog.errors.LYNIS_NOT_INSTALLED_INSTALL_BUTTON).toContain("« Installer Lynis »");
  });

  it("migration matches the model", () => {
    const sql = read("backend/prisma/migrations/20261210120000_add_machine_tool/migration.sql");
    expect(sql).toContain('CREATE TABLE "MachineTool"');
    expect(sql).toContain('CREATE UNIQUE INDEX "MachineTool_machineId_name_key"');
    expect(sql).toContain("ON DELETE CASCADE");
    expect(read("backend/prisma/schema.prisma")).toMatch(/model MachineTool \{[\s\S]*?@@unique\(\[machineId, name\]\)/);
  });
});
