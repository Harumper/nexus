package actions

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

const rid = "req_0123456789abcdef0123456789abcdef"

func taskDirs(t *testing.T) (state, logs string) {
	t.Helper()
	tmp := t.TempDir()
	state, logs = filepath.Join(tmp, "state"), filepath.Join(tmp, "logs")
	os.MkdirAll(state, 0o755)
	os.MkdirAll(logs, 0o755)
	s1, s2, s3, s4, s5, s6 := TaskStateDir, TaskLogDir, taskReportedDir, taskPoll, taskGoneGrace, taskActionDir
	l, u := launchTaskCmd, unitActive
	TaskStateDir, TaskLogDir, taskReportedDir = state, logs, filepath.Join(tmp, "reported")
	taskActionDir = filepath.Join(tmp, "action")
	taskPoll, taskGoneGrace = 10*time.Millisecond, 50*time.Millisecond
	t.Cleanup(func() {
		TaskStateDir, TaskLogDir, taskReportedDir, taskPoll, taskGoneGrace, taskActionDir = s1, s2, s3, s4, s5, s6
		launchTaskCmd, unitActive = l, u
	})
	return
}

func writeJSON(t *testing.T, p string, v interface{}) {
	b, _ := json.Marshal(v)
	if err := os.WriteFile(p, b, 0o644); err != nil {
		t.Fatal(err)
	}
}

// A task's log is streamed line by line (with the request id), the outcome is
// the unit's real one, and a failure keeps its data.
func TestRunTask_FollowsLogAndRealOutcome(t *testing.T) {
	state, logs := taskDirs(t)
	var launched []string
	launchTaskCmd = func(typ, r string, args []string) ([]byte, error) {
		launched = append(launched, typ+" "+r+" "+strings.Join(args, " "))
		writeJSON(t, filepath.Join(state, r+".json"), TaskMeta{RequestID: r, Type: typ, Packages: args, CreatedAt: time.Now().UTC().Format(time.RFC3339)})
		go func() {
			f, _ := os.Create(filepath.Join(logs, r+".log"))
			f.WriteString("Unpacking base-files (13ubuntu10.3) over (13ubuntu10.1) ...\n")
			time.Sleep(30 * time.Millisecond)
			f.WriteString("dpkg: error processing archive base-files: Invalid cross-device link\npartial-no-newline")
			f.Close()
			time.Sleep(30 * time.Millisecond)
			writeJSON(t, filepath.Join(state, r+".result.json"), TaskResult{Success: false, ExitCode: 100, FailedStep: "apt-get install", Error: "apt-get install failed: exit status 100", DpkgAudit: []string{"base-files"}})
		}()
		return []byte("started"), nil
	}
	unitActive = func(string) bool { return true }
	var got []string
	OnTaskProgress = func(r, a, line string, _ int, _ int64) {
		if r != rid || a != "package.install" {
			t.Errorf("progress without its request id / action: %q %q", r, a)
		}
		got = append(got, line)
	}
	defer func() { OnTaskProgress = nil }()

	_, err := (&PackageInstallAction{}).ExecuteRequest(rid, map[string]interface{}{"packages": []interface{}{"base-files"}})
	f := AsActionFailure(err)
	if f == nil {
		t.Fatalf("a failed apt must be an ActionFailure (success:false WITH data), got %v", err)
	}
	if !strings.Contains(f.Msg, "base-files") || !strings.Contains(f.Msg, "dpkg left unconfigured") {
		t.Errorf("message: %s", f.Msg)
	}
	d := f.Data.(map[string]interface{})
	if d["success"] != false || !reflect.DeepEqual(d["dpkg_audit"], []string{"base-files"}) || !strings.Contains(d["output"].(string), "Invalid cross-device link") {
		t.Errorf("data: %v", d)
	}
	if !reflect.DeepEqual(launched, []string{"pkg-install " + rid + " base-files"}) {
		t.Errorf("launch: %v", launched)
	}
	want := []string{"Unpacking base-files (13ubuntu10.3) over (13ubuntu10.1) ...", "dpkg: error processing archive base-files: Invalid cross-device link", "partial-no-newline", "Done."}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("lines\n got %q\nwant %q", got, want)
	}
}

