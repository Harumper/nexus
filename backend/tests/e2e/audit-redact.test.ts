import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// AUDIT-REDACT — secrets never reach AuditLog: generic masking in logAudit and in
// every direct prisma.auditLog write.

const db = vi.hoisted(() => ({ auditLog: { create: vi.fn(async () => ({})) } }));
vi.mock("../../src/services/database.js", () => ({ prisma: db }));

import { isSensitiveKey, redactSensitive, REDACTED, auditActionParams, sshKeyFingerprint, FS_UPLOAD_INBOX, convertAuditDetails } from "../../src/services/audit-redact.js";
import { parseArgs as parseRedactAuditArgs } from "../../src/cli/redact-audit.js";
import { logAudit } from "../../src/middleware/audit.js";
import { createHash } from "node:crypto";

beforeEach(() => vi.clearAllMocks());

describe("isSensitiveKey", () => {
  it("token / password / secret / key / signature, in any casing or compound", () => {
    for (const k of [
      "token", "Token", "download_token", "enrollmentToken", "accessToken", "refresh-token",
      "password", "newPassword", "smtp_password", "passwd", "passphrase",
      "secret", "hmacSecret", "client_secret", "JWT_SECRET",
      "key", "privateKey", "server_public_key", "apiKey", "apikey", "ssh_key", "keys",
      "signature", "script_sig", "releaseSignature",
      "authorization", "Cookie", "credentials",
    ]) expect(isSensitiveKey(k), k).toBe(true);
  });

  it("ordinary keys are kept (no false positive on keycloak, monkey, keyboard…)", () => {
    for (const k of [
      "keycloakId", "monkey", "keyboard_layout", "request_id", "action_id", "hostname", "username",
      "reason", "machineCount", "failedLoginCount", "lockedUntil", "boundIp", "forwardedFor", "sha256",
    ]) expect(isSensitiveKey(k), k).toBe(false);
  });
});

describe("redactSensitive", () => {
  it("masks recursively in objects and arrays, keeps booleans/null, never mutates the input", () => {
    const input = {
      action_id: "agent.upgrade",
      params: {
        download_url: "https://nexus.example.com/api/agents/download",
        token: "umO4GLOC2l8_BHUKYP1PDbELP5fbOJiaj4vchPxF-bc",
        sha256: "3e59…",
        signature: "untrusted comment: …\nRWSED37…",
        nested: [{ password: "p4ss" }, { headers: { Authorization: "Bearer abc" } }],
        tokenConfigured: true,
        apiKey: null,
      },
    };
    const copy = JSON.parse(JSON.stringify(input));
    const out = redactSensitive(input);
    expect(out).toEqual({
      action_id: "agent.upgrade",
      params: {
        download_url: "https://nexus.example.com/api/agents/download",
        token: REDACTED,
        sha256: "3e59…",
        signature: REDACTED,
        nested: [{ password: REDACTED }, { headers: { Authorization: REDACTED } }],
        tokenConfigured: true,
        apiKey: null,
      },
    });
    expect(input).toEqual(copy);
  });

  it("a sensitive key holding an object/array is masked as a whole", () => {
    expect(redactSensitive({ keys: ["ssh-ed25519 AAAA…"], secret: { a: 1 } })).toEqual({ keys: REDACTED, secret: REDACTED });
  });

  it("survives cycles and absurd depth; primitives pass through", () => {
    const a: Record<string, unknown> = { name: "x" };
    a.self = a;
    expect(redactSensitive(a)).toEqual({ name: "x", self: "[circular]" });
    let deep: Record<string, unknown> = { token: "t" };
    for (let i = 0; i < 20; i++) deep = { child: deep };
    expect(JSON.stringify(redactSensitive(deep))).toContain("[truncated]");
    expect(redactSensitive("plain")).toBe("plain");
    expect(redactSensitive(undefined)).toBeUndefined();
  });
});

describe("logAudit masks before writing", () => {
  it("agent.upgrade ACTION_REQUEST-like details → token and signature masked in the DB write", async () => {
    await logAudit({
      action: "ACTION_REQUEST",
      resource: "machine",
      details: { params: { token: "secret-token", signature: "sig", download_url: "https://x/api/agents/download" } },
    });
    const written = db.auditLog.create.mock.calls[0][0].data.details;
    expect(written).toEqual({ params: { token: REDACTED, signature: REDACTED, download_url: "https://x/api/agents/download" } });
    expect(JSON.stringify(db.auditLog.create.mock.calls)).not.toContain("secret-token");
  });

  it("the dispatcher chain masks agent.upgrade params", () => {
    const params = { download_url: "https://x/api/agents/download", token: "T0k3n", sha256: "abc", signature: "S", target_version: "1.2.3" };
    expect(auditActionParams("agent.upgrade", params)).toEqual({
      download_url: "https://x/api/agents/download", token: REDACTED, sha256: "abc", signature: REDACTED, target_version: "1.2.3",
    });
  });

  it("keeps the existing per-action scrub (logs.configure_shipping)", () => {
    expect(auditActionParams("logs.configure_shipping", { loki_host: "loki.internal", loki_port: 3100, tenant: "t", enabled: true }))
      .toEqual({ loki_host: REDACTED, loki_port: REDACTED, tenant: REDACTED, enabled: true });
  });
});

