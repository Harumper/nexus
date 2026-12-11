// Package aptcheck — UPD-2c: the update list, read from apt's own output (C
// locale), with WHY a package is not installed now. Pure functions, shared by
// privhelper (it runs apt as root in the transient `apt-check` task, and asks
// `apt-cache policy` for the phased packages) and the agent (it builds the
// answer from the raw outputs). Never interpreted anywhere else.
//
// A package listed as upgradable but that `apt-get upgrade` would not install
// now is "deferred", with its reason:
//   - held      — `apt-mark showhold` (apt lists it as kept back too)
//   - phased    — "The following upgrades have been deferred due to phasing:"
//     (Ubuntu's progressive rollout; its percentage from `apt-cache policy`)
//   - kept_back — "The following packages have been kept back:" (a dependency
//     change that `upgrade` does not do), or absent from the simulation's Inst
//     lines for another reason.
//
// A simulation that fails is never silent: the result says so
// (SimulationError) and no package is marked deferred except the held ones —
// the count is then "every listed package", flagged as such.
package aptcheck

import (
	"bufio"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// Deferral reasons.
const (
	ReasonHeld     = "held"
	ReasonPhased   = "phased"
	ReasonKeptBack = "kept_back"
)

// Raw — what the apt-check task captured (privhelper writes it as JSON in the
// task's .out file, root-owned; the agent reads it).
type Raw struct {
	Upgradable      string `json:"upgradable"`
	Simulation      string `json:"simulation"`
	SimulationError string `json:"simulation_error,omitempty"`
	Holds           string `json:"holds"`
	HoldsError      string `json:"holds_error,omitempty"`
	Policy          string `json:"policy,omitempty"`
	PolicyError     string `json:"policy_error,omitempty"`
}

// Package — one upgradable package (the JSON the backend has always read, plus
// the deferral reason).
type Package struct {
	Name           string `json:"name"`
	CurrentVersion string `json:"current_version"`
	NewVersion     string `json:"new_version"`
	SecurityUpdate bool   `json:"security_update"`
	Deferred       bool   `json:"deferred"`
	DeferredReason string `json:"deferred_reason,omitempty"`
	// phased only, when apt-cache policy gave it
	PhasedPercent *int `json:"phased_percent,omitempty"`
}

// Result — the list, the holds, and whether the simulation could tell.
type Result struct {
	Packages        []Package      `json:"packages"`
	Holds           []string       `json:"holds"`
	SimulationOK    bool           `json:"simulation_ok"`
	SimulationError string         `json:"simulation_error,omitempty"`
	HoldsError      string         `json:"holds_error,omitempty"`
	DeferredBy      map[string]int `json:"deferred_by"`
	Security        int            `json:"security_updates"`
	Deferred        int            `json:"deferred_updates"`
}

// ParseUpgradable reads `apt list --upgradable` (C locale):
// "name/suite[,suite] version arch [upgradable from: old]".
func ParseUpgradable(out string) []Package {
	pkgs := make([]Package, 0)
	sc := bufio.NewScanner(strings.NewReader(out))
	for sc.Scan() {
		parts := strings.Fields(sc.Text())
		// a real line starts with "name/suite"; "Listing..." and notes do not
		if len(parts) < 2 || !strings.Contains(parts[0], "/") {
			continue
		}
		ns := strings.SplitN(parts[0], "/", 2)
		p := Package{Name: ns[0], NewVersion: parts[1], SecurityUpdate: strings.Contains(ns[1], "security")}
		for i, f := range parts {
			if f == "from:" && i+1 < len(parts) {
				p.CurrentVersion = strings.TrimSuffix(parts[i+1], "]")
				break
			}
		}
		pkgs = append(pkgs, p)
	}
	return pkgs
}

// Simulation — what `apt-get -s upgrade` would do.
type Simulation struct {
	Install  map[string]bool
	Phased   []string
	KeptBack []string
}

// ParseSimulation reads `apt-get -s upgrade` (C locale): the "Inst" lines and
// the package lists under the "deferred due to phasing" / "kept back" headers
// (indented continuation lines).
func ParseSimulation(out string) Simulation {
	s := Simulation{Install: map[string]bool{}}
	var section *[]string
	sc := bufio.NewScanner(strings.NewReader(out))
	for sc.Scan() {
		line := sc.Text()
		if strings.HasPrefix(line, "  ") && section != nil {
			*section = append(*section, strings.Fields(line)...)
			continue
		}
		section = nil
		switch {
		// apt-get (2.x and 3.x, not a terminal) — and apt 3's own wording,
		// in case a future apt-get adopts it
		case strings.HasPrefix(line, "The following upgrades have been deferred due to phasing:"),
			strings.HasPrefix(line, "Not upgrading yet due to phasing:"):
			section = &s.Phased
		case strings.HasPrefix(line, "The following packages have been kept back:"),
			strings.HasPrefix(line, "Not upgrading:"):
			section = &s.KeptBack
		case strings.HasPrefix(line, "Inst "):
			if f := strings.Fields(line); len(f) >= 2 {
				s.Install[f[1]] = true
			}
		}
	}
	return s
}

// ParseHolds reads `apt-mark showhold`: one package per line.
func ParseHolds(out string) []string {
	holds := make([]string, 0)
	for _, l := range strings.Split(out, "\n") {
		if l = strings.TrimSpace(l); l != "" && !strings.Contains(l, " ") {
			holds = append(holds, l)
		}
	}
	sort.Strings(holds)
	return holds
}

var (
	policyHeader = regexp.MustCompile(`^(\S+):$`)
	policyCand   = regexp.MustCompile(`^\s+Candidate:\s+(\S+)`)
	policyVer    = regexp.MustCompile(`^\s+(?:\*\*\*\s+)?(\S+)\s+-?\d+(?:\s+\(phased (\d+)%\))?\s*$`)
)

// ParsePhasedPercent reads `apt-cache policy <names>` (C locale): for each
// package, the phased percentage of its CANDIDATE version ("(phased 30%)").
func ParsePhasedPercent(out string) map[string]int {
	res := map[string]int{}
	var name, cand string
	sc := bufio.NewScanner(strings.NewReader(out))
	for sc.Scan() {
		line := sc.Text()
		if m := policyHeader.FindStringSubmatch(line); m != nil {
			name, cand = m[1], ""
			continue
		}
		if m := policyCand.FindStringSubmatch(line); m != nil {
			cand = m[1]
			continue
		}
		if m := policyVer.FindStringSubmatch(line); m != nil && name != "" && m[1] == cand && m[2] != "" {
			if n, err := strconv.Atoi(m[2]); err == nil {
				res[name] = n
			}
		}
	}
	return res
}

// Build — the answer: every listed package, deferred or not and why.
func Build(r Raw) Result {
	pkgs := ParseUpgradable(r.Upgradable)
	holds := ParseHolds(r.Holds)
	held := map[string]bool{}
	for _, h := range holds {
		held[h] = true
	}
	res := Result{Holds: holds, SimulationOK: r.SimulationError == "", SimulationError: r.SimulationError, HoldsError: r.HoldsError,
		DeferredBy: map[string]int{ReasonHeld: 0, ReasonPhased: 0, ReasonKeptBack: 0}}
	sim := ParseSimulation(r.Simulation)
	phased := map[string]bool{}
	for _, n := range sim.Phased {
		phased[n] = true
	}
	pct := ParsePhasedPercent(r.Policy)
	for i := range pkgs {
		p := &pkgs[i]
		switch {
		case held[p.Name]:
			p.Deferred, p.DeferredReason = true, ReasonHeld
		case !res.SimulationOK:
			// unknown: not marked (the result says the simulation failed)
		case sim.Install[p.Name]:
		case phased[p.Name]:
			p.Deferred, p.DeferredReason = true, ReasonPhased
			if v, ok := pct[p.Name]; ok {
				v := v
				p.PhasedPercent = &v
			}
		default:
			p.Deferred, p.DeferredReason = true, ReasonKeptBack
		}
		if p.Deferred {
			res.Deferred++
			res.DeferredBy[p.DeferredReason]++
		} else if p.SecurityUpdate {
			res.Security++
		}
	}
	res.Packages = pkgs
	return res
}

// PhasedNames — the packages to ask `apt-cache policy` about (privhelper):
// those the simulation defers for phasing, valid apt names only, capped.
func PhasedNames(simulation string, valid func(string) bool, max int) []string {
	out := []string{}
	for _, n := range ParseSimulation(simulation).Phased {
		if len(out) >= max {
			break
		}
		if valid(n) {
			out = append(out, n)
		}
	}
	return out
}
