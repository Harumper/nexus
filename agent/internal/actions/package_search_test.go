package actions

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/nexus/agent/internal/collector"
	"github.com/nexus/agent/internal/pkgsearch"
	"github.com/nexus/agent/internal/privhelper"
)

// PKG-SEARCH — package.search reads apt in the agent's unit (no sudo);
// package.plan is the pkg-plan task, its in-unit fallback runs the same
// commands (the plan() helper below drives that fallback). The outputs are
// the real ones of internal/pkgsearch/testdata (Ubuntu 24.04, 26.04, Debian 12).

func pfx(t *testing.T, d, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "pkgsearch", "testdata", d, name))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

type fakeRun struct {
	calls [][]string
	out   map[string]string // key = argv[1] ("search", "-W", "policy", "-s", "show")
	rc    map[string]int
}

func (f *fakeRun) run(argv ...string) (string, int, error) {
	f.calls = append(f.calls, append([]string{}, argv...))
	k := argv[1]
	return f.out[k], f.rc[k], nil
}

func withPkgFake(t *testing.T, f *fakeRun, pm collector.PackageManager) {
	t.Helper()
	oldR, oldPM, oldS := pkgRunner, detectPM, aptIndexStamps
	pkgRunner = f.run
	detectPM = func() collector.PackageManager { return pm }
	d := t.TempDir()
	stamp := filepath.Join(d, "partial")
	os.Mkdir(stamp, 0o700)
	at := time.Date(2026, 12, 14, 8, 30, 0, 0, time.UTC)
	os.Chtimes(stamp, at, at)
	aptIndexStamps = []string{stamp, filepath.Join(d, "missing")}
	t.Cleanup(func() { pkgRunner, detectPM, aptIndexStamps = oldR, oldPM, oldS })
}

func TestPackageSearch_Validate(t *testing.T) {
	a := &PackageSearchAction{}
	for _, q := range []interface{}{nil, 3, "", "-oAPT::x=1", "a b", "ng*", "$(id)", strings.Repeat("a", 65)} {
		if err := a.Validate(map[string]interface{}{"query": q}); err == nil {
			t.Errorf("%v accepted", q)
		}
	}
	if err := a.Validate(map[string]interface{}{"query": " G++ "}); err != nil {
		t.Error(err)
	}
}

func TestPackageSearch_RealOutputs_CommandsAndAnswer(t *testing.T) {
	for _, d := range []string{"noble", "resolute", "bookworm"} {
		t.Run(d, func(t *testing.T) {
			f := &fakeRun{out: map[string]string{
				"search": pfx(t, d, "search-nginx.txt"), "-W": pfx(t, d, "status-nginx.txt"), "policy": pfx(t, d, "policy-nginx.txt"),
			}, rc: map[string]int{"-W": 1}} // dpkg-query: 1 = some names unknown to dpkg, normal
			withPkgFake(t, f, collector.PMApt)
			res, err := (&PackageSearchAction{}).Execute(map[string]interface{}{"query": " NGINX "})
			if err != nil {
				t.Fatal(err)
			}
			s := res.(pkgsearch.Search)
			if s.Query != "nginx" || s.Results[0].Name != "nginx" || len(s.Results) != pkgsearch.MaxResults || s.Total <= pkgsearch.MaxResults || s.IndexUpdatedAt != "2026-12-14T08:30:00Z" {
				t.Fatalf("%+v", s)
			}
			if len(f.calls) != 3 {
				t.Fatalf("%d calls", len(f.calls))
			}
			if !reflect.DeepEqual(f.calls[0], []string{"/usr/bin/apt-cache", "search", "--names-only", "nginx"}) {
				t.Errorf("search argv %q", f.calls[0])
			}
			names := []string{}
			for _, r := range s.Results {
				names = append(names, r.Name)
			}
			if !reflect.DeepEqual(f.calls[1], append([]string{"/usr/bin/dpkg-query", "-W", pkgsearch.StatusFormat, "--"}, names...)) {
				t.Errorf("dpkg-query argv %q", f.calls[1])
			}
			if !reflect.DeepEqual(f.calls[2], append([]string{"/usr/bin/apt-cache", "policy", "--"}, names...)) {
				t.Errorf("policy argv %q", f.calls[2])
			}
			for _, c := range f.calls {
				if strings.Contains(strings.Join(c, " "), "sudo") || filepath.Base(c[0]) == "apt" {
					t.Errorf("never sudo nor apt: %q", c)
				}
			}
		})
	}
}

