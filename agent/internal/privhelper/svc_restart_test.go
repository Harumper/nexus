package privhelper

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/nexus/agent/internal/needrestart"
)

// UPD-2e — svc-restart.

func TestSvcRestart_Validation(t *testing.T) {
	big := []string{}
	for i := 0; i <= needrestart.MaxUnits; i++ {
		big = append(big, "s"+strings.Repeat("x", i%3)+string(rune('a'+i%26))+".service")
	}
	for _, args := range [][]string{nil, {}, {"cron"}, {"-cron.service"}, {"cron.service;id"}, {"ssh.socket"}, {"--now.service"}, big} {
		if _, err := validateTask("svc-restart", goodRID, args); err == nil {
			t.Errorf("accepted %v", args)
		}
	}
	for _, u := range []string{"nexus-agent.service", "ssh.service", "sshd.service", "dbus.service", "systemd-logind.service", "docker.service", "NetworkManager.service"} {
		_, err := validateTask("svc-restart", goodRID, []string{"cron.service", u})
		if err == nil || !strings.HasPrefix(err.Error(), "REFUSED_UNIT: "+u) {
			t.Errorf("%s: %v", u, err)
		}
	}
	m, err := validateTask("svc-restart", goodRID, []string{"cron.service", "nginx.service", "cron.service"})
	if err != nil || !reflect.DeepEqual(m.Units, []string{"cron.service", "nginx.service"}) {
		t.Fatalf("%v %+v", err, m)
	}
	st := taskSteps(m)
	if len(st) != 2 || !reflect.DeepEqual(st[1].argv, []string{"/usr/bin/systemctl", "restart", "nginx.service"}) {
		t.Fatalf("steps: %+v", st)
	}
}

// fakeSvc: needrestart prints `before` until a unit is restarted, then `after`;
// systemctl logs its calls and fails for units in `failing`.
func fakeSvc(t *testing.T, before, after string, failing ...string) (calls string) {
	t.Helper()
	dir := t.TempDir()
	calls = filepath.Join(dir, "calls")
	flag := filepath.Join(dir, "restarted")
	nr := filepath.Join(dir, "needrestart")
	os.WriteFile(nr, []byte("#!/bin/sh\necho \"needrestart $*\" >> "+calls+"\nif [ -e "+flag+" ]; then printf '"+after+"'; else printf '"+before+"'; fi\n"), 0o755)
	fail := ""
	for _, f := range failing {
		fail += "[ \"$2\" = " + f + " ] && { echo 'Job failed' >&2; exit 1; }\n"
	}
	sc := filepath.Join(dir, "systemctl")
	os.WriteFile(sc, []byte("#!/bin/sh\necho \"systemctl $*\" >> "+calls+"\n"+fail+"touch "+flag+"\n"), 0o755)
	savedN, savedS, savedB := needrestartBin, systemctlBin, needrestart.BootIDFile
	needrestartBin, systemctlBin = nr, sc
	needrestart.BootIDFile = filepath.Join(dir, "boot_id")
	os.WriteFile(needrestart.BootIDFile, []byte("boot-1\n"), 0o644)
	t.Cleanup(func() { needrestartBin, systemctlBin, needrestart.BootIDFile = savedN, savedS, savedB })
	return calls
}

func runSvc(t *testing.T, units ...string) (*TaskResult, SvcRestartOutput, string) {
	t.Helper()
	logf, _ := os.CreateTemp(t.TempDir(), "log")
	defer logf.Close()
	m, err := validateTask("svc-restart", goodRID, units)
	if err != nil {
		t.Fatal(err)
	}
	res := runTaskSteps(m, logf)
	var out SvcRestartOutput
	if b, err := os.ReadFile(TaskOutPath(goodRID)); err == nil {
		json.Unmarshal(b, &out)
	}
	lb, _ := os.ReadFile(logf.Name())
	return res, out, string(lb)
}

func TestSvcRestart_OnlyWhatNeedrestartListsNow(t *testing.T) {
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	before := `NEEDRESTART-KSTA: 3\nNEEDRESTART-KCUR: 6.8.0-31\nNEEDRESTART-KEXP: 6.8.0-35\nNEEDRESTART-SVC: cron.service\nNEEDRESTART-SVC: dbus.service\nNEEDRESTART-SVC: rsyslog.service\n`
	after := `NEEDRESTART-KSTA: 3\nNEEDRESTART-SVC: dbus.service\n`
	calls := fakeSvc(t, before, after)
	// nginx is no longer listed: skipped, never restarted
	res, out, log := runSvc(t, "cron.service", "nginx.service", "rsyslog.service")
	if !res.Success || !reflect.DeepEqual(out.Restarted, []string{"cron.service", "rsyslog.service"}) || !reflect.DeepEqual(out.Skipped, []string{"nginx.service"}) || len(out.Failed) != 0 {
		t.Fatalf("%+v %+v\n%s", res, out, log)
	}
	c := readCalls(calls)
	if strings.Contains(c, "nginx") || !strings.Contains(c, "systemctl restart cron.service") || strings.Contains(c, "dbus") && strings.Contains(c, "systemctl restart dbus") {
		t.Fatalf("calls:\n%s", c)
	}
	if !strings.Contains(c, "needrestart -b -r l") {
		t.Fatalf("needrestart must only list (-r l):\n%s", c)
	}
	// the state after: dbus deferred, kernel pending, this boot, this task
	s := out.State
	if s.BootID != "boot-1" || s.RequestID != goodRID || !s.Available || len(s.Services) != 0 || !reflect.DeepEqual(s.Deferred, []needrestart.Deferred{{Unit: "dbus.service", Reason: "system"}}) || !s.Kernel {
		t.Fatalf("state: %+v", s)
	}
	b, err := os.ReadFile(filepath.Join(state, "needrestart.json"))
	var file needrestart.State
	if err != nil || json.Unmarshal(b, &file) != nil || !reflect.DeepEqual(file, s) {
		t.Fatalf("state file: %s %v", b, err)
	}
	if fi, _ := os.Stat(filepath.Join(state, "needrestart.json")); fi.Mode().Perm() != 0o640 {
		t.Fatalf("mode %v", fi.Mode())
	}
}

