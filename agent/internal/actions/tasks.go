package actions

// BUGS-R0 3b — the agent side of the transient tasks (privhelper/task.go):
// launch through `sudo privhelper task`, follow the unit's log + outcome,
// stream every line WITH its request_id, re-attach after an agent restart.

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

var (
	TaskStateDir    = "/var/lib/nexus-tasks"
	TaskLogDir      = "/var/log/nexus/tasks"
	taskReportedDir = "/var/lib/nexus-agent/tasks-reported"
	// The agent's own note of which action launched a task, when it is not the
	// type's default action (pkg-remove for monitoring.uninstall_node_exporter):
	// re-attach answers for the right action. Only the overrides listed in
	// taskActionOverrides are honored.
	taskActionDir = "/var/lib/nexus-agent/tasks-action"
	taskPoll      = 500 * time.Millisecond
	planPoll      = 50 * time.Millisecond // pkg-plan: short, waited for by the UI
	// A unit gone without an outcome for this long = killed (reboot, OOM…).
	taskGoneGrace = 3 * time.Second
	taskIDRe      = regexp.MustCompile(`^req_[0-9a-f]{32}$`)
	// launch / unit probe (vars for tests)
	launchTaskCmd = func(typ, rid string, args []string) ([]byte, error) {
		full := append([]string{"-n", nexusAgentBin, "privhelper", "task", typ, rid}, args...)
		return exec.Command("/usr/bin/sudo", full...).CombinedOutput()
	}
	unitActive = func(rid string) bool {
		out, _ := exec.Command("/usr/bin/systemctl", "is-active", "nexus-task-"+rid+".service").Output()
		s := strings.TrimSpace(string(out))
		return s == "active" || s == "activating" || s == "deactivating" || s == "reloading"
	}
)

const taskTailLines = 400

// OnTaskProgress — 2d: EVERY progress line carries its request id (and the
// action), so the backend attaches it to the right task. NUM-LOG: `offset` =
// the byte offset of the line's start in the task's log (append-only, so the
// same line has the same offset when it is read again after an agent
// restart); -1 = a line the agent made up (heartbeat, "Done.", start notice).
var OnTaskProgress func(requestID, actionID, line string, percent int, offset int64)

// NoOffset — a progress line that is not a line of the task's log.
const NoOffset int64 = -1

// RequestAware actions receive the request id (tasks, Lynis): main.go calls
// ExecuteRequest instead of Execute.
type RequestAware interface {
	ExecuteRequest(requestID string, params map[string]interface{}) (interface{}, error)
}

// ActionFailure — 2d: a failed action that still has a result (output,
// code…). main.go answers success:false WITH the data (before: success:true
// and the real outcome buried in data.success).
type ActionFailure struct {
	Msg  string
	Data interface{}
}

func (e *ActionFailure) Error() string { return e.Msg }

// AsActionFailure unwraps an ActionFailure (nil if err is another error).
func AsActionFailure(err error) *ActionFailure {
	var f *ActionFailure
	if errors.As(err, &f) {
		return f
	}
	return nil
}

// TaskMeta / TaskResult mirror privhelper's files (read-only here).
type TaskMeta struct {
	RequestID string   `json:"request_id"`
	Type      string   `json:"type"`
	Packages  []string `json:"packages,omitempty"`
	Units     []string `json:"units,omitempty"`
	Target    string   `json:"target,omitempty"`
	Timeout   int      `json:"timeout,omitempty"`
	CreatedAt string   `json:"created_at"`
}

type TaskResult struct {
	RequestID   string   `json:"request_id"`
	Success     bool     `json:"success"`
	ExitCode    int      `json:"exit_code"`
	FailedStep  string   `json:"failed_step,omitempty"`
	Error       string   `json:"error,omitempty"`
	NeedRestart []string `json:"needrestart"`
	DpkgAudit   []string `json:"dpkg_audit"`
}

// TaskOutcome: the result + the output the agent followed.
type TaskOutcome struct {
	TaskResult
	Output   string
	Lines    int
	Attached bool // re-attached after an agent restart / redelivery
}

