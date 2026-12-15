import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

// CI: this file runs real processes / bcrypt / real timers, several seconds on a
// loaded runner — an explicit generous timeout (the default 5 s is a hang guard,
// not a performance budget).
vi.setConfig({ testTimeout: 30_000 });

// RELEASE-R4 — public release and production on the embedded signed agent:
//   assemble-backend: backend-signed:<key> = FROM tested backend:<key> + the
//     agent verified (SHA256SUMS + minisign, project key) in /app/agent/<arch>/;
//   deploy-prod runs backend-signed:<key>; no /release, no rsync any more.
// PUBLISH-BUTTONS — one way to publish each thing, two buttons on master:
//   publish-github: this commit + its tags, fast-forward only, never forced;
//   publish-ghcr: the release of this commit (vX.Y.Z, else the highest rc) in one
//     click — the TAG pipeline's images on ghcr.io (version never rewritten,
//     X.Y/latest only for the highest final) + the GitHub Release (draft →
//     assets → published, rc = prerelease). The tag pipeline publishes nothing.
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
const reg = {
  public: new Set<string>(),
  tags: new Map<string, string[]>([["h/nexus-backend", ["0.5.0"]], ["h/nexus-frontend", ["0.5.0"]]]),
  seen: [] as Array<{ auth: string; accept: string; path: string }>,
};

const ciReg = { images: new Set<string>(), seen: [] as Array<{ auth: string; accept: string }> };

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
    // GHCR-CHECK — anonymous pulls: a token asked WITHOUT credentials is granted
    // for a public package only (ghcr.io answers 403 for a private one)
    if (p === "/token" && !req.headers.authorization && url.searchParams.get("service") === "reg") {
      const repo = /^repository:(.+):pull$/.exec(url.searchParams.get("scope") ?? "")?.[1] ?? "";
      return reg.public.has(repo) ? send(200, { token: `anon:${repo}` }) : send(403, { errors: [{ code: "DENIED" }] });
    }
    // ASSEMBLE-PENDING — the GitLab registry, with the job's registry credentials
    if (p === "/cijwt") {
      const ok = req.headers.authorization === `Basic ${Buffer.from("gitlab-ci-token:cipass").toString("base64")}`
        && url.searchParams.get("service") === "container_registry";
      const repo = /^repository:(.+):pull$/.exec(url.searchParams.get("scope") ?? "")?.[1] ?? "";
      return ok ? send(200, { token: `ci:${repo}` }) : send(401, {});
    }
    const cm = /^\/v2\/(grp\/.+)\/manifests\/([^/]+)$/.exec(p);
    if (cm) {
      ciReg.seen.push({ auth: String(req.headers.authorization ?? ""), accept: String(req.headers.accept ?? "") });
      if (req.headers.authorization !== `Bearer ci:${cm[1]}`) {
        res.setHeader("www-authenticate", `Bearer realm="${base}/cijwt",service="container_registry",scope="repository:${cm[1]}:pull"`);
        return send(401, { errors: [{ code: "UNAUTHORIZED" }] });
      }
      return ciReg.images.has(`${cm[1]}:${cm[2]}`) ? send(200, { schemaVersion: 2 }) : send(404, { errors: [{ code: "MANIFEST_UNKNOWN" }] });
    }
    const mf = /^\/v2\/(.+)\/manifests\/([^/]+)$/.exec(p);
    if (mf) {
      reg.seen.push({ auth: String(req.headers.authorization ?? ""), accept: String(req.headers.accept ?? ""), path: p });
      if (req.headers.authorization !== `Bearer anon:${mf[1]}`) {
        res.setHeader("www-authenticate", `Bearer realm="${base}/token",service="reg",scope="repository:${mf[1]}:pull"`);
        return send(401, { errors: [{ code: "UNAUTHORIZED" }] });
      }
      return (reg.tags.get(mf[1]) ?? []).includes(mf[2]) ? send(200, { schemaVersion: 2 }) : send(404, { errors: [{ code: "MANIFEST_UNKNOWN" }] });
    }
    // A registry with the standard Bearer challenge (like ghcr.io)
    if (p === "/token") {
      const ok = req.headers.authorization === `Basic ${Buffer.from("harumper:ghcrtok").toString("base64")}`
        && url.searchParams.get("scope") === "repository:h/nexus-backend:pull" && url.searchParams.get("service") === "reg";
      return ok ? send(200, { token: "regtok" }) : send(401, {});
    }
    const tl = /^\/v2\/(.+)\/tags\/list$/.exec(p);
    if (tl) {
      if (req.headers.authorization !== "Bearer regtok") {
        res.setHeader("www-authenticate", `Bearer realm="${base}/token",service="reg",scope="repository:${tl[1]}:pull"`);
        return send(401, { errors: [{ code: "UNAUTHORIZED" }] });
      }
      return tl[1] === "h/nexus-backend" ? send(200, { name: tl[1], tags: ["0.1.0", "latest"] }) : send(404, { errors: [{ code: "NAME_UNKNOWN" }] });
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
    expect(lib).toContain(`printf '%s\\n' "$GHCR_TOKEN" | docker login "$GHCR_REGISTRY" -u "$GHCR_USER" --password-stdin`);
    expect(lib).toContain(`printf 'user = "%s:%s"\\n' "$GHCR_USER" "$GHCR_TOKEN"`); // curl -K -: stdin, not argv
  });
});

