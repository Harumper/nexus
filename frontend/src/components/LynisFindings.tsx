// LYNIS-UX-1 — the findings of the last Lynis audit, one card per test, its
// settings inside, sorted by simple stated rules (services/lynis-remediation.ts):
// fixable in one click by Nexus, high impact, the rest.
import { useMemo, useState } from "react";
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
} from "../services/lynis-remediation";

interface Props {
  audit: FindingsAudit;
  flags: PostureFlags;
  /** Scrolls to the Nexus remediation (its own preview + confirmation). */
  onRemediate: (id: RemedyId) => void;
  onOpenUpdates?: () => void;
  onReboot?: () => void;
}

const SECTIONS = [1, 2, 3] as const;

export default function LynisFindings({ audit, flags, onRemediate, onOpenUpdates, onReboot }: Props) {
  const { t } = useTranslation("security");
  const groups = useMemo(() => groupFindings(audit.findings, flags), [audit.findings, flags]);
  // the rest is folded by default: focus on what Nexus fixes and what matters
  const [openSections, setOpenSections] = useState<Record<number, boolean>>({ 1: true, 2: true, 3: false });

  if (groups.length === 0) {
    return (
      <div className="rounded-xl border border-border bg-card p-5 text-sm text-muted-foreground" data-testid="lynis-findings-empty">
        {t("lynisFindings.none")}
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-border bg-card p-5 space-y-4" data-testid="lynis-findings">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h3 className="text-sm font-semibold text-foreground">{t("lynisFindings.title", { count: audit.findings.length })}</h3>
        {audit.source === "legacy" && <span className="text-xs text-muted-foreground">{t("lynisFindings.legacyNote")}</span>}
      </div>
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
                  <GroupCard key={g.testId} g={g} audit={audit} flags={flags} onRemediate={onRemediate} onOpenUpdates={onOpenUpdates} onReboot={onReboot} />
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}

function GroupCard({ g, audit, flags, onRemediate, onOpenUpdates, onReboot }: { g: FindingGroup; audit: FindingsAudit } & Omit<Props, "audit">) {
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
          {g.testId === "PKGS-7392" && audit.vulnerablePackages.length > 0 && (
            <p className="text-xs" data-testid="vulnerable-packages">
              {t("lynisFindings.vulnerable", { count: audit.vulnerablePackages.length })} <span className="font-mono">{audit.vulnerablePackages.join(", ")}</span>
            </p>
          )}
          {shared && <p className="text-xs text-muted-foreground">{t("lynisFindings.solution")} {shared}</p>}
          {detailed.length > 0 ? (
            <ul className="space-y-1">
              {g.findings.map((f) => (
                <FindingLine key={f.key} f={f} flags={flags} hideSolution={!!shared} />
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

function FindingLine({ f, flags, hideSolution }: { f: LynisFindingView; flags: PostureFlags; hideSolution: boolean }) {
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
        {f.desc && <span className="block text-xs text-muted-foreground">{f.desc}</span>}
        {status && <span className="block text-xs" style={{ color: status.color }}>{status.label}</span>}
        {!status && <span className="block text-xs text-muted-foreground">{t("lynisFindings.coverage.none")}</span>}
        {f.solution && !hideSolution && <span className="block text-xs text-muted-foreground">{t("lynisFindings.solution")} {f.solution}</span>}
      </div>
    </li>
  );
}
