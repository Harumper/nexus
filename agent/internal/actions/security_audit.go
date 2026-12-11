package actions

import (
	"bufio"
	"context"
	"fmt"
	"log"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/nexus/agent/internal/lynisreport"
)

// OnSecurityProgress streams the Lynis audit lines to the frontend
// (live console), like OnUpdateProgress for apt. Wired in main.go.
var OnSecurityProgress func(requestID, line string, percent int)

// BUGS-R0 2d — Lynis limits: 20 min (a full audit on a loaded host passes 5
// min), a sign of life every 15 s (the UI knows the agent is alive during the
// silent phases), ONE audit at a time in the agent.
var (
	lynisTimeout   = 20 * time.Minute
	lynisHeartbeat = 15 * time.Second
	auditRunning   atomic.Bool
)

// AuditRunningPrefix — a second audit while one runs (distinct from a sudoers refusal).
const AuditRunningPrefix = "AUDIT_RUNNING: "

func init() {
	Register(&SecurityAuditAction{})
}

// ═══════════════════════════════════════════════════════════════
// security.audit: runs Lynis (hardening audit, FOSS GPLv3) and
// returns a structured result (hardening index, warnings, suggestions,
// firewall state). READ-ONLY — Lynis applies no changes.
// The finding -> remediation mapping is done on the backend/UI side (1 click).
// ═══════════════════════════════════════════════════════════════

type SecurityAuditAction struct{}

func (a *SecurityAuditAction) ID() string                              { return "security.audit" }
func (a *SecurityAuditAction) Capability() string                      { return "monitoring" }
func (a *SecurityAuditAction) Validate(_ map[string]interface{}) error { return nil }

const lynisReportPath = lynisreport.Path

// Possible paths of the lynis binary depending on packaging (Debian/Ubuntu =
// /usr/sbin, EPEL/others = /usr/bin). BOTH are whitelisted in sudoers.
var lynisPaths = []string{"/usr/sbin/lynis", "/usr/bin/lynis"}

