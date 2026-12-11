// Package needrestart — UPD-2e: what `needrestart -b` (batch mode) says still
// runs old code after an update, and what Nexus may do about it. Pure
// functions + the state file, shared by privhelper (it runs needrestart as
// root and writes the state) and the agent (it reads the state for the
// heartbeat and the task answers).
//
// A listed service is either RESTARTABLE by Nexus (svc-restart task) or
// DEFERRED to the next machine reboot, with the reason — never restarted by
// Nexus, even if asked:
//   - protected  : nexus-agent itself, ssh/sshd (lock-out)
//   - system     : dbus, systemd-*, logins (getty, user@…): restarting them
//     breaks the running system
//   - network    : network managers, VPNs (the connection Nexus uses)
//   - containers : docker, containerd, libvirt… (stops every container / VM)
//   - desktop    : display managers (closes the sessions)
//
// (needrestart's own default `override_rc` list, plus Nexus' rules.)
package needrestart

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
)

// StatePath — written by privhelper (root, in its root-owned state dir, group
// readable by the agent), read by the agent.
const StatePath = "/var/lib/nexus-tasks/needrestart.json"

// MaxUnits — at most this many units per restart task.
const MaxUnits = 50

// Deferral reasons.
const (
	ReasonProtected  = "protected"
	ReasonSystem     = "system"
	ReasonNetwork    = "network"
	ReasonContainers = "containers"
	ReasonDesktop    = "desktop"
)

// Deferred — a service only a reboot will refresh, and why.
type Deferred struct {
	Unit   string `json:"unit"`
	Reason string `json:"reason"`
}

// State — the last needrestart scan of THIS boot.
type State struct {
	BootID    string     `json:"boot_id"`
	RequestID string     `json:"request_id"` // the task that scanned
	At        string     `json:"at"`         // RFC 3339, UTC
	Available bool       `json:"available"`  // needrestart installed
	Services  []string   `json:"services"`   // restartable by Nexus
	Deferred  []Deferred `json:"deferred"`   // until the next reboot
	// a newer kernel is installed than the one running (KSTA 2 or 3)
	Kernel         bool   `json:"kernel"`
	KernelRunning  string `json:"kernel_running,omitempty"`
	KernelExpected string `json:"kernel_expected,omitempty"`
}

// RebootNeeded — what only a reboot fixes (kernel, deferred services).
func (s *State) RebootNeeded() bool { return s.Kernel || len(s.Deferred) > 0 }

// UnitRe — a systemd service unit as needrestart names it (privhelper's
// svcUnitRe, `.service` required).
var UnitRe = regexp.MustCompile(`^[a-zA-Z0-9@_.][a-zA-Z0-9@_.\-]{0,127}\.service$`)

type rule struct {
	re     *regexp.Regexp
	reason string
}

var rules = []rule{
	{regexp.MustCompile(`^(nexus-agent|ssh|sshd)$`), ReasonProtected},
	{regexp.MustCompile(`^(dbus|dbus-broker|systemd-.*|user@.*|user-runtime-dir@.*|getty@.*|serial-getty@.*|console-getty|container-getty@.*|emergency|rescue|rc-local|nexus-task-.*|polkit|udisks2)$`), ReasonSystem},
	{regexp.MustCompile(`^(network.*|NetworkManager.*|ModemManager|wpa_supplicant.*|openvpn.*|bird.*|quagga|frr|tinc.*|(open|free|libre|strong)swan.*|ipsec|wg-quick@.*|ifup@.*|bluetooth)$`), ReasonNetwork},
	{regexp.MustCompile(`^(docker|containerd|lxcfs|lxd.*|snap\.lxd\..*|libvirt.*|virtlogd|virtlockd|xendomains|kubelet|k3s.*|incus.*)$`), ReasonContainers},
	{regexp.MustCompile(`^(gdm.*|lightdm|sddm|xdm|kdm|nodm|wdm|slim|lxdm)$`), ReasonDesktop},
}

// DeferReason — "" when Nexus may restart the unit, else the reason. Anything
// that is not a plain `.service` unit is "system".
func DeferReason(unit string) string {
	if !UnitRe.MatchString(unit) {
		return ReasonSystem
	}
	base := strings.TrimSuffix(unit, ".service")
	for _, r := range rules {
		if r.re.MatchString(base) {
			return r.reason
		}
	}
	return ""
}

// Scan — `needrestart -b` (C locale): services, kernel status.
type Scan struct {
	Services       []string
	Kernel         bool
	KernelRunning  string
	KernelExpected string
}

// Parse reads `needrestart -b -r l`: NEEDRESTART-SVC lines, KSTA (1 = current,
// 2 = ABI-compatible upgrade, 3 = version upgrade, 0 = unknown), KCUR / KEXP.
func Parse(out []byte) Scan {
	s := Scan{Services: []string{}}
	seen := map[string]bool{}
	sc := bufio.NewScanner(bytes.NewReader(out))
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		v = strings.TrimSpace(v)
		switch k {
		case "NEEDRESTART-SVC":
			if v != "" && !seen[v] {
				seen[v] = true
				s.Services = append(s.Services, v)
			}
		case "NEEDRESTART-KSTA":
			if n, err := strconv.Atoi(v); err == nil && n >= 2 {
				s.Kernel = true
			}
		case "NEEDRESTART-KCUR":
			s.KernelRunning = v
		case "NEEDRESTART-KEXP":
			s.KernelExpected = v
		}
	}
	sort.Strings(s.Services)
	return s
}

// Classify splits the listed services: restartable by Nexus / deferred.
func Classify(svcs []string) (restartable []string, deferred []Deferred) {
	restartable, deferred = []string{}, []Deferred{}
	for _, u := range svcs {
		if r := DeferReason(u); r != "" {
			deferred = append(deferred, Deferred{Unit: u, Reason: r})
		} else {
			restartable = append(restartable, u)
		}
	}
	return restartable, deferred
}

// BootIDFile — this boot's id (a variable for the tests).
var BootIDFile = "/proc/sys/kernel/random/boot_id"

// BootID — "" when unreadable.
func BootID() string {
	b, err := os.ReadFile(BootIDFile)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// Read — the state of THIS boot (another boot's state = nil: the reboot
// refreshed everything). Capped, a regular file only, never through a link.
func Read(path string) (*State, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() {
		return nil, fmt.Errorf("needrestart state: not a regular file")
	}
	b, err := io.ReadAll(io.LimitReader(f, 1<<20))
	if err != nil {
		return nil, err
	}
	var s State
	if err := json.Unmarshal(b, &s); err != nil {
		return nil, err
	}
	if id := BootID(); id == "" || s.BootID != id {
		return nil, nil
	}
	return &s, nil
}