func TestSvcRestart_FailureReportedOthersStillRun(t *testing.T) {
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	fakeSvc(t, `NEEDRESTART-SVC: cron.service\nNEEDRESTART-SVC: rsyslog.service\n`, `NEEDRESTART-SVC: cron.service\n`, "cron.service")
	res, out, _ := runSvc(t, "cron.service", "rsyslog.service")
	if res.Success || res.Error != "RESTART_FAILED: cron.service" || len(out.Failed) != 1 || out.Failed[0].Unit != "cron.service" || !reflect.DeepEqual(out.Restarted, []string{"rsyslog.service"}) {
		t.Fatalf("%+v %+v", res, out)
	}
	if !reflect.DeepEqual(res.NeedRestart, []string{"cron.service"}) {
		t.Fatalf("needrestart after: %v", res.NeedRestart)
	}
}

func TestSvcRestart_NoNeedrestartNothingRuns(t *testing.T) {
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	calls := fakeSvc(t, "", "")
	needrestartBin = filepath.Join(t.TempDir(), "absent")
	res, _, _ := runSvc(t, "cron.service")
	if res.Success || !strings.HasPrefix(res.Error, "NEEDRESTART_MISSING: ") || strings.Contains(readCalls(calls), "systemctl") {
		t.Fatalf("%+v", res)
	}
}

// A forged meta (deferred unit written straight into the state dir) is refused at run time too.
func TestSvcRestart_RevalidatedAtRun(t *testing.T) {
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	calls := fakeSvc(t, `NEEDRESTART-SVC: ssh.service\n`, "")
	logf, _ := os.CreateTemp(t.TempDir(), "log")
	defer logf.Close()
	res := runTaskSteps(&TaskMeta{RequestID: goodRID, Type: "svc-restart", Units: []string{"ssh.service"}}, logf)
	if res.Success || !strings.HasPrefix(res.Error, "REFUSED_UNIT: ") || strings.Contains(readCalls(calls), "systemctl") {
		t.Fatalf("%+v", res)
	}
}

// After an apt task, the needrestart state is recorded (heartbeat, answers).
func TestAptTask_RecordsNeedrestartState(t *testing.T) {
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	fakeSvc(t, `NEEDRESTART-SVC: cron.service\nNEEDRESTART-SVC: systemd-logind.service\n`, "")
	logf, _ := os.CreateTemp(t.TempDir(), "log")
	defer logf.Close()
	if got := needrestartServices(goodRID, logf); !reflect.DeepEqual(got, []string{"cron.service"}) {
		t.Fatalf("restartable: %v", got)
	}
	s, err := needrestart.Read(filepath.Join(state, "needrestart.json"))
	if err != nil || s == nil || !reflect.DeepEqual(s.Deferred, []needrestart.Deferred{{Unit: "systemd-logind.service", Reason: "system"}}) || s.RequestID != goodRID {
		t.Fatalf("%+v %v", s, err)
	}
	// a second scan replaces it
	if needrestartServices("req_ffffffffffffffffffffffffffffffff", logf); true {
		s, _ = needrestart.Read(filepath.Join(state, "needrestart.json"))
		if s.RequestID != "req_ffffffffffffffffffffffffffffffff" {
			t.Fatalf("not replaced: %+v", s)
		}
	}
}

// Real systemd + needrestart (opt-in: NEXUS_REAL_SVC="cron.service rsyslog.service",
// as root in a throwaway systemd container — never on a real host): the scan
// after an "update", the refusal of a deferred unit, the restart, the state.
func TestSvcRestart_RealSystemd(t *testing.T) {
	units := os.Getenv("NEXUS_REAL_SVC")
	if units == "" {
		t.Skip("NEXUS_REAL_SVC only (throwaway container)")
	}
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	logf, _ := os.CreateTemp(t.TempDir(), "log")
	before := recordNeedrestart("req_00000000000000000000000000000001", logf)
	_, refused := validateTask("svc-restart", goodRID, []string{"dbus.service"})
	m, err := validateTask("svc-restart", goodRID, strings.Fields(units))
	if err != nil {
		t.Fatal(err)
	}
	res := runTaskSteps(m, logf)
	out, _ := os.ReadFile(TaskOutPath(goodRID))
	file, _ := os.ReadFile(filepath.Join(state, "needrestart.json"))
	lg, _ := os.ReadFile(logf.Name())
	bb, _ := json.Marshal(before)
	rb, _ := json.Marshal(res)
	if p := os.Getenv("NEXUS_REAL_SVC_OUT"); p != "" {
		os.WriteFile(p, []byte("BEFORE "+string(bb)+"\nREFUSED "+fmt.Sprint(refused)+"\nRESULT "+string(rb)+"\nOUT "+string(out)+"\nSTATE "+string(file)+"\nLOG\n"+string(lg)), 0o644)
	}
}
