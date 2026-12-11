package privhelper

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
)

// UPD-2d — apt-diagnose / apt-repair.

func TestAptRepair_OnlyFixedOperations(t *testing.T) {
	for _, args := range [][]string{nil, {}, {"purge"}, {"configure", "fix-broken"}, {"--configure"}, {"fix-broken;id"}, {"remove"},
		{"configure", "nginx"}, {"refresh-index", "nginx"}, {"fix-broken", "-y"}, {"fix-broken", "Nginx"}, {"fix-broken", "a b"}} {
		if _, err := validateTask("apt-repair", goodRID, args); err == nil {
			t.Fatalf("apt-repair accepted %v", args)
		}
	}
	if _, err := validateTask("apt-diagnose", goodRID, []string{"x"}); err == nil {
		t.Fatal("apt-diagnose takes no argument")
	}
	want := map[string][][]string{
		"configure":     {{"/usr/bin/dpkg", "--force-confdef", "--force-confold", "--configure", "-a"}},
		"refresh-index": {{"/usr/bin/apt-get", "update", "-q"}},
		"fix-broken": {
			{"/usr/bin/apt-get", "-s", "-f", "install"},
			append([]string{"/usr/bin/apt-get", "-f", "install", "-y", "-q"}, aptConfOpts...),
		},
	}
	for op, steps := range want {
		m, err := validateTask("apt-repair", goodRID, []string{op})
		if err != nil || m.Target != op {
			t.Fatalf("%s: %v", op, err)
		}
		got := [][]string{}
		for _, s := range taskSteps(m) {
			got = append(got, s.argv)
		}
		if !reflect.DeepEqual(got, steps) {
			t.Fatalf("%s steps: %v", op, got)
		}
	}
	if taskTypes["apt-diagnose"] != 120 || taskTypes["apt-repair"] != 1800 || usesApt("apt-repair") || usesApt("apt-diagnose") {
		t.Fatal("limits / post-steps")
	}
	// no step removes anything by itself (rm, a lock file path, --remove, purge)
	for _, op := range []string{"configure", "fix-broken", "refresh-index"} {
		m, _ := validateTask("apt-repair", goodRID, []string{op})
		for _, s := range taskSteps(m) {
			j := strings.Join(s.argv, " ")
			for _, bad := range []string{"/bin/rm", "lock", "purge", " remove", "--force-remove", "--allow-remove-essential"} {
				if strings.Contains(j, bad) {
					t.Fatalf("%s step %q contains %q", op, j, bad)
				}
			}
		}
	}
}

func TestParseProcLocks(t *testing.T) {
	data := "1: POSIX  ADVISORY  WRITE 4242 fd:01:131090 0 EOF\n" +
		"1: -> POSIX  ADVISORY  WRITE 5000 fd:01:131090 0 EOF\n" +
		"2: FLOCK  ADVISORY  WRITE 77 08:02:12 0 EOF\n" +
		"3: OFDLCK ADVISORY  READ  -1 00:1a:999 0 EOF\n" +
		"junk\n"
	got := parseProcLocks(data)
	want := []procLock{{4242, 0xfd, 1, 131090}, {77, 8, 2, 12}, {-1, 0, 0x1a, 999}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%+v", got)
	}
}

// fakeLocks: lock files in a temp dir, /proc/locks + /proc/<pid> faked.
func fakeLocks(t *testing.T, holdIdx int, pid int, cmdline string) {
	t.Helper()
	dir := t.TempDir()
	files := []string{}
	for _, n := range []string{"lock-frontend", "lock", "lists-lock", "archives-lock"} {
		p := filepath.Join(dir, n)
		os.WriteFile(p, nil, 0o640)
		files = append(files, p)
	}
	locks := ""
	if holdIdx >= 0 {
		var st syscall.Stat_t
		syscall.Stat(files[holdIdx], &st)
		ma, mi := devMajorMinor(uint64(st.Dev))
		locks = fmt.Sprintf("1: POSIX  ADVISORY  WRITE %d %02x:%02x:%d 0 EOF\n", pid, ma, mi, st.Ino)
		os.MkdirAll(filepath.Join(dir, "proc", fmt.Sprint(pid)), 0o755)
		os.WriteFile(filepath.Join(dir, "proc", fmt.Sprint(pid), "cmdline"), []byte(cmdline), 0o644)
	}
	pl := filepath.Join(dir, "locks")
	os.WriteFile(pl, []byte(locks), 0o644)
	sf, sl, sp := aptLockFiles, procLocksFile, procDir
	aptLockFiles, procLocksFile, procDir = files, pl, filepath.Join(dir, "proc")
	t.Cleanup(func() { aptLockFiles, procLocksFile, procDir = sf, sl, sp })
}

