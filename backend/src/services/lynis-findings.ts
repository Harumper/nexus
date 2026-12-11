// LYNIS-UX-1 — the findings of a Lynis audit, normalized ONCE, on the backend
// (the Security tab, the audit comparison and the fleet view all read these).
//
// Two sources, newest first:
//  - `report_lines` (agent LYNIS-AGENT and later): the raw `key=value` lines of
//    /var/log/lynis-report.dat for a fixed set of keys. A `warning[]` /
//    `suggestion[]` line is `ID|text|detail|solution|`; the detail may itself
//    contain `|` (sshd PermitRootLogin's preferred values), so: field 1 = ID,
//    field 2 = text, the last field = solution, everything between = detail.
//    `details[]=ID|service|desc:…;field:…;prefval:…;value:…;|` gives the
//    structured form (sshd options, sysctl keys).
//  - `warnings` / `suggestions` ([{id, text}], agents up to 0.4.0): the agent
//    kept the ID and the first non-empty field only — no detail, no solution.
//
// A finding is identified by ID + setting (or detail, or text): one Lynis test
// reports several findings (SSH-7408 → one per sshd option, FILE-6310 → one per
// mount point). Lynis' own "this release is old" pseudo-finding (`LYNIS`) is
// not a finding of the machine: it becomes `lynisOutdated`.

export type FindingKind = "warning" | "suggestion";

export interface LynisFinding {
  /** Stable identity within a machine's audits: `ID|setting-or-detail-or-text`, lowercased. */
  key: string;
  testId: string;
  /** ID prefix (SSH, KRNL, AUTH…), the Lynis test category. */
  category: string;
  kind: FindingKind;
  /** The Lynis line's text (for KRNL-6000: the summary shared by its settings). */
  text: string;
  /** The setting's own description (details[] `desc:`), when Lynis gives one. */
  desc: string | null;
  detail: string | null;
  solution: string | null;
  /** The setting concerned (sshd option, sysctl key), its current and preferred values. */
  field: string | null;
  value: string | null;
  prefval: string | null;
}

export interface NormalizedAudit {
  /** "report": parsed from the raw report lines; "legacy": ID + first text only. */
  source: "report" | "legacy";
  findings: LynisFinding[];
  /** Lynis said its own release is old (3.0.x: the `LYNIS` suggestion). */
  lynisOutdated: boolean;
  vulnerablePackages: string[];
}

const LYNIS_SELF_ID = "LYNIS";
const ID_RE = /^[A-Z][A-Z0-9]*-[A-Z0-9]+$/;
// "MaxAuthTries (set 6 to 3)", "Port (set 22 to )"
const SET_RE = /^(\S+) \(set (.*?) to (.*)\)$/s;

function clean(v: string | undefined | null): string | null {
  if (v == null) return null;
  const s = v.trim();
  return s === "" || s === "-" ? null : s;
}

function categoryOf(testId: string): string {
  const i = testId.indexOf("-");
  return i > 0 ? testId.slice(0, i) : testId;
}

export function findingKey(testId: string, field: string | null, detail: string | null, text: string): string {
  return `${testId}|${(field ?? detail ?? text).trim().toLowerCase()}`;
}

/** `ID|text|detail…|solution|` (the value after `warning[]=` / `suggestion[]=`). */
export function parseFindingValue(value: string): { testId: string; text: string; detail: string | null; solution: string | null } | null {
  const v = value.endsWith("|") ? value.slice(0, -1) : value;
  const parts = v.split("|");
  const testId = (parts[0] ?? "").trim();
  if (!testId) return null;
  const text = (parts[1] ?? "").trim();
  let detail: string | null = null;
  let solution: string | null = null;
  if (parts.length >= 4) {
    detail = clean(parts.slice(2, -1).join("|"));
    solution = clean(parts[parts.length - 1]);
  } else if (parts.length === 3) {
    detail = clean(parts[2]);
  }
  if (solution?.startsWith("text:")) solution = clean(solution.slice(5));
  return { testId, text, detail, solution };
}

