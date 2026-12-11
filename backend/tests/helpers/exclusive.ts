// A section of DB tests that must not overlap with the same section in another
// test file (Vitest runs files in parallel on ONE test database). E.g. the
// audit scheduler's sweep handles EVERY schedule in the database: two files
// sweeping at once start each other's audits and move each other's cursors.
//
// The lock = a file created atomically ("wx") next to the system's temp files,
// named after the section and the database; it holds the owner's pid, so the
// lock of a crashed run is taken over. Waiting goes through waitFor (no fixed
// delay); a section must stay short (seconds).
import { openSync, writeSync, closeSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { waitFor } from "./wait-for.js";

/** Long enough for the other files' sections to finish; under the hook timeout given by callers. */
export const EXCLUSIVE_WAIT_MS = 50_000;
/** Pass to beforeAll(…) / afterAll(…) taking the section. */
export const EXCLUSIVE_HOOK_TIMEOUT_MS = EXCLUSIVE_WAIT_MS + 10_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function tryTake(path: string): boolean {
  try {
    const fd = openSync(path, "wx");
    writeSync(fd, String(process.pid));
    closeSync(fd);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    let owner = NaN;
    try {
      owner = Number(readFileSync(path, "utf8"));
    } catch {
      return false; // released meanwhile: next try
    }
    if (Number.isInteger(owner) && owner > 0 && !alive(owner)) {
      try {
        unlinkSync(path); // a crashed run's lock
      } catch {
        /* another file took it over first */
      }
    }
    return false;
  }
}

/** Waits for the section, takes it; returns the release. */
export async function enterExclusive(section: string): Promise<() => void> {
  const db = createHash("sha256").update(process.env.NEXUS_TEST_DATABASE_URL ?? "").digest("hex").slice(0, 12);
  const path = join(tmpdir(), `nexus-test-${section}-${db}.lock`);
  await waitFor(`the "${section}" test section (held by another test file: ${path})`, () => tryTake(path), { timeoutMs: EXCLUSIVE_WAIT_MS });
  return () => {
    try {
      if (Number(readFileSync(path, "utf8")) === process.pid) unlinkSync(path);
    } catch {
      /* already gone */
    }
  };
}
