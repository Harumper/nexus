import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stepOfName, taskStep, RUN_MARKER } from "../../../frontend/src/services/task-step";

// TASKLOG-MODAL — the long-task journal (system update, Lynis audit) is a
// centred window again, sized in relative units; its heading is the step the
// task is at, read from the agent's `[nexus-task] run:` markers — never the
// last raw line.

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const run = (name: string) => `${RUN_MARKER}${name}`;

describe("TASKLOG-MODAL — the step from the markers", () => {
  it("the agent's step names → steps (and the markers are those the agent writes)", () => {
    expect(stepOfName("apt-get update")).toBe("refreshIndex");
    for (const n of ["apt-get upgrade", "unattended-upgrades", "apt-get install", "apt-get install fluent-bit", "apt-get install prometheus-node-exporter"]) expect(stepOfName(n), n).toBe("installPackages");
    expect(stepOfName("apt-get remove")).toBe("removePackages");
    for (const n of ["enable", "start", "restart"]) expect(stepOfName(n)).toBe("configureService");
    expect(stepOfName("sysctl")).toBe("applySettings");
    expect(stepOfName("script")).toBe("runScript");
    expect(stepOfName("lynis")).toBe("lynisAudit");
    expect(stepOfName("ss")).toBe("listeningPorts");
    expect(stepOfName("something new")).toBe("running");
    const go = read("agent/internal/privhelper/task.go");
    expect(go).toContain('fmt.Fprintf(logf, "[nexus-task] run: %s\\n", st.name)');
    for (const n of ["apt-get update", "apt-get upgrade", "unattended-upgrades", "apt-get remove", "sysctl", "script", "lynis", "ss", "enable", "start", "restart"])
      expect(go, n).toContain(`name: "${n}"`);
  });

  it("the LAST marker while working; done / failed once ended; nothing yet = null (the screen's label)", () => {
    const lines = [run("apt-get update"), "Hit:1 http://archive.ubuntu.com noble InRelease", "Get:2 http://security …", "Reading package lists..."];
    expect(taskStep([], "working")).toBeNull();
    expect(taskStep(["Starting the update..."], "working")).toBeNull();
    expect(taskStep(lines, "working")).toBe("refreshIndex");
    const more = [...lines, run("apt-get upgrade"), "Unpacking libc6 …", "Setting up libc6 …"];
    expect(taskStep(more, "working")).toBe("installPackages");
    expect(taskStep(more, "success")).toBe("done");
    expect(taskStep(more, "failed")).toBe("failed");
    expect(taskStep(["Starting the update...", run("unattended-upgrades")], "working")).toBe("installPackages");
    expect(taskStep([run("lynis"), "[+] Boot and services"], "working")).toBe("lynisAudit");
    expect(taskStep(["[nexus-task] skip: apt-get install fail2ban (already present)", run("enable")], "working")).toBe("configureService");
  });

  it("every step has a label, in both languages", () => {
    const keys = ["starting", "refreshIndex", "installPackages", "removePackages", "checkPlan", "configureService", "applySettings", "runScript", "lynisAudit", "listeningPorts", "running", "done", "failed"];
    for (const l of ["fr", "en"]) {
      const steps = JSON.parse(read(`frontend/src/i18n/locales/${l}/common.json`)).taskLog.steps;
      expect(Object.keys(steps).sort(), l).toEqual([...keys].sort());
    }
    const fr = JSON.parse(read("frontend/src/i18n/locales/fr/common.json")).taskLog.steps;
    expect([fr.refreshIndex, fr.installPackages, fr.done, fr.failed]).toEqual(["Mise à jour de l'index…", "Installation des paquets…", "Terminé", "Échec"]);
  });
});

describe("TASKLOG-MODAL — the window", () => {
  const win = read("frontend/src/components/TaskLogDrawer.tsx");
  it("a centred modal (Dialog), not a side drawer; relative units only", () => {
    expect(win).toContain('import { Dialog, Button } from "./ui";');
    expect(win).not.toMatch(/<Drawer\b/);
    // one size for the journal window, shared with the package window that becomes a journal (PKG-SEARCH-2)
    expect(win).toContain('export const TASK_LOG_DIALOG_CLASS = "w-[calc(100vw-2rem)] max-h-[calc(100dvh-2rem)]";');
    expect(win).toContain("className={TASK_LOG_DIALOG_CLASS}");
    expect(win).not.toMatch(/\d+px/);
    expect(win).not.toMatch(/text-\[\d+px\]/);
  });

  it("heading = the step (never the last raw line); the screens give a fixed label before the first marker", () => {
    expect(win).toContain("const step = taskStep(lines, status);");
    expect(win).toContain("const heading = step ? t(`taskLog.steps.${step}`) : workingLabel;");
    const panel = read("frontend/src/components/UpdatePanel.tsx");
    expect(panel).toContain('workingLabel={t("starting")}');
    expect(panel).not.toContain("progress.line}");
    expect(panel).not.toContain("progress?.line");
    expect(panel).toContain("const step = taskStep(log, \"working\");");
    expect(read("frontend/src/components/SecurityAuditDialog.tsx")).toContain('workingLabel={t("auditDialog.analyzing")}');
  });

  it("closable at any time, the task goes on; reopened from the screens with the lines received meanwhile", () => {
    expect(win).toContain("const canClose = closable || status !== \"working\";");
    const panel = read("frontend/src/components/UpdatePanel.tsx");
    expect(panel).toContain("onClick={() => setShowLog(true)}");
    expect(panel).toContain("lines={log}");
    const tab = read("frontend/src/components/SecurityTab.tsx");
    expect(tab).toContain("onHide={() => setAuditVisible(false)}");
  });
});
