import { describe, it, expect, afterEach, beforeAll, afterAll, vi } from "vitest";
import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import WebSocket from "ws";

// INSTALL-2b-1 — client IP trust by proxy ADDRESS (replaces TRUSTED_PROXY_HOPS).
// Exercises the real module (services/client-ip.ts), the real Fastify trustProxy
// wiring (same predicate as main()) and the real WebSocket upgrade handler.

const seenAgentIps: string[] = [];
vi.mock("../../src/websocket/handler.js", () => ({
  handleAgentConnection: (ws: { close: () => void }, ip: string) => {
    seenAgentIps.push(ip);
    ws.close();
  },
}));
vi.mock("../../src/services/database.js", () => ({ prisma: { user: { findUnique: vi.fn(async () => null) } } }));

import {
  buildProxyTrust,
  detectDefaultGateway,
  initProxyTrust,
  normalizeIp,
  resolveClientIp,
  trustFromList,
  trustFromNetworks,
  type ProxyTrust,
} from "../../src/services/client-ip.js";
import { setupWebSocketServer } from "../../src/websocket/server.js";

// Docker network shared with nginx in these scenarios.
const NET = { cidrs: ["172.18.0.3/16"], gateway: "172.18.0.1" };
const NGINX = "172.18.0.4";
const GATEWAY = "172.18.0.1";
const PROMETHEUS = "10.0.10.50"; // direct scrape on the published port (DNAT keeps the source)
const TRAEFIK = "10.0.60.10";
const AGENT = "10.0.30.11";

const saved = { TRUSTED_PROXIES: process.env.TRUSTED_PROXIES, TRUSTED_PROXY_HOPS: process.env.TRUSTED_PROXY_HOPS };
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("INSTALL-2b-1 — configuration", () => {
  it("TRUSTED_PROXY_HOPS still set → boot fails with a migration message", () => {
    process.env.TRUSTED_PROXY_HOPS = "1";
    expect(() => buildProxyTrust(() => NET)).toThrow(/TRUSTED_PROXY_HOPS is no longer supported.*TRUSTED_PROXIES/s);
  });

  it("TRUSTED_PROXY_HOPS empty (compose `${VAR:-}`) counts as absent", () => {
    process.env.TRUSTED_PROXY_HOPS = "";
    expect(() => buildProxyTrust(() => NET)).not.toThrow();
  });

  it("invalid TRUSTED_PROXIES entries → boot fails", () => {
    for (const v of ["nginx", "10.0.0.0/33", "10.0.0.1/abc", "1.2.3.4/8/9", "::1/129"]) {
      process.env.TRUSTED_PROXIES = v;
      expect(() => buildProxyTrust(() => NET), v).toThrow(/TRUSTED_PROXIES/);
    }
  });

  it("TRUSTED_PROXIES unset → auto: the container subnet minus its gateway", () => {
    delete process.env.TRUSTED_PROXIES;
    const t = buildProxyTrust(() => NET);
    expect(t.trust(NGINX)).toBe(true);
    expect(t.trust(`::ffff:${NGINX}`)).toBe(true);
    expect(t.trust(GATEWAY)).toBe(false);
    expect(t.trust(PROMETHEUS)).toBe(false);
    expect(t.trust(TRAEFIK)).toBe(false);
    expect(t.description).toMatch(/auto-detected.*excluding gateway 172\.18\.0\.1/);
  });

  it("TRUSTED_PROXIES=none trusts nobody; an explicit list trusts exactly it", () => {
    process.env.TRUSTED_PROXIES = "none";
    expect(buildProxyTrust(() => NET).trust(NGINX)).toBe(false);
    process.env.TRUSTED_PROXIES = "172.18.0.4, 2001:db8::/32";
    const t = buildProxyTrust(() => NET);
    expect(t.trust(NGINX)).toBe(true);
    expect(t.trust("172.18.0.5")).toBe(false);
    expect(t.trust("2001:db8::1")).toBe(true);
  });

  it("auto with no interface → trusts nobody", () => {
    delete process.env.TRUSTED_PROXIES;
    expect(trustFromNetworks({ cidrs: [], gateway: null }).trust(NGINX)).toBe(false);
  });

  it("detectDefaultGateway parses /proc/net/route (little-endian hex)", () => {
    const table =
      "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n" +
      "eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\n" +
      "eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n";
    expect(detectDefaultGateway(table)).toBe("172.18.0.1");
    expect(detectDefaultGateway("Iface\tDestination\n")).toBeNull();
  });

  it("normalizeIp unwraps IPv4-mapped IPv6 only", () => {
    expect(normalizeIp("::ffff:10.0.0.1")).toBe("10.0.0.1");
    expect(normalizeIp("2001:db8::1")).toBe("2001:db8::1");
  });
});

