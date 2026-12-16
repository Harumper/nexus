import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  callErrorKind,
  journalLine,
  normalizeSearch,
  planBlock,
  planLists,
  retryAfterSeconds,
  rowActions,
  rowVersion,
  SEARCH_QUERY_RE as FRONT_RE,
  type PackagePlan,
  type PackageSearchResult,
} from "../../../frontend/src/services/package-plan";
import { SEARCH_QUERY_RE, SEARCH_QUERY_MAX } from "../../src/services/package-search.js";
import { checkRoleForAction } from "../../src/services/privileged-actions.js";
import { READ_ONLY_ACTIONS } from "../../src/services/machine-manager.js";

// PKG-SEARCH-2 — the Packages tab: the machine's search, ONE window plan →
// journal, display only (the machine and the backend decide).

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const row = (o: Partial<PackageSearchResult>): PackageSearchResult => ({ name: "x", summary: "", match: "exact", state: "not-installed", held: false, ...o });
const plan = (o: Partial<PackagePlan>): PackagePlan => ({
  operation: "install", package: "nginx", ok: true, nothing_to_do: false, install: [], remove: [], refused: [],
  download_bytes: 0, installed_delta_kib: 0, index_updated_at: "", critical_refusal: null, ...o,
});
const apiErr = (status: number, code?: string, message = "") => Object.assign(new Error(message), { status, body: code ? { code } : {} });

describe("search", () => {
  it("the query rule is the backend's (and the agent's)", () => {
    expect(FRONT_RE.source).toBe(SEARCH_QUERY_RE.source);
    expect(normalizeSearch("  NGINX ")).toBe("nginx");
    expect(normalizeSearch("g++")).toBe("g++");
    for (const bad of ["", "  ", "ng*x", "-oX", "a b", "a".repeat(SEARCH_QUERY_MAX + 1)]) expect(normalizeSearch(bad), bad).toBeNull();
  });

  it("a row shows the installed version of an installed package, the candidate of an absent one only", () => {
    expect(rowVersion(row({ state: "installed", installed_version: "1.0", candidate_version: "2.0" }))).toEqual({ kind: "installed", version: "1.0" });
    expect(rowVersion(row({ state: "incomplete", installed_version: "1.0" }))).toEqual({ kind: "installed", version: "1.0" });
    expect(rowVersion(row({ state: "not-installed", candidate_version: "2.0" }))).toEqual({ kind: "candidate", version: "2.0" });
    expect(rowVersion(row({ state: "config-files", candidate_version: "2.0" }))).toEqual({ kind: "candidate", version: "2.0" });
    expect(rowVersion(row({ state: "not-installed" }))).toEqual({ kind: "none", version: "" });
  });

  it("row buttons: install an absent package, remove an installed one, Diagnose a half-installed one; READONLY only Diagnose", () => {
    expect(rowActions(row({ state: "not-installed" }), true)).toEqual({ install: true, remove: false, diagnose: false });
    expect(rowActions(row({ state: "config-files" }), true)).toEqual({ install: true, remove: false, diagnose: false });
    expect(rowActions(row({ state: "installed", held: true }), true)).toEqual({ install: false, remove: true, diagnose: false });
    expect(rowActions(row({ state: "incomplete" }), true)).toEqual({ install: false, remove: true, diagnose: true });
    for (const s of ["not-installed", "config-files", "installed"] as const) expect(rowActions(row({ state: s }), false)).toEqual({ install: false, remove: false, diagnose: false });
    expect(rowActions(row({ state: "incomplete" }), false)).toEqual({ install: false, remove: false, diagnose: true });
  });
});

