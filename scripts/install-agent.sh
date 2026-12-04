#!/usr/bin/env bash
set -euo pipefail

# ============================================
# Nexus Agent - Installation script
# ============================================
# Usage:
#   sudo ./install-agent.sh \
#     --server-url wss://nexus.example.com/ws/agent \
#     --machine-id <id> \
#     --enrollment-token <token>
#
# Or interactive:
#   sudo ./install-agent.sh
# ============================================

AGENT_USER="nexus-agent"
AGENT_GROUP="nexus-agent"
INSTALL_DIR="/opt/nexus"
BIN_PATH="/usr/local/bin/nexus-agent"
CONFIG_DIR="/etc/nexus"
KEY_DIR="/var/lib/nexus/keys"
LOG_DIR="/var/log/nexus"
SERVICE_NAME="nexus-agent"
AGENT_SCRIPT_DIR="/var/lib/nexus-agent"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

info()  { echo -e "${BLUE}[INFO]${NC} $1"; }
ok()    { echo -e "${GREEN}[OK]${NC} $1"; }
warn()  { echo -e "${YELLOW}[WARN]${NC} $1"; }
error() { echo -e "${RED}[ERROR]${NC} $1" >&2; }

# RELEASE-R2 — agent architecture. One mapping, the same as the bootstrap
# command's download step: uname -m x86_64 → amd64, aarch64 → arm64. Anything
# else is refused (no binary is built for it).
detect_agent_arch() {
    case "$(uname -m)" in
        x86_64)  echo amd64 ;;
        aarch64) echo arm64 ;;
        *)       return 1 ;;
    esac
}

# INSTALL-4c — supported OS: Debian, Ubuntu and their derivatives (ID or
# ID_LIKE of /etc/os-release), with systemd and apt. The agent's update,
# package and sudoers paths are apt/dpkg-only; anything else is refused here,
# before any change on the host. /etc/os-release is PARSED, never sourced.
# Prints "<ID> <ID_LIKE…>" (lowercase, unquoted); fails if unreadable.
os_release_ids() {
    [ -r /etc/os-release ] || return 1
    sed -n -e 's/^ID=//p' -e 's/^ID_LIKE=//p' /etc/os-release \
        | tr -d "\"'" | tr '[:upper:]' '[:lower:]' | tr '\n' ' '
}
# Empty output = supported; otherwise the reason.
unsupported_os_reason() {
    local ids
    if ! ids="$(os_release_ids)"; then
        echo "no readable /etc/os-release"; return 0
    fi
    case " $ids " in
        *" debian "*|*" ubuntu "*) ;;
        *) echo "OS '$(echo "$ids" | sed 's/ *$//')' is not Debian/Ubuntu"; return 0 ;;
    esac
    [ -d /run/systemd/system ] || { echo "systemd is not running (PID 1)"; return 0; }
    [ -x /usr/bin/apt-get ] || { echo "/usr/bin/apt-get not found"; return 0; }
}

# INSTALL-4b — the agent binary is verified BEFORE any change on the host,
# against a key that does NOT come from the Nexus server: this script is meant to
# be fetched from the project's GitHub Release (its sha256 is in the README of
# the version), and the project's release key is written below. A compromised
# server can serve another binary, never one signed by this key.
# Operator-signed builds: --pubkey-file <minisign .pub> replaces it.
NEXUS_PROJECT_RELEASE_PUBKEY="RWRo+LdKCdUi1/4rXyYU206e9dw8+TOxBGI/YC0cIrK56hlAdjpJBIyY"

# Bytes of a file as lowercase hex, no separator.
hex_of() { od -An -tx1 -v "$1" | tr -d ' \n'; }

# minisign_verify_openssl <file> <.minisig> <public key "RW…"> — the minisign
# verification (same as `minisign -V`: key id, Ed25519 signature of the file —
# legacy "Ed" or prehashed "ED" = BLAKE2b-512 — and the global signature over
# signature + trusted comment), with OpenSSL ≥ 3.0 only. Reason on stderr.
minisign_verify_openssl() (
    set -eu
    file="$1"; sig="$2"; pub="$3"
    d="$(mktemp -d)"; trap 'rm -rf "$d"' EXIT
    fail() { echo "$1" >&2; exit 1; }
    printf '%s' "$pub" | base64 -d > "$d/pub" 2>/dev/null || fail "unreadable public key"
    [ "$(wc -c < "$d/pub")" -eq 42 ] && [ "$(head -c 2 "$d/pub")" = "Ed" ] || fail "not a minisign Ed25519 public key"
    sed -n 2p "$sig" | base64 -d > "$d/sig" 2>/dev/null || fail "unreadable signature file"
    [ "$(wc -c < "$d/sig")" -eq 74 ] || fail "malformed signature file"
    alg="$(head -c 2 "$d/sig")"
    # (head | tail, never tail | head: no SIGPIPE under pipefail)
    head -c 10 "$d/pub" | tail -c 8 > "$d/pubid"; head -c 10 "$d/sig" | tail -c 8 > "$d/sigid"
    [ "$(hex_of "$d/pubid")" = "$(hex_of "$d/sigid")" ] || fail "signed with another key (key id $(hex_of "$d/sigid"), expected $(hex_of "$d/pubid"))"
    tail -c 32 "$d/pub" > "$d/pk32"; tail -c 64 "$d/sig" > "$d/s64"
    # Ed25519 SubjectPublicKeyInfo (DER) = fixed 12-byte prefix + the 32-byte key
    { printf '\x30\x2a\x30\x05\x06\x03\x2b\x65\x70\x03\x21\x00'; cat "$d/pk32"; } > "$d/pk.der"
    case "$alg" in
        ED) openssl dgst -blake2b512 -binary "$file" > "$d/msg" 2>/dev/null || fail "openssl has no BLAKE2b-512" ;;
        Ed) cp "$file" "$d/msg" ;;
        *) fail "unknown signature algorithm" ;;
    esac
    ed_ok() { openssl pkeyutl -verify -pubin -keyform DER -inkey "$d/pk.der" -rawin -in "$1" -sigfile "$2" >/dev/null 2>&1; }
    ed_ok "$d/msg" "$d/s64" || fail "invalid signature (file altered, or not signed by this key)"
    tc="$(sed -n 3p "$sig")"
    case "$tc" in "trusted comment: "*) ;; *) fail "malformed signature file (trusted comment)" ;; esac
    sed -n 4p "$sig" | base64 -d > "$d/g64" 2>/dev/null || fail "unreadable global signature"
    [ "$(wc -c < "$d/g64")" -eq 64 ] || fail "malformed global signature"
    { cat "$d/s64"; printf '%s' "${tc#trusted comment: }"; } > "$d/gmsg"
    ed_ok "$d/gmsg" "$d/g64" || fail "invalid global signature (trusted comment altered)"
)

# verify_agent_binary <file> <.minisig> <public key> — minisign if installed,
# else OpenSSL (≥ 3.0). Prints the tool used; reason on stderr on failure.
verify_agent_binary() {
    local reason
    [ -f "$2" ] || { echo "signature file $2 not found" >&2; return 1; }
    if command -v minisign >/dev/null 2>&1; then
        reason="$(minisign -V -q -m "$1" -x "$2" -P "$3" 2>&1 >/dev/null)" && { echo minisign; return 0; }
        echo "minisign: ${reason:-invalid signature}" >&2; return 1
    fi
    if command -v openssl >/dev/null 2>&1; then
        if ! grep -q -- '-rawin' <<<"$(openssl pkeyutl -help 2>&1)"; then
            echo "OpenSSL $(openssl version 2>/dev/null | cut -d' ' -f2) cannot verify Ed25519 files (3.0 or later needed) — install minisign (apt-get install minisign)" >&2
            return 1
        fi
        minisign_verify_openssl "$1" "$2" "$3" && { echo openssl; return 0; }
        return 1
    fi
    echo "neither minisign nor openssl is installed — apt-get install minisign (or openssl)" >&2
    return 1
}

