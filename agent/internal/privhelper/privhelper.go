// Package privhelper is the agent's COMPILED root wrapper (no shell/interpreter
// invocable). Invoked via `sudo /usr/local/bin/nexus-agent privhelper <op>
// <args>`, it runs as root and executes STRICTLY validated privileged
// operations (user creation, config writes), in place of the old exploitable
// sudoers lines `useradd *` / `install … */…*`.
//
// NEXUS-AGENT-003/008. Properties: binary root:root 0755 (the non-root agent can
// neither modify it nor invoke an interpreter within it); validated arguments
// (login regex, realpath BEFORE use, literal dest); no arg is executed as a
// command.
package privhelper

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

// Prod paths (var, not const, for test injection). stagingDir = the agent's
// state directory (nexus-agent:nexus-agent 0700); any write source must resolve
// STRICTLY under it (separator included).
var (
	stagingDir = "/var/lib/nexus-agent"
	netplanDir = "/etc/netplan"
	sshdDropin = "/etc/ssh/sshd_config.d/99-nexus-hardening.conf" // FIXED dest

	loginRe       = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`) // POSIX login
	netplanNameRe = regexp.MustCompile(`^[A-Za-z0-9._-]+\.yaml$`)  // safe netplan filename

	// NEXUS-AGENT-006 — service control via compiled wrapper. The verb is
	// enumerated and the unit is a SINGLE token with no leading dash: no option
	// (`--no-ask-password`, `-f`, …) can be injected between the verb and the
	// unit (the bug that bypassed the sudoers blocklist `systemctl stop ssh*`).
	// ANTI-LOCKOUT: these six only — mask, kill, isolate, try-restart,
	// reload-or-restart, set-property, edit, link, preset, revert… are refused
	// (no legitimate use by the agent). TestDoSvc_OnlySixVerbs.
	svcVerbRe = regexp.MustCompile(`^(start|stop|restart|reload|enable|disable)$`)
	svcUnitRe = regexp.MustCompile(`^[a-zA-Z0-9@_.][a-zA-Z0-9@_.\-]{0,127}$`)

	// NEXUS-AGENT-010 — a package token with NO leading dash: only a package
	// name can ever follow apt-get's fixed verb, so the option-injection vectors
	// (`-o APT::…::Pre-Invoke=`, `-c <config>`, `changelog`) are structurally
	// impossible. Used by the pkg-install / pkg-remove tasks (task.go); the
	// former synchronous `privhelper pkg` was removed (BUGS-R0 3b: apt runs only
	// as a transient task).
	pkgNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9+.\-]*$`)

	// NEXUS-AGENT-011 — signal delivery + ufw rule deletion via the wrapper. These
	// replace the sudoers lines that used a `[0-9]` character class (`kill -SIG
	// [0-9]*`, `ufw --force delete [0-9]*`), which sudo-rs (Ubuntu 25.10+/26.04)
	// rejects — only a trailing `*` is allowed there. The pid/rule number is a
	// STRICTLY positive integer (no 0, no sign) so `kill -SIG -1` (whole process
	// group / all processes) is impossible.
	killSigRe = regexp.MustCompile(`^(SIGTERM|SIGKILL|SIGHUP|SIGINT|SIGUSR1|SIGUSR2)$`)
	posIntRe  = regexp.MustCompile(`^[1-9][0-9]{0,9}$`)

	// NEXUS-AGENT-011 — sudo-group membership via the wrapper (`gpasswd -a/-d
	// <login> sudo`). Replaces `gpasswd -a * sudo`, where the `*` was NOT the final
	// argument (sudo-rs only allows a trailing `*`).
	sudoGroupVerbRe = regexp.MustCompile(`^(add|del)$`)
)