/** `ID|service|desc:…;field:…;prefval:…;value:…;` (the value after `details[]=`). */
export function parseDetailsValue(value: string): { testId: string; desc: string | null; field: string; value: string | null; prefval: string | null } | null {
  const v = value.endsWith("|") ? value.slice(0, -1) : value;
  const a = v.indexOf("|");
  if (a < 0) return null;
  const b = v.indexOf("|", a + 1);
  if (b < 0) return null;
  const testId = v.slice(0, a).trim();
  const kv: Record<string, string> = {};
  // values may contain `|` (prefval of PermitRootLogin) but not `;`
  for (const part of v.slice(b + 1).split(";")) {
    const c = part.indexOf(":");
    if (c > 0) kv[part.slice(0, c).trim()] = part.slice(c + 1);
  }
  if (!testId || !kv.field) return null;
  return { testId, desc: clean(kv.desc), field: kv.field.trim(), value: kv.value ?? null, prefval: kv.prefval ?? null };
}

function build(kind: FindingKind, testId: string, text: string, detail: string | null, solution: string | null, s?: { field: string | null; value: string | null; prefval: string | null; desc?: string | null }): LynisFinding {
  let field = s?.field ?? null;
  let value = s?.value ?? null;
  let prefval = s?.prefval ?? null;
  if (!field && detail) {
    const m = SET_RE.exec(detail);
    if (m) {
      field = m[1];
      value = m[2];
      prefval = m[3];
    }
  }
  return {
    key: findingKey(testId, field, detail, text),
    testId,
    category: categoryOf(testId),
    kind,
    text,
    desc: s?.desc ?? null,
    detail,
    solution,
    field,
    value,
    prefval,
  };
}

/** Removes repeated findings (same key) — a warning wins over a suggestion. */
function dedupe(list: LynisFinding[]): LynisFinding[] {
  const out = new Map<string, LynisFinding>();
  for (const f of list) {
    const prev = out.get(f.key);
    if (!prev || (prev.kind === "suggestion" && f.kind === "warning")) out.set(f.key, f);
  }
  return [...out.values()];
}

function fromReportLines(lines: string[]): NormalizedAudit {
  const raw: Array<{ kind: FindingKind; testId: string; text: string; detail: string | null; solution: string | null }> = [];
  const details = new Map<string, Array<{ desc: string | null; field: string; value: string | null; prefval: string | null }>>();
  const vulnerable: string[] = [];
  for (const line of lines) {
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const k = line.slice(0, eq).trim();
    const val = line.slice(eq + 1);
    if (k === "warning[]" || k === "suggestion[]") {
      const p = parseFindingValue(val);
      if (p) raw.push({ kind: k === "warning[]" ? "warning" : "suggestion", ...p });
    } else if (k === "details[]") {
      const d = parseDetailsValue(val);
      if (d) details.set(d.testId, [...(details.get(d.testId) ?? []), d]);
    } else if (k === "vulnerable_package[]") {
      const p = val.trim();
      if (p && !vulnerable.includes(p)) vulnerable.push(p);
    }
  }
  let lynisOutdated = false;
  const findings: LynisFinding[] = [];
  for (const r of raw) {
    if (r.testId === LYNIS_SELF_ID) {
      lynisOutdated = true;
      continue;
    }
    const ds = details.get(r.testId) ?? [];
    // A summary finding without detail whose settings are listed in details[]
    // (KRNL-6000: "one or more sysctl values differ…") → one finding per setting.
    if (!r.detail && ds.length > 0 && !raw.some((o) => o !== r && o.testId === r.testId && o.detail)) {
      for (const d of ds) {
        const detail = `${d.field} (set ${d.value ?? ""} to ${d.prefval ?? ""})`;
        findings.push(build(r.kind, r.testId, r.text, detail, r.solution, d));
      }
      continue;
    }
    let s: { field: string | null; value: string | null; prefval: string | null; desc: string | null } | undefined;
    if (r.detail) {
      const m = SET_RE.exec(r.detail);
      const d = m ? ds.find((x) => x.field.toLowerCase() === m[1].toLowerCase()) : undefined;
      if (d) s = { field: d.field, value: d.value, prefval: d.prefval, desc: d.desc };
    }
    findings.push(build(r.kind, r.testId, r.text, r.detail, r.solution, s));
  }
  return { source: "report", findings: dedupe(findings), lynisOutdated, vulnerablePackages: vulnerable };
}