// Public keys generated for this test with ssh-keygen; expected values are the
// output of `ssh-keygen -lf`.
const ED25519 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIId0KErK3YyK2yuKmRlmPVBwR30rLnCSgdDHqaCsmvpy alice@test";
const ED25519_FP = "SHA256:eytL34yHZ8mXiMLKY58WhiTUj5fPdwlVUY8s5KDHXog";
const RSA = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQDGlwX/Jfbn9Ngik/B7GEKp/jqxVopZLxFPlhCg/Yn9VGTL7vBec++DMQhRBPmTOyFn1hf6WsW5PKLK4lUBKLVr/pIaRccXwLyefakYkj56CEHI+Cen+Oa/XhEuAmSqehn+k2S5FRtOeHBhC6UErCU0aXGQHR8q9MQMTtaAQFavOkURzWJwsteF3LdRD8lNx0OH4oBeq7uxgcOD5ZVkOiKQsMr7Jlc2KMwn/XOW3QQSDK+64sosudGXCGpeP2u7C23NfCQHWa9tFQDLBusqgkqNDusxyPPMDk7KdFi4Oqze2frEAF4m6W/M2CwRSKjquFoUw+aDDVlZWQUZZu8hZaFB bob";
const RSA_FP = "SHA256:EGhKX3Way5QU6LmKxSM3OTRP2WHB52KLYPN/Oh/YLtk";
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

describe("per-action summaries instead of [redacted]", () => {
  it("script.execute: script → { sha256, bytes }, script_sig stays [redacted]", () => {
    const script = "#!/bin/sh\nexport DB_PASSWORD=hunter2\necho é\n";
    const out = auditActionParams("script.execute", { script, script_sig: "untrusted comment: x\nRWS…", timeout: 30 });
    expect(out).toEqual({ script: { sha256: sha(script), bytes: Buffer.byteLength(script, "utf8") }, script_sig: REDACTED, timeout: 30 });
    expect(JSON.stringify(out)).not.toContain("hunter2");
  });

  it("fs.upload: content_base64 → { sha256, bytes, path } of the DECODED file", () => {
    const file = Buffer.from("api_key=sk_live_123\n");
    const out = auditActionParams("fs.upload", { filename: "app.env", content_base64: file.toString("base64") });
    expect(out).toEqual({
      filename: "app.env",
      content_base64: { sha256: sha(file), bytes: file.length, path: `${FS_UPLOAD_INBOX}/app.env` },
    });
    expect(JSON.stringify(out)).not.toContain(file.toString("base64"));
  });

  it("sshkey.add: key → fingerprint (ssh-keygen -lf format), key dropped", () => {
    expect(auditActionParams("sshkey.add", { username: "alice", key: ED25519 })).toEqual({ username: "alice", fingerprint: ED25519_FP });
    expect(auditActionParams("sshkey.add", { username: "bob", key: RSA })).toEqual({ username: "bob", fingerprint: RSA_FP });
  });

  it("sshKeyFingerprint: options prefix and surrounding whitespace ok; garbage → null, and the key stays [redacted]", () => {
    expect(sshKeyFingerprint(`from="10.0.0.0/8",no-pty ${ED25519}`)).toBe(ED25519_FP);
    expect(sshKeyFingerprint(`  ${RSA}\n`)).toBe(RSA_FP);
    expect(sshKeyFingerprint("ssh-ed25519 AAAAB3NzaC1yc2EAAAADAQAB x")).toBeNull(); // blob type ≠ declared type
    expect(sshKeyFingerprint("not a key")).toBeNull();
    expect(auditActionParams("sshkey.add", { username: "x", key: "not a key" })).toEqual({ username: "x", key: REDACTED });
  });

  it("summaries only apply to their own action", () => {
    expect(auditActionParams("fs.read", { path: "/etc/hosts" })).toEqual({ path: "/etc/hosts" });
    expect(auditActionParams("sshkey.remove", { username: "a", fingerprint: ED25519_FP })).toEqual({ username: "a", fingerprint: ED25519_FP });
  });
});

