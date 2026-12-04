#!/usr/bin/env bash
# Nexus — server installer (INSTALL-5c).
#
#   curl -fsSLO https://github.com/Harumper/nexus/releases/download/vX.Y.Z/install.sh
#   sha256sum install.sh        # compare with the README / Release notes of vX.Y.Z
#   sudo bash install.sh --host nexus.example.com
#
# What it does, in this order — nothing is changed before the checks pass:
#   1. checks: Docker reachable, Compose v2, curl/sha256sum, the host name, the ports;
#   2. downloads docker-compose.release.yml of the version from the GitHub Release
#      and checks it against the Release's SHA256SUMS;
#   3. writes .env (chmod 600) with 4 generated secrets and FRONTEND_URL /
#      AGENT_BACKEND_URL derived from --host — an existing .env is KEPT as is;
#   4. docker compose pull + up -d, waits until everything is healthy;
#   5. prints the URL, the fingerprint of the self-signed CA, and the FIRST-RUN
#      token to create the first administrator.
# Re-running it is safe: .env is never rewritten, the stack is brought up again.
set -euo pipefail

# The version this installer installs by default = the release it belongs to
# (kept equal to backend/package.json: CI release-version-check, nexus-release.sh).
NEXUS_INSTALL_VERSION="0.3.0"

DIR="/opt/nexus"
VERSION="$NEXUS_INSTALL_VERSION"
REPO="${NEXUS_GITHUB_REPO:-Harumper/nexus}"
HOST=""
HTTPS_PORT=26033
HTTP_PORT=26032
BACKEND_PORT=26031
RELEASE_URL=""
ASSUME_YES=false
START=true
HEALTH_TIMEOUT="${NEXUS_INSTALL_HEALTH_TIMEOUT:-300}"
COMPOSE_FILE="docker-compose.release.yml"

if [ -t 1 ]; then R=$'\033[0;31m'; G=$'\033[0;32m'; Y=$'\033[1;33m'; B=$'\033[1m'; N=$'\033[0m'; else R=""; G=""; Y=""; B=""; N=""; fi
info() { printf '%s\n' "$*"; }
ok()   { printf '%s[OK]%s %s\n' "$G" "$N" "$*"; }
warn() { printf '%s[WARN]%s %s\n' "$Y" "$N" "$*" >&2; }
die()  { printf '%s[ERROR]%s %s\n' "$R" "$N" "$*" >&2; exit 1; }

usage() {
  cat <<EOF
Usage: install.sh --host HOST [options]
  --host HOST          DNS name or IPv4 address browsers AND agents use to reach
                       this server (FRONTEND_URL / AGENT_BACKEND_URL derive from it)
  --dir DIR            install directory (default $DIR)
  --version X.Y.Z      release to install (default $NEXUS_INSTALL_VERSION)
  --https-port N       public https port (default $HTTPS_PORT; 443 = no port in URLs)
  --http-port N        http port, redirects to https (default $HTTP_PORT)
  --backend-port N     backend port, bound to 127.0.0.1 only (default $BACKEND_PORT)
  --repo OWNER/NAME    GitHub repository of the release (default $REPO)
  --release-url URL    base URL of the release files (a mirror); default
                       https://github.com/<repo>/releases/download/v<version>
  --yes                do not ask for confirmation
  --no-start           write the files only (no pull, no start)
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --host)         HOST="${2:-}"; shift 2 ;;
    --dir)          DIR="${2:-}"; shift 2 ;;
    --version)      VERSION="${2:-}"; shift 2 ;;
    --https-port)   HTTPS_PORT="${2:-}"; shift 2 ;;
    --http-port)    HTTP_PORT="${2:-}"; shift 2 ;;
    --backend-port) BACKEND_PORT="${2:-}"; shift 2 ;;
    --repo)         REPO="${2:-}"; shift 2 ;;
    --release-url)  RELEASE_URL="${2:-}"; shift 2 ;;
    --yes|-y)       ASSUME_YES=true; shift ;;
    --no-start)     START=false; shift ;;
    -h|--help)      usage; exit 0 ;;
    *)              usage >&2; die "unknown option: $1" ;;
  esac
done

