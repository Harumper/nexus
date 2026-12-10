import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";

// INSTALL-4b — a compromised backend serves the binary AND could serve the
// install script: the command takes install-agent.sh from the GitHub Release of
// the version (sha256 checked, shown in the UI and the README), the script carries
// the project key and verifies the binary (the only thing still served by the
// backend) BEFORE any change on the host — minisign if present, else OpenSSL.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const install = read("scripts/install-agent.sh");

const db = vi.hoisted(() => ({
  bootstrapToken: { findFirst: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn(), create: vi.fn() },
}));
vi.mock("../../src/services/database.js", () => ({ prisma: db }));
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: () => {} }));

import { agentDownloadRoutes } from "../../src/routes/agent-download.js";
import { generateInstallSteps } from "../../src/services/agent-bootstrap.js";
import {
  getInstallScriptInfo,
  githubRepo,
  installScriptReadmeUrl,
  installScriptReleaseUrl,
} from "../../src/services/agent-install-script.js";

// CI: this file runs real processes / bcrypt / real timers, several seconds on a
// loaded runner — an explicit generous timeout (the default 5 s is a hang guard,
// not a performance budget).
vi.setConfig({ testTimeout: 30_000 });

// ---- minisign-format keys and signatures, made here (Ed25519, Node crypto) ----
interface Key { pub: string; sign: (data: Buffer, opts?: { alg?: "ED" | "Ed"; tc?: string; id?: Buffer }) => string }
function newKey(): Key {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pk = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const id = randomBytes(8);
  return {
    pub: Buffer.concat([Buffer.from("Ed"), id, pk]).toString("base64"),
    sign: (data, { alg = "ED", tc = "timestamp:1700000000\tfile:nexus-agent", id: sigId = id } = {}) => {
      const msg = alg === "ED" ? createHash("blake2b512").update(data).digest() : data;
      const s = sign(null, msg, privateKey);
      const g = sign(null, Buffer.concat([s, Buffer.from(tc)]), privateKey);
      return `untrusted comment: signature from test key\n${Buffer.concat([Buffer.from(alg), sigId, s]).toString("base64")}\ntrusted comment: ${tc}\n${g.toString("base64")}\n`;
    },
  };
}
// A fake amd64 ELF: magic + e_machine 0x3e at offset 18 (what elf_agent_arch reads)
function fakeElf(): Buffer {
  const b = randomBytes(4096);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]).copy(b, 0);
  Buffer.from([0x3e, 0x00]).copy(b, 18);
  return b;
}

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "nexus-4b-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

// The definitions at the top of install-agent.sh (colors, log helpers, the key,
// the verifiers, the arch helpers) — no side effect.
const defs = install.slice(install.indexOf('AGENT_USER="nexus-agent"'), install.indexOf("# ===================== Checks"));

