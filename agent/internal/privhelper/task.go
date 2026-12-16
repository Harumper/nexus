package privhelper

// BUGS-R0 3b — transient tasks. Every apt/dpkg/sysctl operation (and
// script.execute) runs in a systemd TRANSIENT UNIT spawned by PID 1, outside
// the agent's mount namespace and cgroup: the agent unit's sandbox
// (ReadOnlyPaths=/etc/os-release, ProtectKernelTunables, …) no longer applies
// to dpkg (BUG 3: EXDEV on base-files), and restarting the agent no longer
// kills dpkg (the unit is not in the agent's cgroup).
//
//   privhelper task <type> <request_id> [args…]   (via sudo, as root)
//     validates EVERYTHING, writes the task's meta (root-owned, O_EXCL: a
//     request_id is launched at most once), then runs a FIXED systemd-run argv:
//       systemd-run --quiet --collect --unit=nexus-task-<request_id>
//                   --description=… --property=RuntimeMaxSec=<n>
//                   -- /usr/local/bin/nexus-agent privhelper task-run <request_id>
//     No caller argument reaches systemd-run: the unit name derives from the
//     validated request_id, the limit from the type (script: validated integer),
//     and task-run reads the type + args back from the ROOT-OWNED meta.
//   privhelper task-run <request_id>               (inside the unit only)
//     refuses unless its own cgroup is nexus-task-<request_id>.service, runs the
//     type's fixed steps, writes the output to /var/log/nexus/tasks/<id>.log and
//     the outcome to /var/lib/nexus-tasks/<id>.result.json.
//
// The unit runs as root WITHOUT a sandbox: the security boundary is this
// validation + the sudoers, not systemd (see THREAT-MODEL.md).

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/nexus/agent/internal/aptcheck"
	"github.com/nexus/agent/internal/lynisreport"
	"github.com/nexus/agent/internal/security"
	"github.com/nexus/agent/internal/sysenv"
)

var (
	// Root-owned (parent /var/lib is root's): meta, outcome, script copies.
	taskStateDir = "/var/lib/nexus-tasks"
	// The agent owns /var/log/nexus: the tasks/ sub-directory is root-owned and
	// opened WITHOUT following links (see openTaskLog).
	taskLogParent      = "/var/log/nexus"
	systemdRunBin      = "/usr/bin/systemd-run"
	selfBin            = "/usr/local/bin/nexus-agent"
	scriptSigningPub   = "/etc/nexus/script-signing.pub"
	remoteScriptMarker = "/etc/nexus/allow-remote-script" // written by install-agent.sh --allow-remote-script
	taskAgentGroup     = "nexus-agent"
	procSelfCgroup     = "/proc/self/cgroup"
	// The owner the task directories/files must have: root (tests: their uid).
	taskOwnerUID uint32 = 0

	// The backend's request id format (action-dispatcher.ts newRequestId).
	taskIDRe = regexp.MustCompile(`^req_[0-9a-f]{32}$`)
)

const (
	maxTaskPackages  = 50
	maxScriptBytes   = 10240
	maxSigBytes      = 4096
	maxScriptTimeout = 300
	taskRetention    = 30 * 24 * time.Hour
	planRetention    = 24 * time.Hour // pkg-plan (PKG-SEARCH)
)

// taskTypes: type → systemd RuntimeMaxSec (seconds). script: its own validated timeout.
var taskTypes = map[string]int{
	// the backend's task expiry (machine-tasks.ts TASK_RULES) = these + 5 min
	"apt-upgrade":           2 * 3600,
	"apt-security":          2 * 3600,
	"pkg-install":           30 * 60,
	"pkg-remove":            30 * 60,
	"sysctl-apply":          120,
	"script":                0,
	"install_node_exporter": 30 * 60,
	"install_shipper":       30 * 60,
	"harden_fail2ban":       30 * 60,
	"enable_auto_updates":   30 * 60,
	// LYNIS-AGENT — read-only, outside the agent unit's sandbox (its
	// ProtectHome/PrivateTmp/ReadOnlyPaths and missing CAP_SYS_PTRACE /
	// CAP_DAC_READ_SEARCH skewed Lynis and hid the process of root daemons).
	// lynis-audit = the agent's Lynis limit (actions/security_audit.go lynisTimeout).
	"lynis-audit":     20 * 60,
	"listening-ports": 60,
	// UPD-2c — the update list: apt-get update + what apt would do, as root,
	// in the same environment as the update itself (phasing, holds).
	"apt-check": 10 * 60,
	// UPD-2d — read-only diagnosis; repair = one fixed operation (apt_repair.go)
	"apt-diagnose": 2 * 60,
	"apt-repair":   30 * 60,
	"svc-restart":  15 * 60, // UPD-2e: systemctl restart of the units needrestart lists
	// PKG-SEARCH — the plan shown before an install / remove, as root in a
	// transient unit like the task itself (phasing); read-only (pkg_plan.go).
	// Not a MachineTask: the backend waits for it (PLAN_WAIT_MS > this + the
	// agent's taskGoneGrace — tested).
	"pkg-plan": 90,
}