describe("ghcr_tags — standard registry Bearer challenge (ghcr.io)", () => {
  const env = { GHCR_USER: "harumper", GHCR_TOKEN: "ghcrtok", GHCR_REGISTRY: "reg" };
  it("401 challenge → token from the realm → tags", async () => {
    const r = await sh(`ghcr_tags h/nexus-backend`, { ...env, GHCR_API_URL: base });
    expect(r.rc, r.out).toBe(0);
    expect(r.out.trim().split("\n")).toEqual(["0.1.0", "latest"]);
  });
  it("unknown package → no tags (first publication); bad credentials → refused", async () => {
    // the realm only grants h/nexus-backend: another repo gets no token → refused, never "absent"
    const bad = await sh(`ghcr_tags h/nexus-backend`, { ...env, GHCR_TOKEN: "wrong", GHCR_API_URL: base });
    expect(bad.rc).not.toBe(0);
    expect(bad.out).toContain("REFUSED: no reg token for h/nexus-backend");
    expect(bad.out).not.toContain("wrong");
  });
});

// ---- a disposable git repository with releases, for the master buttons ----
const GIT_ID = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = async (cwd: string, ...args: string[]) =>
  (await run("git", args, { cwd, env: { ...process.env, ...GIT_ID, GIT_CONFIG_NOSYSTEM: "1", HOME: cwd } })).stdout.trim();
async function releaseRepo(v: string, opts: { tag?: string; frontend?: string } = {}) {
  const d = mkd("nexus-relrepo-");
  await git(d, "init", "-q", "-b", "master");
  await git(d, "config", "user.email", "t@t"); await git(d, "config", "user.name", "t");
  mkdirSync(join(d, "backend")); mkdirSync(join(d, "frontend")); mkdirSync(join(d, "agent"));
  writeFileSync(join(d, "agent/main.go"), "package main\n");
  writeFileSync(join(d, "backend/package.json"), `{\n  "name": "b",\n  "version": "1.0.0",\n}\n`);
  writeFileSync(join(d, "frontend/package.json"), `{\n  "name": "f",\n  "version": "1.0.0",\n}\n`);
  writeFileSync(join(d, "CHANGELOG.md"), "## [1.0.0]\n- one\n");
  await git(d, "add", "-A"); await git(d, "commit", "-qm", "1.0.0"); await git(d, "tag", "v1.0.0");
  writeFileSync(join(d, "backend/package.json"), `{\n  "name": "b",\n  "version": "${v}",\n}\n`);
  writeFileSync(join(d, "frontend/package.json"), `{\n  "name": "f",\n  "version": "${opts.frontend ?? v}",\n}\n`);
  writeFileSync(join(d, "CHANGELOG.md"), `## [${v}]\n- two\n\n## [1.0.0]\n- one\n`);
  await git(d, "add", "-A"); await git(d, "commit", "-qm", v);
  if (opts.tag) await git(d, "tag", opts.tag);
  return { d, head: await git(d, "rev-parse", "HEAD") };
}

