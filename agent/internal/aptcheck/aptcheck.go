// Package aptcheck — UPD-2c: the update list, read from apt's own output (C
// locale), with WHY a package is not installed now. Pure functions, shared by
// privhelper (it runs the commands as root in the transient `apt-check` task)
// and the agent (it builds the answer from the raw outputs, and runs the same
// commands itself in the in-unit fallback). Never interpreted anywhere else.
//
// Sources — only the script-stable interfaces (apt-get, apt-cache, apt-mark,
// dpkg-query), never `apt`, whose CLI apt itself says is not stable for
// scripts (APT-STABLE):
//   - `apt-get -s upgrade`: the "Inst name [installed] (new origins [arch])"
//     lines = what installs now, with the new version and its origins, and the
//     names it defers (phasing / kept back);
//   - `dpkg-query -W` (no argument): every installed version;
//   - `apt-cache policy <names>`: candidate version, its origins and its
//     phasing for the packages that do NOT install now (deferred + held) —
//     and, when the simulation fails, for every installed package, so the
//     list is never lost;
//   - `apt-mark showhold`.
//
// A package with an upgrade that `apt-get upgrade` would not install now is
// "deferred", with its reason:
//   - held      — `apt-mark showhold` (apt lists it as kept back too)
//   - phased    — "The following upgrades have been deferred due to phasing:"
//     (Ubuntu's progressive rollout; its percentage from `apt-cache policy`)
//   - kept_back — "The following packages have been kept back:" (a dependency
//     change that `upgrade` does not do).
//
// A simulation that fails is never silent: the result says so
// (SimulationError), the list comes from `apt-cache policy` of every installed
// package, and no package is marked deferred except the held ones.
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
	Simulation      string `json:"simulation"`
	SimulationError string `json:"simulation_error,omitempty"`
	Holds           string `json:"holds"`
	HoldsError      string `json:"holds_error,omitempty"`
	// dpkg-query -W -f '${Package}\t${Version}\t${db:Status-Status}\n'
	Installed      string `json:"installed"`
	InstalledError string `json:"installed_error,omitempty"`
	Policy         string `json:"policy,omitempty"`
	PolicyError    string `json:"policy_error,omitempty"`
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

// Simulation — what `apt-get -s upgrade` would do.
type Simulation struct {
	Install  map[string]bool
	Upgrades map[string]Upgrade // Inst lines of an installed package
	Phased   []string
	KeptBack []string
}

// Upgrade — one "Inst" line: "Inst name [installed] (new origin, origin [arch])".
type Upgrade struct {
	Installed string
	New       string
	Security  bool
}

var instLine = regexp.MustCompile(`^Inst (\S+) (?:\[([^\]]*)\] )?\((\S+) (.*?) ?\[[^\]]*\]\)`)

// securityOrigin — an origin "Label:version/suite" or an apt-cache policy
// archive "suite/component" from a security suite (noble-security,
// bookworm-security, oldstable-security…).
func securityOrigin(suite string) bool { return strings.Contains(suite, "security") }