// LYNIS-AGENT — the fixed binaries of the read-only tasks (first one present).
var (
	lynisBins = []string{"/usr/sbin/lynis", "/usr/bin/lynis"}
	ssBins    = []string{"/usr/sbin/ss", "/usr/bin/ss"}
	// the report Lynis writes (a variable for the tests)
	lynisReportFile = lynisreport.Path
)

const maxSsOutput = 4 << 20

// UPD-2c — apt-check's fixed binaries (a variable for the tests only).
// Never `apt` (APT-STABLE: its CLI is not stable for scripts).
var aptCheckBins = struct{ aptGet, aptMark, aptCache, dpkgQuery string }{
	"/usr/bin/apt-get", "/usr/bin/apt-mark", "/usr/bin/apt-cache", "/usr/bin/dpkg-query",
}

func firstPresent(paths []string) string {
	for _, p := range paths {
		if fileExecutable(p) {
			return p
		}
	}
	return paths[0] // absent: the step fails with a clear error (see runReadOnlyTask)
}

// The only sysctl files a task applies (fixed paths, chosen by a token).
var sysctlTargets = map[string][]string{
	"coredump": {"/usr/sbin/sysctl", "-p", "/etc/sysctl.d/99-nexus-coredump.conf"},
	"network":  {"/usr/sbin/sysctl", "-e", "-p", "/etc/sysctl.d/99-nexus-network.conf"},
}

// TaskMeta is what `task` records and `task-run` executes (JSON, root-owned).
type TaskMeta struct {
	RequestID string   `json:"request_id"`
	Type      string   `json:"type"`
	Packages  []string `json:"packages,omitempty"`
	Units     []string `json:"units,omitempty"`   // svc-restart
	Target    string   `json:"target,omitempty"`  // sysctl-apply; apt-repair: the operation
	Timeout   int      `json:"timeout,omitempty"` // script, seconds
	CreatedAt string   `json:"created_at"`
}

// TaskResult is the outcome task-run writes (read by the agent).
type TaskResult struct {
	RequestID   string   `json:"request_id"`
	Type        string   `json:"type"`
	Success     bool     `json:"success"`
	ExitCode    int      `json:"exit_code"`
	FailedStep  string   `json:"failed_step,omitempty"`
	Error       string   `json:"error,omitempty"`
	NeedRestart []string `json:"needrestart"`
	DpkgAudit   []string `json:"dpkg_audit"`
	FinishedAt  string   `json:"finished_at"`
}

// validateTask checks the type, the request id and the args (pure; tested).
// script args (staging paths) are checked here for shape only; their content
// is verified by prepareScript.
func validateTask(typ, rid string, args []string) (*TaskMeta, error) {
	if _, ok := taskTypes[typ]; !ok {
		return nil, fmt.Errorf("task: unknown type")
	}
	if !taskIDRe.MatchString(rid) {
		return nil, fmt.Errorf("task: invalid request id")
	}
	m := &TaskMeta{RequestID: rid, Type: typ}
	switch typ {
	case "pkg-install", "pkg-remove":
		if len(args) < 1 || len(args) > maxTaskPackages {
			return nil, fmt.Errorf("task: 1 to %d package names expected", maxTaskPackages)
		}
		seen := map[string]bool{}
		for _, n := range args {
			if !pkgNameRe.MatchString(n) {
				return nil, fmt.Errorf("task: invalid package name: %q", n)
			}
			if !seen[n] {
				seen[n] = true
				m.Packages = append(m.Packages, n)
			}
		}
	case "sysctl-apply":
		if len(args) != 1 {
			return nil, fmt.Errorf("task: sysctl-apply takes one target")
		}
		if _, ok := sysctlTargets[args[0]]; !ok {
			return nil, fmt.Errorf("task: unknown sysctl target")
		}
		m.Target = args[0]
	case "apt-repair":
		if len(args) < 1 || !repairOps[args[0]] {
			return nil, fmt.Errorf("task: apt-repair takes one of configure, fix-broken, refresh-index")
		}
		m.Target = args[0]
		// fix-broken: then the removals the operator confirmed (possibly none);
		// the other operations take nothing else.
		if args[0] != "fix-broken" && len(args) != 1 {
			return nil, fmt.Errorf("task: apt-repair %s takes no other argument", args[0])
		}
		if len(args)-1 > maxTaskPackages {
			return nil, fmt.Errorf("task: at most %d confirmed removals", maxTaskPackages)
		}
		for _, n := range args[1:] {
			if !pkgNameRe.MatchString(n) {
				return nil, fmt.Errorf("task: invalid package name: %q", n)
			}
			m.Packages = append(m.Packages, n)
		}
	case "pkg-plan":
		if len(args) != 2 || (args[0] != "install" && args[0] != "remove") {
			return nil, fmt.Errorf("task: pkg-plan takes install|remove <package>")
		}
		if !pkgNameRe.MatchString(args[1]) {
			return nil, fmt.Errorf("task: invalid package name: %q", args[1])
		}
		m.Target, m.Packages = args[0], []string{args[1]}
	case "svc-restart":
		units, err := validateUnits(args)
		if err != nil {
			return nil, err
		}
		m.Units = units
	case "script":
		if len(args) != 3 {
			return nil, fmt.Errorf("task: script takes <script> <signature> <timeout>")
		}
		if !posIntRe.MatchString(args[2]) {
			return nil, fmt.Errorf("task: invalid timeout")
		}
		t, _ := strconv.Atoi(args[2])
		if t > maxScriptTimeout {
			return nil, fmt.Errorf("task: timeout above %d s", maxScriptTimeout)
		}
		m.Timeout = t
	default:
		if len(args) != 0 {
			return nil, fmt.Errorf("task: %s takes no argument", typ)
		}
	}
	return m, nil
}

