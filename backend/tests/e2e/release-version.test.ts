import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// RELEASE-R1 — one version scheme:
//   tag vX.Y.Z = backend + frontend package.json = CHANGELOG "## [X.Y.Z]" (CI gate)
//   server version baked as NEXUS_VERSION → GET /api/version (authenticated), UI,
//   nexus_build_info (behind METRICS_TOKEN) — never /health
//   AGENT_VERSION moves only when agent/ changes (first tag containing it)
//   MIN_AGENT_VERSION: below it, every action but agent.upgrade is refused (409).

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// ---- mocks for the real dispatchAction (gate 3c) ----
const db = vi.hoisted(() => ({ machine: { findUnique: vi.fn() } }));
vi.mock("../../src/services/database.js", () => ({ prisma: db }));
vi.mock("../../src/websocket/sessions.js", () => ({
  getAgentSession: () => ({ authenticated: true, established: true, sessionKey: Buffer.alloc(32), ws: { send: vi.fn() } }),
  getConnectedMachineIds: () => [],
}));
// Past the version gate, the dispatcher decrypts the machine key: make that the
// observable "the gate let it through" signal.
vi.mock("../../src/services/crypto.js", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  decryptPrivateKey: () => { throw new Error("PAST_VERSION_GATE"); },
}));
// A floor above the test agents' version (the shipped floor is 0.0.0).
vi.mock("../../src/services/build-info.js", async (orig) => {
  const actual = await orig<typeof import("../../src/services/build-info.js")>();
  return {
    ...actual,
    MIN_AGENT_VERSION: "0.5.0",
    isAgentSupported: (v: string | null | undefined) => actual.isAgentSupported(v, "0.5.0"),
  };
});

import { dispatchAction } from "../../src/services/action-dispatcher.js";
import { sendDispatchError } from "../../src/services/action-http-status.js";

beforeEach(() => vi.clearAllMocks());

describe("semver helpers (same parsing as the agent's parseSemver)", async () => {
  const { parseSemver, compareSemver, isAgentSupported, MIN_AGENT_VERSION } =
    await vi.importActual<typeof import("../../src/services/build-info.js")>("../../src/services/build-info.js");

  it("parses X.Y.Z with -pre / +meta, rejects the rest", () => {
    expect(parseSemver("0.0.8")).toEqual([0, 0, 8]);
    expect(parseSemver("0.0.8+agent.e31eb81")).toEqual([0, 0, 8]);
    expect(parseSemver("1.2.3-4-gabc")).toEqual([1, 2, 3]);
    expect(parseSemver(" 10.20.30 ")).toEqual([10, 20, 30]);
    for (const bad of ["dev", "", "v1.2.3", "1.2", "1.2.x", null, undefined]) expect(parseSemver(bad as string)).toBeNull();
  });

  it("compares numerically (0.0.10 > 0.0.9), null when unparsable", () => {
    expect(compareSemver("0.0.10", "0.0.9")! > 0).toBe(true);
    expect(compareSemver("1.0.0", "0.9.9")! > 0).toBe(true);
    expect(compareSemver("0.0.8+agent.x", "0.0.8")).toBe(0);
    expect(compareSemver("dev", "0.0.1")).toBeNull();
  });

  it("isAgentSupported: below → false, at/above → true, unknown → null (not blocked)", () => {
    expect(isAgentSupported("0.4.9", "0.5.0")).toBe(false);
    expect(isAgentSupported("0.5.0", "0.5.0")).toBe(true);
    expect(isAgentSupported("0.5.0+agent.abc", "0.5.0")).toBe(true);
    expect(isAgentSupported("dev", "0.5.0")).toBeNull();
    expect(isAgentSupported(null, "0.5.0")).toBeNull();
  });

  it("shipped floor is 0.0.0: every released or dev-tagged agent is supported today", () => {
    expect(MIN_AGENT_VERSION).toBe("0.0.0");
    expect(isAgentSupported("0.0.0-dev+agent.abc")).toBe(true);
    expect(isAgentSupported("0.0.1")).toBe(true);
  });
});

