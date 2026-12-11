package privhelper

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// NEXUS-AGENT-008 — behavioral proof of the two critical guards:
//  (1) realpath BEFORE use (resolves `..` and symlinks);
//  (2) prefix comparison WITH separator (/var/lib/nexus-agent/ — not a
//      HasPrefix that would accept /var/lib/nexus-agent-evil/).

func TestResolveUnderStaging_SeparatorTrapAndTraversal(t *testing.T) {
	tmp := t.TempDir()
	staging := filepath.Join(tmp, "nexus-agent")
	evil := filepath.Join(tmp, "nexus-agent-evil") // same prefix WITHOUT separator
	if err := os.MkdirAll(staging, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(evil, 0700); err != nil {
		t.Fatal(err)
	}
	oldStaging := stagingDir
	stagingDir = staging
	t.Cleanup(func() { stagingDir = oldStaging })

	// (a) Legitimate file under staging → accepted.
	good := filepath.Join(staging, "netplan-x.tmp")
	os.WriteFile(good, []byte("ok"), 0600)
	if real, err := resolveUnderStaging(good); err != nil || real != good {
		t.Fatalf("legitimate file rejected: real=%q err=%v", real, err)
	}

	// (b) SEPARATOR-LESS PREFIX TRAP: nexus-agent-evil must NOT pass.
	evilFile := filepath.Join(evil, "payload.tmp")
	os.WriteFile(evilFile, []byte("x"), 0600)
	if _, err := resolveUnderStaging(evilFile); err == nil {
		t.Fatal("nexus-agent-evil/ accepted — the prefix is compared WITHOUT separator!")
	}

	// (c) Traversal via symlink: a link under staging pointing outside → rejected
	// (realpath resolves BEFORE the comparison).
	outside := filepath.Join(tmp, "outside.tmp")
	os.WriteFile(outside, []byte("x"), 0600)
	link := filepath.Join(staging, "link.tmp")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	if _, err := resolveUnderStaging(link); err == nil {
		t.Fatal("outgoing symlink accepted — realpath not applied before the comparison!")
	}

	// (d) Traversal `..` → rejected.
	if _, err := resolveUnderStaging(filepath.Join(staging, "..", "outside.tmp")); err == nil {
		t.Fatal("traversal .. accepted")
	}
}

func TestValidNetplanDst_NoTraversal(t *testing.T) {
	tmp := t.TempDir()
	np := filepath.Join(tmp, "netplan")
	if err := os.MkdirAll(np, 0755); err != nil {
		t.Fatal(err)
	}
	oldNp := netplanDir
	netplanDir = np
	t.Cleanup(func() { netplanDir = oldNp })

	// Legitimate: *.yaml directly under netplanDir.
	if dst, err := validNetplanDst(filepath.Join(np, "99-nexus.yaml")); err != nil || dst != filepath.Join(np, "99-nexus.yaml") {
		t.Fatalf("legitimate dst rejected: %q err=%v", dst, err)
	}
	// Traversal `..` → the resolved parent is no longer netplanDir → rejected.
	if _, err := validNetplanDst(filepath.Join(np, "..", "evil.yaml")); err == nil {
		t.Fatal("traversal .. in the netplan dest accepted")
	}
	// Wrong extension → rejected.
	if _, err := validNetplanDst(filepath.Join(np, "x.txt")); err == nil {
		t.Fatal("non-.yaml extension accepted")
	}
	// Subdirectory (slash in the base name impossible via regex).
	if _, err := validNetplanDst(filepath.Join(np, "sub", "x.yaml")); err == nil {
		t.Fatal("dest in a subdirectory accepted")
	}
}

func TestUseraddRejectsOptionInjection(t *testing.T) {
	// The login validated by loginRe forbids the leading `-` → `-o -u 0` doesn't
	// pass validation (and `--` would end option parsing anyway).
	for _, bad := range []string{"-o", "-u", "root -o -u 0", "ev;il", "UPPER", ""} {
		if loginRe.MatchString(bad) {
			t.Fatalf("dangerous login accepted by the regex: %q", bad)
		}
	}
	for _, ok := range []string{"alice", "_svc", "deploy-bot", "root"} {
		if !loginRe.MatchString(ok) {
			t.Fatalf("legitimate login rejected: %q", ok)
		}
	}
}

// NEXUS-AGENT-006 — the svc wrapper refuses in CODE (before any exec) protected
// units on destructive verbs, units with a leading dash (option injection) and
// unknown verbs. doSvc returns 2 (fail) in these cases.
func TestDoSvc_RefusesProtectedAndMalformed(t *testing.T) {
	refused := [][]string{
		{"stop", "ssh"},         // admin lock-out
		{"restart", "sshd"},     // admin lock-out
		{"stop", "nexus-agent"}, // self-DoS (consistency with AGENT-004)
		{"reload", "ssh.service"},
		{"disable", "sshd"},
		{"stop", "--no-ask-password"}, // leading dash → reject (no injectable option)
		{"stop", "-x"},
		{"bogus", "foo"}, // unenumerated verb
		{"stop"},         // invalid arity
		{"stop", "a b"},  // space → not a single token
	}
	for _, args := range refused {
		if rc := doSvc(args); rc == 0 {
			t.Errorf("doSvc(%v) = 0, expected refusal (rc != 0)", args)
		}
	}
}

// Protected units remain allowed on START/ENABLE (non-destructive) —
// validation passes (the systemctl exec may fail in CI, out of scope).
func TestDoSvc_AllowsStartOnProtected_PassesValidation(t *testing.T) {
	// We ONLY check that validation doesn't refuse (rc==2 = validation fail).
	// start on ssh is legitimate (starting, not stopping).
	if rc := doSvc([]string{"start", "ssh"}); rc == 2 {
		t.Errorf("doSvc(start ssh) refused in validation while a start is allowed")
	}
}

// BUGS-R0 3b — apt runs only as a transient task (pkg-install / pkg-remove,
// injection cases in task_test.go): the former synchronous `privhelper pkg`
// operation no longer exists, whatever its arguments.
func TestRun_PkgOperationRemoved(t *testing.T) {
	for _, args := range [][]string{
		{"pkg"},
		{"pkg", "install", "htop"},
		{"pkg", "remove", "htop"},
	} {
		if rc := Run(args); rc == 0 {
			t.Errorf("Run(%v) = 0, expected unknown operation", args)
		}
	}
}

// NEXUS-AGENT-011 — doKill/doUfwDelete replace `[0-9]` character-class sudoers
// lines (rejected by sudo-rs). They must refuse non-enumerated signals and any
// pid/rule that is not a strictly-positive integer (0 / negative would target a
// process group or all processes) BEFORE running anything.
func TestDoKill_RejectsBadSignalOrPid(t *testing.T) {
	refused := [][]string{
		{},                    // arity
		{"SIGTERM"},           // missing pid
		{"SIGTERM", "1", "2"}, // too many
		{"SIGSTOP", "123"},    // signal not enumerated
		{"SIGTERM", "-1"},     // negative → kill-all
		{"SIGTERM", "0"},      // 0 → process group
		{"SIGTERM", "12a"},    // non-numeric
		{"SIGTERM", "1; rm"},  // injection
		{"-SIGTERM", "123"},   // dash-prefixed signal
	}
	for _, args := range refused {
		if rc := doKill(args); rc == 0 {
			t.Errorf("doKill(%v) = 0, expected refusal (rc != 0)", args)
		}
	}
}

// NEXUS-AGENT-011 — install-file replaces the `install … sec-*.tmp <dest>` lines
// (glob in a non-final argument, rejected by sudo-rs). It must refuse a src that
// does not resolve under the staging dir AND any dest outside the fixed allowlist,
// BEFORE running install.
func TestDoInstallFile_RejectsBadDestOrSrc(t *testing.T) {
	tmp := t.TempDir()
	staging := filepath.Join(tmp, "nexus-agent")
	if err := os.MkdirAll(staging, 0700); err != nil {
		t.Fatal(err)
	}
	oldStaging := stagingDir
	stagingDir = staging
	t.Cleanup(func() { stagingDir = oldStaging })

	staged := filepath.Join(staging, "sec-x.tmp")
	os.WriteFile(staged, []byte("data"), 0600)
	outside := filepath.Join(tmp, "outside.tmp")
	os.WriteFile(outside, []byte("data"), 0600)

	refused := [][]string{
		{staged},                         // arity
		{staged, "/etc/passwd"},          // dest not allowlisted
		{staged, "/etc/cron.d/evil"},     // dest not allowlisted
		{outside, "/etc/issue"},          // src outside staging (dest is allowlisted)
		{staged, "/etc/issue/../shadow"}, // dest not an exact allowlist entry
	}
	for _, args := range refused {
		if rc := doInstallFile(args); rc == 0 {
			t.Errorf("doInstallFile(%v) = 0, expected refusal (rc != 0)", args)
		}
	}
}

// NEXUS-AGENT-011 — read-cert must refuse non-cert extensions (keys!), paths
// outside the cert dirs, traversal, and non-absolute paths, BEFORE cat.
func TestDoReadCert_RejectsBadPath(t *testing.T) {
	refused := [][]string{
		{}, // arity
		{"/etc/letsencrypt/live/x/a.pem", "extra"}, // arity
		{"/etc/ssl/private/server.key"},            // .key (private key)
		{"/etc/letsencrypt/live/x/privkey.key"},    // .key under a cert dir
		{"/etc/passwd"},                            // not a cert, wrong dir
		{"/etc/nginx/ssl/../../shadow"},            // traversal (not Clean)
		{"etc/nginx/ssl/a.crt"},                    // not absolute
		{"/tmp/evil.pem"},                          // cert ext but wrong dir
	}
	for _, args := range refused {
		if rc := doReadCert(args); rc == 0 {
			t.Errorf("doReadCert(%v) = 0, expected refusal (rc != 0)", args)
		}
	}
}

// NEXUS-AGENT-011 — sudo-group / read-authkeys / netplan-cat / netplan-rm must
// validate verbs, logins and filenames (no traversal, no non-.yaml) before acting.
func TestLot4_RejectsBadArgs(t *testing.T) {
	sudoGroupBad := [][]string{{}, {"add"}, {"grant", "bob"}, {"add", "Bad Name"}, {"del", "../x"}}
	for _, a := range sudoGroupBad {
		if rc := doSudoGroup(a); rc == 0 {
			t.Errorf("doSudoGroup(%v) = 0, expected refusal", a)
		}
	}
	authBad := [][]string{{}, {"a", "b"}, {"Root"}, {"a b"}, {"../etc"}, {""}}
	for _, a := range authBad {
		if rc := doReadAuthkeys(a); rc == 0 {
			t.Errorf("doReadAuthkeys(%v) = 0, expected refusal", a)
		}
	}
	npBad := [][]string{{}, {"a", "b"}, {"foo.txt"}, {"../../etc/passwd"}, {"a/b.yaml"}, {"*.yaml"}}
	for _, a := range npBad {
		if rc := doNetplanCat(a); rc == 0 {
			t.Errorf("doNetplanCat(%v) = 0, expected refusal", a)
		}
		if rc := doNetplanRm(a); rc == 0 {
			t.Errorf("doNetplanRm(%v) = 0, expected refusal", a)
		}
	}
}

func TestDoUfwDelete_RejectsNonPositiveInt(t *testing.T) {
	refused := [][]string{
		{},          // arity
		{"1", "2"},  // too many
		{"0"},       // not positive
		{"-3"},      // negative
		{"2 allow"}, // extra token
		{"abc"},     // non-numeric
	}
	for _, args := range refused {
		if rc := doUfwDelete(args); rc == 0 {
			t.Errorf("doUfwDelete(%v) = 0, expected refusal (rc != 0)", args)
		}
	}
}

// ANTI-LOCKOUT — on every machine, the destructive verbs never reach
// systemctl for SSH (whatever the unit type: ssh.socket is how Ubuntu 22.10+
// serves SSH; or instance) nor for the agent; other units and the
// non-destructive verbs do. A fake systemctl records what really ran.
// fakeSystemctl — a systemctl recording what really ran; ran() reads and resets.
func fakeSystemctl(t *testing.T) (ran func() string) {
	t.Helper()
	dir := t.TempDir()
	calls := filepath.Join(dir, "calls")
	fake := filepath.Join(dir, "systemctl")
	os.WriteFile(fake, []byte("#!/bin/sh\necho \"$*\" >> "+calls+"\n"), 0o755)
	saved := systemctlBin
	systemctlBin = fake
	t.Cleanup(func() { systemctlBin = saved })
	return func() string { b, _ := os.ReadFile(calls); os.Remove(calls); return strings.TrimSpace(string(b)) }
}

func TestDoSvc_AntiLockout(t *testing.T) {
	ran := fakeSystemctl(t)

	for _, verb := range []string{"stop", "restart", "reload", "disable"} {
		for _, unit := range []string{
			"ssh", "sshd", "ssh.service", "sshd.service", "ssh.socket", "sshd.socket",
			"ssh@0-10.0.0.2:22-10.0.0.9:51234.service", "ssh@.service", "ssh.target",
			"nexus-agent", "nexus-agent.service",
		} {
			if rc := doSvc([]string{verb, unit}); rc != 2 {
				t.Errorf("svc %s %s: rc %d, want the refusal (2)", verb, unit, rc)
			}
			if r := ran(); r != "" {
				t.Fatalf("svc %s %s reached systemctl: %q", verb, unit, r)
			}
		}
	}
	for _, args := range [][]string{
		{"start", "ssh.socket"}, {"enable", "ssh.service"}, {"start", "ssh"},
		{"stop", "ssh-agent.service"}, {"stop", "sshguard.service"}, {"stop", "ssh.bak.service"}, {"restart", "cron.service"}, {"stop", "openssh-foo.socket"},
	} {
		if rc := doSvc(args); rc != 0 {
			t.Errorf("svc %v: rc %d, want it run", args, rc)
		}
		if r := ran(); r != strings.Join(args, " ") {
			t.Errorf("svc %v: systemctl got %q", args, r)
		}
	}
}

// ANTI-LOCKOUT — six verbs only: every other systemctl verb (what makes a unit
// unavailable: mask, kill, isolate…, or anything else) is refused for ANY
// unit, before systemctl.
func TestDoSvc_OnlySixVerbs(t *testing.T) {
	ran := fakeSystemctl(t)
	for _, verb := range []string{
		"mask", "unmask", "kill", "isolate", "try-restart", "reload-or-restart", "try-reload-or-restart",
		"force-reload", "condrestart", "condstop", "set-property", "edit", "link", "preset", "revert",
		"reenable", "freeze", "thaw", "clean", "daemon-reexec", "poweroff", "halt", "rescue",
		"emergency", "default", "suspend", "STOP", "Stop", "stop ", "--now", "-H",
	} {
		for _, unit := range []string{"cron.service", "ssh.service", "systemd-networkd.service"} {
			if rc := doSvc([]string{verb, unit}); rc != 2 {
				t.Errorf("svc %q %s: rc %d, want the refusal", verb, unit, rc)
			}
			if r := ran(); r != "" {
				t.Fatalf("svc %q %s reached systemctl: %q", verb, unit, r)
			}
		}
	}
	for _, verb := range []string{"start", "stop", "restart", "reload", "enable", "disable"} {
		if rc := doSvc([]string{verb, "cron.service"}); rc != 0 || ran() != verb+" cron.service" {
			t.Errorf("svc %s cron.service not run", verb)
		}
	}
}

// ANTI-LOCKOUT — the network units: never stopped nor disabled (any machine);
// restart / reload / start / enable stay allowed.
func TestDoSvc_NetworkUnits(t *testing.T) {
	ran := fakeSystemctl(t)
	units := []string{"systemd-networkd", "systemd-networkd.service", "systemd-networkd.socket", "networking", "networking.service", "NetworkManager", "NetworkManager.service"}
	for _, unit := range units {
		for _, verb := range []string{"stop", "disable"} {
			if rc := doSvc([]string{verb, unit}); rc != 2 || ran() != "" {
				t.Errorf("svc %s %s: allowed", verb, unit)
			}
		}
		for _, verb := range []string{"restart", "reload", "start", "enable"} {
			if rc := doSvc([]string{verb, unit}); rc != 0 || ran() != verb+" "+unit {
				t.Errorf("svc %s %s: refused", verb, unit)
			}
		}
	}
	// lookalikes are not network units
	for _, unit := range []string{"systemd-networkd-wait-online.service", "NetworkManager-wait-online.service", "networking-extra.service", "networkmanager.service"} {
		if rc := doSvc([]string{"stop", unit}); rc != 0 || ran() != "stop "+unit {
			t.Errorf("svc stop %s: refused", unit)
		}
	}
}

// ANTI-LOCKOUT — unit types: services, timers, sockets and paths only. A
// target (poweroff, rescue), a slice (system.slice = every service), a
// mount, a swap… are refused for EVERY verb.
func TestDoSvc_UnitTypes(t *testing.T) {
	ran := fakeSystemctl(t)
	for _, unit := range []string{"poweroff.target", "rescue.target", "multi-user.target", "system.slice", "user.slice", "var.mount", "home.automount", "dev-sda2.swap", "session-1.scope", "dev-sda.device", "my.app.target", "a.b.slice"} {
		for _, verb := range []string{"start", "stop", "restart", "reload", "enable", "disable"} {
			if rc := doSvc([]string{verb, unit}); rc != 2 || ran() != "" {
				t.Errorf("svc %s %s: allowed", verb, unit)
			}
		}
	}
	for _, unit := range []string{"cron", "cron.service", "apt-daily.timer", "docker.socket", "foo.path", "ssh.bak", "my.app.service"} {
		if rc := doSvc([]string{"stop", unit}); rc != 0 || ran() != "stop "+unit {
			t.Errorf("svc stop %s: refused", unit)
		}
	}
}
