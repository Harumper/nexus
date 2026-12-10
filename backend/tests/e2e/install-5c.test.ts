import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// CI: this file runs real processes / bcrypt / real timers, several seconds on a
// loaded runner — an explicit generous timeout (the default 5 s is a hang guard,
// not a performance budget).
vi.setConfig({ testTimeout: 30_000 });

// INSTALL-5c — scripts/install.sh: checks, compose file of the version checked
// against the Release's SHA256SUMS, .env (600, 4 secrets, URLs from --host,
// KEPT on a re-run), pull/up/healthy, FIRST-RUN token. Run for real with a fake
// `docker` and `ss` on PATH and the Release served over file://.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const INSTALL = join(ROOT, "scripts/install.sh");
const COMPOSE = read("docker-compose.release.yml");
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "nexus-5c-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function release(compose = COMPOSE, sums?: string) {
  const r = join(dir, "release");
  mkdirSync(r, { recursive: true });
  writeFileSync(join(r, "docker-compose.release.yml"), compose);
  writeFileSync(join(r, "SHA256SUMS"), sums ?? `${"1".repeat(64)}  nexus-agent-linux-amd64\n${sha(COMPOSE)}  docker-compose.release.yml\n`);
  return `file://${r}`;
}

function fakeBin(opts: { info?: boolean; compose?: string; health?: string; busy?: string[]; ps?: string } = {}) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(dir, "docker.log");
  writeFileSync(join(bin, "docker"), `#!/bin/bash
echo "$*" >> ${JSON.stringify(log)}
case "$1" in
  info) ${opts.info === false ? "exit 1" : "exit 0"} ;;
  ps) printf '%s' ${JSON.stringify(opts.ps ?? "")} ;;
  inspect) echo ${JSON.stringify(opts.health ?? "healthy")} ;;
  logs) printf '%s\\n' "boot" "║  install token:                                                      ║" "║    OLDTOKENOLDTOKENOLDTOKEN0000                                  ║" "║  install token:                                                      ║" "║    ${TOKEN}                                  ║" ;;
  compose)
    if [ "$2" = version ]; then echo ${JSON.stringify(opts.compose ?? "2.29.1")}; fi ;;
esac
exit 0
`, { mode: 0o755 });
  writeFileSync(join(bin, "ss"), `#!/bin/bash
for p in ${(opts.busy ?? []).join(" ")}; do [ "$2" = "sport = :$p" ] && echo "LISTEN 0 4096 0.0.0.0:$p 0.0.0.0:*"; done
exit 0
`, { mode: 0o755 });
  return { bin, log };
}

function install(args: string[], opts: Parameters<typeof fakeBin>[0] = {}, releaseUrl = release()) {
  const { bin, log } = fakeBin(opts);
  const r = spawnSync("bash", [INSTALL, "--yes", "--dir", join(dir, "nexus"), "--release-url", releaseUrl, ...args], {
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, NEXUS_INSTALL_HEALTH_TIMEOUT: "2" },
  });
  return { code: r.status, out: r.stdout, err: r.stderr, docker: existsSync(log) ? readFileSync(log, "utf8") : "" };
}
const envOf = () => readFileSync(join(dir, "nexus", ".env"), "utf8");
const envVal = (k: string) => (envOf().match(new RegExp(`^${k}=(.*)$`, "m")) || [])[1];

describe("install.sh — a fresh install", () => {
  it("compose file checked and installed, .env 600 with 4 distinct secrets and the URLs from --host, then pull/up/healthy and the token", () => {
    const r = install(["--host", "nexus.lan"]);
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(join(dir, "nexus", "docker-compose.release.yml"), "utf8")).toBe(COMPOSE);
    expect(statSync(join(dir, "nexus", ".env")).mode & 0o777).toBe(0o600);
    const secrets = ["POSTGRES_PASSWORD", "JWT_SECRET", "ECDSA_MASTER_SECRET", "METRICS_TOKEN"].map(envVal);
    for (const s of secrets) expect(s).toMatch(/^[0-9a-f]{48,64}$/);
    expect(new Set(secrets).size).toBe(4);
    expect(envVal("FRONTEND_URL")).toBe("https://nexus.lan:26033");
    expect(envVal("AGENT_BACKEND_URL")).toBe("https://nexus.lan:26033");
    expect(envVal("NEXUS_VERSION")).toBe(JSON.parse(read("backend/package.json")).version);
    expect(r.docker).toMatch(/compose -f docker-compose.release.yml pull --quiet\ncompose -f docker-compose.release.yml up -d/);
    expect(r.out).toContain("Open: https://nexus.lan:26033");
    expect(r.out).toContain(`  ${TOKEN}\n`); // the LAST token printed
    expect(r.out).not.toContain("OLDTOKEN");
  });

  it("--https-port 443 → URLs without a port; --version picks the release", () => {
    const r = install(["--host", "10.0.0.5", "--https-port", "443", "--http-port", "80", "--version", "1.2.3-rc.1", "--no-start"]);
    expect(r.code, r.err).toBe(0);
    expect(envVal("FRONTEND_URL")).toBe("https://10.0.0.5");
    expect(envVal("NEXUS_VERSION")).toBe("1.2.3-rc.1");
    expect(r.docker).not.toContain("compose -f"); // --no-start
  });
});

