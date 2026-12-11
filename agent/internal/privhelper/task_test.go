package privhelper

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/nexus/agent/internal/aptcheck"
	"github.com/nexus/agent/internal/sysenv"
)

// BUGS-R0 3b — `privhelper task` is the security boundary of the transient
// tasks (the unit itself runs as root without a sandbox). These tests forge
// arguments the way a compromised agent (nexus-agent shell + `sudo privhelper *`)
// would, and check that nothing reaches systemd-run / apt / bash.

const goodRID = "req_0123456789abcdef0123456789abcdef"

func TestTask_RefusesForgedRequestIDs(t *testing.T) {
	for _, rid := range []string{
		"", "req_", "req_0123", goodRID + "0", "REQ_0123456789abcdef0123456789abcdef",
		"req_0123456789ABCDEF0123456789abcdef", "req_0123456789abcdef0123456789abcde/",
		"../../etc/passwd", "req_0123456789abcdef0123456789abcdef.service",
		"x --property=User=root", "req_0123456789abcdef0123456789abcdef\n", "-req",
	} {
		if _, err := validateTask("apt-upgrade", rid, nil); err == nil {
			t.Errorf("request id %q accepted", rid)
		}
	}
}

func TestTask_RefusesUnknownTypesAndExtraArgs(t *testing.T) {
	for _, typ := range []string{"", "apt", "bash", "shell", "pkg", "apt-upgrade ", "APT-UPGRADE", "--", "../script"} {
		if _, err := validateTask(typ, goodRID, nil); err == nil {
			t.Errorf("type %q accepted", typ)
		}
	}
	// no free argument for the fixed types
	for _, typ := range []string{"apt-upgrade", "apt-security", "install_node_exporter", "install_shipper", "harden_fail2ban", "enable_auto_updates"} {
		for _, extra := range [][]string{{"-o"}, {"--property=ExecStart=/bin/sh"}, {"vim"}} {
			if _, err := validateTask(typ, goodRID, extra); err == nil {
				t.Errorf("%s accepted extra args %v", typ, extra)
			}
		}
	}
}

func TestTask_RefusesForgedPackageNames(t *testing.T) {
	for _, args := range [][]string{
		{},
		{"-oDpkg::Pre-Invoke::=/bin/sh"},
		{"-o", "APT::Update::Pre-Invoke::=id"},
		{"--allow-unauthenticated", "x"},
		{"vim;id"}, {"vim id"}, {"Vim"}, {"vim/../../x"}, {"vim$(id)"}, {"vim:amd64"}, {"vim\n"},
		{"+x"}, {".x"},
	} {
		for _, typ := range []string{"pkg-install", "pkg-remove"} {
			if _, err := validateTask(typ, goodRID, args); err == nil {
				t.Errorf("%s accepted %q", typ, args)
			}
		}
	}
	many := make([]string, maxTaskPackages+1)
	for i := range many {
		many[i] = "p" + strings.Repeat("a", i%5) + string(rune('a'+i%26))
	}
	if _, err := validateTask("pkg-install", goodRID, many); err == nil {
		t.Error("more than 50 packages accepted")
	}
	m, err := validateTask("pkg-install", goodRID, []string{"htop", "htop", "lib+x.y-1"})
	if err != nil || !reflect.DeepEqual(m.Packages, []string{"htop", "lib+x.y-1"}) {
		t.Fatalf("valid names refused / not deduplicated: %v %v", m, err)
	}
}

func TestTask_SysctlOnlyFixedTargets(t *testing.T) {
	for _, args := range [][]string{{}, {"/etc/sysctl.conf"}, {"-p"}, {"network", "coredump"}, {"../network"}, {"NETWORK"}} {
		if _, err := validateTask("sysctl-apply", goodRID, args); err == nil {
			t.Errorf("sysctl-apply accepted %q", args)
		}
	}
	m, _ := validateTask("sysctl-apply", goodRID, []string{"network"})
	if got := taskSteps(m)[0].argv; !reflect.DeepEqual(got, []string{"/usr/sbin/sysctl", "-e", "-p", "/etc/sysctl.d/99-nexus-network.conf"}) {
		t.Fatalf("sysctl argv = %v", got)
	}
}

