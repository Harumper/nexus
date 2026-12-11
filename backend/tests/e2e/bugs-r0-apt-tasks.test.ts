import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { PrismaClient } from "@prisma/client";
import {
  APT_UPDATE_KINDS,
  TaskBusyError,
  _resetLiveTasksForTests,
  appendTaskProgress,
  finishTask,
  getCurrentTask,
  getLatestFinished,
  getLatestSucceeded,
  startTask,
} from "../../src/services/machine-tasks.js";
import { startTaskedAction } from "../../src/services/task-dispatch.js";
import { startPackageCheck, type PackageCheckDeps } from "../../src/services/package-check.js";
import { relayUpdateResponse } from "../../src/services/update-result-relay.js";
import { waitFor } from "../helpers/wait-for.js";
import { requestIds } from "../helpers/request-id.js";

// BUGS-R0 2c-2 — the apt tasks (list check, system update) on a REAL
// PostgreSQL (NEXUS_TEST_DATABASE_URL; run in CI by test-backend).

const URL = process.env.NEXUS_TEST_DATABASE_URL;
const rid = requestIds();
const LIST = { package_manager: "apt", total_updates: 2, security_updates: 1, packages: [{ name: "openssl", current_version: "3.0.13-0ubuntu3.4", new_version: "3.0.13-0ubuntu3.5", security_update: true }, { name: "curl", current_version: "8.5.0-2ubuntu10.5", new_version: "8.5.0-2ubuntu10.6", security_update: false }] };

