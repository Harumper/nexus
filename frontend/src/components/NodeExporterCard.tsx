import { useState, useEffect, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Gauge, RefreshCw, Download, Trash2, CheckCircle2, XCircle, Copy, Check } from "lucide-react";
import { api } from "../services/api";
import { useRole } from "../hooks/useRole";
import { getErrorMessage } from "../services/errors";
import { Dialog, Spinner } from "./ui";
import { toolStartError, useToolTask } from "../hooks/useToolTask";
import { toolFailureDetail, type ToolResultEvent } from "../services/tool-task";

const NE_INSTALL = "monitoring.install_node_exporter";
const NE_UNINSTALL = "monitoring.uninstall_node_exporter";
const NE_ACTIONS = [NE_INSTALL, NE_UNINSTALL] as const;

interface Props {
  machineId: string;
  ip?: string | null;
  hostname?: string | null;
}

interface NodeExporterStatus {
  installed: boolean;
  active: boolean;
  port: number;
}

type Track = { action: "install" | "uninstall"; phase: "running" | "done" | "error"; message?: string };

// Default in-container path of the file holding METRICS_TOKEN (Prometheus side).
// Matches the common `./prometheus/secrets:/etc/prometheus/secrets:ro` mount.
const PROM_TOKEN_FILE = "/etc/prometheus/secrets/nexus_metrics_token";

