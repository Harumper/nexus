// The step a long task is at, for the progress title: read from the markers
// the agent's task runner writes in the journal (`[nexus-task] run: <step>`,
// agent/internal/privhelper/task.go), never from the last raw line (apt's
// output says nothing a reader can use: "Get:12 http://…", "Unpacking …").
// Ended = the screen's outcome (done / failed), whatever the journal says.

export type TaskStepStatus = "working" | "success" | "failed";

/** i18n keys under common:taskLog.steps */
export type TaskStepKey =
  | "starting"
  | "refreshIndex"
  | "installPackages"
  | "removePackages"
  | "checkPlan"
  | "configureService"
  | "applySettings"
  | "runScript"
  | "lynisAudit"
  | "listeningPorts"
  | "running"
  | "done"
  | "failed";

export const RUN_MARKER = "[nexus-task] run: ";

/** The step of an agent step name (taskSteps' `name`). */
export function stepOfName(name: string): TaskStepKey {
  const n = name.trim();
  if (n === "apt-get update") return "refreshIndex";
  // SAFE-APT / UPD-2d: apt's plan simulated before an install, a removal or a repair
  if (n.startsWith("apt-get -s ")) return "checkPlan";
  if (n === "apt-get upgrade" || n === "unattended-upgrades" || n.startsWith("apt-get install")) return "installPackages";
  if (n.startsWith("apt-get remove")) return "removePackages";
  if (n === "enable" || n === "start" || n === "restart") return "configureService";
  if (n === "sysctl") return "applySettings";
  if (n === "script") return "runScript";
  if (n === "lynis") return "lynisAudit";
  if (n === "ss") return "listeningPorts";
  return "running";
}

/**
 * The step to show. While working: the LAST `run:` marker; none yet = null
 * (the screen shows its own "starting" label — also what agents without task
 * markers get).
 */
export function taskStep(lines: readonly string[], status: TaskStepStatus): TaskStepKey | null {
  if (status === "success") return "done";
  if (status === "failed") return "failed";
  for (let i = lines.length - 1; i >= 0; i--) {
    const at = lines[i].indexOf(RUN_MARKER);
    if (at >= 0) return stepOfName(lines[i].slice(at + RUN_MARKER.length));
  }
  return null;
}
