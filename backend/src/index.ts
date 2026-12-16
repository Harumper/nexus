import Fastify from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import jwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import compress from "@fastify/compress";
import cookie from "@fastify/cookie";
import { connectDatabase, disconnectDatabase, pingDatabase } from "./services/database.js";
import { setupWebSocketServer } from "./websocket/server.js";
import { broadcastToDashboard } from "./websocket/dashboard.js";
import { checkOfflineMachines } from "./services/machine-manager.js";
import { authRoutes } from "./routes/auth.js";
import { setupRoutes } from "./routes/setup.js";
import { announceInstallToken, neutralizeDefaultAdmin } from "./services/setup.js";
import { machineRoutes } from "./routes/machines.js";
import { metricsRoutes } from "./routes/metrics.js";
import { actionRoutes } from "./routes/actions.js";
import { alertRoutes } from "./routes/alerts.js";
import { auditRoutes } from "./routes/audit.js";
import { tagRoutes } from "./routes/tags.js";
import { groupRoutes } from "./routes/groups.js";
import { settingsRoutes } from "./routes/settings.js";
import { fleetRoutes } from "./routes/fleet.js";
import { initKeycloak, isLocalAuthEnabled } from "./services/keycloak.js";
import { runUpdateCheckSweep } from "./services/update-check-sweep.js";
import { packageCheckDeps } from "./services/package-check-deps.js";
import { evaluateOfflineAlerts, evaluateHealthAlerts, evaluateCertAlerts, evaluateHardeningAlerts, initAlertState } from "./services/alert-engine.js";
import { checkMachineLifecycle } from "./services/machine-lifecycle.js";
import { httpRequestsTotal, httpRequestDuration, refreshFleetMetrics, registerPrometheusEndpoint } from "./services/prometheus.js";
import { runMetricsCleanup } from "./services/metrics-cleanup.js";
import { agentDownloadRoutes } from "./routes/agent-download.js";
import { cleanupExpiredTokens } from "./services/bootstrap.js";
import { ensureBuiltinSeed } from "./services/bootstrap-seed.js";
import { firewallRoutes } from "./routes/firewall.js";
import { networkRoutes } from "./routes/network.js";
import { sshRoutes } from "./routes/ssh.js";
import { securityRoutes } from "./routes/security.js";
import { signalsRoutes } from "./routes/signals.js";
import { taskRoutes } from "./routes/tasks.js";
import { updatesRoutes } from "./routes/updates.js";
import { packageTaskRoutes } from "./routes/packages-tasks.js";
import { packageSearchRoutes } from "./routes/package-search.js";
import { expireOverdue, onTaskExpired } from "./services/machine-tasks.js";
import { runAuditSchedules, SWEEP_MS as AUDIT_SWEEP_MS } from "./services/audit-scheduler.js";
import { bulkRoutes } from "./routes/bulk.js";
import { integrationsRoutes } from "./routes/integrations.js";
import { packagesRoutes } from "./routes/packages.js";
import { versionRoutes } from "./routes/version.js";
import { refreshAptCatalog, initAptCatalogIfEmpty } from "./services/apt-catalog.js";
import { initSudoersVersion } from "./services/sudoers-version.js";
import { requireStrongSecret, requireStrongSecretIfSet } from "./services/boot-secrets.js";
import { agentInstallUrlProblem, describeAgentUrlProblem } from "./services/agent-install-url.js";
import { requireValidSecureCookies } from "./services/auth-token.js";
import { initProxyTrust } from "./services/client-ip.js";
import { allowedOrigins, registerOriginCheck } from "./services/origin-check.js";

const PORT = parseInt(process.env.PORT || "3000", 10);
const HOST = process.env.HOST || "0.0.0.0";

// Validate critical env vars at boot — fail-fast rather than a silent crash
// on first use.
function requireEnv(key: string): void {
  if (!process.env[key]) {
    throw new Error(`${key} environment variable is required. Set it before starting the server.`);
  }
}

