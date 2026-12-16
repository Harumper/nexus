package privhelper

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// fakeAptGet: an apt-get that prints sim for -s (exit simExit) and records
// every call; the real call succeeds.
func fakeAptGet(t *testing.T, sim string, simExit int) string {
	t.Helper()
	dir := t.TempDir()
	calls := filepath.Join(dir, "calls")
	simFile := filepath.Join(dir, "sim")
	os.WriteFile(simFile, []byte(sim), 0o644)
	p := filepath.Join(dir, "apt-get")
	body := "#!/bin/sh\necho \"apt-get $*\" >> " + calls + "\nif [ \"$1\" = \"-s\" ]; then cat " + simFile + "; exit " + string(rune('0'+simExit)) + "; fi\nexit 0\n"
	os.WriteFile(p, []byte(body), 0o755)
	saved, savedK, savedNR := aptGetBin, kernelRelease, needrestartBin
	aptGetBin = p
	kernelRelease = func() string { return "6.8.0-31-generic" }
	needrestartBin = filepath.Join(dir, "absent")
	t.Cleanup(func() { aptGetBin, kernelRelease, needrestartBin = saved, savedK, savedNR })
	return calls
}

func runPkgTask(t *testing.T, typ string, args ...string) *TaskResult {
	t.Helper()
	logf, _ := os.CreateTemp(t.TempDir(), "log")
	defer logf.Close()
	m, err := validateTask(typ, goodRID, args)
	if err != nil {
		t.Fatal(err)
	}
	return runTaskSteps(m, logf)
}

func aptCalls(path string) []string {
	b, _ := os.ReadFile(path)
	return strings.Split(strings.TrimSpace(string(b)), "\n")
}

func realCalls(calls []string) int {
	n := 0
	for _, c := range calls {
		if c != "" && !strings.HasPrefix(c, "apt-get -s ") {
			n++
		}
	}
	return n
}

func TestSafeApt_InstallRemovingCriticalIsRefused(t *testing.T) {
	calls := fakeAptGet(t, "Inst foo (1.0 Ubuntu:24.04/noble [amd64])\nRemv openssh-server [1:9.6p1-3ubuntu13]\n", 0)
	res := runPkgTask(t, "pkg-install", "foo")
	if res.Success || !strings.HasPrefix(res.Error, "CRITICAL_REMOVAL: apt-get install would remove openssh-server") || res.FailedStep != "apt-get -s install" {
		t.Fatalf("%+v", res)
	}
	c := aptCalls(calls)
	if realCalls(c) != 0 {
		t.Fatalf("the real install ran: %v", c)
	}
	if !strings.HasPrefix(c[0], "apt-get -s install -q -o Dpkg::Options::=--force-confdef") || strings.Contains(c[0], " -y") || !strings.HasSuffix(c[0], " foo") {
		t.Fatalf("simulation argv: %q", c[0])
	}
}

func TestSafeApt_CleanPlanRuns(t *testing.T) {
	calls := fakeAptGet(t, "Inst foo (1.0 Ubuntu:24.04/noble [amd64])\nRemv old-foo [0.9]\n", 0)
	res := runPkgTask(t, "pkg-install", "foo")
	if !res.Success {
		t.Fatalf("%+v", res)
	}
	c := aptCalls(calls)
	if len(c) != 2 || !strings.HasPrefix(c[0], "apt-get -s install") || !strings.HasPrefix(c[1], "apt-get install -y -q") {
		t.Fatalf("calls: %v", c)
	}
	// the plan removes something (not critical): no --no-remove, apt does what was simulated
	if strings.Contains(c[1], "--no-remove") {
		t.Fatalf("--no-remove with a removal in the plan: %q", c[1])
	}
}

func TestSafeApt_InstallRemovingNothingRunsWithNoRemove(t *testing.T) {
	for _, typ := range []string{"pkg-install", "harden_fail2ban"} {
		calls := fakeAptGet(t, "Inst foo (1.0 Ubuntu:24.04/noble [amd64])\nConf foo (1.0 Ubuntu:24.04/noble [amd64])\n", 0)
		args := []string{}
		if typ == "pkg-install" {
			args = []string{"foo"}
		}
		res := runPkgTask(t, typ, args...)
		c := aptCalls(calls)
		install := ""
		for _, l := range c {
			if strings.HasPrefix(l, "apt-get install ") {
				install = l
			}
		}
		// (harden_fail2ban then fails on systemctl, absent here: only its install step matters)
		if (typ == "pkg-install" && !res.Success) || !strings.HasSuffix(install, " --no-remove") || strings.Contains(c[0], "--no-remove") {
			t.Fatalf("%s: %+v %v", typ, res, c)
		}
	}
	// a remove never gets it, even when its plan is empty (not installed)
	for _, sim := range []string{"Remv foo [1]\n", "Package 'foo' is not installed, so not removed\n"} {
		calls := fakeAptGet(t, sim, 0)
		if res := runPkgTask(t, "pkg-remove", "foo"); !res.Success || strings.Contains(strings.Join(aptCalls(calls), "\n"), "--no-remove") {
			t.Fatalf("remove %q: %+v", sim, res)
		}
	}
}

