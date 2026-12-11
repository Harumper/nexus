// Package lynisreport keeps the lines of /var/log/lynis-report.dat the agent
// sends to the backend (LYNIS-AGENT): a FIXED set of keys, the lines kept
// verbatim — never interpreted here. The backend parses them
// (backend/src/services/lynis-findings.ts), so a change in Lynis' format no
// longer needs a new agent. Used by the transient task (privhelper, as root)
// and by the agent's fallback path.
package lynisreport

import (
	"bufio"
	"bytes"
	"strings"
)

// Path is where Lynis writes its report (fixed by Lynis).
const Path = "/var/log/lynis-report.dat"

const (
	// MaxReportBytes caps what is read of the report (a real one is ~50 KiB).
	MaxReportBytes = 8 << 20
	maxLineBytes   = 64 << 10
	maxLines       = 5000
)

// exactKeys / prefixKeys: the keys sent. `tests_*` and `report_datetime_*` by
// prefix; everything else by exact name. firewall_active / firewall_empty_ruleset
// feed the Security tab's firewall line (they were already read before).
var exactKeys = map[string]bool{
	"warning[]":              true,
	"suggestion[]":           true,
	"details[]":              true,
	"vulnerable_package[]":   true,
	"exception_event[]":      true,
	"manual_event[]":         true,
	"hardening_index":        true,
	"lynis_version":          true,
	"os_fullname":            true,
	"firewall_active":        true,
	"firewall_empty_ruleset": true,
}

var prefixKeys = []string{"report_datetime_", "tests_"}

// Keep reports whether a report key is sent (pure; tested).
func Keep(key string) bool {
	if exactKeys[key] {
		return true
	}
	for _, p := range prefixKeys {
		if strings.HasPrefix(key, p) && len(key) > len(p) && validKeyChars(key) {
			return true
		}
	}
	return false
}

func validKeyChars(k string) bool {
	for _, r := range k {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_' || r == '[' || r == ']') {
			return false
		}
	}
	return true
}

// Filter returns the kept lines, verbatim (trailing CR/space trimmed), capped
// in count and length. Comments, blank lines and other keys are dropped.
func Filter(data []byte) []string {
	out := []string{}
	sc := bufio.NewScanner(bytes.NewReader(data))
	sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
	for sc.Scan() {
		line := strings.TrimRight(sc.Text(), " \t\r")
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		eq := strings.IndexByte(line, '=')
		if eq <= 0 || !Keep(line[:eq]) {
			continue
		}
		if len(line) > maxLineBytes {
			line = line[:maxLineBytes]
		}
		out = append(out, line)
		if len(out) >= maxLines {
			break
		}
	}
	return out
}
