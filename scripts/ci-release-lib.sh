# ci-release-lib.sh — functions for assemble-backend (RELEASE-R4) and the three
# publication buttons (PUBLISH-BUTTONS), both on master. One way to publish each thing:
#   code + tags → publish-github · images + GitHub Release → publish-ghcr
# Sourced (`. scripts/ci-release-lib.sh`) by the CI jobs, after the
# .docker-build before_script that defines push_verified. POSIX sh.
# Every function runs in a SUBSHELL — `name() ( … )`, `exit` = return: sh has no
# local variables, and push_verified (YAML) sets globals such as `ref`.
#
# Trust chain, checked at every step: the signed agent comes from the GitLab
# Package Registry (nexus-agent/<agent version>/, written by release-build and
# nexus-release.sh); each binary must match SHA256SUMS AND carry a minisign
# signature valid for the PROJECT key committed in the repo (keys/nexus-release.pub).
# Nothing unsigned or mismatching is ever embedded or published.

RELEASE_ARCHS="amd64 arm64"

# --- versions -------------------------------------------------------------
is_final_version() { printf '%s' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; }
is_rc_version()    { printf '%s' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+-rc\.[0-9]+$'; }

# release_tag_plan <version> [existing tag]... → the image tags to point at this
# release, one per line:
#   - always the version itself (immutable — the caller refuses to move it);
#   - for a FINAL X.Y.Z: "X.Y" if it is the highest X.Y.* final, "latest" if it is
#     the highest final overall (a backport 1.2.5 after 1.3.0 moves 1.2, not latest);
#   - for a release candidate: nothing else (X.Y and latest never move for an -rc).
# Existing tags that are not final versions (rc, X.Y, latest, sha…) are ignored.
release_tag_plan() (
  v="$1"; shift
  echo "$v"
  is_final_version "$v" || exit 0
  finals="$( { for t in "$@"; do is_final_version "$t" && echo "$t"; done; echo "$v"; } | sort -V -u)"
  minor="${v%.*}"
  [ "$(printf '%s\n' "$finals" | grep -E "^$(printf '%s' "$minor" | sed 's/\./\\./g')\.[0-9]+$" | tail -n 1)" = "$v" ] && echo "$minor"
  [ "$(printf '%s\n' "$finals" | tail -n 1)" = "$v" ] && echo latest
  exit 0
)

# changelog_section <X.Y.Z> <CHANGELOG.md> → the body of "## [X.Y.Z]" (without
# the heading), up to the next "## [" heading or the link reference definitions
# at the end of the file ("[0.1.0]: https://…"). Empty if the section is missing.
changelog_section() (
  awk -v want="## [$1]" '
    index($0, "## [") == 1 { if (on) exit; if (index($0, want) == 1) { on = 1; next } }
    on && /^\[[^]]+\]: / { exit }
    on { print }
  ' "$2" | sed -e '/./,$!d'
)

# --- the signed agent -----------------------------------------------------
# fetch_signed_agent <agent version> <out dir> <public key file>
# Downloads nexus-agent/<version>/ from the Package Registry (job token) and
# lays it out as the backend serves it: <out>/VERSION, <out>/<arch>/nexus-agent,
# <out>/<arch>/nexus-agent.minisig (+ <out>/SHA256SUMS for the GitHub Release).
# Exits non-zero, saying why, unless everything verifies.
fetch_signed_agent() (
  av="$1"; out="$2"; pub="$3"
  is_final_version "$av" || { echo "REFUSED: agent version '$av' is not a released version (X.Y.Z) — nothing signed to embed."; exit 1; }
  grep -Eq '^RW[A-Za-z0-9+/]{54}$' "$pub" || { echo "REFUSED: $pub is not a minisign public key."; exit 1; }
  pkg="${CI_API_V4_URL}/projects/${CI_PROJECT_ID}/packages/generic/nexus-agent/${av}"
  dl="$out/.download"; mkdir -p "$dl"
  for f in SHA256SUMS VERSION nexus-agent-linux-amd64 nexus-agent-linux-arm64 \
           nexus-agent-linux-amd64.minisig nexus-agent-linux-arm64.minisig; do
    code="$(curl -sS -o "$dl/$f" -w '%{http_code}' -H "JOB-TOKEN: $CI_JOB_TOKEN" "$pkg/$f")" || code=000
    if [ "$code" != 200 ]; then
      case "$f" in
        *.minisig) echo "REFUSED: agent $av is not signed yet ($f: HTTP $code) — run scripts/nexus-release.sh approve on the signing machine first." ;;
        *) echo "REFUSED: nexus-agent/$av/$f not in the Package Registry (HTTP $code) — did release-build publish agent $av?" ;;
      esac
      exit 1
    fi
  done
  [ "$(tr -d '\r\n' < "$dl/VERSION")" = "$av" ] || { echo "REFUSED: package VERSION is not $av."; exit 1; }
  [ "$(wc -l < "$dl/SHA256SUMS" | tr -d ' ')" = 2 ] || { echo "REFUSED: SHA256SUMS must list exactly the two binaries."; exit 1; }
  (cd "$dl" && sha256sum -c SHA256SUMS) || { echo "REFUSED: a binary does not match SHA256SUMS."; exit 1; }
  for a in $RELEASE_ARCHS; do
    minisign -Vm "$dl/nexus-agent-linux-$a" -x "$dl/nexus-agent-linux-$a.minisig" -p "$pub" \
      || { echo "REFUSED: the $a signature does not verify with the project key ($pub)."; exit 1; }
    mkdir -p "$out/$a"
    cp "$dl/nexus-agent-linux-$a" "$out/$a/nexus-agent"
    cp "$dl/nexus-agent-linux-$a.minisig" "$out/$a/nexus-agent.minisig"
  done
  printf '%s\n' "$av" > "$out/VERSION"
  cp "$dl/SHA256SUMS" "$out/SHA256SUMS"
  echo "Agent $av: sha256 (SHA256SUMS) and minisign signatures (project key) verified for: $RELEASE_ARCHS"
)

