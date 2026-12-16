const API_BASE = "/api";

/** BUGS-R0 1a — Keycloak session hooks (services/kc-session.ts). */
export interface ApiAuthSession {
  ensureFresh(): Promise<void>;
  recover(staleToken: string | null): Promise<boolean>;
}

class ApiClient {
  private token: string | null = null;
  private onUnauthorized: (() => void) | null = null;
  private authSession: ApiAuthSession | null = null;

  setToken(token: string | null) {
    this.token = token;
  }

  /**
   * Auth headers for the few raw fetch() calls that bypass request() (streams,
   * pages that predate the client). Keycloak: the SDK token as Bearer. Local
   * auth: EMPTY — the httpOnly cookie is sent automatically on same-origin
   * requests. Never `Bearer null`: an explicit (invalid) Bearer wins over the
   * cookie on the backend, so it would 401 a valid local session (INSTALL-2a).
   */
  authHeaders(): Record<string, string> {
    return this.token ? { Authorization: `Bearer ${this.token}` } : {};
  }

  /** Register a callback triggered on 401 responses (token expired/invalid) — LOCAL auth only. */
  setOnUnauthorized(callback: () => void) {
    this.onUnauthorized = callback;
  }

  /**
   * Keycloak auth (BUGS-R0 1a): the token is refreshed before each call if it
   * expires within 30 s, and a 401 forces ONE refresh then ONE retry — it never
   * logs out (only a refresh REFUSED by Keycloak ends the session, handled by
   * the session itself). null = local auth.
   */
  setAuthSession(session: ApiAuthSession | null) {
    this.authSession = session;
  }

