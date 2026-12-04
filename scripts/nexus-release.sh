#!/usr/bin/env bash
#
# nexus-release — CREATES the version tag, waits for the build, then APPROVES+signs+publishes.
#
# Privilege: this machine (signing) holds a GitLab *project access token* with the
# `api` scope ON THE nexus PROJECT ONLY (tag creation, signature upload to the
# Package Registry). The release decision stays HUMAN: YOU run the script and
# confirm the number — this is NOT an automaton releasing on its own, and it is
# NOT the CI creating the tag. The minisign private key NEVER leaves this machine
# (offline signing).
#
# ⚠ GitLab-specific tool. This script drives Nexus's GitLab CI pipeline: it reads
# the agent package release-build published to the GitLab Package Registry and
# adds the signatures to it; the CI then embeds and publishes them (R4). If you do
# NOT run that GitLab CI, do not use this script — follow the CI-agnostic steps in
# RELEASING.md instead.
#
#   Usage:
#     ./nexus-release.sh                 → proposes the code's version, CREATES it (tag on
#                                          master), waits for the build, approval, signs, publishes
#     ./nexus-release.sh --ref <sha>     → same but tags <sha> instead of master
#     ./nexus-release.sh approve vX.Y.Z  → tag ALREADY created: approves + signs + publishes
#                                          (resume, or tag created outside the script)
#     (./nexus-release.sh vX.Y.Z works like 'approve vX.Y.Z'; 'approve' is optional)
#     --no-rebuild                       → sign WITHOUT the local rebuild (explicit only)
#     --rebuild-with docker|go           → rebuild tool (default: docker if installed, else go;
#                                          go must be EXACTLY the pinned version — RELEASING.md)
#
# FLOW (RELEASE-R3):
#   1. config + token checked (api scope); tags and the code's version read at the
#      ref (backend + frontend package.json + "## [X.Y.Z]" CHANGELOG must agree)
#      → proposes vX.Y.Z, you confirm on /dev/tty, anti-downgrade, tag created
#   2. release-build builds amd64 + arm64 (scripts/build-agent-release.sh) and
#      publishes them to the Package Registry: nexus-agent/<agent version>/
#   3. this script downloads them, checks SHA256SUMS, reuses valid signatures
#      already there (agent unchanged since an earlier release = nothing to sign)
#   4. LOCAL REBUILD (default): the tag's sources, its build script, with its pinned
#      Go image (docker) or a local Go of exactly that version (`go version` checked)
#      → the sha256 must be identical to the CI's, or NOTHING is signed
#   5. approval screen (both sha256, rebuild result) → ONE minisign call signs
#      both binaries; each signature must verify with the PROJECT key
#      (keys/nexus-release.pub at the tag)
#   6. .minisig uploaded to the package (read back), local copy, audit log
#   7. starts assemble-backend in the tag pipeline (API "play"; best effort, never
#      fatal) and prints the pipeline link; then (RELEASING.md): deploy-prod
#      (manual), and in the master pipeline publish-github, then publish-ghcr
#      (images + GitHub Release) (PUBLISH-BUTTONS)
#
# Safeguards: strict vX.Y.Z format; anti-downgrade (refuse if a tag >= exists, checked
# BEFORE creation); tag already existing → clear message + switch to 'approve'; key
# preflight BEFORE creating the tag (fail-fast); /dev/tty approval; OOM 137 distinguished
# from wrong password; chmod 600 enforced; every upload read back;
# append-only log. Any error = exit 3 + ONE [FAILED] message + FAIL entry in
# the log, never a partial publication.
#
# ROLLBACK NOTE: if the tag is created but the rest fails (build KO, rebuild
# mismatch, refusal at approval), the tag STAYS in GitLab. This is NOT dangerous —
# nothing signed is published, so nothing new is served to agents. Resume with
# "./nexus-release.sh approve vX.Y.Z". No automatic tag deletion (we avoid erasing a
# legitimate tag on a transient error); after creation the script prints the resume
# command and the manual deletion link if you wish.

set -Eeuo pipefail

# =====================================================================
# CONFIG — fill in ONCE. Token: ~/.config/nexus-release.env (NOT committed) or env.
# =====================================================================
# Variable template: scripts/nexus-release.env.example (copy to ~/.config/nexus-release.env).
[ -f "$HOME/.config/nexus-release.env" ] && . "$HOME/.config/nexus-release.env"

# REQUIRED (no default — checked by check_config below, RELEASING.md lists them):
GITLAB_URL="${GITLAB_URL:-}"                         # e.g. https://gitlab.example.org
PROJECT_ID="${PROJECT_ID:-}"                         # API: url-encoded path (or ID, e.g. 39)
GITLAB_PROJECT_PATH="${GITLAB_PROJECT_PATH:-}"       # UI link (manual tag deletion)
RELEASE_JOB="${RELEASE_JOB:-release-build}"
# Token: PROJECT ACCESS TOKEN with the `api` scope on the nexus PROJECT ONLY (Developer
# role; Maintainer required if 'v*' tags are protected). It reads, creates the tag and
# uploads the signatures to the Package Registry — checked at start (check_token_scope).
# ⚠ WRITE right.
GITLAB_TOKEN="${GITLAB_TOKEN:-}"
DEFAULT_REF="${DEFAULT_REF:-master}"                 # default tagged ref (override: --ref <sha>)

