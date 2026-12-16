package actions

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"
)

// PKG-SEARCH — the real commands on a real apt (skipped unless
// NEXUS_REAL_APT=1): build with `go test -c` and run the binary on a test
// machine or container as an unprivileged user; it prints the answers.
func TestRealApt_SearchAndPlan(t *testing.T) {
	if os.Getenv("NEXUS_REAL_APT") != "1" {
		t.Skip("NEXUS_REAL_APT=1 only")
	}
	show := func(label string, v interface{}, err error) {
		b, _ := json.Marshal(v)
		t.Logf("%s err=%v\n%s", label, err, b)
	}
	for _, q := range []string{"nginx", "g++", "mail-transport-agent", "hello", "nano", "less", "lib"} {
		r, err := (&PackageSearchAction{}).Execute(map[string]interface{}{"query": q})
		show("search "+q, r, err)
	}
	for _, p := range [][2]string{{"install", "nginx"}, {"install", "exim4-daemon-light"}, {"remove", "postfix"}, {"remove", "sudo"}, {"remove", "apt"}, {"install", "zzzz"}, {"install", "bash"}} {
		r, err := (&PackagePlanAction{}).Execute(map[string]interface{}{"operation": p[0], "package": p[1]})
		show("plan "+p[0]+" "+p[1], r, err)
	}
}

// PKG-SEARCH — package.plan through the REAL pkg-plan task (skipped unless
// NEXUS_REAL_TASK=1): run the test binary as nexus-agent on a machine where
// the agent is installed (sudoers `privhelper *`, /usr/local/bin/nexus-agent).
// Each plan is computed twice — task, then in-unit — and timed.
// NEXUS_REAL_PLANS = "op:name,op:name…" (default: install:nginx).
func TestRealTask_PkgPlan(t *testing.T) {
	if os.Getenv("NEXUS_REAL_TASK") != "1" {
		t.Skip("NEXUS_REAL_TASK=1 only")
	}
	plans := os.Getenv("NEXUS_REAL_PLANS")
	if plans == "" {
		plans = "install:nginx"
	}
	for i, spec := range strings.Split(plans, ",") {
		op, name, _ := strings.Cut(spec, ":")
		params := map[string]interface{}{"operation": op, "package": name}
		rid := fmt.Sprintf("req_%032x", time.Now().UnixNano()+int64(i))
		t0 := time.Now()
		r, err := (&PackagePlanAction{}).ExecuteRequest(rid, params)
		dTask := time.Since(t0)
		t0 = time.Now()
		u, uerr := (&PackagePlanAction{}).Execute(params)
		dUnit := time.Since(t0)
		b, _ := json.Marshal(r)
		ub, _ := json.Marshal(u)
		t.Logf("PLAN %s %s task=%dms unit=%dms err=%v/%v\nTASK %s\nUNIT %s", op, name, dTask.Milliseconds(), dUnit.Milliseconds(), err, uerr, b, ub)
	}
}