# verify_embedded_agent <image> <agent version> <reference dir from fetch_signed_agent>
# The image must carry exactly the verified files in /app/agent, and the backend
# inside it must resolve them as its embedded source for every architecture.
verify_embedded_agent() (
  img="$1"; av="$2"; ref="$3"
  x="$(mktemp -d)"
  cid="$(docker create "$img")" || exit 1
  docker cp "$cid:/app/agent/." "$x/" || { docker rm "$cid" >/dev/null; echo "REFUSED: $img has no /app/agent."; exit 1; }
  docker rm "$cid" >/dev/null
  [ "$(tr -d '\r\n' < "$x/VERSION")" = "$av" ] || { echo "REFUSED: $img embeds agent $(cat "$x/VERSION"), expected $av."; exit 1; }
  for a in $RELEASE_ARCHS; do
    for f in nexus-agent nexus-agent.minisig; do
      cmp -s "$x/$a/$f" "$ref/$a/$f" || { echo "REFUSED: $img /app/agent/$a/$f differs from the verified release."; exit 1; }
    done
  done
  docker run --rm --entrypoint node "$img" -e '
    const b = require("/app/dist/services/agent-binaries.js");
    for (const a of ["amd64", "arm64"]) {
      const r = b.resolveAgentBinary(a);
      if (!r.ok || r.binary.source !== "embedded") { console.error(a, JSON.stringify(r)); process.exit(1); }
    }
    console.log("backend resolves the embedded agent for amd64 and arm64");' \
    || { echo "REFUSED: the backend in $img does not serve the embedded binaries."; exit 1; }
)

# assemble_backend <base image> <out image> <agent version> <work dir>
# FROM the tested backend image (not rebuilt) + the verified signed agent in
# /app/agent/<arch>/. Pushes <out image> (push_verified, from .docker-build).
assemble_backend() (
  base="$1"; outimg="$2"; av="$3"; w="$4"
  rm -rf "$w"; mkdir -p "$w/ctx/agent"
  fetch_signed_agent "$av" "$w/ctx/agent" keys/nexus-release.pub || exit 1
  rm -rf "$w/ctx/agent/.download"; rm -f "$w/ctx/agent/SHA256SUMS"
  chmod -R a+rX,go-w "$w/ctx/agent"
  docker pull "$base" || exit 1
  cat > "$w/ctx/Dockerfile" <<EOF
FROM $base
COPY agent/ /app/agent/
LABEL io.nexus.agent.version="$av" org.opencontainers.image.source="${PUBLIC_SOURCE_URL:-https://github.com/Harumper/nexus}"
EOF
  docker build --pull=false -t "$outimg" "$w/ctx" || exit 1
  verify_embedded_agent "$outimg" "$av" "$w/ctx/agent" || exit 1
  push_verified "$outimg"
)

# --- ASSEMBLE-PENDING: a branch pipeline ahead of its release's signature ---
# The master pipeline of a version commit computes SERVED_AGENT_VERSION = the new
# agent as soon as its tag exists, but that agent is published and signed only
# later (release-build of the tag pipeline, then nexus-release.sh — which starts
# the tag pipeline's assemble-backend itself). Nothing to assemble yet: the job
# exits with ASSEMBLE_PENDING_EXIT, the only code allowed to fail (orange job,
# green pipeline). Any other case stays a red failure.
ASSEMBLE_PENDING_EXIT=3

# agent_release_pending <agent version> → 0 (and says so) ONLY on a branch
# pipeline (no CI_COMMIT_TAG) when BOTH signatures of nexus-agent/<version>/
# (.minisig, written by nexus-release.sh) answer 404 — whatever the rest: the tag
# pipeline's release-build publishes the unsigned binaries in parallel, the
# normal state of a release until nexus-release.sh signs. One .minisig there
# (then any problem: bad signature, missing SHA256SUMS…), another HTTP code (auth,
# unreachable) or a tag pipeline → 1: assemble, and fail red with the precise reason.
agent_release_pending() (
  av="$1"
  [ -z "${CI_COMMIT_TAG:-}" ] || exit 1
  is_final_version "$av" || exit 1
  pkg="${CI_API_V4_URL}/projects/${CI_PROJECT_ID}/packages/generic/nexus-agent/${av}"
  for f in nexus-agent-linux-amd64.minisig nexus-agent-linux-arm64.minisig; do
    code="$(curl -q -sS -o /dev/null -w '%{http_code}' -H "JOB-TOKEN: $CI_JOB_TOKEN" "$pkg/$f" 2>/dev/null)" || code=000
    [ "$code" = 404 ] || exit 1
  done
  echo "PENDING: agent $av is not signed yet (no .minisig under nexus-agent/$av/ in the Package Registry) — the assembly will be done through nexus-release.sh (tag pipeline v$av's assemble-backend). Nothing to deploy from this pipeline."
)

