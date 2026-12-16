import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkRoleForAction, ADMIN_NETCFG_ACTIONS, ADMIN_ONLY_ACTIONS } from "../../src/services/privileged-actions.js";
import { TASK_MANAGED_ACTIONS } from "../../src/services/machine-tasks.js";

// ADMIN-NETCFG — the machine's network and SSH access configuration (firewall,
// netplan, sshd hardening) is ADMIN, like the watchdog confirmation of each.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

describe("ADMIN-NETCFG", () => {
  it("the firewall mutations, netplan.apply and sshd.harden: ADMIN only", () => {
    expect([...ADMIN_NETCFG_ACTIONS].sort()).toEqual([
      "firewall.allow", "firewall.apply_policy", "firewall.deny", "firewall.disable",
      "firewall.enable", "firewall.rule_remove", "netplan.apply", "sshd.harden",
    ]);
    for (const a of ADMIN_NETCFG_ACTIONS) {
      expect(ADMIN_ONLY_ACTIONS.has(a), a).toBe(true);
      expect(checkRoleForAction(a, "OPERATOR").allowed, a).toBe(false);
      expect(checkRoleForAction(a, "READONLY").allowed, a).toBe(false);
      expect(checkRoleForAction(a, "ADMIN").allowed, a).toBe(true);
      expect(checkRoleForAction(a, undefined).allowed, a).toBe(true); // internal call
    }
    // the reads stay open to every role
    for (const a of ["firewall.status", "netplan.get", "network.listening_services"]) expect(checkRoleForAction(a, "READONLY").allowed, a).toBe(true);
    // what stays OPERATOR (see the recon): services, packages, the other hardenings
    // (user.delete and fail2ban: ADMIN-ACCESS, admin-access.test.ts)
    for (const a of ["system.service_restart", "package.install", "security.harden_sysctl_network", "security.harden_login_defs", "user.create"]) {
      expect(checkRoleForAction(a, "OPERATOR").allowed, a).toBe(true);
    }
  });

  it("consistent with the confirmation routes, ADMIN already", () => {
    expect(read("backend/src/routes/firewall.ts")).toMatch(/"\/api\/machines\/:id\/firewall\/confirm",\s*\{\s*preHandler: \[requireAdmin\]/);
    expect(read("backend/src/routes/network.ts")).toMatch(/"\/api\/machines\/:id\/netplan\/confirm",\s*\{\s*preHandler: \[requireAdmin\]/);
    expect(read("backend/src/routes/ssh.ts")).toMatch(/"\/api\/machines\/:id\/sshd\/confirm",\s*\{\s*preHandler: \[requireAdmin\]/);
  });

  it("every path goes through dispatchAction's role check (none is a task or a bulk action)", () => {
    for (const a of ADMIN_NETCFG_ACTIONS) expect(TASK_MANAGED_ACTIONS[a], a).toBeUndefined();
    const bulk = read("backend/src/routes/bulk.ts");
    for (const a of ADMIN_NETCFG_ACTIONS) expect(bulk, a).not.toContain(`"${a}"`);
  });

  it("listed as a behaviour change in the CHANGELOG", () => {
    expect(read("CHANGELOG.md")).toMatch(/Behaviour change[\s\S]{0,400}OPERATOR[\s\S]{0,400}firewall[\s\S]{0,200}netplan[\s\S]{0,200}sshd\.harden/);
  });
});
