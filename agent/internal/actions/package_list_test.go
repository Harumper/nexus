package actions

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/nexus/agent/internal/aptcheck"
	"github.com/nexus/agent/internal/collector"
)

// UPD-2c — the list check's answer, from the apt-check task's raw outputs.

func TestAptCheckTaskAnswer_ReasonsAndSimulationState(t *testing.T) {
	dir := withTaskState(t)
	raw := aptcheck.Raw{
		Upgradable: "Listing...\ngpgv/noble-updates 2 amd64 [upgradable from: 1]\nlibc-bin/noble-security 2 amd64 [upgradable from: 1]\ntar/noble-security 2 amd64 [upgradable from: 1]\n",
		Simulation: "The following upgrades have been deferred due to phasing:\n  gpgv\nThe following packages have been kept back:\n  libc-bin\nInst tar [1] (2 x [amd64])\n",
		Holds:      "libc-bin\n",
		Policy:     "gpgv:\n  Installed: 1\n  Candidate: 2\n  Version table:\n     2 500 (phased 30%)\n *** 1 100\n",
	}
	b, _ := json.Marshal(raw)
	os.WriteFile(filepath.Join(dir, auditRID+".out"), b, 0o600)
	d, err := aptCheckTaskAnswer(&TaskOutcome{TaskResult: TaskResult{Success: true}}, auditRID)
	if err != nil {
		t.Fatal(err)
	}
	m := d.(map[string]interface{})
	if m["total_updates"] != 3 || m["deferred_updates"] != 2 || m["security_updates"] != 1 || m["simulation_ok"] != true || m["execution"] != "task" {
		t.Fatalf("%+v", m)
	}
	by := m["deferred_by"].(map[string]int)
	if by["phased"] != 1 || by["held"] != 1 || by["kept_back"] != 0 {
		t.Fatalf("deferred_by %+v", by)
	}
	pk := m["packages"].([]aptcheck.Package)
	if pk[0].DeferredReason != "phased" || *pk[0].PhasedPercent != 30 || pk[1].DeferredReason != "held" || pk[2].Deferred {
		t.Fatalf("%+v", pk)
	}
	if _, ok := m["simulation_error"]; ok {
		t.Fatal("no simulation_error when it worked")
	}
}

func TestAptCheckTaskAnswer_FailuresAreErrors(t *testing.T) {
	dir := withTaskState(t)
	if _, err := aptCheckTaskAnswer(&TaskOutcome{TaskResult: TaskResult{Error: "apt-get update failed: exit status 100"}, Output: "E: Release file expired"}, auditRID); err == nil || !strings.Contains(err.Error(), "Release file expired") {
		t.Fatalf("failed task: %v", err)
	}
	if _, err := aptCheckTaskAnswer(&TaskOutcome{TaskResult: TaskResult{Success: true}}, auditRID); err == nil {
		t.Fatal("missing output must be an error")
	}
	b, _ := json.Marshal(aptcheck.Raw{Upgradable: "x/y 2 amd64 [upgradable from: 1]\n", SimulationError: "apt-get -s upgrade failed: exit status 100"})
	os.WriteFile(filepath.Join(dir, auditRID+".out"), b, 0o600)
	d, err := aptCheckTaskAnswer(&TaskOutcome{TaskResult: TaskResult{Success: true}}, auditRID)
	if err != nil {
		t.Fatal(err)
	}
	m := d.(map[string]interface{})
	if m["simulation_ok"] != false || m["simulation_error"] == nil || m["deferred_updates"] != 0 {
		t.Fatalf("a failed simulation is in the answer: %+v", m)
	}
}

func TestAptCheck_TaskWiring(t *testing.T) {
	m := TaskMeta{Type: "apt-check", RequestID: auditRID}
	if taskActionID(m) != "system.package_list" {
		t.Fatal("apt-check answers for system.package_list")
	}
	if optsFor("apt-check").quiet {
		t.Fatal("the check's lines go to its task journal")
	}
	p := aptCheckPercent()
	if p("Hit:1 http://x") != 5 || p("[nexus-task] run: apt-get -s upgrade") != 70 || p("Inst foo") != 70 {
		t.Fatal("percent from the step markers")
	}
}

// UPD-2c — the task cannot start (old sudoers): the in-unit check answers,
// marked unit-fallback (apt does not apply phasing from the agent's unit).
func TestPackageList_UnitFallbackIsMarked(t *testing.T) {
	withTaskState(t)
	savedL, savedD, savedA := launchTaskCmd, detectPM, aptCheckInUnit
	t.Cleanup(func() { launchTaskCmd, detectPM, aptCheckInUnit = savedL, savedD, savedA })
	launchTaskCmd = func(string, string, []string) ([]byte, error) {
		return []byte("sudo: a password is required"), os.ErrPermission
	}
	detectPM = func() collector.PackageManager { return collector.PMApt }
	aptCheckInUnit = func() (aptcheck.Raw, error) {
		return aptcheck.Raw{Upgradable: "gpgv/noble-updates 2 amd64 [upgradable from: 1]\n", Simulation: "Inst gpgv [1] (2 x [amd64])\n"}, nil
	}
	d, err := (&PackageListAction{}).ExecuteRequest(auditRID, nil)
	if err != nil {
		t.Fatal(err)
	}
	m := d.(map[string]interface{})
	if m["execution"] != ExecutionUnitFallback || m["total_updates"] != 1 {
		t.Fatalf("%+v", m)
	}
}
