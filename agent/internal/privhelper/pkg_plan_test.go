package privhelper

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/nexus/agent/internal/pkgsearch"
)

// PKG-SEARCH — pkg-plan: a read-only task whose arguments are an operation
// and ONE package name; its simulation is the install / remove task's own
// step simulated (never a second definition).
func TestPkgPlan_Validate(t *testing.T) {
	for _, ok := range [][]string{{"install", "nginx"}, {"remove", "postfix"}, {"install", "g++"}} {
		m, err := validateTask("pkg-plan", goodRID, ok)
		if err != nil || m.Target != ok[0] || !reflect.DeepEqual(m.Packages, []string{ok[1]}) {
			t.Errorf("%v: %v %+v", ok, err, m)
		}
	}
	for _, bad := range [][]string{nil, {"install"}, {"purge", "htop"}, {"upgrade", "htop"}, {"install", "htop", "vim"},
		{"install", "-oDpkg::Pre-Invoke::=/bin/sh"}, {"install", "htop=1.0"}, {"install", "../x"}, {"remove", "Htop"}, {"install", ""}} {
		if _, err := validateTask("pkg-plan", goodRID, bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
	if taskTypes["pkg-plan"] != 90 {
		t.Error("pkg-plan limit")
	}
	if usesApt("pkg-plan") {
		t.Error("pkg-plan is read-only: no needrestart / dpkg audit")
	}
}

func TestPkgPlan_StepsAreTheTasksSimulation(t *testing.T) {
	for _, op := range []string{"install", "remove"} {
		typ := map[string]string{"install": "pkg-install", "remove": "pkg-remove"}[op]
		m, _ := validateTask("pkg-plan", goodRID, []string{op, "htop"})
		st := taskSteps(m)
		task := taskSteps(&TaskMeta{Type: typ, Packages: []string{"htop"}})[0]
		if len(st) != 3 || !reflect.DeepEqual(st[0].argv, simulateStep(task).argv) || st[0].name != "apt-get -s "+op {
			t.Fatalf("%s: %+v", op, st)
		}
		for _, s := range st {
			if aptMutation(s) {
				t.Errorf("%s: %q would change the system", op, s.argv)
			}
			for _, a := range s.argv {
				if a == "-y" || a == "-f" || a == "purge" || a == "autoremove" {
					t.Errorf("%s: %q", op, s.argv)
				}
			}
		}
		if !reflect.DeepEqual(st[1].argv, []string{aptCheckBins.aptCache, "show", "--"}) ||
			!reflect.DeepEqual(st[2].argv, []string{aptCheckBins.dpkgQuery, "-W", pkgsearch.RemovedSizeFormat, "--"}) {
			t.Errorf("size steps %+v", st[1:])
		}
	}
}

func TestPkgPlan_SizeArgsFromTheSimulation(t *testing.T) {
	sim := pkgsearch.Sim{
		Install: []pkgsearch.PlanPackage{{Name: "nginx", Version: "1.26.0-1ubuntu1"}, {Name: "perl-base", Version: "5.40.1-7ubuntu0.5"},
			{Name: "evil", Version: "-oX"}, {Name: "-o", Version: "1"}, {Name: "bad", Version: "1 2"}, {Name: "e", Version: "1:2.0~rc1+dfsg-3"}},
		Remove: []pkgsearch.PlanPackage{{Name: "postfix"}, {Name: "--purge"}},
	}
	if got := PlanShowArgs(sim); !reflect.DeepEqual(got, []string{"nginx=1.26.0-1ubuntu1", "perl-base=5.40.1-7ubuntu0.5", "e=1:2.0~rc1+dfsg-3"}) {
		t.Errorf("show args %q", got)
	}
	if got := PlanRemovedArgs(sim); !reflect.DeepEqual(got, []string{"postfix"}) {
		t.Errorf("removed args %q", got)
	}
}

// runPkgPlan with fake apt-get / apt-cache / dpkg-query: the simulation's
// output (a real one) goes to .out, the sizes are asked for exactly what the
// plan installs (name=version) and removes; an unknown package is the plan's
// answer, not a failed task.
func TestPkgPlan_Run(t *testing.T) {
	for _, c := range []struct {
		name, fixture string
		exit          int
		show, removed bool
	}{
		{"exim4-daemon-light", "plan-install-exim.txt", 0, true, true},
		{"zzzz", "plan-install-zzzz.txt", 100, false, false},
		// a failed simulation (exit ≠ 0) is never sized, even with Inst lines
		{"exim4-daemon-light", "plan-install-exim.txt", 100, false, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			state, _, _ := setupTaskDirs(t)
			if err := os.MkdirAll(state, 0o750); err != nil {
				t.Fatal(err)
			}
			dir := t.TempDir()
			fx, _ := filepath.Abs(filepath.Join("..", "pkgsearch", "testdata", "resolute", c.fixture))
			calls := filepath.Join(dir, "calls")
			mk := func(name, body string) string {
				p := filepath.Join(dir, name)
				os.WriteFile(p, []byte("#!/bin/sh\nprintf '%s\\n' \""+name+" $*\" >> "+calls+"\n"+body), 0o755)
				return p
			}
			sA, sC := aptGetBin, aptCheckBins
			t.Cleanup(func() { aptGetBin, aptCheckBins = sA, sC })
			aptGetBin = mk("apt-get", "cat "+fx+"\nexit "+map[int]string{0: "0", 100: "100"}[c.exit]+"\n")
			aptCheckBins.aptCache = mk("apt-cache", "printf 'Package: nginx\\nSize: 10\\nInstalled-Size: 2\\n\\n'\n")
			aptCheckBins.dpkgQuery = mk("dpkg-query", "printf 'postfix\\t4000\\n'\n")
			logf, _ := os.CreateTemp(dir, "log")
			m, _ := validateTask("pkg-plan", goodRID, []string{"install", c.name})
			res := runTaskSteps(m, logf)
			if !res.Success {
				t.Fatalf("%+v", res)
			}
			b, err := os.ReadFile(TaskOutPath(goodRID))
			if err != nil {
				t.Fatal(err)
			}
			var raw PlanRaw
			json.Unmarshal(b, &raw)
			want, _ := os.ReadFile(fx)
			if raw.Simulation != string(want) || raw.SimulationExit != c.exit {
				t.Errorf("simulation not kept as is (exit %d)", raw.SimulationExit)
			}
			cl, _ := os.ReadFile(calls)
			got := string(cl)
			if !strings.HasPrefix(got, "apt-get -s install -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "+c.name+"\n") {
				t.Errorf("calls:\n%s", got)
			}
			if c.show != strings.Contains(got, "apt-cache show -- ") || c.removed != strings.Contains(got, "dpkg-query -W") {
				t.Errorf("calls:\n%s", got)
			}
			if c.show {
				if !strings.Contains(got, " exim4-daemon-light=") || !strings.Contains(got, " perl-base=") || !strings.Contains(got, `dpkg-query -W -f=${Package}\t${Installed-Size}\n -- postfix`+"\n") {
					t.Errorf("calls:\n%s", got)
				}
				if !strings.Contains(raw.Show, "Size: 10") || raw.Removed != "postfix\t4000\n" {
					t.Errorf("sizes %+v", raw)
				}
			}
			lg, _ := os.ReadFile(logf.Name())
			if !strings.HasPrefix(string(lg), "[nexus-task] run: apt-get -s install\n") {
				t.Errorf("log:\n%s", lg)
			}
		})
	}
}
