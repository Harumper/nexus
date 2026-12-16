// Additional protections for critical machines (Machine.isCritical flag).
// Blocks actions that could make the machine inaccessible.

// Services whose stop would break Nexus or critical production.
const CRITICAL_SERVICES = new Set([
  "docker",
  "docker.service",
  "containerd",
  "containerd.service",
  "nginx",
  "nginx.service",
  "traefik",
  "traefik.service",
  "postgresql",
  "postgresql.service",
  "ssh",
  "sshd",
  "ssh.service",
  "sshd.service",
  "keycloak",
  "keycloak.service",
]);

// Packages whose removal would break the machine or Nexus.
const CRITICAL_PACKAGES = new Set([
  "docker-ce",
  "docker-ce-cli",
  "docker.io",
  "containerd.io",
  "containerd",
  "nginx",
  "nginx-full",
  "nginx-core",
  "postgresql",
  "postgresql-client",
  "openssh-server",
  "openssh-client",
  "systemd",
  "sudo",
  "apt",
]);

/**
 * SEC-CRIT — what the critical-machine protection does for an action. Every
 * action that runs as a task (backend task-managed / apt-locked, agent
 * transient task) or that bulk dispatch accepts MUST be declared here
 * (sec-crit.test.ts fails otherwise): a new task type cannot slip through
 * unprotected by omission.
 *   blocked  : always refused on a critical machine
 *   service  : refused when `params.service` names a critical unit
 *   services : refused when ONE of `params.units` is a critical unit (UPD-2e)
 *   packages : refused when ONE of the packages (`params.packages`, list or
 *              string — what the agent reads — and the legacy `params.name`)
 *              is or may match (apt pattern) a critical package
 *   none     : nothing to protect, with the reason
 */
export type CriticalRule =
  | { kind: "blocked" }
  | { kind: "service" }
  | { kind: "services" }
  | { kind: "packages" }
  | { kind: "none"; why: string };

export const CRITICAL_RULES: Readonly<Record<string, CriticalRule>> = {
  "system.reboot": { kind: "blocked" },
  "system.service_stop": { kind: "service" },
  "system.service_restart": { kind: "service" },
  "system.restart_outdated_services": { kind: "services" },
  "package.remove": { kind: "packages" },
  "system.service_start": { kind: "none", why: "starting a unit stops nothing" },
  "package.install": { kind: "none", why: "installs the named packages (apt may still remove a conflicting one: residual risk, see CHANGELOG SEC-CRIT)" },
  "package.hold": { kind: "none", why: "freezes a version, removes nothing" },
  "package.unhold": { kind: "none", why: "allows a version change, removes nothing" },
  "system.update": { kind: "none", why: "apt-get upgrade never removes a package" },
  "system.update_security": { kind: "none", why: "apt-get upgrade never removes a package" },
  "system.package_list": { kind: "none", why: "list check: apt-get update + simulation, installs or removes nothing" },
  "security.audit": { kind: "none", why: "read-only" },
  "network.listening_services": { kind: "none", why: "read-only" },
  "apt.diagnose": { kind: "none", why: "read-only" },
  "package.plan": { kind: "none", why: "simulation only (apt-get -s); a removal plan carries the isCritical refusal (package-search.ts)" },
  "apt.repair": {
    kind: "none",
    why: "configure / refresh-index remove nothing; fix-broken is simulated first and refused by the agent (any machine) if it would remove a critical package (UPD-2d)",
  },
  "security.harden_sysctl_network": { kind: "none", why: "fixed sysctl file, no service or package touched" },
  "security.disable_core_dumps": { kind: "none", why: "fixed sysctl/limits files" },
  "script.execute": { kind: "none", why: "ADMIN-only, opt-in per machine, signed script: the operator's own responsibility" },
  "monitoring.install_node_exporter": { kind: "none", why: "installs a fixed package" },
  "monitoring.uninstall_node_exporter": { kind: "none", why: "removes the fixed, non-critical prometheus-node-exporter" },
  "logs.install_shipper": { kind: "none", why: "installs a fixed package" },
  "logs.configure_shipping": { kind: "none", why: "writes the shipper's own config" },
  "logs.disable_shipping": { kind: "none", why: "stops the shipper's own fixed unit" },
  "security.harden_fail2ban": { kind: "none", why: "installs a fixed package" },
  "security.enable_auto_updates": { kind: "none", why: "installs a fixed package" },
  "agent.upgrade": { kind: "none", why: "signed agent binary, verified by the agent" },
};