describe.skipIf(!URL)("BUGS-R0 2c-2 — apt tasks on a real PostgreSQL", () => {
  let db: PrismaClient;
  const M = "m-apt-1";
  const sent: Array<{ action: string; requestId?: string }> = [];
  const answers = new Map<string, unknown>();
  const broadcasts: any[] = [];

  // startTaskedAction wired to the test database and a fake agent
  const tdeps = () => ({
    startTask: (m: string, k: any, r: string, u?: string) => startTask(m, k, r, u, db),
    discardTask: async (id: string) => void (await db.machineTask.delete({ where: { id } })),
    dispatch: async (_m: string, a: { action_id: string }, _u?: string, role?: string, o?: { requestId?: string }) => {
      if (a.action_id.startsWith("system.update") && role === "READONLY") return { success: false, error: "Role READONLY cannot run " + a.action_id };
      sent.push({ action: a.action_id, requestId: o?.requestId });
      return { success: true, requestId: o?.requestId ?? rid() };
    },
  });
  const checkDeps = (): PackageCheckDeps => ({
    start: (m, a, p, u) => startTaskedAction(m, a, p, u, tdeps() as any),
    dispatch: async (_m, a) => {
      const r = rid();
      sent.push({ action: a.action_id, requestId: r });
      answers.set(r, { holds: ["linux-image-generic"], count: 1 });
      return { success: true, requestId: r };
    },
    // the agent answers whenever the test sets it; none within 300 ms = failure
    wait: async (requestId) => {
      await waitFor(`the agent's answer to ${requestId}`, () => answers.has(requestId), { timeoutMs: 300 }).catch(() => {
        throw new Error("no answer");
      });
      return answers.get(requestId);
    },
    finish: (r, o) => finishTask(r, o, db),
    broadcast: (msg) => broadcasts.push(msg),
  });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: URL! } } });
    await db.machine.upsert({ where: { id: M }, create: { id: M, name: "apt-test" }, update: {} });
  });
  afterAll(async () => {
    await db.machine.deleteMany({ where: { id: M } });
    await db.$disconnect();
  });
  beforeEach(async () => {
    await db.machineTask.deleteMany({ where: { machineId: M } });
    _resetLiveTasksForTests();
    sent.length = 0;
    answers.clear();
    broadcasts.length = 0;
  });

  it("one apt task per machine: a running check blocks an update (and vice versa), Lynis is another lock", async () => {
    const check = await startTask(M, "PACKAGE_CHECK", rid(), "u1", db);
    expect(await startTask(M, "SYSTEM_UPDATE", rid(), "u1", db).catch((e) => e)).toBeInstanceOf(TaskBusyError);
    expect(await startTask(M, "SYSTEM_UPDATE_SECURITY", rid(), "u1", db).catch((e) => e)).toBeInstanceOf(TaskBusyError);
    await expect(startTask(M, "SECURITY_AUDIT", rid(), "u1", db)).resolves.toBeTruthy();
    await finishTask(check.requestId, { status: "SUCCEEDED", result: {} }, db);
    const upd = await startTask(M, "SYSTEM_UPDATE", rid(), "u1", db);
    const busy = await startTask(M, "PACKAGE_CHECK", rid(), "u1", db).catch((e) => e);
    expect(busy).toBeInstanceOf(TaskBusyError);
    expect(busy.running.id).toBe(upd.id);
  });

  it("the check keeps the list WITH its holds and date (BUG 4); the panel gets it back on opening", async () => {
    const started = await startPackageCheck(M, { sub: "u1", role: "READONLY" }, checkDeps());
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    answers.set(started.requestId, LIST);
    await started.done;
    expect(sent.map((s) => s.action)).toEqual(["system.package_list", "package.holds_list"]);
    expect(sent[0].requestId).toBe(started.requestId); // recorded before sending
    const latest = await getLatestSucceeded(M, "PACKAGE_CHECK", db);
    expect(latest).toMatchObject({ kind: "PACKAGE_CHECK", status: "SUCCEEDED", result: { ...LIST, holds: ["linux-image-generic"] } });
    expect(latest?.finishedAt).toBeTruthy();
    expect(broadcasts).toEqual([
      expect.objectContaining({ type: "updates.check.result", machine_id: M, data: expect.objectContaining({ success: true, task_id: started.taskId }) }),
    ]);
  });

  it("UPD-2c: the agent's check carries its holds (apt_holds) — no package.holds_list round trip; a holds error falls back to it", async () => {
    const a = await startPackageCheck(M, undefined, checkDeps());
    if (!a.ok) throw new Error("not started");
    answers.set(a.requestId, { ...LIST, apt_holds: ["libc-bin"], simulation_ok: true, deferred_by: { held: 1, phased: 0, kept_back: 0 } });
    await a.done;
    expect(sent.map((s) => s.action)).toEqual(["system.package_list"]);
    expect((await getLatestSucceeded(M, "PACKAGE_CHECK", db))?.result).toMatchObject({ holds: ["libc-bin"], simulation_ok: true });
    sent.length = 0;
    const b = await startPackageCheck(M, undefined, checkDeps());
    if (!b.ok) throw new Error("not started");
    answers.set(b.requestId, { ...LIST, apt_holds: [], holds_error: "apt-mark showhold failed: exit status 1" });
    await b.done;
    expect(sent.map((s) => s.action)).toEqual(["system.package_list", "package.holds_list"]);
    expect((await getLatestSucceeded(M, "PACKAGE_CHECK", db))?.result).toMatchObject({ holds: ["linux-image-generic"] });
  });

  it("an up-to-date machine (packages: null from Go) is kept as an empty list; a failed check keeps the previous list", async () => {
    const a = await startPackageCheck(M, undefined, checkDeps());
    if (!a.ok) throw new Error("not started");
    answers.set(a.requestId, { total_updates: 0, security_updates: 0, packages: null });
    await a.done;
    expect((await getLatestSucceeded(M, "PACKAGE_CHECK", db))?.result).toMatchObject({ packages: [], total_updates: 0 });
    const b = await startPackageCheck(M, undefined, checkDeps());
    if (!b.ok) throw new Error("not started");
    await b.done; // no answer → FAILED
    expect(await db.machineTask.findUniqueOrThrow({ where: { requestId: b.requestId } })).toMatchObject({ status: "FAILED", errorCode: "CHECK_FAILED" });
    expect((await getLatestSucceeded(M, "PACKAGE_CHECK", db))?.requestId).toBe(a.requestId);
    expect(broadcasts.at(-1).data).toMatchObject({ success: false, code: "CHECK_FAILED" });
  });

  it("the update: live resume (progress lines), outcome AND 3a code persisted; success re-checks the list once the lock is free", async () => {
    const started = await startTaskedAction(M, "system.update", {}, { sub: "u1", role: "OPERATOR" }, tdeps() as any);
    if (!started.ok) throw new Error("not started");
    expect(await appendTaskProgress(M, APT_UPDATE_KINDS, "Reading package lists...", 10, db)).toEqual({ taskId: started.taskId, fresh: true });
    await appendTaskProgress(M, APT_UPDATE_KINDS, "Unpacking openssl ...", 55, db);
    expect(await getCurrentTask(M, ["PACKAGE_CHECK", ...APT_UPDATE_KINDS], db)).toMatchObject({
      kind: "SYSTEM_UPDATE", progress: 55, log: ["Reading package lists...", "Unpacking openssl ..."],
    });
    let recheckStarted: unknown = null;
    relayUpdateResponse(M, { action_id: "system.update", request_id: started.requestId, success: true, data: { success: true, output: "Installing updates...\n", package_count: 2 } }, {
      broadcast: () => {},
      finishTask: (r, o) => finishTask(r, o, db),
      onSucceeded: async (id) => {
        recheckStarted = await startTask(id, "PACKAGE_CHECK", rid(), undefined, db); // must not be busy
      },
    });
    await waitFor("the update task SUCCEEDED, then the package check started", async () => {
      expect(await db.machineTask.findUniqueOrThrow({ where: { requestId: started.requestId } })).toMatchObject({
        status: "SUCCEEDED", progress: 100, log: "Reading package lists...\nUnpacking openssl ...", result: { success: true, package_count: 2, code: null },
      });
      expect(recheckStarted).toMatchObject({ kind: "PACKAGE_CHECK", status: "RUNNING" });
    });
  });

  it("a failed update keeps its 3a code (EXDEV / dpkg) and does NOT re-check", async () => {
    const started = await startTaskedAction(M, "system.update_security", {}, { sub: "u1", role: "OPERATOR" }, tdeps() as any);
    if (!started.ok) throw new Error("not started");
    let rechecked = false;
    relayUpdateResponse(M, {
      action_id: "system.update_security", request_id: started.requestId, success: true,
      data: { success: false, output: "Installing updates...\ndpkg: error processing archive base-files (--unpack):\n unable to make backup link of './usr/lib/os-release': Invalid cross-device link\nErrors were encountered while processing:\n", error_output: "exit status 100" },
    }, { broadcast: () => {}, finishTask: (r, o) => finishTask(r, o, db), onSucceeded: async () => { rechecked = true; } });
    const t = await waitFor("the security update task FAILED with SANDBOX_EXDEV", async () => {
      const t = await getLatestFinished(M, APT_UPDATE_KINDS, db);
      expect(t).toMatchObject({ requestId: started.requestId, status: "FAILED" });
      return t;
    });
    expect(t).toMatchObject({ kind: "SYSTEM_UPDATE_SECURITY", status: "FAILED", errorCode: "SANDBOX_EXDEV", result: { dpkg_incomplete: true, code: "SANDBOX_EXDEV" } });
    expect(rechecked).toBe(false);
  });

  it("a refused update (READONLY) leaves no task and no lock", async () => {
    const r = await startTaskedAction(M, "system.update", {}, { sub: "u2", role: "READONLY" }, tdeps() as any);
    expect(r).toMatchObject({ ok: false, reason: "refused" });
    expect(await db.machineTask.count({ where: { machineId: M } })).toBe(0);
    expect(sent).toEqual([]);
  });
});