describe("legacy entries → current format (redact-audit migration)", () => {
  const script = "#!/bin/sh\nexport DB_PASSWORD=hunter2\n";
  const file = Buffer.from("api_key=sk_live_123\n");
  const legacy: [string, Record<string, unknown>][] = [
    ["ACTION_REQUEST", { request_id: "r1", action_id: "agent.upgrade", params: { download_url: "https://x/api/agents/download", token: "CLEAR", sha256: "abc", signature: "SIG", target_version: "1.2.3" } }],
    ["ACTION_REQUEST", { request_id: "r2", action_id: "script.execute", params: { script, script_sig: "SIG", timeout: 30 } }],
    ["ACTION_REQUEST", { request_id: "r3", action_id: "fs.upload", params: { filename: "app.env", content_base64: file.toString("base64") } }],
    ["ACTION_REQUEST", { request_id: "r4", action_id: "sshkey.add", params: { username: "alice", key: ED25519 } }],
    ["MACHINE_UPDATE", { name: "web-1", webhook: { url: "https://h", secret: "S3" } }],
  ];

  it("converts every legacy shape exactly like a live write would", () => {
    const out = legacy.map(([a, d]) => convertAuditDetails(a, d));
    expect(out).toEqual([
      { request_id: "r1", action_id: "agent.upgrade", params: { download_url: "https://x/api/agents/download", token: REDACTED, sha256: "abc", signature: REDACTED, target_version: "1.2.3" } },
      { request_id: "r2", action_id: "script.execute", params: { script: { sha256: sha(script), bytes: Buffer.byteLength(script) }, script_sig: REDACTED, timeout: 30 } },
      { request_id: "r3", action_id: "fs.upload", params: { filename: "app.env", content_base64: { sha256: sha(file), bytes: file.length, path: `${FS_UPLOAD_INBOX}/app.env` } } },
      { request_id: "r4", action_id: "sshkey.add", params: { username: "alice", fingerprint: ED25519_FP } },
      { name: "web-1", webhook: { url: "https://h", secret: REDACTED } },
    ]);
    expect(JSON.stringify(out)).not.toMatch(/CLEAR|SIG"|hunter2|AAAAC3Nz|S3"/);
  });

  it("is idempotent: converting a converted row changes nothing", () => {
    for (const [a, d] of legacy) {
      const once = convertAuditDetails(a, d);
      expect(convertAuditDetails(a, once), String(d.action_id ?? a)).toEqual(once);
    }
  });

  it("leaves current-format and secret-free rows untouched; null/array details pass", () => {
    const current = { request_id: "r", action_id: "fs.read", params: { path: "/etc/hosts" } };
    expect(convertAuditDetails("ACTION_REQUEST", current)).toEqual(current);
    expect(convertAuditDetails("LOGIN", { method: "local" })).toEqual({ method: "local" });
    expect(convertAuditDetails("LOGIN", null)).toBeNull();
    expect(convertAuditDetails("LOGIN", [{ token: "t" }])).toEqual([{ token: REDACTED }]);
  });

  it("CLI: dry run by default, --apply opt-in, bounded --batch", () => {
    expect(parseRedactAuditArgs([])).toEqual({ apply: false, batchSize: 500 });
    expect(parseRedactAuditArgs(["--apply", "--batch", "100"])).toEqual({ apply: true, batchSize: 100 });
    expect(parseRedactAuditArgs(["--batch", "0"])).toHaveProperty("error");
    expect(parseRedactAuditArgs(["--force"])).toHaveProperty("error");
  });
});

describe("every direct AuditLog write goes through redactSensitive (structural)", () => {
  function tsFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? tsFiles(p) : p.endsWith(".ts") ? [p] : [];
    });
  }

  it("no prisma.auditLog.create/createMany with a raw `details:`", () => {
    const offenders: string[] = [];
    for (const f of tsFiles(join(__dirname, "../../src"))) {
      const src = readFileSync(f, "utf8");
      for (const m of src.matchAll(/auditLog\.(create|createMany)\(\{/g)) {
        const window = src.slice(m.index!, m.index! + 900);
        const det = window.match(/details:\s*([^\n]*)/);
        if (det && !/redactSensitive\(/.test(det[1])) offenders.push(`${f}: ${det[0]}`);
      }
    }
    // The dispatcher masks its params one level down (params: auditActionParams(...)).
    const dispatcher = readFileSync(join(__dirname, "../../src/services/action-dispatcher.ts"), "utf8");
    expect(dispatcher).toContain("params: auditActionParams(action.action_id, action.params)");
    expect(offenders.filter((o) => !o.includes("action-dispatcher.ts"))).toEqual([]);
  });

  it("logAudit itself masks", () => {
    const src = readFileSync(join(__dirname, "../../src/middleware/audit.ts"), "utf8");
    expect(src).toContain("details: redactSensitive(params.details)");
  });
});
