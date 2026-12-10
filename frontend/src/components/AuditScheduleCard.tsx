// LYNIS-UX-4 — scheduled Lynis audit of a machine (its own schedule, or its
// group's), and the schedule editor shared with the fleet page (groups).
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { CalendarClock } from "lucide-react";
import { toast } from "sonner";
import { api } from "../services/api";
import { getErrorMessage } from "../services/errors";
import { formatDateTime } from "../lib/format";
import { scheduleLabelParts, type ScheduleSummary } from "../services/security-fleet";

export interface ScheduleValue {
  cadence: "DAILY" | "WEEKLY";
  dayOfWeek: number | null;
  hour: number;
  enabled: boolean;
}

/** "Every day at 03:00 UTC" / "Every Monday at 03:00 UTC". */
export function ScheduleText({ s }: { s: Pick<ScheduleSummary, "cadence" | "dayOfWeek" | "hour"> }) {
  const { t } = useTranslation("security");
  const p = scheduleLabelParts(s);
  return <>{p.key === "daily" ? t("schedule.daily", { time: p.time }) : t("schedule.weekly", { day: t(`schedule.days.${p.day ?? 0}`), time: p.time })}</>;
}

export function ScheduleEditor({ initial, onSave, onRemove, testid }: { initial: ScheduleValue | null; onSave: (v: ScheduleValue) => Promise<void>; onRemove?: () => Promise<void>; testid: string }) {
  const { t } = useTranslation(["security", "common"]);
  // only the four fields: `initial` may be a stored row (id, scope…)
  const [v, setV] = useState<ScheduleValue>(
    initial ? { cadence: initial.cadence, dayOfWeek: initial.dayOfWeek, hour: initial.hour, enabled: initial.enabled } : { cadence: "WEEKLY", dayOfWeek: 1, hour: 3, enabled: true }
  );
  const [busy, setBusy] = useState(false);
  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    try {
      await f();
    } finally {
      setBusy(false);
    }
  };
  const sel = "rounded-md border border-input bg-background px-2 py-1 text-sm";
  return (
    <div className="flex items-center gap-2 flex-wrap text-sm" data-testid={testid}>
      <select className={sel} value={v.cadence} onChange={(e) => setV({ ...v, cadence: e.target.value as ScheduleValue["cadence"], dayOfWeek: e.target.value === "WEEKLY" ? v.dayOfWeek ?? 1 : null })} data-testid={`${testid}-cadence`}>
        <option value="DAILY">{t("schedule.cadence.DAILY")}</option>
        <option value="WEEKLY">{t("schedule.cadence.WEEKLY")}</option>
      </select>
      {v.cadence === "WEEKLY" && (
        <select className={sel} value={v.dayOfWeek ?? 1} onChange={(e) => setV({ ...v, dayOfWeek: Number(e.target.value) })} data-testid={`${testid}-day`}>
          {[1, 2, 3, 4, 5, 6, 0].map((d) => (
            <option key={d} value={d}>{t(`schedule.days.${d}`)}</option>
          ))}
        </select>
      )}
      <select className={sel} value={v.hour} onChange={(e) => setV({ ...v, hour: Number(e.target.value) })} data-testid={`${testid}-hour`}>
        {Array.from({ length: 24 }, (_, h) => (
          <option key={h} value={h}>{`${String(h).padStart(2, "0")}:00 UTC`}</option>
        ))}
      </select>
      <label className="inline-flex items-center gap-1">
        <input type="checkbox" checked={v.enabled} onChange={(e) => setV({ ...v, enabled: e.target.checked })} data-testid={`${testid}-enabled`} />
        {t("schedule.enabled")}
      </label>
      <button className="px-2.5 py-1 rounded-md border border-border hover:bg-muted disabled:opacity-50" disabled={busy} onClick={() => void run(() => onSave(v))} data-testid={`${testid}-save`}>
        {t("schedule.save")}
      </button>
      {onRemove && (
        <button className="px-2.5 py-1 rounded-md text-muted-foreground underline disabled:opacity-50" disabled={busy} onClick={() => void run(onRemove)} data-testid={`${testid}-remove`}>
          {t("schedule.remove")}
        </button>
      )}
    </div>
  );
}

export default function AuditScheduleCard({ machineId, canEdit }: { machineId: string; canEdit: boolean }) {
  const { t } = useTranslation("security");
  const [data, setData] = useState<{ own: (ScheduleValue & { id: string }) | null; effective: ScheduleSummary | null } | null>(null);
  const [editing, setEditing] = useState(false);
  const load = useCallback(() => {
    api
      .getAuditSchedule(machineId)
      .then(setData)
      .catch(() => setData(null));
  }, [machineId]);
  useEffect(load, [load]);
  if (!data) return null;
  const eff = data.effective;
  return (
    <div className="rounded-xl border border-border bg-card p-4 text-sm space-y-2" data-testid="audit-schedule">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <CalendarClock className="w-4 h-4" style={{ color: "var(--nx-primary)" }} />
          <span className="font-medium text-foreground">{t("schedule.title")}</span>
          <span className="text-muted-foreground" data-testid="audit-schedule-text">
            {!eff ? (
              t("schedule.none")
            ) : !eff.enabled ? (
              t("schedule.disabled")
            ) : (
              <>
                <ScheduleText s={eff} />
                {eff.source === "GROUP" && <> · {t("schedule.fromGroup", { group: eff.groupName ?? "?" })}</>}
                {eff.nextRunAt && <> · {t("schedule.next", { date: formatDateTime(eff.nextRunAt) })}</>}
              </>
            )}
          </span>
        </div>
        {canEdit && !editing && (
          <button className="text-xs underline" onClick={() => setEditing(true)} data-testid="audit-schedule-edit">
            {data.own ? t("schedule.edit") : t("schedule.setOwn")}
          </button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t("schedule.hint")}</p>
      {canEdit && editing && (
        <ScheduleEditor
          testid="machine-schedule"
          initial={data.own}
          onSave={async (v) => {
            try {
              await api.putAuditSchedule(machineId, v);
              toast.success(t("schedule.saved"));
              setEditing(false);
              load();
            } catch (err) {
              toast.error(getErrorMessage(err));
            }
          }}
          onRemove={
            data.own
              ? async () => {
                  try {
                    await api.deleteAuditSchedule(machineId);
                    toast.success(t("schedule.removed"));
                    setEditing(false);
                    load();
                  } catch (err) {
                    toast.error(getErrorMessage(err));
                  }
                }
              : undefined
          }
        />
      )}
    </div>
  );
}