// PATH with only the tools the verifier needs (no minisign unless added): the
// OpenSSL path is exercised whatever is installed on the machine running the tests.
function toolsDir(extra: Record<string, string> = {}): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const t of ["openssl", "base64", "od", "tr", "head", "tail", "wc", "sed", "cat", "cp", "mktemp", "rm", "grep", "cut", "dirname", "bash"]) {
    const p = execFileSync("bash", ["-c", `command -v ${t}`], { encoding: "utf8" }).trim();
    if (!existsSync(join(bin, t))) symlinkSync(p, join(bin, t));
  }
  for (const [name, body] of Object.entries(extra)) writeFileSync(join(bin, name), body, { mode: 0o755 });
  return bin;
}
function verify(file: string, sig: string, pub: string, path = toolsDir()) {
  const r = spawnSync("bash", ["-c", `set -euo pipefail\n${defs}\nverify_agent_binary "$@"`, "_", file, sig, pub], {
    encoding: "utf8", env: { PATH: path },
  });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

describe("install-agent.sh — the project key, written in the script", () => {
  it("is keys/nexus-release.pub", () => {
    const projectKey = read("keys/nexus-release.pub").split("\n").find((l) => l.startsWith("RW"));
    expect(install).toContain(`NEXUS_PROJECT_RELEASE_PUBKEY="${projectKey}"`);
  });
});

describe("binary signature check — OpenSSL path (no minisign installed)", () => {
  it("accepts a valid signature, prehashed (ED, minisign's default) and legacy (Ed)", () => {
    const k = newKey();
    const bin = join(dir, "nexus-agent");
    writeFileSync(bin, fakeElf());
    for (const alg of ["ED", "Ed"] as const) {
      writeFileSync(`${bin}.minisig`, k.sign(readFileSync(bin), { alg }));
      const r = verify(bin, `${bin}.minisig`, k.pub);
      expect(r, alg).toMatchObject({ code: 0, out: "openssl" });
    }
  });

  it("refuses a tampered binary, another key, a forged key id, an altered trusted comment, no signature", () => {
    const k = newKey(), other = newKey();
    const bin = join(dir, "nexus-agent");
    const data = fakeElf();
    writeFileSync(bin, data);
    const sig = join(dir, "s.minisig");
    const run = (s: string, pub = k.pub, file = bin) => { writeFileSync(sig, s); return verify(file, sig, pub); };

    const tampered = Buffer.from(data); tampered[100] ^= 1;
    writeFileSync(join(dir, "tampered"), tampered);
    expect(run(k.sign(data), k.pub, join(dir, "tampered"))).toMatchObject({ code: 1, err: "invalid signature (file altered, or not signed by this key)" });
    expect(run(other.sign(data)).err).toMatch(/^signed with another key \(key id [0-9a-f]{16}, expected [0-9a-f]{16}\)$/);
    // signed by another key but carrying OUR key id: the Ed25519 check refuses it
    const kid = Buffer.from(k.pub, "base64").subarray(2, 10);
    expect(run(other.sign(data, { id: kid }))).toMatchObject({ code: 1, err: "invalid signature (file altered, or not signed by this key)" });
    const good = k.sign(data).split("\n");
    good[2] = good[2].replace("file:nexus-agent", "file:something-else");
    expect(run(good.join("\n"))).toMatchObject({ code: 1, err: "invalid global signature (trusted comment altered)" });
    expect(run("garbage\n")).toMatchObject({ code: 1, err: "malformed signature file" });
    expect(verify(bin, join(dir, "absent.minisig"), k.pub)).toMatchObject({ code: 1, err: `signature file ${join(dir, "absent.minisig")} not found` });
  });

  it("neither minisign nor openssl → refused, with what to install", () => {
    const k = newKey();
    const bin = join(dir, "nexus-agent");
    writeFileSync(bin, fakeElf());
    writeFileSync(`${bin}.minisig`, k.sign(readFileSync(bin)));
    const path = toolsDir();
    rmSync(join(path, "openssl"));
    expect(verify(bin, `${bin}.minisig`, k.pub, path)).toMatchObject({
      code: 1, err: "neither minisign nor openssl is installed — apt-get install minisign (or openssl)",
    });
  });
});

describe("binary signature check — minisign preferred when installed", () => {
  it("calls minisign -V with the file, the signature and the key; its refusal is final", () => {
    const k = newKey();
    const bin = join(dir, "nexus-agent");
    writeFileSync(bin, fakeElf());
    writeFileSync(`${bin}.minisig`, k.sign(readFileSync(bin)));
    const log = join(dir, "minisign.args");
    const fake = (code: number) => toolsDir({ minisign: `#!/bin/bash\necho "$@" > ${log}\n[ ${code} = 0 ] || echo "Signature verification failed" >&2\nexit ${code}\n` });
    expect(verify(bin, `${bin}.minisig`, k.pub, fake(0))).toMatchObject({ code: 0, out: "minisign" });
    expect(readFileSync(log, "utf8").trim()).toBe(`-V -q -m ${bin} -x ${bin}.minisig -P ${k.pub}`);
    // minisign says no → refused, OpenSSL is NOT tried as a second chance
    expect(verify(bin, `${bin}.minisig`, k.pub, fake(1))).toMatchObject({ code: 1, err: "minisign: Signature verification failed" });
  });
});

describe("install-agent.sh — the binary is verified BEFORE any change on the host", () => {
  const at = (s: string) => { const i = install.indexOf(s); expect(i, s).toBeGreaterThan(-1); return i; };
  const block = install.slice(at('SRC_BINARY="$AGENT_BINARY"'), at('info "Architecture: $UNAME_M ($AGENT_ARCH)"'));

  it("after the uninstall branch and the OS gate, before the first host change", () => {
    const check = at('verify_agent_binary "$STAGED_BINARY"');
    expect(check).toBeGreaterThan(at('OS_REASON="$(unsupported_os_reason)"'));
    expect(check).toBeGreaterThan(at('if [ "$MODE" = "uninstall" ]; then'));
    expect(check).toBeLessThan(at("# ===================== 0. Stop the agent if it is already running"));
    // what step 3 installs is the verified copy, nothing else
    const step3 = install.slice(at("# ===================== 3. Install the binary"), at("# ===================== 4. Configuration file"));
    expect(step3).toContain('cp "$STAGED_BINARY" "$BIN_PATH"');
    expect(step3).not.toMatch(/cp "\$AGENT_BINARY"|cp "\.\/nexus-agent"|docker cp/);
    // no binary + not a refresh of an enrolled agent → refused before any change
    expect(at('if [ -z "$STAGED_BINARY" ] && { [ "$HAS_LOCAL_IDENTITY" = false ] || [ ! -f "$BIN_PATH" ]; }; then'))
      .toBeLessThan(at("# ===================== 0. Stop the agent if it is already running"));
  });

  // The real block, run: AGENT_ARCH as on an x86_64 host.
  function stage(args: { binary: string; sig?: string; pub?: string; allowUnsigned?: boolean }, path = toolsDir()) {
    const script = `set -euo pipefail
${defs}
UNAME_M=x86_64; AGENT_ARCH=amd64
AGENT_BINARY=${JSON.stringify(args.binary)}; BINARY_SIGNATURE=${JSON.stringify(args.sig ?? "")}
VERIFY_PUBKEY=${JSON.stringify(args.pub ?? "")}; VERIFY_PUBKEY_SOURCE="test key"
ALLOW_UNSIGNED_BINARY=${args.allowUnsigned ? "true" : "false"}
${block}
echo "STAGED_SHA=$(od -An -tx1 -v "$STAGED_BINARY" | tr -d ' \\n' | head -c 64)"
echo "STAGED_IN=$(dirname "$STAGED_BINARY")"`;
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8", cwd: dir, env: { PATH: path } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  }

  it("valid signature → the verified copy is staged; tampered binary or bad signature → exit 1, nothing installed", () => {
    const k = newKey(), other = newKey();
    const bin = join(dir, "nexus-agent");
    const data = fakeElf();
    writeFileSync(bin, data);
    writeFileSync(`${bin}.minisig`, k.sign(data));

    const ok = stage({ binary: bin, pub: k.pub });
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("Agent binary signature verified (openssl, test key).");
    expect(ok.out).toContain(`STAGED_SHA=${data.subarray(0, 32).toString("hex")}`);
    expect(ok.out).not.toContain(`STAGED_IN=${dir}`); // a root-owned temp dir, not next to the download

    const tampered = Buffer.from(data); tampered[200] ^= 1;
    writeFileSync(bin, tampered);
    const bad = stage({ binary: bin, pub: k.pub });
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("Agent binary REFUSED: invalid signature (file altered, or not signed by this key)");
    expect(bad.err).toContain("Nothing was installed.");
    expect(bad.out).not.toContain("STAGED_SHA");

    writeFileSync(bin, data);
    writeFileSync(`${bin}.minisig`, other.sign(data));
    expect(stage({ binary: bin, pub: k.pub }).err).toContain("Agent binary REFUSED: signed with another key");

    // --binary-signature: another file than <binary>.minisig
    writeFileSync(join(dir, "elsewhere.minisig"), k.sign(data));
    expect(stage({ binary: bin, sig: join(dir, "elsewhere.minisig"), pub: k.pub }).code).toBe(0);
  });

  it("--allow-unsigned-binary skips the check with a warning; a missing --binary is refused", () => {
    const bin = join(dir, "nexus-agent");
    writeFileSync(bin, fakeElf());
    const r = stage({ binary: bin, allowUnsigned: true });
    expect(r.code).toBe(0);
    expect(r.out).toContain("--allow-unsigned-binary: " + bin + " is installed WITHOUT signature check");
    const missing = stage({ binary: join(dir, "nope") });
    expect(missing.code).toBe(1);
    expect(missing.err).toContain(`Binary not found: ${join(dir, "nope")} — nothing was installed.`);
  });

  it("--pubkey-file, --binary-signature and --allow-unsigned-binary are parsed; the generated commands never add --allow-unsigned-binary", () => {
    expect(install).toContain("--pubkey-file)");
    expect(install).toContain("VERIFY_PUBKEY=\"$(grep -m1 -E '^RW[A-Za-z0-9+/]{54}$' \"$2\" || true)\"");
    expect(install).toContain('--binary-signature) BINARY_SIGNATURE="$2";  shift 2 ;;');
    expect(install).toContain('--allow-unsigned-binary)');
    expect(read("backend/src/services/agent-bootstrap.ts")).not.toContain("--allow-unsigned-binary");
  });

  it("no `| grep -q` / `tail | head` in the new code (SIGPIPE under pipefail)", () => {
    expect(defs).not.toMatch(/\|\s*grep -q/);
    expect(defs).not.toMatch(/tail -c \+\d+ [^|\n]*\|\s*head/);
  });
});

describe("generated command — signature then binary (step 1), script from GitHub + sha256 (step 2)", () => {
  const base = {
    machineId: "m", machineName: "n", enrollmentToken: "e", backendPublicKey: "P",
    binaryToken: "BTOK", scriptToken: "STOK", backendUrl: "https://nexus.mydomain.fr",
  };
  const scriptBody = "#!/bin/bash\necho real install-agent.sh\n";
  const released = {
    sha256: sha(scriptBody), version: "1.2.3",
    releaseUrl: installScriptReleaseUrl("1.2.3", "Harumper/nexus"), readmeUrl: installScriptReadmeUrl("1.2.3", "Harumper/nexus"),
  };

  it("step 1: the signature first (same token, peeked by the server), then the binary", () => {
    const step1 = generateInstallSteps({ ...base, installScript: released })[0].command;
    const sig = step1.indexOf('curl -fSL "https://nexus.mydomain.fr/api/agents/download/signature?arch=$NEXUS_ARCH&token=BTOK" -o /tmp/nexus-agent.minisig');
    const bin = step1.indexOf('curl -fSL "https://nexus.mydomain.fr/api/agents/download?arch=$NEXUS_ARCH&token=BTOK" -o /tmp/nexus-agent');
    expect(sig).toBeGreaterThan(-1);
    expect(bin).toBeGreaterThan(sig);
    expect(step1).toContain("sudo rm -f /tmp/nexus-agent /tmp/nexus-agent.minisig");
  });

  // step 2, run for real: curl stubbed per URL (content, or a network failure)
  function runStep2(cmd: string, responses: Record<string, string | null>) {
    const target = join(dir, "install-agent.sh");
    const log = join(dir, "curl.log");
    const stub = `sudo() { "$@"; }
curl() { local url="" out=""; while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; --max-time) shift 2 ;; -*) shift ;; *) url="$1"; shift ;; esac; done
  echo "$url" >> ${JSON.stringify(log)}
  case "$url" in
${Object.entries(responses).map(([u, body], i) => {
    if (body === null) return `    ${JSON.stringify(u)}) return 6 ;;`;
    writeFileSync(join(dir, `resp-${i}`), body);
    return `    ${JSON.stringify(u)}) cat ${JSON.stringify(join(dir, `resp-${i}`))} > "$out" ;;`;
  }).join("\n")}
    *) return 22 ;;
  esac; }
`;
    const r = spawnSync("bash", ["-c", stub + cmd.replaceAll("/tmp/install-agent.sh", target)], { encoding: "utf8" });
    const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    const exists = existsSync(target);
    return { err: r.stderr, calls, exists, executable: exists && (statSync(target).mode & 0o100) !== 0 };
  }
  const GH = "https://github.com/Harumper/nexus/releases/download/v1.2.3/install-agent.sh";
  const SRV = "https://nexus.mydomain.fr/api/agents/install-script?token=STOK";

  it("GitHub Release reachable, right sha256 → ready, the server's script token is not spent", () => {
    const step2 = generateInstallSteps({ ...base, installScript: released })[1].command;
    const r = runStep2(step2, { [GH]: scriptBody, [SRV]: scriptBody });
    expect(r.calls).toEqual([GH]);
    expect(r.executable).toBe(true);
    expect(r.err).not.toContain("WARNING");
  });

  it("GitHub unreachable → explicit warning, the server's copy, the SAME sha256 checked", () => {
    const step2 = generateInstallSteps({ ...base, installScript: released })[1].command;
    let r = runStep2(step2, { [GH]: null, [SRV]: scriptBody });
    expect(r.calls).toEqual([GH, SRV]);
    expect(r.err).toContain("WARNING: GitHub Release v1.2.3 unreachable — falling back to the copy served by this Nexus server (the same sha256 is checked below). This command comes from that server too: if it may be compromised, compare the sha256 below with the one in https://github.com/Harumper/nexus/blob/v1.2.3/README.md before running step 3.");
    expect(r.executable).toBe(true);
    // the fallback serves another script → removed, never made executable
    r = runStep2(step2, { [GH]: null, [SRV]: scriptBody + "evil\n" });
    expect(r.exists).toBe(false);
    expect(r.err).toContain(`install-agent.sh does NOT have sha256 ${released.sha256} — removed, do not run it`);
  });

  it("GitHub serves a different script → removed, and NO fallback to the server", () => {
    const step2 = generateInstallSteps({ ...base, installScript: released })[1].command;
    const r = runStep2(step2, { [GH]: scriptBody + "x", [SRV]: scriptBody });
    expect(r.calls).toEqual([GH]);
    expect(r.exists).toBe(false);
    expect(r.err).toContain("does NOT have sha256");
  });

  it("a -dev server (no Release) → the server's copy, with a warning, sha256 checked", () => {
    const dev = {
      sha256: sha(scriptBody), version: "1.2.3-dev+abc1234",
      releaseUrl: installScriptReleaseUrl("1.2.3-dev+abc1234", "Harumper/nexus"), readmeUrl: installScriptReadmeUrl("1.2.3-dev+abc1234", "Harumper/nexus"),
    };
    expect(dev.releaseUrl).toBeNull();
    const step2 = generateInstallSteps({ ...base, installScript: dev })[1].command;
    expect(step2).not.toContain("releases/download");
    let r = runStep2(step2, { [SRV]: scriptBody });
    expect(r.calls).toEqual([SRV]);
    expect(r.err).toContain("WARNING: Nexus 1.2.3-dev+abc1234 has no published GitHub Release — install-agent.sh comes from this Nexus server, like this command: if the server may be compromised, compare the sha256 below with the one in https://github.com/Harumper/nexus#enroll-an-agent (or the source you trust) before running step 3.");
    expect(r.executable).toBe(true);
    r = runStep2(step2, { [SRV]: "tampered" });
    expect(r.exists).toBe(false);
  });

  it("only a released version (X.Y.Z, X.Y.Z-rc.N) has a GitHub URL; the real script's sha256 by default", () => {
    expect(installScriptReleaseUrl("0.3.0")).toBe("https://github.com/Harumper/nexus/releases/download/v0.3.0/install-agent.sh");
    expect(installScriptReleaseUrl("0.3.0-rc.2")).toBe("https://github.com/Harumper/nexus/releases/download/v0.3.0-rc.2/install-agent.sh");
    for (const v of ["0.3.0-dev", "0.3.0-dev+abc1234", "dev", "", "0.3", "v0.3.0", "0.3.0/../x"]) expect(installScriptReleaseUrl(v), v).toBeNull();
    const info = getInstallScriptInfo(join(ROOT, "scripts/install-agent.sh"), "0.3.0")!;
    expect(info.sha256).toBe(sha(install));
    const step2 = generateInstallSteps({ ...base, installScript: info })[1].command;
    expect(step2).toContain(`echo "${sha(install)}  /tmp/install-agent.sh" | sha256sum -c -`);
  });

  it("step 3: --pubkey-file only when the operator signs its own builds (NEXUS_RELEASE_PUBKEY)", () => {
    const saved = process.env.NEXUS_RELEASE_PUBKEY;
    try {
      delete process.env.NEXUS_RELEASE_PUBKEY;
      expect(generateInstallSteps({ ...base, installScript: released })[2].command).not.toContain("--pubkey-file");
      process.env.NEXUS_RELEASE_PUBKEY = "RW" + "A".repeat(54);
      const run = generateInstallSteps({ ...base, installScript: released })[2].command;
      expect(run).toContain("--release-pubkey-file /tmp/nexus-release.pub \\\n  --pubkey-file /tmp/nexus-release.pub");
      expect(run).toContain("RW" + "A".repeat(54));
    } finally {
      if (saved === undefined) delete process.env.NEXUS_RELEASE_PUBKEY; else process.env.NEXUS_RELEASE_PUBKEY = saved;
    }
  });
});