# ------------------------------------------------------------------ 1. checks
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$ ]] || die "--version '$VERSION' is not X.Y.Z (or X.Y.Z-rc.N)."
[[ "$REPO" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]] || die "--repo '$REPO' is not OWNER/NAME."
for p in "$HTTPS_PORT" "$HTTP_PORT" "$BACKEND_PORT"; do
  [[ "$p" =~ ^[0-9]+$ ]] && [ "$p" -ge 1 ] && [ "$p" -le 65535 ] || die "invalid port '$p'."
done
[ "$HTTPS_PORT" != "$HTTP_PORT" ] && [ "$HTTPS_PORT" != "$BACKEND_PORT" ] && [ "$HTTP_PORT" != "$BACKEND_PORT" ] \
  || die "the three ports must differ (https $HTTPS_PORT, http $HTTP_PORT, backend $BACKEND_PORT)."
[ -n "$DIR" ] || die "--dir is empty."

for c in curl sha256sum; do command -v "$c" >/dev/null 2>&1 || die "$c is required (apt-get install $c)."; done
command -v docker >/dev/null 2>&1 || die "Docker is not installed — https://docs.docker.com/engine/install/"
docker info >/dev/null 2>&1 || die "cannot talk to the Docker daemon (not running, or run this as root / a member of the docker group)."
COMPOSE_V="$(docker compose version --short 2>/dev/null || true)"
case "$COMPOSE_V" in
  v2.*|2.*|v[3-9].*|[3-9].*) ok "Docker Compose $COMPOSE_V" ;;
  *) die "Docker Compose v2 is required ('docker compose', the plugin) — found: ${COMPOSE_V:-none}." ;;
esac

env_value() { sed -n "s/^$1=//p" "$DIR/.env" | tail -n 1; }
if [ -f "$DIR/.env" ]; then
  EXISTING_ENV=true
  # a re-run checks and reports the ports the kept .env uses
  HTTPS_PORT="$(env_value FRONTEND_TLS_PORT)"; HTTPS_PORT="${HTTPS_PORT:-26033}"
  HTTP_PORT="$(env_value FRONTEND_PORT)"; HTTP_PORT="${HTTP_PORT:-26032}"
  BACKEND_PORT="$(env_value BACKEND_PORT)"; BACKEND_PORT="${BACKEND_PORT:-26031}"
  # The compose file and the images must be of ONE version: an installer of
  # another version than the kept .env's would replace the compose file only.
  ENV_VERSION="$(env_value NEXUS_VERSION)"
  if [ -n "$ENV_VERSION" ] && [ "$ENV_VERSION" != "$VERSION" ]; then
    die "$DIR/.env runs NEXUS_VERSION=$ENV_VERSION, this would install $VERSION — nothing changed. To upgrade: set NEXUS_VERSION=$VERSION in $DIR/.env first (UPGRADING.md). To re-run $ENV_VERSION: --version $ENV_VERSION."
  fi
else
  EXISTING_ENV=false
  [ -n "$HOST" ] || die "--host is required (the name or IPv4 address browsers and agents use to reach this server)."
fi
if [ -n "$HOST" ]; then
  HOST="${HOST,,}"
  if [[ "$HOST" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    IFS=. read -r a b c d <<<"$HOST"
    for o in "$a" "$b" "$c" "$d"; do [ "$o" -le 255 ] || die "--host '$HOST' is not a valid IPv4 address."; done
  elif ! [[ "$HOST" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$ ]]; then
    die "--host '$HOST' is not a DNS name or an IPv4 address (IPv6: use a DNS name)."
  fi
  case "$HOST" in
    localhost|*.localhost|127.*|0.0.0.0) warn "--host $HOST is a loopback address: other machines cannot reach it, adding machines stays disabled until AGENT_BACKEND_URL is a reachable https:// URL." ;;
    example.com|*.example.com|example.net|*.example.net|example.org|*.example.org|*.example|*.invalid) die "--host $HOST is a documentation placeholder — use this server's real name." ;;
  esac
fi

