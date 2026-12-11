import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import {
  TASK_LOG_MAX_LINES,
  _resetLiveTasksForTests,
  appendTaskProgress,
  appendTaskProgressByRequest,
  expectTaskReplay,
  finishTask,
  startTask,
} from "../../src/services/machine-tasks.js";
import { relayUpdateResponse, recheckNotStarted } from "../../src/services/update-result-relay.js";
import { recheckAfterUpdate, type PackageCheckDeps } from "../../src/services/package-check.js";
import { recheckNoticeKey, RECHECK_CODES } from "../../../frontend/src/services/update-result";
import { waitFor } from "../helpers/wait-for.js";
import { requestIds } from "../helpers/request-id.js";

// UPD-2a — the update journal and the list re-check after an update:
// - a re-check that cannot start is said (log + updates.check.result with the
//   reason), never silent; it starts only once THIS answer closed the update's
//   task, and never twice (a duplicate answer from a re-attached agent);
// - an agent that re-attaches replays its task log from the start: those lines
//   are not stored nor relayed again, nor a line after the task ended ("Done.");
// - one live-journal drawer for the update and the Lynis audit.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const URL = process.env.NEXUS_TEST_DATABASE_URL;
const rid = requestIds();
let n = 0x2a000;

const okUpdate = (request_id: string) => ({ action_id: "system.update", request_id, success: true, data: { success: true, output: "Installing updates...\n", package_count: 3 } });

describe("UPD-2a — the re-check after an update", () => {
  it("starts once, only when THIS answer closed the task", async () => {
    const calls: string[] = [];
    const deps = (closed: string | null) => ({
      broadcast: () => {},
      finishTask: async () => closed,
      onSucceeded: async (id: string) => void calls.push(id),
    });
    relayUpdateResponse("m1", okUpdate(rid(1)), deps("task-1"));
    await waitFor("the re-check after the first answer", () => calls.length === 1);
    relayUpdateResponse("m1", okUpdate(rid(1)), deps(null)); // duplicate: task already ended
    relayUpdateResponse("m1", { ...okUpdate(rid(2)), data: { success: false, output: "E: x" } }, deps("task-2")); // failed update
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); // let every pending .then run
    expect(calls).toEqual(["m1"]);
  });

  it("a task that could not be closed: no re-check (the lock is still held), the screen is told why", async () => {
    const sent: any[] = [];
    let rechecked = false;
    relayUpdateResponse("m1", okUpdate(rid(3)), {
      broadcast: (m) => sent.push(m),
      finishTask: async () => {
        throw new Error("db down");
      },
      onSucceeded: async () => void (rechecked = true),
    });
    await waitFor("the re-check-not-started broadcast", () => sent.some((m) => m.type === "updates.check.result"));
    expect(rechecked).toBe(false);
    expect(sent.find((m) => m.type === "updates.check.result")).toEqual(recheckNotStarted("m1", "RECHECK_NOT_STARTED", "task_not_closed"));
    expect(sent.find((m) => m.type === "updates.check.result").data).toMatchObject({ success: false, after_update: true, code: "RECHECK_NOT_STARTED" });
  });

  it("a re-check that cannot start (busy / refused) is broadcast with its reason — never silent", async () => {
    const run = async (started: any) => {
      const sent: any[] = [];
      const deps = { start: async () => started, broadcast: (m: any) => sent.push(m) } as unknown as PackageCheckDeps;
      await recheckAfterUpdate("m1", deps);
      return sent;
    };
    expect((await run({ ok: false, reason: "busy", running: { id: "t-apt" } }))[0]).toMatchObject({
      type: "updates.check.result",
      machine_id: "m1",
      data: { success: false, after_update: true, code: "RECHECK_BUSY", reason: "busy", task_id: "t-apt" },
    });
    expect((await run({ ok: false, reason: "refused", refusal: {} }))[0].data).toMatchObject({ code: "RECHECK_REFUSED" });
    expect((await run({ ok: false, reason: "not_found" }))[0].data).toMatchObject({ code: "RECHECK_NOT_STARTED" });
    // started: the check's own updates.check.result comes later, nothing now
    const okDeps = {
      start: async () => ({ ok: true, taskId: "t", requestId: rid(4) }),
      wait: () => new Promise(() => {}),
      broadcast: (m: any) => sentOk.push(m),
    } as unknown as PackageCheckDeps;
    const sentOk: any[] = [];
    await recheckAfterUpdate("m1", okDeps);
    expect(sentOk).toEqual([]);
  });

  it("the handler uses it; the screen translates every code", () => {
    expect(read("backend/src/websocket/handler.ts")).toContain("onSucceeded: (id) => recheckAfterUpdate(id, packageCheckDeps),");
    for (const c of RECHECK_CODES) expect(recheckNoticeKey(c)).toBe(`recheckNotice.${c}`);
    expect(recheckNoticeKey("weird")).toBe("recheckNotice.RECHECK_NOT_STARTED");
    for (const l of ["fr", "en"]) {
      const j = JSON.parse(read(`frontend/src/i18n/locales/${l}/updatePanel.json`));
      for (const c of RECHECK_CODES) expect(j.recheckNotice[c], `${l} ${c}`).toBeTruthy();
    }
    const panel = read("frontend/src/components/UpdatePanel.tsx");
    expect(panel).toContain("} else if (d.after_update) {");
    expect(panel).toContain("setCheckNotice(t(recheckNoticeKey(d.code)));");
  });
});

