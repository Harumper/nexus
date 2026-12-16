package privhelper

// PKG-SEARCH — pkg-plan: the plan of installing / removing ONE package,
// computed in a transient unit as root, i.e. in the very context of the
// pkg-install / pkg-remove task. apt applies phasing only there: from the
// agent's unit (nexus-agent) it ignores it, so an install that upgrades an
// installed dependency with a phased update would show an upgrade the task
// would not make. Read-only: apt-get -s (no lock), apt-cache show, dpkg-query.
// The raw outputs go to <id>.out as JSON (PlanRaw); the agent parses them
// (internal/pkgsearch) and takes SAFE-APT's verdict from PlanVerdict.

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"

	"github.com/nexus/agent/internal/pkgsearch"
)

const maxPlanOutput = 4 << 20

// a version as apt prints it in an Inst line (Debian policy: [epoch:]upstream[-revision])
var planVersionRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9.+~:-]*$`)

// PlanRaw — what the pkg-plan task writes (and the agent's in-unit fallback
// collects the same way).
type PlanRaw struct {
	Simulation     string `json:"simulation"`
	SimulationExit int    `json:"simulation_exit"`
	Show           string `json:"show"`    // apt-cache show of what the plan installs (name=version)
	Removed        string `json:"removed"` // dpkg-query sizes of what it removes
}

// PlanShowArgs / PlanRemovedArgs — the arguments appended to the size steps,
// from the simulation (validated: a package name, a version as apt prints it).
func PlanShowArgs(sim pkgsearch.Sim) []string {
	var a []string
	for _, p := range sim.Install {
		if pkgNameRe.MatchString(p.Name) && planVersionRe.MatchString(p.Version) && len(a) < maxTaskPackages*4 {
			a = append(a, p.Name+"="+p.Version)
		}
	}
	return a
}

func PlanRemovedArgs(sim pkgsearch.Sim) []string {
	var a []string
	for _, p := range sim.Remove {
		if pkgNameRe.MatchString(p.Name) && len(a) < maxTaskPackages*4 {
			a = append(a, p.Name)
		}
	}
	return a
}

// pkgPlanSteps — fixed argv; the size steps get the names appended.
func pkgPlanSteps(m *TaskMeta) []taskStep {
	if len(m.Packages) != 1 {
		return nil
	}
	sim := PlanSimArgv(m.Target, m.Packages[0])
	if sim == nil {
		return nil
	}
	return []taskStep{
		{name: "apt-get -s " + m.Target, argv: sim},
		{name: "apt-cache show", argv: []string{aptCheckBins.aptCache, "show", "--"}},
		{name: "dpkg-query", argv: []string{aptCheckBins.dpkgQuery, "-W", pkgsearch.RemovedSizeFormat, "--"}},
	}
}

// runCaptured runs one step after its marker; stdout (+ stderr when
// withStderr) captured, copied to the log unless quiet.
func runCaptured(st taskStep, extra []string, logf *os.File, quiet, withStderr bool) ([]byte, int, error) {
	fmt.Fprintf(logf, "[nexus-task] run: %s\n", st.name)
	argv := append(append([]string{}, st.argv...), extra...)
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Env = taskEnv()
	cmd.Stdin = nil
	var buf limitedBuffer
	buf.max = maxPlanOutput
	var w io.Writer = &buf
	if !quiet {
		w = io.MultiWriter(&buf, logf)
	}
	cmd.Stdout = w
	if withStderr {
		cmd.Stderr = w
	} else {
		cmd.Stderr = logf
	}
	err := cmd.Run()
	code := 0
	if ee, ok := err.(*exec.ExitError); ok {
		code = ee.ExitCode()
	} else if err != nil {
		code = -1
	}
	return buf.b, code, err
}

// runPkgPlan — the simulation (its failure, e.g. an unknown package, is the
// plan's answer, not the task's failure), then the sizes (best effort).
func runPkgPlan(m *TaskMeta, logf *os.File) *TaskResult {
	res := &TaskResult{RequestID: m.RequestID, Type: m.Type, NeedRestart: []string{}, DpkgAudit: []string{}}
	steps := pkgPlanSteps(m)
	if len(steps) != 3 {
		res.ExitCode, res.FailedStep, res.Error = 1, "plan", "invalid plan request"
		return res
	}
	out, code, err := runCaptured(steps[0], nil, logf, false, true)
	if code == -1 {
		res.ExitCode, res.FailedStep, res.Error = 1, steps[0].name, fmt.Sprintf("%s could not run: %v", steps[0].name, err)
		return res
	}
	raw := PlanRaw{Simulation: string(out), SimulationExit: code}
	sim := pkgsearch.ParseSim(raw.Simulation)
	if code == 0 && sim.Error == "" {
		if a := PlanShowArgs(sim); len(a) > 0 {
			// exit 100 if one record is missing: the others are still printed
			if b, c, _ := runCaptured(steps[1], a, logf, true, false); c >= 0 {
				raw.Show = string(b)
			}
		}
		if a := PlanRemovedArgs(sim); len(a) > 0 {
			// dpkg-query: exit 1 = a name unknown to dpkg, the others are printed
			if b, c, _ := runCaptured(steps[2], a, logf, true, false); c == 0 || c == 1 {
				raw.Removed = string(b)
			}
		}
	}
	b, _ := json.Marshal(raw)
	if err := writeExclusive(TaskOutPath(m.RequestID), b, 0o640); err != nil {
		res.ExitCode, res.FailedStep, res.Error = 1, "output", "output: "+err.Error()
		return res
	}
	res.Success = true
	return res
}