// Metrics side of the Observability tab: install/status/uninstall of
// prometheus-node-exporter. Detailed system metrics are then scraped by
// Prometheus (via the http_sd targets endpoint) — not stored by Nexus.
export default function NodeExporterCard({ machineId, ip, hostname }: Props) {
  const { t } = useTranslation(["machineDetail", "common", "packages"]);
  // RO-BUTTONS — install / uninstall are OPERATOR+ (READONLY sees the status)
  const { canOperate } = useRole();
  const [status, setStatus] = useState<NodeExporterStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [track, setTrack] = useState<Track | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const res = await api.dispatchActionSync<NodeExporterStatus>(
        machineId,
        "monitoring.node_exporter_status"
      );
      setStatus(res.data);
    } catch {
      setStatus(null); // best-effort; the agent may be busy
    } finally {
      setLoading(false);
    }
  }, [machineId]);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  // BUGS-R0 3b — install / removal are TOOL_INSTALL tasks (apt lock): the
  // result is the agent's real answer, found again when the tab comes back.
  const onTaskDone = useCallback(
    (ev: ToolResultEvent) => {
      const action = ev.action_id === NE_UNINSTALL ? "uninstall" : "install";
      setTrack(
        ev.success
          ? { action, phase: "done" }
          : { action, phase: "error", message: toolFailureDetail(ev) || t("nodeExporter.error") }
      );
      void loadStatus();
    },
    [t, loadStatus]
  );
  const neTask = useToolTask(machineId, NE_ACTIONS, onTaskDone, t("nodeExporter.expired"));
  const busy: null | "install" | "uninstall" = neTask.running === null ? null : neTask.running === NE_UNINSTALL ? "uninstall" : "install";

  const run = async (action: "install" | "uninstall") => {
    setTrack({ action, phase: "running" });
    try {
      await neTask.start(action === "install" ? NE_INSTALL : NE_UNINSTALL);
    } catch (err) {
      setTrack({ action, phase: "error", message: toolStartError(err, t, t("nodeExporter.error")) });
    }
  };

  const healthy = !!status?.installed && !!status?.active;

  // Prometheus scrape snippets. http_sd auto-discovers the whole fleet (add once);
  // the static block targets just this machine. The bearer file mirrors METRICS_TOKEN.
  // credentials_file is a path INSIDE the Prometheus container — it depends on the
  // operator's volume mounts, so it is a sensible default flagged as "edit me".
  const origin = window.location.origin;
  const httpSdSnippet = `  - job_name: 'nexus-node-exporter'
    http_sd_configs:
      - url: '${origin}/api/prometheus/targets'
        refresh_interval: 30s
        authorization:
          type: Bearer
          # ${t("nodeExporter.promTokenFileComment")}
          credentials_file: ${PROM_TOKEN_FILE}`;
  const staticSnippet = `  - job_name: 'node-${hostname || machineId}'
    static_configs:
      - targets: ['${ip}:9100']
        labels:
          machine_id: '${machineId}'
          hostname: '${hostname || ""}'`;

  return (
    <div className="rounded-xl border border-border bg-card p-5">
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
          <Gauge className="w-4 h-4" /> {t("nodeExporter.title")}
        </h3>
        <button
          onClick={loadStatus}
          className="text-muted-foreground hover:text-foreground transition-colors"
          title={t("common:actions.refresh")}
        >
          <RefreshCw className="w-4 h-4" />
        </button>
      </div>
      <p className="text-xs text-muted-foreground mb-4">{t("nodeExporter.description")}</p>

      {loading ? (
        <div className="text-xs text-muted-foreground">…</div>
      ) : (
        <>
          <div className="flex items-center gap-3 text-sm mb-4">
            <span className={`w-2 h-2 rounded-full ${healthy ? "bg-emerald-400" : "bg-muted-foreground"}`} />
            <span className="text-foreground">
              {status?.installed
                ? healthy
                  ? t("nodeExporter.running", { port: status.port })
                  : t("nodeExporter.installedInactive")
                : t("nodeExporter.notInstalled")}
            </span>
          </div>
          <div className="flex gap-2">
            {canOperate && !healthy && (
              <button
                disabled={busy !== null}
                onClick={() => run("install")}
                className="flex items-center gap-2 rounded-lg bg-primary px-3 py-2 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 transition-colors"
              >
                <Download className="w-3.5 h-3.5" />
                {busy === "install" ? t("nodeExporter.installing") : t("nodeExporter.install")}
              </button>
            )}
            {canOperate && status?.installed && (
              <button
                disabled={busy !== null}
                onClick={() => run("uninstall")}
                className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs font-medium text-muted-foreground hover:text-foreground disabled:opacity-50 transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
                {busy === "uninstall" ? t("nodeExporter.uninstalling") : t("nodeExporter.uninstall")}
              </button>
            )}
          </div>

          {/* Prometheus scrape config — shown once the exporter is installed. */}
          {status?.installed && (
            <div className="mt-5 border-t border-border pt-4">
              <h4 className="text-xs font-semibold text-foreground mb-1">{t("nodeExporter.promTitle")}</h4>
              <p className="text-[11px] text-muted-foreground mb-3">{t("nodeExporter.promHint")}</p>
              <Snippet label={t("nodeExporter.promHttpSd")} code={httpSdSnippet} />
              <p className="text-[11px] text-muted-foreground -mt-1 mb-3">
                {t("nodeExporter.promTokenFileHint", { path: PROM_TOKEN_FILE })}
              </p>
              {ip && <Snippet label={t("nodeExporter.promStatic")} code={staticSnippet} />}
            </div>
          )}
        </>
      )}

      {/* Tracking modal: spinner while the task runs (closing it does not stop
          the task — the buttons stay busy), then the real result. */}
      {track && (
        <Dialog
          open
          onClose={() => setTrack(null)}
          size="sm"
          title={t(track.action === "install" ? "nodeExporter.trackInstallTitle" : "nodeExporter.trackUninstallTitle")}
          footer={
            <button
              onClick={() => setTrack(null)}
              className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors"
            >
              {t("nodeExporter.close")}
            </button>
          }
        >
          <div className="flex items-center gap-3 text-sm">
            {track.phase === "running" && (
              <>
                <Spinner size="sm" />
                <span className="text-muted-foreground min-w-0">
                  {t("nodeExporter.trackRunning")}
                  {neTask.lastLine && <span className="block font-mono text-xs truncate">{neTask.lastLine}</span>}
                </span>
              </>
            )}
            {track.phase === "done" && (
              <>
                <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                <span className="text-foreground">
                  {t(track.action === "install" ? "nodeExporter.installedOk" : "nodeExporter.uninstalledOk")}
                </span>
              </>
            )}
            {track.phase === "error" && (
              <>
                <XCircle className="w-5 h-5 text-red-400 shrink-0" />
                <span className="text-foreground break-words">{track.message}</span>
              </>
            )}
          </div>
        </Dialog>
      )}
    </div>
  );
}

// Copyable YAML snippet with a small copy button.
function Snippet({ label, code }: { label: string; code: string }) {
  const { t } = useTranslation(["machineDetail"]);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable */
    }
  };
  return (
    <div className="mb-3">
      <div className="flex items-center justify-between mb-1">
        <span className="text-[11px] text-muted-foreground">{label}</span>
        <button
          onClick={copy}
          className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground transition-colors"
        >
          {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
          {copied ? t("nodeExporter.copied") : t("nodeExporter.copy")}
        </button>
      </div>
      <pre
        className="text-[11px] font-mono rounded-lg p-3 overflow-x-auto"
        style={{ background: "var(--nx-bg-elevated)", border: "1px solid var(--nx-border)", color: "var(--nx-text)" }}
      >
        {code}
      </pre>
    </div>
  );
}
