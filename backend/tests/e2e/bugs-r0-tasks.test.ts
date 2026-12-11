import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import {
  TASK_KEEP_PER_KIND,
  TASK_RULES,
  TaskBusyError,
  TaskMachineNotFoundError,
  _resetLiveTasksForTests,
  appendTaskProgress,
  discardTask,
  expireOverdue,
  finishTask,
  getCurrentTask,
  getLatestSucceeded,
  listTasks,
  onTaskExpired,
  startTask,
} from "../../src/services/machine-tasks.js";
import { relaySecurityAuditResponse } from "../../src/services/security-audit-relay.js";
import { auditStartedAt, isOwnTaskExpiry, runningAuditFrom } from "../../../frontend/src/services/security-audit";
import { waitFor } from "../helpers/wait-for.js";
import { requestIds } from "../helpers/request-id.js";

// BUGS-R0 2c-1 — MachineTask + the Lynis audit.
// The DB part runs against a REAL PostgreSQL with every migration applied (the
// one-running-task-per-lock rule is a partial unique index Prisma cannot
// express): NEXUS_TEST_DATABASE_URL=postgresql://… (throwaway database).
// Without it, only the structural part runs.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const URL = process.env.NEXUS_TEST_DATABASE_URL;
const rid = requestIds();
let n = 0;

describe("BUGS-R0 2c-1 — the database tests are not skipped in CI", () => {
  it("CI provides NEXUS_TEST_DATABASE_URL (service postgres in test-backend)", () => {
    if (process.env.CI) expect(URL, "NEXUS_TEST_DATABASE_URL must be set in CI: the MachineTask tests would be skipped").toBeTruthy();
    const ci = read(".gitlab-ci.yml");
    const job = ci.slice(ci.indexOf("\ntest-backend:"), ci.indexOf("\ntest-agent:"));
    expect(job).toContain("- name: postgres:16-alpine");
    expect(job).toContain('NEXUS_TEST_DATABASE_URL: "postgresql://nexus_test:nexus-ci-throwaway@postgres:5432/nexus_test"');
    expect(job).toContain('until DATABASE_URL="$NEXUS_TEST_DATABASE_URL" npx prisma migrate deploy; do');
    expect(job.indexOf("npx prisma migrate deploy")).toBeLessThan(job.indexOf("- npm run test"));
  });
});

