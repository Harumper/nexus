import { useState, useCallback, useRef, useEffect } from "react";
import {
  Download,
  RefreshCw,
  Shield,
  Package,
  CheckCircle2,
  XCircle,
  Loader2,
  ChevronDown,
  ChevronUp,
  Lock,
  Unlock,
  Clock,
  ScrollText,
  AlertTriangle,
} from "lucide-react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { api } from "../services/api";
import { getErrorMessage } from "../services/errors";
import { useWebSocket } from "../hooks/useWebSocket";
import { useRole } from "../hooks/useRole";
import TaskLogDrawer from "./TaskLogDrawer";
import AptMaintenance from "./AptMaintenance";
import NeedRestartPanel from "./NeedRestartPanel";
import { taskStep } from "../services/task-step";
import { deferredBadge, reasonParts, simulationFailed, unitFallback } from "../services/deferred-reason";
import type { WSDashboardMessage, MachineTaskView, UpdateCounts } from "../types";
import { requestEventOwner } from "../services/request-owner";
import {
  APT_TASK_KINDS,
  CHECK_CLIENT_TIMEOUT_MS,
  DPKG_REPAIR_COMMANDS,
  UPDATE_SILENCE_MS,
  UPDATE_TASK_KINDS,
  UPDATE_WS_WAIT_MS,
  isUpdateTaskKind,
  lastUpdateWorthShowing,
  runningAptTaskFrom,
  updateEventFromTask,
  updateFailureKey,
  recheckNoticeKey,
  type UpdateResultEvent,
} from "../services/update-result";
import { formatDateTime, NO_SECONDS } from "../lib/format";

interface UpdatePanelProps {
  machineId: string;
  machineName: string;
  /** UPD-2e — the machine page's reboot (its own confirmation) */
  onReboot?: () => void;
  /** PKG-SEARCH-2 — set by the Packages tab's "Diagnose" link: brings the apt diagnosis into view. */
  aptFocus?: number;
}

interface PendingPackage {
  name: string;
  current_version: string;
  new_version: string;
  security_update: boolean;
  deferred?: boolean;
  /** UPD-2c — held / phased / kept_back (absent: an agent from before UPD-2c). */
  deferred_reason?: string;
  phased_percent?: number;
}

interface PackageListResult {
  package_manager: string;
  total_updates: number;
  security_updates: number;
  deferred_updates?: number;
  /** UPD-2c — deferred packages by reason, and whether apt's simulation worked. */
  deferred_by?: Record<string, number>;
  simulation_ok?: boolean;
  simulation_error?: string;
  /** UPD-2c — "task" | "unit-fallback" (phasing not applied) | "agent-unit" (dnf/yum). */
  execution?: string;
  packages: PendingPackage[];
  /** UPD-2b — THE counts, computed by the backend (same number as the banner and the machines list). */
  counts?: UpdateCounts;
}

interface UpdateProgress {
  line: string;
  percent: number;
}