// NEXUS-AGENT-011 — FIXED allowlist of destinations for `privhelper install-file`.
// The agent stages the content in a temp file under stagingDir; the wrapper copies
// it (mode 644, root:root, `install -D`) ONLY to one of these paths. Replaces the
// `install … sec-*.tmp <dest>` sudoers lines whose glob-in-a-non-final-argument
// sudo-rs rejects. To add a remediation target, add its exact path here.
var installFileDests = map[string]bool{
	"/etc/fail2ban/jail.local":                               true,
	"/etc/apt/apt.conf.d/20auto-upgrades":                    true,
	"/etc/issue":                                             true,
	"/etc/issue.net":                                         true,
	"/etc/security/limits.d/99-nexus-nocore.conf":            true,
	"/etc/sysctl.d/99-nexus-coredump.conf":                   true,
	"/etc/login.defs":                                        true,
	"/etc/sysctl.d/99-nexus-network.conf":                    true,
	"/etc/fluent-bit/nexus.yaml":                             true,
	"/etc/systemd/system/fluent-bit.service.d/10-nexus.conf": true,
	"/usr/share/keyrings/fluentbit-keyring.gpg":              true,
	"/etc/apt/sources.list.d/fluent-bit.list":                true,
}

// NEXUS-AGENT-011 — SSL cert discovery/reading via the wrapper. `cert-scan` runs a
// FIXED `find` (these roots + a fixed predicate, no user input); `read-cert` cats a
// path that must sit under one of certReadRoots and end in .pem/.crt. Replaces the
// `find … -name *.pem` and `cat …/*/…pem` sudoers lines (glob in a non-final arg).
var certScanRoots = []string{
	"/etc/letsencrypt/live",
	"/etc/ssl/certs/ssl-cert-snakeoil.pem",
	"/etc/nginx/ssl",
	"/etc/apache2/ssl",
	"/etc/haproxy/certs",
}
var certReadRoots = []string{
	"/etc/letsencrypt/live/",
	"/etc/nginx/ssl/",
	"/etc/apache2/ssl/",
	"/etc/haproxy/certs/",
	"/etc/ssl/certs/",
}

// Units the agent must NEVER stop/disrupt, even if the Go layer is bypassed
// (attacker with a nexus-agent shell): ssh/sshd (admin lock-out) and
// nexus-agent itself (self-DoS, consistent with the AGENT-004 self-guard).
// Refused for stop / restart / reload / disable, on EVERY machine
// (ANTI-LOCKOUT): the base name counts, whatever the unit type or instance —
// ssh.socket (socket-activated SSH, Ubuntu 22.10+), ssh@<conn>.service…
var svcProtectedUnits = map[string]bool{
	"ssh":         true,
	"sshd":        true,
	"nexus-agent": true,
}

// svcNetworkUnits — what keeps the machine on the network (ANTI-LOCKOUT): never
// stopped nor disabled, on every machine (restart / reload stay allowed).
var svcNetworkUnits = map[string]bool{
	"systemd-networkd": true,
	"networking":       true,
	"NetworkManager":   true,
}

// systemdUnitTypes — every unit type systemd knows; a name with another
// suffix (or none) is a .service for systemctl ("ssh.bak" = ssh.bak.service).
var systemdUnitTypes = map[string]bool{
	"service": true, "socket": true, "device": true, "mount": true, "automount": true,
	"swap": true, "target": true, "path": true, "timer": true, "slice": true, "scope": true,
}

// svcAllowedTypes — the unit types Nexus manages (services, timers and their
// sockets / paths). Never a target (`start poweroff.target`, `start
// rescue.target`), a slice (`stop system.slice` stops every service, SSH
// included), a mount, a swap, a scope or a device.
var svcAllowedTypes = map[string]bool{"service": true, "socket": true, "timer": true, "path": true}

// svcSplit — the unit's base name (type suffix and @instance dropped) and its
// systemd type ("" = none / not a systemd type = a service).
func svcSplit(unit string) (base, typ string) {
	base = unit
	if i := strings.LastIndex(base, "."); i > 0 && systemdUnitTypes[base[i+1:]] {
		base, typ = base[:i], base[i+1:]
	}
	if i := strings.Index(base, "@"); i >= 0 {
		base = base[:i]
	}
	return base, typ
}

// svcRefusal — why `systemctl <verb> <unit>` is refused ("" = allowed). The
// verb is one of svcVerbRe (start stop restart reload enable disable); mask,
// kill, isolate and every other systemctl verb never get here. Pure; tested.
func svcRefusal(verb, unit string) string {
	base, typ := svcSplit(unit)
	if typ != "" && !svcAllowedTypes[typ] {
		return "svc: " + typ + " units are never managed by Nexus: " + unit
	}
	switch verb {
	case "stop", "restart", "reload", "disable":
		if svcProtectedUnits[base] {
			return "svc: refusing " + verb + " on protected unit " + unit
		}
	}
	if (verb == "stop" || verb == "disable") && svcNetworkUnits[base] {
		return "svc: refusing " + verb + " on network unit " + unit + " (would cut the machine off)"
	}
	return ""
}

