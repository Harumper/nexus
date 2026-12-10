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
} from "lucide-react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { api } from "../services/api";
import { getErrorMessage } from "../services/errors";
import { useWebSocket } from "../hooks/useWebSocket";
import { Dialog } from "./ui/Dialog";
import type { WSDashboardMessage } from "../types";
import { requestEventOwner } from "../services/request-owner";
import {
  DPKG_REPAIR_COMMANDS,
  UPDATE_SILENCE_MS,
  UPDATE_WS_WAIT_MS,
  updateFailureKey,
  type UpdateResultEvent,
} from "../services/update-result";

interface UpdatePanelProps {
  machineId: string;
  machineName: string;
}

interface PendingPackage {
  name: string;
  current_version: string;
  new_version: string;
  security_update: boolean;
  deferred?: boolean;
}

interface PackageListResult {
  package_manager: string;
  total_updates: number;
  security_updates: number;
  deferred_updates?: number;
  packages: PendingPackage[];
}

interface UpdateProgress {
  line: string;
  percent: number;
}

export default function UpdatePanel({
  machineId,
  machineName,
}: UpdatePanelProps) {
  const { t } = useTranslation(["updatePanel", "common"]);
  const [packageData, setPackageData] = useState<PackageListResult | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [progress, setProgress] = useState<UpdateProgress | null>(null);
  const [result, setResult] = useState<{
    success: boolean;
    message: string;
    /** dpkg left half-configured: the operator repairs it on the host. */
    dpkgIncomplete?: boolean;
  } | null>(null);
  const [showAllPackages, setShowAllPackages] = useState(false);
  const [holds, setHolds] = useState<Set<string>>(new Set());
  const [togglingHold, setTogglingHold] = useState<string | null>(null);
  // Full log of events received for the current / last update.
  // Kept after completion to allow replay via the modal.
  const [log, setLog] = useState<string[]>([]);
  const [showLog, setShowLog] = useState(false);
  const logEndRef = useRef<HTMLDivElement | null>(null);

  // Auto-scroll the log to the bottom when the modal is open
  useEffect(() => {
    if (showLog) logEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [log, showLog]);

  // BUGS-R0 3a — the outcome comes from update.result (the agent's REAL answer,
  // relayed by the backend), never from the 100 % progress line: the agent
  // sends it even when apt fails. Our request_id; events received before the
  // dispatch returned it are kept and replayed then.
  const requestIdRef = useRef<string | null>(null);
  const pendingRef = useRef<WSDashboardMessage[]>([]);
  const lastEventRef = useRef(0);
  const updatingRef = useRef(false);
  useEffect(() => {
    updatingRef.current = updating;
  }, [updating]);

  const finish = useCallback(
    (ev: UpdateResultEvent) => {
      if (!updatingRef.current) return;
      updatingRef.current = false;
      setUpdating(false);
      setProgress(null);
      if (ev.success) {
        setResult({ success: true, message: t("result.done", { count: ev.package_count }) });
        setPackageData(null); // Refresh the list after update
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
      });
    },
    [t]
  );

  const handleWsMessage = useCallback(
    (msg: WSDashboardMessage) => {
      if (msg.machine_id !== machineId) return;
      if (msg.type === "update.progress") {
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
      }
    },
    [machineId, finish]
  );

  const { connected } = useWebSocket({ onMessage: handleWsMessage, enabled: updating });

  // No progress nor result for a long time: say so instead of spinning forever.
  useEffect(() => {
    if (!updating) return;
    const iv = setInterval(() => {
      if (updatingRef.current && Date.now() - lastEventRef.current > UPDATE_SILENCE_MS) {
        updatingRef.current = false;
        setUpdating(false);
        setProgress(null);
        setResult({ success: false, message: t("result.silence", { minutes: UPDATE_SILENCE_MS / 60_000 }) });
      }
    }, 10_000);
    return () => clearInterval(iv);
  }, [updating, t]);

  // Load the package list + holds in parallel
  const checkUpdates = async () => {
    setLoadingList(true);
    setResult(null);
    setPackageData(null);
    try {
      const [resp, holdsResp] = await Promise.all([
        api.dispatchActionSync<PackageListResult>(
          machineId,
          "system.package_list",
          undefined,
          60_000
        ),
        api.packageHoldsList(machineId).catch(() => null),
      ]);
      // Normalize packages: the agent (Go) serializes an empty slice as `null`
      // (not `[]`) when the system is up to date → without this, the .filter/.map
      // at render would crash (blank page after applying updates).
      const data = resp.data;
      setPackageData(
        data ? { ...data, packages: data.packages ?? [] } : null
      );
      setHolds(new Set(holdsResp?.data?.holds || []));
    } catch (err) {
      setResult({ success: false, message: getErrorMessage(err, t("common:errors.generic")) });
    } finally {
      setLoadingList(false);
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

  // Launch an update: the dispatch waits for our WebSocket (an `apt-get
  // update` failure can come back within a second), at most UPDATE_WS_WAIT_MS.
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
    setLog([t("starting")]);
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
    const actionId = securityOnly ? "system.update_security" : "system.update";
    api
      .dispatchAction(machineId, actionId)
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
        updatingRef.current = false;
        setUpdating(false);
        setProgress(null);
        setResult({ success: false, message: getErrorMessage(err) });
      });
  }, [launch, connected, wsWaitOver, machineId, finish]);

  const securityPkgs =
    (packageData?.packages ?? []).filter((p) => p.security_update);
  const deferredCount =
    packageData?.deferred_updates ??
    (packageData?.packages ?? []).filter((p) => p.deferred).length;
  // Number actually installable now by apt (= total - deferred),
  // which matches the terminal's "X can be applied immediately".
  const applicableCount = (packageData?.total_updates ?? 0) - deferredCount;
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
        <button
          onClick={checkUpdates}
          disabled={loadingList || updating}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-50 transition-colors"
        >
          {loadingList ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <RefreshCw className="w-3.5 h-3.5" />
          )}
          {loadingList ? t("checking") : t("check")}
        </button>
      </div>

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
          <pre className="font-mono text-xs whitespace-pre-wrap rounded-md bg-black/90 text-emerald-200 px-3 py-2 select-all">
            {DPKG_REPAIR_COMMANDS}
          </pre>
          <p className="text-xs text-muted-foreground">{t("result.dpkgThen")}</p>
        </div>
      )}

      {/* Package summary */}
      {packageData && (
        <div className="space-y-3">
          {/* Stats */}
          <div className="flex gap-4">
            <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-muted">
              <Package className="w-4 h-4 text-primary" />
              <span className="text-sm font-medium text-foreground">
                {packageData.total_updates}
              </span>
              <span className="text-xs text-muted-foreground">
                {t("stats.updates", { count: packageData.total_updates })}
              </span>
            </div>
            {packageData.security_updates > 0 && (
              <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/20">
                <Shield className="w-4 h-4 text-amber-400" />
                <span className="text-sm font-medium text-amber-400">
                  {packageData.security_updates}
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

          {deferredCount > 0 && (
            <p className="text-xs text-muted-foreground">
              {t("deferred.sentence", {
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
                    return (
                      <tr
                        key={i}
                        className="border-b border-border/30 last:border-0"
                        style={{ opacity: isHeld ? 0.5 : 1 }}
                      >
                        <td className="px-3 py-1.5 text-xs font-mono text-foreground">
                          <span className="inline-flex items-center gap-1.5">
                            {pkg.name}
                            {pkg.deferred && (
                              <span
                                className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px] font-sans font-medium bg-muted text-muted-foreground border border-border"
                                title={t("deferredBadgeTitle")}
                              >
                                <Clock className="w-2.5 h-2.5" />
                                {t("deferredBadge")}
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
                          <button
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
                          </button>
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
            <span className="text-muted-foreground truncate max-w-[80%]">
              {progress.line}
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

      {/* Modal: full terminal log */}
      <Dialog
        open={showLog}
        onClose={() => setShowLog(false)}
        title={t("log.modalTitle", { name: machineName })}
        description={t("log.events", { count: log.length }) + (updating ? t("log.inProgress") : "")}
        size="xl"
      >
        <pre className="font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words rounded-lg bg-black/90 text-emerald-300 p-4 max-h-[60vh] overflow-y-auto">
          {log.map((line, i) => (
            <div key={i} className="flex gap-3">
              <span className="select-none text-emerald-700 tabular-nums">
                {String(i + 1).padStart(3, "0")}
              </span>
              <span className="text-emerald-200">{line}</span>
            </div>
          ))}
          <div ref={logEndRef} />
        </pre>
      </Dialog>

      {/* Action buttons */}
      {!updating && packageData && packageData.total_updates > 0 && (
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
          {securityPkgs.length > 0 && (
            <button
              onClick={() => startUpdate(true)}
              className="inline-flex items-center justify-center gap-2 rounded-lg border border-amber-500/30 px-4 py-2.5 text-sm font-medium text-amber-400 hover:bg-amber-500/10 transition-colors"
            >
              <Shield className="w-4 h-4" />
              {t("securityButton", { count: securityPkgs.length })}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
