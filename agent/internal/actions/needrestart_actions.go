package actions

// UPD-2e — system.restart_outdated_services: restarts services needrestart
// lists, as the svc-restart transient task (privhelper svc_restart.go). The
// agent only validates the shape: privhelper restarts only what needrestart
// lists NOW and refuses a unit Nexus never restarts (protected / system /
// network / containers / desktop → the next reboot).

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"github.com/nexus/agent/internal/needrestart"
)

func init() {
	Register(&RestartOutdatedServicesAction{})
}

// needrestartStatePath — needrestart.StatePath (TaskStateDir moves in tests).
func needrestartStatePath() string {
	return filepath.Join(TaskStateDir, filepath.Base(needrestart.StatePath))
}

// ReadNeedrestartState — this boot's last needrestart scan, nil if none (or
// another boot's, or unreadable).
func ReadNeedrestartState() *needrestart.State {
	s, err := needrestart.Read(needrestartStatePath())
	if err != nil {
		return nil
	}
	return s
}

// needrestartStateOf — the state when THIS task wrote it.
func needrestartStateOf(rid string) *needrestart.State {
	if rid == "" {
		return nil
	}
	if s := ReadNeedrestartState(); s != nil && s.RequestID == rid {
		return s
	}
	return nil
}

type RestartOutdatedServicesAction struct{}

func (a *RestartOutdatedServicesAction) ID() string         { return "system.restart_outdated_services" }
func (a *RestartOutdatedServicesAction) Capability() string { return "updates" }

func (a *RestartOutdatedServicesAction) Validate(p map[string]interface{}) error {
	_, err := outdatedUnits(p)
	return err
}

func outdatedUnits(p map[string]interface{}) ([]string, error) {
	for k := range p {
		if k != "units" {
			return nil, fmt.Errorf("unexpected parameter %q", k)
		}
	}
	raw, ok := p["units"].([]interface{})
	if !ok {
		if s, isStr := p["units"].([]string); isStr {
			for _, u := range s {
				raw = append(raw, u)
			}
		} else {
			return nil, fmt.Errorf("'units' (a list of services) is required")
		}
	}
	if len(raw) < 1 || len(raw) > needrestart.MaxUnits {
		return nil, fmt.Errorf("1 to %d units", needrestart.MaxUnits)
	}
	units := make([]string, 0, len(raw))
	for _, v := range raw {
		u, _ := v.(string)
		if !needrestart.UnitRe.MatchString(u) {
			return nil, fmt.Errorf("invalid unit: %q", fmt.Sprint(v))
		}
		if r := needrestart.DeferReason(u); r != "" {
			return nil, fmt.Errorf("REFUSED_UNIT: %s is never restarted by Nexus (%s) — a reboot will", u, r)
		}
		units = append(units, u)
	}
	return units, nil
}

func (a *RestartOutdatedServicesAction) Execute(p map[string]interface{}) (interface{}, error) {
	return a.ExecuteRequest("", p)
}

func (a *RestartOutdatedServicesAction) ExecuteRequest(rid string, p map[string]interface{}) (interface{}, error) {
	units, err := outdatedUnits(p)
	if err != nil {
		return nil, err
	}
	o, err := RunTask(rid, a.ID(), "svc-restart", units)
	if err != nil {
		return nil, err
	}
	return svcRestartAnswer(o, rid)
}

// svcRestartAnswer — restarted / failed / skipped + the state after; a
// failure (RESTART_FAILED, REFUSED_UNIT, NEEDRESTART_MISSING) carries the data.
func svcRestartAnswer(o *TaskOutcome, rid string) (interface{}, error) {
	extra := map[string]interface{}{}
	if b, err := readTaskOut(rid); err == nil {
		var out map[string]interface{}
		if json.Unmarshal(b, &out) == nil {
			for _, k := range []string{"restarted", "failed", "skipped", "needrestart_state"} {
				extra[k] = out[k]
			}
		}
	}
	data := taskData(o, extra)
	if o.Success {
		return data, nil
	}
	return nil, &ActionFailure{Msg: o.Error, Data: data}
}

// Reboot reasons (heartbeat `reboot_reasons`).
const (
	RebootReasonSystem   = "system"   // /var/run/reboot-required (the distribution says so)
	RebootReasonKernel   = "kernel"   // needrestart: a newer kernel is installed
	RebootReasonServices = "services" // needrestart: services only a reboot refreshes
)

// RebootStatus — the heartbeat's reboot_required, its reasons, and this
// boot's needrestart state (nil if none).
func RebootStatus(rebootFiles []string) (bool, []string, *needrestart.State) {
	reasons := []string{}
	for _, p := range rebootFiles {
		if _, err := os.Stat(p); err == nil {
			reasons = append(reasons, RebootReasonSystem)
			break
		}
	}
	s := ReadNeedrestartState()
	if s != nil {
		if s.Kernel {
			reasons = append(reasons, RebootReasonKernel)
		}
		if len(s.Deferred) > 0 {
			reasons = append(reasons, RebootReasonServices)
		}
	}
	return len(reasons) > 0, reasons, s
}
