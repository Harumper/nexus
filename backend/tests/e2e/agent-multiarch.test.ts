import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";

// RELEASE-R2 — multi-architecture agent:
//   release-build: amd64 + arm64, same reproducible flags, one sha256 each;
//   served per architecture (bootstrap uname -m, /api/agents/download?arch=,
//   auto-upgrade by the agent's reported GOARCH; nothing reported = amd64);
//   binary source: override folder > embedded (/app/agent) > explicit error
//   (download token NOT consumed); project release key by default.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");

// ---- mocks: prisma (bootstrap tokens, machines), dispatcher ----
const db = vi.hoisted(() => ({
  bootstrapToken: { findFirst: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn(), create: vi.fn() },
  machine: { findUnique: vi.fn(), update: vi.fn() },
}));
vi.mock("../../src/services/database.js", () => ({ prisma: db }));
const dispatched = vi.hoisted(() => ({ calls: [] as Array<{ machineId: string; action: any }> }));
vi.mock("../../src/services/action-dispatcher.js", () => ({
  dispatchAction: async (machineId: string, action: any) => {
    dispatched.calls.push({ machineId, action });
    return { success: true, requestId: "req-1" };
  },
}));
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: () => {} }));

import {
  agentArchOf,
  getAgentVersionPath,
  resolveAgentBinary,
  sanitizeReportedArch,
} from "../../src/services/agent-binaries.js";
import { agentDownloadRoutes } from "../../src/routes/agent-download.js";
import { dispatchAgentUpgrade } from "../../src/services/agent-upgrade.js";
import { processHeartbeat } from "../../src/services/machine-manager.js";
import { generateInstallSteps } from "../../src/services/agent-bootstrap.js";

// A release folder: <dir>/<arch>/nexus-agent{,.minisig} + VERSION.
function releaseDir(archs: string[], opts: { flat?: boolean; version?: string; sig?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "nexus-rel-"));
  for (const a of archs) {
    const base = opts.flat ? dir : join(dir, a);
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, "nexus-agent"), `BINARY-${a}`);
    if (opts.sig !== false) writeFileSync(join(base, "nexus-agent.minisig"), `SIG-${a}`);
  }
  if (opts.version) writeFileSync(join(dir, "VERSION"), `${opts.version}\n`);
  return dir;
}

const tmp: string[] = [];
const mk = (...a: Parameters<typeof releaseDir>) => {
  const d = releaseDir(...a);
  tmp.push(d);
  return d;
};
const EMPTY = "/nonexistent/nexus-embedded";

beforeEach(() => {
  vi.clearAllMocks();
  dispatched.calls = [];
  delete process.env.NEXUS_AGENT_RELEASE_DIR;
});
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.NEXUS_AGENT_RELEASE_DIR;
});