# Architecture of an ELF binary (e_machine, little-endian at offset 18):
# 0x3e = x86-64 → amd64, 0xb7 = AArch64 → arm64. Empty if not an ELF or other.
elf_agent_arch() {
    local magic machine
    magic="$(od -An -tx1 -N4 "$1" 2>/dev/null | tr -d ' \n')"
    [ "$magic" = "7f454c46" ] || return 0
    machine="$(od -An -tx1 -j18 -N2 "$1" 2>/dev/null | tr -d ' \n')"
    case "$machine" in
        3e00) echo amd64 ;;
        b700) echo arm64 ;;
    esac
}

# ===================== Checks =====================

if [ "$EUID" -ne 0 ]; then
    error "This script must be run as root (sudo)."
    exit 1
fi

# ===================== Cleanup functions =====================

# wipe_agent: COMPLETE removal of the agent (clean slate) — service, binary,
# keys, shared secret, server key, config, state/snapshots, SUDOERS, user.
# Argument "keep-logs" → keeps $LOG_DIR (re-enrollment case), otherwise the
# logs are removed too (--uninstall case).
# Reused by do_uninstall AND by --reenroll: a re-enrollment thus starts from
# a clean base (sudoers/user/binary included), not just the identity.
wipe_agent() {
    local keep_logs="${1:-}"

    # 1. systemd service: stop + disable + remove unit + reload
    if systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
        systemctl stop "$SERVICE_NAME" && ok "Service stopped."
    fi
    systemctl disable "$SERVICE_NAME" &>/dev/null || true
    rm -f "/etc/systemd/system/${SERVICE_NAME}.service"
    systemctl daemon-reload
    systemctl reset-failed "$SERVICE_NAME" &>/dev/null || true
    ok "systemd unit removed."

    # 1b. Ensure NO agent process survives. Otherwise `userdel` fails
    # AND — worse — the old agent stays connected with the old identity
    # and conflicts with the new one during re-enrollment (ECDSA check
    # failure / stolen WS session). We terminate cleanly then force.
    if id "$AGENT_USER" &>/dev/null; then
        pkill -TERM -u "$AGENT_USER" 2>/dev/null || true
        for _ in 1 2 3 4 5; do
            pgrep -u "$AGENT_USER" >/dev/null 2>&1 || break
            sleep 1
        done
        pkill -KILL -u "$AGENT_USER" 2>/dev/null || true
    fi

    # 2. Binary
    rm -f "$BIN_PATH"
    ok "Binary removed: $BIN_PATH"

    # 3. Keys, shared secret, server key, config, state/snapshots (+ logs if not kept)
    # $INSTALL_DIR (/opt/nexus) is only the agent's empty home — and the default
    # directory of the Nexus SERVER (install.sh: .env, certs/ with the CA key)
    # on a self-monitored host: remove only the agent's legacy subdirectories,
    # then the directory itself if (and only if) it is empty. Never rm -rf it.
    rm -rf "$KEY_DIR" "$INSTALL_DIR/keys" "$INSTALL_DIR/modules" /var/lib/nexus
    rmdir "$INSTALL_DIR" 2>/dev/null || true
    rm -rf "$CONFIG_DIR"
    rm -rf "$AGENT_SCRIPT_DIR"        # /var/lib/nexus-agent (snapshots/inbox/scripts/tempfiles)
    if [ "$keep_logs" = "keep-logs" ]; then
        ok "Keys, config, state and snapshots removed (logs kept)."
    else
        rm -rf "$LOG_DIR"
        ok "Keys, config, state, snapshots and logs removed."
    fi

    # 4. Sudoers (clean slate — rewritten afterward by the install)
    rm -f /etc/sudoers.d/nexus-agent
    ok "Sudoers removed."

    # 5. System user + removal from the group
    if id "$AGENT_USER" &>/dev/null; then
        gpasswd -d "$AGENT_USER" systemd-journal &>/dev/null || true
        userdel "$AGENT_USER" &>/dev/null && ok "User '$AGENT_USER' removed." || \
            warn "Could not remove user '$AGENT_USER' (process still running?)."
    fi
}

# do_uninstall: complete removal (--purge), logs included.
do_uninstall() {
    echo ""
    echo -e "${BLUE}=== Nexus Agent - Full uninstall ===${NC}"
    echo ""
    wipe_agent
    echo ""
    echo -e "${GREEN}=== Uninstall complete ===${NC}"
    echo "The /etc/sudoers.bak.* backups are left untouched (remove manually if needed)."
    echo ""
}

# ===================== Parameters =====================

SERVER_URL=""
MACHINE_ID=""
ENROLLMENT_TOKEN=""
SERVER_PUBLIC_KEY=""
RELEASE_PUBKEY=""
SCRIPT_SIGNING_PUBKEY=""
ALLOW_REMOTE_SCRIPT="false"   # opt-in: emits the bash nexus-script sudoers line
INSECURE="false"             # dev opt-in: allows a non-wss:// server-url (NEXUS_ALLOW_INSECURE)
AGENT_BINARY=""
BINARY_SIGNATURE=""          # INSTALL-4b: default <binary>.minisig
VERIFY_PUBKEY="$NEXUS_PROJECT_RELEASE_PUBKEY"
VERIFY_PUBKEY_SOURCE="project key"
ALLOW_UNSIGNED_BINARY="false"
CA_FILE_SRC=""               # INSTALL-4d: CA pinned for wss:// + upgrade download
HEARTBEAT_INTERVAL=30
METRICS_INTERVAL=60
MODE="install"          # install | uninstall | reenroll

