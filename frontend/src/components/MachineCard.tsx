import { Link, useNavigate } from "react-router-dom";
import { Server, Cpu, MemoryStick, HardDrive, Clock, AlertTriangle, Trash2, ShieldOff, MoreVertical, RefreshCw, Bell, Download } from "lucide-react";
import { useState, memo } from "react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { statusColor, statusKey } from "../lib/utils";
import { timeAgo, formatDateTime, NO_SECONDS } from "../lib/format";
import { api } from "../services/api";
import { useAuth } from "../hooks/useAuth";
import { hasAdminRights } from "../services/roles";
import { useConfirm } from "./ui";
import AgentMaintenanceBadge from "./AgentMaintenanceBadge";
import type { Machine, Metric } from "../types";

interface MachineCardProps {
  machine: Machine;
  latestMetric?: Metric | null;
  alertCount?: number;
  onDeleted?: () => void;
}

function MachineCard({ machine, latestMetric, alertCount = 0, onDeleted }: MachineCardProps) {
  const { t } = useTranslation(["machines", "common"]);
  const navigate = useNavigate();
  const status = statusColor(machine.status);
  const isOnline = machine.status === "ONLINE";
  const isPending = machine.status === "ENROLLMENT_PENDING";
  const { user } = useAuth();
  const isAdmin = hasAdminRights(user?.role);
  const [menuOpen, setMenuOpen] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);
  const { confirm, ConfirmDialogElement } = useConfirm();

  const handleDelete = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setMenuOpen(false);
    if (
      !(await confirm({
        title: t("card.confirmDeleteTitle", { name: machine.name }),
        description: t("card.confirmDeleteDescription"),
        confirmLabel: t("common:actions.delete"),
        variant: "danger",
      }))
    )
      return;
    setActionLoading(true);
    try {
      await api.deleteMachine(machine.id);
      toast.success(t("card.toastDeleted"));
      onDeleted?.();
    } catch {
      toast.error(t("card.toastDeleteError"));
    } finally {
      setActionLoading(false);
    }
  };

  const handleRevoke = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setMenuOpen(false);
    if (
      !(await confirm({
        title: t("card.confirmRevokeTitle", { name: machine.name }),
        description: t("card.confirmRevokeDescription"),
        confirmLabel: t("common:actions.revoke"),
        variant: "warning",
      }))
    )
      return;
    setActionLoading(true);
    try {
      await api.revokeMachine(machine.id, "Revoked from machine list");
      toast.success(t("card.toastRevoked"));
      onDeleted?.();
    } catch {
      toast.error(t("card.toastRevokeError"));
    } finally {
      setActionLoading(false);
    }
  };

  return (
    <div
      className="h-full rounded-xl p-5 transition-all duration-200 hover:-translate-y-0.5 group relative"
      style={{
        background: "var(--nx-bg-surface)",
        border: "1px solid var(--nx-border)",
        boxShadow: isOnline ? "var(--nx-shadow-glow-success)" : "var(--nx-shadow-sm)",
      }}
    >
      {/* Context menu (outside Link to avoid clicks being captured by the navigation) */}
      {isAdmin && (
        <div className="absolute top-3 right-3 z-20">
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); setMenuOpen(!menuOpen); }}
            className="p-1 rounded-md opacity-0 group-hover:opacity-100 transition-opacity"
            style={{ color: "var(--nx-text-weak)" }}
          >
            <MoreVertical className="w-4 h-4" />
          </button>
          {menuOpen && (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setMenuOpen(false)} />
              <div className="absolute right-0 top-8 z-40 rounded-lg py-1 min-w-[160px]"
                style={{ background: "var(--nx-bg-elevated)", border: "1px solid var(--nx-border)", boxShadow: "var(--nx-shadow-lg)" }}>
                {isPending && (
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); setMenuOpen(false); navigate(`/machines/${machine.id}/enroll`); }}
                    className="flex items-center gap-2 w-full px-3 py-2 text-xs text-left transition-colors hover:bg-[var(--nx-bg-hover)]"
                    style={{ color: "var(--nx-info)" }}
                  >
                    <RefreshCw className="w-3.5 h-3.5" /> {t("card.regenerateInstall")}
                  </button>
                )}
                {machine.status !== "REVOKED" && (
                  <button type="button" onClick={handleRevoke} disabled={actionLoading}
                    className="flex items-center gap-2 w-full px-3 py-2 text-xs text-left transition-colors hover:bg-[var(--nx-bg-hover)]"
                    style={{ color: "var(--nx-warning)" }}>
                    <ShieldOff className="w-3.5 h-3.5" /> {t("common:actions.revoke")}
                  </button>
                )}
                <button type="button" onClick={handleDelete} disabled={actionLoading}
                  className="flex items-center gap-2 w-full px-3 py-2 text-xs text-left transition-colors hover:bg-[var(--nx-bg-hover)]"
                  style={{ color: "var(--nx-danger)" }}>
                  <Trash2 className="w-3.5 h-3.5" /> {t("common:actions.delete")}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Clickable zone (Link) — covers everything except the menu */}
      <Link to={`/machines/${machine.id}`} className="absolute inset-0 rounded-xl z-0" aria-label={machine.name} />

      <div className="relative pointer-events-none">

      {/* Header */}
      <div className="flex items-start justify-between gap-2 mb-3 pr-6">
        <div className="flex items-center gap-3 min-w-0">
          <div
            className="w-10 h-10 rounded-lg flex items-center justify-center shrink-0"
            style={{ background: "var(--nx-bg-elevated)" }}
          >
            <Server className="w-5 h-5" style={{ color: "var(--nx-text-weak)" }} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <h3 className="text-sm font-semibold text-foreground truncate">{machine.name}</h3>
              {machine.isCritical && (
                <span
                  className="text-[9px] font-bold px-1.5 py-0.5 rounded uppercase"
                  style={{ background: "var(--nx-warning-subtle)", color: "var(--nx-warning)" }}
                  title={t("card.criticalTitle")}
                >
                  {t("card.criticalBadge")}
                </span>
              )}
              <AgentMaintenanceBadge
                sudoersOutdated={machine.sudoersOutdated}
                updateAvailable={machine.agentUpdateAvailable}
                unsupported={machine.agentSupported === false}
                size="sm"
              />
              {/* UPD-2b — THE update count (last list check), as on the machine page */}
              {machine.updates && (machine.updates.pending > 0 || machine.updates.deferred > 0) && (
                <span
                  className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded"
                  style={
                    machine.updates.pending === 0
                      ? { background: "var(--nx-bg-elevated)", color: "var(--nx-text-weak)" }
                      : machine.updates.security > 0
                        ? { background: "var(--nx-warning-subtle)", color: "var(--nx-warning)" }
                        : { background: "var(--nx-info-subtle)", color: "var(--nx-info)" }
                  }
                  title={t("card.updatesTitle", {
                    pending: machine.updates.pending,
                    security: machine.updates.security,
                    deferred: machine.updates.deferred,
                    date: formatDateTime(machine.updates.checkedAt, NO_SECONDS),
                  })}
                  data-testid="machine-updates"
                >
                  <Download className="w-3 h-3" />
                  {machine.updates.pending}
                  {machine.updates.deferred > 0 && <span className="font-normal opacity-80">{t("card.updatesDeferred", { count: machine.updates.deferred })}</span>}
                </span>
              )}
              {machine.rebootRequired && (
                <span title={t("card.rebootRequiredTitle")}>
                  <AlertTriangle className="w-3.5 h-3.5" style={{ color: "var(--nx-warning)" }} />
                </span>
              )}
              {alertCount > 0 && (
                <span
                  className="inline-flex items-center gap-1 text-[9px] font-bold px-1.5 py-0.5 rounded uppercase"
                  style={{ background: "var(--nx-danger-subtle)", color: "var(--nx-danger)" }}
                  title={t("card.alertBadgeTitle", { count: alertCount })}
                >
                  <Bell className="w-2.5 h-2.5" />
                  {alertCount}
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground truncate">
              {machine.hostname || machine.ipAddress || t("card.notConfigured")}
            </p>
          </div>
        </div>

        <div className={`shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium ${status.bg} ${status.text}`}>
          <span className={`w-2 h-2 rounded-full ${status.dot} ${isOnline ? "animate-pulse" : ""}`} />
          {t(`common:status.${statusKey(machine.status)}`)}
        </div>
      </div>

      {/* OS */}
      {machine.os && (
        <div className="text-xs text-muted-foreground mb-3">
          {machine.os} {machine.osVersion} {machine.arch ? `(${machine.arch})` : ""}
        </div>
      )}

      {/* Metrics */}
      {latestMetric && isOnline ? (
        <>
          <div className="grid grid-cols-3 gap-3">
            <Gauge label="CPU" value={latestMetric.cpuPercent} icon={Cpu} />
            <Gauge label="RAM" value={latestMetric.memoryPercent} icon={MemoryStick} />
            <Gauge label="Disk" value={latestMetric.disks?.[0]?.percent ?? 0} icon={HardDrive} />
          </div>
        </>
      ) : (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Clock className="w-3.5 h-3.5" />
          {machine.lastHeartbeat ? t("card.lastSignal", { time: timeAgo(machine.lastHeartbeat) }) : t("card.noSignal")}
        </div>
      )}

      {/* Tags */}
      {machine.tags && machine.tags.length > 0 && (
        <div className="flex gap-1.5 mt-3 flex-wrap">
          {machine.tags.map((mt) => (
            <span
              key={mt.tag.id}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium"
              style={{ backgroundColor: `${mt.tag.color}18`, color: mt.tag.color }}
            >
              <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: mt.tag.color }} />
              {mt.tag.name}
            </span>
          ))}
        </div>
      )}
      </div>
      {ConfirmDialogElement}
    </div>
  );
}