// Run dispatches the privhelper subcommand. args = os.Args[2:].
func Run(args []string) int {
	if len(args) == 0 {
		return fail("privhelper: missing operation")
	}
	op, rest := args[0], args[1:]
	switch op {
	case "useradd":
		return doUseradd(rest)
	case "install-netplan":
		return doInstallNetplan(rest)
	case "install-sshd":
		return doInstallSshd(rest)
	case "install-authkeys":
		return doInstallAuthkeys(rest)
	case "svc":
		return doSvc(rest)
	case "task": // BUGS-R0 3b — transient unit (task.go)
		return doTask(rest)
	case "task-run":
		return doTaskRun(rest)
	case "kill":
		return doKill(rest)
	case "ufw-delete":
		return doUfwDelete(rest)
	case "install-file":
		return doInstallFile(rest)
	case "cert-scan":
		return doCertScan(rest)
	case "read-cert":
		return doReadCert(rest)
	case "read-authkeys":
		return doReadAuthkeys(rest)
	case "sudo-group":
		return doSudoGroup(rest)
	case "netplan-cat":
		return doNetplanCat(rest)
	case "netplan-rm":
		return doNetplanRm(rest)
	default:
		return fail("privhelper: unknown operation " + op)
	}
}

// resolveUnderStaging does the realpath (resolving `..` AND symlinks) BEFORE
// any use of the path, then requires the result to be STRICTLY under
// stagingDir + separator. The comparison uses "/var/lib/nexus-agent/" WITH the
// slash → a path like /var/lib/nexus-agent-evil/x is REFUSED (the trap of a
// prefix without a separator). Also requires a regular file.
func resolveUnderStaging(src string) (string, error) {
	real, err := filepath.EvalSymlinks(src) // realpath BEFORE use
	if err != nil {
		return "", fmt.Errorf("resolve source: %w", err)
	}
	base := stagingDir + string(os.PathSeparator) // "/var/lib/nexus-agent/"
	if !strings.HasPrefix(real, base) {
		return "", fmt.Errorf("source must be strictly under %s", base)
	}
	fi, err := os.Lstat(real)
	if err != nil || !fi.Mode().IsRegular() {
		return "", fmt.Errorf("source must be a regular file")
	}
	return real, nil
}

// validNetplanDst: the destination must be a *.yaml file DIRECTLY under
// /etc/netplan, without traversal. filepath.Clean resolves `..`; we check that
// the RESOLVED parent directory (symlinks) is exactly /etc/netplan, and the
// base name via netplanNameRe (forbids `/`). Returns the canonical path.
func validNetplanDst(dst string) (string, error) {
	clean := filepath.Clean(dst)
	parent, err := filepath.EvalSymlinks(filepath.Dir(clean))
	if err != nil {
		return "", fmt.Errorf("resolve netplan dir: %w", err)
	}
	if parent != netplanDir {
		return "", fmt.Errorf("destination not directly under %s", netplanDir)
	}
	base := filepath.Base(clean)
	if !netplanNameRe.MatchString(base) {
		return "", fmt.Errorf("unsafe netplan filename: %s", base)
	}
	return filepath.Join(netplanDir, base), nil
}

func doUseradd(args []string) int {
	if len(args) < 1 || len(args) > 2 {
		return fail("usage: privhelper useradd <login> [gecos]")
	}
	login := args[0]
	if !loginRe.MatchString(login) {
		return fail("invalid login name")
	}
	gecos := ""
	if len(args) == 2 {
		gecos = args[1]
		if strings.ContainsAny(gecos, ":\n\r") {
			return fail("invalid gecos")
		}
	}
	// `--` ends option parsing → `-o -u 0` IMPOSSIBLE; login validated.
	return run("/usr/sbin/useradd", "-m", "-s", "/bin/bash", "-c", gecos, "--", login)
}

func doInstallNetplan(args []string) int {
	if len(args) != 2 {
		return fail("usage: privhelper install-netplan <src> <dst>")
	}
	src, err := resolveUnderStaging(args[0])
	if err != nil {
		return fail(err.Error())
	}
	dst, err := validNetplanDst(args[1])
	if err != nil {
		return fail(err.Error())
	}
	return run("/usr/bin/install", "-m", "600", "-o", "root", "-g", "root", src, dst)
}

