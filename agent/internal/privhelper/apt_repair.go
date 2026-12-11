package privhelper

// UPD-2d — apt-diagnose (read-only) and apt-repair (configure / fix-broken /
// refresh-index), transient tasks like the others (task.go). Rules:
//   - a lock is NEVER removed: a held apt/dpkg lock is reported with its
//     holder (pid + command, from /proc/locks) and a repair refuses to start;
//   - fix-broken is SIMULATED first (apt-get -s -f install) and refused if it
//     would remove a critical package (criticalPackages, the running kernel)
//     or an essential one; with no removal in the plan it runs --no-remove;
//   - fixed argv only (the operation is a token chosen from repairOps).

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// repairOps — the only repair operations (validateTask).
var repairOps = map[string]bool{"configure": true, "fix-broken": true, "refresh-index": true}

// criticalPackages — never removed by a repair, whatever the machine. The
// backend's CRITICAL_PACKAGES (machine-protection.ts) + what the system needs
// to boot and be repaired (drift guard: upd-2d.test.ts).
var criticalPackages = map[string]bool{
	"docker-ce": true, "docker-ce-cli": true, "docker.io": true, "containerd.io": true, "containerd": true,
	"nginx": true, "nginx-full": true, "nginx-core": true, "postgresql": true, "postgresql-client": true,
	"openssh-server": true, "openssh-client": true, "systemd": true, "sudo": true, "apt": true,
	"dpkg": true, "libc6": true, "systemd-sysv": true, "init": true, "linux-image-generic": true,
}

// apt/dpkg lock files (variables for the tests).
var (
	aptLockFiles = []string{
		"/var/lib/dpkg/lock-frontend",
		"/var/lib/dpkg/lock",
		"/var/lib/apt/lists/lock",
		"/var/cache/apt/archives/lock",
	}
	procLocksFile = "/proc/locks"
	procDir       = "/proc"
	kernelRelease = func() string {
		b, _ := os.ReadFile("/proc/sys/kernel/osrelease")
		return strings.TrimSpace(string(b))
	}
	aptRepairBins = struct{ dpkg, aptGet string }{"/usr/bin/dpkg", "/usr/bin/apt-get"}
)

// LockHolder — a held apt/dpkg lock.
type LockHolder struct {
	Path    string `json:"path"`
	PID     int    `json:"pid"`
	Command string `json:"command,omitempty"`
}

// FixPlan — what `apt-get -s -f install` would do.
type FixPlan struct {
	OK               bool     `json:"ok"`
	Install          []string `json:"install"`
	Remove           []string `json:"remove"`
	CriticalRemove   []string `json:"critical_remove"`
	EssentialWarning bool     `json:"essential_warning"`
	Error            string   `json:"error,omitempty"`
}

// AptDiagnosis — apt-diagnose's output (.out, JSON).
type AptDiagnosis struct {
	Locks       []LockHolder `json:"locks"`
	DpkgAudit   []string     `json:"dpkg_audit"`
	CheckOK     bool         `json:"apt_check_ok"`
	CheckOutput string       `json:"apt_check_output,omitempty"`
	FixBroken   FixPlan      `json:"fix_broken"`
}

// AptRepairOutput — apt-repair's output (.out, JSON).
type AptRepairOutput struct {
	Operation string       `json:"operation"`
	Plan      *FixPlan     `json:"plan,omitempty"`
	Locks     []LockHolder `json:"locks"`
}

type procLock struct {
	pid          int
	major, minor uint64
	inode        uint64
}

// parseProcLocks reads /proc/locks: "1: POSIX  ADVISORY  WRITE 1234 08:02:131090 0 EOF"
// (OFD locks have pid -1; "->" lines are waiters and skipped). Pure; tested.
func parseProcLocks(data string) []procLock {
	var out []procLock
	sc := bufio.NewScanner(strings.NewReader(data))
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) < 6 || f[1] == "->" {
			continue
		}
		pid, err := strconv.Atoi(f[4])
		if err != nil {
			continue
		}
		dev := strings.Split(f[5], ":")
		if len(dev) != 3 {
			continue
		}
		ma, e1 := strconv.ParseUint(dev[0], 16, 32)
		mi, e2 := strconv.ParseUint(dev[1], 16, 32)
		ino, e3 := strconv.ParseUint(dev[2], 10, 64)
		if e1 != nil || e2 != nil || e3 != nil {
			continue
		}
		out = append(out, procLock{pid: pid, major: ma, minor: mi, inode: ino})
	}
	return out
}

func devMajorMinor(dev uint64) (uint64, uint64) {
	major := ((dev >> 8) & 0xfff) | ((dev >> 32) & ^uint64(0xfff))
	minor := (dev & 0xff) | ((dev >> 12) & ^uint64(0xff))
	return major, minor
}

