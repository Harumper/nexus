// LYNIS-UX-4 — scheduled Lynis audit of a machine (its own schedule, or its
// group's), and the schedule editor shared with the fleet page (groups).
// LYNIS-UX-5 — shown in the Security tab's header (button + status line).
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { CalendarClock, Info } from "lucide-react";
import { Dialog, Tooltip } from "./ui";
import { toast } from "sonner";
import { api } from "../services/api";
import { getErrorMessage } from "../services/errors";
import { formatDateTime } from "../lib/format";
import type { ScheduleSummary } from "../services/security-fleet";
import { browserTimeZone, hhmm, slotToSave, localTimeOptions, toLocal, zoneHasDst, type LocalSlot, type UtcSlot } from "../services/schedule-time";

export interface ScheduleValue {
  cadence: "DAILY" | "WEEKLY";
  dayOfWeek: number | null;
  hour: number;
  enabled: boolean;
}

/** The UTC equivalent, small: "02:00 UTC" / "Sunday 23:00 UTC" when the UTC day differs. */
function UtcEquiv({ s, local }: { s: UtcSlot; local: LocalSlot }) {
  const { t } = useTranslation("security");
  const time = hhmm(s.hour * 60);
  const text = s.cadence === "WEEKLY" && s.dayOfWeek !== local.day ? t("schedule.utcDay", { day: t(`schedule.days.${s.dayOfWeek ?? 0}`), time }) : t("schedule.utc", { time });
  return <span className="text-xs text-muted-foreground" data-testid="schedule-utc">({text})</span>;
}

/** "every day at 04:00 (02:00 UTC)" — local time of the browser at the next occurrence. */
export function ScheduleText({ s }: { s: Pick<ScheduleSummary, "cadence" | "dayOfWeek" | "hour"> }) {
  const { t } = useTranslation("security");
  const l = toLocal(s, Date.now());
  const time = hhmm(l.minutes);
  return (
    <>
      {l.cadence === "DAILY" ? t("schedule.daily", { time }) : t("schedule.weekly", { day: t(`schedule.days.${l.day ?? 0}`), time })} <UtcEquiv s={s} local={l} />
    </>
  );
}

export function ScheduleEditor({ initial, onSave, onRemove, testid }: { initial: ScheduleValue | null; onSave: (v: ScheduleValue) => Promise<void>; onRemove?: () => Promise<void>; testid: string }) {
  const { t } = useTranslation(["security", "common"]);
  const [now] = useState(() => Date.now());
  const tz = browserTimeZone();
  // edited in local time; `initial` may be a stored row (id, scope…): only its UTC slot is read
  const [l, setL] = useState<LocalSlot>(() => (initial ? toLocal(initial, now, tz) : { cadence: "WEEKLY", day: 1, minutes: 3 * 60 }));
  const [enabled, setEnabled] = useState(initial ? initial.enabled : true);
  const utc = slotToSave(l, now, tz, initial);
  const times = localTimeOptions(now, tz, l.minutes);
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
    <div className="space-y-1" data-testid={testid}>
      <div className="flex items-center gap-2 flex-wrap text-sm">
        <select className={sel} value={l.cadence} onChange={(e) => setL({ ...l, cadence: e.target.value as LocalSlot["cadence"], day: e.target.value === "WEEKLY" ? l.day ?? 1 : null })} data-testid={`${testid}-cadence`}>
          <option value="DAILY">{t("schedule.cadence.DAILY")}</option>
          <option value="WEEKLY">{t("schedule.cadence.WEEKLY")}</option>
        </select>
        {l.cadence === "WEEKLY" && (
          <select className={sel} value={l.day ?? 1} onChange={(e) => setL({ ...l, day: Number(e.target.value) })} data-testid={`${testid}-day`}>
            {[1, 2, 3, 4, 5, 6, 0].map((d) => (
              <option key={d} value={d}>{t(`schedule.days.${d}`)}</option>
            ))}
          </select>
        )}
        <select className={sel} value={l.minutes} onChange={(e) => setL({ ...l, minutes: Number(e.target.value) })} data-testid={`${testid}-hour`}>
          {times.map((m) => (
            <option key={m} value={m}>{hhmm(m)}</option>
          ))}
        </select>
        {utc && <UtcEquiv s={utc} local={l} />}
        <label className="inline-flex items-center gap-1">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} data-testid={`${testid}-enabled`} />
          {t("schedule.enabled")}
        </label>
        <button
          className="px-2.5 py-1 rounded-md border border-border hover:bg-muted disabled:opacity-50"
          disabled={busy || !utc}
          onClick={() => utc && void run(() => onSave({ cadence: utc.cadence, dayOfWeek: utc.dayOfWeek, hour: utc.hour, enabled }))}
          data-testid={`${testid}-save`}
        >
          {t("schedule.save")}
        </button>
        {onRemove && (
          <button className="px-2.5 py-1 rounded-md text-muted-foreground underline disabled:opacity-50" disabled={busy} onClick={() => void run(onRemove)} data-testid={`${testid}-remove`}>
            {t("schedule.remove")}
          </button>
        )}
      </div>
      <p className="text-xs text-muted-foreground" data-testid={`${testid}-tz`}>
        {t("schedule.localZone", { tz })}
        {zoneHasDst(now, tz) && <> {t("schedule.dstShift")}</>}
      </p>
    </div>
  );
}