describe("install.sh — re-run", () => {
  it(".env is KEPT byte for byte (secrets, URLs, version), the stack is brought up again", () => {
    expect(install(["--host", "nexus.lan"]).code).toBe(0);
    const before = envOf();
    const r = install(["--host", "other.lan"], { ps: "nexus-frontend\n" });
    expect(r.code, r.err).toBe(0);
    expect(envOf()).toBe(before);
    expect(r.out).toContain(".env exists: KEPT as is");
    expect(r.out).toContain("Open: https://nexus.lan:26033");
  });

  it("an installer of another version than the kept .env's is refused before any change (UPGRADING.md: change NEXUS_VERSION first)", () => {
    expect(install(["--host", "nexus.lan"]).code).toBe(0);
    const v = JSON.parse(read("backend/package.json")).version;
    const composePath = join(dir, "nexus", "docker-compose.release.yml");
    writeFileSync(composePath, "# the running version's compose file\n");
    const before = envOf();
    rmSync(join(dir, "docker.log"), { force: true });
    const r = install(["--version", "9.9.9"], { ps: "nexus-frontend\n" });
    expect(r.code).toBe(1);
    expect(r.err).toContain(`.env runs NEXUS_VERSION=${v}, this would install 9.9.9 — nothing changed`);
    expect(r.err).toContain("set NEXUS_VERSION=9.9.9");
    expect(envOf()).toBe(before);
    expect(readFileSync(composePath, "utf8")).toBe("# the running version's compose file\n");
    expect(r.docker).not.toMatch(/compose -f docker-compose.release.yml (pull|up)/);
  });

  it("after NEXUS_VERSION is changed in .env, the installer of that version upgrades: its compose file, pull, up", () => {
    expect(install(["--host", "nexus.lan"]).code).toBe(0);
    const envPath = join(dir, "nexus", ".env");
    const v = JSON.parse(read("backend/package.json")).version;
    writeFileSync(envPath, readFileSync(envPath, "utf8").replace(`NEXUS_VERSION=${v}`, "NEXUS_VERSION=9.9.9"));
    rmSync(join(dir, "docker.log"), { force: true });
    const r = install(["--version", "9.9.9"], { ps: "nexus-frontend\n" });
    expect(r.code, r.err).toBe(0);
    expect(r.docker).toMatch(/compose -f docker-compose.release.yml pull --quiet\ncompose -f docker-compose.release.yml up -d/);
  });

  it("a re-run checks the ports of the KEPT .env, not the defaults", () => {
    expect(install(["--host", "nexus.lan", "--https-port", "28733", "--http-port", "28732", "--backend-port", "28731", "--no-start"]).code).toBe(0);
    const r = install([], { busy: ["28733"] }); // stack not running, its port taken
    expect(r.code).toBe(1);
    expect(r.err).toContain("port 28733 is already in use");
  });

  it("the token is read from the CURRENT boot only (earlier boots printed tokens no longer valid)", () => {
    const r = install(["--host", "nexus.lan"]);
    expect(r.docker).toMatch(/inspect -f \{\{\.State\.StartedAt\}\} nexus-backend\nlogs --since healthy nexus-backend/);
  });

  it("an incomplete existing .env is refused, never rewritten", () => {
    mkdirSync(join(dir, "nexus"), { recursive: true });
    writeFileSync(join(dir, "nexus", ".env"), "NEXUS_VERSION=1.0.0\nJWT_SECRET=x\n");
    const r = install(["--version", "1.0.0"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/lacks: POSTGRES_USER POSTGRES_PASSWORD ECDSA_MASTER_SECRET FRONTEND_URL/);
    expect(envOf()).toBe("NEXUS_VERSION=1.0.0\nJWT_SECRET=x\n");
  });
});

describe("install.sh — refusals, before anything is changed", () => {
  const untouched = () => expect(existsSync(join(dir, "nexus"))).toBe(false);

  it("compose file not matching the Release's SHA256SUMS, or not listed", () => {
    let r = install(["--host", "nexus.lan"], {}, release(COMPOSE + "\n# tampered\n"));
    expect(r.code).toBe(1);
    expect(r.err).toContain("does NOT match the SHA256SUMS of v");
    untouched();
    r = install(["--host", "nexus.lan"], {}, release(COMPOSE, `${"1".repeat(64)}  something-else\n`));
    expect(r.err).toContain("does not list docker-compose.release.yml");
    untouched();
  });

  it("Docker unreachable, Compose v1, a busy port", () => {
    let r = install(["--host", "nexus.lan"], { info: false });
    expect(r.err).toContain("cannot talk to the Docker daemon");
    r = install(["--host", "nexus.lan"], { compose: "1.29.2" });
    expect(r.err).toContain("Docker Compose v2 is required");
    r = install(["--host", "nexus.lan"], { busy: ["26033"] });
    expect(r.err).toContain("port 26033 is already in use");
    untouched();
  });

  it("bad host, placeholder host, missing host, bad ports, bad version", () => {
    for (const [args, msg] of [
      [["--host", "nexus_lan"], "is not a DNS name or an IPv4 address"],
      [["--host", "300.1.1.1"], "is not a valid IPv4 address"],
      [["--host", "nexus.example.com"], "is a documentation placeholder"],
      [[], "--host is required"],
      [["--host", "a.lan", "--https-port", "26032"], "the three ports must differ"],
      [["--host", "a.lan", "--http-port", "70000"], "invalid port '70000'"],
      [["--host", "a.lan", "--version", "latest"], "--version 'latest' is not X.Y.Z"],
    ] as Array<[string[], string]>) {
      const r = install(args);
      expect(r.code, msg).toBe(1);
      expect(r.err, msg).toContain(msg);
    }
    untouched();
  });

  it("loopback host: warned (adding machines stays disabled), not refused", () => {
    const r = install(["--host", "localhost", "--no-start"]);
    expect(r.code).toBe(0);
    expect(r.err).toContain("is a loopback address");
  });

  it("not healthy in time → fails with the states and the logs", () => {
    const r = install(["--host", "nexus.lan"], { health: "starting" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("not healthy after 2s (states: starting starting starting)");
  });
});

describe("install.sh — publication and version", () => {
  it("NEXUS_INSTALL_VERSION = backend/package.json", () => {
    const v = JSON.parse(read("backend/package.json")).version;
    expect(read("scripts/install.sh")).toContain(`NEXUS_INSTALL_VERSION="${v}"`);
  });

  it("checked by the CI tag job and by nexus-release.sh before the tag is created", () => {
    expect(read(".gitlab-ci.yml")).toContain('[ "$I" = "$V" ] || { echo "scripts/install.sh NEXUS_INSTALL_VERSION is');
    const rel = read("scripts/nexus-release.sh");
    const start = rel.indexOf('  pkg_b="$(fetch_file backend/package.json "$REF" | pkg_version)"');
    const end = rel.indexOf("  changelog=", start);
    const block = rel.slice(start, end);
    const pkgVersion = rel.split("\n").find((l) => l.startsWith("pkg_version() {"))!;
    const run = (installVersion: string) => spawnSync("bash", ["-c", `set -euo pipefail
die() { echo "DIE $*"; exit 1; }
${pkgVersion}
fetch_file() { case "$1" in
  */package.json) printf '{\\n  "name": "x",\\n  "version": "1.2.3",\\n}\\n' ;;
  scripts/install.sh) printf '#!/bin/bash\\nNEXUS_INSTALL_VERSION="%s"\\n' ${JSON.stringify(installVersion)} ;;
esac; }
REF=master
${block}
echo PASSED`], { encoding: "utf8" });
    expect(run("1.2.3").stdout).toContain("PASSED");
    expect(run("1.2.2").stdout).toContain("DIE scripts/install.sh at master: NEXUS_INSTALL_VERSION is '1.2.2', package.json is 1.2.3 — bump it too.");
  });

  it("publish-ghcr puts install.sh and docker-compose.release.yml in the Release and its SHA256SUMS, install.sh's sha256 in the notes", () => {
    const lib = read("scripts/ci-release-lib.sh");
    expect(lib).toContain('cp scripts/install.sh "$a/install.sh"');
    expect(lib).toContain('cp docker-compose.release.yml "$a/docker-compose.release.yml"');
    expect(lib).toContain("sha256sum install-agent.sh install.sh docker-compose.release.yml >> SHA256SUMS");
    expect(lib).toContain("## Install the server");
  });

  it("no `| grep -q` (SIGPIPE under pipefail)", () => {
    expect(read("scripts/install.sh")).not.toMatch(/\|\s*grep -q/);
  });
});
