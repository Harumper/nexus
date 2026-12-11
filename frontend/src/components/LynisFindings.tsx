// LYNIS-UX-1 — the findings of the last Lynis audit, one card per test, its
// settings inside, sorted by simple stated rules (services/lynis-remediation.ts):
// fixable in one click by Nexus, high impact, the rest.
import { useMemo, useState } from "react";
import type { ComparisonStatusView } from "../types";
import { formatDateTime } from "../lib/format";
import { Dialog, Textarea, Button } from "./ui";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Lightbulb, ChevronDown, ChevronRight, Check, Minus, CircleSlash, HelpCircle, ExternalLink, Wrench, Zap, RotateCcw, Download, Package } from "lucide-react";
import {
  coverageOf,
  cisofyUrl,
  groupFindings,
  isOneClick,
  KNOWN_CATEGORIES,
  EXPLAINED_TESTS,
  REMEDY_APPLIED,
  type Coverage,
  type FindingGroup,
  type FindingsAudit,
  type LynisFindingView,
  type PostureFlags,
  type RemedyId,
  type AcceptanceView,
  type FindingsDiffView,
  isNewFinding,
  splitAccepted,
  isAutomatic,
  NOT_APPLICABLE_PROPOSALS,
} from "../services/lynis-remediation";

interface AcceptTarget {
  testId: string;
  /** null = the whole test */
  key: string | null;
  label: string;
  /** LYNIS-AGENT — a proposed "not applicable" (reason prefilled). */
  proposal?: string;
}

interface Props {
  audit: FindingsAudit;
  flags: PostureFlags;
  /** Scrolls to the Nexus remediation (its own preview + confirmation). */
  onRemediate: (id: RemedyId) => void;
  onOpenUpdates?: () => void;
  onReboot?: () => void;
  /** LYNIS-UX-2 — comparison with the previous audit (null: fewer than two audits with findings). */
  diff?: FindingsDiffView | null;
  /** LYNIS-AGENT — why diff is null (fallback audit, new audit method, no reference) */
  comparison?: ComparisonStatusView;
  acceptances?: AcceptanceView[];
  /** OPERATOR / ADMIN: may accept a finding or revoke an acceptance. */
  canAccept?: boolean;
  onAccept?: (input: { testId: string; key: string | null; status: AcceptanceView["status"]; reason: string }) => Promise<void>;
  onRevoke?: (id: string) => Promise<void>;
}

const SECTIONS = [1, 2, 3] as const;

