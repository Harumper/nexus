// BUGS-R0 2b — the real dependencies of the Lynis operations (services/lynis-ops.ts).
// Kept out of routes/security.ts: the route never waits on the agent itself.
import { dispatchAction } from "./action-dispatcher.js";
import { waitForResponse } from "./action-response.js";
import { broadcastToDashboard } from "../websocket/dashboard.js";
import { recordToolState } from "./machine-tools.js";
import type { LynisOpsDeps } from "./lynis-ops.js";

export const lynisDeps: LynisOpsDeps = {
  dispatch: dispatchAction,
  wait: waitForResponse,
  record: (machineId, s) => recordToolState(machineId, "lynis", s),
  broadcast: broadcastToDashboard,
};