while [[ $# -gt 0 ]]; do
    case $1 in
        --server-url)       SERVER_URL="$2";        shift 2 ;;
        --machine-id)       MACHINE_ID="$2";        shift 2 ;;
        --enrollment-token) ENROLLMENT_TOKEN="$2";  shift 2 ;;
        --server-public-key) SERVER_PUBLIC_KEY="$2"; shift 2 ;;
        --server-public-key-file)
            if [ ! -f "$2" ]; then
                error "Public key file not found: $2"
                exit 1
            fi
            SERVER_PUBLIC_KEY="$(cat "$2")"
            shift 2 ;;
        --release-pubkey-file)
            # INSTALL-4b: optional, and must hold exactly the key the binary
            # is verified against (project key, or --pubkey-file) — that key
            # is what release.pub gets either way.
            if [ ! -f "$2" ]; then
                error "Release public key file not found: $2"
                exit 1
            fi
            RELEASE_PUBKEY="$(cat "$2")"
            shift 2 ;;
        --script-signing-pubkey-file)
            # minisign accept-list DEDICATED to script signing (distinct from
            # the server key and the release key). Private offline on the
            # operator side; only the public half is placed here.
            if [ ! -f "$2" ]; then
                error "Script signing public key file not found: $2"
                exit 1
            fi
            SCRIPT_SIGNING_PUBKEY="$(cat "$2")"
            shift 2 ;;
        --allow-remote-script)
            # EXPLICIT opt-in: without this flag, the sudoers line allowing
            # `sudo /bin/bash nexus-script-*.sh` is NOT written → the root-RCE
            # capability does not exist on the system (not just a refused flag).
            ALLOW_REMOTE_SCRIPT="true"; shift ;;
        --insecure)
            # DEV opt-in only: allows a non-wss:// --server-url and sets
            # NEXUS_ALLOW_INSECURE=1 (the agent then logs a WARNING on every boot).
            INSECURE="true"; shift ;;
        --binary)           AGENT_BINARY="$2";      shift 2 ;;
        --binary-signature) BINARY_SIGNATURE="$2";  shift 2 ;;
        --pubkey-file)
            # INSTALL-4b: operator-signed builds — the minisign public key the
            # binary must be signed with, instead of the project key.
            if [ ! -f "$2" ]; then
                error "Public key file not found: $2"
                exit 1
            fi
            VERIFY_PUBKEY="$(grep -m1 -E '^RW[A-Za-z0-9+/]{54}$' "$2" || true)"
            if [ -z "$VERIFY_PUBKEY" ]; then
                error "$2 holds no minisign public key (a line RW…)."
                exit 1
            fi
            VERIFY_PUBKEY_SOURCE="key of $2"
            shift 2 ;;
        --ca-file)
            # INSTALL-4d: the server uses the self-signed CA of its frontend → the
            # agent trusts THIS CA only (pinned, replaces the system roots).
            if [ ! -f "$2" ]; then
                error "CA file not found: $2"
                exit 1
            fi
            CA_FILE_SRC="$2"
            shift 2 ;;
        --allow-unsigned-binary)
            # A binary you built yourself (go build): installed WITHOUT signature
            # check. Never in the commands generated by the Nexus UI.
            ALLOW_UNSIGNED_BINARY="true"; shift ;;
        --heartbeat)        HEARTBEAT_INTERVAL="$2"; shift 2 ;;
        --metrics)          METRICS_INTERVAL="$2";  shift 2 ;;
        --uninstall|--purge) MODE="uninstall";      shift ;;
        # --reenroll: CLEAN SLATE (removes binary, keys, secret, config,
        # state, sudoers, user; keeps the logs) THEN a clean reinstall.
        --reenroll)         MODE="reenroll";        shift ;;
        -h|--help)
            echo "Usage:"
            echo "  install-agent.sh --server-url URL --machine-id ID --enrollment-token TOKEN [--server-public-key-file F] [--release-pubkey-file F]"
            echo "       --release-pubkey-file F : optional; must hold exactly the key the binary is verified against (refused otherwise). /etc/nexus/release.pub (signed auto-upgrade) gets THAT key: the project key, or --pubkey-file"
            echo "       --script-signing-pubkey-file F : minisign script signing public key(s) → /etc/nexus/script-signing.pub"
            echo "       --allow-remote-script : emit the sudoers line allowing script.execute (OFF by default; root-RCE capability absent otherwise)"
            echo "       --binary F [--binary-signature S] : agent binary + its minisign signature (default F.minisig), verified BEFORE any change"
            echo "       --pubkey-file F : verify the binary against this minisign public key instead of the project key, and pin it in /etc/nexus/release.pub (operator-signed builds)"
            echo "       --ca-file F : PEM CA the agent pins for wss:// and upgrades (server with a self-signed certificate) → /etc/nexus/ca.crt"
            echo "       --allow-unsigned-binary : install a binary WITHOUT signature check (your own go build) — never in the generated commands"
            echo "       --insecure : allow a non-wss:// --server-url (NEXUS_ALLOW_INSECURE=1; WARNING on every boot) — LOCAL DEV only"
            echo "  install-agent.sh --server-url URL --machine-id ID                                              # REFRESH sudoers+service (agent already enrolled)"
            echo "  install-agent.sh --reenroll  --server-url URL --machine-id ID --enrollment-token TOKEN [...]   # CLEAN WIPE (sudoers/user/binary, logs kept) + reinstall"
            echo "  install-agent.sh --uninstall                                                                   # full removal"
            echo ""
            echo "  NB: the 'self-upgrade' update (from the UI) replaces ONLY the binary."
            echo "      sudoers and systemd service are (re)written only by this script —"
            echo "      re-run it if the sudoers has drifted (e.g. a new whitelisted command)."
            exit 0 ;;
        *) error "Unknown option: $1"; exit 1 ;;
    esac
done

# Uninstall mode: enrollment params not needed
if [ "$MODE" = "uninstall" ]; then
    do_uninstall
    exit 0
fi

# INSTALL-4c — refuse an unsupported OS BEFORE touching the system.
OS_REASON="$(unsupported_os_reason)"
if [ -n "$OS_REASON" ]; then
    error "Unsupported system: $OS_REASON. The Nexus agent supports Debian and Ubuntu (and derivatives) with systemd — nothing was installed."
    exit 1
fi

# RELEASE-R2 — refuse an unsupported host, and a binary built for another
# architecture, BEFORE touching the system (user, sudoers, service).
UNAME_M="$(uname -m)"
if ! AGENT_ARCH="$(detect_agent_arch)"; then
    error "Unsupported architecture: $UNAME_M. The Nexus agent is built for x86_64 (amd64) and aarch64 (arm64) only — nothing was installed."
    exit 1
fi
# The binary that step 3 would install: --binary, else ./nexus-agent, else the
# repository's agent/nexus-agent. None = refresh of an enrolled agent (binary
# kept) — checked further down.
SRC_BINARY="$AGENT_BINARY"
if [ -n "$SRC_BINARY" ] && [ ! -f "$SRC_BINARY" ]; then
    error "Binary not found: $SRC_BINARY — nothing was installed."
    exit 1
fi
if [ -z "$SRC_BINARY" ] && [ -f "./nexus-agent" ]; then SRC_BINARY="./nexus-agent"; fi
if [ -z "$SRC_BINARY" ] && [ -f "$(dirname "$0")/../agent/nexus-agent" ]; then SRC_BINARY="$(dirname "$0")/../agent/nexus-agent"; fi
STAGE_DIR=""
STAGED_BINARY=""
trap 'rm -rf "$STAGE_DIR"' EXIT
if [ -n "$SRC_BINARY" ]; then
    # INSTALL-4b — checks run on a root-owned COPY, which is what gets installed:
    # the file in /tmp cannot be swapped between the check and the install.
    STAGE_DIR="$(mktemp -d -t nexus-agent-install.XXXXXX)"
    STAGED_BINARY="$STAGE_DIR/nexus-agent"
    cp "$SRC_BINARY" "$STAGED_BINARY"
    BINARY_ARCH="$(elf_agent_arch "$STAGED_BINARY")"
    if [ "$BINARY_ARCH" != "$AGENT_ARCH" ]; then
        error "$SRC_BINARY is ${BINARY_ARCH:-not a supported Linux binary} but this host is $UNAME_M ($AGENT_ARCH) — download the $AGENT_ARCH binary. Nothing was installed."
        exit 1
    fi
    if [ "$ALLOW_UNSIGNED_BINARY" = "true" ]; then
        warn "--allow-unsigned-binary: $SRC_BINARY is installed WITHOUT signature check. Only for a binary you built yourself."
    else
        SIG_FILE="${BINARY_SIGNATURE:-$SRC_BINARY.minisig}"
        if ! VERIFIED_WITH="$(verify_agent_binary "$STAGED_BINARY" "$SIG_FILE" "$VERIFY_PUBKEY" 2>"$STAGE_DIR/reason")"; then
            error "Agent binary REFUSED: $(tr '\n' ' ' < "$STAGE_DIR/reason" | sed 's/ *$//') — checked against the $VERIFY_PUBKEY_SOURCE ($VERIFY_PUBKEY)."
            error "Nothing was installed. Get the binary and its .minisig from the same release, or --pubkey-file for an operator-signed build."
            exit 1
        fi
        ok "Agent binary signature verified ($VERIFIED_WITH, $VERIFY_PUBKEY_SOURCE)."
    fi
