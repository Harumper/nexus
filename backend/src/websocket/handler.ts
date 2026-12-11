import type { WebSocket } from "ws";
import { MSG_TYPES, UNAUTHENTICATED_TYPES, PROTOCOL_VERSION } from "./protocol.js";
import { createConnectionQueue, wsQueueTuning } from "./connection-queue.js";
import {
  registerSession,
  authenticateSession,
  updateSessionHeartbeat,
  removeSession,
  getAgentSession,
} from "./sessions.js";
import { processEnrollment } from "../services/enrollment.js";
import { broadcastToDashboard } from "./dashboard.js";
import { evaluateMetrics } from "../services/alert-engine.js";
import { resolveResponse } from "../services/action-response.js";
import { consumeInternalRequest } from "../services/action-dispatcher.js";
import { verifyAgentMessage, verifyAgentIp } from "../services/security.js";
import { reportIpBindingViolation, clearIpBindingViolation, type AgentConnInfo } from "../services/agent-ip-binding.js";
import {
  processHeartbeat,
  processMetrics,
  noteAgentActivity,
} from "../services/machine-manager.js";
import { onAgentHeartbeat } from "../services/agent-upgrade-tracker.js";
import { prisma } from "../services/database.js";
import { decryptWithSharedKey } from "../services/security.js";
import { processSessionHello } from "../services/session-handshake.js";
import { recordSecurityScan } from "../services/security-scan.js";
import { relaySecurityAuditResponse } from "../services/security-audit-relay.js";
import { relayUpdateResponse } from "../services/update-result-relay.js";
import { lynisStateFromPackageAction, recordToolState, recordToolsInventory } from "../services/machine-tools.js";
import { isLynisInstallRequest } from "../services/lynis-ops.js";
import { recordSignalFromResponse } from "../services/machine-signals.js";
import { APT_UPDATE_KINDS, appendTaskProgress, appendTaskProgressByRequest, expectTaskReplay, finishTask } from "../services/machine-tasks.js";
import { relayLockedActionResponse } from "../services/locked-action.js";
import { recheckAfterUpdate } from "../services/package-check.js";
import { relayPackageResponse } from "../services/package-task-relay.js";
import { relayAptMaintenanceResponse } from "../services/apt-maintenance-relay.js";
import { relayNeedRestart, saveNeedRestartState } from "../services/needrestart-relay-deps.js";
import { packageCheckDeps } from "../services/package-check-deps.js";
import { updateMachineMetrics, actionsFailed } from "../services/prometheus.js";
import { redactSensitive } from "../services/audit-redact.js";
import type {
  WSMessage,
  EnrollmentRequest,
  HeartbeatData,
  MetricsReport,
} from "../types/index.js";

// CONTROL-PLANE-004 — per-socket throttle on the UNAUTHENTICATED path. Each
// enrollment.request triggers DB lookups + ECDSA verification; a single socket
// replaying them is a CPU/DB amplification the per-IP connection cap does not
// cover. Cap unauthenticated attempts, then close the socket.
const WS_MAX_UNAUTH_MSG = parseInt(
  process.env.WS_MAX_UNAUTH_MSG_PER_SOCKET || "30",
  10
);

