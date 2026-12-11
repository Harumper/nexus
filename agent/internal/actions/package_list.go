package actions

import (
	"encoding/json"
	"fmt"
	"log"
	"strings"

	"github.com/nexus/agent/internal/aptcheck"
	"github.com/nexus/agent/internal/collector"
)

func init() { Register(&PackageListAction{}) }

// seams for the tests
var (
	detectPM       = collector.DetectPackageManager
	aptCheckInUnit = collector.AptCheckInUnit
)

type PackageListAction struct{}

func (a *PackageListAction) ID() string         { return "system.package_list" }
func (a *PackageListAction) Capability() string { return "updates" }

func (a *PackageListAction) Validate(params map[string]interface{}) error {
	return nil
}

func (a *PackageListAction) Execute(params map[string]interface{}) (interface{}, error) {
	return a.ExecuteRequest("", params)
}

// ExecuteRequest — UPD-2c: on apt, the list comes from the `apt-check`
// transient task (privhelper, as root, in the same environment as the update
// itself — phasing and holds as `apt-get upgrade` sees them). The agent's own
// commands are only the fallback when the task cannot start (old sudoers);
// both give the same answer, built by aptcheck.Build.
func (a *PackageListAction) ExecuteRequest(rid string, _ map[string]interface{}) (interface{}, error) {
	pm := detectPM()
	if pm == collector.PMUnknown {
		return nil, fmt.Errorf("no supported package manager found")
	}
	if pm == collector.PMApt {
		if taskIDRe.MatchString(rid) {
			o, err := RunTask(rid, a.ID(), "apt-check", nil)
			if err == nil {
				return aptCheckTaskAnswer(o, rid)
			}
			log.Printf("[Updates] apt-check task not started (%v): falling back to the in-unit list", err)
		}
		raw, err := aptCheckInUnit()
		if err != nil {
			return nil, fmt.Errorf("failed to list pending updates: %w", err)
		}
		// UPD-2c — from the agent's own unit, apt does NOT apply phasing (seen
		// in production: 15 Inst in the unit, 0 in the transient task): the
		// answer says so, the Updates panel warns.
		return aptCheckAnswer(aptcheck.Build(raw), ExecutionUnitFallback), nil
	}
	updates, err := collector.ListPendingUpdates(pm)
	if err != nil {
		return nil, fmt.Errorf("failed to list pending updates: %w", err)
	}
	security := 0
	for _, u := range updates {
		if u.SecurityUpdate {
			security++
		}
	}
	return map[string]interface{}{
		"package_manager":  string(pm),
		"total_updates":    len(updates),
		"security_updates": security,
		"deferred_updates": 0,
		"packages":         updates,
		// dnf/yum: no simulation, nothing is told apart
		"simulation_ok": false,
		"execution":     "agent-unit",
	}, nil
}

// ExecutionUnitFallback — the check ran in the agent's unit (the apt-check
// task could not start): phased updates may show as installable.
const ExecutionUnitFallback = "unit-fallback"

func aptCheckTaskAnswer(o *TaskOutcome, rid string) (interface{}, error) {
	if !o.Success {
		msg := o.Error
		if l := lastLine(o.Output); l != "" && !strings.Contains(msg, l) {
			msg += ": " + l
		}
		return nil, fmt.Errorf("failed to list pending updates: %s", msg)
	}
	b, err := readTaskOut(rid)
	if err != nil {
		return nil, fmt.Errorf("update list unavailable: %v", err)
	}
	var raw aptcheck.Raw
	if err := json.Unmarshal(b, &raw); err != nil {
		return nil, fmt.Errorf("update list unreadable: %v", err)
	}
	return aptCheckAnswer(aptcheck.Build(raw), "task"), nil
}

// aptCheckAnswer — the JSON the backend reads (package-check.ts): the fields
// it has always read, plus the reasons, the holds and the simulation state.
func aptCheckAnswer(r aptcheck.Result, execution string) map[string]interface{} {
	d := map[string]interface{}{
		"package_manager":  "apt",
		"total_updates":    len(r.Packages),
		"security_updates": r.Security,
		"deferred_updates": r.Deferred,
		"deferred_by":      r.DeferredBy,
		"packages":         r.Packages,
		"apt_holds":        r.Holds,
		"simulation_ok":    r.SimulationOK,
		"execution":        execution,
	}
	if r.SimulationError != "" {
		d["simulation_error"] = r.SimulationError
	}
	if r.HoldsError != "" {
		d["holds_error"] = r.HoldsError
	}
	return d
}