fi
info "Architecture: $UNAME_M ($AGENT_ARCH)"

# INSTALL-4b — /etc/nexus/release.pub (the key every later auto-upgrade is
# verified against) is the key that verified this binary: the project key written
# in this script, or --pubkey-file. A --release-pubkey-file comes with the
# command, i.e. from the server: accepted only if it holds exactly that key, so a
# compromised server cannot plant its own upgrade key. Refused BEFORE any change.
# (Key rotation will be a separate mechanism.)
if [ -n "$RELEASE_PUBKEY" ]; then
    RELEASE_KEYS="$(grep -E '^RW[A-Za-z0-9+/]{54}$' <<<"$RELEASE_PUBKEY" || true)"
    if [ "$RELEASE_KEYS" != "$VERIFY_PUBKEY" ]; then
        error "--release-pubkey-file must hold exactly the key the binary is verified against — the $VERIFY_PUBKEY_SOURCE ($VERIFY_PUBKEY) — got: $(tr '\n' ' ' <<<"${RELEASE_KEYS:-no minisign key}" | sed 's/ *$//')."
        error "Nothing was installed. For an operator-signed build, pass the same file to --pubkey-file."
        exit 1
    fi
fi

# INSTALL-4d — --ca-file: PEM certificate(s) only (never a key), checked BEFORE
# any change: the agent refuses to start on an unusable CA file.
if [ -n "$CA_FILE_SRC" ]; then
    CA_PEM="$(cat "$CA_FILE_SRC")"
    if ! grep -q -- '-----BEGIN CERTIFICATE-----' <<<"$CA_PEM" || grep -q -- 'PRIVATE KEY' <<<"$CA_PEM" \
        || { command -v openssl >/dev/null 2>&1 && ! openssl x509 -noout -in "$CA_FILE_SRC" >/dev/null 2>&1; }; then
        error "--ca-file $CA_FILE_SRC is not a PEM certificate — nothing was installed."
        exit 1
    fi
fi

# Interactive mode if the params are missing
if [ -z "$SERVER_URL" ]; then
    echo ""
    echo -e "${BLUE}=== Nexus Agent - Installation ===${NC}"
    echo ""
    read -p "Nexus server URL (e.g. ws://nexus:26031/ws/agent): " SERVER_URL
fi

if [ -z "$MACHINE_ID" ]; then
    read -p "Machine ID: " MACHINE_ID
fi

# The token is required ONLY if the agent does not already have an ENROLLED local identity.
# v2 marker = "enrolled" file (cf. agent keystore.go MarkEnrolled/IsEnrolled: it is
# what makes enrollment be skipped at boot); we also test agent.key for robustness
# (residual identity even if the marker is missing). ⚠ DO NOT test shared.secret: it is
# a v1 vestige, NO LONGER written in v2 (the channel key is derived by the ECDHE handshake, never
# persisted) → using it made this detection ALWAYS false. For a simple
# sudoers/binary refresh on an already-enrolled machine, the agent reuses its
# existing keys and does not re-enroll.
HAS_LOCAL_IDENTITY=false
if { [ -f "$KEY_DIR/enrolled" ] || [ -f "$KEY_DIR/agent.key" ]; } && [ "$MODE" != "reenroll" ]; then
    HAS_LOCAL_IDENTITY=true
fi

# Anti-deadlock safeguard (explicit refusal, never an auto-purge): an --enrollment-token
# supplied while a local identity ALREADY exists is a trap. The agent skips enrollment
# as long as the "enrolled" marker is present → it IGNORES the token and keeps its old
# identity; if that identity was invalidated server-side (machine deleted/recreated/re-enrolled),
# the boot loops on "Session handshake failed: unexpected handshake response type: error".
# We refuse rather than boot into a wall. Identity purge is DESTRUCTIVE: it is
# never automatic, it requires the deliberate --reenroll gesture (which the UI
# "Re-enroll" button already adds). We do NOT compare the machine-id: "token + identity"
# is enough, and a refusal is non-destructive (no exploitable purge primitive).
if [ "$HAS_LOCAL_IDENTITY" = true ] && [ -n "$ENROLLMENT_TOKEN" ]; then
    error "A Nexus identity is already present on this host (marker: $KEY_DIR/enrolled) AND an --enrollment-token was supplied."
    error "The agent would IGNORE this token and keep its existing identity. If that identity was revoked server-side (machine deleted/recreated/re-enrolled), the agent loops on 'Session handshake failed: unexpected handshake response type: error'."
    error "Choose one:"
    error "  - Re-enroll cleanly (WIPE the local identity, then enroll with this token):"
    error "      re-run ONLY this install step with --reenroll appended -- do NOT re-run the download steps (1 and 2)."
    error "      The binary and install script are already downloaded; the download and install-script tokens are single-use and already spent, while the enrollment token is still valid."
    error "      (The UI 'Re-enroll' button adds --reenroll automatically.)"
    error "  - Only refresh sudoers/binary (KEEP the current identity):"
    error "      re-run WITHOUT --enrollment-token."
    error "Refusal is deliberate: wiping the identity is destructive and is never done automatically."
    exit 1
fi

# No binary to install is only valid for the refresh of an enrolled agent whose
# binary is in place — otherwise refuse NOW, before any change on the host.
if [ -z "$STAGED_BINARY" ] && { [ "$HAS_LOCAL_IDENTITY" = false ] || [ ! -f "$BIN_PATH" ]; }; then
    error "nexus-agent binary not found. Use --binary <path> (with its .minisig) — nothing was installed."
    exit 1
fi

if [ -z "$ENROLLMENT_TOKEN" ] && [ "$HAS_LOCAL_IDENTITY" = false ]; then
    read -p "Enrollment token: " ENROLLMENT_TOKEN
fi

if [ -z "$SERVER_URL" ] || [ -z "$MACHINE_ID" ]; then
    error "server-url and machine-id are required."
    exit 1
fi

# NEXUS-ENROLLMENT-001 — wss:// guard at install time (mirror of the agent
# guard), to fail here rather than silently at runtime. A cleartext --server-url
# (ws://, http://) is only accepted with --insecure (local dev).
case "$SERVER_URL" in
    wss://*) ;;
    *)
        if [ "$INSECURE" != "true" ]; then
            error "--server-url must use wss:// (TLS mandatory for bootstrap): '$SERVER_URL'."
            error "The token and the agent public key would travel in clear text. Use wss://, or --insecure for local dev only."
            exit 1
        fi
        warn "UNENCRYPTED transport accepted (--insecure): '$SERVER_URL'. NEXUS_ALLOW_INSECURE=1 will be set; the agent logs a WARNING on every boot. Local dev only."
        ;;
esac

if [ -z "$ENROLLMENT_TOKEN" ] && [ "$HAS_LOCAL_IDENTITY" = false ]; then
    error "enrollment-token required (no local identity in $KEY_DIR). Use --reenroll to start from scratch."
    exit 1
fi

if [ "$HAS_LOCAL_IDENTITY" = true ] && [ -z "$ENROLLMENT_TOKEN" ]; then
    info "Local identity detected: refreshing (sudoers/binary) without re-enrollment."
    ENROLLMENT_TOKEN="__refresh__"   # placeholder, unused (the agent skips enrollment)
fi

