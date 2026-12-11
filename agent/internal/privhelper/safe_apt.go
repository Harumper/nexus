package privhelper

// SAFE-APT — every `apt-get install` / `apt-get remove` a task runs is
// simulated first (`apt-get -s`, same arguments): the real step runs only if
// apt's plan removes no critical package.
//
//   - a critical package apt would remove ALONG the way (a conflict, a
//     dependency of what is removed) is always refused;
//   - a package the operator explicitly asked to remove is refused only when
//     the system needs it (systemPackages, the running kernel): the services
//     of criticalPackages (docker, nginx, postgresql…) stay removable on
//     purpose — the backend refuses them on a critical machine (isCritical);
//   - apt's essential-package warning is always refused;
//   - a failed simulation stops the task: the real step never runs;
//   - an install whose plan removes nothing runs with --no-remove: apt stops
//     if the plan changed in between and would now remove something.

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// systemPackages — what the machine needs to boot, be reached and be
// repaired: never removed, even when asked (⊂ criticalPackages).
var systemPackages = map[string]bool{
	"openssh-server": true, "systemd": true, "systemd-sysv": true, "init": true,
	"sudo": true, "apt": true, "dpkg": true, "libc6": true, "linux-image-generic": true,
}

// aptMutation — a step that installs or removes packages with apt-get.
func aptMutation(st taskStep) bool {
	return len(st.argv) >= 2 && filepath.Base(st.argv[0]) == "apt-get" && (st.argv[1] == "install" || st.argv[1] == "remove")
}

// simulateStep — the same apt-get call with -s (simulate), without -y.
func simulateStep(st taskStep) taskStep {
	argv := []string{st.argv[0], "-s"}
	for _, a := range st.argv[1:] {
		if a != "-y" {
			argv = append(argv, a)
		}
	}
	return taskStep{name: "apt-get -s " + st.argv[1], argv: argv}
}

// requestedRemovals — the packages a remove step names (its non-option
// arguments; -o takes a value). An install step requests no removal.
func requestedRemovals(st taskStep) map[string]bool {
	req := map[string]bool{}
	if st.argv[1] != "remove" {
		return req
	}
	for i := 2; i < len(st.argv); i++ {
		a := st.argv[i]
		if a == "-o" {
			i++
			continue
		}
		if !strings.HasPrefix(a, "-") {
			req[a] = true
		}
	}
	return req
}

// refusedRemovals — the removals of plan SAFE-APT refuses (pure; tested).
func refusedRemovals(plan FixPlan, requested map[string]bool, kernel string) []string {
	refused := []string{}
	for _, name := range plan.CriticalRemove {
		if requested[name] && !systemPackages[name] && !(kernel != "" && (name == "linux-image-"+kernel || name == "linux-modules-"+kernel)) {
			continue // asked for, a service package: the backend's isCritical decides
		}
		refused = append(refused, name)
	}
	return refused
}

// checkAptPlan simulates st; msg "" = run the returned step (st, + --no-remove
// for an install that removes nothing), else the refusal.
func checkAptPlan(st taskStep, logf *os.File) (run taskStep, failedStep, msg string) {
	sim := simulateStep(st)
	out, _, err := runCapture(logf, sim)
	if err != nil {
		return st, sim.name, fmt.Sprintf("SIMULATION_FAILED: %s failed: %v: %s", sim.name, err, lastLines(out, 1))
	}
	kernel := kernelRelease()
	plan := ParseFixPlan(out, kernel)
	refused := refusedRemovals(plan, requestedRemovals(st), kernel)
	if plan.EssentialWarning {
		refused = append(refused, "essential packages")
	}
	if len(refused) > 0 {
		what := strings.Join(refused, ", ")
		fmt.Fprintf(logf, "[nexus-task] refused: %s would remove %s\n", st.name, what)
		return st, sim.name, "CRITICAL_REMOVAL: " + st.name + " would remove " + what + " — refused, nothing was changed"
	}
	if len(plan.Remove) > 0 {
		fmt.Fprintf(logf, "[nexus-task] plan removes: %s\n", strings.Join(plan.Remove, ", "))
		return st, "", ""
	}
	if st.argv[1] == "install" {
		st.argv = append(append([]string{}, st.argv...), "--no-remove")
		st.name += " --no-remove" // shown in the journal
	}
	return st, "", ""
}