// Redelivery / agent restart: an existing task is NEVER launched again — the
// agent re-attaches and answers with its outcome.
func TestRunTask_ReattachNeverRelaunches(t *testing.T) {
	state, _ := taskDirs(t)
	launchTaskCmd = func(string, string, []string) ([]byte, error) {
		t.Fatal("relaunched an existing task")
		return nil, nil
	}
	unitActive = func(string) bool { return false }
	writeJSON(t, filepath.Join(state, rid+".json"), TaskMeta{RequestID: rid, Type: "apt-upgrade", CreatedAt: time.Now().UTC().Format(time.RFC3339)})
	writeJSON(t, filepath.Join(state, rid+".result.json"), TaskResult{Success: true, NeedRestart: []string{"cron.service"}})

	pend := PendingTasks()
	if len(pend) != 1 || pend[0].RequestID != rid {
		t.Fatalf("pending: %v", pend)
	}
	actionID, data, err := ResumeTask(pend[0])
	if err != nil || actionID != "system.update" {
		t.Fatalf("resume: %s %v", actionID, err)
	}
	if !reflect.DeepEqual(data.(map[string]interface{})["needrestart"], []string{"cron.service"}) {
		t.Errorf("needrestart: %v", data)
	}
	MarkTaskReported(rid)
	if len(PendingTasks()) != 0 {
		t.Error("a reported task is still pending")
	}
	MarkTaskReported("req_ffffffffffffffffffffffffffffffff") // not a task: no marker
	if _, err := os.Stat(filepath.Join(taskReportedDir, "req_ffffffffffffffffffffffffffffffff")); err == nil {
		t.Error("a non-task request was marked")
	}
}

// monitoring.uninstall_node_exporter runs a pkg-remove task: after an agent
// restart it answers as ITSELF (not package.remove); a noted action that is
// not an allowed override for the type is ignored.
func TestResumeTask_ActionOverride(t *testing.T) {
	state, _ := taskDirs(t)
	launched := 0
	launchTaskCmd = func(typ, r string, args []string) ([]byte, error) {
		launched++
		if typ != "pkg-remove" || !reflect.DeepEqual(args, []string{"prometheus-node-exporter"}) {
			t.Errorf("launch %s %v", typ, args)
		}
		writeJSON(t, filepath.Join(state, r+".json"), TaskMeta{RequestID: r, Type: typ, Packages: args, CreatedAt: time.Now().UTC().Format(time.RFC3339)})
		writeJSON(t, filepath.Join(state, r+".result.json"), TaskResult{Success: true})
		return nil, nil
	}
	unitActive = func(string) bool { return false }
	if _, err := RunTask(rid, "monitoring.uninstall_node_exporter", "pkg-remove", []string{"prometheus-node-exporter"}); err != nil {
		t.Fatal(err)
	}
	pend := PendingTasks()
	if len(pend) != 1 {
		t.Fatalf("pending: %v", pend)
	}
	actionID, data, err := ResumeTask(pend[0])
	if err != nil || actionID != "monitoring.uninstall_node_exporter" || launched != 1 {
		t.Fatalf("resume: %s %v (launched %d)", actionID, err, launched)
	}
	if _, ok := data.(map[string]interface{})["installed"]; !ok {
		t.Errorf("not the node exporter answer: %v", data)
	}
	// a plain package.remove notes nothing; a forged note is ignored
	if allowedOverride("pkg-remove", "script.execute") || allowedOverride("pkg-install", "monitoring.uninstall_node_exporter") {
		t.Error("override not restricted")
	}
	os.WriteFile(filepath.Join(taskActionDir, rid), []byte("script.execute"), 0o600)
	if a := resumeActionID(pend[0]); a != "package.remove" {
		t.Errorf("forged note honored: %s", a)
	}
}