# STRICT PINNING: the server public key is mandatory for a (re-)enrollment.
# On refresh (local identity present), the existing key in $CONFIG_DIR is kept.
if [ "$HAS_LOCAL_IDENTITY" = false ] && [ -z "${SERVER_PUBLIC_KEY:-}" ]; then
    error "--server-public-key-file required: the server key is mandatory (isolation pinning)."
    error "Use the install command generated by the Nexus UI (it includes the key)."
    exit 1
fi

echo ""
info "Configuration:"
echo "  Server URL    : $SERVER_URL"
echo "  Machine ID    : $MACHINE_ID"
echo "  Token         : ${ENROLLMENT_TOKEN:0:20}..."
echo ""

# ===================== 0. Stop the agent if it is already running (re-install) =====================

if systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
    info "Agent currently running, stopping before reinstall..."
    systemctl stop "$SERVICE_NAME"
    ok "Agent stopped."
fi

# Re-enrollment: CLEAN SLATE before reinstalling (sudoers/user/binary included,
# logs kept). Avoids both the shared.secret deadlock AND the stale
# sudoers (since everything is rewritten afterward by the install).
if [ "$MODE" = "reenroll" ]; then
    info "Re-enrollment: full agent purge (clean wipe, logs kept)…"
    wipe_agent keep-logs
fi

# ===================== 1. Create the system user =====================

info "Creating system user '$AGENT_USER'..."

if id "$AGENT_USER" &>/dev/null; then
    ok "User '$AGENT_USER' already exists."
else
    useradd \
        --system \
        --no-create-home \
        --home-dir "$INSTALL_DIR" \
        --shell /usr/sbin/nologin \
        --comment "Nexus Agent" \
        "$AGENT_USER"
    ok "User '$AGENT_USER' created."
fi

# Add to the systemd-journal group to read logs via journalctl
# (avoids having to whitelist journalctl in sudoers)
if getent group systemd-journal > /dev/null; then
    usermod -a -G systemd-journal "$AGENT_USER"
    ok "Added to the systemd-journal group for log reading."
fi

# ===================== 2. Configure sudoers (privileged commands) =====================

info "Configuring sudo privileges for '$AGENT_USER'..."

SUDOERS_FILE="/etc/sudoers.d/nexus-agent"

# Note: we NEVER modify /etc/sudoers (only the /etc/sudoers.d/nexus-agent
# drop-in), so no backup of /etc/sudoers — this avoided
# the accumulation of /etc/sudoers.bak.* on every reinstall.

# Create the dedicated directory for agent scripts (not world-writable /tmp)
mkdir -p "$AGENT_SCRIPT_DIR"
chown "$AGENT_USER":"$AGENT_GROUP" "$AGENT_SCRIPT_DIR"
chmod 0700 "$AGENT_SCRIPT_DIR"

# Inbox for uploads via fs.upload (file browser). Owner agent, 0750:
# the end user will use SSH + sudo to move files elsewhere. The
# files are written 0640 and auto-removed after 7 days by the agent.
mkdir -p "$AGENT_SCRIPT_DIR/inbox"
chown "$AGENT_USER":"$AGENT_GROUP" "$AGENT_SCRIPT_DIR/inbox"
chmod 0750 "$AGENT_SCRIPT_DIR/inbox"

# Create the sudoers file in a secure temp
SUDOERS_TEMP=$(mktemp -t nexus-agent-sudoers.XXXXXX)
trap 'rm -f "$SUDOERS_TEMP"; rm -rf "$STAGE_DIR"' EXIT

cat > "$SUDOERS_TEMP" << 'SUDOERS'
# Nexus Agent - Sudoers
# Commands allowed for the Nexus agent (without a password)
# Generated by install-agent.sh — DO NOT EDIT MANUALLY

# === NEXUS-AGENT-009: environment posture pinned for this drop-in ===
# The agent's confinement must NOT depend on an invariant held in
# /etc/sudoers (which an operator may legitimately customize). So we scope
# env_reset + secure_path to nexus-agent here. No dangerous env_keep
# (LD_PRELOAD/BASH_ENV/ENV) is ever added — an injected .so or a BASH_ENV
# sourced as root via `sudo /bin/bash nexus-script-*.sh` would stay blocked even if
# the global /etc/sudoers were weakened.
Defaults:nexus-agent env_reset
Defaults:nexus-agent secure_path="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

# === Package management (APT) ===
# === Self-introspection (read sudoers to detect drift) ===
nexus-agent ALL=(root) NOPASSWD: /bin/cat /etc/sudoers.d/nexus-agent

# === APT ===
# NEXUS-AGENT-010 — package install/remove go through the compiled privhelper
# (`nexus-agent privhelper pkg <install|remove> <name>`, allowed by the wrapper
# line above), NOT a raw `apt-get install *` sudoers wildcard. Rationale:
#   - the option-injection vectors (`-o APT::…::Pre-Invoke=`, `-c <config>`,
#     `changelog`) are what turn apt-get into an arbitrary-command primitive; the
#     privhelper only ever passes a validated package name after a fixed verb, so
#     none of them can appear. The Go actions validate the names too (belt +
#     braces).
#   - the old `NOEXEC:` backstop on these lines was BOTH wrong and broken: it
#     tried to net the wildcard but NOEXEC also blocks apt's own download methods
#     (/usr/lib/apt/methods/http) and dpkg → "Failed to exec method http", i.e.
#     no real install ever worked.
# update/upgrade stay as direct sudo calls with EXACT arguments (no wildcard →
# no `-o` injection surface).
nexus-agent ALL=(root) NOPASSWD: /usr/bin/apt-get update
nexus-agent ALL=(root) NOPASSWD: /usr/bin/apt-get upgrade -y -q
nexus-agent ALL=(root) NOPASSWD: /usr/bin/unattended-upgrades --minimal_upgrade_steps

# === Processes (explicit signals only) ===
# Signal delivery goes through the compiled privhelper (`privhelper kill <SIG>
# <pid>`, covered by the wrapper line below): validated signal + strictly-positive
# pid. Avoids the numeric character class that sudo-rs (Ubuntu 25.10+/26.04) rejects.

# === Compiled privhelper (NEXUS-AGENT-003/008: root wrapper of the agent binary) ===
# The agent binary, invoked as `privhelper <op>`, runs as root privileged
# operations STRICTLY validated in Go (user creation with `--`, writes with
# realpath + literal dest) — replaces the old exploitable `useradd *` /
# `install … */…*` lines. No shell/interpreter invocable (binary
# compiled root:root 0755). The `*` here applies to the args, validated by the binary.
nexus-agent ALL=(root) NOPASSWD: /usr/local/bin/nexus-agent privhelper *

# === Script execution: rule deliberately ABSENT from this static heredoc ===
# The script execution rule is only emitted as opt-in (--allow-remote-script),
# appended outside this block just before `visudo`. When off, the corresponding
# root-RCE capability exists nowhere in this file.

# === Reboot ===
nexus-agent ALL=(root) NOPASSWD: /usr/bin/systemctl reboot

# === systemd services (start/stop/restart/reload/enable/disable) ===
# NEXUS-AGENT-006 — no more raw `systemctl <verb> *` in sudoers (the
# `systemctl stop ssh*` blocklist was bypassed by inserting an option:
# `systemctl stop --no-ask-password ssh` matched `stop *` but not the negation).
# All service control goes through the compiled privhelper (already allowed
# above: `nexus-agent privhelper *`), which canonicalizes verb+unit and refuses in
# code the injected options and the protected units (ssh/sshd/nexus-agent). The
# protection therefore no longer depends on an option-sensitive sudoers pattern.

