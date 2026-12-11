import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Download, Loader2, Play, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { api } from "../services/api";
import { getErrorMessage } from "../services/errors";
import { formatDateTime, NO_SECONDS } from "../lib/format";
import { busyAptKind } from "../services/package-task";
import { useAuth } from "../hooks/useAuth";
import { useWebSocket } from "../hooks/useWebSocket";
import { requestEventOwner } from "../services/request-owner";
import {
  canInstallLynis,
  LYNIS_INSTALL_CLIENT_TIMEOUT_MS,
  LYNIS_WS_WAIT_MS,
  lynisInstallErrorKey,
  lynisView,
  offersAudit,
  type LynisView,
} from "../services/lynis-state";
import { useConfirm } from "./ui";
import type { LynisToolState, WSDashboardMessage } from "../types";

// BUGS-R0 2b — the Security tab shows the right button for the KNOWN Lynis
// state (backend MachineTool, never polled at each visit):
//   present → "Run the audit" + version; absent / not runnable → "Install
//   Lynis" (OPERATOR, confirmation, package.install); never detected → "Run
//   the audit" (LYNIS_NOT_INSTALLED is the net). Always: date of the last
//   detection + "Check again" (fs.read of a fixed list of paths).
export default function LynisControl({
  machineId,
  hasResult,
  auditOpen,
  reloadKey,
  onRunAudit,
  onViewChange,
  children,
}: {
  machineId: string;
  hasResult: boolean;
  auditOpen: boolean;
  /** Bumped by the tab when an audit ends: its answer may have changed the state. */
  reloadKey: number;
  onRunAudit: () => void;
  /** The tab hides its "run an audit" empty state when Lynis must be installed first. */
  onViewChange?: (view: LynisView) => void;
  /**
   * LYNIS-UX-5 — lay the parts out: `actions` (run / install button and its
   * error) and `detection` (version, date of the last detection, "Check
   * again"), which the Security tab puts in its card's footer.
   */
  children?: (parts: { actions: ReactNode; detection: ReactNode }) => ReactNode;
}) {
  const { t } = useTranslation(["security", "packages"]);
  const { user } = useAuth();
  const { confirm, ConfirmDialogElement } = useConfirm();
  const [state, setState] = useState<LynisToolState | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await api.lynisState(machineId);
      setState(res.state);
    } catch {
      // non-blocking: the audit button stays (LYNIS_NOT_INSTALLED is the net)
    } finally {
      setLoaded(true);
    }
  }, [machineId]);

  useEffect(() => {
    load();
  }, [load, reloadKey]);

  const recheck = async () => {
    setRechecking(true);
    try {
      const res = await api.lynisRecheck(machineId);
      setState(res.state);
      setInstallError("");
    } catch (err) {
      toast.error(getErrorMessage(err, t("lynis.recheckError")));
    } finally {
      setRechecking(false);
    }
  };

  // Install: outcome over WS (security.lynis.install), matched by operation_id;
  // sent once our WebSocket listens (at most LYNIS_WS_WAIT_MS).
  const opRef = useRef<string | null>(null);
  const pendingRef = useRef<WSDashboardMessage[]>([]);
  const installingRef = useRef(false);

  const finish = useCallback(
    (msg: WSDashboardMessage) => {
      if (!installingRef.current) return;
      installingRef.current = false;
      setInstalling(false);
      const d = (msg.data ?? {}) as { success?: boolean; state?: LynisToolState; code?: string; error?: string };
      if (d.success && d.state) {
        setState(d.state);
        setInstallError("");
        toast.success(t("lynis.installed", { version: d.state.version ?? "" }));
      } else {
        setInstallError(t(lynisInstallErrorKey(d.code), { error: d.error ?? "" }));
      }
    },
    [t]
  );

  const handleWs = useCallback(
    (msg: WSDashboardMessage) => {
      if (msg.type !== "security.lynis.install" || msg.machine_id !== machineId) return;
      const owner = requestEventOwner((msg.data as { operation_id?: unknown })?.operation_id, opRef.current);
      if (owner === "pending") pendingRef.current.push(msg);
      else if (owner === "mine") finish(msg);
    },
    [machineId, finish]
  );
  const { connected } = useWebSocket({ onMessage: handleWs, enabled: installing });
  const connectedRef = useRef(false);
  connectedRef.current = connected;

  useEffect(() => {
    if (!installing) return;
    const id = setTimeout(() => {
      if (!installingRef.current) return;
      installingRef.current = false;
      setInstalling(false);
      setInstallError(t("lynis.errors.LYNIS_INSTALL_TIMEOUT", { error: "" }));
    }, LYNIS_INSTALL_CLIENT_TIMEOUT_MS);
    return () => clearTimeout(id);
  }, [installing, t]);

  const install = async () => {
    if (
      !(await confirm({
        title: t("lynis.confirmTitle"),
        description: t("lynis.confirmDesc"),
        confirmLabel: t("lynis.install"),
        variant: "primary",
      }))
    )
      return;
    opRef.current = null;
    pendingRef.current = [];
    installingRef.current = true;
    setInstallError("");
    setInstalling(true);
    const until = Date.now() + LYNIS_WS_WAIT_MS;
    while (!connectedRef.current && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 100));
    }
    try {
      const res = await api.lynisInstall(machineId);
      opRef.current = res.operation_id;
      const pending = pendingRef.current;
      pendingRef.current = [];
      for (const msg of pending) {
        if (requestEventOwner((msg.data as { operation_id?: unknown })?.operation_id, res.operation_id) === "mine") finish(msg);
      }
    } catch (err) {
      installingRef.current = false;
      setInstalling(false);
      // BUGS-R0 2c — an apt task (update, check, install) holds the machine
      const busy = busyAptKind(err);
      setInstallError(
        busy !== null
          ? t("lynis.errors.APT_BUSY", { kind: t(`packages:taskKinds.${busy}`, { defaultValue: busy }) })
          : getErrorMessage(err, t("lynis.errors.LYNIS_INSTALL_FAILED", { error: "" }))
      );
    }
  };

  const view = lynisView(state);
  const canInstall = canInstallLynis(user?.role);
  useEffect(() => {
    onViewChange?.(view);
  }, [view, onViewChange]);

  const actions = (
    <>
      {ConfirmDialogElement}
      {offersAudit(view) ? (
        <button
          onClick={onRunAudit}
          disabled={auditOpen || installing}
          className="inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors disabled:opacity-50"
          style={{ background: "var(--nx-primary)", color: "var(--nx-primary-foreground)" }}
        >
          {hasResult ? (
            <>
              <RefreshCw className="w-4 h-4" /> {t("header.runAudit")}
            </>
          ) : (
            <>
              <Play className="w-4 h-4" /> {t("header.startAudit")}
            </>
          )}
        </button>
      ) : (
        <>
          <p className="text-xs text-muted-foreground" data-testid="lynis-explain">
            {view === "unusable" ? t("lynis.unusable", { path: state?.path ?? "" }) : t("lynis.absent")}
          </p>
          {canInstall ? (
            <button
              onClick={install}
              disabled={installing || auditOpen}
              className="inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors disabled:opacity-50"
              style={{ background: "var(--nx-primary)", color: "var(--nx-primary-foreground)" }}
            >
              {installing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
              {installing ? t("lynis.installing") : t("lynis.install")}
            </button>
          ) : (
            <p className="text-xs text-muted-foreground">{t("lynis.askOperator")}</p>
          )}
        </>
      )}
      {installError && (
        <p role="alert" className="text-xs whitespace-pre-wrap text-left" style={{ color: "var(--nx-danger)" }}>
          {installError}
        </p>
      )}
    </>
  );
  const detection = loaded ? (
    <p className="text-xs text-muted-foreground" data-testid="lynis-detection">
      {view === "present" && state?.version ? t("lynis.version", { version: state.version }) + " · " : ""}
      {state ? t("lynis.detectedAt", { date: formatDateTime(state.detectedAt, NO_SECONDS) }) : t("lynis.neverDetected")}
      {" · "}
      <button
        type="button"
        onClick={recheck}
        disabled={rechecking || installing}
        className="underline underline-offset-2 hover:text-foreground disabled:opacity-50"
      >
        {rechecking ? t("lynis.rechecking") : t("lynis.recheck")}
      </button>
    </p>
  ) : null;
  if (children) return <>{children({ actions, detection })}</>;

  return (
    <div className="shrink-0 flex flex-col items-end gap-1.5 max-w-[26rem] text-right">
      {actions}
      {detection}
    </div>
  );
}