export function handleAgentConnection(ws: WebSocket, ip: string, conn: AgentConnInfo = {}): void {
  let machineId: string | null = null;
  let unauthMsgCount = 0;

  // WS-ORDER — one FIFO per connection: a message is handled once the previous
  // one is done (or past WS_MESSAGE_TIMEOUT_MS, logged); bounded (back-pressure,
  // then close past the hard cap). Different connections stay in parallel.
  const queue = createConnectionQueue({
    pause: () => ws.pause(),
    resume: () => ws.resume(),
    overflow: (pending, bytes) => {
      console.warn(`[WS] message queue of ${machineId ?? ip} full (${pending} messages, ${bytes} bytes) → closing`);
      ws.close(1008, "message queue full");
    },
    slow: (label, ms) =>
      console.warn(`[WS] ${label} still running after ${ms} ms — the next message of this connection starts`),
    pauseMaxMs: wsQueueTuning.pauseMaxMs,
    pauseTooLong: (pending) =>
      console.warn(`[WS] message queue of ${machineId ?? ip} paused for ${wsQueueTuning.pauseMaxMs} ms (${pending} waiting) → reading again`),
  });
  ws.on("message", (raw: Buffer) => {
    // Data on this agent's established session = a sign of life, even before
    // its turn in the queue (a waiting heartbeat must not let it go OFFLINE).
    if (machineId) {
      const s = getAgentSession(machineId);
      if (s?.ws === ws && s.established) noteAgentActivity(machineId);
    }
    const meta = { type: "?" };
    queue.push(() => handleMessage(raw, meta), raw.length, () => `${meta.type} from ${machineId ?? ip}`);
  });

  const handleMessage = async (raw: Buffer, meta: { type: string }): Promise<void> => {
    try {
      const msg: WSMessage = JSON.parse(raw.toString());
      meta.type = typeof msg?.type === "string" ? msg.type.slice(0, 64) : "?";

      if (!msg.type || !msg.machine_id) {
        ws.send(JSON.stringify({ type: "error", error: "Missing type or machine_id" }));
        return;
      }

      // Protocol version gate: a v1 agent (no v field, or v != 2) is rejected
      // EXPLICITLY and diagnosably, not processed blindly. Remediation
      // procedure: re-enroll the agent (install-agent.sh --reenroll).
      if (msg.v !== PROTOCOL_VERSION) {
        ws.send(
          JSON.stringify({
            type: "error",
            error: `protocol v${msg.v ?? 1} unsupported (server requires v${PROTOCOL_VERSION}) — re-enroll this agent`,
          })
        );
        return;
      }

      // Enrollment does not require authentication. The session is only
      // registered AFTER a successful enrollment (where the ECDSA proof is
      // verified), never on mere receipt of the message.
      if (UNAUTHENTICATED_TYPES.has(msg.type)) {
        if (++unauthMsgCount > WS_MAX_UNAUTH_MSG) {
          console.warn(
            `[WS] Unauthenticated-path flood from ${ip} (${unauthMsgCount}) → closing`
          );
          ws.close(1008, "rate limited");
          return;
        }
        const enrolled = await handleUnauthenticatedMessage(msg, ws, ip);
        if (enrolled) machineId = msg.machine_id;
        return;
      }

      // === Authenticated messages ===
      // SECURITY: NEVER (re)register or overwrite a session on the strength of
      // an unverified message. Otherwise an attacker could send a forged message
      // carrying another machine's machine_id and close its legitimate session
      // (targeted DoS), since registerSession() closes the existing session.
      // NEXUS-CRYPTO-003 — verify the ECDSA signature (+ timestamp + nonce) of
      // EVERY message, not just the first. Per-message (re)authentication relies
      // on the stored long-term key, re-read fresh from the DB on each message:
      // no pubkey cache → a revoked/re-enrolled/rotated agent is rejected on the
      // very next message, even on an open session (invalidation by construction,
      // cf. CRYPTO-004).
      const verification = await verifyAgentMessage(msg);
      if (!verification.valid) {
        console.warn(
          `[WS] Message verification failed for ${msg.machine_id}: ${verification.error}`
        );
        ws.send(JSON.stringify({ type: "error", error: verification.error || "Not authenticated" }));
        return;
      }

      const existing = getAgentSession(msg.machine_id);
      const isBoundAuthedSession =
        existing?.ws === ws && existing.authenticated && existing.established === true;

      // CRYPTO-004 — ECDHE X25519 handshake. session.hello (re)binds the
      // connection and derives the ephemeral session key K. It is the ONLY
      // message accepted before establishment (along with enrollment.request,
      // handled above).
      if (msg.type === MSG_TYPES.SESSION_HELLO) {
        const ipValid = await verifyAgentIp(msg.machine_id, ip);
        if (!ipValid) {
          console.warn(`[WS] IP mismatch for ${msg.machine_id}: ${ip}`);
          ws.send(JSON.stringify({ type: "error", error: "IP binding violation" }));
          ws.close(1008, "IP binding violation");
          // Diagnostic line + audit + alert, rate-limited (agent-ip-binding.ts).
          // Never let reporting break the refusal path.
          await reportIpBindingViolation(msg.machine_id, ip, conn).catch((err) =>
            console.error("[WS] IP binding report failed:", err)
          );
          return;
        }
        let helloPayload: any;
        try {
          helloPayload = JSON.parse(msg.payload); // session.hello: cleartext payload (no K yet)
        } catch {
          ws.send(JSON.stringify({ type: "error", error: "Invalid session.hello payload" }));
          return;
        }
        const hs = await processSessionHello(msg.machine_id, helloPayload.ephemeral_pub);
        if (!hs.success) {
          ws.send(JSON.stringify({ type: "error", error: hs.error }));
          return;
        }
        machineId = msg.machine_id;
        registerSession(msg.machine_id, ws, ip);
        authenticateSession(msg.machine_id);
        const s = getAgentSession(msg.machine_id);
        if (s) {
          s.sessionKey = hs.sessionKey; // ephemeral K, memory only
          s.established = true;
        }
        ws.send(JSON.stringify(hs.response));
        console.log(`[WS] Session established (ECDHE) for ${msg.machine_id}`);
        // UPD-2a — a restarted agent re-attaches to its running tasks and
        // replays their log from the start: those lines are not relayed twice.
        expectTaskReplay(msg.machine_id);
        // Resolve a pending AGENT_IP_BINDING_VIOLATION alert (no-op when none).
        clearIpBindingViolation(msg.machine_id).catch((err) =>
          console.error("[WS] IP binding alert resolve failed:", err)
        );
        return;
      }

      // BUSINESS message (any type ≠ session.hello / enrollment.request): requires
      // a session ESTABLISHED on THIS connection. Covers ALL business types — none
      // is processed before the handshake.
      if (!isBoundAuthedSession) {
        ws.send(
          JSON.stringify({ type: "error", error: "session not established; send session.hello" })
        );
        return;
      }

      // Decrypt the payload with the ephemeral SESSION key (handshake K, memory
      // only). FAIL-CLOSED: an established agent ALWAYS encrypts its payload
      // (AES-GCM via K). Decryption failure → reject, no cleartext fallback.
      const session = getAgentSession(msg.machine_id);
      const sessionKey = session?.sessionKey;
      if (!sessionKey) {
        ws.send(JSON.stringify({ type: "error", error: "session not established; send session.hello" }));
        return;
      }
      let payload: any;
      try {
        payload = JSON.parse(decryptWithSharedKey(msg.payload, sessionKey));
      } catch {
        console.warn(`[WS] Payload decryption failed for ${msg.machine_id} — rejected (no cleartext fallback)`);
        ws.send(JSON.stringify({ type: "error", error: "Invalid encrypted payload" }));
        return;
      }

      // Route the message
      await handleAuthenticatedMessage(msg.type, msg.machine_id, payload);
    } catch (err) {
      console.error("[WS] Error handling message:", err);
      ws.send(JSON.stringify({ type: "error", error: "Internal server error" }));
    }
  };

  ws.on("close", () => {
    if (machineId) {
      removeSession(machineId);
      // Do NOT mark OFFLINE immediately: let checkOfflineMachines (runs every
      // 30s, tolerates 90s without a heartbeat) do the work. Marking instantly
      // caused ONLINE/OFFLINE flapping when the WS closed briefly (proxy timeout,
      // network glitch) before the agent reconnected. The 90s grace period
      // absorbs these blips.
      prisma.machineEvent
        .create({
          data: { machineId, type: "disconnection" },
        })
        .catch((err) => console.error("[WS] disconnection event create failed:", err));
    }
  });

  ws.on("error", (err) => {
    console.error(`[WS] WebSocket error for ${machineId}:`, err.message);
  });
}