func TestTask_ScriptTimeoutBounds(t *testing.T) {
	for _, to := range []string{"0", "-5", "301", "1e3", "60s", "", " 60", "999999999999"} {
		if _, err := validateTask("script", goodRID, []string{"/var/lib/nexus-agent/s.sh", "/var/lib/nexus-agent/s.sig", to}); err == nil {
			t.Errorf("script timeout %q accepted", to)
		}
	}
	if _, err := validateTask("script", goodRID, []string{"a", "b"}); err == nil {
		t.Error("script without timeout accepted")
	}
}

// The systemd-run argv is FIXED: only the validated request id and type appear.
func TestTask_SystemdRunArgvIsFixed(t *testing.T) {
	m, err := validateTask("pkg-install", goodRID, []string{"htop"})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{
		"/usr/bin/systemd-run", "--quiet", "--collect",
		"--unit=nexus-task-" + goodRID,
		"--description=Nexus task pkg-install " + goodRID,
		"--property=RuntimeMaxSec=1800",
		"--", "/usr/local/bin/nexus-agent", "privhelper", "task-run", goodRID,
	}
	if got := systemdRunArgv(m); !reflect.DeepEqual(got, want) {
		t.Fatalf("argv\n got %q\nwant %q", got, want)
	}
	for _, a := range systemdRunArgv(m) {
		if strings.Contains(a, "htop") {
			t.Fatal("a package name reached systemd-run's argv (must come from the root-owned meta)")
		}
	}
	s, _ := validateTask("script", goodRID, []string{"x", "y", "42"})
	if got := systemdRunArgv(s)[5]; got != "--property=RuntimeMaxSec=42" {
		t.Fatalf("script limit = %q", got)
	}
}

// End to end through doTask with a fake systemd-run: a forged call writes no
// meta and never reaches systemd-run.
func setupTaskDirs(t *testing.T) (state, logs, called string) {
	t.Helper()
	tmp := t.TempDir()
	state = filepath.Join(tmp, "nexus-tasks")
	logs = filepath.Join(tmp, "log-nexus")
	os.MkdirAll(logs, 0o755)
	called = filepath.Join(tmp, "called")
	fake := filepath.Join(tmp, "systemd-run")
	os.WriteFile(fake, []byte("#!/bin/sh\necho \"$@\" >> "+called+"\n"), 0o755)
	saved := []string{taskStateDir, taskLogParent, systemdRunBin}
	savedUID := taskOwnerUID
	taskStateDir, taskLogParent, systemdRunBin = state, logs, fake
	taskOwnerUID = uint32(os.Getuid())
	t.Cleanup(func() {
		taskStateDir, taskLogParent, systemdRunBin = saved[0], saved[1], saved[2]
		taskOwnerUID = savedUID
	})
	return
}

func TestTask_ForgedCallsNeverReachSystemdRun(t *testing.T) {
	state, _, called := setupTaskDirs(t)
	for _, args := range [][]string{
		{"pkg-install", goodRID, "-oDpkg::Pre-Invoke::=/bin/sh"},
		{"pkg-install", "req_x; id", "vim"},
		{"bash", goodRID},
		{"apt-upgrade", goodRID, "--property=User=root"},
		{"sysctl-apply", goodRID, "/etc/shadow"},
		{"script", goodRID, "/etc/shadow", "/etc/shadow", "10"},
	} {
		if code := doTask(args); code == 0 {
			t.Errorf("forged %q accepted", args)
		}
	}
	if _, err := os.Stat(called); err == nil {
		b, _ := os.ReadFile(called)
		t.Fatalf("systemd-run was called: %s", b)
	}
	if ents, _ := os.ReadDir(state); len(ents) != 0 {
		t.Fatalf("state written for refused tasks: %v", ents)
	}
	// a valid one is launched ONCE: the same request id again is refused
	if code := doTask([]string{"pkg-install", goodRID, "htop"}); code != 0 {
		t.Fatal("valid task refused")
	}
	if code := doTask([]string{"pkg-install", goodRID, "htop"}); code == 0 {
		t.Fatal("the same request id was launched twice")
	}
	b, _ := os.ReadFile(called)
	if strings.Count(string(b), "\n") != 1 || !strings.Contains(string(b), "--unit=nexus-task-"+goodRID) {
		t.Fatalf("systemd-run calls: %q", b)
	}
}