describe.skipIf(!URL)("BUGS-R0 2c-1 — MachineTask on a real PostgreSQL", () => {
  let db: PrismaClient;
  const M = "m-task-1";
  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: URL! } } });
    await db.machine.upsert({ where: { id: M }, create: { id: M, name: "task-test" }, update: {} });
    await db.machine.upsert({ where: { id: "m-task-2" }, create: { id: "m-task-2", name: "task-test-2" }, update: {} });
  });
  afterAll(async () => {
    await db.machine.deleteMany({ where: { id: { in: [M, "m-task-2"] } } });
    await db.$disconnect();
  });
  beforeEach(async () => {
    // only this file's machines: the DB test files run in parallel on one database
    await db.machineTask.deleteMany({ where: { machineId: { in: [M, "m-task-2"] } } });
    _resetLiveTasksForTests();
    onTaskExpired(null);
  });

  it("one RUNNING audit per machine: the second start gets the running task (409 → attach)", async () => {
    const a = await startTask(M, "SECURITY_AUDIT", rid(++n), "u1", db);
    expect(a).toMatchObject({ status: "RUNNING", lockKey: "lynis", kind: "SECURITY_AUDIT" });
    const err = await startTask(M, "SECURITY_AUDIT", rid(++n), "u2", db).catch((e) => e);
    expect(err).toBeInstanceOf(TaskBusyError);
    expect(err.running.id).toBe(a.id);
    // another machine is not blocked
    await expect(startTask("m-task-2", "SECURITY_AUDIT", rid(++n), "u1", db)).resolves.toMatchObject({ status: "RUNNING" });
    // the lock is the DATABASE's (partial unique index), not this process's memory
    await expect(
      db.machineTask.create({ data: { machineId: M, kind: "SECURITY_AUDIT", lockKey: "lynis", requestId: rid(++n), expiresAt: new Date(Date.now() + 1000) } }),
    ).rejects.toMatchObject({ code: "P2002" });
    // once it is finished, a new audit may start
    await finishTask(a.requestId, { status: "FAILED", errorCode: "LYNIS_NOT_INSTALLED", error: "x" }, db);
    await expect(startTask(M, "SECURITY_AUDIT", rid(++n), "u2", db)).resolves.toMatchObject({ status: "RUNNING" });
  });

  it("requestId is unique", async () => {
    const r = rid(++n);
    await startTask(M, "SECURITY_AUDIT", r, "u1", db);
    await finishTask(r, { status: "FAILED" }, db);
    await expect(startTask(M, "SECURITY_AUDIT", r, "u1", db)).rejects.toMatchObject({ code: "P2002" });
  });

  it("unknown machine → TaskMachineNotFoundError (404)", async () => {
    await expect(startTask("nope", "SECURITY_AUDIT", rid(++n), "u1", db)).rejects.toBeInstanceOf(TaskMachineNotFoundError);
  });

  it("live resume: the running task carries its progress and the lines so far; the full result is persisted", async () => {
    const t = await startTask(M, "SECURITY_AUDIT", rid(++n), "u1", db);
    expect(await appendTaskProgress(M, "SECURITY_AUDIT", "Starting Lynis audit…", 2, db)).toEqual({ taskId: t.id, fresh: true });
    await appendTaskProgress(M, "SECURITY_AUDIT", "[+] Boot and services", 40, db);
    expect(await getCurrentTask(M, "SECURITY_AUDIT", db)).toMatchObject({
      id: t.id, status: "RUNNING", progress: 40, log: ["Starting Lynis audit…", "[+] Boot and services"],
    });
    const result = { hardening_index: 71, warnings: [{ id: "AUTH-9262", text: "w" }], suggestions: [{ id: "SSH-7408", text: "s" }], warning_count: 1, suggestion_count: 1 };
    expect(await finishTask(t.requestId, { status: "SUCCEEDED", result }, db)).toBe(t.id);
    expect(await getCurrentTask(M, "SECURITY_AUDIT", db)).toBeNull();
    const latest = await getLatestSucceeded(M, "SECURITY_AUDIT", db);
    expect(latest).toMatchObject({ id: t.id, status: "SUCCEEDED", progress: 100, result });
    const row = await db.machineTask.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.log).toBe("Starting Lynis audit…\n[+] Boot and services");
    expect(row.finishedAt).not.toBeNull();
  });

  it("after a backend restart, progress re-attaches to the running task (from the database)", async () => {
    const t = await startTask(M, "SECURITY_AUDIT", rid(++n), "u1", db);
    _resetLiveTasksForTests();
    expect(await appendTaskProgress(M, "SECURITY_AUDIT", "after restart", 60, db)).toEqual({ taskId: t.id, fresh: true });
    expect((await getCurrentTask(M, "SECURITY_AUDIT", db))?.log).toEqual(["after restart"]);
    expect(await appendTaskProgress("m-task-2", "SECURITY_AUDIT", "nobody", 1, db)).toBeNull();
  });

  it("expiry: no answer by the deadline → EXPIRED (listener told, lock released); a late answer still lands", async () => {
    const t0 = new Date("2026-12-10T10:00:00Z");
    const t = await startTask(M, "SECURITY_AUDIT", rid(++n), "u1", db, t0);
    expect(t.expiresAt.getTime() - t0.getTime()).toBe(TASK_RULES.SECURITY_AUDIT.maxMs);
    const told: string[] = [];
    onTaskExpired((e) => told.push(e.id));
    expect(await expireOverdue(db, new Date(t0.getTime() + TASK_RULES.SECURITY_AUDIT.maxMs - 1))).toEqual([]);
    const later = new Date(t0.getTime() + TASK_RULES.SECURITY_AUDIT.maxMs + 1);
    expect((await expireOverdue(db, later)).map((e) => e.id)).toEqual([t.id]);
    expect(told).toEqual([t.id]);
    expect(await db.machineTask.findUniqueOrThrow({ where: { id: t.id } })).toMatchObject({ status: "EXPIRED", errorCode: "TASK_EXPIRED" });
    // the lock is free
    const next = await startTask(M, "SECURITY_AUDIT", rid(++n), "u1", db, later);
    // the late answer of the expired one is the truth: it lands on it
    expect(await finishTask(t.requestId, { status: "SUCCEEDED", result: { hardening_index: 60 } }, db)).toBe(t.id);
    expect(await db.machineTask.findUniqueOrThrow({ where: { id: t.id } })).toMatchObject({ status: "SUCCEEDED" });
    expect(await getCurrentTask(M, "SECURITY_AUDIT", db)).toMatchObject({ id: next.id });
  });

  it("an overdue task does not hold the lock until the sweep: a new start expires it first", async () => {
    const t0 = new Date(Date.now() - TASK_RULES.SECURITY_AUDIT.maxMs - 60_000);
    const stale = await startTask(M, "SECURITY_AUDIT", rid(++n), "u1", db, t0);
    await expect(startTask(M, "SECURITY_AUDIT", rid(++n), "u1", db)).resolves.toMatchObject({ status: "RUNNING" });
    expect(await db.machineTask.findUniqueOrThrow({ where: { id: stale.id } })).toMatchObject({ status: "EXPIRED" });
  });

  it("a finished task is never re-finished; a dispatch refusal discards the task (no history entry, lock free)", async () => {
    const t = await startTask(M, "SECURITY_AUDIT", rid(++n), "u1", db);
    await finishTask(t.requestId, { status: "SUCCEEDED", result: { a: 1 } }, db);
    expect(await finishTask(t.requestId, { status: "FAILED", errorCode: "X" }, db)).toBeNull();
    const r = await startTask(M, "SECURITY_AUDIT", rid(++n), "u1", db);
    await discardTask(r.id, db);
    expect(await db.machineTask.findUnique({ where: { id: r.id } })).toBeNull();
    await expect(startTask(M, "SECURITY_AUDIT", rid(++n), "u1", db)).resolves.toBeTruthy();
  });

  it(`keeps the ${TASK_KEEP_PER_KIND} most recent finished tasks per machine and kind`, async () => {
    const base = Date.parse("2026-01-01T00:00:00Z");
    await db.machineTask.createMany({
      data: Array.from({ length: TASK_KEEP_PER_KIND + 5 }, (_, i) => ({
        machineId: M, kind: "SECURITY_AUDIT", lockKey: "lynis", status: "FAILED" as const, requestId: rid(1_000_000 + i),
        startedAt: new Date(base + i * 1000), expiresAt: new Date(base + i * 1000 + 1), finishedAt: new Date(base + i * 1000),
      })),
    });
    await db.machineTask.create({ data: { machineId: "m-task-2", kind: "SECURITY_AUDIT", status: "FAILED", requestId: rid(2_000_000), expiresAt: new Date(base) } });
    const t = await startTask(M, "SECURITY_AUDIT", rid(++n), "u1", db);
    await finishTask(t.requestId, { status: "SUCCEEDED", result: {} }, db);
    expect(await db.machineTask.count({ where: { machineId: M } })).toBe(TASK_KEEP_PER_KIND);
    expect(await db.machineTask.findUnique({ where: { id: t.id } })).not.toBeNull(); // the newest stays
    expect(await db.machineTask.findUnique({ where: { requestId: rid(1_000_000) } })).toBeNull(); // the oldest goes
    expect(await db.machineTask.count({ where: { machineId: "m-task-2" } })).toBe(1); // other machines untouched
    expect((await listTasks(M, "SECURITY_AUDIT", 500, db)).length).toBe(TASK_KEEP_PER_KIND);
  });

  it("the relay ends the task with the agent's real answer (success → full result, failure → its code)", async () => {
    const ok = await startTask(M, "SECURITY_AUDIT", rid(++n), "u1", db);
    const deps = { broadcast: () => {}, record: async () => {}, finishTask: (r: string, o: any) => finishTask(r, o, db) };
    relaySecurityAuditResponse(M, { action_id: "security.audit", request_id: ok.requestId, success: true, data: { hardening_index: 70, warnings: [] } }, deps);
    await waitFor("the audit task to be SUCCEEDED with the agent's result", async () =>
      expect(await db.machineTask.findUniqueOrThrow({ where: { id: ok.id } })).toMatchObject({ status: "SUCCEEDED", result: { hardening_index: 70, warnings: [] } }));
    const ko = await startTask(M, "SECURITY_AUDIT", rid(++n), "u1", db);
    relaySecurityAuditResponse(M, { action_id: "security.audit", request_id: ko.requestId, success: false, error: "lynis not installed: audit unavailable." }, deps);
    await waitFor("the audit task to be FAILED with LYNIS_NOT_INSTALLED", async () =>
      expect(await db.machineTask.findUniqueOrThrow({ where: { id: ko.id } })).toMatchObject({ status: "FAILED", errorCode: "LYNIS_NOT_INSTALLED" }));
  });
});