describe("publish_ghcr — refusals before anything is pulled or pushed", () => {
  const env = (head: string) => ({
    CI_COMMIT_SHA: head, GHCR_USER: "u", GHCR_TOKEN: "t", GHCR_NAMESPACE: "h", GITHUB_RELEASE_TOKEN: "g", GITHUB_REPO: "H/n",
    CI_REGISTRY_IMAGE: "reg.test/nexus", CI_PROJECT_DIR: mkd("nexus-proj-"), HOME: tmpdir(),
  });
  it("a -dev version, versions that differ, no CHANGELOG section", async () => {
    let { d, head } = await releaseRepo("1.1.0-dev");
    expect((await sh(`publish_ghcr`, env(head), d)).out).toContain("version '1.1.0-dev' is not X.Y.Z — a dev or pre-release version is never published.");
    ({ d, head } = await releaseRepo("1.1.0", { frontend: "1.0.9" }));
    expect((await sh(`publish_ghcr`, env(head), d)).out).toContain("versions differ — backend 1.1.0, frontend 1.0.9");
  });
  it("the release is not tagged yet, or its tag is on another commit", async () => {
    let { d, head } = await releaseRepo("1.1.0");
    expect((await sh(`publish_ghcr`, env(head), d)).out).toContain("no tag v1.1.0 (nor v1.1.0-rc.N) on this commit yet");
    ({ d, head } = await releaseRepo("1.1.0"));
    await git(d, "tag", "v1.1.0", "HEAD~1");
    const r = await sh(`publish_ghcr`, env(head), d);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain(`v1.1.0 is on ${await git(d, "rev-parse", "HEAD~1")}, not on this commit ${head}`);
  });
  it("the release tag on this commit: vX.Y.Z, else the highest vX.Y.Z-rc.N; its tag-pipeline images", async () => {
    let { d, head } = await releaseRepo("1.1.0");
    await git(d, "tag", "v1.1.0-rc.2"); await git(d, "tag", "v1.1.0-rc.10"); await git(d, "tag", "v1.1.0-rc.9");
    let r = await sh(`publish_ghcr`, env(head), d); // no docker here: stops at the first pull
    expect(r.out).toContain("Release 1.1.0-rc.10 (tag v1.1.0-rc.10, release candidate, agent 1.0.0)");
    expect(r.out).toContain("REFUSED: reg.test/nexus/backend-signed:v1.1.0-rc.10 is not in the registry");
    await git(d, "tag", "v1.1.0");
    r = await sh(`publish_ghcr`, env(head), d);
    expect(r.out).toContain("Release 1.1.0 (tag v1.1.0, agent 1.0.0)");
    expect(r.out).toContain("reg.test/nexus/backend-signed:v1.1.0 is not in the registry");
    // an rc of ANOTHER version on this commit does not count
    ({ d, head } = await releaseRepo("1.1.0"));
    await git(d, "tag", "v1.2.0-rc.1");
    expect((await sh(`publish_ghcr`, env(head), d)).out).toContain("no tag v1.1.0 (nor v1.1.0-rc.N) on this commit yet");
  });

  it("release_agent_of: the first release containing the last agent change", async () => {
    const { d } = await releaseRepo("1.1.0", { tag: "v1.1.0" });
    expect((await sh(`release_agent_of v1.1.0`, {}, d)).out.trim()).toBe("1.0.0"); // agent unchanged since 1.0.0
    writeFileSync(join(d, "agent/main.go"), "package main // changed\n");
    await git(d, "commit", "-qam", "agent change"); await git(d, "tag", "v1.2.0");
    expect((await sh(`release_agent_of v1.2.0`, {}, d)).out.trim()).toBe("1.2.0");
    // an rc with an agent change ships the last FINAL release's agent (only finals sign one)
    writeFileSync(join(d, "agent/main.go"), "package main // changed again\n");
    await git(d, "commit", "-qam", "agent change 2"); await git(d, "tag", "v1.3.0-rc.1");
    expect((await sh(`release_agent_of v1.3.0-rc.1`, {}, d)).out.trim()).toBe("1.2.0");
  });
});

