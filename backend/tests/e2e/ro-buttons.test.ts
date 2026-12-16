import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { hasAdminRights, hasOperatorRights } from "../../../frontend/src/services/roles";
import { checkRoleForAction, ADMIN_ONLY_ACTIONS } from "../../src/services/privileged-actions.js";

// RO-BUTTONS — a screen shows only the actions the backend would accept for
// the user's role (display only: the backend stays the authority).

const ROOT = join(__dirname, "../../..");
const FRONT = "frontend/src";
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
function files(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((n) => {
    const p = `${dir}/${n}`;
    return statSync(join(ROOT, p)).isDirectory() ? files(p) : [p];
  });
}

describe("ONE definition of the rights, the backend's", () => {
  const roles = ["ADMIN", "OPERATOR", "READONLY", "", undefined, null, "admin"];

  it("operator rights = what dispatchAction lets start a mutation; admin rights = ADMIN only", () => {
    for (const r of roles) {
      if (r === undefined) continue; // no role = an internal call on the backend, never a signed-in user
      expect(hasOperatorRights(r), String(r)).toBe(checkRoleForAction("system.update", r ?? "").allowed);
      expect(hasAdminRights(r), String(r)).toBe(checkRoleForAction([...ADMIN_ONLY_ACTIONS][0], r ?? "").allowed);
    }
    expect(hasOperatorRights(undefined)).toBe(false);
    expect(hasAdminRights(undefined)).toBe(false);
  });

  it("no screen compares the role itself (services/roles.ts only)", () => {
    const hits = files(FRONT)
      .filter((f) => /\.(ts|tsx)$/.test(f) && f !== `${FRONT}/services/roles.ts`)
      .filter((f) => /[!=]==?\s*["'](ADMIN|OPERATOR|READONLY)["']|["'](ADMIN|OPERATOR|READONLY)["']\s*[!=]==?/.test(read(f)));
    expect(hits).toEqual([]);
  });
});

// Each button the backend would refuse to a READONLY (or non-ADMIN) account,
// with the guard that hides it.
const GUARDS: { file: string; what: string; re: RegExp }[] = [
  { file: "components/UpdatePanel.tsx", what: "Check / Re-check", re: /\{canOperate && <button\s+onClick=\{checkUpdates\}/ },
  { file: "components/UpdatePanel.tsx", what: "hold / unhold", re: /\{canOperate \? <button\s+onClick=\{\(\) => toggleHold\(pkg\.name\)\}/ },
  { file: "components/UpdatePanel.tsx", what: "Update all / Security only", re: /\{canOperate && !updating && packageData && packageData\.total_updates > 0 && \(/ },
  { file: "components/AptMaintenance.tsx", what: "Repair", re: /const canRepair = hasOperatorRights\(user\?\.role\);[\s\S]*\{canRepair && proposals\.length > 0 && \(/ },
  { file: "components/NeedRestartPanel.tsx", what: "Restart the services / Reboot", re: /const canRestart = hasOperatorRights\(user\?\.role\);[\s\S]*\{canRestart && \([\s\S]*canRestart &&\s+onReboot && \(/ },
  { file: "components/PackagesTab.tsx", what: "Refresh the index", re: /\{canOperate && <button\s+type="button"\s+onClick=\{refreshIndex\}/ },
  { file: "components/PackagesTab.tsx", what: "Install / Remove", re: /rowActions\(pkg, canOperate\)/ },
  { file: "components/FirewallTab.tsx", what: "Disable", re: /\{canOperate && !pending && enabled && \(/ },
  { file: "components/FirewallTab.tsx", what: "Enable", re: /\{canOperate && !pending && !enabled && \(/ },
  { file: "components/FirewallTab.tsx", what: "Add a rule", re: /\{canOperate && !pending && \(\s+<button\s+onClick=\{\(\) => setAdding\(true\)\}/ },
  { file: "components/FirewallTab.tsx", what: "Remove a rule", re: /\{canOperate && !pending && \(\s+<button\s+onClick=\{\(\) => handleRemove/ },
  { file: "components/NetworkConfigTab.tsx", what: "netplan editor", re: /disabled=\{!canOperate \|\| !isEditable \|\| !!pending\}/ },
  { file: "components/NetworkConfigTab.tsx", what: "Apply netplan", re: /\{canOperate && isEditable && \(/ },
  { file: "components/SchedulingTab.tsx", what: "Enable / disable a timer", re: /\{canOperate && <button\s+onClick=\{\(\) => toggle\(unit, enabled\)\}/ },
  { file: "components/ServicesTab.tsx", what: "Start", re: /\{canOperate && s\.active !== "active" && \(/ },
  { file: "components/ServicesTab.tsx", what: "Restart / Stop", re: /\{canOperate && s\.active === "active" && \(/ },
  { file: "components/FilesTab.tsx", what: "Upload", re: /const showUpload = isInbox && canOperate;/ },
  { file: "components/UsersTab.tsx", what: "Create an account", re: /\{canOperate && <Button[\s\S]{0,80}onClick=\{\(\) => setShowCreate\(true\)\}/ },
  { file: "components/UsersTab.tsx", what: "Delete an account", re: /\{canOperate && u\.username !== "root" && \(/ },
  { file: "components/NodeExporterCard.tsx", what: "Install", re: /\{canOperate && !healthy && \(/ },
  { file: "components/NodeExporterCard.tsx", what: "Uninstall", re: /\{canOperate && status\?\.installed && \(/ },
  { file: "components/SecurityTab.tsx", what: "remediation preview / apply", re: /const \{ canOperate \} = useRole\(\);\s+return \([\s\S]*\{!canOperate \? null : onPreview \? \(/ },
  { file: "components/SecurityTab.tsx", what: "Apply the firewall policy", re: /\{canOperate && <button\s+onClick=\{applyFirewallPolicy\}/ },
  { file: "components/SecurityTab.tsx", what: "accept a finding / schedule", re: /const canAccept = canOperate;/ },
  { file: "components/LynisControl.tsx", what: "Install Lynis", re: /const canInstall = canInstallLynis\(user\?\.role\);/ },
  { file: "services/lynis-state.ts", what: "canInstallLynis", re: /return hasOperatorRights\(role\);/ },
  { file: "pages/Machines.tsx", what: "Bulk action", re: /\{isAdmin && selected\.size > 0 && \(/ },
  { file: "pages/Machines.tsx", what: "Add a machine", re: /\{isAdmin && <button\s+onClick=\{\(\) => navigate\("\/machines\/new"\)\}/ },
  { file: "pages/Machines.tsx", what: "Select all", re: /\{isAdmin && filtered\.length > 0 && \(/ },
  { file: "pages/Machines.tsx", what: "Select a machine", re: /\{isAdmin && <button\s+onClick=\{\(e\) => \{ e\.stopPropagation\(\); toggle\(machine\.id\); \}\}/ },
  { file: "pages/Dashboard.tsx", what: "Fleet update", re: /\{isAdmin && stats\.online > 0 && \(/ },
  { file: "pages/Alerts.tsx", what: "Acknowledge / Resolve", re: /\{hasOperatorRights\(user\?\.role\) && <div className="flex gap-2">\s+\{alert\.status === "FIRING"/ },
  { file: "pages/Settings.tsx", what: "SMTP / webhook / thresholds / lifecycle", re: /const ADMIN_SECTIONS: Section\[\] = \["smtp", "webhook", "health", "lifecycle"\];[\s\S]*\{isAdmin && activeSection === "smtp"[\s\S]*\{isAdmin && activeSection === "webhook"[\s\S]*\{isAdmin && activeSection === "health"[\s\S]*\{isAdmin && activeSection === "lifecycle"[\s\S]*\{!isAdmin && ADMIN_SECTIONS\.includes\(activeSection\)/ },
  { file: "components/NautilusIntegrationCard.tsx", what: "Save / Test", re: /\{isAdmin && <div className="flex items-center gap-2">\s+<Button\s+variant="primary"\s+size="md"\s+onClick=\{save\}/ },
  { file: "pages/MachineDetail.tsx", what: "header (reload, reboot, revoke, re-enroll, delete)", re: /const isAdmin = hasAdminRights\(user\?\.role\);[\s\S]*\{isAdmin && \(<>/ },
  { file: "components/MachineCard.tsx", what: "card actions", re: /const isAdmin = hasAdminRights\(user\?\.role\);/ },
  { file: "components/ProcessList.tsx", what: "Kill", re: /\{hasAdminRights\(user\?\.role\) && \(/ },
  { file: "components/TagsManagementCard.tsx", what: "tags", re: /\{hasAdminRights\(user\?\.role\) && \(/ },
  { file: "components/LogShippingTab.tsx", what: "configure (ADMIN) / disable (OPERATOR)", re: /const isAdmin = hasAdminRights\(user\?\.role\);\s+const canDisable = hasOperatorRights\(user\?\.role\);/ },
  { file: "pages/SecurityFleet.tsx", what: "group schedules", re: /const isAdmin = hasAdminRights\(user\?\.role\);/ },
];

describe("every action button the backend would refuse is hidden", () => {
  for (const g of GUARDS) {
    it(`${g.file}: ${g.what}`, () => expect(read(`${FRONT}/${g.file}`)).toMatch(g.re));
  }

  // The sweep's net: a screen calling an API method that changes something
  // must be one of the guarded screens above, or be reached only through one.
  const MUTATIONS = /api\.(revokeMachine|remediationPreview|firewallConfirm|deleteMachine|configureLogShipping|bulkDispatch|upgradeAgent|updateUserSudo|updateTag|updateSetting|updateNautilusConfig|updateMachine|timerEnable|timerDisable|testSmtp|testNautilus|testAlertRule|startToolAction|sshdHarden|sshdConfirm|setLoginBanner|serviceAction|revokeFindingAcceptance|restartOutdatedServices|removeSshKey|removePackage|regenerateWebhookSecret|rebootMachine|reEnrollMachine|putGroupAuditSchedule|putAuditSchedule|packageUnhold|packageHold|netplanConfirm|netplanApply|lynisInstall|installPackage|hardenSysctlNetwork|hardenLoginDefs|fsUpload|firewallRuleRemove|firewallEnable|firewallDisable|firewallDeny|firewallApplyPolicy|firewallAllow|disableLogShipping|disableCoreDumps|deleteUser|deleteTag|deleteGroupAuditSchedule|deleteAuditSchedule|createUser|createTag|createMachine|aptRepair|addSshKey|acceptFinding|updatesCheck|startUpdate|updatesApply|machinePackagePlan|createAlertRule|updateAlertRule|deleteAlertRule)\(/;
  // reached only through a guarded screen (its opener is in GUARDS)
  const OPENED_FROM: Record<string, string> = {
    "components/AgentUpgradeDialog.tsx": "MachineDetail header (ADMIN)",
    "components/BatchUpdateDialog.tsx": "Dashboard fleet update (ADMIN)",
    "components/BulkActionDialog.tsx": "Machines bulk action (ADMIN)",
    "components/AuditScheduleCard.tsx": "canEdit from SecurityTab (canAccept) / SecurityFleet (isAdmin)",
    "hooks/useToolTask.ts": "started from SecurityTab rows / LogShippingTab / NodeExporterCard",
    "pages/MachineEnroll.tsx": "Machines \"Add\" / MachineDetail re-enroll (ADMIN)",
    "components/MachineCard.tsx": "isAdmin",
  };
  const guarded = new Set(GUARDS.map((g) => `${FRONT}/${g.file}`));

  it("no screen calls a mutation without a guard", () => {
    const callers = files(FRONT).filter((f) => /\.(ts|tsx)$/.test(f) && f !== `${FRONT}/services/api.ts` && MUTATIONS.test(read(f)));
    expect(callers.length).toBeGreaterThan(20);
    const unguarded = callers.filter((f) => !guarded.has(f) && !OPENED_FROM[f.slice(FRONT.length + 1)]);
    expect(unguarded).toEqual([]);
  });
});
