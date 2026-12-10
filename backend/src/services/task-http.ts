import type { FastifyReply } from "fastify";
import { sendDispatchError } from "./action-http-status.js";
import { toPublicTask } from "./machine-tasks.js";
import type { StartedTask } from "./task-dispatch.js";

// BUGS-R0 2c — the HTTP answer of a task that did not start.
export function sendTaskNotStarted(reply: FastifyReply, started: Exclude<StartedTask, { ok: true }>) {
  if (started.reason === "busy") {
    return reply.code(409).send({
      success: false,
      code: "TASK_RUNNING",
      error: `A task (${started.running.kind}) is already running on this machine`,
      task: toPublicTask(started.running, { log: true }),
    });
  }
  if (started.reason === "not_found") return reply.code(404).send({ success: false, error: "Machine not found" });
  if (started.reason === "invalid") return reply.code(400).send({ success: false, code: "INVALID_PARAMS", error: started.error });
  return sendDispatchError(reply, started.refusal);
}
