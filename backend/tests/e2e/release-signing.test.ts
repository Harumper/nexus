import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

// RELEASE-R3 — signing:
//   ONE release build (scripts/build-agent-release.sh), run by the CI AND by the
//   signing machine's local rebuild (ON by default, --no-rebuild only);
//   release-build publishes the agent to the generic Package Registry
//   (nexus-agent/<agent version>/), keyed by agent version, never replaced;
//   nexus-release.sh signs both architectures (checked against the project key)
//   and uploads the .minisig; the token must carry the api scope.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const run = promisify(execFile);
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

const ci = read(".gitlab-ci.yml");
const job = (name: string) => {
  const start = ci.indexOf(`\n${name}:\n`);
  expect(start, name).toBeGreaterThan(-1);
  const rest = ci.slice(start + 1);
  const next = rest.slice(1).search(/\n[A-Za-z.][^\s:]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
};

describe("one release build, shared by the CI and the local rebuild", () => {
  const sh = read("scripts/build-agent-release.sh");

  it("build-agent-release.sh: both architectures, reproducible flags, sha256 + VERSION", () => {
    expect(sh).toContain("for arch in amd64 arm64; do");
    expect(sh).toContain('CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -buildvcs=false');
    expect(sh).toContain('-ldflags "-w -s -X main.Version=$AGENT_VERSION"');
    expect(sh).toContain('go version -m "$OUT/$arch/nexus-agent" | grep -q "GOARCH=$arch"');
    expect(sh).toContain("sha256sum nexus-agent > nexus-agent.sha256");
    expect(sh).toContain(`printf '%s\\n' "$AGENT_VERSION" > "$OUT/VERSION"`);
  });

  it("release-build runs it, then publishes to the Package Registry with the job token", () => {
    const j = job("release-build");
    expect(j).toMatch(/image: golang:[^@\s]+@sha256:[0-9a-f]{64}/); // the rebuild refuses a floating image
    expect(j).toContain("- sh scripts/build-agent-release.sh dist");
    expect(j).toContain("- sh scripts/ci-publish-agent-package.sh dist");
    expect(j).not.toContain("go build"); // no second copy of the build
    expect(j).toMatch(/artifacts:\n\s+paths:\n\s+- dist\/\n\s+expire_in/); // dist/VERSION read by nexus-release.sh
  });

  it("AGENT_VERSION moves with agent/ AND the build script (it decides the bytes)", () => {
    expect(job("version")).toContain('AGENT_COMMIT="$(git rev-list -1 HEAD -- agent/ scripts/build-agent-release.sh)"');
  });
});

// ---- a fake GitLab generic Package Registry (PUT once, GET) ----
let server: Server;
let base = "";
const store = new Map<string, Buffer>();
const tokens: Record<string, string[]> = { job: [], good: ["api", "read_api"], readonly: ["read_api"] };

beforeAll(async () => {
  server = createServer((req, res) => {
    const tok = (req.headers["job-token"] || req.headers["private-token"]) as string | undefined;
    if (!tok || !(tok in tokens)) { res.writeHead(401).end('{"message":"401 Unauthorized"}'); return; }
    const url = new URL(req.url!, "http://x");
    if (url.pathname === "/api/v4/personal_access_tokens/self") {
      res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ scopes: tokens[tok], expires_at: "2027-06-01" }));
      return;
    }
    const m = /^\/api\/v4\/projects\/7\/packages\/generic\/(.+)$/.exec(url.pathname);
    if (!m) { res.writeHead(404).end("{}"); return; }
    if (req.method === "GET") {
      const b = store.get(m[1]);
      if (b) res.writeHead(200).end(b); else res.writeHead(404).end('{"message":"404 Not Found"}');
      return;
    }
    if (req.method === "PUT") {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (store.has(m[1])) { res.writeHead(403).end('{"message":"Duplicate package is not allowed"}'); return; }
        store.set(m[1], Buffer.concat(chunks));
        res.writeHead(201).end('{"message":"201 Created"}');
      });
      return;
    }
    res.writeHead(405).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(() => server?.close());