func TestHeldAptLocks_FromProcLocks(t *testing.T) {
	fakeLocks(t, 0, 999, "/usr/bin/python3\x00/usr/bin/unattended-upgrade\x00")
	h := heldAptLocks()
	if len(h) != 1 || h[0].PID != 999 || h[0].Command != "/usr/bin/python3 /usr/bin/unattended-upgrade" || !strings.HasSuffix(h[0].Path, "lock-frontend") {
		t.Fatalf("%+v", h)
	}
	fakeLocks(t, -1, 0, "")
	if h := heldAptLocks(); len(h) != 0 {
		t.Fatalf("nothing held: %+v", h)
	}
}

func TestParseFixPlan(t *testing.T) {
	sim := "Reading package lists...\nCorrecting dependencies... Done\nThe following packages will be REMOVED:\n  nexus-broken\n" +
		"Remv nexus-broken [1.0]\nInst nginx-common (1.24 Ubuntu:24.04/noble [all])\nRemv linux-image-6.8.0-31-generic [6.8.0-31.31]\nRemv sudo:amd64 [1.9]\n"
	p := ParseFixPlan(sim, "6.8.0-31-generic")
	if !reflect.DeepEqual(p.Remove, []string{"nexus-broken", "linux-image-6.8.0-31-generic", "sudo"}) || !reflect.DeepEqual(p.Install, []string{"nginx-common"}) {
		t.Fatalf("%+v", p)
	}
	if !reflect.DeepEqual(p.CriticalRemove, []string{"linux-image-6.8.0-31-generic", "sudo"}) || p.EssentialWarning {
		t.Fatalf("critical: %+v", p)
	}
	if !ParseFixPlan("WARNING: The following essential packages will be removed.\n", "").EssentialWarning {
		t.Fatal("essential warning")
	}
	// another kernel than the running one is not critical
	if len(ParseFixPlan("Remv linux-image-6.8.0-10-generic [x]\n", "6.8.0-31-generic").CriticalRemove) != 0 {
		t.Fatal("old kernel")
	}
}

// fakeRepairBins: dpkg / apt-get scripts recording their argv.
func fakeRepairBins(t *testing.T, aptGet string) string {
	t.Helper()
	dir := t.TempDir()
	calls := filepath.Join(dir, "calls")
	mk := func(name, body string) string {
		p := filepath.Join(dir, name)
		os.WriteFile(p, []byte("#!/bin/sh\necho \""+name+" $*\" >> "+calls+"\n"+body+"\n"), 0o755)
		return p
	}
	saved, savedK := aptRepairBins, kernelRelease
	aptRepairBins.dpkg, aptRepairBins.aptGet = mk("dpkg", "exit 0"), mk("apt-get", aptGet)
	kernelRelease = func() string { return "6.8.0-31-generic" }
	t.Cleanup(func() { aptRepairBins, kernelRelease = saved, savedK })
	return calls
}

func runRepair(t *testing.T, op string, confirmed ...string) (*TaskResult, AptRepairOutput) {
	t.Helper()
	logf, _ := os.CreateTemp(t.TempDir(), "log")
	defer logf.Close()
	m, err := validateTask("apt-repair", goodRID, append([]string{op}, confirmed...))
	if err != nil {
		t.Fatal(err)
	}
	res := runTaskSteps(m, logf)
	var out AptRepairOutput
	if b, err := os.ReadFile(TaskOutPath(goodRID)); err == nil {
		json.Unmarshal(b, &out)
	}
	return res, out
}