# === Hardening remediations (Phase 2 — writing configs) ===
# All config-file writes go through `privhelper install-file <src> <dest>` (covered by
# the `privhelper *` line above): the src is validated under the staging dir and the
# dest is checked against a FIXED allowlist in compiled code. This removes the
# `sec-*.tmp` wildcard install lines — a glob in a non-final argument, which sudo-rs
# (Ubuntu 25.10+/26.04) rejects. Only the fixed-path, non-glob helpers stay here:
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/sysctl -p /etc/sysctl.d/99-nexus-coredump.conf
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/sysctl -e -p /etc/sysctl.d/99-nexus-network.conf

# === Log shipping (logs.configure_shipping / logs.disable_shipping): Fluent Bit ===
# Config / systemd drop-in / GPG keyring / apt source files also go through
# `privhelper install-file`. The fixed-path service + cleanup helpers stay:
nexus-agent ALL=(root) NOPASSWD: /usr/bin/systemctl daemon-reload
nexus-agent ALL=(root) NOPASSWD: /bin/rm -f /etc/systemd/system/fluent-bit.service.d/10-nexus.conf
nexus-agent ALL=(root) NOPASSWD: /bin/rm -f /etc/fluent-bit/nexus.yaml

# === Firewall assistant: listening sockets (read-only) ===
# ss -p (process names) requires root. Paths depend on packaging (sbin/bin).
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/ss -Htlnp
nexus-agent ALL=(root) NOPASSWD: /usr/bin/ss -Htlnp

# === SSH hardening (drop-in + watchdog-revert) ===
# Nexus drop-in only (99-nexus-hardening.conf); sshd -t validates BEFORE reload.
# The reload is done via SIGHUP (kill, already whitelisted) — `systemctl reload ssh`
# stays BLOCKED to avoid lock-out. /bin/cat reads the drop-in for the snapshot.
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/sshd -t
nexus-agent ALL=(root) NOPASSWD: /bin/cat /etc/ssh/sshd_config.d/99-nexus-hardening.conf
# NEXUS-AGENT-008: writing the sshd drop-in goes through `privhelper install-sshd`
# (realpath-validated source under /var/lib/nexus-agent/, FIXED dest) — the
# `install … /var/lib/nexus-agent/* …` line with a wildcard source is removed.
nexus-agent ALL=(root) NOPASSWD: /bin/rm -f /etc/ssh/sshd_config.d/99-nexus-hardening.conf

# === Firewall ufw + iptables (for watchdog snapshot/restore) ===
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/ufw status *
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/ufw status
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/ufw allow *
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/ufw deny *
# `ufw --force delete N` goes through `privhelper ufw-delete <N>` (validated
# positive integer) — the numeric character class is rejected by sudo-rs.
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/ufw --force enable
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/ufw disable
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/iptables-save
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/iptables-restore

# === Self-upgrade (replacing the agent binary) ===
nexus-agent ALL=(root) NOPASSWD: /usr/bin/install -m 755 /var/lib/nexus-agent/nexus-agent.new /usr/local/bin/nexus-agent
# SELF-UPGRADE-005 (watchdog-revert): snapshot the current binary to .prev before
# overwriting, and restore .prev → binary if the upgrade does not confirm. FIXED
# paths on both sides.
nexus-agent ALL=(root) NOPASSWD: /usr/bin/install -m 755 /usr/local/bin/nexus-agent /var/lib/nexus-agent/nexus-agent.prev
nexus-agent ALL=(root) NOPASSWD: /usr/bin/install -m 755 /var/lib/nexus-agent/nexus-agent.prev /usr/local/bin/nexus-agent

# === LVM report (storage overview) ===
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/pvs --reportformat json --units b --nosuffix -o *
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/vgs --reportformat json --units b --nosuffix -o *
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/lvs --reportformat json --units b --nosuffix -o *

# === SSL cert scanning (NEXUS-AGENT-011) ===
# Discovery and reading go through the compiled privhelper (covered by the
# `privhelper *` line above): `cert-scan` runs a FROZEN `find` (fixed roots +
# fixed predicate, no user input), `read-cert <path>` cats a path validated to be
# under a cert dir and end in .pem/.crt — private keys (.key, /etc/ssl/private)
# are never readable. The old raw `find … -name *.pem` and `cat …/*/…pem` lines
# put a glob in a non-final argument, which sudo-rs rejects.

# === Security audit (Lynis — read-only) ===
# audit system --quick --no-colors: non-interactive audit, streamed output (no
# system modification). --quick avoids the end pause. Both paths depend on the
# packaging (Debian/Ubuntu = /usr/sbin, EPEL = /usr/bin).
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/lynis audit system --quick --no-colors
nexus-agent ALL=(root) NOPASSWD: /usr/bin/lynis audit system --quick --no-colors
nexus-agent ALL=(root) NOPASSWD: /bin/cat /var/log/lynis-report.dat

# === Package pinning (apt-mark) ===
nexus-agent ALL=(root) NOPASSWD: /usr/bin/apt-mark showhold
nexus-agent ALL=(root) NOPASSWD: /usr/bin/apt-mark hold *
nexus-agent ALL=(root) NOPASSWD: /usr/bin/apt-mark unhold *

# === Netplan (watchdog-revert) ===
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/netplan apply
# NEXUS-AGENT-008: writing netplan goes through `privhelper install-netplan`.
# NEXUS-AGENT-011: reading/removing a netplan file goes through `privhelper
# netplan-cat` / `netplan-rm <file.yaml>` (validated filename) — the raw
# `cat|rm /etc/netplan/*.yaml` globs are rejected by sudo-rs and removed.

# === Linux users + SSH keys ===
# NEXUS-AGENT-003: user creation goes through `privhelper useradd`
# (validated login + `--` → no `-o -u 0`) — the `useradd *` lines are removed.
# NEXUS-AGENT-008: .ssh + authorized_keys WRITE goes through `privhelper install-authkeys`.
# NEXUS-AGENT-011: reading authorized_keys goes through `privhelper read-authkeys
# <login>` and sudo-group membership through `privhelper sudo-group <add|del>
# <login>` — the `cat /home/*/…` glob and the non-final-`*` `gpasswd -a * sudo`
# are both rejected by sudo-rs and removed. userdel keeps a trailing `*` (allowed).
nexus-agent ALL=(root) NOPASSWD: /usr/sbin/userdel -r *
SUDOERS

# === Opt-in script.execute: root-RCE capability emitted ONLY if requested ===
# Appended outside the static heredoc. Without --allow-remote-script, the word
# "nexus-script" appears NOWHERE in the sudoers → `sudo /bin/bash
# nexus-script-*.sh` is refused by sudo itself (command out of the whitelist).
# This is a capability REMOVED from the system, not a bypassable application flag.
if [ "$ALLOW_REMOTE_SCRIPT" = "true" ]; then
    printf '\n# === Nexus scripts (opt-in --allow-remote-script; signed scripts, verified agent-side) ===\nnexus-agent ALL=(root) NOPASSWD: /bin/bash %s/nexus-script-*.sh\n' \
        "$AGENT_SCRIPT_DIR" >> "$SUDOERS_TEMP"
    warn "Remote script execution ENABLED (--allow-remote-script): root-RCE capability emitted in the sudoers."
fi