describe("binary source priority: override > embedded > explicit error", () => {
  it("a) the override wins over the embedded binaries", () => {
    const over = mk(["amd64", "arm64"]);
    const emb = mk(["amd64", "arm64"]);
    const r = resolveAgentBinary("arm64", { overrideDir: over, embeddedDir: emb });
    expect(r).toMatchObject({ ok: true, binary: { source: "override", binaryPath: join(over, "arm64/nexus-agent") } });
    if (r.ok) expect(r.binary.signaturePath).toBe(join(over, "arm64/nexus-agent.minisig"));
  });

  it("a) an override that lacks an architecture is an error — never a silent fallback to the embedded one", () => {
    const over = mk(["amd64"]);
    const emb = mk(["amd64", "arm64"]);
    const r = resolveAgentBinary("arm64", { overrideDir: over, embeddedDir: emb });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/arm64 not available on server \(override source/);
    const empty = mk([]);
    expect(resolveAgentBinary("amd64", { overrideDir: empty, embeddedDir: emb }).ok).toBe(false);
  });

  it("a) legacy flat /release (today's production) is served as amd64 only", () => {
    const flat = mk(["amd64"], { flat: true });
    const r = resolveAgentBinary("amd64", { overrideDir: flat, embeddedDir: EMPTY });
    expect(r).toMatchObject({ ok: true, binary: { source: "override", binaryPath: join(flat, "nexus-agent") } });
    if (r.ok) expect(r.binary.signaturePath).toBe(join(flat, "nexus-agent.minisig"));
    expect(resolveAgentBinary("arm64", { overrideDir: flat, embeddedDir: EMPTY }).ok).toBe(false);
  });

  it("b) no override → the embedded binaries (/app/agent/<arch>)", () => {
    const emb = mk(["amd64", "arm64"]);
    for (const a of ["amd64", "arm64"] as const) {
      expect(resolveAgentBinary(a, { overrideDir: "", embeddedDir: emb })).toMatchObject({
        ok: true,
        binary: { source: "embedded", binaryPath: join(emb, a, "nexus-agent") },
      });
    }
    // the flat legacy layout is NOT read from the embedded folder
    const flat = mk(["amd64"], { flat: true });
    expect(resolveAgentBinary("amd64", { overrideDir: "", embeddedDir: flat }).ok).toBe(false);
  });

  it("c) neither → explicit error", () => {
    const r = resolveAgentBinary("amd64", { overrideDir: "", embeddedDir: EMPTY });
    expect(r).toEqual({
      ok: false,
      error: "Agent binary not available on server: no NEXUS_AGENT_RELEASE_DIR override and no binary embedded in the image",
    });
  });

  it("VERSION follows the source in use", () => {
    const over = mk(["amd64"], { version: "0.2.0" });
    const emb = mk(["amd64"], { version: "0.1.0" });
    expect(getAgentVersionPath({ overrideDir: over, embeddedDir: emb })).toBe(join(over, "VERSION"));
    expect(getAgentVersionPath({ overrideDir: "", embeddedDir: emb })).toBe(join(emb, "VERSION"));
    expect(getAgentVersionPath({ overrideDir: "", embeddedDir: EMPTY })).toBeNull();
  });

  it("the default dirs: NEXUS_AGENT_RELEASE_DIR, else /app/agent", () => {
    const src = read("backend/src/services/agent-binaries.ts");
    expect(src).toContain('export const EMBEDDED_AGENT_DIR = "/app/agent";');
    expect(src).toContain("process.env.NEXUS_AGENT_RELEASE_DIR");
  });
});

describe("agent architecture: reported GOARCH, nothing reported = amd64", () => {
  it("agentArchOf", () => {
    expect(agentArchOf(null)).toBe("amd64");
    expect(agentArchOf(undefined)).toBe("amd64");
    expect(agentArchOf("")).toBe("amd64");
    expect(agentArchOf("amd64")).toBe("amd64");
    expect(agentArchOf("arm64")).toBe("arm64");
    expect(agentArchOf("riscv64")).toBeNull(); // reported but unsupported: never served another arch
    expect(agentArchOf("x86_64")).toBeNull(); // uname spelling is not a GOARCH
  });

  it("heartbeat: agent_arch updates Machine.arch; absent (pre-R2 agent) leaves it; junk is dropped", async () => {
    const hb = { uptime: 0, agent_version: "0.1.0" };
    await processHeartbeat("m1", hb as never);
    expect(db.machine.update.mock.calls[0][0].data.arch).toBeUndefined();
    await processHeartbeat("m1", { ...hb, agent_arch: "arm64" } as never);
    expect(db.machine.update.mock.calls[1][0].data.arch).toBe("arm64");
    await processHeartbeat("m1", { ...hb, agent_arch: "arm64; rm -rf /" } as never);
    expect(db.machine.update.mock.calls[2][0].data.arch).toBeUndefined();
    expect(sanitizeReportedArch(42)).toBeUndefined();
  });

  it("the agent reports runtime.GOARCH on every heartbeat", () => {
    const main = read("agent/cmd/nexus-agent/main.go");
    expect(main).toMatch(/"agent_arch":\s+runtime\.GOARCH,/);
  });
});

