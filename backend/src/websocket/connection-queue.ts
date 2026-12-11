// WS-ORDER — the messages of ONE agent connection are handled in their arrival
// order (a FIFO per connection); different connections stay in parallel.
//
// Why: every message awaits the database before it is routed (signature check
// against the stored key, task lookup…). Handled concurrently, a later message
// could finish first: progress lines stored out of order, or an action's
// answer closing its task before its last lines (then dropped as "after the
// end" by UPD-2a).
//
// Guards:
// - a message still running after WS_MESSAGE_TIMEOUT_MS no longer holds the
//   queue: it is logged and the next one starts (the slow one keeps running —
//   only then can the order be lost, and it is said in the log);
// - the queue is bounded: past the high-water mark the socket stops being read
//   (TCP back-pressure on the agent, nothing dropped) and is read again below
//   the low-water mark; past the hard cap (frames already received while
//   paused) the connection is closed and logged — never a silent drop;
// - a pause never lasts more than WS_PAUSE_MAX_MS: then the socket is read
//   again (and not paused again until the queue is back under the low-water
//   mark), so the agent's pongs and data keep being read — the keepalive ping
//   (keepalive.ts) and the offline delay are both well above it.

export const WS_MESSAGE_TIMEOUT_MS = 30_000;
export const WS_QUEUE_HIGH_WATER = 100;
export const WS_QUEUE_LOW_WATER = 20;
export const WS_QUEUE_MAX = 1000;
export const WS_QUEUE_MAX_BYTES = 32 * 1024 * 1024;
export const WS_PAUSE_MAX_MS = 10_000;
/** what the handler uses (tests shorten the pause) */
export const wsQueueTuning = { pauseMaxMs: WS_PAUSE_MAX_MS };

export interface ConnectionQueueOptions {
  timeoutMs?: number;
  highWater?: number;
  lowWater?: number;
  max?: number;
  maxBytes?: number;
  pauseMaxMs?: number;
  /** stop reading the socket / read it again */
  pause: () => void;
  resume: () => void;
  /** the hard cap was reached: close the connection */
  overflow: (pending: number, bytes: number) => void;
  /** a message is still running after the time limit */
  slow: (label: string, ms: number) => void;
  /** the pause lasted WS_PAUSE_MAX_MS: the socket is read again */
  pauseTooLong?: (pending: number) => void;
}

export interface ConnectionQueue {
  /** false = refused (queue closed after an overflow) */
  push(run: () => Promise<void>, size: number, label: () => string): boolean;
  /** messages waiting (the running one excluded) */
  pending(): number;
  /** resolves once nothing is running nor waiting (tests) */
  idle(): Promise<void>;
}

interface Item {
  run: () => Promise<void>;
  size: number;
  label: () => string;
}

export function createConnectionQueue(o: ConnectionQueueOptions): ConnectionQueue {
  const timeoutMs = o.timeoutMs ?? WS_MESSAGE_TIMEOUT_MS;
  const highWater = o.highWater ?? WS_QUEUE_HIGH_WATER;
  const lowWater = o.lowWater ?? WS_QUEUE_LOW_WATER;
  const max = o.max ?? WS_QUEUE_MAX;
  const maxBytes = o.maxBytes ?? WS_QUEUE_MAX_BYTES;
  const pauseMaxMs = o.pauseMaxMs ?? WS_PAUSE_MAX_MS;
  const items: Item[] = [];
  let bytes = 0;
  let running = false;
  let paused = false;
  let closed = false;
  let pauseTimer: NodeJS.Timeout | undefined;
  /** after a pause cut short: read freely until the queue is back under the low-water mark */
  let noPauseUntilLow = false;
  const doPause = () => {
    paused = true;
    o.pause();
    pauseTimer = setTimeout(() => {
      pauseTimer = undefined;
      if (!paused) return;
      paused = false;
      noPauseUntilLow = true;
      o.pauseTooLong?.(items.length);
      o.resume();
    }, pauseMaxMs);
  };
  const doResume = () => {
    clearTimeout(pauseTimer);
    pauseTimer = undefined;
    paused = false;
    o.resume();
  };
  let idleWaiters: (() => void)[] = [];

  const runOne = async (it: Item) => {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        o.slow(it.label(), timeoutMs);
        resolve();
      }, timeoutMs);
    });
    const work = Promise.resolve()
      .then(it.run)
      .catch((err) => console.error(`[WS] message ${it.label()} failed:`, err));
    await Promise.race([work, limit]);
    clearTimeout(timer);
  };

  const drain = async () => {
    running = true;
    while (items.length > 0) {
      const it = items.shift()!;
      bytes -= it.size;
      if (items.length <= lowWater) {
        noPauseUntilLow = false;
        if (paused) doResume();
      }
      await runOne(it);
    }
    running = false;
    const w = idleWaiters;
    idleWaiters = [];
    for (const f of w) f();
  };

  return {
    push(run, size, label) {
      if (closed) return false;
      if (items.length >= max || bytes + size > maxBytes) {
        closed = true;
        const n = items.length;
        const b = bytes;
        o.overflow(n, b);
        return false;
      }
      items.push({ run, size, label });
      bytes += size;
      if (!paused && !noPauseUntilLow && items.length >= highWater) doPause();
      if (!running) void drain();
      return true;
    },
    pending: () => items.length,
    idle: () => (running || items.length > 0 ? new Promise<void>((r) => idleWaiters.push(r)) : Promise.resolve()),
  };
}