RELEASE_KEY="${RELEASE_KEY:-$HOME/nexus-signing/nexus-release.key}"

# Local rebuild tool (the rebuild itself is always ON unless --no-rebuild):
#   docker = the tag's pinned golang image; go = a local Go toolchain that must be
#   EXACTLY the version of that image (checked with `go version`, refused otherwise);
#   auto (default) = docker if installed, else go. Override per run: --rebuild-with.
REBUILD_WITH="${REBUILD_WITH:-auto}"
NEXUS_GO="${NEXUS_GO:-go}"                           # local go binary (e.g. /usr/local/go1.26.11/bin/go)
POLL_TIMEOUT="${POLL_TIMEOUT:-600}"
POLL_INTERVAL="${POLL_INTERVAL:-15}"
LOG_DIR="${LOG_DIR:-$HOME/.local/share/nexus-release}"
LOG_FILE="$LOG_DIR/releases.log"
# =====================================================================

c_red=$'\033[31m'; c_grn=$'\033[32m'; c_ylw=$'\033[33m'; c_bld=$'\033[1m'; c_rst=$'\033[0m'
log()  { printf '%s==>%s %s\n' "$c_grn" "$c_rst" "$*"; }
warn() { printf '%s[!]%s %s\n'  "$c_ylw" "$c_rst" "$*" >&2; }

VER=""; VERSION_STR=""; ART_SHA=""; AUDITED=0
audit() {
  mkdir -p "$LOG_DIR" 2>/dev/null || true
  printf '%s\ttag=%s\tversion=%s\tsha256=%s\t%s\t%s\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${VER:--}" "${VERSION_STR:--}" "${ART_SHA:--}" "$1" "${2:-}" \
    >> "$LOG_FILE" 2>/dev/null || true
  AUDITED=1
}
# A deliberate refusal (die) exits with DIE_RC and prints ONE message. The ERR
# trap reports only REAL unexpected failures: it lets a die that happened in a
# subshell (e.g. inside $(fetch_file …)) propagate silently instead of adding a
# second, misleading "unexpected error".
DIE_RC=3
die() {
  printf '%s[FAILED]%s %s\n' "$c_red" "$c_rst" "$*" >&2
  if [ "$AUDITED" = 0 ] && [ -n "$VER" ]; then audit FAIL "$*"; fi
  exit "$DIE_RC"
}
trap 'rc=$?; if [ "$rc" -eq "$DIE_RC" ]; then exit "$DIE_RC"; fi; die "unexpected error (line $LINENO, code $rc)"' ERR
# `if`, not `[ … ] && …`: a cleanup returning non-zero (empty WORKDIR) fired the
# ERR trap from the EXIT trap — the old spurious "unexpected error (line 1)".
WORKDIR=""; cleanup() { if [ -n "$WORKDIR" ]; then rm -rf "$WORKDIR"; fi; }; trap cleanup EXIT

# RELEASE-R2 — refuse to start on a missing or template value, naming the
# variable (a copied example file used to fail later on a bare "tags API call
# failed": curl could not resolve gitlab.example.com).
REQUIRED_VARS="GITLAB_URL PROJECT_ID GITLAB_PROJECT_PATH"
check_config() {
  local v val
  for v in $REQUIRED_VARS; do
    val="${!v}"
    [ -n "$val" ] || die "$v is not set — set it in ~/.config/nexus-release.env (required variables: RELEASING.md)."
    case "$val" in
      *example.com*|*example.org*|*your-group*)
        die "$v still holds a template value ($val) — set the real one in ~/.config/nexus-release.env (RELEASING.md)." ;;
    esac
  done
  # The token: never printed.
  [ -n "$GITLAB_TOKEN" ] || die "GITLAB_TOKEN is not set — a project access token with the api scope, in the env or ~/.config/nexus-release.env."
}
check_config

API="$GITLAB_URL/api/v4/projects/$PROJECT_ID"
auth=(--header "PRIVATE-TOKEN: $GITLAB_TOKEN")
command -v curl >/dev/null || die "curl missing."

# RELEASE-R3 — the token must carry the `api` scope: it creates the tag AND
# uploads the signatures to the Package Registry (read_api is not enough).
# GET /personal_access_tokens/self also works for project access tokens.
check_token_scope() {
  local resp code body scopes
  resp="$(curl -sS -w $'\n%{http_code}' "${auth[@]}" "$GITLAB_URL/api/v4/personal_access_tokens/self")" \
    || die "cannot reach $GITLAB_URL (curl error above) — check GITLAB_URL."
  code="${resp##*$'\n'}"; body="${resp%$'\n'*}"
  case "$code" in
    200)
      scopes="$(printf '%s' "$body" | grep -oE '"scopes":\[[^]]*\]' | head -n 1)"
      printf '%s' "$scopes" | grep -q '"api"' \
        || die "GITLAB_TOKEN lacks the 'api' scope (${scopes:-scopes unknown}) — it creates the tag and uploads the signatures to the Package Registry. Create a project access token with 'api' (Developer role; Maintainer if 'v*' tags are protected)."
      log "token: api scope OK (expires $(printf '%s' "$body" | grep -oE '"expires_at":("[^"]*"|null)' | cut -d: -f2 | tr -d '"'))." ;;
    401) die "GITLAB_TOKEN rejected (HTTP 401) — expired or revoked?" ;;
    *) warn "cannot read the token's scopes (HTTP $code) — continuing; the api scope is required (tag creation, signature upload)." ;;
  esac
}
check_token_scope

