package pkgsearch

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Real outputs (C locale, as an unprivileged user) of Ubuntu 24.04 (apt 2.8),
// Ubuntu 26.04 (apt 3.2) and Debian 12 (apt 2.6), captured with: postfix
// installed, nano removed (rc), less held (hi), hello unpacked only (iU).
var distros = []string{"noble", "resolute", "bookworm"}

func fx(t *testing.T, d, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", d, name))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func build(t *testing.T, d, q, file string) Search {
	t.Helper()
	return Build(q, fx(t, d, "search-"+file+".txt"), fx(t, d, "status-"+file+".txt"), fx(t, d, "policy-"+file+".txt"), "2026-12-15T10:00:00Z")
}

func lines(s string) int { return strings.Count(strings.TrimRight(s, "\n"), "\n") + 1 }

func find(s Search, name string) *Result {
	for i := range s.Results {
		if s.Results[i].Name == name {
			return &s.Results[i]
		}
	}
	return nil
}

func TestNormalizeQuery(t *testing.T) {
	for in, want := range map[string]string{"  NGINX ": "nginx", "g++": "g++", "python3.12": "python3.12", "lib-x": "lib-x"} {
		if got, err := NormalizeQuery(in); err != nil || got != want {
			t.Errorf("%q → %q, %v; want %q", in, got, err, want)
		}
	}
	for _, in := range []string{"", "   ", "-oDPkg::Pre-Invoke::=x", "a b", "nginx;id", "ng*x", "^nginx", "a|b", "ngin[x]", "x$", "é", ".x", "+x", strings.Repeat("a", MaxQueryLen+1)} {
		if got, err := NormalizeQuery(in); err == nil {
			t.Errorf("%q accepted as %q", in, got)
		}
	}
}

func TestEscapeRegex(t *testing.T) {
	if got := EscapeRegex("g++"); got != `g\+\+` {
		t.Errorf("g++ → %s", got)
	}
	if got := EscapeRegex("python3.12"); got != `python3\.12` {
		t.Errorf("python3.12 → %s", got)
	}
	if got := EscapeRegex("lib-x"); got != "lib-x" {
		t.Errorf("lib-x → %s", got)
	}
}

func TestRank_Order(t *testing.T) {
	hits := []Hit{{Name: "libnginx-mod-x"}, {Name: "nginx-full"}, {Name: "postfix"}, {Name: "nginx"}, {Name: "nginx-core"}, {Name: "python3-nginx"}, {Name: "exim4"}}
	got := []string{}
	for _, h := range Rank("nginx", hits) {
		got = append(got, h.Name+"/"+h.Match)
	}
	want := "nginx/exact nginx-core/prefix nginx-full/prefix python3-nginx/contains libnginx-mod-x/contains exim4/provides postfix/provides"
	if strings.Join(got, " ") != want {
		t.Errorf("\n got %s\nwant %s", strings.Join(got, " "), want)
	}
}

func TestSearch_RealOutputs(t *testing.T) {
	for _, d := range distros {
		t.Run(d, func(t *testing.T) {
			// nginx: exact first, capped at 50, total = every apt-cache line
			s := build(t, d, "nginx", "nginx")
			if s.Total != lines(fx(t, d, "search-nginx.txt")) || s.Total <= MaxResults {
				t.Fatalf("total %d (lines %d)", s.Total, lines(fx(t, d, "search-nginx.txt")))
			}
			if len(s.Results) != MaxResults {
				t.Fatalf("%d results", len(s.Results))
			}
			if r := s.Results[0]; r.Name != "nginx" || r.Match != MatchExact || r.State != StateNotInstalled || r.CandidateVersion == "" || r.InstalledVersion != "" {
				t.Errorf("first = %+v", r)
			}
			if s.Results[1].Match != MatchPrefix || !strings.HasPrefix(s.Results[1].Name, "nginx") {
				t.Errorf("second = %+v", s.Results[1])
			}
			if s.IndexUpdatedAt != "2026-12-15T10:00:00Z" || s.Query != "nginx" {
				t.Errorf("%+v", s)
			}
			// g++ (the escaped regex): the compiler itself first — when the distro has one named g++
			g := build(t, d, "g++", "gpp")
			if strings.Contains(fx(t, d, "search-gpp.txt"), "\ng++ - ") || strings.HasPrefix(fx(t, d, "search-gpp.txt"), "g++ - ") {
				if g.Results[0].Name != "g++" || g.Results[0].Match != MatchExact {
					t.Errorf("g++ first = %+v", g.Results[0])
				}
			}
			for _, r := range g.Results {
				if !strings.Contains(r.Name, "g++") && r.Match != MatchProvides {
					t.Errorf("g++ matched %s as %s", r.Name, r.Match)
				}
			}
			// Provides: mail-transport-agent → postfix (installed), every hit a Provides match
			m := build(t, d, "mail-transport-agent", "mail-transport-agent")
			p := find(m, "postfix")
			// an INSTALLED package: its installed version only — its candidate
			// is subject to phasing, which apt ignores from the agent's unit
			if p == nil || p.Match != MatchProvides || p.State != StateInstalled || p.InstalledVersion == "" || p.CandidateVersion != "" {
				t.Errorf("postfix = %+v", p)
			}
			// states: rc (absent for apt: its candidate is what an install takes), hold, incomplete
			if r := find(build(t, d, "nano", "nano"), "nano"); r == nil || r.State != StateConfigFiles || r.InstalledVersion != "" || r.CandidateVersion == "" || r.Status != "rc " || r.Match != MatchExact {
				t.Errorf("nano = %+v", r)
			}
			if r := find(build(t, d, "less", "less"), "less"); r == nil || r.State != StateInstalled || !r.Held || r.InstalledVersion == "" || r.CandidateVersion != "" {
				t.Errorf("less = %+v", r)
			}
			if r := find(build(t, d, "hello", "hello"), "hello"); r == nil || r.State != StateIncomplete || r.Status != "iU " || r.InstalledVersion == "" || r.CandidateVersion != "" {
				t.Errorf("hello = %+v", r)
			}
			// every result: a candidate ⇔ absent
			for _, q := range []string{"nginx", "gpp", "mail-transport-agent", "nano", "less", "hello"} {
				name := map[string]string{"gpp": "g++"}[q]
				if name == "" {
					name = q
				}
				for _, r := range build(t, d, name, q).Results {
					absent := r.State == StateNotInstalled || r.State == StateConfigFiles
					if r.CandidateVersion != "" && !absent {
						t.Errorf("%s (%s) shows a candidate", r.Name, r.State)
					}
				}
			}
			// nothing found (26.04 has a librust-lzzzz-dev: a "contains" match)
			z := Build("zzzz", fx(t, d, "search-zzzz.txt"), "", "", "")
			if strings.TrimSpace(fx(t, d, "search-zzzz.txt")) == "" {
				if z.Total != 0 || len(z.Results) != 0 || z.Results == nil {
					t.Errorf("zzzz = %+v", z)
				}
			} else if z.Total != 1 || z.Results[0].Match != MatchContains {
				t.Errorf("zzzz = %+v", z)
			}
			if e := Build("q", "", "", "", ""); e.Total != 0 || e.Results == nil || len(e.Results) != 0 {
				t.Errorf("empty = %+v", e)
			}
		})
	}
}

