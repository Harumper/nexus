// AUDIT-REDACT — generic masking of secrets before anything reaches AuditLog.
//
// The audit trail is long-lived, readable by every ADMIN in the UI and part of
// every DB backup: it must never hold a credential. Until now only per-action
// keys were scrubbed (privileged-actions.ts AUDIT_REDACT_KEYS), and the one-time
// download token of agent.upgrade was stored in clear.
//
// Rule: any object KEY whose words include token / password / secret / key /
// signature (and close variants, see below) has its VALUE replaced by
// "[redacted]", recursively through nested objects and arrays (params, details…).
// Booleans and null are kept (e.g. `tokenConfigured: true` says nothing secret).
// Applied by logAudit() AND by every direct prisma.auditLog.create/createMany
// (a test enforces it). ACTION_REQUEST params additionally get per-action
// summaries (auditActionParams, at the end of this file).

import { createHash } from "node:crypto";
import { redactAuditParams } from "./privileged-actions.js";

export const REDACTED = "[redacted]";

// Whole words (camelCase / snake_case / kebab-case are split into words).
const SENSITIVE_WORDS = new Set([
  "token", "tokens", "password", "passwords", "passwd", "pwd", "passphrase",
  "secret", "secrets", "key", "keys", "signature", "signatures", "sig",
  "authorization", "cookie", "cookies", "credential", "credentials",
  "apikey", "privkey", "pubkey",
]);
// Also caught inside a single lower-case word ("hmacsecret", "enrollmenttoken").
const SENSITIVE_FRAGMENTS = [
  "token", "password", "passwd", "passphrase", "secret", "signature",
  "apikey", "privatekey", "publickey", "privkey", "pubkey",
];

const MAX_DEPTH = 12;

export function isSensitiveKey(key: string): boolean {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.some((w) => SENSITIVE_WORDS.has(w))) return true;
  const flat = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SENSITIVE_FRAGMENTS.some((f) => flat.includes(f));
}

function maskValue(v: unknown): unknown {
  if (v === null || v === undefined || typeof v === "boolean") return v;
  return REDACTED;
}

// Returns a redacted deep copy (never mutates the input).
export function redactSensitive<T>(value: T): T {
  const seen = new WeakSet<object>();
  const walk = (v: unknown, depth: number): unknown => {
    if (v === null || typeof v !== "object") return v;
    if (seen.has(v as object)) return "[circular]";
    if (depth >= MAX_DEPTH) return "[truncated]";
    seen.add(v as object);
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    if (v instanceof Date) return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      out[k] = isSensitiveKey(k) ? maskValue(x) : walk(x, depth + 1);
    }
    return out;
  };
  return walk(value, 0) as T;
}

// ─── Per-action summaries (bulky or sensitive payloads) ──────────────────────
// Some action params are neither a credential nor safe to keep: a pushed file
// or a remote script may itself hold secrets, and both are large. Instead of a
// bare "[redacted]" the audit keeps what an investigator needs to match the
// payload against a copy (sha256 + size); for an SSH public key, its
// fingerprint in `ssh-keygen -lf` format — the same value sshkey.list returns
// and sshkey.remove takes, so an addition can be traced to its removal.
//   script.execute : script         → { sha256, bytes }   (script_sig stays [redacted])
//   fs.upload      : content_base64 → { sha256, bytes, path }  (decoded content)
//   sshkey.add     : key            → fingerprint "SHA256:…"  (key dropped)
// Applied AFTER the generic masking, from the original params.


// Agent-side inbox of fs.upload (agent/internal/actions/files.go fsInboxDir).
// The agent adds a -N suffix on name collision: `path` is the requested target.
export const FS_UPLOAD_INBOX = "/var/lib/nexus-agent/inbox";

function digest(buf: Buffer): { sha256: string; bytes: number } {
  return { sha256: createHash("sha256").update(buf).digest("hex"), bytes: buf.length };
}

// OpenSSH fingerprint of a public key line ("[options] type base64 [comment]"):
// "SHA256:" + unpadded base64 of sha256(key blob). null if not a valid key.
export function sshKeyFingerprint(line: string): string | null {
  for (const m of line.matchAll(/(?:^|\s)((?:ssh|ecdsa|sk)-[A-Za-z0-9@.-]+)\s+([A-Za-z0-9+/]+={0,2})(?=\s|$)/g)) {
    const blob = Buffer.from(m[2], "base64");
    // The blob starts with the key type as an SSH string (uint32 length + bytes).
    if (blob.length < 4) continue;
    const n = blob.readUInt32BE(0);
    if (n !== m[1].length || blob.subarray(4, 4 + n).toString("latin1") !== m[1]) continue;
    return "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
  }
  return null;
}

function summarizeActionParams(actionId: string, p: Record<string, unknown>): Record<string, unknown> {
  switch (actionId) {
    case "script.execute":
      return typeof p.script === "string" ? { script: digest(Buffer.from(p.script, "utf8")) } : {};
    case "fs.upload":
      return typeof p.content_base64 === "string"
        ? {
            content_base64: {
              ...digest(Buffer.from(p.content_base64, "base64")),
              ...(typeof p.filename === "string" ? { path: `${FS_UPLOAD_INBOX}/${p.filename}` } : {}),
            },
          }
        : {};
    case "sshkey.add": {
      const fp = typeof p.key === "string" ? sshKeyFingerprint(p.key) : null;
      return fp ? { fingerprint: fp } : {};
    }
    default:
      return {};
  }
}

// The params of an ACTION_REQUEST as persisted in AuditLog: per-action scrub
// (AUDIT_REDACT_KEYS), generic masking, then the per-action summaries above.
export function auditActionParams(actionId: string, params?: Record<string, unknown>): Record<string, unknown> {
  const src = params ?? {};
  const out = redactSensitive(redactAuditParams(actionId, src));
  const summary = summarizeActionParams(actionId, src);
  if ("fingerprint" in summary) delete out.key;
  return { ...out, ...summary };
}

// ─── Legacy entries (written before AUDIT-REDACT) ────────────────────────────
// The format a row would have if it were written today: ACTION_REQUEST params go
// through auditActionParams, everything else through redactSensitive. Idempotent:
// converting an already-converted row returns an equal object (secrets are
// already "[redacted]", summaries are objects, an SSH key is already a
// fingerprint), so the migration CLI only rewrites rows that actually change.
export function convertAuditDetails(action: string, details: unknown): unknown {
  if (details === null || typeof details !== "object" || Array.isArray(details)) return redactSensitive(details);
  const d = details as Record<string, unknown>;
  if (action === "ACTION_REQUEST" && typeof d.action_id === "string" && d.params && typeof d.params === "object" && !Array.isArray(d.params)) {
    const { params, ...rest } = d;
    const out = redactSensitive(rest);
    out.params = auditActionParams(d.action_id, params as Record<string, unknown>);
    return out;
  }
  return redactSensitive(d);
}