func TestPackageSearch_EscapedRegex_NoMatch_Failures(t *testing.T) {
	f := &fakeRun{out: map[string]string{"search": ""}}
	withPkgFake(t, f, collector.PMApt)
	res, err := (&PackageSearchAction{}).Execute(map[string]interface{}{"query": "g++"})
	if err != nil {
		t.Fatal(err)
	}
	if f.calls[0][3] != `g\+\+` || len(f.calls) != 1 {
		t.Errorf("calls %q", f.calls)
	}
	if s := res.(pkgsearch.Search); s.Total != 0 || len(s.Results) != 0 {
		t.Errorf("%+v", s)
	}
	// apt-cache failing, dpkg-query > 1, policy failing → errors, never a partial list
	for _, k := range []string{"search", "-W", "policy"} {
		f := &fakeRun{out: map[string]string{"search": "nginx - small web server\n"}, rc: map[string]int{k: 2}}
		withPkgFake(t, f, collector.PMApt)
		if _, err := (&PackageSearchAction{}).Execute(map[string]interface{}{"query": "nginx"}); err == nil {
			t.Errorf("%s rc 2 accepted", k)
		}
	}
	// not apt
	withPkgFake(t, &fakeRun{}, collector.PMDnf)
	if _, err := (&PackageSearchAction{}).Execute(map[string]interface{}{"query": "nginx"}); err == nil || !strings.HasPrefix(err.Error(), "UNSUPPORTED:") {
		t.Errorf("dnf: %v", err)
	}
}

func TestPackagePlan_Validate(t *testing.T) {
	a := &PackagePlanAction{}
	bad := []map[string]interface{}{
		{"operation": "purge", "package": "nginx"}, {"operation": "install"}, {"operation": "install", "package": "-oDPkg::Pre-Invoke::=id"},
		{"operation": "remove", "package": "Nginx"}, {"operation": "remove", "package": "a b"}, {"operation": "install", "package": 3},
	}
	for _, p := range bad {
		if err := a.Validate(p); err == nil {
			t.Errorf("%v accepted", p)
		}
	}
	if err := a.Validate(map[string]interface{}{"operation": "install", "package": "g++"}); err != nil {
		t.Error(err)
	}
}

func plan(t *testing.T, op, name, simOut string, show, rsize string) Plan {
	t.Helper()
	f := &fakeRun{out: map[string]string{"-s": simOut, "show": show, "-W": rsize}}
	withPkgFake(t, f, collector.PMApt)
	res, err := (&PackagePlanAction{}).Execute(map[string]interface{}{"operation": op, "package": name})
	if err != nil {
		t.Fatal(err)
	}
	// the simulation = the task's step with -s, without -y — as nexus-agent, no sudo
	want := []string{"/usr/bin/apt-get", "-s", op, "-q"}
	if op == "install" {
		want = append(want, "-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold")
	}
	want = append(want, name)
	if !reflect.DeepEqual(f.calls[0], want) {
		t.Errorf("sim argv %q, want %q", f.calls[0], want)
	}
	if res.(Plan).Execution != PlanExecUnitFallback {
		t.Errorf("execution %q", res.(Plan).Execution)
	}
	return res.(Plan)
}