// systemdRunArgv builds the FIXED argv (pure; tested): nothing from the caller
// but the validated request id and type.
func systemdRunArgv(m *TaskMeta) []string {
	limit := taskTypes[m.Type]
	if m.Type == "script" {
		limit = m.Timeout
	}
	return []string{
		systemdRunBin,
		"--quiet",
		"--collect",
		"--unit=nexus-task-" + m.RequestID,
		"--description=Nexus task " + m.Type + " " + m.RequestID,
		"--property=RuntimeMaxSec=" + strconv.Itoa(limit),
		"--",
		selfBin, "privhelper", "task-run", m.RequestID,
	}
}

func doTask(args []string) int {
	if len(args) < 2 {
		return fail("usage: privhelper task <type> <request_id> [args…]")
	}
	m, err := validateTask(args[0], args[1], args[2:])
	if err != nil {
		return fail(err.Error())
	}
	if err := ensureStateDir(); err != nil {
		return fail("task: " + err.Error())
	}
	if m.Type == "script" {
		if err := prepareScript(m.RequestID, args[2], args[3]); err != nil {
			return fail("task: " + err.Error())
		}
	}
	m.CreatedAt = time.Now().UTC().Format(time.RFC3339)
	b, _ := json.Marshal(m)
	// O_EXCL: one launch per request id (a redelivered request never re-runs).
	if err := writeExclusive(filepath.Join(taskStateDir, m.RequestID+".json"), b, 0o640); err != nil {
		return fail("task: already launched or state not writable: " + err.Error())
	}
	argv := systemdRunArgv(m)
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Env = []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin"}
	out, err := cmd.CombinedOutput()
	if err != nil {
		// Never leave a meta without outcome: the agent would wait for it.
		writeResult(&TaskResult{RequestID: m.RequestID, Type: m.Type, ExitCode: 1, FailedStep: "systemd-run",
			Error: "systemd-run: " + strings.TrimSpace(string(out))})
		return fail("task: systemd-run failed: " + strings.TrimSpace(string(out)))
	}
	fmt.Printf("nexus-task-%s started\n", m.RequestID)
	return 0
}

// prepareScript verifies the script's signature AS ROOT (the agent verified it
// too, but a compromised agent must not get an unsigned root script through
// here) and copies the exact verified bytes to a root-owned file: the agent
// can no longer change what runs. Opt-in: the marker written by
// install-agent.sh --allow-remote-script must exist (root-owned).
func prepareScript(rid, scriptArg, sigArg string) error {
	if err := rootOwnedRegular(remoteScriptMarker); err != nil {
		return fmt.Errorf("remote scripts are not enabled on this machine (install-agent.sh --allow-remote-script)")
	}
	sp, err := resolveUnderStaging(scriptArg)
	if err != nil {
		return err
	}
	sgp, err := resolveUnderStaging(sigArg)
	if err != nil {
		return err
	}
	script, err := readCapped(sp, maxScriptBytes)
	if err != nil {
		return err
	}
	sig, err := readCapped(sgp, maxSigBytes)
	if err != nil {
		return err
	}
	keys, err := security.LoadMinisignAcceptList(scriptSigningPub)
	if err != nil {
		return fmt.Errorf("script signing key missing/invalid: %v", err)
	}
	if ok, _ := security.VerifyMinisignAny(keys, script, sig); !ok {
		return fmt.Errorf("script signature invalid")
	}
	body := append([]byte("#!/bin/bash\nset -e\n"), script...)
	return writeExclusive(filepath.Join(taskStateDir, rid+".sh"), body, 0o700)
}

// ── task-run (inside the transient unit) ────────────────────────────────

func doTaskRun(args []string) int {
	if len(args) != 1 || !taskIDRe.MatchString(args[0]) {
		return fail("usage: privhelper task-run <request_id>")
	}
	rid := args[0]
	if !inOwnTaskUnit(rid) {
		return fail("task-run: only runs inside its unit nexus-task-" + rid + ".service")
	}
	raw, err := os.ReadFile(filepath.Join(taskStateDir, rid+".json"))
	if err != nil {
		return fail("task-run: meta: " + err.Error())
	}
	var m TaskMeta
	if err := json.Unmarshal(raw, &m); err != nil || m.RequestID != rid {
		return fail("task-run: invalid meta")
	}
	// Re-validate what is about to run (defense in depth: same rules as `task`).
	reArgs := append([]string{}, m.Packages...)
	if m.Target != "" {
		reArgs = append([]string{m.Target}, m.Packages...)
	}
	if m.Type == "script" {
		reArgs = []string{"-", "-", strconv.Itoa(m.Timeout)}
	}
	if m.Type == "svc-restart" {
		reArgs = m.Units
	}
	if _, err := validateTask(m.Type, rid, reArgs); err != nil {
		return fail("task-run: " + err.Error())
	}
	// One run per request id, even if the unit is restarted.
	if err := writeExclusive(filepath.Join(taskStateDir, rid+".started"), nil, 0o640); err != nil {
		return fail("task-run: already started")
	}
	logf, err := openTaskLog(rid)
	if err != nil {
		writeResult(&TaskResult{RequestID: rid, Type: m.Type, ExitCode: 1, FailedStep: "log", Error: err.Error()})
		return fail("task-run: log: " + err.Error())
	}
	defer logf.Close()
	pruneOldTasks()
	res := runTaskSteps(&m, logf)
	if m.Type == "script" {
		_ = os.Remove(filepath.Join(taskStateDir, rid+".sh"))
	}
	writeResult(res)
	fmt.Fprintf(logf, "[nexus-task] done: success=%v exit=%d\n", res.Success, res.ExitCode)
	if !res.Success {
		return 1
	}
	return 0
}

