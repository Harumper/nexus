// Package pkgsearch — PKG-SEARCH: searching and planning packages ON the
// machine, from apt's own script-stable tools (apt-cache, dpkg-query,
// apt-get -s; never `apt`, APT-STABLE), in the C locale. Pure functions: the
// agent runs the commands (in its own unit, as nexus-agent, no sudo: these are
// reads) and builds the answer here.
//
//   - search: `apt-cache search --names-only <regex>` (matches the name AND the
//     Provides of a package), ranked exact name > name prefix > name contains >
//     Provides only, capped at MaxResults (+ the total); then, for the kept
//     names only, `dpkg-query -W` (state, installed version) and
//     `apt-cache policy` (installed version; the candidate of an ABSENT
//     package only — an installed one's is subject to phasing).
//   - plan: `apt-get -s install|remove <name>` = the very step privhelper's
//     task runs, simulated (SAFE-APT decides refusals — privhelper.PlanVerdict);
//     sizes from `apt-cache show name=version` of what it installs.
//
// Phasing: apt applies it only to UPGRADES of installed packages
// (apt-pkg/depcache.cc PhasingApplied: CurrentVer == 0 → false), and only as
// root — never from the agent's unit. So the search shows an absent package's
// candidate (what an install takes) but never an installed package's; and the
// plan is computed as root in a transient unit (privhelper pkg-plan), where an
// install that also upgrades an installed, phased dependency is planned as the
// task will run it.
package pkgsearch

import (
	"bufio"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// MaxResults — the search answers at most this many packages (+ the total).
const MaxResults = 50

// MaxQueryLen — a query is a package name or part of one.
const MaxQueryLen = 64

// queryRe — the characters of a Debian package name (lower case), first a
// letter or digit (never an option for apt-cache).
var queryRe = regexp.MustCompile(`^[a-z0-9][a-z0-9+.\-]*$`)

// NormalizeQuery — trimmed, lower-cased, validated; "" + error when refused.
func NormalizeQuery(q string) (string, error) {
	q = strings.ToLower(strings.TrimSpace(q))
	if q == "" {
		return "", fmt.Errorf("empty query")
	}
	if len(q) > MaxQueryLen {
		return "", fmt.Errorf("query longer than %d characters", MaxQueryLen)
	}
	if !queryRe.MatchString(q) {
		return "", fmt.Errorf("a query may only contain a-z, 0-9, '+', '.', '-' and start with a letter or digit")
	}
	return q, nil
}

// EscapeRegex — apt-cache search takes a POSIX regex: of a package name's
// characters only '.' and '+' are special ("g++" would match everything).
func EscapeRegex(q string) string {
	r := strings.NewReplacer(".", `\.`, "+", `\+`)
	return r.Replace(q)
}

// Match kinds, best first.
const (
	MatchExact    = "exact"
	MatchPrefix   = "prefix"
	MatchContains = "contains"
	MatchProvides = "provides"
)

var matchRank = map[string]int{MatchExact: 0, MatchPrefix: 1, MatchContains: 2, MatchProvides: 3}

// Hit — one line of apt-cache search.
type Hit struct {
	Name    string
	Summary string
	Match   string
}

// ParseSearch reads `apt-cache search` lines "name - summary".
func ParseSearch(out string) []Hit {
	hits := []Hit{}
	seen := map[string]bool{}
	sc := bufio.NewScanner(strings.NewReader(out))
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		line := sc.Text()
		name, summary, ok := strings.Cut(line, " - ")
		name = strings.TrimSpace(name)
		if !ok || name == "" || strings.Contains(name, " ") || seen[name] {
			continue
		}
		seen[name] = true
		hits = append(hits, Hit{Name: name, Summary: strings.TrimSpace(summary)})
	}
	return hits
}

// Rank — every hit with its match kind, best first: exact, prefix, contains
// (shorter name first, then alphabetical), then the Provides-only matches
// (alphabetical).
func Rank(q string, hits []Hit) []Hit {
	out := make([]Hit, len(hits))
	for i, h := range hits {
		n := strings.ToLower(h.Name)
		switch {
		case n == q:
			h.Match = MatchExact
		case strings.HasPrefix(n, q):
			h.Match = MatchPrefix
		case strings.Contains(n, q):
			h.Match = MatchContains
		default:
			h.Match = MatchProvides
		}
		out[i] = h
	}
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if matchRank[a.Match] != matchRank[b.Match] {
			return matchRank[a.Match] < matchRank[b.Match]
		}
		if a.Match != MatchProvides && len(a.Name) != len(b.Name) {
			return len(a.Name) < len(b.Name)
		}
		return a.Name < b.Name
	})
	return out
}

// StatusFormat — the dpkg-query -W argument ParseStatus reads.
const StatusFormat = `-f=${Package}\t${db:Status-Abbrev}\t${Version}\n`

// Package states (dpkg).
const (
	StateNotInstalled = "not-installed"
	StateInstalled    = "installed"
	StateConfigFiles  = "config-files" // removed, configuration kept ("rc")
	StateIncomplete   = "incomplete"   // half-installed / unpacked / failed… → apt diagnosis
)