describe("ci-publish-agent-package.sh (real script, fake registry)", () => {
  const tmp: string[] = [];
  afterAll(() => tmp.forEach((d) => rmSync(d, { recursive: true, force: true })));

  const dist = (version: string, amd64 = "BIN-amd64", arm64 = "BIN-arm64") => {
    const d = mkdtempSync(join(tmpdir(), "nexus-dist-"));
    tmp.push(d);
    for (const [arch, body] of [["amd64", amd64], ["arm64", arm64]]) {
      mkdirSync(join(d, arch));
      writeFileSync(join(d, arch, "nexus-agent"), body);
      writeFileSync(join(d, arch, "nexus-agent.sha256"), `${sha(body)}  nexus-agent\n`);
    }
    writeFileSync(join(d, "VERSION"), `${version}\n`);
    return d;
  };
  const publish = async (d: string) => {
    try {
      const r = await run("sh", [join(ROOT, "scripts/ci-publish-agent-package.sh"), d], {
        env: { PATH: process.env.PATH, CI_API_V4_URL: `${base}/api/v4`, CI_PROJECT_ID: "7", CI_JOB_TOKEN: "job" },
      });
      return { rc: 0, out: r.stdout };
    } catch (e: any) {
      return { rc: e.code as number, out: String(e.stdout) };
    }
  };

  it("publishes binaries, VERSION and SHA256SUMS (last) under nexus-agent/<version>", async () => {
    const r = await publish(dist("1.4.0"));
    expect(r.rc, r.out).toBe(0);
    expect(store.get("nexus-agent/1.4.0/nexus-agent-linux-amd64")!.toString()).toBe("BIN-amd64");
    expect(store.get("nexus-agent/1.4.0/nexus-agent-linux-arm64")!.toString()).toBe("BIN-arm64");
    expect(store.get("nexus-agent/1.4.0/VERSION")!.toString()).toBe("1.4.0\n");
    expect(store.get("nexus-agent/1.4.0/SHA256SUMS")!.toString()).toBe(
      `${sha("BIN-amd64")}  nexus-agent-linux-amd64\n${sha("BIN-arm64")}  nexus-agent-linux-arm64\n`,
    );
    expect(r.out.indexOf("SHA256SUMS: uploaded")).toBeGreaterThan(r.out.indexOf("VERSION: uploaded"));
  });

  it("same agent again (release without agent change, or a re-run job) → reused, nothing re-uploaded", async () => {
    const r = await publish(dist("1.4.0"));
    expect(r.rc, r.out).toBe(0);
    expect(r.out.match(/already published, identical/g)).toHaveLength(4);
  });

  it("different bytes for an already-published agent version → refused, package untouched", async () => {
    store.set("nexus-agent/1.4.0/nexus-agent-linux-amd64.minisig", Buffer.from("SIG"));
    const r = await publish(dist("1.4.0", "OTHER-amd64"));
    expect(r.rc).toBe(1);
    expect(r.out).toContain("REFUSED: nexus-agent/1.4.0/nexus-agent-linux-amd64 is already published with DIFFERENT bytes.");
    expect(store.get("nexus-agent/1.4.0/nexus-agent-linux-amd64")!.toString()).toBe("BIN-amd64");
  });

  it("a non-release agent version (dev build) is not published", async () => {
    const r = await publish(dist("1.4.0+agent.abc1234"));
    expect(r.rc).toBe(0);
    expect(r.out).toContain("not a release version (X.Y.Z): not published");
    expect([...store.keys()].some((k) => k.includes("agent.abc1234"))).toBe(false);
  });
});

