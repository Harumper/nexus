# ci-release-lib.sh — functions for assemble-backend and publish-release
# (RELEASE-R4). Sourced (`. scripts/ci-release-lib.sh`) by the CI jobs, after the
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
    code="$(curl -sS -o "$dl/$f" -w '%{http_code}' -H "JOB-TOKEN: $CI_JOB_TOKEN" "$pkg/$f" || echo 000)"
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

# --- publication: ghcr.io ---------------------------------------------------
# Tokens never appear on a command line: curl reads them from stdin (-K -),
# docker login from --password-stdin.

# ghcr_tags <namespace/repo> → existing tags, one per line (none if the package
# does not exist yet).
ghcr_tags() (
  repo="$1"
  tok="$(printf 'user = "%s:%s"\n' "$GHCR_USER" "$GHCR_TOKEN" \
    | curl -sS -K - "https://ghcr.io/token?scope=repository:$repo:pull" | jq -r '.token // empty')" || tok=""
  [ -n "$tok" ] || { echo "REFUSED: no ghcr.io token for $repo (GHCR_USER / GHCR_TOKEN: classic PAT with write:packages?)" >&2; exit 1; }
  resp="$(printf 'header = "Authorization: Bearer %s"\n' "$tok" \
    | curl -sS -K - -w '\n%{http_code}' "https://ghcr.io/v2/$repo/tags/list?n=10000")" || exit 1
  code="${resp##*
}"; body="${resp%
*}"
  case "$code" in
    200) printf '%s' "$body" | jq -r '.tags[]?' ;;
    404) : ;;   # first publication
    *) echo "REFUSED: ghcr.io tags of $repo: HTTP $code" >&2; exit 1 ;;
  esac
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
# The tag must already be on GitHub (the mirror) AND point at this commit. The
# release is created as a DRAFT, assets are uploaded (or, if present, must be
# byte-identical), then it is published. Safe to re-run.
github_release() (
  tag="$1"; assets="$2"; notes="$3"; pre="$4"; latest="$5"
  api="${GITHUB_API_URL:-https://api.github.com}/repos/$GITHUB_REPO"
  wait_s="${GITHUB_TAG_WAIT:-900}"; deadline=$(( $(date +%s) + wait_s ))
  while :; do
    r="$(gh_api GET "$api/git/ref/tags/$tag")" || r="000"
    if [ "$(gh_code "$r")" = 200 ]; then
      obj="$(gh_body "$r" | jq -r '.object.sha')"; typ="$(gh_body "$r" | jq -r '.object.type')"
      if [ "$typ" = tag ]; then obj="$(gh_body "$(gh_api GET "$api/git/tags/$obj")" | jq -r '.object.sha')"; fi
      [ "$obj" = "$CI_COMMIT_SHA" ] || { echo "REFUSED: tag $tag on GitHub points to $obj, not $CI_COMMIT_SHA."; exit 1; }
      break
    fi
    [ "$(date +%s)" -lt "$deadline" ] || { echo "REFUSED: tag $tag not on GitHub after ${wait_s}s (mirror not pushed yet?) — re-run publish-release later."; exit 1; }
    echo "waiting for the mirror to push $tag to GitHub…"; sleep 15
  done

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

# --- the publish-release job ------------------------------------------------
publish_release() (
  tag="$CI_COMMIT_TAG"; v="${tag#v}"
  if is_final_version "$v"; then pre=false; elif is_rc_version "$v"; then pre=true; else
    echo "REFUSED: $tag is not vX.Y.Z or vX.Y.Z-rc.N."; exit 1; fi
  [ "${NEXUS_VERSION:-}" = "$v" ] || { echo "REFUSED: NEXUS_VERSION '${NEXUS_VERSION:-}' ≠ $v."; exit 1; }
  for var in GHCR_USER GHCR_TOKEN GITHUB_RELEASE_TOKEN GHCR_NAMESPACE GITHUB_REPO; do
    eval "val=\${$var:-}"
    [ -n "$val" ] || { echo "REFUSED: $var is not set (CI/CD variables, RELEASING.md)."; exit 1; }
  done
  w="$CI_PROJECT_DIR/publish"; rm -rf "$w"; mkdir -p "$w"

  # 1. the signed agent, verified again from the Package Registry
  fetch_signed_agent "$SERVED_AGENT_VERSION" "$w/agent" keys/nexus-release.pub || exit 1
  # 2. the image prod runs (assemble-backend) must embed exactly that agent
  src_b="$CI_REGISTRY_IMAGE/backend-signed:$CI_COMMIT_SHA"
  src_f="$CI_REGISTRY_IMAGE/frontend:$CI_COMMIT_SHA"
  docker pull "$src_b" >/dev/null && docker pull "$src_f" >/dev/null || exit 1
  verify_embedded_agent "$src_b" "$SERVED_AGENT_VERSION" "$w/agent" || exit 1
  # 3. release notes from the CHANGELOG section of X.Y.Z
  changelog_section "${v%%-rc.*}" CHANGELOG.md > "$w/notes.md"
  [ -s "$w/notes.md" ] || { echo "REFUSED: CHANGELOG.md has no '## [${v%%-rc.*}]' section."; exit 1; }

  # 4. ghcr.io — X.Y.Z immutable, X.Y / latest only if highest (never for an rc)
  ns="$GHCR_NAMESPACE"
  printf '%s\n' "$GHCR_TOKEN" | docker login ghcr.io -u "$GHCR_USER" --password-stdin || exit 1
  existing="$(ghcr_tags "$ns/nexus-backend")" || { docker logout ghcr.io >/dev/null; exit 1; }
  plan="$(release_tag_plan "$v" $existing)"
  echo "ghcr.io tags for this release: $(echo $plan)"
  ok=1
  publish_image "$src_b" "ghcr.io/$ns/nexus-backend" "$v" $plan || ok=0
  [ "$ok" = 1 ] && { publish_image "$src_f" "ghcr.io/$ns/nexus-frontend" "$v" $plan || ok=0; }
  dig_b="$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "ghcr.io/$ns/nexus-backend:$v" | grep "^ghcr.io/$ns/nexus-backend@" | head -n 1)"
  dig_f="$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "ghcr.io/$ns/nexus-frontend:$v" | grep "^ghcr.io/$ns/nexus-frontend@" | head -n 1)"
  docker logout ghcr.io >/dev/null 2>&1 || true
  [ "$ok" = 1 ] || exit 1

  # 5. GitHub Release: signed binaries, signatures, SHA256SUMS, public key, notes
  a="$w/assets"; mkdir -p "$a"
  for arch in $RELEASE_ARCHS; do
    cp "$w/agent/$arch/nexus-agent" "$a/nexus-agent-linux-$arch"
    cp "$w/agent/$arch/nexus-agent.minisig" "$a/nexus-agent-linux-$arch.minisig"
  done
  cp "$w/agent/SHA256SUMS" "$a/SHA256SUMS"
  cp keys/nexus-release.pub "$a/nexus-release.pub"
  latest=false; printf '%s\n' $plan | grep -qx latest && latest=true
  {
    cat "$w/notes.md"
    printf '\n## Images\n\n```\n%s\n%s\n```\n' "$dig_b" "$dig_f"
    printf '\nAgent %s (amd64, arm64), embedded in the backend image.\n' "$SERVED_AGENT_VERSION"
    printf '\n## Verify\n\n```sh\nminisign -Vm nexus-agent-linux-amd64 -p nexus-release.pub\nminisign -Vm nexus-agent-linux-arm64 -p nexus-release.pub\nsha256sum -c SHA256SUMS\n```\n'
  } > "$w/release-notes.md"
  github_release "$tag" "$a" "$w/release-notes.md" "$pre" "$latest"
)
