import { useState, useEffect, useRef, type ReactNode } from "react";
import { formatDateTime, NO_SECONDS } from "../lib/format";
import { ShieldCheck, AlertTriangle, Lightbulb, Loader2, Play, RefreshCw, Flame, Wrench, Check, CheckCircle2, KeyRound, Network, TrendingUp, Eye, ChevronUp, ChevronDown, ArrowLeft, X } from "lucide-react";
import { AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid } from "recharts";
import { toast } from "sonner";
import { Trans, useTranslation } from "react-i18next";
import { api } from "../services/api";
import { getErrorMessage } from "../services/errors";
import { useConfirm, Dialog, Textarea, Button, Input } from "./ui";
import SecurityAuditDialog, { type Status as AuditStatus } from "./SecurityAuditDialog";
import { toolStartError, useToolTask } from "../hooks/useToolTask";
import { toolFailureDetail, type ToolResultEvent } from "../services/tool-task";
import { replayToastOptions } from "../services/task-replay-note";
import type { ReplayMeta } from "../services/task-replay";
import LynisControl from "./LynisControl";
import LynisFindings from "./LynisFindings";
import { lynisVersionNote, SSH_OPTIONS_DEFAULT, MAX_SESSIONS_RANGE, type FindingsResponse, type RemedyId, type SshOptions } from "../services/lynis-remediation";
import { useRole } from "../hooks/useRole";
import AuditScheduleControl from "./AuditScheduleCard";
import { offersAudit, type LynisView } from "../services/lynis-state";
import type { SecurityAuditResult, ListeningService, SecurityScanPoint, MachineTaskView, ComparisonStatusView } from "../types";

const F2B_ACTION = "security.harden_fail2ban";
const AUTOUPD_ACTION = "security.enable_auto_updates";
const TOOL_ACTIONS = [F2B_ACTION, AUTOUPD_ACTION] as const;

interface SecurityTabProps {
  machineId: string;
  /** LYNIS-UX-1: a finding's link to another tab of the machine (PKGS-7392 → updates). */
  onOpenTab?: (tab: "updates") => void;
  /** KRNL-5830: the machine page's reboot (its own confirmation). */
  onReboot?: () => void;
}

type Pending = { kind: "sshd" | "firewall"; requestId: string; expiresAt: number };

// Reconstructs a SecurityAuditResult from the last persisted scan (trend).
// Only the TEXTS of warnings/suggestions are not kept in the database →
// empty lists; everything else (index, counters, remediations) is exact.
// Lets us display the last known posture on mount, instead of a bogus
// "No audit yet" while the trend shows scans.
function scanPointToResult(p: SecurityScanPoint): SecurityAuditResult {
  return {
    hardening_index: p.hardeningIndex,
    lynis_version: "",
    warnings: [],
    suggestions: [],
    warning_count: p.warningCount,
    suggestion_count: p.suggestionCount,
    firewall_active: p.firewallActive,
    firewall_empty_ruleset: false,
    scan_date: p.scannedAt,
    lynis_installed_now: false,
    lynis_path: "",
    fail2ban_installed: p.fail2banActive,
    fail2ban_active: p.fail2banActive,
    auto_updates_active: p.autoUpdatesActive,
    ssh_hardened: p.sshHardened,
    execution: p.execution === "UNIT_FALLBACK" ? "agent-unit" : p.execution === "TRANSIENT" ? "task" : undefined,
  };
}

// BUGS-R0 2c — the full result kept on the last successful audit task.
function fullAuditResult(task: MachineTaskView | null | undefined): SecurityAuditResult | null {
  const r = task?.result as Partial<SecurityAuditResult> | null | undefined;
  if (!r || typeof r !== "object" || typeof r.hardening_index !== "number") return null;
  return {
    ...(r as SecurityAuditResult),
    warnings: Array.isArray(r.warnings) ? r.warnings : [],
    suggestions: Array.isArray(r.suggestions) ? r.suggestions : [],
  };
}