// Start a setInterval with an initial random offset (jitter) to avoid the
// thundering herd: without jitter, all fixed intervals start on the same tick
// and create synchronized CPU/DB spikes.
//
// INSTALL-1: every tick is GUARDED. A sync throw or a rejected promise (e.g. a
// transient DB error in checkOfflineMachines) is logged with the task name and
// never escapes — on Node ≥15 an unhandled rejection would kill the process.
function jitteredInterval(
  name: string,
  fn: () => unknown,
  baseMs: number,
  jitterPct = 0.3,
): () => void {
  const tick = () => {
    try {
      Promise.resolve(fn()).catch((err) => console.error(`[Interval:${name}] error (non-fatal):`, err));
    } catch (err) {
      console.error(`[Interval:${name}] error (non-fatal):`, err);
    }
  };
  const offset = Math.floor(Math.random() * baseMs * jitterPct);
  let intervalId: NodeJS.Timeout | null = null;
  const timeoutId = setTimeout(() => {
    intervalId = setInterval(tick, baseMs);
  }, offset);
  return () => {
    clearTimeout(timeoutId);
    if (intervalId) clearInterval(intervalId);
  };
}

// CONTROL-PLANE-001 — deployment footgun: FRONTEND_URL governs the dashboard WS
// Origin allowlist (CSWSH). If it stays on a localhost fallback, the dashboard
// SILENTLY rejects the real domain ("forbidden origin" in a loop, with no hint
// at boot). We WARN loudly at startup — a defect that fails silently is worse
// than a noisy failure.
function warnIfFrontendUrlLooksLocal(): void {
  const v = process.env.FRONTEND_URL;
  const origins = (v || "").split(",").map((s) => s.trim()).filter(Boolean);
  const hasRealOrigin = origins.some((o) => {
    try {
      const h = new URL(o).hostname;
      return h !== "localhost" && h !== "127.0.0.1" && h !== "::1";
    } catch {
      return false; // unparsable origin → does not count as a "real domain"
    }
  });
  if (!hasRealOrigin) {
    console.warn(
      [
        "",
        `⚠️  [Nexus] FRONTEND_URL missing or local (${v || "undefined"}).`,
        "    → The dashboard WebSocket WILL REJECT any real origin (CSWSH / CONTROL-PLANE-001):",
        "      'forbidden origin' errors in a loop as soon as the UI is opened on a real domain.",
        "    → Deploying behind a domain: set",
        "          FRONTEND_URL=https://your-domain",
        "      (the FULL origin, no trailing slash, no :443, byte-identical to the browser's Origin).",
        "",
      ].join("\n"),
    );
  }
}