describe("server version (NEXUS_VERSION, package.json fallback)", () => {
  it("uses NEXUS_VERSION when baked, package.json + -dev otherwise", async () => {
    const pkg = JSON.parse(read("backend/package.json")).version;
    const load = async (env: string | undefined) => {
      vi.resetModules();
      if (env === undefined) delete process.env.NEXUS_VERSION; else process.env.NEXUS_VERSION = env;
      const m = await vi.importActual<typeof import("../../src/services/build-info.js")>("../../src/services/build-info.js");
      return m.getServerVersion();
    };
    expect(await load("1.2.3")).toBe("1.2.3");
    expect(await load(undefined)).toBe(`${pkg}-dev`);
    expect(await load("   ")).toBe(`${pkg}-dev`);
    delete process.env.NEXUS_VERSION;
  });
});

describe("MIN_AGENT_VERSION gate in dispatchAction (real dispatcher)", () => {
  const machine = (agentVersion: string | null) =>
    db.machine.findUnique.mockResolvedValue({ backendPrivateKey: "k", isCritical: false, agentVersion });

  it("agent below the floor → AGENT_UNSUPPORTED, nothing sent", async () => {
    machine("0.4.2+agent.abc");
    const r = await dispatchAction("m1", { action_id: "system.info" } as never, undefined, undefined);
    expect(r).toMatchObject({ success: false, code: "AGENT_UNSUPPORTED" });
    expect(r.error).toContain("0.4.2+agent.abc");
    expect(r.error).toContain("0.5.0");
  });

  it("agent.upgrade still goes through for an unsupported agent (the way out)", async () => {
    machine("0.4.2");
    await expect(dispatchAction("m1", { action_id: "agent.upgrade", params: {} } as never)).rejects.toThrow("PAST_VERSION_GATE");
  });

  it("supported or unknown versions are not blocked", async () => {
    for (const v of ["0.5.0", "0.6.1+agent.x", "dev", null]) {
      machine(v);
      await expect(dispatchAction("m1", { action_id: "system.info" } as never)).rejects.toThrow("PAST_VERSION_GATE");
    }
  });

  it("HTTP: AGENT_UNSUPPORTED → 409 with code + message; other refusals unchanged", () => {
    const sent: { code?: number; body?: unknown } = {};
    const reply = { code(c: number) { sent.code = c; return this; }, send(b: unknown) { sent.body = b; return this; } };
    sendDispatchError(reply as never, { code: "AGENT_UNSUPPORTED", error: "Agent 0.4.2 is older…" });
    expect(sent).toEqual({ code: 409, body: { success: false, code: "AGENT_UNSUPPORTED", error: "Agent 0.4.2 is older…" } });
    sendDispatchError(reply as never, { error: "denied" });
    expect(sent).toEqual({ code: 400, body: { error: "denied" } });
  });
});

