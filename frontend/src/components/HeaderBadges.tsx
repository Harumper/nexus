import { Bell, XCircle, Download, Lock } from "lucide-react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { formatDateTime, NO_SECONDS } from "../lib/format";
import type { MachineAttentionData } from "../hooks/useMachineAttention";

interface Props {
  data: MachineAttentionData;
  onTabChange?: (tab: string) => void;
  onShowFailedServices?: () => void;
}

/**
 * Small badges shown under the machine name in the header.
 * Always visible — shows the critical state at a glance before the
 * user needs to scroll to AttentionPanel.
 *
 * "The bad news at the top" — Datadog/Cockpit pattern.
 */
export default function HeaderBadges({ data, onTabChange, onShowFailedServices }: Props) {
  const { t } = useTranslation();
  // UPD-2b — the last list check's count (pending = what apt installs now)
  const { updatesCount, securityUpdates, deferredUpdates, updatesCheckedAt } = data;
  const checkedTitle = updatesCheckedAt ? t("badges.updatesCheckedAt", { date: formatDateTime(updatesCheckedAt, NO_SECONDS) }) : undefined;
  // Null guard: an unreachable agent may return null instead of [].
  const alerts = data.alerts ?? [];
  const failedServices = data.failedServices ?? [];
  const certs = data.certs ?? [];
  const expiringCerts = certs.filter((c) => c.days_remaining < 30);
  const minDays = expiringCerts.length > 0
    ? Math.min(...expiringCerts.map((c) => c.days_remaining))
    : null;

  const empty =
    alerts.length === 0 && failedServices.length === 0 && updatesCount === 0 && deferredUpdates === 0 && expiringCerts.length === 0;

  // While the (slow, agent-round-trip) attention data loads, reserve the badge
  // row's height with skeleton pills so the real badges don't push the content
  // below them down when they arrive ~1-2s later (layout shift). Once loaded, an
  // empty result collapses to nothing (a healthy machine keeps a clean header).
  if (empty && data.initialLoading) {
    return (
      <div className="flex flex-wrap items-center gap-1.5 mt-2" aria-hidden="true">
        <span className="h-[18px] w-28 rounded-full animate-pulse motion-reduce:animate-none" style={{ background: "var(--nx-bg-elevated)" }} />
        <span className="h-[18px] w-20 rounded-full animate-pulse motion-reduce:animate-none" style={{ background: "var(--nx-bg-elevated)" }} />
      </div>
    );
  }

  // If nothing is critical, we render nothing (the header stays clean)
  if (empty) {
    return null;
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5 mt-2">
      {alerts.length > 0 && (
        <Badge
          icon={<Bell className="w-3 h-3" />}
          color="var(--nx-danger)"
          bg="var(--nx-danger-subtle)"
          href="/alerts"
        >
          {t("badges.alerts", { count: alerts.length })}
        </Badge>
      )}
      {failedServices.length > 0 && (
        <Badge
          icon={<XCircle className="w-3 h-3" />}
          color="var(--nx-danger)"
          bg="var(--nx-danger-subtle)"
          onClick={() => (onShowFailedServices ?? (() => onTabChange?.("services")))()}
        >
          {t("badges.failedServices", { count: failedServices.length })}
        </Badge>
      )}
      {updatesCount > 0 && (
        <Badge
          icon={<Download className="w-3 h-3" />}
          color={securityUpdates > 0 ? "var(--nx-warning)" : "var(--nx-info)"}
          bg={securityUpdates > 0 ? "var(--nx-warning-subtle)" : "var(--nx-info-subtle)"}
          onClick={() => onTabChange?.("updates")}
          title={checkedTitle}
          testId="badge-updates"
        >
          {t("badges.updates", { count: updatesCount })}
          {securityUpdates > 0 && t("badges.securitySuffix", { count: securityUpdates })}
          {deferredUpdates > 0 && t("badges.deferredSuffix", { count: deferredUpdates })}
        </Badge>
      )}
      {updatesCount === 0 && deferredUpdates > 0 && (
        <Badge
          icon={<Download className="w-3 h-3" />}
          color="var(--nx-text-weak)"
          bg="var(--nx-bg-elevated)"
          onClick={() => onTabChange?.("updates")}
          title={checkedTitle}
          testId="badge-updates"
        >
          {t("badges.deferredOnly", { count: deferredUpdates })}
        </Badge>
      )}
      {expiringCerts.length > 0 && minDays !== null && (
        <Badge
          icon={<Lock className="w-3 h-3" />}
          color={minDays < 7 ? "var(--nx-danger)" : "var(--nx-warning)"}
          bg={minDays < 7 ? "var(--nx-danger-subtle)" : "var(--nx-warning-subtle)"}
        >
          {t("badges.certExpiring", { days: minDays })}
        </Badge>
      )}
    </div>
  );
}

function Badge({
  icon,
  color,
  bg,
  href,
  onClick,
  children,
  title,
  testId,
}: {
  icon: React.ReactNode;
  color: string;
  bg: string;
  href?: string;
  onClick?: () => void;
  children: React.ReactNode;
  title?: string;
  testId?: string;
}) {
  const className = "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold transition-opacity hover:opacity-80";
  const style = { background: bg, color };

  if (href) {
    // Client-side navigation (react-router), like AttentionPanel — not a full
    // page reload that drops SPA state.
    return (
      <Link to={href} className={className} style={style}>
        {icon}
        {children}
      </Link>
    );
  }
  if (onClick) {
    return <button onClick={onClick} className={className} style={style} title={title} data-testid={testId}>{icon}{children}</button>;
  }
  return <span className={className} style={style} title={title} data-testid={testId}>{icon}{children}</span>;
}