func TestStatusOf(t *testing.T) {
	for abbrev, want := range map[string]string{"ii ": StateInstalled, "hi ": StateInstalled, "rc ": StateConfigFiles, "un ": StateNotInstalled, "pn ": StateNotInstalled,
		"iU ": StateIncomplete, "iF ": StateIncomplete, "iH ": StateIncomplete, "iW ": StateIncomplete, "it ": StateIncomplete, "iiR": StateIncomplete} {
		if s := statusOf(abbrev, "1.0"); s.State != want {
			t.Errorf("%q → %s, want %s", abbrev, s.State, want)
		}
	}
	if !statusOf("hi ", "1").Held || statusOf("ii ", "1").Held {
		t.Error("held")
	}
}

func TestPlan_RealOutputs(t *testing.T) {
	for _, d := range distros {
		t.Run(d, func(t *testing.T) {
			s := ParseSim(fx(t, d, "plan-install-nginx.txt"))
			if s.Error != "" || len(s.Remove) != 0 || s.AlreadyDone {
				t.Fatalf("%+v", s)
			}
			var ng *PlanPackage
			for i := range s.Install {
				if s.Install[i].Name == "nginx" {
					ng = &s.Install[i]
				}
			}
			if ng == nil || ng.Version == "" || len(ng.Origins) == 0 || ng.Arch == "" || ng.From != "" {
				t.Fatalf("nginx = %+v", ng)
			}
			sz := ParseShow(fx(t, d, "show-nginx.txt"))
			for _, p := range s.Install {
				if z, ok := sz[p.Name]; !ok || z.Size <= 0 || z.ISizeKiB <= 0 {
					t.Errorf("no size for %s: %+v", p.Name, z)
				}
			}
			// exim replaces postfix: the removal is in the plan
			e := ParseSim(fx(t, d, "plan-install-exim.txt"))
			if len(e.Remove) != 1 || e.Remove[0].Name != "postfix" || e.Remove[0].Version == "" {
				t.Errorf("exim removes %+v", e.Remove)
			}
			r := ParseSim(fx(t, d, "plan-remove-postfix.txt"))
			if len(r.Remove) != 1 || r.Remove[0].Name != "postfix" || len(r.Install) != 0 {
				t.Errorf("remove postfix %+v", r)
			}
			if rs := ParseRemovedSizes(fx(t, d, "rsize-postfix.txt")); rs["postfix"] <= 0 {
				t.Errorf("postfix size %v", rs)
			}
			if a := ParseSim(fx(t, d, "plan-install-bash.txt")); !a.AlreadyDone || len(a.Install)+len(a.Remove) != 0 {
				t.Errorf("bash %+v", a)
			}
			if a := ParseSim(fx(t, d, "plan-remove-htop.txt")); !a.AlreadyDone {
				t.Errorf("htop %+v", a)
			}
			if a := ParseSim(fx(t, d, "plan-install-zzzz.txt")); a.Error != "Unable to locate package zzzz" {
				t.Errorf("zzzz %q", a.Error)
			}
			if a := ParseSim(fx(t, d, "plan-install-mta.txt")); !strings.Contains(a.Error, "has no installation candidate") {
				t.Errorf("mta %q", a.Error)
			}
			if a := ParseSim(fx(t, d, "plan-remove-apt.txt")); !a.EssentialWarning {
				t.Errorf("apt %+v", a)
			}
		})
	}
}