func doInstallSshd(args []string) int {
	if len(args) != 1 {
		return fail("usage: privhelper install-sshd <src>")
	}
	src, err := resolveUnderStaging(args[0])
	if err != nil {
		return fail(err.Error())
	}
	// FIXED destination (Nexus drop-in) — realpath-validated source (closes the
	// source wildcard of the old sudoers line).
	return run("/usr/bin/install", "-m", "644", "-o", "root", "-g", "root", src, sshdDropin)
}

func doInstallAuthkeys(args []string) int {
	if len(args) != 2 {
		return fail("usage: privhelper install-authkeys <login> <src>")
	}
	login := args[0]
	if !loginRe.MatchString(login) {
		return fail("invalid login name")
	}
	home, err := homeOf(login)
	if err != nil {
		return fail(err.Error())
	}
	src, err := resolveUnderStaging(args[1])
	if err != nil {
		return fail(err.Error())
	}
	sshDir := filepath.Join(home, ".ssh")
	authFile := filepath.Join(sshDir, "authorized_keys")
	if rc := run("/usr/bin/install", "-d", "-m", "700", "-o", login, "-g", login, sshDir); rc != 0 {
		return rc
	}
	return run("/usr/bin/install", "-m", "600", "-o", login, "-g", login, src, authFile)
}

// homeOf resolves the user's home via getent passwd (never a glob /home/*:
// a validated user may have a home outside /home, e.g. root → /root).
func homeOf(login string) (string, error) {
	out, err := exec.Command("/usr/bin/getent", "passwd", login).Output()
	if err != nil {
		return "", fmt.Errorf("unknown user %q", login)
	}
	fields := strings.Split(strings.TrimSpace(string(out)), ":")
	if len(fields) < 6 || fields[5] == "" {
		return "", fmt.Errorf("no home for %q", login)
	}
	home := fields[5]
	if !filepath.IsAbs(home) {
		return "", fmt.Errorf("non-absolute home for %q", login)
	}
	return home, nil
}

func run(name string, args ...string) int {
	cmd := exec.Command(name, args...)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			return ee.ExitCode()
		}
		fmt.Fprintf(os.Stderr, "privhelper: %v\n", err)
		return 1
	}
	return 0
}

// doSvc — NEXUS-AGENT-006. Canonicalized systemd service control: enumerated
// verb + validated unit (one token, no leading dash), executed as FIXED
// POSITIONAL arguments `systemctl <verb> <unit>`. No option can slip in (closes
// the bypass `systemctl stop --no-ask-password ssh`). Destructive verbs on
// ssh/sshd/nexus-agent are refused in code.
func doSvc(args []string) int {
	if len(args) != 2 {
		return fail("usage: privhelper svc <verb> <unit>")
	}
	verb, unit := args[0], args[1]
	if !svcVerbRe.MatchString(verb) {
		return fail("svc: invalid verb")
	}
	if !svcUnitRe.MatchString(unit) {
		return fail("svc: invalid unit name")
	}
	if why := svcRefusal(verb, unit); why != "" {
		return fail(why)
	}
	return run(systemctlBin, verb, unit)
}

// doInstallFile copies a staged temp file to a FIXED allowlisted destination as
// root (644). The src must resolve strictly under the staging dir; the dest must
// be in installFileDests. `-D` creates parent dirs (needed for the systemd drop-in).
func doInstallFile(args []string) int {
	if len(args) != 2 {
		return fail("usage: privhelper install-file <src> <dest>")
	}
	src, err := resolveUnderStaging(args[0])
	if err != nil {
		return fail(err.Error())
	}
	dest := args[1]
	if !installFileDests[dest] {
		return fail("install-file: destination not allowed: " + dest)
	}
	return run("/usr/bin/install", "-D", "-m", "644", "-o", "root", "-g", "root", src, dest)
}

// doCertScan runs a FIXED `find` over the well-known cert roots (no user input) →
// nothing can be injected. Missing roots make find exit non-zero; the caller reads
// stdout regardless.
func doCertScan(_ []string) int {
	argv := append([]string{}, certScanRoots...)
	argv = append(argv, "-maxdepth", "4", "-type", "f", "-name", "*.pem", "-o", "-type", "f", "-name", "*.crt")
	return run("/usr/bin/find", argv...)
}