// Returns true if enrollment succeeded and the session was registered.
async function handleUnauthenticatedMessage(
  msg: WSMessage,
  ws: WebSocket,
  ip: string
): Promise<boolean> {
  if (msg.type === MSG_TYPES.ENROLLMENT_REQUEST) {
    // ENROLLMENT-001 (seal): the payload is the sealed envelope { eph_pub, sealed }.
    // processEnrollment opens the seal (GCM tag verified) BEFORE using the token
    // or the pubkey — no plaintext is touched before the seal is authenticated.
    let sealedRequest: { eph_pub?: string; sealed?: string };
    try {
      sealedRequest = JSON.parse(msg.payload);
    } catch {
      ws.send(
        JSON.stringify({
          type: MSG_TYPES.ENROLLMENT_REJECTED,
          error: "Invalid enrollment payload",
        })
      );
      return false;
    }

    const result = await processEnrollment(msg.machine_id, sealedRequest, ip);

    if (result.success && result.response) {
      registerSession(msg.machine_id, ws, ip);
      authenticateSession(msg.machine_id);
      ws.send(JSON.stringify(result.response));
      return true;
    } else {
      ws.send(
        JSON.stringify({
          type: MSG_TYPES.ENROLLMENT_REJECTED,
          machine_id: msg.machine_id,
          error: result.error,
        })
      );
    }
  }
  return false;
}

