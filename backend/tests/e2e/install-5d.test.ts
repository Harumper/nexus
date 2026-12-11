import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// INSTALL-5d — the operator docs (README quick start, UPGRADING, BACKUP,
// UNINSTALL) are followed as is: their pinned values must stay true, and
// what they rely on in the scripts must stay there.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const sha = (b: string) => createHash("sha256").update(b).digest("hex");
const bashBlocks = (md: string) => [...md.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]);

const README = read("README.md");
const INSTALL = read("scripts/install.sh");
const INSTALL_AGENT = read("scripts/install-agent.sh");
const DOCS = ["README.md", "UPGRADING.md", "BACKUP.md", "UNINSTALL.md"];
const installVersion = INSTALL.match(/^NEXUS_INSTALL_VERSION="([^"]+)"/m)![1];

describe("README quick start", () => {
  const block = README.split("<!-- install-sh:")[1].split("```bash\n")[1].split("```")[0];

  it("downloads install.sh of NEXUS_INSTALL_VERSION and checks ITS sha256 (any change to install.sh must update the README)", () => {
    expect(block).toContain(`V=${installVersion}\n`);
    expect(block).toContain('curl -fsSLO "https://github.com/Harumper/nexus/releases/download/v$V/install.sh"');
    expect(block).toContain(`echo "${sha(INSTALL)}  install.sh" | sha256sum -c -`);
    // the line ends there: piping its "install.sh: OK" into another sha256sum fails (README of v0.4.0)
    expect(block).toMatch(new RegExp(`install\\.sh" \\| sha256sum -c -\\n`));
    expect(block.match(/sha256sum/g)).toHaveLength(1);
    expect(README).toContain(`These values are those of **v${installVersion}**`);
  });

  it("never pipes a download into a shell, in any operator doc", () => {
    for (const f of DOCS) expect(read(f), f).not.toMatch(/(curl|wget)[^\n|]*\|\s*(sudo\s+)?(ba)?sh\b/);
  });

  it("the v1 protocol wording is gone; the docs are linked", () => {
    expect(README).not.toContain("ECDSA P-256 + AES-256-GCM over WebSocket");
    for (const f of ["UPGRADING.md", "BACKUP.md", "UNINSTALL.md"]) expect(README).toContain(`](${f})`);
  });
});

describe("the docs rely on what the scripts and the Release really provide", () => {
  const lib = read("scripts/ci-release-lib.sh");

  it("Release assets fetched by the docs are published, and listed in SHA256SUMS", () => {
    expect(lib).toMatch(/cp scripts\/install\.sh "\$a\/install\.sh"/);
    expect(lib).toContain("sha256sum install-agent.sh install.sh docker-compose.release.yml >> SHA256SUMS");
    expect(lib).toContain('"$a/nexus-agent-linux-$arch"');
    expect(lib).toContain('"$a/nexus-agent-linux-$arch.minisig"');
    // the binaries' lines come from the agent SHA256SUMS copied into the Release
    expect(lib).toContain('cp "$w/agent/SHA256SUMS" "$a/SHA256SUMS"');
  });

  it("every download verified with SHA256SUMS uses --ignore-missing (one file of the list)", () => {
    for (const f of ["UPGRADING.md", "BACKUP.md", "UNINSTALL.md"]) {
      for (const b of bashBlocks(read(f)).filter((x) => x.includes("SHA256SUMS"))) {
        expect(b, f).toContain("sha256sum -c --ignore-missing SHA256SUMS");
      }
    }
  });

  it("upgrade = NEXUS_VERSION changed first, then the installer of that version (which refuses a mismatch)", () => {
    const up = read("UPGRADING.md");
    expect(up).toMatch(/sed -i "s\/\^NEXUS_VERSION=\.\*\/NEXUS_VERSION=\$NEW\/" \/opt\/nexus\/\.env\n[^\n]*\nbash install\.sh --yes/);
    expect(INSTALL).toMatch(/\[ "\$ENV_VERSION" != "\$VERSION" \]; then\n\s+die /);
  });

  it("agent refresh: install-agent.sh without --enrollment-token, values read from /etc/nexus/agent.env", () => {
    const refresh = bashBlocks(read("UPGRADING.md")).find((b) => b.includes("bash install-agent.sh"))!;
    expect(refresh).not.toContain("--enrollment-token");
    expect(refresh).toContain("sed -n 's/^NEXUS_SERVER_URL=//p' /etc/nexus/agent.env");
    expect(refresh).toContain("sed -n 's/^NEXUS_MACHINE_ID=//p' /etc/nexus/agent.env");
    expect(INSTALL_AGENT).toMatch(/NEXUS_SERVER_URL=\$SERVER_URL\nNEXUS_MACHINE_ID=\$MACHINE_ID\n/);
    expect(INSTALL_AGENT).toContain("Local identity detected: refreshing (sudoers/binary) without re-enrollment.");
  });

  it("backup/restore use the container's own POSTGRES_USER/POSTGRES_DB (no credentials on the command line)", () => {
    const docs = read("BACKUP.md") + read("UPGRADING.md");
    expect(docs).toContain(`docker exec nexus-db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc'`);
    expect(docs).toContain(`pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --exit-on-error`);
    expect(docs).not.toMatch(/PGPASSWORD|POSTGRES_PASSWORD=/);
  });

  it("the backup keeps .env AND certs/ (the CA private key the agents pin)", () => {
    for (const f of ["BACKUP.md", "UPGRADING.md"]) {
      expect(read(f), f).toContain("tar -czpf /var/backups/nexus/nexus-config-");
      expect(read(f), f).toMatch(/-C \/opt\/nexus \.env certs docker-compose\.release\.yml/);
    }
  });
});

describe("install-agent.sh --uninstall / --reenroll never delete the server's /opt/nexus", () => {
  it("wipe_agent removes only the agent's subdirectories of $INSTALL_DIR, then the directory only if empty", () => {
    const wipe = INSTALL_AGENT.split("wipe_agent() {")[1].split("\n}\n")[0];
    expect(INSTALL_AGENT).toContain('INSTALL_DIR="/opt/nexus"');
    expect(read("scripts/install.sh")).toContain('DIR="/opt/nexus"');
    expect(wipe).not.toMatch(/rm -rf[^\n]*(\/opt\/nexus|"\$INSTALL_DIR")(\s|$)/);
    expect(wipe).toContain('rm -rf "$KEY_DIR" "$INSTALL_DIR/keys" "$INSTALL_DIR/modules" /var/lib/nexus');
    expect(wipe).toContain('rmdir "$INSTALL_DIR" 2>/dev/null || true');
  });
});
