// BUGS-R0 2c-2 — the real dependencies of the package check (services/package-check.ts).
import { dispatchAction } from "./action-dispatcher.js";
import { waitForResponse } from "./action-response.js";
import { broadcastToDashboard } from "../websocket/dashboard.js";
import { finishTask } from "./machine-tasks.js";
import { startTaskedAction } from "./task-dispatch.js";
import type { PackageCheckDeps } from "./package-check.js";
import { evaluateUpdateAlerts } from "./alert-engine.js";

export const packageCheckDeps: PackageCheckDeps = {
  start: startTaskedAction,
  dispatch: dispatchAction,
  wait: waitForResponse,
  finish: finishTask,
  broadcast: broadcastToDashboard,
  // UPD-2b — the alert follows the new counts at once
  afterCheck: (machineId) => evaluateUpdateAlerts([machineId]),
};