// SudoersOutdatedPrefix — the agent's error when sudo refuses a command it
// needs: the machine's sudoers predates this agent (re-run install-agent.sh).
const SudoersOutdatedPrefix = "SUDOERS_OUTDATED: "

func sudoRefused(out string) bool {
	l := strings.ToLower(out)
	return strings.Contains(l, "a password is required") || strings.Contains(l, "is not allowed to execute") ||
		strings.Contains(l, "not in the sudoers") || strings.Contains(l, "unknown operation")
}

// launchTask starts the task unless this request id was already launched
// (redelivery after an agent restart → re-attach, never re-run).
func launchTask(rid, typ string, args []string) (attached bool, err error) {
	if !taskIDRe.MatchString(rid) {
		return false, fmt.Errorf("task: missing or invalid request id")
	}
	if _, statErr := os.Stat(filepath.Join(TaskStateDir, rid+".json")); statErr == nil {
		return true, nil
	}
	out, err := launchTaskCmd(typ, rid, args)
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if sudoRefused(msg) {
			return false, fmt.Errorf("%sthe agent cannot start a task (privhelper task): re-run install-agent.sh on this machine (%s)", SudoersOutdatedPrefix, msg)
		}
		return false, fmt.Errorf("task not started: %s", msg)
	}
	return false, nil
}

func readTaskResult(rid string) *TaskResult {
	b, err := os.ReadFile(filepath.Join(TaskStateDir, rid+".result.json"))
	if err != nil {
		return nil
	}
	var r TaskResult
	if json.Unmarshal(b, &r) != nil {
		return nil
	}
	return &r
}

// followTask streams the log until the outcome exists (or the unit vanished).
// onLine gets each line with the byte offset of its start in the log.
func followTask(rid string, onLine func(line string, offset int64)) *TaskOutcome {
	return followTaskEvery(rid, onLine, taskPoll)
}

func followTaskEvery(rid string, onLine func(line string, offset int64), poll time.Duration) *TaskOutcome {
	var off int64
	var partial string
	tail := make([]string, 0, taskTailLines)
	lines := 0
	emit := func(l string, at int64) {
		lines++
		if len(tail) == taskTailLines {
			tail = tail[1:]
		}
		tail = append(tail, l)
		if onLine != nil {
			onLine(l, at)
		}
	}
	readNew := func() {
		f, err := os.Open(filepath.Join(TaskLogDir, rid+".log"))
		if err != nil {
			return
		}
		defer f.Close()
		if _, err := f.Seek(off, io.SeekStart); err != nil {
			return
		}
		b, _ := io.ReadAll(io.LimitReader(f, 4<<20))
		start := off - int64(len(partial)) // where the unfinished line began
		off += int64(len(b))
		chunk := partial + string(b)
		parts := strings.Split(chunk, "\n")
		partial = parts[len(parts)-1]
		for _, l := range parts[:len(parts)-1] {
			emit(strings.TrimRight(l, "\r"), start)
			start += int64(len(l)) + 1
		}
	}
	// the last line, without its newline: it starts where the read data ends
	// minus its own length
	flushPartial := func() {
		if partial != "" {
			emit(partial, off-int64(len(partial)))
			partial = ""
		}
	}
	var goneSince time.Time
	for {
		readNew()
		if r := readTaskResult(rid); r != nil {
			readNew()
			flushPartial()
			return &TaskOutcome{TaskResult: *r, Output: strings.Join(tail, "\n"), Lines: lines}
		}
		if unitActive(rid) {
			goneSince = time.Time{}
		} else if goneSince.IsZero() {
			goneSince = time.Now()
		} else if time.Since(goneSince) > taskGoneGrace {
			readNew()
			if r := readTaskResult(rid); r != nil { // written just before the unit ended
				return &TaskOutcome{TaskResult: *r, Output: strings.Join(tail, "\n"), Lines: lines}
			}
			return &TaskOutcome{
				TaskResult: TaskResult{ExitCode: -1, Error: "the task's unit ended without an outcome (killed, or the machine restarted)", NeedRestart: []string{}, DpkgAudit: []string{}},
				Output:     strings.Join(tail, "\n"), Lines: lines,
			}
		}
		time.Sleep(poll)
	}
}

