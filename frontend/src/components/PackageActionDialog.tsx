import type { ReactNode } from "react";
import { AlertTriangle, Loader2, ShieldAlert, XCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Dialog } from "./ui";
import { TaskLogContent, TASK_LOG_DIALOG_CLASS, type TaskLogStatus } from "./TaskLogDrawer";
import { formatBytes } from "../lib/format";
import { planBlock, planLists, type CallErrorKind, type PackagePlan, type PlanPackage } from "../services/package-plan";

// PKG-SEARCH-2 — ONE window to install or remove a package: the machine's
// plan (apt-get -s of the very step the task runs, SAFE-APT's verdict, the
// critical-machine refusal) → Cancel / Install (Remove) → the same window
// becomes the live journal → "Close (the installation goes on)" → Done /
// Failed. Nexus installs the machine's candidate: choosing or pinning a
// version is done over SSH. Display only — the machine and the backend decide.

export type PackageWindow =
  | { phase: "plan-loading"; op: "install" | "remove"; name: string }
  | { phase: "plan-error"; op: "install" | "remove"; name: string; kind: CallErrorKind; message: string }
  | { phase: "plan"; op: "install" | "remove"; name: string; plan: PackagePlan }
  | { phase: "journal"; op: "install" | "remove"; name: string };

export interface PackageJob {
  op: "install" | "remove";
  name: string;
  status: TaskLogStatus;
  lines: string[];
  outcome: string | null;
}

interface Props {
  win: PackageWindow | null;
  job: PackageJob | null;
  onClose: () => void;
  onConfirm: () => void;
  onRetryPlan: () => void;
}

function kib(n: number | undefined): string {
  return n && n > 0 ? formatBytes(n * 1024) : "—";
}

function PkgRow({ p, tone }: { p: PlanPackage; tone: "add" | "upgrade" | "remove" }) {
  const { t } = useTranslation("packages");
  const color = tone === "remove" ? "var(--nx-danger)" : "var(--nx-text-strong, inherit)";
  return (
    <li className="flex items-baseline justify-between gap-3 py-1 text-sm border-t first:border-t-0" style={{ borderColor: "var(--nx-border)" }} data-testid={`plan-${tone}`} data-name={p.name}>
      <span className="min-w-0 font-mono break-all" style={{ color }}>
        {p.name}
        {p.critical && (
          <span className="ml-2 rounded px-1.5 py-0.5 text-[0.625rem] font-sans uppercase" style={{ background: "var(--nx-danger-subtle)", color: "var(--nx-danger)" }}>
            {t("plan.critical")}
          </span>
        )}
      </span>
      <span className="shrink-0 font-mono text-xs" style={{ color: "var(--nx-text-weak)" }}>
        {tone === "upgrade" ? `${p.from} → ${p.version}` : p.version}
        {tone !== "remove" && p.origins && p.origins.length > 0 && <span className="ml-2 font-sans">{p.origins[0]}</span>}
      </span>
    </li>
  );
}

function Section({ title, children, count }: { title: string; children: ReactNode; count: number }) {
  if (count === 0) return null;
  return (
    <div>
      <h3 className="text-xs font-semibold uppercase tracking-wide" style={{ color: "var(--nx-text-weak)" }}>
        {title} ({count})
      </h3>
      <ul className="mt-1">
        {children}
      </ul>
    </div>
  );
}