# Ports: only when the stack is not already running (a re-run holds them itself).
if ! grep -qx nexus-frontend <<<"$(docker ps --format '{{.Names}}')"; then
  if command -v ss >/dev/null 2>&1; then
    for p in "$HTTPS_PORT" "$HTTP_PORT" "$BACKEND_PORT"; do
      [ -z "$(ss -Htln "sport = :$p" 2>/dev/null)" ] || die "port $p is already in use on this host — choose another (--https-port / --http-port / --backend-port)."
    done
    ok "Ports $HTTPS_PORT, $HTTP_PORT, $BACKEND_PORT are free."
  else
    warn "ss not found: ports not checked."
  fi
fi

[ "$HTTPS_PORT" = 443 ] && PORT_SUFFIX="" || PORT_SUFFIX=":$HTTPS_PORT"
PUBLIC_URL="https://${HOST}${PORT_SUFFIX}"

info ""
info "${B}Nexus $VERSION${N} → $DIR"
if [ "$EXISTING_ENV" = true ]; then
  info "  $DIR/.env exists: KEPT as is (its NEXUS_VERSION, URLs and secrets)."
else
  info "  URL (browsers and agents): $PUBLIC_URL"
  info "  Ports: https $HTTPS_PORT, http $HTTP_PORT (→ https), backend 127.0.0.1:$BACKEND_PORT"
fi
if [ "$ASSUME_YES" != true ]; then
  [ -t 0 ] || die "no terminal to confirm on — re-run with --yes."
  read -r -p "Continue? [y/N] " reply
  [[ "$reply" =~ ^[yYoO]$ ]] || die "aborted — nothing changed."
fi

# ------------------------------------------------- 2. the compose file, checked
BASE="${RELEASE_URL:-https://github.com/$REPO/releases/download/v$VERSION}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
curl -fsSL --max-time 60 "$BASE/$COMPOSE_FILE" -o "$TMP/$COMPOSE_FILE" \
  || die "cannot download $BASE/$COMPOSE_FILE — does release v$VERSION exist? (--version, --release-url)"
curl -fsSL --max-time 60 "$BASE/SHA256SUMS" -o "$TMP/SHA256SUMS" || die "cannot download $BASE/SHA256SUMS."
grep -E "^[0-9a-f]{64}  $COMPOSE_FILE\$" "$TMP/SHA256SUMS" > "$TMP/compose.sum" || die "SHA256SUMS of v$VERSION does not list $COMPOSE_FILE."
(cd "$TMP" && sha256sum -c --quiet compose.sum) >/dev/null 2>&1 || die "$COMPOSE_FILE does NOT match the SHA256SUMS of v$VERSION — nothing changed."
ok "$COMPOSE_FILE of v$VERSION downloaded and checked (SHA256SUMS)."

mkdir -p "$DIR"
chmod 755 "$DIR"
if [ -f "$DIR/$COMPOSE_FILE" ] && ! cmp -s "$DIR/$COMPOSE_FILE" "$TMP/$COMPOSE_FILE"; then
  cp -p "$DIR/$COMPOSE_FILE" "$DIR/$COMPOSE_FILE.bak"
  warn "$COMPOSE_FILE replaced by the one of v$VERSION (previous one: $COMPOSE_FILE.bak)."
fi
cp "$TMP/$COMPOSE_FILE" "$DIR/$COMPOSE_FILE"
chmod 644 "$DIR/$COMPOSE_FILE"

# ------------------------------------------------------------------ 3. .env
secret() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex "$1"
  else head -c "$1" /dev/urandom | od -An -tx1 -v | tr -d ' \n'; fi
}
if [ "$EXISTING_ENV" = true ]; then
  missing=""
  for k in NEXUS_VERSION POSTGRES_USER POSTGRES_PASSWORD JWT_SECRET ECDSA_MASTER_SECRET FRONTEND_URL; do
    [ -n "$(env_value "$k")" ] || missing="$missing $k"
  done
  [ -z "$missing" ] || die "$DIR/.env lacks:$missing — complete it (see .env.example), it is never rewritten."
  PUBLIC_URL="$(env_value FRONTEND_URL | cut -d, -f1)"
  chmod 600 "$DIR/.env"
  ok "$DIR/.env kept."