// heldAptLocks — the apt/dpkg lock files somebody holds, with the holder.
// Reads only (stat, /proc): never opens a lock file for writing, never removes one.
func heldAptLocks() []LockHolder {
	data, err := os.ReadFile(procLocksFile)
	if err != nil {
		return []LockHolder{}
	}
	locks := parseProcLocks(string(data))
	held := []LockHolder{}
	for _, p := range aptLockFiles {
		var st syscall.Stat_t
		if err := syscall.Lstat(p, &st); err != nil {
			continue
		}
		ma, mi := devMajorMinor(uint64(st.Dev))
		for _, l := range locks {
			if l.inode == uint64(st.Ino) && l.major == ma && l.minor == mi {
				held = append(held, LockHolder{Path: p, PID: l.pid, Command: processCommand(l.pid)})
				break
			}
		}
	}
	return held
}

// processCommand — the holder's command line (capped), else its comm.
func processCommand(pid int) string {
	if pid <= 0 {
		return ""
	}
	dir := filepath.Join(procDir, strconv.Itoa(pid))
	if b, err := os.ReadFile(filepath.Join(dir, "cmdline")); err == nil && len(b) > 0 {
		s := strings.TrimSpace(strings.ReplaceAll(string(b), "\x00", " "))
		if len(s) > 200 {
			s = s[:200]
		}
		return s
	}
	b, _ := os.ReadFile(filepath.Join(dir, "comm"))
	return strings.TrimSpace(string(b))
}

// ParseFixPlan reads `apt-get -s -f install` (C locale). Pure; tested.
func ParseFixPlan(out string, kernel string) FixPlan {
	p := FixPlan{OK: true, Install: []string{}, Remove: []string{}, CriticalRemove: []string{}}
	sc := bufio.NewScanner(strings.NewReader(out))
	for sc.Scan() {
		line := sc.Text()
		f := strings.Fields(line)
		switch {
		case strings.HasPrefix(line, "WARNING: The following essential packages will be removed"):
			p.EssentialWarning = true
		case len(f) >= 2 && f[0] == "Inst":
			p.Install = append(p.Install, f[1])
		case len(f) >= 2 && f[0] == "Remv":
			name := strings.SplitN(f[1], ":", 2)[0]
			p.Remove = append(p.Remove, name)
			if isCriticalRemoval(name, kernel) {
				p.CriticalRemove = append(p.CriticalRemove, name)
			}
		}
	}
	return p
}

// unconfirmedRemovals — the planned removals absent from the confirmed list.
func unconfirmedRemovals(plan, confirmed []string) []string {
	ok := map[string]bool{}
	for _, n := range confirmed {
		ok[n] = true
	}
	extra := []string{}
	for _, n := range plan {
		if !ok[n] {
			extra = append(extra, n)
		}
	}
	return extra
}

func isCriticalRemoval(name, kernel string) bool {
	if criticalPackages[name] {
		return true
	}
	if kernel != "" && (name == "linux-image-"+kernel || name == "linux-modules-"+kernel) {
		return true
	}
	return false
}

// runCapture runs one fixed step, its output to the log and returned.
func runCapture(logf *os.File, st taskStep) (string, int, error) {
	fmt.Fprintf(logf, "[nexus-task] run: %s\n", st.name)
	cmd := exec.Command(st.argv[0], st.argv[1:]...)
	cmd.Env = taskEnv()
	cmd.Stdin = nil
	var buf limitedBuffer
	buf.max = maxAptOutput
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	err := cmd.Run()
	logf.Write(buf.b)
	code := 0
	if ee, ok := err.(*exec.ExitError); ok {
		code = ee.ExitCode()
	} else if err != nil {
		code = 1
	}
	return string(buf.b), code, err
}

func reportLocks(logf *os.File, locks []LockHolder) {
	for _, l := range locks {
		fmt.Fprintf(logf, "[nexus-task] lock held: %s by pid %d (%s)\n", l.Path, l.PID, l.Command)
	}
}

// runAptDiagnose — read-only: locks, dpkg --audit, apt-get check, the
// fix-broken simulation. (No index age: apt dates the list files with the
// server's Last-Modified, not with the last apt-get update.)
func runAptDiagnose(m *TaskMeta, logf *os.File) *TaskResult {
	res := &TaskResult{RequestID: m.RequestID, Type: m.Type, NeedRestart: []string{}, DpkgAudit: []string{}}
	steps := taskSteps(m)
	d := AptDiagnosis{Locks: heldAptLocks()}
	reportLocks(logf, d.Locks)
	out, _, _ := runCapture(logf, steps[0])
	d.DpkgAudit = ParseDpkgAudit([]byte(out))
	out, _, err := runCapture(logf, steps[1])
	d.CheckOK = err == nil
	if !d.CheckOK {
		d.CheckOutput = lastLines(out, 30)
	}
	out, _, err = runCapture(logf, steps[2])
	d.FixBroken = ParseFixPlan(out, kernelRelease())
	if err != nil {
		d.FixBroken.OK = false
		d.FixBroken.Error = lastLines(out, 10)
	}
	b, _ := json.Marshal(d)
	if err := writeExclusive(TaskOutPath(m.RequestID), b, 0o640); err != nil {
		res.Success, res.FailedStep, res.ExitCode, res.Error = false, steps[0].name, 1, "output: "+err.Error()
		return res
	}
	res.Success = true
	return res
}