describe("the backend's answers → what the screen says", () => {
  it("offline, old agent, no apt, role, one plan per machine, rate limit", () => {
    expect(callErrorKind(apiErr(503, "AGENT_NOT_CONNECTED"))).toBe("offline");
    expect(callErrorKind(apiErr(409, "AGENT_UPDATE_REQUIRED"))).toBe("agentUpdate");
    expect(callErrorKind(apiErr(409, "AGENT_UNSUPPORTED"))).toBe("agentUnsupported");
    expect(callErrorKind(apiErr(422, "UNSUPPORTED"))).toBe("noApt");
    expect(callErrorKind(apiErr(400, "INVALID_PLAN"))).toBe("invalid");
    expect(callErrorKind(apiErr(403, "FORBIDDEN"))).toBe("forbidden");
    expect(callErrorKind(apiErr(429, "PLAN_RUNNING"))).toBe("planRunning");
    expect(callErrorKind(apiErr(429, "PLAN_RATE_LIMITED"))).toBe("rateLimited");
    expect(callErrorKind(apiErr(408, "ACTION_TIMEOUT"))).toBe("timeout");
    expect(callErrorKind(apiErr(502, "ACTION_FAILED"))).toBe("failed");
    expect(callErrorKind(apiErr(503))).toBe("offline");
    expect(callErrorKind(new Error("network"))).toBe("failed");
    expect(retryAfterSeconds(new Error("At most 10 plans per minute: retry in 42 s"))).toBe(42);
    expect(retryAfterSeconds(new Error("x"))).toBeNull();
  });

  it("every code the backend sends is known to the screen, in both languages", () => {
    const svc = read("backend/src/services/package-search.ts");
    for (const c of ["AGENT_NOT_CONNECTED", "AGENT_UPDATE_REQUIRED", "PLAN_RUNNING", "PLAN_RATE_LIMITED", "FORBIDDEN", "INVALID_PLAN", "INVALID_QUERY"]) {
      expect(svc, c).toContain(c);
      expect(callErrorKind(apiErr(400, c)), c).not.toBe("failed");
    }
    for (const lang of ["en", "fr"]) {
      const p = JSON.parse(read(`frontend/src/i18n/locales/${lang}/packages.json`));
      for (const k of ["offline", "agentUpdate", "agentUnsupported", "noApt", "invalid", "forbidden", "planRunning", "rateLimited", "timeout", "failed"]) {
        expect(p.errors.call[k], `${lang} ${k}`).toBeTruthy();
      }
      expect(p.plan.closeRunningInstall, lang).toBeTruthy();
      expect(p.index.refresh, lang).toBeTruthy();
    }
    const fr = JSON.parse(read("frontend/src/i18n/locales/fr/packages.json"));
    expect(fr.plan.closeRunningInstall).toBe("Fermer (l'installation continue)");
    expect(fr.index.refresh).toBe("Rafraîchir l'index");
    expect(fr.errors.call.agentUpdate).toMatch(/mettez à jour l'agent/);
    expect(fr.errors.call.offline).toMatch(/^Machine hors ligne/);
  });

  it("the plan's verdict: apt's error, the critical machine, SAFE-APT's refusal, nothing to do — else runnable", () => {
    expect(planBlock(plan({}))).toBeNull();
    expect(planBlock(plan({ ok: false, error: "Unable to locate package zzzz" }))).toBe("simulationError");
    expect(planBlock(plan({ operation: "remove", critical_refusal: { code: "CRITICAL_PROTECTED", reason: "nginx" } }))).toBe("criticalMachine");
    expect(planBlock(plan({ operation: "remove", refused: ["sudo"], refusal_code: "CRITICAL_REMOVAL" }))).toBe("refused");
    expect(planBlock(plan({ nothing_to_do: true }))).toBe("nothingToDo");
    // the strongest reason wins
    expect(planBlock(plan({ ok: false, refused: ["x"] }))).toBe("simulationError");
    expect(planBlock(plan({ refused: ["x"], critical_refusal: { code: "C", reason: "r" } }))).toBe("criticalMachine");
  });

  it("the plan's lists: installed, upgraded (from → to), removed", () => {
    const l = planLists(plan({
      install: [{ name: "nxdep", version: "2.0", from: "1.0" }, { name: "nxtool", version: "1.0" }],
      remove: [{ name: "postfix", version: "3.8", critical: false }],
    }));
    expect(l.added.map((p) => p.name)).toEqual(["nxtool"]);
    expect(l.upgraded.map((p) => p.name)).toEqual(["nxdep"]);
    expect(l.removed.map((p) => p.name)).toEqual(["postfix"]);
  });

  it("journal lines: the agent's made-up \"Done.\" is not a log line", () => {
    expect(journalLine("Unpacking nginx ...")).toBe("Unpacking nginx ...");
    expect(journalLine("Done.")).toBeNull();
    expect(journalLine("")).toBeNull();
    expect(journalLine(3)).toBeNull();
  });
});

describe("wiring", () => {
  const tab = read("frontend/src/components/PackagesTab.tsx");
  const dlg = read("frontend/src/components/PackageActionDialog.tsx");

  it("the search is the machine's, on submit only (each search is an audited agent action); no catalog, no distribution menu", () => {
    expect(tab).toContain("api.machinePackageSearch(machineId, q)");
    expect(tab).toContain('<form className="flex items-center gap-3" onSubmit={submit} role="search">');
    expect(tab).not.toMatch(/useDebounced|searchPackages\(|suite|noble|bookworm/);
    const onChange = /onChange=\{\(e\) => ([^}]*)\}/.exec(tab)![1];
    expect(onChange).toBe("setQuery(e.target.value)");
    expect(read("frontend/src/services/api.ts")).toContain("`/machines/${machineId}/packages/search?q=${encodeURIComponent(q)}`");
  });

  it("ONE window: the plan, then Install / Remove turns it into the live journal (TaskLogContent, the journal's own view)", () => {
    expect(tab).toContain("api.machinePackagePlan(machineId, op, name)");
    expect(tab).toContain('setWin({ phase: "journal", op, name });');
    expect(dlg).toContain('import { TaskLogContent, TASK_LOG_DIALOG_CLASS, type TaskLogStatus } from "./TaskLogDrawer";');
    expect(dlg).toContain("<TaskLogContent");
    // the confirm button exists only for a runnable plan
    expect(dlg).toMatch(/const blocked = planBlock\(win\.plan\) !== null;[\s\S]*\{!blocked && \(/);
    // the journal's lines: task.progress of THIS request id
    expect(tab).toMatch(/msg\.type === "package\.result" \|\| msg\.type === "task\.progress"/);
    expect(tab).toContain("const owner = requestEventOwner(d.request_id, requestIdRef.current);");
    // the running task found again (its log so far) and the journal reopened from the tab
    expect(tab).toContain("lines: (task.log ?? []).map(journalLine)");
    expect(tab).toContain('onClick={() => setWin({ phase: "journal", op: job.op, name: job.name })}');
  });

  it('"Refresh the index" = the update check, its outcome matched by request id', () => {
    expect(tab).toContain("const r = await api.updatesCheck(machineId);");
    expect(tab).toContain('msg.type === "updates.check.result"');
    expect(tab).toContain("d.request_id === refreshRidRef.current");
  });

  it('"Diagnose" opens the apt diagnosis in Updates, brought into view', () => {
    const md = read("frontend/src/pages/MachineDetail.tsx");
    expect(md).toMatch(/setAptFocus\(Date\.now\(\)\);\s*setActiveTab\("updates"\);/);
    expect(read("frontend/src/components/UpdatePanel.tsx")).toContain("focus={aptFocus}");
    expect(read("frontend/src/components/AptMaintenance.tsx")).toContain('if (focus) rootRef.current?.scrollIntoView({ block: "center" });');
  });

  it("relative units only", () => {
    for (const src of [tab, dlg, read("frontend/src/services/package-plan.ts")]) expect(src).not.toMatch(/\d+px/);
  });
});

describe("the list check (apt-get update as root) is started by hand by OPERATOR+ only", () => {
  it("READONLY is refused, OPERATOR / ADMIN / the system (no role) are not", () => {
    expect(READ_ONLY_ACTIONS).not.toContain("system.package_list");
    expect(checkRoleForAction("system.package_list", "READONLY").allowed).toBe(false);
    for (const r of ["OPERATOR", "ADMIN", undefined]) expect(checkRoleForAction("system.package_list", r).allowed, String(r)).toBe(true);
    // the search stays open to every role
    expect(checkRoleForAction("package.search", "READONLY").allowed).toBe(true);
  });

  it("the route passes the user's role; the automatic checks (sweep, re-check after an update) pass none", () => {
    expect(read("backend/src/routes/updates.ts")).toContain("startPackageCheck(id, { sub: user?.sub, role: user?.role }, packageCheckDeps)");
    expect(read("backend/src/services/update-check-sweep.ts")).toContain("startPackageCheck(id, undefined, deps)");
    expect(read("backend/src/services/package-check.ts")).toContain("startPackageCheck(machineId, undefined, deps)");
  });

  it('"Check" / "Re-check" and "Refresh the index" are not shown to a read-only account', () => {
    const panel = read("frontend/src/components/UpdatePanel.tsx");
    expect(panel).toContain('const canCheck = user?.role === "ADMIN" || user?.role === "OPERATOR";');
    expect(panel).toMatch(/\{canCheck && <button\s+onClick=\{checkUpdates\}/);
    expect(read("frontend/src/components/PackagesTab.tsx")).toMatch(/\{canOperate && <button\s+type="button"\s+onClick=\{refreshIndex\}/);
  });
});