// doReadCert cats a single cert file. The path must be clean, absolute, end in
// .pem/.crt, and sit under one of certReadRoots — so private keys (.key) and paths
// outside the cert dirs can never be read.
func doReadCert(args []string) int {
	if len(args) != 1 {
		return fail("usage: privhelper read-cert <path>")
	}
	p := args[0]
	if p != filepath.Clean(p) || !filepath.IsAbs(p) {
		return fail("read-cert: invalid path")
	}
	if !strings.HasSuffix(p, ".pem") && !strings.HasSuffix(p, ".crt") {
		return fail("read-cert: not a .pem/.crt file")
	}
	ok := false
	for _, r := range certReadRoots {
		if strings.HasPrefix(p, r) {
			ok = true
			break
		}
	}
	if !ok {
		return fail("read-cert: path not under an allowed cert directory")
	}
	return run("/bin/cat", p)
}

// doReadAuthkeys cats a user's ~/.ssh/authorized_keys (validated login, home
// resolved by the wrapper). Replaces the `cat /home/*/.ssh/authorized_keys` glob.
func doReadAuthkeys(args []string) int {
	if len(args) != 1 {
		return fail("usage: privhelper read-authkeys <login>")
	}
	if !loginRe.MatchString(args[0]) {
		return fail("invalid login name")
	}
	home, err := homeOf(args[0])
	if err != nil {
		return fail(err.Error())
	}
	return run("/bin/cat", filepath.Join(home, ".ssh", "authorized_keys"))
}

// doSudoGroup adds/removes a validated login to/from the sudo group.
func doSudoGroup(args []string) int {
	if len(args) != 2 {
		return fail("usage: privhelper sudo-group <add|del> <login>")
	}
	verb, login := args[0], args[1]
	if !sudoGroupVerbRe.MatchString(verb) {
		return fail("sudo-group: invalid verb")
	}
	if !loginRe.MatchString(login) {
		return fail("invalid login name")
	}
	flag := "-a"
	if verb == "del" {
		flag = "-d"
	}
	return run("/usr/sbin/gpasswd", flag, login, "sudo")
}

// doNetplanCat/doNetplanRm read/remove a single /etc/netplan/<file>.yaml (validated
// filename, no path/traversal). Replace the `cat|rm /etc/netplan/*.yaml` globs.
func doNetplanCat(args []string) int {
	if len(args) != 1 {
		return fail("usage: privhelper netplan-cat <file.yaml>")
	}
	if !netplanNameRe.MatchString(args[0]) {
		return fail("netplan-cat: invalid filename")
	}
	return run("/bin/cat", filepath.Join(netplanDir, args[0]))
}

func doNetplanRm(args []string) int {
	if len(args) != 1 {
		return fail("usage: privhelper netplan-rm <file.yaml>")
	}
	if !netplanNameRe.MatchString(args[0]) {
		return fail("netplan-rm: invalid filename")
	}
	return run("/bin/rm", "-f", filepath.Join(netplanDir, args[0]))
}

// doKill delivers an enumerated signal to a strictly-positive PID (no 0/negative
// → no process-group / kill-all). Covers process.kill and the sshd SIGHUP reload.
func doKill(args []string) int {
	if len(args) != 2 {
		return fail("usage: privhelper kill <SIGNAL> <pid>")
	}
	sig, pid := args[0], args[1]
	if !killSigRe.MatchString(sig) {
		return fail("kill: invalid signal")
	}
	if !posIntRe.MatchString(pid) {
		return fail("kill: invalid pid")
	}
	return run("/bin/kill", "-"+sig, pid)
}

// doUfwDelete removes a ufw rule by its (positive integer) number, non-interactively.
func doUfwDelete(args []string) int {
	if len(args) != 1 {
		return fail("usage: privhelper ufw-delete <rule-number>")
	}
	if !posIntRe.MatchString(args[0]) {
		return fail("ufw-delete: invalid rule number")
	}
	return run("/usr/sbin/ufw", "--force", "delete", args[0])
}

func fileExecutable(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && !fi.IsDir() && fi.Mode()&0111 != 0
}

func fail(msg string) int {
	fmt.Fprintln(os.Stderr, msg)
	return 2
}