describe("GET /api/agents/download?arch=", () => {
  async function app() {
    const a = Fastify();
    await a.register(agentDownloadRoutes);
    return a;
  }
  const validToken = () => {
    db.bootstrapToken.findFirst.mockResolvedValue({ id: "t1" });
    db.bootstrapToken.updateMany.mockResolvedValue({ count: 1 });
    db.bootstrapToken.findUnique.mockResolvedValue({ machineId: "m1" });
  };

  it("no ?arch= (pre-R2 bootstrap commands and upgrade URLs) → amd64", async () => {
    process.env.NEXUS_AGENT_RELEASE_DIR = mk(["amd64", "arm64"]);
    validToken();
    const r = await (await app()).inject({ url: "/api/agents/download", headers: { authorization: "Bearer T" } });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe("BINARY-amd64");
    expect(r.headers["x-agent-arch"]).toBe("amd64");
    expect(db.bootstrapToken.updateMany).toHaveBeenCalledTimes(1); // claimed
  });

  it("?arch=arm64 → the arm64 binary", async () => {
    process.env.NEXUS_AGENT_RELEASE_DIR = mk(["amd64", "arm64"]);
    validToken();
    const r = await (await app()).inject({ url: "/api/agents/download?arch=arm64&token=T" });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe("BINARY-arm64");
  });

  it("unknown architecture → 400, token untouched", async () => {
    process.env.NEXUS_AGENT_RELEASE_DIR = mk(["amd64", "arm64"]);
    validToken();
    const r = await (await app()).inject({ url: "/api/agents/download?arch=riscv64&token=T" });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/Unsupported agent architecture "riscv64" \(supported: amd64, arm64\)/);
    expect(db.bootstrapToken.findFirst).not.toHaveBeenCalled();
    expect(db.bootstrapToken.updateMany).not.toHaveBeenCalled();
  });

  it("no binary for that architecture → 503 with the reason, token NOT consumed", async () => {
    process.env.NEXUS_AGENT_RELEASE_DIR = mk(["amd64"]);
    validToken();
    const r = await (await app()).inject({ url: "/api/agents/download?arch=arm64&token=T" });
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toMatch(/arm64 not available on server/);
    expect(db.bootstrapToken.updateMany).not.toHaveBeenCalled();
  });

  it("no source at all → 503 (case c), token NOT consumed", async () => {
    validToken();
    const r = await (await app()).inject({ url: "/api/agents/download?token=T" });
    expect(r.statusCode).toBe(503);
    expect(db.bootstrapToken.updateMany).not.toHaveBeenCalled();
  });

  it("invalid token → 401 before anything about the binaries", async () => {
    db.bootstrapToken.findFirst.mockResolvedValue(null);
    const r = await (await app()).inject({ url: "/api/agents/download?arch=arm64&token=bad" });
    expect(r.statusCode).toBe(401);
    expect(db.bootstrapToken.updateMany).not.toHaveBeenCalled();
  });

  it("a race lost at the atomic claim is still a 401", async () => {
    process.env.NEXUS_AGENT_RELEASE_DIR = mk(["amd64"]);
    db.bootstrapToken.findFirst.mockResolvedValue({ id: "t1" });
    db.bootstrapToken.updateMany.mockResolvedValue({ count: 0 });
    const r = await (await app()).inject({ url: "/api/agents/download?token=T" });
    expect(r.statusCode).toBe(401);
  });
});

