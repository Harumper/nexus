import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { waitFor } from "../helpers/wait-for.js";

// WS-ORDER — the messages of one agent connection are handled in their arrival
// order (FIFO per connection, bounded, with a per-message time limit);
// startTask fills the request id → task cache.

vi.hoisted(() => {
  if (process.env.NEXUS_TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.NEXUS_TEST_DATABASE_URL;
});
const h = vi.hoisted(() => ({ broadcasts: [] as any[], latency: (_m: any) => 0, block: null as Promise<void> | null }));
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: (m: unknown) => h.broadcasts.push(m) }));
vi.mock("../../src/services/notifications.js", () => ({ dispatchNotifications: async () => [] }));
// The signature check reads the stored key from the database before every
// message: simulated here as a latency that SHRINKS along a burst — handled
// concurrently, later messages would finish first.
vi.mock("../../src/services/security.js", async (orig) => ({
  ...(await orig<typeof import("../../src/services/security.js")>()),
  verifyAgentMessage: async (msg: any) => {
    const ms = h.latency(msg);
    if (ms > 0) await new Promise((r) => setTimeout(r, ms)); // simulated latency
    if (msg.type !== "session.hello" && h.block) await h.block; // a slow message holding the queue
    return { valid: true };
  },
  verifyAgentIp: async () => true,
  decryptWithSharedKey: (payload: string) => payload,
}));
vi.mock("../../src/services/session-handshake.js", () => ({
  processSessionHello: async () => ({ success: true, sessionKey: Buffer.alloc(32, 2), response: { type: "session.hello.ack" } }),
}));

import { createConnectionQueue } from "../../src/websocket/connection-queue.js";

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const URL = process.env.NEXUS_TEST_DATABASE_URL;

const noop = () => {};
const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};

