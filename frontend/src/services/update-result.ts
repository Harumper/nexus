// BUGS-R0 3a — the system update's real outcome (`update.result`, relayed by
// backend/src/services/update-result-relay.ts). Pure, tested in
// backend/tests/e2e/bugs-r0-update-result.test.ts.

export const UPDATE_FAILURE_CODES = [
  "SANDBOX_EXDEV",
  "APT_LOCKED",
  "INDEX_UPDATE_FAILED",
  "DPKG_FAILED",
  "UPDATE_FAILED",
] as const;
export type UpdateFailureCode = (typeof UPDATE_FAILURE_CODES)[number];

/** What the operator runs on the host when dpkg was left half-configured. */
export const DPKG_REPAIR_COMMANDS = "sudo dpkg --configure -a\nsudo apt-get -f install";

/** Start the update once our WebSocket is open (a fast failure must not be lost), at the latest after this. */
export const UPDATE_WS_WAIT_MS = 5_000;
/** No progress nor result for this long: tell the user instead of waiting forever. */
export const UPDATE_SILENCE_MS = 20 * 60_000;

export interface UpdateResultEvent {
  request_id: string | null;
  success: boolean;
  code: UpdateFailureCode | null;
  dpkg_incomplete: boolean;
  package_count: number;
  error: string;
  output_tail: string;
}

/** i18n key (namespace `updatePanel`) of a failure code; unknown → the generic one. */
export function updateFailureKey(code: unknown): `result.errors.${UpdateFailureCode}` {
  const known = (UPDATE_FAILURE_CODES as readonly unknown[]).includes(code) ? (code as UpdateFailureCode) : "UPDATE_FAILED";
  return `result.errors.${known}`;
}
