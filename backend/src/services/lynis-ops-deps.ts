// BUGS-R0 2b — the real dependencies of the Lynis operations (services/lynis-ops.ts).
// Kept out of routes/security.ts: the route never waits on the agent itself.
import { dispatchAction } from "./action-dispatcher.js";
import { waitForResponse } from "./action-response.js";
import { broadcastToDashboard } from "../websocket/dashboard.js";
import { recordToolState } from "./machine-tools.js";
import type { LynisOpsDeps } from "./lynis-ops.js";
import { startTaskedAction } from "./task-dispatch.js";
import { startPackageCheck } from "./package-check.js";
import { packageCheckDeps } from "./package-check-deps.js";

export const lynisDeps: LynisOpsDeps = {
  dispatch: dispatchAction,
  wait: waitForResponse,
  record: (machineId, s) => recordToolState(machineId, "lynis", s),
  broadcast: broadcastToDashboard,
  startInstall: (machineId, user) => startTaskedAction(machineId, "package.install", { packages: ["lynis"] }, user),
  // resolves once the check ended (its `done`), so the retry finds the apt lock free
  refreshIndex: async (machineId, user) => {
    const started = await startPackageCheck(machineId, user, packageCheckDeps);
    if (started.ok) await started.done;
    return started;
  },
};