# NEXUS-AGENT-011 — sudo implementation detection (informational). The generated
# sudoers is written to be valid under BOTH sudo-rs (Ubuntu 25.10+/26.04 default,
# Rust) and classic sudo: only fixed commands + a TRAILING `*`, no character
# classes, no mid-argument globs. There is thus a single universal file and no
# per-implementation branching — the choice is automatic. `visudo -cf` validates
# with whichever implementation is active (its own parser), so an accidental
# incompatibility is caught here rather than silently dropped at runtime.
SUDO_IMPL="classic (sudo.ws)"
if sudo --version 2>/dev/null | head -1 | grep -qi 'sudo-rs'; then
    SUDO_IMPL="sudo-rs (Rust)"
fi
info "Active sudo implementation: $SUDO_IMPL"
if [ "$ALLOW_REMOTE_SCRIPT" = "true" ] && [ "$SUDO_IMPL" = "sudo-rs (Rust)" ]; then
    warn "--allow-remote-script emits a 'nexus-script-*.sh' glob rule, which sudo-rs does not support (glob in a non-final argument)."
    warn "visudo will reject the file below. Either drop --allow-remote-script, or switch this host to classic sudo: update-alternatives --set sudo /usr/bin/sudo.ws"
fi

# Validate the syntax BEFORE applying (with the active implementation's visudo)
if visudo -cf "$SUDOERS_TEMP"; then
    install -m 0440 -o root -g root "$SUDOERS_TEMP" "$SUDOERS_FILE"
    ok "Sudoers configured: $SUDOERS_FILE (validated for $SUDO_IMPL)"
else
    error "Invalid sudoers syntax under $SUDO_IMPL! No changes applied."
    error "The existing $SUDOERS_FILE file (if any) was left untouched."
    exit 1
fi

info "Creating directories..."

mkdir -p "$INSTALL_DIR"
mkdir -p "$CONFIG_DIR"
mkdir -p "$KEY_DIR"
mkdir -p "$LOG_DIR"

chown root:root "$INSTALL_DIR"
chown root:root "$CONFIG_DIR"
chown "$AGENT_USER":"$AGENT_GROUP" "$KEY_DIR"
chown "$AGENT_USER":"$AGENT_GROUP" "$LOG_DIR"

chmod 755 "$INSTALL_DIR"
chmod 755 "$CONFIG_DIR"
chmod 700 "$KEY_DIR"
chmod 755 "$LOG_DIR"

ok "Directories created."

# ===================== 3. Install the binary =====================

info "Installing the binary..."

# Refresh of an already-enrolled agent, with no binary supplied: we KEEP the
# binary in place. This is intentional — this mode serves to refresh sudoers/service
# (which self-upgrade cannot update) without overwriting/downgrading the binary that
# self-upgrade may have installed.
if [ "$HAS_LOCAL_IDENTITY" = true ] && [ -z "$STAGED_BINARY" ] && [ -f "$BIN_PATH" ]; then
    chown root:root "$BIN_PATH"
    chmod 755 "$BIN_PATH"
    ok "Refresh: existing binary kept ($BIN_PATH, $(du -h "$BIN_PATH" | cut -f1)) — managed by self-upgrade."
else
    # INSTALL-4b: always the verified copy (staged before any host change).
    if [ -n "$STAGED_BINARY" ]; then
        cp "$STAGED_BINARY" "$BIN_PATH"
    else
        error "nexus-agent binary not found. Use --binary <path>"
        exit 1
    fi

    chown root:root "$BIN_PATH"
    chmod 755 "$BIN_PATH"

    ok "Binary installed: $BIN_PATH ($(du -h "$BIN_PATH" | cut -f1))"
fi

# ===================== 4. Configuration file =====================

info "Creating the configuration..."

HOSTNAME_DETECTED=$(hostname -f 2>/dev/null || hostname)
IPS_DETECTED=$(ip -4 addr show | grep 'inet ' | grep -v '127.0.0.1' | grep -v 'docker' | grep -v 'br-' | grep -v 'veth' | awk '{print $2}' | cut -d/ -f1 | tr '\n' ',' | sed 's/,$//')

# Write the public key into a dedicated file (systemd EnvironmentFile does not
# support multi-line PEM values)
SERVER_PUBKEY_FILE="$CONFIG_DIR/server-public-key.pem"
if [ -n "${SERVER_PUBLIC_KEY:-}" ]; then
    printf '%s\n' "$SERVER_PUBLIC_KEY" > "$SERVER_PUBKEY_FILE"
    chown root:"$AGENT_GROUP" "$SERVER_PUBKEY_FILE"
    chmod 640 "$SERVER_PUBKEY_FILE"
fi

# Accept-list of release public keys (auto-upgrade verification,
# channel-independent). root:root 0644: only root writes, the agent (non-root)
# reads it. Absent ⇒ the agent refuses the auto-upgrade (fail-closed), but runs
# normally for everything else.
#
# INSTALL-4b: the key written is the one that verified the binary (project key
# in this script, or --pubkey-file) — never a key supplied by the server (a
# different --release-pubkey-file was refused before any change). Written at
# install AND at reenroll (which purges $CONFIG_DIR).
# "Do not overwrite an existing pin" RULE: if a release.pub is ALREADY present
# (e.g. placed out-of-band by a high-assurance operator), we do NOT overwrite it.
# To change it: remove it then reinstall, or --reenroll (clean slate of $CONFIG_DIR).
RELEASE_PUBKEY_FILE="$CONFIG_DIR/release.pub"
if [ -f "$RELEASE_PUBKEY_FILE" ]; then
    info "release.pub already present — pin kept (not overwritten)."
else
    printf 'untrusted comment: Nexus release key (%s)\n%s\n' "$VERIFY_PUBKEY_SOURCE" "$VERIFY_PUBKEY" > "$RELEASE_PUBKEY_FILE"
    chown root:root "$RELEASE_PUBKEY_FILE"
    chmod 644 "$RELEASE_PUBKEY_FILE"
    info "release.pub deployed: $VERIFY_PUBKEY_SOURCE (signed auto-upgrade verification)."
fi

# Accept-list DEDICATED to script signing (channel-independent lock for
# script.execute). Same model as release.pub: root:root 0644 (world-readable →
# the non-root agent reads it without CAP_DAC_READ_SEARCH, so independent of AGENT-002).
# Key distinct from the server key and the release key. Kept on REFRESH,
# re-supply on reenroll/uninstall.
SCRIPT_SIGNING_PUBKEY_FILE="$CONFIG_DIR/script-signing.pub"
if [ -n "${SCRIPT_SIGNING_PUBKEY:-}" ]; then
    printf '%s\n' "$SCRIPT_SIGNING_PUBKEY" > "$SCRIPT_SIGNING_PUBKEY_FILE"
    chown root:root "$SCRIPT_SIGNING_PUBKEY_FILE"
    chmod 644 "$SCRIPT_SIGNING_PUBKEY_FILE"
fi

# NEXUS-CRYPTO-001 — per-install salt for the at-rest encryption of agent.key
# (software machine-binding: HKDF(machine-id, salt)). INTENTIONAL scope-split:
# the salt lives in $CONFIG_DIR (/etc/nexus), the key in $KEY_DIR (/var/lib/nexus/
# keys) → an exfil scoped to a single dir misses one half. root:nexus-agent 0640:
# the agent reads it by group (no sudo, no cap). Generated once and
# KEPT on refresh (otherwise the existing key would become undecryptable);
# regenerated on --reenroll (clean slate of $CONFIG_DIR → new identity, new salt).
# LIMIT: a full disk snapshot/backup contains salt + machine-id → the key
# stays re-derivable. Only a TPM would close this case (not covered here).
KEY_SALT_FILE="$CONFIG_DIR/agent-keysalt"
if [ ! -f "$KEY_SALT_FILE" ]; then
    head -c 32 /dev/urandom | base64 > "$KEY_SALT_FILE"
    chown root:"$AGENT_GROUP" "$KEY_SALT_FILE"
    chmod 640 "$KEY_SALT_FILE"
