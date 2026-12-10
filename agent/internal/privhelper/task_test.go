package privhelper

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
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