function PlanView({ plan }: { plan: PackagePlan }) {
  const { t } = useTranslation("packages");
  const block = planBlock(plan);
  const { added, upgraded, removed } = planLists(plan);
  const target = plan.target;
  return (
    <div className="space-y-4" data-testid="package-plan" data-block={block ?? ""}>
      {plan.execution === "unit-fallback" && (
        <div className="flex items-start gap-2 rounded-lg px-3 py-2 text-xs" role="note" style={{ background: "var(--nx-warning-subtle)", color: "var(--nx-warning)" }} data-testid="plan-unit-fallback">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{t("plan.unitFallback")}</span>
        </div>
      )}
      {block === "simulationError" && (
        <div className="flex items-start gap-2 rounded-lg px-3 py-2 text-sm bg-destructive/10 border border-destructive/20 text-destructive" role="alert">
          <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{t("plan.simulationError", { error: plan.error || plan.simulation_error || "" })}</span>
        </div>
      )}
      {block === "nothingToDo" && (
        <p className="text-sm" role="status" data-testid="plan-nothing">
          {t(plan.operation === "install" ? "plan.alreadyInstalled" : "plan.notInstalled", { name: plan.package })}
        </p>
      )}
      {block === "criticalMachine" && plan.critical_refusal && (
        <div className="flex items-start gap-2 rounded-lg px-3 py-2 text-sm bg-destructive/10 border border-destructive/20 text-destructive" role="alert" data-testid="plan-critical-machine">
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{t("plan.criticalMachine", { reason: plan.critical_refusal.reason })}</span>
        </div>
      )}
      {block === "refused" && (
        <div className="flex items-start gap-2 rounded-lg px-3 py-2 text-sm bg-destructive/10 border border-destructive/20 text-destructive" role="alert" data-testid="plan-refused">
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            {t("plan.refused", {
              list: plan.refused.map((r) => (r === "essential packages" ? t("plan.essential") : r)).join(", "),
            })}
          </span>
        </div>
      )}

      {plan.ok && target && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt style={{ color: "var(--nx-text-weak)" }}>{t("plan.version")}</dt>
          <dd className="font-mono" data-testid="plan-version">{target.from ? `${target.from} → ${target.version}` : target.version}</dd>
          {plan.operation === "install" && (
            <>
              <dt style={{ color: "var(--nx-text-weak)" }}>{t("plan.origin")}</dt>
              <dd>{target.origins?.join(", ") || "—"}</dd>
              <dt style={{ color: "var(--nx-text-weak)" }}>{t("plan.download")}</dt>
              <dd data-testid="plan-download">{plan.download_bytes > 0 ? formatBytes(plan.download_bytes) : "—"}</dd>
            </>
          )}
          <dt style={{ color: "var(--nx-text-weak)" }}>{t("plan.disk")}</dt>
          <dd data-testid="plan-disk">
            {plan.installed_delta_kib === 0 ? "—" : `${plan.installed_delta_kib > 0 ? "+" : "−"}${kib(Math.abs(plan.installed_delta_kib))}`}
          </dd>
        </dl>
      )}

      {plan.ok && (
        <div className="space-y-3">
          <Section title={t("plan.added")} count={added.length}>
            {added.map((p) => <PkgRow key={p.name} p={p} tone="add" />)}
          </Section>
          <Section title={t("plan.upgraded")} count={upgraded.length}>
            {upgraded.map((p) => <PkgRow key={p.name} p={p} tone="upgrade" />)}
          </Section>
          <Section title={t("plan.removed")} count={removed.length}>
            {removed.map((p) => <PkgRow key={p.name} p={p} tone="remove" />)}
          </Section>
        </div>
      )}
      {plan.operation === "install" && <p className="text-xs" style={{ color: "var(--nx-text-weak)" }}>{t("plan.candidateNote")}</p>}
    </div>
  );
}

export default function PackageActionDialog({ win, job, onClose, onConfirm, onRetryPlan }: Props) {
  const { t } = useTranslation(["packages", "common"]);
  if (!win) return null;
  const title = t(win.op === "install" ? "plan.titleInstall" : "plan.titleRemove", { name: win.name });

  let body: ReactNode;
  let footer: ReactNode;
  if (win.phase === "plan-loading") {
    body = (
      <div className="flex items-center gap-2 text-sm" role="status" data-testid="plan-loading">
        <Loader2 className="w-4 h-4 animate-spin" style={{ color: "var(--nx-primary)" }} />
        {t("plan.loading")}
      </div>
    );
    footer = <Button variant="ghost" size="md" onClick={onClose}>{t("common:actions.cancel")}</Button>;
  } else if (win.phase === "plan-error") {
    body = (
      <div className="flex items-start gap-2 rounded-lg px-3 py-2 text-sm bg-destructive/10 border border-destructive/20 text-destructive" role="alert" data-testid="plan-error" data-kind={win.kind}>
        <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
        <span>{win.message}</span>
      </div>
    );
    footer = (
      <>
        <Button variant="ghost" size="md" onClick={onClose}>{t("common:actions.close")}</Button>
        {(win.kind === "planRunning" || win.kind === "rateLimited" || win.kind === "timeout" || win.kind === "failed") && (
          <Button variant="primary" size="md" onClick={onRetryPlan}>{t("plan.retry")}</Button>
        )}
      </>
    );
  } else if (win.phase === "plan") {
    const blocked = planBlock(win.plan) !== null;
    body = <PlanView plan={win.plan} />;
    footer = (
      <>
        <Button variant="ghost" size="md" onClick={onClose}>{t("common:actions.cancel")}</Button>
        {!blocked && (
          <Button variant={win.op === "remove" ? "danger" : "primary"} size="md" onClick={onConfirm} data-testid="plan-confirm">
            {t(win.op === "install" ? "plan.confirmInstall" : "plan.confirmRemove")}
          </Button>
        )}
      </>
    );
  } else {
    const status: TaskLogStatus = job?.status ?? "working";
    body = (
      <TaskLogContent
        open
        status={status}
        workingLabel={t("plan.starting")}
        outcome={job?.outcome ?? undefined}
        lines={job?.lines ?? []}
        closeHint={false}
        testId="package-log"
      />
    );
    footer = (
      <Button variant={status === "working" ? "ghost" : "primary"} size="md" onClick={onClose} data-testid="package-log-close">
        {status === "working" ? t(win.op === "install" ? "plan.closeRunningInstall" : "plan.closeRunningRemove") : t("common:actions.close")}
      </Button>
    );
  }

  return (
    <Dialog open onClose={onClose} title={title} size="xl" className={TASK_LOG_DIALOG_CLASS} footer={footer}>
      {body}
    </Dialog>
  );
}