async function handleAuthenticatedMessage(
  type: string,
  machineId: string,
  payload: any
): Promise<void> {
  switch (type) {
    case MSG_TYPES.HEARTBEAT: {
      updateSessionHeartbeat(machineId);
      const hb = payload as HeartbeatData;
      await processHeartbeat(machineId, hb);
      // Feed the self-upgrade tracker: if an agent update is in progress and the
      // reported SHA matches the target binary, the upgrade is confirmed
      // (broadcast agent.upgrade.result).
      onAgentHeartbeat(machineId, hb.agent_sha256, hb.agent_version);
      broadcastToDashboard({
        type: "machine.status",
        machine_id: machineId,
        data: { status: "ONLINE", lastHeartbeat: new Date().toISOString() },
      });
      break;
    }

    case MSG_TYPES.METRICS_REPORT: {
      const metricsPayload = payload as MetricsReport;
      await processMetrics(machineId, metricsPayload);

      // Update the per-machine Prometheus gauges
      const machine = await prisma.machine.findUnique({
        where: { id: machineId },
        select: { hostname: true },
      });
      updateMachineMetrics(machineId, machine?.hostname || machineId, {
        cpu_percent: metricsPayload.cpu_percent,
        memory_used: Number(metricsPayload.memory_used),
        memory_total: Number(metricsPayload.memory_total),
        memory_percent: metricsPayload.memory_percent,
        disks: metricsPayload.disks,
        load_avg_1: metricsPayload.load_avg_1,
        uptime: metricsPayload.uptime ? Number(metricsPayload.uptime) : undefined,
      });

      broadcastToDashboard({
        type: "machine.metrics",
        machine_id: machineId,
        data: payload,
      });
      // Evaluate the alert rules against these metrics
      evaluateMetrics(machineId, payload).catch((err) =>
        console.error("[Alert] Evaluation error:", err)
      );
      break;
    }

    case MSG_TYPES.ACTION_RESPONSE:
      await handleActionResponse(machineId, payload);
      break;

    case MSG_TYPES.UPDATE_PROGRESS: {
      // Relay the progress (apt system update) to the dashboard clients.
      // BUGS-R0 2c-2 — also kept on the running update task (live resume; agent
      // 0.3.0 sends no request_id here: the apt lock = one update per machine).
      // BUGS-R0 2d — agents from 2d send the request id: the line goes to that task.
      const p = await (typeof payload?.request_id === "string" && payload.request_id
        ? appendTaskProgressByRequest(machineId, payload.request_id, payload?.line, payload?.percent, undefined, payload?.offset)
        : appendTaskProgress(machineId, APT_UPDATE_KINDS, payload?.line, payload?.percent)
      ).catch((err) => {
        console.error("[Tasks] progress update failed:", err);
        return null;
      });
      // UPD-2a — a replayed line, or one after the task ended, is not relayed
      if (p && !p.fresh) break;
      broadcastToDashboard({
        type: "update.progress",
        machine_id: machineId,
        data: { ...payload, task_id: p?.taskId ?? null },
      });
      break;
    }

    case MSG_TYPES.AGENT_UPGRADE_PROGRESS:
      // Relay the agent self-upgrade progress (download/install/restart phases,
      // before the connection is lost).
      broadcastToDashboard({
        type: "agent.upgrade.progress",
        machine_id: machineId,
        data: payload,
      });
      break;

    case MSG_TYPES.SECURITY_PROGRESS: {
      // Relay the Lynis audit progress (live console of the Security tab).
      // BUGS-R0 2c — also kept on the running audit task, so a page that comes
      // back gets the lines so far (agent 0.3.0 sends no request_id here: the
      // lynis lock guarantees a single running audit per machine).
      const p = await (typeof payload?.request_id === "string" && payload.request_id
        ? appendTaskProgressByRequest(machineId, payload.request_id, payload?.line, payload?.percent, undefined, payload?.offset)
        : appendTaskProgress(machineId, "SECURITY_AUDIT", payload?.line, payload?.percent)
      ).catch((err) => {
        console.error("[Tasks] progress update failed:", err);
        return null;
      });
      if (p && !p.fresh) break; // UPD-2a — replayed / after the end
      broadcastToDashboard({
        type: "security.audit.progress",
        machine_id: machineId,
        data: { ...payload, task_id: p?.taskId ?? null },
      });
      break;
    }

    case MSG_TYPES.TASK_PROGRESS: {
      // BUGS-R0 3b — a transient task's output (package install/remove,
      // installers, sysctl, script), always with its request id.
      if (typeof payload?.request_id !== "string" || !payload.request_id) break;
      const p = await appendTaskProgressByRequest(machineId, payload.request_id, payload?.line, payload?.percent, undefined, payload?.offset).catch((err) => {
        console.error("[Tasks] progress update failed:", err);
        return null;
      });
      if (p && !p.fresh) break; // UPD-2a — replayed / after the end
      const taskId = p?.taskId ?? null;
      broadcastToDashboard({
        type: "task.progress",
        machine_id: machineId,
        data: {
          request_id: payload.request_id,
          action_id: typeof payload.action_id === "string" ? payload.action_id : null,
          line: typeof payload.line === "string" ? payload.line.slice(0, 2000) : "",
          percent: typeof payload.percent === "number" ? payload.percent : null,
          task_id: taskId,
        },
      });
      break;
    }

    case MSG_TYPES.TOOLS_INVENTORY:
      // BUGS-R0 2d — the agent's tool inventory feeds the known state (MachineTool).
      await recordToolsInventory(machineId, payload).catch((err) => console.error("[Tools] inventory failed:", err));
      broadcastToDashboard({ type: "machine.tools", machine_id: machineId, data: {} });
      break;

    default:
      console.warn(`[WS] Unknown message type: ${type}`);
  }
}

