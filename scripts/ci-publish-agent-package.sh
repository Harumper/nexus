#!/bin/sh
# ci-publish-agent-package.sh — release-build (CI): publish the built agent into
# the GitLab generic Package Registry (RELEASE-R3), with the job token.
#
#   nexus-agent/<AGENT_VERSION>/
#     nexus-agent-linux-amd64   nexus-agent-linux-arm64
#     VERSION                   SHA256SUMS      ← uploaded LAST: "package complete"
#     nexus-agent-linux-<arch>.minisig          ← added later by nexus-release.sh
#
# The package is keyed by the AGENT version, not the release tag: a release whose
# agent did not change (same AGENT_VERSION) finds the package already there with
# the SAME sha256 (reproducible build) and reuses it — nothing new to sign. A
# DIFFERENT sha256 for an existing version is refused: the published, possibly
# signed, binary is never replaced.
#
# Every file is uploaded at most once (safe to re-run after a partial failure,
# and compatible with "duplicate generic packages not allowed") and read back:
# an upload counts only if the registry serves the same bytes.
#
# Usage (CI): sh scripts/ci-publish-agent-package.sh dist
# Needs: curl, sha256sum; CI_API_V4_URL, CI_PROJECT_ID, CI_JOB_TOKEN.
set -eu

DIST="${1:?usage: $0 <dist dir>}"
V="$(tr -d '\r\n' < "$DIST/VERSION")"
if ! printf '%s' "$V" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
  echo "Agent version '$V' is not a release version (X.Y.Z): not published to the Package Registry."
  exit 0
fi
PKG="${CI_API_V4_URL}/projects/${CI_PROJECT_ID}/packages/generic/nexus-agent/${V}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# SHA256SUMS, in the package's file names.
for arch in amd64 arm64; do
  printf '%s  nexus-agent-linux-%s\n' "$(cut -d' ' -f1 "$DIST/$arch/nexus-agent.sha256")" "$arch"
done > "$DIST/SHA256SUMS"

# GET <name> into <out>; prints the HTTP code (000 = network error).
get() { curl -sS -o "$2" -w '%{http_code}' -H "JOB-TOKEN: $CI_JOB_TOKEN" "$PKG/$1" || echo 000; }

# The registry must serve exactly <file> as <name>.
check_served() {
  code="$(get "$2" "$TMP/check")"
  [ "$code" = 200 ] || { echo "REFUSED: $2 not readable back after upload (HTTP $code)."; exit 1; }
  [ "$(sha256sum < "$1" | cut -d' ' -f1)" = "$(sha256sum < "$TMP/check" | cut -d' ' -f1)" ] \
    || { echo "REFUSED: the registry serves different bytes for $2."; exit 1; }
}

# Upload <file> as <name> unless the package already holds the same bytes.
put_once() {
  code="$(get "$2" "$TMP/existing")"
  case "$code" in
    200)
      if [ "$(sha256sum < "$1" | cut -d' ' -f1)" = "$(sha256sum < "$TMP/existing" | cut -d' ' -f1)" ]; then
        echo "  $2: already published, identical."
        return 0
      fi
      echo "REFUSED: nexus-agent/$V/$2 is already published with DIFFERENT bytes."
      echo "  agent/ did not change since agent $V was released, yet the build differs:"
      echo "  the toolchain or build flags changed. Release a new agent version (change"
      echo "  under agent/ or scripts/build-agent-release.sh) instead of replacing $V."
      exit 1 ;;
    404) : ;;
    *) echo "REFUSED: cannot read nexus-agent/$V/$2 (HTTP $code)."; exit 1 ;;
  esac
  curl -sS --fail-with-body -o /dev/null -H "JOB-TOKEN: $CI_JOB_TOKEN" --upload-file "$1" "$PKG/$2" \
    || { echo "REFUSED: upload of $2 failed."; exit 1; }
  check_served "$1" "$2"
  echo "  $2: uploaded and verified."
}

echo "Package Registry: nexus-agent/$V"
put_once "$DIST/amd64/nexus-agent" nexus-agent-linux-amd64
put_once "$DIST/arm64/nexus-agent" nexus-agent-linux-arm64
put_once "$DIST/VERSION" VERSION
put_once "$DIST/SHA256SUMS" SHA256SUMS
cat "$DIST/SHA256SUMS"
