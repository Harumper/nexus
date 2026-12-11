package aptcheck

import (
	"bufio"
	"os"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

// Fixtures: real outputs (C.UTF-8) of Ubuntu 24.04 (apt 2.8), Ubuntu 26.04
// (apt 3.2) and Debian 12 (apt 2.6), captured in throwaway containers on
// 2026-12-11 — public package names only, no host data. In each, one package
// held and (Ubuntu) a machine-id that defers some updates for phasing.
// `<distro>-legacy-upgradable.txt` = `apt list --upgradable` on the SAME
// state: what UPD-2c read before APT-STABLE, kept only to prove the list is
// unchanged.
func fx(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

var nameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9+.\-]*$`)

func rawFx(t *testing.T, distro string) Raw {
	t.Helper()
	return Raw{
		Simulation: fx(t, distro+"-simulate.txt"),
		Holds:      fx(t, distro+"-holds.txt"),
		Installed:  fx(t, distro+"-installed.txt"),
		Policy:     fx(t, distro+"-policy.txt"),
	}
}

// legacyList — the parser UPD-2c used on `apt list --upgradable`, verbatim:
// the reference the new sources must match.
func legacyList(out string) []Package {
	pkgs := make([]Package, 0)
	sc := bufio.NewScanner(strings.NewReader(out))
	for sc.Scan() {
		parts := strings.Fields(sc.Text())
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

// versions only (the deferral reasons are checked per distro below)
func strip(ps []Package) []Package {
	out := make([]Package, len(ps))
	for i, p := range ps {
		out[i] = Package{Name: p.Name, CurrentVersion: p.CurrentVersion, NewVersion: p.NewVersion, SecurityUpdate: p.SecurityUpdate}
	}
	return out
}

func TestSameListAsAptList(t *testing.T) {
	for _, d := range []string{"noble", "resolute", "bookworm"} {
		t.Run(d, func(t *testing.T) {
			want := legacyList(fx(t, d+"-legacy-upgradable.txt"))
			if len(want) == 0 {
				t.Fatal("empty reference")
			}
			got := strip(Build(rawFx(t, d)).Packages)
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("list differs from apt list --upgradable:\n got  %+v\n want %+v", got, want)
			}
			// the simulation failed: the list still comes out whole, from apt-cache policy of every installed package
			r := rawFx(t, d)
			r.SimulationError, r.Simulation, r.Policy = "apt-get -s upgrade failed: exit status 100", "", fx(t, d+"-policy-all.txt")
			if got := strip(Build(r).Packages); !reflect.DeepEqual(got, want) {
				t.Fatalf("simulation failed — list differs:\n got  %+v\n want %+v", got, want)
			}
		})
	}
}

func byName(r Result) map[string]Package {
	m := map[string]Package{}
	for _, p := range r.Packages {
		m[p.Name] = p
	}
	return m
}

func TestBuildNobleReal(t *testing.T) {
	r := Build(rawFx(t, "noble"))
	by := byName(r)
	if g := by["gpgv"]; !g.Deferred || g.DeferredReason != ReasonPhased || g.PhasedPercent == nil || *g.PhasedPercent != 30 || g.SecurityUpdate {
		t.Fatalf("gpgv: %+v", g)
	}
	// held: apt lists it as kept back too — the hold is the reason
	if l := by["libc-bin"]; !l.Deferred || l.DeferredReason != ReasonHeld || l.PhasedPercent != nil || !l.SecurityUpdate {
		t.Fatalf("libc-bin: %+v", l)
	}
	if l := by["libc6"]; l.Deferred || l.DeferredReason != "" {
		t.Fatalf("libc6 installs now: %+v", l)
	}
	if len(r.Packages) != 13 || !r.SimulationOK || r.Deferred != 2 || r.DeferredBy[ReasonPhased] != 1 || r.DeferredBy[ReasonHeld] != 1 || r.DeferredBy[ReasonKeptBack] != 0 {
		t.Fatalf("summary: %+v", r)
	}
	// security among the pending only (libc-bin is a security update, but held)
	if r.Security != 11 || len(r.Holds) != 1 || r.Holds[0] != "libc-bin" {
		t.Fatalf("security %d, holds %v", r.Security, r.Holds)
	}
}

func TestBuildResoluteApt3Real(t *testing.T) {
	r := Build(rawFx(t, "resolute"))
	by := byName(r)
	for name, pct := range map[string]int{"apt": 70, "gpgv": 30, "libapt-pkg7.0": 70} {
		if p := by[name]; p.DeferredReason != ReasonPhased || p.PhasedPercent == nil || *p.PhasedPercent != pct {
			t.Fatalf("%s: %+v", name, p)
		}
	}
	if p := by["tar"]; p.DeferredReason != ReasonHeld {
		t.Fatalf("tar is held: %+v", p)
	}
	if len(r.Packages) != 21 || r.Deferred != 4 || r.DeferredBy[ReasonPhased] != 3 || r.DeferredBy[ReasonHeld] != 1 || r.Security != 17 || !r.SimulationOK {
		t.Fatalf("summary: listed=%d %+v", len(r.Packages), r)
	}
}

func TestBuildBookwormReal(t *testing.T) {
	r := Build(rawFx(t, "bookworm"))
	if len(r.Packages) != 16 || r.Deferred != 1 || r.DeferredBy[ReasonHeld] != 1 || r.DeferredBy[ReasonPhased] != 0 || r.Security != 15 {
		t.Fatalf("summary: listed=%d %+v", len(r.Packages), r)
	}
	if p := r.Packages[0]; p.Name != "bsdutils" || p.DeferredReason != ReasonHeld || !p.SecurityUpdate {
		t.Fatalf("%+v", p)
	}
}

func TestParseSimulationReal(t *testing.T) {
	all := ParseSimulation(fx(t, "noble-simulate-all.txt"))
	if len(all.Install) != 13 || len(all.Upgrades) != 13 || len(all.Phased) != 0 || len(all.KeptBack) != 0 {
		t.Fatalf("all installable: %+v", all)
	}
	m := ParseSimulation(fx(t, "noble-simulate.txt"))
	if len(m.Phased) != 1 || m.Phased[0] != "gpgv" || len(m.KeptBack) != 1 || m.KeptBack[0] != "libc-bin" {
		t.Fatalf("phased %v, kept back %v", m.Phased, m.KeptBack)
	}
	if m.Install["gpgv"] || m.Install["libc-bin"] || !m.Install["libc6"] || len(m.Install) != 11 {
		t.Fatalf("install set: %v", m.Install)
	}
	if u := m.Upgrades["libssl3t64"]; u != (Upgrade{Installed: "3.0.13-0ubuntu3.16", New: "3.0.13-0ubuntu3.18", Security: true}) {
		t.Fatalf("libssl3t64: %+v", u)
	}
	// "The following packages will be upgraded:" continuation lines are not a deferral section
	for _, n := range []string{"bsdutils", "util-linux"} {
		for _, k := range append(m.Phased, m.KeptBack...) {
			if k == n {
				t.Fatalf("%s wrongly read as deferred", n)
			}
		}
	}
}

func TestParseSimulationInstLines(t *testing.T) {
	s := ParseSimulation(strings.Join([]string{
		// apt 3: a trailing "[dependency ]" after the origins
		"Inst libc-gconv-modules-extra [2.43-2ubuntu2.7] (2.43-2ubuntu2.8 Ubuntu:26.04/resolute-updates, Ubuntu:26.04/resolute-security [amd64]) [libc6:amd64 ]",
		"Inst gpgv [1] (2 Ubuntu:24.04/noble-updates [amd64])",
		"Inst libc6 [2.36-9+deb12u14] (2.36-9+deb12u15 Debian-Security:12/oldstable-security [amd64])",
		"Inst libfoo1:i386 [1] (2 Ubuntu:24.04/noble-security [i386])",
		// a NEW package (no installed version): not an upgrade
		"Inst newdep (1 Ubuntu:24.04/noble-updates [amd64])",
	}, "\n"))
	want := map[string]Upgrade{
		"libc-gconv-modules-extra": {Installed: "2.43-2ubuntu2.7", New: "2.43-2ubuntu2.8", Security: true},
		"gpgv":                     {Installed: "1", New: "2"},
		"libc6":                    {Installed: "2.36-9+deb12u14", New: "2.36-9+deb12u15", Security: true},
		"libfoo1":                  {Installed: "1", New: "2", Security: true},
	}
	if !reflect.DeepEqual(s.Upgrades, want) {
		t.Fatalf("%+v", s.Upgrades)
	}
}

func TestParsePolicyReal(t *testing.T) {
	p := ParsePolicy(fx(t, "noble-policy.txt"))
	g := p["gpgv"]
	// gpgv 17.7 only in noble-updates (17.6 came from noble-security: not the candidate)
	if g.Candidate != "2.4.4-2ubuntu17.7" || g.Installed != "2.4.4-2ubuntu17.6" || g.Security || g.Phased == nil || *g.Phased != 30 || !g.Upgradable() {
		t.Fatalf("gpgv: %+v", g)
	}
	if l := p["libc-bin"]; !l.Security || l.Phased != nil || !l.Upgradable() {
		t.Fatalf("libc-bin: %+v", l)
	}
	// a phased percentage or a security origin on a version that is NOT the candidate is ignored
	other := "foo:\n  Installed: 1\n  Candidate: 2\n  Version table:\n     3 500 (phased 10%)\n        500 http://security.ubuntu.com/ubuntu noble-security/main amd64 Packages\n     2 500\n        500 http://archive.ubuntu.com/ubuntu noble-updates/main amd64 Packages\n *** 1 100\n        100 /var/lib/dpkg/status\n"
	if f := ParsePolicy(other)["foo"]; f.Phased != nil || f.Security || f.Candidate != "2" {
		t.Fatalf("non-candidate data taken: %+v", f)
	}
	for _, e := range []Policy{{Installed: "1", Candidate: "1"}, {Installed: "(none)", Candidate: "2"}, {Installed: "1", Candidate: "(none)"}} {
		if e.Upgradable() {
			t.Fatalf("not upgradable: %+v", e)
		}
	}
}

func TestParseInstalled(t *testing.T) {
	got := ParseInstalled("a\t1\tinstalled\nb\t2\tconfig-files\nc\t\tnot-installed\nd\t3\thalf-configured\na\t9\tinstalled\nbad line\n")
	if !reflect.DeepEqual(got, map[string]string{"a": "1", "d": "3"}) {
		t.Fatalf("%v", got)
	}
	if n := len(ParseInstalled(fx(t, "bookworm-installed.txt"))); n < 80 {
		t.Fatalf("real: %d", n)
	}
}

func TestBuildKeptBackWithoutHold(t *testing.T) {
	sim := "The following packages have been kept back:\n  foo\nInst bar [1] (2 x/noble-updates [amd64])\n"
	pol := "foo:\n  Installed: 1\n  Candidate: 2\n  Version table:\n     2 500\n        500 http://archive.ubuntu.com/ubuntu noble-updates/main amd64 Packages\n *** 1 100\n"
	r := Build(Raw{Simulation: sim, Policy: pol, Installed: "foo\t1\tinstalled\nbar\t1\tinstalled\n"})
	if len(r.Packages) != 2 || r.Packages[0].Name != "bar" || r.Packages[0].Deferred || r.Packages[1].DeferredReason != ReasonKeptBack || r.Packages[1].NewVersion != "2" || r.DeferredBy[ReasonKeptBack] != 1 {
		t.Fatalf("%+v", r)
	}
}

func TestDeferredNamesAreInstalledPackages(t *testing.T) {
	sim := "The following packages have been kept back:\n  foo junk;x\n"
	r := Build(Raw{Simulation: sim, Installed: "foo\t1\tinstalled\n"})
	if len(r.Packages) != 1 || r.Packages[0].Name != "foo" {
		t.Fatalf("%+v", r.Packages)
	}
}

func TestHeldNotNamedBySimulation(t *testing.T) {
	// a hold apt did not list as kept back: still shown when it has an upgrade, never when it has none
	pol := "foo:\n  Installed: 1\n  Candidate: 2\n  Version table:\n     2 500\n *** 1 100\nbar:\n  Installed: 1\n  Candidate: 1\n  Version table:\n *** 1 100\n"
	r := Build(Raw{Holds: "foo\nbar\n", Policy: pol})
	if len(r.Packages) != 1 || r.Packages[0].Name != "foo" || r.Packages[0].DeferredReason != ReasonHeld {
		t.Fatalf("%+v", r.Packages)
	}
}

func TestSimulationFailureIsNeverSilent(t *testing.T) {
	r := rawFx(t, "noble")
	r.Simulation, r.SimulationError, r.Policy = "", "apt-get -s upgrade: exit status 100: E: Could not get lock", fx(t, "noble-policy-all.txt")
	b := Build(r)
	if b.SimulationOK || b.SimulationError == "" || len(b.Packages) != 13 {
		t.Fatalf("the failure must be in the result, the list kept: %+v", b)
	}
	for _, p := range b.Packages {
		if p.Name == "libc-bin" {
			if !p.Deferred || p.DeferredReason != ReasonHeld {
				t.Fatalf("a hold is still known: %+v", p)
			}
		} else if p.Deferred {
			t.Fatalf("%s marked deferred without a simulation", p.Name)
		}
	}
}

func TestPolicyNames(t *testing.T) {
	sim := "The following upgrades have been deferred due to phasing:\n  gpgv Evil;rm a\nThe following packages have been kept back:\n  b\n"
	got := PolicyNames(Raw{Simulation: sim, Holds: "c\n"}, nameRe.MatchString, 10)
	if !reflect.DeepEqual(got, []string{"a", "b", "c", "gpgv"}) {
		t.Fatalf("deferred + held, valid names only, sorted: %v", got)
	}
	if got := PolicyNames(Raw{Simulation: sim, Holds: "c\n"}, nameRe.MatchString, 2); len(got) != 2 {
		t.Fatalf("capped: %v", got)
	}
	if n := PolicyNames(rawFx(t, "noble"), nameRe.MatchString, 200); !reflect.DeepEqual(n, []string{"gpgv", "libc-bin"}) {
		t.Fatalf("real: %v", n)
	}
	if n := PolicyNames(rawFx(t, "bookworm"), nameRe.MatchString, 200); !reflect.DeepEqual(n, []string{"bsdutils"}) {
		t.Fatalf("Debian (no phasing): %v", n)
	}
	// simulation failed: every installed package, never a name from the simulation
	failed := Raw{Simulation: sim, SimulationError: "x", Installed: "zz\t1\tinstalled\nBad\t1\tinstalled\nyy\t1\tconfig-files\n"}
	if n := PolicyNames(failed, nameRe.MatchString, 10); !reflect.DeepEqual(n, []string{"zz"}) {
		t.Fatalf("all installed: %v", n)
	}
}

func TestParseSimulationApt3Wording(t *testing.T) {
	s := ParseSimulation("Not upgrading yet due to phasing:\n  gpgv\nNot upgrading:\n  foo\nInst bar [1] (2 x [amd64])\n")
	if len(s.Phased) != 1 || s.Phased[0] != "gpgv" || len(s.KeptBack) != 1 || s.KeptBack[0] != "foo" || !s.Install["bar"] {
		t.Fatalf("%+v", s)
	}
}

// The installed versions come from dpkg-query (the authority), not from apt's
// text, when it knows the package.
func TestInstalledVersionFromDpkgQuery(t *testing.T) {
	sim := "The following packages have been kept back:\n  foo\nInst bar [1] (2 x/noble-updates [amd64])\n"
	pol := "foo:\n  Installed: 1\n  Candidate: 2\n"
	r := Build(Raw{Simulation: sim, Policy: pol, Installed: "foo\t1.0-dpkg\tinstalled\nbar\t1.0-dpkg\tinstalled\n"})
	for _, p := range r.Packages {
		if p.CurrentVersion != "1.0-dpkg" {
			t.Fatalf("%s: %q", p.Name, p.CurrentVersion)
		}
	}
}
