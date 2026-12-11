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
import { browserTimeZone, editorStart, hhmm, isUtcSchedule, minuteOptions, nextRunFormat, timeZoneOptions, zoneHasDst, type ScheduleTime } from "../services/schedule-time";

/** LYNIS-UX-6b — a schedule = a local time (hour, minute) in an IANA zone; the backend computes its slots. */
export interface ScheduleValue extends ScheduleTime {
  enabled: boolean;
}

type Shown = Pick<ScheduleSummary, "cadence" | "dayOfWeek" | "hour"> & { minute?: number; timeZone?: string };

/** "every Monday at 03:00 (Europe/Paris)" — in the schedule's own zone, always named. */
export function ScheduleText({ s }: { s: Shown }) {
  const { t } = useTranslation("security");
  const time = hhmm(s.hour, s.minute ?? 0);
  return (
    <>
      {s.cadence === "DAILY" ? t("schedule.daily", { time }) : t("schedule.weekly", { day: t(`schedule.days.${s.dayOfWeek ?? 0}`), time })}{" "}
      <span className="text-muted-foreground" data-testid="schedule-zone">({s.timeZone ?? "UTC"})</span>
    </>
  );
}

/** LYNIS-UX-6b — a schedule still in UTC (before 6a) while the browser is elsewhere: say it, offer the switch. */
export function UtcScheduleNote({ s, onEdit, testid }: { s: Shown | null | undefined; onEdit?: () => void; testid: string }) {
  const { t } = useTranslation("security");
  if (!s || !isUtcSchedule({ timeZone: s.timeZone ?? "UTC" })) return null;
  return (
    <span className="block text-xs" style={{ color: "var(--nx-warning)" }} data-testid={testid}>
      {t("schedule.utcLegacy")}
      {onEdit && (
        <>
          {" — "}
          <button type="button" className="underline underline-offset-2" onClick={onEdit} data-testid={`${testid}-edit`}>
            {t("schedule.utcLegacyEdit", { tz: browserTimeZone() })}
          </button>
        </>
      )}
    </span>
  );
}

export function ScheduleEditor({ initial, onSave, onRemove, testid }: { initial: Partial<ScheduleValue> | null; onSave: (v: ScheduleValue) => Promise<void>; onRemove?: () => Promise<void>; testid: string }) {
  const { t } = useTranslation(["security", "common"]);
  const [now] = useState(() => Date.now());
  const browser = browserTimeZone();
  // `initial` may be a stored row (id, scope…): only its timing is read; a UTC one is proposed in the browser's zone
  const [v, setV] = useState<ScheduleTime>(() => editorStart(initial, now, browser));
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const wasUtc = !!initial && initial.hour !== undefined && isUtcSchedule({ timeZone: initial.timeZone ?? "UTC" }, browser);
  const zones = timeZoneOptions(v.timeZone, browser);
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
      {wasUtc && initial && (
        <p className="text-xs" style={{ color: "var(--nx-warning)" }} data-testid={`${testid}-from-utc`}>
          {t("schedule.utcProposed", { time: hhmm(initial.hour!, initial.minute ?? 0), tz: browser })}
        </p>
      )}
      <div className="flex items-center gap-2 flex-wrap text-sm">
        <select className={sel} value={v.cadence} onChange={(e) => setV({ ...v, cadence: e.target.value as ScheduleTime["cadence"], dayOfWeek: e.target.value === "WEEKLY" ? v.dayOfWeek ?? 1 : null })} data-testid={`${testid}-cadence`}>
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
        <span className="inline-flex items-center gap-1">
          <select className={sel} value={v.hour} onChange={(e) => setV({ ...v, hour: Number(e.target.value) })} aria-label={t("schedule.hourLabel")} data-testid={`${testid}-hour`}>
            {Array.from({ length: 24 }, (_, h) => (
              <option key={h} value={h}>{String(h).padStart(2, "0")}</option>
            ))}
          </select>
          :
          <select className={sel} value={v.minute} onChange={(e) => setV({ ...v, minute: Number(e.target.value) })} aria-label={t("schedule.minuteLabel")} data-testid={`${testid}-minute`}>
            {minuteOptions(v.minute).map((m) => (
              <option key={m} value={m}>{String(m).padStart(2, "0")}</option>
            ))}
          </select>
        </span>
        <select className={`${sel} max-w-[14rem]`} value={v.timeZone} onChange={(e) => setV({ ...v, timeZone: e.target.value })} aria-label={t("schedule.zoneLabel")} data-testid={`${testid}-zone`}>
          {zones.map((z) => (
            <option key={z} value={z}>{z}</option>
          ))}
        </select>
        <label className="inline-flex items-center gap-1">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} data-testid={`${testid}-enabled`} />
          {t("schedule.enabled")}
        </label>
        <button
          className="px-2.5 py-1 rounded-md border border-border hover:bg-muted disabled:opacity-50"
          disabled={busy}
          onClick={() => void run(() => onSave({ ...v, dayOfWeek: v.cadence === "WEEKLY" ? v.dayOfWeek : null, enabled }))}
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
        {t("schedule.localZone", { tz: v.timeZone })}
        {zoneHasDst(now, v.timeZone) && <> {t("schedule.dstRules")}</>}
      </p>
    </div>
  );
}

/** LYNIS-UX-5/6b — a run time: day, date, hour and minute, never seconds, in the schedule's zone (named when it is not the browser's). */
export function formatNextRun(iso: string, timeZone: string = browserTimeZone()): string {
  const s = formatDateTime(iso, nextRunFormat(timeZone));
  return timeZone === browserTimeZone() ? s : `${s} (${timeZone})`;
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
                  {t(eff.source === "GROUP" ? "schedule.nextAround" : "schedule.nextAt", { date: formatNextRun(eff.nextRunAt, eff.timeZone) })}
                </span>
              </>
            )}
          </>
        )}
        {eff?.enabled && <UtcScheduleNote s={eff} onEdit={canEdit ? () => setEditing(true) : undefined} testid="audit-schedule-utc" />}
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
