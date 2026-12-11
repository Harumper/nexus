import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import {
  _resetLiveTasksForTests,
  appendTaskProgressByRequest,
  expectTaskReplay,
  finishTask,
  lineOffset,
  startTask,
} from "../../src/services/machine-tasks.js";
import { requestIds } from "../helpers/request-id.js";

// NUM-LOG — agents from 0.5.0 number their log lines (byte offset of the
// line's start in the task's log): the backend ignores an offset it already
// has, whatever the content. Lines without an offset (older agents, lines the
// agent makes up) keep UPD-2a's comparison.

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");

describe("NUM-LOG — offsets (pure)", () => {
  it("an offset is a non-negative safe integer, nothing else", () => {
    for (const v of [0, 1, 34, Number.MAX_SAFE_INTEGER]) expect(lineOffset(v)).toBe(v);
    for (const v of [-1, 1.5, NaN, Infinity, "3", null, undefined, {}, 2 ** 60]) expect(lineOffset(v)).toBeNull();
  });

  it("the agent sends the offset only for a log line; the handler passes it on every progress channel", () => {
    const main = read("agent/cmd/nexus-agent/main.go");
    expect(main).toMatch(/if offset >= 0 \{\s+msg\["offset"\] = offset\s+\}/);
    const h = read("backend/src/websocket/handler.ts");
    expect(h.match(/appendTaskProgressByRequest\(machineId, payload\.request_id, payload\?\.line, payload\?\.percent, undefined, payload\?\.offset\)/g)).toHaveLength(3);
    const tasks = read("agent/internal/actions/tasks.go");
    expect(tasks).toContain('send("Done.", 100, NoOffset)');
    expect(tasks).toContain("send(opt.beatLine(time.Since(start)), p, NoOffset)");
  });
});

const URL = process.env.NEXUS_TEST_DATABASE_URL;
const rid = requestIds();

