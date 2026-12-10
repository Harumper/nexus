import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateInstallSteps } from "../../src/services/agent-bootstrap.js";
import { clearAgentTlsCache, probeAgentTls, readAgentCa } from "../../src/services/agent-tls.js";

// CI: this file runs real processes / bcrypt / real timers, several seconds on a
// loaded runner — an explicit generous timeout (the default 5 s is a hang guard,
// not a performance budget).
vi.setConfig({ testTimeout: 30_000 });

// INSTALL-4d — a self-signed Nexus that agents can verify: the frontend issues
// its certificate from a local CA (subjectAltName = the URL hosts); the backend
// carries that CA in the install command (--cacert, --ca-file) only when a TLS
// handshake to AGENT_BACKEND_URL shows a certificate it issued; the agent pins
// it (replaces the system roots). And the port-80 redirect keeps the public
// https port.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "nexus-4d-")); clearAgentTlsCache(); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

// ---- the REAL frontend entrypoint, nginx stubbed, every path in a temp dir ----
function runEntrypoint(env: Record<string, string>, certDir: string) {
  const work = join(dir, "nginx");
  mkdirSync(join(work, "templates"), { recursive: true });
  mkdirSync(join(work, "conf.d"), { recursive: true });
  for (const f of ["nginx-https.conf", "nginx-http.conf"]) writeFileSync(join(work, "templates", f), read(`frontend/${f}`));
  const script = read("frontend/docker-entrypoint.sh")
    .replace('CERT_DIR="/etc/nginx/certs"', `CERT_DIR=${JSON.stringify(certDir)}`)
    .replace('REALIP_CONF="/etc/nginx/nexus-realip.conf"', `REALIP_CONF=${JSON.stringify(join(work, "realip.conf"))}`)
    .replaceAll("/etc/nginx/templates/", `${work}/templates/`)
    .replaceAll("/etc/nginx/conf.d/", `${work}/conf.d/`)
    .replace('exec nginx -g "daemon off;"', "echo NGINX_STARTED");
  const r = spawnSync("sh", ["-c", script], { encoding: "utf8", env: { PATH: process.env.PATH, TLS_ENABLED: "true", ...env } });
  const conf = existsSync(join(work, "conf.d", "default.conf")) ? readFileSync(join(work, "conf.d", "default.conf"), "utf8") : "";
  return { code: r.status, out: r.stdout + r.stderr, conf };
}
const x509 = (p: string) => new X509Certificate(readFileSync(p));
const redirect = (conf: string) => conf.match(/return 301 (\S+);/)![1];