// aptPercent: the old heuristic (Unpacking / Setting up lines).
func aptPercent() func(string) int {
	n := 0
	return func(line string) int {
		if strings.Contains(line, "Unpacking") || strings.Contains(line, "Setting up") ||
			strings.Contains(line, "Installing") || strings.Contains(line, "Updating") {
			n++
		}
		return 30 + min(n*2, 60)
	}
}

// taskRunOpts — how a task's progress is reported (LYNIS-AGENT: Lynis has its
// own percent heuristic and a sign of life during its silent phases; the
// listening-ports task reports nothing, it lasts a fraction of a second).
type taskRunOpts struct {
	percent   func() func(string) int
	quiet     bool
	heartbeat time.Duration
	beatLine  func(elapsed time.Duration) string
	poll      time.Duration // 0 = taskPoll
}

func optsFor(typ string) taskRunOpts {
	switch typ {
	case "lynis-audit":
		return taskRunOpts{
			percent:   lynisPercent,
			heartbeat: lynisHeartbeat,
			beatLine: func(el time.Duration) string {
				return fmt.Sprintf("… audit still running (%s elapsed, limit %s)", el.Round(time.Second), lynisTimeout)
			},
		}
	case "listening-ports":
		return taskRunOpts{quiet: true}
	case "pkg-plan":
		// PKG-SEARCH: a fraction of a second, the operator waits for it
		return taskRunOpts{quiet: true, poll: planPoll}
	case "apt-check":
		return taskRunOpts{percent: aptCheckPercent}
	}
	return taskRunOpts{percent: aptPercent}
}

// aptCheckPercent — UPD-2c: from the step markers (fixed order, privhelper).
func aptCheckPercent() func(string) int {
	p := 5
	return func(line string) int {
		switch line {
		case "[nexus-task] run: apt-get -s upgrade":
			p = 60
		case "[nexus-task] run: apt-mark showhold":
			p = 75
		case "[nexus-task] run: dpkg-query":
			p = 80
		case "[nexus-task] run: apt-cache policy":
			p = 90
		}
		return p
	}
}

// lynisPercent: the old heuristic of the in-unit audit (a line ≈ a step).
func lynisPercent() func(string) int {
	n := 0
	return func(string) int {
		n++
		return min(5+n/4, 95)
	}
}

// TaskOutPath — LYNIS-AGENT: a read-only task's output (written by root).
func TaskOutPath(rid string) string {
	return filepath.Join(TaskStateDir, rid+".out")
}

// readTaskOut reads a read-only task's output (capped).
func readTaskOut(rid string) ([]byte, error) {
	if !taskIDRe.MatchString(rid) {
		return nil, fmt.Errorf("invalid request id")
	}
	f, err := os.Open(TaskOutPath(rid))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, 8<<20))
}

// RunTask launches (or re-attaches to) a task and follows it to its end.
func RunTask(rid, actionID, typ string, args []string) (*TaskOutcome, error) {
	return runTask(rid, actionID, typ, args, optsFor(typ))
}

