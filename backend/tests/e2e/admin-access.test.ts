import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkRoleForAction, ADMIN_ACCESS_ACTIONS, ADMIN_ONLY_ACTIONS } from "../../src/services/privileged-actions.js";
import { APT_LOCKED_ACTIONS } from "../../src/services/machine-tasks.js";

// ADMIN-ACCESS — who can reach the machine over SSH: deleting a human account
// and fail2ban (its ban settings are the caller's) are ADMIN.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

describe("ADMIN-ACCESS", () => {
  it("user.delete and security.harden_fail2ban: ADMIN only", () => {
    expect([...ADMIN_ACCESS_ACTIONS].sort()).toEqual(["security.harden_fail2ban", "user.delete"]);
    for (const a of ADMIN_ACCESS_ACTIONS) {
      expect(ADMIN_ONLY_ACTIONS.has(a), a).toBe(true);
      expect(checkRoleForAction(a, "OPERATOR").allowed, a).toBe(false);
      expect(checkRoleForAction(a, "READONLY").allowed, a).toBe(false);
      expect(checkRoleForAction(a, "ADMIN").allowed, a).toBe(true);
    }
    // stays OPERATOR: an account without sudo (no password, no key), the other hardenings
    for (const a of ["user.create", "security.harden_sysctl_network", "security.harden_login_defs", "security.set_login_banner", "security.disable_core_dumps", "security.enable_auto_updates"]) {
      expect(checkRoleForAction(a, "OPERATOR").allowed, a).toBe(true);
    }
  });

  it("fail2ban is a locked task: its role check runs in dispatchAction BEFORE the task is kept", () => {
    expect(APT_LOCKED_ACTIONS.has("security.harden_fail2ban")).toBe(true);
    const locked = read("backend/src/services/locked-action.ts");
    expect(locked).toContain("const result = await deps.dispatch(machineId, action, user?.sub, user?.role, { requestId });");
    expect(read("backend/src/services/action-dispatcher.ts")).toContain("const roleCheck = checkRoleForAction(action.action_id, userRole);");
  });

  it("listed in the CHANGELOG's behaviour change", () => {
    expect(read("CHANGELOG.md")).toMatch(/Behaviour change[\s\S]{0,2000}`user\.delete`[\s\S]{0,400}`security\.harden_fail2ban`/);
  });
});