// runAptRepair — one operation, never with a lock held, fix-broken simulated
// and checked first.
func runAptRepair(m *TaskMeta, logf *os.File) *TaskResult {
	res := &TaskResult{RequestID: m.RequestID, Type: m.Type, NeedRestart: []string{}, DpkgAudit: []string{}}
	steps := taskSteps(m)
	out := AptRepairOutput{Operation: m.Target, Locks: heldAptLocks()}
	fail := func(step string, code int, msg string) *TaskResult {
		res.Success, res.FailedStep, res.ExitCode, res.Error = false, step, code, msg
		b, _ := json.Marshal(out)
		_ = writeExclusive(TaskOutPath(m.RequestID), b, 0o640)
		return res
	}
	if len(out.Locks) > 0 {
		reportLocks(logf, out.Locks)
		l := out.Locks[0]
		return fail("locks", 1, fmt.Sprintf("LOCK_HELD: %s is held by pid %d (%s) — Nexus never removes an apt/dpkg lock; wait for it to finish", l.Path, l.PID, l.Command))
	}
	run := steps
	if m.Target == "fix-broken" {
		sim, _, err := runCapture(logf, steps[0])
		plan := ParseFixPlan(sim, kernelRelease())
		if err != nil {
			plan.OK, plan.Error = false, lastLines(sim, 10)
		}
		out.Plan = &plan
		if !plan.OK {
			return fail(steps[0].name, 1, "fix-broken simulation failed: "+plan.Error)
		}
		if plan.EssentialWarning || len(plan.CriticalRemove) > 0 {
			what := strings.Join(plan.CriticalRemove, ", ")
			if plan.EssentialWarning {
				what = strings.TrimPrefix(what+", essential packages", ", ")
			}
			fmt.Fprintf(logf, "[nexus-task] refused: fix-broken would remove %s\n", what)
			return fail(steps[0].name, 1, "CRITICAL_REMOVAL: fix-broken would remove "+what+" — refused, repair by hand")
		}
		// The plan may have changed since the operator confirmed it: removing
		// anything they did not see is refused.
		if extra := unconfirmedRemovals(plan.Remove, m.Packages); len(extra) > 0 {
			fmt.Fprintf(logf, "[nexus-task] refused: the plan now also removes %s\n", strings.Join(extra, ", "))
			return fail(steps[0].name, 1, "PLAN_CHANGED: fix-broken would now also remove "+strings.Join(extra, ", ")+" — not in the confirmed list; diagnose again")
		}
		real := steps[1]
		if len(plan.Remove) == 0 {
			real.argv = append(append([]string{}, real.argv...), "--no-remove")
		}
		run = []taskStep{real}
	}
	for _, st := range run {
		if o, code, err := runCapture(logf, st); err != nil {
			res.DpkgAudit = ParseDpkgAudit(dpkgAuditOut())
			return fail(st.name, code, fmt.Sprintf("%s failed: %v: %s", st.name, err, lastLines(o, 1)))
		}
	}
	if m.Target != "refresh-index" {
		res.NeedRestart = needrestartServices(m.RequestID, logf)
	}
	b, _ := json.Marshal(out)
	if err := writeExclusive(TaskOutPath(m.RequestID), b, 0o640); err != nil {
		return fail("output", 1, "output: "+err.Error())
	}
	res.Success = true
	return res
}

func dpkgAuditOut() []byte {
	cmd := exec.Command(aptRepairBins.dpkg, "--audit")
	cmd.Env = taskEnv()
	out, _ := cmd.Output()
	return out
}

func lastLines(s string, n int) string {
	ls := strings.Split(strings.TrimRight(s, "\n"), "\n")
	if len(ls) > n {
		ls = ls[len(ls)-n:]
	}
	return strings.Join(ls, "\n")
}

// aptRepairSteps — the fixed steps (task.go taskSteps).
func aptRepairSteps(m *TaskMeta) []taskStep {
	b := aptRepairBins
	switch m.Type {
	case "apt-diagnose":
		return []taskStep{
			{name: "dpkg --audit", argv: []string{b.dpkg, "--audit"}},
			{name: "apt-get check", argv: []string{b.aptGet, "check", "-q"}},
			{name: "apt-get -s -f install", argv: []string{b.aptGet, "-s", "-f", "install"}},
		}
	case "apt-repair":
		switch m.Target {
		case "configure":
			return []taskStep{{name: "dpkg --configure -a", argv: []string{b.dpkg, "--force-confdef", "--force-confold", "--configure", "-a"}}}
		case "fix-broken":
			return []taskStep{
				{name: "apt-get -s -f install", argv: []string{b.aptGet, "-s", "-f", "install"}},
				{name: "apt-get -f install", argv: append([]string{b.aptGet, "-f", "install", "-y", "-q"}, aptConfOpts...)},
			}
		case "refresh-index":
			return []taskStep{{name: "apt-get update", argv: []string{b.aptGet, "update", "-q"}}}
		}
	}
	return nil
}
