package aptcheck

import (
	"os"
	"regexp"
	"testing"
)

// Fixtures: real outputs of apt on Ubuntu 24.04 (C locale), captured in a
// throwaway container on 2026-12-11 — public package names only, no host data.
func fx(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestParseUpgradableReal(t *testing.T) {
	p := ParseUpgradable(fx(t, "noble-upgradable.txt"))
	if len(p) != 13 {
		t.Fatalf("13 packages expected, got %d", len(p))
	}
	if p[0].Name != "bsdutils" || p[0].NewVersion != "1:2.39.3-9ubuntu6.7" || p[0].CurrentVersion != "1:2.39.3-9ubuntu6.6" || !p[0].SecurityUpdate {
		t.Fatalf("bsdutils: %+v", p[0])
	}
	if p[1].Name != "gpgv" || p[1].SecurityUpdate {
		t.Fatalf("gpgv (noble-updates only) is not a security update: %+v", p[1])
	}
}

func TestParseSimulationReal(t *testing.T) {
	all := ParseSimulation(fx(t, "noble-simulate-all.txt"))
	if len(all.Install) != 13 || len(all.Phased) != 0 || len(all.KeptBack) != 0 {
		t.Fatalf("all installable: %+v", all)
	}
	m := ParseSimulation(fx(t, "noble-mixed-simulate.txt"))
	if len(m.Phased) != 1 || m.Phased[0] != "gpgv" {
		t.Fatalf("phased: %v", m.Phased)
	}
	if len(m.KeptBack) != 1 || m.KeptBack[0] != "libc-bin" {
		t.Fatalf("kept back: %v", m.KeptBack)
	}
	if m.Install["gpgv"] || m.Install["libc-bin"] || !m.Install["libc6"] || len(m.Install) != 11 {
		t.Fatalf("install set: %v", m.Install)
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

func TestParsePhasedPercentReal(t *testing.T) {
	got := ParsePhasedPercent(fx(t, "noble-mixed-policy.txt"))
	if got["gpgv"] != 30 || len(got) != 1 {
		t.Fatalf("gpgv phased 30%% expected: %v", got)
	}
	// a phased percentage on a version that is NOT the candidate is ignored
	other := "foo:\n  Installed: 1\n  Candidate: 2\n  Version table:\n     3 500 (phased 10%)\n     2 500\n *** 1 100\n"
	if v, ok := ParsePhasedPercent(other)["foo"]; ok {
		t.Fatalf("non-candidate percentage taken: %d", v)
	}
}

func TestBuildMixedReal(t *testing.T) {
	r := Build(Raw{
		Upgradable: fx(t, "noble-mixed-upgradable.txt"),
		Simulation: fx(t, "noble-mixed-simulate.txt"),
		Holds:      fx(t, "noble-mixed-holds.txt"),
		Policy:     fx(t, "noble-mixed-policy.txt"),
	})
	by := map[string]Package{}
	for _, p := range r.Packages {
		by[p.Name] = p
	}
	if g := by["gpgv"]; !g.Deferred || g.DeferredReason != ReasonPhased || g.PhasedPercent == nil || *g.PhasedPercent != 30 {
		t.Fatalf("gpgv: %+v", g)
	}
	// held: apt lists it as kept back too — the hold is the reason
	if l := by["libc-bin"]; !l.Deferred || l.DeferredReason != ReasonHeld || l.PhasedPercent != nil {
		t.Fatalf("libc-bin: %+v", l)
	}
	if l := by["libc6"]; l.Deferred || l.DeferredReason != "" {
		t.Fatalf("libc6 installs now: %+v", l)
	}
	if !r.SimulationOK || r.Deferred != 2 || r.DeferredBy[ReasonPhased] != 1 || r.DeferredBy[ReasonHeld] != 1 || r.DeferredBy[ReasonKeptBack] != 0 {
		t.Fatalf("summary: %+v", r)
	}
	// security among the pending only (libc-bin is a security update, but held)
	if r.Security != 11 {
		t.Fatalf("pending security: %d", r.Security)
	}
	if len(r.Holds) != 1 || r.Holds[0] != "libc-bin" {
		t.Fatalf("holds: %v", r.Holds)
	}
}

func TestBuildKeptBackWithoutHold(t *testing.T) {
	sim := "The following packages have been kept back:\n  foo\nInst bar [1] (2 x [amd64])\n"
	up := "Listing...\nfoo/noble-updates 2 amd64 [upgradable from: 1]\nbar/noble-updates 2 amd64 [upgradable from: 1]\n"
	r := Build(Raw{Upgradable: up, Simulation: sim})
	if r.Packages[0].DeferredReason != ReasonKeptBack || r.Packages[1].Deferred || r.DeferredBy[ReasonKeptBack] != 1 {
		t.Fatalf("%+v", r)
	}
}

func TestSimulationFailureIsNeverSilent(t *testing.T) {
	r := Build(Raw{
		Upgradable:      fx(t, "noble-mixed-upgradable.txt"),
		Simulation:      "",
		SimulationError: "apt-get -s upgrade: exit status 100: E: Could not get lock",
		Holds:           fx(t, "noble-mixed-holds.txt"),
	})
	if r.SimulationOK || r.SimulationError == "" {
		t.Fatal("the failure must be in the result")
	}
	for _, p := range r.Packages {
		if p.Name == "libc-bin" {
			if !p.Deferred || p.DeferredReason != ReasonHeld {
				t.Fatalf("a hold is still known: %+v", p)
			}
		} else if p.Deferred {
			t.Fatalf("%s marked deferred without a simulation", p.Name)
		}
	}
}

func TestPhasedNames(t *testing.T) {
	re := regexp.MustCompile(`^[a-z0-9][a-z0-9+.\-]*$`)
	sim := "The following upgrades have been deferred due to phasing:\n  gpgv Evil;rm a b c\n"
	got := PhasedNames(sim, re.MatchString, 2)
	if len(got) != 2 || got[0] != "gpgv" || got[1] != "a" {
		t.Fatalf("valid names only, capped: %v", got)
	}
	if n := PhasedNames(fx(t, "noble-mixed-simulate.txt"), re.MatchString, 200); len(n) != 1 || n[0] != "gpgv" {
		t.Fatalf("real: %v", n)
	}
}

// Ubuntu 26.04 (apt 3.2.1) and Debian 12 (apt 2.6.2, no phasing): real
// outputs, throwaway containers, 2026-12-11.
func buildFx(t *testing.T, prefix string, policy bool) Result {
	t.Helper()
	raw := Raw{Upgradable: fx(t, prefix+"-upgradable.txt"), Simulation: fx(t, prefix+"-simulate.txt"), Holds: fx(t, prefix+"-holds.txt")}
	if policy {
		raw.Policy = fx(t, prefix+"-policy.txt")
	}
	return Build(raw)
}

func TestBuildResoluteApt3Real(t *testing.T) {
	r := buildFx(t, "resolute-mixed", true)
	by := map[string]Package{}
	for _, p := range r.Packages {
		by[p.Name] = p
	}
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
	r := buildFx(t, "bookworm", false)
	if len(r.Packages) != 16 || r.Deferred != 1 || r.DeferredBy[ReasonHeld] != 1 || r.DeferredBy[ReasonPhased] != 0 || r.Security != 15 {
		t.Fatalf("summary: listed=%d %+v", len(r.Packages), r)
	}
	if p := r.Packages[0]; p.Name != "bsdutils" || p.DeferredReason != ReasonHeld || !p.SecurityUpdate {
		t.Fatalf("%+v", p)
	}
	if len(PhasedNames(fx(t, "bookworm-simulate.txt"), func(string) bool { return true }, 10)) != 0 {
		t.Fatal("no phasing on Debian")
	}
}

func TestParseSimulationApt3Wording(t *testing.T) {
	s := ParseSimulation("Not upgrading yet due to phasing:\n  gpgv\nNot upgrading:\n  foo\nInst bar [1] (2 x [amd64])\n")
	if len(s.Phased) != 1 || s.Phased[0] != "gpgv" || len(s.KeptBack) != 1 || s.KeptBack[0] != "foo" || !s.Install["bar"] {
		t.Fatalf("%+v", s)
	}
}
