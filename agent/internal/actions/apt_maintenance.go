package actions

// UPD-2d — apt.diagnose (read-only) and apt.repair (configure / fix-broken /
// refresh-index): transient tasks (privhelper apt_repair.go). The agent only
// relays: the lock check, the fix-broken simulation and the critical-package
// refusal happen as root in privhelper.

import (
	"encoding/json"
	"fmt"
)

func init() {
	Register(&AptDiagnoseAction{})
	Register(&AptRepairAction{})
}

// AptRepairOperations — the only operations (privhelper re-validates).
var AptRepairOperations = map[string]bool{"configure": true, "fix-broken": true, "refresh-index": true}

type AptDiagnoseAction struct{}

func (a *AptDiagnoseAction) ID() string                              { return "apt.diagnose" }
func (a *AptDiagnoseAction) Capability() string                      { return "updates" }
func (a *AptDiagnoseAction) Validate(_ map[string]interface{}) error { return nil }
func (a *AptDiagnoseAction) Execute(p map[string]interface{}) (interface{}, error) {
	return a.ExecuteRequest("", p)
}

func (a *AptDiagnoseAction) ExecuteRequest(rid string, _ map[string]interface{}) (interface{}, error) {
	o, err := RunTask(rid, a.ID(), "apt-diagnose", nil)
	if err != nil {
		return nil, err
	}
	return aptDiagnoseAnswer(o, rid)
}

type AptRepairAction struct{}

func (a *AptRepairAction) ID() string         { return "apt.repair" }
func (a *AptRepairAction) Capability() string { return "updates" }

// MaxConfirmedRemovals — privhelper's cap (maxTaskPackages).
const MaxConfirmedRemovals = 50

func (a *AptRepairAction) Validate(p map[string]interface{}) error {
	op, _ := p["operation"].(string)
	if !AptRepairOperations[op] {
		return fmt.Errorf("operation must be configure, fix-broken or refresh-index")
	}
	for k := range p {
		if k != "operation" && !(k == "remove" && op == "fix-broken") {
			return fmt.Errorf("unexpected parameter %q", k)
		}
	}
	_, err := confirmedRemovals(p)
	return err
}

// confirmedRemovals — fix-broken: the removals the operator confirmed
// (`remove`, required, possibly empty). privhelper refuses (PLAN_CHANGED) a
// plan that would remove anything else.
func confirmedRemovals(p map[string]interface{}) ([]string, error) {
	if p["operation"] != "fix-broken" {
		return nil, nil
	}
	raw, ok := p["remove"].([]interface{})
	if !ok {
		if s, isStr := p["remove"].([]string); isStr {
			raw = make([]interface{}, len(s))
			for i, n := range s {
				raw[i] = n
			}
		} else {
			return nil, fmt.Errorf("fix-broken needs 'remove': the confirmed removals (possibly none)")
		}
	}
	if len(raw) > MaxConfirmedRemovals {
		return nil, fmt.Errorf("at most %d confirmed removals", MaxConfirmedRemovals)
	}
	names := make([]string, 0, len(raw))
	for _, v := range raw {
		n, _ := v.(string)
		if !pkgNameRegex.MatchString(n) {
			return nil, fmt.Errorf("invalid package name in 'remove': %q", fmt.Sprint(v))
		}
		names = append(names, n)
	}
	return names, nil
}

func (a *AptRepairAction) Execute(p map[string]interface{}) (interface{}, error) {
	return a.ExecuteRequest("", p)
}

func (a *AptRepairAction) ExecuteRequest(rid string, p map[string]interface{}) (interface{}, error) {
	if err := a.Validate(p); err != nil {
		return nil, err
	}
	op := p["operation"].(string)
	remove, _ := confirmedRemovals(p)
	o, err := RunTask(rid, a.ID(), "apt-repair", append([]string{op}, remove...))
	if err != nil {
		return nil, err
	}
	return aptRepairAnswer(o, rid, op)
}

func aptDiagnoseAnswer(o *TaskOutcome, rid string) (interface{}, error) {
	if !o.Success {
		return nil, fmt.Errorf("apt diagnosis failed: %s", o.Error)
	}
	b, err := readTaskOut(rid)
	if err != nil {
		return nil, fmt.Errorf("apt diagnosis unavailable: %v", err)
	}
	var d map[string]interface{}
	if err := json.Unmarshal(b, &d); err != nil {
		return nil, fmt.Errorf("apt diagnosis unreadable: %v", err)
	}
	return d, nil
}

// aptRepairAnswer — success:false WITH the data (plan, locks, dpkg audit):
// the panel shows why (LOCK_HELD / CRITICAL_REMOVAL are the error prefixes).
func aptRepairAnswer(o *TaskOutcome, rid, op string) (interface{}, error) {
	extra := map[string]interface{}{"operation": op}
	if b, err := readTaskOut(rid); err == nil {
		var out map[string]interface{}
		if json.Unmarshal(b, &out) == nil {
			extra["plan"] = out["plan"]
			extra["locks"] = out["locks"]
		}
	}
	data := taskData(o, extra)
	if o.Success {
		return data, nil
	}
	return nil, &ActionFailure{Msg: o.Error, Data: data}
}