function fromLegacy(data: Record<string, unknown>): NormalizedAudit {
  let lynisOutdated = false;
  const findings: LynisFinding[] = [];
  for (const [list, kind] of [
    [data.warnings, "warning"],
    [data.suggestions, "suggestion"],
  ] as const) {
    if (!Array.isArray(list)) continue;
    for (const it of list) {
      const id = typeof it?.id === "string" ? it.id.trim() : "";
      const text = typeof it?.text === "string" ? it.text.trim() : "";
      if (!id) continue;
      if (id === LYNIS_SELF_ID) {
        lynisOutdated = true;
        continue;
      }
      findings.push(build(kind, id, text, null, null));
    }
  }
  return { source: "legacy", findings: dedupe(findings), lynisOutdated, vulnerablePackages: [] };
}

function reportLines(d: Record<string, unknown>): string[] | null {
  const lines = d.report_lines;
  if (!Array.isArray(lines)) return null;
  const ok = lines.filter((l): l is string => typeof l === "string" && l.includes("="));
  return ok.length > 0 ? ok : null;
}

/** The findings of an audit result (`security.audit`'s data), whatever the agent version. */
export function normalizeAudit(data: unknown): NormalizedAudit {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const lines = reportLines(d);
  if (lines) return fromReportLines(lines);
  return fromLegacy(d);
}

/**
 * LYNIS-AGENT — from agent 0.5.0 the audit answer carries the report's lines
 * only (`report_lines`, a fixed set of keys, verbatim) + the remediation state:
 * the summary every reader expects (hardening index, version, counts, the
 * legacy `{id, text}` lists, firewall, dates) is derived HERE, once, when the
 * answer arrives (security-audit-relay.ts). An answer without `report_lines`
 * (agents up to 0.4.0) is returned unchanged.
 */
export function expandAuditData<T>(data: T): T {
  if (!data || typeof data !== "object") return data;
  const d = data as Record<string, unknown>;
  const lines = reportLines(d);
  if (!lines) return data;
  const scalars: Record<string, string> = {};
  const warnings: Array<{ id: string; text: string }> = [];
  const suggestions: Array<{ id: string; text: string }> = [];
  const exceptions: string[] = [];
  const manual: string[] = [];
  for (const line of lines) {
    const eq = line.indexOf("=");
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1);
    if (k === "warning[]" || k === "suggestion[]") {
      const p = parseFindingValue(v);
      if (!p) continue;
      const item = { id: p.testId, text: p.text || p.detail || "" };
      (k === "warning[]" ? warnings : suggestions).push(item);
    } else if (k === "exception_event[]") {
      exceptions.push(v.trim());
    } else if (k === "manual_event[]") {
      manual.push(v.trim());
    } else if (!k.endsWith("[]")) {
      scalars[k] = v.trim(); // the last value of a scalar key wins
    }
  }
  const idx = /^\d+$/.test(scalars.hardening_index ?? "") ? Number(scalars.hardening_index) : -1;
  const count = (v: string | undefined) => (v ? v.split("|").filter((x) => x.trim() !== "").length : null);
  return {
    ...d,
    hardening_index: idx,
    lynis_version: scalars.lynis_version ?? "",
    os_fullname: scalars.os_fullname ?? null,
    scan_date: scalars.report_datetime_start ?? "",
    scan_end: scalars.report_datetime_end ?? null,
    warnings,
    suggestions,
    warning_count: warnings.length,
    suggestion_count: suggestions.length,
    firewall_active: scalars.firewall_active === "1",
    firewall_empty_ruleset: scalars.firewall_empty_ruleset === "1",
    tests_executed: count(scalars.tests_executed),
    tests_skipped: count(scalars.tests_skipped),
    exception_events: exceptions,
    manual_events: manual,
  } as T;
}

/** Exported for tests: a test ID is well formed (the CISOfy control page exists for it). */
export function isLynisTestId(id: string): boolean {
  return ID_RE.test(id);
}
