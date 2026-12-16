import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Stethoscope, Loader2, Lock, Wrench, CheckCircle2, XCircle, AlertTriangle } from "lucide-react";
import { api } from "../services/api";
import { getErrorMessage } from "../services/errors";
import { useWebSocket } from "../hooks/useWebSocket";
import { useAuth } from "../hooks/useAuth";
import { hasOperatorRights } from "../services/roles";
import { useConfirm } from "./ui/useConfirm";
import { formatDateTime, NO_SECONDS } from "../lib/format";
import { runningAptTaskFrom } from "../services/update-result";
import {
  aptHealthy,
  aptProposals,
  type AptDiagnosis,
  type AptFixPlan,
  type AptRepairOperation,
} from "../services/apt-maintenance";
import type { MachineTaskView, WSDashboardMessage } from "../types";

// UPD-2d — apt diagnosis (read-only) and repair, in the Updates panel. The
// repair buttons only start a task behind a confirmation: the agent refuses
// with a lock held or when fix-broken would remove a critical package.

interface RepairResult {
  op: AptRepairOperation;
  success: boolean;
  code: string | null;
  error: string;
  output_tail?: string;
  plan?: AptFixPlan | null;
}

export default function AptMaintenance({
  machineId,
  machineName,
  suggested,
  focus,
}: {
  machineId: string;
  machineName: string;
  suggested: boolean;
  /** PKG-SEARCH-2 — changed by the Packages tab's "Diagnose" link: scrolled into view and highlighted. */
  focus?: number;
}) {
  const { t } = useTranslation(["updatePanel", "common"]);
  const { user } = useAuth();
  const canRepair = hasOperatorRights(user?.role);
  const { confirm, ConfirmDialogElement } = useConfirm();
  const [diag, setDiag] = useState<AptDiagnosis | null>(null);
  const [diagAt, setDiagAt] = useState<string | null>(null);
  const [diagRid, setDiagRid] = useState<string | null>(null);
  const [repair, setRepair] = useState<{ op: AptRepairOperation; rid: string } | null>(null);
  const [repairResult, setRepairResult] = useState<RepairResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const diagRidRef = useRef<string | null>(null);
  const repairRef = useRef<{ op: AptRepairOperation; rid: string } | null>(null);
  diagRidRef.current = diagRid;
  repairRef.current = repair;
  const rootRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (focus) rootRef.current?.scrollIntoView({ block: "center" });
  }, [focus]);

  // the last diagnosis, and a diagnosis / repair still running (page reloaded)
  useEffect(() => {
    let off = false;
    api.latestTask(machineId, "APT_DIAGNOSE").then((r) => {
      if (off || !r.task?.result) return;
      setDiag(r.task.result as AptDiagnosis);
      setDiagAt(r.task.finishedAt);
    }).catch(() => undefined);
    api.currentTask(machineId, "APT_DIAGNOSE").then((r) => {
      if (!off && r.task?.status === "RUNNING") setDiagRid(r.task.requestId);
    }).catch(() => undefined);
    api.currentTask(machineId, "APT_REPAIR").then((r) => {
      const op = (r.task?.params as { operation?: AptRepairOperation } | null)?.operation;
      if (!off && r.task?.status === "RUNNING" && op) setRepair({ op, rid: r.task.requestId });
    }).catch(() => undefined);
    return () => {
      off = true;
    };
  }, [machineId]);

  const diagnose = useCallback(async () => {
    setError(null);
    try {
      const r = await api.aptDiagnose(machineId);
      setDiagRid(r.request_id);
    } catch (err) {
      const running = runningAptTaskFrom<MachineTaskView>(err);
      if (running) setDiagRid(running.requestId);
      else setError(getErrorMessage(err, t("common:errors.generic")));
    }
  }, [machineId, t]);

  const onMessage = useCallback(
    (msg: WSDashboardMessage) => {
      if (msg.machine_id !== machineId) return;
      const d = (msg.data ?? {}) as Record<string, unknown>;
      if (msg.type === "apt.diagnose.result") {
        if (diagRidRef.current && d.request_id !== diagRidRef.current) return;
        setDiagRid(null);
        if (d.success) {
          setDiag(d as AptDiagnosis);
          setDiagAt(new Date().toISOString());
        } else {
          setError(t(`apt.errors.${String(d.code ?? "DIAGNOSE_FAILED")}`, { defaultValue: String(d.error ?? "") }));
        }
      } else if (msg.type === "apt.repair.result") {
        const cur = repairRef.current;
        if (!cur || d.request_id !== cur.rid) return;
        setRepair(null);
        setRepairResult({
          op: cur.op,
          success: d.success === true,
          code: typeof d.code === "string" ? d.code : null,
          error: typeof d.error === "string" ? d.error : "",
          output_tail: typeof d.output_tail === "string" ? d.output_tail : undefined,
          plan: (d.plan as AptFixPlan | null) ?? null,
        });
        void diagnose(); // read-only: show the state after the repair
      } else if (msg.type === "task.updated" && d.status === "EXPIRED") {
        if (d.request_id === diagRidRef.current) setDiagRid(null);
        if (repairRef.current && d.request_id === repairRef.current.rid) setRepair(null);
      }
    },
    [machineId, t, diagnose],
  );
  useWebSocket({ onMessage });

  const runRepair = async (op: AptRepairOperation) => {
    const plan = diag?.fix_broken;
    const removes = op === "fix-broken" ? plan?.remove ?? [] : [];
    const ok = await confirm({
      title: t("apt.confirm.title", { name: machineName }),
      description: (
        <span className="space-y-2 block">
          <span className="block">{t(`apt.confirm.${op}`)}</span>
          {removes.length > 0 && <span className="block font-mono text-xs">{t("apt.confirm.planWillRemove", { packages: removes.join(", ") })}</span>}
          {op === "fix-broken" && <span className="block text-xs">{t("apt.confirm.planRecheck")}</span>}
        </span>
      ),
      confirmLabel: t("apt.confirm.confirm"),
      variant: removes.length > 0 ? "danger" : "warning",
    });
    if (!ok) return;
    setError(null);
    setRepairResult(null);
    try {
      const r = await api.aptRepair(machineId, op, removes);
      setRepair({ op, rid: r.request_id });
    } catch (err) {
      setError(getErrorMessage(err, t("common:errors.generic")));
    }
  };

  const proposals = aptProposals(diag);
  const locks = diag?.locks ?? [];
  const plan = diag?.fix_broken;

  return (
    <section
      ref={rootRef}
      className="rounded-lg border border-border px-4 py-3 space-y-3"
      style={focus ? { outline: "0.125rem solid var(--nx-warning)", outlineOffset: "0.125rem" } : undefined}
      data-testid="apt-maintenance"
      data-focused={focus ? "true" : "false"}
    >
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2">
          <Stethoscope className="w-4 h-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold text-foreground">{t("apt.title")}</h3>
          {diagAt && !diagRid && <span className="text-xs text-muted-foreground">{t("apt.lastRun", { date: formatDateTime(diagAt, NO_SECONDS) })}</span>}
        </div>
        <button
          onClick={diagnose}
          disabled={!!diagRid || !!repair}
          className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-50"
        >
          {diagRid ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Stethoscope className="w-3.5 h-3.5" />}
          {diagRid ? t("apt.running") : diag ? t("apt.rerun") : t("apt.run")}
        </button>
      </div>
      {!diag && <p className="text-xs text-muted-foreground">{t("apt.intro")}</p>}
      {suggested && !diag && (
        <p className="text-xs" style={{ color: "var(--nx-warning)" }}>
          {t("apt.suggested")}
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}

      {diag && aptHealthy(diag) && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-400" data-testid="apt-healthy">
          <CheckCircle2 className="w-3.5 h-3.5" />
          {t("apt.healthy")}
        </p>
      )}

      {locks.map((l) => (
        <p key={l.path} role="alert" className="flex items-start gap-1.5 text-xs" style={{ color: "var(--nx-warning)" }} data-testid="apt-lock">
          <Lock className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          <span>{t("apt.lockHeld", { path: l.path, pid: l.pid, command: l.command || t("apt.lockUnknown") })}</span>
        </p>
      ))}
      {(diag?.dpkg_audit?.length ?? 0) > 0 && (
        <p className="text-xs text-foreground" data-testid="apt-dpkg-audit">
          {t("apt.dpkgAudit", { packages: diag!.dpkg_audit!.join(", ") })}
        </p>
      )}
      {diag?.apt_check_ok === false && (
        <div className="space-y-1">
          <p className="text-xs text-foreground">{t("apt.brokenDeps")}</p>
          {diag.apt_check_output && (
            <pre className="font-mono text-xs whitespace-pre-wrap rounded-md bg-black/90 text-emerald-200 px-3 py-2 max-h-48 overflow-auto">{diag.apt_check_output}</pre>
          )}
        </div>
      )}
      {(plan?.install?.length ?? 0) > 0 && <p className="text-xs font-mono">{t("apt.planInstall", { packages: plan!.install!.join(", ") })}</p>}
      {(plan?.remove?.length ?? 0) > 0 && <p className="text-xs font-mono">{t("apt.planRemove", { packages: plan!.remove!.join(", ") })}</p>}
      {(plan?.critical_remove?.length ?? 0) > 0 && (
        <p className="flex items-start gap-1.5 text-xs text-destructive" data-testid="apt-critical">
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          {t("apt.planCritical", { packages: plan!.critical_remove!.join(", ") })}
        </p>
      )}
      {plan?.essential_warning && <p className="text-xs text-destructive">{t("apt.planEssential")}</p>}

      {canRepair && proposals.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {proposals.map((p) => (
            <button
              key={p.op}
              onClick={() => runRepair(p.op)}
              disabled={p.blocked !== null || !!repair || !!diagRid}
              title={p.blocked ? t(`apt.blocked.${p.blocked}`) : undefined}
              data-op={p.op}
              className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-50"
            >
              {repair?.op === p.op ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wrench className="w-3.5 h-3.5" />}
              {t(`apt.op.${p.op}`)}
            </button>
          ))}
        </div>
      )}
      {repair && <p className="text-xs text-muted-foreground">{t("apt.repairing", { op: t(`apt.op.${repair.op}`) })}</p>}
      {repairResult && (
        <div role={repairResult.success ? "status" : "alert"} className="space-y-1" data-testid="apt-repair-result">
          <p className={`flex items-center gap-1.5 text-xs ${repairResult.success ? "text-emerald-400" : "text-destructive"}`}>
            {repairResult.success ? <CheckCircle2 className="w-3.5 h-3.5" /> : <XCircle className="w-3.5 h-3.5" />}
            {repairResult.success
              ? t("apt.repaired", { op: t(`apt.op.${repairResult.op}`) })
              : t(`apt.errors.${repairResult.code ?? "REPAIR_FAILED"}`)}
          </p>
          {!repairResult.success && repairResult.error && <p className="text-xs font-mono text-muted-foreground break-words">{repairResult.error}</p>}
          {!repairResult.success && repairResult.output_tail && (
            <pre className="font-mono text-xs whitespace-pre-wrap rounded-md bg-black/90 text-emerald-200 px-3 py-2 max-h-48 overflow-auto">{repairResult.output_tail}</pre>
          )}
        </div>
      )}
      {ConfirmDialogElement}
    </section>
  );
}