describe("UPD-2a — the live journal", () => {
  it("handler: a restarted agent's replay is expected; replayed / late lines are not relayed", () => {
    const h = read("backend/src/websocket/handler.ts");
    const est = h.indexOf("console.log(`[WS] Session established (ECDHE) for ${msg.machine_id}`);");
    expect(h.indexOf("expectTaskReplay(msg.machine_id);", est)).toBeGreaterThan(est);
    expect(h.match(/if \(p && !p\.fresh\) break;/g)).toHaveLength(3); // update, audit, task progress
  });

  it("one journal window for the update and the audit; the update opens it at start; another request's lines are ignored", () => {
    const panel = read("frontend/src/components/UpdatePanel.tsx");
    expect(panel).toContain('import TaskLogDrawer from "./TaskLogDrawer";');
    expect(panel).toMatch(/setShowLog\(true\); \/\/ UPD-2a/);
    expect(panel).toContain('if (requestEventOwner((msg.data as { request_id?: unknown })?.request_id, requestIdRef.current) === "other") return;');
    expect(panel).not.toContain("<Dialog");
    const audit = read("frontend/src/components/SecurityAuditDialog.tsx");
    expect(audit).toContain("<TaskLogDrawer");
    expect(audit).not.toContain("<Dialog");
    const drawer = read("frontend/src/components/TaskLogDrawer.tsx");
    // TASKLOG-MODAL — a centred window again (not a side drawer), closable at any time
    expect(drawer).toContain("onClose={canClose ? onClose : () => {}}");
    expect(drawer).toMatch(/<Dialog\s/);
    // a theme variable that exists (--nx-accent is defined by no theme: an invisible bar)
    expect(drawer).not.toContain("--nx-accent");
    expect(read("frontend/src/styles/themes.css")).toContain("--nx-primary:");
    for (const l of ["fr", "en"]) {
      const c = JSON.parse(read(`frontend/src/i18n/locales/${l}/common.json`));
      expect(c.taskLog.closeHint && c.taskLog.closeRunning && c.taskLog.lines_other).toBeTruthy();
    }
  });
});