func TestSafeApt_RemoveRequestedServicePackageAllowed(t *testing.T) {
	// nginx asked for explicitly: the backend's isCritical decides, not the agent
	calls := fakeAptGet(t, "Remv nginx [1.24.0-2ubuntu7]\n", 0)
	res := runPkgTask(t, "pkg-remove", "nginx")
	if !res.Success || realCalls(aptCalls(calls)) != 1 {
		t.Fatalf("%+v %v", res, aptCalls(calls))
	}
}

func TestSafeApt_RemoveSystemPackageRefusedEvenWhenAsked(t *testing.T) {
	for _, tc := range []struct{ pkg, sim string }{
		{"openssh-server", "Remv openssh-server [1:9.6p1]\n"},
		{"sudo", "Remv sudo [1.9.15p5]\n"},
		{"linux-image-6.8.0-31-generic", "Remv linux-image-6.8.0-31-generic [6.8.0-31.31]\n"},
	} {
		calls := fakeAptGet(t, tc.sim, 0)
		res := runPkgTask(t, "pkg-remove", tc.pkg)
		if res.Success || !strings.Contains(res.Error, "CRITICAL_REMOVAL: apt-get remove would remove "+tc.pkg) || realCalls(aptCalls(calls)) != 0 {
			t.Fatalf("%s: %+v", tc.pkg, res)
		}
	}
}

func TestSafeApt_CollateralCriticalRemovalRefused(t *testing.T) {
	calls := fakeAptGet(t, "Remv foo [1]\nRemv docker-ce [5:27.0]\n", 0)
	res := runPkgTask(t, "pkg-remove", "foo")
	if res.Success || !strings.Contains(res.Error, "would remove docker-ce") || realCalls(aptCalls(calls)) != 0 {
		t.Fatalf("%+v", res)
	}
}

func TestSafeApt_EssentialWarningRefused(t *testing.T) {
	calls := fakeAptGet(t, "WARNING: The following essential packages will be removed.\nThis should NOT be done unless you know exactly what you are doing!\n  bash\nRemv bash [5.2]\n", 0)
	res := runPkgTask(t, "pkg-remove", "foo")
	if res.Success || !strings.Contains(res.Error, "essential packages") || realCalls(aptCalls(calls)) != 0 {
		t.Fatalf("%+v", res)
	}
}

func TestSafeApt_SimulationFailureStops(t *testing.T) {
	calls := fakeAptGet(t, "E: Unable to locate package nope\n", 1)
	res := runPkgTask(t, "pkg-install", "nope")
	if res.Success || !strings.HasPrefix(res.Error, "SIMULATION_FAILED: apt-get -s install failed") || !strings.Contains(res.Error, "Unable to locate package nope") || realCalls(aptCalls(calls)) != 0 {
		t.Fatalf("%+v", res)
	}
}

func TestSafeApt_ToolInstallersSimulatedToo(t *testing.T) {
	calls := fakeAptGet(t, "Inst fail2ban (1.0)\nRemv openssh-server [1]\n", 0)
	res := runPkgTask(t, "harden_fail2ban")
	if res.Success || !strings.Contains(res.Error, "CRITICAL_REMOVAL") || realCalls(aptCalls(calls)) != 0 {
		t.Fatalf("%+v %v", res, aptCalls(calls))
	}
}

func TestSafeApt_EveryInstallOrRemoveStepIsAMutation(t *testing.T) {
	// every task step that installs or removes with apt-get is simulated
	// first; upgrade / update are not install/remove (no removal by apt-get upgrade)
	for typ := range taskTypes {
		if typ == "apt-repair" || typ == "apt-diagnose" {
			continue // their own simulation + checks (UPD-2d, runAptRepair)
		}
		m := &TaskMeta{Type: typ, RequestID: goodRID, Packages: []string{"x"}, Target: "network"}
		for _, st := range taskSteps(m) {
			if len(st.argv) < 2 || filepath.Base(st.argv[0]) != "apt-get" {
				continue
			}
			want := st.argv[1] == "install" || st.argv[1] == "remove"
			if aptMutation(st) != want {
				t.Fatalf("%s %v", typ, st.argv)
			}
			for _, a := range st.argv {
				if a == "-f" || a == "--fix-broken" || a == "autoremove" || a == "purge" || a == "dist-upgrade" || a == "full-upgrade" {
					t.Fatalf("%s: %s is not covered by SAFE-APT", typ, a)
				}
			}
		}
	}
}

