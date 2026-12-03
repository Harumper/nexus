import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

// RELEASE-R4 — public release and production on the embedded signed agent:
//   assemble-backend: backend-signed:<sha> = FROM tested backend:<sha> + the
//     agent verified (SHA256SUMS + minisign, project key) in /app/agent/<arch>/;
//   publish-release: ghcr.io X.Y.Z immutable, X.Y/latest only when highest,
//     never for an -rc; GitHub Release (draft → assets → published);
//   deploy-prod runs backend-signed:<sha>; no /release, no rsync any more.
// The shell functions are the real ones (scripts/ci-release-lib.sh), run with sh.

const ROOT = join(__dirname, "../../..");
const LIB = join(ROOT, "scripts/ci-release-lib.sh");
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

// sh -c '. lib; <script>' with extra env; resolves {rc, out}
const sh = async (script: string, env: Record<string, string> = {}, cwd = ROOT) => {
  try {
    const r = await run("sh", ["-c", `set -eu; . "${LIB}"; ${script}`], {
      cwd, env: { PATH: process.env.PATH!, ...env },
    });
    return { rc: 0, out: r.stdout + r.stderr };
  } catch (e: any) {
    return { rc: e.code as number, out: String(e.stdout) + String(e.stderr) };
  }
};

const tmp: string[] = [];
const mkd = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); tmp.push(d); return d; };
afterAll(() => tmp.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("release_tag_plan — which ghcr tags a release moves", () => {
  const plan = async (...args: string[]) => (await sh(`release_tag_plan ${args.join(" ")}`)).out.trim().split("\n").join(" ");
  it("first release: X.Y.Z, X.Y, latest", async () => {
    expect(await plan("1.0.0")).toBe("1.0.0 1.0 latest");
  });
  it("highest version moves X.Y and latest", async () => {
    expect(await plan("1.3.0", "1.2.4", "1.2", "latest")).toBe("1.3.0 1.3 latest");
    expect(await plan("1.10.0", "1.9.0", "1.2.0")).toBe("1.10.0 1.10 latest"); // numeric, not lexical
  });
  it("a backport moves its X.Y only, never latest", async () => {
    expect(await plan("1.2.5", "1.2.4", "1.3.0", "1.2", "1.3", "latest")).toBe("1.2.5 1.2");
  });
  it("an older patch than the published one moves nothing but itself", async () => {
    expect(await plan("1.2.3", "1.2.4", "1.3.0")).toBe("1.2.3");
  });
  it("an -rc never moves X.Y or latest, and does not count as 'highest'", async () => {
    expect(await plan("2.0.0-rc.1", "1.3.0", "latest")).toBe("2.0.0-rc.1");
    expect(await plan("1.3.1", "1.3.0", "2.0.0-rc.1", "latest")).toBe("1.3.1 1.3 latest");
  });
});

describe("changelog_section — release notes", () => {
  it("extracts exactly the section body", async () => {
    const d = mkd("nexus-cl-");
    writeFileSync(join(d, "C.md"), "# Changelog\n\n## [Unreleased]\n- u\n\n## [1.2.0] - 2027-01-01\n\n### Added\n- a\n- b\n\n## [1.1.0]\n- old\n\n[1.2.0]: https://x/1.2.0\n[1.1.0]: https://x/1.1.0\n");
    expect((await sh(`changelog_section 1.2.0 "${join(d, "C.md")}"`)).out).toBe("### Added\n- a\n- b\n\n");
    expect((await sh(`changelog_section 1.1.0 "${join(d, "C.md")}"`)).out).toBe("- old\n\n"); // last section: link refs excluded
    expect((await sh(`changelog_section 9.9.9 "${join(d, "C.md")}"`)).out).toBe("");
  });
  it("the real CHANGELOG has the 0.1.0 notes", async () => {
    const out = (await sh(`changelog_section 0.1.0 CHANGELOG.md`)).out;
    expect(out).toContain("RELEASE-R1");
    expect(out).not.toMatch(/^## \[/m); // no other section
    expect(out).not.toMatch(/^\[[^\]]+\]: https?:/m); // nor the link definitions at the end of the file
  });
});

// ---- fake GitLab Package Registry + fake GitHub API (one server) ----
let server: Server;
let base = "";
const pkgs = new Map<string, Buffer>();
const gh = {
  tagSha: "" as string, annotated: false, tamper: "" as string,
  releases: new Map<string, any>(), assets: new Map<number, Array<{ id: number; name: string; data: Buffer }>>(),
  nextId: 100, created: [] as any[], patched: [] as any[], seenAuth: [] as string[],
};
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    const p = url.pathname;
    const send = (code: number, body: unknown) => {
      const b = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
      res.writeHead(code, { "content-length": b.length }).end(b);
    };
    const body = () => new Promise<Buffer>((r) => { const c: Buffer[] = []; req.on("data", (x) => c.push(x)); req.on("end", () => r(Buffer.concat(c))); });
    // Package Registry (job token)
    const m = /^\/api\/v4\/projects\/7\/packages\/generic\/(.+)$/.exec(p);
    if (m) {
      if (req.headers["job-token"] !== "job") return send(401, {});
      const b = pkgs.get(m[1]);
      return b ? send(200, b) : send(404, { message: "404 Not Found" });
    }
    // GitHub
    gh.seenAuth.push(String(req.headers.authorization));
    if (req.headers.authorization !== "Bearer ghtok") return send(401, { message: "Bad credentials" });
    const R = "/repos/Harumper/nexus";
    if (p.startsWith(`${R}/git/ref/tags/`)) {
      if (!gh.tagSha) return send(404, {});
      return send(200, gh.annotated ? { object: { sha: "tagobj", type: "tag" } } : { object: { sha: gh.tagSha, type: "commit" } });
    }
    if (p === `${R}/git/tags/tagobj`) return send(200, { object: { sha: gh.tagSha, type: "commit" } });
    if (p.startsWith(`${R}/releases/tags/`)) {
      const r = gh.releases.get(p.split("/").pop()!);
      return r ? send(200, r) : send(404, {});
    }
    if (p === `${R}/releases` && req.method === "POST") {
      return body().then((b) => {
        const d = JSON.parse(String(b)); const id = ++gh.nextId;
        const r = { id, ...d, html_url: `https://github.com/Harumper/nexus/releases/tag/${d.tag_name}` };
        gh.releases.set(d.tag_name, r); gh.assets.set(id, []); gh.created.push(d);
        send(201, r);
      });
    }
    const am = /^\/repos\/Harumper\/nexus\/releases\/(\d+)\/assets$/.exec(p);
    if (am && req.method === "GET") return send(200, gh.assets.get(+am[1])!.map(({ id, name }) => ({ id, name })));
    if (am && req.method === "POST") {
      return body().then((b) => { const id = ++gh.nextId; gh.assets.get(+am[1])!.push({ id, name: url.searchParams.get("name")!, data: b }); send(201, { id }); });
    }
    const ad = /^\/repos\/Harumper\/nexus\/releases\/assets\/(\d+)$/.exec(p);
    if (ad) {
      for (const l of gh.assets.values()) for (const a of l) if (a.id === +ad[1]) return send(200, gh.tamper === a.name ? Buffer.concat([a.data, Buffer.from("X")]) : a.data);
      return send(404, {});
    }
    const pm = /^\/repos\/Harumper\/nexus\/releases\/(\d+)$/.exec(p);
    if (pm && req.method === "PATCH") {
      return body().then((b) => {
        const d = JSON.parse(String(b)); gh.patched.push(d);
        for (const r of gh.releases.values()) if (r.id === +pm[1]) { Object.assign(r, d); return send(200, r); }
        send(404, {});
      });
    }
    send(404, { message: `no route ${p}` });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const a = server.address();
  base = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
});
afterAll(() => server?.close());