describe("BUGS-R0 2c-1 — wiring", () => {
  it("migration: enum, unique requestId, partial unique index on (machineId, lockKey) WHERE RUNNING, cascade", () => {
    const sql = read("backend/prisma/migrations/20261210140000_add_machine_task/migration.sql");
    expect(sql).toContain(`CREATE TYPE "MachineTaskStatus" AS ENUM ('RUNNING', 'SUCCEEDED', 'FAILED', 'EXPIRED');`);
    expect(sql).toContain('CREATE UNIQUE INDEX "MachineTask_requestId_key"');
    expect(sql).toContain(`CREATE UNIQUE INDEX "MachineTask_running_lock_key" ON "MachineTask"("machineId", "lockKey") WHERE "status" = 'RUNNING' AND "lockKey" IS NOT NULL;`);
    expect(sql).toContain("ON DELETE CASCADE");
    expect(read("backend/prisma/schema.prisma")).toMatch(/model MachineTask \{[\s\S]*?requestId\s+String\s+@unique/);
  });

  it("the audit route records the task BEFORE sending, with the same request_id; 409 TASK_RUNNING + the task; refusal discards", () => {
    const r = read("backend/src/routes/security.ts");
    const route = r.slice(r.indexOf('"/api/machines/:id/security/audit"'), r.indexOf('"/api/machines/:id/security/lynis"'));
    expect(route.indexOf('startTask(id, "SECURITY_AUDIT", requestId, user?.sub)')).toBeLessThan(route.indexOf("dispatchAction("));
    expect(route).toContain("{ requestId }");
    expect(route).toContain('code: "TASK_RUNNING"');
    expect(route).toContain("task: toPublicTask(err.running, { log: true }),");
    expect(route).toMatch(/if \(!result\.success \|\| !result\.requestId\) \{\s*await discardTask\(task\.id\);/);
    const d = read("backend/src/services/action-dispatcher.ts");
    expect(d).toContain("const requestId = opts?.requestId ?? newRequestId();");
    expect(d).toContain("const REQUEST_ID_RE = /^req_[0-9a-f]{32}$/;");
  });

  it("handler: progress lines feed the running audit task; the relay ends it; expiry swept every minute and broadcast", () => {
    const h = read("backend/src/websocket/handler.ts");
    // 2d agents send the request id (that task); 0.3.0 → the running audit
    expect(h).toContain('appendTaskProgressByRequest(machineId, payload.request_id, payload?.line, payload?.percent, undefined, payload?.offset)');
    expect(h).toContain(': appendTaskProgress(machineId, "SECURITY_AUDIT", payload?.line, payload?.percent)');
    expect(h).toContain("data: { ...payload, task_id: p?.taskId ?? null },");
    expect(h).toContain("finishTask: (requestId, outcome) => finishTask(requestId, outcome),");
    const i = read("backend/src/index.ts");
    expect(i).toContain('jitteredInterval("task-expiry", () => expireOverdue(), 60_000)');
    expect(i).toContain('type: "task.updated"');
    expect(i).toContain("await app.register(taskRoutes);");
  });

  it("the tab: a RUNNING audit is followed (attached, behind the “Audit running…” indicator); the last audit's FULL result is shown with its date", () => {
    const tab = read("frontend/src/components/SecurityTab.tsx");
    expect(tab).toContain('api.currentTask(machineId, "SECURITY_AUDIT")');
    expect(tab).toContain('api.latestTask(machineId, "SECURITY_AUDIT")');
    // LYNIS-UX-5 — followed in the background: "Audit running…" reopens its drawer
    expect(tab).toMatch(/if \(current\?\.status === "RUNNING"\) \{[^}]*setAuditAttach\(current\);\s*setAuditStatus\("working"\);\s*setAuditOpen\(true\);\s*setAuditVisible\(false\);/);
    expect(tab).toContain("attach={auditAttach}");
    expect(tab).toContain('t("lastAudit", { date: formatDateTime(resultAt, NO_SECONDS) })');
    const dlg = read("frontend/src/components/SecurityAuditDialog.tsx");
    expect(dlg).toMatch(/if \(attach\) \{\s*launchedRef\.current = true;[^\n]*\s*follow\(attach\);\s*return;/);
    expect(dlg).toMatch(/const running = runningAuditFrom\(err\);\s*if \(running\) \{\s*follow\(running\);/);
    expect(dlg).toContain("} else if (isOwnTaskExpiry(msg, requestIdRef.current)) {");
    for (const l of ["fr", "en"]) {
      const j = JSON.parse(read(`frontend/src/i18n/locales/${l}/security.json`));
      expect(j.auditDialog.resumed).toBeTruthy();
      expect(j.lastAudit).toContain("{{date}}");
    }
  });
});

describe("BUGS-R0 2c-1 — the dialog's rules", () => {
  const running = { id: "t1", kind: "SECURITY_AUDIT", status: "RUNNING" as const, requestId: "req_a", progress: 40, startedAt: "2026-12-10T10:00:00.000Z", expiresAt: "x", finishedAt: null, errorCode: null, error: null, log: ["a"] };
  it("409 TASK_RUNNING → the running task to follow; anything else → null", () => {
    expect(runningAuditFrom({ status: 409, body: { code: "TASK_RUNNING", task: running } })).toEqual(running);
    expect(runningAuditFrom({ status: 409, body: { code: "OTHER", task: running } })).toBeNull();
    expect(runningAuditFrom({ status: 503, body: { code: "TASK_RUNNING", task: running } })).toBeNull();
    expect(runningAuditFrom({ status: 409, body: { code: "TASK_RUNNING", task: { ...running, status: "SUCCEEDED" } } })).toBeNull();
    expect(runningAuditFrom(new Error("x"))).toBeNull();
  });
  it("elapsed time counts from the task's start (never in the future)", () => {
    const now = Date.parse("2026-12-10T10:03:00Z");
    expect(auditStartedAt(running, now)).toBe(Date.parse("2026-12-10T10:00:00Z"));
    expect(auditStartedAt({ startedAt: "2026-12-10T11:00:00Z" }, now)).toBe(now);
    expect(auditStartedAt(null, now)).toBe(now);
  });
  it("an expiry ends only OUR audit", () => {
    const msg = { type: "task.updated", data: { request_id: "req_a", status: "EXPIRED" } };
    expect(isOwnTaskExpiry(msg, "req_a")).toBe(true);
    expect(isOwnTaskExpiry(msg, "req_b")).toBe(false);
    expect(isOwnTaskExpiry(msg, null)).toBe(false);
    expect(isOwnTaskExpiry({ type: "task.updated", data: { request_id: "req_a", status: "SUCCEEDED" } }, "req_a")).toBe(false);
  });
});