# Lists clean vX.Y.Z tags (sorted -V), with explicit API errors.
fetch_tags() {
  local resp code body
  resp="$(curl -sS -w $'\n%{http_code}' "${auth[@]}" "$API/repository/tags?per_page=100")" || die "tags API call failed ($GITLAB_URL unreachable? curl error above) — check GITLAB_URL / PROJECT_ID."
  code="${resp##*$'\n'}"; body="${resp%$'\n'*}"
  case "$code" in
    200) : ;;
    401|403) die "API denies access (HTTP $code) — token with the api scope?" ;;
    404) die "project not found (HTTP 404) — PROJECT_ID ($PROJECT_ID)?" ;;
    *) die "tags API: HTTP $code." ;;
  esac
  # || true: zero vX.Y.Z tags is a LEGITIMATE state (1st release); without it, the final grep
  # exits with code 1 and, under pipefail, makes the whole function fail (trap ERR).
  printf '%s' "$body" | grep -oE '"name":"[^"]*"' | sed -E 's/^"name":"//; s/"$//' \
    | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V || true
}
# RELEASE-R1 — reads a file of the repository at <ref> (raw), for the version check.
fetch_file() {
  local path="$1" ref="$2" enc resp code body
  enc="$(printf '%s' "$path" | sed 's|/|%2F|g')"
  resp="$(curl -sS -w $'\n%{http_code}' -G "${auth[@]}" --data-urlencode "ref=$ref" "$API/repository/files/$enc/raw")" || die "file API call failed ($path, curl error above)."
  code="${resp##*$'\n'}"; body="${resp%$'\n'*}"
  [ "$code" = 200 ] || die "cannot read $path at '$ref' (HTTP $code)."
  printf '%s' "$body"
}
pkg_version() { sed -n 's/^  "version": "\([^"]*\)",*$/\1/p' | head -n 1; }

# Creates the tag via the API (api scope). 201 = created; explicit error codes.
create_tag() {
  local tag="$1" ref="$2" resp code body
  resp="$(curl -sS -w $'\n%{http_code}' -X POST "${auth[@]}" \
    --data-urlencode "tag_name=$tag" --data-urlencode "ref=$ref" \
    "$API/repository/tags")" || die "tag creation API call failed (curl error above)."
  code="${resp##*$'\n'}"; body="${resp%$'\n'*}"
  case "$code" in
    201) : ;;
    400)
      if printf '%s' "$body" | grep -qi 'already exists'; then
        die "tag $tag already exists (race?) — (re)sign it: $0 approve $tag"
      fi
      die "tag creation refused (HTTP 400) — invalid ref '$ref'? Detail: $body" ;;
    401|403) die "creation refused (HTTP $code) — does the token have the api scope AND a sufficient role? (protected 'v*' tags → Maintainer required; otherwise Developer). Detail: $body" ;;
    404) die "project or ref not found (HTTP 404) — does the ref '$ref' exist? PROJECT_ID ($PROJECT_ID)? Detail: $body" ;;
    *) die "tag creation: HTTP $code — $body" ;;
  esac
}

# ---- args: [--ref <sha>] [approve] [vX.Y.Z] ----
REF="$DEFAULT_REF"; ARGS=(); NO_REBUILD=0
while [ $# -gt 0 ]; do
  case "$1" in
    --ref)   REF="${2:-}"; [ -n "$REF" ] || die "--ref requires an argument (sha or branch name)."; shift 2 ;;
    --ref=*) REF="${1#--ref=}"; [ -n "$REF" ] || die "--ref= empty."; shift ;;
    approve) shift ;;                                  # optional keyword
    # RELEASE-R3: the local rebuild is ON by default; only this explicit flag
    # disables it (no env/config switch — a deliberate, visible, logged choice).
    --no-rebuild) NO_REBUILD=1; shift ;;
    --rebuild-with)   REBUILD_WITH="${2:-}"; shift 2 ;;
    --rebuild-with=*) REBUILD_WITH="${1#--rebuild-with=}"; shift ;;
    -*)      die "unknown option: $1" ;;
    *)       ARGS+=("$1"); shift ;;
  esac
done
MODE="create"; [ "${#ARGS[@]}" -ge 1 ] && { MODE="approve"; VER="${ARGS[0]}"; }

