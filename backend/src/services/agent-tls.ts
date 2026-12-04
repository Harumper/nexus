// INSTALL-4d — can agents verify the TLS certificate of AGENT_BACKEND_URL, and
// with what?
//
// The frontend's self-signed setup is a local CA (certs/public/nexus-ca.crt,
// mounted read-only here — never its private key) that issues the server
// certificate. Agents use their system roots unless they are given a CA to PIN
// (install-agent.sh --ca-file → NEXUS_CA_FILE: replaces the system roots). The
// command therefore carries the local CA ONLY when this server SEES, by a TLS
// handshake to AGENT_BACKEND_URL, a certificate issued by it and valid for that
// host. Behind a reverse proxy with a public certificate (production), the
// handshake shows a public certificate → nothing pinned. Probe failed → nothing
// pinned, and the UI says why.

import { X509Certificate, createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { resolve } from "node:path";
import tls from "node:tls";

export type AgentTlsMode = "pinned" | "public" | "untrusted" | "unreachable" | "plain";

export interface AgentTls {
  mode: AgentTlsMode;
  // pinned: the CA PEM the command carries
  caPem?: string;
  // untrusted / unreachable: why (one line, for the UI)
  detail?: string;
}

export function agentCaPath(): string | null {
  const configured = (process.env.NEXUS_AGENT_CA_FILE || "").trim();
  const candidates = [configured || "/app/agent-ca/nexus-ca.crt", resolve(process.cwd(), "../certs/public/nexus-ca.crt")];
  return candidates.find((p) => existsSync(p)) ?? null;
}

// The local CA, if present and really a CA certificate (one PEM block).
export function readAgentCa(path: string | null = agentCaPath()): string | null {
  if (!path) return null;
  try {
    const pem = readFileSync(path, "utf8").trim();
    if ((pem.match(/-----BEGIN CERTIFICATE-----/g) || []).length !== 1 || /PRIVATE KEY/.test(pem)) return null;
    const cert = new X509Certificate(pem);
    return cert.ca ? `${pem}\n` : null;
  } catch {
    return null;
  }
}

type Handshake = { ok: true } | { ok: false; code: string; message: string };

function handshake(host: string, port: number, ca: string | undefined, timeoutMs: number): Promise<Handshake> {
  return new Promise((done) => {
    const sock = tls.connect({
      host,
      port,
      servername: isIP(host) ? undefined : host,
      ca, // set = ONLY this CA (like the agent's pinned roots); unset = Node's roots
      rejectUnauthorized: true,
      timeout: timeoutMs,
    });
    const finish = (r: Handshake) => {
      sock.removeAllListeners();
      sock.on("error", () => {});
      sock.destroy();
      done(r);
    };
    sock.once("secureConnect", () => finish({ ok: true }));
    sock.once("timeout", () => finish({ ok: false, code: "ETIMEDOUT", message: `no TLS answer within ${timeoutMs} ms` }));
    sock.once("error", (e: NodeJS.ErrnoException) => finish({ ok: false, code: e.code || "ERROR", message: e.message }));
  });
}

// Network errors (vs certificate verdicts)
const UNREACHABLE = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET"]);

const cache = new Map<string, { at: number; value: AgentTls }>();
const CACHE_MS = 60_000;

export async function probeAgentTls(
  backendUrl: string,
  caPem: string | null = readAgentCa(),
  timeoutMs = 5000,
): Promise<AgentTls> {
  const u = new URL(backendUrl);
  if (u.protocol !== "https:") return { mode: "plain" };
  const key = `${backendUrl}|${caPem ? createHash("sha256").update(caPem).digest("hex") : "-"}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  const host = u.hostname.replace(/^\[(.*)\]$/, "$1");
  const port = u.port ? Number(u.port) : 443;
  let value: AgentTls;
  const viaCa = caPem ? await handshake(host, port, caPem, timeoutMs) : null;
  if (viaCa?.ok) {
    value = { mode: "pinned", caPem: caPem! };
  } else if (viaCa && !viaCa.ok && UNREACHABLE.has(viaCa.code)) {
    value = { mode: "unreachable", detail: `${host}:${port}: ${viaCa.message}` };
  } else {
    const viaRoots = await handshake(host, port, undefined, timeoutMs);
    if (viaRoots.ok) value = { mode: "public" };
    else if (UNREACHABLE.has(viaRoots.code)) value = { mode: "unreachable", detail: `${host}:${port}: ${viaRoots.message}` };
    else value = { mode: "untrusted", detail: `${host}:${port}: ${viaRoots.code} — ${viaRoots.message}` };
  }
  cache.set(key, { at: Date.now(), value });
  return value;
}

export function clearAgentTlsCache(): void {
  cache.clear();
}
