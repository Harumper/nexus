package actions

import (
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"
)

// NUM-LOG — each log line goes out with the byte offset of its start; a line
// written in several pieces, with \r\n, or without its final newline keeps
// the offset of its first byte; following the same log again (an agent
// restart replays it from the start) gives the same offsets.
func TestFollowTask_LineOffsets(t *testing.T) {
	_, logs := taskDirs(t)
	unitActive = func(string) bool { return true }
	logPath := filepath.Join(logs, rid+".log")
	pieces := []string{
		"[nexus-task] run: apt-get install\n",
		"Reading package lists...\r\nBuild", // a line cut between two reads
		"ing dependency tree\n\n",           // + an empty line
		"Setting up htop (3.3.0)\n",
		"last line without newline",
	}
	type got struct {
		line string
		at   int64
	}
	follow := func(writeLive bool) []got {
		var mu sync.Mutex
		var lines []got
		if writeLive {
			os.WriteFile(logPath, nil, 0o644)
		}
		done := make(chan *TaskOutcome)
		go func() {
			done <- followTask(rid, func(l string, at int64) {
				mu.Lock()
				lines = append(lines, got{l, at})
				mu.Unlock()
			})
		}()
		if writeLive {
			for _, p := range pieces {
				f, _ := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0o644)
				f.WriteString(p)
				f.Close()
				time.Sleep(4 * taskPoll)
			}
		}
		writeJSON(t, filepath.Join(TaskStateDir, rid+".result.json"), TaskResult{Success: true})
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Fatal("followTask did not end")
		}
		os.Remove(filepath.Join(TaskStateDir, rid+".result.json"))
		mu.Lock()
		defer mu.Unlock()
		return lines
	}
	want := []got{
		{"[nexus-task] run: apt-get install", 0},
		{"Reading package lists...", 34},
		{"Building dependency tree", 60},
		{"", 85},
		{"Setting up htop (3.3.0)", 86},
		{"last line without newline", 110},
	}
	live := follow(true)
	if len(live) != len(want) {
		t.Fatalf("lines: %+v", live)
	}
	content, _ := os.ReadFile(logPath)
	for i, w := range want {
		if live[i] != w {
			t.Errorf("line %d: %+v, want %+v", i, live[i], w)
		}
		// the offset IS where the line starts in the file
		if string(content[w.at:w.at+int64(len(w.line))]) != w.line {
			t.Errorf("offset %d does not point at %q", w.at, w.line)
		}
	}
	// an agent restart: the whole log read again in one go — same offsets
	again := follow(false)
	if len(again) != len(want) {
		t.Fatalf("replay: %+v", again)
	}
	for i := range want {
		if again[i] != want[i] {
			t.Errorf("replayed line %d: %+v, want %+v", i, again[i], want[i])
		}
	}
}

// Lines the agent makes up carry no offset (heartbeat, "Done.").
func TestRunTask_MadeUpLinesHaveNoOffset(t *testing.T) {
	state, logs := taskDirs(t)
	launchTaskCmd = func(_, r string, _ []string) ([]byte, error) {
		os.WriteFile(filepath.Join(logs, r+".log"), []byte("[nexus-task] run: apt-get install\nok\n"), 0o644)
		writeJSON(t, filepath.Join(state, r+".result.json"), TaskResult{Success: true})
		return []byte("started"), nil
	}
	unitActive = func(string) bool { return true }
	var mu sync.Mutex
	offsets := map[string]int64{}
	OnTaskProgress = func(_, _, line string, _ int, at int64) {
		mu.Lock()
		offsets[line] = at
		mu.Unlock()
	}
	defer func() { OnTaskProgress = nil }()
	if _, err := RunTask(rid, "package.install", "pkg-install", []string{"htop"}); err != nil {
		t.Fatal(err)
	}
	if offsets["[nexus-task] run: apt-get install"] != 0 || offsets["ok"] != 34 || offsets["Done."] != NoOffset {
		t.Fatalf("offsets: %v", offsets)
	}
}

// Real task log (opt-in: NEXUS_REAL_NUMLOG=<request id> of a task already run
// by privhelper in a throwaway systemd container): followed twice — the second
// time as an agent restart would — same lines, same offsets, each offset
// pointing at its line in the file. Result in NEXUS_REAL_NUMLOG_OUT.
func TestFollowTask_RealLog(t *testing.T) {
	r := os.Getenv("NEXUS_REAL_NUMLOG")
	if r == "" {
		t.Skip("NEXUS_REAL_NUMLOG only (throwaway container)")
	}
	type got struct {
		line string
		at   int64
	}
	read := func() []got {
		var lines []got
		followTask(r, func(l string, at int64) { lines = append(lines, got{l, at}) })
		return lines
	}
	first, second := read(), read()
	content, _ := os.ReadFile(filepath.Join(TaskLogDir, r+".log"))
	bad := 0
	for i, g := range first {
		if i >= len(second) || second[i] != g {
			bad++
		}
		if g.at < 0 || g.at+int64(len(g.line)) > int64(len(content)) || string(content[g.at:g.at+int64(len(g.line))]) != g.line {
			bad++
		}
	}
	out := "LINES " + strconv.Itoa(len(first)) + " REPLAY " + strconv.Itoa(len(second)) + " BAD " + strconv.Itoa(bad) + " BYTES " + strconv.Itoa(len(content)) + "\n"
	for _, g := range first {
		out += strconv.FormatInt(g.at, 10) + "\t" + g.line + "\n"
	}
	if p := os.Getenv("NEXUS_REAL_NUMLOG_OUT"); p != "" {
		os.WriteFile(p, []byte(out), 0o644)
	}
	if bad > 0 || len(first) != len(second) || len(first) == 0 {
		t.Fatal(out)
	}
}