  private async request<T>(
    path: string,
    options: RequestInit = {},
    retried = false
  ): Promise<T> {
    if (this.authSession) {
      await this.authSession.ensureFresh();
    }
    const sentToken = this.token;

    const headers: Record<string, string> = {
      ...((options.headers as Record<string, string>) || {}),
    };

    // Don't send Content-Type if there's no body (e.g. DELETE, GET)
    // Fastify rejects requests with Content-Type: application/json + empty body
    if (options.body != null) {
      headers["Content-Type"] = "application/json";
    }

    // Explicit token (Keycloak SDK provides the token via setToken). For
    // local auth, the httpOnly cookie is sent automatically via
    // credentials: "include" and this header stays empty.
    if (this.token) {
      headers["Authorization"] = `Bearer ${this.token}`;
    }

    const response = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers,
      // Includes cookies (notably nexus_token httpOnly after local login).
      credentials: "include",
    });

    if (!response.ok) {
      if (response.status === 401 && this.authSession) {
        // Keycloak: the token was refused (expired while the tab slept, clock
        // skew…). One forced refresh — shared with the other tabs — then one retry.
        if (!retried && (await this.authSession.recover(sentToken))) {
          return this.request<T>(path, options, true);
        }
      } else if (response.status === 401 && !path.startsWith("/auth/")) {
        // LOCAL auth: 401 on a protected endpoint = expired session → force logout.
        // We exempt /auth/* (login, me, logout) to avoid a loop:
        // at boot, /me can return 401 if not logged in, which is legitimate
        // (the useAuth hook handles this by simply staying unauthenticated).
        this.onUnauthorized?.();
      }
      const error = await response.json().catch(() => ({ error: response.statusText }));
      throw new ApiError(response.status, error.error || "Unknown error", error);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return response.json();
  }

  // Auth
  async login(username: string, password: string) {
    return this.request<{ token: string; user: import("../types").User }>(
      "/auth/login",
      {
        method: "POST",
        body: JSON.stringify({ username, password }),
      }
    );
  }

  async me() {
    return this.request<import("../types").User>("/auth/me");
  }

  async logout() {
    return this.request<{ success: boolean }>("/auth/logout", { method: "POST" });
  }

  // Machines
  async getMachines() {
    return this.request<import("../types").Machine[]>("/machines");
  }

  async getMachine(id: string) {
    return this.request<import("../types").Machine>(`/machines/${id}`);
  }

  // INSTALL-4a — can the wizard generate install commands (AGENT_BACKEND_URL usable)?
  async getInstallReadiness() {
    return this.request<import("../types").InstallReadiness>("/machines/install-readiness");
  }

  async createMachine(name: string) {
    return this.request<import("../types").CreateMachineResponse>("/machines", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
  }

  async updateMachine(id: string, fields: { name?: string; sshUser?: string | null; isCritical?: boolean }) {
    return this.request<{ id: string; name: string; sshUser: string | null; isCritical: boolean; type: string }>(
      `/machines/${id}`,
      {
        method: "PATCH",
        body: JSON.stringify(fields),
      }
    );
  }

  async deleteMachine(id: string) {
    return this.request<void>(`/machines/${id}`, { method: "DELETE" });
  }

  async upgradeAgent(id: string) {
    return this.request<{ success: boolean; message: string; request_id?: string; currentVersion?: string }>(
      `/machines/${id}/agent/upgrade`,
      { method: "POST" }
    );
  }

  async agentStatus(id: string) {
    return this.request<{
      currentVersion: string | null;
      currentSha: string | null;
      targetSha: string | null;
      targetAvailable: boolean;
      upToDate: boolean | null;
      updateAvailable: boolean;
      upgrading: boolean;
    }>(`/machines/${id}/agent-status`);
  }

  // System control (reboot, services)
  async rebootMachine(id: string) {
    return this.request<{ success: boolean; request_id: string }>(
      `/machines/${id}/actions`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "system.reboot", params: {} }),
      }
    );
  }

  async listServices(id: string) {
    return this.request<{ success: boolean; data: { services: any[]; count: number } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({
          action_id: "system.services_list",
          params: {},
          timeout: 15000,
        }),
      }
    );
  }

  async serviceAction(id: string, service: string, action: "start" | "stop" | "restart" | "status") {
    return this.request<{ success: boolean; data: any }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({
          action_id: `system.service_${action}`,
          params: { service },
          timeout: 15000,
        }),
      }
    );
  }

  async getServiceLogs(id: string, service: string, lines = 100, since?: string) {
    const params: Record<string, unknown> = { service, lines };
    if (since) params.since = since;
    return this.request<{ success: boolean; data: { lines: string[]; count: number; truncated: boolean } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({
          action_id: "system.logs",
          params,
          timeout: 20000,
        }),
      }
    );
  }

  // Firewall
  async firewallStatus(id: string) {
    return this.request<{ success: boolean; data: { enabled: boolean; raw: string; pending: any[] } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "firewall.status", params: {}, timeout: 15000 }),
      }
    );
  }

  async firewallAllow(id: string, rule: string) {
    return this.request<{ success: boolean; data: { request_id: string; watchdog_expires_at: string } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "firewall.allow", params: { rule }, timeout: 20000 }),
      }
    );
  }

  async firewallDeny(id: string, rule: string) {
    return this.request<{ success: boolean; data: { request_id: string; watchdog_expires_at: string } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "firewall.deny", params: { rule }, timeout: 20000 }),
      }
    );
  }

  async firewallRuleRemove(id: string, number: number) {
    return this.request<{ success: boolean; data: { request_id: string; watchdog_expires_at: string } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "firewall.rule_remove", params: { number }, timeout: 20000 }),
      }
    );
  }

  async firewallEnable(id: string) {
    return this.request<{ success: boolean; data: { request_id: string; watchdog_expires_at: string } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "firewall.enable", params: {}, timeout: 20000 }),
      }
    );
  }

  async firewallDisable(id: string) {
    return this.request<{ success: boolean; data: { request_id: string; watchdog_expires_at: string } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "firewall.disable", params: {}, timeout: 20000 }),
      }
    );
  }

  async firewallConfirm(id: string, requestId: string) {
    return this.request<{ success: boolean; message: string }>(
      `/machines/${id}/firewall/confirm`,
      {
        method: "POST",
        body: JSON.stringify({ request_id: requestId }),
      }
    );
  }

  // Storage
  async storageLvmList(id: string) {
    return this.request<{
      success: boolean;
      data: { pvs: any[]; vgs: any[]; lvs: any[]; available: boolean };
    }>(`/machines/${id}/actions/sync`, {
      method: "POST",
      body: JSON.stringify({ action_id: "storage.lvm_list", params: {}, timeout: 15000 }),
    });
  }

  async storageBlockDevices(id: string) {
    return this.request<{ success: boolean; data: { devices: any[] } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "storage.block_devices", params: {}, timeout: 15000 }),
      }
    );
  }

  async storageFilesystemUsage(id: string) {
    return this.request<{ success: boolean; data: { filesystems: any[] } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "storage.filesystem_usage", params: {}, timeout: 15000 }),
      }
    );
  }

  // Scheduling (cron + timers)
  async cronList(id: string) {
    return this.request<{ success: boolean; data: { jobs: any[]; count: number } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "cron.list", params: {}, timeout: 15000 }),
      }
    );
  }

  async timerList(id: string) {
    return this.request<{ success: boolean; data: { timers: any[]; count: number } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "timer.list", params: {}, timeout: 15000 }),
      }
    );
  }

  async timerEnable(id: string, name: string) {
    return this.request<{ success: boolean; data: any }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "timer.enable", params: { name }, timeout: 15000 }),
      }
    );
  }

  async timerDisable(id: string, name: string) {
    return this.request<{ success: boolean; data: any }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "timer.disable", params: { name }, timeout: 15000 }),
      }
    );
  }

  // Linux users
  async listUsers(id: string) {
    return this.request<{ success: boolean; data: { users: any[]; count: number } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "user.list", params: {}, timeout: 15000 }),
      }
    );
  }

  async createUser(id: string, username: string, opts: { gecos?: string; sudo?: boolean } = {}) {
    return this.request<{ success: boolean; data: any }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({
          action_id: "user.create",
          params: { username, gecos: opts.gecos, sudo: opts.sudo || false },
          timeout: 15000,
        }),
      }
    );
  }

  async deleteUser(id: string, username: string) {
    return this.request<{ success: boolean; data: any }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({
          action_id: "user.delete",
          params: { username },
          timeout: 15000,
        }),
      }
    );
  }

  async updateUserSudo(id: string, username: string, sudo: boolean) {
    return this.request<{ success: boolean; data: any }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({
          action_id: "user.update_sudo",
          params: { username, sudo },
          timeout: 15000,
        }),
      }
    );
  }

  async listSshKeys(id: string, username: string) {
    return this.request<{ success: boolean; data: { keys: any[]; count: number } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({
          action_id: "sshkey.list",
          params: { username },
          timeout: 15000,
        }),
      }
    );
  }

  async addSshKey(id: string, username: string, key: string) {
    return this.request<{ success: boolean; data: any }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({
          action_id: "sshkey.add",
          params: { username, key },
          timeout: 15000,
        }),
      }
    );
  }

  async removeSshKey(id: string, username: string, fingerprint: string) {
    return this.request<{ success: boolean; data: any }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({
          action_id: "sshkey.remove",
          params: { username, fingerprint },
          timeout: 15000,
        }),
      }
    );
  }

  // Network / netplan
  async networkStatus(id: string) {
    return this.request<{ success: boolean; data: { addresses: any[]; routes: any[]; pending: any[] } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "network.status", params: {}, timeout: 15000 }),
      }
    );
  }

  async netplanGet(id: string) {
    return this.request<{ success: boolean; data: { dir: string; files: any[]; target_file: string } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "netplan.get", params: {}, timeout: 15000 }),
      }
    );
  }

  async netplanApply(id: string, content: string) {
    return this.request<{ success: boolean; data: { request_id: string; watchdog_expires_at: string } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({
          action_id: "netplan.apply",
          params: { content },
          timeout: 30000,
        }),
      }
    );
  }

  async netplanConfirm(id: string, requestId: string) {
    return this.request<{ success: boolean; message: string }>(
      `/machines/${id}/netplan/confirm`,
      {
        method: "POST",
        body: JSON.stringify({ request_id: requestId }),
      }
    );
  }

  // Package holds (apt-mark)
  async packageHoldsList(id: string) {
    return this.request<{ success: boolean; data: { holds: string[]; count: number } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "package.holds_list", params: {}, timeout: 15000 }),
      }
    );
  }

  async packageHold(id: string, name: string) {
    return this.request<{ success: boolean; data: any }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "package.hold", params: { name }, timeout: 15000 }),
      }
    );
  }

  async packageUnhold(id: string, name: string) {
    return this.request<{ success: boolean; data: any }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "package.unhold", params: { name }, timeout: 15000 }),
      }
    );
  }

  // PKG-SEARCH-2 — the machine's own apt (agent package.search / package.plan).
  // Search: every role. Plan: OPERATOR+ (it starts a read-only root task on the
  // machine), one per machine at a time, 10/min per user (429).
  async machinePackageSearch(machineId: string, q: string) {
    return this.request<{ success: boolean; data: import("./package-plan").PackageSearchResponse }>(
      `/machines/${machineId}/packages/search?q=${encodeURIComponent(q)}`
    );
  }

  async machinePackagePlan(machineId: string, operation: "install" | "remove", name: string) {
    return this.request<{ success: boolean; data: import("./package-plan").PackagePlan }>(
      `/machines/${machineId}/packages/plan?operation=${operation}&package=${encodeURIComponent(name)}`
    );
  }

  // BUGS-R0 2c — package install / remove are apt TASKS (202 at once; the
  // outcome comes as `package.result` over WS). 409 TASK_RUNNING during an
  // update / a check / another install.
  async installPackage(machineId: string, name: string) {
    return this.request<{ success: boolean; task_id: string; request_id: string }>(`/machines/${machineId}/packages/install`, {
      method: "POST",
      body: JSON.stringify({ packages: [name] }),
    });
  }

  async removePackage(machineId: string, name: string) {
    return this.request<{ success: boolean; task_id: string; request_id: string }>(`/machines/${machineId}/packages/remove`, {
      method: "POST",
      body: JSON.stringify({ packages: [name] }),
    });
  }

  async revokeMachine(id: string, reason?: string) {
    return this.request<{ success: boolean }>(`/machines/${id}/revoke`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    });
  }

  async reEnrollMachine(id: string) {
    return this.request<{
      enrollmentToken: string;
      backendPublicKey: string;
      expiresAt: string;
      bootstrap: import("../types").BootstrapArtifacts | null;
    }>(`/machines/${id}/re-enroll`, { method: "POST" });
  }

  // Metrics
  async getMetrics(machineId: string) {
    return this.request<import("../types").MetricsResponse>(
      `/machines/${machineId}/metrics`
    );
  }

  async getLatestMetrics(machineId: string) {
    return this.request<import("../types").Metric>(
      `/machines/${machineId}/metrics/latest`
    );
  }

  // Actions
  async dispatchAction(
    machineId: string,
    actionId: string,
    params?: Record<string, unknown>
  ) {
    return this.request<{ success: boolean; request_id: string }>(
      `/machines/${machineId}/actions`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: actionId, params }),
      }
    );
  }

  // Synchronous action (waits for the agent's response)
  async dispatchActionSync<T = any>(
    machineId: string,
    actionId: string,
    params?: Record<string, unknown>,
    timeout?: number
  ) {
    return this.request<{ success: boolean; data: T }>(
      `/machines/${machineId}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: actionId, params, timeout }),
      }
    );
  }

  // Tags
  async getTags() {
    return this.request<import("../types").Tag[]>("/tags");
  }

  async createTag(name: string, color: string) {
    return this.request<import("../types").Tag>("/tags", {
      method: "POST",
      body: JSON.stringify({ name, color }),
    });
  }

  async updateTag(id: string, data: { name?: string; color?: string }) {
    return this.request<import("../types").Tag>(`/tags/${id}`, {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  async deleteTag(id: string) {
    return this.request<void>(`/tags/${id}`, { method: "DELETE" });
  }

  // Active alerts (FIRING/ACKNOWLEDGED) — for machine/fleet badges
  async getActiveAlerts() {
    return this.request<Array<{
      id: string;
      ruleId: string;
      machineId: string;
      status: "FIRING" | "ACKNOWLEDGED";
      firedAt: string;
      details: { value?: number; threshold?: number } | null;
      rule: { name: string; severity: string; conditionType: string };
      machine: { id: string; name: string; hostname: string | null };
    }>>("/alerts/active");
  }

  // Alerts - test rule
  async testAlertRule(ruleId: string) {
    return this.request<{
      success: boolean;
      total: number;
      ok: number;
      failed: number;
      results: Array<{ type: string; success: boolean; error?: string }>;
    }>(`/alerts/rules/${ruleId}/test`, { method: "POST" });
  }

  // Server build info (RELEASE-R1) — authenticated, any role
  async getVersion() {
    return this.request<{
      version: string;
      agentVersion: string | null;
      minAgentVersion: string;
      protocolVersion: number;
    }>("/version");
  }

  // Integrations - Nautilus
  async getNautilusConfig() {
    return this.request<{ enabled: boolean; url: string; tokenConfigured: boolean }>(
      "/integrations/nautilus/config"
    );
  }

  async updateNautilusConfig(cfg: { enabled?: boolean; url?: string; token?: string | null }) {
    return this.request<{ enabled: boolean; url: string; tokenConfigured: boolean }>(
      "/integrations/nautilus/config",
      {
        method: "PUT",
        body: JSON.stringify(cfg),
      }
    );
  }

  async testNautilus() {
    return this.request<{
      success: boolean;
      servers?: number;
      activeServers?: number;
      containers?: number;
      durationMs?: number;
      error?: string;
    }>("/integrations/nautilus/test", { method: "POST" });
  }

  async getNautilusSnapshot() {
    return this.request<{
      scrapedAt: string;
      scrapeDurationMs: number;
      servers: any[];
      containers: any[];
      meta: { totalServers: number; activeServers: number; scrapeSuccess: boolean };
    }>("/integrations/nautilus/snapshot");
  }

  // BUGS-R0 2e — health / certificate signals as last known by the backend (no agent call).
  async machineSignals(id: string) {
    return this.request<import("./attention-policy").KnownSignals>(`/machines/${id}/signals`);
  }

  // SSL scan
  async sslScan(id: string) {
    return this.request<{
      success: boolean;
      data: {
        certs: any[];
        count: number;
        min_days: number;
        expiring_soon: any[];
      };
    }>(`/machines/${id}/actions/sync`, {
      method: "POST",
      body: JSON.stringify({ action_id: "ssl.scan", params: {}, timeout: 30000 }),
    });
  }

  // ── Security posture (Lynis hardening audit) ────
  // ASYNCHRONOUS dispatch of the Lynis audit: returns the request_id immediately (no
  // HTTP wait — avoids 504s behind the proxy). Progress and the
  // result arrive via WebSocket (security.audit.progress / .result), and the
  // summary is persisted on the backend for history.
  async securityAudit(id: string) {
    return this.request<{ success: boolean; request_id: string; task_id: string }>(
      `/machines/${id}/security/audit`,
      { method: "POST" }
    );
  }

  // BUGS-R0 2c — a machine's long tasks as the backend followed them (no agent call).
  async currentTask(id: string, kind: string) {
    return this.request<{ task: import("../types").MachineTaskView | null }>(
      `/machines/${id}/tasks/current?kind=${encodeURIComponent(kind)}`
    );
  }

  // LYNIS-UX-1 — the last successful audit's findings, normalized by the backend.
  async securityFindings(machineId: string) {
    return this.request<import("./lynis-remediation").FindingsResponse>(`/machines/${machineId}/security/findings`);
  }

  // LYNIS-UX-3 — the fleet's security posture (database only, no agent call).
  async securityFleet() {
    return this.request<import("./security-fleet").FleetView>(`/security/fleet`);
  }

  // LYNIS-UX-4 — scheduled audits: a machine's own (OPERATOR), a group's (ADMIN).
  async getAuditSchedule(machineId: string) {
    return this.request<{ own: (import("../components/AuditScheduleCard").ScheduleValue & { id: string }) | null; effective: import("./security-fleet").ScheduleSummary | null }>(`/machines/${machineId}/security/schedule`);
  }

  async putAuditSchedule(machineId: string, body: import("../components/AuditScheduleCard").ScheduleValue) {
    return this.request<{ own: unknown }>(`/machines/${machineId}/security/schedule`, { method: "PUT", body: JSON.stringify(body) });
  }

  async deleteAuditSchedule(machineId: string) {
    return this.request<{ success: boolean }>(`/machines/${machineId}/security/schedule`, { method: "DELETE" });
  }

  async groupAuditSchedules() {
    return this.request<{ groups: Array<{ id: string; name: string; type: string; auditSchedule: (import("../components/AuditScheduleCard").ScheduleValue & { id: string }) | null; _count: { members: number } }> }>(`/security/schedules`);
  }

  async putGroupAuditSchedule(groupId: string, body: import("../components/AuditScheduleCard").ScheduleValue) {
    return this.request<{ schedule: unknown }>(`/groups/${encodeURIComponent(groupId)}/security/schedule`, { method: "PUT", body: JSON.stringify(body) });
  }

  async deleteGroupAuditSchedule(groupId: string) {
    return this.request<{ success: boolean }>(`/groups/${encodeURIComponent(groupId)}/security/schedule`, { method: "DELETE" });
  }

  // LYNIS-UX-2 — accept a finding on a machine (OPERATOR / ADMIN), revoke it.
  async acceptFinding(machineId: string, body: { testId: string; key: string | null; status: "ACCEPTED" | "NOT_APPLICABLE"; reason: string }) {
    return this.request<{ acceptance: import("./lynis-remediation").AcceptanceView }>(`/machines/${machineId}/security/acceptances`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  async revokeFindingAcceptance(machineId: string, acceptanceId: string) {
    return this.request<{ acceptance: unknown }>(`/machines/${machineId}/security/acceptances/${encodeURIComponent(acceptanceId)}`, { method: "DELETE" });
  }

  async latestTask(id: string, kind: string, status: "succeeded" | "finished" = "succeeded") {
    return this.request<{ task: import("../types").MachineTaskView | null }>(
      `/machines/${id}/tasks/latest?kind=${encodeURIComponent(kind)}&status=${status}`
    );
  }

  // BUGS-R0 2c-2 — apt tasks: the list check and the system update (202; the
  // outcome comes over WS: updates.check.result / update.result).
  async updatesCheck(id: string) {
    return this.request<{ success: boolean; task_id: string; request_id: string }>(`/machines/${id}/updates/check`, {
      method: "POST",
    });
  }

  // UPD-2d — apt diagnosis (read-only) and repair (one fixed operation); the
  // outcome comes over WS (apt.diagnose.result / apt.repair.result).
  async aptDiagnose(id: string) {
    return this.request<{ success: boolean; task_id: string; request_id: string }>(`/machines/${id}/apt/diagnose`, { method: "POST" });
  }

  // UPD-2e — what needrestart said and why a reboot is required; restart of
  // chosen services (a task: outcome over WS services.restart.result).
  async getNeedRestart(id: string) {
    return this.request<import("./needrestart").NeedRestartView>(`/machines/${id}/needrestart`);
  }

  async restartOutdatedServices(id: string, units: string[]) {
    return this.request<{ success: boolean; task_id: string; request_id: string }>(`/machines/${id}/services/restart-outdated`, {
      method: "POST",
      body: JSON.stringify({ units }),
    });
  }

  /** fix-broken: `remove` = the removals shown in the confirmation (the agent refuses any other). */
  async aptRepair(id: string, operation: import("./apt-maintenance").AptRepairOperation, remove?: string[]) {
    return this.request<{ success: boolean; task_id: string; request_id: string }>(`/machines/${id}/apt/repair`, {
      method: "POST",
      body: JSON.stringify(operation === "fix-broken" ? { operation, remove: remove ?? [] } : { operation }),
    });
  }

  async updatesApply(id: string, securityOnly: boolean) {
    return this.request<{ success: boolean; task_id: string; request_id: string }>(`/machines/${id}/updates/apply`, {
      method: "POST",
      body: JSON.stringify({ security_only: securityOnly }),
    });
  }

  async securityScans(id: string, limit = 50) {
    return this.request<{ scans: import("../types").SecurityScanPoint[]; trend?: { status: import("../types").ComparisonStatusView; delta: number | null } }>(
      `/machines/${id}/security/scans?limit=${limit}`
    );
  }

  // BUGS-R0 2b — the known Lynis state (no agent call), "Check again", install.
  async lynisState(id: string) {
    return this.request<{ state: import("../types").LynisToolState | null }>(`/machines/${id}/security/lynis`);
  }

  async lynisRecheck(id: string) {
    return this.request<{ state: import("../types").LynisToolState }>(`/machines/${id}/security/lynis/recheck`, {
      method: "POST",
    });
  }

  async lynisInstall(id: string) {
    return this.request<{ success: boolean; operation_id: string }>(`/machines/${id}/security/lynis/install`, {
      method: "POST",
    });
  }

  // BUGS-R0 3b — a specialized installer (fail2ban, unattended-upgrades, Fluent
  // Bit, node exporter install / removal): a TOOL_INSTALL task under the apt
  // lock, started through the async route; the screen follows it
  // (hooks/useToolTask.ts) — 409 TASK_RUNNING while another apt task runs.
  async startToolAction(id: string, actionId: string, params: Record<string, unknown> = {}) {
    return this.request<{ success: boolean; request_id: string; task_id: string }>(`/machines/${id}/actions`, {
      method: "POST",
      body: JSON.stringify({ action_id: actionId, params }),
    });
  }

  async setLoginBanner(id: string, text?: string) {
    return this.request<{ success: boolean; data: { login_banner_set: boolean } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({
          action_id: "security.set_login_banner",
          params: text != null ? { text } : {},
          timeout: 30000,
        }),
      }
    );
  }

  async disableCoreDumps(id: string) {
    return this.request<{ success: boolean; data: { core_dumps_disabled: boolean } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "security.disable_core_dumps", params: {}, timeout: 30000 }),
      }
    );
  }

  async hardenLoginDefs(id: string) {
    return this.request<{ success: boolean; data: { login_defs_hardened: boolean } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "security.harden_login_defs", params: {}, timeout: 30000 }),
      }
    );
  }

  async hardenSysctlNetwork(id: string) {
    return this.request<{ success: boolean; data: { sysctl_network_hardened: boolean } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "security.harden_sysctl_network", params: {}, timeout: 30000 }),
      }
    );
  }

  // ── Log shipping (journald → Loki via Fluent Bit) ──

  async logShippingStatus(id: string) {
    return this.request<{ success: boolean; data: import("../types").LogShippingStatus }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "logs.shipping_status", params: {}, timeout: 15000 }),
      }
    );
  }

  // Points Fluent Bit at Loki. dryRun=true returns the rendered config without
  // applying anything.
  async configureLogShipping(
    id: string,
    params: { loki_host: string; loki_port: string; tls: boolean; tenant?: string },
    dryRun = false
  ) {
    return this.request<{
      success: boolean;
      data: {
        configured?: boolean;
        config_path?: string;
        loki?: string;
        active?: boolean;
        dry_run?: boolean;
        content?: string;
      };
    }>(`/machines/${id}/actions/sync`, {
      method: "POST",
      body: JSON.stringify({
        action_id: "logs.configure_shipping",
        params: { ...params, dry_run: dryRun },
        timeout: 60000,
      }),
    });
  }

  async disableLogShipping(id: string) {
    return this.request<{ success: boolean; data: { disabled: boolean; service_active: boolean } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "logs.disable_shipping", params: {}, timeout: 60000 }),
      }
    );
  }

  // Generic preview (dry-run) of a remediation: returns the files/directives
  // that would be written, without applying anything.
  async remediationPreview(id: string, actionId: string, extra?: Record<string, unknown>) {
    const res = await this.request<{
      success: boolean;
      // Two possible shapes on the agent side:
      //  - dryRunChanges (auto-updates/core-dumps/login.defs) → { changes, note }
      //  - sshd.harden dry-run → { dropin, content, watchdog_expires_in }
      data: {
        changes?: { path: string; content: string }[];
        note?: string;
        dropin?: string;
        content?: string;
      };
    }>(`/machines/${id}/actions/sync`, {
      method: "POST",
      body: JSON.stringify({ action_id: actionId, params: { ...(extra ?? {}), dry_run: true }, timeout: 15000 }),
    });

    const d = res.data;
    const changes =
      d.changes ??
      (d.dropin && d.content !== undefined ? [{ path: d.dropin, content: d.content }] : []);
    return { ...res, data: { changes, note: d.note } };
  }

  // SSH hardening with watchdog-revert (confirm within 120s or auto-revert).
  // LYNIS-AGENT — options: the "Harden SSH" screen's explicit choices (unchecked = Nexus' defaults).
  async sshdHarden(id: string, options?: import("./lynis-remediation").SshOptions) {
    return this.request<{ success: boolean; data: { request_id: string; watchdog_expires_at: string } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "sshd.harden", params: options ? { options } : {}, timeout: 30000 }),
      }
    );
  }

  async sshdConfirm(id: string, requestId: string) {
    return this.request<{ success: boolean; message: string }>(
      `/machines/${id}/sshd/confirm`,
      {
        method: "POST",
        body: JSON.stringify({ request_id: requestId }),
      }
    );
  }

  // Firewall assistant: lists listening sockets (read-only).
  async listeningServices(id: string) {
    return this.request<{ success: boolean; data: { services: import("../types").ListeningService[] } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "network.listening_services", params: {}, timeout: 15000 }),
      }
    );
  }

  // Applies a firewall policy (detected allows + enable) with a 60s watchdog.
  // Confirmation reuses firewallConfirm (request_id prefixed "firewall-").
  async firewallApplyPolicy(id: string, allow: string[]) {
    return this.request<{ success: boolean; data: { request_id: string; watchdog_expires_at: string; allowed: string[] } }>(
      `/machines/${id}/actions/sync`,
      {
        method: "POST",
        body: JSON.stringify({ action_id: "firewall.apply_policy", params: { allow }, timeout: 30000 }),
      }
    );
  }

  // ── Files (browser) ──────────────────────────────────────
  async fsList(id: string, path: string) {
    return this.request<{
      success: boolean;
      data: {
        path: string;
        entries: import("../types").FsEntry[];
        count: number;
        truncated: boolean;
        inbox: string;
      };
    }>(`/machines/${id}/actions/sync`, {
      method: "POST",
      body: JSON.stringify({ action_id: "fs.list", params: { path }, timeout: 15000 }),
    });
  }

  async fsRead(id: string, path: string) {
    return this.request<{
      success: boolean;
      data: {
        path: string;
        size: number;
        mtime: string;
        sha256: string;
        content_base64: string;
      };
    }>(`/machines/${id}/actions/sync`, {
      method: "POST",
      // Generous timeout: 50 MB in base64 ≈ 67 MB JSON on the wire
      body: JSON.stringify({ action_id: "fs.read", params: { path }, timeout: 60000 }),
    });
  }

  async fsUpload(id: string, filename: string, content_base64: string) {
    return this.request<{
      success: boolean;
      data: {
        path: string;
        filename: string;
        size: number;
        sha256: string;
        inbox: string;
      };
    }>(`/machines/${id}/actions/sync`, {
      method: "POST",
      body: JSON.stringify({ action_id: "fs.upload", params: { filename, content_base64 }, timeout: 60000 }),
    });
  }

  // Bulk dispatch
  async bulkDispatch(opts: {
    action_id: string;
    params?: Record<string, unknown>;
    machineIds?: string[];
    groupId?: string;
    mode?: "sync" | "fire";
    timeout?: number;
  }) {
    return this.request<{
      success: boolean;
      action_id: string;
      mode: string;
      summary: { total: number; success: number; failed: number; skipped: number };
      results: Array<{
        machineId: string;
        machineName: string;
        success: boolean;
        error?: string;
        data?: any;
        skipped?: boolean;
        /** BUGS-R0 2c-2 — a task-managed action: the task started on this machine. */
        taskId?: string;
        requestId?: string;
        code?: string;
        async?: boolean;
      }>;
    }>("/bulk/dispatch", {
      method: "POST",
      body: JSON.stringify(opts),
    });
  }

  // Fleet
  async getFleetSummary() {
    return this.request<any>("/fleet/summary");
  }

  async getFleetLive() {
    return this.request<{
      bucketSeconds: number;
      since: string;
      series: Array<{ timestamp: string; avgCpu: number; avgMemory: number }>;
    }>("/fleet/live");
  }

  // Settings
  async getSettings() {
    return this.request<import("../types").Setting[]>("/settings");
  }

  async updateSetting(key: string, value: any) {
    return this.request<import("../types").Setting>(`/settings/${key}`, {
      method: "PUT",
      body: JSON.stringify({ value }),
    });
  }

  // Sends a test email with the given SMTP config (validates before saving).
  async testSmtp(config: unknown) {
    return this.request<{ success: boolean; to: string }>("/settings/smtp/test", {
      method: "POST",
      body: JSON.stringify({ value: config }),
    });
  }

  // Generates a fresh webhook signing secret server-side and returns it.
  async regenerateWebhookSecret() {
    return this.request<import("../types").Setting>("/settings/webhook/regenerate", {
      method: "POST",
    });
  }
}

export class ApiError extends Error {
  // Machine-readable error code of the backend, when it sends one ({ code }).
  public code?: string;
  constructor(
    public status: number,
    message: string,
    public body: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = "ApiError";
    this.code = typeof body.code === "string" ? body.code : undefined;
  }
}

export const api = new ApiClient();
