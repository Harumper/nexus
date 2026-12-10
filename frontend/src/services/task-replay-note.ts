// The toast option of an outcome replayed when its screen comes back (see
// task-replay.ts) — kept apart so task-replay.ts stays pure (no i18n import).
import i18n from "../i18n";
import { formatTime } from "../lib/format";
import type { ReplayMeta } from "./task-replay";

/** `{ description: "Finished while you were away, at 14:32" }` for a replay, else undefined. */
export function replayToastOptions(meta: ReplayMeta | undefined): { description: string } | undefined {
  if (!meta) return undefined;
  return { description: i18n.t("common:tasks.finishedAway", { time: formatTime(meta.finishedAt, { hour: "2-digit", minute: "2-digit" }) }) };
}
