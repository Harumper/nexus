import { defineConfig } from "vitest/config";

// test(ci): a test's limit stays well above waitFor's 5 s limit
// (tests/helpers/wait-for.ts), so a condition that is never met fails with
// waitFor's message (what was awaited + the last failure), not with Vitest's
// generic "Test timed out". Everything else = Vitest defaults.
export default defineConfig({
  test: {
    testTimeout: 20_000,
  },
});
