package actions

import (
	"fmt"
)

func init() {
	Register(&InstallNodeExporterAction{})
	Register(&NodeExporterStatusAction{})
	Register(&UninstallNodeExporterAction{})
}

// ═══════════════════════════════════════════════════════════════
// Prometheus node-exporter — install / status / uninstall.
//
// Nexus does not store or graph long-term system metrics itself (that is
// Prometheus/Grafana). This installs the standard Debian/Ubuntu
// `prometheus-node-exporter` package (listens on :9100) so the monitoring stack
// can scrape detailed per-host system metrics. Target discovery is served by the
// backend http_sd endpoint. No third-party repo/GPG pinning is needed (unlike
// fluent-bit): the distro package is current and maintained.
//
// Security wiring reused as-is: package install/remove goes through the compiled
// privhelper `pkg` (validated names, fixed argv), and service control through
// privhelper `svc` (deny-list of protected units; node-exporter is not
// protected) — both covered by the existing `nexus-agent privhelper *` sudoers
// line, so this file adds NO new sudoers line.
// ═══════════════════════════════════════════════════════════════

const (
	nodeExporterBinary  = "/usr/bin/prometheus-node-exporter"
	nodeExporterService = "prometheus-node-exporter"
	nodeExporterPackage = "prometheus-node-exporter"
	nodeExporterPort    = 9100
)

func nodeExporterState() map[string]interface{} {
	return map[string]interface{}{
		"installed": fileExists(nodeExporterBinary),
		"active":    systemctlActive(nodeExporterService),
		"port":      nodeExporterPort,
	}
}

// ── monitoring.install_node_exporter (mutation) ──
type InstallNodeExporterAction struct{}

func (a *InstallNodeExporterAction) ID() string                              { return "monitoring.install_node_exporter" }
func (a *InstallNodeExporterAction) Capability() string                      { return "monitoring" }
func (a *InstallNodeExporterAction) Validate(_ map[string]interface{}) error { return nil }

func (a *InstallNodeExporterAction) Execute(params map[string]interface{}) (interface{}, error) {
	return a.ExecuteRequest("", params)
}

// BUGS-R0 3b — apt update + install (if absent) + enable + start in a
// transient unit (privhelper task install_node_exporter, fixed steps).
func (a *InstallNodeExporterAction) ExecuteRequest(rid string, _ map[string]interface{}) (interface{}, error) {
	if !fileExists(nodeExporterBinary) {
		distroID := osReleaseField("ID")
		if distroID != "ubuntu" && distroID != "debian" {
			return nil, fmt.Errorf("auto-install supports ubuntu/debian only (got ID=%q) — install prometheus-node-exporter manually", distroID)
		}
	}
	o, err := RunTask(rid, a.ID(), "install_node_exporter", nil)
	if err != nil {
		return nil, err
	}
	return buildTaskAnswer(TaskMeta{Type: "install_node_exporter"}, o)
}

// ── monitoring.node_exporter_status (read-only) ──
type NodeExporterStatusAction struct{}

func (a *NodeExporterStatusAction) ID() string                              { return "monitoring.node_exporter_status" }
func (a *NodeExporterStatusAction) Capability() string                      { return "monitoring" }
func (a *NodeExporterStatusAction) Validate(_ map[string]interface{}) error { return nil }

func (a *NodeExporterStatusAction) Execute(_ map[string]interface{}) (interface{}, error) {
	return nodeExporterState(), nil
}

// ── monitoring.uninstall_node_exporter (mutation) ──
type UninstallNodeExporterAction struct{}

func (a *UninstallNodeExporterAction) ID() string                              { return "monitoring.uninstall_node_exporter" }
func (a *UninstallNodeExporterAction) Capability() string                      { return "monitoring" }
func (a *UninstallNodeExporterAction) Validate(_ map[string]interface{}) error { return nil }

func (a *UninstallNodeExporterAction) Execute(params map[string]interface{}) (interface{}, error) {
	return a.ExecuteRequest("", params)
}

// 2d — stop/disable through privhelper svc, then apt-get remove in a
// transient unit (privhelper task pkg-remove, under the backend's apt lock):
// dpkg never runs inside the agent's sandbox.
func (a *UninstallNodeExporterAction) ExecuteRequest(rid string, _ map[string]interface{}) (interface{}, error) {
	_ = sudoRun(nexusAgentBin, "privhelper", "svc", "disable", nodeExporterService)
	_ = sudoRun(nexusAgentBin, "privhelper", "svc", "stop", nodeExporterService)
	o, err := RunTask(rid, a.ID(), "pkg-remove", []string{nodeExporterPackage})
	if err != nil {
		return nil, err
	}
	return nodeExporterRemoveAnswer(o)
}

func nodeExporterRemoveAnswer(o *TaskOutcome) (interface{}, error) {
	return failIfNot(o, "node exporter remove", taskData(o, map[string]interface{}{
		"installed": fileExists(nodeExporterBinary), "packages": []string{nodeExporterPackage},
	}))
}