describe.skipIf(!URL)("NUM-LOG — on a real PostgreSQL", () => {
  let db: PrismaClient;
  const M = "m-num-log";
  let n = 0;
  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: URL! } } });
    await db.machine.upsert({ where: { id: M }, create: { id: M, name: "num-log" }, update: {} });
  });
  afterAll(async () => {
    await db.machine.deleteMany({ where: { id: M } });
    await db.$disconnect();
  });
  beforeEach(async () => {
    await db.machineTask.deleteMany({ where: { machineId: M } });
    _resetLiveTasksForTests();
  });
  const send = (requestId: string, line: string, percent?: number, offset?: number) =>
    appendTaskProgressByRequest(M, requestId, line, percent, db, offset);
  const log = async (id: string) => (await db.machineTask.findUniqueOrThrow({ where: { id } })).log;

  it("a replay that diverges from what was relayed (a heartbeat in between): no duplicate — the offsets decide", async () => {
    // UPD-2a's comparison alone duplicated this: the first run had a made-up
    // heartbeat between two log lines, the replay has not → "diverges" → every
    // following replayed line counted as new
    const t = await startTask(M, "SECURITY_AUDIT", rid(++n), "u1", db);
    expect(await send(t.requestId, "[+] Boot and services", 10, 0)).toMatchObject({ fresh: true });
    expect(await send(t.requestId, "… audit still running (30s elapsed, limit 20m0s)", 10)).toMatchObject({ fresh: true });
    expect(await send(t.requestId, "[+] Kernel", 20, 22)).toMatchObject({ fresh: true });
    expect(await send(t.requestId, "[+] Memory and Processes", 30, 33)).toMatchObject({ fresh: true });
    expect(expectTaskReplay(M)).toBe(1); // the agent restarted: it replays its log from the start
    expect(await send(t.requestId, "[+] Boot and services", 10, 0)).toMatchObject({ fresh: false });
    expect(await send(t.requestId, "[+] Kernel", 20, 22)).toMatchObject({ fresh: false });
    expect(await send(t.requestId, "[+] Memory and Processes", 30, 33)).toMatchObject({ fresh: false });
    expect(await send(t.requestId, "[+] Users", 40, 58)).toMatchObject({ fresh: true });
    await finishTask(t.requestId, { status: "SUCCEEDED" }, db);
    expect(await log(t.id)).toBe("[+] Boot and services\n… audit still running (30s elapsed, limit 20m0s)\n[+] Kernel\n[+] Memory and Processes\n[+] Users");
  });

  it("identical lines at different offsets are two lines; the same offset twice is one", async () => {
    const t = await startTask(M, "SYSTEM_UPDATE", rid(++n), "u1", db);
    expect(await send(t.requestId, "Progress: [ 50%]", 50, 0)).toMatchObject({ fresh: true });
    expect(await send(t.requestId, "Progress: [ 50%]", 50, 17)).toMatchObject({ fresh: true });
    expect(await send(t.requestId, "Progress: [ 50%]", 50, 17)).toMatchObject({ fresh: false }); // no expected replay needed
    expect(await send(t.requestId, "an older offset", 50, 5)).toMatchObject({ fresh: false });
    await finishTask(t.requestId, { status: "SUCCEEDED" }, db);
    expect(await log(t.id)).toBe("Progress: [ 50%]\nProgress: [ 50%]");
  });

  it("a replayed line never moves the bar back; a new line after the replay does move it", async () => {
    const t = await startTask(M, "SYSTEM_UPDATE", rid(++n), "u1", db);
    await send(t.requestId, "a", 40, 0);
    await send(t.requestId, "b", 60, 2);
    expectTaskReplay(M);
    await send(t.requestId, "a", 5, 0);
    await finishTask(t.requestId, { status: "FAILED", errorCode: "X" }, db); // (a success sets 100)
    const row = await db.machineTask.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.log).toBe("a\nb");
    expect(row.progress).toBe(60); // not 5
    const t2 = await startTask(M, "SYSTEM_UPDATE", rid(++n), "u1", db);
    await send(t2.requestId, "a", 40, 0);
    expectTaskReplay(M);
    await send(t2.requestId, "a", 5, 0);
    await send(t2.requestId, "c", 70, 4);
    await finishTask(t2.requestId, { status: "FAILED", errorCode: "X" }, db);
    const row2 = await db.machineTask.findUniqueOrThrow({ where: { id: t2.id } });
    expect([row2.log, row2.progress]).toEqual(["a\nc", 70]);
  });

  it("an agent before 0.5.0 (no offset): UPD-2a's safety net still applies", async () => {
    const t = await startTask(M, "SYSTEM_UPDATE", rid(++n), "u1", db);
    for (const l of ["one", "two"]) expect(await send(t.requestId, l, 10)).toMatchObject({ fresh: true });
    expectTaskReplay(M);
    for (const l of ["one", "two"]) expect(await send(t.requestId, l, 10)).toMatchObject({ fresh: false });
    expect(await send(t.requestId, "three", 20)).toMatchObject({ fresh: true });
    await finishTask(t.requestId, { status: "SUCCEEDED" }, db);
    expect(await log(t.id)).toBe("one\ntwo\nthree");
  });

  it("a backend restart mid-task: lines lost before it stay lost, never appended out of order on the agent's replay", async () => {
    const t = await startTask(M, "SYSTEM_UPDATE", rid(++n), "u1", db);
    await send(t.requestId, "first", 10, 0);
    _resetLiveTasksForTests(); // the backend restarted: its memory is gone
    expect(await send(t.requestId, "third", 30, 12)).toMatchObject({ fresh: true });
    expectTaskReplay(M); // then the agent restarts and replays its log
    expect(await send(t.requestId, "first", 10, 0)).toMatchObject({ fresh: false });
    expect(await send(t.requestId, "second", 20, 6)).toMatchObject({ fresh: false });
    expect(await send(t.requestId, "third", 30, 12)).toMatchObject({ fresh: false });
    expect(await send(t.requestId, "fourth", 40, 18)).toMatchObject({ fresh: true });
    await finishTask(t.requestId, { status: "SUCCEEDED" }, db);
    expect(await log(t.id)).toBe("third\nfourth");
  });
});