// inOwnTaskUnit: the process's cgroup is the transient unit of THIS request id
// (a caller cannot fake its cgroup; prevents running a task in the agent's
// own unit through `sudo … privhelper task-run`).
func inOwnTaskUnit(rid string) bool {
	b, err := os.ReadFile(procSelfCgroup)
	if err != nil {
		return false
	}
	want := "/nexus-task-" + rid + ".service"
	for _, line := range strings.Split(string(b), "\n") {
		if strings.HasSuffix(strings.TrimSpace(line), want) {
			return true
		}
	}
	return false
}

func taskEnv() []string {
	return []string{
		"PATH=/usr/sbin:/usr/bin:/sbin:/bin",
		"DEBIAN_FRONTEND=noninteractive",
		"LC_ALL=" + sysenv.Locale,
		"LANG=" + sysenv.Locale,
		"NEEDRESTART_MODE=l", // needrestart only LISTS the services (returned to the UI)
		"APT_LISTCHANGES_FRONTEND=none",
	}
}

// scriptShell — the script interpreter (a variable for the tests only).
var scriptShell = "/bin/bash"

// scriptEnv — UPD-2c: a user script (script.execute) is the operator's code,
// not output the agent parses: it runs with the SYSTEM's locale, not C.UTF-8.
func scriptEnv() []string {
	env := []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin", "DEBIAN_FRONTEND=noninteractive", "APT_LISTCHANGES_FRONTEND=none"}
	return append(env, sysenv.SystemLocaleEnv()...)
}

// stepEnv — the environment of a task step.
func stepEnv(typ string) []string {
	if typ == "script" {
		return scriptEnv()
	}
	return taskEnv()
}

// aptGetBin — the apt-get of the apt tasks (a variable for the tests).
var aptGetBin = "/usr/bin/apt-get"

var aptConfOpts = []string{"-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold"}

type taskStep struct {
	name string
	argv []string
	skip func() bool // optional: skip when already done
}

func aptInstall(names ...string) []string {
	return append(append([]string{aptGetBin, "install", "-y", "-q"}, aptConfOpts...), names...)
}

func absent(paths ...string) func() bool {
	return func() bool {
		for _, p := range paths {
			if _, err := os.Stat(p); err == nil {
				return true // present → skip the install
			}
		}
		return false
	}
}