export const CRITICAL_SERVICE_NAMES: ReadonlySet<string> = CRITICAL_SERVICES;
export const CRITICAL_PACKAGE_NAMES: ReadonlySet<string> = CRITICAL_PACKAGES;

export interface ProtectionCheckResult {
  allowed: boolean;
  reason?: string;
}

/**
 * The unit's base name, as systemd would act on it: `.service` / `.socket`
 * suffix and `@instance` dropped (`postgresql@16-main.service` stops PostgreSQL,
 * `ssh.socket` stops new SSH logins on socket-activated Ubuntu).
 */
export function serviceBase(unit: string): string {
  return unit.trim().toLowerCase().replace(/\.(service|socket)$/, "").replace(/@.*$/, "");
}

/**
 * The critical packages a `apt-get remove <name>` may remove. apt reads
 * `name:arch`, `name=version`, `name/release`, a trailing `-` (= remove) and,
 * when no package has that exact name, an UNANCHORED regular expression
 * (apt 2.8: `remove ssh.` removes openssh-server AND openssh-client) — so a
 * name with a regex character is matched against the list as apt would.
 */
export function criticalPackageHits(name: string): string[] {
  const n = name.trim().toLowerCase();
  const base = n.split(/[:=/]/)[0];
  const hits = new Set<string>();
  for (const cand of [base, base.replace(/[-+]$/, "")]) if (CRITICAL_PACKAGES.has(cand)) hits.add(cand);
  if (/[.?*+[\]^$|(){}\\]/.test(base)) {
    let re: RegExp | null = null;
    try {
      re = new RegExp(base);
    } catch {
      re = null; // apt would not parse it either: no package matched
    }
    if (re) for (const c of CRITICAL_PACKAGES) if (re.test(c)) hits.add(c);
  }
  return [...hits];
}

/** Every package name the action carries, in any shape the agent accepts. */
export function packageNamesOf(params?: Record<string, unknown>): string[] {
  const out: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) for (const x of v) if (typeof x === "string") out.push(x);
  };
  add(params?.packages);
  add(params?.name);
  return out;
}

/**
 * Checks whether an action can be executed on a critical machine.
 * If the machine is not critical, all actions are allowed.
 */
export function checkCriticalProtection(
  isCritical: boolean,
  actionId: string,
  params?: Record<string, unknown>
): ProtectionCheckResult {
  if (!isCritical) return { allowed: true };
  const rule = CRITICAL_RULES[actionId];
  if (!rule || rule.kind === "none") return { allowed: true };

  if (rule.kind === "blocked") {
    return {
      allowed: false,
      reason: `Action '${actionId}' is blocked on critical machines. Toggle isCritical=false if really needed.`,
    };
  }

  if (rule.kind === "service") {
    const service = typeof params?.service === "string" ? params.service : "";
    if (CRITICAL_SERVICES.has(serviceBase(service))) {
      return {
        allowed: false,
        reason: `Service '${service}' is critical on this machine. Use a non-critical machine or toggle isCritical=false.`,
      };
    }
    return { allowed: true };
  }

  if (rule.kind === "services") {
    const units = Array.isArray(params?.units) ? params.units.filter((u): u is string => typeof u === "string") : [];
    const critical = units.filter((u) => CRITICAL_SERVICES.has(serviceBase(u)));
    if (critical.length > 0) {
      return {
        allowed: false,
        reason: `Critical service(s) on this machine: ${critical.join(", ")}. Cannot be restarted while isCritical=true.`,
      };
    }
    return { allowed: true };
  }

  // packages: refused if ONE of them is (or may match) a critical package
  const blocked = packageNamesOf(params).flatMap((n) => criticalPackageHits(n).map((h) => (h === n ? n : `${n} → ${h}`)));
  if (blocked.length > 0) {
    return {
      allowed: false,
      reason: `Critical package(s) on this machine: ${[...new Set(blocked)].join(", ")}. Cannot be removed while isCritical=true.`,
    };
  }
  return { allowed: true };
}
