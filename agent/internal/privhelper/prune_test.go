package privhelper

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// PKG-SEARCH — a pkg-plan's files go after 24 h (all of them, even the ones
// written after the meta), any other task's after 30 days.
func TestPruneOldTasks_PlansAfter24h(t *testing.T) {
	state, logs, _ := setupTaskDirs(t)
	logDir := filepath.Join(logs, "tasks")
	for _, d := range []string{state, logDir} {
		if err := os.MkdirAll(d, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now()
	type task struct {
		rid, typ string
		age      time.Duration
	}
	tasks := []task{
		{"req_00000000000000000000000000000001", "pkg-plan", 25 * time.Hour},         // gone
		{"req_00000000000000000000000000000002", "pkg-plan", 23 * time.Hour},         // kept
		{"req_00000000000000000000000000000003", "pkg-install", 25 * time.Hour},      // kept (30 days)
		{"req_00000000000000000000000000000004", "pkg-install", 31 * 24 * time.Hour}, // gone
		{"req_00000000000000000000000000000005", "lynis-audit", 10 * 24 * time.Hour}, // kept
	}
	files := func(rid string) []string {
		return []string{filepath.Join(state, rid+".json"), filepath.Join(state, rid+".started"), filepath.Join(state, rid+".out"),
			filepath.Join(state, rid+".result.json"), filepath.Join(logDir, rid+".log")}
	}
	for _, tk := range tasks {
		meta, _ := json.Marshal(TaskMeta{RequestID: tk.rid, Type: tk.typ})
		for i, f := range files(tk.rid) {
			body := []byte("x")
			if i == 0 {
				body = meta
			}
			os.WriteFile(f, body, 0o640)
			at := now.Add(-tk.age)
			if i > 0 {
				at = at.Add(2 * time.Hour) // written after the meta: still pruned with it
			}
			os.Chtimes(f, at, at)
		}
	}
	// a forged meta naming another request id is not trusted
	forged := "req_00000000000000000000000000000006"
	meta, _ := json.Marshal(TaskMeta{RequestID: "req_00000000000000000000000000000001", Type: "pkg-plan"})
	os.WriteFile(filepath.Join(state, forged+".json"), meta, 0o640)
	old := now.Add(-25 * time.Hour)
	os.Chtimes(filepath.Join(state, forged+".json"), old, old)

	pruneOldTasks()
	gone := map[string]bool{tasks[0].rid: true, tasks[3].rid: true}
	for _, tk := range tasks {
		for _, f := range files(tk.rid) {
			_, err := os.Stat(f)
			if gone[tk.rid] != (err != nil) {
				t.Errorf("%s (%s, %s old): present=%v", filepath.Base(f), tk.typ, tk.age, err == nil)
			}
		}
	}
	if _, err := os.Stat(filepath.Join(state, forged+".json")); err != nil {
		t.Error("a meta whose request id is not its own must not be read as a plan")
	}
}