# ---- signing/publication preflight (BEFORE any tag creation: fail-fast) ----
[ -f "$RELEASE_KEY" ] || die "minisign private key not found: $RELEASE_KEY (config RELEASE_KEY)."
for b in minisign sha256sum awk stat tar gzip cmp jq; do command -v "$b" >/dev/null || die "required tool missing: $b."; done
if [ "$NO_REBUILD" = 0 ]; then
  case "$REBUILD_WITH" in
    auto) if command -v docker >/dev/null; then REBUILD_WITH=docker
          elif command -v "$NEXUS_GO" >/dev/null; then REBUILD_WITH=go
          else die "the local rebuild (default) needs docker or a local Go toolchain at the pinned version (RELEASING.md). To sign WITHOUT verifying the CI build, pass --no-rebuild explicitly."; fi ;;
    docker) command -v docker >/dev/null || die "--rebuild-with docker: docker is not installed." ;;
    go) command -v "$NEXUS_GO" >/dev/null || die "--rebuild-with go: no Go toolchain at '$NEXUS_GO' (config NEXUS_GO; install: RELEASING.md)." ;;
    *) die "--rebuild-with must be docker or go (got '$REBUILD_WITH')." ;;
  esac
fi
# key permissions: the private signing key is readable by its owner only
perms="$(stat -c '%a' "$RELEASE_KEY")" || die "cannot read the permissions of $RELEASE_KEY."
[ $((8#$perms & 077)) -eq 0 ] || die "key $RELEASE_KEY too permissive ($perms). Run: chmod 600 $RELEASE_KEY"

# ============================ CREATE MODE ============================
# Propose a number, confirm it, check anti-downgrade BEFORE creating the tag.
if [ "$MODE" = "create" ]; then
  log "reading the tags…"
  tags="$(fetch_tags)"
  last="$(printf '%s\n' "$tags" | grep -E '^v' | tail -1 || true)"
  if [ -z "$last" ]; then last_disp="(no clean version)"; else last_disp="$last"; fi
  # RELEASE-R1: the version is the CODE's — backend/package.json at the tagged ref
  # (the CI job release-version-check refuses a tag that differs from both
  # package.json files or has no CHANGELOG section). Checked here BEFORE creating
  # the tag, so a mismatch never leaves a dead tag behind.
  log "reading the version of $REF (package.json, CHANGELOG)…"
  pkg_b="$(fetch_file backend/package.json "$REF" | pkg_version)"
  pkg_f="$(fetch_file frontend/package.json "$REF" | pkg_version)"
  case "$pkg_b" in [0-9]*.[0-9]*.[0-9]*) : ;; *) die "backend/package.json at $REF: version '$pkg_b' is not X.Y.Z." ;; esac
  [ "$pkg_f" = "$pkg_b" ] || die "versions differ at $REF: backend $pkg_b, frontend $pkg_f — bump both package.json."
  # INSTALL-5c: the server installer's default version is the release's.
  inst_v="$(fetch_file scripts/install.sh "$REF" | sed -n 's/^NEXUS_INSTALL_VERSION="\([^"]*\)".*/\1/p')"
  [ "$inst_v" = "$pkg_b" ] || die "scripts/install.sh at $REF: NEXUS_INSTALL_VERSION is '$inst_v', package.json is $pkg_b — bump it too."
  # Here-string, never `… | grep -q` on a multi-KB input: grep -q exits at the first
  # match, the writer then gets SIGPIPE and, under pipefail, a section that IS there
  # is reported missing (seen on v0.2.0, CHANGELOG ~25 KB).
  changelog="$(fetch_file CHANGELOG.md "$REF")"
  grep -Eq "^## \[$(printf '%s' "$pkg_b" | sed 's/\./\\./g')\]" <<<"$changelog" \
    || die "CHANGELOG.md at $REF has no '## [$pkg_b]' section — add it before releasing."
  proposed="v$pkg_b"
  printf '\n%s──────── NEW RELEASE ────────%s\n' "$c_bld" "$c_rst"
  printf '  Latest version   : %s\n' "$last_disp"
  printf '  Version (code)   : %s%s%s  (package.json + CHANGELOG at %s)\n' "$c_bld" "$proposed" "$c_rst" "$REF"
  printf '  Tag created on ref: %s%s%s\n' "$c_bld" "$REF" "$c_rst"
  printf '  (another number = bump both package.json + CHANGELOG in a commit first)\n'
  printf '%s──────────────────────────────────%s\n' "$c_bld" "$c_rst"
  reply=""; read -r -p "Create tag ${proposed}? [Enter = yes, anything else = abort]: " reply < /dev/tty \
    || die "no terminal to confirm on — nothing created."
  [ -z "$reply" ] || die "aborted — nothing created."
  VER="$proposed"
  case "$VER" in v[0-9]*.[0-9]*.[0-9]*) : ;; *) die "invalid format '$VER' — expected vX.Y.Z." ;; esac
  # already existing → we do NOT create, we switch to approve
  grep -qx "$VER" <<<"$tags" && die "tag $VER already exists — to (re)sign it: $0 approve $VER"
  # anti-downgrade: VER must be strictly the most recent (checked BEFORE creation)
  if [ -n "$last" ]; then
    max="$(printf '%s\n%s\n' "$tags" "$VER" | sort -V | tail -1)"
    [ "$max" = "$VER" ] || die "anti-downgrade: a more recent tag exists ($max) — creating $VER would publish an older version."
  fi
  log "creating tag $VER (ref=$REF)…"
  create_tag "$VER" "$REF"
  log "tag $VER created → release-build triggered on the tag."
  warn "if the rest fails, tag $VER stays created. Resume: $0 approve $VER"
  warn "optional manual deletion: $GITLAB_URL/$GITLAB_PROJECT_PATH/-/tags (the tag $VER)"
fi

# ============================ APPROVE MODE ============================
# Tag already created (this script or outside it): validate it exists + anti-downgrade.
if [ "$MODE" = "approve" ]; then
  case "$VER" in v[0-9]*.[0-9]*.[0-9]*) : ;; *) die "invalid format '$VER' — expected vX.Y.Z." ;; esac
  tags="$(fetch_tags)"
  grep -qx "$VER" <<<"$tags" || die "tag $VER does not exist — run \"$0\" (no argument) to create it."
  max="$(printf '%s\n' "$tags" | sort -V | tail -1)"
  [ "$max" = "$VER" ] || die "anti-downgrade: a more recent tag exists ($max) — approving $VER would publish an older version."
