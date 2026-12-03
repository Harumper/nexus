# Nexus backend Dockerfile
# IMPORTANT: build context is the repo root (not ./backend)
# docker-compose.yml: context: . / dockerfile: backend/Dockerfile

# Stage 1: Build backend TypeScript
FROM node:22-alpine AS builder

RUN apk add --no-cache python3 make g++

WORKDIR /app

COPY backend/package.json backend/package-lock.json* ./
RUN npm ci

COPY backend/prisma ./prisma/
RUN npx prisma generate

COPY backend/tsconfig.json ./
COPY backend/src ./src/
RUN npx tsc

# Prisma CLI for the runtime entrypoint (`migrate deploy`), INSTALL-1.
# `prisma` stays a devDependency: instead of shipping all dev deps, copy ONLY the
# CLI and its transitive dependency closure (resolved from the lockfile by
# `npm query`) into /prisma-cli, same node_modules layout. typescript (optional
# peer) is excluded. The build FAILS if the CLI is not the exact @prisma/client
# version — a CLI/client mismatch must never reach an image. `pipefail`: a failing
# `npm query` must fail the build, not silently yield a partial closure.
RUN set -o pipefail \
 && node -e ' \
      const cli = require("./node_modules/prisma/package.json").version; \
      const client = require("./node_modules/@prisma/client/package.json").version; \
      if (cli !== client) { console.error(`prisma CLI ${cli} != @prisma/client ${client}`); process.exit(1); } \
      console.log(`prisma CLI = @prisma/client = ${cli}`);' \
 && mkdir -p /prisma-cli \
 && npm query "#prisma, #prisma *" \
    | node -e ' \
      const locs = [...new Set(JSON.parse(require("fs").readFileSync(0)).map((p) => p.location))]; \
      console.log(locs.filter((l) => l !== "node_modules/typescript").join("\n"));' \
    | while read -r loc; do mkdir -p "/prisma-cli/$(dirname "$loc")" && cp -a "$loc" "/prisma-cli/$loc"; done

# Stage 2: Production
FROM node:22-alpine

RUN apk add --no-cache wget

WORKDIR /app

# Agent binaries (backend/src/services/agent-binaries.ts) — served by
# /api/agents/download (install AND signed self-upgrade), by priority:
#   a) NEXUS_AGENT_RELEASE_DIR, an override folder (people who sign their own
#      builds; mounted with a docker-compose.override.yml — RELEASING.md);
#   b) /app/agent/<arch>/nexus-agent{,.minisig} + /app/agent/VERSION — NOT added
#      by this build: the CI job assemble-backend builds backend-signed:<sha> FROM
#      this image + the verified signed agent (RELEASE-R4); that is the image
#      production runs and ghcr.io/harumper/nexus-backend publishes;
#   c) neither → explicit 503, download token not consumed (fail-closed: no
#      unsigned binary is ever served). The enrolled fleet is not affected (each
#      agent runs its own local binary).

COPY backend/package.json backend/package-lock.json* ./
RUN apk add --no-cache python3 make g++ && npm ci --omit=dev && apk del python3 make g++

COPY --from=builder /app/dist ./dist/
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma/
# Prisma CLI (exact @prisma/client version) + its closure, for the entrypoint.
# Same lockfile as the runtime deps → overlapping paths are the same versions.
COPY --from=builder /prisma-cli/node_modules/ ./node_modules/
RUN mkdir -p node_modules/.bin \
 && ln -sf ../prisma/build/index.js node_modules/.bin/prisma
COPY backend/prisma ./prisma/
# Smoke test: actually RUN the copied CLI in the final image — a missing transitive
# dependency fails the build here, not at the first container start.
RUN CHECKPOINT_DISABLE=1 /app/node_modules/.bin/prisma --version

# Project release PUBLIC key (minisign), the default embedded in install commands
# → /etc/nexus/release.pub on agents. NEXUS_RELEASE_PUBKEY replaces it.
COPY keys/nexus-release.pub /app/keys/nexus-release.pub

# Install script served by /api/agents/install-script
COPY scripts/install-agent.sh /app/scripts/install-agent.sh
RUN chmod +x /app/scripts/install-agent.sh

# Entrypoint: strict `prisma migrate deploy`, then exec the backend (INSTALL-1).
COPY backend/docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod 755 /app/docker-entrypoint.sh

# RELEASE-R1 — server version (CI `version` job: X.Y.Z on a release tag,
# X.Y.Z-dev+<sha> otherwise). Declared last so it does not bust the layer cache.
# Empty (local build) → the backend falls back to package.json + "-dev".
ARG NEXUS_VERSION=
ENV NEXUS_VERSION=${NEXUS_VERSION}

USER node

EXPOSE 3000

# start-period: the entrypoint runs `prisma migrate deploy` before the app listens;
# failures during that window do not count towards `retries`.
HEALTHCHECK --interval=30s --timeout=10s --retries=3 --start-period=60s \
    CMD wget -q --spider http://localhost:3000/health || exit 1

ENTRYPOINT ["/app/docker-entrypoint.sh"]