/** LYNIS-UX-5 — a run time: day, date, hour and minute, never seconds. */
export const NEXT_RUN_FORMAT: Intl.DateTimeFormatOptions = { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" };
export function formatNextRun(iso: string): string {
  return formatDateTime(iso, NEXT_RUN_FORMAT);
}

/**
 * LYNIS-UX-5 — the machine's scheduled audit, in the Security tab's header:
 * `button` ("Schedule…", next to "Run an audit") and `line` (the schedule, its
 * next run, "Edit", the rules in a tooltip); the editor opens in a dialog.
 * A machine's own schedule runs at the exact time; a group's machines are
 * spread within the hour ("around").
 */
export default function AuditScheduleControl({
  machineId,
  canEdit,
  children,
}: {
  machineId: string;
  canEdit: boolean;
  children: (parts: { button: ReactNode; line: ReactNode }) => ReactNode;
}) {
  const { t } = useTranslation(["security", "common"]);
  const [data, setData] = useState<{ own: (ScheduleValue & { id: string }) | null; effective: ScheduleSummary | null } | null>(null);
  const [editing, setEditing] = useState(false);
  const load = useCallback(() => {
    api
      .getAuditSchedule(machineId)
      .then(setData)
      .catch(() => setData(null));
  }, [machineId]);
  useEffect(load, [load]);
  const eff = data?.effective ?? null;

  const button = canEdit ? (
    <button
      type="button"
      onClick={() => setEditing(true)}
      disabled={!data}
      className="inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors disabled:opacity-50 border border-border hover:bg-muted"
      data-testid="audit-schedule-button"
    >
      <CalendarClock className="w-4 h-4" /> {t("schedule.button")}
    </button>
  ) : null;

  const line = data ? (
    <p className="text-xs text-muted-foreground" data-testid="audit-schedule">
      <CalendarClock className="inline-block w-3.5 h-3.5 mr-1 align-[-0.15em]" />
      <span data-testid="audit-schedule-text">
        {!eff ? (
          t("schedule.none")
        ) : !eff.enabled ? (
          t("schedule.disabled")
        ) : (
          <>
            <ScheduleText s={eff} />
            {eff.source === "GROUP" && <> · {t("schedule.fromGroup", { group: eff.groupName ?? "?" })}</>}
            {eff.nextRunAt && (
              <>
                {" · "}
                <span data-testid="audit-schedule-next">
                  {t(eff.source === "GROUP" ? "schedule.nextAround" : "schedule.nextAt", { date: formatNextRun(eff.nextRunAt) })}
                </span>
              </>
            )}
          </>
        )}
      </span>
      <span className="whitespace-nowrap">
        {canEdit && (
          <>
            {" · "}
            <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => setEditing(true)} data-testid="audit-schedule-edit">
              {t("schedule.edit")}
            </button>
          </>
        )}{" "}
        <Tooltip content={<span className="block max-w-[22rem] whitespace-normal" data-testid="audit-schedule-rules">{t("schedule.hint")}</span>}>
          <button type="button" aria-label={t("schedule.rulesLabel")} className="inline-block align-[-0.15em] text-muted-foreground hover:text-foreground" data-testid="audit-schedule-rules-trigger">
            <Info className="w-3.5 h-3.5" />
          </button>
        </Tooltip>
      </span>
    </p>
  ) : null;

  return (
    <>
      {children({ button, line })}
      {canEdit && data && (
        <Dialog open={editing} onClose={() => setEditing(false)} title={t("schedule.dialogTitle")} size="lg">
          <div className="space-y-3 text-sm">
            <p className="text-muted-foreground" data-testid="audit-schedule-current">
              {!eff ? t("schedule.none") : !eff.enabled ? t("schedule.disabled") : <ScheduleText s={eff} />}
              {eff?.source === "GROUP" && <> · {t("schedule.fromGroup", { group: eff.groupName ?? "?" })}</>}
            </p>
            <p className="text-xs text-muted-foreground">{data.own ? t("schedule.editOwn") : t("schedule.setOwn")}</p>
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
            <p className="text-xs text-muted-foreground">{t("schedule.hint")}</p>
          </div>
        </Dialog>
      )}
    </>
  );
}
