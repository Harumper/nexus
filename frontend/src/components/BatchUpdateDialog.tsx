import { useState, useCallback, useRef } from "react";
import { X, Download, Shield, Loader2, CheckCircle2, XCircle, MinusCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useWebSocket } from "../hooks/useWebSocket";
import type { Machine, WSDashboardMessage } from "../types";
import { api } from "../services/api";
import { getErrorMessage } from "../services/errors";
import { requestEventOwner } from "../services/request-owner";
import { UPDATE_WS_WAIT_MS, updateFailureKey, type UpdateResultEvent } from "../services/update-result";

interface Props {
  machines: Machine[];
  onClose: () => void;
}

interface MachineProgress {
  status: "pending" | "updating" | "success" | "error" | "skipped";
  percent: number;
  line: string;
}

export default function BatchUpdateDialog({ machines, onClose }: Props) {
  const { t } = useTranslation(["batchUpdate", "updatePanel", "common"]);
  const [running, setRunning] = useState(false);
  const [securityOnly, setSecurityOnly] = useState(false);
  const [progress, setProgress] = useState<Record<string, MachineProgress>>({});
  const [result, setResult] = useState<{
    dispatched: number;
    failed: number;
    skipped: number;
  } | null>(null);

  const onlineMachines = machines.filter((m) => m.status === "ONLINE");

  // BUGS-R0 3a — a machine's outcome comes from update.result (the agent's
  // REAL answer), never from the 100 % progress line, which the agent sends even
  // when apt fails. Matched by the request_id the batch returned per machine;
  // results arriving before that reply are kept and replayed.
  const requestIdsRef = useRef<Record<string, string>>({});
  const idsKnownRef = useRef(false);
  const pendingRef = useRef<WSDashboardMessage[]>([]);

  const applyResult = useCallback(
    (machineId: string, ev: UpdateResultEvent) => {
      const line = ev.success
        ? t("updatePanel:result.done", { count: ev.package_count })
        : t(`updatePanel:${updateFailureKey(ev.code)}`, { error: ev.error || "" }) +
          (ev.dpkg_incomplete ? " — sudo dpkg --configure -a" : "");
      setProgress((prev) => ({
        ...prev,
        [machineId]: { status: ev.success ? "success" : "error", percent: 100, line },
      }));
    },
    [t]
  );

  const handleResult = useCallback(
    (msg: WSDashboardMessage) => {
      const machineId = msg.machine_id!;
      const own = requestIdsRef.current[machineId] ?? null;
      const owner = idsKnownRef.current
        ? requestEventOwner((msg.data as { request_id?: unknown })?.request_id, own ?? "")
        : "pending";
      if (owner === "pending") pendingRef.current.push(msg);
      else if (owner === "mine") applyResult(machineId, msg.data as UpdateResultEvent);
    },
    [applyResult]
  );

  // WebSocket for streaming
  const handleWsMessage = useCallback(
    (msg: WSDashboardMessage) => {
      if (msg.type === "update.progress" && msg.machine_id) {
        setProgress((prev) => {
          const cur = prev[msg.machine_id!];
          // a finished / skipped machine keeps its outcome
          if (cur?.status === "success" || cur?.status === "error" || cur?.status === "skipped") return prev;
          return {
            ...prev,
            [msg.machine_id!]: {
              status: "updating",
              percent: msg.data?.percent || 0,
              line: msg.data?.line || "",
            },
          };
        });
      } else if (msg.type === "update.result" && msg.machine_id) {
        handleResult(msg);
      }
    },
    [handleResult]
  );

  const { connected } = useWebSocket({ onMessage: handleWsMessage, enabled: running });

  // BUGS-R0 2c-2 — each machine runs its own SYSTEM_UPDATE task on the backend:
  // closing this dialog stops nothing (each machine's Updates tab follows it).
  const connectedRef = useRef(false);
  connectedRef.current = connected;

  const startBatch = async () => {
    requestIdsRef.current = {};
    idsKnownRef.current = false;
    pendingRef.current = [];
    setRunning(true);
    setResult(null);

    // Initialize progress
    const initial: Record<string, MachineProgress> = {};
    for (const m of onlineMachines) {
      initial[m.id] = { status: "pending", percent: 0, line: t("pending") };
    }
    setProgress(initial);

    // Dispatch once our WebSocket listens (a fast failure must not be lost),
    // at most UPDATE_WS_WAIT_MS.
    const until = Date.now() + UPDATE_WS_WAIT_MS;
    while (!connectedRef.current && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 100));
    }

    try {
      // One task per machine (/api/bulk/dispatch); a machine already running an
      // apt task is skipped, with the reason.
      const data = await api.bulkDispatch({
        action_id: securityOnly ? "system.update_security" : "system.update",
        machineIds: onlineMachines.map((m) => m.id),
      });
      const results = data.results ?? [];
      for (const r of results) {
        if (r.success && r.requestId) requestIdsRef.current[r.machineId] = r.requestId;
      }
      idsKnownRef.current = true;
      const pending = pendingRef.current;
      pendingRef.current = [];
      for (const msg of pending) handleResult(msg);
      setResult({
        dispatched: results.filter((r) => r.success).length,
        failed: results.filter((r) => !r.success && !r.skipped).length,
        skipped: results.filter((r) => r.skipped).length,
      });
      for (const r of results) {
        if (r.success) continue;
        const line = r.code === "TASK_RUNNING" ? t("skippedAptBusy") : r.error || t("common:errors.generic");
        setProgress((prev) => ({
          ...prev,
          [r.machineId]: { status: r.skipped ? "skipped" : "error", percent: 0, line },
        }));
      }
    } catch (err) {
      idsKnownRef.current = true;
      setResult({ dispatched: 0, failed: onlineMachines.length, skipped: 0 });
      const line = getErrorMessage(err, t("common:errors.generic"));
      setProgress((prev) => {
        const next = { ...prev };
        for (const m of onlineMachines) next[m.id] = { status: "error", percent: 0, line };
        return next;
      });
    }
  };

  const allDone =
    running &&
    Object.values(progress).every(
      (p) => p.status === "success" || p.status === "error" || p.status === "skipped"
    );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div className="relative w-full max-w-2xl bg-card border border-border rounded-xl shadow-2xl max-h-[80vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between p-6 border-b border-border shrink-0">
          <h2 className="text-lg font-semibold text-foreground">
            {t("title")}
          </h2>
          <button
            onClick={onClose}
            className="p-1 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content */}
        <div className="p-6 space-y-4 overflow-y-auto flex-1">
          {!running ? (
            <>
              <p className="text-sm text-muted-foreground">
                {t("eligibleCount", { count: onlineMachines.length })}
              </p>

              <div className="space-y-2 max-h-48 overflow-y-auto">
                {onlineMachines.map((m) => (
                  <div
                    key={m.id}
                    className="flex items-center gap-3 px-3 py-2 rounded-lg bg-muted"
                  >
                    <span className="w-2 h-2 rounded-full bg-emerald-400" />
                    <span className="text-sm text-foreground">{m.name}</span>
                    <span className="text-xs text-muted-foreground">
                      {m.hostname}
                    </span>
                  </div>
                ))}
              </div>

              {onlineMachines.length === 0 && (
                <div className="text-center py-8 text-sm text-muted-foreground">
                  {t("noEligible")}
                </div>
              )}

              {/* Options */}
              <div className="flex items-center gap-3">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={securityOnly}
                    onChange={(e) => setSecurityOnly(e.target.checked)}
                    className="rounded border-border"
                  />
                  <span className="text-sm text-foreground">
                    {t("securityOnly")}
                  </span>
                </label>
              </div>
            </>
          ) : (
            <>
              {/* Per-machine progress */}
              <div className="space-y-3">
                {onlineMachines.map((m) => {
                  const p = progress[m.id];
                  return (
                    <div key={m.id} className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          {p?.status === "success" && (
                            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                          )}
                          {p?.status === "error" && (
                            <XCircle className="w-4 h-4 text-destructive" />
                          )}
                          {p?.status === "updating" && (
                            <Loader2 className="w-4 h-4 text-primary animate-spin" />
                          )}
                          {p?.status === "skipped" && (
                            <MinusCircle className="w-4 h-4 text-muted-foreground" />
                          )}
                          {p?.status === "pending" && (
                            <div className="w-4 h-4 rounded-full border-2 border-muted-foreground/30" />
                          )}
                          <span className="text-sm font-medium text-foreground">
                            {m.name}
                          </span>
                        </div>
                        <span className="text-xs text-muted-foreground">
                          {p?.percent || 0}%
                        </span>
                      </div>
                      <div className="w-full h-1.5 rounded-full bg-muted overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all duration-300 ${
                            p?.status === "error"
                              ? "bg-destructive"
                              : p?.status === "success"
                                ? "bg-emerald-500"
                                : "bg-primary"
                          }`}
                          style={{ width: `${p?.percent || 0}%` }}
                        />
                      </div>
                      {p?.line && (
                        <p
                          className={`text-[10px] ${p.status === "error" ? "text-destructive" : "text-muted-foreground truncate"}`}
                          title={p.line}
                        >
                          {p.line}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>

              {result && (
                <div className="rounded-lg bg-muted px-4 py-3 text-sm text-muted-foreground">
                  {t("resultWithSkipped", { dispatched: result.dispatched, failed: result.failed, skipped: result.skipped })}
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="p-6 border-t border-border shrink-0 flex gap-3">
          {!running ? (
            <>
              <button
                onClick={onClose}
                className="flex-1 rounded-lg border border-border px-4 py-2.5 text-sm font-medium text-foreground hover:bg-muted transition-colors"
              >
                {t("common:actions.cancel")}
              </button>
              <button
                onClick={startBatch}
                disabled={onlineMachines.length === 0}
                className="flex-1 inline-flex items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 transition-colors"
              >
                {securityOnly ? (
                  <Shield className="w-4 h-4" />
                ) : (
                  <Download className="w-4 h-4" />
                )}
                {t("start")}
              </button>
            </>
          ) : (
            <div className="w-full space-y-2">
              {!allDone && <p className="text-xs text-muted-foreground text-center">{t("closeKeepsRunning")}</p>}
              <button
                onClick={onClose}
                className="w-full rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 transition-colors"
              >
                {allDone ? t("common:actions.close") : t("closeWhileRunning")}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
