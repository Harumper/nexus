import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { RefreshCw, Loader2, RotateCcw, CheckCircle2, XCircle, ShieldAlert } from "lucide-react";
import { api } from "../services/api";
import { getErrorMessage } from "../services/errors";
import { useWebSocket } from "../hooks/useWebSocket";
import { useAuth } from "../hooks/useAuth";
import { hasOperatorRights } from "../services/roles";
import { useConfirm } from "./ui/useConfirm";
import { formatDateTime, NO_SECONDS } from "../lib/format";
import { runningAptTaskFrom } from "../services/update-result";
import {
  needRestartWorthShowing,
  rebootProposed,
  restartableUnits,
  restartResultFrom,
  type NeedRestartView,
  type RestartResult,
} from "../services/needrestart";
import type { MachineTaskView, WSDashboardMessage } from "../types";

// UPD-2e — services still running old code after an update. Nexus restarts
// only what the agent allows (the others wait for a reboot, with the reason),
// behind a confirmation; a reboot is proposed when only a reboot helps.

export default function NeedRestartPanel({
  machineId,
  machineName,
  legacyRestart,
  onReboot,
}: {
  machineId: string;
  machineName: string;
  /** an agent before 0.5.0: the update result's list (display only) */
  legacyRestart?: string[];
  onReboot?: () => void;
}) {
  const { t } = useTranslation(["updatePanel", "common"]);
  const { user } = useAuth();
  const canRestart = hasOperatorRights(user?.role);
  const { confirm, ConfirmDialogElement } = useConfirm();
  const [view, setView] = useState<NeedRestartView | null>(null);
  const [rid, setRid] = useState<string | null>(null);
  const [result, setResult] = useState<RestartResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ridRef = useRef<string | null>(null);
  ridRef.current = rid;

  const load = useCallback(() => {
    api.getNeedRestart(machineId).then(setView).catch(() => undefined);
  }, [machineId]);

  useEffect(() => {
    let off = false;
    load();
    api.currentTask(machineId, "SERVICES_RESTART").then((r) => {
      if (!off && r.task?.status === "RUNNING") setRid(r.task.requestId);
    }).catch(() => undefined);
    return () => {
      off = true;
    };
  }, [machineId, load]);

  const onMessage = useCallback(
    (msg: WSDashboardMessage) => {
      if (msg.machine_id !== machineId) return;
      const d = (msg.data ?? {}) as Record<string, unknown>;
      if (msg.type === "services.restart.result") {
        if (!ridRef.current || d.request_id !== ridRef.current) return;
        setRid(null);
        setResult(restartResultFrom(d));
        load();
      } else if (msg.type === "machine.needrestart" || msg.type === "machine.status") {
        load(); // a task's scan, or a heartbeat (reboot required)
      } else if (msg.type === "task.updated" && d.status === "EXPIRED" && d.request_id === ridRef.current) {
        setRid(null);
      }
    },
    [machineId, load],
  );
  useWebSocket({ onMessage });

  const units = restartableUnits(view);
  const critical = (view?.services ?? []).filter((s) => s.critical).map((s) => s.unit);
  const state = view?.state ?? null;

  const restart = async () => {
    const ok = await confirm({
      title: t("needrestart.confirm.title", { name: machineName }),
      description: (
        <span className="space-y-2 block">
          <span className="block">{t("needrestart.confirm.body")}</span>
          <span className="block font-mono text-xs break-words">{units.join(" ")}</span>
        </span>
      ),
      confirmLabel: t("needrestart.confirm.confirm"),
      variant: "warning",
    });
    if (!ok) return;
    setError(null);
    setResult(null);
    try {
      const r = await api.restartOutdatedServices(machineId, units);
      setRid(r.request_id);
    } catch (err) {
      const running = runningAptTaskFrom<MachineTaskView>(err);
      if (running) setRid(running.requestId);
      else setError(getErrorMessage(err, t("common:errors.generic")));
    }
  };

  // an agent before 0.5.0: only the update's list, nothing to act on
  if (!state && (legacyRestart?.length ?? 0) > 0 && !view?.rebootRequired) {
    return (
      <div role="status" className="rounded-lg border border-border bg-elevated px-4 py-3 text-sm space-y-1.5" data-testid="needrestart">
        <p className="text-foreground">{t("result.restartTitle", { count: legacyRestart!.length })}</p>
        <p className="font-mono text-xs break-words">{legacyRestart!.join(" ")}</p>
        <p className="text-xs text-muted-foreground">{t("result.restartHint")}</p>
      </div>
    );
  }
  if (!needRestartWorthShowing(view) && !rid && !result) return null;

  return (
    <section className="rounded-lg border border-border bg-elevated px-4 py-3 text-sm space-y-2" data-testid="needrestart">
      <div className="flex items-center gap-2 flex-wrap">
        <RefreshCw className="w-4 h-4 text-muted-foreground" />
        <h3 className="text-sm font-semibold text-foreground">{t("needrestart.title")}</h3>
        {state?.at && <span className="text-xs text-muted-foreground">{t("needrestart.at", { date: formatDateTime(state.at, NO_SECONDS) })}</span>}
      </div>

      {units.length > 0 && (
        <div className="space-y-1.5" data-testid="needrestart-services">
          <p className="text-foreground">{t("needrestart.services", { count: units.length })}</p>
          <p className="font-mono text-xs break-words">{units.join(" ")}</p>
          {canRestart && (
            <button
              onClick={restart}
              disabled={!!rid}
              data-testid="needrestart-restart"
              className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-50"
            >
              {rid ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              {rid ? t("needrestart.restarting") : t("needrestart.restart", { count: units.length })}
            </button>
          )}
        </div>
      )}
      {critical.length > 0 && (
        <p className="flex items-start gap-1.5 text-xs" style={{ color: "var(--nx-warning)" }} data-testid="needrestart-critical">
          <ShieldAlert className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          {t("needrestart.critical", { count: critical.length, units: critical.join(" ") })}
        </p>
      )}

      {(state?.deferred.length ?? 0) > 0 && (
        <div className="space-y-1" data-testid="needrestart-deferred">
          <p className="text-foreground">{t("needrestart.deferred", { count: state!.deferred.length })}</p>
          <ul className="text-xs space-y-0.5">
            {state!.deferred.map((d) => (
              <li key={d.unit}>
                <span className="font-mono">{d.unit}</span> — <span className="text-muted-foreground">{t(`needrestart.reason.${d.reason}`)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {rebootProposed(view) && (
        <div className="space-y-1.5 rounded-md border px-3 py-2" style={{ borderColor: "var(--nx-warning)" }} data-testid="needrestart-reboot">
          <p className="flex items-center gap-1.5 text-foreground">
            <RotateCcw className="w-3.5 h-3.5" style={{ color: "var(--nx-warning)" }} />
            {t("needrestart.reboot.title")}
          </p>
          <ul className="text-xs text-muted-foreground list-disc ps-5">
            {(view!.rebootReasons.includes("kernel") || state?.kernel) && (
              <li>
                {state?.kernel_running && state?.kernel_expected
                  ? t("needrestart.reboot.kernelVersions", { running: state.kernel_running, expected: state.kernel_expected })
                  : t("needrestart.reboot.kernel")}
              </li>
            )}
            {(view!.rebootReasons.includes("services") || (state?.deferred.length ?? 0) > 0) && <li>{t("needrestart.reboot.services")}</li>}
            {view!.rebootReasons.includes("system") && <li>{t("needrestart.reboot.system")}</li>}
          </ul>
          {view!.isCritical ? (
            <p className="text-xs" style={{ color: "var(--nx-warning)" }} data-testid="needrestart-reboot-critical">
              {t("needrestart.reboot.criticalMachine")}
            </p>
          ) : (
            canRestart &&
            onReboot && (
              <button
                onClick={onReboot}
                data-testid="needrestart-reboot-button"
                className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs hover:bg-muted"
                style={{ borderColor: "var(--nx-warning)", color: "var(--nx-warning)" }}
              >
                <RotateCcw className="w-3.5 h-3.5" />
                {t("needrestart.reboot.button")}
              </button>
            )
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {result && (
        <div role={result.success ? "status" : "alert"} className="space-y-1 text-xs" data-testid="needrestart-result">
          <p className={`flex items-center gap-1.5 ${result.success ? "text-emerald-400" : "text-destructive"}`}>
            {result.success ? <CheckCircle2 className="w-3.5 h-3.5" /> : <XCircle className="w-3.5 h-3.5" />}
            {result.success ? t("needrestart.done", { count: result.restarted.length }) : t(`needrestart.errors.${result.code ?? "RESTART_FAILED"}`)}
          </p>
          {result.failed.map((f) => (
            <p key={f.unit} className="font-mono text-muted-foreground break-words">
              {f.unit}: {f.error}
            </p>
          ))}
          {result.skipped.length > 0 && <p className="text-muted-foreground">{t("needrestart.skipped", { units: result.skipped.join(" ") })}</p>}
          {!result.success && result.code === "REFUSED_UNIT" && result.error && <p className="font-mono text-muted-foreground break-words">{result.error}</p>}
        </div>
      )}
      {ConfirmDialogElement}
    </section>
  );
}
