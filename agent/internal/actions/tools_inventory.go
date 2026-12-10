package actions

// BUGS-R0 2d — tool inventory: which tools Nexus drives are installed, with
// their version (dpkg-query, no sudo). Declared by main.go at startup then
// whenever it changes; the backend feeds MachineTool with it (the Security tab
// no longer asks the agent).

import (
	"os/exec"
	"sort"
	"strings"
)

type ToolInfo struct {
	Installed bool   `json:"installed"`
	Version   string `json:"version,omitempty"`
	Path      string `json:"path,omitempty"`
}

type toolProbe struct {
	name  string
	pkg   string
	paths []string
}

var toolProbes = []toolProbe{
	{"lynis", "lynis", lynisPaths},
	{"fail2ban", "fail2ban", []string{"/usr/bin/fail2ban-client"}},
	{"node_exporter", "prometheus-node-exporter", []string{nodeExporterBinary}},
	{"unattended_upgrades", "unattended-upgrades", []string{"/usr/bin/unattended-upgrade", "/usr/bin/unattended-upgrades"}},
	{"fluent_bit", "fluent-bit", []string{fluentBitBinary}},
	{"needrestart", "needrestart", []string{"/usr/sbin/needrestart"}},
}

var dpkgVersion = func(pkg string) string {
	out, err := exec.Command("/usr/bin/dpkg-query", "-W", "-f=${Status}|${Version}", pkg).Output()
	if err != nil {
		return ""
	}
	st, ver, ok := strings.Cut(string(out), "|")
	if !ok || !strings.HasSuffix(strings.TrimSpace(st), " installed") {
		return ""
	}
	return strings.TrimSpace(ver)
}

// ToolsInventory: present = the binary exists (installed by hand counts too).
func ToolsInventory() map[string]ToolInfo {
	inv := map[string]ToolInfo{}
	for _, p := range toolProbes {
		ti := ToolInfo{}
		for _, path := range p.paths {
			if fileExists(path) {
				ti.Installed, ti.Path = true, path
				break
			}
		}
		if ti.Installed {
			ti.Version = dpkgVersion(p.pkg)
		}
		inv[p.name] = ti
	}
	return inv
}

// InventoryKey: a stable fingerprint, to send only on change.
func InventoryKey(inv map[string]ToolInfo) string {
	names := make([]string, 0, len(inv))
	for n := range inv {
		names = append(names, n)
	}
	sort.Strings(names)
	var b strings.Builder
	for _, n := range names {
		t := inv[n]
		b.WriteString(n + "=" + map[bool]string{true: "1", false: "0"}[t.Installed] + ":" + t.Version + ":" + t.Path + ";")
	}
	return b.String()
}