fi

# ============= COMMON FLOW: package → rebuild → approval → signing → publication =============
WORKDIR="$(mktemp -d)"
sha_of() { sha256sum "$1" | awk '{print $1}'; }

# 1. the AGENT version of this tag: release-build's dist/VERSION artifact (chatty
#    poll — it exists once the build AND the Package Registry upload succeeded).
#    The job is located EXPLICITLY: tag → its commit → the newest pipeline of the
#    tag on that commit → its release-build job → that job's artifact. NOT the
#    "jobs/artifacts/<ref>/raw" endpoint: it only serves the latest SUCCESSFUL
#    pipeline of the ref, and a tag pipeline stays "blocked" (assemble-backend is a
#    blocking manual job, RELEASE-R4) until AFTER this script — it would 404 forever.
api_json() { # <url> <out file>; prints the HTTP code (000 = network error)
  curl -sS -o "$2" -w '%{http_code}' "${auth[@]}" "$1" || echo 000
}
api_ok() { # <code> <what>: dies on an access error, returns 1 on anything but 200
  case "$1" in
    200) return 0 ;;
    401|403) die "API denies access to $2 (HTTP $1) — token with the api scope?" ;;
    *) warn "$2: HTTP $1, retrying…"; return 1 ;;
  esac
}
enc_ver="$(printf '%s' "$VER" | jq -sRr @uri)"
code="$(api_json "$API/repository/tags/$enc_ver" "$WORKDIR/tag.json")"
[ "$code" = 200 ] || die "cannot read tag $VER (HTTP $code)."
TAG_SHA="$(jq -r '.commit.id // empty' "$WORKDIR/tag.json")"
printf '%s' "$TAG_SHA" | grep -Eq '^[0-9a-f]{40}$' || die "tag $VER: no commit id in the API answer."
log "waiting for '$RELEASE_JOB' of tag $VER (commit ${TAG_SHA:0:12}, timeout ${POLL_TIMEOUT}s)…"
deadline=$(( $(date +%s) + POLL_TIMEOUT ))
while :; do
  code="$(api_json "$API/pipelines?ref=$enc_ver&sha=$TAG_SHA&order_by=id&sort=desc&per_page=1" "$WORKDIR/pipelines.json")"
  if api_ok "$code" "pipelines of $VER"; then
    PIPELINE_ID="$(jq -r '.[0].id // empty' "$WORKDIR/pipelines.json")"
    if [ -z "$PIPELINE_ID" ]; then
      warn "no pipeline yet for tag $VER. $(( deadline - $(date +%s) ))s left."
    else
      code="$(api_json "$API/pipelines/$PIPELINE_ID/jobs?per_page=100" "$WORKDIR/jobs.json")"
      if api_ok "$code" "jobs of pipeline $PIPELINE_ID"; then
        # include_retried=false (default): only the latest attempt of each job.
        jq -r --arg n "$RELEASE_JOB" '[.[] | select(.name == $n)] | max_by(.id) // empty | "\(.id) \(.status)"' \
          "$WORKDIR/jobs.json" > "$WORKDIR/job"
        read -r JOB_ID JOB_STATUS < "$WORKDIR/job" || true
        case "${JOB_STATUS:-}" in
          "") die "pipeline $PIPELINE_ID of $VER has no '$RELEASE_JOB' job — wrong RELEASE_JOB, or a tag older than RELEASE-R2?" ;;
          success)
            code="$(api_json "$API/jobs/$JOB_ID/artifacts/dist/VERSION" "$WORKDIR/AGENT_VERSION")"
            case "$code" in
              200) log "'$RELEASE_JOB' #$JOB_ID succeeded (pipeline $PIPELINE_ID)."; break ;;
              404) die "'$RELEASE_JOB' #$JOB_ID succeeded but has no dist/VERSION artifact (expired after 30 days? tag older than RELEASE-R3?)." ;;
              *) api_ok "$code" "artifact of job $JOB_ID" || true ;;
            esac ;;
          failed|canceled|skipped)
            die "'$RELEASE_JOB' #$JOB_ID is '$JOB_STATUS' in pipeline $PIPELINE_ID of $VER — retry it in GitLab, then: $0 approve $VER" ;;
          *) warn "'$RELEASE_JOB' #$JOB_ID is '$JOB_STATUS'. $(( deadline - $(date +%s) ))s left." ;;
        esac
      fi
    fi
  fi
  [ "$(date +%s)" -lt "$deadline" ] || die "timeout: '$RELEASE_JOB' of $VER did not succeed within ${POLL_TIMEOUT}s — check pipeline ${PIPELINE_ID:-(none yet)}, then: $0 approve $VER"
  sleep "$POLL_INTERVAL"