describe("auto-upgrade serves the binary of the agent's architecture", () => {
  beforeEach(() => {
    process.env.AGENT_BACKEND_URL = "https://nexus.example.net";
    db.bootstrapToken.create.mockResolvedValue({});
  });
  const machine = (arch: string | null) =>
    db.machine.findUnique.mockResolvedValue({ id: "m1", status: "ONLINE", agentVersion: "0.1.0", arch });

  it("amd64 agent that does not report its architecture (pre-R2 fleet) → amd64 binary, signature, sha", async () => {
    process.env.NEXUS_AGENT_RELEASE_DIR = mk(["amd64", "arm64"], { version: "0.2.0" });
    machine(null);
    const r = await dispatchAgentUpgrade("m1", "u1");
    expect(r.success).toBe(true);
    const p = dispatched.calls[0].action.params;
    expect(p.download_url).toBe("https://nexus.example.net/api/agents/download?arch=amd64");
    expect(p.signature).toBe("SIG-amd64");
    expect(p.sha256).toBe(sha("BINARY-amd64"));
    expect(p.target_version).toBe("0.2.0");
  });

  it("same with today's production /release (flat, amd64 only)", async () => {
    process.env.NEXUS_AGENT_RELEASE_DIR = mk(["amd64"], { flat: true, version: "0.1.0" });
    machine("amd64");
    expect((await dispatchAgentUpgrade("m1")).success).toBe(true);
    expect(dispatched.calls[0].action.params.sha256).toBe(sha("BINARY-amd64"));
  });

  it("arm64 agent → arm64 binary", async () => {
    process.env.NEXUS_AGENT_RELEASE_DIR = mk(["amd64", "arm64"]);
    machine("arm64");
    expect((await dispatchAgentUpgrade("m1")).success).toBe(true);
    const p = dispatched.calls[0].action.params;
    expect(p.download_url).toMatch(/\?arch=arm64$/);
    expect(p.signature).toBe("SIG-arm64");
    expect(p.sha256).toBe(sha("BINARY-arm64"));
  });

  it("refusals: unsupported arch, arch missing on server, missing signature — nothing dispatched", async () => {
    process.env.NEXUS_AGENT_RELEASE_DIR = mk(["amd64"]);
    machine("riscv64");
    expect((await dispatchAgentUpgrade("m1")).error).toMatch(/architecture "riscv64" is not supported/);
    machine("arm64");
    expect((await dispatchAgentUpgrade("m1")).error).toMatch(/arm64 not available on server/);
    process.env.NEXUS_AGENT_RELEASE_DIR = mk(["arm64"], { sig: false });
    expect((await dispatchAgentUpgrade("m1")).error).toMatch(/signature \(\.minisig\) for arm64 not available/);
    expect(dispatched.calls).toHaveLength(0);
  });

  it("the agent accepts a download_url with ?arch= (path prefix pinned, query free)", () => {
    const go = read("agent/internal/actions/agent_upgrade.go");
    expect(go).toContain('strings.HasPrefix(du.Path, "/api/agents/download")');
  });
});