func runTask(rid, actionID, typ string, args []string, opt taskRunOpts) (*TaskOutcome, error) {
	if actionID != taskActionID(TaskMeta{Type: typ, Target: firstArg(args)}) && allowedOverride(typ, actionID) && taskIDRe.MatchString(rid) {
		_ = os.MkdirAll(taskActionDir, 0o700)
		_ = os.WriteFile(filepath.Join(taskActionDir, rid), []byte(actionID), 0o600)
	}
	attached, err := launchTask(rid, typ, args)
	if err != nil {
		log.Printf("[Task] %s %s (%s): %v", actionID, rid, typ, err)
		return nil, err
	}
	log.Printf("[Task] %s %s (%s) %s", actionID, rid, typ, map[bool]string{true: "re-attached", false: "started"}[attached])
	var onLine func(string, int64)
	last := 0
	var mu sync.Mutex
	send := func(line string, p int, at int64) {
		if OnTaskProgress != nil {
			OnTaskProgress(rid, actionID, line, p, at)
		}
	}
	if !opt.quiet {
		pct := opt.percent()
		onLine = func(line string, at int64) {
			mu.Lock()
			last = pct(line)
			p := last
			mu.Unlock()
			send(line, p, at)
		}
	}
	stop := make(chan struct{})
	if !opt.quiet && opt.heartbeat > 0 && opt.beatLine != nil {
		start := time.Now()
		go func() {
			t := time.NewTicker(opt.heartbeat)
			defer t.Stop()
			for {
				select {
				case <-stop:
					return
				case <-t.C:
					mu.Lock()
					p := last
					mu.Unlock()
					send(opt.beatLine(time.Since(start)), p, NoOffset)
				}
			}
		}()
	}
	poll := opt.poll
	if poll <= 0 {
		poll = taskPoll
	}
	o := followTaskEvery(rid, onLine, poll)
	close(stop)
	o.Attached = attached
	if !opt.quiet {
		send("Done.", 100, NoOffset)
	}
	if !o.Success {
		log.Printf("[Task] %s %s FAILED: step=%q exit=%d %s dpkg_audit=%v", actionID, rid, o.FailedStep, o.ExitCode, o.Error, o.DpkgAudit)
	} else {
		log.Printf("[Task] %s %s ok (needrestart=%v)", actionID, rid, o.NeedRestart)
	}
	return o, nil
}

func lastLine(s string) string {
	ls := strings.Split(strings.TrimSpace(s), "\n")
	for i := len(ls) - 1; i >= 0; i-- {
		if l := strings.TrimSpace(ls[i]); l != "" && !strings.HasPrefix(l, "[nexus-task]") {
			return l
		}
	}
	return ""
}

