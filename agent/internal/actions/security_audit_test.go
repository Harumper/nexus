package actions

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// LYNIS-AGENT — the audit answer carries the report's kept lines verbatim
// (the backend parses them) and maps the task's failures to the stable error
// prefixes the backend classifies (security-audit-relay.ts).

func withTaskState(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	saved := TaskStateDir
	TaskStateDir = dir
	t.Cleanup(func() { TaskStateDir = saved })
	return dir
}

const auditRID = "req_0123456789abcdef0123456789abcdef"

func TestLynisTaskAnswer_LinesVerbatim(t *testing.T) {
	dir := withTaskState(t)
	lines := []string{
		"warning[]=SSH-7408|sshd option|PermitRootLogin (set YES to (FORCED-COMMANDS-ONLY|NO))|-|",
		"details[]=SSH-7408|sshd|desc:sshd option MaxAuthTries;field:MaxAuthTries;prefval:3;value:6;|",
		"hardening_index=63",
	}
	os.WriteFile(filepath.Join(dir, auditRID+".out"), []byte(strings.Join(lines, "\n")+"\n"), 0o640)
	d, err := lynisTaskAnswer(&TaskOutcome{TaskResult: TaskResult{Success: true, ExitCode: 0}}, auditRID)
	if err != nil {
		t.Fatal(err)
	}
	m := d.(map[string]interface{})
	if !reflect.DeepEqual(m["report_lines"], lines) {
		t.Fatalf("report_lines = %v", m["report_lines"])
	}
	if m["execution"] != "task" {
		t.Fatalf("execution = %v", m["execution"])
	}
	for _, k := range []string{"hardening_index", "warnings", "suggestions", "warning_count"} {
		if _, ok := m[k]; ok {
			t.Errorf("the agent interpreted the report (%s): the backend does", k)
		}
	}
	for _, k := range []string{"ssh_hardened", "sysctl_network_hardened", "docker_present", "fail2ban_active"} {
		if _, ok := m[k]; !ok {
			t.Errorf("remediation state %s missing", k)
		}
	}
}

func TestLynisTaskAnswer_FailuresKeepTheBackendPrefixes(t *testing.T) {
	withTaskState(t)
	for _, c := range []struct {
		o    TaskResult
		want string
	}{
		{TaskResult{ExitCode: -1, Error: "the task's unit ended without an outcome"}, "Lynis audit interrupted: timeout"},
		{TaskResult{ExitCode: 127, Error: "lynis not installed: audit unavailable"}, "lynis not installed"},
		{TaskResult{ExitCode: 1, Error: "Lynis could not run: no fresh report produced"}, "Lynis could not run: no fresh report"},
		{TaskResult{ExitCode: 1, Error: "output: exists"}, "Lynis could not run: output"},
	} {
		_, err := lynisTaskAnswer(&TaskOutcome{TaskResult: c.o}, auditRID)
		if err == nil || !strings.HasPrefix(err.Error(), c.want) {
			t.Errorf("%+v → %v (want prefix %q)", c.o, err, c.want)
		}
	}
	// success but no output file → never an empty "successful" audit
	if _, err := lynisTaskAnswer(&TaskOutcome{TaskResult: TaskResult{Success: true}}, auditRID); err == nil {
		t.Error("an audit without its report was answered as a success")
	}
}

func TestListeningTaskAnswer(t *testing.T) {
	dir := withTaskState(t)
	os.WriteFile(filepath.Join(dir, auditRID+".out"), []byte(`LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=812,fd=3))
LISTEN 0 511 127.0.0.1:5432 0.0.0.0:* users:(("postgres",pid=900,fd=5))
`), 0o640)
	d, err := listeningTaskAnswer(&TaskOutcome{TaskResult: TaskResult{Success: true}}, auditRID)
	if err != nil {
		t.Fatal(err)
	}
	svcs := d.(map[string]interface{})["services"].([]listeningService)
	if len(svcs) != 2 || svcs[0].Process != "sshd" || !svcs[0].IsSSH || svcs[1].Process != "postgres" || svcs[1].Exposed {
		t.Fatalf("services = %+v", svcs)
	}
	if _, err := listeningTaskAnswer(&TaskOutcome{TaskResult: TaskResult{Error: "ss failed"}}, auditRID); err == nil {
		t.Error("a failed ss answered as a success")
	}
}

func TestReadOnlyTasks_ActionsAndOptions(t *testing.T) {
	if taskActionID(TaskMeta{Type: "lynis-audit"}) != "security.audit" || taskActionID(TaskMeta{Type: "listening-ports"}) != "network.listening_services" {
		t.Fatal("read-only tasks answer for the wrong action after a re-attach")
	}
	if o := optsFor("listening-ports"); !o.quiet {
		t.Error("listening-ports must not stream progress")
	}
	if o := optsFor("lynis-audit"); o.heartbeat != lynisHeartbeat || o.beatLine == nil || o.quiet {
		t.Error("lynis-audit lost its sign of life")
	}
	if _, err := readTaskOut("../../etc/shadow"); err == nil {
		t.Error("readTaskOut accepted a forged request id")
	}
}
