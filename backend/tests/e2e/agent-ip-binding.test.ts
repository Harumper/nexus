import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// INSTALL-2b-1 follow-up — what an "IP binding violation" produces besides the
// plain session refusal: one diagnostic line (raw X-Forwarded-For), a
// SECURITY_ALERT audit entry and an AGENT_IP_BINDING_VIOLATION alert, rate-limited.

const db = vi.hoisted(() => ({
  machine: { findUnique: vi.fn(async () => ({ name: "web-01", boundIp: "10.0.30.11" })) },
  setting: { findUnique: vi.fn(), create: vi.fn((a: unknown) => a) },
  alertRule: { create: vi.fn((a: unknown) => a) },
  user: { findUnique: vi.fn(async () => ({ id: "admin" })), create: vi.fn() },
  $transaction: vi.fn(async (ops: unknown[]) => ops),
}));
const audit = vi.hoisted(() => ({ logAudit: vi.fn(async () => {}) }));
const engine = vi.hoisted(() => ({
  fireIpBindingAlerts: vi.fn(async () => {}),
  resolveIpBindingAlerts: vi.fn(async () => {}),
}));

vi.mock("../../src/services/database.js", () => ({ prisma: db }));
vi.mock("../../src/middleware/audit.js", () => audit);
vi.mock("../../src/services/alert-engine.js", () => engine);

import {
  reportIpBindingViolation,
  clearIpBindingViolation,
  resetIpBindingState,
  DIAG_WINDOW_MS,
  REPORT_WINDOW_MS,
} from "../../src/services/agent-ip-binding.js";
import { ensureBuiltinSeed, BUILTIN_IP_BINDING_RULE_MARKER } from "../../src/services/bootstrap-seed.js";

const T0 = 1_800_000_000_000;
const CONN = { peer: "::ffff:192.168.0.4", forwardedFor: "10.0.60.10" };

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  resetIpBindingState();
  vi.clearAllMocks();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

const diagLines = () => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("IP binding diagnostic"));

describe("diagnostic line (process-wide, once per period)", () => {
  it("first refusal after startup → one warn line with resolved IP, boundIp, socket peer and RAW X-Forwarded-For", async () => {
    await reportIpBindingViolation("m1", "10.0.60.10", CONN, T0);
    const lines = diagLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("machine=m1 (web-01)");
    expect(lines[0]).toContain("resolvedIp=10.0.60.10");
    expect(lines[0]).toContain("boundIp=10.0.30.11");
    expect(lines[0]).toContain("socketPeer=::ffff:192.168.0.4");
    expect(lines[0]).toContain('X-Forwarded-For="10.0.60.10"');
    expect(lines[0]).toContain("TRAEFIK_IPS");
  });

  it("not repeated within the period (even for another machine), repeated after it", async () => {
    await reportIpBindingViolation("m1", "10.0.60.10", CONN, T0);
    await reportIpBindingViolation("m1", "10.0.60.10", CONN, T0 + 10_000);
    await reportIpBindingViolation("m2", "10.0.60.10", CONN, T0 + 20_000);
    expect(diagLines()).toHaveLength(1);
    await reportIpBindingViolation("m2", "10.0.60.10", CONN, T0 + DIAG_WINDOW_MS);
    expect(diagLines()).toHaveLength(2);
  });

  it("absent X-Forwarded-For is shown explicitly; a multi-valued header is joined", async () => {
    await reportIpBindingViolation("m1", "172.28.0.5", { peer: "192.168.0.4" }, T0);
    expect(diagLines()[0]).toContain("X-Forwarded-For=(none)");
    resetIpBindingState();
    await reportIpBindingViolation("m1", "172.28.0.5", { forwardedFor: ["1.2.3.4", "172.28.0.5"] }, T0);
    expect(diagLines()[1]).toContain('X-Forwarded-For="1.2.3.4, 172.28.0.5"');
  });
});