// Status — one package as dpkg knows it.
type Status struct {
	State   string
	Held    bool   // desired = hold
	Abbrev  string // dpkg's three letters, e.g. "ii ", "rc ", "hi ", "iF "
	Version string // installed version ("" when not installed)
}

// ParseStatus reads dpkg-query lines "name\tabbrev\tversion" (several
// architectures of one name: the most installed one wins).
func ParseStatus(out string) map[string]Status {
	res := map[string]Status{}
	for _, l := range strings.Split(out, "\n") {
		f := strings.Split(l, "\t")
		if len(f) != 3 || f[0] == "" || len(f[1]) < 2 {
			continue
		}
		s := statusOf(f[1], f[2])
		name := strings.SplitN(f[0], ":", 2)[0]
		if prev, ok := res[name]; ok && stateRank(prev.State) >= stateRank(s.State) {
			continue
		}
		res[name] = s
	}
	return res
}

func stateRank(s string) int {
	switch s {
	case StateIncomplete:
		return 3
	case StateInstalled:
		return 2
	case StateConfigFiles:
		return 1
	}
	return 0
}

// statusOf — dpkg's abbreviation: desired (u i h r p), status (n c H U F W t
// i), error flag (' ' or R = reinstallation required).
func statusOf(abbrev, version string) Status {
	s := Status{Abbrev: abbrev, Held: abbrev[0] == 'h'}
	errFlag := byte(' ')
	if len(abbrev) >= 3 {
		errFlag = abbrev[2]
	}
	switch {
	case errFlag == 'R' || strings.IndexByte("HUFWt", abbrev[1]) >= 0:
		s.State = StateIncomplete
	case abbrev[1] == 'i':
		s.State = StateInstalled
	case abbrev[1] == 'c':
		s.State = StateConfigFiles
	default:
		s.State = StateNotInstalled
	}
	if s.State == StateInstalled || s.State == StateIncomplete {
		s.Version = version
	}
	return s
}

// Policy — installed / candidate of one package (apt-cache policy).
type Policy struct {
	Installed string
	Candidate string
}

var (
	policyHeader    = regexp.MustCompile(`^(\S+):$`)
	policyInstalled = regexp.MustCompile(`^\s+Installed:\s+(\S+)`)
	policyCand      = regexp.MustCompile(`^\s+Candidate:\s+(\S+)`)
)

// ParsePolicy reads `apt-cache policy <names>` ("(none)" = none).
func ParsePolicy(out string) map[string]Policy {
	res := map[string]Policy{}
	name := ""
	for _, l := range strings.Split(out, "\n") {
		if m := policyHeader.FindStringSubmatch(l); m != nil {
			name = strings.SplitN(m[1], ":", 2)[0]
			if _, ok := res[name]; !ok {
				res[name] = Policy{}
			}
			continue
		}
		if name == "" {
			continue
		}
		p := res[name]
		if m := policyInstalled.FindStringSubmatch(l); m != nil && p.Installed == "" {
			p.Installed = none(m[1])
		} else if m := policyCand.FindStringSubmatch(l); m != nil && p.Candidate == "" {
			p.Candidate = none(m[1])
		}
		res[name] = p
	}
	return res
}

func none(v string) string {
	if v == "(none)" {
		return ""
	}
	return v
}

// Result — one package of the answer (JSON read by the backend / UI).
type Result struct {
	Name             string `json:"name"`
	Summary          string `json:"summary"`
	Match            string `json:"match"`
	State            string `json:"state"`
	Held             bool   `json:"held"`
	Status           string `json:"dpkg_status,omitempty"`
	InstalledVersion string `json:"installed_version,omitempty"`
	CandidateVersion string `json:"candidate_version,omitempty"`
}

// Search — the whole answer.
type Search struct {
	Query   string   `json:"query"`
	Total   int      `json:"total"`
	Results []Result `json:"results"`
	// RFC 3339, "" = apt's index was never downloaded on this machine
	IndexUpdatedAt string `json:"index_updated_at"`
}

// Kept — the names the answer keeps (ranked, capped): the ones dpkg-query and
// apt-cache policy are then asked about.
func Kept(q string, searchOut string) []Hit {
	ranked := Rank(q, ParseSearch(searchOut))
	if len(ranked) > MaxResults {
		ranked = ranked[:MaxResults]
	}
	return ranked
}