func TestTask_ScriptNeedsOptInAndValidSignature(t *testing.T) {
	setupTaskDirs(t)
	tmp := t.TempDir()
	staging := filepath.Join(tmp, "nexus-agent")
	os.MkdirAll(staging, 0o700)
	oldStaging, oldMarker, oldPub := stagingDir, remoteScriptMarker, scriptSigningPub
	stagingDir, remoteScriptMarker, scriptSigningPub = staging, filepath.Join(tmp, "allow-remote-script"), filepath.Join(tmp, "script-signing.pub")
	t.Cleanup(func() { stagingDir, remoteScriptMarker, scriptSigningPub = oldStaging, oldMarker, oldPub })
	sp, sg := filepath.Join(staging, "s.sh"), filepath.Join(staging, "s.sig")
	os.WriteFile(sp, []byte("id\n"), 0o600)
	os.WriteFile(sg, []byte("not a signature"), 0o600)

	if err := prepareScript(goodRID, sp, sg); err == nil || !strings.Contains(err.Error(), "not enabled") {
		t.Fatalf("no opt-in marker: %v", err)
	}
	os.WriteFile(remoteScriptMarker, nil, 0o644)
	if err := prepareScript(goodRID, sp, sg); err == nil || !strings.Contains(err.Error(), "signing key") {
		t.Fatalf("no signing key: %v", err)
	}
	if err := prepareScript(goodRID, "/etc/passwd", sg); err == nil {
		t.Fatal("script outside the staging dir accepted")
	}
	if _, err := os.Stat(filepath.Join(taskStateDir, goodRID+".sh")); err == nil {
		t.Fatal("an unverified script was copied")
	}
}

func TestTaskRun_RefusesOutsideItsUnit(t *testing.T) {
	state, _, _ := setupTaskDirs(t)
	// a VALID task exists: only the cgroup check can stop task-run
	os.MkdirAll(state, 0o750)
	os.WriteFile(filepath.Join(state, goodRID+".json"), []byte(`{"request_id":"`+goodRID+`","type":"apt-upgrade"}`), 0o640)
	cg := filepath.Join(t.TempDir(), "cgroup")
	old := procSelfCgroup
	procSelfCgroup = cg
	t.Cleanup(func() { procSelfCgroup = old })
	for _, content := range []string{
		"0::/system.slice/nexus-agent.service\n",
		"0::/system.slice/nexus-task-req_ffffffffffffffffffffffffffffffff.service\n",
		"0::/user.slice/nexus-task-" + goodRID + ".service.fake\n",
	} {
		os.WriteFile(cg, []byte(content), 0o644)
		if inOwnTaskUnit(goodRID) {
			t.Errorf("cgroup %q accepted", content)
		}
		if code := doTaskRun([]string{goodRID}); code == 0 {
			t.Errorf("task-run ran in cgroup %q", content)
		}
		if _, err := os.Stat(filepath.Join(state, goodRID+".started")); err == nil {
			t.Fatalf("task-run started the task from cgroup %q", content)
		}
	}
	os.WriteFile(cg, []byte("0::/system.slice/nexus-task-"+goodRID+".service\n"), 0o644)
	if !inOwnTaskUnit(goodRID) {
		t.Fatal("its own unit refused")
	}
	for _, bad := range [][]string{{}, {"../x"}, {goodRID, "extra"}} {
		if code := doTaskRun(bad); code == 0 {
			t.Errorf("task-run %q accepted", bad)
		}
	}
}

func TestTaskLog_RefusesASwappedDirectory(t *testing.T) {
	_, logs, _ := setupTaskDirs(t)
	// the agent (owner of /var/log/nexus) replaces tasks/ by a link to /etc
	target := t.TempDir()
	os.Symlink(target, filepath.Join(logs, "tasks"))
	if _, err := openTaskLog(goodRID); err == nil {
		t.Fatal("a symlinked tasks/ directory was followed")
	}
	os.Remove(filepath.Join(logs, "tasks"))
	f, err := openTaskLog(goodRID)
	if err != nil {
		t.Fatal(err)
	}
	f.Close()
	// a pre-planted link as the log file
	os.Symlink("/etc/passwd", filepath.Join(logs, "tasks", "req_11111111111111111111111111111111.log"))
	if _, err := openTaskLog("req_11111111111111111111111111111111"); err == nil {
		t.Fatal("a symlinked log file was opened")
	}
}