func lynisPath() string {
	for _, p := range lynisPaths {
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return ""
}

func (a *SecurityAuditAction) Execute(params map[string]interface{}) (interface{}, error) {
	return a.ExecuteRequest("", params)
}

func (a *SecurityAuditAction) ExecuteRequest(rid string, _ map[string]interface{}) (interface{}, error) {
	if !auditRunning.CompareAndSwap(false, true) {
		return nil, fmt.Errorf("%sa Lynis audit is already running on this machine", AuditRunningPrefix)
	}
	defer auditRunning.Store(false)
	// NEXUS-AGENT-007 — an audit OBSERVES, it never MUTATES the audited machine.
	// security.audit never installs Lynis: if it is absent, we degrade cleanly
	// with an actionable message — installing it is the operator's provisioning
	// responsibility (apt/dnf install lynis), outside the agent's scope.
	if lynisPath() == "" {
		return nil, fmt.Errorf("%s", lynisNotInstalledMsg)
	}
	// LYNIS-AGENT — Lynis runs as a transient unit (privhelper task
	// lynis-audit), outside the agent unit's sandbox, like the apt tasks: same
	// guarantees (fixed argv, re-attach after an agent restart, log). Only if
	// the task cannot be started (no systemd-run, very old sudoers) does the
	// audit fall back to the old path, inside the agent's unit — and says so.
	if taskIDRe.MatchString(rid) {
		o, err := RunTask(rid, a.ID(), "lynis-audit", nil)
		if err == nil {
			return lynisTaskAnswer(o, rid)
		}
		log.Printf("[Security] lynis-audit task not started (%v): falling back to the in-unit audit", err)
		if OnSecurityProgress != nil {
			OnSecurityProgress(rid, "Transient task unavailable ("+err.Error()+"): auditing from the agent's unit (sandboxed, less complete).", 2)
		}
	}
	return a.inUnitAudit(rid)
}

const lynisNotInstalledMsg = "lynis not installed: audit unavailable. Provision it (apt install lynis / dnf install lynis) to enable the security audit — the agent does not install any package during an audit (read-only)"

// lynisTaskAnswer builds the audit's answer from the lynis-audit task: the
// report's kept lines, verbatim (the backend parses them), + the state of the
// 1-click remediations.
func lynisTaskAnswer(o *TaskOutcome, rid string) (interface{}, error) {
	if !o.Success {
		switch {
		case o.ExitCode == -1:
			return nil, fmt.Errorf("Lynis audit interrupted: timeout (%s) exceeded or the task was stopped", lynisTimeout)
		case strings.HasPrefix(o.Error, "lynis not installed"):
			return nil, fmt.Errorf("%s", lynisNotInstalledMsg)
		case strings.HasPrefix(o.Error, "Lynis could not run"):
			return nil, fmt.Errorf("%s", o.Error)
		}
		return nil, fmt.Errorf("Lynis could not run: %s", o.Error)
	}
	raw, err := readTaskOut(rid)
	if err != nil {
		return nil, fmt.Errorf("Lynis report unavailable: %v", err)
	}
	lines := []string{}
	for _, l := range strings.Split(string(raw), "\n") {
		if l != "" {
			lines = append(lines, l)
		}
	}
	return auditAnswer(lines, "task", o.ExitCode), nil
}

// auditAnswer: the kept report lines (never interpreted here) + the remediation state.
func auditAnswer(lines []string, execution string, exitCode int) map[string]interface{} {
	d := map[string]interface{}{
		"report_lines":        lines,
		"execution":           execution, // "task" (transient unit) | "agent-unit" (sandboxed fallback)
		"lynis_exit_code":     exitCode,
		"lynis_path":          lynisPath(),
		"lynis_installed_now": false, // this action never installs anything
	}
	for k, v := range remediationState() {
		d[k] = v
	}
	return d
}

// remediationState: the state of the "1-click" remediations (drives the UI
// buttons) and the presence of Docker (the backend marks IP forwarding "not
// applicable" for it: Docker needs it).
func remediationState() map[string]interface{} {
	return map[string]interface{}{
		"fail2ban_installed":      fileExists("/usr/bin/fail2ban-client"),
		"fail2ban_active":         systemctlActive("fail2ban"),
		"auto_updates_active":     autoUpdatesActive(),
		"ssh_hardened":            fileExists(sshdDropinPath),
		"login_banner_set":        loginBannerSet(),
		"core_dumps_disabled":     coreDumpsDisabled(),
		"login_defs_hardened":     loginDefsHardened(),
		"sysctl_network_hardened": networkSysctlHardened(),
		"docker_present":          dockerPresent(),
	}
}

var dockerPaths = []string{"/usr/bin/dockerd", "/usr/sbin/dockerd", "/run/docker.sock", "/var/run/docker.sock"}

func dockerPresent() bool {
	for _, p := range dockerPaths {
		if fileExists(p) {
			return true
		}
	}
	return false
}

// inUnitAudit — the pre-LYNIS-AGENT path, kept as a fallback: `sudo lynis`
// from the agent's unit (inherits its sandbox: ProtectHome, PrivateTmp,
// ReadOnlyPaths, no CAP_SYS_PTRACE / CAP_DAC_READ_SEARCH).
func (a *SecurityAuditAction) inUnitAudit(rid string) (interface{}, error) {
	progress := func(line string, pct int) {
		if OnSecurityProgress != nil {
			OnSecurityProgress(rid, line, pct)
		}
	}
	progress("Starting Lynis audit…", 2)
	bin := lynisPath()
	if bin == "" {
		return nil, fmt.Errorf("%s", lynisNotInstalledMsg)
	}

	// STREAMING audit: we read lynis's output line by line and push it via
	// OnSecurityProgress (live console on the UI side). --quick avoids the
	// end-of-run pause; --no-colors for clean output. Lynis always writes its
	// report to /var/log/lynis-report.dat.
	// Hard timeout: a stuck lynis must never freeze the agent nor the
	// modal indefinitely. Setpgid + Cancel kill the whole group on expiry.
	ctx, cancel := context.WithTimeout(context.Background(), lynisTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "sudo", "-n", bin, "audit", "system", "--quick", "--no-colors")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if cmd.Process != nil {
			return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		return nil
	}
	stdout, pipeErr := cmd.StdoutPipe()
	if pipeErr != nil {
		return nil, fmt.Errorf("pipe lynis: %w", pipeErr)
	}
	cmd.Stderr = cmd.Stdout // combine stderr (e.g. sudo refusal) into the stream
	auditStart := time.Now()
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("failed to start lynis: %w", err)
	}
	var lineCount atomic.Int64
	var mu sync.Mutex
	var head []string // the first lines: where sudo says why it refused
	stopBeat := make(chan struct{})
	go func() { // sign of life every 15 s, even when Lynis prints nothing
		t := time.NewTicker(lynisHeartbeat)
		defer t.Stop()
		for {
			select {
			case <-stopBeat:
				return
			case <-t.C:
				el := time.Since(auditStart).Round(time.Second)
				progress(fmt.Sprintf("… audit still running (%s elapsed, limit %s)", el, lynisTimeout), min(5+int(lineCount.Load())/4, 95))
			}
		}
	}()
	sc := bufio.NewScanner(stdout)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		n := lineCount.Add(1)
		if n <= 5 {
			mu.Lock()
			head = append(head, sc.Text())
			mu.Unlock()
		}
		progress(sc.Text(), min(5+int(n)/4, 95))
	}
	// Exit code != 0 = warnings present: NON-blocking. We rely on the report.
	waitErr := cmd.Wait()
	close(stopBeat)
	if ctx.Err() == context.DeadlineExceeded {
		return nil, fmt.Errorf("Lynis audit interrupted: timeout (%s) exceeded", lynisTimeout)
	}
	if waitErr != nil && sudoRefused(strings.Join(head, "\n")) {
		return nil, fmt.Errorf("%sLynis could not run: sudo refused (%s) — the machine's sudoers predates this agent: re-run install-agent.sh", SudoersOutdatedPrefix, strings.TrimSpace(strings.Join(head, " ")))
	}

	// Guardrail: if the report was not RE-written by this run (mtime earlier than
	// the launch), then lynis could not run (typically "sudo: a password is
	// required" → stale sudoers). We refuse to return the old report as if it were
	// fresh.
	if fi, statErr := os.Stat(lynisReportPath); statErr != nil || fi.ModTime().Before(auditStart) {
		return nil, fmt.Errorf("Lynis could not run (insufficient sudo rights? stale sudoers — reinstall/re-enroll the agent). No fresh report produced.")
	}

	report, err := readLynisReport()
	if err != nil {
		// The lines (including any sudo refusal) have already been streamed.
		return nil, fmt.Errorf("Lynis report unavailable: %v", err)
	}
	progress("Audit complete.", 100)
	exit := 0
	if ee, ok := waitErr.(*exec.ExitError); ok {
		exit = ee.ExitCode()
	}
	return auditAnswer(lynisreport.Filter(report), "agent-unit", exit), nil
}

// The report is root:root — read via sudo cat (fixed whitelisted path).
func readLynisReport() ([]byte, error) {
	if data, err := os.ReadFile(lynisReportPath); err == nil {
		return data, nil
	}
	out, err := exec.Command("sudo", "-n", "/bin/cat", lynisReportPath).CombinedOutput()
	if err != nil {
		// Surface the real cause: "No such file" (lynis did not run) vs
		// "a password is required"/"not allowed" (missing sudoers cat).
		return nil, fmt.Errorf("%s", strings.TrimSpace(string(out)))
	}
	return out, nil
}