describe("GET /api/agents/download/signature", () => {
  const saved = process.env.NEXUS_AGENT_RELEASE_DIR;
  afterEach(() => {
    if (saved === undefined) delete process.env.NEXUS_AGENT_RELEASE_DIR; else process.env.NEXUS_AGENT_RELEASE_DIR = saved;
    vi.clearAllMocks();
  });
  async function app() {
    const a = Fastify();
    await a.register(agentDownloadRoutes);
    return a;
  }
  function release(withSig: boolean) {
    const r = join(dir, "release");
    mkdirSync(join(r, "amd64"), { recursive: true });
    writeFileSync(join(r, "amd64", "nexus-agent"), "BINARY");
    if (withSig) writeFileSync(join(r, "amd64", "nexus-agent.minisig"), "SIG-amd64");
    process.env.NEXUS_AGENT_RELEASE_DIR = r;
  }

  it("serves the .minisig with the install token WITHOUT claiming it; the binary download then claims it", async () => {
    release(true);
    db.bootstrapToken.findFirst.mockResolvedValue({ id: "t1" });
    db.bootstrapToken.updateMany.mockResolvedValue({ count: 1 });
    db.bootstrapToken.findUnique.mockResolvedValue({ machineId: "m1" });
    const a = await app();
    const s = await a.inject({ url: "/api/agents/download/signature?arch=amd64&token=T" });
    expect(s.statusCode).toBe(200);
    expect(s.body).toBe("SIG-amd64");
    expect(db.bootstrapToken.updateMany).not.toHaveBeenCalled();
    const b = await a.inject({ url: "/api/agents/download?arch=amd64&token=T" });
    expect(b.statusCode).toBe(200);
    expect(db.bootstrapToken.updateMany).toHaveBeenCalledTimes(1);
  });

  it("no signature on the server → 503, token untouched; invalid token → 401; bad arch → 400", async () => {
    release(false);
    db.bootstrapToken.findFirst.mockResolvedValue({ id: "t1" });
    const a = await app();
    const s = await a.inject({ url: "/api/agents/download/signature?arch=amd64&token=T" });
    expect(s.statusCode).toBe(503);
    expect(s.json().error).toContain("refusing to hand out an unsigned binary");
    expect(db.bootstrapToken.updateMany).not.toHaveBeenCalled();
    db.bootstrapToken.findFirst.mockResolvedValue(null);
    expect((await a.inject({ url: "/api/agents/download/signature?arch=amd64&token=T" })).statusCode).toBe(401);
    expect((await a.inject({ url: "/api/agents/download/signature?arch=mips&token=T" })).statusCode).toBe(400);
    expect((await a.inject({ url: "/api/agents/download/signature?arch=amd64" })).statusCode).toBe(400);
  });
});