func TestTask_StepsAreFixed(t *testing.T) {
	m, _ := validateTask("apt-upgrade", goodRID, nil)
	st := taskSteps(m)
	if len(st) != 2 || !reflect.DeepEqual(st[1].argv, []string{"/usr/bin/apt-get", "upgrade", "-y", "-q", "-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold"}) {
		t.Fatalf("apt-upgrade steps: %+v", st)
	}
	env := strings.Join(taskEnv(), " ")
	for _, want := range []string{"DEBIAN_FRONTEND=noninteractive", "LC_ALL=C", "NEEDRESTART_MODE=l"} {
		if !strings.Contains(env, want) {
			t.Errorf("task env lacks %s", want)
		}
	}
	for typ := range taskTypes {
		args := []string{}
		switch typ {
		case "pkg-install", "pkg-remove":
			args = []string{"htop"}
		case "sysctl-apply":
			args = []string{"coredump"}
		case "apt-repair":
			args = []string{"fix-broken"}
		case "script":
			args = []string{"a", "b", "5"}
		}
		m, err := validateTask(typ, goodRID, args)
		if err != nil {
			t.Fatalf("%s: %v", typ, err)
		}
		for _, s := range taskSteps(m) {
			if !strings.HasPrefix(s.argv[0], "/") {
				t.Errorf("%s step %q: not an absolute path", typ, s.name)
			}
		}
		if len(taskSteps(m)) == 0 {
			t.Errorf("%s has no steps", typ)
		}
	}
}

func TestTask_ParseNeedrestartAndDpkgAudit(t *testing.T) {
	nr := []byte("NEEDRESTART-VER: 3.6\nNEEDRESTART-KCUR: 6.8.0\nNEEDRESTART-SVC: ssh.service\nNEEDRESTART-SVC: cron.service\n")
	if got := ParseNeedrestart(nr); !reflect.DeepEqual(got, []string{"cron.service", "ssh.service"}) {
		t.Fatalf("needrestart: %v", got)
	}
	audit := []byte("The following packages are only half configured, probably due to problems\nconfiguring them the first time.  The configuration should be retried using\ndpkg --configure <package> or the configure menu option in dselect:\n base-files           Debian base system miscellaneous files\n libc6:amd64          GNU C Library\n")
	if got := ParseDpkgAudit(audit); !reflect.DeepEqual(got, []string{"base-files", "libc6"}) {
		t.Fatalf("dpkg audit: %v", got)
	}
	if got := ParseDpkgAudit(nil); len(got) != 0 {
		t.Fatalf("empty audit: %v", got)
	}
}

// ── LYNIS-AGENT: the two read-only tasks ─────────────────────────────────

func TestReadOnlyTasks_RefuseForgedArgs(t *testing.T) {
	for _, typ := range []string{"lynis-audit", "listening-ports"} {
		for _, extra := range [][]string{
			{"--quick"}, {"-p"}, {"audit", "system"}, {"--profile", "/tmp/evil.prf"}, {"--auditor", "x"},
			{"--plugindir", "/tmp"}, {"-K"}, {"-a"}, {"--property=User=root"}, {""}, {"-Htlnp"},
		} {
			if _, err := validateTask(typ, goodRID, extra); err == nil {
				t.Errorf("%s accepted %q", typ, extra)
			}
		}
	}
	state, _, called := setupTaskDirs(t)
	for _, args := range [][]string{
		{"lynis-audit", goodRID, "--profile", "/tmp/evil.prf"},
		{"lynis-audit", "req_x;id"},
		{"listening-ports", goodRID, "-K"},
		{"listening-ports", "../" + goodRID},
	} {
		if code := doTask(args); code == 0 {
			t.Errorf("forged %q accepted", args)
		}
	}
	if _, err := os.Stat(called); err == nil {
		t.Fatal("systemd-run was called for a forged read-only task")
	}
	if ents, _ := os.ReadDir(state); len(ents) != 0 {
		t.Fatalf("state written for refused tasks: %v", ents)
	}
}