describe("publish_github — real git push to a disposable remote, never forced", () => {
  const env = (head: string, remote: string) => ({ CI_COMMIT_SHA: head, GITHUB_RELEASE_TOKEN: "pushtok", GITHUB_PUSH_URL: remote, GITHUB_REPO: "Harumper/nexus", HOME: tmpdir() });
  it("fast-forward + tags; re-run = nothing; diverged → refused; moved tag → refused", async () => {
    const { d, head } = await releaseRepo("1.1.0", { tag: "v1.1.0" });
    const remote = mkd("nexus-ghremote-");
    await git(remote, "init", "-q", "--bare");
    await git(d, "push", "-q", remote, "HEAD~1:refs/heads/master"); // GitHub has 1.0.0 only
    let r = await sh(`publish_github`, env(head, remote), d);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain("(fast-forward, 1 commit(s))");
    expect(await git(remote, "rev-parse", "master", "v1.0.0", "v1.1.0")).toBe([head, await git(d, "rev-parse", "v1.0.0"), head].join("\n"));
    r = await sh(`publish_github`, env(head, remote), d);
    expect(r.out).toContain("Nothing to publish");
    // a commit made on GitHub only
    const x = await git(remote, "commit-tree", `${head}~1^{tree}`, "-p", `${head}~1`, "-m", "edited on GitHub");
    await git(remote, "update-ref", "refs/heads/master", x);
    r = await sh(`publish_github`, env(head, remote), d);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("REFUSED: GitHub master has DIVERGED from GitLab master — never forced.");
    expect(await git(remote, "rev-parse", "master")).toBe(x);
    // a tag already published elsewhere is never moved
    await git(remote, "update-ref", "refs/heads/master", head);
    await git(remote, "update-ref", "refs/tags/v1.1.0", `${head}~1`);
    r = await sh(`publish_github`, env(head, remote), d);
    expect(r.out).toContain("REFUSED: tag v1.1.0 is on GitHub as");
    expect(r.out).not.toContain("pushtok");
  });
  it("lists sensitive tracked files without blocking; the token goes through GIT_ASKPASS only", async () => {
    const { d } = await releaseRepo("1.1.0");
    mkdirSync(join(d, "pentest")); writeFileSync(join(d, "pentest/notes.md"), "x"); writeFileSync(join(d, "CLAUDE.md"), "x");
    writeFileSync(join(d, ".env.example"), "x");
    await git(d, "add", "-A"); await git(d, "commit", "-qm", "s");
    const r = await sh(`list_sensitive_tracked`, {}, d);
    expect(r.out).toContain("  CLAUDE.md\n  pentest/notes.md\n");
    expect(r.out).not.toContain(".env.example");
    const lib = read("scripts/ci-release-lib.sh");
    expect(lib).toContain('export GIT_ASKPASS="$ask" GIT_TERMINAL_PROMPT=0');
    expect(lib).toContain("git -c credential.helper= -c core.askPass=");
    expect(lib).not.toMatch(/https:\/\/[^"\s]*\$\{?GITHUB_RELEASE_TOKEN/);
    expect(lib).not.toMatch(/push[^\n]*(--force|-f\b|\+refs)/);
  });
});

describe("CI wiring", () => {
  it("images keyed by tag on a tag pipeline, by commit otherwise (no master/tag overwrite)", () => {
    expect(job(".docker-build")).toContain('IMAGE_KEY="${CI_COMMIT_TAG:-$CI_COMMIT_SHA}"');
    for (const j of ["build-backend", "build-frontend"]) {
      expect(job(j)).toContain('-t "$IMG:$IMAGE_KEY"');
      expect(job(j)).toContain('push_verified "$IMG:$IMAGE_KEY"');
      expect(job(j)).toContain('--label "org.opencontainers.image.revision=$CI_COMMIT_SHA"');
    }
  });

  it("assemble-backend: FROM the tested backend:<key>, manual (blocking) on tags, automatic on master", () => {
    const j = job("assemble-backend");
    expect(j).toContain('assemble_backend "$CI_REGISTRY_IMAGE/backend:$IMAGE_KEY" "$CI_REGISTRY_IMAGE/backend-signed:$IMAGE_KEY" "$SERVED_AGENT_VERSION"');
    expect(j).toMatch(/- if: '\$CI_COMMIT_TAG'\n\s+when: manual\n\s+allow_failure: false/);
    expect(j).toContain(`- if: '$CI_COMMIT_BRANCH == "master"'`);
    expect(j).toMatch(/needs:\n\s+- version\n\s+- build-backend/);
    const lib = read("scripts/ci-release-lib.sh");
    expect(lib).toContain("FROM $base\nCOPY agent/ /app/agent/");
    expect(lib).toContain("fetch_signed_agent \"$av\" \"$w/ctx/agent\" keys/nexus-release.pub");
  });

  it("two manual buttons on master; the tag pipeline publishes nothing", () => {
    const pg = job("publish-github"), pc = job("publish-ghcr");
    for (const j of [pg, pc]) {
      expect(j).toContain("stage: publish");
      expect(j).toMatch(/- if: '\$CI_COMMIT_BRANCH == "master"'\n\s+when: manual\n\s+allow_failure: true/);
      expect(j).toContain("needs: []");
      expect(j).toContain("GIT_DEPTH: 0");
      expect(j).not.toContain("CI_COMMIT_TAG");
    }
    expect(pg).toContain("publish_github");
    expect(pc).toContain("publish_ghcr");
    expect(ci).not.toMatch(/\n(publish-release|github-release):\n/);
    // in a tag pipeline, the only manual jobs are assemble-backend and deploy-prod
    const manualOnTags = Object.keys(Object.fromEntries(
      [...ci.matchAll(/\n([a-z][a-z0-9-]*):\n/g)].map((m) => [m[1], 1]),
    )).filter((n) => {
      const j = job(n);
      return /CI_COMMIT_TAG/.test(j) && /when: manual/.test(j) && !/CI_COMMIT_BRANCH == "master"'\n\s+when: manual/.test(j);
    });
    expect(manualOnTags.sort()).toEqual(["assemble-backend", "deploy-prod"]);
    // one click = images + Release; the GitHub tag is checked before anything is pushed
    const lib = read("scripts/ci-release-lib.sh");
    const body = lib.slice(lib.indexOf("\npublish_ghcr() ("), lib.indexOf("\n)\n", lib.indexOf("\npublish_ghcr() (")));
    expect(body).toContain('src_b="$CI_REGISTRY_IMAGE/backend-signed:$tag"; src_f="$CI_REGISTRY_IMAGE/frontend:$tag"');
    expect(body).toContain("verify_embedded_agent");
    const at = (x: string) => { const i = body.indexOf(x); expect(i, x).toBeGreaterThan(-1); return i; };
    expect(at('gh_tag_on_commit "$tag"')).toBeLessThan(at('publish_image "$src_b"'));
    expect(at('publish_image "$src_f"')).toBeLessThan(at('github_release "$tag"'));
    expect(lib).not.toContain("github_release_job");
    expect(ci).toMatch(/stages:\n\s+- test\n\s+- build\n\s+- release\n\s+- publish\n\s+- deploy/);
  });

  it("deploy-prod runs backend-signed:<key> and checks the embedded agent", () => {
    const j = job("deploy-prod");
    expect(j).toContain('IMAGE_KEY="${CI_COMMIT_TAG:-$CI_COMMIT_SHA}"');
    expect(j).toContain('echo "$CI_REGISTRY_IMAGE/backend-signed:$IMAGE_KEY"');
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

// GHCR-CHECK — publish-ghcr ends by pulling the release images the way an
// install does: anonymously. A new ghcr.io package is private (pushed with our
// token, UNAUTHORIZED for everyone else) — the job fails before the Release.
describe("GHCR-CHECK — the release images answer an anonymous pull", () => {
  const COMPOSE = "services:\n  db:\n    image: postgres:16-alpine\n  backend:\n    image: ${NEXUS_REGISTRY:-reg/h}/nexus-backend:${NEXUS_VERSION:?Set NEXUS_VERSION}\n  frontend:\n    image: ${NEXUS_REGISTRY:-reg/h}/nexus-frontend:${NEXUS_VERSION:?Set NEXUS_VERSION}\n";
  const compose = () => { const d = mkd("ghcr-check-"); writeFileSync(join(d, "c.yml"), COMPOSE); return join(d, "c.yml"); };
  // credentials in the environment must NOT be used
  const env = () => ({ GHCR_API_URL: base, GHCR_USER: "harumper", GHCR_TOKEN: "ghcrtok", GITHUB_RELEASE_TOKEN: "ghtok" });

  it("the release compose's images: ours, at the release version (postgres is not)", async () => {
    const r = await sh(`compose_release_images`);
    expect(r.rc, r.out).toBe(0);
    expect(r.out.trim().split("\n")).toEqual(["ghcr.io/harumper/nexus-backend", "ghcr.io/harumper/nexus-frontend"]);
    expect((await sh(`compose_release_images ${compose()}`)).out.trim().split("\n")).toEqual(["reg/h/nexus-backend", "reg/h/nexus-frontend"]);
  });

  it("both public → OK; every request anonymous, with the OCI manifest + OCI index + Docker v2 Accept", async () => {
    reg.public = new Set(["h/nexus-backend", "h/nexus-frontend"]); reg.seen = [];
    const r = await sh(`check_release_images_public 0.5.0 ${compose()}`, env());
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain("anonymous pull OK: reg/h/nexus-backend:0.5.0");
    expect(r.out).toContain("anonymous pull OK: reg/h/nexus-frontend:0.5.0");
    expect(reg.seen.map((s) => s.path)).toEqual(["/v2/h/nexus-backend/manifests/0.5.0", "/v2/h/nexus-backend/manifests/0.5.0", "/v2/h/nexus-frontend/manifests/0.5.0", "/v2/h/nexus-frontend/manifests/0.5.0"]);
    for (const s of reg.seen) {
      expect(s.auth === "" || s.auth.startsWith("Bearer anon:"), s.auth).toBe(true);
      for (const t of ["application/vnd.oci.image.manifest.v1+json", "application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.v2+json"]) expect(s.accept).toContain(t);
    }
  });

  it("a private package → REFUSED with what to do, the other one still checked", async () => {
    reg.public = new Set(["h/nexus-backend"]);
    const r = await sh(`check_release_images_public 0.5.0 ${compose()}`, env());
    expect(r.rc).toBe(1);
    expect(r.out).toContain("anonymous pull OK: reg/h/nexus-backend:0.5.0");
    expect(r.out).toContain("REFUSED: reg/h/nexus-frontend:0.5.0 answers HTTP 401 without credentials — private or missing image: make the package public on GitHub (Packages → nexus-frontend → Package settings → Change visibility → Public), then re-run this job.");
    expect(r.out).not.toContain("ghcrtok");
  });

  it("the first image private → the second one still checked (every problem in one run)", async () => {
    reg.public = new Set(["h/nexus-frontend"]);
    const r = await sh(`check_release_images_public 0.5.0 ${compose()}`, env());
    expect(r.rc).toBe(1);
    expect(r.out).toContain("REFUSED: reg/h/nexus-backend:0.5.0 answers HTTP 401");
    expect(r.out).toContain("anonymous pull OK: reg/h/nexus-frontend:0.5.0");
  });

  it("check_compose_pulls: the compose must pull what the job publishes (case-insensitive), else REFUSED", async () => {
    const f = compose();
    expect((await sh(`check_compose_pulls reg/H/nexus-backend reg/h/nexus-frontend ${f}`)).rc).toBe(0);
    const r = await sh(`check_compose_pulls reg/fork/nexus-backend reg/fork/nexus-frontend ${f}`);
    expect(r.rc).toBe(1);
    expect(r.out).toContain(`REFUSED: ${f} pulls reg/h/nexus-backend reg/h/nexus-frontend by default, this job publishes reg/fork/nexus-backend reg/fork/nexus-frontend.`);
    expect((await sh(`check_compose_pulls ghcr.io/harumper/nexus-backend ghcr.io/harumper/nexus-frontend`)).rc).toBe(0); // the real file
  });

  it("a missing version → REFUSED (404); an unreachable registry → REFUSED (000)", async () => {
    reg.public = new Set(["h/nexus-backend", "h/nexus-frontend"]);
    const r = await sh(`check_release_images_public 9.9.9 ${compose()}`, env());
    expect(r.rc).toBe(1);
    expect(r.out).toContain("reg/h/nexus-backend:9.9.9 answers HTTP 404 without credentials");
    const off = await sh(`check_release_images_public 0.5.0 ${compose()}`, { ...env(), GHCR_API_URL: "http://127.0.0.1:9" });
    expect(off.rc).toBe(1);
    expect(off.out).toContain("answers HTTP 000 without credentials");
  });

  it("a compose without release images → REFUSED, never a silent pass", async () => {
    const d = mkd("ghcr-check-"); writeFileSync(join(d, "c.yml"), "services:\n  db:\n    image: postgres:16-alpine\n");
    const r = await sh(`check_release_images_public 0.5.0 ${join(d, "c.yml")}`, env());
    expect(r.rc).toBe(1);
    expect(r.out).toContain("REFUSED: no release image");
  });

  it("publish_ghcr: compose = what it publishes (before any push); anonymous check after the pushes, logged out, before the Release", () => {
    const lib = read("scripts/ci-release-lib.sh");
    const body = lib.slice(lib.indexOf("\npublish_ghcr() ("), lib.indexOf("\n)\n", lib.indexOf("\npublish_ghcr() (")));
    const i = (s: string) => { const k = body.indexOf(s); expect(k, s).toBeGreaterThan(-1); return k; };
    expect(i('check_compose_pulls "$rb" "$rf" docker-compose.release.yml || exit 1')).toBeLessThan(i("docker login"));
    expect(i('publish_image "$src_f"')).toBeLessThan(i('docker logout "$GHCR_REGISTRY" >/dev/null 2>&1 || true\n  check_release_images_public'));
    expect(i('check_release_images_public "$rv" docker-compose.release.yml || exit 1')).toBeLessThan(i('github_release "$tag"'));
    const fns = lib.slice(lib.indexOf("compose_release_images() ("), lib.indexOf("# publish_image <local image>"));
    expect(fns).not.toMatch(/\|\s*(head|tail)\b/); // no SIGPIPE under pipefail
    expect(fns).not.toMatch(/GHCR_TOKEN|GHCR_USER|GITHUB_RELEASE_TOKEN/); // anonymous
  });

  it("docker-compose.release.yml: no stale version example", () => {
    const c = read("docker-compose.release.yml");
    expect(c).not.toMatch(/e\.g\. \d+\.\d+\.\d+/);
    expect(c.match(/the release to run, X\.Y\.Z: the version of the GitHub Release this file comes from/g)).toHaveLength(2);
  });
});


// ASSEMBLE-PENDING — the master pipeline of a version commit computes the new
// agent version as soon as its tag exists, but that agent is published and signed
// only later (tag pipeline's release-build, then nexus-release.sh). v0.5.0:
// assemble-backend red with "SHA256SUMS not in the Package Registry (HTTP 404)".
// Now: exit 3 (allowed) only on a branch when NOTHING of that agent exists yet;
// deploy-prod refuses when backend-signed:<key> is missing.
describe("ASSEMBLE-PENDING — a branch pipeline ahead of its agent's signature", () => {
  const SCRIPT = (() => {
    const j = job("assemble-backend");
    const m = /script:\n\s+- \|\n([\s\S]*?)\n  needs:/.exec(j);
    expect(m).not.toBeNull();
    return m![1].split("\n").map((l) => l.replace(/^ {6}/, "")).join("\n");
  })();
  let bin = "";
  beforeAll(() => {
    bin = mkd("assemble-bin-");
    // apk does nothing; docker fails loudly (assemble_backend must never be reached when pending)
    writeFileSync(join(bin, "apk"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(bin, "docker"), "#!/bin/sh\necho \"DOCKER CALLED: $*\" >&2\nexit 3\n");
    chmodSync(join(bin, "apk"), 0o755); chmodSync(join(bin, "docker"), 0o755);
  });
  // the job's REAL script (from .gitlab-ci.yml), run with sh in the repo
  const job_ = async (env: Record<string, string>) => {
    try {
      const r = await run("sh", ["-c", SCRIPT], {
        cwd: ROOT,
        env: { PATH: `${bin}:${process.env.PATH}`, CI_API_V4_URL: `${base}/api/v4`, CI_PROJECT_ID: "7", CI_JOB_TOKEN: "job",
          CI_REGISTRY_IMAGE: "reg/grp/nexus", IMAGE_KEY: "abc", CI_PROJECT_DIR: mkd("assemble-dir-"), ...env },
      });
      return { rc: 0, out: r.stdout + r.stderr };
    } catch (e: any) {
      return { rc: e.code as number, out: String(e.stdout) + String(e.stderr) };
    }
  };

  it("branch pipeline, no .minisig of agent X.Y.Z → exit 3 with the message, docker never called — binaries published (release-build) or not", async () => {
    publishAgent("4.1.0", { unsigned: true }); // release-build ran, nexus-release.sh not yet
    pkgs.set("nexus-agent/4.2.0/VERSION", Buffer.from("4.2.0\n"));
    for (const v of ["4.0.0", "4.1.0", "4.2.0"]) {
      const r = await job_({ SERVED_AGENT_VERSION: v });
      expect(r.rc, v + r.out).toBe(3);
      expect(r.out).toContain(`PENDING: agent ${v} is not signed yet (no .minisig under nexus-agent/${v}/ in the Package Registry) — the assembly will be done through nexus-release.sh (tag pipeline v${v}'s assemble-backend).`);
      expect(r.out).not.toContain("DOCKER CALLED");
    }
  });

  it("every other case stays red (exit 1): tag pipeline, one .minisig only, bad signature, SHA256SUMS missing, auth refused, registry down", async () => {
    publishAgent("4.1.0", { unsigned: true });
    pkgs.set("nexus-agent/4.3.0/nexus-agent-linux-arm64.minisig", Buffer.from("SIG:x"));
    publishAgent("4.5.0", { badSig: "amd64" });
    publishAgent("4.6.0"); pkgs.delete("nexus-agent/4.6.0/SHA256SUMS");
    publishAgent("4.7.0", { unsigned: true }); pkgs.set("nexus-agent/4.7.0/nexus-agent-linux-amd64.minisig", Buffer.from("SIG:x"));
    const cases: Array<[Record<string, string>, string]> = [
      [{ SERVED_AGENT_VERSION: "4.0.0", CI_COMMIT_TAG: "v4.0.0" }, "not in the Package Registry (HTTP 404)"],
      [{ SERVED_AGENT_VERSION: "4.1.0", CI_COMMIT_TAG: "v4.1.0" }, "agent 4.1.0 is not signed yet"],
      [{ SERVED_AGENT_VERSION: "4.3.0" }, "nexus-agent/4.3.0/SHA256SUMS not in the Package Registry (HTTP 404)"],
      [{ SERVED_AGENT_VERSION: "4.7.0" }, "agent 4.7.0 is not signed yet (nexus-agent-linux-arm64.minisig: HTTP 404)"],
      [{ SERVED_AGENT_VERSION: "4.5.0" }, "the amd64 signature does not verify with the project key"],
      [{ SERVED_AGENT_VERSION: "4.6.0" }, "nexus-agent/4.6.0/SHA256SUMS not in the Package Registry (HTTP 404)"],
      [{ SERVED_AGENT_VERSION: "4.0.0", CI_JOB_TOKEN: "wrong" }, "(HTTP 401)"],
      [{ SERVED_AGENT_VERSION: "4.0.0", CI_API_V4_URL: "http://127.0.0.1:9/api/v4" }, "nexus-agent/4.0.0/SHA256SUMS not in the Package Registry (HTTP 000) —"],
      [{ SERVED_AGENT_VERSION: "" }, "REFUSED: no released agent yet"],
      [{ SERVED_AGENT_VERSION: "4.0.0+agent.abc1234" }, "is not a released version"],
    ];
    const sb = stubBin(); // minisign that checks the fake signatures
    for (const [env, msg] of cases) {
      const r = await job_({ PATH: `${bin}:${sb}:${process.env.PATH}`, ...env });
      expect(r.rc, JSON.stringify(env) + r.out).toBe(1);
      expect(r.out, JSON.stringify(env)).toContain(msg);
      expect(r.out).not.toContain("PENDING:");
    }
  });

  it("a signed agent → assembled (reaches docker); a failure there is exit 1 even when the command returns 3", async () => {
    publishAgent("4.4.0");
    // stub minisign (checks the fake signatures); the docker stub exits 3 on `pull`
    const r = await job_({ SERVED_AGENT_VERSION: "4.4.0", PATH: `${bin}:${stubBin()}:${process.env.PATH}` });
    expect(r.rc, r.out).toBe(1);
    expect(r.out).toContain("Agent 4.4.0: sha256 (SHA256SUMS) and minisign signatures (project key) verified");
    expect(r.out).toContain("DOCKER CALLED: pull");
    expect(r.out).not.toContain("PENDING:");
  });

  it("CI: exit 3 allowed on the branch only; the tag rule stays blocking; 3 = ASSEMBLE_PENDING_EXIT, its only use", () => {
    const j = job("assemble-backend");
    expect(j).toMatch(/\n  allow_failure:\n    exit_codes: \[3\]\n/);
    expect(j).toMatch(/- if: '\$CI_COMMIT_TAG'\n\s+when: manual\n\s+allow_failure: false/);
    expect(read("scripts/ci-release-lib.sh")).toContain("\nASSEMBLE_PENDING_EXIT=3\n");
    expect(SCRIPT).toContain('if agent_release_pending "$SERVED_AGENT_VERSION"; then exit "$ASSEMBLE_PENDING_EXIT"; fi');
    expect(SCRIPT.match(/exit "\$ASSEMBLE_PENDING_EXIT"|exit 3\b/g)).toHaveLength(1);
    expect(SCRIPT).toContain('"$CI_PROJECT_DIR/assemble" || exit 1');
    expect(SCRIPT).toContain("apk add --no-cache curl minisign >/dev/null || exit 1");
    const lib = read("scripts/ci-release-lib.sh");
    const fn = lib.slice(lib.indexOf("agent_release_pending() ("), lib.indexOf("\n)\n", lib.indexOf("agent_release_pending() (")));
    expect(fn).toContain('[ -z "${CI_COMMIT_TAG:-}" ] || exit 1');
    expect(fn).not.toMatch(/\|\s*(head|tail)\b/);
  });

  it("check_deploy_image: present → OK; missing → REFUSED with what to do; credentials only on stdin", async () => {
    ciReg.images.add("grp/nexus/backend-signed:abc");
    const env = { CI_REGISTRY_API_URL: base, CI_REGISTRY_USER: "gitlab-ci-token", CI_REGISTRY_PASSWORD: "cipass" };
    const ok = await sh(`check_deploy_image reg/grp/nexus/backend-signed:abc`, env);
    expect(ok.rc, ok.out).toBe(0);
    expect(ok.out).toContain("image present: reg/grp/nexus/backend-signed:abc");
    expect(ciReg.seen.at(-1)!.accept).toContain("application/vnd.oci.image.index.v1+json");
    const miss = await sh(`check_deploy_image reg/grp/nexus/backend-signed:def`, env);
    expect(miss.rc).toBe(1);
    expect(miss.out).toContain("REFUSED: reg/grp/nexus/backend-signed:def does not exist — assemble-backend did not produce it for this pipeline");
    expect(miss.out).toContain("Nothing was changed on the server.");
    const bad = await sh(`check_deploy_image reg/grp/nexus/backend-signed:abc`, { ...env, CI_REGISTRY_PASSWORD: "wrong" });
    expect(bad.rc).toBe(1);
    expect(bad.out).toContain("cannot check that reg/grp/nexus/backend-signed:abc exists (registry HTTP 401)");
    const down = await sh(`check_deploy_image reg/grp/nexus/backend-signed:abc`, { ...env, CI_REGISTRY_API_URL: "http://127.0.0.1:9" });
    expect(down.out).toContain("(registry HTTP 000)");
    const lib = read("scripts/ci-release-lib.sh");
    const fn = lib.slice(lib.indexOf("ci_manifest_code() ("), lib.indexOf("\n)\n", lib.indexOf("check_deploy_image() (")));
    expect(fn).toContain(`printf 'user = "%s:%s"\\n' "$CI_REGISTRY_USER" "$CI_REGISTRY_PASSWORD"`); // curl -K -: stdin, not argv
    expect(fn).not.toMatch(/-u "\$CI_REGISTRY|\|\s*(head|tail)\b/);
  });

  it("deploy-prod checks backend-signed:<key> before anything reaches the server", () => {
    const j = job("deploy-prod");
    const at = (x: string) => { const i = j.indexOf(x); expect(i, x).toBeGreaterThan(-1); return i; };
    const check = at('check_deploy_image "$CI_REGISTRY_IMAGE/backend-signed:${CI_COMMIT_TAG:-$CI_COMMIT_SHA}" || exit 1');
    expect(check).toBeLessThan(at("ssh-agent"));
    expect(check).toBeLessThan(at("scp docker-compose.yml"));
    expect(j).toContain("apk add --no-cache openssh-client curl jq");
  });
});