describe("release.pub = the key that verified the binary (no upgrade key from the server)", () => {
  const at = (x: string) => { const i = install.indexOf(x); expect(i, x).toBeGreaterThan(-1); return i; };
  const checkStart = at('if [ -n "$RELEASE_PUBKEY" ]; then\n    RELEASE_KEYS=');
  const check = install.slice(checkStart, install.indexOf("\nfi\n", checkStart) + 4);
  const projectKey = read("keys/nexus-release.pub").split("\n").find((l) => l.startsWith("RW"))!;

  it("checked before any change on the host", () => {
    expect(checkStart).toBeLessThan(at("# ===================== 0. Stop the agent if it is already running"));
    expect(checkStart).toBeGreaterThan(at('verify_agent_binary "$STAGED_BINARY"'));
  });

  function runCheck(releasePubkey: string, verifyPubkey = projectKey) {
    // values through the environment (a JSON string in bash would keep "\n" literal)
    const r = spawnSync("bash", ["-c", `set -euo pipefail\n${defs}\nRELEASE_PUBKEY="$RP"\nVERIFY_PUBKEY="$VP"; VERIFY_PUBKEY_SOURCE="project key"\n${check}\necho PASSED`], {
      encoding: "utf8", env: { PATH: process.env.PATH, RP: releasePubkey, VP: verifyPubkey },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  }

  it("the file the command writes (keys/nexus-release.pub, with its comment) is accepted; anything else refused", () => {
    const okRun = runCheck(read("keys/nexus-release.pub")); expect(okRun.err).toBe(""); expect(okRun).toMatchObject({ code: 0, out: "PASSED\n" });
    expect(runCheck("")).toMatchObject({ code: 0 }); // no --release-pubkey-file: nothing to check
    const other = newKey().pub;
    for (const [name, content] of [
      ["another key", `untrusted comment: x\n${other}\n`],
      ["the right key plus another", `${projectKey}\n${other}\n`],
      ["no key at all", "untrusted comment: nothing\n"],
    ]) {
      const r = runCheck(content);
      expect(r.code, name).toBe(1);
      expect(r.err, name).toContain("--release-pubkey-file must hold exactly the key the binary is verified against — the project key (" + projectKey + ")");
      expect(r.err, name).toContain("Nothing was installed.");
    }
    // operator-signed build: the same file for --pubkey-file and --release-pubkey-file
    expect(runCheck(`untrusted comment: op\n${other}\n`, other).code).toBe(0);
  });

  it("release.pub is written from VERIFY_PUBKEY (never from the command's file); an existing pin is kept", () => {
    const w = install.slice(at('RELEASE_PUBKEY_FILE="$CONFIG_DIR/release.pub"'), at("# Accept-list DEDICATED to script signing"));
    expect(w).toContain(`printf 'untrusted comment: Nexus release key (%s)\\n%s\\n' "$VERIFY_PUBKEY_SOURCE" "$VERIFY_PUBKEY" > "$RELEASE_PUBKEY_FILE"`);
    expect(w).not.toContain('"$RELEASE_PUBKEY" >');
    const run = (pre: string) => {
      const cfg = join(dir, "etc-nexus");
      mkdirSync(cfg, { recursive: true });
      if (pre) writeFileSync(join(cfg, "release.pub"), pre);
      spawnSync("bash", ["-c", `set -euo pipefail\n${defs}\nchown() { :; }\nCONFIG_DIR=${JSON.stringify(cfg)}\nRELEASE_PUBKEY="RWsomethingelse"\nVERIFY_PUBKEY=${JSON.stringify(projectKey)}; VERIFY_PUBKEY_SOURCE="project key"\n${w}`], { encoding: "utf8" });
      const out = readFileSync(join(cfg, "release.pub"), "utf8");
      rmSync(cfg, { recursive: true, force: true });
      return out;
    };
    expect(run("")).toBe(`untrusted comment: Nexus release key (project key)\n${projectKey}\n`);
    expect(run("PINNED-OUT-OF-BAND\n")).toBe("PINNED-OUT-OF-BAND\n");
    // the agent's loader skips "untrusted comment:" lines
    expect(read("agent/internal/security/minisign_verify.go")).toContain('strings.HasPrefix(line, "untrusted comment:")');
  });
});

describe("NEXUS_GITHUB_REPO — the repository whose Releases the command uses (forks)", () => {
  it("default Harumper/nexus; a fork's owner/name; anything else → no GitHub URL (never another repo)", () => {
    expect(githubRepo(undefined)).toBe("Harumper/nexus");
    expect(githubRepo("  ")).toBe("Harumper/nexus");
    expect(githubRepo("acme/nexus-fork")).toBe("acme/nexus-fork");
    expect(installScriptReleaseUrl("0.3.0", githubRepo("acme/nexus-fork"))).toBe("https://github.com/acme/nexus-fork/releases/download/v0.3.0/install-agent.sh");
    expect(installScriptReadmeUrl("0.3.0", "acme/nexus-fork")).toBe("https://github.com/acme/nexus-fork/blob/v0.3.0/README.md");
    for (const bad of ["acme", "acme/nexus/x", "https://github.com/acme/nexus", "acme/$(id)", "acme/..", 'a"b/c']) {
      expect(githubRepo(bad), bad).toBeNull();
      expect(installScriptReleaseUrl("0.3.0", githubRepo(bad)), bad).toBeNull();
    }
    const saved = process.env.NEXUS_GITHUB_REPO;
    try {
      process.env.NEXUS_GITHUB_REPO = "acme/nexus-fork";
      expect(getInstallScriptInfo(join(ROOT, "scripts/install-agent.sh"), "0.3.0")!.releaseUrl).toContain("github.com/acme/nexus-fork/");
    } finally {
      if (saved === undefined) delete process.env.NEXUS_GITHUB_REPO; else process.env.NEXUS_GITHUB_REPO = saved;
    }
  });

  it("declared in docker-compose.yml and .env.example", () => {
    expect(read("docker-compose.yml")).toContain("NEXUS_GITHUB_REPO: ${NEXUS_GITHUB_REPO:-}");
    expect(read(".env.example")).toContain("# NEXUS_GITHUB_REPO=");
  });
});

describe("what 4b protects and does NOT protect — said in THREAT-MODEL, the UI, the warning", () => {
  it("THREAT-MODEL: §5.1 install + §6.7 (backend compromised before the command is generated)", () => {
    const tm = read("THREAT-MODEL.md");
    expect(tm).toContain("#### Install — script from GitHub, binary verified before any change (INSTALL-4b)");
    expect(tm).toContain("### 6.7 Install from a backend that is already compromised");
    expect(tm).toMatch(/README of the version on GitHub/);
    expect(tm.indexOf("### 6.6")).toBeLessThan(tm.indexOf("### 6.7"));
  });

  it("UI: limits + the independent anchor (README sha256 on GitHub), shown as text, not a link", () => {
    const page = read("frontend/src/pages/MachineEnroll.tsx");
    expect(page).toContain('{t("scriptTrust.limits")}');
    expect(page).toContain("{installScript.readmeUrl}</code>");
    for (const lang of ["fr", "en"]) {
      const j = JSON.parse(read(`frontend/src/i18n/locales/${lang}/enroll.json`)).scriptTrust;
      expect(j.limits, lang).toMatch(lang === "fr" ? /déjà compromis/ : /already compromised/);
      expect(j.anchor, lang).toMatch(/README/);
      expect(j.compare, lang).toBeUndefined();
    }
  });
});

describe("sha256 of install-agent.sh: README, GitHub Release, UI", () => {
  it("the README shows the sha256 of THIS install-agent.sh", () => {
    expect(read("README.md")).toContain("install-agent.sh sha256  " + sha(install));
  });

  it("publish-ghcr puts install-agent.sh (and its sha256) in the GitHub Release", () => {
    const lib = read("scripts/ci-release-lib.sh");
    const body = lib.slice(lib.indexOf("\npublish_ghcr() ("), lib.indexOf("\n)\n", lib.indexOf("\npublish_ghcr() (")));
    const at = (x: string) => { const i = body.indexOf(x); expect(i, x).toBeGreaterThan(-1); return i; };
    expect(at('cp scripts/install-agent.sh "$a/install-agent.sh"')).toBeLessThan(at('github_release "$tag"'));
    expect(body).toContain('(cd "$a" && sha256sum install-agent.sh install.sh docker-compose.release.yml >> SHA256SUMS)');
    expect(body).toContain("`install-agent.sh` sha256: `%s`");
  });

  it("the UI shows the source and the sha256 (fr + en)", () => {
    const page = read("frontend/src/pages/MachineEnroll.tsx");
    expect(page).toContain("<ScriptTrust bootstrap={bootstrap} />");
    expect(page).toContain("{installScript.sha256}");
    for (const lang of ["fr", "en"]) {
      const j = JSON.parse(read(`frontend/src/i18n/locales/${lang}/enroll.json`)).scriptTrust;
      for (const k of ["title", "github", "server", "limits", "anchor", "binaryProject", "binaryOperator"]) expect(j[k], `${lang}.${k}`).toBeTruthy();
    }
    const routes = read("backend/src/routes/machines.ts");
    expect(routes).toContain("installScript,\n    binaryKey: operatorReleasePubKey() ? \"operator\" : \"project\",");
  });
});

