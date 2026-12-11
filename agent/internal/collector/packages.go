package collector

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strings"

	"github.com/nexus/agent/internal/aptcheck"
	"github.com/nexus/agent/internal/sysenv"
)

type PackageManager string

const (
	PMUnknown PackageManager = "unknown"
	PMApt     PackageManager = "apt"
	PMYum     PackageManager = "yum"
	PMDnf     PackageManager = "dnf"
)

type PendingUpdate struct {
	Name           string `json:"name"`
	CurrentVersion string `json:"current_version"`
	NewVersion     string `json:"new_version"`
	SecurityUpdate bool   `json:"security_update"`
	// Deferred = package listed as upgradable but that `apt-get upgrade`
	// will NOT install immediately (phased update / kept-back).
	// This explains the gap with "X updates can be applied immediately"
	// from the MOTD (apt-check).
	Deferred bool `json:"deferred"`
}

type UpdateResult struct {
	Success      bool   `json:"success"`
	PackageCount int    `json:"package_count"`
	Output       string `json:"output"`
	ErrorOutput  string `json:"error_output,omitempty"`
}

// DetectPackageManager detects the installed package manager
// Checks for the existence of the binaries at absolute paths
func DetectPackageManager() PackageManager {
	paths := []struct {
		path string
		pm   PackageManager
	}{
		{"/usr/bin/apt-get", PMApt},
		{"/usr/bin/dnf", PMDnf},
		{"/usr/bin/yum", PMYum},
	}

	for _, p := range paths {
		if _, err := os.Stat(p.path); err == nil {
			return p.pm
		}
	}

	return PMUnknown
}

// ListPendingUpdates lists the available updates on dnf/yum (apt: UPD-2c,
// the apt-check task or AptCheckInUnit, read by aptcheck.Build).
// Each package manager has its own HARDCODED command
func ListPendingUpdates(pm PackageManager) ([]PendingUpdate, error) {
	switch pm {
	case PMDnf:
		return listPendingDnf()
	case PMYum:
		return listPendingYum()
	default:
		return nil, fmt.Errorf("unsupported package manager: %s", pm)
	}
}

// ===================== APT =====================

// aptEnv forces the C locale (C.UTF-8, sysenv.Locale): without it apt responds in the system language
// (e.g. French header "En train de lister…" instead of "Listing..."), which
// broke the parsing — a fake package "En"/"train" appeared and the "current"
// column was empty (the code looks for the "from:" token).
func aptEnv() []string {
	return append(os.Environ(),
		"DEBIAN_FRONTEND=noninteractive",
		"LC_ALL="+sysenv.Locale,
		"LANG="+sysenv.Locale,
	)
}

// AptCheckInUnit — UPD-2c: the fallback of the `apt-check` task (an agent
// whose sudoers predates it): the same commands from the agent's unit, the
// same raw outputs, the same parsing (aptcheck.Build). A failed simulation,
// holds or policy is recorded in the result, never swallowed.
func AptCheckInUnit() (aptcheck.Raw, error) {
	var raw aptcheck.Raw
	// Via sudo — the agent runs as nexus-agent (non-root)
	updateCmd := exec.Command("/usr/bin/sudo", "/usr/bin/apt-get", "update")
	updateCmd.Env = aptEnv()
	if out, err := updateCmd.CombinedOutput(); err != nil {
		return raw, fmt.Errorf("apt-get update failed: %w: %s", err, string(out))
	}
	run := func(argv ...string) (string, error) {
		cmd := exec.Command(argv[0], argv[1:]...)
		cmd.Env = aptEnv()
		var stderr strings.Builder
		cmd.Stderr = &stderr
		out, err := cmd.Output()
		if err != nil {
			err = fmt.Errorf("%s: %w: %s", strings.Join(argv[:2], " "), err, strings.TrimSpace(stderr.String()))
		}
		return string(out), err
	}
	// the same commands as privhelper's apt-check (never `apt`: APT-STABLE)
	var err error
	if raw.Simulation, err = run("/usr/bin/apt-get", "-s", "upgrade"); err != nil {
		raw.SimulationError = err.Error()
	}
	if raw.Holds, err = run("/usr/bin/apt-mark", "showhold"); err != nil {
		raw.HoldsError = err.Error()
	}
	if raw.Installed, err = run("/usr/bin/dpkg-query", "-W", aptcheck.InstalledFormat); err != nil {
		return raw, fmt.Errorf("dpkg-query failed: %w", err)
	}
	max := 1000
	if raw.SimulationError != "" {
		max = 20000
	}
	if names := aptcheck.PolicyNames(raw, aptNameRe.MatchString, max); len(names) > 0 {
		if raw.Policy, err = run(append([]string{"/usr/bin/apt-cache", "policy"}, names...)...); err != nil {
			if raw.SimulationError != "" {
				return raw, fmt.Errorf("apt-cache policy failed after the simulation failed: %w", err)
			}
			raw.PolicyError = err.Error()
		}
	}
	return raw, nil
}

var aptNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9+.\-]*$`)

// ===================== DNF =====================

func listPendingDnf() ([]PendingUpdate, error) {
	// ABSOLUTE path, HARDCODED arguments
	cmd := exec.Command("/usr/bin/dnf", "check-update", "-q")
	output, _ := cmd.Output() // dnf check-update returns exit code 100 if updates exist

	updates := make([]PendingUpdate, 0)
	scanner := bufio.NewScanner(strings.NewReader(string(output)))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}

		parts := strings.Fields(line)
		if len(parts) >= 2 {
			updates = append(updates, PendingUpdate{
				Name:       parts[0],
				NewVersion: parts[1],
			})
		}
	}

	return updates, nil
}

// ===================== YUM =====================

func listPendingYum() ([]PendingUpdate, error) {
	// ABSOLUTE path, HARDCODED arguments
	cmd := exec.Command("/usr/bin/yum", "check-update", "-q")
	output, _ := cmd.Output()

	updates := make([]PendingUpdate, 0)
	scanner := bufio.NewScanner(strings.NewReader(string(output)))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}

		parts := strings.Fields(line)
		if len(parts) >= 2 {
			updates = append(updates, PendingUpdate{
				Name:       parts[0],
				NewVersion: parts[1],
			})
		}
	}

	return updates, nil
}