// ParseSimulation reads `apt-get -s upgrade` (C locale): the "Inst" lines and
// the package lists under the "deferred due to phasing" / "kept back" headers
// (indented continuation lines).
func ParseSimulation(out string) Simulation {
	s := Simulation{Install: map[string]bool{}, Upgrades: map[string]Upgrade{}}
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
			if m := instLine.FindStringSubmatch(line); m != nil && m[2] != "" {
				u := Upgrade{Installed: m[2], New: m[3]}
				for _, o := range strings.Split(m[4], ", ") {
					if k := strings.LastIndex(o, "/"); k >= 0 && securityOrigin(o[k+1:]) {
						u.Security = true
					}
				}
				name := strings.SplitN(m[1], ":", 2)[0]
				if _, seen := s.Upgrades[name]; !seen {
					s.Upgrades[name] = u
				}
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

// InstalledFormat — the dpkg-query argument ParseInstalled reads (the escapes
// are dpkg-query's own): "name<TAB>version<TAB>status".
const InstalledFormat = `-f=${Package}\t${Version}\t${db:Status-Status}\n`

// ParseInstalled reads dpkg-query's lines "name\tversion\tstatus": the
// installed version of each package (not-installed / config-files skipped;
// the first architecture wins).
func ParseInstalled(out string) map[string]string {
	res := map[string]string{}
	for _, l := range strings.Split(out, "\n") {
		f := strings.Split(l, "\t")
		if len(f) != 3 || f[0] == "" || f[1] == "" || f[2] == "not-installed" || f[2] == "config-files" {
			continue
		}
		if _, ok := res[f[0]]; !ok {
			res[f[0]] = f[1]
		}
	}
	return res
}

// Policy — one package in `apt-cache policy`.
type Policy struct {
	Installed string // "(none)" when not installed
	Candidate string // "(none)" when apt has none
	Security  bool   // the candidate comes from a security suite
	Phased    *int   // the candidate's phasing percentage
}

// Upgradable — a candidate newer than what is installed (apt-cache shows the
// installed version as candidate when nothing better is allowed).
func (p Policy) Upgradable() bool {
	return p.Installed != "" && p.Installed != "(none)" && p.Candidate != "" && p.Candidate != "(none)" && p.Candidate != p.Installed
}

var (
	policyHeader    = regexp.MustCompile(`^(\S+):$`)
	policyInstalled = regexp.MustCompile(`^\s+Installed:\s+(\S+)`)
	policyCand      = regexp.MustCompile(`^\s+Candidate:\s+(\S+)`)
	policyVer       = regexp.MustCompile(`^\s+(?:\*\*\*\s+)?(\S+)\s+-?\d+(?:\s+\(phased (\d+)%\))?\s*$`)
	policyOrigin    = regexp.MustCompile(`^\s+-?\d+\s+\S+\s+(\S+)\s+\S+\s+Packages$`)
)

// ParsePolicy reads `apt-cache policy <names>` (C locale): installed and
// candidate versions, and for the CANDIDATE only its phasing ("(phased 30%)")
// and whether one of its origins is a security suite.
func ParsePolicy(out string) map[string]Policy {
	res := map[string]Policy{}
	var name string
	var cur Policy
	inCand := false
	flush := func() {
		if name != "" {
			res[strings.SplitN(name, ":", 2)[0]] = cur
		}
	}
	sc := bufio.NewScanner(strings.NewReader(out))
	for sc.Scan() {
		line := sc.Text()
		if m := policyHeader.FindStringSubmatch(line); m != nil {
			flush()
			name, cur, inCand = m[1], Policy{}, false
			continue
		}
		if name == "" {
			continue
		}
		if m := policyInstalled.FindStringSubmatch(line); m != nil {
			cur.Installed = m[1]
		} else if m := policyCand.FindStringSubmatch(line); m != nil {
			cur.Candidate = m[1]
		} else if m := policyOrigin.FindStringSubmatch(line); m != nil {
			if inCand && securityOrigin(m[1]) {
				cur.Security = true
			}
		} else if m := policyVer.FindStringSubmatch(line); m != nil {
			inCand = m[1] == cur.Candidate
			if inCand && m[2] != "" {
				if n, err := strconv.Atoi(m[2]); err == nil {
					cur.Phased = &n
				}
			}
		}
	}
	flush()
	return res
}

// Build — the answer: every package with an upgrade, deferred or not and why.
func Build(r Raw) Result {
	holds := ParseHolds(r.Holds)
	held := map[string]bool{}
	for _, h := range holds {
		held[h] = true
	}
	res := Result{Holds: holds, SimulationOK: r.SimulationError == "", SimulationError: r.SimulationError, HoldsError: r.HoldsError,
		DeferredBy: map[string]int{ReasonHeld: 0, ReasonPhased: 0, ReasonKeptBack: 0}}
	sim := ParseSimulation(r.Simulation)
	installed := ParseInstalled(r.Installed)
	pol := ParsePolicy(r.Policy)
	reason := map[string]string{}
	byName := map[string]*Package{}
	fromPolicy := func(name string) *Package {
		p := &Package{Name: name}
		if e, ok := pol[name]; ok {
			p.NewVersion, p.SecurityUpdate, p.CurrentVersion = e.Candidate, e.Security, e.Installed
		}
		return p
	}
	if res.SimulationOK {
		for name, u := range sim.Upgrades {
			byName[name] = &Package{Name: name, CurrentVersion: u.Installed, NewVersion: u.New, SecurityUpdate: u.Security}
		}
		for _, n := range sim.Phased {
			reason[n] = ReasonPhased
		}
		for _, n := range sim.KeptBack {
			if reason[n] == "" {
				reason[n] = ReasonKeptBack
			}
		}
		for n := range reason {
			// a deferred upgrade is of an installed package (dpkg-query):
			// anything else in apt's text is not a package
			if _, ok := installed[n]; !ok && len(installed) > 0 {
				delete(reason, n)
				continue
			}
			if byName[n] == nil {
				byName[n] = fromPolicy(n)
			}
		}
		// a held package apt did not name (apt 3 may not list holds)
		for _, h := range holds {
			if byName[h] == nil && pol[h].Upgradable() {
				byName[h] = fromPolicy(h)
			}
		}
	} else {
		// no simulation: every installed package apt-cache can upgrade
		for n, e := range pol {
			if e.Upgradable() {
				byName[n] = fromPolicy(n)
			}
		}
	}
	names := make([]string, 0, len(byName))
	for n := range byName {
		names = append(names, n)
	}
	// apt list's order (it sorted "name/suite": "login.defs" before "login")
	sort.Slice(names, func(i, j int) bool { return names[i]+"/" < names[j]+"/" })
	pkgs := make([]Package, 0, len(names))
	for _, n := range names {
		p := *byName[n]
		if v, ok := installed[n]; ok {
			p.CurrentVersion = v
		}
		switch {
		case held[n]:
			p.Deferred, p.DeferredReason = true, ReasonHeld
		case !res.SimulationOK:
			// unknown: not marked (the result says the simulation failed)
		case reason[n] != "":
			p.Deferred, p.DeferredReason = true, reason[n]
			if reason[n] == ReasonPhased {
				if e, ok := pol[n]; ok && e.Phased != nil {
					v := *e.Phased
					p.PhasedPercent = &v
				}
			}
		}
		if p.Deferred {
			res.Deferred++
			res.DeferredBy[p.DeferredReason]++
		} else if p.SecurityUpdate {
			res.Security++
		}
		pkgs = append(pkgs, p)
	}
	res.Packages = pkgs
	return res
}

// PolicyNames — the packages to ask `apt-cache policy` about (privhelper and
// the in-unit fallback): those the simulation does not install (deferred) and
// the held ones; when the simulation failed, every installed package. Valid
// apt names only, sorted, capped.
func PolicyNames(r Raw, valid func(string) bool, max int) []string {
	set := map[string]bool{}
	if r.SimulationError == "" {
		sim := ParseSimulation(r.Simulation)
		for _, n := range append(append([]string{}, sim.Phased...), sim.KeptBack...) {
			set[n] = true
		}
		for _, h := range ParseHolds(r.Holds) {
			set[h] = true
		}
	} else {
		for n := range ParseInstalled(r.Installed) {
			set[n] = true
		}
	}
	out := make([]string, 0, len(set))
	for n := range set {
		if valid(n) {
			out = append(out, n)
		}
	}
	sort.Strings(out)
	if len(out) > max {
		out = out[:max]
	}
	return out
}
