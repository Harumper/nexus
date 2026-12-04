import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// INSTALL-5b — docker-compose.release.yml runs a released version (ghcr images,
// fixed version, nothing built); docker-compose.yml stays the build-from-source
// file of the production CI. Checked on the text (no YAML dependency).

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const release = read("docker-compose.release.yml");
const dev = read("docker-compose.yml");

// the block of one service (from "  <name>:" to the next top-level-ish key)
function service(file: string, name: string): string {
  const start = file.indexOf(`\n  ${name}:\n`);
  expect(start, name).toBeGreaterThan(-1);
  const rest = file.slice(start + 1);
  const end = rest.slice(1).search(/\n {2}[a-z][a-z0-9_-]*:\n|\n[a-z]/);
  return end === -1 ? rest : rest.slice(0, end + 1);
}
const envKeys = (block: string) => {
  const env = block.slice(block.indexOf("    environment:\n"));
  const body = env.slice(0, env.slice(18).search(/\n {4}[a-z_]+:/) + 18);
  return [...body.matchAll(/^ {6}([A-Z][A-Z0-9_]*):/gm)].map((m) => m[1]).sort();
};

describe("docker-compose.release.yml", () => {
  it("ghcr images at a fixed, REQUIRED version — no build, never latest", () => {
    expect(release).not.toMatch(/^\s+build:/m);
    expect(release).not.toMatch(/:latest\b/);
    for (const s of ["backend", "frontend"]) {
      expect(service(release, s)).toContain(
        `image: \${NEXUS_REGISTRY:-ghcr.io/harumper}/nexus-${s}:\${NEXUS_VERSION:?Set NEXUS_VERSION in .env`,
      );
    }
    expect(release).toMatch(/^name: nexus$/m);
  });

  it("same settings as docker-compose.yml: every backend/frontend variable is there", () => {
    for (const s of ["backend", "frontend"]) {
      expect(envKeys(service(release, s)), s).toEqual(envKeys(service(dev, s)));
    }
  });

  it("no development default for secrets or the origin", () => {
    const b = service(release, "backend");
    expect(b).not.toContain("nexus_dev");
    expect(b).toContain("FRONTEND_URL: ${FRONTEND_URL:?");
    expect(b).toContain(":${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD in .env}@postgres");
  });

  it("start order: postgres healthy → backend (migrations) healthy → frontend", () => {
    expect(service(release, "backend")).toMatch(/depends_on:\n\s+postgres:\n\s+condition: service_healthy/);
    expect(service(release, "frontend")).toMatch(/depends_on:\n\s+backend:\n\s+condition: service_healthy/);
  });

  it("exposure: postgres not published, backend on 127.0.0.1 only; never 0.0.0.0", () => {
    expect(service(release, "postgres")).not.toMatch(/^\s+ports:/m);
    expect(service(release, "backend")).toContain('- "127.0.0.1:${BACKEND_PORT:-26031}:3000"');
    const portLines = release.split("\n").filter((l) => /^\s+- "[^"]*:\d+"$/.test(l) || /^\s+- "\$\{/.test(l));
    expect(portLines.length).toBe(3);
    for (const l of portLines) expect(l).not.toContain("0.0.0.0");
  });

  it("hardening: no-new-privileges everywhere, backend without capabilities, log rotation", () => {
    for (const s of ["postgres", "backend", "frontend"]) {
      expect(service(release, s), s).toContain("no-new-privileges:true");
      expect(service(release, s), s).toContain("logging: *logging");
    }
    expect(service(release, "backend")).toMatch(/cap_drop:\n\s+- ALL/);
    expect(release).toMatch(/max-size: "10m"/);
  });

  it("agent binaries come from the image: no /release volume, no NEXUS_AGENT_RELEASE_DIR; never the CA key", () => {
    expect(release).not.toMatch(/\/release\b/);
    expect(release).not.toContain("NEXUS_AGENT_RELEASE_DIR");
    expect(service(release, "backend")).toContain("- ${TLS_CERT_DIR:-./certs}/public:/app/agent-ca:ro");
    expect(service(release, "backend")).not.toMatch(/\$\{TLS_CERT_DIR:-\.\/certs\}:/);
  });

  it("healthchecks on 127.0.0.1; the frontend's on /nginx-health (never redirected)", () => {
    expect(service(release, "backend")).toContain('"http://127.0.0.1:3000/health"');
    expect(service(release, "frontend")).toContain('"http://127.0.0.1/nginx-health"');
  });
});

describe("/metrics with the backend on loopback: the way is documented", () => {
  it("the release compose says /metrics is not reachable remotely and gives both ways, behind METRICS_TOKEN", () => {
    const head = release.slice(0, release.indexOf("\nname: nexus"));
    expect(head).toContain("NOT reachable from a remote Prometheus as shipped");
    expect(head).toContain("A. Publish the backend port on an interface the Prometheus host reaches");
    expect(head).toContain("B. A dedicated nginx route");
    expect(head).toContain("location = /metrics {");
    expect(head).toContain("- ./nginx-https.conf:/etc/nginx/templates/nginx-https.conf:ro");
    expect(head).toMatch(/METRICS_TOKEN is the\n#\s+only gate/);
    // the procedure's template path is the one the image really uses
    expect(read("frontend/Dockerfile")).toContain("COPY nginx-https.conf /etc/nginx/templates/nginx-https.conf");
    expect(read("frontend/docker-entrypoint.sh")).toContain("/etc/nginx/templates/nginx-https.conf");
    expect(read(".env.example")).toContain('see "Prometheus /metrics" at');
  });
});

describe("docker-compose.yml stays the build-from-source file", () => {
  it("still builds both images (production CI depends on it)", () => {
    expect(service(dev, "backend")).toMatch(/build:\n\s+context: \.\n\s+dockerfile: backend\/Dockerfile/);
    expect(service(dev, "frontend")).toMatch(/build:\n\s+context: \.\/frontend/);
  });
});

describe(".env.example documents NEXUS_VERSION / NEXUS_REGISTRY", () => {
  it("present, empty by default (no implicit latest)", () => {
    const env = read(".env.example");
    expect(env).toMatch(/^NEXUS_VERSION=$/m);
    expect(env).toContain("# NEXUS_REGISTRY=ghcr.io/harumper");
  });
});