export default function LynisFindings(props: Props) {
  const { audit, flags, diff = null, comparison, acceptances = [], canAccept = false, onAccept, onRevoke } = props;
  const { t } = useTranslation("security");
  // LYNIS-UX-2: accepted findings are out of the priorities, listed apart (hidden by default)
  const split = useMemo(() => splitAccepted(audit.findings, acceptances), [audit.findings, acceptances]);
  const groups = useMemo(() => groupFindings(split.open, flags), [split.open, flags]);
  // one entry per decision (a whole-test acceptance covers several settings: one revoke)
  const acceptedByDecision = useMemo(() => {
    const m = new Map<string, { acceptance: AcceptanceView; findings: LynisFindingView[] }>();
    for (const { finding, acceptance } of split.accepted) {
      const e = m.get(acceptance.id) ?? { acceptance, findings: [] };
      e.findings.push(finding);
      m.set(acceptance.id, e);
    }
    return [...m.values()];
  }, [split.accepted]);
  // the rest is folded by default: focus on what Nexus fixes and what matters
  const [openSections, setOpenSections] = useState<Record<number, boolean>>({ 1: true, 2: true, 3: false });
  const [showAccepted, setShowAccepted] = useState(false);
  const [showResolved, setShowResolved] = useState(false);
  const [ask, setAsk] = useState<AcceptTarget | null>(null);
  const onAsk = canAccept && onAccept ? setAsk : undefined;
  const newCount = diff ? split.open.filter((f) => isNewFinding(f, diff)).length : 0;

  return (
    <div className="rounded-xl border border-border bg-card p-5 space-y-4" data-testid="lynis-findings">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h3 className="text-sm font-semibold text-foreground">{t("lynisFindings.title", { count: split.open.length })}</h3>
        {audit.source === "legacy" && <span className="text-xs text-muted-foreground">{t("lynisFindings.legacyNote")}</span>}
      </div>
      {audit.execution === "UNIT_FALLBACK" && (
        <div className="text-xs flex items-center gap-1" style={{ color: "var(--nx-warning)" }} data-testid="lynis-fallback">
          <AlertTriangle className="w-3.5 h-3.5" /> {t("auditFallback.banner")}
        </div>
      )}
      {diff ? (
        <div className="text-xs text-muted-foreground" data-testid="lynis-diff">
          {t("lynisFindings.diff.summary", { date: formatDateTime(diff.previousAt), added: newCount, resolved: diff.resolved.length })}
          {diff.partial && <> · {t("lynisFindings.diff.partial")}</>}
          {diff.resolved.length > 0 && (
            <>
              {" · "}
              <button className="underline" onClick={() => setShowResolved((v) => !v)} aria-expanded={showResolved}>
                {showResolved ? t("lynisFindings.diff.hideResolved") : t("lynisFindings.diff.showResolved")}
              </button>
            </>
          )}
          {showResolved && (
            <ul className="mt-1 space-y-0.5" data-testid="lynis-resolved">
              {diff.resolved.map((r) => (
                <li key={r.key} className="flex gap-2">
                  <Check className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--nx-success)" }} />
                  <span className="font-mono">{r.testId}</span> <span>{r.detail ?? r.text}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <div className="text-xs text-muted-foreground" data-testid="lynis-diff-none">
          {comparison === "method_changed"
            ? t("lynisFindings.diff.methodChanged")
            : comparison === "fallback"
              ? t("lynisFindings.diff.fallback")
              : t("lynisFindings.diff.none")}
        </div>
      )}
      {groups.length === 0 && <div className="text-sm text-muted-foreground" data-testid="lynis-findings-empty">{t("lynisFindings.none")}</div>}
      {SECTIONS.map((p) => {
        const list = groups.filter((g) => g.priority === p);
        if (list.length === 0) return null;
        const open = openSections[p];
        return (
          <section key={p} data-testid={`lynis-section-${p}`}>
            <button
              className="w-full flex items-center gap-2 text-left text-sm font-medium text-foreground"
              aria-expanded={open}
              onClick={() => setOpenSections((s) => ({ ...s, [p]: !s[p] }))}
            >
              {open ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
              {t(`lynisFindings.section.${p}`)} <span className="text-muted-foreground">({list.length})</span>
              <span className="text-xs font-normal text-muted-foreground">— {t(`lynisFindings.sectionRule.${p}`)}</span>
            </button>
            {open && (
              <ul className="mt-2 space-y-2">
                {list.map((g) => (
                  <GroupCard key={g.testId} g={g} {...props} diff={diff} onAsk={onAsk} />
                ))}
              </ul>
            )}
          </section>
        );
      })}
      {split.accepted.length > 0 && (
        <section data-testid="lynis-accepted">
          <button className="w-full flex items-center gap-2 text-left text-sm font-medium text-foreground" aria-expanded={showAccepted} onClick={() => setShowAccepted((v) => !v)}>
            {showAccepted ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
            {t("lynisFindings.accept.section")} <span className="text-muted-foreground">({split.accepted.length})</span>
            <span className="text-xs font-normal text-muted-foreground">— {t("lynisFindings.accept.sectionRule")}</span>
          </button>
          {showAccepted && (
            <ul className="mt-2 space-y-2">
              {acceptedByDecision.map(({ acceptance: a, findings: fs }) => (
                <li key={a.id} className="rounded-lg border border-border px-3 py-2 text-sm flex items-start justify-between gap-3" data-testid={`accepted-${a.id}`}>
                  <div className="min-w-0">
                    <span className="font-mono text-xs">{a.testId}</span>
                    {a.key === null && <span className="text-xs text-muted-foreground"> · {t("lynisFindings.accept.wholeTest")}</span>}
                    <ul className="text-foreground">
                      {fs.map((f) => (
                        <li key={f.key}>{f.field ?? f.detail ?? f.text}</li>
                      ))}
                    </ul>
                    <span className="block text-xs text-muted-foreground" data-testid={`accepted-by-${a.id}`}>
                      {t(`lynisFindings.accept.status.${a.status}`)} ·{" "}
                      {isAutomatic(a)
                        ? t("lynisFindings.accept.byNexus", { date: formatDateTime(a.createdAt) })
                        : t("lynisFindings.accept.by", { user: a.username ?? "?", date: formatDateTime(a.createdAt) })}
                    </span>
                    <span className="block text-xs text-foreground">
                      « {isAutomatic(a) && a.key && NOT_APPLICABLE_PROPOSALS[a.key] ? t(`lynisFindings.auto.${NOT_APPLICABLE_PROPOSALS[a.key]}`) : a.reason} »
                    </span>
                  </div>
                  {canAccept && onRevoke && (
                    <button className="shrink-0 text-xs underline" onClick={() => void onRevoke(a.id)} data-testid={`revoke-${a.id}`}>
                      {t("lynisFindings.accept.revoke")}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {ask && onAccept && <AcceptDialog target={ask} onClose={() => setAsk(null)} onAccept={onAccept} />}
    </div>
  );
}

function AcceptDialog({ target, onClose, onAccept }: { target: AcceptTarget; onClose: () => void; onAccept: NonNullable<Props["onAccept"]> }) {
  const { t } = useTranslation("security");
  const [status, setStatus] = useState<AcceptanceView["status"]>("NOT_APPLICABLE");
  // LYNIS-AGENT — a proposed "not applicable": the reason is prefilled, the operator confirms or edits it
  const [reason, setReason] = useState(target.proposal ? t(`lynisFindings.proposal.${target.proposal}`) : "");
  const [saving, setSaving] = useState(false);
  const ok = reason.trim().length >= 3 && reason.trim().length <= 500;
  const submit = async () => {
    setSaving(true);
    try {
      await onAccept({ testId: target.testId, key: target.key, status, reason: reason.trim() });
      onClose();
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={t("lynisFindings.accept.title", { what: target.label })}
      description={t("lynisFindings.accept.desc")}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>{t("common:actions.cancel")}</Button>
          <Button variant="primary" onClick={() => void submit()} disabled={!ok || saving} data-testid="accept-submit">{t("lynisFindings.accept.submit")}</Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        {(["NOT_APPLICABLE", "ACCEPTED"] as const).map((s) => (
          <label key={s} className="flex items-start gap-2">
            <input type="radio" name="accept-status" checked={status === s} onChange={() => setStatus(s)} data-testid={`accept-status-${s}`} />
            <span>
              {t(`lynisFindings.accept.status.${s}`)}
              <span className="block text-xs text-muted-foreground">{t(`lynisFindings.accept.statusHint.${s}`)}</span>
            </span>
          </label>
        ))}
        <Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t("lynisFindings.accept.reasonPlaceholder")} rows={3} data-testid="accept-reason" />
      </div>
    </Dialog>
  );
}

function GroupCard({ g, audit, flags, onRemediate, onOpenUpdates, onReboot, diff, onAsk }: { g: FindingGroup; onAsk?: (t: AcceptTarget) => void } & Props) {
  const { t } = useTranslation("security");
  const [open, setOpen] = useState(false);
  const url = cisofyUrl(g.testId);
  const category = (KNOWN_CATEGORIES as readonly string[]).includes(g.category) ? t(`lynisFindings.categories.${g.category}`) : g.category;
  const explained = (EXPLAINED_TESTS as readonly string[]).includes(g.testId);
  const detailed = g.findings.filter((f) => f.detail || f.field || f.solution);
  // one solution for every setting (KRNL-6000): said once, above the list
  const shared = g.findings.length > 1 && g.findings.every((f) => f.solution && f.solution === g.findings[0].solution) ? g.findings[0].solution : null;
  const Icon = g.kind === "warning" ? AlertTriangle : Lightbulb;
  return (
    <li className="rounded-lg border border-border" data-testid={`lynis-group-${g.testId}`}>
      <div className="flex items-start gap-3 px-3 py-2">
        <button onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={t("lynisFindings.toggle", { id: g.testId })} className="mt-0.5 text-muted-foreground">
          {open ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        </button>
        <Icon className="w-4 h-4 mt-0.5 shrink-0" style={{ color: g.kind === "warning" ? "var(--nx-danger)" : "var(--nx-warning)" }} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap text-sm">
            {url ? (
              <a href={url} target="_blank" rel="noopener noreferrer" className="font-mono text-xs px-1.5 py-0.5 rounded hover:underline inline-flex items-center gap-1" style={{ background: "var(--nx-bg-elevated)", color: "var(--nx-info)" }} title={t("findings.docTitle", { id: g.testId })}>
                {g.testId} <ExternalLink className="w-3 h-3" />
              </a>
            ) : (
              <span className="font-mono text-xs px-1.5 py-0.5 rounded" style={{ background: "var(--nx-bg-elevated)" }}>{g.testId}</span>
            )}
            <span className="text-xs text-muted-foreground">{category}</span>
            <span className="text-foreground">{g.text}</span>
            {g.findings.length > 1 && <span className="text-xs text-muted-foreground">{t("lynisFindings.settings", { count: g.findings.length })}</span>}
            {g.findings.some((f) => isNewFinding(f, diff ?? null)) && (
              <span className="text-xs rounded px-1.5 py-0.5" style={{ background: "var(--nx-info-subtle)", color: "var(--nx-info)" }} data-testid={`new-${g.testId}`}>
                {t("lynisFindings.diff.new")}
              </span>
            )}
          </div>
          {g.reasons.length > 0 && (
            <div className="flex gap-1.5 flex-wrap mt-1">
              {g.reasons.map((r) => (
                <span key={r} className="text-xs rounded px-1.5 py-0.5" style={{ background: "var(--nx-bg-elevated)", color: r === "oneClick" ? "var(--nx-success)" : "var(--nx-danger)" }} data-testid={`reason-${r}`}>
                  {t(`lynisFindings.reason.${r}`)}
                </span>
              ))}
            </div>
          )}
        </div>
        <div className="shrink-0 flex items-center gap-2 flex-wrap justify-end">
          {g.remedies.map((r) =>
            r.type === "action" ? (
              <button key={r.id} onClick={() => onRemediate(r.id)} className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium" style={{ border: "1px solid var(--nx-border)", color: flags[REMEDY_APPLIED[r.id]] ? "var(--nx-text-weak)" : "var(--nx-primary)" }} data-testid={`remedy-${r.id}`}>
                <Wrench className="w-3.5 h-3.5" /> {t(`lynisFindings.remedy.${r.id}`)}
              </button>
            ) : r.type === "updates" ? (
              onOpenUpdates && (
                <button key="updates" onClick={onOpenUpdates} className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium" style={{ border: "1px solid var(--nx-border)", color: "var(--nx-primary)" }} data-testid="remedy-updates">
                  <Download className="w-3.5 h-3.5" /> {t("lynisFindings.openUpdates")}
                </button>
              )
            ) : r.type === "reboot" ? (
              onReboot && (
                <button key="reboot" onClick={onReboot} className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium" style={{ border: "1px solid var(--nx-warning)", color: "var(--nx-warning)" }} data-testid="remedy-reboot">
                  <RotateCcw className="w-3.5 h-3.5" /> {t("lynisFindings.reboot")}
                </button>
              )
            ) : (
              <code key={r.pkg} className="text-xs rounded px-1.5 py-0.5 inline-flex items-center gap-1" style={{ background: "var(--nx-bg-elevated)" }} title={t("lynisFindings.packageHint")}>
                <Package className="w-3 h-3" /> apt install {r.pkg}
              </code>
            ),
          )}
        </div>
      </div>
      {open && (
        <div className="border-t border-border px-10 py-2 space-y-2 text-sm">
          {explained && <p className="text-muted-foreground">{t(`lynisFindings.explain.${g.testId}`)}</p>}
          {onAsk && (
            <button className="text-xs underline text-muted-foreground" onClick={() => onAsk({ testId: g.testId, key: g.findings.length > 1 ? null : g.findings[0].key, label: g.findings.length > 1 ? `${g.testId} (${t("lynisFindings.accept.wholeTest")})` : `${g.testId} — ${g.findings[0].detail ?? g.text}` })} data-testid={`accept-group-${g.testId}`}>
              {g.findings.length > 1 ? t("lynisFindings.accept.actionTest") : t("lynisFindings.accept.action")}
            </button>
          )}
          {g.testId === "PKGS-7392" && audit.vulnerablePackages.length > 0 && (
            <p className="text-xs" data-testid="vulnerable-packages">
              {t("lynisFindings.vulnerable", { count: audit.vulnerablePackages.length })} <span className="font-mono">{audit.vulnerablePackages.join(", ")}</span>
            </p>
          )}
          {shared && <p className="text-xs text-muted-foreground">{t("lynisFindings.solution")} {shared}</p>}
          {detailed.length > 0 ? (
            <ul className="space-y-1">
              {g.findings.map((f) => (
                <FindingLine
                  key={f.key}
                  f={f}
                  flags={flags}
                  hideSolution={!!shared}
                  isNew={g.findings.length > 1 && isNewFinding(f, diff ?? null)}
                  onAccept={onAsk && g.findings.length > 1 ? () => onAsk({ testId: f.testId, key: f.key, label: `${f.testId} — ${f.field ?? f.detail ?? f.text}` }) : undefined}
                  onProposeNA={
                    onAsk && NOT_APPLICABLE_PROPOSALS[f.key]
                      ? () => onAsk({ testId: f.testId, key: f.key, label: `${f.testId} — ${f.field ?? f.detail ?? f.text}`, proposal: NOT_APPLICABLE_PROPOSALS[f.key] })
                      : undefined
                  }
                />
              ))}
            </ul>
          ) : (
            g.findings.length > 1 && <ul className="space-y-1">{g.findings.map((f) => <li key={f.key} className="text-xs text-foreground">{f.text}</li>)}</ul>
          )}
        </div>
      )}
    </li>
  );
}

function FindingLine({ f, flags, hideSolution, isNew, onAccept, onProposeNA }: { f: LynisFindingView; flags: PostureFlags; hideSolution: boolean; isNew: boolean; onAccept?: () => void; onProposeNA?: () => void }) {
  const { t } = useTranslation("security");
  const c: Coverage = coverageOf(f);
  const setting = f.field ? (
    <span className="font-mono text-xs">
      {f.field} <span className="text-muted-foreground">{f.value || "∅"} → {f.prefval || "∅"}</span>
    </span>
  ) : (
    <span className="text-xs">{f.detail ?? f.text}</span>
  );
  const status =
    c.status === "nexus"
      ? { icon: isOneClick(f, flags) ? Zap : Check, color: "var(--nx-success)", label: t(`lynisFindings.coverage.nexus`, { remedy: t(`lynisFindings.remedy.${c.remedy}`) }) }
      : c.status === "nexusDiffers"
        ? { icon: Minus, color: "var(--nx-warning)", label: t("lynisFindings.coverage.nexusDiffers", { remedy: t(`lynisFindings.remedy.${c.remedy}`), value: c.nexusValue }) }
        : c.status === "optional"
          ? {
              icon: CircleSlash,
              color: "var(--nx-text-weak)",
              label: t("lynisFindings.coverage.optional", { reason: t(`lynisFindings.optional.${c.reason}`, { value: c.nexusValue ?? "" }) }),
            }
          : c.status === "excluded"
          ? { icon: CircleSlash, color: "var(--nx-text-weak)", label: t(`lynisFindings.excluded.${c.reason}`) }
          : c.status === "unknown"
            ? { icon: HelpCircle, color: "var(--nx-text-weak)", label: t("lynisFindings.coverage.unknown") }
            : null;
  const Icon = status?.icon;
  return (
    <li className="flex items-start gap-2" data-testid={`finding-${f.key}`}>
      {Icon ? <Icon className="w-3.5 h-3.5 mt-0.5 shrink-0" style={{ color: status!.color }} /> : <span className="w-3.5 shrink-0" />}
      <div className="min-w-0">
        {setting}
        {isNew && <span className="ml-2 text-xs" style={{ color: "var(--nx-info)" }}>{t("lynisFindings.diff.new")}</span>}
        {onProposeNA ? (
          <button className="ml-2 text-xs underline" style={{ color: "var(--nx-primary)" }} onClick={onProposeNA} data-testid={`propose-na-${f.key}`}>
            {t("lynisFindings.accept.proposeNA")}
          </button>
        ) : (
          onAccept && (
            <button className="ml-2 text-xs underline text-muted-foreground" onClick={onAccept} data-testid={`accept-${f.key}`}>
              {t("lynisFindings.accept.action")}
            </button>
          )
        )}
        {f.desc && <span className="block text-xs text-muted-foreground">{f.desc}</span>}
        {status && <span className="block text-xs" style={{ color: status.color }}>{status.label}</span>}
        {!status && <span className="block text-xs text-muted-foreground">{t("lynisFindings.coverage.none")}</span>}
        {f.solution && !hideSolution && <span className="block text-xs text-muted-foreground">{t("lynisFindings.solution")} {f.solution}</span>}
      </div>
    </li>
  );
}
