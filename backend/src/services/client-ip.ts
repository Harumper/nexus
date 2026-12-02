// INSTALL-2b-1 — which peers may vouch for the client IP (X-Forwarded-For).
//
// Replaces TRUSTED_PROXY_HOPS (a hop COUNT): with a count, a direct connection to
// the published port 26031 was treated like one coming from the proxy, so a client
// could forge X-Forwarded-For and pick its own request.ip (per-IP rate limits,
// audit IPs, agent boundIp). Trust is now a set of ADDRESSES:
//
//   TRUSTED_PROXIES unset/empty → AUTO: the subnet(s) of the container's own
//       Docker network(s) — i.e. the frontend nginx sharing the `nexus` network —
//       EXCLUDING the network gateway (the host side of the bridge: a connection
//       relayed by docker-proxy from the published port arrives from it).
//   TRUSTED_PROXIES=none → trust nobody (backend exposed directly, no proxy).
//   TRUSTED_PROXIES=<ip|cidr>[,<ip|cidr>...] → exactly that list.
//
// The SAME predicate feeds Fastify (trustProxy → request.ip for every HTTP route
// and @fastify/rate-limit) and the raw WebSocket upgrade (resolveClientIp), so the
// HTTP and WS views of a client can never diverge again.

import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { readFileSync } from "node:fs";
import { optionalEnv } from "./boot-secrets.js";

export type TrustFn = (address: string) => boolean;

export interface ProxyTrust {
  trust: TrustFn;
  description: string;
}

// "::ffff:172.18.0.3" (IPv4-mapped, dual-stack listener) → "172.18.0.3".
export function normalizeIp(address: string): string {
  const a = address.trim();
  const m = a.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  return m ? m[1] : a;
}

function addEntry(list: BlockList, entry: string): void {
  const [ip, prefix, ...rest] = entry.split("/");
  const family = isIP(ip);
  if (family === 0 || rest.length > 0) {
    throw new Error(`TRUSTED_PROXIES: invalid entry ${JSON.stringify(entry)} (expected an IP or a CIDR).`);
  }
  const type = family === 4 ? "ipv4" : "ipv6";
  if (prefix === undefined) {
    list.addAddress(ip, type);
    return;
  }
  const bits = Number(prefix);
  const max = family === 4 ? 32 : 128;
  if (!/^\d+$/.test(prefix) || bits > max) {
    throw new Error(`TRUSTED_PROXIES: invalid prefix in ${JSON.stringify(entry)} (0-${max}).`);
  }
  list.addSubnet(ip, bits, type);
}

function inList(list: BlockList, address: string): boolean {
  const ip = normalizeIp(address);
  const family = isIP(ip);
  if (family === 0) return false;
  return list.check(ip, family === 4 ? "ipv4" : "ipv6");
}

export function trustFromList(entries: string[], description: string): ProxyTrust {
  const list = new BlockList();
  for (const e of entries) addEntry(list, e);
  return { trust: (a) => inList(list, a), description };
}

export interface DetectedNetwork {
  cidrs: string[];
  gateway: string | null;
}

// Default IPv4 gateway of the container (= the Docker bridge, host side), from
// /proc/net/route (no `ip` binary in the image). null if not found.
export function detectDefaultGateway(routeTable?: string): string | null {
  let table = routeTable;
  if (table === undefined) {
    try {
      table = readFileSync("/proc/net/route", "utf8");
    } catch {
      return null;
    }
  }
  for (const line of table.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 3 || f[1] !== "00000000") continue;
    const hex = f[2];
    if (!/^[0-9A-Fa-f]{8}$/.test(hex)) continue;
    // Little-endian hex: "010012AC" → 172.18.0.1
    const b = [6, 4, 2, 0].map((i) => parseInt(hex.slice(i, i + 2), 16));
    return b.join(".");
  }
  return null;
}

export function detectContainerNetworks(): DetectedNetwork {
  const cidrs: string[] = [];
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal && a.cidr) cidrs.push(a.cidr);
    }
  }
  return { cidrs, gateway: detectDefaultGateway() };
}

// AUTO mode: own subnets minus the gateway.
export function trustFromNetworks(net: DetectedNetwork): ProxyTrust {
  if (net.cidrs.length === 0) {
    return { trust: () => false, description: "none (auto: no non-loopback IPv4 interface found)" };
  }
  const base = trustFromList(net.cidrs, "");
  const gw = net.gateway;
  return {
    trust: (a) => base.trust(a) && normalizeIp(a) !== gw,
    description: `${net.cidrs.join(", ")} (auto-detected container network${gw ? `, excluding gateway ${gw}` : ""})`,
  };
}

export function buildProxyTrust(detect: () => DetectedNetwork = detectContainerNetworks): ProxyTrust {
  if (optionalEnv("TRUSTED_PROXY_HOPS") !== undefined) {
    throw new Error(
      "TRUSTED_PROXY_HOPS is no longer supported (a hop count trusted direct connections too). " +
        "Remove it; the backend now trusts only its Docker network (the frontend nginx). " +
        "Use TRUSTED_PROXIES=<ip|cidr,...> to override, or TRUSTED_PROXIES=none.",
    );
  }
  const raw = optionalEnv("TRUSTED_PROXIES");
  if (raw === undefined) return trustFromNetworks(detect());
  const entries = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (entries.length === 1 && entries[0].toLowerCase() === "none") {
    return { trust: () => false, description: "none (TRUSTED_PROXIES=none)" };
  }
  return trustFromList(entries, `${entries.join(", ")} (TRUSTED_PROXIES)`);
}

// Same algorithm as proxy-addr (what Fastify uses for request.ip): start from the
// socket peer and move LEFT through X-Forwarded-For only while the current hop is
// trusted. The first untrusted address is the client. A forged leftmost value is
// never reached unless every hop to its right is a trusted proxy.
export function resolveClientIp(
  socketAddress: string | undefined,
  xForwardedFor: string | string[] | undefined,
  trust: TrustFn,
): string {
  let addr = socketAddress ? normalizeIp(socketAddress) : "unknown";
  const raw = Array.isArray(xForwardedFor) ? xForwardedFor.join(",") : xForwardedFor;
  if (!raw) return addr;
  const chain = raw.split(",").map((s) => s.trim()).filter(Boolean).reverse();
  for (const hop of chain) {
    if (!trust(addr)) break;
    addr = normalizeIp(hop);
  }
  return addr;
}

// Process-wide trust, initialised once in main() before Fastify is created.
let current: ProxyTrust | null = null;

export function initProxyTrust(trust: ProxyTrust = buildProxyTrust()): ProxyTrust {
  current = trust;
  return trust;
}

export function getProxyTrust(): ProxyTrust {
  if (!current) current = buildProxyTrust();
  return current;
}
