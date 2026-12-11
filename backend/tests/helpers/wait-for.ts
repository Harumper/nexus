// Wait for a CONDITION instead of a fixed delay (test(ci)): a fixed delay that
// happens to be long enough on a quiet machine is too short on a loaded CI
// runner. `check` is re-run every `intervalMs` until it neither throws nor
// returns `false`; its value is returned. Past `timeoutMs`, the error says
// what was awaited (and the last failure, e.g. the assertion that kept failing).
export async function waitFor<T>(
  what: string,
  check: () => T | Promise<T>,
  { timeoutMs = 5000, intervalMs = 15 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<Exclude<T, false>> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown = null;
  for (;;) {
    try {
      const v = await check();
      if (v !== false) return v as Exclude<T, false>;
      last = null;
    } catch (e) {
      last = e;
    }
    if (Date.now() >= deadline) {
      const why = last instanceof Error ? `\nlast failure: ${last.message}` : "";
      throw new Error(`waitFor: timed out after ${timeoutMs} ms waiting for ${what}${why}`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