// taskData: the fields every task answer carries.
func taskData(o *TaskOutcome, extra map[string]interface{}) map[string]interface{} {
	d := map[string]interface{}{
		"success":     o.Success, // kept for backends that read data.success (0.3.0 contract)
		"output":      o.Output,
		"exit_code":   o.ExitCode,
		"needrestart": nonNil(o.NeedRestart),
		"dpkg_audit":  nonNil(o.DpkgAudit),
		"transient":   true,
	}
	// UPD-2e — the needrestart scan THIS task recorded (restartable,
	// deferred, kernel): the backend keeps it with the machine.
	if s := needrestartStateOf(o.RequestID); s != nil {
		d["needrestart_state"] = s
	}
	if o.FailedStep != "" {
		d["failed_step"] = o.FailedStep
	}
	for k, v := range extra {
		d[k] = v
	}
	return d
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// failIfNot turns a failed outcome into an ActionFailure carrying the data.
func failIfNot(o *TaskOutcome, what string, data map[string]interface{}) (interface{}, error) {
	if o.Success {
		return data, nil
	}
	msg := o.Error
	if l := lastLine(o.Output); l != "" {
		msg = fmt.Sprintf("%s: %s", msg, l)
	}
	if msg == "" {
		msg = what + " failed"
	}
	if len(o.DpkgAudit) > 0 {
		msg += " (dpkg left unconfigured: " + strings.Join(o.DpkgAudit, ", ") + ")"
	}
	return nil, &ActionFailure{Msg: what + " failed: " + msg, Data: data}
}

// ── re-attach after an agent restart ─────────────────────────────────────

// MarkTaskReported — called by main.go once the answer was SENT (a task whose
// answer was lost in a disconnect is followed again at the next start).
// No-op for a request id that is not a task.
func MarkTaskReported(rid string) {
	if !taskIDRe.MatchString(rid) {
		return
	}
	if _, err := os.Stat(filepath.Join(TaskStateDir, rid+".json")); err != nil {
		return
	}
	_ = os.MkdirAll(taskReportedDir, 0o700)
	_ = os.WriteFile(filepath.Join(taskReportedDir, rid), nil, 0o600)
	pruneReported(time.Now())
}

// reportedRetention — a "reported" marker only matters while PendingTasks
// could still pick its task up (24 h): kept twice that, then removed (a
// package plan leaves one per click — PKG-SEARCH).
const reportedRetention = 48 * time.Hour

func pruneReported(now time.Time) {
	ents, err := os.ReadDir(taskReportedDir)
	if err != nil {
		return
	}
	for _, e := range ents {
		if !taskIDRe.MatchString(e.Name()) {
			continue
		}
		if fi, err := e.Info(); err == nil && fi.Mode().IsRegular() && now.Sub(fi.ModTime()) > reportedRetention {
			_ = os.Remove(filepath.Join(taskReportedDir, e.Name()))
		}
	}
}

// PendingTasks: tasks launched less than 24 h ago whose answer was never sent
// (the agent restarted while they ran). Their units kept running (not in the
// agent's cgroup); main.go follows them again and answers.
func PendingTasks() []TaskMeta {
	ents, err := os.ReadDir(TaskStateDir)
	if err != nil {
		return nil
	}
	var out []TaskMeta
	for _, e := range ents {
		name := e.Name()
		if !strings.HasSuffix(name, ".json") || strings.HasSuffix(name, ".result.json") {
			continue
		}
		rid := strings.TrimSuffix(name, ".json")
		if !taskIDRe.MatchString(rid) {
			continue
		}
		if _, err := os.Stat(filepath.Join(taskReportedDir, rid)); err == nil {
			continue
		}
		b, err := os.ReadFile(filepath.Join(TaskStateDir, name))
		if err != nil {
			continue
		}
		var m TaskMeta
		if json.Unmarshal(b, &m) != nil || m.RequestID != rid {
			continue
		}
		if t, err := time.Parse(time.RFC3339, m.CreatedAt); err != nil || time.Since(t) > 24*time.Hour {
			continue
		}
		out = append(out, m)
	}
	return out
}

// taskActionOverrides: actions that run a task type other than their own.
var taskActionOverrides = map[string][]string{
	"pkg-remove": {"monitoring.uninstall_node_exporter"},
}

func allowedOverride(typ, actionID string) bool {
	for _, a := range taskActionOverrides[typ] {
		if a == actionID {
			return true
		}
	}
	return false
}

func firstArg(args []string) string {
	if len(args) > 0 {
		return args[0]
	}
	return ""
}

// resumeActionID: the action that launched the task (override noted by the
// agent, if allowed for this type), else the type's default.
func resumeActionID(m TaskMeta) string {
	if taskIDRe.MatchString(m.RequestID) {
		if b, err := os.ReadFile(filepath.Join(taskActionDir, m.RequestID)); err == nil {
			if a := strings.TrimSpace(string(b)); allowedOverride(m.Type, a) {
				return a
			}
		}
	}
	return taskActionID(m)
}

// taskActionID: the action a task type answers for.
func taskActionID(m TaskMeta) string {
	switch m.Type {
	case "apt-upgrade":
		return "system.update"
	case "apt-security":
		return "system.update_security"
	case "pkg-install":
		return "package.install"
	case "pkg-remove":
		return "package.remove"
	case "sysctl-apply":
		if m.Target == "network" {
			return "security.harden_sysctl_network"
		}
		return "security.disable_core_dumps"
	case "script":
		return "script.execute"
	case "install_node_exporter":
		return "monitoring.install_node_exporter"
	case "install_shipper":
		return "logs.install_shipper"
	case "harden_fail2ban":
		return "security.harden_fail2ban"
	case "enable_auto_updates":
		return "security.enable_auto_updates"
	case "lynis-audit":
		return "security.audit"
	case "listening-ports":
		return "network.listening_services"
	case "apt-check":
		return "system.package_list"
	case "apt-diagnose":
		return "apt.diagnose"
	case "apt-repair":
		return "apt.repair"
	case "svc-restart":
		return "system.restart_outdated_services"
	case "pkg-plan":
		return "package.plan"
	}
	return ""
}

// ResumeTask follows a pending task again and builds its answer, exactly as
// the action would have (same data shape).
func ResumeTask(m TaskMeta) (actionID string, data interface{}, err error) {
	actionID = resumeActionID(m)
	o, err := RunTask(m.RequestID, actionID, m.Type, nil)
	if err != nil {
		return actionID, nil, err
	}
	if actionID == "monitoring.uninstall_node_exporter" {
		data, err = nodeExporterRemoveAnswer(o)
		return actionID, data, err
	}
	data, err = buildTaskAnswer(m, o)
	return actionID, data, err
}

func buildTaskAnswer(m TaskMeta, o *TaskOutcome) (interface{}, error) {
	switch m.Type {
	case "apt-upgrade", "apt-security":
		return updateAnswer(o)
	case "pkg-install", "pkg-remove":
		return packageAnswer(o, m.Packages, m.Type == "pkg-install")
	case "sysctl-apply":
		if m.Target == "network" {
			return failIfNot(o, "sysctl", taskData(o, map[string]interface{}{"sysctl_network_hardened": o.Success, "file": networkSysctlPath}))
		}
		return failIfNot(o, "sysctl", taskData(o, map[string]interface{}{"core_dumps_disabled": o.Success, "files": []string{nocoreLimitsPath, coredumpSysctlPath}}))
	case "script":
		return failIfNot(o, "script", taskData(o, nil))
	case "install_node_exporter":
		return failIfNot(o, "node exporter install", taskData(o, nodeExporterState()))
	case "install_shipper":
		return failIfNot(o, "fluent-bit install", taskData(o, map[string]interface{}{"installed": fileExists(fluentBitBinary), "binary": fluentBitBinary}))
	case "harden_fail2ban":
		return failIfNot(o, "fail2ban", taskData(o, map[string]interface{}{
			"fail2ban_installed": fileExists("/usr/bin/fail2ban-client"), "fail2ban_active": systemctlActive("fail2ban"), "jail": "/etc/fail2ban/jail.local",
		}))
	case "enable_auto_updates":
		return failIfNot(o, "unattended-upgrades", taskData(o, map[string]interface{}{"auto_updates_active": autoUpdatesActive(), "config": autoUpdatesConfPath}))
	case "lynis-audit":
		return lynisTaskAnswer(o, m.RequestID)
	case "listening-ports":
		return listeningTaskAnswer(o, m.RequestID)
	case "apt-check":
		return aptCheckTaskAnswer(o, m.RequestID)
	case "apt-diagnose":
		return aptDiagnoseAnswer(o, m.RequestID)
	case "apt-repair":
		return aptRepairAnswer(o, m.RequestID, m.Target)
	case "svc-restart":
		return svcRestartAnswer(o, m.RequestID)
	case "pkg-plan":
		if len(m.Packages) != 1 {
			return nil, fmt.Errorf("pkg-plan: invalid meta")
		}
		return planTaskAnswer(o, m.RequestID, m.Target, m.Packages[0])
	}
	return nil, fmt.Errorf("unknown task type %q", m.Type)
}

func updateAnswer(o *TaskOutcome) (interface{}, error) {
	count := 0
	sc := bufio.NewScanner(strings.NewReader(o.Output))
	for sc.Scan() {
		if l := sc.Text(); strings.Contains(l, "Setting up") {
			count++
		}
	}
	d := taskData(o, map[string]interface{}{"package_count": count})
	if !o.Success {
		d["error_output"] = o.Error
	}
	return failIfNot(o, "system update", d)
}

func packageAnswer(o *TaskOutcome, pkgs []string, install bool) (interface{}, error) {
	what := "package remove"
	if install {
		what = "package install"
	}
	return failIfNot(o, what, taskData(o, map[string]interface{}{"packages": pkgs}))
}