done
AGENT_VER="$(tr -d '\r\n' < "$WORKDIR/AGENT_VERSION")"
printf '%s' "$AGENT_VER" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
  || die "agent version of $VER is '$AGENT_VER', not X.Y.Z — not a release build."
VERSION_STR="$AGENT_VER"

# 2. the agent package (generic Package Registry, uploaded by release-build).
PKG_API="$API/packages/generic/nexus-agent/$AGENT_VER"
pkg_get() { curl -sS -o "$2" -w '%{http_code}' "${auth[@]}" "$PKG_API/$1" || echo 000; }
log "downloading agent $AGENT_VER from the Package Registry (nexus-agent/$AGENT_VER)…"
code="$(pkg_get SHA256SUMS "$WORKDIR/SHA256SUMS")"
[ "$code" = 200 ] || die "package nexus-agent/$AGENT_VER incomplete or missing (SHA256SUMS: HTTP $code) — did release-build's upload succeed?"
for f in VERSION nexus-agent-linux-amd64 nexus-agent-linux-arm64; do
  code="$(pkg_get "$f" "$WORKDIR/$f")"
  [ "$code" = 200 ] || die "cannot download nexus-agent/$AGENT_VER/$f (HTTP $code)."
done
[ "$(tr -d '\r\n' < "$WORKDIR/VERSION")" = "$AGENT_VER" ] || die "package VERSION ≠ $AGENT_VER — inconsistent package, NOT signed."
[ "$(wc -l < "$WORKDIR/SHA256SUMS" | tr -d ' ')" = 2 ] || die "SHA256SUMS must list exactly the two binaries."
( cd "$WORKDIR" && sha256sum -c SHA256SUMS >/dev/null 2>&1 ) \
  || die "sha256 MISMATCH — the downloaded binaries do not match the package's SHA256SUMS. ABORT."
SHA_AMD64="$(sha_of "$WORKDIR/nexus-agent-linux-amd64")"; SHA_ARM64="$(sha_of "$WORKDIR/nexus-agent-linux-arm64")"
ART_SHA="amd64:$SHA_AMD64,arm64:$SHA_ARM64"

# 3. the PROJECT public key at this tag (keys/nexus-release.pub): every signature
#    is checked against it — the key agents and backends trust by default.
fetch_file keys/nexus-release.pub "$VER" > "$WORKDIR/project.pub"
grep -Eq '^RW[A-Za-z0-9+/]{54}$' "$WORKDIR/project.pub" || die "keys/nexus-release.pub at $VER is not a minisign public key."

# 4. signatures already in the package? (a release whose agent did not change
#    reuses the agent signed by an earlier release: nothing to sign.)
TO_SIGN=()
for arch in amd64 arm64; do
  bin="$WORKDIR/nexus-agent-linux-$arch"
  code="$(pkg_get "nexus-agent-linux-$arch.minisig" "$bin.minisig")"
  case "$code" in
    200)
      minisign -Vm "$bin" -p "$WORKDIR/project.pub" >/dev/null 2>&1 \
        || die "nexus-agent/$AGENT_VER/nexus-agent-linux-$arch.minisig exists but does NOT verify with the project key — remove it from the Package Registry by hand, then re-run."
      log "$arch: already signed (valid signature in the package) — reused." ;;
    404) rm -f "$bin.minisig"; TO_SIGN+=("$arch") ;;
    *) die "cannot read nexus-agent/$AGENT_VER/nexus-agent-linux-$arch.minisig (HTTP $code)." ;;
  esac
done

