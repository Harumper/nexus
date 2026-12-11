import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AUDIT_ERROR_MAX,
  classifySecurityAuditError,
  relaySecurityAuditResponse,
} from "../../src/services/security-audit-relay";
import {
  AGENT_AUDIT_LIMIT_MS,
  AUDIT_CLIENT_TIMEOUT_MS,
  AUDIT_ERROR_CODES,
  auditErrorKey,
  auditEventOwner,
} from "../../../frontend/src/services/security-audit";

// BUGS-R0 2a — a Lynis audit always ends in the dialog with the agent's real
// answer: Lynis missing / sudo refused / agent-side timeout are shown at once,
// translated, instead of "Timed out" after 3 min 15. No agent change.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const goAudit = read("agent/internal/actions/security_audit.go");

/** The error strings the agent really sends (fmt.Errorf literals of security_audit.go, or its message constants). */
const agentError = (start: string): string => {
  const m = goAudit.match(new RegExp('(?:fmt\\.Errorf\\(|Msg = )"(' + start + '[^"]*)"'));
  if (!m) throw new Error("agent error not found: " + start);
  return m[1];
};

function relay(payload: Parameters<typeof relaySecurityAuditResponse>[1]) {
  const sent: Array<{ type: string; machine_id: string; data: any }> = [];
  const recorded: unknown[] = [];
  relaySecurityAuditResponse("m1", payload, {
    broadcast: (msg) => sent.push(msg as any),
    record: async (_id, data) => void recorded.push(data),
  });
  return { sent, recorded };
}

describe("BUGS-R0 2a — the agent's failures reach the dialog", () => {
  it("the agent's real messages (0.3.0) are recognized by their stable prefix", () => {
    expect(classifySecurityAuditError(agentError("lynis not installed")).code).toBe("LYNIS_NOT_INSTALLED");
    expect(classifySecurityAuditError(agentError("Lynis audit interrupted")).code).toBe("LYNIS_TIMEOUT");
    expect(classifySecurityAuditError(agentError("Lynis could not run")).code).toBe("LYNIS_CANNOT_RUN");
    expect(classifySecurityAuditError("failed to start lynis: exec: permission denied").code).toBe("AUDIT_FAILED");
    expect(classifySecurityAuditError(undefined)).toEqual({ code: "AUDIT_FAILED", error: "" });
    expect(classifySecurityAuditError("x".repeat(5000)).error).toHaveLength(AUDIT_ERROR_MAX);
  });

  it("git-runner case: Lynis missing → an immediate security.audit.failed with the request_id, nothing persisted", () => {
    const { sent, recorded } = relay({
      action_id: "security.audit",
      request_id: "req-1",
      success: false,
      error: agentError("lynis not installed"),
    });
    expect(recorded).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe("security.audit.failed");
    expect(sent[0].machine_id).toBe("m1");
    expect(sent[0].data).toMatchObject({ request_id: "req-1", code: "LYNIS_NOT_INSTALLED" });
    expect(sent[0].data.error).toMatch(/^lynis not installed/);
  });

  it("success: persisted and broadcast with its request_id; a success without data is a failure, never silence", () => {
    const data = { hardening_index: 71, warning_count: 1, suggestion_count: 9 };
    const ok = relay({ action_id: "security.audit", request_id: "req-2", success: true, data });
    expect(ok.recorded).toEqual([data]);
    expect(ok.sent).toEqual([{ type: "security.audit.result", machine_id: "m1", data: { ...data, request_id: "req-2" } }]);
    const empty = relay({ action_id: "security.audit", request_id: "req-3", success: true });
    expect(empty.sent[0]).toMatchObject({ type: "security.audit.failed", data: { request_id: "req-3", code: "AUDIT_FAILED" } });
  });

  it("other actions are untouched", () => {
    expect(relay({ action_id: "ssl.scan", request_id: "r", success: false, error: "x" }).sent).toEqual([]);
  });

  it("every action response goes through the relay (success AND failure)", () => {
    const handler = read("backend/src/websocket/handler.ts");
    const fn = handler.slice(handler.indexOf("async function handleActionResponse("));
    expect(fn).toMatch(/relaySecurityAuditResponse\(machineId, payload, \{\s*broadcast: broadcastToDashboard,\s*record: recordSecurityScan,\s*(?:recordLynis: [^\n]*\n\s*)?(?:finishTask: [^\n]*\n\s*)?\}\);/);
    expect(fn).not.toMatch(/payload\.action_id === "security\.audit" && payload\.success/);
  });
});