# --- deploy-prod: the image must exist before anything changes on the server --
# ci_manifest_code <image ref host/path> <tag> → HTTP code of GET
# /v2/<path>/manifests/<tag> on the GitLab registry, with the job's registry
# credentials (CI_REGISTRY_USER / CI_REGISTRY_PASSWORD, through curl -K - on stdin,
# never on a command line). 000 = unreachable.
ci_manifest_code() (
  ref="$1"; tag="$2"; host="${ref%%/*}"; repo="${ref#*/}"
  api="${CI_REGISTRY_API_URL:-https://$host}/v2/$repo/manifests/$tag"
  hdr="$(mktemp)"
  code="$(curl -q -sS -o /dev/null -D "$hdr" -w '%{http_code}' -H "$REGISTRY_MANIFEST_ACCEPT" "$api")" || code=000
  if [ "$code" = 401 ]; then
    ch="$(tr -d '\r' < "$hdr" | sed -n '/^[Ww][Ww][Ww]-[Aa]uthenticate: *Bearer /{s/^[^:]*: *Bearer *//p;q;}')"
    realm="$(printf '%s' "$ch" | sed -n 's/.*realm="\([^"]*\)".*/\1/p')"
    service="$(printf '%s' "$ch" | sed -n 's/.*service="\([^"]*\)".*/\1/p')"
    tok=""
    if [ -n "$realm" ]; then
      tok="$(printf 'user = "%s:%s"\n' "$CI_REGISTRY_USER" "$CI_REGISTRY_PASSWORD" \
        | curl -q -sS -K - -G --data-urlencode "service=$service" --data-urlencode "scope=repository:$repo:pull" "$realm" 2>/dev/null \
        | jq -r '.token // .access_token // empty' 2>/dev/null)" || tok=""
    fi
    if [ -n "$tok" ]; then
      code="$(printf 'header = "Authorization: Bearer %s"\n' "$tok" \
        | curl -q -sS -K - -o /dev/null -w '%{http_code}' -H "$REGISTRY_MANIFEST_ACCEPT" "$api")" || code=000
    fi
  fi
  rm -f "$hdr"
  printf '%s\n' "$code"
)

# check_deploy_image <image ref host/path:tag> — REFUSED (exit 1) unless the
# registry has it: deploy-prod checks backend-signed:<key> BEFORE touching the server.
check_deploy_image() (
  img="$1"; ref="${img%:*}"; tag="${img##*:}"
  c="$(ci_manifest_code "$ref" "$tag")"
  case "$c" in
    200) echo "image present: $img" ;;
    404) echo "REFUSED: $img does not exist — assemble-backend did not produce it for this pipeline (agent not signed yet: deploy the tag pipeline of the release once nexus-release.sh has run; else re-run assemble-backend). Nothing was changed on the server."; exit 1 ;;
    *) echo "REFUSED: cannot check that $img exists (registry HTTP $c). Nothing was changed on the server."; exit 1 ;;
  esac
)

# --- publication: ghcr.io ---------------------------------------------------
# Tokens never appear on a command line: curl reads them from stdin (-K -),
# docker login from --password-stdin, git from GIT_ASKPASS.
GHCR_REGISTRY="${GHCR_REGISTRY:-ghcr.io}"   # the public registry (host[:port])

# ghcr_tags <namespace/repo> → existing tags, one per line (none if the package
# does not exist yet). Standard registry auth: an anonymous request answers 401
# with a Bearer challenge (realm, service, scope); a token is then requested from
# that realm with GHCR_USER:GHCR_TOKEN. A registry that needs no auth answers 200.
ghcr_tags() (
  repo="$1"; api="${GHCR_API_URL:-https://$GHCR_REGISTRY}/v2/$repo/tags/list?n=10000"
  hdr="$(mktemp)"
  resp="$(curl -sS -D "$hdr" -w '\n%{http_code}' "$api")" || { rm -f "$hdr"; echo "REFUSED: $GHCR_REGISTRY unreachable." >&2; exit 1; }
  code="${resp##*
}"
  if [ "$code" = 401 ]; then
    ch="$(tr -d '\r' < "$hdr" | sed -n 's/^[Ww][Ww][Ww]-[Aa]uthenticate: *Bearer *//p' | head -n 1)"
    realm="$(printf '%s' "$ch" | sed -n 's/.*realm="\([^"]*\)".*/\1/p')"
    service="$(printf '%s' "$ch" | sed -n 's/.*service="\([^"]*\)".*/\1/p')"
    [ -n "$realm" ] || { rm -f "$hdr"; echo "REFUSED: $GHCR_REGISTRY answered 401 without a Bearer challenge." >&2; exit 1; }
    tok="$(printf 'user = "%s:%s"\n' "$GHCR_USER" "$GHCR_TOKEN" \
      | curl -sS -K - -G --data-urlencode "service=$service" --data-urlencode "scope=repository:$repo:pull" "$realm" \
      | jq -r '.token // .access_token // empty')" || tok=""
    [ -n "$tok" ] || { rm -f "$hdr"; echo "REFUSED: no $GHCR_REGISTRY token for $repo (GHCR_USER / GHCR_TOKEN: classic PAT with write:packages?)" >&2; exit 1; }
    resp="$(printf 'header = "Authorization: Bearer %s"\n' "$tok" | curl -sS -K - -w '\n%{http_code}' "$api")" || { rm -f "$hdr"; exit 1; }
    code="${resp##*
}"
  fi
  rm -f "$hdr"
  body="${resp%
*}"
  case "$code" in
    200) printf '%s' "$body" | jq -r '.tags[]?' ;;
    404) : ;;   # first publication: the package does not exist yet
    *) echo "REFUSED: $GHCR_REGISTRY tags of $repo: HTTP $code" >&2; exit 1 ;;
  esac
)

