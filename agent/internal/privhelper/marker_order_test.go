package privhelper

import (
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// NUM-LOG — the journal's step markers: the screens show the step from the
// LAST `[nexus-task] run:` marker (task-step.ts), and the backend numbers the
// lines by their place in the log. So every line a command writes must come
// AFTER its own marker — never before it, never after the next one (output
// buffered and written late), and one marker never covers two commands.
//
// Every binary of every task type is replaced by a fake that writes its lines
// to stdout AND stderr tagged with its pid; the log is then checked.

var cmdLineRe = regexp.MustCompile(`^(?:OUT|ERR) pid=(\d+)`)

// checkMarkerOrder — "" when every command line follows its own marker.
func checkMarkerOrder(log string) string {
	segment := -1              // index of the current marker, -1 = none yet
	owner := map[int]string{}  // segment → the pid writing under it
	seenIn := map[string]int{} // pid → its segment
	for i, l := range strings.Split(log, "\n") {
		if strings.HasPrefix(l, "[nexus-task] run: ") || strings.HasPrefix(l, "[nexus-task] dpkg --audit:") {
			segment++
			continue
		}
		m := cmdLineRe.FindStringSubmatch(l)
		if m == nil {
			continue
		}
		pid := m[1]
		switch {
		case segment < 0:
			return "line " + strconv.Itoa(i+1) + ": a command line before any marker: " + l
		case seenIn[pid] != 0 && seenIn[pid]-1 != segment:
			return "line " + strconv.Itoa(i+1) + ": a command line after the next marker (written late): " + l
		case owner[segment] != "" && owner[segment] != pid:
			return "line " + strconv.Itoa(i+1) + ": two commands under one marker (one has no marker): " + l
		}
		owner[segment] = pid
		seenIn[pid] = segment + 1
	}
	return ""
}

func TestMarkerOrder_Checker(t *testing.T) {
	ok := "[nexus-task] run: a\nOUT pid=1 a\nERR pid=1\n[nexus-task] skip: x\n[nexus-task] run: b\nOUT pid=2 b\n"
	if r := checkMarkerOrder(ok); r != "" {
		t.Fatal(r)
	}
	for name, bad := range map[string]string{
		"before any marker": "OUT pid=1 a\n[nexus-task] run: a\n",
		"written late":      "[nexus-task] run: a\nOUT pid=1 a\n[nexus-task] run: b\nOUT pid=2 b\nERR pid=1\n",
		"marker missing":    "[nexus-task] run: a\nOUT pid=1 a\nOUT pid=2 b\n",
		"precedes its own":  "[nexus-task] run: a\nOUT pid=1 a\nOUT pid=2 b\n[nexus-task] run: b\n",
	} {
		if checkMarkerOrder(bad) == "" {
			t.Errorf("%s: not caught", name)
		}
	}
}

// fakeAllBins — every binary the tasks run (the variables) → one fake.
func fakeAllBins(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	fake := filepath.Join(dir, "fake")
	os.WriteFile(fake, []byte(`#!/bin/sh
echo "OUT pid=$$ $(basename "$0") $*"
echo "ERR pid=$$" >&2
case "$(basename "$0")" in
  needrestart) echo "NEEDRESTART-SVC: cron.service" ;;
esac
echo "OUT pid=$$ done"
exit 0
`), 0o755)
	link := func(name string) string {
		p := filepath.Join(dir, name)
		os.Symlink(fake, p)
		return p
	}
	sA, sR, sC, sS, sN, sL, sSS, sSh, sK := aptGetBin, aptRepairBins, aptCheckBins, systemctlBin, needrestartBin, lynisBins, ssBins, scriptShell, kernelRelease
	sT := map[string][]string{}
	for k, v := range sysctlTargets {
		sT[k] = v
	}
	aptGetBin = link("apt-get")
	aptRepairBins.dpkg, aptRepairBins.aptGet = link("dpkg"), aptGetBin
	aptCheckBins.aptGet, aptCheckBins.aptMark, aptCheckBins.aptCache, aptCheckBins.dpkgQuery = aptGetBin, link("apt-mark"), link("apt-cache"), link("dpkg-query")
	systemctlBin, needrestartBin = link("systemctl"), link("needrestart")
	lynisBins, ssBins = []string{link("lynis")}, []string{link("ss")}
	scriptShell = link("bash")
	kernelRelease = func() string { return "6.8.0-31-generic" }
	for k, v := range sysctlTargets {
		sysctlTargets[k] = append([]string{link("sysctl")}, v[1:]...)
	}
	t.Cleanup(func() {
		aptGetBin, aptRepairBins, aptCheckBins, systemctlBin, needrestartBin, lynisBins, ssBins, scriptShell, kernelRelease = sA, sR, sC, sS, sN, sL, sSS, sSh, sK
		for k, v := range sT {
			sysctlTargets[k] = v
		}
	})
}

func TestMarkerOrder_EveryTaskType(t *testing.T) {
	cases := []struct {
		typ  string
		args []string
	}{
		{"pkg-install", []string{"htop"}},
		{"pkg-remove", []string{"htop"}},
		{"apt-upgrade", nil},
		{"apt-security", nil},
		{"apt-check", nil},
		{"apt-diagnose", nil},
		{"apt-repair", []string{"configure"}},
		{"apt-repair", []string{"fix-broken"}},
		{"apt-repair", []string{"refresh-index"}},
		{"svc-restart", []string{"cron.service"}},
		{"listening-ports", nil},
		{"pkg-plan", []string{"install", "htop"}},
		{"lynis-audit", nil},
		{"sysctl-apply", []string{"network"}},
		{"harden_fail2ban", nil},
		{"install_shipper", nil},
	}
	covered := map[string]bool{}
	for _, c := range cases {
		covered[c.typ] = true
		t.Run(c.typ+" "+strings.Join(c.args, " "), func(t *testing.T) {
			setupTaskDirs(t)
			fakeAllBins(t)
			logf, _ := os.CreateTemp(t.TempDir(), "log")
			m, err := validateTask(c.typ, goodRID, c.args)
			if err != nil {
				t.Fatal(err)
			}
			runTaskSteps(m, logf)
			logf.Close()
			b, _ := os.ReadFile(logf.Name())
			if !regexp.MustCompile(`(?m)^(?:OUT|ERR) pid=`).Match(b) {
				t.Fatalf("no command wrote to the log — the fakes are not used:\n%s", b)
			}
			if r := checkMarkerOrder(string(b)); r != "" {
				t.Fatalf("%s\n--- log ---\n%s", r, b)
			}
		})
	}
	// every task type that runs a command is covered (script needs its staged file,
	// the installers share harden_fail2ban's / install_shipper's loop)
	for typ := range taskTypes {
		switch typ {
		case "script", "install_node_exporter", "enable_auto_updates":
			continue
		}
		if !covered[typ] {
			t.Errorf("task type %s not covered by the marker-order test", typ)
		}
	}
}