describe("install: bootstrap command and install-agent.sh pick the architecture", () => {
  it("the download step maps uname -m and stops before curl on another architecture", () => {
    const steps = generateInstallSteps({
      machineId: "m1", machineName: "h", enrollmentToken: "e", backendPublicKey: "K",
      binaryToken: "btok", scriptToken: "s", backendUrl: "https://nexus.example.net",
    });
    const dl = steps.find((s) => s.id === "binary")!.command;
    expect(dl).toContain('case "$(uname -m)" in x86_64) NEXUS_ARCH=amd64 ;; aarch64) NEXUS_ARCH=arm64 ;;');
    expect(dl).toContain('[ -n "$NEXUS_ARCH" ] && sudo rm -f /tmp/nexus-agent && curl');
    expect(dl).toContain("/api/agents/download?arch=$NEXUS_ARCH&token=btok");
    // Executed for real: the case statement picks the right value per uname.
    const caseStmt = dl.split("\n")[0];
    for (const [uname, want] of [["x86_64", "amd64"], ["aarch64", "arm64"], ["armv7l", ""], ["riscv64", ""]]) {
      const out = execFileSync("sh", ["-c", `uname() { echo ${uname}; }; ${caseStmt} 2>/dev/null; printf '%s' "$NEXUS_ARCH"`]).toString();
      expect(out, uname).toBe(want);
    }
  });

  // The REAL functions of install-agent.sh, extracted and run with a fake uname
  // and real ELF headers (the script itself needs root, so it is proven in a
  // container in the R2 notes; here: the decision logic).
  const sh = read("scripts/install-agent.sh");
  const fn = (name: string) => {
    const start = sh.indexOf(`${name}() {`);
    return sh.slice(start, sh.indexOf("\n}\n", start) + 3);
  };
  const elf = (machine: number) => {
    const b = Buffer.alloc(64);
    b.write("\x7fELF", 0, "latin1");
    b.writeUInt16LE(machine, 18);
    return b;
  };

  it("detect_agent_arch: x86_64 → amd64, aarch64 → arm64, anything else refused", () => {
    const run = (uname: string) => {
      try {
        return execFileSync("sh", ["-c", `uname() { echo ${uname}; }\n${fn("detect_agent_arch")}\ndetect_agent_arch`]).toString().trim();
      } catch {
        return "REFUSED";
      }
    };
    expect(run("x86_64")).toBe("amd64");
    expect(run("aarch64")).toBe("arm64");
    for (const other of ["armv7l", "i686", "riscv64", "s390x", "arm64"]) expect(run(other), other).toBe("REFUSED");
  });

  it("elf_agent_arch reads e_machine: 0x3e amd64, 0xb7 arm64, otherwise empty", () => {
    const dir = mkdtempSync(join(tmpdir(), "nexus-elf-"));
    tmp.push(dir);
    const cases: Array<[string, Buffer, string]> = [
      ["amd64", elf(0x3e), "amd64"],
      ["arm64", elf(0xb7), "arm64"],
      ["arm32", elf(0x28), ""],
      ["script", Buffer.from("#!/bin/sh\necho hi\n".padEnd(64, " ")), ""],
    ];
    for (const [name, bytes, want] of cases) {
      const f = join(dir, name);
      writeFileSync(f, bytes);
      chmodSync(f, 0o755);
      const out = execFileSync("sh", ["-c", `${fn("elf_agent_arch")}\nelf_agent_arch "$1"`, "sh", f]).toString().trim();
      expect(out, name).toBe(want);
    }
  });

  it("the checks run before any system change, refusing with a clear message", () => {
    const gate = sh.indexOf('if ! AGENT_ARCH="$(detect_agent_arch)"; then');
    expect(gate).toBeGreaterThan(sh.indexOf('do_uninstall\n    exit 0')); // uninstall works on any host
    expect(gate).toBeLessThan(sh.indexOf("===================== 1."));
    expect(sh).toContain("Unsupported architecture: $UNAME_M. The Nexus agent is built for x86_64 (amd64) and aarch64 (arm64) only — nothing was installed.");
    expect(sh).toContain('BINARY_ARCH="$(elf_agent_arch "$SRC_BINARY")"');
  });
});