// taskSteps: the FIXED steps of each type (pure; tested).
func taskSteps(m *TaskMeta) []taskStep {
	update := taskStep{name: "apt-get update", argv: []string{aptGetBin, "update", "-q"}}
	switch m.Type {
	case "apt-upgrade":
		return []taskStep{update, {name: "apt-get upgrade", argv: append([]string{aptGetBin, "upgrade", "-y", "-q"}, aptConfOpts...)}}
	case "apt-security":
		return []taskStep{update, {name: "unattended-upgrades", argv: []string{"/usr/bin/unattended-upgrades", "--minimal_upgrade_steps", "-v"}}}
	case "pkg-install":
		return []taskStep{{name: "apt-get install", argv: aptInstall(m.Packages...)}}
	case "pkg-remove":
		return []taskStep{{name: "apt-get remove", argv: append([]string{aptGetBin, "remove", "-y", "-q"}, m.Packages...)}}
	case "sysctl-apply":
		return []taskStep{{name: "sysctl", argv: sysctlTargets[m.Target]}}
	case "script":
		return []taskStep{{name: "script", argv: []string{scriptShell, filepath.Join(taskStateDir, m.RequestID+".sh")}}}
	case "install_node_exporter":
		have := absent("/usr/bin/prometheus-node-exporter")
		return []taskStep{
			{name: "apt-get update", argv: update.argv, skip: have},
			{name: "apt-get install prometheus-node-exporter", argv: aptInstall("prometheus-node-exporter"), skip: have},
			{name: "enable", argv: []string{"/usr/bin/systemctl", "enable", "prometheus-node-exporter"}},
			{name: "start", argv: []string{"/usr/bin/systemctl", "start", "prometheus-node-exporter"}},
		}
	case "install_shipper":
		// the repo + key were staged by the agent (install-file, verified fingerprint)
		return []taskStep{update, {name: "apt-get install fluent-bit", argv: aptInstall("fluent-bit")}}
	case "harden_fail2ban":
		return []taskStep{
			{name: "apt-get install fail2ban", argv: aptInstall("fail2ban"), skip: absent("/usr/bin/fail2ban-client")},
			{name: "enable", argv: []string{"/usr/bin/systemctl", "enable", "fail2ban"}},
			{name: "restart", argv: []string{"/usr/bin/systemctl", "restart", "fail2ban"}},
		}
	case "enable_auto_updates":
		return []taskStep{
			{name: "apt-get install unattended-upgrades", argv: aptInstall("unattended-upgrades"), skip: absent("/usr/bin/unattended-upgrade", "/usr/bin/unattended-upgrades")},
			{name: "enable", argv: []string{"/usr/bin/systemctl", "enable", "unattended-upgrades"}},
		}
	case "lynis-audit":
		return []taskStep{{name: "lynis", argv: []string{firstPresent(lynisBins), "audit", "system", "--quick", "--no-colors"}}}
	case "listening-ports":
		return []taskStep{{name: "ss", argv: []string{firstPresent(ssBins), "-Htlnp"}}}
	case "apt-diagnose", "apt-repair":
		return aptRepairSteps(m)
	case "svc-restart":
		return svcRestartSteps(m)
	case "pkg-plan":
		return pkgPlanSteps(m)
	case "apt-check":
		// UPD-2c / APT-STABLE — fixed argv; apt-cache policy gets package
		// names appended (aptcheck.PolicyNames: from the simulation and the
		// holds, or every installed package when the simulation failed —
		// validated with pkgNameRe, capped).
		return []taskStep{
			{name: "apt-get update", argv: []string{aptCheckBins.aptGet, "update", "-q"}},
			{name: "apt-get -s upgrade", argv: []string{aptCheckBins.aptGet, "-s", "upgrade"}},
			{name: "apt-mark showhold", argv: []string{aptCheckBins.aptMark, "showhold"}},
			{name: "dpkg-query", argv: []string{aptCheckBins.dpkgQuery, "-W", aptcheck.InstalledFormat}},
			{name: "apt-cache policy", argv: []string{aptCheckBins.aptCache, "policy"}},
		}
	}
	return nil
}

func usesApt(typ string) bool {
	return typ != "sysctl-apply" && typ != "script" && typ != "apt-check" && typ != "apt-diagnose" && typ != "apt-repair" && typ != "svc-restart" && typ != "pkg-plan" && !readOnlyTask(typ)
}

func readOnlyTask(typ string) bool {
	return typ == "lynis-audit" || typ == "listening-ports"
}

func runTaskSteps(m *TaskMeta, logf *os.File) *TaskResult {
	if readOnlyTask(m.Type) {
		return runReadOnlyTask(m, logf)
	}
	if m.Type == "apt-check" {
		return runAptCheck(m, logf)
	}
	if m.Type == "apt-diagnose" {
		return runAptDiagnose(m, logf)
	}
	if m.Type == "apt-repair" {
		return runAptRepair(m, logf)
	}
	if m.Type == "svc-restart" {
		return runSvcRestart(m, logf)
	}
	if m.Type == "pkg-plan" {
		return runPkgPlan(m, logf)
	}
	res := &TaskResult{RequestID: m.RequestID, Type: m.Type, Success: true, NeedRestart: []string{}, DpkgAudit: []string{}}
	for _, st := range taskSteps(m) {
		if st.skip != nil && st.skip() {
			fmt.Fprintf(logf, "[nexus-task] skip: %s (already present)\n", st.name)
			continue
		}
		// SAFE-APT — apt's plan first: nothing runs if it removes a critical package
		if aptMutation(st) {
			run, failed, msg := checkAptPlan(st, logf)
			if msg != "" {
				res.Success, res.FailedStep, res.ExitCode, res.Error = false, failed, 1, msg
				break
			}
			st = run // + --no-remove when the plan removes nothing
		}
		fmt.Fprintf(logf, "[nexus-task] run: %s\n", st.name)
		cmd := exec.Command(st.argv[0], st.argv[1:]...)
		cmd.Env = stepEnv(m.Type)
		cmd.Stdout, cmd.Stderr = logf, logf
		cmd.Stdin = nil
		if err := cmd.Run(); err != nil {
			res.Success = false
			res.FailedStep = st.name
			res.ExitCode = 1
			if ee, ok := err.(*exec.ExitError); ok {
				res.ExitCode = ee.ExitCode()
			}
			res.Error = fmt.Sprintf("%s failed: %v", st.name, err)
			break
		}
	}
	if usesApt(m.Type) {
		if res.Success {
			res.NeedRestart = needrestartServices(m.RequestID, logf)
		} else {
			res.DpkgAudit = dpkgAuditPackages(logf)
		}
	}
	return res
}

// TaskOutPath: the output of a read-only task, for the agent (root:<agent> 0640).
func TaskOutPath(rid string) string {
	return filepath.Join(taskStateDir, rid+".out")
}