func readCalls(p string) string { b, _ := os.ReadFile(p); return string(b) }

func TestAptRepair_FixBrokenRefusedOnCriticalRemoval(t *testing.T) {
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	fakeLocks(t, -1, 0, "")
	calls := fakeRepairBins(t, `[ "$1" = -s ] && echo "Remv openssh-server [1:9.6]"; exit 0`)
	res, out := runRepair(t, "fix-broken", "openssh-server")
	if res.Success || !strings.HasPrefix(res.Error, "CRITICAL_REMOVAL: ") || !strings.Contains(res.Error, "openssh-server") {
		t.Fatalf("%+v", res)
	}
	if out.Plan == nil || !reflect.DeepEqual(out.Plan.CriticalRemove, []string{"openssh-server"}) {
		t.Fatalf("plan: %+v", out.Plan)
	}
	if c := readCalls(calls); strings.Contains(c, "apt-get -f install -y") {
		t.Fatalf("the real fix ran:\n%s", c)
	}
}

func TestAptRepair_FixBrokenNoRemovalRunsNoRemove(t *testing.T) {
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	fakeLocks(t, -1, 0, "")
	calls := fakeRepairBins(t, `[ "$1" = -s ] && echo "Inst nginx-common (1.24 x [all])"; exit 0`)
	res, out := runRepair(t, "fix-broken")
	if !res.Success || out.Plan == nil || len(out.Plan.Install) != 1 {
		t.Fatalf("%+v %+v", res, out)
	}
	if c := readCalls(calls); !strings.Contains(c, "apt-get -f install -y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold --no-remove") {
		t.Fatalf("calls:\n%s", c)
	}
}

func TestAptRepair_NeverWithALockHeld(t *testing.T) {
	for _, op := range []string{"configure", "fix-broken", "refresh-index"} {
		t.Run(op, func(t *testing.T) {
			state, _, _ := setupTaskDirs(t)
			os.MkdirAll(state, 0o750)
			fakeLocks(t, 1, 4242, "/usr/bin/dpkg\x00--configure\x00-a\x00")
			calls := fakeRepairBins(t, "exit 0")
			res, out := runRepair(t, op)
			if res.Success || !strings.HasPrefix(res.Error, "LOCK_HELD: ") || !strings.Contains(res.Error, "pid 4242") || len(out.Locks) != 1 {
				t.Fatalf("%+v %+v", res, out)
			}
			if c := readCalls(calls); c != "" {
				t.Fatalf("something ran with the lock held:\n%s", c)
			}
			// the lock file is still there
			if _, err := os.Stat(aptLockFiles[1]); err != nil {
				t.Fatal("a lock file was removed")
			}
		})
	}
}

func TestAptDiagnose_Writes(t *testing.T) {
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	fakeLocks(t, 0, 999, "unattended-upgr")
	fakeRepairBins(t, `case "$1" in check) echo "E: Unmet dependencies"; exit 100;; -s) echo "Remv nexus-broken [1]";; esac`)
	saved := aptRepairBins.dpkg
	os.WriteFile(saved, []byte("#!/bin/sh\necho 'The following packages are only half configured:'\necho ' nexus-broken   a test'\n"), 0o755)
	logf, _ := os.CreateTemp(t.TempDir(), "log")
	m, _ := validateTask("apt-diagnose", goodRID, nil)
	if res := runTaskSteps(m, logf); !res.Success {
		t.Fatalf("%+v", res)
	}
	var d AptDiagnosis
	b, _ := os.ReadFile(TaskOutPath(goodRID))
	json.Unmarshal(b, &d)
	if len(d.Locks) != 1 || d.Locks[0].PID != 999 || d.CheckOK || !strings.Contains(d.CheckOutput, "Unmet") ||
		!reflect.DeepEqual(d.DpkgAudit, []string{"nexus-broken"}) || !reflect.DeepEqual(d.FixBroken.Remove, []string{"nexus-broken"}) {
		t.Fatalf("%+v", d)
	}
}

