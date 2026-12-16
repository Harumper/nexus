import { useState, useEffect, useCallback, useRef } from "react";
import { Search, Package, Download, Trash2, Loader2, RefreshCw, Stethoscope, ScrollText, Lock } from "lucide-react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { api } from "../services/api";
import { getErrorMessage } from "../services/errors";
import { useAuth } from "../hooks/useAuth";
import { hasOperatorRights } from "../services/roles";
import { useWebSocket } from "../hooks/useWebSocket";
import type { WSDashboardMessage } from "../types";
import { formatDateTime, NO_SECONDS } from "../lib/format";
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
import {
  callErrorKind,
  journalLine,
  normalizeSearch,
  retryAfterSeconds,
  rowActions,
  rowVersion,
  type CallErrorKind,
  type PackageSearchResponse,
} from "../services/package-plan";
import { Button } from "./ui";
import PackageActionDialog, { type PackageJob, type PackageWindow } from "./PackageActionDialog";

interface PackagesTabProps {
  machineId: string;
  /** A half-installed package: open the apt diagnosis (Updates tab). */
  onDiagnose?: () => void;
}

type Op = "install" | "remove";

// PKG-SEARCH-2 — the machine's own apt: the search is the machine's
// (`package.search`: its distribution, its sources, its dpkg state), launched
// on submit only (every search is an audited agent action). Installing or
// removing = ONE window (PackageActionDialog): the machine's plan, then the
// task's live journal. The install / remove itself is the PACKAGE_INSTALL /
// PACKAGE_REMOVE apt task (BUGS-R0 2c): its outcome is the agent's answer
// (`package.result`, by request_id), found again when the tab comes back.
export default function PackagesTab({ machineId, onDiagnose }: PackagesTabProps) {
  const { t } = useTranslation(["packages", "common"]);
  const { user } = useAuth();
  const canOperate = hasOperatorRights(user?.role);

  // ---- search ----
  const [query, setQuery] = useState("");
  const [searched, setSearched] = useState<string | null>(null);
  const [data, setData] = useState<PackageSearchResponse | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<{ kind: CallErrorKind; message: string } | null>(null);
  const searchGen = useRef(0);

  const callMessage = useCallback(
    (kind: CallErrorKind, err: unknown) => {
      if (kind === "failed" || kind === "timeout") return t(`errors.call.${kind}`, { error: getErrorMessage(err) });
      if (kind === "rateLimited") return t("errors.call.rateLimited", { seconds: retryAfterSeconds(err) ?? 60 });
      return t(`errors.call.${kind}`);
    },
    [t],
  );

  const runSearch = useCallback(
    async (q: string) => {
      const gen = ++searchGen.current;
      setSearching(true);
      setSearchError(null);
      try {
        const res = await api.machinePackageSearch(machineId, q);
        if (gen !== searchGen.current) return;
        setData(res.data);
        setSearched(q);
      } catch (err) {
        if (gen !== searchGen.current) return;
        const kind = callErrorKind(err);
        setSearchError({ kind, message: callMessage(kind, err) });
        setData(null);
      } finally {
        if (gen === searchGen.current) setSearching(false);
      }
    },
    [machineId, callMessage],
  );

  const normalized = normalizeSearch(query);
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (normalized) void runSearch(normalized);
  };

  // ---- "Refresh the index" = the update check (apt-get update under the apt lock) ----
  const [refreshRid, setRefreshRid] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const refreshRidRef = useRef<string | null>(null);
  refreshRidRef.current = refreshRid;
  const searchedRef = useRef<string | null>(null);
  searchedRef.current = searched;

  const refreshIndex = async () => {
    setRefreshing(true);
    try {
      const r = await api.updatesCheck(machineId);
      setRefreshRid(r.request_id);
    } catch (err) {
      setRefreshing(false);
      const busy = busyAptKind(err);
      toast.error(busy !== null ? t("aptBusy", { kind: t(`taskKinds.${busy}`, { defaultValue: busy }) }) : getErrorMessage(err));
    }
  };

  // ---- the window and the install / remove task ----
  const [win, setWin] = useState<PackageWindow | null>(null);
  const [job, setJob] = useState<PackageJob | null>(null);
  const winRef = useRef<PackageWindow | null>(null);
  winRef.current = win;
  const jobRef = useRef<PackageJob | null>(null);
  jobRef.current = job;
  const requestIdRef = useRef<string | null>(null);
  const pendingRef = useRef<WSDashboardMessage[]>([]);
  const followGenRef = useRef(0);
  const planGen = useRef(0);

  const openPlan = useCallback(
    async (op: Op, name: string) => {
      const gen = ++planGen.current;
      setWin({ phase: "plan-loading", op, name });
      try {
        const res = await api.machinePackagePlan(machineId, op, name);
        if (gen !== planGen.current) return;
        setWin({ phase: "plan", op, name, plan: res.data });
      } catch (err) {
        if (gen !== planGen.current) return;
        const kind = callErrorKind(err);
        setWin({ phase: "plan-error", op, name, kind, message: callMessage(kind, err) });
      }
    },
    [machineId, callMessage],
  );

  const outcomeText = useCallback(
    (cur: { name: string; op: Op }, ev: PackageResultEvent) => {
      if (ev.success) return cur.op === "install" ? t("toastInstalled", { name: cur.name }) : t("toastRemoved", { name: cur.name });
      const last = (ev.output_tail || "").split("\n").filter(Boolean).slice(-1)[0] ?? "";
      return t(packageFailureKey(ev.code), { name: cur.name, error: ev.error || last });
    },
    [t],
  );

  /** A finished task seen in no window (another tab / came back): a toast. */
  const report = useCallback(
    (cur: { name: string; op: Op }, ev: PackageResultEvent, meta?: ReplayMeta) => {
      const note = replayToastOptions(meta);
      if (ev.success) toast.success(outcomeText(cur, ev), note);
      else toast.error(outcomeText(cur, ev), note);
    },
    [outcomeText],
  );

  const finish = useCallback(
    (ev: PackageResultEvent) => {
      const cur = jobRef.current;
      if (!cur || cur.status !== "working") return;
      markTaskResultSeen(ev.request_id ?? requestIdRef.current);
      requestIdRef.current = null;
      const ended: PackageJob = { ...cur, status: ev.success ? "success" : "failed", outcome: outcomeText(cur, ev) };
      jobRef.current = ended;
      setJob(ended);
      // the window shows the outcome; closed → a toast, and the job is done
      if (winRef.current?.phase !== "journal") {
        report(cur, ev);
        jobRef.current = null;
        setJob(null);
      }
      // the machine changed: its state on the rows too
      if (searchedRef.current) void runSearch(searchedRef.current);
    },
    [outcomeText, report, runSearch],
  );

  const appendLine = useCallback((line: string) => {
    const cur = jobRef.current;
    if (!cur) return;
    const next = { ...cur, lines: [...cur.lines, line] };
    jobRef.current = next;
    setJob(next);
  }, []);

  const handleWs = useCallback(
    (msg: WSDashboardMessage) => {
      if (msg.machine_id !== machineId) return;
      const d = (msg.data ?? {}) as { request_id?: unknown; status?: unknown; line?: unknown; success?: unknown };
      if (msg.type === "package.result" || msg.type === "task.progress") {
        if (!jobRef.current || jobRef.current.status !== "working") return;
        const owner = requestEventOwner(d.request_id, requestIdRef.current);
        if (owner === "pending") pendingRef.current.push(msg);
        else if (owner === "mine") {
          if (msg.type === "package.result") finish(msg.data as PackageResultEvent);
          else {
            const l = journalLine(d.line);
            if (l) appendLine(l);
          }
        }
      } else if (msg.type === "task.updated") {
        if (d.status === "EXPIRED" && d.request_id && d.request_id === requestIdRef.current) {
          finish({ request_id: null, action_id: "", success: false, code: "PACKAGE_FAILED", packages: [], error: t("expired"), output_tail: "" });
        }
      } else if (msg.type === "updates.check.result") {
        if (typeof d.request_id === "string" && d.request_id === refreshRidRef.current) {
          setRefreshRid(null);
          setRefreshing(false);
          if (d.success === false) toast.error(t("index.refreshFailed", { error: String((msg.data as { error?: unknown })?.error ?? "") }));
          else {
            toast.success(t("index.refreshed"));
            if (searchedRef.current) void runSearch(searchedRef.current);
          }
        }
      }
    },
    [machineId, finish, appendLine, runSearch, t],
  );
  const { connected } = useWebSocket({ onMessage: handleWs });
  const connectedRef = useRef(false);
  connectedRef.current = connected;

  /** Replays the messages that came before the request id was known. */
  const drainPending = useCallback(
    (rid: string) => {
      const pending = pendingRef.current;
      pendingRef.current = [];
      for (const msg of pending) {
        if (requestEventOwner((msg.data as { request_id?: unknown })?.request_id, rid) !== "mine") continue;
        if (msg.type === "package.result") finish(msg.data as PackageResultEvent);
        else {
          const l = journalLine((msg.data as { line?: unknown })?.line);
          if (l) appendLine(l);
        }
      }
    },
    [finish, appendLine],
  );

  // Coming back: an install / remove still running on this machine (its
  // journal so far), or one that finished while the tab was not shown.
  useEffect(() => {
    let cancelled = false;
    const gen = ++followGenRef.current;
    requestIdRef.current = null;
    pendingRef.current = [];
    jobRef.current = null;
    setJob(null);
    setWin(null);
    setData(null);
    setSearched(null);
    setSearchError(null);
    setRefreshRid(null);
    setRefreshing(false);
    api
      .currentTask(machineId, PACKAGE_TASK_KINDS)
      .then(async ({ task }) => {
        if (cancelled || gen !== followGenRef.current || jobRef.current) return;
        if (task) {
          requestIdRef.current = task.requestId;
          const next: PackageJob = {
            op: task.kind === "PACKAGE_REMOVE" ? "remove" : "install",
            name: taskPackages(task).join(", ") || "?",
            status: "working",
            lines: (task.log ?? []).map(journalLine).filter((l): l is string => l !== null),
            outcome: null,
          };
          jobRef.current = next;
          setJob(next);
          return;
        }
        const { task: done } = await api.latestTask(machineId, PACKAGE_TASK_KINDS, "finished");
        if (cancelled || gen !== followGenRef.current || jobRef.current || !isReplayable(done, Date.now(), isTaskResultSeen)) return;
        const ev = packageResultFromTask(done, t("expired"));
        if (!ev) return;
        markTaskResultSeen(done.requestId);
        const name = (ev.packages.length ? ev.packages : taskPackages(done)).join(", ") || "?";
        report({ name, op: done.kind === "PACKAGE_REMOVE" ? "remove" : "install" }, ev, { finishedAt: done.finishedAt });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      followGenRef.current++;
      jobRef.current = null;
      requestIdRef.current = null;
      pendingRef.current = [];
    };
  }, [machineId]);

  // A task that never answers (backend restarted…): stop waiting.
  const working = job?.status === "working";
  useEffect(() => {
    if (!working) return;
    const id = setTimeout(() => {
      if (jobRef.current?.status === "working") {
        finish({ request_id: null, action_id: "", success: false, code: "PACKAGE_FAILED", packages: [], error: t("expired"), output_tail: "" });
      }
    }, PACKAGE_CLIENT_TIMEOUT_MS);
    return () => clearTimeout(id);
  }, [working, finish, t]);

  /** "Install" / "Remove" in the plan: the same window becomes the journal. */
  const confirm = async () => {
    const w = winRef.current;
    if (!w || w.phase !== "plan" || jobRef.current?.status === "working") return;
    const { op, name } = w;
    const gen = followGenRef.current;
    requestIdRef.current = null;
    pendingRef.current = [];
    const next: PackageJob = { op, name, status: "working", lines: [], outcome: null };
    jobRef.current = next;
    setJob(next);
    setWin({ phase: "journal", op, name });
    // listen before starting: a fast answer must not be lost
    const until = Date.now() + 5_000;
    while (!connectedRef.current && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    try {
      const res = op === "install" ? await api.installPackage(machineId, name) : await api.removePackage(machineId, name);
      if (gen !== followGenRef.current) return; // left meanwhile: the screen shown now follows it
      requestIdRef.current = res.request_id;
      drainPending(res.request_id);
    } catch (err) {
      const busy = busyAptKind(err);
      const message = busy !== null ? t("aptBusy", { kind: t(`taskKinds.${busy}`, { defaultValue: busy }) }) : getErrorMessage(err);
      if (gen !== followGenRef.current) {
        toast.error(message); // a refused start is still reported, even if the user left meanwhile
        return;
      }
      const failed: PackageJob = { ...next, status: "failed", outcome: t("startRefused", { error: message }) };
      jobRef.current = failed;
      setJob(failed);
      if (winRef.current?.phase !== "journal") {
        toast.error(message);
        jobRef.current = null;
        setJob(null);
      }
    }
  };

  const closeWindow = () => {
    planGen.current++;
    setWin(null);
    // a finished job is done once its window is closed
    if (jobRef.current && jobRef.current.status !== "working") {
      jobRef.current = null;
      setJob(null);
    }
  };

  const busy = job?.status === "working";
  const results = data?.results ?? [];

  return (
    <div className="space-y-4">
      {/* Search (on submit: each search is an audited action on the machine) */}
      <form className="flex items-center gap-3" onSubmit={submit} role="search">
        <div className="relative flex-1">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2" style={{ color: "var(--nx-text-weak)" }} />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("searchPlaceholder")}
            aria-label={t("searchLabel")}
            maxLength={64}
            className="w-full rounded-lg border border-input bg-background pl-9 pr-3 py-2 text-sm"
            autoFocus
          />
        </div>
        <Button type="submit" variant="primary" size="md" disabled={!normalized || searching}>
          {searching ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
          {t("searchButton")}
        </Button>
      </form>
      {query.trim() !== "" && !normalized && <p className="text-xs" style={{ color: "var(--nx-warning)" }}>{t("invalidQuery")}</p>}

      {/* apt's index on the machine: its date, and refreshing it (the update check) */}
      <div className="flex items-center gap-3 flex-wrap text-xs" style={{ color: "var(--nx-text-weak)" }} data-testid="apt-index">
        <span>
          {data
            ? data.index_updated_at
              ? t("index.updatedAt", { date: formatDateTime(data.index_updated_at, NO_SECONDS) })
              : t("index.never")
            : t("index.unknown")}
        </span>
        {canOperate && <button
          type="button"
          onClick={refreshIndex}
          disabled={refreshing}
          className="inline-flex items-center gap-1 rounded px-2 py-1 font-medium disabled:opacity-50"
          style={{ border: "0.0625rem solid var(--nx-border)", color: "var(--nx-text)" }}
          title={t("index.refreshTitle")}
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin" : ""}`} />
          {refreshing ? t("index.refreshing") : t("index.refresh")}
        </button>}
      </div>

      {/* the running install / remove (also found again when the tab comes back) */}
      {job && job.status === "working" && win?.phase !== "journal" && (
        <div role="status" className="flex items-center gap-2 rounded-lg border border-border bg-elevated px-4 py-2.5 text-sm" data-testid="package-task-running">
          <Loader2 className="w-4 h-4 animate-spin" style={{ color: "var(--nx-primary)" }} />
          <span className="flex-1">{t(job.op === "install" ? "runningInstall" : "runningRemove", { name: job.name })}</span>
          <button
            type="button"
            onClick={() => setWin({ phase: "journal", op: job.op, name: job.name })}
            className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium"
            style={{ border: "0.0625rem solid var(--nx-border)" }}
          >
            <ScrollText className="w-3.5 h-3.5" />
            {t("viewJournal")}
          </button>
        </div>
      )}

      {searchError && (
        <div className="rounded-lg bg-destructive/10 border border-destructive/20 px-4 py-3 text-sm text-destructive" role="alert" data-testid="search-error" data-kind={searchError.kind}>
          {searchError.message}
        </div>
      )}

      {!data && !searchError && !searching && (
        <div className="rounded-xl border border-border p-8 text-center" style={{ background: "var(--nx-bg-surface)" }}>
          <Package className="w-8 h-8 mx-auto mb-2" style={{ color: "var(--nx-text-weak)" }} />
          <p className="text-sm" style={{ color: "var(--nx-text-weak)" }}>{t("emptyHint")}</p>
          <p className="text-xs mt-2" style={{ color: "var(--nx-text-weak)" }}>{t("machineHint")}</p>
        </div>
      )}

      {data && results.length === 0 && (
        <div className="rounded-xl border border-border p-8 text-center" style={{ background: "var(--nx-bg-surface)" }}>
          <p className="text-sm" style={{ color: "var(--nx-text-weak)" }}>{t("noResults", { query: data.query })}</p>
        </div>
      )}

      {data && results.length > 0 && (
        <div className="space-y-2">
          <div className="text-xs" style={{ color: "var(--nx-text-weak)" }} data-testid="search-count">
            {data.total > results.length ? t("countCapped", { shown: results.length, total: data.total }) : t("count", { count: results.length })}
          </div>
          <div className="rounded-xl border border-border overflow-hidden" style={{ background: "var(--nx-bg-surface)" }}>
            {results.map((pkg) => {
              const acts = rowActions(pkg, canOperate);
              const ver = rowVersion(pkg);
              return (
                <div
                  key={pkg.name}
                  className="border-t first:border-t-0 px-4 py-3 flex items-start justify-between gap-4"
                  style={{ borderColor: "var(--nx-border)" }}
                  data-testid="package-row"
                  data-name={pkg.name}
                  data-state={pkg.state}
                >
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono text-sm font-semibold">{pkg.name}</span>
                      {ver.kind !== "none" && (
                        <span className="text-xs font-mono" style={{ color: "var(--nx-text-weak)" }} title={t(`version.${ver.kind}`)}>
                          {ver.version}
                        </span>
                      )}
                      <span
                        className="text-[0.625rem] uppercase px-1.5 py-0.5 rounded"
                        style={
                          pkg.state === "installed"
                            ? { background: "var(--nx-success-subtle)", color: "var(--nx-success)" }
                            : pkg.state === "incomplete"
                              ? { background: "var(--nx-warning-subtle)", color: "var(--nx-warning)" }
                              : { background: "var(--nx-bg-elevated)", color: "var(--nx-text-weak)" }
                        }
                      >
                        {t(`state.${pkg.state}`)}
                      </span>
                      {pkg.held && (
                        <span className="inline-flex items-center gap-1 text-[0.625rem] uppercase px-1.5 py-0.5 rounded" style={{ background: "var(--nx-info-subtle)", color: "var(--nx-info)" }} title={t("heldTitle")}>
                          <Lock className="w-3 h-3" />
                          {t("held")}
                        </span>
                      )}
                      {pkg.match === "provides" && (
                        <span className="text-[0.625rem] px-1.5 py-0.5 rounded" style={{ background: "var(--nx-bg-elevated)", color: "var(--nx-text-weak)" }} title={t("providesTitle", { query: data.query })}>
                          {t("provides")}
                        </span>
                      )}
                    </div>
                    <p className="text-xs mt-1 truncate" style={{ color: "var(--nx-text-weak)" }}>{pkg.summary}</p>
                  </div>
                  <div className="flex gap-2 shrink-0">
                    {acts.diagnose && onDiagnose && (
                      <button
                        type="button"
                        onClick={onDiagnose}
                        className="inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium"
                        style={{ border: "0.0625rem solid var(--nx-warning)", color: "var(--nx-warning)" }}
                        title={t("diagnoseTitle")}
                      >
                        <Stethoscope className="w-3.5 h-3.5" />
                        {t("diagnose")}
                      </button>
                    )}
                    {acts.install && (
                      <button
                        type="button"
                        onClick={() => openPlan("install", pkg.name)}
                        disabled={busy}
                        className="inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium disabled:opacity-50"
                        style={{ border: "0.0625rem solid var(--nx-success)", color: "var(--nx-success)" }}
                      >
                        <Download className="w-3.5 h-3.5" />
                        {t("common:actions.install")}
                      </button>
                    )}
                    {acts.remove && (
                      <button
                        type="button"
                        onClick={() => openPlan("remove", pkg.name)}
                        disabled={busy}
                        className="inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium disabled:opacity-50"
                        style={{ border: "0.0625rem solid var(--nx-danger)", color: "var(--nx-danger)" }}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        {t("common:actions.remove")}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          {!canOperate && <p className="text-xs" style={{ color: "var(--nx-text-weak)" }}>{t("readOnlyNote")}</p>}
        </div>
      )}

      <PackageActionDialog
        win={win}
        job={job}
        onClose={closeWindow}
        onConfirm={confirm}
        onRetryPlan={() => win && openPlan(win.op, win.name)}
      />
    </div>
  );
}
