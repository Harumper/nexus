// ACTION-STATUS — HTTP status of a failed action, the same on every route:
//   503 AGENT_NOT_CONNECTED : nothing was sent, the agent has no established
//                             session (retry later)
//   502 ACTION_FAILED       : the agent answered success:false; `error` is the
//                             agent's message, verbatim
//   408 ACTION_TIMEOUT      : no answer from the agent within the delay
//   409 AGENT_UNSUPPORTED   : nothing was sent, the agent is older than
//                             MIN_AGENT_VERSION (update the agent first; RELEASE-R1)
//   400                     : any other refusal before sending (RBAC,
//                             privileged action, critical protection…)
// The body always carries `error` (the UI shows it as is) and, except for the
// plain 400, a stable `code`. The not-connected message is unchanged: the UI
// matches it (FirewallTab, AgentUpgradeDialog).

import type { FastifyReply } from "fastify";
import { ActionTimeoutError, AgentActionError } from "./action-response.js";

export const AGENT_NOT_CONNECTED = "AGENT_NOT_CONNECTED";
export const AGENT_UNSUPPORTED = "AGENT_UNSUPPORTED";

export function sendAgentNotConnected(reply: FastifyReply, error = "Agent is not connected") {
  return reply.code(503).send({ success: false, code: AGENT_NOT_CONNECTED, error });
}

// A dispatchAction() refusal (nothing sent).
export function sendDispatchError(reply: FastifyReply, result: { error?: string; code?: string }) {
  if (result.code === AGENT_NOT_CONNECTED) return sendAgentNotConnected(reply, result.error);
  if (result.code === AGENT_UNSUPPORTED) {
    return reply.code(409).send({ success: false, code: AGENT_UNSUPPORTED, error: result.error });
  }
  // SEC-CRIT — critical-machine refusal: still 400, with a stable code
  if (result.code === "CRITICAL_PROTECTED") return reply.code(400).send({ success: false, code: result.code, error: result.error });
  return reply.code(400).send({ error: result.error });
}

// A waitForResponse() rejection. Anything else is rethrown (→ 500).
export function sendActionWaitError(reply: FastifyReply, err: unknown) {
  if (err instanceof AgentActionError) {
    return reply.code(502).send({ success: false, code: err.code, error: err.message });
  }
  if (err instanceof ActionTimeoutError) {
    return reply.code(408).send({ success: false, code: err.code, error: err.message });
  }
  throw err;
}