// Real apt (opt-in: NEXUS_REAL_APT_OP=diagnose|configure|fix-broken|refresh-index,
// as root in a throwaway container — never on a real host).
func TestAptRepair_RealApt(t *testing.T) {
	op := os.Getenv("NEXUS_REAL_APT_OP")
	if op == "" {
		t.Skip("NEXUS_REAL_APT_OP only (throwaway container)")
	}
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	logf, _ := os.CreateTemp(t.TempDir(), "log")
	var m *TaskMeta
	if op == "diagnose" {
		m, _ = validateTask("apt-diagnose", goodRID, nil)
	} else {
		args := []string{op}
		if r := os.Getenv("NEXUS_REAL_APT_REMOVE"); r != "" {
			args = append(args, strings.Split(r, ",")...)
		}
		m, _ = validateTask("apt-repair", goodRID, args)
	}
	res := runTaskSteps(m, logf)
	out, _ := os.ReadFile(TaskOutPath(goodRID))
	lg, _ := os.ReadFile(logf.Name())
	rb, _ := json.Marshal(res)
	if p := os.Getenv("NEXUS_REAL_APT_OUT"); p != "" {
		os.WriteFile(p, []byte(fmt.Sprintf("RESULT %s\nOUT %s\nLOG\n%s", rb, out, lg)), 0o644)
	}
}

func TestAptRepair_FixBrokenSimulationFailureStops(t *testing.T) {
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	fakeLocks(t, -1, 0, "")
	calls := fakeRepairBins(t, `[ "$1" = -s ] && { echo "E: Unable to correct problems"; exit 100; }; exit 0`)
	res, out := runRepair(t, "fix-broken")
	if res.Success || !strings.Contains(res.Error, "simulation failed") || out.Plan == nil || out.Plan.OK {
		t.Fatalf("%+v %+v", res, out.Plan)
	}
	if c := readCalls(calls); strings.Contains(c, "apt-get -f install -y") {
		t.Fatalf("the real fix ran after a failed simulation:\n%s", c)
	}
}

func TestAptRepair_FixBrokenConfirmedRemovals(t *testing.T) {
	big := []string{"fix-broken"}
	for i := 0; i <= maxTaskPackages; i++ {
		big = append(big, fmt.Sprintf("p%d", i))
	}
	if _, err := validateTask("apt-repair", goodRID, big); err == nil {
		t.Fatal("more confirmed removals than the cap accepted")
	}
	m, err := validateTask("apt-repair", goodRID, []string{"fix-broken", "nexus-broken", "libfoo1"})
	if err != nil || m.Target != "fix-broken" || !reflect.DeepEqual(m.Packages, []string{"nexus-broken", "libfoo1"}) {
		t.Fatalf("%v %+v", err, m)
	}
	sim := `[ "$1" = -s ] && { echo "Remv nexus-broken [1.0]"; echo "Remv libfoo1:amd64 [2]"; }; exit 0`
	cases := []struct {
		name      string
		confirmed []string
		changed   string // "" = runs
	}{
		{"exactly the confirmed list", []string{"nexus-broken", "libfoo1"}, ""},
		{"confirmed list wider than the plan", []string{"nexus-broken", "libfoo1", "other"}, ""},
		{"one removal not confirmed", []string{"nexus-broken"}, "libfoo1"},
		{"nothing confirmed", nil, "nexus-broken, libfoo1"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			state, _, _ := setupTaskDirs(t)
			os.MkdirAll(state, 0o750)
			fakeLocks(t, -1, 0, "")
			calls := fakeRepairBins(t, sim)
			res, out := runRepair(t, "fix-broken", c.confirmed...)
			ran := strings.Contains(readCalls(calls), "apt-get -f install -y")
			if c.changed == "" {
				if !res.Success || !ran || strings.Contains(readCalls(calls), "--no-remove") {
					t.Fatalf("%+v ran=%v", res, ran)
				}
				return
			}
			if res.Success || ran || res.Error != "PLAN_CHANGED: fix-broken would now also remove "+c.changed+" — not in the confirmed list; diagnose again" {
				t.Fatalf("%+v ran=%v", res, ran)
			}
			if out.Plan == nil || len(out.Plan.Remove) != 2 {
				t.Fatalf("the new plan must be returned: %+v", out.Plan)
			}
		})
	}
}