fi

# INSTALL-4d — pinned CA: written when supplied; on a refresh without --ca-file
# the existing one is kept (reenroll purges $CONFIG_DIR: the command supplies it
# again). root:root 0644, like release.pub.
CA_FILE_DST="$CONFIG_DIR/ca.crt"
if [ -n "$CA_FILE_SRC" ]; then
    printf '%s\n' "$CA_PEM" > "$CA_FILE_DST"
    chown root:root "$CA_FILE_DST"
    chmod 644 "$CA_FILE_DST"
    info "ca.crt deployed: the agent trusts ONLY this CA for the server (self-signed certificate)."
fi

cat > "$CONFIG_DIR/agent.env" << EOF
# Nexus Agent Configuration
# Generated by install-agent.sh on $(date -Iseconds)

NEXUS_SERVER_URL=$SERVER_URL
NEXUS_MACHINE_ID=$MACHINE_ID
NEXUS_ENROLLMENT_TOKEN=$ENROLLMENT_TOKEN
NEXUS_SERVER_PUBLIC_KEY_FILE=$SERVER_PUBKEY_FILE
NEXUS_KEY_PATH=$KEY_DIR
NEXUS_HOSTNAME=$HOSTNAME_DETECTED
NEXUS_HOST_IPS=$IPS_DETECTED
NEXUS_HEARTBEAT_INTERVAL=$HEARTBEAT_INTERVAL
NEXUS_METRICS_INTERVAL=$METRICS_INTERVAL
EOF

# Cleartext transport allowed only with --insecure (local dev). Written only
# when active → the agent then logs a WARNING on every boot (cf. config.go).
if [ "$INSECURE" = "true" ]; then
    printf 'NEXUS_ALLOW_INSECURE=1\n' >> "$CONFIG_DIR/agent.env"
fi
if [ -f "$CA_FILE_DST" ]; then
    printf 'NEXUS_CA_FILE=%s\n' "$CA_FILE_DST" >> "$CONFIG_DIR/agent.env"
fi

chown root:"$AGENT_GROUP" "$CONFIG_DIR/agent.env"
chmod 640 "$CONFIG_DIR/agent.env"

ok "Configuration: $CONFIG_DIR/agent.env"
echo "  Hostname : $HOSTNAME_DETECTED"
echo "  IPs      : $IPS_DETECTED"

# ===================== 5. systemd service =====================

info "Installing the systemd service..."

cat > /etc/systemd/system/${SERVICE_NAME}.service << 'SYSTEMD'
[Unit]
Description=Nexus Agent - Infrastructure Management
Documentation=https://github.com/nexus
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=nexus-agent
Group=nexus-agent
# systemd creates /var/lib/nexus-agent automatically (owner=nexus-agent, mode=0700)
StateDirectory=nexus-agent
StateDirectoryMode=0700
ExecStart=/usr/local/bin/nexus-agent
EnvironmentFile=/etc/nexus/agent.env
Restart=always
RestartSec=10
WatchdogSec=120

# ===================== Security =====================

# The agent runs as nexus-agent (non-root)
# Privileged commands go through sudo (see /etc/sudoers.d/nexus-agent)
ProtectHome=true
PrivateTmp=true
ProtectKernelModules=true
ProtectKernelTunables=true
ProtectKernelLogs=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
# RestrictSUIDSGID removed: sudo is a SUID binary required for privileged actions
# The protection remains via the targeted sudoers (whitelist + compiled privhelper)
RestrictRealtime=true
LockPersonality=true
# Address families: the agent only speaks TCP (WS); AF_NETLINK required to
# read network interfaces (ip addr), AF_UNIX for systemd/journald.
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK

# NEXUS-AGENT-002 — Linux capabilities at the strict minimum.
# The agent process (non-root) needs NO ambient capability: monitoring
# via /proc (standard reads), files via DAC, network over outbound TCP. The
# privileged operations go through sudo (root children via setuid). The legitimate
# root reads (certs) have a targeted `sudo cat` fallback (ssl_scan.go), so we
# no longer need CAP_DAC_READ_SEARCH (blind override of DAC).
AmbientCapabilities=
# TARGETED drift-guard: from the bounding set of the WHOLE unit (agent process AND
# sudo children) we remove the 2 attack capabilities the agent must NEVER hold —
#  - CAP_DAC_READ_SEARCH: reading ANY file while ignoring DAC
#    (bypassed the sudoers and would have defeated the at-rest encryption of
#     CRYPTO-001);
#  - CAP_SYS_PTRACE: inter-process ptrace attach (reading the memory of root daemons).
# Syntax `~` = "all EXCEPT these": the sudo children (apt/netplan/useradd…)
# keep CHOWN/FOWNER/DAC_OVERRIDE/SETUID/SETGID… which they need. An
# allow-list bounding set (e.g. CAP_NET_RAW alone) would ALSO cap the sudo
# children and break the privileged actions across the whole fleet.
CapabilityBoundingSet=~CAP_DAC_READ_SEARCH CAP_SYS_PTRACE

# SystemCallFilter removed: interferes with sudo (audit syscalls) and apt-get
# The protection remains via the other directives (Protect*, capabilities, sudoers)
SystemCallArchitectures=native

# NB: ProtectSystem stays in non-strict mode intentionally. The "strict" mode
# would impose a RO mount that would ALSO apply to the child sudo processes
# (apt/netplan/users write to /usr, /etc, /var, /home) and break the
# privileged actions. So we limit ourselves to targeted ReadOnlyPaths.
# Accessible directories
ReadOnlyPaths=/proc /sys /etc/os-release
ReadWritePaths=/var/lib/nexus/keys /var/lib/nexus-agent /var/log/nexus

# Resource limits
LimitNOFILE=65536
LimitNPROC=4096

[Install]
WantedBy=multi-user.target
SYSTEMD

systemctl daemon-reload

ok "systemd service installed: ${SERVICE_NAME}.service"

# ===================== 6. Start =====================

echo ""
info "Starting the agent..."

systemctl enable "$SERVICE_NAME" --now

sleep 5

if systemctl is-active --quiet "$SERVICE_NAME"; then
    ok "Agent started successfully!"
    echo ""
    echo -e "${GREEN}=== Installation complete ===${NC}"
    echo ""
    echo -e "  ${GREEN}Refreshed:${NC} sudoers ($SUDOERS_FILE) + systemd service"
    echo "  (these are precisely the files that self-upgrade cannot update)"
    echo ""
    echo "  Useful commands:"
    echo "    systemctl status $SERVICE_NAME     # Status"
    echo "    journalctl -u $SERVICE_NAME -f     # Live logs"
    echo "    systemctl restart $SERVICE_NAME    # Restart"
    echo "    systemctl stop $SERVICE_NAME       # Stop"
    echo ""
    echo "  Files:"
    echo "    Binary : $BIN_PATH"
    echo "    Config : $CONFIG_DIR/agent.env"
    echo "    Keys   : $KEY_DIR/"
    echo "    Logs   : journalctl -u $SERVICE_NAME"
    echo ""

    # Show the first log lines
    journalctl -u "$SERVICE_NAME" --no-pager -n 10 2>/dev/null || true
else
    error "The agent did not start."
    journalctl -u "$SERVICE_NAME" --no-pager -n 20 2>/dev/null || true
    exit 1
fi
