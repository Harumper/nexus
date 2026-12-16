package actions

// PKG-SEARCH — package.search and package.plan: READ-ONLY.
//   - package.search runs in the agent's own unit as nexus-agent (no sudo, no
//     task, no apt lock): apt-cache search / policy and dpkg-query only read.
//     The candidate version is given for an ABSENT package only (phasing,
//     which apt ignores from this unit, never applies to installing one).
//   - package.plan runs as the pkg-plan transient task (privhelper, as root:
//     the install / remove task's own context, phasing included); in the
//     agent's unit only when the task cannot start ("unit-fallback").
// The parsing is internal/pkgsearch; SAFE-APT's verdict on the plan is
// privhelper's own (PlanSimArgv / PlanVerdict: the plan shown is the
// simulation of the step the task runs).

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/nexus/agent/internal/collector"
	"github.com/nexus/agent/internal/pkgsearch"
	"github.com/nexus/agent/internal/privhelper"
)

func init() {
	Register(&PackageSearchAction{})
	Register(&PackagePlanAction{})
}

// seams for the tests
var (
	pkgCmdTimeout = 30 * time.Second
	aptCacheBin   = "/usr/bin/apt-cache"
	dpkgQueryBin  = "/usr/bin/dpkg-query"
	// the files whose mtime is "the last apt-get update": apt refreshes
	// lists/partial on every update (even when nothing changed — the list files
	// keep the server's date), Ubuntu's hook touches update-success-stamp
	aptIndexStamps = []string{"/var/lib/apt/lists/partial", "/var/lib/apt/periodic/update-success-stamp"}
	pkgRunner      = runReadCmd
)

// runReadCmd — one fixed read command (C locale inherited from the agent),
// stdout returned; an exit code ≠ 0 is returned with the output (dpkg-query
// says 1 for an unknown name and still prints the known ones).
func runReadCmd(argv ...string) (string, int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), pkgCmdTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	err := cmd.Run()
	if ctx.Err() != nil {
		return "", -1, fmt.Errorf("%s: timed out after %s", filepath.Base(argv[0]), pkgCmdTimeout)
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return out.String() + errb.String(), ee.ExitCode(), nil
	}
	if err != nil {
		return "", -1, err
	}
	return out.String() + errb.String(), 0, nil
}

func requireApt() error {
	if pm := detectPM(); pm != collector.PMApt {
		return fmt.Errorf("UNSUPPORTED: package search needs apt (found %q)", pm)
	}
	return nil
}