func TestReadOnlyTasks_FixedArgvAndLimits(t *testing.T) {
	for typ, want := range map[string][]string{
		"lynis-audit":     {"audit", "system", "--quick", "--no-colors"},
		"listening-ports": {"-Htlnp"},
	} {
		m, err := validateTask(typ, goodRID, nil)
		if err != nil {
			t.Fatal(err)
		}
		st := taskSteps(m)
		if len(st) != 1 || !reflect.DeepEqual(st[0].argv[1:], want) {
			t.Fatalf("%s steps: %+v", typ, st)
		}
		bins := lynisBins
		if typ == "listening-ports" {
			bins = ssBins
		}
		found := false
		for _, b := range bins {
			found = found || st[0].argv[0] == b
		}
		if !found {
			t.Fatalf("%s binary %q is not one of the fixed paths", typ, st[0].argv[0])
		}
		if usesApt(typ) {
			t.Errorf("%s would run needrestart / dpkg --audit", typ)
		}
	}
	if taskTypes["lynis-audit"] != 20*60 || taskTypes["listening-ports"] != 60 {
		t.Fatal("limits changed: update the backend's TASK_RULES (machine-tasks.ts) and the agent's lynisTimeout")
	}
	m, _ := validateTask("lynis-audit", goodRID, nil)
	if got := systemdRunArgv(m)[5]; got != "--property=RuntimeMaxSec=1200" {
		t.Fatalf("lynis-audit limit = %q", got)
	}
}

// fakeReadOnly points the fixed binaries and the report at temp files.
func fakeReadOnly(t *testing.T, lynisScript, ssScript string) (report string) {
	t.Helper()
	dir := t.TempDir()
	report = filepath.Join(dir, "lynis-report.dat")
	lb := filepath.Join(dir, "lynis")
	sb := filepath.Join(dir, "ss")
	if lynisScript != "" {
		os.WriteFile(lb, []byte("#!/bin/sh\n"+strings.ReplaceAll(lynisScript, "REPORT", report)+"\n"), 0o755)
	}
	if ssScript != "" {
		os.WriteFile(sb, []byte("#!/bin/sh\n"+ssScript+"\n"), 0o755)
	}
	saved := [][]string{lynisBins, ssBins}
	savedReport := lynisReportFile
	lynisBins, ssBins, lynisReportFile = []string{lb}, []string{sb}, report
	t.Cleanup(func() { lynisBins, ssBins, lynisReportFile = saved[0], saved[1], savedReport })
	return report
}

func runRO(t *testing.T, typ string) (*TaskResult, string) {
	t.Helper()
	logf, err := os.CreateTemp(t.TempDir(), "log")
	if err != nil {
		t.Fatal(err)
	}
	defer logf.Close()
	m, _ := validateTask(typ, goodRID, nil)
	res := runTaskSteps(m, logf)
	b, _ := os.ReadFile(TaskOutPath(goodRID))
	return res, string(b)
}

func TestLynisAudit_KeepsOnlyTheFixedKeysOfAFreshReport(t *testing.T) {
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	fakeReadOnly(t, `printf 'hostname=secret\nhardening_index=63\nwarning[]=SSH-7408|t|d|-|\ninstalled_package[]=x\n' > REPORT; echo "Lynis 3.0.9"; exit 1`, "")
	res, out := runRO(t, "lynis-audit")
	if !res.Success || res.ExitCode != 1 {
		t.Fatalf("a report rewritten by the run is the outcome, whatever Lynis' exit code: %+v", res)
	}
	if out != "hardening_index=63\nwarning[]=SSH-7408|t|d|-|\n" {
		t.Fatalf("out = %q", out)
	}
	// the same request id never overwrites its output
	res2, _ := runRO(t, "lynis-audit")
	if res2.Success {
		t.Fatal("output overwritten for the same request id")
	}
}

func TestLynisAudit_RefusesStaleMissingOrLinkedReports(t *testing.T) {
	for name, c := range map[string]struct{ script, setup string }{
		"no report": {script: `exit 0`},
		"stale":     {script: `exit 0`, setup: "stale"},
		// a FRESH target: only O_NOFOLLOW refuses it (the freshness check would not)
		"symlink":   {script: `echo hardening_index=99 > REPORT.target; ln -s REPORT.target REPORT; exit 0`},
		"too large": {script: `head -c 9000000 /dev/zero | tr '\\0' 'x' > REPORT; exit 0`},
	} {
		t.Run(name, func(t *testing.T) {
			state, _, _ := setupTaskDirs(t)
			os.MkdirAll(state, 0o750)
			report := fakeReadOnly(t, c.script, "")
			if c.setup == "stale" {
				os.WriteFile(report, []byte("hardening_index=99\n"), 0o640)
				old := time.Now().Add(-time.Hour)
				os.Chtimes(report, old, old)
			}
			res, out := runRO(t, "lynis-audit")
			if res.Success || !strings.HasPrefix(res.Error, "Lynis could not run") || out != "" {
				t.Fatalf("%+v out=%q", res, out)
			}
		})
	}
	t.Run("lynis absent", func(t *testing.T) {
		state, _, _ := setupTaskDirs(t)
		os.MkdirAll(state, 0o750)
		fakeReadOnly(t, "", "")
		res, _ := runRO(t, "lynis-audit")
		if res.Success || !strings.HasPrefix(res.Error, "lynis not installed") {
			t.Fatalf("%+v", res)
		}
	})
}