# 5. LOCAL REBUILD (default; disabled only by --no-rebuild): the tag's sources,
#    built by the tag's own scripts/build-agent-release.sh in the tag's pinned Go
#    image, must give the SAME sha256 as the CI — we verify the CI, we do not trust
#    it. Only needed when something is about to be signed.
REBUILD_STATUS="not needed (nothing to sign)"
if [ "${#TO_SIGN[@]}" -gt 0 ]; then
  if [ "$NO_REBUILD" = 1 ]; then
    REBUILD_STATUS="${c_red}SKIPPED (--no-rebuild): the CI build is NOT independently verified${c_rst}"
    warn "--no-rebuild: signing the CI's bytes WITHOUT rebuilding them locally."
  else
    src="$WORKDIR/src"; mkdir -p "$src"
    log "local rebuild of $VER (tag sources, its build script, its pinned Go version; with $REBUILD_WITH)…"
    curl -fsS "${auth[@]}" "$API/repository/archive.tar.gz?sha=$VER" -o "$WORKDIR/src.tar.gz" \
      || die "cannot download the sources of $VER (curl error above)."
    tar -xzf "$WORKDIR/src.tar.gz" -C "$src" --strip-components=1 || die "cannot extract the sources of $VER."
    [ -f "$src/scripts/build-agent-release.sh" ] \
      || die "$VER has no scripts/build-agent-release.sh (tag older than RELEASE-R3): cannot rebuild it the CI's way. Sign without the check only on purpose: --no-rebuild."
    img="$(awk '/^release-build:/{f=1;next} f&&/^[^ #]/{f=0} f&&/^  image: /{print $2; exit}' "$src/.gitlab-ci.yml")"
    printf '%s' "$img" | grep -Eq '^golang:[^@ ]+@sha256:[0-9a-f]{64}$' \
      || die "release-build image at $VER is not pinned by digest ('$img') — refusing to rebuild with a floating image."
    if [ "$REBUILD_WITH" = go ]; then
      # Same toolchain as the image: the version in "golang:<X.Y.Z>-alpine@sha256:…".
      want="go$(printf '%s' "$img" | sed -E 's/^golang:([0-9]+\.[0-9]+(\.[0-9]+)?).*/\1/')"
      gobin="$(command -v "$NEXUS_GO")"
      # Clean environment: nothing from the caller (GOFLAGS, GOAMD64, GOEXPERIMENT,
      # CGO_*…) may change the bytes; GOTOOLCHAIN=local forbids a toolchain switch.
      goenv=(env -i PATH="$(dirname "$gobin"):/usr/bin:/bin" HOME="$HOME" GOTOOLCHAIN=local GOFLAGS=)
      if [ -n "${GOPROXY:-}" ]; then goenv+=(GOPROXY="$GOPROXY"); fi
      have="$("${goenv[@]}" go version | awk '{print $3}')" || die "cannot run '$gobin version'."
      [ "$have" = "$want" ] \
        || die "local Go is $have but $VER is built with $want (release-build image $img) — install $want (RELEASING.md) or --rebuild-with docker. NOTHING signed."
      log "rebuilding with the local toolchain $gobin ($have)…"
      "${goenv[@]}" AGENT_VERSION="$AGENT_VER" sh "$src/scripts/build-agent-release.sh" "$src/rebuild" >/dev/null \
        || die "local rebuild failed ($gobin)."
      rebuilt_with="local $have"
    else
      docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -e GOCACHE=/tmp/gocache -e GOPATH=/tmp/go \
        -e GOTOOLCHAIN=local -e AGENT_VERSION="$AGENT_VER" -v "$src:/src" -w /src "$img" \
        sh scripts/build-agent-release.sh /src/rebuild >/dev/null \
        || die "local rebuild failed (docker run $img)."
      rebuilt_with="$img"
    fi
    for arch in amd64 arm64; do
      mine="$(sha_of "$src/rebuild/$arch/nexus-agent")"; ci="$(sha_of "$WORKDIR/nexus-agent-linux-$arch")"
      [ "$mine" = "$ci" ] || die "REBUILD MISMATCH ($arch): CI $ci, local $mine — the published binary is not what the sources of $VER build. NOTHING signed."
    done
    REBUILD_STATUS="${c_grn}identical${c_rst} (amd64 + arm64, $rebuilt_with)"
    log "local rebuild: identical sha256 for amd64 and arm64."
  fi
fi

# 6. INFORMED APPROVAL
printf '\n%s──────── RELEASE APPROVAL ────────%s\n' "$c_bld" "$c_rst"
printf '  Tag            : %s\n' "$VER"
printf '  Agent version  : %s%s\n' "$AGENT_VER" "$([ "v$AGENT_VER" = "$VER" ] || printf '  (agent unchanged since v%s)' "$AGENT_VER")"
printf '  amd64 SHA256   : %s%s%s\n' "$c_bld" "$SHA_AMD64" "$c_rst"
printf '  arm64 SHA256   : %s%s%s\n' "$c_bld" "$SHA_ARM64" "$c_rst"
printf '  Local rebuild  : %s\n' "$REBUILD_STATUS"
if [ "${#TO_SIGN[@]}" -gt 0 ]; then printf '  To sign        : %s\n' "${TO_SIGN[*]}"; else printf '  To sign        : nothing (already signed)\n'; fi
printf '  Signatures to  : Package Registry nexus-agent/%s\n' "$AGENT_VER"
printf '  Then           : this script starts assemble-backend → deploy-prod (click) → master publish-github, publish-ghcr\n'
printf '%s────────────────────────────────────────%s\n' "$c_bld" "$c_rst"
printf 'Verify that this version + these SHA256 match the expected release.\n'
reply=""; read -r -p "Approve this release? (y/N) " reply < /dev/tty || true
case "$reply" in y|Y|yes|YES|oui|OUI) : ;; *) audit REFUSED "not approved"; die "release NOT approved — nothing signed or published." ;; esac