// runReadOnlyTask — LYNIS-AGENT: Lynis (its report's kept lines → <id>.out)
// and ss -Htlnp (its stdout → <id>.out). The output file is written by root,
// O_EXCL|O_NOFOLLOW, in the root-owned state directory: the agent only reads it.
func runReadOnlyTask(m *TaskMeta, logf *os.File) *TaskResult {
	res := &TaskResult{RequestID: m.RequestID, Type: m.Type, NeedRestart: []string{}, DpkgAudit: []string{}}
	st := taskSteps(m)[0]
	failWith := func(code int, msg string) *TaskResult {
		res.Success, res.FailedStep, res.ExitCode, res.Error = false, st.name, code, msg
		return res
	}
	if !fileExecutable(st.argv[0]) {
		if m.Type == "lynis-audit" {
			return failWith(127, "lynis not installed: audit unavailable. Provision it (apt install lynis / dnf install lynis) to enable the security audit — the agent does not install any package during an audit (read-only)")
		}
		return failWith(127, "ss (iproute2) not found")
	}
	fmt.Fprintf(logf, "[nexus-task] run: %s\n", st.name)
	cmd := exec.Command(st.argv[0], st.argv[1:]...)
	cmd.Env = taskEnv()
	cmd.Stdin = nil
	start := time.Now()
	var out []byte
	if m.Type == "listening-ports" {
		var buf limitedBuffer
		buf.max = maxSsOutput
		cmd.Stdout, cmd.Stderr = &buf, logf
		err := cmd.Run()
		if err != nil {
			code := 1
			if ee, ok := err.(*exec.ExitError); ok {
				code = ee.ExitCode()
			}
			return failWith(code, fmt.Sprintf("ss failed: %v", err))
		}
		out = buf.b
		fmt.Fprintf(logf, "[nexus-task] %d listening sockets\n", bytes.Count(out, []byte("\n")))
	} else {
		// Lynis' exit code is not the outcome (warnings may make it non-zero):
		// a report rewritten by THIS run is.
		cmd.Stdout, cmd.Stderr = logf, logf
		runErr := cmd.Run()
		if ee, ok := runErr.(*exec.ExitError); ok {
			res.ExitCode = ee.ExitCode()
		} else if runErr != nil {
			return failWith(1, fmt.Sprintf("Lynis could not run: %v", runErr))
		}
		data, err := readFreshReport(lynisReportFile, start)
		if err != nil {
			return failWith(max(res.ExitCode, 1), "Lynis could not run: "+err.Error())
		}
		lines := lynisreport.Filter(data)
		out = []byte(strings.Join(lines, "\n") + "\n")
		fmt.Fprintf(logf, "[nexus-task] report: %d lines kept\n", len(lines))
	}
	if err := writeExclusive(TaskOutPath(m.RequestID), out, 0o640); err != nil {
		return failWith(1, "output: "+err.Error())
	}
	res.Success = true
	return res
}

const (
	maxAptOutput     = 8 << 20
	maxPolicyPackage = 1000  // deferred + held
	maxPolicyAll     = 20000 // every installed package (the simulation failed)
)

// runAptCheck — UPD-2c: apt-get update (its failure fails the task), then the
// raw outputs of what apt would do, written as JSON (aptcheck.Raw) to the
// task's .out file (root-owned, O_EXCL|O_NOFOLLOW). The list is required; the
// simulation, the holds and the phasing percentages are recorded with their
// error when they fail — never silently (the log says it too).
func runAptCheck(m *TaskMeta, logf *os.File) *TaskResult {
	res := &TaskResult{RequestID: m.RequestID, Type: m.Type, NeedRestart: []string{}, DpkgAudit: []string{}}
	steps := taskSteps(m)
	fail := func(st taskStep, code int, msg string) *TaskResult {
		res.Success, res.FailedStep, res.ExitCode, res.Error = false, st.name, code, msg
		return res
	}
	// run one step; out = its stdout (also copied to the log unless quiet)
	run := func(st taskStep, extra []string, quiet bool) ([]byte, int, error) {
		fmt.Fprintf(logf, "[nexus-task] run: %s\n", st.name)
		argv := append(append([]string{}, st.argv...), extra...)
		cmd := exec.Command(argv[0], argv[1:]...)
		cmd.Env = taskEnv()
		cmd.Stdin = nil
		var buf limitedBuffer
		buf.max = maxAptOutput
		if quiet {
			cmd.Stdout = &buf
		} else {
			cmd.Stdout = io.MultiWriter(&buf, logf)
		}
		cmd.Stderr = logf
		err := cmd.Run()
		code := 0
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else if err != nil {
			code = 1
		}
		return buf.b, code, err
	}
	var raw aptcheck.Raw
	if _, code, err := run(steps[0], nil, false); err != nil {
		return fail(steps[0], code, fmt.Sprintf("apt-get update failed: %v", err))
	}
	out, _, err := run(steps[1], nil, false)
	if err != nil {
		raw.SimulationError = fmt.Sprintf("apt-get -s upgrade failed: %v", err)
		fmt.Fprintf(logf, "[nexus-task] simulation failed: %v — deferred updates cannot be told apart; the list comes from apt-cache policy\n", err)
	}
	raw.Simulation = string(out)
	if out, _, err = run(steps[2], nil, false); err != nil {
		raw.HoldsError = fmt.Sprintf("apt-mark showhold failed: %v", err)
		fmt.Fprintf(logf, "[nexus-task] holds unknown: %v\n", err)
	}
	raw.Holds = string(out)
	out, code, err := run(steps[3], nil, true)
	if err != nil {
		return fail(steps[3], code, fmt.Sprintf("dpkg-query failed: %v", err))
	}
	raw.Installed = string(out)
	max := maxPolicyPackage
	if raw.SimulationError != "" {
		max = maxPolicyAll
	}
	if names := aptcheck.PolicyNames(raw, pkgNameRe.MatchString, max); len(names) > 0 {
		if out, code, err = run(steps[4], names, true); err != nil {
			if raw.SimulationError != "" {
				// neither the simulation nor apt-cache: no list at all
				return fail(steps[4], code, fmt.Sprintf("apt-cache policy failed after the simulation failed: %v", err))
			}
			raw.PolicyError = fmt.Sprintf("apt-cache policy failed: %v", err)
			fmt.Fprintf(logf, "[nexus-task] versions of the deferred updates unknown: %v\n", err)
		}
		raw.Policy = string(out)
	}
	fmt.Fprintf(logf, "[nexus-task] %d upgradable\n", len(aptcheck.Build(raw).Packages))
	b, _ := json.Marshal(raw)
	if err := writeExclusive(TaskOutPath(m.RequestID), b, 0o640); err != nil {
		return fail(steps[1], 1, "output: "+err.Error())
	}
	res.Success = true
	return res
}