// "Hardening" tab: Lynis audit (read-only) + 1-click remediations
// (fail2ban, auto-updates, SSH with watchdog) + firewall wizard (60s watchdog).
export default function SecurityTab({ machineId, onOpenTab, onReboot }: SecurityTabProps) {
  const { t } = useTranslation(["security", "common", "packages"]);
  const [result, setResult] = useState<SecurityAuditResult | null>(null);
  // LYNIS-UX-1 — the last audit's findings, normalized by the backend
  const [findingsResp, setFindingsResp] = useState<FindingsResponse | null>(null);
  const findings = findingsResp?.audit ?? null;
  // LYNIS-UX-2: accepting a finding is a write (OPERATOR / ADMIN), like the backend route;
  // RO-BUTTONS: so are the remediations (READONLY audits and reads); ADMIN-NETCFG:
  // the firewall policy and the SSH hardening are ADMIN (ADMIN_NETCFG_ACTIONS), fail2ban
  // too (ADMIN_ACCESS_ACTIONS)
  const { canOperate, isAdmin } = useRole();
  const canAccept = canOperate;
  const [highlight, setHighlight] = useState<RemedyId | null>(null);
  const loadFindings = () =>
    api
      .securityFindings(machineId)
      .then((r) => setFindingsResp(r))
      .catch(() => setFindingsResp(null));
  // A finding's "fix" button: brings the remediation's row into view (its own
  // preview and confirmation apply it — never a blind apply from the list).
  const showRemediation = (id: RemedyId) => {
    setHighlight(id);
    document.getElementById(`remediation-${id}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    window.setTimeout(() => setHighlight((h) => (h === id ? null : h)), 2500);
  };
  // result reconstructed from history (warnings/suggestions detail absent).
  const [resultStale, setResultStale] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false); // the audit's component is mounted (it follows the audit)
  // LYNIS-UX-5 — its drawer is shown; closed = the audit goes on, the tab shows
  // "Audit running…", which reopens it with the journal so far.
  const [auditVisible, setAuditVisible] = useState(false);
  const [auditStatus, setAuditStatus] = useState<AuditStatus>("working");
  const auditVisibleRef = useRef(false);
  useEffect(() => {
    auditVisibleRef.current = auditVisible;
  }, [auditVisible]);
  // an audit that SUCCEEDED while its drawer was closed: nothing left to show
  // (the tab has its result); a failed one stays behind the indicator.
  useEffect(() => {
    if (auditOpen && !auditVisible && auditStatus === "success") {
      setAuditOpen(false);
      setAuditAttach(null);
      setLynisReloadKey((k) => k + 1);
    }
  }, [auditOpen, auditVisible, auditStatus]);
  // BUGS-R0 2c — an audit found RUNNING when the tab opens: the dialog follows it.
  const [auditAttach, setAuditAttach] = useState<MachineTaskView | null>(null);
  // When the result shown was obtained (full result of the last audit task).
  const [resultAt, setResultAt] = useState<string | null>(null);
  const liveResultRef = useRef(false);
  // BUGS-R0 2b — an audit's answer (result / LYNIS_NOT_INSTALLED) updates the
  // known Lynis state server-side: re-read it when the dialog closes.
  const [lynisReloadKey, setLynisReloadKey] = useState(0);
  const [lynisView, setLynisView] = useState<LynisView>("unknown");
  const [applying, setApplying] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [remaining, setRemaining] = useState(0);
  const countdownRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const { confirm, ConfirmDialogElement } = useConfirm();

  // Firewall wizard: detected services + selection of ports to allow.
  const [fwServices, setFwServices] = useState<ListeningService[] | null>(null);
  const [fwDockerServices, setFwDockerServices] = useState<ListeningService[]>([]);
  const [fwSelected, setFwSelected] = useState<Set<string>>(new Set());
  const [fwLoading, setFwLoading] = useState(false);
  const [bannerOpen, setBannerOpen] = useState(false);
  const [bannerText, setBannerText] = useState(() => t("bannerDialog.defaultBanner"));
  const [f2bOpen, setF2bOpen] = useState(false);
  const [f2bBantime, setF2bBantime] = useState("1h");
  const [f2bFindtime, setF2bFindtime] = useState("10m");
  const [f2bMaxretry, setF2bMaxretry] = useState("5");
  // Posture modified by a remediation but audit not re-run yet
  // (index/findings not recomputed) → "re-run an audit" banner.
  const [postureDirty, setPostureDirty] = useState(false);
  // Overview (trend graph + stats) collapsed by default: the page
  // opens directly on the remediations list (better focus).
  const [overviewOpen, setOverviewOpen] = useState(false);
  // Inline preview (dry-run) expanded under a remediation. `previewLoading` = key
  // currently loading its preview.
  const [preview, setPreview] = useState<{
    key: string;
    title: string;
    changes: { path: string; content: string }[];
    note?: string;
    applyLabel: string;
    onApply: () => void;
  } | null>(null);
  const [previewLoading, setPreviewLoading] = useState<string | null>(null);
  // LYNIS-AGENT — "Harden SSH" options, unchecked by default (Nexus' defaults);
  // the preview is re-read from the agent with them, the apply sends them.
  const [sshOpts, setSshOpts] = useState<SshOptions>(SSH_OPTIONS_DEFAULT);
  const sshOptsRef = useRef<SshOptions>(SSH_OPTIONS_DEFAULT);

  // Scan history (index trend). Loaded on mount.
  const [history, setHistory] = useState<SecurityScanPoint[]>([]);
  const [trend, setTrend] = useState<{ status: ComparisonStatusView; delta: number | null } | null>(null);

  const loadHistory = async (): Promise<SecurityScanPoint[]> => {
    try {
      const res = await api.securityScans(machineId, 50);
      const scans = res.scans ?? []; // never null → no .filter/.length crash
      setHistory(scans);
      setTrend(res.trend ?? null);
      return scans;
    } catch {
      // history is non-blocking
      return [];
    }
  };

  useEffect(() => {
    // On mount (BUGS-R0 2c): an audit still RUNNING → the dialog follows it
    // live; the last audit's FULL result (warnings/suggestions included) is
    // shown with its date. Only audits from before 2c fall back to the posture
    // reconstructed from the scan history (no detail).
    let cancelled = false;
    liveResultRef.current = false;
    setFindingsResp(null);
    void loadFindings();
    (async () => {
      const [scans, current, latest] = await Promise.all([
        loadHistory(),
        api.currentTask(machineId, "SECURITY_AUDIT").then((r) => r.task).catch(() => null),
        api.latestTask(machineId, "SECURITY_AUDIT").then((r) => r.task).catch(() => null),
      ]);
      if (cancelled) return;
      if (current?.status === "RUNNING") {
        // followed in the background: the tab shows "Audit running…" (LYNIS-UX-5)
        setAuditAttach(current);
        setAuditStatus("working");
        setAuditOpen(true);
        setAuditVisible(false);
      }
      // We never overwrite a live result (an audit that ended meanwhile).
      if (liveResultRef.current) return;
      const full = fullAuditResult(latest);
      if (full) {
        setResult(full);
        setResultStale(false);
        setResultAt(latest?.finishedAt ?? null);
      } else if (scans.length > 0) {
        setResult(scanPointToResult(scans[0]));
        setResultStale(true);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machineId]);

  // Watchdog countdown (SSH or firewall) — auto-revert if not confirmed.
  useEffect(() => {
    if (!pending) {
      setRemaining(0);
      return;
    }
    const tick = () => {
      const r = Math.max(0, Math.floor((pending.expiresAt - Date.now()) / 1000));
      setRemaining(r);
      if (r <= 0) {
        setPending(null);
        if (countdownRef.current) clearInterval(countdownRef.current);
        runAudit();
      }
    };
    tick();
    countdownRef.current = setInterval(tick, 1000);
    return () => {
      if (countdownRef.current) clearInterval(countdownRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending]);

  // Opens the progress modal — it dispatches the audit, shows the live-streamed
  // output, and returns the result (onResult) to refresh the tab.
  const [auditKey, setAuditKey] = useState(0);
  const runAudit = () => {
    setAuditKey((k) => k + 1); // a new audit = a new journal (never the previous, failed one)
    setAuditAttach(null);
    setAuditStatus("working");
    setAuditOpen(true);
    setAuditVisible(true);
  };

  // Applies a remediation after confirmation, then re-runs the audit to
  // refresh the displayed state.
  // Applies a measure WITHOUT re-scanning: the card optimistically flips to
  // "active", and we mark the posture "to refresh" (a single audit to re-run at the end).
  const markApplied = (patch: Partial<SecurityAuditResult>) => {
    setResult((r) => (r ? { ...r, ...patch } : r));
    setPostureDirty(true);
  };

  // BUGS-R0 3b — fail2ban and unattended-upgrades install with apt: TOOL_INSTALL
  // tasks (apt lock), followed to the agent's real answer and found again when
  // the tab comes back (no HTTP wait that times out while apt still runs).
  const onToolDone = (ev: ToolResultEvent, meta?: ReplayMeta) => {
    const note = replayToastOptions(meta);
    const f2b = ev.action_id === F2B_ACTION;
    if (!ev.success) {
      toast.error(`${t(f2b ? "toasts.f2bError" : "toasts.remediationError")}: ${toolFailureDetail(ev) || "?"}`, note);
      return;
    }
    if (f2b) {
      toast.success(t("toasts.f2bConfigured"), note);
      markApplied({ fail2ban_active: ev.data?.fail2ban_active === true, fail2ban_installed: ev.data?.fail2ban_installed !== false });
    } else {
      toast.success(t("toasts.remediationApplied"), note);
      markApplied({ auto_updates_active: ev.data?.auto_updates_active === true });
    }
  };
  const toolTask = useToolTask(machineId, TOOL_ACTIONS, onToolDone, t("toasts.toolExpired"));
  const toolBusy = (actionId: string) => toolTask.running === actionId;

  const applyFail2ban = async () => {
    try {
      await toolTask.start(F2B_ACTION, { bantime: f2bBantime, findtime: f2bFindtime, maxretry: f2bMaxretry });
      setF2bOpen(false);
    } catch (err) {
      toast.error(toolStartError(err, t, t("toasts.f2bError")));
    }
  };

  const applyAutoUpdates = async () => {
    try {
      await toolTask.start(AUTOUPD_ACTION);
      setPreview(null);
    } catch (err) {
      toast.error(toolStartError(err, t, t("toasts.remediationError")));
    }
  };

  const applyBanner = async () => {
    setApplying("banner");
    try {
      await api.setLoginBanner(machineId, bannerText);
      toast.success(t("toasts.bannerDeposited"));
      setBannerOpen(false);
      markApplied({ login_banner_set: true });
    } catch (err) {
      toast.error(getErrorMessage(err, t("toasts.bannerError")));
    } finally {
      setApplying(null);
    }
  };

  // Opens/collapses the inline preview of a remediation (agent-side dry-run →
  // exact content, without applying anything). Re-clicking the same key closes it.
  const togglePreview = async (
    key: string,
    actionId: string,
    title: string,
    applyLabel: string,
    onApply: () => void
  ) => {
    if (preview?.key === key) {
      setPreview(null);
      return;
    }
    setPreviewLoading(key);
    if (key === "sshd") {
      sshOptsRef.current = SSH_OPTIONS_DEFAULT;
      setSshOpts(SSH_OPTIONS_DEFAULT);
    }
    try {
      const res = await api.remediationPreview(machineId, actionId);
      setPreview({ key, title, changes: res.data.changes, note: res.data.note, applyLabel, onApply });
    } catch (err) {
      toast.error(getErrorMessage(err, t("toasts.previewError")));
    } finally {
      setPreviewLoading(null);
    }
  };

  // "Instant" apply from the preview (core-dumps, login.defs, auto-updates):
  // optimistic patch + posture marked to refresh (no immediate re-scan).
  const applyFromPreview = async (
    key: string,
    fn: () => Promise<unknown>,
    patch: Partial<SecurityAuditResult>
  ) => {
    setApplying(key);
    try {
      await fn();
      markApplied(patch);
      setPreview(null);
      toast.success(t("toasts.remediationApplied"));
    } catch (err) {
      toast.error(getErrorMessage(err, t("toasts.remediationError")));
    } finally {
      setApplying(null);
    }
  };

  // SSH options changed in the preview: the agent rebuilds the exact drop-in.
  const changeSshOpts = async (next: SshOptions) => {
    sshOptsRef.current = next;
    setSshOpts(next);
    setPreviewLoading("sshd");
    try {
      const res = await api.remediationPreview(machineId, "sshd.harden", { options: next });
      if (sshOptsRef.current !== next) return; // a newer change is on its way
      setPreview((p) => (p && p.key === "sshd" ? { ...p, changes: res.data.changes, note: res.data.note } : p));
    } catch (err) {
      toast.error(getErrorMessage(err, t("toasts.previewError")));
    } finally {
      if (sshOptsRef.current === next) setPreviewLoading(null);
    }
  };

  // SSH: real apply (watchdog-revert) from the preview.
  const doSshHarden = async () => {
    setApplying("sshd");
    try {
      const res = await api.sshdHarden(machineId, sshOptsRef.current);
      setPending({ kind: "sshd", requestId: res.data.request_id, expiresAt: Date.now() + 120_000 });
      setPreview(null);
      toast.success(t("toasts.sshApplied"));
    } catch (err) {
      toast.error(getErrorMessage(err, t("toasts.sshError")));
    } finally {
      setApplying(null);
    }
  };

  // Confirms the current watchdog (SSH or firewall), depending on the kind.
  const handleConfirm = async () => {
    if (!pending) return;
    try {
      if (pending.kind === "sshd") {
        await api.sshdConfirm(machineId, pending.requestId);
      } else {
        await api.firewallConfirm(machineId, pending.requestId);
      }
      setPending(null);
      toast.success(t("toasts.confirmed"));
      runAudit();
    } catch (err) {
      toast.error(getErrorMessage(err, t("toasts.confirmError")));
    }
  };

  // ── Firewall wizard ─────────────────────────────────────────
  const analyzeFirewall = async () => {
    setFwLoading(true);
    try {
      const res = await api.listeningServices(machineId);
      const exposed = res.data.services.filter((s) => s.exposed); // loopback not concerned
      // Ports published by Docker: handled by Docker's iptables rules, ufw
      // doesn't filter them → we separate them (shown but NOT selectable/
      // applied) to avoid adding inoperative ufw rules.
      const docker = exposed.filter((s) => s.docker_managed);
      const actionable = exposed.filter((s) => !s.docker_managed);
      setFwServices(actionable);
      setFwDockerServices(docker);
      // Preselection: exposed non-Docker services; SSH always checked.
      setFwSelected(new Set(actionable.map((s) => s.port)));
    } catch (err) {
      toast.error(getErrorMessage(err, t("toasts.analyzeError")));
    } finally {
      setFwLoading(false);
    }
  };

  const toggleFwPort = (svc: ListeningService) => {
    if (svc.is_ssh) return; // SSH locked (anti-lockout)
    setFwSelected((prev) => {
      const next = new Set(prev);
      if (next.has(svc.port)) next.delete(svc.port);
      else next.add(svc.port);
      return next;
    });
  };

  const applyFirewallPolicy = async () => {
    if (!fwServices) return;
    const ports = Array.from(new Set(Array.from(fwSelected).map((p) => `${p}/tcp`)));
    const hasSsh = fwServices.some((s) => s.is_ssh && fwSelected.has(s.port));
    const sshNote = hasSsh ? "" : t("confirmFirewall.sshWarning");
    if (
      !(await confirm({
        title: t("confirmFirewall.title"),
        description:
          t("confirmFirewall.desc", { ports: ports.join(", ") || t("confirmFirewall.noPorts") }) +
          sshNote,
        confirmLabel: t("common:actions.apply"),
        variant: "danger",
      }))
    )
      return;
    setApplying("firewall");
    try {
      const res = await api.firewallApplyPolicy(machineId, ports);
      setPending({ kind: "firewall", requestId: res.data.request_id, expiresAt: Date.now() + 60_000 });
      toast.success(t("toasts.policyApplied"));
    } catch (err) {
      toast.error(getErrorMessage(err, t("toasts.policyError")));
    } finally {
      setApplying(null);
    }
  };

  return (
    <div className="space-y-5 relative">
      {/* Remediation preview: overlay covering the tab's content area
          (Back / Apply), instead of shifting the list. */}
      {preview && (
        <PreviewOverlay
          title={preview.title}
          changes={preview.changes}
          note={preview.note}
          applyLabel={preview.applyLabel}
          applying={applying === preview.key || (preview.key === "autoupd" && toolBusy(AUTOUPD_ACTION))}
          disabled={(preview.key === "sshd" && pending !== null) || previewLoading === preview.key}
          extra={preview.key === "sshd" ? <SshOptionsPanel value={sshOpts} onChange={(v) => void changeSshOpts(v)} busy={previewLoading === "sshd"} /> : undefined}
          onApply={preview.onApply}
          onClose={() => setPreview(null)}
        />
      )}

      {/* Watchdog banner (SSH or firewall): confirm before auto-revert */}
      {pending && remaining > 0 && (
        <div
          className="rounded-xl border p-4 flex items-center justify-between gap-3"
          style={{ background: "var(--nx-warning-subtle)", borderColor: "var(--nx-warning)" }}
        >
          <div className="flex items-center gap-3">
            <AlertTriangle className="w-5 h-5" style={{ color: "var(--nx-warning)" }} />
            <div>
              <div className="text-sm font-semibold" style={{ color: "var(--nx-warning)" }}>
                {t("watchdog.confirm", {
                  subject: pending.kind === "sshd" ? t("watchdog.subjectSsh") : t("watchdog.subjectFirewall"),
                  count: remaining,
                })}
              </div>
              <div className="text-xs mt-0.5" style={{ color: "var(--nx-text-weak)" }}>
                {pending.kind === "sshd" ? t("watchdog.hintSsh") : t("watchdog.hintFirewall")}{" "}
                {t("watchdog.revert")}
              </div>
            </div>
          </div>
          <button
            onClick={handleConfirm}
            className="shrink-0 inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold"
            style={{ background: "var(--nx-success)", color: "var(--nx-bg-base)" }}
          >
            <CheckCircle2 className="w-4 h-4" />
            {t("watchdog.confirmButton", { count: remaining })}
          </button>
        </div>
      )}

      {/* Header + action */}
      <LynisControl
        machineId={machineId}
        hasResult={!!result}
        auditOpen={auditOpen && auditStatus === "working"}
        reloadKey={lynisReloadKey}
        onRunAudit={runAudit}
        onViewChange={setLynisView}
      >
        {({ actions, detection }) => (
      <AuditScheduleControl machineId={machineId} canEdit={canAccept}>
        {({ button: scheduleButton, line: scheduleLine }) => (
      <div className="rounded-xl border border-border bg-card p-6" data-testid="security-header">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold text-foreground flex items-center gap-2">
              <ShieldCheck className="w-5 h-5" style={{ color: "var(--nx-primary)" }} />
              {t("header.title")}
            </h2>
            <p className="text-sm text-muted-foreground mt-1">
              <Trans i18nKey="header.subtitle" t={t} components={[<strong key="0" />]} />
            </p>
          </div>
          <div className="shrink-0 flex flex-col items-end gap-1.5 max-w-[30rem] text-right">
            <div className="flex items-center gap-2 flex-wrap justify-end" data-testid="security-header-actions">
              {/* LYNIS-UX-5 — an audit followed in the background: reopens its journal */}
              {auditOpen && !auditVisible && auditStatus !== "success" && (
                <button
                  type="button"
                  onClick={() => setAuditVisible(true)}
                  className="inline-flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium border border-border hover:bg-muted"
                  style={auditStatus === "failed" ? { color: "var(--nx-danger)" } : undefined}
                  data-testid="audit-running-indicator"
                >
                  {auditStatus === "working" ? <Loader2 className="w-4 h-4 animate-spin" /> : <AlertTriangle className="w-4 h-4" />}
                  {auditStatus === "working" ? t("auditIndicator.running") : t("auditIndicator.failed")}
                </button>
              )}
              {actions}
              {scheduleButton}
            </div>
            {scheduleLine}
          </div>
        </div>
        {detection && <div className="mt-4 pt-3 border-t border-border" data-testid="security-header-footer">{detection}</div>}
      </div>
        )}
      </AuditScheduleControl>
        )}
      </LynisControl>

      {/* Progress modal (Lynis output streamed live, like the agent update) */}
      {auditOpen && (
        <SecurityAuditDialog
          key={auditKey}
          machineId={machineId}
          attach={auditAttach}
          open={auditVisible}
          onHide={() => setAuditVisible(false)}
          onStatusChange={setAuditStatus}
          onClose={() => {
            setAuditVisible(false);
            setAuditOpen(false);
            setAuditAttach(null);
            setLynisReloadKey((k) => k + 1);
          }}
          onResult={(data) => {
            // the drawer was closed during the audit: say it ended (the tab refreshes below)
            if (!auditVisibleRef.current) {
              toast.success(t("auditIndicator.done", { index: data.hardening_index >= 0 ? `${data.hardening_index}/100` : "n/a" }));
            }
            liveResultRef.current = true;
            setResult(data);
            setResultStale(false);
            setResultAt(new Date().toISOString());
            setPostureDirty(false);
            loadHistory();
            void loadFindings();
          }}
        />
      )}

      {/* Initial state */}
      {/* Lynis absent: the header already says to install it — no "run an audit" here */}
      {!result && !auditOpen && offersAudit(lynisView) && (
        <div className="rounded-xl border border-border bg-card p-8 text-center text-sm text-muted-foreground">
          {t("header.empty")}
        </div>
      )}

      {/* Results */}
      {result && (
        <>
          {!resultStale && resultAt && (
            <div className="text-xs text-muted-foreground px-1" data-testid="last-audit-at">
              {t("lastAudit", { date: formatDateTime(resultAt, NO_SECONDS) })}
            </div>
          )}
          {resultStale && (
            <div className="rounded-lg border border-border bg-elevated px-4 py-2.5 text-xs text-muted-foreground flex items-center gap-2">
              <RefreshCw className="w-3.5 h-3.5 shrink-0" />
              <span>
                {t("stale.text", {
                  auditDate: result.scan_date
                    ? t("stale.auditDate", { date: formatDateTime(result.scan_date, NO_SECONDS) })
                    : "",
                })}
              </span>
            </div>
          )}
          {/* Overview (collapsed by default): index + stats + trend.
              We keep focus on the remediations list below. */}
          <div className="rounded-xl border border-border bg-card">
            <button
              onClick={() => setOverviewOpen((o) => !o)}
              className="w-full flex items-center justify-between gap-2 px-5 py-3 text-left"
              aria-expanded={overviewOpen}
            >
              <span className="text-sm font-semibold text-foreground flex items-center gap-2">
                <TrendingUp className="w-4 h-4" style={{ color: "var(--nx-primary)" }} />
                {t("overview.title")}
                <span className="text-xs font-normal text-muted-foreground">
                  {t("overview.inline", { index: result.hardening_index, warnings: result.warning_count, suggestions: result.suggestion_count })}
                </span>
              </span>
              {overviewOpen ? (
                <ChevronUp className="w-4 h-4 text-muted-foreground shrink-0" />
              ) : (
                <ChevronDown className="w-4 h-4 text-muted-foreground shrink-0" />
              )}
            </button>
            {overviewOpen && (
              <div className="px-5 pb-5 space-y-4 border-t border-border pt-4">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <HardeningScore index={result.hardening_index} />
                  <StatCard
                    label={t("overview.warnings")}
                    value={result.warning_count}
                    tone={result.warning_count > 0 ? "danger" : "ok"}
                    icon={AlertTriangle}
                  />
                  <StatCard
                    label={t("overview.suggestions")}
                    value={result.suggestion_count}
                    tone={result.suggestion_count > 0 ? "warning" : "ok"}
                    icon={Lightbulb}
                  />
                </div>
                <HardeningTrend history={history} trend={trend} />
              </div>
            )}
          </div>

          {/* LYNIS-AGENT — Lynis ran inside the agent's sandbox (the transient task could not start) */}
          {result.execution === "agent-unit" && (
            <div
              className="rounded-xl border p-4 flex items-start gap-2 text-sm"
              style={{ borderColor: "var(--nx-warning)", color: "var(--nx-warning)" }}
              data-testid="audit-fallback-banner"
            >
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{t("auditFallback.banner")}</span>
            </div>
          )}

          {/* Firewall (quick summary) */}
          <div className="rounded-xl border border-border bg-card p-4 flex items-center gap-2 text-sm">
            <Flame className="w-4 h-4" style={{ color: result.firewall_active ? "var(--nx-success)" : "var(--nx-danger)" }} />
            {result.firewall_active
              ? t("firewallSummary.active")
              : t("firewallSummary.inactive")}
            {result.firewall_active && result.firewall_empty_ruleset && (
              <span style={{ color: "var(--nx-warning)" }}>{t("firewallSummary.noRules")}</span>
            )}
          </div>

          {/* Recommended remediations (1 click) */}
          <div className="rounded-xl border border-border bg-card p-5">
            <h3 className="text-sm font-semibold text-foreground mb-3 flex items-center gap-2">
              <Wrench className="w-4 h-4" style={{ color: "var(--nx-primary)" }} />
              {t("remediations.title")}
            </h3>
            <div className="space-y-2">
              <RemediationRow
                adminOnly
                label={t("remediations.fail2banName")}
                anchorId="remediation-fail2ban"
                highlighted={highlight === "fail2ban"}
                active={result.fail2ban_active}
                activeLabel={result.fail2ban_installed && !result.fail2ban_active ? t("remediations.fail2banInactive") : t("remediations.active")}
                actionLabel={result.fail2ban_installed ? t("remediations.configure") : t("remediations.installConfigure")}
                busy={toolBusy(F2B_ACTION)}
                runningLine={toolBusy(F2B_ACTION) ? toolTask.lastLine || t("remediations.toolRunning") : undefined}
                onApply={() => setF2bOpen(true)}
              />

              <RemediationRow
                label={t("remediations.autoUpdatesLabel")}
                anchorId="remediation-autoUpdates"
                highlighted={highlight === "autoUpdates"}
                active={result.auto_updates_active}
                activeLabel={t("remediations.active")}
                busy={toolBusy(AUTOUPD_ACTION)}
                runningLine={toolBusy(AUTOUPD_ACTION) ? toolTask.lastLine || t("remediations.toolRunning") : undefined}
                previewLoading={previewLoading === "autoupd"}
                previewing={preview?.key === "autoupd"}                onPreview={() =>
                  togglePreview("autoupd", "security.enable_auto_updates", t("remediations.autoUpdatesPreviewTitle"), t("remediations.enable"), () =>
                    applyAutoUpdates()
                  )
                }
              />

              <RemediationRow
                adminOnly
                label={t("remediations.sshLabel")}
                anchorId="remediation-ssh"
                highlighted={highlight === "ssh"}
                icon={KeyRound}
                active={result.ssh_hardened}
                activeLabel={t("remediations.sshActive")}
                busy={applying === "sshd"}
                previewLoading={previewLoading === "sshd"}
                previewing={preview?.key === "sshd"}
                disabled={pending !== null}
                onPreview={() => togglePreview("sshd", "sshd.harden", t("remediations.sshPreviewTitle"), t("remediations.sshPreviewApply"), doSshHarden)}
              />

              <RemediationRow
                label={t("remediations.bannerLabel")}
                anchorId="remediation-banner"
                highlighted={highlight === "banner"}
                active={!!result.login_banner_set}
                activeLabel={t("remediations.bannerActive")}
                actionLabel={t("remediations.configure")}
                busy={applying === "banner"}                onApply={() => setBannerOpen(true)}
              />

              <RemediationRow
                label={t("remediations.coreDumpsLabel")}
                anchorId="remediation-coreDumps"
                highlighted={highlight === "coreDumps"}
                active={!!result.core_dumps_disabled}
                activeLabel={t("remediations.coreDumpsActive")}
                busy={applying === "nocore"}
                previewLoading={previewLoading === "nocore"}
                previewing={preview?.key === "nocore"}                onPreview={() =>
                  togglePreview("nocore", "security.disable_core_dumps", t("remediations.coreDumpsLabel"), t("remediations.coreDumpsApply"), () =>
                    applyFromPreview("nocore", () => api.disableCoreDumps(machineId), { core_dumps_disabled: true })
                  )
                }
              />

              <RemediationRow
                label={t("remediations.loginDefsLabel")}
                anchorId="remediation-loginDefs"
                highlighted={highlight === "loginDefs"}
                active={!!result.login_defs_hardened}
                activeLabel={t("remediations.loginDefsActive")}
                busy={applying === "logindefs"}
                previewLoading={previewLoading === "logindefs"}
                previewing={preview?.key === "logindefs"}                onPreview={() =>
                  togglePreview("logindefs", "security.harden_login_defs", t("remediations.loginDefsPreviewTitle"), t("remediations.loginDefsApply"), () =>
                    applyFromPreview("logindefs", () => api.hardenLoginDefs(machineId), { login_defs_hardened: true })
                  )
                }
              />

              <RemediationRow
                label={t("remediations.sysctlNetworkLabel")}
                anchorId="remediation-sysctl"
                highlighted={highlight === "sysctl"}
                active={!!result.sysctl_network_hardened}
                activeLabel={t("remediations.sysctlNetworkActive")}
                busy={applying === "netsysctl"}
                previewLoading={previewLoading === "netsysctl"}
                previewing={preview?.key === "netsysctl"}
                onPreview={() =>
                  togglePreview("netsysctl", "security.harden_sysctl_network", t("remediations.sysctlNetworkPreviewTitle"), t("remediations.sysctlNetworkApply"), () =>
                    applyFromPreview("netsysctl", () => api.hardenSysctlNetwork(machineId), { sysctl_network_hardened: true })
                  )
                }
              />
            </div>
            <p className="text-xs text-muted-foreground mt-3">
              {t("remediations.sshNote")}
            </p>

            {postureDirty && (
              <div className="mt-3 flex items-center gap-3 rounded-lg border border-border bg-elevated px-3 py-2">
                <span className="text-xs text-muted-foreground flex-1">
                  {t("remediations.postureDirty")}
                </span>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={runAudit}
                  disabled={auditOpen && auditStatus === "working"}
                  icon={<RefreshCw />}
                >
                  {t("header.runAudit")}
                </Button>
              </div>
            )}
          </div>

          {/* Firewall wizard */}
          <div
            id="remediation-firewall"
            className="rounded-xl border border-border bg-card p-5"
            style={highlight === "firewall" ? { outline: "2px solid var(--nx-primary)" } : undefined}
          >
            <div className="flex items-center justify-between gap-3 mb-3">
              <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
                <Network className="w-4 h-4" style={{ color: "var(--nx-primary)" }} />
                {t("firewallWizard.title")}
              </h3>
              <button
                onClick={analyzeFirewall}
                disabled={fwLoading}
                className="shrink-0 inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50"
                style={{ border: "1px solid var(--nx-border)", color: "var(--nx-text-weak)" }}
              >
                {fwLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                {t("firewallWizard.analyze")}
              </button>
            </div>

            {!fwServices && (
              <p className="text-sm text-muted-foreground">
                {t("firewallWizard.intro")}
              </p>
            )}

            {fwServices && fwServices.length === 0 && fwDockerServices.length === 0 && (
              <p className="text-sm text-muted-foreground">{t("firewallWizard.emptyAll")}</p>
            )}

            {fwServices && fwServices.length === 0 && fwDockerServices.length > 0 && (
              <p className="text-sm text-muted-foreground">
                {t("firewallWizard.emptyNonDocker")}
              </p>
            )}

            {fwServices && fwServices.length > 0 && (
              <>
                <ul className="space-y-1.5">
                  {fwServices.map((s) => (
                    <li key={`${s.address}:${s.port}`} className="flex items-center gap-3 text-sm">
                      <input
                        type="checkbox"
                        checked={fwSelected.has(s.port)}
                        disabled={s.is_ssh || pending !== null}
                        onChange={() => toggleFwPort(s)}
                      />
                      <span className="font-mono text-xs" style={{ color: "var(--nx-text)" }}>
                        {s.port}/tcp
                      </span>
                      <span className="text-muted-foreground">{s.process || "?"}</span>
                      <span className="text-[10px]" style={{ color: "var(--nx-text-weak)" }}>{s.address}</span>
                      {s.is_ssh && (
                        <span className="text-[9px] font-bold px-1.5 py-0.5 rounded uppercase" style={{ background: "var(--nx-info-subtle)", color: "var(--nx-info)" }}>
                          {t("firewallWizard.sshLocked")}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
                <div className="flex items-center justify-between mt-4">
                  <p className="text-xs text-muted-foreground">
                    {t("firewallWizard.applyHint")}
                  </p>
                  {isAdmin && <button
                    onClick={applyFirewallPolicy}
                    disabled={pending !== null || applying === "firewall"}
                    className="shrink-0 inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50"
                    style={{ border: "1px solid var(--nx-primary)", color: "var(--nx-primary)" }}
                  >
                    {applying === "firewall" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Flame className="w-3.5 h-3.5" />}
                    {t("firewallWizard.applyPolicy")}
                  </button>}
                </div>
              </>
            )}

            {fwDockerServices.length > 0 && (
              <div className="mt-4 rounded-lg border border-border bg-elevated p-3">
                <p className="text-xs font-medium text-muted-foreground mb-1.5">
                  {t("firewallWizard.dockerPorts", { count: fwDockerServices.length })}
                </p>
                <p className="text-[11px] text-muted-foreground mb-2">
                  <Trans i18nKey="firewallWizard.dockerHint" t={t} components={[<code key="0" />]} />
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {fwDockerServices.map((s) => (
                    <span
                      key={`${s.address}:${s.port}`}
                      className="font-mono text-[10px] px-1.5 py-0.5 rounded"
                      style={{ background: "var(--nx-bg-base)", color: "var(--nx-text-weak)" }}
                      title={`${s.process || "docker"} · ${s.address}`}
                    >
                      {s.port}/tcp
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          {findings && !resultStale ? (
            <LynisFindings
              audit={findings}
              flags={result}
              onRemediate={showRemediation}
              onOpenUpdates={onOpenTab ? () => onOpenTab("updates") : undefined}
              onReboot={onReboot}
              diff={findingsResp?.diff ?? null}
              comparison={findingsResp?.comparison}
              acceptances={findingsResp?.acceptances ?? []}
              canAccept={canAccept}
              onAccept={async (input) => {
                try {
                  await api.acceptFinding(machineId, input);
                  toast.success(t("lynisFindings.accept.toastAccepted"));
                  await loadFindings();
                } catch (err) {
                  toast.error(getErrorMessage(err));
                  throw err;
                }
              }}
              onRevoke={async (id) => {
                try {
                  await api.revokeFindingAcceptance(machineId, id);
                  toast.success(t("lynisFindings.accept.toastRevoked"));
                  await loadFindings();
                } catch (err) {
                  toast.error(getErrorMessage(err));
                }
              }}
            />
          ) : (
            <>
            {result.warnings.length > 0 && (
              <FindingList
                title={t("findings.warnings")}
                items={result.warnings}
                icon={AlertTriangle}
                color="var(--nx-danger)"
              />
            )}
            {result.suggestions.length > 0 && (
              <FindingList
                title={t("findings.suggestions")}
                items={result.suggestions}
                icon={Lightbulb}
                color="var(--nx-warning)"
              />
            )}
            </>
          )}

          <LynisVersionLine
            version={findings?.lynisVersion ?? result.lynis_version}
            path={findings?.lynisPath ?? null}
            outdated={findings?.lynisOutdated ?? false}
          />
        </>
      )}
      {ConfirmDialogElement}

      <Dialog
        open={bannerOpen}
        onClose={() => setBannerOpen(false)}
        size="lg"
        title={t("remediations.bannerLabel")}
        description={t("bannerDialog.desc")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setBannerOpen(false)} disabled={applying === "banner"}>
              {t("common:actions.cancel")}
            </Button>
            <Button
              variant="primary"
              onClick={applyBanner}
              loading={applying === "banner"}
              disabled={bannerText.trim() === ""}
            >
              {t("bannerDialog.submit")}
            </Button>
          </>
        }
      >
        <Textarea
          value={bannerText}
          onChange={(e) => setBannerText(e.target.value)}
          rows={6}
          className="font-mono text-xs"
          placeholder={t("bannerDialog.placeholder")}
        />
        <p className="text-[11px] text-muted-foreground mt-2">
          {t("bannerDialog.hint")}
        </p>
      </Dialog>

      <Dialog
        open={f2bOpen}
        onClose={() => setF2bOpen(false)}
        size="md"
        title={t("remediations.fail2banName")}
        description={t("f2bDialog.desc")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setF2bOpen(false)}>
              {t("common:actions.cancel")}
            </Button>
            <Button
              variant="primary"
              onClick={applyFail2ban}
              loading={toolBusy(F2B_ACTION)}
            >
              {t("common:actions.apply")}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <label className="block">
            <span className="text-xs font-medium">{t("f2bDialog.bantime")}</span>
            <Input value={f2bBantime} onChange={(e) => setF2bBantime(e.target.value)} placeholder="1h" className="font-mono" />
          </label>
          <label className="block">
            <span className="text-xs font-medium">{t("f2bDialog.findtime")}</span>
            <Input value={f2bFindtime} onChange={(e) => setF2bFindtime(e.target.value)} placeholder="10m" className="font-mono" />
          </label>
          <label className="block">
            <span className="text-xs font-medium">{t("f2bDialog.maxretry")}</span>
            <Input value={f2bMaxretry} onChange={(e) => setF2bMaxretry(e.target.value)} placeholder="5" className="font-mono" />
          </label>
          <p className="text-[11px] text-muted-foreground">
            <Trans i18nKey="f2bDialog.durationsHint" t={t} components={[<code key="0" />, <code key="1" />, <code key="2" />, <code key="3" />, <code key="4" />]} />
          </p>
        </div>
      </Dialog>
    </div>
  );
}

function RemediationRow({
  label,
  icon: Icon,
  active,
  activeLabel,
  actionLabel,
  busy,
  disabled,
  onApply,
  onPreview,
  previewing,
  previewLoading,
  runningLine,
  anchorId,
  highlighted,
  adminOnly,
}: {
  label: string;
  icon?: typeof AlertTriangle;
  active: boolean;
  activeLabel: string;
  actionLabel?: string;
  busy: boolean;
  disabled?: boolean;
  onApply?: () => void;
  // If provided: a "View" button that expands an inline preview (applying
  // happens from the panel, never blindly).
  onPreview?: () => void;
  previewing?: boolean;
  previewLoading?: boolean;
  /** A running task's last output line (shown under the label). */
  runningLine?: string;
  /** LYNIS-UX-1: target of a finding's "fix" button. */
  anchorId?: string;
  highlighted?: boolean;
  /** The row's action is ADMIN only: ADMIN_NETCFG_ACTIONS (sshd.harden) / ADMIN_ACCESS_ACTIONS (fail2ban). */
  adminOnly?: boolean;
}) {
  const { t } = useTranslation("security");
  // RO-BUTTONS — the preview is the action itself with dry_run (refused to READONLY too):
  // a read-only account sees the row's state only
  const { canOperate, isAdmin } = useRole();
  const allowed = adminOnly ? isAdmin : canOperate;
  return (
    <div
      id={anchorId}
      className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2"
      style={highlighted ? { outline: "2px solid var(--nx-primary)" } : undefined}
    >
      <div className="min-w-0">
        <span className="text-sm text-foreground flex items-center gap-2">
          {Icon && <Icon className="w-4 h-4" style={{ color: "var(--nx-text-weak)" }} />}
          {label}
        </span>
        {runningLine && <span className="block text-xs text-muted-foreground font-mono truncate">{runningLine}</span>}
      </div>
      <div className="shrink-0 flex items-center gap-2">
        {active && (
          <span className="inline-flex items-center gap-1 text-xs font-medium" style={{ color: "var(--nx-success)" }}>
            <Check className="w-4 h-4" /> {activeLabel}
          </span>
        )}
        {!allowed ? null : onPreview ? (
          <button
            onClick={onPreview}
            disabled={disabled || busy}
            title={disabled ? t("remediations.disabledTitle") : t("remediations.previewTooltip")}
            className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50"
            style={{ border: "1px solid var(--nx-border)", color: "var(--nx-text-weak)" }}
          >
            {previewLoading ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : previewing ? (
              <ChevronUp className="w-3.5 h-3.5" />
            ) : (
              <Eye className="w-3.5 h-3.5" />
            )}
            {previewing ? t("remediations.hide") : t("remediations.show")}
          </button>
        ) : (
          !active && (
            <button
              onClick={onApply}
              disabled={busy || disabled}
              title={disabled ? t("remediations.disabledTitle") : undefined}
              className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50"
              style={{ border: "1px solid var(--nx-primary)", color: "var(--nx-primary)" }}
            >
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wrench className="w-3.5 h-3.5" />}
              {actionLabel}
            </button>
          )
        )}
      </div>
    </div>
  );
}

// Remediation preview: a side sheet (drawer) sliding in from the right, Stripe/
// Linear style. Shows the EXACT content that will be written (read from the agent)
// before applying. Fixed to the viewport → always fully visible, the list stays
// visible behind (context preserved). Light scrim, close on click/Esc.
// LYNIS-AGENT — the explicit options of "Harden SSH", all unchecked by default.
function SshOptionsPanel({ value, onChange, busy }: { value: SshOptions; onChange: (v: SshOptions) => void; busy: boolean }) {
  const { t } = useTranslation("security");
  const box = (k: "max_auth_tries_3" | "no_tcp_forwarding" | "no_agent_forwarding") => (
    <label key={k} className="flex items-start gap-2">
      <input type="checkbox" className="mt-0.5" checked={value[k]} disabled={busy} onChange={(e) => onChange({ ...value, [k]: e.target.checked })} data-testid={`ssh-opt-${k}`} />
      <span>
        <span className="font-mono">{t(`sshOptions.${k}.directive`)}</span>
        <span className="block text-muted-foreground">{t(`sshOptions.${k}.hint`)}</span>
      </span>
    </label>
  );
  const [lo, hi] = MAX_SESSIONS_RANGE;
  return (
    <fieldset className="rounded-lg border border-border px-3 py-2 space-y-2 text-xs" data-testid="ssh-options">
      <legend className="px-1 text-xs font-medium text-foreground">{t("sshOptions.title")}</legend>
      <p className="text-muted-foreground">{t("sshOptions.intro")}</p>
      {box("max_auth_tries_3")}
      {box("no_tcp_forwarding")}
      {box("no_agent_forwarding")}
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={value.max_sessions !== null}
          disabled={busy}
          onChange={(e) => onChange({ ...value, max_sessions: e.target.checked ? 2 : null })}
          data-testid="ssh-opt-max_sessions"
        />
        <span>
          <span className="font-mono">MaxSessions </span>
          <select
            className="rounded border border-input bg-background px-1 py-0.5 font-mono"
            value={value.max_sessions ?? 2}
            disabled={busy || value.max_sessions === null}
            onChange={(e) => onChange({ ...value, max_sessions: Number(e.target.value) })}
            data-testid="ssh-opt-max_sessions-value"
          >
            {Array.from({ length: hi - lo + 1 }, (_, i) => lo + i).map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
          <span className="block text-muted-foreground">{t("sshOptions.max_sessions.hint")}</span>
        </span>
      </label>
    </fieldset>
  );
}

function PreviewOverlay({
  title,
  changes,
  note,
  applying,
  disabled,
  applyLabel,
  onApply,
  onClose,
  extra,
}: {
  extra?: ReactNode;
  title: string;
  changes: { path: string; content: string }[];
  note?: string;
  applying: boolean;
  disabled?: boolean;
  applyLabel: string;
  onApply: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation(["security", "common"]);
  // Entry animation (slide from the right) + close on Esc key.
  const [shown, setShown] = useState(false);
  useEffect(() => {
    setShown(true);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !applying) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [applying, onClose]);

  return (
    <>
      {/* Light scrim (not an opaque modal backdrop): click = close */}
      <div
        className={`fixed inset-0 z-40 bg-black/20 transition-opacity duration-200 ${shown ? "opacity-100" : "opacity-0"}`}
        onClick={() => !applying && onClose()}
        aria-hidden="true"
      />
      {/* Drawer on the right */}
      <div
        role="dialog"
        aria-modal="true"
        className={`fixed inset-y-0 right-0 z-50 w-full max-w-xl flex flex-col bg-card border-l border-border shadow-2xl transform transition-transform duration-200 ${shown ? "translate-x-0" : "translate-x-full"}`}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-border shrink-0 bg-elevated">
          <h3 className="text-sm font-semibold text-foreground truncate">{t("preview.titleSuffix", { title })}</h3>
          <button
            onClick={onClose}
            aria-label={t("common:a11y.close")}
            className="inline-flex items-center justify-center w-7 h-7 rounded-lg hover:bg-muted text-muted-foreground transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        {/* Body: the exact content that will be written */}
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {extra}
          <p className="text-xs text-muted-foreground">
            {t("preview.exactContent")}
          </p>
          {changes.map((c) => (
            <div key={c.path}>
              <div className="text-[10px] font-mono text-muted-foreground mb-1">{c.path}</div>
              <pre className="font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words rounded bg-black/90 text-emerald-200 p-2">
                {c.content}
              </pre>
            </div>
          ))}
          {note && (
            <div className="rounded-lg border border-border bg-elevated px-3 py-2 text-[11px] text-muted-foreground">
              {note}
            </div>
          )}
        </div>
        {/* Footer: Back / Apply */}
        <div className="flex justify-end gap-2 px-4 py-3 border-t border-border shrink-0 bg-elevated">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={applying} icon={<ArrowLeft />}>
            {t("preview.back")}
          </Button>
          <Button variant="primary" size="sm" onClick={onApply} loading={applying} disabled={disabled} icon={<Wrench />}>
            {applyLabel}
          </Button>
        </div>
      </div>
    </>
  );
}

// Evolution curve of the hardening index (from oldest to most recent).
function HardeningTrend({ history, trend }: { history: SecurityScanPoint[]; trend: { status: ComparisonStatusView; delta: number | null } | null }) {
  const { t } = useTranslation("security");
  const points = history
    .filter((s) => s.hardeningIndex >= 0)
    .slice()
    .reverse()
    .map((s) => ({
      t: formatDateTime(s.scannedAt, { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }),
      index: s.hardeningIndex,
    }));
  if (points.length < 2) return null;

  // LYNIS-AGENT — the backend's delta (same reference rule as the alerts);
  // a backend without it: the last two scored points, as before
  const delta = trend ? trend.delta : points[points.length - 1].index - points[points.length - 2].index;
  const methodChanged = trend?.status === "method_changed";

  return (
    <div className="rounded-xl border border-border bg-card p-5">
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
          <TrendingUp className="w-4 h-4" style={{ color: "var(--nx-primary)" }} />
          {t("trend.title")}
        </h3>
        {methodChanged ? (
          <span className="text-xs text-muted-foreground" data-testid="trend-method-changed">{t("trend.methodChanged")}</span>
        ) : delta !== null && delta !== 0 ? (
          <span
            className="text-xs font-medium"
            style={{ color: delta > 0 ? "var(--nx-success)" : "var(--nx-danger)" }}
          >
            {delta > 0 ? t("trend.deltaUp", { delta }) : t("trend.deltaDown", { delta })}
          </span>
        ) : null}
      </div>
      <div style={{ width: "100%", height: 160 }}>
        <ResponsiveContainer>
          <AreaChart data={points} margin={{ top: 4, right: 8, left: -20, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--nx-border)" />
            <XAxis dataKey="t" tick={{ fontSize: 10, fill: "var(--nx-text-weak)" }} />
            <YAxis domain={[0, 100]} tick={{ fontSize: 10, fill: "var(--nx-text-weak)" }} />
            <Tooltip
              contentStyle={{ background: "var(--nx-bg-elevated)", border: "1px solid var(--nx-border)", borderRadius: 8, fontSize: 12 }}
              labelStyle={{ color: "var(--nx-text-weak)" }}
            />
            <Area type="monotone" dataKey="index" stroke="var(--nx-primary)" fill="var(--nx-primary)" fillOpacity={0.15} strokeWidth={2} name={t("trend.seriesName")} />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

function HardeningScore({ index }: { index: number }) {
  const { t } = useTranslation("security");
  const has = index >= 0;
  const color =
    !has ? "var(--nx-text-weak)" : index >= 70 ? "var(--nx-success)" : index >= 50 ? "var(--nx-warning)" : "var(--nx-danger)";
  return (
    <div className="rounded-xl border border-border bg-card p-5 flex flex-col items-center justify-center">
      <div className="text-4xl font-bold tabular-nums" style={{ color }}>
        {has ? index : "—"}
        {has && <span className="text-lg text-muted-foreground">/100</span>}
      </div>
      <div className="text-xs uppercase mt-1" style={{ color: "var(--nx-text-weak)" }}>
        {t("score.label")}
      </div>
    </div>
  );
}

function StatCard({
  label,
  value,
  tone,
  icon: Icon,
}: {
  label: string;
  value: number;
  tone: "ok" | "warning" | "danger";
  icon: typeof AlertTriangle;
}) {
  const color =
    tone === "danger" ? "var(--nx-danger)" : tone === "warning" ? "var(--nx-warning)" : "var(--nx-success)";
  return (
    <div className="rounded-xl border border-border bg-card p-5 flex flex-col items-center justify-center">
      <Icon className="w-5 h-5 mb-1" style={{ color }} />
      <div className="text-3xl font-bold tabular-nums" style={{ color }}>
        {value}
      </div>
      <div className="text-xs uppercase mt-1" style={{ color: "var(--nx-text-weak)" }}>
        {label}
      </div>
    </div>
  );
}

function FindingList({
  title,
  items,
  icon: Icon,
  color,
}: {
  title: string;
  items: { id: string; text: string }[];
  icon: typeof AlertTriangle;
  color: string;
}) {
  const { t } = useTranslation("security");
  return (
    <div className="rounded-xl border border-border bg-card p-5">
      <h3 className="text-sm font-semibold text-foreground mb-3 flex items-center gap-2">
        <Icon className="w-4 h-4" style={{ color }} />
        {title} <span className="text-muted-foreground">({items.length})</span>
      </h3>
      <ul className="space-y-2">
        {items.map((it, i) => {
          // Lynis control IDs (AUTH-9230, BANN-7126, DEB-0280…) have an
          // official doc page → direct link from the report line.
          const docUrl = /^[A-Z]+-\d+$/.test(it.id || "")
            ? `https://cisofy.com/lynis/controls/${it.id}/`
            : null;
          const idCls =
            "shrink-0 font-mono text-[10px] px-1.5 py-0.5 rounded mt-0.5 transition-colors";
          return (
            <li key={`${it.id}-${i}`} className="flex items-start gap-3 text-sm">
              {docUrl ? (
                <a
                  href={docUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={t("findings.docTitle", { id: it.id })}
                  className={`${idCls} hover:underline`}
                  style={{ background: "var(--nx-bg-elevated)", color: "var(--nx-info)" }}
                >
                  {it.id}
                </a>
              ) : (
                <span
                  className={idCls}
                  style={{ background: "var(--nx-bg-elevated)", color: "var(--nx-text-weak)" }}
                >
                  {it.id || "—"}
                </span>
              )}
              <span className="text-foreground">{it.text || it.id}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** LYNIS-UX-1 — "Lynis 3.0.9 — distribution package", and a sober note when a newer release exists upstream. */
function LynisVersionLine({ version, path, outdated }: { version: string | null | undefined; path: string | null; outdated: boolean }) {
  const { t } = useTranslation("security");
  const note = lynisVersionNote(version ?? null, path, outdated);
  return (
    <p className="text-xs text-muted-foreground" data-testid="lynis-version">
      {t(`lynisFindings.version.${note.origin}`, { version: note.version ?? version ?? "?", path: path ?? "" })}
      {note.newerUpstream && <> · {t("lynisFindings.version.newer")}</>}
      {" · "}
      {t("lynisFindings.version.scoreNote")}
    </p>
  );
}
