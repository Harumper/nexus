package actions

import (
	"os"
	"strings"
	"testing"
)

func TestSshdHardeningDropinStructure(t *testing.T) {
	d := sshdHardeningDropin(sshdOptions{})
	for _, want := range []string{
		"KexAlgorithms ", "curve25519-sha256", "diffie-hellman-group16-sha512",
		"Ciphers chacha20-poly1305@openssh.com", "MACs hmac-sha2-512-etm@openssh.com",
		"MaxAuthTries 4", "X11Forwarding no",
		"PermitEmptyPasswords no", "IgnoreRhosts yes", "HostbasedAuthentication no",
		"PermitUserEnvironment no", "ClientAliveInterval 300", "ClientAliveCountMax 2",
		"LogLevel VERBOSE",
	} {
		if !strings.Contains(d, want) {
			t.Errorf("drop-in missing %q", want)
		}
	}
	// Must NOT SET the lock-out-risky directives. They legitimately appear in the
	// header comment ("deliberately NOT modified"), so only flag actual directive
	// lines (a non-comment line starting with the keyword).
	for _, line := range strings.Split(d, "\n") {
		trimmed := strings.TrimSpace(line)
		for _, forbidden := range []string{"PasswordAuthentication", "PermitRootLogin"} {
			if strings.HasPrefix(trimmed, forbidden+" ") {
				t.Errorf("drop-in must not set %q (lock-out risk): %q", forbidden, line)
			}
		}
	}
	// Post-quantum KEX must appear IFF the local OpenSSH advertises it (version
	// detection) — otherwise sshd -t would reject an unknown algorithm.
	sup := supportedKexAlgorithms()
	for _, pq := range pqKexCandidates {
		if got := strings.Contains(d, pq); got != sup[pq] {
			t.Errorf("PQ %q: supported=%v but present-in-dropin=%v", pq, sup[pq], got)
		}
	}
	// Integration hook: dump the exact generated drop-in so a real `sshd -t` can
	// validate it (see the container check in CI/manual runs).
	if p := os.Getenv("NEXUS_DROPIN_DUMP"); p != "" {
		if err := os.WriteFile(p, []byte(d), 0644); err != nil {
			t.Fatalf("dump drop-in: %v", err)
		}
	}
}

func TestKexAlgorithmsLineEndsWithBase(t *testing.T) {
	line := kexAlgorithmsLine()
	if !strings.HasSuffix(line, baseKexAlgorithms) {
		t.Errorf("kexAlgorithmsLine %q must end with the classical base list", line)
	}
	if strings.Contains(line, ",,") || strings.HasPrefix(line, ",") {
		t.Errorf("malformed KexAlgorithms line: %q", line)
	}
}

// LYNIS-AGENT — the optional sshd settings: unchecked = Nexus' defaults,
// unchanged; strict validation of what the backend sends.

func TestSshdOptions_DefaultsUnchanged(t *testing.T) {
	d := sshdHardeningDropin(sshdOptions{})
	for _, never := range []string{"MaxAuthTries 3", "AllowTcpForwarding", "AllowAgentForwarding", "MaxSessions", "chosen explicitly"} {
		if strings.Contains(d, never) {
			t.Errorf("default drop-in contains %q", never)
		}
	}
	o, err := parseSshdParams(map[string]interface{}{"dry_run": true})
	if err != nil || o != (sshdOptions{}) {
		t.Fatalf("no options → %+v %v", o, err)
	}
}

func TestSshdOptions_AllSet(t *testing.T) {
	o, err := parseSshdParams(map[string]interface{}{"options": map[string]interface{}{
		"max_auth_tries_3": true, "no_tcp_forwarding": true, "no_agent_forwarding": true, "max_sessions": float64(2),
	}})
	if err != nil {
		t.Fatal(err)
	}
	d := sshdHardeningDropin(o)
	directives := map[string]int{}
	for _, l := range strings.Split(d, "\n") {
		if f := strings.Fields(l); len(f) == 2 && !strings.HasPrefix(l, "#") {
			directives[f[0]+" "+f[1]]++
		}
	}
	for _, want := range []string{"MaxAuthTries 3", "AllowTcpForwarding no", "AllowAgentForwarding no", "MaxSessions 2"} {
		if directives[want] != 1 {
			t.Errorf("%q written %d times", want, directives[want])
		}
	}
	if directives["MaxAuthTries 4"] != 0 {
		t.Error("MaxAuthTries written twice (sshd keeps the FIRST value)")
	}
}

func TestSshdOptions_StrictValidation(t *testing.T) {
	a := &SshHardenAction{}
	for _, p := range []map[string]interface{}{
		{"options": map[string]interface{}{"permit_root_login": true}},
		{"options": map[string]interface{}{"max_auth_tries_3": "true"}},
		{"options": map[string]interface{}{"no_tcp_forwarding": 1.0}},
		{"options": map[string]interface{}{"max_sessions": float64(0)}},
		{"options": map[string]interface{}{"max_sessions": float64(11)}},
		{"options": map[string]interface{}{"max_sessions": 2.5}},
		{"options": map[string]interface{}{"max_sessions": "2\nPermitRootLogin yes"}},
		{"options": "MaxSessions 2"},
		{"options": []interface{}{"x"}},
		{"extra_line": "PermitRootLogin yes"},
		{"dry_run": "yes"},
		{"request_id": "../../etc"},
		{"request_id": "sshd-1\nx"},
		{"request_id": 42.0},
	} {
		if err := a.Validate(p); err == nil {
			t.Errorf("accepted %v", p)
		}
		if _, err := a.Execute(p); err == nil {
			t.Errorf("Execute accepted %v", p)
		}
	}
	for _, p := range []map[string]interface{}{
		{}, {"dry_run": true}, {"request_id": "sshd-1765400000"},
		{"options": map[string]interface{}{}}, {"options": nil},
		{"options": map[string]interface{}{"max_sessions": nil, "no_agent_forwarding": false}},
		{"options": map[string]interface{}{"max_sessions": float64(1)}},
		{"options": map[string]interface{}{"max_sessions": float64(10)}},
	} {
		if err := a.Validate(p); err != nil {
			t.Errorf("refused %v: %v", p, err)
		}
	}
}

func TestSshdOptions_DryRunShowsTheChosenOptions(t *testing.T) {
	r, err := (&SshHardenAction{}).Execute(map[string]interface{}{"dry_run": true, "options": map[string]interface{}{"no_agent_forwarding": true}})
	if err != nil {
		t.Fatal(err)
	}
	c := r.(map[string]interface{})["content"].(string)
	if !strings.Contains(c, "\nAllowAgentForwarding no\n") || strings.Contains(c, "AllowTcpForwarding") {
		t.Fatalf("preview content:\n%s", c)
	}
}
