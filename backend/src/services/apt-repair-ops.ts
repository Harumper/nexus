// UPD-2d — the apt repair operations (route schema, taskParams). The agent and
// its privhelper re-validate against their own fixed list (drift-tested).
export const APT_REPAIR_OPERATIONS = ["configure", "fix-broken", "refresh-index"] as const;
export type AptRepairOperation = (typeof APT_REPAIR_OPERATIONS)[number];

/** Debian package names (CLAUDE.md "Validation regexes"); the agent re-validates.
 * Here (not in task-dispatch) so the routes' schemas can use them. */
export const PACKAGE_NAME_RE = /^[a-z0-9][a-z0-9+.\-]*$/;
/** Packages per task = fix-broken's confirmed removals cap (privhelper maxTaskPackages). */
export const MAX_PACKAGES_PER_TASK = 50;