// The unit vanished without an outcome (killed, reboot): a failure, not a hang.
func TestFollowTask_UnitGoneWithoutOutcome(t *testing.T) {
	taskDirs(t)
	unitActive = func(string) bool { return false }
	done := make(chan *TaskOutcome)
	go func() { done <- followTask(rid, nil) }()
	select {
	case o := <-done:
		if o.Success || !strings.Contains(o.Error, "without an outcome") {
			t.Fatalf("outcome: %+v", o)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("followTask hangs when the unit is gone")
	}
}

func TestLaunchTask_SudoersOutdatedIsDistinct(t *testing.T) {
	taskDirs(t)
	launchTaskCmd = func(string, string, []string) ([]byte, error) {
		return []byte("sudo: a password is required"), os.ErrPermission
	}
	_, err := RunTask(rid, "system.update", "apt-upgrade", nil)
	if err == nil || !strings.HasPrefix(err.Error(), SudoersOutdatedPrefix) {
		t.Fatalf("err = %v", err)
	}
	if _, err := RunTask("", "system.update", "apt-upgrade", nil); err == nil {
		t.Fatal("a task without request id was launched")
	}
}

// Lynis: one audit at a time in the agent; the second is AUDIT_RUNNING, not a
// sudoers problem.
func TestSecurityAudit_OneAtATime(t *testing.T) {
	auditRunning.Store(true)
	defer auditRunning.Store(false)
	_, err := (&SecurityAuditAction{}).ExecuteRequest(rid, nil)
	if err == nil || !strings.HasPrefix(err.Error(), AuditRunningPrefix) {
		t.Fatalf("err = %v", err)
	}
	if lynisTimeout != 20*time.Minute || lynisHeartbeat != 15*time.Second {
		t.Fatalf("limits: %s / %s", lynisTimeout, lynisHeartbeat)
	}
}

// The sudoers hash is no longer computed at package load (privhelper calls).
func TestSudoersHash_NotComputedAtLoad(t *testing.T) {
	if v := cachedSudoersHash.Load(); v != nil {
		t.Fatalf("hash computed at load: %v", v)
	}
}

func TestToolsInventory_KeyChangesOnVersion(t *testing.T) {
	a := map[string]ToolInfo{"lynis": {Installed: true, Version: "3.0.9-1", Path: "/usr/sbin/lynis"}}
	b := map[string]ToolInfo{"lynis": {Installed: true, Version: "3.1.0-1", Path: "/usr/sbin/lynis"}}
	if InventoryKey(a) == InventoryKey(b) {
		t.Fatal("a version change is not seen")
	}
	if inv := ToolsInventory(); len(inv) != len(toolProbes) {
		t.Fatalf("inventory: %v", inv)
	}
}

// The "reported" markers are removed after 48 h (PendingTasks ignores a task
// older than 24 h): a package plan leaves one per click.
func TestMarkTaskReported_PrunesOldMarkers(t *testing.T) {
	state, _ := taskDirs(t)
	os.MkdirAll(taskReportedDir, 0o700)
	old, recent := "req_00000000000000000000000000000001", "req_00000000000000000000000000000002"
	for _, r := range []string{old, recent} {
		os.WriteFile(filepath.Join(taskReportedDir, r), nil, 0o600)
	}
	at := time.Now().Add(-49 * time.Hour)
	os.Chtimes(filepath.Join(taskReportedDir, old), at, at)
	at = time.Now().Add(-47 * time.Hour)
	os.Chtimes(filepath.Join(taskReportedDir, recent), at, at)
	writeJSON(t, filepath.Join(state, rid+".json"), TaskMeta{RequestID: rid, Type: "pkg-plan"})
	MarkTaskReported(rid)
	for r, want := range map[string]bool{old: false, recent: true, rid: true} {
		if _, err := os.Stat(filepath.Join(taskReportedDir, r)); (err == nil) != want {
			t.Errorf("%s present=%v, want %v", r, err == nil, want)
		}
	}
}