describe("CI release-build: amd64 + arm64, reproducible, one sha256 each", () => {
  const ci = read(".gitlab-ci.yml");
  const job = ci.slice(ci.indexOf("\nrelease-build:\n"), ci.indexOf("\n# ===", ci.indexOf("\nrelease-build:\n")));

  it("both architectures with the same flags", () => {
    expect(job).toContain("for arch in amd64 arm64; do");
    expect(job).toContain('CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -buildvcs=false -ldflags "-w -s -X main.Version=$AGENT_VERSION"');
    expect(job).toContain('go version -m "dist/$arch/nexus-agent" | grep -q "GOARCH=$arch"');
    expect(job).toContain("sha256sum nexus-agent | tee nexus-agent.sha256");
    expect(job).toMatch(/artifacts:\n\s+paths:\n\s+- dist\//);
  });

  it("keeps the amd64 trio nexus-release.sh signs until R3", () => {
    expect(job).toContain("cp dist/amd64/nexus-agent dist/amd64/nexus-agent.sha256 dist/VERSION .");
    for (const f of ["- nexus-agent\n", "- nexus-agent.sha256\n", "- VERSION\n"]) expect(job).toContain(f);
    expect(read("scripts/nexus-release.sh")).toContain("dl nexus-agent \"$WORKDIR/nexus-agent\"");
  });
});

describe("project release key + nexus-release.sh configuration", () => {
  it("keys/nexus-release.pub is the production key, copied into the image", () => {
    expect(read("keys/nexus-release.pub").trim()).toBe(
      "untrusted comment: minisign public key D722D5094AB7F868\nRWRo+LdKCdUi1/4rXyYU206e9dw8+TOxBGI/YC0cIrK56hlAdjpJBIyY",
    );
    // keyid inside the key (bytes 2..10, little-endian) = the one in the comment
    const raw = Buffer.from("RWRo+LdKCdUi1/4rXyYU206e9dw8+TOxBGI/YC0cIrK56hlAdjpJBIyY", "base64");
    expect(Buffer.from(raw.subarray(2, 10)).reverse().toString("hex").toUpperCase()).toBe("D722D5094AB7F868");
    expect(read("backend/Dockerfile")).toContain("COPY keys/nexus-release.pub /app/keys/nexus-release.pub");
  });

  it("nexus-release.sh refuses a missing or template value, naming the variable", () => {
    const home = mkdtempSync(join(tmpdir(), "nexus-relhome-"));
    tmp.push(home);
    mkdirSync(join(home, ".config"));
    const run = (conf: string) => {
      writeFileSync(join(home, ".config/nexus-release.env"), conf);
      try {
        execFileSync("bash", [join(ROOT, "scripts/nexus-release.sh")], {
          env: { PATH: process.env.PATH, HOME: home }, stdio: ["ignore", "pipe", "pipe"],
        });
        return { rc: 0, err: "" };
      } catch (e: any) {
        return { rc: e.status, err: String(e.stderr) };
      }
    };
    const example = read("scripts/nexus-release.env.example");
    let r = run("");
    expect(r.rc).toBe(3);
    expect(r.err).toContain("GITLAB_URL is not set");
    r = run(example + "\nGITLAB_TOKEN=x\n");
    expect(r.err).toContain("GITLAB_URL still holds a template value (https://gitlab.example.com)");
    r = run(example.replace(/^GITLAB_URL=.*$/m, "GITLAB_URL=https://git.internal") + "\nGITLAB_TOKEN=x\n");
    expect(r.err).toContain("PROJECT_ID still holds a template value (your-group%2Fnexus)");
    const full = example
      .replace(/^GITLAB_URL=.*$/m, "GITLAB_URL=https://git.internal")
      .replace(/^PROJECT_ID=.*$/m, "PROJECT_ID=g%2Fnexus")
      .replace(/^GITLAB_PROJECT_PATH=.*$/m, "GITLAB_PROJECT_PATH=g/nexus");
    r = run(full + "\nGITLAB_TOKEN=x\n");
    expect(r.err).toContain("PROD_HOST still holds a template value (nexus.example.com)");
    r = run(full.replace(/^PROD_HOST=.*$/m, "PROD_HOST=prod.internal"));
    expect(r.err).toContain("GITLAB_TOKEN is not set");
    expect(r.err.match(/\[FAILED\]/g)).toHaveLength(1);
    // RELEASING.md lists every required variable
    const releasing = read("RELEASING.md");
    for (const v of ["GITLAB_URL", "PROJECT_ID", "GITLAB_PROJECT_PATH", "GITLAB_TOKEN", "PROD_HOST", "PROD_RELEASE_USER"]) {
      expect(releasing, v).toContain(`| \`${v}\` |`);
    }
  });
});