// readFreshReport reads Lynis' report if THIS run rewrote it: a regular file
// (no link followed), modified after `since`, capped.
func readFreshReport(path string, since time.Time) ([]byte, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, fmt.Errorf("no report: %v", err)
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", path)
	}
	// 1 s of slack: some filesystems keep whole-second mtimes
	if fi.ModTime().Before(since.Add(-time.Second)) {
		return nil, fmt.Errorf("no fresh report produced (the report predates this run)")
	}
	b := make([]byte, 0, 64<<10)
	buf := make([]byte, 64<<10)
	for {
		n, rerr := f.Read(buf)
		b = append(b, buf[:n]...)
		if len(b) > lynisreport.MaxReportBytes {
			return nil, fmt.Errorf("report too large")
		}
		if rerr != nil {
			break
		}
	}
	return b, nil
}

// limitedBuffer keeps at most max bytes (the rest is dropped, the writer never fails).
type limitedBuffer struct {
	b   []byte
	max int
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	if room := l.max - len(l.b); room > 0 {
		if len(p) > room {
			l.b = append(l.b, p[:room]...)
		} else {
			l.b = append(l.b, p...)
		}
	}
	return len(p), nil
}

// dpkgAuditPackages: after a failure, `dpkg --audit` lists the packages left
// half-installed / half-configured (fix: `dpkg --configure -a`).
func dpkgAuditPackages(logf *os.File) []string {
	cmd := exec.Command("/usr/bin/dpkg", "--audit")
	cmd.Env = taskEnv()
	out, _ := cmd.Output()
	if len(bytes.TrimSpace(out)) > 0 {
		fmt.Fprintf(logf, "[nexus-task] dpkg --audit:\n%s", out)
	}
	return ParseDpkgAudit(out)
}

// ParseDpkgAudit: package lines are indented (` name   description`) (pure; tested).
func ParseDpkgAudit(out []byte) []string {
	seen := map[string]bool{}
	pkgs := []string{}
	sc := bufio.NewScanner(bytes.NewReader(out))
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasPrefix(line, " ") {
			continue
		}
		f := strings.Fields(line)
		if len(f) == 0 {
			continue
		}
		name := strings.SplitN(f[0], ":", 2)[0] // drop :arch
		if pkgNameRe.MatchString(name) && !seen[name] {
			seen[name] = true
			pkgs = append(pkgs, name)
		}
	}
	return pkgs
}

// ── files ────────────────────────────────────────────────────────────────

func agentGID() int {
	g, err := user.LookupGroup(taskAgentGroup)
	if err != nil {
		return -1
	}
	gid, err := strconv.Atoi(g.Gid)
	if err != nil {
		return -1
	}
	return gid
}

// ensureStateDir creates /var/lib/nexus-tasks root:<agent> 0750 and refuses a
// link or a directory not owned by root.
func ensureStateDir() error {
	if err := os.Mkdir(taskStateDir, 0o750); err != nil && !os.IsExist(err) {
		return err
	}
	fi, err := os.Lstat(taskStateDir)
	if err != nil {
		return err
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !fi.IsDir() || !ok || st.Uid != taskOwnerUID {
		return fmt.Errorf("%s is not a root-owned directory", taskStateDir)
	}
	if gid := agentGID(); gid >= 0 {
		_ = os.Chown(taskStateDir, 0, gid)
	}
	return os.Chmod(taskStateDir, 0o750)
}

func writeExclusive(path string, data []byte, mode os.FileMode) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, mode)
	if err != nil {
		return err
	}
	if gid := agentGID(); gid >= 0 && mode&0o070 != 0 {
		_ = f.Chown(0, gid)
	}
	_, werr := f.Write(data)
	cerr := f.Close()
	if werr != nil {
		return werr
	}
	return cerr
}