async function main() {
  // Fail-fast on missing secrets — otherwise a later crash on first use
  requireStrongSecret("JWT_SECRET");
  requireStrongSecret("ECDSA_MASTER_SECRET");
  requireStrongSecretIfSet("METRICS_TOKEN");
  requireValidSecureCookies();
  requireEnv("DATABASE_URL");
  // Non-fatal (localhost is valid in local dev), but visible at boot.
  warnIfFrontendUrlLooksLocal();
  // INSTALL-4a: non-fatal too — the add-machine wizard is disabled until it is fixed.
  const agentUrlProblem = agentInstallUrlProblem();
  if (agentUrlProblem) {
    console.warn(`⚠️  [Nexus] ${describeAgentUrlProblem(agentUrlProblem)}.\n    → The add-machine wizard is DISABLED (no install command) until AGENT_BACKEND_URL is fixed.`);
  } else if (process.env.ALLOW_INSECURE_AGENT_URL === "true") {
    console.warn("⚠️  [Nexus] ALLOW_INSECURE_AGENT_URL=true — install commands may use http:// or a loopback address (LOCAL DEV ONLY).");
  }
  // INSTALL-2b-1: X-Forwarded-For is honoured ONLY from trusted proxy ADDRESSES
  // (auto: the container's Docker network minus its gateway = the frontend nginx).
  // Throws on a legacy TRUSTED_PROXY_HOPS or an invalid TRUSTED_PROXIES.
  const proxyTrust = initProxyTrust();
  console.log(`[ClientIP] Trusted proxies: ${proxyTrust.description}`);

  const app = Fastify({
    logger: {
      level: process.env.NODE_ENV === "development" ? "debug" : "info",
    },
    // CONTROL-PLANE-006 / INSTALL-2b-1: same predicate as the WebSocket upgrade
    // (resolveClientIp) — a direct connection never vouches for X-Forwarded-For.
    trustProxy: (address: string) => proxyTrust.trust(address),
  });

  // ===================== Plugins =====================

  // CSP: allow Keycloak in frame-src if SSO is active
  const keycloakUrl = process.env.KEYCLOAK_URL || "";
  const cspFrameSrc = keycloakUrl
    ? ["'self'", keycloakUrl]
    : ["'self'"];

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        connectSrc: ["'self'", ...(keycloakUrl ? [keycloakUrl] : [])],
        frameSrc: cspFrameSrc,
        // data: for the FilesTab image preview (served inline as
        // data:image/...;base64 after fs.read). blob: in case a lib uses
        // URL.createObjectURL. No external origin whitelisted: an attacker
        // injecting an img can only serve their own data-encoded bytes, which
        // already went through our auth.
        imgSrc: ["'self'", "data:", "blob:"],
      },
    },
  });

  // FRONTEND_URL may list several origins (comma-separated): pass the parsed
  // list so @fastify/cors reflects the matching one (a raw "a,b" string would be
  // sent verbatim and rejected by browsers).
  await app.register(cors, {
    origin: allowedOrigins(),
    credentials: true,
  });

  // INSTALL-2b-3 — CSRF defense in depth: POST/PUT/PATCH/DELETE on /api/* with a
  // foreign Origin → 403 before any auth/handler (absent Origin = non-browser
  // client, allowed). Registered before every route.
  registerOriginCheck(app);

  // HTTP compression (gzip/br) — ~10x gain on large JSON payloads (machines
  // list, metrics, audit logs). 1KB threshold to avoid the overhead on small
  // payloads.
  await app.register(compress, {
    global: true,
    threshold: 1024,
    encodings: ["br", "gzip", "deflate"],
  });

  // Cookie parsing — must be registered BEFORE @fastify/jwt so that jwt's
  // cookie config can read the parsed cookies.
  await app.register(cookie, {
    secret: process.env.JWT_SECRET!, // for signed cookies (not used here, but required)
  });

  await app.register(jwt, {
    secret: process.env.JWT_SECRET!,
    // CONTROL-PLANE-008 — defense-in-depth: pin the local verifier to HS256 so a
    // token can't be accepted under a different algorithm (alg confusion / none).
    // The local path only ever issues HS256; refuse anything else outright.
    verify: { algorithms: ["HS256"] },
    sign: { algorithm: "HS256" },
    // Read the JWT from the httpOnly cookie in addition to the Authorization
    // header. The cookie is set by /api/auth/login after a successful local auth.
    cookie: {
      cookieName: "nexus_token",
      signed: false,
    },
  });

  await app.register(rateLimit, {
    max: 300,
    timeWindow: "1 minute",
  });

  // ===================== Health Check =====================

  // INSTALL-1: /health also checks the DB (SELECT 1, 2 s timeout) → 503 when it is
  // unreachable. Consumers: Docker healthchecks (compose + Dockerfile) and external
  // supervision through nginx (`location = /health`, frontend/nginx-*.conf) —
  // unauthenticated, so never the version or any other detail.
  app.get("/health", async (_request, reply) => {
    const dbOk = await pingDatabase(2000);
    return reply.code(dbOk ? 200 : 503).send({
      status: dbOk ? "ok" : "error",
      db: dbOk ? "ok" : "unreachable",
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
    });
  });

  // ===================== Prometheus /metrics =====================
  // NEXUS-WEB-AUTHZ-005 — optional bearer (METRICS_TOKEN, constant-time, fail-closed)
  // ADDITIVE to network scoping. Extracted into prometheus.ts to be testable in CI.
  registerPrometheusEndpoint(app);

  // HTTP hook to measure requests
  app.addHook("onResponse", (request, reply, done) => {
    const route = request.routeOptions?.url || request.url;
    // Exclude /metrics and /health from the count
    if (route !== "/metrics" && route !== "/health") {
      httpRequestsTotal.inc({
        method: request.method,
        route,
        status: reply.statusCode.toString(),
      });
      const duration = reply.elapsedTime / 1000; // ms -> seconds
      httpRequestDuration.observe({ method: request.method, route }, duration);
    }
    done();
  });

  // ===================== Routes =====================

  await app.register(authRoutes);
  await app.register(setupRoutes); // INSTALL-2c: no-op (404) unless local auth is enabled
  await app.register(machineRoutes);
  await app.register(metricsRoutes);
  await app.register(actionRoutes);
  await app.register(alertRoutes);
  await app.register(auditRoutes);
  await app.register(tagRoutes);
  await app.register(groupRoutes);
  await app.register(settingsRoutes);
  await app.register(fleetRoutes);
  await app.register(agentDownloadRoutes);
  await app.register(firewallRoutes);
  await app.register(networkRoutes);
  await app.register(sshRoutes);
  await app.register(securityRoutes);
  await app.register(signalsRoutes); // BUGS-R0 2e
  await app.register(taskRoutes); // BUGS-R0 2c
  await app.register(updatesRoutes); // BUGS-R0 2c-2
  await app.register(packageTaskRoutes); // BUGS-R0 2c
  await app.register(packageSearchRoutes); // PKG-SEARCH
  await app.register(bulkRoutes);
  await app.register(integrationsRoutes);
  await app.register(packagesRoutes);
  await app.register(versionRoutes);

  // ===================== Database =====================

  await connectDatabase();

  // Seed the builtin settings / alert rule (idempotent; no account since
  // INSTALL-2c). The entrypoint has applied the migrations before we get here
  // (INSTALL-1), so a failure is NOT expected: log it at ERROR level, loudly —
  // but keep it non-fatal (a seed failure must not take the fleet down).
  try {
    await ensureBuiltinSeed();
  } catch (err) {
    app.log.error(
      { err },
      "[Seed] FAILED to seed builtin data (settings / builtin alert rule may be missing) — schema migrated but seed failed, investigate",
    );
  }

  // INSTALL-2d (option B): neutralize a legacy admin/admin account (disabled +
  // random hash, active or not), then print an install token if local auth has
  // no active admin. FATAL when local auth is enabled (admin/admin could stay
  // usable); in keycloak-only mode local login is closed anyway → log and go on.
  try {
    await neutralizeDefaultAdmin();
  } catch (err) {
    if (isLocalAuthEnabled()) throw err;
    app.log.error({ err }, "[Setup] FAILED to neutralize the default admin/admin account (local login is disabled)");
  }
  try {
    await announceInstallToken();
  } catch (err) {
    app.log.error({ err }, "[Setup] FAILED to evaluate first-run setup — restart to get an install token");
  }

  // Compute the reference sudoers hash for drift detection
  initSudoersVersion();

  // ===================== Keycloak =====================

  await initKeycloak();

  // ===================== WebSocket =====================

  setupWebSocketServer(app);


  // ===================== Background Tasks =====================
  // All intervals use jitteredInterval to offset their start by 0-30% of their
  // period and avoid the thundering herd (before, every setInterval fired on the
  // same tick, creating synchronized CPU/DB spikes).

  // Load the state of active alerts into an in-memory cache (avoids the N+1
  // findFirst in evaluateMetrics/resolveAlert on the hot path).
  await initAlertState().catch((err) => console.error("[AlertEngine] initAlertState failed:", err));

  const stopOfflineCheck = jitteredInterval("offline-check", checkOfflineMachines, 30_000);

  const stopOfflineAlert = jitteredInterval("offline-alerts", evaluateOfflineAlerts, 60_000);

  const stopHealthAlert = jitteredInterval(
    "health-alerts",
    () => evaluateHealthAlerts().catch((err) => console.error("[AlertEngine] Health check error:", err)),
    5 * 60_000
  );

  // UPD-2b — UPDATES_AVAILABLE: keeps the checks of the machines a rule targets
  // fresh (a check older than 24 h → a new one, apt lock), then re-reads the counts.
  const stopUpdateChecks = jitteredInterval(
    "update-checks",
    () => runUpdateCheckSweep(packageCheckDeps).then(() => undefined).catch((err) => console.error("[Updates] check sweep error:", err)),
    5 * 60_000
  );

  const stopCertAlert = jitteredInterval(
    "cert-alerts",
    () => evaluateCertAlerts().catch((err) => console.error("[AlertEngine] Cert scan error:", err)),
    6 * 60 * 60_000
  );
  // First scan 30s after startup
  setTimeout(() => evaluateCertAlerts().catch((err) => console.error("[AlertEngine] initial cert scan failed:", err)), 30_000);

  // Hardening posture: DB read of the latest SecurityScan (cheap), every
  // 15 min. Also triggered after each audit (route /security/audit).
  // BUGS-R0 2c — tasks with no answer by their deadline → EXPIRED (the screens
  // following them are told; the lock is released).
  onTaskExpired((t) =>
    broadcastToDashboard({
      type: "task.updated",
      machine_id: t.machineId,
      data: { task_id: t.id, kind: t.kind, request_id: t.requestId, status: "EXPIRED", error_code: "TASK_EXPIRED" },
    })
  );
  const stopTaskExpiry = jitteredInterval("task-expiry", () => expireOverdue(), 60_000);

  const stopHardeningAlert = jitteredInterval(
    "hardening-alerts",
    () => evaluateHardeningAlerts().catch((err) => console.error("[AlertEngine] Hardening eval error:", err)),
    15 * 60_000
  );

  const stopLifecycle = jitteredInterval("machine-lifecycle", checkMachineLifecycle, 60 * 60 * 1000);

  // Refresh the fleet metrics for Prometheus every 30s
  const stopFleetMetrics = jitteredInterval("fleet-metrics", refreshFleetMetrics, 30_000);
  refreshFleetMetrics().catch((err) => console.error("[Metrics] initial fleet refresh failed:", err));

  const stopMetricsCleanup = jitteredInterval("metrics-cleanup", runMetricsCleanup, 6 * 60 * 60 * 1000);

  const stopBootstrapCleanup = jitteredInterval(
    "bootstrap-cleanup",
    () => cleanupExpiredTokens().catch((err) => console.error("[Bootstrap] Cleanup error:", err)),
    24 * 60 * 60 * 1000
  );

  // Apt catalog: initial ingestion if empty, then daily refresh
  initAptCatalogIfEmpty().catch((err) => console.error("[AptCatalog] Init error:", err));
  const stopAptRefresh = jitteredInterval(
    "apt-refresh",
    () => refreshAptCatalog().catch((err) => console.error("[AptCatalog] Refresh error:", err)),
    24 * 60 * 60 * 1000
  );

  // LYNIS-UX-4 — scheduled Lynis audits (spread, ONLINE only, lynis lock)
  const stopAuditSchedules = jitteredInterval("audit-schedules", () => runAuditSchedules(), AUDIT_SWEEP_MS);

  // ===================== Start =====================

  try {
    await app.listen({ port: PORT, host: HOST });
    console.log(`[Nexus] Backend running on http://${HOST}:${PORT}`);
    console.log(`[Nexus] WebSocket agent endpoint: ws://${HOST}:${PORT}/ws/agent`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }

  // ===================== Graceful Shutdown =====================

  const shutdown = async () => {
    console.log("\n[Nexus] Shutting down...");
    stopOfflineCheck();
    stopOfflineAlert();
    stopHealthAlert();
    stopUpdateChecks();
    stopCertAlert();
    stopHardeningAlert();
    stopTaskExpiry();
    stopLifecycle();
    stopFleetMetrics();
    stopMetricsCleanup();
    stopBootstrapCleanup();
    stopAptRefresh();
    stopAuditSchedules();
    // INSTALL-1: shutdown is async and runs from a signal handler — a rejection
    // here (app.close / DB disconnect) would be unhandled. Log it, exit non-zero.
    try {
      await app.close();
      await disconnectDatabase();
    } catch (err) {
      console.error("[Nexus] Error during shutdown:", err);
      process.exit(1);
    }
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// INSTALL-1: a boot failure (secret check, DB connect, Keycloak init, listen…) must
// be LOGGED and exit non-zero — never an unhandled rejection that dies in silence.
main().catch((err) => {
  console.error("[Nexus] Fatal error during startup:", err);
  process.exit(1);
});