describe("WS-ORDER — the connection queue", () => {
  it("runs the messages one at a time, in arrival order, whatever each one's duration", async () => {
    const q = createConnectionQueue({ pause: noop, resume: noop, overflow: noop, slow: noop });
    const done: number[] = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    for (let i = 0; i < 20; i++) {
      const g = gate();
      q.push(
        async () => {
          concurrent++;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          for (let k = 0; k < 20 - i; k++) await Promise.resolve(); // the first ones are the slowest
          g.open();
          await g.p;
          done.push(i);
          concurrent--;
        },
        10,
        () => `m${i}`,
      );
    }
    await q.idle();
    expect(done).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(maxConcurrent).toBe(1);
  });

  it("two connections stay in parallel: one blocked does not hold the other", async () => {
    const a = createConnectionQueue({ pause: noop, resume: noop, overflow: noop, slow: noop });
    const b = createConnectionQueue({ pause: noop, resume: noop, overflow: noop, slow: noop });
    const g = gate();
    let bRan = false;
    a.push(() => g.p, 1, () => "a");
    b.push(async () => void (bRan = true), 1, () => "b");
    await waitFor("connection B's message ran while A's is blocked", () => bRan);
    g.open();
    await a.idle();
  });

  it("a message past the time limit is logged and no longer holds the queue", async () => {
    const slow: string[] = [];
    const q = createConnectionQueue({ timeoutMs: 30, pause: noop, resume: noop, overflow: noop, slow: (label, ms) => slow.push(`${label}/${ms}`) });
    let next = false;
    q.push(() => new Promise<void>(() => {}), 1, () => "update.progress from m1"); // never ends
    q.push(async () => void (next = true), 1, () => "heartbeat from m1");
    await waitFor("the next message ran after the time limit", () => next);
    expect(slow).toEqual(["update.progress from m1/30"]);
  });

  it("a failing message is logged, the next one runs", async () => {
    const q = createConnectionQueue({ pause: noop, resume: noop, overflow: noop, slow: noop });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    let next = false;
    q.push(async () => {
      throw new Error("boom");
    }, 1, () => "x");
    q.push(async () => void (next = true), 1, () => "y");
    await q.idle();
    expect(next).toBe(true);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("bounded: past the high-water mark the socket is paused (nothing dropped), read again below the low-water mark", async () => {
    const ev: string[] = [];
    const q = createConnectionQueue({ highWater: 3, lowWater: 1, pause: () => ev.push("pause"), resume: () => ev.push("resume"), overflow: () => ev.push("overflow"), slow: noop });
    const g = gate();
    const ran: number[] = [];
    q.push(() => g.p, 1, () => "first"); // running: holds the others
    for (let i = 0; i < 5; i++) expect(q.push(async () => void ran.push(i), 1, () => `m${i}`)).toBe(true);
    expect(ev).toEqual(["pause"]);
    expect(q.pending()).toBe(5);
    g.open();
    await q.idle();
    expect(ev).toEqual(["pause", "resume"]);
    expect(ran).toEqual([0, 1, 2, 3, 4]);
  });

  it("hard cap (messages or bytes): the connection is closed and said, the messages already queued still run", async () => {
    const over: string[] = [];
    const q = createConnectionQueue({ max: 3, pause: noop, resume: noop, overflow: (n, b) => over.push(`${n}/${b}`), slow: noop });
    const g = gate();
    const ran: number[] = [];
    q.push(() => g.p, 1, () => "first");
    for (let i = 0; i < 3; i++) q.push(async () => void ran.push(i), 2, () => `m${i}`);
    expect(q.push(async () => void ran.push(99), 2, () => "late")).toBe(false);
    expect(q.push(async () => void ran.push(100), 2, () => "later")).toBe(false); // closed: refused, said once
    expect(over).toEqual(["3/6"]);
    g.open();
    await q.idle();
    expect(ran).toEqual([0, 1, 2]);

    const bytes: string[] = [];
    const qb = createConnectionQueue({ maxBytes: 100, pause: noop, resume: noop, overflow: (n, b) => bytes.push(`${n}/${b}`), slow: noop });
    const g2 = gate();
    qb.push(() => g2.p, 1, () => "first");
    expect(qb.push(async () => {}, 60, () => "a")).toBe(true);
    expect(qb.push(async () => {}, 60, () => "b")).toBe(false);
    expect(bytes).toEqual(["1/60"]);
    g2.open();
    await qb.idle();
  });
});

describe("WS-ORDER — wiring", () => {
  it("the agent handler routes every message through ONE queue per connection, with the guards logged", () => {
    const src = read("backend/src/websocket/handler.ts");
    expect(src).toMatch(/const queue = createConnectionQueue\(\{/);
    expect(src).toMatch(/ws\.on\("message", \(raw: Buffer\) => \{[\s\S]{0,600}?const meta = \{ type: "\?" \};\s*queue\.push\(\(\) => handleMessage\(raw, meta\), raw\.length,/);
    // a sign of life on receipt, only for THIS connection's established session
    expect(src).toMatch(/if \(machineId\) \{\s*const s = getAgentSession\(machineId\);\s*if \(s\?\.ws === ws && s\.established\) noteAgentActivity\(machineId\);\s*\}\s*const meta/);
    expect(src).toMatch(/pauseMaxMs: wsQueueTuning\.pauseMaxMs,/);
    expect(src).not.toMatch(/ws\.on\("message", async/);
    expect(src).toMatch(/pause: \(\) => ws\.pause\(\),\s*resume: \(\) => ws\.resume\(\),/);
    expect(src).toMatch(/ws\.close\(1008, "message queue full"\)/);
    expect(src).toMatch(/still running after \$\{ms\} ms/);
    const q = read("backend/src/websocket/connection-queue.ts");
    expect(q).toMatch(/export const WS_MESSAGE_TIMEOUT_MS = 30_000;/);
    expect(q).toMatch(/export const WS_QUEUE_MAX = 1000;/);
  });
});

describe.skipIf(!URL)("WS-ORDER — the real agent handler on a real PostgreSQL", () => {
  const M = "m-ws-order";
  let prisma: typeof import("../../src/services/database.js").prisma;
  let n = 0x77a000;
  const rid = () => `req_${(++n).toString(16).padStart(32, "0")}`;

  class FakeWs extends EventEmitter {
    sent: string[] = [];
    send(s: string) {
      this.sent.push(s);
    }
    pause() {}
    resume() {}
    close() {}
  }
  let ws: FakeWs;
  let PROTOCOL_VERSION: number;
  const emit = (type: string, payload: unknown) =>
    ws.emit("message", Buffer.from(JSON.stringify({ v: PROTOCOL_VERSION, type, machine_id: M, payload: JSON.stringify(payload) })));
  /** a burst of N messages: the first awaits the longest */
  const burst = (msgs: [string, unknown][]) => {
    const total = msgs.length;
    let i = 0;
    h.latency = () => (total - i++) * 3;
    for (const [type, payload] of msgs) emit(type, payload);
  };

  beforeAll(async () => {
    prisma = (await import("../../src/services/database.js")).prisma;
    PROTOCOL_VERSION = (await import("../../src/websocket/protocol.js")).PROTOCOL_VERSION;
    await prisma.machine.upsert({ where: { id: M }, create: { id: M, name: M, status: "ONLINE" }, update: { status: "ONLINE" } });
    const { handleAgentConnection } = await import("../../src/websocket/handler.js");
    const sessions = await import("../../src/websocket/sessions.js");
    ws = new FakeWs();
    handleAgentConnection(ws as any, "127.0.0.1");
    sessions.registerSession(M, ws as any, "127.0.0.1");
    sessions.authenticateSession(M);
    const s = sessions.getAgentSession(M)!;
    s.established = true;
    s.sessionKey = Buffer.alloc(32, 1);
  });
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { machineId: M } });
    await prisma.machineTask.deleteMany({ where: { machineId: M } });
    await prisma.machine.deleteMany({ where: { id: M } });
    await prisma.$disconnect();
  });

  it("the recon's burst (update lines, then the answer right after): stored and relayed in order, no line lost", async () => {
    const { startTask } = await import("../../src/services/machine-tasks.js");
    const r = rid();
    await startTask(M, "SYSTEM_UPDATE", r, undefined, prisma);
    const lines = [
      "Starting the update…",
      "[nexus-task] run: apt-get update",
      ...Array.from({ length: 5 }, (_, i) => `Hit:${i + 1} http://archive.ubuntu.com/ubuntu noble InRelease`),
      "Reading package lists...",
      "[nexus-task] run: apt-get upgrade",
      "E: Sub-process /usr/bin/dpkg returned an error code (1)",
    ];
    h.broadcasts.length = 0;
    burst([
      ...lines.map((line, i): [string, unknown] => ["update.progress", { request_id: r, action_id: "system.update", line, percent: 10 + i }]),
      ["action.response", { action_id: "system.update", request_id: r, success: true, data: { success: false, output: lines.join("\n"), error_output: "E: dpkg" } }],
    ]);
    const task = await waitFor("the update task closed by its answer", async () => {
      const t = await prisma.machineTask.findUnique({ where: { requestId: r } });
      return t?.status === "FAILED" ? t : false;
    });
    expect(task.log).toBe(lines.join("\n"));
    const relayed = h.broadcasts.filter((b) => b.type === "update.progress").map((b) => b.data.line);
    expect(relayed).toEqual(lines);
    // a command line never precedes its marker
    const firstMarker = relayed.findIndex((l) => l.startsWith("[nexus-task] run: "));
    expect(relayed.slice(0, firstMarker).every((l) => !l.startsWith("Hit:"))).toBe(true);
  });

  it("a task's lines (task.progress) then its answer sent back to back: all kept, in order", async () => {
    const { startTask } = await import("../../src/services/machine-tasks.js");
    const r = rid();
    await startTask(M, "PACKAGE_INSTALL", r, undefined, prisma, new Date(), { packages: ["htop"] });
    const lines = ["[nexus-task] run: apt-get install", "Reading package lists...", "Unpacking htop (3.3.0-4) ...", "Setting up htop (3.3.0-4) ...", "[nexus-task] done: success=true exit=0"];
    burst([
      ...lines.map((line): [string, unknown] => ["task.progress", { request_id: r, action_id: "package.install", line, percent: 50 }]),
      ["action.response", { action_id: "package.install", request_id: r, success: true, data: { success: true, output: lines.join("\n") } }],
    ]);
    const task = await waitFor("the install task closed by its answer", async () => {
      const t = await prisma.machineTask.findUnique({ where: { requestId: r } });
      return t?.status === "SUCCEEDED" ? t : false;
    });
    expect(task.log).toBe(lines.join("\n"));
  });

  it("startTask fills the request id → task cache: a task's first line never waits for a lookup", async () => {
    const { startTask, appendTaskProgressByRequest } = await import("../../src/services/machine-tasks.js");
    const r = rid();
    await startTask(M, "PACKAGE_REMOVE", r, undefined, prisma, new Date(), { packages: ["htop"] });
    let lookups = 0;
    const spy = { machineTask: { findUnique: async () => (lookups++, null) } } as any;
    const p = await appendTaskProgressByRequest(M, r, "first line", 5, spy);
    expect(p).toMatchObject({ fresh: true });
    expect(lookups).toBe(0);
  });
});

describe("WS-ORDER — a paused queue vs the keepalive ping and the offline delay", () => {
  it("the pause stays well under the ping interval and the offline delay", async () => {
    const { WS_PAUSE_MAX_MS } = await import("../../src/websocket/connection-queue.js");
    const { WS_PING_INTERVAL_MS } = await import("../../src/websocket/keepalive.js");
    const { HEARTBEAT_TIMEOUT_MS, ACTIVITY_TOUCH_MS } = await import("../../src/services/machine-manager.js");
    expect(WS_PAUSE_MAX_MS).toBe(10_000);
    expect(WS_PAUSE_MAX_MS * 2).toBeLessThanOrEqual(WS_PING_INTERVAL_MS);
    expect(WS_PAUSE_MAX_MS + ACTIVITY_TOUCH_MS).toBeLessThan(HEARTBEAT_TIMEOUT_MS / 2);
    const server = read("backend/src/websocket/server.ts");
    expect(server).toMatch(/setInterval\(\(\) => pingRound\(agentWss\.clients\), WS_PING_INTERVAL_MS\)/);
    expect(server).toMatch(/trackAlive\(ws\);\s*handleAgentConnection\(ws, ip,/);
  });

  it("a pause cut short is said, and reading is not paused again until the queue is back under the low-water mark", async () => {
    const ev: string[] = [];
    const q = createConnectionQueue({ highWater: 2, lowWater: 0, pauseMaxMs: 20, pause: () => ev.push("pause"), resume: () => ev.push("resume"), overflow: noop, slow: noop, pauseTooLong: (n) => ev.push(`too-long/${n}`) });
    const g = gate();
    q.push(() => g.p, 1, () => "first");
    q.push(async () => {}, 1, () => "a");
    q.push(async () => {}, 1, () => "b");
    await waitFor("the pause cut short", () => ev.includes("too-long/2"));
    q.push(async () => {}, 1, () => "c"); // above the high-water mark: still read
    expect(ev).toEqual(["pause", "too-long/2", "resume"]);
    g.open();
    await q.idle();
    q.push(() => new Promise<void>(() => {}), 1, () => "hold"); // back to normal: pauses again
    q.push(async () => {}, 1, () => "d");
    q.push(async () => {}, 1, () => "e");
    expect(ev.slice(3)).toEqual(["pause"]);
  });
});

describe.skipIf(!URL)("WS-ORDER — real sockets: pause vs ping, pause vs offline", () => {
  let wss: import("ws").WebSocketServer;
  let prisma: typeof import("../../src/services/database.js").prisma;
  const serverSide = new Map<string, any>();
  let PROTOCOL_VERSION: number;
  const IDS = ["m-wso-ping", "m-wso-live", "m-wso-off"];

  beforeAll(async () => {
    prisma = (await import("../../src/services/database.js")).prisma;
    PROTOCOL_VERSION = (await import("../../src/websocket/protocol.js")).PROTOCOL_VERSION;
    const { WebSocketServer } = await import("ws");
    const { handleAgentConnection } = await import("../../src/websocket/handler.js");
    const { trackAlive } = await import("../../src/websocket/keepalive.js");
    const { wsQueueTuning } = await import("../../src/websocket/connection-queue.js");
    wsQueueTuning.pauseMaxMs = 150;
    wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    wss.on("connection", (ws, req) => {
      serverSide.set(String(req.url).slice(1), ws);
      trackAlive(ws);
      handleAgentConnection(ws, "127.0.0.1");
    });
    await new Promise((r) => wss.once("listening", r));
  });
  afterAll(async () => {
    h.block = null;
    const { wsQueueTuning, WS_PAUSE_MAX_MS } = await import("../../src/websocket/connection-queue.js");
    wsQueueTuning.pauseMaxMs = WS_PAUSE_MAX_MS;
    for (const ws of wss.clients) ws.terminate();
    await waitFor("the test sockets closed", () => wss.clients.size === 0);
    await new Promise((r) => wss.close(r));
    await new Promise((r) => setImmediate(r)); // the handlers' close events
    await prisma.machine.deleteMany({ where: { id: { in: IDS } } });
  });

  /** an agent: connects, establishes its session, then a slow message holds its queue */
  const agent = async (machineId: string) => {
    const { WebSocket } = await import("ws");
    const addr = wss.address() as { port: number };
    const c = new WebSocket(`ws://127.0.0.1:${addr.port}/${machineId}`); // replies to pings by itself
    await new Promise((r) => c.once("open", r));
    const send = (type: string, payload: unknown) => c.send(JSON.stringify({ v: PROTOCOL_VERSION, type, machine_id: machineId, payload: JSON.stringify(payload) }));
    const acked = new Promise((r) => c.once("message", r));
    send("session.hello", { ephemeral_pub: "x" });
    await acked;
    return { c, send, server: serverSide.get(machineId) };
  };

  it("paused longer than a ping round: the pong is still read, the connection is kept", async () => {
    const { pingRound } = await import("../../src/websocket/keepalive.js");
    const { c, send, server } = await agent("m-wso-ping");
    const g = gate();
    h.block = g.p;
    for (let i = 0; i < 130; i++) send("task.progress", { request_id: "req_x", line: `l${i}` });
    await waitFor("the queue paused the socket", () => server.isPaused === true);
    pingRound([server]); // ping while paused: the pong waits in the socket
    expect(server.isAlive).toBe(false);
    await waitFor("the pong read once the pause was cut short", () => server.isAlive === true);
    pingRound([server]); // next round: answered, not terminated
    expect(server.readyState).toBe(1);
    expect(c.readyState).toBe(1);
    h.block = null;
    g.open();
    c.close();
  });

  it("messages waiting in the queue: the machine's lastHeartbeat is refreshed (no MACHINE_OFFLINE)", async () => {
    const { HEARTBEAT_TIMEOUT_MS } = await import("../../src/services/machine-manager.js");
    const old = new Date(Date.now() - HEARTBEAT_TIMEOUT_MS - 10_000);
    await prisma.machine.upsert({ where: { id: "m-wso-live" }, create: { id: "m-wso-live", name: "m-wso-live", status: "ONLINE", lastHeartbeat: old }, update: { status: "ONLINE", lastHeartbeat: old } });
    const { c, send } = await agent("m-wso-live");
    const g = gate();
    h.block = g.p;
    send("task.progress", { request_id: "req_x", line: "a long burst" }); // holds the queue
    send("heartbeat", { agent_version: "0.4.0" }); // waits behind it
    const m = await waitFor("lastHeartbeat refreshed by the data received", async () => {
      const r = await prisma.machine.findUnique({ where: { id: "m-wso-live" } });
      return r!.lastHeartbeat!.getTime() > Date.now() - HEARTBEAT_TIMEOUT_MS ? r : false;
    });
    expect(m!.status).toBe("ONLINE");
    h.block = null;
    g.open();
    c.close();
  });

  it("the sign of life never brings an OFFLINE machine back, and is written at most every ACTIVITY_TOUCH_MS", async () => {
    const { noteAgentActivity, ACTIVITY_TOUCH_MS } = await import("../../src/services/machine-manager.js");
    const old = new Date("2026-12-01T00:00:00Z");
    await prisma.machine.upsert({ where: { id: "m-wso-off" }, create: { id: "m-wso-off", name: "m-wso-off", status: "OFFLINE", lastHeartbeat: old }, update: { status: "OFFLINE", lastHeartbeat: old } });
    const t = Date.now();
    await noteAgentActivity("m-wso-off", t);
    const r = await prisma.machine.findUnique({ where: { id: "m-wso-off" } });
    expect(r).toMatchObject({ status: "OFFLINE", lastHeartbeat: old });
    expect(noteAgentActivity("m-wso-off", t + ACTIVITY_TOUCH_MS - 1)).toBeNull();
    expect(noteAgentActivity("m-wso-off", t + ACTIVITY_TOUCH_MS)).not.toBeNull();
  });
});