func writeResult(r *TaskResult) {
	if r.NeedRestart == nil {
		r.NeedRestart = []string{}
	}
	if r.DpkgAudit == nil {
		r.DpkgAudit = []string{}
	}
	r.FinishedAt = time.Now().UTC().Format(time.RFC3339)
	b, _ := json.Marshal(r)
	tmp := filepath.Join(taskStateDir, r.RequestID+".result.tmp")
	_ = os.Remove(tmp)
	if err := writeExclusive(tmp, b, 0o640); err != nil {
		return
	}
	_ = os.Rename(tmp, filepath.Join(taskStateDir, r.RequestID+".result.json"))
}

// openTaskLog opens /var/log/nexus/tasks/<id>.log for the task, safely although
// the agent owns /var/log/nexus: the tasks/ directory is opened with
// O_NOFOLLOW and must be root's (a swapped directory or link is refused), and
// the file is created RELATIVE to that directory fd (O_EXCL|O_NOFOLLOW).
func openTaskLog(rid string) (*os.File, error) {
	parent, err := syscall.Open(taskLogParent, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", taskLogParent, err)
	}
	defer syscall.Close(parent)
	if err := syscall.Mkdirat(parent, "tasks", 0o750); err != nil && err != syscall.EEXIST {
		return nil, fmt.Errorf("mkdir tasks: %w", err)
	}
	dir, err := syscall.Openat(parent, "tasks", syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("open tasks dir: %w", err)
	}
	defer syscall.Close(dir)
	var st syscall.Stat_t
	if err := syscall.Fstat(dir, &st); err != nil {
		return nil, err
	}
	if st.Uid != taskOwnerUID {
		return nil, fmt.Errorf("%s/tasks is not root-owned: refused", taskLogParent)
	}
	gid := agentGID()
	if gid >= 0 {
		_ = syscall.Fchown(dir, 0, gid)
	}
	_ = syscall.Fchmod(dir, 0o750)
	fd, err := syscall.Openat(dir, rid+".log", syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o640)
	if err != nil {
		return nil, fmt.Errorf("create log: %w", err)
	}
	if gid >= 0 {
		_ = syscall.Fchown(fd, 0, gid)
	}
	return os.NewFile(uintptr(fd), filepath.Join(taskLogParent, "tasks", rid+".log")), nil
}

// planTasks — the request ids of pkg-plan tasks launched before `cut` (their
// meta says so; the task itself lasts 90 s at most).
func planTasks(cut time.Time) map[string]bool {
	res := map[string]bool{}
	ents, err := os.ReadDir(taskStateDir)
	if err != nil {
		return res
	}
	for _, e := range ents {
		name := e.Name()
		rid := strings.TrimSuffix(name, ".json")
		if e.IsDir() || rid == name || !taskIDRe.MatchString(rid) {
			continue
		}
		fi, err := e.Info()
		if err != nil || !fi.Mode().IsRegular() || !fi.ModTime().Before(cut) {
			continue
		}
		b, err := readCapped(filepath.Join(taskStateDir, name), 64<<10)
		if err != nil {
			continue
		}
		var m TaskMeta
		if json.Unmarshal(b, &m) == nil && m.RequestID == rid && m.Type == "pkg-plan" {
			res[rid] = true
		}
	}
	return res
}

// pruneOldTasks — every task's files after taskRetention; a pkg-plan's after
// planRetention (PKG-SEARCH: a simulation, no audit value — the audit is the
// Nexus journal), ALL its files at once (meta, .started, .out, result, log).
func pruneOldTasks() {
	now := time.Now()
	cut := now.Add(-taskRetention)
	plans := planTasks(now.Add(-planRetention))
	prune := func(dir string) {
		ents, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		for _, e := range ents {
			if !strings.HasPrefix(e.Name(), "req_") || e.IsDir() {
				continue
			}
			rid, _, _ := strings.Cut(e.Name(), ".")
			if fi, err := e.Info(); err == nil && fi.Mode().IsRegular() && (fi.ModTime().Before(cut) || plans[rid]) {
				_ = os.Remove(filepath.Join(dir, e.Name()))
			}
		}
	}
	prune(taskStateDir)
	// the log dir is root's (checked when it was opened); names are req_… only
	if fi, err := os.Lstat(filepath.Join(taskLogParent, "tasks")); err == nil && fi.IsDir() {
		if st, ok := fi.Sys().(*syscall.Stat_t); ok && st.Uid == taskOwnerUID {
			prune(filepath.Join(taskLogParent, "tasks"))
		}
	}
}

func rootOwnedRegular(p string) error {
	fi, err := os.Lstat(p)
	if err != nil {
		return err
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !fi.Mode().IsRegular() || !ok || st.Uid != taskOwnerUID {
		return fmt.Errorf("%s is not a root-owned regular file", p)
	}
	return nil
}

func readCapped(p string, max int64) ([]byte, error) {
	f, err := os.Open(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b := make([]byte, max+1)
	n, _ := f.Read(b)
	for n < len(b) {
		k, err := f.Read(b[n:])
		n += k
		if err != nil || k == 0 {
			break
		}
	}
	if int64(n) > max {
		return nil, fmt.Errorf("%s: too large", filepath.Base(p))
	}
	return b[:n], nil
}