// aptIndexUpdatedAt — the newest mtime of aptIndexStamps, RFC 3339 UTC; ""
// when none exists (no apt-get update ever ran).
func aptIndexUpdatedAt() string {
	var t time.Time
	for _, p := range aptIndexStamps {
		if fi, err := os.Stat(p); err == nil && fi.ModTime().After(t) {
			t = fi.ModTime()
		}
	}
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

// ---- package.search --------------------------------------------------------

type PackageSearchAction struct{}

func (a *PackageSearchAction) ID() string         { return "package.search" }
func (a *PackageSearchAction) Capability() string { return "packages" }

func (a *PackageSearchAction) Validate(params map[string]interface{}) error {
	q, ok := params["query"].(string)
	if !ok {
		return fmt.Errorf("required parameter 'query' missing")
	}
	_, err := pkgsearch.NormalizeQuery(q)
	return err
}

func (a *PackageSearchAction) Execute(params map[string]interface{}) (interface{}, error) {
	q, err := pkgsearch.NormalizeQuery(fmt.Sprint(params["query"]))
	if err != nil {
		return nil, err
	}
	if err := requireApt(); err != nil {
		return nil, err
	}
	out, rc, err := pkgRunner(aptCacheBin, "search", "--names-only", pkgsearch.EscapeRegex(q))
	if err != nil {
		return nil, fmt.Errorf("apt-cache search: %v", err)
	}
	if rc != 0 {
		return nil, fmt.Errorf("apt-cache search failed (exit %d): %s", rc, lastLine(out))
	}
	kept := pkgsearch.Kept(q, out)
	statusOut, policyOut := "", ""
	if len(kept) > 0 {
		names := make([]string, len(kept))
		for i, h := range kept {
			names[i] = h.Name
		}
		// dpkg-query: exit 1 = some names unknown to dpkg (never installed): normal
		if statusOut, rc, err = pkgRunner(append([]string{dpkgQueryBin, "-W", pkgsearch.StatusFormat, "--"}, names...)...); err != nil || rc > 1 {
			return nil, fmt.Errorf("dpkg-query failed (exit %d): %v %s", rc, err, lastLine(statusOut))
		}
		if policyOut, rc, err = pkgRunner(append([]string{aptCacheBin, "policy", "--"}, names...)...); err != nil || rc != 0 {
			return nil, fmt.Errorf("apt-cache policy failed (exit %d): %v %s", rc, err, lastLine(policyOut))
		}
	}
	return pkgsearch.Build(q, out, statusOut, policyOut, aptIndexUpdatedAt()), nil
}

// ---- package.plan ----------------------------------------------------------

type PackagePlanAction struct{}

func (a *PackagePlanAction) ID() string         { return "package.plan" }
func (a *PackagePlanAction) Capability() string { return "packages" }

func (a *PackagePlanAction) Validate(params map[string]interface{}) error {
	op, _ := params["operation"].(string)
	if op != "install" && op != "remove" {
		return fmt.Errorf("'operation' must be install or remove")
	}
	name, ok := params["package"].(string)
	if !ok {
		return fmt.Errorf("required parameter 'package' missing")
	}
	if err := validPackageName(name); err != nil {
		return err
	}
	if privhelper.PlanSimArgv(op, name) == nil {
		return fmt.Errorf("invalid package name: %s", name)
	}
	return nil
}

// Plan — the answer: what apt would do, and whether Nexus would run it.
type Plan struct {
	Operation string                  `json:"operation"`
	Package   string                  `json:"package"`
	OK        bool                    `json:"ok"`              // the simulation succeeded
	Error     string                  `json:"error,omitempty"` // apt's E: line
	Nothing   bool                    `json:"nothing_to_do"`   // already installed / not installed
	Target    *pkgsearch.PlanPackage  `json:"target,omitempty"`
	Install   []pkgsearch.PlanPackage `json:"install"` // incl. the target, upgrades have `from`
	Remove    []pkgsearch.PlanPackage `json:"remove"`
	// SAFE-APT: refused = the task would stop before running anything
	Refused         []string `json:"refused"`
	RefusalCode     string   `json:"refusal_code,omitempty"` // CRITICAL_REMOVAL
	DownloadBytes   int64    `json:"download_bytes"`
	InstalledDelta  int64    `json:"installed_delta_kib"` // + installs − removals
	IndexUpdatedAt  string   `json:"index_updated_at"`
	SimulationError string   `json:"simulation_error,omitempty"`
	// "task" (pkg-plan, as root: the task's own context) | "unit-fallback"
	Execution string `json:"execution"`
}

func (a *PackagePlanAction) Execute(params map[string]interface{}) (interface{}, error) {
	return a.ExecuteRequest("", params)
}

// ExecuteRequest — the plan is computed by the pkg-plan transient task (as
// root, like the install / remove task: apt applies phasing only there).
// Only when that task cannot be started, the agent runs the same commands in
// its own unit — answer marked execution "unit-fallback" (apt ignores phasing
// there: an upgrade of an installed dependency may differ from the task's).
func (a *PackagePlanAction) ExecuteRequest(rid string, params map[string]interface{}) (interface{}, error) {
	op, _ := params["operation"].(string)
	name, _ := params["package"].(string)
	if privhelper.PlanSimArgv(op, name) == nil {
		return nil, fmt.Errorf("invalid plan request")
	}
	if err := requireApt(); err != nil {
		return nil, err
	}
	if taskIDRe.MatchString(rid) {
		o, err := RunTask(rid, a.ID(), "pkg-plan", []string{op, name})
		if err == nil {
			return planTaskAnswer(o, rid, op, name)
		}
		log.Printf("[Packages] pkg-plan task not started (%v): plan computed in the agent's unit", err)
	}
	raw, err := inUnitPlanRaw(op, name)
	if err != nil {
		return nil, err
	}
	return buildPlan(op, name, raw, PlanExecUnitFallback), nil
}

// Plan.Execution values.
const (
	PlanExecTask         = "task"
	PlanExecUnitFallback = "unit-fallback"
)

func planTaskAnswer(o *TaskOutcome, rid, op, name string) (interface{}, error) {
	if !o.Success {
		msg := o.Error
		if msg == "" {
			msg = "the plan task failed"
		}
		return nil, fmt.Errorf("package plan: %s", msg)
	}
	b, err := readTaskOut(rid)
	if err != nil {
		return nil, fmt.Errorf("package plan output unavailable: %v", err)
	}
	var raw privhelper.PlanRaw
	if err := json.Unmarshal(b, &raw); err != nil {
		return nil, fmt.Errorf("package plan output unreadable: %v", err)
	}
	return buildPlan(op, name, raw, PlanExecTask), nil
}

// inUnitPlanRaw — the fallback: the task's commands, run by the agent.
func inUnitPlanRaw(op, name string) (privhelper.PlanRaw, error) {
	out, rc, err := pkgRunner(privhelper.PlanSimArgv(op, name)...)
	if err != nil {
		return privhelper.PlanRaw{}, fmt.Errorf("apt-get -s %s: %v", op, err)
	}
	raw := privhelper.PlanRaw{Simulation: out, SimulationExit: rc}
	sim := pkgsearch.ParseSim(out)
	if rc == 0 && sim.Error == "" {
		if args := privhelper.PlanShowArgs(sim); len(args) > 0 {
			if show, c, err := pkgRunner(append([]string{aptCacheBin, "show", "--"}, args...)...); err == nil && c >= 0 {
				raw.Show = show
			}
		}
		if args := privhelper.PlanRemovedArgs(sim); len(args) > 0 {
			if q, c, err := pkgRunner(append([]string{dpkgQueryBin, "-W", pkgsearch.RemovedSizeFormat, "--"}, args...)...); err == nil && c <= 1 {
				raw.Removed = q
			}
		}
	}
	return raw, nil
}

// buildPlan — the answer from the raw outputs (task or fallback alike).
func buildPlan(op, name string, raw privhelper.PlanRaw, execution string) Plan {
	out, rc := raw.Simulation, raw.SimulationExit
	sim := pkgsearch.ParseSim(out)
	p := Plan{Operation: op, Package: name, OK: rc == 0 && sim.Error == "", Error: sim.Error,
		Install: sim.Install, Remove: sim.Remove, Refused: []string{}, IndexUpdatedAt: aptIndexUpdatedAt(), Execution: execution}
	if !p.OK {
		if p.Error == "" {
			p.Error = fmt.Sprintf("apt-get -s %s exited %d: %s", op, rc, lastLine(out))
		}
		p.SimulationError = p.Error
		p.Install, p.Remove = []pkgsearch.PlanPackage{}, []pkgsearch.PlanPackage{}
		return p
	}
	refused, critical := privhelper.PlanVerdict(op, name, out, privhelper.KernelRelease())
	p.Refused = refused
	if len(refused) > 0 {
		p.RefusalCode = "CRITICAL_REMOVAL"
	}
	crit := map[string]bool{}
	for _, c := range critical {
		crit[c] = true
	}
	p.Nothing = sim.AlreadyDone && len(sim.Install) == 0 && len(sim.Remove) == 0

	// sizes (best effort): the versions the plan installs, what it removes
	sz := pkgsearch.ParseShow(raw.Show)
	for i := range p.Install {
		if s, ok := sz[p.Install[i].Name]; ok {
			p.Install[i].Size, p.Install[i].ISizeKiB = s.Size, s.ISizeKiB
			p.DownloadBytes += s.Size
			p.InstalledDelta += s.ISizeKiB
		}
	}
	rs := pkgsearch.ParseRemovedSizes(raw.Removed)
	for i := range p.Remove {
		p.Remove[i].ISizeKiB = rs[p.Remove[i].Name]
		p.InstalledDelta -= rs[p.Remove[i].Name]
		p.Remove[i].Critical = crit[p.Remove[i].Name]
	}
	for i := range p.Install {
		if p.Install[i].Name == name {
			t := p.Install[i]
			p.Target = &t
		}
	}
	if p.Target == nil && op == "remove" {
		for i := range p.Remove {
			if p.Remove[i].Name == name {
				t := p.Remove[i]
				p.Target = &t
			}
		}
	}
	return p
}
