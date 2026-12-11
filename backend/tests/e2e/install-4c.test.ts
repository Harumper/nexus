import { describe, it, expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateInstallSteps } from "../../src/services/agent-bootstrap.js";

// CI: this file runs real processes / bcrypt / real timers, several seconds on a
// loaded runner — an explicit generous timeout (the default 5 s is a hang guard,
// not a performance budget).
vi.setConfig({ testTimeout: 30_000 });

// INSTALL-4c — the agent supports Debian/Ubuntu (+ derivatives) only: clear
// refusal elsewhere, before any change on the host AND before the single-use
// download token is spent; the dnf/yum sudoers lines and code paths are gone.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const install = read("scripts/install-agent.sh");

// /etc/os-release samples → supported?
const SAMPLES: Array<[string, string, boolean]> = [
  ["debian 12", 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nID=debian\nVERSION_ID="12"\n', true],
  ["ubuntu 24.04", 'NAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian\n', true],
  ["linux mint", 'ID=linuxmint\nID_LIKE="ubuntu debian"\n', true],
  ["raspberry pi os", "ID=raspbian\nID_LIKE=debian\n", true],
  ["quoted upper-case", 'ID="Ubuntu"\n', true],
  ["rocky", 'ID="rocky"\nID_LIKE="rhel centos fedora"\n', false],
  ["fedora", "ID=fedora\n", false],
  ["alpine", "ID=alpine\n", false],
  ["arch", "ID=arch\n", false],
  ["look-alike", "ID=debianish\nID_LIKE=notdebian\n", false],
  ["empty", "", false],
];

const withOsRelease = (fn: (path: string, dir: string) => void) => {
  const dir = mkdtempSync(join(tmpdir(), "nexus-osr-"));
  try {
    fn(join(dir, "os-release"), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("install-agent.sh — OS gate", () => {
  const fnStart = install.indexOf("os_release_ids() {");
  const fnEnd = install.indexOf("\n}\n", install.indexOf("unsupported_os_reason() {")) + 3;
  const fns = install.slice(fnStart, fnEnd);

  it("runs after the uninstall branch, before the arch check and before ANY host change", () => {
    const gate = install.indexOf('OS_REASON="$(unsupported_os_reason)"');
    expect(gate).toBeGreaterThan(install.indexOf('if [ "$MODE" = "uninstall" ]; then')); // uninstall works anywhere
    expect(gate).toBeLessThan(install.indexOf('UNAME_M="$(uname -m)"'));
    // the first step that touches the host (stop of a running agent, then user,
    // sudoers, binary…) comes after the gate
    expect(install.indexOf("# ===================== 0. Stop the agent if it is already running")).toBeGreaterThan(gate);
    expect(install.indexOf("# ===================== 1. Create the system user")).toBeGreaterThan(gate);
  });

  it("/etc/os-release is parsed, never sourced", () => {
    expect(install).not.toMatch(/(^|\s)(\.|source)\s+\/etc\/os-release/m);
    expect(fns).toContain("sed -n -e 's/^ID=//p' -e 's/^ID_LIKE=//p' /etc/os-release");
  });

  it("the real functions accept Debian/Ubuntu and derivatives, refuse the rest with the reason", () => {
    for (const [name, content, ok] of SAMPLES) {
      withOsRelease((path, dir) => {
        writeFileSync(path, content);
        mkdirP(join(dir, "systemd"));
        writeFileSync(join(dir, "apt-get"), "#!/bin/sh\n", { mode: 0o755 });
        const body = fns
          .replaceAll("/etc/os-release", path)
          .replaceAll("/run/systemd/system", join(dir, "systemd"))
          .replaceAll("/usr/bin/apt-get", join(dir, "apt-get"));
        const out = execFileSync("bash", ["-c", `${body}\nunsupported_os_reason`], { encoding: "utf8" }).trim();
        if (ok) expect(out, name).toBe("");
        else expect(out, name).toMatch(/is not Debian\/Ubuntu$/);
      });
    }
  });

  it("refuses without systemd running, without apt-get, without os-release", () => {
    withOsRelease((path, dir) => {
      writeFileSync(path, "ID=debian\n");
      const run = (sys: boolean, apt: boolean, osr = path) =>
        execFileSync("bash", ["-c", `${fns
          .replaceAll("/etc/os-release", osr)
          .replaceAll("/run/systemd/system", sys ? dir : join(dir, "absent"))
          .replaceAll("/usr/bin/apt-get", apt ? "/bin/sh" : join(dir, "absent"))}\nunsupported_os_reason`], { encoding: "utf8" }).trim();
      expect(run(true, true)).toBe("");
      expect(run(false, true)).toBe("systemd is not running (PID 1)");
      expect(run(true, false)).toMatch(/absent not found$/); // the apt-get path, substituted
      expect(run(true, true, join(dir, "nope"))).toMatch(/^no readable .*\/nope$/);
    });
  });

  it("a hostile os-release is never executed", () => {
    withOsRelease((path, dir) => {
      const marker = join(dir, "PWNED");
      writeFileSync(path, `ID=$(touch ${marker})\nID_LIKE=debian\n`);
      execFileSync("bash", ["-c", `${fns.replaceAll("/etc/os-release", path)}\nos_release_ids`]);
      expect(existsSync(marker)).toBe(false);
    });
  });
});

describe("bootstrap command — OS checked before the download token is spent", () => {
  const step1 = generateInstallSteps({
    machineId: "m", machineName: "n", enrollmentToken: "e", backendPublicKey: "P",
    binaryToken: "BTOK", scriptToken: "STOK", backendUrl: "https://nexus.mydomain.fr",
  })[0].command;

  it("same rule as install-agent.sh, on the real generated command", () => {
    expect(step1).toContain('[ -n "$NEXUS_ARCH" ] && [ -n "$NEXUS_OS" ] && sudo rm -f /tmp/nexus-agent /tmp/nexus-agent.minisig');
    for (const [name, content, ok] of SAMPLES) {
      withOsRelease((path) => {
        writeFileSync(path, content);
        // curl/sudo stubbed: we only want to know whether the download would run
        const cmd = step1
          .replaceAll("/etc/os-release", path)
          .replace("sudo rm -f /tmp/nexus-agent /tmp/nexus-agent.minisig", "echo DOWNLOAD #");
        const out = execFileSync("sh", ["-c", `${cmd.split("\n").slice(0, 3).join("\n")}\ntrue`], {
          encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
        });
        expect(out.includes("DOWNLOAD"), name).toBe(ok);
      });
    }
  });
});

describe("dnf/yum removed (Debian/Ubuntu only)", () => {
  it("no dnf/yum line in the sudoers", () => {
    const sudoers = install.slice(install.indexOf('cat > "$SUDOERS_TEMP"'), install.indexOf("\nSUDOERS\n"));
    expect(sudoers).not.toMatch(/\/usr\/bin\/(dnf|yum)\b/);
  });

  it("no sudo dnf/yum in the agent, privhelper runs apt-get only", () => {
    const upd = read("agent/internal/actions/system_update.go");
    expect(upd).not.toMatch(/"\/usr\/bin\/(dnf|yum)"/);
    const ph = read("agent/internal/privhelper/privhelper.go");
    expect(ph).not.toMatch(/"\/usr\/bin\/(dnf|yum)"/);
    // BUGS-R0 3b: apt runs only as a transient task (task.go); `privhelper pkg` is gone
    expect(ph).not.toContain('case "pkg":');
    const task = read("agent/internal/privhelper/task.go");
    expect(task).not.toMatch(/"\/usr\/bin\/(dnf|yum)"/);
    // SAFE-APT: the path is a variable (tests), its value fixed
    expect(task).toContain('var aptGetBin = "/usr/bin/apt-get"');
    expect(task).toContain('argv: append([]string{aptGetBin, "remove", "-y", "-q"}, m.Packages...)');
  });
});

function mkdirP(p: string) {
  execFileSync("mkdir", ["-p", p]);
}
