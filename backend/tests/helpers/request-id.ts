import { randomBytes } from "node:crypto";

// Request ids for the tests that write tasks to the database. Several test
// files share ONE database and run in parallel, and `MachineTask.requestId` is
// unique: a hard-coded counter or constant in two files collides (the UPD-2b
// "flaky" test). Each call gets a random prefix: unique across files and runs;
// within a file, the same `k` gives the same id. Format = the agent's: `req_` +
// 32 hex. Never build a request id for the database another way (guard in
// request-id.test.ts).
export function requestIds(): (k?: number) => string {
  const prefix = randomBytes(8).toString("hex");
  let n = 0;
  return (k?: number) => `req_${prefix}${(k ?? ++n).toString(16).padStart(16, "0")}`;
}