describe("frontend: local CA + server certificate with subjectAltName", () => {
  it("first start: a CA (public/nexus-ca.crt) issues nexus.crt for the URL hosts; the CA key stays out of public/", () => {
    const certs = join(dir, "certs");
    const r = runEntrypoint({ FRONTEND_URL: "https://nexus.lan:26033", AGENT_BACKEND_URL: "https://10.0.0.5:26033" }, certs);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("NGINX_STARTED");
    const ca = x509(join(certs, "public", "nexus-ca.crt"));
    const leaf = x509(join(certs, "nexus.crt"));
    expect(ca.ca).toBe(true);
    expect(leaf.ca).toBe(false);
    expect(leaf.checkIssued(ca)).toBe(true);
    expect(leaf.verify(ca.publicKey)).toBe(true);
    for (const san of ["DNS:nexus.lan", "IP Address:10.0.0.5", "DNS:localhost", "IP Address:127.0.0.1"]) expect(leaf.subjectAltName).toContain(san);
    expect(existsSync(join(certs, "nexus-ca.key"))).toBe(true);
    expect(execFileSync("ls", [join(certs, "public")], { encoding: "utf8" }).trim()).toBe("nexus-ca.crt");
  });

  it("restart: same certificate; hosts changed → re-issued by the SAME CA (agents keep their pin)", () => {
    const certs = join(dir, "certs");
    runEntrypoint({ FRONTEND_URL: "https://nexus.lan" }, certs);
    const ca1 = readFileSync(join(certs, "public", "nexus-ca.crt"), "utf8");
    const leaf1 = x509(join(certs, "nexus.crt")).serialNumber;
    runEntrypoint({ FRONTEND_URL: "https://nexus.lan" }, certs);
    expect(x509(join(certs, "nexus.crt")).serialNumber).toBe(leaf1);
    const r = runEntrypoint({ FRONTEND_URL: "https://nexus.lan", AGENT_BACKEND_URL: "https://agents.lan" }, certs);
    expect(r.out).toContain("Server certificate re-issued by the local CA");
    const leaf2 = x509(join(certs, "nexus.crt"));
    expect(leaf2.serialNumber).not.toBe(leaf1);
    expect(leaf2.subjectAltName).toContain("DNS:agents.lan");
    expect(readFileSync(join(certs, "public", "nexus-ca.crt"), "utf8")).toBe(ca1);
    expect(leaf2.checkIssued(x509(join(certs, "public", "nexus-ca.crt")))).toBe(true);
  });

  it("a certificate it did not issue (yours, or the CN-only one of earlier versions) is never touched and never pinned", () => {
    const certs = join(dir, "certs");
    mkdirSync(join(certs, "public"), { recursive: true });
    execFileSync("openssl", ["req", "-x509", "-nodes", "-days", "1", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-keyout", join(certs, "nexus.key"), "-out", join(certs, "nexus.crt"), "-subj", "/CN=nexus/O=Nexus Self-Signed"], { stdio: "ignore" });
    writeFileSync(join(certs, "public", "nexus-ca.crt"), "stale CA from an earlier setup");
    const before = readFileSync(join(certs, "nexus.crt"), "utf8");
    const r = runEntrypoint({ FRONTEND_URL: "https://nexus.lan" }, certs);
    expect(r.code).toBe(0);
    expect(readFileSync(join(certs, "nexus.crt"), "utf8")).toBe(before);
    expect(existsSync(join(certs, "public", "nexus-ca.crt"))).toBe(false); // the backend pins nothing
    expect(r.out).toContain("CN-only self-signed certificate of an earlier version");
  });
});

describe("frontend: the port-80 redirect keeps the PUBLIC https port", () => {
  it.each([
    [{ FRONTEND_URL: "https://localhost:26033" }, "https://$host:26033$request_uri"],
    [{ FRONTEND_URL: "https://nexus.example.com" }, "https://$host$request_uri"], // behind a proxy on 443: unchanged
    [{ FRONTEND_URL: "https://nexus.example.com:443" }, "https://$host$request_uri"],
    [{ FRONTEND_URL: "https://a.lan:8443,https://b.lan" }, "https://$host:8443$request_uri"],
    [{ FRONTEND_URL: "", FRONTEND_TLS_PORT: "26033" }, "https://$host:26033$request_uri"],
    [{ FRONTEND_URL: "http://localhost:26032", FRONTEND_TLS_PORT: "26033" }, "https://$host:26033$request_uri"],
  ])("%j → %s", (env, want) => {
    const r = runEntrypoint(env as Record<string, string>, join(dir, "certs"));
    expect(r.code, r.out).toBe(0);
    expect(redirect(r.conf)).toBe(want);
    // nginx runtime variables are not substituted away
    expect(r.conf).toContain("proxy_set_header Host $host;");
  });
});

// ---- real TLS servers on 127.0.0.1 for the backend's probe ----
function issue(certs: string) {
  runEntrypoint({ FRONTEND_URL: "https://127.0.0.1" }, certs); // SAN: localhost, 127.0.0.1
  return {
    ca: readFileSync(join(certs, "public", "nexus-ca.crt"), "utf8"),
    cert: readFileSync(join(certs, "nexus.crt")),
    key: readFileSync(join(certs, "nexus.key")),
  };
}
async function serve(cert: Buffer, key: Buffer): Promise<{ srv: Server; port: number }> {
  const srv = createServer({ cert, key }, (_q, s) => s.end("ok"));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { srv, port: (srv.address() as { port: number }).port };
}

describe("backend: the CA is carried only when AGENT_BACKEND_URL serves a certificate it issued", () => {
  it("issued by the local CA and valid for the host → pinned; another CA's certificate → untrusted; closed port → unreachable; http → plain", async () => {
    const mine = issue(join(dir, "a"));
    const other = issue(join(dir, "b"));
    const a = await serve(mine.cert, mine.key);
    const b = await serve(other.cert, other.key);
    try {
      expect(await probeAgentTls(`https://127.0.0.1:${a.port}`, mine.ca)).toEqual({ mode: "pinned", caPem: mine.ca });
      const u = await probeAgentTls(`https://127.0.0.1:${b.port}`, mine.ca);
      expect(u.mode).toBe("untrusted");
      // our CA, but the URL host is not in the certificate → not pinned either
      const host = await probeAgentTls(`https://127.0.0.2:${a.port}`, mine.ca, 1500);
      expect(["untrusted", "unreachable"]).toContain(host.mode);
      if (host.mode === "untrusted") expect(host.detail).toMatch(/ALTNAME|IP|not in the cert/i);
      // no local CA on this server → never pinned
      expect((await probeAgentTls(`https://127.0.0.1:${a.port}`, null)).mode).toBe("untrusted");
    } finally {
      a.srv.close(); b.srv.close();
    }
    const closed = createNetServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const port = (closed.address() as { port: number }).port;
    closed.close();
    expect((await probeAgentTls(`https://127.0.0.1:${port}`, mine.ca)).mode).toBe("unreachable");
    expect(await probeAgentTls("http://localhost:26031", mine.ca)).toEqual({ mode: "plain" });
  });

  it("readAgentCa: a CA certificate only (not a server certificate, not two, never a key)", () => {
    const certs = join(dir, "c");
    const { ca } = issue(certs);
    const p = (name: string, content: string) => { writeFileSync(join(dir, name), content); return join(dir, name); };
    expect(readAgentCa(join(certs, "public", "nexus-ca.crt"))).toBe(ca.trim() + "\n");
    expect(readAgentCa(join(certs, "nexus.crt"))).toBeNull(); // leaf, CA:FALSE
    expect(readAgentCa(p("two", ca + ca))).toBeNull();
    expect(readAgentCa(p("withkey", ca + readFileSync(join(certs, "nexus.key"), "utf8")))).toBeNull();
    expect(readAgentCa(p("garbage", "nope"))).toBeNull();
    expect(readAgentCa(join(dir, "absent"))).toBeNull();
    expect(readAgentCa(null)).toBeNull();
  });
});

describe("generated command with a pinned CA", () => {
  const base = {
    machineId: "m", machineName: "n", enrollmentToken: "e", backendPublicKey: "P",
    binaryToken: "B", scriptToken: "S", backendUrl: "https://nexus.lan:26033",
    installScript: { sha256: "0".repeat(64), version: "1.2.3", releaseUrl: "https://github.com/Harumper/nexus/releases/download/v1.2.3/install-agent.sh", readmeUrl: "https://github.com/Harumper/nexus/blob/v1.2.3/README.md" },
  };
  const CA = "-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----";

  it("CA written first in step 1; --cacert on every curl to this server, not on GitHub's; --ca-file in step 3", () => {
    const [s1, s2, s3] = generateInstallSteps({ ...base, caPem: CA }).map((s) => s.command);
    expect(s1.startsWith(`sudo rm -f /tmp/nexus-ca.crt\nsudo tee /tmp/nexus-ca.crt > /dev/null <<'NEXUS_CA_EOF'\n${CA}\nNEXUS_CA_EOF\n`)).toBe(true);
    expect(s1).toContain('curl -fSL --cacert /tmp/nexus-ca.crt "https://nexus.lan:26033/api/agents/download/signature?');
    expect(s1).toContain('curl -fSL --cacert /tmp/nexus-ca.crt "https://nexus.lan:26033/api/agents/download?');
    expect(s2).toContain('curl -fSL --cacert /tmp/nexus-ca.crt "https://nexus.lan:26033/api/agents/install-script?token=S"');
    expect(s2).toContain('curl -fsSL --max-time 60 "https://github.com/'); // public CA: system roots
    expect(s3).toContain("--binary /tmp/nexus-agent \\\n  --ca-file /tmp/nexus-ca.crt");
  });

  it("the heredoc writes the CA byte for byte (run for real)", () => {
    const s1 = generateInstallSteps({ ...base, caPem: CA })[0].command;
    const target = join(dir, "ca.crt");
    const head = s1.slice(0, s1.indexOf("NEXUS_CA_EOF\n", s1.indexOf("<<'NEXUS_CA_EOF'") + 16) + 13).replaceAll("/tmp/nexus-ca.crt", target);
    execFileSync("bash", ["-c", `sudo() { "$@"; }\n${head}`]);
    expect(readFileSync(target, "utf8")).toBe(CA + "\n");
  });

  it("no CA → no trace of it (system roots)", () => {
    const cmd = generateInstallSteps({ ...base, caPem: null }).map((s) => s.command).join("\n");
    expect(cmd).not.toMatch(/nexus-ca|--cacert|--ca-file/);
  });
});

describe("install-agent.sh --ca-file", () => {
  const install = read("scripts/install-agent.sh");
  const at = (x: string) => { const i = install.indexOf(x); expect(i, x).toBeGreaterThan(-1); return i; };
  const start = at('if [ -n "$CA_FILE_SRC" ]; then\n    CA_PEM=');
  const check = install.slice(start, install.indexOf("\nfi\n", start) + 4);
  const defs = install.slice(at('AGENT_USER="nexus-agent"'), at("# ===================== Checks"));

  it("checked before any change on the host; ca.crt + NEXUS_CA_FILE written; kept on a refresh", () => {
    expect(start).toBeLessThan(at("# ===================== 0. Stop the agent if it is already running"));
    expect(install).toContain('printf \'NEXUS_CA_FILE=%s\\n\' "$CA_FILE_DST" >> "$CONFIG_DIR/agent.env"');
    expect(install).toContain('if [ -f "$CA_FILE_DST" ]; then'); // existing one referenced on a refresh
    expect(install).toContain('--ca-file)');
  });

  it("a PEM certificate passes; a key, a cert + key, garbage are refused (run for real)", () => {
    const certs = join(dir, "x");
    const { ca } = issue(certs);
    const key = readFileSync(join(certs, "nexus.key"), "utf8");
    const run = (content: string) => {
      const f = join(dir, "in.pem");
      writeFileSync(f, content);
      const r = spawnSync("bash", ["-c", `set -euo pipefail\n${defs}\nCA_FILE_SRC=${JSON.stringify(f)}\n${check}\necho PASSED`], { encoding: "utf8" });
      return { code: r.status, out: r.stdout, err: r.stderr };
    };
    expect(run(ca)).toMatchObject({ code: 0, out: "PASSED\n" });
    for (const [name, content] of [["key", key], ["cert + key", ca + key], ["garbage", "hello"], ["truncated", "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n"]]) {
      const r = run(content);
      expect(r.code, name).toBe(1);
      expect(r.err, name).toContain("is not a PEM certificate — nothing was installed.");
    }
  });
});

describe("wiring", () => {
  it("compose: the backend gets certs/public read-only — never the CA private key; the frontend gets the URLs", () => {
    const compose = read("docker-compose.yml");
    const backend = compose.slice(compose.indexOf("\n  backend:"), compose.indexOf("\n  frontend:"));
    const frontend = compose.slice(compose.indexOf("\n  frontend:"));
    expect(backend).toContain("- ${TLS_CERT_DIR:-./certs}/public:/app/agent-ca:ro");
    expect(backend).toContain("NEXUS_AGENT_CA_FILE: /app/agent-ca/nexus-ca.crt");
    expect(backend).not.toMatch(/\$\{TLS_CERT_DIR:-\.\/certs\}:/);
    for (const v of ["FRONTEND_URL: ${FRONTEND_URL:-}", "AGENT_BACKEND_URL: ${AGENT_BACKEND_URL:-}", "FRONTEND_TLS_PORT: ${FRONTEND_TLS_PORT:-26033}"]) expect(frontend).toContain(v);
  });

  it("routes: the CA goes into the command only when the probe says pinned", () => {
    const routes = read("backend/src/routes/machines.ts");
    expect(routes).toContain('caPem: agentTls.mode === "pinned" ? agentTls.caPem : null,');
  });

  it("agent: the pinned CA is used for wss:// AND the upgrade download, fatal if unusable", () => {
    expect(read("agent/internal/transport/client.go")).toContain("opts.HTTPClient = tlspin.HTTPClient(0)");
    expect(read("agent/internal/actions/agent_upgrade.go")).toContain("client := tlspin.HTTPClient(2 * time.Minute)");
    const main = read("agent/cmd/nexus-agent/main.go");
    expect(main).toContain("tlspin.Load(cfg.CAFile)");
    expect(main).toMatch(/log\.Fatalf\("\[Agent\] FATAL: NEXUS_CA_FILE/);
    expect(read("agent/internal/tlspin/tlspin.go")).not.toContain("InsecureSkipVerify: true");
  });

  it("UI: the TLS line, fr + en", () => {
    for (const lang of ["fr", "en"]) {
      const tls = JSON.parse(read(`frontend/src/i18n/locales/${lang}/enroll.json`)).scriptTrust.tls;
      for (const k of ["pinned", "public", "untrusted", "unreachable"]) expect(tls[k], `${lang}.${k}`).toBeTruthy();
    }
    expect(read("frontend/src/pages/MachineEnroll.tsx")).toContain("t(`scriptTrust.tls.${agentTls.mode}`)");
  });
});
