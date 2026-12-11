import { useState, useCallback, useRef, useEffect } from "react";
import { ShieldCheck } from "lucide-react";
import { Trans, useTranslation } from "react-i18next";
import { api } from "../services/api";
import { getErrorMessage } from "../services/errors";
import { useWebSocket } from "../hooks/useWebSocket";
import { useAuth } from "../hooks/useAuth";
import { canInstallLynis } from "../services/lynis-state";
import TaskLogDrawer from "./TaskLogDrawer";
import type { WSDashboardMessage, SecurityAuditResult, MachineTaskView } from "../types";
import {
  AUDIT_CLIENT_TIMEOUT_MS,
  AUDIT_WS_WAIT_MS,
  auditErrorKey,
  auditEventOwner,
  auditStartedAt,
  isOwnTaskExpiry,
  runningAuditFrom,
} from "../services/security-audit";

interface Props {
  machineId: string;
  machineName?: string;
  onClose: () => void;
  /** Called when the audit returns its result (to refresh the tab). */
  onResult: (data: SecurityAuditResult) => void;
  /**
   * BUGS-R0 2c — an audit already running on the machine (the page came back
   * to it): follow it — its output so far, then live — instead of starting one.
   */
  attach?: MachineTaskView | null;
  /**
   * LYNIS-UX-5 — the drawer can be closed at any time: the audit goes on and
   * this component stays mounted (it keeps listening and keeps the journal);
   * `open` = shown. Closing while it runs calls `onHide`; once it ended, `onClose`.
   */
  open?: boolean;
  onHide?: () => void;
  /** Told when the audit ends (the tab's "Audit running…" indicator). */
  onStatusChange?: (status: Status) => void;
}

export type Status = "working" | "success" | "failed";


// Strips ANSI sequences (colors AND cursor movements). lynis
// --no-colors removes colors but not the `\x1b[<n>C` alignment of
// `[ FOUND ]`, which showed up as "[38C" in the console.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /[\x1b\u009b]\[[0-9;?]*[ -\/]*[@-~]/g;
function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(ANSI_RE, "").replace(/[\r]/g, "");
}