// Build — the answer from the three outputs.
func Build(q, searchOut, statusOut, policyOut, indexUpdatedAt string) Search {
	all := ParseSearch(searchOut)
	kept := Kept(q, searchOut)
	st := ParseStatus(statusOut)
	pol := ParsePolicy(policyOut)
	s := Search{Query: q, Total: len(all), Results: make([]Result, 0, len(kept)), IndexUpdatedAt: indexUpdatedAt}
	for _, h := range kept {
		r := Result{Name: h.Name, Summary: h.Summary, Match: h.Match, State: StateNotInstalled}
		if d, ok := st[h.Name]; ok {
			r.State, r.Held, r.Status, r.InstalledVersion = d.State, d.Held, d.Abbrev, d.Version
		}
		if p, ok := pol[h.Name]; ok {
			// the candidate of an INSTALLED package is subject to phasing,
			// which apt ignores from the agent's unit: never shown — only the
			// installed version (the update list, a task, is the authority).
			// An absent package (not installed, rc) takes its candidate.
			if r.State == StateNotInstalled || r.State == StateConfigFiles {
				r.CandidateVersion = p.Candidate
			}
			if r.InstalledVersion == "" && (r.State == StateInstalled || r.State == StateIncomplete) {
				r.InstalledVersion = p.Installed
			}
		}
		s.Results = append(s.Results, r)
	}
	return s
}

// ---- plan ----------------------------------------------------------------

// PlanPackage — one package the plan installs, upgrades or removes.
type PlanPackage struct {
	Name     string   `json:"name"`
	Version  string   `json:"version"`
	From     string   `json:"from,omitempty"` // upgraded from this installed version
	Origins  []string `json:"origins,omitempty"`
	Arch     string   `json:"arch,omitempty"`
	Size     int64    `json:"download_bytes,omitempty"`
	ISizeKiB int64    `json:"installed_kib,omitempty"`
	Critical bool     `json:"critical,omitempty"`
}

// Sim — `apt-get -s` read.
type Sim struct {
	Install          []PlanPackage
	Remove           []PlanPackage
	EssentialWarning bool
	AlreadyDone      bool   // "is already the newest version" / "is not installed, so not removed"
	Error            string // the first "E:" line
}

var (
	simInst = regexp.MustCompile(`^Inst (\S+) (?:\[([^\]]*)\] )?\((\S+) (.*?) ?\[([^\]]*)\]\)`)
	simRemv = regexp.MustCompile(`^Remv (\S+)(?: \[([^\]]*)\])?`)
)

// ParseSim reads `apt-get -s install|remove` (C locale).
func ParseSim(out string) Sim {
	s := Sim{Install: []PlanPackage{}, Remove: []PlanPackage{}}
	for _, l := range strings.Split(out, "\n") {
		switch {
		case strings.HasPrefix(l, "WARNING: The following essential packages will be removed"):
			s.EssentialWarning = true
		case strings.HasPrefix(l, "E: ") && s.Error == "":
			s.Error = strings.TrimPrefix(l, "E: ")
		case strings.Contains(l, " is already the newest version ("), strings.Contains(l, " is not installed, so not removed"):
			s.AlreadyDone = true
		}
		if m := simInst.FindStringSubmatch(l); m != nil {
			p := PlanPackage{Name: strings.SplitN(m[1], ":", 2)[0], From: m[2], Version: m[3], Arch: m[5]}
			if m[4] != "" {
				p.Origins = strings.Split(m[4], ", ")
			}
			s.Install = append(s.Install, p)
		} else if m := simRemv.FindStringSubmatch(l); m != nil {
			s.Remove = append(s.Remove, PlanPackage{Name: strings.SplitN(m[1], ":", 2)[0], Version: m[2]})
		}
	}
	return s
}

// Sizes — `apt-cache show name=version` (download Size in bytes,
// Installed-Size in KiB) of what the plan installs; `dpkg-query -W -f` for what is
// removed (Installed-Size).
type Sizes struct{ Size, ISizeKiB int64 }

// ParseShow reads apt-cache show records (Package / Size / Installed-Size).
func ParseShow(out string) map[string]Sizes {
	res := map[string]Sizes{}
	name := ""
	var cur Sizes
	flush := func() {
		if name != "" {
			if _, ok := res[name]; !ok {
				res[name] = cur
			}
		}
		name, cur = "", Sizes{}
	}
	for _, l := range strings.Split(out, "\n") {
		k, v, ok := strings.Cut(l, ": ")
		switch {
		case l == "":
			flush()
		case ok && k == "Package":
			flush()
			name = strings.TrimSpace(v)
		case ok && k == "Size":
			cur.Size, _ = strconv.ParseInt(strings.TrimSpace(v), 10, 64)
		case ok && k == "Installed-Size":
			cur.ISizeKiB, _ = strconv.ParseInt(strings.TrimSpace(v), 10, 64)
		}
	}
	flush()
	return res
}

// RemovedSizeFormat — dpkg-query -W argument for the removed packages' size.
const RemovedSizeFormat = `-f=${Package}\t${Installed-Size}\n`

// ParseRemovedSizes reads "name\tKiB" lines.
func ParseRemovedSizes(out string) map[string]int64 {
	res := map[string]int64{}
	for _, l := range strings.Split(out, "\n") {
		n, v, ok := strings.Cut(l, "\t")
		if !ok || n == "" {
			continue
		}
		if k, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64); err == nil {
			res[strings.SplitN(n, ":", 2)[0]] += k
		}
	}
	return res
}