describe("audit + alert (per machine, rate-limited — systemd retries every 10 s)", () => {
  it("first refusal → SECURITY_ALERT audit + alert with the diagnostic details", async () => {
    await reportIpBindingViolation("m1", "10.0.60.10", CONN, T0);
    expect(audit.logAudit).toHaveBeenCalledTimes(1);
    expect(audit.logAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "SECURITY_ALERT",
        resource: "machine",
        machineId: "m1",
        ipAddress: "10.0.60.10",
        details: expect.objectContaining({
          event: "agent_ip_binding_violation",
          boundIp: "10.0.30.11",
          resolvedIp: "10.0.60.10",
          forwardedFor: "10.0.60.10",
        }),
      })
    );
    expect(engine.fireIpBindingAlerts).toHaveBeenCalledWith("m1", expect.objectContaining({ resolvedIp: "10.0.60.10" }));
  });

  it("retries every 10 s for 14 min → still ONE audit/alert; after the window → one more", async () => {
    for (let t = 0; t < 14 * 60_000; t += 10_000) {
      await reportIpBindingViolation("m1", "10.0.60.10", CONN, T0 + t);
    }
    expect(audit.logAudit).toHaveBeenCalledTimes(1);
    expect(engine.fireIpBindingAlerts).toHaveBeenCalledTimes(1);
    await reportIpBindingViolation("m1", "10.0.60.10", CONN, T0 + REPORT_WINDOW_MS);
    expect(audit.logAudit).toHaveBeenCalledTimes(2);
  });

  it("the limit is per machine: 13 machines refused at once → 13 audits/alerts, 1 diagnostic line", async () => {
    for (let i = 0; i < 13; i++) await reportIpBindingViolation(`m${i}`, "10.0.60.10", CONN, T0 + i);
    expect(audit.logAudit).toHaveBeenCalledTimes(13);
    expect(engine.fireIpBindingAlerts).toHaveBeenCalledTimes(13);
    expect(diagLines()).toHaveLength(1);
  });

  it("successful reconnection resolves the alert and re-arms the machine's window", async () => {
    await reportIpBindingViolation("m1", "10.0.60.10", CONN, T0);
    await clearIpBindingViolation("m1");
    expect(engine.resolveIpBindingAlerts).toHaveBeenCalledWith("m1");
    await reportIpBindingViolation("m1", "10.0.60.10", CONN, T0 + 1000);
    expect(audit.logAudit).toHaveBeenCalledTimes(2);
  });

  it("nothing to do inside both windows → no DB read at all (cheap under a 10 s retry loop)", async () => {
    await reportIpBindingViolation("m1", "10.0.60.10", CONN, T0);
    db.machine.findUnique.mockClear();
    await reportIpBindingViolation("m1", "10.0.60.10", CONN, T0 + 10_000);
    expect(db.machine.findUnique).not.toHaveBeenCalled();
  });
});

describe("WS handler wiring (structural)", () => {
  const src = readFileSync(join(__dirname, "../../src/websocket/handler.ts"), "utf8");

  it("the signature is verified BEFORE the IP check (a forged hello cannot raise someone else's alert)", () => {
    const verify = src.indexOf("await verifyAgentMessage(msg)");
    const ipCheck = src.indexOf("await verifyAgentIp(msg.machine_id, ip)");
    expect(verify).toBeGreaterThan(-1);
    expect(ipCheck).toBeGreaterThan(verify);
  });

  it("the refusal reports the violation (with the connection info) and the established session clears it", () => {
    const refusal = src.slice(src.indexOf("if (!ipValid)"), src.indexOf("let helloPayload"));
    expect(refusal).toContain('ws.close(1008, "IP binding violation")');
    expect(refusal).toContain("reportIpBindingViolation(msg.machine_id, ip, conn)");
    const established = src.indexOf("Session established (ECDHE)");
    expect(src.indexOf("clearIpBindingViolation(msg.machine_id)", established)).toBeGreaterThan(established);
  });

  it("server.ts passes the socket peer and the raw X-Forwarded-For to the agent handler", () => {
    const server = readFileSync(join(__dirname, "../../src/websocket/server.ts"), "utf8");
    expect(server).toMatch(/handleAgentConnection\(ws, ip, \{\s*peer: request\.socket\.remoteAddress,\s*forwardedFor: request\.headers\["x-forwarded-for"\],/);
  });
});

describe("builtin alert rule (seeded once)", () => {
  it("absent marker → creates the CRITICAL AGENT_IP_BINDING_VIOLATION rule + the marker, in one transaction", async () => {
    db.setting.findUnique.mockImplementation(async () => null);
    await ensureBuiltinSeed();
    expect(db.alertRule.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        conditionType: "AGENT_IP_BINDING_VIOLATION",
        severity: "CRITICAL",
        machineIds: [],
      }),
    });
    expect(db.setting.create).toHaveBeenCalledWith({ data: { key: BUILTIN_IP_BINDING_RULE_MARKER, value: true } });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it("marker present (rule already seeded, maybe edited/deleted by the operator) → never recreated", async () => {
    db.setting.findUnique.mockImplementation(async () => ({ key: "x", value: true }));
    await ensureBuiltinSeed();
    expect(db.alertRule.create).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});
