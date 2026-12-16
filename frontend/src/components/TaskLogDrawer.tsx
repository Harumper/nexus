import { useEffect, useRef, type ReactNode } from "react";
import { CheckCircle2, XCircle, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Dialog, Button } from "./ui";
import { taskStep } from "../services/task-step";
import { terminalLine } from "../services/journal-line";

export type TaskLogStatus = "working" | "success" | "failed";

interface Props {
  open: boolean;
  /** Always allowed: closing never stops the task (it runs on the machine). */
  onClose: () => void;
  title: ReactNode;
  status: TaskLogStatus;
  /** Shown while no step is known yet (before the first step marker, or an agent without markers). */
  workingLabel: ReactNode;
  /** 0–100; null/undefined = no progress bar. */
  percent?: number | null;
  /** Seconds since the task started; null/undefined = not shown. */
  elapsedSeconds?: number | null;
  /** The outcome, once the task ended (success or failure text). */
  outcome?: ReactNode;
  lines: string[];
  /** Line numbers in the gutter (the update journal). */
  numbered?: boolean;
  /** false = cannot be closed while the task runs (the screen needs its result). */
  closable?: boolean;
  testId?: string;
}

// UPD-2a — the live journal of a long task (system update, Lynis audit): ONE
// window for every screen — a centred modal (task journals, unlike detail
// views, are a focused moment), sized in relative units. It opens as soon as
// the task starts, can be closed at any time (the task goes on on the machine)
// and reopened from the screen, which keeps the lines received meanwhile.
// Its heading = the step the task is at (services/task-step.ts: the agent's
// `[nexus-task] run:` markers), never the last raw line.
export default function TaskLogDrawer({
  open,
  onClose,
  title,
  status,
  workingLabel,
  percent,
  elapsedSeconds,
  outcome,
  lines,
  numbered = false,
  closable = true,
  testId = "task-log",
}: Props) {
  const canClose = closable || status !== "working";
  const { t } = useTranslation("common");
  return (
    <Dialog
      open={open}
      onClose={canClose ? onClose : () => {}}
      title={title}
      size="xl"
      className={TASK_LOG_DIALOG_CLASS}
      footer={
        canClose ? (
          <Button variant={status === "working" ? "ghost" : "primary"} size="md" onClick={onClose}>
            {status === "working" ? t("taskLog.closeRunning") : t("actions.close")}
          </Button>
        ) : undefined
      }
    >
      <TaskLogContent
        open={open}
        status={status}
        workingLabel={workingLabel}
        percent={percent}
        elapsedSeconds={elapsedSeconds}
        outcome={outcome}
        lines={lines}
        numbered={numbered}
        closeHint={canClose}
        testId={testId}
      />
    </Dialog>
  );
}

/** The journal window's size (relative units): shared with the screens that turn into a journal (PKG-SEARCH). */
export const TASK_LOG_DIALOG_CLASS = "w-[calc(100vw-2rem)] max-h-[calc(100dvh-2rem)]";

interface ContentProps {
  open: boolean;
  status: TaskLogStatus;
  workingLabel: ReactNode;
  percent?: number | null;
  elapsedSeconds?: number | null;
  outcome?: ReactNode;
  lines: string[];
  numbered?: boolean;
  /** Show "you can close this window" while it runs. */
  closeHint: boolean;
  testId?: string;
}

/**
 * The journal itself (step heading, progress, outcome, lines) — the body of
 * TaskLogDrawer, also used by a window that becomes a journal once its task
 * starts (the package plan → install window, PKG-SEARCH-2): ONE journal view.
 */
export function TaskLogContent({ open, status, workingLabel, percent, elapsedSeconds, outcome, lines, numbered = false, closeHint, testId = "task-log" }: ContentProps) {
  const { t } = useTranslation("common");
  const endRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (open) endRef.current?.scrollIntoView({ block: "end" });
  }, [open, lines]);
  const step = taskStep(lines, status);
  const heading = step ? t(`taskLog.steps.${step}`) : workingLabel;

  return (
    <div className="flex flex-col gap-4" data-testid={testId} data-status={status}>
      <div className="space-y-2">
        <div className="flex items-center gap-2 text-sm font-medium text-foreground">
          {status === "working" && <Loader2 className="w-4 h-4 animate-spin shrink-0" style={{ color: "var(--nx-primary)" }} />}
          {status === "success" && <CheckCircle2 className="w-4 h-4 shrink-0" style={{ color: "var(--nx-success)" }} />}
          {status === "failed" && <XCircle className="w-4 h-4 shrink-0 text-destructive" />}
          <span className="min-w-0" data-testid={`${testId}-step`} data-step={step ?? ""}>
            {heading}
          </span>
          {status === "working" && typeof elapsedSeconds === "number" && (
            <span className="ml-auto text-xs font-normal tabular-nums text-muted-foreground">{elapsedSeconds}s</span>
          )}
        </div>
        {status === "working" && typeof percent === "number" && (
          <div className="w-full h-2 rounded-full bg-muted overflow-hidden">
            <div
              className="h-full rounded-full transition-all duration-300"
              style={{ width: `${Math.max(0, Math.min(100, percent))}%`, background: "var(--nx-primary)" }}
            />
          </div>
        )}
        {status === "working" && closeHint && (
          <p className="text-xs text-muted-foreground" data-testid={`${testId}-close-hint`}>
            {t("taskLog.closeHint")}
          </p>
        )}
      </div>

      {status === "success" && outcome && (
        <div className="flex items-center gap-3 rounded-lg px-4 py-3 text-sm bg-emerald-500/10 border border-emerald-500/20" role="status">
          <CheckCircle2 className="w-5 h-5 shrink-0" style={{ color: "var(--nx-success)" }} />
          <span className="text-foreground">{outcome}</span>
        </div>
      )}
      {status === "failed" && outcome && (
        <div className="flex items-start gap-2 rounded-lg px-4 py-3 text-sm bg-destructive/10 border border-destructive/20 text-destructive" role="alert">
          <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{outcome}</span>
        </div>
      )}

      <p className="text-xs text-muted-foreground">{t("taskLog.lines", { count: lines.length })}</p>
      <pre
        className="font-mono text-[0.6875rem] leading-relaxed whitespace-pre-wrap break-words rounded-lg bg-black/90 text-emerald-300 p-3 max-h-[clamp(10rem,50dvh,36rem)] overflow-y-auto"
        data-testid={`${testId}-lines`}
      >
        {lines.map((line, i) =>
          numbered ? (
            <div key={i} className="flex gap-3">
              <span className="select-none text-emerald-700 tabular-nums">{String(i + 1).padStart(3, "0")}</span>
              <span className="text-emerald-200 min-w-0">{terminalLine(line)}</span>
            </div>
          ) : (
            <div key={i}>{terminalLine(line)}</div>
          ),
        )}
        <div ref={endRef} />
      </pre>
    </div>
  );
}