// A stub minisign: "valid" when the .minisig holds "SIG:<sha256 of the file>".
function stubBin(): string {
  const d = mkd("nexus-bin-");
  writeFileSync(join(d, "minisign"), `#!/bin/sh
f=""; x=""; while [ $# -gt 0 ]; do case "$1" in -Vm) f="$2"; shift 2;; -x) x="$2"; shift 2;; *) shift;; esac; done
[ "$(cat "$x")" = "SIG:$(sha256sum "$f" | cut -d' ' -f1)" ] || { echo "Signature verification failed" >&2; exit 1; }
echo "Signature and comment signature verified"
`);
  chmodSync(join(d, "minisign"), 0o755);
  return d;
}
function publishAgent(v: string, opts: { unsigned?: boolean; badSig?: string; tamper?: string } = {}) {
  const sums: string[] = [];
  for (const a of ["amd64", "arm64"]) {
    const bin = Buffer.from(`BINARY-${a}-${v}`);
    pkgs.set(`nexus-agent/${v}/nexus-agent-linux-${a}`, opts.tamper === a ? Buffer.concat([bin, Buffer.from("!")]) : bin);
    sums.push(`${sha(bin)}  nexus-agent-linux-${a}`);
    if (!opts.unsigned) pkgs.set(`nexus-agent/${v}/nexus-agent-linux-${a}.minisig`, Buffer.from(opts.badSig === a ? "SIG:bad" : `SIG:${sha(bin)}`));
  }
  pkgs.set(`nexus-agent/${v}/SHA256SUMS`, Buffer.from(sums.join("\n") + "\n"));
  pkgs.set(`nexus-agent/${v}/VERSION`, Buffer.from(`${v}\n`));
}