func TestPackagePlan_RealOutputs(t *testing.T) {
	for _, d := range []string{"noble", "resolute", "bookworm"} {
		t.Run(d, func(t *testing.T) {
			p := plan(t, "install", "nginx", pfx(t, d, "plan-install-nginx.txt"), pfx(t, d, "show-nginx.txt"), "")
			if !p.OK || p.Target == nil || p.Target.Name != "nginx" || p.Target.Version == "" || len(p.Target.Origins) == 0 || len(p.Remove) != 0 || len(p.Refused) != 0 || p.RefusalCode != "" {
				t.Fatalf("%+v", p)
			}
			if p.DownloadBytes <= 0 || p.InstalledDelta <= 0 || p.IndexUpdatedAt != "2026-12-14T08:30:00Z" {
				t.Errorf("sizes %d %d", p.DownloadBytes, p.InstalledDelta)
			}
			// a removal along the way (exim replaces postfix): shown, not refused (not critical)
			e := plan(t, "install", "exim4-daemon-light", pfx(t, d, "plan-install-exim.txt"), "", "")
			if len(e.Remove) != 1 || e.Remove[0].Name != "postfix" || e.Remove[0].Critical || len(e.Refused) != 0 {
				t.Errorf("exim %+v", e.Remove)
			}
			r := plan(t, "remove", "postfix", pfx(t, d, "plan-remove-postfix.txt"), "", pfx(t, d, "rsize-postfix.txt"))
			if r.Target == nil || r.Target.Name != "postfix" || r.InstalledDelta >= 0 || len(r.Refused) != 0 {
				t.Errorf("remove postfix %+v", r)
			}
			// SAFE-APT: sudo is a system package, never removed even when asked
			s := plan(t, "remove", "sudo", pfx(t, d, "plan-remove-sudo.txt"), "", "")
			if !reflect.DeepEqual(s.Refused, []string{"sudo"}) || s.RefusalCode != "CRITICAL_REMOVAL" || !s.Remove[0].Critical {
				t.Errorf("sudo %+v", s)
			}
			a := plan(t, "remove", "apt", pfx(t, d, "plan-remove-apt.txt"), "", "")
			if a.RefusalCode != "CRITICAL_REMOVAL" || !strings.Contains(strings.Join(a.Refused, ","), "essential packages") {
				t.Errorf("apt %+v", a)
			}
			if n := plan(t, "install", "bash", pfx(t, d, "plan-install-bash.txt"), "", ""); !n.OK || !n.Nothing {
				t.Errorf("bash %+v", n)
			}
			if n := plan(t, "remove", "htop", pfx(t, d, "plan-remove-htop.txt"), "", ""); !n.OK || !n.Nothing {
				t.Errorf("htop %+v", n)
			}
			z := plan(t, "install", "zzzz", pfx(t, d, "plan-install-zzzz.txt"), "", "")
			if z.OK || z.Error != "Unable to locate package zzzz" || len(z.Install) != 0 {
				t.Errorf("zzzz %+v", z)
			}
		})
	}
}

// package.search: in the agent's unit, no sudo, no task. package.plan: the
// pkg-plan task (privhelper), never sudo directly.
func TestPackageSearch_NoSudoInSource(t *testing.T) {
	b, _ := os.ReadFile("package_search.go")
	src := string(b)
	if strings.Contains(src, `"sudo"`) || strings.Contains(src, "/usr/bin/sudo") {
		t.Error("no sudo in package_search.go")
	}
	if strings.Count(src, "RunTask(") != 1 || !strings.Contains(src, `RunTask(rid, a.ID(), "pkg-plan", []string{op, name})`) {
		t.Error("the only task is package.plan's pkg-plan")
	}
	search := src[strings.Index(src, "func (a *PackageSearchAction) Execute("):strings.Index(src, "// ---- package.plan")]
	if strings.Contains(search, "RunTask") || strings.Contains(search, "privhelper.") {
		t.Error("package.search runs in the agent's unit")
	}
}