describe("INSTALL-2b-1 — resolution (HTTP request.ip and WS share it)", () => {
  const trust = trustFromNetworks(NET);

  // [label, socket peer, X-Forwarded-For, expected client IP]
  const cases: [string, string, string | undefined, string][] = [
    ["agent via Traefik → nginx (nginx sends the cleaned client IP)", NGINX, AGENT, AGENT],
    ["via nginx, forged entries left of the client are never reached", NGINX, `6.6.6.6, ${AGENT}`, AGENT],
    ["direct scrape on 26031 with a forged XFF → its own IP", PROMETHEUS, "6.6.6.6", PROMETHEUS],
    ["direct via docker-proxy (gateway) with a forged XFF → gateway, XFF ignored", GATEWAY, "6.6.6.6", GATEWAY],
    ["direct without XFF", PROMETHEUS, undefined, PROMETHEUS],
    ["dual-stack peer (::ffff:) via nginx", `::ffff:${NGINX}`, AGENT, AGENT],
  ];

  for (const [label, peer, xff, expected] of cases) {
    it(label, async () => {
      expect(resolveClientIp(peer, xff, trust.trust)).toBe(expected);

      // Fastify's request.ip with the SAME predicate as main() must agree.
      const app = Fastify({ logger: false, trustProxy: (a: string) => trust.trust(a) });
      app.get("/ip", async (req) => ({ ip: req.ip }));
      const res = await app.inject({
        method: "GET",
        url: "/ip",
        remoteAddress: peer,
        headers: xff ? { "x-forwarded-for": xff } : {},
      });
      expect(normalizeIp(res.json().ip)).toBe(expected);
      await app.close();
    });
  }
});

describe("INSTALL-2b-1 — login rate limit can no longer be bypassed by a forged XFF", () => {
  it("direct client rotating X-Forwarded-For → 429 after 10 attempts (recon: 12/12 got through)", async () => {
    const trust = trustFromNetworks(NET);
    const app = Fastify({ logger: false, trustProxy: (a: string) => trust.trust(a) });
    await app.register(rateLimit, { max: 300, timeWindow: "1 minute" });
    app.post("/api/auth/login", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async () => ({}));
    const codes: number[] = [];
    for (let i = 1; i <= 12; i++) {
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        remoteAddress: PROMETHEUS,
        headers: { "x-forwarded-for": `203.0.113.${i}` },
      });
      codes.push(res.statusCode);
    }
    expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true);
    expect(codes.slice(10)).toEqual([429, 429]);
    await app.close();
  });

  it("clients behind nginx keep separate buckets (real IPs, not one shared proxy IP)", async () => {
    const trust = trustFromNetworks(NET);
    const app = Fastify({ logger: false, trustProxy: (a: string) => trust.trust(a) });
    await app.register(rateLimit, { max: 300, timeWindow: "1 minute" });
    app.post("/api/auth/login", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async () => ({}));
    for (let i = 1; i <= 12; i++) {
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        remoteAddress: NGINX,
        headers: { "x-forwarded-for": `198.51.100.${i}` },
      });
      expect(res.statusCode).toBe(200);
    }
    await app.close();
  });
});

describe("INSTALL-2b-1 — WebSocket /ws/agent sees the same IP", () => {
  let app: ReturnType<typeof Fastify>;
  let port: number;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    setupWebSocketServer(app);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const a = app.server.address();
    port = typeof a === "object" && a ? a.port : 0;
  });
  afterAll(async () => {
    await app.close();
  });

  async function agentIp(trust: ProxyTrust, xff?: string): Promise<string> {
    initProxyTrust(trust);
    seenAgentIps.length = 0;
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/agent`, { headers: xff ? { "X-Forwarded-For": xff } : {} });
      ws.on("close", () => resolve());
      ws.on("error", () => resolve());
    });
    return seenAgentIps[0];
  }

  it("peer NOT trusted (direct connection): forged XFF ignored → socket IP", async () => {
    expect(await agentIp({ trust: () => false, description: "" }, "6.6.6.6")).toBe("127.0.0.1");
  });

  it("peer trusted (nginx): XFF client IP is used", async () => {
    expect(await agentIp(trustFromList(["127.0.0.1"], ""), AGENT)).toBe(AGENT);
  });

  it("peer trusted (nginx): forged leftmost entry is not reached", async () => {
    expect(await agentIp(trustFromList(["127.0.0.1"], ""), `6.6.6.6, ${AGENT}`)).toBe(AGENT);
  });
});