func TestSafeApt_RequestedRemovals(t *testing.T) {
	st := taskStep{argv: []string{"/usr/bin/apt-get", "remove", "-y", "-q", "-o", "Dpkg::Options::=--force-confold", "a", "b"}}
	r := requestedRemovals(st)
	if len(r) != 2 || !r["a"] || !r["b"] {
		t.Fatalf("%v", r)
	}
	if len(requestedRemovals(taskStep{argv: aptInstall("a")})) != 0 {
		t.Fatal("install requests no removal")
	}
}

// Real apt (opt-in: NEXUS_REAL_SAFEAPT="pkg-remove openssh-client", as root
// in a throwaway container — never on a real host): the real simulation, the
// refusal or the real step. Result in NEXUS_REAL_SAFEAPT_OUT.
func TestSafeApt_RealApt(t *testing.T) {
	spec := strings.Fields(os.Getenv("NEXUS_REAL_SAFEAPT"))
	if len(spec) < 1 {
		t.Skip("NEXUS_REAL_SAFEAPT only (throwaway container)")
	}
	setupTaskDirs(t)
	logf, _ := os.CreateTemp(t.TempDir(), "log")
	m, err := validateTask(spec[0], goodRID, spec[1:])
	if err != nil {
		t.Fatal(err)
	}
	res := runTaskSteps(m, logf)
	lg, _ := os.ReadFile(logf.Name())
	if p := os.Getenv("NEXUS_REAL_SAFEAPT_OUT"); p != "" {
		os.WriteFile(p, []byte("SUCCESS "+strconv.FormatBool(res.Success)+"\nSTEP "+res.FailedStep+"\nERROR "+res.Error+"\nLOG\n"+string(lg)), 0o644)
	}
}

// PKG-SEARCH — the plan the UI shows is the simulation of the very step the
// task runs, and SAFE-APT's verdict on it is checkAptPlan's.
func TestPlanSimArgv_IsTheTaskStepSimulated(t *testing.T) {
	for _, c := range []struct{ op, typ string }{{"install", "pkg-install"}, {"remove", "pkg-remove"}} {
		want := simulateStep(taskSteps(&TaskMeta{Type: c.typ, Packages: []string{"nginx"}})[0]).argv
		got := PlanSimArgv(c.op, "nginx")
		if strings.Join(got, " ") != strings.Join(want, " ") || got[1] != "-s" {
			t.Errorf("%s: %q, want %q", c.op, got, want)
		}
		for _, a := range got {
			if a == "-y" {
				t.Errorf("%s: -y in a simulation", c.op)
			}
		}
	}
	for _, bad := range [][2]string{{"purge", "nginx"}, {"install", "-oDPkg::Pre-Invoke::=id"}, {"install", "Nginx"}, {"", "x"}, {"remove", ""}} {
		if PlanSimArgv(bad[0], bad[1]) != nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

func TestPlanVerdict_SameRulesAsTheTask(t *testing.T) {
	sim := "Remv sudo [1.9]\n"
	if r, c := PlanVerdict("remove", "sudo", sim, "6.8.0-1"); strings.Join(r, ",") != "sudo" || strings.Join(c, ",") != "sudo" {
		t.Errorf("sudo: %v %v", r, c)
	}
	// a service package asked for: SAFE-APT lets it through (the backend's isCritical decides)
	if r, _ := PlanVerdict("remove", "nginx", "Remv nginx [1]\n", "6.8.0-1"); len(r) != 0 {
		t.Errorf("nginx: %v", r)
	}
	// removed along an install: always refused
	if r, _ := PlanVerdict("install", "foo", "Remv openssh-server [1]\nInst foo (1 x [amd64])\n", "6.8.0-1"); strings.Join(r, ",") != "openssh-server" {
		t.Errorf("install foo: %v", r)
	}
	if r, _ := PlanVerdict("remove", "linux-image-6.8.0-1", "Remv linux-image-6.8.0-1 [1]\n", "6.8.0-1"); len(r) != 1 {
		t.Errorf("running kernel: %v", r)
	}
	if r, _ := PlanVerdict("remove", "x", "WARNING: The following essential packages will be removed.\nRemv x [1]\n", ""); strings.Join(r, ",") != "essential packages" {
		t.Errorf("essential: %v", r)
	}
}
