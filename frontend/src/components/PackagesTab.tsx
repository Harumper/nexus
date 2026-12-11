import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { formatBytes as fmtBytes } from "../lib/format";
import { Search, Package, Download, Trash2, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { api } from "../services/api";
import { getErrorMessage } from "../services/errors";
import { useConfirm } from "./ui";
import { useWebSocket } from "../hooks/useWebSocket";
import type { WSDashboardMessage } from "../types";
import { requestEventOwner } from "../services/request-owner";
import { isReplayable, isTaskResultSeen, markTaskResultSeen, packageResultFromTask, type ReplayMeta } from "../services/task-replay";
import { replayToastOptions } from "../services/task-replay-note";
import {
  PACKAGE_CLIENT_TIMEOUT_MS,
  PACKAGE_TASK_KINDS,
  busyAptKind,
  packageFailureKey,
  taskPackages,
  type PackageResultEvent,
} from "../services/package-task";

interface PackagesTabProps {
  machineId: string;
}

interface AptPackage {
  name: string;
  version: string;
  description: string;
  section: string | null;
  size: number | null;
  suite: string;
  component: string;
}

// Input in KB (apt) → bytes, then central locale-aware format. "—" if empty.
function formatSize(kb: number | null): string {
  if (!kb || kb <= 0) return "—";
  return fmtBytes(kb * 1024);
}

function useDebounced<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return debounced;
}