export default function UpdatePanel({
  machineId,
  machineName,
  onReboot,
  aptFocus,
}: UpdatePanelProps) {
  const { t } = useTranslation(["updatePanel", "common"]);
  // RO-BUTTONS — every action of this panel is OPERATOR+ (the list check runs
  // apt-get update as root; hold / unhold; the updates): hidden for READONLY.
  const { canOperate } = useRole();
  const [packageData, setPackageData] = useState<PackageListResult | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [progress, setProgress] = useState<UpdateProgress | null>(null);
  const [result, setResult] = useState<{
    success: boolean;
    message: string;
    /** dpkg left half-configured: the operator repairs it on the host. */
    dpkgIncomplete?: boolean;
    /** BUGS-R0 3b — dpkg --audit's packages / services to restart (agent 2d). */
    dpkgPackages?: string[];
    restart?: string[];
  } | null>(null);
  const [showAllPackages, setShowAllPackages] = useState(false);
  const [holds, setHolds] = useState<Set<string>>(new Set());
  const [togglingHold, setTogglingHold] = useState<string | null>(null);
  // Full log of events received for the current / last update.
  // Kept after completion to allow replay via the modal.
  const [log, setLog] = useState<string[]>([]);
  const [showLog, setShowLog] = useState(false);
  // UPD-2a — the re-check after an update could not start: why (the list shown is older).
  const [checkNotice, setCheckNotice] = useState<string | null>(null);

  // BUGS-R0 3a — the outcome comes from update.result (the agent's REAL answer,
  // relayed by the backend), never from the 100 % progress line: the agent
  // sends it even when apt fails. Our request_id; events received before the
  // start returned it are kept and replayed then.
  // BUGS-R0 2c-2 — the update and the list check are apt TASKS kept by the
  // backend: the panel opens on the last list (with its date) and, if an
  // update is running, follows it live (output so far, then the stream).
  const requestIdRef = useRef<string | null>(null);
  const pendingRef = useRef<WSDashboardMessage[]>([]);
  const lastEventRef = useRef(0);
  const updatingRef = useRef(false);
  useEffect(() => {
    updatingRef.current = updating;
  }, [updating]);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  // A check is running (ours, another user's, or the one after an update): any
  // updates.check.result for this machine ends the wait — the list is the machine's.
  const checkWaitRef = useRef<number | null>(null);

  const showOutcome = useCallback(
    (ev: UpdateResultEvent) => {
      if (ev.success) {
        setResult({ success: true, message: t("result.done", { count: ev.package_count }), restart: ev.needrestart ?? [] });
        return;
      }
      // apt's own words: the progress stream may not have carried them
      // (apt-get update failure) — append the tail to the journal.
      const tail = (ev.output_tail || "").split("\n").filter((l) => l.trim() !== "");
      if (tail.length > 0) {
        setLog((prev) => {
          const last = tail[tail.length - 1];
          return prev.includes(last) ? prev : [...prev, "──────── apt ────────", ...tail];
        });
      }
      setResult({
        success: false,
        message: t(updateFailureKey(ev.code), { error: ev.error || "" }),
        dpkgIncomplete: ev.dpkg_incomplete,
        dpkgPackages: ev.dpkg_packages ?? [],
      });
    },
    [t]
  );

  const startCheckWait = useCallback(() => {
    checkWaitRef.current = Date.now();
    setLoadingList(true);
  }, []);

  const finish = useCallback(
    (ev: UpdateResultEvent) => {
      if (!updatingRef.current) return;
      updatingRef.current = false;
      setUpdating(false);
      setProgress(null);
      showOutcome(ev);
      // A successful update makes the backend re-check the list.
      if (ev.success) startCheckWait();
    },
    [showOutcome, startCheckWait]
  );

  const failUpdate = useCallback((message: string) => {
    updatingRef.current = false;
    setUpdating(false);
    setProgress(null);
    setResult({ success: false, message });
  }, []);

  // Follow a running update task (the page came back to it, or a 409).
  const followUpdate = useCallback(
    (task: MachineTaskView) => {
      requestIdRef.current = task.requestId;
      lastEventRef.current = Date.now();
      updatingRef.current = true;
      setUpdating(true);
      setResult(null);
      const lines = task.log ?? [];
      setLog([t("resumed"), ...lines]);
      setProgress({ line: lines[lines.length - 1] ?? t("resumed"), percent: task.progress });
      const pending = pendingRef.current;
      pendingRef.current = [];
      for (const msg of pending) {
        if (requestEventOwner((msg.data as { request_id?: unknown })?.request_id, task.requestId) === "mine") {
          finish(msg.data as UpdateResultEvent);
        }
      }
    },
    [t, finish]
  );

  const applyCheck = useCallback((r: { result?: unknown; finishedAt?: string | null; checked_at?: string }) => {
    const data = (r.result ?? null) as (PackageListResult & { holds?: string[] | null }) | null;
    if (!data) return;
    setPackageData({ ...data, packages: data.packages ?? [] });
    if (Array.isArray(data.holds)) setHolds(new Set(data.holds));
    setCheckedAt(r.finishedAt ?? r.checked_at ?? null);
  }, []);

  const handleWsMessage = useCallback(
    (msg: WSDashboardMessage) => {
      if (msg.machine_id !== machineId) return;
      if (msg.type === "update.progress") {
        if (!updatingRef.current) return;
        // UPD-2a — another request's lines (agents from 2d send the request id) are not ours
        if (requestEventOwner((msg.data as { request_id?: unknown })?.request_id, requestIdRef.current) === "other") return;
        lastEventRef.current = Date.now();
        const data = msg.data as UpdateProgress;
        setProgress(data);
        if (data?.line) {
          setLog((prev) => [...prev, data.line]);
        }
      } else if (msg.type === "update.result") {
        const owner = requestEventOwner((msg.data as { request_id?: unknown })?.request_id, requestIdRef.current);
        if (owner === "pending") pendingRef.current.push(msg);
        else if (owner === "mine") finish(msg.data as UpdateResultEvent);
      } else if (msg.type === "updates.check.result") {
        const d = msg.data as { success?: boolean; result?: unknown; checked_at?: string; error?: string; after_update?: boolean; code?: string };
        checkWaitRef.current = null;
        setLoadingList(false);
        if (d.success) {
          setCheckNotice(null);
          applyCheck(d);
        } else if (d.after_update) {
          // the update's own outcome stays shown; the list is not refreshed: say why
          setCheckNotice(t(recheckNoticeKey(d.code)));
        } else setResult({ success: false, message: t("checkFailed", { error: d.error || "" }) });
      } else if (msg.type === "task.updated") {
        const d = msg.data as { request_id?: unknown; status?: unknown };
        if (d.status === "EXPIRED" && requestIdRef.current && d.request_id === requestIdRef.current && updatingRef.current) {
          failUpdate(t("result.expired"));
        }
      }
    },
    [machineId, finish, applyCheck, failUpdate, t]
  );

  // Always on while the panel is shown: a check started elsewhere (or after an
  // update) refreshes the list here too.
  const { connected } = useWebSocket({ onMessage: handleWsMessage });

  // Opening the panel: the last list (with its date), a running apt task, the
  // last update's outcome if newer than the list. No agent call.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [current, lastCheck, lastUpdate] = await Promise.all([
        api.currentTask(machineId, APT_TASK_KINDS).then((r) => r.task).catch(() => null),
        api.latestTask(machineId, "PACKAGE_CHECK").then((r) => r.task).catch(() => null),
        api.latestTask(machineId, UPDATE_TASK_KINDS, "finished").then((r) => r.task).catch(() => null),
      ]);
      if (cancelled) return;
      if (lastCheck) applyCheck(lastCheck);
      if (current && isUpdateTaskKind(current.kind)) {
        followUpdate(current);
      } else {
        if (current?.kind === "PACKAGE_CHECK") startCheckWait();
        if (lastUpdate && lastUpdateWorthShowing(lastUpdate, lastCheck)) {
          setLog(lastUpdate.log ?? []);
          const ev = updateEventFromTask(lastUpdate);
          if (ev) showOutcome(ev);
          else setResult({ success: false, message: t("result.expired") });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machineId]);

  // No progress nor result for a long time: say so instead of spinning forever.
  useEffect(() => {
    if (!updating) return;
    const iv = setInterval(() => {
      if (updatingRef.current && Date.now() - lastEventRef.current > UPDATE_SILENCE_MS) {
        failUpdate(t("result.silence", { minutes: UPDATE_SILENCE_MS / 60_000 }));
      }
    }, 10_000);
    return () => clearInterval(iv);
  }, [updating, t, failUpdate]);

  // A check that never answers (backend restarted…): stop waiting.
  useEffect(() => {
    if (!loadingList) return;
    const iv = setInterval(() => {
      if (checkWaitRef.current !== null && Date.now() - checkWaitRef.current > CHECK_CLIENT_TIMEOUT_MS) {
        checkWaitRef.current = null;
        setLoadingList(false);
        setResult({ success: false, message: t("checkTimeout") });
      }
    }, 5_000);
    return () => clearInterval(iv);
  }, [loadingList, t]);

  // "Check again": a PACKAGE_CHECK task; the list comes as updates.check.result.
  const checkUpdates = async () => {
    setResult(null);
    setCheckNotice(null);
    startCheckWait();
    try {
      await api.updatesCheck(machineId);
    } catch (err) {
      const running = runningAptTaskFrom<MachineTaskView>(err);
      if (running?.kind === "PACKAGE_CHECK") return; // already checking: its result will come
      checkWaitRef.current = null;
      setLoadingList(false);
      if (running && isUpdateTaskKind(running.kind)) followUpdate(running);
      else setResult({ success: false, message: getErrorMessage(err, t("common:errors.generic")) });
    }
  };

  const toggleHold = async (pkgName: string) => {
    setTogglingHold(pkgName);
    try {
      if (holds.has(pkgName)) {
        await api.packageUnhold(machineId, pkgName);
        setHolds((prev) => {
          const next = new Set(prev);
          next.delete(pkgName);
          return next;
        });
      } else {
        await api.packageHold(machineId, pkgName);
        setHolds((prev) => new Set(prev).add(pkgName));
      }
    } catch (err) {
      toast.error(t("toastError", { message: getErrorMessage(err) }));
    } finally {
      setTogglingHold(null);
    }
  };

  // Launch an update (SYSTEM_UPDATE task): the start waits for our WebSocket
  // (an `apt-get update` failure can come back within a second), at most
  // UPDATE_WS_WAIT_MS.
  const [launch, setLaunch] = useState<{ securityOnly: boolean; at: number } | null>(null);
  const [wsWaitOver, setWsWaitOver] = useState(false);
  const startUpdate = (securityOnly: boolean) => {
    requestIdRef.current = null;
    pendingRef.current = [];
    lastEventRef.current = Date.now();
    updatingRef.current = true;
    setUpdating(true);
    setProgress({ line: t("starting"), percent: 0 });
    setResult(null);
    setCheckNotice(null);
    setLog([t("starting")]);
    setShowLog(true); // UPD-2a — the live journal opens at once (closing it never stops the update)
    setWsWaitOver(false);
    setLaunch({ securityOnly, at: Date.now() });
  };
  useEffect(() => {
    if (!launch) return;
    const id = setTimeout(() => setWsWaitOver(true), UPDATE_WS_WAIT_MS);
    return () => clearTimeout(id);
  }, [launch]);
  useEffect(() => {
    if (!launch || !(connected || wsWaitOver)) return;
    const { securityOnly } = launch;
    setLaunch(null);
    api
      .updatesApply(machineId, securityOnly)
      .then((res) => {
        requestIdRef.current = res.request_id;
        const pending = pendingRef.current;
        pendingRef.current = [];
        for (const msg of pending) {
          if (requestEventOwner((msg.data as { request_id?: unknown })?.request_id, res.request_id) === "mine") {
            finish(msg.data as UpdateResultEvent);
          }
        }
      })
      .catch((err) => {
        const running = runningAptTaskFrom<MachineTaskView>(err);
        if (running && isUpdateTaskKind(running.kind)) followUpdate(running);
        else if (running) failUpdate(t("aptBusy"));
        else failUpdate(getErrorMessage(err));
      });
  }, [launch, connected, wsWaitOver, machineId, finish, followUpdate, failUpdate, t]);

  // UPD-2b — the backend's counts (services/update-count.ts), never re-counted
  // here: pending = what apt installs now ("X can be applied immediately"),
  // deferred = phased / kept back / held.
  const counts = packageData?.counts ?? null;
  const deferredCount = counts?.deferred ?? 0;
  const applicableCount = counts?.pending ?? 0;
  const displayedPackages = showAllPackages
    ? packageData?.packages ?? []
    : (packageData?.packages ?? []).slice(0, 10);

  return (
    <div className="rounded-xl border border-border bg-card p-6 space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Download className="w-5 h-5 text-primary" />
          <h3 className="text-sm font-semibold text-foreground">
            {t("title")}
          </h3>
        </div>
        {canOperate && <button
          onClick={checkUpdates}
          disabled={loadingList || updating}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-50 transition-colors"
        >
          {loadingList ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <RefreshCw className="w-3.5 h-3.5" />
          )}
          {loadingList ? t("checking") : checkedAt ? t("recheck") : t("check")}
        </button>}
      </div>

      {/* UPD-2a — the re-check after the update did not start: the list below is older */}
      {checkNotice && (
        <p role="status" className="rounded-lg border border-border bg-elevated px-4 py-2 text-xs text-foreground" data-testid="updates-recheck-notice">
          {checkNotice}
        </p>
      )}

      {/* BUGS-R0 2c-2 — the list shown is the last check's, kept by the backend */}
      {checkedAt && (
        <p className="text-xs text-muted-foreground" data-testid="updates-checked-at">
          {t("checkedAt", { date: formatDateTime(checkedAt, NO_SECONDS) })}
        </p>
      )}

      {/* Result / Error */}
      {result && (
        <div
          className={`flex items-center gap-2 rounded-lg px-4 py-3 text-sm ${
            result.success
              ? "bg-emerald-500/10 border border-emerald-500/20 text-emerald-400"
              : "bg-destructive/10 border border-destructive/20 text-destructive"
          }`}
        >
          {result.success ? (
            <CheckCircle2 className="w-4 h-4 shrink-0" />
          ) : (
            <XCircle className="w-4 h-4 shrink-0" />
          )}
          {result.message}
        </div>
      )}

      {/* BUGS-R0 3a — dpkg left half-configured: what to run on the host */}
      {result && !result.success && result.dpkgIncomplete && (
        <div role="alert" className="rounded-lg border border-destructive/20 bg-destructive/5 px-4 py-3 text-sm space-y-2">
          <p className="text-foreground">{t("result.dpkgIncomplete")}</p>
          {(result.dpkgPackages?.length ?? 0) > 0 && (
            <p className="text-xs" data-testid="dpkg-packages">
              {t("result.dpkgPackages", { packages: result.dpkgPackages!.join(", ") })}
            </p>
          )}
          <pre className="font-mono text-xs whitespace-pre-wrap rounded-md bg-black/90 text-emerald-200 px-3 py-2 select-all">
            {DPKG_REPAIR_COMMANDS}
          </pre>
          <p className="text-xs text-muted-foreground">{t("result.dpkgThen")}</p>
        </div>
      )}

      {/* UPD-2e — services still running old code (the agent's needrestart
          scan): restart the ones Nexus may, reboot for the others / the
          kernel. An agent before 0.5.0: the update's list, display only. */}
      <NeedRestartPanel
        machineId={machineId}
        machineName={machineName}
        legacyRestart={result && result.success ? result.restart : undefined}
        onReboot={onReboot}
      />

      {/* Package summary */}
      {packageData && (
        <div className="space-y-3">
          {/* Stats */}
          <div className="flex gap-4">
            <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-muted">
              <Package className="w-4 h-4 text-primary" />
              <span className="text-sm font-medium text-foreground" data-testid="updates-pending">
                {applicableCount}
              </span>
              <span className="text-xs text-muted-foreground">
                {t("stats.updates", { count: applicableCount })}
              </span>
            </div>
            {(counts?.security ?? 0) > 0 && (
              <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/20">
                <Shield className="w-4 h-4 text-amber-400" />
                <span className="text-sm font-medium text-amber-400">
                  {counts?.security}
                </span>
                <span className="text-xs text-amber-400/80">{t("security")}</span>
              </div>
            )}
            {deferredCount > 0 && (
              <div
                className="flex items-center gap-2 px-3 py-2 rounded-lg bg-muted border border-border"
                title={t("deferredStatTitle")}
              >
                <Clock className="w-4 h-4 text-muted-foreground" />
                <span className="text-sm font-medium text-foreground">
                  {deferredCount}
                </span>
                <span className="text-xs text-muted-foreground">{t("stats.deferred", { count: deferredCount })}</span>
              </div>
            )}
            <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-muted">
              <span className="text-xs text-muted-foreground">
                {t("via", { pm: packageData.package_manager })}
              </span>
            </div>
          </div>

          {unitFallback(packageData) && (
            <div
              role="alert"
              data-warning="unit-fallback"
              className="flex items-start gap-2 rounded-lg border px-3 py-2 text-xs"
              style={{ borderColor: "var(--nx-warning)", color: "var(--nx-warning)" }}
            >
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>{t("unitFallback")}</span>
            </div>
          )}

          {simulationFailed(packageData) && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border px-3 py-2 text-xs"
              style={{ borderColor: "var(--nx-warning)", color: "var(--nx-warning)" }}
            >
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>
                {t("simulationFailed")}
                {packageData.simulation_error && (
                  <span className="block text-muted-foreground font-mono">
                    {t("simulationFailedDetail", { error: packageData.simulation_error })}
                  </span>
                )}
              </span>
            </div>
          )}

          {deferredCount > 0 && (
            <p className="text-xs text-muted-foreground">
              {reasonParts(packageData.deferred_by).length > 0
                ? t("deferred.sentenceBy", {
                    count: deferredCount,
                    parts: reasonParts(packageData.deferred_by)
                      .map((r) => t(`deferred.parts.${r.reason}`, { count: r.count }))
                      .join(", "),
                    applicable: t("deferred.applicable", { count: applicableCount }),
                  })
                : t("deferred.sentence", {
                    count: deferredCount,
                    applicable: t("deferred.applicable", { count: applicableCount }),
                  })}
            </p>
          )}

          {/* Package list */}
          {packageData.total_updates > 0 && (
            <div className="rounded-lg border border-border overflow-hidden">
              <table className="w-full">
                <thead>
                  <tr className="bg-muted/30 border-b border-border">
                    <th className="text-left px-3 py-2 text-[10px] font-medium text-muted-foreground uppercase">
                      {t("headers.package")}
                    </th>
                    <th className="text-left px-3 py-2 text-[10px] font-medium text-muted-foreground uppercase">
                      {t("headers.current")}
                    </th>
                    <th className="text-left px-3 py-2 text-[10px] font-medium text-muted-foreground uppercase">
                      {t("headers.new")}
                    </th>
                    <th className="text-center px-3 py-2 text-[10px] font-medium text-muted-foreground uppercase">
                      {t("headers.security")}
                    </th>
                    <th className="text-center px-3 py-2 text-[10px] font-medium text-muted-foreground uppercase">
                      {t("headers.hold")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {displayedPackages.map((pkg, i) => {
                    const isHeld = holds.has(pkg.name);
                    const badge = deferredBadge(pkg, isHeld);
                    return (
                      <tr
                        key={i}
                        className="border-b border-border/30 last:border-0"
                        style={{ opacity: isHeld ? 0.5 : 1 }}
                      >
                        <td className="px-3 py-1.5 text-xs font-mono text-foreground">
                          <span className="inline-flex items-center gap-1.5">
                            {pkg.name}
                            {badge && (
                              <span
                                className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px] font-sans font-medium bg-muted text-muted-foreground border border-border"
                                title={t(`reason.${badge.key === "phasedPct" ? "phased" : badge.key}_title`)}
                                data-reason={badge.key}
                              >
                                <Clock className="w-2.5 h-2.5" />
                                {t(`reason.${badge.key}`, badge.params)}
                              </span>
                            )}
                          </span>
                        </td>
                        <td className="px-3 py-1.5 text-xs text-muted-foreground font-mono">
                          {pkg.current_version || "—"}
                        </td>
                        <td className="px-3 py-1.5 text-xs text-primary font-mono">
                          {pkg.new_version}
                        </td>
                        <td className="px-3 py-1.5 text-center">
                          {pkg.security_update && (
                            <Shield className="w-3 h-3 text-amber-400 mx-auto" />
                          )}
                        </td>
                        <td className="px-3 py-1.5 text-center">
                          {canOperate ? <button
                            onClick={() => toggleHold(pkg.name)}
                            disabled={togglingHold === pkg.name}
                            title={isHeld ? t("unholdTitle") : t("holdTitle")}
                            className="inline-flex items-center justify-center p-1 rounded transition-colors hover:bg-muted"
                          >
                            {togglingHold === pkg.name ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : isHeld ? (
                              <Lock className="w-3 h-3" style={{ color: "var(--nx-warning)" }} />
                            ) : (
                              <Unlock className="w-3 h-3" style={{ color: "var(--nx-text-weak)" }} />
                            )}
                          </button> : isHeld && (
                            <Lock className="w-3 h-3 mx-auto" style={{ color: "var(--nx-warning)" }} aria-label={t("heldLabel")} data-testid="held-indicator" />
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {(packageData.packages.length > 10) && (
                <button
                  onClick={() => setShowAllPackages(!showAllPackages)}
                  className="w-full px-3 py-2 text-xs text-center text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors flex items-center justify-center gap-1"
                >
                  {showAllPackages ? (
                    <>
                      <ChevronUp className="w-3 h-3" /> {t("collapse")}
                    </>
                  ) : (
                    <>
                      <ChevronDown className="w-3 h-3" /> {t("showRemaining", { count: packageData.packages.length - 10 })}
                    </>
                  )}
                </button>
              )}
            </div>
          )}

          {packageData.total_updates === 0 && (
            <div className="flex items-center gap-2 text-sm text-emerald-400">
              <CheckCircle2 className="w-4 h-4" />
              {t("upToDate")}
            </div>
          )}
        </div>
      )}

      {/* Progress bar */}
      {updating && progress && (
        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs">
            {/* the step from the agent's markers, never the last raw line (services/task-step.ts) */}
            <span className="text-muted-foreground truncate max-w-[80%]" data-testid="update-step">
              {(() => {
                const step = taskStep(log, "working");
                return step ? t(`taskLog.steps.${step}`, { ns: "common" }) : t("starting");
              })()}
            </span>
            <span className="text-primary font-medium">
              {progress.percent}%
            </span>
          </div>
          <div className="w-full h-2 rounded-full bg-muted overflow-hidden">
            <div
              className="h-full rounded-full bg-primary transition-all duration-300"
              style={{ width: `${progress.percent}%` }}
            />
          </div>
        </div>
      )}

      {/* Access to the full log of update events */}
      {log.length > 0 && (
        <button
          onClick={() => setShowLog(true)}
          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
        >
          <ScrollText className="w-3.5 h-3.5" />
          {t("log.viewButton", { count: log.length })}
        </button>
      )}

      {/* UPD-2a — the common live journal (same centred window as the Lynis audit) */}
      {/* UPD-2d — apt diagnosis and repair (highlighted after a failure) */}
      <AptMaintenance machineId={machineId} machineName={machineName} suggested={result?.success === false} focus={aptFocus} />

      <TaskLogDrawer
        open={showLog}
        onClose={() => setShowLog(false)}
        title={t("log.modalTitle", { name: machineName })}
        status={updating ? "working" : result?.success === false ? "failed" : "success"}
        workingLabel={t("starting")}
        percent={updating ? progress?.percent ?? 0 : null}
        outcome={result?.message}
        lines={log}
        numbered
        testId="update-log"
      />

      {/* Action buttons */}
      {canOperate && !updating && packageData && packageData.total_updates > 0 && (
        <div className="flex gap-3">
          <button
            onClick={() => startUpdate(false)}
            disabled={applicableCount <= 0}
            title={
              deferredCount > 0
                ? t("allUpdateTitle", { count: deferredCount })
                : undefined
            }
            className="flex-1 inline-flex items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            <Download className="w-4 h-4" />
            {t("updateAll", { count: applicableCount })}
          </button>
          {(counts?.security ?? 0) > 0 && (
            <button
              onClick={() => startUpdate(true)}
              className="inline-flex items-center justify-center gap-2 rounded-lg border border-amber-500/30 px-4 py-2.5 text-sm font-medium text-amber-400 hover:bg-amber-500/10 transition-colors"
            >
              <Shield className="w-4 h-4" />
              {t("securityButton", { count: counts?.security ?? 0 })}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