describe("nexus-release.sh — signing both architectures", () => {
  const s = read("scripts/nexus-release.sh");

  it("local rebuild ON by default; only the explicit --no-rebuild flag disables it", () => {
    expect(s).toContain("NO_REBUILD=0");
    expect(s).toContain("--no-rebuild) NO_REBUILD=1; shift ;;");
    expect(s.match(/NO_REBUILD=1/g)).toHaveLength(1); // no env/config switch
    expect(s).not.toMatch(/NO_REBUILD="\$\{NO_REBUILD/);
    expect(s).toContain("the local rebuild (default) needs docker or a local Go toolchain at the pinned version");
  });

  it("rebuild without Docker: local Go of EXACTLY the pinned version, checked before compiling, clean env", () => {
    expect(s).toContain('--rebuild-with)   REBUILD_WITH="${2:-}"; shift 2 ;;');
    expect(s).toContain('REBUILD_WITH="${REBUILD_WITH:-auto}"');
    // the expected version comes from the tag's release-build image
    expect(s).toContain(`want="go$(printf '%s' "$img" | sed -E 's/^golang:([0-9]+\\.[0-9]+(\\.[0-9]+)?).*/\\1/')"`);
    expect(s).toContain('have="$("${goenv[@]}" go version | awk \'{print $3}\')"');
    expect(s).toContain('goenv=(env -i PATH="$(dirname "$gobin"):/usr/bin:/bin" HOME="$HOME" GOTOOLCHAIN=local GOFLAGS=)');
    const check = s.indexOf('[ "$have" = "$want" ]');
    const build = s.indexOf('"${goenv[@]}" AGENT_VERSION="$AGENT_VER" sh "$src/scripts/build-agent-release.sh"');
    expect(check).toBeGreaterThan(-1);
    expect(build).toBeGreaterThan(check); // version refused BEFORE compiling
    expect(s).toContain("or --rebuild-with docker. NOTHING signed.");
    // the pinned version, its official archive and checksum are documented
    const doc = read("RELEASING.md");
    const img = /image: golang:(\d+\.\d+\.\d+)-alpine@/.exec(job("release-build"))![1];
    expect(doc).toContain(`go${img}.linux-amd64.tar.gz\` | \``);
    expect(doc).toContain("| sha256sum -c");
  });

  it("the rebuild uses the TAG's sources, its build script and its digest-pinned Go image", () => {
    expect(s).toContain('"$API/repository/archive.tar.gz?sha=$VER"');
    expect(s).toContain("sh scripts/build-agent-release.sh /src/rebuild");
    expect(s).toContain("grep -Eq '^golang:[^@ ]+@sha256:[0-9a-f]{64}$'");
    expect(s).toContain("REBUILD MISMATCH ($arch)");
  });

  it("order: package → existing signatures → rebuild → approval → sign → verify with project key → upload → /release", () => {
    const at = (needle: string) => {
      const i = s.indexOf(needle);
      expect(i, needle).toBeGreaterThan(-1);
      return i;
    };
    const order = [
      'pkg_get SHA256SUMS "$WORKDIR/SHA256SUMS"',
      "sha256sum -c SHA256SUMS",
      'fetch_file keys/nexus-release.pub "$VER"',
      'pkg_get "nexus-agent-linux-$arch.minisig"',
      "REBUILD MISMATCH",
      'read -r -p "Approve this release? (y/N) "',
      'minisign -S -s "$RELEASE_KEY" -m "${files[@]}"',
      'minisign -Vm "$f" -p "$WORKDIR/project.pub"',
      '--upload-file "$f" "$PKG_API/$name"',
      "rsync -a --delay-updates",
    ];
    const idx = order.map(at);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  });

  it("publishes the multi-arch layout to /release (until R4), plus the flat amd64 pair for a pre-R2 backend", () => {
    expect(s).toContain('cp "$WORKDIR/nexus-agent-linux-$arch" "$pub/$arch/nexus-agent"');
    expect(s).toContain('cp "$WORKDIR/nexus-agent-linux-$arch.minisig" "$pub/$arch/nexus-agent.minisig"');
    expect(s).toContain('"$pub/" "$PROD_RELEASE_USER@$PROD_HOST:/"');
    expect(s).not.toContain('dl nexus-agent "$WORKDIR/nexus-agent"');
    // transition: the flat amd64 pair too, for a pre-R2 backend still deployed
    expect(s).toContain('cp "$pub/amd64/nexus-agent" "$pub/amd64/nexus-agent.minisig" "$pub/"');
  });

  it("token: refused at start without the api scope (real script, fake GitLab)", async () => {
    const home = mkdtempSync(join(tmpdir(), "nexus-relhome-"));
    mkdirSync(join(home, ".config"));
    const conf = (token: string) =>
      writeFileSync(
        join(home, ".config/nexus-release.env"),
        `GITLAB_URL=${base}\nPROJECT_ID=7\nGITLAB_PROJECT_PATH=g/nexus\nGITLAB_TOKEN=${token}\nPROD_HOST=prod.internal\nRELEASE_KEY=/nonexistent\n`,
      );
    const go = async () => {
      try {
        await run("bash", [join(ROOT, "scripts/nexus-release.sh")], { env: { PATH: process.env.PATH, HOME: home } });
        return { rc: 0, err: "" };
      } catch (e: any) {
        return { rc: e.code as number, err: String(e.stderr), out: String(e.stdout) };
      }
    };
    try {
      conf("readonly");
      let r = await go();
      expect(r.rc).toBe(3);
      expect(r.err).toContain(`GITLAB_TOKEN lacks the 'api' scope ("scopes":["read_api"])`);
      conf("good"); // passes the scope check, stops later (no key here)
      r = await go();
      expect(r.err).not.toContain("lacks the 'api' scope");
      expect(r.err).toContain("minisign private key not found: /nonexistent");
      conf("revoked");
      r = await go();
      expect(r.err).toContain("GITLAB_TOKEN rejected (HTTP 401)");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