# --- GHCR-CHECK: the release images, as an anonymous user pulls them --------
# A new ghcr.io package is PRIVATE: pushed with our token, it looks published,
# but `docker compose pull` (anonymous) fails with UNAUTHORIZED. The check uses
# NO credentials at all.
REGISTRY_MANIFEST_ACCEPT="Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json"

# compose_release_images [compose file] → "<registry>/<ns>/<name>" of every image
# the release compose pulls at the release version (image: ${NEXUS_REGISTRY:-<default>}/<name>:${NEXUS_VERSION…}),
# with the registry an install uses by default. postgres (Docker Hub, its own tag) is not ours.
compose_release_images() (
  sed -n 's|^[[:space:]]*image:[[:space:]]*\${NEXUS_REGISTRY:-\([^}]*\)}/\([a-z0-9._-]*\):\${NEXUS_VERSION[:?}].*$|\1/\2|p' "${1:-docker-compose.release.yml}"
)

# anon_manifest_code <registry/ns/name> <tag> → the HTTP code of an ANONYMOUS
# GET /v2/<ns/name>/manifests/<tag>: a 401 Bearer challenge is answered with a
# token asked WITHOUT credentials (refused for a private package). 000 = unreachable.
anon_manifest_code() (
  ref="$1"; tag="$2"; host="${ref%%/*}"; repo="${ref#*/}"
  api="${GHCR_API_URL:-https://$host}/v2/$repo/manifests/$tag"
  hdr="$(mktemp)"
  code="$(curl -q -sS -o /dev/null -D "$hdr" -w '%{http_code}' -H "$REGISTRY_MANIFEST_ACCEPT" "$api")" || code=000
  if [ "$code" = 401 ]; then
    ch="$(tr -d '\r' < "$hdr" | sed -n '/^[Ww][Ww][Ww]-[Aa]uthenticate: *Bearer /{s/^[^:]*: *Bearer *//p;q;}')"
    realm="$(printf '%s' "$ch" | sed -n 's/.*realm="\([^"]*\)".*/\1/p')"
    service="$(printf '%s' "$ch" | sed -n 's/.*service="\([^"]*\)".*/\1/p')"
    tok=""
    if [ -n "$realm" ]; then
      tok="$(curl -q -sS -G --data-urlencode "service=$service" --data-urlencode "scope=repository:$repo:pull" "$realm" 2>/dev/null \
        | jq -r '.token // .access_token // empty' 2>/dev/null)" || tok=""
    fi
    if [ -n "$tok" ]; then
      code="$(printf 'header = "Authorization: Bearer %s"\n' "$tok" \
        | curl -q -sS -K - -o /dev/null -w '%{http_code}' -H "$REGISTRY_MANIFEST_ACCEPT" "$api")" || code=000
    fi
  fi
  rm -f "$hdr"
  printf '%s\n' "$code"
)

# check_compose_pulls <image> <image> [compose file] — the release compose pulls,
# by default, exactly the images this job publishes (else an install would pull
# from elsewhere). Checked before any push.
check_compose_pulls() (
  want="$(printf '%s\n%s\n' "$1" "$2" | tr 'A-Z' 'a-z' | sort)"
  have="$(compose_release_images "${3:-docker-compose.release.yml}" | tr 'A-Z' 'a-z' | sort)"
  [ "$have" = "$want" ] || { echo "REFUSED: ${3:-docker-compose.release.yml} pulls $(echo $have) by default, this job publishes $(echo $want)."; exit 1; }
)

# check_release_images_public <version> [compose file] — every release image of
# the compose answers 200 to an anonymous manifest request at <version>; else
# REFUSED (exit 1), with what to do.
check_release_images_public() (
  v="$1"; f="${2:-docker-compose.release.yml}"
  imgs="$(compose_release_images "$f")"
  [ -n "$imgs" ] || { echo "REFUSED: no release image (\${NEXUS_REGISTRY…}/<name>:\${NEXUS_VERSION…}) found in $f."; exit 1; }
  bad=0
  for i in $imgs; do
    c="$(anon_manifest_code "$i" "$v")"
    if [ "$c" = 200 ]; then
      echo "anonymous pull OK: $i:$v"
    else
      echo "REFUSED: $i:$v answers HTTP $c without credentials — private or missing image: make the package public on GitHub (Packages → ${i##*/} → Package settings → Change visibility → Public), then re-run this job."
      bad=1
    fi
  done
  exit "$bad"
)

# publish_image <local image> <ghcr.io/ns/repo> <version> <tag>...
# The version tag is IMMUTABLE: if it already exists it must be this very image
# (same image ID — a re-run after a partial failure), otherwise refused. The
# other tags (X.Y, latest — from release_tag_plan) then point at it. Every push
# is verified by digest (push_verified).
publish_image() (
  pi_img="$1"; pi_ref="$2"; pi_v="$3"; shift 3
  if docker manifest inspect "$pi_ref:$pi_v" >/dev/null 2>&1; then
    docker pull "$pi_ref:$pi_v" >/dev/null || exit 1
    if [ "$(docker image inspect -f '{{.Id}}' "$pi_ref:$pi_v")" != "$(docker image inspect -f '{{.Id}}' "$pi_img")" ]; then
      echo "REFUSED: $pi_ref:$pi_v already exists with a DIFFERENT image — a published version is immutable."
      exit 1
    fi
    echo "$pi_ref:$pi_v already published (same image) — kept."
  else
    docker tag "$pi_img" "$pi_ref:$pi_v"
    push_verified "$pi_ref:$pi_v" || exit 1
  fi
  for t in "$@"; do
    [ "$t" = "$pi_v" ] && continue
    docker tag "$pi_img" "$pi_ref:$t"
    push_verified "$pi_ref:$t" || exit 1
  done
)

# --- shared release facts (PUBLISH-BUTTONS) -------------------------------
pkg_version_of() { sed -n 's/^  "version": "\([^"]*\)",*$/\1/p' "$1" | head -n 1; }

# release_agent_of <tag> → the agent version release <tag> ships — the version
# job's SERVED_AGENT_VERSION in the pipeline of <tag>: the first final vX.Y.Z tag
# containing the last commit under agent/ or the build script at <tag>; if no
# final release contains it yet (an -rc with an agent change), the agent of the
# last final release before <tag> (only final releases sign an agent).
release_agent_of() (
  c="$(git rev-list -1 "$1" -- agent/ scripts/build-agent-release.sh)"
  [ -n "$c" ] || exit 1
  t="$(git tag --merged "$1" --contains "$c" | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | head -n 1 || true)"
  if [ -n "$t" ]; then printf '%s\n' "${t#v}"; exit 0; fi
  last="$(git tag --merged "$1" | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1 || true)"
  [ -n "$last" ] && [ "$last" != "$1" ] || exit 1
  release_agent_of "$last"
)

# image_label <image> <label> → the label's value (empty if absent).
image_label() ( docker image inspect -f "{{ index .Config.Labels \"$2\" }}" "$1" 2>/dev/null | sed 's/^<no value>$//' )

# --- publish-github (MANUAL, master) -----------------------------------------
# Pushes THIS pipeline's commit as GitHub master, and the tags it contains.
# Never forced: GitHub master must be an ancestor of this commit (or already
# contain it — a newer pipeline published it); a diverged history, or a tag
# that already exists on GitHub on another object, fails the job. The token
# reaches git through GIT_ASKPASS (a script that reads it from the environment):
# never in a URL, a command line, the git config or the log.
SENSITIVE_PATHS_RE='^(pentest|\.claude|\.cursor|\.vscode|\.idea)/|(^|/)(CLAUDE|AGENTS)\.md$|(^|/)\.env$|(^|/)\.env\.[^/]*$|\.(key|pem|p12|pfx|kdbx|jks)$|(^|/)id_(rsa|ecdsa|ed25519)(\.pub)?$|\.(dump|sql\.gz|bak)$|(^|/)(backups?|dumps?|secrets?)/'

list_sensitive_tracked() (
  hits="$(git ls-files | grep -E "$SENSITIVE_PATHS_RE" | grep -Ev '(^|/)\.env\.example$' || true)"
  if [ -n "$hits" ]; then
    echo "WARNING — tracked files that become PUBLIC with this push (not blocking yet, review them):"
    printf '%s\n' "$hits" | sed 's/^/  /'
  else
    echo "No tracked file matches the sensitive patterns."
  fi
)

publish_github() (
  [ -n "${GITHUB_RELEASE_TOKEN:-}" ] || { echo "REFUSED: GITHUB_RELEASE_TOKEN is not set (protected CI/CD variable — is master protected?)."; exit 1; }
  url="${GITHUB_PUSH_URL:-https://github.com/$GITHUB_REPO.git}"
  head="$(git rev-parse HEAD)"
  [ "$head" = "$CI_COMMIT_SHA" ] || { echo "REFUSED: checkout is $head, not $CI_COMMIT_SHA."; exit 1; }
  list_sensitive_tracked

  ask="$(mktemp -d)/askpass"
  # The script holds no secret: it prints the variable at the time git asks.
  printf '#!/bin/sh\ncase "$1" in\n  Username*) echo x-access-token ;;\n  *) printf "%%s\\n" "$GITHUB_RELEASE_TOKEN" ;;\nesac\n' > "$ask"
  chmod 700 "$ask"
  export GIT_ASKPASS="$ask" GIT_TERMINAL_PROMPT=0
  g() { git -c credential.helper= -c core.askPass="$ask" "$@"; }

  remote="$(g ls-remote "$url" "refs/heads/master" "refs/tags/*")" || { echo "REFUSED: cannot read $url (token rights: Contents read/write on $GITHUB_REPO?)."; exit 1; }
  rmaster="$(printf '%s\n' "$remote" | awk '$2 == "refs/heads/master" { print $1 }')"

  # 1. master: fast-forward only
  push_master=1
  if [ -z "$rmaster" ]; then
    echo "GitHub master does not exist yet: first publication."
  elif [ "$rmaster" = "$head" ]; then
    echo "GitHub master is already $head."; push_master=0
  else
    g fetch -q "$url" "refs/heads/master" || { echo "REFUSED: cannot fetch GitHub master."; exit 1; }
    if git merge-base --is-ancestor "$rmaster" "$head"; then
      echo "GitHub master $rmaster → $head (fast-forward, $(git rev-list --count "$rmaster..$head") commit(s))."
    elif git merge-base --is-ancestor "$head" "$rmaster"; then
      echo "GitHub master ($rmaster) already contains $head (published from a newer pipeline): master not pushed."; push_master=0
    else
      echo "REFUSED: GitHub master has DIVERGED from GitLab master — never forced."
      echo "  Commits on GitHub only:"; git log --oneline "$head..$rmaster" | head -n 20 | sed 's/^/    /'
      echo "  Bring them into GitLab master (merge), then run publish-github again from the new pipeline."
      exit 1
    fi
  fi

  # 2. tags contained in this commit: absent → pushed; same object → kept; other → refused
  refs=""
  for t in $(git tag --merged "$head"); do
    mine="$(git rev-parse "refs/tags/$t")"
    theirs="$(printf '%s\n' "$remote" | awk -v r="refs/tags/$t" '$2 == r { print $1 }')"
    if [ -z "$theirs" ]; then refs="$refs refs/tags/$t"
    elif [ "$theirs" != "$mine" ]; then
      echo "REFUSED: tag $t is on GitHub as $theirs, here $mine — a published tag is never moved."; exit 1
    fi
  done
  [ "$push_master" = 1 ] && refs="$head:refs/heads/master$refs"
  if [ -z "$refs" ]; then echo "Nothing to publish: GitHub already has this commit and its tags."; exit 0; fi
  echo "Pushing to $url:"; for r in $refs; do echo "  $r"; done
  # shellcheck disable=SC2086
  g push --porcelain "$url" $refs || { echo "REFUSED: push rejected by GitHub (see above) — nothing is ever forced."; exit 1; }
  echo "GitHub $GITHUB_REPO: published."
)

# --- publish-ghcr (MANUAL, master): images + GitHub Release, one click -------
# Publishes the release of THIS commit:
#   - version = both package.json (and a CHANGELOG section) = X.Y.Z, never -dev;
#   - release tag ON this commit: vX.Y.Z, else the highest vX.Y.Z-rc.N (an rc);
#   - images = the TAG pipeline's backend-signed:<tag> (assemble-backend; its
#     signed agent verified again here) and frontend:<tag>, labelled with the
#     release version and built from this commit — never a -dev build;
#   - the tag must already be on GitHub (publish-github), checked BEFORE any push;
#   - ghcr.io: <version> never rewritten; X.Y / latest only for the highest
#     final version, never for an rc (release_tag_plan); pushes verified by digest;
#   - GitHub Release: binaries, .minisig, SHA256SUMS, public key, CHANGELOG notes
#     + ghcr.io digests; an rc is a prerelease, never "latest".
# Already published (images AND Release) → refused. Images there (the very same)
# but no published Release → the Release is completed (re-run after a failure).
publish_ghcr() (
  v="$(pkg_version_of backend/package.json)"; vf="$(pkg_version_of frontend/package.json)"
  is_final_version "$v" || { echo "REFUSED: backend/package.json version '$v' is not X.Y.Z — a dev or pre-release version is never published."; exit 1; }
  [ "$vf" = "$v" ] || { echo "REFUSED: versions differ — backend $v, frontend $vf."; exit 1; }
  grep -Eq "^## \[$(printf '%s' "$v" | sed 's/\./\\./g')\]" CHANGELOG.md || { echo "REFUSED: CHANGELOG.md has no '## [$v]' section."; exit 1; }
  for var in GHCR_USER GHCR_TOKEN GHCR_NAMESPACE GITHUB_RELEASE_TOKEN GITHUB_REPO; do
    eval "val=\${$var:-}"
    [ -n "$val" ] || { echo "REFUSED: $var is not set (protected CI/CD variable — is master protected?)."; exit 1; }
  done

  # the release tag on this commit: final, else the highest rc
  vre="$(printf '%s' "$v" | sed 's/\./\\./g')"
  if [ "$(git rev-parse -q --verify "refs/tags/v$v^{commit}" 2>/dev/null)" = "$CI_COMMIT_SHA" ]; then
    tag="v$v"
  else
    tag="$(git tag --points-at "$CI_COMMIT_SHA" | grep -E "^v$vre-rc\.[0-9]+$" | sort -V | tail -n 1 || true)"
    if [ -z "$tag" ]; then
      if git rev-parse -q --verify "refs/tags/v$v" >/dev/null; then
        echo "REFUSED: v$v is on $(git rev-parse "v$v^{commit}"), not on this commit $CI_COMMIT_SHA — run publish-ghcr from the pipeline of that commit."
      else
        echo "REFUSED: no tag v$v (nor v$v-rc.N) on this commit yet — release it (scripts/nexus-release.sh, then assemble-backend in its pipeline), then retry this job."
      fi
      exit 1
    fi
  fi
  rv="${tag#v}"; if is_rc_version "$rv"; then pre=true; else pre=false; fi
  av="$(release_agent_of "$tag")" || { echo "REFUSED: cannot tell which agent $tag ships."; exit 1; }
  echo "Release $rv (tag $tag$( [ "$pre" = true ] && echo ', release candidate'), agent $av)"

  # the tag pipeline's images, built from this commit, labelled with the release version
  src_b="$CI_REGISTRY_IMAGE/backend-signed:$tag"; src_f="$CI_REGISTRY_IMAGE/frontend:$tag"
  for img in "$src_b" "$src_f"; do
    docker pull -q "$img" >/dev/null || { echo "REFUSED: $img is not in the registry — run assemble-backend (after signing) in the pipeline of $tag."; exit 1; }
    lv="$(image_label "$img" org.opencontainers.image.version)"; lr="$(image_label "$img" org.opencontainers.image.revision)"
    [ "$lv" = "$rv" ] || { echo "REFUSED: $img is version '$lv', not $rv (a -dev build is never published)."; exit 1; }
    [ "$lr" = "$CI_COMMIT_SHA" ] || { echo "REFUSED: $img was built from '$lr', not $CI_COMMIT_SHA."; exit 1; }
  done
  w="$CI_PROJECT_DIR/publish"; rm -rf "$w"; mkdir -p "$w"
  fetch_signed_agent "$av" "$w/agent" keys/nexus-release.pub || exit 1
  verify_embedded_agent "$src_b" "$av" "$w/agent" || exit 1
  changelog_section "$v" CHANGELOG.md > "$w/notes.md"
  [ -s "$w/notes.md" ] || { echo "REFUSED: CHANGELOG.md section '## [$v]' is empty."; exit 1; }

  # GitHub first (nothing pushed if the Release cannot follow): the tag, the Release state
  gh_tag_on_commit "$tag" || exit 1
  state="$(gh_release_state "$tag")" || exit 1

  ns="$GHCR_NAMESPACE"; rb="$GHCR_REGISTRY/$ns/nexus-backend"; rf="$GHCR_REGISTRY/$ns/nexus-frontend"
  check_compose_pulls "$rb" "$rf" docker-compose.release.yml || exit 1   # GHCR-CHECK
  printf '%s\n' "$GHCR_TOKEN" | docker login "$GHCR_REGISTRY" -u "$GHCR_USER" --password-stdin >/dev/null || exit 1
  trap 'docker logout "$GHCR_REGISTRY" >/dev/null 2>&1 || true' EXIT
  ex_b="$(ghcr_tags "$ns/nexus-backend")" || exit 1
  ex_f="$(ghcr_tags "$ns/nexus-frontend")" || exit 1
  if printf '%s\n' "$ex_b" | grep -qx "$rv" && printf '%s\n' "$ex_f" | grep -qx "$rv"; then
    if [ "$state" = published ]; then
      echo "REFUSED: $rv is already published ($rb:$rv, $rf:$rv and the GitHub Release $tag) — a published version is never rewritten. Bump the version to publish again."
      exit 1
    fi
    echo "$rv already on $GHCR_REGISTRY, GitHub Release $state: completing the publication (the images must be the very same)."
  fi
  plan="$(release_tag_plan "$rv" $ex_b)"
  echo "$GHCR_REGISTRY tags for this release: $(echo $plan)"
  publish_image "$src_b" "$rb" "$rv" $plan || exit 1
  publish_image "$src_f" "$rf" "$rv" $plan || exit 1
  images=""
  for r in "$rb" "$rf"; do
    images="$images$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$r:$rv" | grep "^$r@" | head -n 1)
"
  done
  printf '%s' "$images"
  # GHCR-CHECK: before the Release, the images must be pullable WITHOUT credentials
  # (a new ghcr.io package is private). Re-run after making them public: the
  # images are kept (same image), the Release is completed.
  docker logout "$GHCR_REGISTRY" >/dev/null 2>&1 || true
  check_release_images_public "$rv" docker-compose.release.yml || exit 1

  # the GitHub Release
  a="$w/assets"; mkdir -p "$a"
  for arch in $RELEASE_ARCHS; do
    cp "$w/agent/$arch/nexus-agent" "$a/nexus-agent-linux-$arch"
    cp "$w/agent/$arch/nexus-agent.minisig" "$a/nexus-agent-linux-$arch.minisig"
  done
  cp "$w/agent/SHA256SUMS" "$a/SHA256SUMS"
  cp keys/nexus-release.pub "$a/nexus-release.pub"
  # INSTALL-4b: the install command of this version fetches install-agent.sh from
  # HERE (not from the server it installs from) and checks its sha256.
  cp scripts/install-agent.sh "$a/install-agent.sh"
  # INSTALL-5c: the server installer and the compose file it downloads (checked
  # against this SHA256SUMS).
  cp scripts/install.sh "$a/install.sh"
  cp docker-compose.release.yml "$a/docker-compose.release.yml"
  (cd "$a" && sha256sum install-agent.sh install.sh docker-compose.release.yml >> SHA256SUMS)
  install_sha="$(sha256sum "$a/install-agent.sh" | cut -d' ' -f1)"
  server_install_sha="$(sha256sum "$a/install.sh" | cut -d' ' -f1)"
  latest=false; printf '%s\n' $plan | grep -qx latest && latest=true
  {
    cat "$w/notes.md"
    printf '\n## Images\n\n```\n%s```\n' "$images"
    printf '\nAgent %s (amd64, arm64), embedded in the backend image.\n' "$av"
    printf '\n## Verify\n\n```sh\nminisign -Vm nexus-agent-linux-amd64 -p nexus-release.pub\nminisign -Vm nexus-agent-linux-arm64 -p nexus-release.pub\nsha256sum -c SHA256SUMS\n```\n'
    printf '\n`install-agent.sh` sha256: `%s` — the install command generated by Nexus %s checks it before running the script.\n' "$install_sha" "$rv"
    printf '\n## Install the server\n\n```sh\ncurl -fsSLO https://github.com/%s/releases/download/%s/install.sh\nsha256sum install.sh   # %s\nsudo bash install.sh --host <this server name>\n```\n' "$GITHUB_REPO" "$tag" "$server_install_sha"
  } > "$w/release-notes.md"
  github_release "$tag" "$a" "$w/release-notes.md" "$pre" "$latest"
)

# --- publication: GitHub Release ------------------------------------------
# gh_api <method> <url> [json file] → prints the body, then the HTTP code on the last line.
gh_api() (
  printf 'header = "Authorization: Bearer %s"\n' "$GITHUB_RELEASE_TOKEN" \
    | curl -sS -K - -X "$1" -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" \
        ${3:+--data-binary "@$3"} -w '\n%{http_code}' "$2"
)
gh_code() { printf '%s' "$1" | tail -n 1; }
gh_body() { printf '%s' "$1" | sed '$d'; }

# github_release <tag> <assets dir> <notes file> <prerelease true|false> <make_latest true|false>
# The tag must already be on GitHub (publish-github) AND point at this commit. The
# release is created as a DRAFT, assets are uploaded (or, if present, must be
# byte-identical), then it is published. Safe to re-run.
# gh_tag_on_commit <tag> — the tag must be on GitHub (publish-github) and point
# at CI_COMMIT_SHA (an annotated tag is dereferenced).
gh_tag_on_commit() (
  tag="$1"; api="${GITHUB_API_URL:-https://api.github.com}/repos/$GITHUB_REPO"
  wait_s="${GITHUB_TAG_WAIT:-0}"; deadline=$(( $(date +%s) + wait_s ))
  while :; do
    r="$(gh_api GET "$api/git/ref/tags/$tag")" || r="000"
    case "$(gh_code "$r")" in
      200)
        obj="$(gh_body "$r" | jq -r '.object.sha')"; typ="$(gh_body "$r" | jq -r '.object.type')"
        if [ "$typ" = tag ]; then obj="$(gh_body "$(gh_api GET "$api/git/tags/$obj")" | jq -r '.object.sha')"; fi
        [ "$obj" = "$CI_COMMIT_SHA" ] || { echo "REFUSED: tag $tag on GitHub points to $obj, not $CI_COMMIT_SHA."; exit 1; }
        exit 0 ;;
      401|403) echo "REFUSED: GitHub API denies access (HTTP $(gh_code "$r")) — GITHUB_RELEASE_TOKEN?"; exit 1 ;;
    esac
    [ "$(date +%s)" -lt "$deadline" ] || { echo "REFUSED: tag $tag not on GitHub after ${wait_s}s — run publish-github in a master pipeline that contains $tag first."; exit 1; }
    echo "waiting for $tag on GitHub…"; sleep 15
  done
)

# gh_release_state <tag> → published | draft | absent (exit 1 on an API error)
gh_release_state() (
  r="$(gh_api GET "${GITHUB_API_URL:-https://api.github.com}/repos/$GITHUB_REPO/releases/tags/$1")" || exit 1
  case "$(gh_code "$r")" in
    200) if [ "$(gh_body "$r" | jq -r '.draft')" = true ]; then echo draft; else echo published; fi ;;
    404) echo absent ;;
    *) echo "REFUSED: GitHub releases API: HTTP $(gh_code "$r")" >&2; exit 1 ;;
  esac
)

github_release() (
  tag="$1"; assets="$2"; notes="$3"; pre="$4"; latest="$5"
  api="${GITHUB_API_URL:-https://api.github.com}/repos/$GITHUB_REPO"
  gh_tag_on_commit "$tag" || exit 1

  r="$(gh_api GET "$api/releases/tags/$tag")"
  case "$(gh_code "$r")" in
    200) id="$(gh_body "$r" | jq -r '.id')"; draft="$(gh_body "$r" | jq -r '.draft')"; html="$(gh_body "$r" | jq -r '.html_url // empty')"; echo "GitHub Release $tag exists (id $id, draft=$draft) — completing it." ;;
    404)
      jq -n --arg tag "$tag" --rawfile body "$notes" --argjson pre "$pre" \
        '{tag_name: $tag, name: ("Nexus " + ($tag | ltrimstr("v"))), body: $body, draft: true, prerelease: $pre}' > "$assets/.create.json"
      r="$(gh_api POST "$api/releases" "$assets/.create.json")"
      [ "$(gh_code "$r")" = 201 ] || { echo "REFUSED: GitHub release creation: HTTP $(gh_code "$r") $(gh_body "$r" | head -c 300)"; exit 1; }
      id="$(gh_body "$r" | jq -r '.id')"; draft=true; html="" ;;
    *) echo "REFUSED: GitHub releases API: HTTP $(gh_code "$r")"; exit 1 ;;
  esac

  r="$(gh_api GET "$api/releases/$id/assets?per_page=100")"
  [ "$(gh_code "$r")" = 200 ] || { echo "REFUSED: cannot list the assets (HTTP $(gh_code "$r"))."; exit 1; }
  existing="$(gh_body "$r")"
  upl="${GITHUB_UPLOADS_URL:-https://uploads.github.com}/repos/$GITHUB_REPO/releases/$id/assets"
  for f in "$assets"/*; do
    n="$(basename "$f")"
    aid="$(printf '%s' "$existing" | jq -r --arg n "$n" '.[] | select(.name == $n) | .id')"
    if [ -n "$aid" ]; then
      printf 'header = "Authorization: Bearer %s"\n' "$GITHUB_RELEASE_TOKEN" \
        | curl -sS -K - -L -H "Accept: application/octet-stream" -o "$assets/.check" "$api/releases/assets/$aid" || exit 1
      cmp -s "$f" "$assets/.check" || { echo "REFUSED: release asset $n already exists with DIFFERENT content."; exit 1; }
      echo "asset $n: already there, identical."
    else
      code="$(printf 'header = "Authorization: Bearer %s"\n' "$GITHUB_RELEASE_TOKEN" \
        | curl -sS -K - -o /dev/null -w '%{http_code}' -H "Content-Type: application/octet-stream" \
            --data-binary "@$f" "$upl?name=$n")" || code=000
      [ "$code" = 201 ] || { echo "REFUSED: upload of $n: HTTP $code"; exit 1; }
      echo "asset $n: uploaded."
    fi
  done
  rm -f "$assets/.check" "$assets/.create.json"

  if [ "$draft" = true ]; then
    jq -n --arg latest "$latest" '{draft: false, make_latest: $latest}' > "$notes.patch"
    r="$(gh_api PATCH "$api/releases/$id" "$notes.patch")"
    [ "$(gh_code "$r")" = 200 ] || { echo "REFUSED: publishing the release: HTTP $(gh_code "$r")"; exit 1; }
    html="$(gh_body "$r" | jq -r '.html_url // empty')"
  fi
  echo "GitHub Release $tag published: $html"
)