export default function PackagesTab({ machineId }: PackagesTabProps) {
  const { t } = useTranslation(["packages", "common"]);
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebounced(query, 300);
  const [results, setResults] = useState<AptPackage[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState("");
  const [acting, setActing] = useState<{ name: string; kind: "install" | "remove" } | null>(null);
  const [suite, setSuite] = useState("noble");
  const { confirm, ConfirmDialogElement } = useConfirm();

  // Extract description title (first line before the full description)
  const getTitle = (desc: string) => desc.split("\n")[0] || "";

  const doSearch = useCallback(async () => {
    if (!debouncedQuery || debouncedQuery.length < 2) {
      setResults([]);
      return;
    }
    setSearching(true);
    setError("");
    try {
      const res = await api.searchPackages(debouncedQuery, suite);
      setResults(res?.results || []);
    } catch (err) {
      setError(getErrorMessage(err));
      setResults([]);
    } finally {
      setSearching(false);
    }
  }, [debouncedQuery, suite]);

  useEffect(() => { doSearch(); }, [doSearch]);

  // BUGS-R0 2c — install / remove are apt TASKS: the outcome is the agent's
  // REAL answer (`package.result`, matched by request_id), not the HTTP reply;
  // a running one is found again when the tab comes back.
  const requestIdRef = useRef<string | null>(null);
  const pendingRef = useRef<WSDashboardMessage[]>([]);
  const actingRef = useRef<{ name: string; kind: "install" | "remove" } | null>(null);
  const followGenRef = useRef(0);
  useEffect(() => {
    actingRef.current = acting;
  }, [acting]);

  const report = useCallback(
    (cur: { name: string; kind: "install" | "remove" }, ev: PackageResultEvent, meta?: ReplayMeta) => {
      const note = replayToastOptions(meta);
      if (ev.success) {
        toast.success(cur.kind === "install" ? t("toastInstalled", { name: cur.name }) : t("toastRemoved", { name: cur.name }), note);
      } else {
        const last = (ev.output_tail || "").split("\n").filter(Boolean).slice(-1)[0] ?? "";
        toast.error(t(packageFailureKey(ev.code), { name: cur.name, error: ev.error || last }), note);
      }
    },
    [t]
  );

  const finish = useCallback(
    (ev: PackageResultEvent) => {
      const cur = actingRef.current;
      if (!cur) return;
      markTaskResultSeen(ev.request_id ?? requestIdRef.current);
      actingRef.current = null;
      requestIdRef.current = null;
      setActing(null);
      report(cur, ev);
    },
    [report]
  );

  const handleWs = useCallback(
    (msg: WSDashboardMessage) => {
      if (msg.machine_id !== machineId) return;
      if (msg.type === "package.result") {
        const owner = requestEventOwner((msg.data as { request_id?: unknown })?.request_id, requestIdRef.current);
        if (owner === "pending") pendingRef.current.push(msg);
        else if (owner === "mine") finish(msg.data as PackageResultEvent);
      } else if (msg.type === "task.updated") {
        const d = msg.data as { request_id?: unknown; status?: unknown };
        if (d.status === "EXPIRED" && d.request_id && d.request_id === requestIdRef.current) {
          finish({ request_id: null, action_id: "", success: false, code: "PACKAGE_FAILED", packages: [], error: t("expired"), output_tail: "" });
        }
      }
    },
    [machineId, finish, t]
  );
  const { connected } = useWebSocket({ onMessage: handleWs });
  const connectedRef = useRef(false);
  connectedRef.current = connected;

  // Coming back: an install / remove still running on this machine.
  // followGenRef: bumped on unmount / machine change — a run() still awaiting
  // its HTTP reply from a previous mount must not start following again.
  useEffect(() => {
    let cancelled = false;
    const gen = ++followGenRef.current;
    actingRef.current = null;
    requestIdRef.current = null;
    pendingRef.current = [];
    setActing(null);
    api
      .currentTask(machineId, PACKAGE_TASK_KINDS)
      .then(async ({ task }) => {
        if (cancelled || gen !== followGenRef.current || actingRef.current) return;
        if (task) {
          requestIdRef.current = task.requestId;
          const next = { name: taskPackages(task).join(", ") || "?", kind: task.kind === "PACKAGE_REMOVE" ? ("remove" as const) : ("install" as const) };
          actingRef.current = next;
          setActing(next);
          return;
        }
        // nothing running: an install / remove that finished while the tab was not shown
        const { task: done } = await api.latestTask(machineId, PACKAGE_TASK_KINDS, "finished");
        if (cancelled || gen !== followGenRef.current || actingRef.current || !isReplayable(done, Date.now(), isTaskResultSeen)) return;
        const ev = packageResultFromTask(done, t("expired"));
        if (!ev) return;
        markTaskResultSeen(done.requestId);
        const name = (ev.packages.length ? ev.packages : taskPackages(done)).join(", ") || "?";
        report({ name, kind: done.kind === "PACKAGE_REMOVE" ? "remove" : "install" }, ev, { finishedAt: done.finishedAt });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      // unmounted / other machine: this instance stops following (a socket
      // closing late must not report the outcome a second time)
      followGenRef.current++;
      actingRef.current = null;
      requestIdRef.current = null;
      pendingRef.current = [];
    };
  }, [machineId]);

  // A task that never answers (backend restarted…): stop waiting.
  useEffect(() => {
    if (!acting) return;
    const id = setTimeout(() => {
      if (!actingRef.current) return;
      actingRef.current = null;
      requestIdRef.current = null;
      setActing(null);
      toast.error(t("expired"));
    }, PACKAGE_CLIENT_TIMEOUT_MS);
    return () => clearTimeout(id);
  }, [acting, t]);

  const run = async (name: string, kind: "install" | "remove") => {
    const next = { name, kind };
    const gen = followGenRef.current;
    requestIdRef.current = null;
    pendingRef.current = [];
    actingRef.current = next;
    setActing(next);
    // listen before starting: a fast failure must not be lost
    const until = Date.now() + 5_000;
    while (!connectedRef.current && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    try {
      const res = kind === "install" ? await api.installPackage(machineId, name) : await api.removePackage(machineId, name);
      if (gen !== followGenRef.current) return; // left meanwhile: the screen shown now follows it
      requestIdRef.current = res.request_id;
      const pending = pendingRef.current;
      pendingRef.current = [];
      for (const msg of pending) {
        if (requestEventOwner((msg.data as { request_id?: unknown })?.request_id, res.request_id) === "mine") finish(msg.data as PackageResultEvent);
      }
    } catch (err) {
      if (gen === followGenRef.current) {
        actingRef.current = null;
        setActing(null);
      }
      // a refused start is still reported, even if the user left meanwhile
      const busy = busyAptKind(err);
      toast.error(busy !== null ? t("aptBusy", { kind: t(`taskKinds.${busy}`, { defaultValue: busy }) }) : getErrorMessage(err));
    }
  };

  const handleInstall = async (name: string) => {
    if (!(await confirm({ title: t("confirmInstall", { name }), confirmLabel: t("common:actions.install"), variant: "primary" }))) return;
    await run(name, "install");
  };

  const handleRemove = async (name: string) => {
    if (!(await confirm({ title: t("confirmRemove", { name }), confirmLabel: t("common:actions.uninstall"), variant: "danger" }))) return;
    await run(name, "remove");
  };

  // Dedup by name (keep the most recent version per suite/component)
  const dedupedResults = useMemo(() => {
    const seen = new Map<string, AptPackage>();
    for (const r of results) {
      if (!seen.has(r.name)) seen.set(r.name, r);
    }
    return Array.from(seen.values());
  }, [results]);

  return (
    <div className="space-y-4">
      {/* Search bar */}
      <div className="flex items-center gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2" style={{ color: "var(--nx-text-weak)" }} />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("searchPlaceholder")}
            className="w-full rounded-lg border border-input bg-background pl-9 pr-3 py-2 text-sm"
            autoFocus
          />
        </div>
        <select
          value={suite}
          onChange={(e) => setSuite(e.target.value)}
          className="rounded-lg border border-input bg-background px-3 py-2 text-sm"
        >
          <option value="noble">noble (24.04)</option>
          <option value="jammy">jammy (22.04)</option>
          <option value="bookworm">bookworm (Debian 12)</option>
        </select>
        {searching && <Loader2 className="w-5 h-5 animate-spin" style={{ color: "var(--nx-text-weak)" }} />}
      </div>

      {/* BUGS-R0 2c — the running install / remove (also found again when the tab comes back) */}
      {acting && (
        <div role="status" className="flex items-center gap-2 rounded-lg border border-border bg-elevated px-4 py-2.5 text-sm" data-testid="package-task-running">
          <Loader2 className="w-4 h-4 animate-spin" style={{ color: "var(--nx-primary)" }} />
          <span>{t(acting.kind === "install" ? "runningInstall" : "runningRemove", { name: acting.name })}</span>
        </div>
      )}

      {error && (
        <div className="rounded-lg bg-destructive/10 border border-destructive/20 px-4 py-3 text-sm text-destructive">
          {error}
        </div>
      )}

      {/* Empty state */}
      {!query && (
        <div className="rounded-xl border border-border p-8 text-center" style={{ background: "var(--nx-bg-surface)" }}>
          <Package className="w-8 h-8 mx-auto mb-2" style={{ color: "var(--nx-text-weak)" }} />
          <p className="text-sm" style={{ color: "var(--nx-text-weak)" }}>
            {t("emptyHint")}
          </p>
          <p className="text-xs mt-2" style={{ color: "var(--nx-text-weak)" }}>
            {t("catalogHint")}
          </p>
        </div>
      )}

      {query && query.length >= 2 && !searching && dedupedResults.length === 0 && !error && (
        <div className="rounded-xl border border-border p-8 text-center" style={{ background: "var(--nx-bg-surface)" }}>
          <p className="text-sm" style={{ color: "var(--nx-text-weak)" }}>
            {t("noResults", { query, suite })}
          </p>
        </div>
      )}

      {/* Results */}
      {dedupedResults.length > 0 && (
        <div className="space-y-2">
          <div className="text-xs" style={{ color: "var(--nx-text-weak)" }}>
            {t("count", { count: dedupedResults.length })}
          </div>
          <div className="rounded-xl border border-border overflow-hidden" style={{ background: "var(--nx-bg-surface)" }}>
            {dedupedResults.map((pkg) => (
              <div
                key={`${pkg.name}-${pkg.version}`}
                className="border-t first:border-t-0 px-4 py-3 flex items-start justify-between gap-4"
                style={{ borderColor: "var(--nx-border)" }}
              >
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono text-sm font-semibold">{pkg.name}</span>
                    <span className="text-xs font-mono" style={{ color: "var(--nx-text-weak)" }}>{pkg.version}</span>
                    <span className="text-[10px] uppercase px-1.5 py-0.5 rounded"
                      style={{ background: "var(--nx-bg-elevated)", color: "var(--nx-text-weak)" }}>
                      {pkg.component}
                    </span>
                    {pkg.section && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded"
                        style={{ background: "var(--nx-info-subtle)", color: "var(--nx-info)" }}>
                        {pkg.section}
                      </span>
                    )}
                    {pkg.size && (
                      <span className="text-[10px]" style={{ color: "var(--nx-text-weak)" }}>
                        {formatSize(pkg.size)}
                      </span>
                    )}
                  </div>
                  <p className="text-xs mt-1 truncate" style={{ color: "var(--nx-text-weak)" }}>
                    {getTitle(pkg.description)}
                  </p>
                </div>
                <div className="flex gap-2 shrink-0">
                  <button
                    onClick={() => handleInstall(pkg.name)}
                    disabled={acting !== null}
                    className="inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium transition-colors"
                    style={{ border: "1px solid var(--nx-success)", color: "var(--nx-success)" }}
                  >
                    {acting?.name === pkg.name && acting.kind === "install" ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Download className="w-3.5 h-3.5" />
                    )}
                    {t("common:actions.install")}
                  </button>
                  <button
                    onClick={() => handleRemove(pkg.name)}
                    disabled={acting !== null}
                    className="inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium transition-colors"
                    style={{ border: "1px solid var(--nx-danger)", color: "var(--nx-danger)" }}
                  >
                    {acting?.name === pkg.name && acting.kind === "remove" ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="w-3.5 h-3.5" />
                    )}
                    {t("common:actions.remove")}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
      {ConfirmDialogElement}
    </div>
  );
}
