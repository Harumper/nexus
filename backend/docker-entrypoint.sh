#!/bin/sh
# Nexus backend entrypoint (INSTALL-1).
#
# 1. Apply the Prisma migrations — STRICT: no `|| true`. If a migration fails,
#    the container exits non-zero with Prisma's error in the logs; the app never
#    starts on a half-migrated schema.
# 2. exec the backend (PID 1 → receives SIGTERM for graceful shutdown).
#
# The Prisma CLI is called by EXPLICIT PATH, never through npx: npx could fetch a
# different (latest) version from the registry. The CLI is copied from the build
# stage, pinned to the exact @prisma/client version (see backend/Dockerfile).
set -eu

# No update check / telemetry ping from the CLI (works offline, no egress).
export CHECKPOINT_DISABLE=1
export PRISMA_HIDE_UPDATE_MESSAGE=1

PRISMA=/app/node_modules/.bin/prisma

echo "[entrypoint] Applying database migrations (prisma migrate deploy)..."
if ! "$PRISMA" migrate deploy --schema /app/prisma/schema.prisma; then
  echo "[entrypoint] FATAL: prisma migrate deploy failed — backend NOT started (see error above)." >&2
  exit 1
fi
echo "[entrypoint] Migrations OK — starting the Nexus backend."

exec node dist/index.js