describe("fetch_signed_agent — only a verified signed agent is embedded/published", () => {
  let bin = "";
  const env = () => ({ PATH: `${bin}:${process.env.PATH}`, CI_API_V4_URL: `${base}/api/v4`, CI_PROJECT_ID: "7", CI_JOB_TOKEN: "job" });
  const pub = () => { const d = mkd("nexus-pub-"); writeFileSync(join(d, "k.pub"), `untrusted comment: x\nRW${"A".repeat(54)}\n`); return join(d, "k.pub"); };
  beforeAll(() => { bin = stubBin(); });

  it("verified → laid out as the backend serves it (<arch>/nexus-agent{,.minisig}, VERSION)", async () => {
    publishAgent("2.0.0");
    const out = mkd("nexus-agent-");
    const r = await sh(`fetch_signed_agent 2.0.0 "${out}" "${pub()}"`, env());
    expect(r.rc, r.out).toBe(0);
    expect(readFileSync(join(out, "arm64/nexus-agent"), "utf8")).toBe("BINARY-arm64-2.0.0");
    expect(readFileSync(join(out, "amd64/nexus-agent.minisig"), "utf8")).toBe(`SIG:${sha("BINARY-amd64-2.0.0")}`);
    expect(readFileSync(join(out, "VERSION"), "utf8")).toBe("2.0.0\n");
  });

  it("refusals: unsigned, bad signature, sha256 mismatch, dev version, bad key file", async () => {
    publishAgent("2.1.0", { unsigned: true });
    publishAgent("2.2.0", { badSig: "arm64" });
    publishAgent("2.3.0", { tamper: "amd64" });
    const cases: Array<[string, string, string?]> = [
      ["2.1.0", "is not signed yet"],
      ["2.2.0", "the arm64 signature does not verify with the project key"],
      ["2.3.0", "a binary does not match SHA256SUMS"],
      ["2.0.0+agent.abc1234", "is not a released version (X.Y.Z)"],
      ["9.9.9", "not in the Package Registry (HTTP 404)"],
    ];
    for (const [v, msg] of cases) {
      const r = await sh(`fetch_signed_agent "${v}" "${mkd("nexus-agent-")}" "${pub()}"`, env());
      expect(r.rc, v).not.toBe(0);
      expect(r.out, v).toContain(msg);
    }
    const notakey = join(mkd("nexus-pub-"), "k.pub");
    writeFileSync(notakey, "hello\n");
    expect((await sh(`fetch_signed_agent 2.0.0 "${mkd("nexus-agent-")}" "${notakey}"`, env())).out).toContain("is not a minisign public key");
  });
});

describe("publish_image — X.Y.Z immutable, floating tags re-pointed (docker stubbed)", () => {
  // docker / push_verified stubs: a registry = files <dir>/<ref> holding an image id.
  const stubs = (reg: string) => `
    docker() {
      case "$1 $2" in
        "manifest inspect") [ -f "${reg}/$(echo "$3" | tr '/:' '__')" ] ;;
        "pull "*) : ;;
        "image inspect") f="${reg}/$(echo "$5" | tr '/:' '__')"; if [ -f "$f" ]; then cat "$f"; else echo "id-of-$5"; fi ;;
        "tag "*) echo "id-of-$2" > "${reg}/local_$(echo "$3" | tr '/:' '__')" ;;
      esac
    }
    push_verified() { mv "${reg}/local_$(echo "$1" | tr '/:' '__')" "${reg}/$(echo "$1" | tr '/:' '__')"; echo "pushed $1"; ref=CLOBBERED; }
  `;
  it("absent → pushed; re-run with the same image → kept; another image → refused", async () => {
    const reg = mkd("nexus-reg-");
    let r = await sh(`${stubs(reg)} publish_image img-A ghcr.io/h/nexus-backend 1.0.0 1.0.0 1.0 latest`);
    expect(r.rc, r.out).toBe(0);
    // every tag pushed, even though push_verified clobbers globals (functions run in subshells)
    expect(r.out.match(/^pushed /gm)).toHaveLength(3);
    r = await sh(`${stubs(reg)} publish_image img-A ghcr.io/h/nexus-backend 1.0.0 1.0.0 1.0 latest`);
    expect(r.out).toContain("ghcr.io/h/nexus-backend:1.0.0 already published (same image) — kept.");
    expect(r.out).not.toContain("pushed ghcr.io/h/nexus-backend:1.0.0");
    r = await sh(`${stubs(reg)} publish_image img-B ghcr.io/h/nexus-backend 1.0.0 1.0.0 1.0 latest`);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("already exists with a DIFFERENT image — a published version is immutable.");
  });
});