// Lynis audit progress modal (like the agent update): progress bar + shell
// output streamed live (WebSocket), until the result arrives.
export default function SecurityAuditDialog({ machineId, machineName, onClose, onResult, attach, open = true, onHide, onStatusChange }: Props) {
  const { t } = useTranslation(["security", "common"]);
  const { user } = useAuth();
  const canInstall = canInstallLynis(user?.role);
  const [status, setStatus] = useState<Status>("working");
  const [percent, setPercent] = useState(0);
  const [log, setLog] = useState<string[]>([]);
  const [errorMsg, setErrorMsg] = useState("");
  const [score, setScore] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);

  const startedAtRef = useRef(0);
  const statusRef = useRef<Status>("working");
  useEffect(() => {
    statusRef.current = status;
    onStatusChange?.(status);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  const append = useCallback((line: string) => setLog((prev) => [...prev.slice(-500), stripAnsi(line)]), []);

  // Timer + timeout safety net during the work.
  useEffect(() => {
    if (status !== "working") return;
    const iv = setInterval(() => {
      const ms = Date.now() - startedAtRef.current;
      setElapsed(Math.floor(ms / 1000));
      if (ms > AUDIT_CLIENT_TIMEOUT_MS) {
        setStatus("failed");
        setErrorMsg(t("auditDialog.timeout"));
      }
    }, 1000);
    return () => clearInterval(iv);
  }, [status]);

  // BUGS-R0 2a — our audit's request_id; its result/failure events received
  // before the dispatch returned it are kept here and replayed then.
  const requestIdRef = useRef<string | null>(null);
  const launchedRef = useRef(false);
  const pendingRef = useRef<WSDashboardMessage[]>([]);

  const finish = useCallback(
    (msg: WSDashboardMessage) => {
      if (statusRef.current !== "working") return;
      if (msg.type === "security.audit.failed") {
        const d = (msg.data ?? {}) as { code?: string; error?: string };
        const error = d.error || "";
        if (error) append(`✗ ${error}`);
        setErrorMsg(t(auditErrorKey(d.code, canInstall), { error }));
        statusRef.current = "failed";
        setStatus("failed");
      } else if (msg.type === "security.audit.result") {
        const data = msg.data as SecurityAuditResult;
        setPercent(100);
        setScore(typeof data.hardening_index === "number" ? data.hardening_index : null);
        append(
          t("auditDialog.resultLine", {
            index: data.hardening_index >= 0 ? `${data.hardening_index}/100` : "n/a",
            warnings: data.warning_count,
            suggestions: data.suggestion_count,
          })
        );
        statusRef.current = "success";
        setStatus("success");
        onResult(data);
      }
    },
    [append, onResult, t, canInstall]
  );

  const handleWs = useCallback(
    (msg: WSDashboardMessage) => {
      if (msg.machine_id !== machineId || statusRef.current !== "working") return;
      if (msg.type === "security.audit.progress") {
        const d = msg.data as { line?: string; percent?: number };
        if (d?.line) append(d.line);
        if (typeof d?.percent === "number") setPercent(d.percent);
      } else if (isOwnTaskExpiry(msg, requestIdRef.current)) {
        setErrorMsg(t("auditDialog.timeout"));
        statusRef.current = "failed";
        setStatus("failed");
      } else if (msg.type === "security.audit.result" || msg.type === "security.audit.failed") {
        const owner = auditEventOwner((msg.data as { request_id?: unknown })?.request_id, requestIdRef.current);
        if (owner === "pending") pendingRef.current.push(msg);
        else if (owner === "mine") finish(msg);
      }
    },
    [machineId, append, finish, t]
  );

  const { connected } = useWebSocket({ onMessage: handleWs, enabled: status === "working" });

  // Start the audit once our WebSocket is open (the dispatch is async: the rest
  // arrives via WS, and "Lynis not installed" comes back in milliseconds — it
  // must not be broadcast before we listen), at the latest after AUDIT_WS_WAIT_MS.
  const [wsWaitOver, setWsWaitOver] = useState(false);
  // Follow a running audit: its output so far, its progress, its start time.
  const follow = useCallback(
    (task: MachineTaskView) => {
      requestIdRef.current = task.requestId;
      startedAtRef.current = auditStartedAt(task, Date.now());
      setElapsed(Math.floor((Date.now() - startedAtRef.current) / 1000));
      setLog([t("auditDialog.resumed"), ...(task.log ?? []).map(stripAnsi)]);
      setPercent(task.progress);
      const pending = pendingRef.current;
      pendingRef.current = [];
      for (const msg of pending) {
        if (auditEventOwner((msg.data as { request_id?: unknown })?.request_id, task.requestId) === "mine") finish(msg);
      }
    },
    [t, finish]
  );

  useEffect(() => {
    if (attach) {
      launchedRef.current = true; // nothing to start: it is running
      follow(attach);
      return;
    }
    startedAtRef.current = Date.now();
    setLog([t("auditDialog.starting")]);
    const id = setTimeout(() => setWsWaitOver(true), AUDIT_WS_WAIT_MS);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (launchedRef.current || !(connected || wsWaitOver)) return;
    launchedRef.current = true;
    api
      .securityAudit(machineId)
      .then((res) => {
        requestIdRef.current = res.request_id;
        const pending = pendingRef.current;
        pendingRef.current = [];
        for (const msg of pending) {
          if (auditEventOwner((msg.data as { request_id?: unknown })?.request_id, res.request_id) === "mine") finish(msg);
        }
      })
      .catch((err) => {
        // Already running (another page / user): follow that one.
        const running = runningAuditFrom(err);
        if (running) {
          follow(running);
          return;
        }
        append(`✗ ${getErrorMessage(err, t("auditDialog.startError"))}`);
        setErrorMsg(getErrorMessage(err, t("auditDialog.launchError")));
        statusRef.current = "failed";
        setStatus("failed");
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, wsWaitOver]);

  const scoreColor =
    score === null ? "var(--nx-text-weak)" : score >= 70 ? "var(--nx-success)" : score >= 50 ? "var(--nx-warning)" : "var(--nx-danger)";

  // UPD-2a — the common live-journal drawer (same as the system update's).
  // LYNIS-UX-5 — closable at any time: the audit goes on (see `open`).
  return (
    <TaskLogDrawer
      open={open}
      onClose={() => (status === "working" ? (onHide ?? onClose)() : onClose())}
      testId="audit-log"
      title={
        <span className="flex items-center gap-2">
          <ShieldCheck className="w-4 h-4" style={{ color: "var(--nx-primary)" }} />
          {machineName ? t("auditDialog.titleWithName", { name: machineName }) : t("auditDialog.title")}
        </span>
      }
      status={status}
      workingLabel={t("auditDialog.analyzing")}
      percent={percent}
      elapsedSeconds={elapsed}
      outcome={
        status === "success" ? (
          <Trans
            i18nKey="auditDialog.successText"
            t={t}
            values={{ score: score === null ? "n/a" : `${score}/100` }}
            components={[<strong key="0" className="tabular-nums" style={{ color: scoreColor }} />]}
          />
        ) : status === "failed" ? (
          errorMsg
        ) : undefined
      }
      lines={log}
    />
  );
}