# 7. local signing — ONE minisign call (one password) for the binaries to sign;
#    each signature must verify with the PROJECT key (else: wrong key, nothing sent).
if [ "${#TO_SIGN[@]}" -gt 0 ]; then
  files=(); for arch in "${TO_SIGN[@]}"; do files+=("$WORKDIR/nexus-agent-linux-$arch"); done
  log "local signing (minisign) — enter your key password:"
  set +e; minisign -S -s "$RELEASE_KEY" -m "${files[@]}"; rc=$?; set -e
  case "$rc" in
    0) : ;;
    137) die "minisign KILLED (signal 9 / OOM). scrypt needs ~1–2 GB RAM — increase the LXC RAM." ;;
    *)   die "signing failed (code $rc) — wrong password?" ;;
  esac
  for f in "${files[@]}"; do
    [ -f "$f.minisig" ] || die "signature missing after minisign -S: $f.minisig"
    minisign -Vm "$f" -p "$WORKDIR/project.pub" >/dev/null 2>&1 \
      || die "the new signature of $(basename "$f") does NOT verify with the project key (keys/nexus-release.pub at $VER) — wrong private key? Nothing uploaded."
  done
  log "signature check against the project key: OK."

  # 8. upload the signatures to the package (needs the api scope), read back.
  for arch in "${TO_SIGN[@]}"; do
    name="nexus-agent-linux-$arch.minisig"; f="$WORKDIR/$name"
    curl -sS --fail-with-body -o /dev/null "${auth[@]}" --upload-file "$f" "$PKG_API/$name" \
      || die "upload of $name to the Package Registry failed (curl error above) — the api scope and a Developer role are required."
    code="$(pkg_get "$name" "$WORKDIR/check")"
    [ "$code" = 200 ] && cmp -s "$f" "$WORKDIR/check" || die "the Package Registry does not serve the uploaded $name back."
    log "$name uploaded and verified."
  done
fi

# 9. no server-side publication any more (RELEASE-R4): production and the public
#    image get the signed agent from the Package Registry (assemble-backend).
pub="$WORKDIR/publish"; mkdir -p "$pub/amd64" "$pub/arm64"
for arch in amd64 arm64; do
  cp "$WORKDIR/nexus-agent-linux-$arch" "$pub/$arch/nexus-agent"
  cp "$WORKDIR/nexus-agent-linux-$arch.minisig" "$pub/$arch/nexus-agent.minisig"
done
printf '%s\n' "$AGENT_VER" > "$pub/VERSION"

# 10. LOCAL copy of the signed artifacts ($LOG_DIR/artifacts/<tag>/): re-distribute
#     the EXACT signed bytes later without re-signing.
ARTIFACT_DIR="$LOG_DIR/artifacts/$VER"
mkdir -p "$ARTIFACT_DIR"
cp -rf "$pub/." "$ARTIFACT_DIR/"
cp -f "$WORKDIR/SHA256SUMS" "$WORKDIR/project.pub" "$ARTIFACT_DIR/"
log "signed artifacts kept locally: $ARTIFACT_DIR"

# 11. log
if [ "$NO_REBUILD" = 1 ] && [ "${#TO_SIGN[@]}" -gt 0 ]; then
  audit OK "signed — with --no-rebuild (CI build NOT verified locally)"
else
  audit OK "signed"
fi
log "${c_grn}Agent $AGENT_VER signed (amd64 + arm64) for release $VER.${c_rst}"

# 12. start assemble-backend in the tag pipeline (it embeds the agent just signed).
#     Best effort, NEVER fatal: the signatures are published whatever happens here;
#     anything unexpected (job already started, pipeline or job not found, no right
#     to run it) is reported and left to a click. deploy-prod stays a manual click.
start_assemble() {
  local code jid="" st=""
  if [ -z "${PIPELINE_ID:-}" ]; then
    warn "assemble-backend not started: the pipeline of $VER is unknown — start it by hand."; return 0
  fi
  code="$(api_json "$API/pipelines/$PIPELINE_ID/jobs?per_page=100" "$WORKDIR/jobs-now.json")"
  if [ "$code" != 200 ]; then
    warn "assemble-backend not started: cannot list the jobs of pipeline $PIPELINE_ID (HTTP $code) — start it by hand."; return 0
  fi
  read -r jid st < <(jq -r '[.[] | select(.name == "assemble-backend")] | max_by(.id) // empty | "\(.id) \(.status)"' \
    "$WORKDIR/jobs-now.json" 2>/dev/null || true) || true
  case "$st" in
    "") warn "assemble-backend not started: no such job in pipeline $PIPELINE_ID — start it by hand." ;;
    manual)
      code="$(curl -sS -o "$WORKDIR/play.json" -w '%{http_code}' -X POST "${auth[@]}" "$API/jobs/$jid/play" || echo 000)"
      case "$code" in
        200|201) log "assemble-backend #$jid started (it embeds agent $AGENT_VER)." ;;
        403) warn "assemble-backend #$jid not started (HTTP 403): the token's role cannot run jobs on the protected tag $VER — start it by hand." ;;
        *) warn "assemble-backend #$jid not started (HTTP $code) — start it by hand." ;;
      esac ;;
    *) warn "assemble-backend #$jid is already '$st': not started again." ;;
  esac
}
start_assemble
if [ -n "${PIPELINE_ID:-}" ]; then
  log "Pipeline of $VER: $GITLAB_URL/$GITLAB_PROJECT_PATH/-/pipelines/$PIPELINE_ID"
else
  log "Pipelines of $VER: $GITLAB_URL/$GITLAB_PROJECT_PATH/-/pipelines?scope=tags&ref=$VER"
fi
log "Next: deploy-prod there (manual) once assemble-backend has passed."
log "Then, in the master pipeline of this commit: publish-github, then publish-ghcr (images + GitHub Release)."
log "Log: $LOG_FILE"
