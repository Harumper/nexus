#!/bin/sh
set -e

CERT_DIR="/etc/nginx/certs"
CERT_FILE="$CERT_DIR/nexus.crt"
KEY_FILE="$CERT_DIR/nexus.key"

# INSTALL-2b-1 — real client IP behind an upstream reverse proxy (Traefik…).
# TRAEFIK_IPS = comma/space separated IPs or CIDRs of EVERY proxy in the chain in
# front of nginx (e.g. "10.0.60.10 172.28.0.0/16"), allowed to set
# X-Forwarded-For. nginx then resolves $remote_addr to the client (rightmost
# untrusted hop) and forwards ONLY that to the backend. Empty = trust nobody:
# $remote_addr is the TCP peer (direct access, or every client would look like
# the proxy if one is actually in front — set it!).
REALIP_CONF="/etc/nginx/nexus-realip.conf"
: > "$REALIP_CONF"
TRAEFIK_IPS_LIST=$(printf '%s' "${TRAEFIK_IPS:-}" | tr ',' ' ')
if [ -n "$(printf '%s' "$TRAEFIK_IPS_LIST" | tr -d ' \t')" ]; then
  for ip in $TRAEFIK_IPS_LIST; do
    case "$ip" in
      *[!0-9A-Fa-f:./]*|"")
        echo "[Nexus] FATAL: invalid TRAEFIK_IPS entry '$ip' (expected an IP or a CIDR)" >&2
        exit 1
        ;;
    esac
    echo "set_real_ip_from $ip;" >> "$REALIP_CONF"
  done
  echo "real_ip_header X-Forwarded-For;" >> "$REALIP_CONF"
  echo "real_ip_recursive on;" >> "$REALIP_CONF"
  echo "[Nexus] Trusted upstream proxies (X-Forwarded-For): $TRAEFIK_IPS_LIST"
else
  echo "[Nexus] WARNING: TRAEFIK_IPS empty — X-Forwarded-For from upstream is ignored; behind a reverse proxy every client will appear as the proxy's IP"
fi

# INSTALL-4d — self-signed TLS that AGENTS can use: a local CA (nexus-ca.key /
# public/nexus-ca.crt) signs the server certificate (nexus.crt/.key) with the
# hosts of FRONTEND_URL and AGENT_BACKEND_URL as subjectAltName (Go — the agent —
# ignores the CN). The backend embeds public/nexus-ca.crt in the install
# commands (--ca-file, --cacert) only when it sees agents would be served a
# certificate issued by it. Certificates this script did not issue (yours, or the
# CN-only self-signed one of earlier versions) are NEVER modified.
CA_KEY="$CERT_DIR/nexus-ca.key"
PUB_DIR="$CERT_DIR/public"
CA_CRT="$PUB_DIR/nexus-ca.crt"
SAN_FILE="$CERT_DIR/nexus-san.txt"

# subjectAltName from the URL hosts: "DNS:a,IP:b,…" (localhost and 127.0.0.1 always)
san_list() {
  hosts="localhost 127.0.0.1"
  for u in $(printf '%s' "${FRONTEND_URL:-},${AGENT_BACKEND_URL:-}" | tr ',' ' '); do
    h=$(printf '%s' "$u" | sed -n -e 's#^[A-Za-z][A-Za-z0-9+.-]*://\[\([0-9A-Fa-f:.]*\)\].*#\1#p' -e 't' -e 's#^[A-Za-z][A-Za-z0-9+.-]*://\([A-Za-z0-9.-]*\).*#\1#p' | tr '[:upper:]' '[:lower:]')
    [ -n "$h" ] && hosts="$hosts $h"
  done
  out=""
  for h in $(printf '%s\n' $hosts | sort -u); do
    case "$h" in
      *:*) e="IP:$h" ;;          # IPv6
      *[!0-9.]*) e="DNS:$h" ;;   # a name
      *) e="IP:$h" ;;            # IPv4
    esac
    out="${out:+$out,}$e"
  done
  printf '%s' "$out"
}

issue_ca() {
  mkdir -p "$PUB_DIR"
  openssl req -x509 -nodes -days 3650 \
    -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
    -keyout "$CA_KEY" -out "$CA_CRT" \
    -subj "/CN=Nexus local CA/O=Nexus Self-Signed CA" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
  chmod 600 "$CA_KEY"; chmod 755 "$PUB_DIR"; chmod 644 "$CA_CRT"
}

