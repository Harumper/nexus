export interface User {
  id: string;
  username: string;
  email: string;
  role: "ADMIN" | "OPERATOR" | "READONLY";
  lastLogin?: string;
  createdAt: string;
}

/**
 * UPD-2b — THE update count of a machine, computed by the backend
 * (services/update-count.ts) from its last list check: pending = what apt
 * would install now; deferred = phased / kept back / held, shown apart.
 */
export interface UpdateCounts {
  pending: number;
  security: number;
  deferred: number;
  listed: number;
}
export interface MachineUpdateCounts extends UpdateCounts {
  checkedAt: string;
}

export interface Machine {
  /** UPD-2b — last list check's counts (null = never checked). */
  updates?: MachineUpdateCounts | null;
  id: string;
  name: string;
  hostname: string | null;
  os: string | null;
  osVersion: string | null;
  arch: string | null;
  ipAddress: string | null;
  agentVersion: string | null;
  status: MachineStatus;
  sshUser: string | null;
  isCritical: boolean;
  sudoersHash?: string | null;
  sudoersOutdated?: boolean;
  expectedSudoersHash?: string;
  lastHeartbeat: string | null;
  lastMetrics: string | null;
  enrolledAt: string | null;
  createdAt: string;
  tags?: { tag: Tag }[];
  rebootRequired?: boolean;
  /** Live WebSocket presence. Can be false while status=ONLINE
   * during the backend's 90s anti-flapping grace period. */
  isConnected?: boolean;
  /** The running agent binary differs from the one served by the server. */
  agentUpdateAvailable?: boolean;
  /** RELEASE-R1: false = agent older than the server's minimum supported
   * version (every action refused except the agent update); null = unknown. */
  agentSupported?: boolean | null;
  /** Machine detail only: the server's minimum supported agent version. */
  minAgentVersion?: string;
}

export type MachineStatus =
  | "ENROLLMENT_PENDING"
  | "ONLINE"
  | "OFFLINE"
  | "DEGRADED"
  | "REVOKED";

export interface FsEntry {
  name: string;
  kind: "file" | "dir" | "symlink" | "device" | "pipe" | "socket" | "other";
  size: number;
  mode: string;
  mtime: string;
  denied?: boolean;
  symlink?: string;
}

export interface InstallStep {
  id: string;
  title: string;
  description: string;
  command: string;
}

export interface BootstrapArtifacts {
  installSteps: InstallStep[];
  installCommand: string;
  expiresAt: string;
  // INSTALL-4b — absent from servers that predate it
  installScript?: { sha256: string; version: string; releaseUrl: string | null; readmeUrl?: string };
  binaryKey?: "project" | "operator";
  // INSTALL-4d — how agents verify the server's certificate
  agentTls?: { mode: "pinned" | "public" | "untrusted" | "unreachable" | "plain"; detail?: string };
}

// INSTALL-4a — GET /api/machines/install-readiness
export type AgentUrlReason =
  | "unset"
  | "unparsable"
  | "credentials"
  | "query"
  | "not_https"
  | "loopback"
  | "placeholder";

export interface InstallReadiness {
  ready: boolean;
  reason?: AgentUrlReason;
  url?: string;
}

export interface CreateMachineResponse {
  id: string;
  name: string;
  enrollmentToken: string;
  backendPublicKey: string;
  expiresAt: string;
  bootstrap: BootstrapArtifacts | null;
}

export interface Metric {
  id: string;
  cpuPercent: number;
  memoryUsed: number;
  memoryTotal: number;
  memoryPercent: number;
  disks: DiskInfo[];
  network: any;
  loadAvg1: number | null;
  loadAvg5: number | null;
  loadAvg15: number | null;
  uptime: number | null;
  timestamp: string;
}

export interface DiskInfo {
  mountpoint: string;
  filesystem?: string;
  total: number;
  used: number;
  free: number;
  percent: number;
}

export interface LynisItem {
  id: string;
  text: string;
}

export interface SecurityScanPoint {
  hardeningIndex: number;
  warningCount: number;
  suggestionCount: number;
  fail2banActive: boolean;
  autoUpdatesActive: boolean;
  sshHardened: boolean;
  firewallActive: boolean;
  scannedAt: string;
  /** LYNIS-AGENT — how Lynis ran (absent from backends before it) */
  execution?: AuditExecutionView;
}

