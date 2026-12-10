import { useCallback, useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { api } from "../services/api";
import { getErrorMessage } from "../services/errors";
import { busyAptKind } from "../services/package-task";
import { requestEventOwner } from "../services/request-owner";
import {
  TOOL_CLIENT_TIMEOUT_MS,
  TOOL_TASK_KIND,
  expiredToolResult,
  followableBusyTask,
  toolTaskAction,
  type ToolResultEvent,
} from "../services/tool-task";
import { isReplayable, isTaskResultSeen, markTaskResultSeen, toolResultFromTask, type ReplayMeta } from "../services/task-replay";
import { useWebSocket } from "./useWebSocket";
import type { WSDashboardMessage } from "../types";

// BUGS-R0 3b — follows a specialized installer's TOOL_INSTALL task (see
// services/tool-task.ts): started through the async route, outcome = the
// agent's answer (`tool.result`) matched by request_id, found again when the
// screen comes back while it runs. `onDone` gets the REAL outcome (also after
// an expiry: success false) — and, with `meta`, the outcome of this screen's
// task that finished while the screen was not shown (once per browser tab,
// services/task-replay.ts). `start` throws what the start refused (409 of
// another apt task, 403…), except a running task of this screen, which it follows.

export interface ToolTaskState {
  /** The action running on this machine for this screen, else null. */
  running: string | null;
  /** The task's last output line (live). */
  lastLine: string;
  start: (actionId: string, params?: Record<string, unknown>) => Promise<void>;
}

export function useToolTask(
  machineId: string,
  actionIds: readonly string[],
  onDone: (ev: ToolResultEvent, meta?: ReplayMeta) => void,
  expiredMessage: string,
): ToolTaskState {
  const [running, setRunning] = useState<string | null>(null);
  const [lastLine, setLastLine] = useState("");
  const runningRef = useRef<string | null>(null);
  const requestIdRef = useRef<string | null>(null);
  const pendingRef = useRef<WSDashboardMessage[]>([]);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const expiredRef = useRef(expiredMessage);
  expiredRef.current = expiredMessage;
  const idsKey = actionIds.join(",");

  const follow = useCallback((actionId: string, requestId: string | null) => {
    runningRef.current = actionId;
    requestIdRef.current = requestId;
    setRunning(actionId);
    setLastLine("");
  }, []);

  const finish = useCallback((ev: ToolResultEvent) => {
    if (!runningRef.current) return;
    markTaskResultSeen(ev.request_id ?? requestIdRef.current);
    runningRef.current = null;
    requestIdRef.current = null;
    pendingRef.current = [];
    setRunning(null);
    setLastLine("");
    onDoneRef.current(ev);
  }, []);

  const handleWs = useCallback(
    (msg: WSDashboardMessage) => {
      if (msg.machine_id !== machineId || !runningRef.current) return;
      const d = (msg.data ?? {}) as { request_id?: unknown; status?: unknown; line?: unknown };
      if (msg.type === "tool.result") {
        const owner = requestEventOwner(d.request_id, requestIdRef.current);
        if (owner === "pending") pendingRef.current.push(msg);
        else if (owner === "mine") finish(msg.data as ToolResultEvent);
      } else if (msg.type === "task.progress") {
        if (typeof d.request_id === "string" && d.request_id === requestIdRef.current && typeof d.line === "string" && d.line && d.line !== "Done.") {
          setLastLine(d.line);
        }
      } else if (msg.type === "task.updated") {
        if (d.status === "EXPIRED" && typeof d.request_id === "string" && d.request_id === requestIdRef.current) {
          finish(expiredToolResult(d.request_id, runningRef.current, expiredMessage));
        }
      }
    },
    [machineId, finish, expiredMessage],
  );
  const { connected } = useWebSocket({ onMessage: handleWs });
  const connectedRef = useRef(false);
  connectedRef.current = connected;

  // Coming back: this screen's installer still running on the machine.
  useEffect(() => {
    let cancelled = false;
    runningRef.current = null;
    requestIdRef.current = null;
    setRunning(null);
    api
      .currentTask(machineId, TOOL_TASK_KIND)
      .then(async ({ task }) => {
        const ids = idsKey.split(",");
        const actionId = toolTaskAction(task);
        if (cancelled || runningRef.current) return;
        if (task && actionId && ids.includes(actionId)) {
          follow(actionId, task.requestId);
          return;
        }
        // nothing running: this screen's task that finished while it was not shown
        const { task: done } = await api.latestTask(machineId, TOOL_TASK_KIND, "finished");
        if (cancelled || runningRef.current || !isReplayable(done, Date.now(), isTaskResultSeen)) return;
        const ev = toolResultFromTask(done, ids, expiredRef.current);
        if (!ev) return;
        markTaskResultSeen(done.requestId);
        onDoneRef.current(ev, { finishedAt: done.finishedAt });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      // unmounted / other machine: this instance stops following (a socket
      // closing late must not report the outcome a second time)
      runningRef.current = null;
      requestIdRef.current = null;
    };
  }, [machineId, idsKey, follow]);

  // A task that never answers (backend restarted…): stop waiting.
  useEffect(() => {
    if (!running) return;
    const id = setTimeout(() => {
      if (runningRef.current) finish(expiredToolResult(requestIdRef.current, runningRef.current, expiredMessage));
    }, TOOL_CLIENT_TIMEOUT_MS);
    return () => clearTimeout(id);
  }, [running, finish, expiredMessage]);

  const start = useCallback(
    async (actionId: string, params: Record<string, unknown> = {}) => {
      if (runningRef.current) return;
      pendingRef.current = [];
      follow(actionId, null);
      // listen before starting: a fast answer must not be lost
      const until = Date.now() + 5_000;
      while (!connectedRef.current && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
      try {
        const res = await api.startToolAction(machineId, actionId, params);
        requestIdRef.current = res.request_id;
        const pending = pendingRef.current;
        pendingRef.current = [];
        for (const msg of pending) {
          if (requestEventOwner((msg.data as { request_id?: unknown })?.request_id, res.request_id) === "mine") finish(msg.data as ToolResultEvent);
        }
      } catch (err) {
        const mine = followableBusyTask(err, idsKey.split(","));
        if (mine) {
          // this screen's action already running (another tab / user): follow it
          const pending = pendingRef.current;
          pendingRef.current = [];
          follow(mine.actionId, mine.requestId);
          for (const msg of pending) {
            if (requestEventOwner((msg.data as { request_id?: unknown })?.request_id, mine.requestId) === "mine") finish(msg.data as ToolResultEvent);
          }
          return;
        }
        runningRef.current = null;
        requestIdRef.current = null;
        setRunning(null);
        throw err;
      }
    },
    [machineId, idsKey, follow, finish],
  );

  return { running, lastLine, start };
}

/** The message of a refused start: another apt task running (localized), else the API error. */
export function toolStartError(err: unknown, t: TFunction, fallback: string): string {
  const busy = busyAptKind(err);
  if (busy !== null) return t("packages:aptBusy", { kind: t(`packages:taskKinds.${busy}`, { defaultValue: busy }) });
  return getErrorMessage(err, fallback);
}