issue_leaf() {
  san="$1"
  ext="$(mktemp)"
  printf 'subjectAltName=%s\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n' "$san" > "$ext"
  openssl req -new -nodes -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
    -keyout "$KEY_FILE" -subj "/CN=nexus/O=Nexus" 2>/dev/null \
    | openssl x509 -req -CA "$CA_CRT" -CAkey "$CA_KEY" -set_serial "0x$(openssl rand -hex 16)" \
        -days 3650 -extfile "$ext" -out "$CERT_FILE" 2>/dev/null
  rm -f "$ext"
  chmod 600 "$KEY_FILE"
  printf '%s\n' "$san" > "$SAN_FILE"
}

if [ "${TLS_ENABLED:-false}" = "true" ]; then
  echo "[Nexus] TLS enabled"
  mkdir -p "$CERT_DIR"
  SAN="$(san_list)"

  if [ ! -f "$CERT_FILE" ] || [ ! -f "$KEY_FILE" ]; then
    echo "[Nexus] No certificates found, generating a local CA and a server certificate ($SAN)..."
    [ -f "$CA_KEY" ] && [ -f "$CA_CRT" ] || issue_ca
    issue_leaf "$SAN"
    echo "[Nexus] Self-signed CA + certificate generated (valid 10 years) — agents pin $CA_CRT"
  elif [ -f "$CA_KEY" ] && [ -f "$CA_CRT" ] && openssl verify -CAfile "$CA_CRT" "$CERT_FILE" >/dev/null 2>&1; then
    # ours: re-issued (same CA — agents keep their pin) when the hosts changed or it expires within 30 days
    if [ "$(cat "$SAN_FILE" 2>/dev/null)" != "$SAN" ] || ! openssl x509 -checkend 2592000 -noout -in "$CERT_FILE" >/dev/null 2>&1; then
      issue_leaf "$SAN"
      echo "[Nexus] Server certificate re-issued by the local CA ($SAN)"
    else
      echo "[Nexus] Using the certificate issued by the local CA ($SAN)"
    fi
  else
    # not issued by our CA: never touched, never pinned by agents
    rm -f "$CA_CRT"
    echo "[Nexus] Using existing certificates (not issued by the Nexus local CA: agents use their system roots)"
    if openssl x509 -noout -subject -in "$CERT_FILE" 2>/dev/null | grep -q "O *= *Nexus Self-Signed$"; then
      echo "[Nexus] NOTE: this is the CN-only self-signed certificate of an earlier version — agents cannot verify it. Delete $CERT_FILE and $KEY_FILE and restart to get a local CA they can pin."
    fi
  fi

  # INSTALL-4d — the 301 from port 80 keeps the PUBLIC https port: the one of
  # FRONTEND_URL's first https:// origin (none written = 443 = no suffix), else
  # FRONTEND_TLS_PORT.
  HTTPS_PORT="$(printf '%s' "${FRONTEND_URL:-}" | tr ',' '\n' | sed -n 's#^https://\(\[[^]]*\]\|[^/:]*\)\(:\([0-9]*\)\)\{0,1\}.*#\3#p' | head -n 1)"
  if [ -z "$(printf '%s' "${FRONTEND_URL:-}" | tr ',' '\n' | grep '^https://' | head -n 1)" ]; then
    HTTPS_PORT="${FRONTEND_TLS_PORT:-443}"
  fi
  case "$HTTPS_PORT" in ""|443) HTTPS_PORT_SUFFIX="" ;; *[!0-9]*) HTTPS_PORT_SUFFIX="" ;; *) HTTPS_PORT_SUFFIX=":$HTTPS_PORT" ;; esac
  export HTTPS_PORT_SUFFIX
  echo "[Nexus] HTTP → HTTPS redirect to https://<host>${HTTPS_PORT_SUFFIX}"

  # Use the HTTPS config (envsubst: only ${CSP_AUTH_ORIGIN}, so as NOT to
  # overwrite nginx runtime variables like $host / $uri / $remote_addr).
  envsubst '${CSP_AUTH_ORIGIN} ${HTTPS_PORT_SUFFIX}' < /etc/nginx/templates/nginx-https.conf > /etc/nginx/conf.d/default.conf
else
  echo "[Nexus] TLS disabled, using HTTP"
  envsubst '${CSP_AUTH_ORIGIN}' < /etc/nginx/templates/nginx-http.conf > /etc/nginx/conf.d/default.conf
fi

exec nginx -g "daemon off;"
