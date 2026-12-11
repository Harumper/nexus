package actions

import (
	"fmt"
	"log"

	"github.com/nexus/agent/internal/collector"
)

func init() {
	Register(&SystemUpdateAction{})
	Register(&SystemUpdateSecurityAction{})
}

// ProgressCallback is called for each output line (agent self-upgrade).
type ProgressCallback func(line string, percent int)

// BUGS-R0 3b — the system update runs as a TRANSIENT UNIT (privhelper task
// apt-upgrade / apt-security): outside the agent's sandbox (BUG 3: EXDEV on
// base-files) and cgroup (an agent restart no longer kills dpkg). Every
// progress line carries the request id (OnTaskProgress); the top-level
// success is apt's real outcome; needrestart's list and dpkg --audit come back
// in the data.

type SystemUpdateAction struct{}

func (a *SystemUpdateAction) ID() string                                   { return "system.update" }
func (a *SystemUpdateAction) Capability() string                           { return "updates" }
func (a *SystemUpdateAction) Validate(params map[string]interface{}) error { return nil }
func (a *SystemUpdateAction) Execute(params map[string]interface{}) (interface{}, error) {
	return a.ExecuteRequest("", params)
}
func (a *SystemUpdateAction) ExecuteRequest(rid string, _ map[string]interface{}) (interface{}, error) {
	return runUpdate(rid, a.ID(), "apt-upgrade")
}

type SystemUpdateSecurityAction struct{}

func (a *SystemUpdateSecurityAction) ID() string                                   { return "system.update_security" }
func (a *SystemUpdateSecurityAction) Capability() string                           { return "updates" }
func (a *SystemUpdateSecurityAction) Validate(params map[string]interface{}) error { return nil }
func (a *SystemUpdateSecurityAction) Execute(params map[string]interface{}) (interface{}, error) {
	return a.ExecuteRequest("", params)
}
func (a *SystemUpdateSecurityAction) ExecuteRequest(rid string, _ map[string]interface{}) (interface{}, error) {
	return runUpdate(rid, a.ID(), "apt-security")
}

func runUpdate(rid, actionID, typ string) (interface{}, error) {
	// INSTALL-4c: Debian/Ubuntu only (apt).
	if pm := collector.DetectPackageManager(); pm != collector.PMApt {
		return nil, fmt.Errorf("unsupported package manager: %s (the Nexus agent supports Debian/Ubuntu, apt)", pm)
	}
	log.Printf("[Update] %s (%s) as a transient task", actionID, rid)
	if OnTaskProgress != nil {
		OnTaskProgress(rid, actionID, "Starting the update (transient unit nexus-task-"+rid+")…", 5, NoOffset)
	}
	o, err := RunTask(rid, actionID, typ, nil)
	if err != nil {
		return nil, err
	}
	return updateAnswer(o)
}