// Memo: on the Dashboard, an incoming WS metric only re-renders the affected
// card (machine/latestMetric/alertCount/onDeleted compared shallowly),
// not the whole grid.
export default memo(MachineCard);

/** Mini circular gauge for machine cards */
function Gauge({ label, value, icon: Icon }: { label: string; value: number; icon: typeof Cpu }) {
  const pct = Math.min(value, 100);
  const color = pct > 90 ? "var(--nx-danger)" : pct > 70 ? "var(--nx-warning)" : "var(--nx-success)";
  // SVG circle gauge
  const r = 18;
  const circ = 2 * Math.PI * r;
  const offset = circ - (pct / 100) * circ;

  return (
    <div className="flex flex-col items-center gap-1">
      <div className="relative w-11 h-11">
        <svg className="w-11 h-11 -rotate-90" viewBox="0 0 44 44">
          <circle cx="22" cy="22" r={r} fill="none" stroke="var(--nx-bg-elevated)" strokeWidth="4" />
          <circle
            cx="22" cy="22" r={r} fill="none"
            stroke={color} strokeWidth="4"
            strokeLinecap="round"
            strokeDasharray={circ}
            strokeDashoffset={offset}
            className="transition-all duration-700"
          />
        </svg>
        <div className="absolute inset-0 flex items-center justify-center">
          <Icon className="w-3 h-3" style={{ color: "var(--nx-text-weak)" }} />
        </div>
      </div>
      <div className="text-center">
        <div className="text-xs font-semibold tabular-nums" style={{ color }}>{pct.toFixed(0)}%</div>
        <div className="text-[9px] uppercase" style={{ color: "var(--nx-text-weak)" }}>{label}</div>
      </div>
    </div>
  );
}