describe.skipIf(!URL)("UPD-2a — replayed lines on a real PostgreSQL", () => {
  let db: PrismaClient;
  const M = "m-upd-2a";
  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: URL! } } });
    await db.machine.upsert({ where: { id: M }, create: { id: M, name: "upd-2a" }, update: {} });
  });
  afterAll(async () => {
    await db.machine.deleteMany({ where: { id: M } });
    await db.$disconnect();
  });
  beforeEach(async () => {
    await db.machineTask.deleteMany({ where: { machineId: M } });
    _resetLiveTasksForTests();
  });

  const send = (requestId: string, line?: string, percent?: number) => appendTaskProgressByRequest(M, requestId, line, percent, db);

  it("the agent re-attaches and replays its log: kept once, relayed once; then new lines go on", async () => {
    const t = await startTask(M, "SYSTEM_UPDATE", rid(++n), "u1", db);
    for (const [i, l] of ["Reading package lists...", "Unpacking openssl ...", "Setting up openssl ..."].entries()) {
      expect(await send(t.requestId, l, (i + 1) * 20)).toEqual({ taskId: t.id, fresh: true });
    }
    expect(expectTaskReplay(M)).toBe(1); // the agent restarted: its session is established again
    for (const [i, l] of ["Reading package lists...", "Unpacking openssl ...", "Setting up openssl ..."].entries()) {
      expect(await send(t.requestId, l, (i + 1) * 20)).toEqual({ taskId: t.id, fresh: false });
    }
    expect(await send(t.requestId, "Setting up curl ...", 80)).toEqual({ taskId: t.id, fresh: true });
    expect(await send(t.requestId, "Done.", 100)).toEqual({ taskId: t.id, fresh: true });
    await finishTask(t.requestId, { status: "SUCCEEDED", result: { success: true } }, db);
    // the answer re-sent after another re-attach: its "Done." again — the task ended
    expect(await send(t.requestId, "Done.", 100)).toEqual({ taskId: t.id, fresh: false });
    const row = await db.machineTask.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.log).toBe("Reading package lists...\nUnpacking openssl ...\nSetting up openssl ...\nSetting up curl ...\nDone.");
    expect(row.log!.match(/Done\./g)).toHaveLength(1);
  });

  it("a replay that diverges is new output; a replayed percent never moves the bar back", async () => {
    const t = await startTask(M, "SYSTEM_UPDATE", rid(++n), "u1", db);
    await send(t.requestId, "a", 10);
    await send(t.requestId, "b", 60);
    expectTaskReplay(M);
    expect(await send(t.requestId, undefined, 5)).toEqual({ taskId: t.id, fresh: false }); // percent only, replayed
    expect(await send(t.requestId, "a", 10)).toMatchObject({ fresh: false });
    expect(await send(t.requestId, "x", 70)).toMatchObject({ fresh: true }); // not "b": new
    expect(await send(t.requestId, "b", 75)).toMatchObject({ fresh: true }); // replay over: "b" again is a new line
    await finishTask(t.requestId, { status: "FAILED", errorCode: "X" }, db);
    const row = await db.machineTask.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.log).toBe("a\nb\nx\nb");
    expect(row.progress).toBe(75);
  });

  it("no replay expected: an identical line is a real new line (no dedup by content)", async () => {
    const t = await startTask(M, "SYSTEM_UPDATE", rid(++n), "u1", db);
    expect(await send(t.requestId, "Progress: [ 50%]", 50)).toMatchObject({ fresh: true });
    expect(await send(t.requestId, "Progress: [ 50%]", 50)).toMatchObject({ fresh: true });
  });

  it("a log longer than what is kept in memory: the whole replay is recognized", async () => {
    const t = await startTask(M, "SYSTEM_UPDATE", rid(++n), "u1", db);
    const total = TASK_LOG_MAX_LINES + 37;
    for (let i = 0; i < total; i++) await send(t.requestId, `line ${i}`);
    expectTaskReplay(M);
    for (let i = 0; i < total; i++) expect(await send(t.requestId, `line ${i}`)).toMatchObject({ fresh: false });
    expect(await send(t.requestId, "after")).toMatchObject({ fresh: true });
    await finishTask(t.requestId, { status: "SUCCEEDED" }, db);
    const log = (await db.machineTask.findUniqueOrThrow({ where: { id: t.id } })).log!.split("\n");
    expect(log).toHaveLength(TASK_LOG_MAX_LINES);
    expect(log.at(-1)).toBe("after");
    expect(new Set(log).size).toBe(log.length);
  });

  it("agent 0.3.0 (no request id): same replay rule on the running update task", async () => {
    const t = await startTask(M, "SYSTEM_UPDATE", rid(++n), "u1", db);
    expect(await appendTaskProgress(M, ["SYSTEM_UPDATE"], "one", 10, db)).toEqual({ taskId: t.id, fresh: true });
    expectTaskReplay(M);
    expect(await appendTaskProgress(M, ["SYSTEM_UPDATE"], "one", 10, db)).toEqual({ taskId: t.id, fresh: false });
    expect(await appendTaskProgress(M, ["SYSTEM_UPDATE"], "two", 20, db)).toEqual({ taskId: t.id, fresh: true });
  });

  it("another machine's re-attach does not touch this machine's tasks", async () => {
    const t = await startTask(M, "SYSTEM_UPDATE", rid(++n), "u1", db);
    await send(t.requestId, "a");
    expect(expectTaskReplay("some-other-machine")).toBe(0);
    expect(await send(t.requestId, "a")).toMatchObject({ fresh: true });
  });
});
