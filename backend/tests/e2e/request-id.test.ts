import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { requestIds } from "../helpers/request-id.js";

// The test files that write tasks share ONE database and run in parallel;
// MachineTask.requestId is unique. Hard-coded counters (two files both started
// at 7_000_000) made the UPD-2b test fail about once in seven full runs with
// "Unique constraint failed on requestId". One generator: helpers/request-id.ts.

describe("test request ids", () => {
  it("the agent's format, the same k = the same id, unique across generators (files, runs)", () => {
    const a = requestIds();
    const b = requestIds();
    expect(a(1)).toMatch(/^req_[0-9a-f]{32}$/);
    expect(a(1)).toBe(a(1));
    expect(a()).not.toBe(a());
    expect(a(1)).not.toBe(b(1));
    const many = new Set(Array.from({ length: 200 }, () => requestIds()(1)));
    expect(many.size).toBe(200);
  });

  it("no test file on the real database builds a request id another way", () => {
    const dir = __dirname;
    const offenders: string[] = [];
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".test.ts") && f !== "request-id.test.ts")) {
      const src = readFileSync(join(dir, f), "utf8");
      if (!src.includes("NEXUS_TEST_DATABASE_URL")) continue;
      if (/padStart\(32|repeat\(32\)|req_\$\{\(\+\+n\)|Math\.random\(\)\.toString\(16\)/.test(src)) offenders.push(f);
    }
    expect(offenders).toEqual([]);
  });
});