/** LYNIS-AGENT — backend AuditExecution (services/audit-baseline.ts). */
export type AuditExecutionView = "TRANSIENT" | "UNIT_FALLBACK" | "LEGACY_AGENT";
/** Why there is (no) comparison with a reference audit. */
export type ComparisonStatusView = "compared" | "fallback" | "method_changed" | "none";

export interface ListeningService {
  proto: string;
  address: string;
  port: string;
  process: string;
  exposed: boolean;
  is_ssh: boolean;
  docker_managed?: boolean;
}

// BUGS-R0 2c — a long task on a machine, as the backend followed it.
export interface MachineTaskView {
  id: string;
  kind: string;
  status: "RUNNING" | "SUCCEEDED" | "FAILED" | "EXPIRED";
  requestId: string;
  progress: number;
  startedAt: string;
  expiresAt: string;
  finishedAt: string | null;
  errorCode: string | null;
  error: string | null;
  /** The action's params (e.g. { packages: [...] } for a package task). */
  params?: unknown;
  log?: string[];
  result?: unknown;
}

export interface SecurityAuditResult {
  hardening_index: number; // -1 if not available
  lynis_version: string;
  warnings: LynisItem[];
  suggestions: LynisItem[];
  warning_count: number;
  suggestion_count: number;
  firewall_active: boolean;
  firewall_empty_ruleset: boolean;
  scan_date: string;
  lynis_installed_now: boolean;
  lynis_path: string;
  // State of the "1-click" remediations (Phase 2)
  fail2ban_installed: boolean;
  fail2ban_active: boolean;
  auto_updates_active: boolean;
  ssh_hardened: boolean;
  login_banner_set?: boolean;
  core_dumps_disabled?: boolean;
  login_defs_hardened?: boolean;
  sysctl_network_hardened?: boolean;
  /** LYNIS-AGENT — agent answer: "task" (transient task) | "agent-unit" (fallback inside the agent sandbox) | absent (agent ≤ 0.4.0) */
  execution?: string;
}

// logs.shipping_status → state of the Fluent Bit log shipper on a machine.
export interface LogShippingStatus {
  installed: boolean; // fluent-bit binary present
  config_present: boolean; // Nexus-managed config in place
  managed: boolean; // Nexus systemd drop-in in place
  service_active: boolean; // fluent-bit running
  health_ok: boolean; // local health endpoint (127.0.0.1:2020) answers 200
  http_port: number;
}

export interface MetricsResponse {
  machineId: string;
  range: string;
  // Present since the SQL downsampling: bucket size (s) and lower bound of
  // the window (ISO). Used for the frontend gap-fill (regular grid → visible holes)
  // and for the X axis time domain.
  bucketSeconds?: number;
  since?: string;
  count: number;
  metrics: Metric[];
}

export interface AuthState {
  user: User | null;
  token: string | null;
  isAuthenticated: boolean;
  provider: "local" | "keycloak" | null;
}

export interface AuthConfig {
  mode: "local" | "keycloak" | "both";
  local: boolean;
  keycloak: {
    url: string;
    realm: string;
    clientId: string;
  } | null;
  features?: {
    // SSH key / sudo management via the UI (disabled by default on the backend).
    userPrivilegeMgmt?: boolean;
  };
}

export interface Tag {
  id: string;
  name: string;
  color: string;
  createdAt: string;
  _count?: { machines: number };
}

export interface Setting {
  key: string;
  value: any;
  updatedAt: string;
}

// WebSocket dashboard messages
/** BUGS-R0 2b — last known state of Lynis on a machine (backend MachineTool). */
export interface LynisToolState {
  installed: boolean;
  version: string | null;
  path: string | null;
  /** The agent can run it (/usr/sbin/lynis or /usr/bin/lynis). */
  usable: boolean;
  source: "AUDIT" | "AUDIT_NOT_INSTALLED" | "INSTALL" | "REMOVE" | "RECHECK";
  detectedAt: string;
}

export interface WSDashboardMessage {
  type: string;
  machine_id?: string;
  data?: any;
}