else
  ( umask 077
    cat > "$DIR/.env.tmp" <<EOF
# Nexus — generated by install.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ) for v$VERSION.
# Secrets below are random: keep this file private (chmod 600) and BACK IT UP —
# losing ECDSA_MASTER_SECRET means re-enrolling every agent. All variables:
# .env.example of the release.
NEXUS_VERSION=$VERSION
NEXUS_REGISTRY=ghcr.io/harumper

POSTGRES_USER=nexus
POSTGRES_PASSWORD=$(secret 24)
POSTGRES_DB=nexus

JWT_SECRET=$(secret 32)
ECDSA_MASTER_SECRET=$(secret 32)
# Bearer of /metrics and /api/prometheus/targets (see docker-compose.release.yml).
METRICS_TOKEN=$(secret 32)

# The exact origin of the UI, and the URL agents reach (both through the frontend).
FRONTEND_URL=$PUBLIC_URL
AGENT_BACKEND_URL=$PUBLIC_URL

TLS_ENABLED=true
FRONTEND_TLS_PORT=$HTTPS_PORT
FRONTEND_PORT=$HTTP_PORT
BACKEND_PORT=$BACKEND_PORT
EOF
  )
  mv "$DIR/.env.tmp" "$DIR/.env"
  chmod 600 "$DIR/.env"
  ok "$DIR/.env written (chmod 600, 4 generated secrets)."
fi

if [ "$START" != true ]; then
  ok "Files ready in $DIR (--no-start): docker compose -f $COMPOSE_FILE up -d"
  exit 0
fi

# ------------------------------------------------------- 4. pull, up, healthy
cd "$DIR"
info "Pulling the images…"
docker compose -f "$COMPOSE_FILE" pull --quiet || die "docker compose pull failed — are the v$(env_value NEXUS_VERSION) images published (ghcr.io)?"
docker compose -f "$COMPOSE_FILE" up -d || die "docker compose up failed."

info "Waiting for nexus-db, nexus-backend (database migrations) and nexus-frontend to be healthy (up to ${HEALTH_TIMEOUT}s)…"
deadline=$(( $(date +%s) + HEALTH_TIMEOUT ))
while :; do
  states=""
  for c in nexus-db nexus-backend nexus-frontend; do
    states="$states $(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$c" 2>/dev/null || echo missing)"
  done
  [ "$states" = " healthy healthy healthy" ] && break
  if [ "$(date +%s)" -ge "$deadline" ]; then
    docker compose -f "$COMPOSE_FILE" ps >&2 || true
    docker compose -f "$COMPOSE_FILE" logs --tail 30 backend frontend >&2 || true
    die "not healthy after ${HEALTH_TIMEOUT}s (states:$states) — see the logs above."
  fi
  sleep 3
done
ok "Nexus is up."

# ----------------------------------------------------------------- 5. summary
info ""
info "${B}Open:${N} $PUBLIC_URL"
if [ -f "$DIR/certs/public/nexus-ca.crt" ] && command -v openssl >/dev/null 2>&1; then
  fp="$(openssl x509 -noout -fingerprint -sha256 -in "$DIR/certs/public/nexus-ca.crt" | cut -d= -f2)"
  info "Self-signed certificate — your browser will warn once. Nexus local CA fingerprint (SHA-256):"
  info "  $fp"
  info "  (import $DIR/certs/public/nexus-ca.crt into your browser to remove the warning; agents pin it automatically)"
fi
# only the CURRENT boot's logs: earlier boots (before the first admin existed)
# printed tokens that are no longer valid
started="$(docker inspect -f '{{.State.StartedAt}}' nexus-backend 2>/dev/null || true)"
token="$(docker logs ${started:+--since "$started"} nexus-backend 2>&1 | awk '/install token:/ { getline; t = $0 } END { print t }' | tr -d '║ \r')"
if [[ "$token" =~ ^[A-Za-z0-9_-]{20,}$ ]]; then
  info ""
  info "${B}First administrator:${N} open the URL and enter this install token (single use):"
  info "  $token"
  info "  (lost? docker compose -f $DIR/$COMPOSE_FILE restart backend prints a new one)"
else
  info "No install token in the backend logs: an administrator already exists (or AUTH_MODE is not local)."
fi
info ""
info "Files: $DIR/.env (secrets — back it up), $DIR/$COMPOSE_FILE, $DIR/certs (TLS, local CA)."