// package.plan = the pkg-plan task (as root, like the install task: phasing);
// the agent only parses its .out. The in-unit path only when the task cannot
// start, marked unit-fallback.
func TestPackagePlan_ThroughTheTask(t *testing.T) {
	state, logs := taskDirs(t)
	sim, _ := os.ReadFile(filepath.Join("..", "pkgsearch", "testdata", "resolute", "plan-install-exim.txt"))
	var launched []string
	launchTaskCmd = func(typ, r string, args []string) ([]byte, error) {
		launched = append(launched, typ+" "+r+" "+strings.Join(args, " "))
		writeJSON(t, filepath.Join(state, r+".json"), TaskMeta{RequestID: r, Type: typ, Target: args[0], Packages: args[1:], CreatedAt: time.Now().UTC().Format(time.RFC3339)})
		os.WriteFile(filepath.Join(logs, r+".log"), []byte("[nexus-task] run: apt-get -s install\n"), 0o644)
		writeJSON(t, filepath.Join(state, r+".out"), privhelper.PlanRaw{Simulation: string(sim), Removed: "postfix\t4000\n",
			Show: "Package: exim4-daemon-light\nSize: 1000\nInstalled-Size: 50\n\n"})
		writeJSON(t, filepath.Join(state, r+".result.json"), TaskResult{RequestID: r, Success: true})
		return []byte("started"), nil
	}
	unitActive = func(string) bool { return true }
	f := &fakeRun{out: map[string]string{}}
	withPkgFake(t, f, collector.PMApt)
	var progress int
	OnTaskProgress = func(string, string, string, int, int64) { progress++ }
	defer func() { OnTaskProgress = nil }()

	res, err := (&PackagePlanAction{}).ExecuteRequest(rid, map[string]interface{}{"operation": "install", "package": "exim4-daemon-light"})
	if err != nil {
		t.Fatal(err)
	}
	p := res.(Plan)
	if !reflect.DeepEqual(launched, []string{"pkg-plan " + rid + " install exim4-daemon-light"}) || len(f.calls) != 0 {
		t.Fatalf("launched %q, in-unit calls %q", launched, f.calls)
	}
	if p.Execution != PlanExecTask || !p.OK || p.Target == nil || p.Target.Size != 1000 || len(p.Remove) != 1 || p.Remove[0].ISizeKiB != 4000 || p.InstalledDelta != 50-4000 {
		t.Errorf("%+v", p)
	}
	if progress != 0 {
		t.Error("a plan streams no journal")
	}
	// the answer is the same when the agent re-attaches after a restart
	if a, d, err := ResumeTask(TaskMeta{RequestID: rid, Type: "pkg-plan", Target: "install", Packages: []string{"exim4-daemon-light"}}); err != nil || a != "package.plan" || d.(Plan).Execution != PlanExecTask {
		t.Errorf("resume %s %v", a, err)
	}
	if o := optsFor("pkg-plan"); !o.quiet || o.poll != planPoll || planPoll > 100*time.Millisecond {
		t.Errorf("pkg-plan opts %+v", o)
	}

	// a failed task = an error, never a plan computed elsewhere
	r2 := "req_00000000000000000000000000000002"
	launchTaskCmd = func(typ, r string, args []string) ([]byte, error) {
		writeJSON(t, filepath.Join(state, r+".json"), TaskMeta{RequestID: r, Type: typ, CreatedAt: time.Now().UTC().Format(time.RFC3339)})
		writeJSON(t, filepath.Join(state, r+".result.json"), TaskResult{RequestID: r, Success: false, Error: "apt-get -s install could not run"})
		return []byte("started"), nil
	}
	if _, err := (&PackagePlanAction{}).ExecuteRequest(r2, map[string]interface{}{"operation": "install", "package": "htop"}); err == nil || !strings.Contains(err.Error(), "could not run") || len(f.calls) != 0 {
		t.Errorf("failed task: %v %q", err, f.calls)
	}

	// the task cannot start (old sudoers…): the in-unit plan, marked
	launchTaskCmd = func(string, string, []string) ([]byte, error) {
		return []byte("sudo: a password is required"), os.ErrPermission
	}
	f.out = map[string]string{"-s": string(sim)}
	res, err = (&PackagePlanAction{}).ExecuteRequest("req_00000000000000000000000000000003", map[string]interface{}{"operation": "install", "package": "exim4-daemon-light"})
	if err != nil || res.(Plan).Execution != PlanExecUnitFallback || len(f.calls) == 0 {
		t.Errorf("fallback %v %+v", err, res)
	}
	// no request id (never from the backend): in the unit too
	if res, err := (&PackagePlanAction{}).Execute(map[string]interface{}{"operation": "install", "package": "exim4-daemon-light"}); err != nil || res.(Plan).Execution != PlanExecUnitFallback {
		t.Errorf("%v %+v", err, res)
	}
}
