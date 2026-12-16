// LYNIS-UX-3 — the fleet's security posture: one row per machine (index and
// its change, open findings, Lynis version, last audit), then the findings
// shared by several machines. Read-only, from the backend's database.
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ShieldCheck, ArrowUp, ArrowDown, RefreshCw, Clock } from "lucide-react";
import { api } from "../services/api";
import { getErrorMessage } from "../services/errors";
import { formatDateTime, timeAgo } from "../lib/format";
import { Spinner } from "../components/ui";
import { useAuth } from "../hooks/useAuth";
import { hasAdminRights } from "../services/roles";
import { ScheduleEditor, ScheduleText, UtcScheduleNote } from "../components/AuditScheduleCard";
import { toast } from "sonner";
import { sortFleetRows, warningsOf, type FleetSort, type FleetView, type FleetRow } from "../services/security-fleet";

export default function SecurityFleet() {
  const { t } = useTranslation(["security", "common"]);
  const [view, setView] = useState<FleetView | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const { user } = useAuth();
  const isAdmin = hasAdminRights(user?.role);
  const [sort, setSort] = useState<{ by: FleetSort; dir: "asc" | "desc" }>({ by: "index", dir: "asc" });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setView(await api.securityFleet());
      setError("");
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const rows = useMemo(() => (view ? sortFleetRows(view.rows, sort.by, sort.dir) : []), [view, sort]);
  const audited = view ? view.rows.filter((r) => r.lastAuditAt).length : 0;
  const stale = view ? view.rows.filter((r) => r.stale).length : 0;

  const header = (by: FleetSort, label: string) => (
    <th className="px-3 py-2 text-left font-medium">
      <button
        className="inline-flex items-center gap-1"
        data-testid={`sort-${by}`}
        aria-sort={sort.by === by ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
        onClick={() => setSort((s) => ({ by, dir: s.by === by && s.dir === "asc" ? "desc" : "asc" }))}
      >
        {label}
        {sort.by === by && (sort.dir === "asc" ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />)}
      </button>
    </th>
  );

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6" data-testid="security-fleet">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold text-foreground flex items-center gap-2">
            <ShieldCheck className="w-6 h-6" style={{ color: "var(--nx-primary)" }} />
            {t("common:nav.security")}
          </h1>
          <p className="text-sm text-muted-foreground mt-1">{t("fleet.subtitle")}</p>
        </div>
        <button className="inline-flex items-center gap-1.5 text-sm px-3 py-1.5 rounded-lg border border-border hover:bg-muted" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} /> {t("fleet.reload")}
        </button>
      </div>

      {error && <div className="rounded-lg border px-4 py-3 text-sm" style={{ borderColor: "var(--nx-danger)", color: "var(--nx-danger)" }}>{error}</div>}
      {!view && loading && <Spinner />}

      {view && (
        <>
          <p className="text-sm text-muted-foreground" data-testid="fleet-summary">
            {t("fleet.summary", { machines: view.rows.length, audited, stale, days: view.staleAfterDays })}
          </p>
          <div className="rounded-xl border border-border bg-card overflow-x-auto">
            <table className="w-full text-sm" data-testid="fleet-table">
              <thead className="text-xs text-muted-foreground border-b border-border">
                <tr>
                  {header("name", t("fleet.col.machine"))}
                  {header("index", t("fleet.col.index"))}
                  {header("delta", t("fleet.col.delta"))}
                  {header("warnings", t("fleet.col.open"))}
                  <th className="px-3 py-2 text-left font-medium">{t("fleet.col.lynis")}</th>
                  {header("lastAudit", t("fleet.col.lastAudit"))}
                  <th className="px-3 py-2 text-left font-medium">{t("fleet.col.schedule")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <FleetLine key={r.machineId} r={r} />
                ))}
              </tbody>
            </table>
          </div>

          <section className="rounded-xl border border-border bg-card p-5 space-y-3" data-testid="fleet-common">
            <div>
              <h2 className="text-sm font-semibold text-foreground">{t("fleet.common.title")}</h2>
              <p className="text-xs text-muted-foreground">{t("fleet.common.hint")}</p>
            </div>
            {view.common.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("fleet.common.none")}</p>
            ) : (
              <ul className="space-y-2">
                {view.common.map((c) => (
                  <li key={c.key} className="text-sm" data-testid={`common-${c.key}`}>
                    <div className="flex items-baseline gap-2 flex-wrap">
                      <span className="font-mono text-xs">{c.testId}</span>
                      {c.kind === "warning" && (
                        <span className="text-xs rounded px-1.5" style={{ color: "var(--nx-warning)", border: "1px solid var(--nx-warning)" }}>
                          {t("fleet.common.warning")}
                        </span>
                      )}
                      <span className="text-foreground">{c.setting ?? c.text}</span>
                      <span className="text-xs text-muted-foreground">{t("fleet.common.machines", { count: c.machines.length })}</span>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {c.machines.map((m, i) => (
                        <span key={m.id}>
                          {i > 0 && ", "}
                          <Link className="underline" to={`/machines/${m.id}?tab=security`}>{m.name}</Link>
                        </span>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {isAdmin && <GroupSchedules onChange={() => void load()} />}
        </>
      )}
    </div>
  );
}

// LYNIS-UX-4 — one schedule per group (ADMIN, like group management)
function GroupSchedules({ onChange }: { onChange: () => void }) {
  const { t } = useTranslation("security");
  const [groups, setGroups] = useState<Awaited<ReturnType<typeof api.groupAuditSchedules>>["groups"] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const load = useCallback(() => {
    api.groupAuditSchedules().then((r) => setGroups(r.groups)).catch(() => setGroups([]));
  }, []);
  useEffect(load, [load]);
  if (!groups) return null;
  const done = (msg: string) => {
    toast.success(msg);
    setEditing(null);
    load();
    onChange();
  };
  return (
    <section className="rounded-xl border border-border bg-card p-5 space-y-3" data-testid="group-schedules">
      <div>
        <h2 className="text-sm font-semibold text-foreground">{t("fleet.groups.title")}</h2>
        <p className="text-xs text-muted-foreground">{t("fleet.groups.hint")}</p>
      </div>
      {groups.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("fleet.groups.none")}</p>
      ) : (
        <ul className="space-y-2">
          {groups.map((g) => (
            <li key={g.id} className="text-sm space-y-1" data-testid={`group-schedule-${g.id}`}>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-medium text-foreground">{g.name}</span>
                <span className="text-xs text-muted-foreground">
                  {g.type === "DYNAMIC" ? t("fleet.groups.dynamic") : t("fleet.groups.members", { count: g._count.members })}
                </span>
                <span className="text-muted-foreground">
                  · {g.auditSchedule ? (g.auditSchedule.enabled ? <ScheduleText s={g.auditSchedule} /> : t("schedule.disabled")) : t("fleet.groups.noSchedule")}
                </span>
                {editing !== g.id && (
                  <button className="text-xs underline" onClick={() => setEditing(g.id)} data-testid={`group-schedule-edit-${g.id}`}>
                    {g.auditSchedule ? t("schedule.edit") : t("fleet.groups.add")}
                  </button>
                )}
              </div>
              {editing !== g.id && g.auditSchedule?.enabled && <UtcScheduleNote s={g.auditSchedule} onEdit={() => setEditing(g.id)} testid={`group-schedule-utc-${g.id}`} />}
              {editing === g.id && (
                <ScheduleEditor
                  testid={`gs-${g.id}`}
                  initial={g.auditSchedule}
                  onSave={async (v) => {
                    try {
                      await api.putGroupAuditSchedule(g.id, v);
                      done(t("schedule.saved"));
                    } catch (err) {
                      toast.error(getErrorMessage(err));
                    }
                  }}
                  onRemove={
                    g.auditSchedule
                      ? async () => {
                          try {
                            await api.deleteGroupAuditSchedule(g.id);
                            done(t("schedule.removed"));
                          } catch (err) {
                            toast.error(getErrorMessage(err));
                          }
                        }
                      : undefined
                  }
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function FleetLine({ r }: { r: FleetRow }) {
  const { t } = useTranslation("security");
  const w = warningsOf(r);
  return (
    <tr className="border-b border-border/50 last:border-0" data-testid={`fleet-row-${r.machineId}`}>
      <td className="px-3 py-2">
        <Link className="font-medium text-foreground hover:underline" to={`/machines/${r.machineId}?tab=security`}>{r.name}</Link>
        <span className="block text-xs text-muted-foreground">{r.distro ?? "—"}</span>
      </td>
      <td className="px-3 py-2 font-mono" data-testid="cell-index">{r.hardeningIndex ?? "—"}</td>
      <td className="px-3 py-2 font-mono" data-testid="cell-delta">
        {r.delta === null ? (
          r.deltaStatus === "method_changed" || r.deltaStatus === "fallback" ? (
            <span className="text-muted-foreground" title={t(`fleet.delta.${r.deltaStatus}`)} data-testid={`delta-${r.deltaStatus}`}>
              {r.deltaStatus === "fallback" ? "⚠" : "≠"}
            </span>
          ) : (
            <span className="text-muted-foreground">—</span>
          )
        ) : (
          <span style={{ color: r.delta < 0 ? "var(--nx-danger)" : r.delta > 0 ? "var(--nx-success)" : undefined }}>
            {r.delta > 0 ? `+${r.delta}` : r.delta}
          </span>
        )}
      </td>
      <td className="px-3 py-2" data-testid="cell-open">
        {w === null ? (
          <span className="text-muted-foreground">—</span>
        ) : (
          <>
            <span style={{ color: w > 0 ? "var(--nx-warning)" : undefined }}>{t("fleet.warnings", { count: w })}</span>
            {" · "}
            {t("fleet.suggestions", { count: r.open ? r.open.suggestions : r.raw!.suggestions })}
            {!r.open && <span className="block text-xs text-muted-foreground">{t("fleet.rawCounts")}</span>}
            {r.accepted > 0 && <span className="block text-xs text-muted-foreground">{t("fleet.accepted", { count: r.accepted })}</span>}
          </>
        )}
      </td>
      <td className="px-3 py-2 text-xs">{r.lynisVersion ?? "—"}</td>
      <td className="px-3 py-2 text-xs" data-testid="cell-last">
        {r.lastAuditAt ? (
          <span title={formatDateTime(r.lastAuditAt)} className="inline-flex items-center gap-1" style={{ color: r.stale ? "var(--nx-warning)" : undefined }}>
            {r.stale && <Clock className="w-3.5 h-3.5" />}
            {timeAgo(r.lastAuditAt)}
            {r.stale && <span data-testid="stale"> · {t("fleet.stale")}</span>}
          </span>
        ) : (
          <span className="text-muted-foreground" data-testid="never">{t("fleet.never")}</span>
        )}
      </td>
      <td className="px-3 py-2 text-xs" data-testid="cell-schedule">
        {!r.schedule ? (
          <span className="text-muted-foreground">—</span>
        ) : !r.schedule.enabled ? (
          <span className="text-muted-foreground">{t("schedule.disabled")}</span>
        ) : (
          <>
            <ScheduleText s={r.schedule} />
            {r.schedule.source === "GROUP" && <span className="block text-muted-foreground">{r.schedule.groupName}</span>}
          </>
        )}
      </td>
    </tr>
  );
}
