import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { waitFor } from "../helpers/wait-for.js";

// test(ci): tests wait for a condition, never for a fixed delay that is "long
// enough" on a quiet machine.
describe("waitFor — wait for a condition, not a delay", () => {
  it("returns as soon as the condition holds, with its value", async () => {
    let n = 0;
    const t0 = Date.now();
    const v = await waitFor("n to reach 3", () => (++n >= 3 ? `n=${n}` : false), { intervalMs: 10 });
    expect(v).toBe("n=3");
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("a throwing check (a failing expect) is retried until it passes", async () => {
    let n = 0;
    await waitFor("the expectation to pass", () => expect(++n).toBe(4), { intervalMs: 10 });
    expect(n).toBe(4);
  });

  it("never met: fails past the limit, saying what was awaited and the last failure", async () => {
    const t0 = Date.now();
    await expect(waitFor("the task to be SUCCEEDED", () => expect("RUNNING").toBe("SUCCEEDED"), { timeoutMs: 200, intervalMs: 20 })).rejects.toThrow(
      /^waitFor: timed out after 200 ms waiting for the task to be SUCCEEDED\nlast failure: expected 'RUNNING' to be 'SUCCEEDED'/,
    );
    expect(Date.now() - t0).toBeGreaterThanOrEqual(200);
    await expect(waitFor("a flag", () => false, { timeoutMs: 50 })).rejects.toThrow("waiting for a flag");
  });

  it("defaults: re-read every 10–20 ms, 5 s limit", () => {
    const src = readFileSync(join(__dirname, "../helpers/wait-for.ts"), "utf8");
    expect(src).toContain("{ timeoutMs = 5000, intervalMs = 15 }");
    // a test outlives waitFor's limit, or Vitest's generic timeout hides its message
    const cfg = readFileSync(join(__dirname, "../../vitest.config.ts"), "utf8");
    expect(Number(/testTimeout: ([0-9_]+)/.exec(cfg)?.[1].replace(/_/g, ""))).toBeGreaterThanOrEqual(15_000);
  });

  it("no test waits for an async write or an event with a fixed delay", () => {
    // allowed: simulated latency (fake agent / Keycloak / bus), the TTL under
    // test, distinct timestamps between audits — each marked below
    const allowed: Record<string, number> = {
      "bugs-r0-auth.test.ts": 2, // the sleep helper (FakeKeycloak latency, injected into kc-session) and the bus delay
      "nonce-replay.test.ts": 1, // the TTL itself is the subject
      "bugs-r0-lynis-state.test.ts": 2, // the fake agent answers later
      "action-status.test.ts": 1, // the fake agent answers later
      "websocket-auth.test.ts": 1, // a guard, not a wait
      "lynis-ux-2.test.ts": 3, // distinct scannedAt between audits
      "lynis-ux-3.test.ts": 1,
      "lynis-ux-4.test.ts": 1,
      "lynis-agent-baseline.test.ts": 1,
      "ws-order.test.ts": 1, // the signature check's DB latency, simulated
      "pkg-search-1.test.ts": 1, // the fake agent answers later
    };
    const dir = __dirname;
    const found: Record<string, number> = {};
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".test.ts") && f !== "wait-for.test.ts")) {
      const n = (readFileSync(join(dir, f), "utf8").match(/setTimeout\(/g) ?? []).length;
      if (n) found[f] = n;
    }
    expect(found).toEqual(allowed);
    // the auth model's sleep() is the fake Keycloak's latency only — tabs wait for delivered()
    const sleeps = readdirSync(dir).filter((f) => f.endsWith(".test.ts")).flatMap((f) => (readFileSync(join(dir, f), "utf8").match(/await sleep\(/g) ?? []).map(() => f));
    expect(sleeps).toEqual(["bugs-r0-auth.test.ts"]);
  });
});
