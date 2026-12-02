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

if [ "${TLS_ENABLED:-false}" = "true" ]; then
  echo "[Nexus] TLS enabled"

  # Generate a self-signed certificate if none exists
  if [ ! -f "$CERT_FILE" ] || [ ! -f "$KEY_FILE" ]; then
    echo "[Nexus] No certificates found, generating self-signed certificate..."
    mkdir -p "$CERT_DIR"
    openssl req -x509 -nodes -days 3650 \
      -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
      -keyout "$KEY_FILE" \
      -out "$CERT_FILE" \
      -subj "/CN=nexus/O=Nexus Self-Signed" \
      2>/dev/null
    echo "[Nexus] Self-signed certificate generated (valid 10 years)"
  else
    echo "[Nexus] Using existing certificates"
  fi

  # Use the HTTPS config (envsubst: only ${CSP_AUTH_ORIGIN}, so as NOT to
  # overwrite nginx runtime variables like $host / $uri / $remote_addr).
  envsubst '${CSP_AUTH_ORIGIN}' < /etc/nginx/templates/nginx-https.conf > /etc/nginx/conf.d/default.conf
else
  echo "[Nexus] TLS disabled, using HTTP"
  envsubst '${CSP_AUTH_ORIGIN}' < /etc/nginx/templates/nginx-http.conf > /etc/nginx/conf.d/default.conf
fi

exec nginx -g "daemon off;"