func TestListeningPorts_OutputIsSsStdout(t *testing.T) {
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	fakeReadOnly(t, "", `echo 'LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))'; echo noise >&2`)
	res, out := runRO(t, "listening-ports")
	if !res.Success || out != "LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:((\"sshd\",pid=1,fd=3))\n" {
		t.Fatalf("%+v out=%q", res, out)
	}
	state2, _, _ := setupTaskDirs(t)
	os.MkdirAll(state2, 0o750)
	fakeReadOnly(t, "", `exit 2`)
	if res, _ := runRO(t, "listening-ports"); res.Success || res.ExitCode != 2 {
		t.Fatalf("failed ss answered as success: %+v", res)
	}
}

// ── UPD-2c: apt-check ────────────────────────────────────────────────────

func TestAptCheck_RefusesArgsAndHasFixedSteps(t *testing.T) {
	for _, args := range [][]string{{"htop"}, {"-o", "APT::Get::Simulate=0"}, {"--", "x"}} {
		if _, err := validateTask("apt-check", goodRID, args); err == nil {
			t.Fatalf("apt-check accepted args %v", args)
		}
	}
	if _, err := validateTask("apt-check", "req_x;id", nil); err == nil {
		t.Fatal("forged request id accepted")
	}
	m, err := validateTask("apt-check", goodRID, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := [][]string{
		{"/usr/bin/apt-get", "update", "-q"},
		{"/usr/bin/apt-get", "-s", "upgrade"},
		{"/usr/bin/apt-mark", "showhold"},
		{"/usr/bin/dpkg-query", "-W", "-f=${Package}\\t${Version}\\t${db:Status-Status}\\n"},
		{"/usr/bin/apt-cache", "policy"},
	}
	st := taskSteps(m)
	if len(st) != len(want) {
		t.Fatalf("steps: %+v", st)
	}
	for i := range want {
		if !reflect.DeepEqual(st[i].argv, want[i]) {
			t.Fatalf("step %d: %v", i, st[i].argv)
		}
	}
	if taskTypes["apt-check"] != 600 || usesApt("apt-check") {
		t.Fatal("apt-check: 10 min, no needrestart/dpkg audit (read-only)")
	}
}

// fakeApt points apt-check's binaries at scripts in a temp dir.
func fakeApt(t *testing.T, scripts map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	mk := func(name string) string {
		p := filepath.Join(dir, name)
		body, ok := scripts[name]
		if !ok {
			body = "exit 0"
		}
		os.WriteFile(p, []byte("#!/bin/sh\n"+body+"\n"), 0o755)
		return p
	}
	saved := aptCheckBins
	aptCheckBins.aptGet, aptCheckBins.aptMark, aptCheckBins.aptCache, aptCheckBins.dpkgQuery = mk("apt-get"), mk("apt-mark"), mk("apt-cache"), mk("dpkg-query")
	t.Cleanup(func() { aptCheckBins = saved })
	return dir
}

func runAptCheckFor(t *testing.T) (*TaskResult, aptcheck.Raw, string) {
	t.Helper()
	logf, err := os.CreateTemp(t.TempDir(), "log")
	if err != nil {
		t.Fatal(err)
	}
	defer logf.Close()
	m, _ := validateTask("apt-check", goodRID, nil)
	res := runTaskSteps(m, logf)
	var raw aptcheck.Raw
	if b, err := os.ReadFile(TaskOutPath(goodRID)); err == nil {
		if err := json.Unmarshal(b, &raw); err != nil {
			t.Fatal(err)
		}
	}
	lb, _ := os.ReadFile(logf.Name())
	return res, raw, string(lb)
}

func TestAptCheck_WritesRawOutputsAndAsksPolicyForDeferredOnly(t *testing.T) {
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	dir := fakeApt(t, map[string]string{
		"apt-get": `if [ "$1" = "-s" ]; then printf 'The following upgrades have been deferred due to phasing:\n  gpgv bad;name\nThe following packages have been kept back:\n  foo\nInst libc6 [1] (2 x/noble-security [amd64])\n'; else echo "Hit:1 x"; fi
[ "$LC_ALL" = C.UTF-8 ] && [ "$LANG" = C.UTF-8 ] || echo "LOCALE NOT C" >&2`,
		"apt-mark":   `echo libc-bin`,
		"dpkg-query": `echo "$@" > "$(dirname "$0")/dpkg-args"; printf 'libc6\t1\tinstalled\ngpgv\t1\tinstalled\nfoo\t1\tinstalled\n'`,
		"apt-cache":  `echo "$@" > "$(dirname "$0")/policy-args"; printf 'gpgv:\n  Installed: 1\n  Candidate: 2\n  Version table:\n     2 500 (phased 30%%)\n *** 1 100\n'`,
	})
	res, raw, log := runAptCheckFor(t)
	if !res.Success || raw.SimulationError != "" || raw.Holds != "libc-bin\n" || !strings.Contains(raw.Policy, "phased 30%") || !strings.Contains(raw.Installed, "gpgv\t1") {
		t.Fatalf("%+v %+v", res, raw)
	}
	if !strings.Contains(raw.Simulation, "Inst libc6") {
		t.Fatalf("raw: %+v", raw)
	}
	// only the VALID deferred + held names reach apt-cache (separate argv entries, sorted)
	if args, _ := os.ReadFile(filepath.Join(dir, "policy-args")); string(args) != "policy foo gpgv libc-bin\n" {
		t.Fatalf("apt-cache args = %q", args)
	}
	if args, _ := os.ReadFile(filepath.Join(dir, "dpkg-args")); string(args) != "-W -f=${Package}\\t${Version}\\t${db:Status-Status}\\n\n" {
		t.Fatalf("dpkg-query args = %q", args)
	}
	if strings.Contains(log, "LOCALE NOT C") {
		t.Fatal("apt ran without LC_ALL=C.UTF-8")
	}
	for _, step := range []string{"run: apt-get update", "run: apt-get -s upgrade", "run: apt-mark showhold", "run: dpkg-query", "run: apt-cache policy", "3 upgradable"} {
		if !strings.Contains(log, "[nexus-task] "+step) {
			t.Errorf("log lacks the marker %q:\n%s", step, log)
		}
	}
}

func TestAptCheck_SimulationFailureIsRecordedNotSilent(t *testing.T) {
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	dir := fakeApt(t, map[string]string{
		"apt-get":    `if [ "$1" = "-s" ]; then echo "Inst gpgv [1] (2 x [amd64])"; echo "E: Could not get lock" >&2; exit 100; fi`,
		"dpkg-query": `printf 'zz\t1\tinstalled\nyy\t1\tconfig-files\nBad\t1\tinstalled\n'`,
		"apt-cache":  `echo "$@" > "$(dirname "$0")/policy-args"; printf 'zz:\n  Installed: 1\n  Candidate: 2\n'`,
	})
	res, raw, log := runAptCheckFor(t)
	if !res.Success || !strings.Contains(raw.SimulationError, "exit status 100") {
		t.Fatalf("the list stays usable, the simulation failure is recorded: %+v %+v", res, raw)
	}
	// the list then comes from apt-cache policy of every installed package (valid names), never from the failed simulation
	if args, _ := os.ReadFile(filepath.Join(dir, "policy-args")); string(args) != "policy zz\n" {
		t.Fatalf("apt-cache args = %q", args)
	}
	if b := aptcheck.Build(raw); len(b.Packages) != 1 || b.Packages[0].Name != "zz" || b.SimulationOK {
		t.Fatalf("%+v", b)
	}
	if !strings.Contains(log, "simulation failed") {
		t.Fatal("the log must say the simulation failed")
	}
}

func TestAptCheck_FailuresThatLeaveNoListFailTheTask(t *testing.T) {
	for name, scripts := range map[string]map[string]string{
		"update":     {"apt-get": `[ "$1" = update ] && exit 100; exit 0`},
		"dpkg-query": {"dpkg-query": `exit 2`},
		"simulation and policy": {
			"apt-get":    `[ "$1" = -s ] && exit 100; exit 0`,
			"dpkg-query": `printf 'zz\t1\tinstalled\n'`,
			"apt-cache":  `exit 1`,
		},
	} {
		t.Run(name, func(t *testing.T) {
			state, _, _ := setupTaskDirs(t)
			os.MkdirAll(state, 0o750)
			fakeApt(t, scripts)
			res, _, _ := runAptCheckFor(t)
			if res.Success || res.FailedStep == "" {
				t.Fatalf("%+v", res)
			}
			if _, err := os.Stat(TaskOutPath(goodRID)); err == nil {
				t.Fatal("no output on failure")
			}
		})
	}
	// a policy failure with a good simulation: recorded, the list stays
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	fakeApt(t, map[string]string{"apt-get": `[ "$1" = -s ] && printf 'The following packages have been kept back:\n  foo\n'; exit 0`, "apt-cache": `exit 1`})
	if res, raw, _ := runAptCheckFor(t); !res.Success || raw.PolicyError == "" {
		t.Fatalf("%+v %+v", res, raw)
	}
}

// APT-STABLE — `apt` (unstable CLI for scripts) is never run by the update check.
func TestAptCheck_NeverRunsApt(t *testing.T) {
	for _, f := range []string{"task.go", "../collector/packages.go", "../aptcheck/aptcheck.go"} {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		for _, bad := range []string{`"/usr/bin/apt"`, `"list", "--upgradable"`} {
			if strings.Contains(string(b), bad) {
				t.Errorf("%s still runs %s", f, bad)
			}
		}
	}
}

// Real apt (opt-in: NEXUS_REAL_APT=1, as root in a throwaway Ubuntu container
// — never on a real host): the task's real steps, then aptcheck.Build.
func TestAptCheck_RealApt(t *testing.T) {
	if os.Getenv("NEXUS_REAL_APT") != "1" {
		t.Skip("NEXUS_REAL_APT=1 only (throwaway container)")
	}
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	res, raw, log := runAptCheckFor(t)
	if !res.Success {
		t.Fatalf("%+v\n%s", res, log)
	}
	r := aptcheck.Build(raw)
	b, _ := json.MarshalIndent(r, "", "  ")
	t.Logf("log:\n%s\nresult:\n%s", log, b)
	if out := os.Getenv("NEXUS_REAL_APT_OUT"); out != "" {
		os.WriteFile(out, append(b, '\n'), 0o644)
		os.WriteFile(out+".log", []byte(log), 0o644)
	}
}

// UPD-2c — a launched script runs with the SYSTEM's locale (not C.UTF-8);
// every other step with C.UTF-8.
func TestScript_RunsWithTheSystemLocale(t *testing.T) {
	state, _, _ := setupTaskDirs(t)
	os.MkdirAll(state, 0o750)
	dir := t.TempDir()
	conf := filepath.Join(dir, "locale.conf")
	os.WriteFile(conf, []byte("LANG=fr_FR.UTF-8\nLC_TIME=en_GB.UTF-8\n"), 0o644)
	savedF, savedS := sysenv.LocaleFiles, scriptShell
	sysenv.LocaleFiles, scriptShell = []string{conf}, "/bin/sh"
	t.Cleanup(func() { sysenv.LocaleFiles, scriptShell = savedF, savedS })
	envOut := filepath.Join(dir, "env")
	os.WriteFile(filepath.Join(state, goodRID+".sh"), []byte("env > "+envOut+"\n"), 0o700)
	logf, _ := os.CreateTemp(dir, "log")
	defer logf.Close()
	m := &TaskMeta{RequestID: goodRID, Type: "script", Timeout: 5}
	if res := runTaskSteps(m, logf); !res.Success {
		t.Fatalf("%+v", res)
	}
	b, _ := os.ReadFile(envOut)
	env := "\n" + string(b)
	for _, want := range []string{"\nLANG=fr_FR.UTF-8\n", "\nLC_TIME=en_GB.UTF-8\n"} {
		if !strings.Contains(env, want) {
			t.Errorf("script env lacks %q:\n%s", want, b)
		}
	}
	if strings.Contains(env, "\nLC_ALL=") || strings.Contains(env, "C.UTF-8") {
		t.Errorf("the agent's locale leaked into the script:\n%s", b)
	}
	// and the other steps: C.UTF-8
	e := strings.Join(stepEnv("apt-upgrade"), " ")
	if !strings.Contains(e, "LC_ALL=C.UTF-8") || !strings.Contains(e, "LANG=C.UTF-8") {
		t.Fatalf("task env: %s", e)
	}
}