describe("github_release — draft, assets, publish; safe re-run (real curl + jq, fake GitHub)", () => {
  const env = () => ({
    CI_COMMIT_SHA: COMMIT, GITHUB_RELEASE_TOKEN: "ghtok", GITHUB_REPO: "Harumper/nexus",
    GITHUB_API_URL: base, GITHUB_UPLOADS_URL: base, GITHUB_TAG_WAIT: "0",
  });
  const assets = () => {
    const d = mkd("nexus-assets-");
    for (const n of ["nexus-agent-linux-amd64", "nexus-agent-linux-arm64", "SHA256SUMS"]) writeFileSync(join(d, n), `content-${n}`);
    const notes = join(mkd("nexus-notes-"), "notes.md");
    writeFileSync(notes, "### Added\n- x\n");
    return { d, notes };
  };

  it("tag not (yet) on the mirror → refused, nothing created", async () => {
    gh.tagSha = "";
    const { d, notes } = assets();
    const r = await sh(`github_release v3.0.0 "${d}" "${notes}" false true`, env());
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("not on GitHub after 0s");
    expect(gh.created).toHaveLength(0);
  });

  it("tag on another commit (annotated) → refused", async () => {
    gh.tagSha = "deadbeef"; gh.annotated = true;
    const { d, notes } = assets();
    const r = await sh(`github_release v3.0.0 "${d}" "${notes}" false true`, env());
    expect(r.out).toContain(`points to deadbeef, not ${COMMIT}`);
    expect(gh.created).toHaveLength(0);
  });

  it("creates a DRAFT, uploads every asset, then publishes with make_latest", async () => {
    gh.tagSha = COMMIT;
    const { d, notes } = assets();
    const r = await sh(`github_release v3.0.0 "${d}" "${notes}" false true`, env());
    expect(r.rc, r.out).toBe(0);
    expect(gh.created[0]).toMatchObject({ tag_name: "v3.0.0", name: "Nexus 3.0.0", draft: true, prerelease: false, body: "### Added\n- x\n" });
    const rel = gh.releases.get("v3.0.0");
    expect(gh.assets.get(rel.id)!.map((a) => a.name).sort()).toEqual(["SHA256SUMS", "nexus-agent-linux-amd64", "nexus-agent-linux-arm64"]);
    expect(gh.patched.at(-1)).toEqual({ draft: false, make_latest: "true" });
    expect(r.out).toContain("GitHub Release v3.0.0 published: https://github.com/Harumper/nexus/releases/tag/v3.0.0");

    // re-run: same assets → nothing uploaded again
    const again = await sh(`github_release v3.0.0 "${d}" "${notes}" false true`, env());
    expect(again.rc, again.out).toBe(0);
    expect(again.out.match(/already there, identical/g)).toHaveLength(3);
    expect(gh.assets.get(rel.id)).toHaveLength(3);

    // a published asset that differs → refused
    gh.tamper = "SHA256SUMS";
    const bad = await sh(`github_release v3.0.0 "${d}" "${notes}" false true`, env());
    expect(bad.rc).not.toBe(0);
    expect(bad.out).toContain("release asset SHA256SUMS already exists with DIFFERENT content.");
    gh.tamper = "";
  });

  it("an -rc is a prerelease and never 'latest'", async () => {
    gh.tagSha = COMMIT; gh.annotated = false;
    const { d, notes } = assets();
    const r = await sh(`github_release v3.1.0-rc.1 "${d}" "${notes}" true false`, env());
    expect(r.rc, r.out).toBe(0);
    expect(gh.created.at(-1)).toMatchObject({ prerelease: true });
    expect(gh.patched.at(-1)).toEqual({ draft: false, make_latest: "false" });
  });

  it("the token only ever travels in the Authorization header", () => {
    const lib = read("scripts/ci-release-lib.sh");
    expect(lib).not.toMatch(/curl[^\n]*-u\s+"?\$GHCR_USER/);
    expect(lib).not.toMatch(/\?access_token=|token=\$/);
    expect(lib).not.toMatch(/docker login[^\n]*-p\b/);
    expect(lib).toContain(`printf 'header = "Authorization: Bearer %s"\\n' "$GITHUB_RELEASE_TOKEN"`);
    expect(lib).toContain(`printf '%s\\n' "$GHCR_TOKEN" | docker login ghcr.io -u "$GHCR_USER" --password-stdin`);
  });
});

describe("CI wiring", () => {
  it("assemble-backend: FROM the tested backend:<sha>, manual (blocking) on tags, automatic on master", () => {
    const j = job("assemble-backend");
    expect(j).toContain('assemble_backend "$CI_REGISTRY_IMAGE/backend:$CI_COMMIT_SHA" "$CI_REGISTRY_IMAGE/backend-signed:$CI_COMMIT_SHA" "$SERVED_AGENT_VERSION"');
    expect(j).toMatch(/- if: '\$CI_COMMIT_TAG'\n\s+when: manual\n\s+allow_failure: false/);
    expect(j).toContain(`- if: '$CI_COMMIT_BRANCH == "master"'`);
    expect(j).toMatch(/needs:\n\s+- version\n\s+- build-backend/);
    const lib = read("scripts/ci-release-lib.sh");
    expect(lib).toContain("FROM $base\nCOPY agent/ /app/agent/");
    expect(lib).toContain("fetch_signed_agent \"$av\" \"$w/ctx/agent\" keys/nexus-release.pub");
  });

  it("publish-release: manual, release and rc tags only, after assemble-backend", () => {
    const j = job("publish-release");
    expect(j).toContain("stage: publish");
    expect(j).toContain("if: '$CI_COMMIT_TAG =~ /^v[0-9]+\\.[0-9]+\\.[0-9]+(-rc\\.[0-9]+)?$/'");
    expect(j).toMatch(/when: manual/);
    expect(j).toMatch(/- assemble-backend/);
    expect(j).toContain("publish_release");
    expect(ci).toMatch(/stages:\n\s+- test\n\s+- build\n\s+- release\n\s+- publish\n\s+- deploy/);
  });

  it("deploy-prod runs backend-signed:<sha> and checks the embedded agent", () => {
    const j = job("deploy-prod");
    expect(j).toContain('echo "$CI_REGISTRY_IMAGE/backend-signed:$CI_COMMIT_SHA"');
    expect(j).toMatch(/- assemble-backend/);
    expect(j).not.toMatch(/- build-backend/);
    expect(j).toContain("docker exec nexus-backend cat /app/agent/VERSION");
    expect(j).toContain("still has NEXUS_AGENT_RELEASE_DIR set");
    expect(j).toContain("test -s /app/agent/$arch/nexus-agent -a -s /app/agent/$arch/nexus-agent.minisig");
  });

  it("version job: SERVED_AGENT_VERSION (this agent once released, else the last release's) and rc versions", () => {
    const j = job("version");
    expect(j).toContain('SERVED_AGENT_VERSION="$AGENT_VERSION"');
    expect(j).toContain('C="$(git rev-list -1 "$LAST_TAG" -- agent/ scripts/build-agent-release.sh)"');
    expect(j).toContain("SERVED_AGENT_VERSION=%s");
    expect(j).toContain("grep -Eq '^v[0-9]+\\.[0-9]+\\.[0-9]+(-rc\\.[0-9]+)?$'");
  });

  it("images link to the public repository (ghcr.io)", () => {
    expect(job("build-backend")).toContain('--label "org.opencontainers.image.source=$PUBLIC_SOURCE_URL"');
    expect(job("build-frontend")).toContain('--label "org.opencontainers.image.source=$PUBLIC_SOURCE_URL"');
  });

  it("no /release left: compose, nexus-release.sh", () => {
    expect(read("docker-compose.yml")).not.toContain("/release:");
    expect(read("scripts/nexus-release.sh")).not.toMatch(/\brsync\b/);
  });
});
