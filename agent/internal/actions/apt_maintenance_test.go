package actions

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// UPD-2d — the agent side of apt.diagnose / apt.repair.

func TestAptRepair_Validate(t *testing.T) {
	a := &AptRepairAction{}
	big := make([]interface{}, MaxConfirmedRemovals+1)
	for i := range big {
		big[i] = "p"
	}
	for _, p := range []map[string]interface{}{{}, {"operation": "purge"}, {"operation": 3}, {"operation": "configure", "packages": []string{"x"}},
		{"operation": "configure", "remove": []interface{}{}}, {"operation": "fix-broken"}, {"operation": "fix-broken", "remove": "nginx"},
		{"operation": "fix-broken", "remove": []interface{}{"-y"}}, {"operation": "fix-broken", "remove": []interface{}{3}},
		{"operation": "fix-broken", "remove": big}} {
		if a.Validate(p) == nil {
			t.Fatalf("accepted %v", p)
		}
	}
	for _, p := range []map[string]interface{}{{"operation": "configure"}, {"operation": "refresh-index"},
		{"operation": "fix-broken", "remove": []interface{}{}}, {"operation": "fix-broken", "remove": []interface{}{"nexus-broken", "libfoo1"}}} {
		if err := a.Validate(p); err != nil {
			t.Fatal(err)
		}
	}
}

func TestAptMaintenance_TaskWiring(t *testing.T) {
	if taskActionID(TaskMeta{Type: "apt-diagnose"}) != "apt.diagnose" || taskActionID(TaskMeta{Type: "apt-repair", Target: "configure"}) != "apt.repair" {
		t.Fatal("task → action")
	}
	saved := launchTaskCmd
	t.Cleanup(func() { launchTaskCmd = saved })
	var got []string
	launchTaskCmd = func(typ, rid string, args []string) ([]byte, error) {
		got = append([]string{typ}, args...)
		return []byte("sudo: a password is required"), os.ErrPermission
	}
	_, err := (&AptRepairAction{}).ExecuteRequest(auditRID, map[string]interface{}{"operation": "fix-broken", "remove": []interface{}{"nexus-broken", "libfoo1"}})
	if err == nil || !strings.HasPrefix(err.Error(), SudoersOutdatedPrefix) || strings.Join(got, " ") != "apt-repair fix-broken nexus-broken libfoo1" {
		t.Fatalf("%v %v", err, got)
	}
}

func TestAptRepairAnswer_FailureCarriesPlanAndLocks(t *testing.T) {
	dir := withTaskState(t)
	os.WriteFile(filepath.Join(dir, auditRID+".out"), []byte(`{"operation":"fix-broken","plan":{"ok":true,"remove":["openssh-server"],"critical_remove":["openssh-server"]},"locks":[]}`), 0o600)
	_, err := aptRepairAnswer(&TaskOutcome{TaskResult: TaskResult{Error: "CRITICAL_REMOVAL: fix-broken would remove openssh-server — refused"}}, auditRID, "fix-broken")
	f := AsActionFailure(err)
	if f == nil || !strings.HasPrefix(f.Msg, "CRITICAL_REMOVAL: ") {
		t.Fatalf("%v", err)
	}
	d := f.Data.(map[string]interface{})
	if d["operation"] != "fix-broken" || d["plan"] == nil || d["transient"] != true {
		t.Fatalf("%+v", d)
	}
	ok, err := aptRepairAnswer(&TaskOutcome{TaskResult: TaskResult{Success: true}}, auditRID, "configure")
	if err != nil || ok.(map[string]interface{})["operation"] != "configure" {
		t.Fatal(err)
	}
}