describe("BUGS-R0 2a — the dialog", () => {
  const dialog = read("frontend/src/components/SecurityAuditDialog.tsx");

  it("the client gives up only past the agent's own limit (which always answers)", () => {
    // BUGS-R0 2d: the limit is a variable (lynisTimeout = 20 * time.Minute)
    const goLimit = goAudit.match(/lynisTimeout\s*=\s*(\d+) \* time\.Minute/);
    expect(goLimit).not.toBeNull();
    expect(AGENT_AUDIT_LIMIT_MS).toBe(Number(goLimit![1]) * 60_000);
    expect(AUDIT_CLIENT_TIMEOUT_MS).toBeGreaterThan(AGENT_AUDIT_LIMIT_MS);
    expect(dialog).toContain("if (ms > AUDIT_CLIENT_TIMEOUT_MS) {");
    expect(dialog).not.toMatch(/195_000/);
  });

  it("a dialog reacts only to its own audit; an answer faster than the HTTP reply is kept, then replayed", () => {
    expect(auditEventOwner("a", "a")).toBe("mine");
    expect(auditEventOwner("b", "a")).toBe("other");
    expect(auditEventOwner("a", null)).toBe("pending");
    expect(auditEventOwner(undefined, null)).toBe("pending");
    expect(auditEventOwner(undefined, "a")).toBe("mine");
    expect(dialog).toMatch(/if \(owner === "pending"\) pendingRef\.current\.push\(msg\);\s*else if \(owner === "mine"\) finish\(msg\);/);
    expect(dialog).toMatch(/requestIdRef\.current = res\.request_id;[\s\S]*?for \(const msg of pending\)/);
    expect(dialog).toContain('msg.type === "security.audit.result" || msg.type === "security.audit.failed"');
  });

  it("the audit starts once the dialog listens (WS open), at the latest after a few seconds", () => {
    expect(dialog).toContain("const { connected } = useWebSocket({");
    expect(dialog).toMatch(/if \(launchedRef\.current \|\| !\(connected \|\| wsWaitOver\)\) return;/);
  });

  it("each failure code has a translated message in fr and en; unknown codes fall back to the generic one", () => {
    expect(auditErrorKey("LYNIS_NOT_INSTALLED")).toBe("auditDialog.errors.LYNIS_NOT_INSTALLED");
    expect(auditErrorKey("SOMETHING_NEW")).toBe("auditDialog.errors.AUDIT_FAILED");
    expect(auditErrorKey(undefined)).toBe("auditDialog.errors.AUDIT_FAILED");
    for (const lang of ["fr", "en"]) {
      const d = JSON.parse(read(`frontend/src/i18n/locales/${lang}/security.json`)).auditDialog;
      for (const c of AUDIT_ERROR_CODES) expect(d.errors?.[c], `${lang}.${c}`).toBeTruthy();
      expect(d.errors.AUDIT_FAILED).toContain("{{error}}");
    }
    expect(JSON.parse(read("frontend/src/i18n/locales/fr/security.json")).auditDialog.errors.LYNIS_NOT_INSTALLED)
      .toMatch(/^Lynis n'est pas installé sur cette machine/);
    // the backend codes and the UI codes are the same list
    const relaySrc = read("backend/src/services/security-audit-relay.ts");
    for (const c of AUDIT_ERROR_CODES) expect(relaySrc).toContain(`"${c}"`);
  });
});
