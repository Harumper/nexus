package actions

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/nexus/agent/internal/needrestart"
)

// UPD-2e — the agent side of system.restart_outdated_services and the reboot status.

func withBoot(t *testing.T, id string) {
	t.Helper()
	saved := needrestart.BootIDFile
	needrestart.BootIDFile = filepath.Join(t.TempDir(), "boot_id")
	os.WriteFile(needrestart.BootIDFile, []byte(id+"\n"), 0o644)
	t.Cleanup(func() { needrestart.BootIDFile = saved })
}

func TestRestartOutdated_Validate(t *testing.T) {
	a := &RestartOutdatedServicesAction{}
	big := make([]interface{}, needrestart.MaxUnits+1)
	for i := range big {
		big[i] = "cron.service"
	}
	for _, p := range []map[string]interface{}{{}, {"units": []interface{}{}}, {"units": "cron.service"}, {"units": []interface{}{"cron"}},
		{"units": []interface{}{3}}, {"units": []interface{}{"cron.service"}, "x": 1}, {"units": big},
		{"units": []interface{}{"cron.service", "nexus-agent.service"}}, {"units": []interface{}{"dbus.service"}}, {"units": []interface{}{"ssh.service"}}} {
		if a.Validate(p) == nil {
			t.Errorf("accepted %v", p)
		}
	}
	if err := a.Validate(map[string]interface{}{"units": []interface{}{"cron.service", "nginx.service"}}); err != nil {
		t.Fatal(err)
	}
	if err := a.Validate(map[string]interface{}{"units": []interface{}{"docker.service"}}); err == nil || !strings.HasPrefix(err.Error(), "REFUSED_UNIT: docker.service") {
		t.Fatalf("%v", err)
	}
}

func TestRestartOutdated_TaskWiring(t *testing.T) {
	if taskActionID(TaskMeta{Type: "svc-restart"}) != "system.restart_outdated_services" {
		t.Fatal("task → action")
	}
	saved := launchTaskCmd
	t.Cleanup(func() { launchTaskCmd = saved })
	var got []string
	launchTaskCmd = func(typ, rid string, args []string) ([]byte, error) {
		got = append([]string{typ}, args...)
		return []byte("sudo: a password is required"), os.ErrPermission
	}
	_, err := (&RestartOutdatedServicesAction{}).ExecuteRequest(auditRID, map[string]interface{}{"units": []interface{}{"cron.service", "nginx.service"}})
	if err == nil || strings.Join(got, " ") != "svc-restart cron.service nginx.service" {
		t.Fatalf("%v %v", err, got)
	}
}

func TestSvcRestartAnswer_FailureCarriesData(t *testing.T) {
	dir := withTaskState(t)
	withBoot(t, "b1")
	os.WriteFile(filepath.Join(dir, auditRID+".out"), []byte(`{"restarted":["rsyslog.service"],"failed":[{"unit":"cron.service","error":"exit 1"}],"skipped":[],"needrestart_state":{"boot_id":"b1","request_id":"`+auditRID+`","services":["cron.service"]}}`), 0o600)
	_, err := svcRestartAnswer(&TaskOutcome{TaskResult: TaskResult{RequestID: auditRID, Error: "RESTART_FAILED: cron.service"}}, auditRID)
	af, ok := err.(*ActionFailure)
	if !ok || af.Msg != "RESTART_FAILED: cron.service" {
		t.Fatalf("%v", err)
	}
	d := af.Data.(map[string]interface{})
	if d["failed"] == nil || d["restarted"] == nil || d["needrestart_state"] == nil {
		t.Fatalf("%+v", d)
	}
}

func TestTaskData_CarriesTheStateThisTaskWrote(t *testing.T) {
	dir := withTaskState(t)
	withBoot(t, "b1")
	os.WriteFile(filepath.Join(dir, "needrestart.json"), []byte(`{"boot_id":"b1","request_id":"`+auditRID+`","services":["cron.service"],"deferred":[],"kernel":true}`), 0o640)
	d := taskData(&TaskOutcome{TaskResult: TaskResult{RequestID: auditRID, Success: true}}, nil)
	s, ok := d["needrestart_state"].(*needrestart.State)
	if !ok || !s.Kernel {
		t.Fatalf("%+v", d)
	}
	// another task's state is not attached
	if _, ok := taskData(&TaskOutcome{TaskResult: TaskResult{RequestID: "req_ffffffffffffffffffffffffffffffff"}}, nil)["needrestart_state"]; ok {
		t.Fatal("another task's state attached")
	}
}

func TestRebootStatus(t *testing.T) {
	dir := withTaskState(t)
	withBoot(t, "b1")
	flag := filepath.Join(t.TempDir(), "reboot-required")
	if req, reasons, s := RebootStatus([]string{flag}); req || len(reasons) != 0 || s != nil || reasons == nil {
		t.Fatalf("nothing: %v %v %v", req, reasons, s)
	}
	os.WriteFile(flag, nil, 0o644)
	os.WriteFile(filepath.Join(dir, "needrestart.json"), []byte(`{"boot_id":"b1","services":["cron.service"],"deferred":[{"unit":"dbus.service","reason":"system"}],"kernel":true}`), 0o640)
	req, reasons, s := RebootStatus([]string{flag})
	if !req || !reflect.DeepEqual(reasons, []string{"system", "kernel", "services"}) || s == nil {
		t.Fatalf("%v %v %v", req, reasons, s)
	}
	// restartable services alone: no reboot needed
	os.Remove(flag)
	os.WriteFile(filepath.Join(dir, "needrestart.json"), []byte(`{"boot_id":"b1","services":["cron.service"],"deferred":[]}`), 0o640)
	if req, reasons, s := RebootStatus([]string{flag}); req || len(reasons) != 0 || s == nil {
		t.Fatalf("%v %v %v", req, reasons, s)
	}
	// after a reboot: the old state is ignored
	withBoot(t, "b2")
	os.WriteFile(filepath.Join(dir, "needrestart.json"), []byte(`{"boot_id":"b1","kernel":true}`), 0o640)
	if req, _, s := RebootStatus([]string{flag}); req || s != nil {
		t.Fatalf("stale: %v %v", req, s)
	}
}
