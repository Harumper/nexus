package privhelper

// UPD-2e — the services needrestart lists after an update:
//   - every needrestart scan (after an apt task, after a restart) is written
//     to the state file (needrestart.StatePath, this boot's id): the agent
//     reports it in its heartbeat and its task answers;
//   - svc-restart <unit>… restarts ONLY what needrestart lists NOW and Nexus
//     may restart (needrestart.DeferReason == ""): a deferred or protected
//     unit is refused before anything runs; a unit needrestart no longer
//     lists is skipped (nothing to do). Fixed argv: systemctl restart <unit>.

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/nexus/agent/internal/needrestart"
)

var (
	needrestartBin = "/usr/sbin/needrestart"
	systemctlBin   = "/usr/bin/systemctl"
)

// needrestartStatePath — needrestart.StatePath (taskStateDir moves in tests).
func needrestartStatePath() string { return filepath.Join(taskStateDir, "needrestart.json") }

// scanNeedrestart runs `needrestart -b -r l` (list only, never restarts).
// ok=false when needrestart is not installed.
func scanNeedrestart(logf *os.File) (needrestart.Scan, bool) {
	if !fileExecutable(needrestartBin) {
		return needrestart.Scan{Services: []string{}}, false
	}
	cmd := exec.Command(needrestartBin, "-b", "-r", "l")
	cmd.Env = taskEnv()
	out, _ := cmd.Output()
	s := needrestart.Parse(out)
	if len(s.Services) > 0 {
		fmt.Fprintf(logf, "[nexus-task] needrestart: %s\n", strings.Join(s.Services, " "))
	}
	if s.Kernel {
		fmt.Fprintf(logf, "[nexus-task] needrestart: kernel %s running, %s installed — reboot needed\n", s.KernelRunning, s.KernelExpected)
	}
	return s, true
}

// recordNeedrestart scans, writes the state (replacing the previous one) and
// returns it.
func recordNeedrestart(rid string, logf *os.File) needrestart.State {
	scan, ok := scanNeedrestart(logf)
	restartable, deferred := needrestart.Classify(scan.Services)
	st := needrestart.State{
		BootID: needrestart.BootID(), RequestID: rid, At: time.Now().UTC().Format(time.RFC3339),
		Available: ok, Services: restartable, Deferred: deferred,
		Kernel: scan.Kernel, KernelRunning: scan.KernelRunning, KernelExpected: scan.KernelExpected,
	}
	if len(deferred) > 0 {
		names := make([]string, len(deferred))
		for i, d := range deferred {
			names[i] = d.Unit + " (" + d.Reason + ")"
		}
		fmt.Fprintf(logf, "[nexus-task] restarted only by a reboot: %s\n", strings.Join(names, ", "))
	}
	if err := writeState(st); err != nil {
		fmt.Fprintf(logf, "[nexus-task] needrestart state not written: %v\n", err)
	}
	return st
}

// writeState: a fresh exclusive file, then renamed over the previous state
// (the directory is root-owned: nothing else can be swapped in).
func writeState(st needrestart.State) error {
	b, err := json.Marshal(st)
	if err != nil {
		return err
	}
	final := needrestartStatePath()
	tmp := final + ".tmp." + st.RequestID + "." + strconv.Itoa(os.Getpid())
	if err := writeExclusive(tmp, b, 0o640); err != nil {
		return err
	}
	if err := os.Rename(tmp, final); err != nil {
		os.Remove(tmp)
		return err
	}
	return nil
}

// needrestartServices — after an apt task: the state recorded, the
// restartable services returned (TaskResult.NeedRestart).
func needrestartServices(rid string, logf *os.File) []string {
	return recordNeedrestart(rid, logf).Services
}

// validateUnits — svc-restart's arguments (validateTask): 1..MaxUnits
// `.service` units Nexus may restart, no duplicate.
func validateUnits(args []string) ([]string, error) {
	if len(args) < 1 || len(args) > needrestart.MaxUnits {
		return nil, fmt.Errorf("task: svc-restart takes 1 to %d units", needrestart.MaxUnits)
	}
	seen := map[string]bool{}
	units := []string{}
	for _, u := range args {
		if !needrestart.UnitRe.MatchString(u) || !svcUnitRe.MatchString(u) {
			return nil, fmt.Errorf("task: invalid unit: %q", u)
		}
		if r := needrestart.DeferReason(u); r != "" {
			return nil, fmt.Errorf("REFUSED_UNIT: %s is never restarted by Nexus (%s) — a reboot will", u, r)
		}
		if !seen[u] {
			seen[u] = true
			units = append(units, u)
		}
	}
	return units, nil
}

func svcRestartSteps(m *TaskMeta) []taskStep {
	st := make([]taskStep, 0, len(m.Units))
	for _, u := range m.Units {
		st = append(st, taskStep{name: "systemctl restart " + u, argv: []string{systemctlBin, "restart", u}})
	}
	return st
}

// SvcRestartOutput — svc-restart's .out (JSON).
type SvcRestartOutput struct {
	Restarted []string          `json:"restarted"`
	Failed    []UnitFailure     `json:"failed"`
	Skipped   []string          `json:"skipped"` // no longer listed by needrestart
	State     needrestart.State `json:"needrestart_state"`
}

type UnitFailure struct {
	Unit  string `json:"unit"`
	Error string `json:"error"`
}

func runSvcRestart(m *TaskMeta, logf *os.File) *TaskResult {
	res := &TaskResult{RequestID: m.RequestID, Type: m.Type, NeedRestart: []string{}, DpkgAudit: []string{}}
	out := SvcRestartOutput{Restarted: []string{}, Failed: []UnitFailure{}, Skipped: []string{}}
	finish := func() *TaskResult {
		b, _ := json.Marshal(out)
		if err := writeExclusive(TaskOutPath(m.RequestID), b, 0o640); err != nil && res.Success {
			res.Success, res.FailedStep, res.ExitCode, res.Error = false, "output", 1, "output: "+err.Error()
		}
		return res
	}
	// defense in depth: the units were validated at launch, again here
	if _, err := validateUnits(m.Units); err != nil {
		res.FailedStep, res.ExitCode, res.Error = "validate", 1, err.Error()
		return finish()
	}
	scan, ok := scanNeedrestart(logf)
	if !ok {
		res.FailedStep, res.ExitCode, res.Error = "needrestart", 1, "NEEDRESTART_MISSING: needrestart is not installed — nothing restarted"
		return finish()
	}
	listed := map[string]bool{}
	for _, s := range scan.Services {
		listed[s] = true
	}
	for _, st := range svcRestartSteps(m) {
		u := st.argv[len(st.argv)-1]
		if !listed[u] {
			fmt.Fprintf(logf, "[nexus-task] skip: %s (needrestart no longer lists it)\n", u)
			out.Skipped = append(out.Skipped, u)
			continue
		}
		if o, code, err := runCapture(logf, st); err != nil {
			out.Failed = append(out.Failed, UnitFailure{Unit: u, Error: fmt.Sprintf("exit %d: %s", code, lastLines(o, 2))})
			continue
		}
		out.Restarted = append(out.Restarted, u)
	}
	out.State = recordNeedrestart(m.RequestID, logf)
	res.NeedRestart = out.State.Services
	res.Success = len(out.Failed) == 0
	if !res.Success {
		names := make([]string, len(out.Failed))
		for i, f := range out.Failed {
			names[i] = f.Unit
		}
		res.FailedStep, res.ExitCode, res.Error = "systemctl restart", 1, "RESTART_FAILED: "+strings.Join(names, ", ")
	}
	return finish()
}