async function handleActionResponse(
  machineId: string,
  payload: any
): Promise<void> {
  // Read BEFORE resolving the wait (the install flow then forgets the id).
  const ownLynisInstall = isLynisInstallRequest(payload.request_id);

  // BUGS-R0 2c — a package install/remove task is closed BEFORE its waiters
  // wake up (the Lynis install chains apt tasks: the lock must be free).
  // BUGS-R0 3b — a specialized installer's TOOL_INSTALL task (apt lock), same order.
  // The screens follow it over WS (`tool.result`), not through a long HTTP wait.
  await relayLockedActionResponse(machineId, payload, {
    finishTask: (requestId, outcome) => finishTask(requestId, outcome),
    broadcast: broadcastToDashboard,
  }).catch((err) => console.error("[Tasks] installer task close failed:", err));
  const packageOutcome = await relayPackageResponse(machineId, payload, {
    broadcast: broadcastToDashboard,
    finishTask: (requestId, outcome) => finishTask(requestId, outcome),
  });
  // UPD-2d — apt diagnosis / repair: closed before the waiters (apt lock);
  // a successful repair re-checks the list.
  const aptOutcome = await relayAptMaintenanceResponse(machineId, payload, {
    broadcast: broadcastToDashboard,
    finishTask: (requestId, outcome) => finishTask(requestId, outcome),
    onRepaired: (id) => recheckAfterUpdate(id, packageCheckDeps),
  }).catch((err) => {
    console.error("[Apt] maintenance relay failed:", err);
    return undefined;
  });

  // UPD-2e — a task's needrestart scan kept with the machine; the services
  // restart task closed (its own lock) before the waiters.
  const restartOutcome = await relayNeedRestart(machineId, payload, {
    broadcast: broadcastToDashboard,
    finishTask: (requestId, outcome) => finishTask(requestId, outcome),
    saveState: saveNeedRestartState,
  }).catch((err) => {
    console.error("[NeedRestart] relay failed:", err);
    return undefined;
  });

  // Resolve the promise if someone is waiting for this response
  if (payload.request_id) {
    resolveResponse(payload.request_id, payload);
  }

  // BUGS-R0 2e — keep the last health / certificate answer for the machine page.
  recordSignalFromResponse(machineId, payload);

  // Security audit (async dispatch): a success is persisted (history, posture
  // alerts) and broadcast as security.audit.result; a failure is broadcast as
  // security.audit.failed with a stable code (BUGS-R0 2a). The Security tab
  // waits for either over WS — no long HTTP request, hence no 504.
  relaySecurityAuditResponse(machineId, payload, {
    broadcast: broadcastToDashboard,
    record: recordSecurityScan,
    recordLynis: (id, s) => recordToolState(id, "lynis", s),
    finishTask: (requestId, outcome) => finishTask(requestId, outcome),
  });

  // BUGS-R0 2b — lynis installed / removed through Nexus (any screen). The
  // Security tab's own install records the state itself (with the version).
  const lynisChange = ownLynisInstall ? null : lynisStateFromPackageAction(payload);
  if (lynisChange) {
    recordToolState(machineId, "lynis", lynisChange).catch((err) =>
      console.error("[Security] lynis state update failed:", err)
    );
  }

  // System update (BUGS-R0 3a): the real outcome is in the data (agent 0.3.0
  // answers success:true even when apt failed) — relayed as update.result, and
  // used for the audit log and the failure counter.
  const updateOutcome = relayUpdateResponse(machineId, payload, {
    broadcast: broadcastToDashboard,
    finishTask: (requestId, outcome) => finishTask(requestId, outcome),
    // internal start (no user): the list re-check after a successful update
    onSucceeded: (id) => recheckAfterUpdate(id, packageCheckDeps),
  });
  const succeeded = updateOutcome ?? packageOutcome?.success ?? aptOutcome?.success ?? restartOutcome?.success ?? payload.success;

  const action = succeeded ? "ACTION_COMPLETE" : "ACTION_FAILED";

  // Increment the Prometheus counters
  if (!succeeded) {
    actionsFailed.inc();
  }

  // Do not audit the completion of an internal dispatch (alert-engine probes):
  // symmetric to the ACTION_REQUEST skip on the dispatcher side.
  if (consumeInternalRequest(payload.request_id)) {
    return;
  }

  await prisma.auditLog.create({
    data: {
      action,
      resource: "machine",
      resourceId: machineId,
      machineId,
      details: redactSensitive({
        request_id: payload.request_id,
        action_id: payload.action_id,
        success: succeeded,
        error: payload.error ?? (updateOutcome === false ? payload.data?.error_output : undefined),
      }),
    },
  });
}
