import {
  AlertTriangle, Bell, Download, Lock, RefreshCw, ShieldCheck,
  XCircle, Loader2, ChevronRight,
} from "lucide-react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import type { MachineAttentionData } from "../hooks/useMachineAttention";
import { formatDateTime, NO_SECONDS } from "../lib/format";

interface Props {
  data: MachineAttentionData;
  onTabChange?: (tab: string) => void;
  onShowFailedServices?: () => void;
}

/**
 * "Attention required" panel: aggregates critical signals for a
 * machine in a single place. Receives data already loaded via
 * useMachineAttention (factored with the header for a single fetch).
 *
 * - Alerts firing / acknowledged
 * - Failed systemd services
 * - Updates pending (security highlighted)
 * - SSL certs expiring < 30d
 *
 * When all is well: a reassuring message, no noise.
 */
export default function AttentionPanel({ data, onTabChange, onShowFailedServices }: Props) {
  const { t } = useTranslation(["attention", "common"]);
  const { updatesCount, securityUpdates, deferredUpdates, minCertDays, loading, error, reload, healthAt, sslAt } = data;
  // BUGS-R0 2e — the signals shown are the last known ones: say when they were obtained.
  const checkedAt = [healthAt, sslAt].filter((d): d is string => Boolean(d)).sort()[0] ?? null;
  // Null guard: if the agent is unreachable, some sources may return
  // null instead of an empty array — we normalize to avoid a
  // `.filter/.length of null` crash at render.
  const alerts = data.alerts ?? [];
  const failedServices = data.failedServices ?? [];
  const certs = data.certs ?? [];
  const expiringCerts = certs.filter((c) => c.days_remaining < 30);
  const totalIssues = alerts.length + failedServices.length + (updatesCount > 0 ? 1 : 0) + expiringCerts.length;

  return (
    <div className="rounded-xl p-5" style={{ background: "var(--nx-bg-surface)", border: "1px solid var(--nx-border)" }}>
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-xs font-semibold uppercase tracking-wider flex items-center gap-1.5" style={{ color: "var(--nx-text-weak)" }}>
          <AlertTriangle className="w-3 h-3" /> {t("title")}
        </h3>
        <button
          onClick={reload}
          disabled={loading}
          className="inline-flex items-center gap-1 rounded px-2 py-1 text-[10px]"
          style={{ border: "1px solid var(--nx-border)", color: "var(--nx-text-weak)" }}
          title={t("reload")}
        >
          {loading ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
        </button>
      </div>

      {checkedAt && (
        <div className="text-[10px] mb-2" style={{ color: "var(--nx-text-weak)" }} data-testid="attention-checked-at">
          {t("checkedAt", { date: formatDateTime(checkedAt, NO_SECONDS) })}
        </div>
      )}

      {error && (
        <div className="rounded px-2 py-1.5 text-[11px] mb-2" style={{ background: "var(--nx-danger-subtle)", color: "var(--nx-danger)" }}>
          {error}
        </div>
      )}

      {!loading && totalIssues === 0 && !error && (
        <div className="flex items-center gap-2 text-xs py-2" style={{ color: "var(--nx-success)" }}>
          <ShieldCheck className="w-4 h-4" />
          <span>{t("allClear")}</span>
        </div>
      )}

      <div className="space-y-2">
        {alerts.map((a) => (
          <Row
            key={a.id}
            icon={<Bell className="w-3.5 h-3.5" />}
            color={a.rule.severity === "CRITICAL" ? "var(--nx-danger)" : "var(--nx-warning)"}
            label={a.rule.name}
            detail={
              a.details?.value !== undefined && a.details?.threshold !== undefined
                ? t("thresholdDetail", { value: a.details.value.toFixed(1), threshold: a.details.threshold })
                : a.status === "ACKNOWLEDGED" ? t("acknowledged") : t("active")
            }
            href="/alerts"
          />
        ))}

        {failedServices.length > 0 && (
          <Row
            icon={<XCircle className="w-3.5 h-3.5" />}
            color="var(--nx-danger)"
            label={t("failedServices", { count: failedServices.length })}
            detail={failedServices.slice(0, 3).map((s) => s.unit).filter(Boolean).join(", ")}
            onClick={() => (onShowFailedServices ?? (() => onTabChange?.("services")))()}
          />
        )}

        {updatesCount > 0 && (
          <Row
            icon={<Download className="w-3.5 h-3.5" />}
            color={securityUpdates > 0 ? "var(--nx-warning)" : "var(--nx-info)"}
            label={t("updatesAvailable", { count: updatesCount })}
            detail={[securityUpdates > 0 ? t("securityDetail", { count: securityUpdates }) : "", deferredUpdates > 0 ? t("deferredDetail", { count: deferredUpdates }) : ""].filter(Boolean).join(" · ") || undefined}
            onClick={() => onTabChange?.("updates")}
          />
        )}

        {expiringCerts.map((c, i) => (
          <Row
            key={`cert-${i}`}
            icon={<Lock className="w-3.5 h-3.5" />}
            color={c.days_remaining < 7 ? "var(--nx-danger)" : "var(--nx-warning)"}
            label={c.subject || c.path}
            detail={t("expiresIn", { days: c.days_remaining })}
          />
        ))}

        {!loading && expiringCerts.length === 0 && certs.length > 0 && minCertDays !== null && (
          <div className="text-[11px] flex items-center gap-1.5 pt-1" style={{ color: "var(--nx-text-weak)" }}>
            <Lock className="w-3 h-3" />
            <span>{t("certsOk", { count: certs.length, days: minCertDays })}</span>
          </div>
        )}
      </div>
    </div>
  );
}

function Row({
  icon,
  color,
  label,
  detail,
  href,
  onClick,
}: {
  icon: React.ReactNode;
  color: string;
  label: string;
  detail?: string;
  href?: string;
  onClick?: () => void;
}) {
  const content = (
    <div className="flex items-start gap-2 py-1.5 text-xs" style={{ borderBottom: "1px solid var(--nx-border)" }}>
      <span className="shrink-0 mt-0.5" style={{ color }}>{icon}</span>
      <div className="flex-1 min-w-0">
        <div className="font-medium truncate" style={{ color: "var(--nx-text)" }}>{label}</div>
        {detail && <div className="text-[10px] truncate" style={{ color: "var(--nx-text-weak)" }}>{detail}</div>}
      </div>
      {(href || onClick) && <ChevronRight className="w-3.5 h-3.5 shrink-0 mt-0.5" style={{ color: "var(--nx-text-weak)" }} />}
    </div>
  );
  if (href) return <Link to={href} className="block hover:bg-muted/30 rounded px-1 -mx-1">{content}</Link>;
  if (onClick) return <button onClick={onClick} className="block w-full text-left hover:bg-muted/30 rounded px-1 -mx-1">{content}</button>;
  return <div className="px-1 -mx-1">{content}</div>;
}
