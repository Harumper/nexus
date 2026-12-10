import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

// CI: this file runs real processes / bcrypt / real timers, several seconds on a
// loaded runner — an explicit generous timeout (the default 5 s is a hang guard,
// not a performance budget).
vi.setConfig({ testTimeout: 30_000 });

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
const TAG_SHA = "efd2c7fc3734c54c9c0315f7285f423e2f4261fe";
const tagPipeline = { sha: TAG_SHA, build: "success", assemble: "manual", playCode: 200, played: [] as string[] };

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
    // Tag v7.7.7 and its pipeline, as GitLab serves them (RELEASE-R4 fix): the tag
    // pipeline stays "manual" (blocked by assemble-backend), so the ref-based
    // "latest successful pipeline" artifact endpoint 404s — like the real one.
    const json = (o: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(o));
    const P = "/api/v4/projects/7";
    if (url.pathname === `${P}/repository/tags`) return void json([{ name: "v7.7.7" }]);
    if (url.pathname === `${P}/repository/tags/v7.7.7`) return void json({ name: "v7.7.7", commit: { id: TAG_SHA } });
    if (url.pathname === `${P}/pipelines`) {
      const ok = url.searchParams.get("ref") === "v7.7.7" && url.searchParams.get("sha") === tagPipeline.sha;
      return void json(ok ? [{ id: 77, sha: tagPipeline.sha, status: "manual" }] : []);
    }
    if (url.pathname === `${P}/pipelines/77/jobs`)
      return void json([
        { id: 500, status: "success", name: "version", user: { name: "release-build" }, pipeline: { id: 77, status: "manual" } },
        { id: 501, status: tagPipeline.build, name: "release-build", pipeline: { id: 77, status: "manual" } },
        ...(tagPipeline.assemble ? [{ id: 502, status: tagPipeline.assemble, name: "assemble-backend", pipeline: { id: 77, status: "manual" } }] : []),
        { id: 503, status: "manual", name: "deploy-prod", pipeline: { id: 77, status: "manual" } },
      ]);
    const play = new RegExp(`^${P}/jobs/(\\d+)/play$`).exec(url.pathname);
    if (play && req.method === "POST") {
      tagPipeline.played.push(play[1]);
      if (tagPipeline.playCode !== 200) { res.writeHead(tagPipeline.playCode).end("{}"); return; }
      tagPipeline.assemble = "pending";
      return void json({ id: +play[1], status: "pending" });
    }
    if (url.pathname === `${P}/jobs/501/artifacts/dist/VERSION`) { res.writeHead(200).end("7.7.7\n"); return; }
    if (url.pathname.startsWith(`${P}/jobs/artifacts/`)) { res.writeHead(404).end('{"message":"404 Not found"}'); return; }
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

  it("order: package → existing signatures → rebuild → approval → sign → verify with project key → upload → local copy", () => {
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
      'ARTIFACT_DIR="$LOG_DIR/artifacts/$VER"',
    ];
    const idx = order.map(at);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  });

  it("RELEASE-R4: nothing is pushed to a server any more (no rsync, no ssh, no PROD_* config)", () => {
    expect(s).not.toMatch(/\brsync\b/);
    expect(s).not.toMatch(/\bssh\b/);
    expect(s).not.toMatch(/PROD_HOST|PROD_RELEASE_USER|NEXUS_RELEASE_SSH_KEY|SSH_STRICT/);
    expect(s).toContain('REQUIRED_VARS="GITLAB_URL PROJECT_ID GITLAB_PROJECT_PATH"');
    // the signed layout is still kept locally
    expect(s).toContain('cp "$WORKDIR/nexus-agent-linux-$arch" "$pub/$arch/nexus-agent"');
    expect(s).toContain("Then, in the master pipeline of this commit: publish-github, then publish-ghcr (images + GitHub Release).");
  });

  it("token: refused at start without the api scope (real script, fake GitLab)", async () => {
    const home = mkdtempSync(join(tmpdir(), "nexus-relhome-"));
    mkdirSync(join(home, ".config"));
    const conf = (token: string) =>
      writeFileSync(
        join(home, ".config/nexus-release.env"),
        `GITLAB_URL=${base}\nPROJECT_ID=7\nGITLAB_PROJECT_PATH=g/nexus\nGITLAB_TOKEN=${token}\nRELEASE_KEY=/nonexistent\n`,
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

  it("finds release-build of a BLOCKED tag pipeline by job id, not via the ref's latest successful pipeline (real script, fake GitLab)", async () => {
    // v0.2.0 was stuck there: the tag pipeline waits on the manual assemble-backend
    // (which needs the signatures), so it is never "success" before signing.
    const s = read("scripts/nexus-release.sh");
    expect(s).not.toContain("/jobs/artifacts/");
    expect(s).toContain('"$API/repository/tags/$enc_ver"');
    expect(s).toContain('"$API/pipelines?ref=$enc_ver&sha=$TAG_SHA&order_by=id&sort=desc&per_page=1"');
    expect(s).toContain('"$API/pipelines/$PIPELINE_ID/jobs?per_page=100"');
    expect(s).toContain('"$API/jobs/$JOB_ID/artifacts/dist/VERSION"');
    expect(s).toMatch(/for b in minisign [^;]* jq; do/);

    const home = mkdtempSync(join(tmpdir(), "nexus-relhome-"));
    const bin = join(home, "bin");
    mkdirSync(join(home, ".config"));
    mkdirSync(bin);
    writeFileSync(join(bin, "minisign"), "#!/bin/sh\nexit 1\n", { mode: 0o755 }); // preflight only
    writeFileSync(join(home, "release.key"), "x", { mode: 0o600 });
    writeFileSync(
      join(home, ".config/nexus-release.env"),
      `GITLAB_URL=${base}\nPROJECT_ID=7\nGITLAB_PROJECT_PATH=g/nexus\nGITLAB_TOKEN=good\nRELEASE_KEY=${home}/release.key\n` +
        `LOG_DIR=${home}/log\nPOLL_INTERVAL=1\nPOLL_TIMEOUT=1\n`,
    );
    const go = async () => {
      try {
        await run("bash", [join(ROOT, "scripts/nexus-release.sh"), "--no-rebuild", "approve", "v7.7.7"], {
          env: { PATH: `${bin}:${process.env.PATH}`, HOME: home },
        });
        return { rc: 0, out: "", err: "" };
      } catch (e: any) {
        return { rc: e.code as number, out: String(e.stdout), err: String(e.stderr) };
      }
    };
    try {
      // job succeeded, pipeline blocked: step 1 passes, the script reaches the package
      let r = await go();
      expect(r.out).toContain("'release-build' #501 succeeded (pipeline 77).");
      expect(r.err).toContain("package nexus-agent/7.7.7 incomplete or missing (SHA256SUMS: HTTP 404)");
      expect(r.err).not.toContain("timeout");
      // job failed: immediate, explicit refusal
      tagPipeline.build = "failed";
      r = await go();
      expect(r.rc).toBe(3);
      expect(r.err).toContain("'release-build' #501 is 'failed' in pipeline 77 of v7.7.7");
      // a pipeline of the tag on another commit (tag recreated) is not used
      tagPipeline.build = "success";
      tagPipeline.sha = "0".repeat(40);
      r = await go();
      expect(r.err).toContain("did not succeed within 1s — check pipeline (none yet)");
    } finally {
      tagPipeline.sha = TAG_SHA;
      rmSync(home, { recursive: true, force: true });
    }
    // three runs of the real script, the last one polls the fake GitLab for 1 s
  }, 60_000);

  it("CHANGELOG / tag checks never pipe into grep -q (SIGPIPE under pipefail = section reported missing)", async () => {
    const s = read("scripts/nexus-release.sh");
    // grep -q exits at the first match; the writer then dies of SIGPIPE and pipefail
    // turns a present '## [X.Y.Z]' into "has no section" (v0.2.0, ~25 KB CHANGELOG).
    expect(s).not.toMatch(/fetch_file [^\n]*\|\s*grep -[A-Za-z]*q/);
    expect(s).not.toMatch(/printf '%s\\n' "\$tags" \| grep -q/);
    const start = s.indexOf('changelog="$(fetch_file CHANGELOG.md "$REF")"');
    const end = s.indexOf("\n", s.indexOf("|| die \"CHANGELOG.md at $REF has no", start));
    expect(start).toBeGreaterThan(0);
    const check = s.slice(start, end);
    // the real CHANGELOG (several pipe write chunks); the sleep stands for the API
    // latency, so grep is already reading when the body arrives. The old
    // `fetch_file … | grep -Eq` failed 85-96 % of the rounds whatever the latency
    // (0 to 50 ms measured), so 10 rounds × 10 ms catch it (all 10 passing with
    // the old code ≈ 0.15^10 ≈ 6e-9) — checked by mutation, also under CPU load.
    const big = join(ROOT, "CHANGELOG.md");
    const r = await run("bash", ["-c", `set -Eeuo pipefail; die() { echo "DIE $*"; exit 1; }
      fetch_file() { local b; b="$(cat "${big}")"; sleep 0.01; printf '%s' "$b"; }; REF=master
      v=$(sed -n 's/^## \\[\\([0-9][0-9.]*\\)\\].*/\\1/p' "${big}" | sed -n 1p)
      for i in $(seq 10); do pkg_b="$v"; ${check}; done; echo PRESENT-OK
      ( pkg_b=9.9.9; ${check}; echo NOT-REACHED ) || echo REFUSED`], { env: { PATH: process.env.PATH } });
    expect(r.stdout).toContain("PRESENT-OK");
    expect(r.stdout).toContain("DIE CHANGELOG.md at master has no '## [9.9.9]' section");
    expect(r.stdout).toContain("REFUSED");
    expect(r.stdout).not.toContain("NOT-REACHED");
    // ~0.3 s on an idle machine (was 40 rounds × 50 ms ≈ 2.7 s); explicit
    // generous timeout: a loaded CI runner must not turn it into a timeout.
  }, 60_000);

  it("after signing, starts assemble-backend of the tag pipeline — best effort, never fatal (real function, fake GitLab)", async () => {
    const s = read("scripts/nexus-release.sh");
    const fn = s.slice(s.indexOf("start_assemble() {"), s.indexOf("\n}\n", s.indexOf("start_assemble() {")) + 3);
    const apiJson = s.slice(s.indexOf("api_json() {"), s.indexOf("\n}\n", s.indexOf("api_json() {")) + 3);
    // after the uploads and the audit, before the final messages
    expect(s.indexOf("start_assemble\n")).toBeGreaterThan(s.indexOf('audit OK "signed"'));
    expect(s.indexOf("start_assemble\n")).toBeGreaterThan(s.indexOf('--upload-file "$f" "$PKG_API/$name"'));
    expect(s).toContain('log "Pipeline of $VER: $GITLAB_URL/$GITLAB_PROJECT_PATH/-/pipelines/$PIPELINE_ID"');
    expect(s).not.toMatch(/deploy-prod[^\n]*\/play|play[^\n]*deploy-prod/);
    const w = mkdtempSync(join(tmpdir(), "nexus-play-"));
    const go = async (pid: string) => {
      const r = await run("bash", ["-c", `set -Eeuo pipefail; log() { echo "LOG $*"; }; warn() { echo "WARN $*"; }
        API="${base}/api/v4/projects/7"; auth=(--header "PRIVATE-TOKEN: good"); WORKDIR="${w}"; PIPELINE_ID="${pid}"
        AGENT_VER=7.7.7; VER=v7.7.7
        ${apiJson}
        ${fn}
        start_assemble; echo "RC=$?"`], { env: { PATH: process.env.PATH } });
      return r.stdout;
    };
    try {
      tagPipeline.assemble = "manual"; tagPipeline.playCode = 200; tagPipeline.played = [];
      let out = await go("77");
      expect(out).toContain("LOG assemble-backend #502 started (it embeds agent 7.7.7).");
      expect(tagPipeline.played).toEqual(["502"]); // never deploy-prod (503)
      out = await go("77"); // already running now
      expect(out).toContain("WARN assemble-backend #502 is already 'pending': not started again.");
      expect(tagPipeline.played).toEqual(["502"]);
      tagPipeline.assemble = "manual"; tagPipeline.playCode = 403;
      out = await go("77");
      expect(out).toContain("WARN assemble-backend #502 not started (HTTP 403)");
      tagPipeline.assemble = "";
      out = await go("77");
      expect(out).toContain("WARN assemble-backend not started: no such job in pipeline 77");
      out = await go("999"); // pipeline not found
      expect(out).toContain("WARN assemble-backend not started: cannot list the jobs of pipeline 999 (HTTP 404)");
      out = await go("");
      expect(out).toContain("WARN assemble-backend not started: the pipeline of v7.7.7 is unknown");
      expect(out.match(/RC=0/g)).toHaveLength(1);
    } finally {
      tagPipeline.assemble = "manual"; tagPipeline.playCode = 200;
      rmSync(w, { recursive: true, force: true });
    }
  });
});