describe("version exposure: authenticated route + metric, never /health", () => {
  it("GET /api/version requires auth and returns the build info", () => {
    const src = read("backend/src/routes/version.ts");
    expect(src).toMatch(/app\.get\("\/api\/version",\s*\{\s*preHandler:\s*\[requireAuth\]\s*\}/);
    expect(src).toContain("getBuildInfo()");
    expect(read("backend/src/index.ts")).toMatch(/await app\.register\(versionRoutes\)/);
  });

  it("/health does not carry the version", () => {
    const idx = read("backend/src/index.ts");
    const health = idx.slice(idx.indexOf('app.get("/health"'), idx.indexOf("// ===================== Prometheus /metrics"));
    expect(health).not.toMatch(/version/i);
  });

  it("nexus_build_info is in the /metrics registry (served only with METRICS_TOKEN)", async () => {
    process.env.NEXUS_VERSION = "9.8.7";
    vi.resetModules();
    const { register } = await vi.importActual<typeof import("../../src/services/prometheus.js")>("../../src/services/prometheus.js");
    const out = await register.getSingleMetricAsString("nexus_build_info");
    expect(out).toMatch(/nexus_build_info\{version="9\.8\.7",agent_version="[^"]*",min_agent_version="0\.0\.0",protocol_version="2"\} 1/);
    delete process.env.NEXUS_VERSION;
    expect(read("backend/src/services/prometheus.ts")).toMatch(/if \(METRICS_TOKEN === undefined\)[\s\S]*?return;[\s\S]*?app\.get\("\/metrics"/);
  });
});

describe("CI: versions and the release gate", () => {
  const ciText = read(".gitlab-ci.yml");
  // Top-level job block, as text (no YAML parser dependency).
  const job = (name: string) => {
    const start = ciText.indexOf(`\n${name}:\n`);
    expect(start, name).toBeGreaterThan(-1);
    const rest = ciText.slice(start + 1);
    const next = rest.slice(1).search(/\n[A-Za-z.][^\s:]*:\n/);
    return next === -1 ? rest : rest.slice(0, next + 1);
  };

  it("version job: NEXUS_VERSION + AGENT_VERSION from the first tag containing the last agent commit", () => {
    const s = job("version");
    expect(s).toContain("git rev-list -1 HEAD -- agent/");
    expect(s).toMatch(/git tag --merged HEAD --contains "\$AGENT_COMMIT".*sort -V \| head -n 1/);
    expect(s).toContain('NEXUS_VERSION="${CI_COMMIT_TAG#v}"');
    expect(s).toContain('NEXUS_VERSION="${PKG}-dev+${CI_COMMIT_SHORT_SHA}"');
    expect(s).toContain("NEXUS_VERSION=%s");
  });

  it("release-version-check runs on vX.Y.Z tags and gates every build from it", () => {
    const j = job("release-version-check");
    expect(j).toContain("if: '$CI_COMMIT_TAG =~ /^v[0-9]+\\.[0-9]+\\.[0-9]+(-rc\\.[0-9]+)?$/'");
    expect(j).toContain('V="${CI_COMMIT_TAG#v}"; V="${V%%-rc.*}"'); // an rc is checked against X.Y.Z
    for (const f of ["backend/package.json", "frontend/package.json", "CHANGELOG.md"]) expect(j).toContain(f);
    for (const name of ["build-backend", "build-frontend", "build-agent", "release-build"]) {
      expect(job(name), name).toMatch(/- job: release-version-check[^\n]*\n\s+optional: true/);
    }
  });

  it("backend image gets NEXUS_VERSION (build-arg + OCI version label)", () => {
    const s = job("build-backend");
    expect(s).toContain('--build-arg NEXUS_VERSION="$NEXUS_VERSION"');
    expect(s).toContain('--label "org.opencontainers.image.version=$NEXUS_VERSION"');
    expect(read("backend/Dockerfile")).toMatch(/ARG NEXUS_VERSION=\nENV NEXUS_VERSION=\$\{NEXUS_VERSION\}/);
  });

  it("nexus-release.sh proposes the code's version and checks it before creating the tag", () => {
    const s = read("scripts/nexus-release.sh");
    expect(s).not.toContain("bump_patch");
    expect(s).toContain("fetch_file backend/package.json");
    expect(s).toContain("fetch_file frontend/package.json");
    expect(s).toContain("fetch_file CHANGELOG.md");
    expect(s.indexOf("fetch_file CHANGELOG.md")).toBeLessThan(s.indexOf('create_tag "$VER" "$REF"'));
    expect(s).toContain('no terminal to confirm on — nothing created.');
    // A refusal prints ONE message: no spurious "unexpected error (line 1)" from the
    // EXIT trap's cleanup, nor a second one when die runs in a subshell.
    expect(s).not.toMatch(/cleanup\(\) \{ \[ -n "\$WORKDIR" \] &&/);
    expect(s).toContain('if [ "$rc" -eq "$DIE_RC" ]; then exit "$DIE_RC"; fi');
  });
});
