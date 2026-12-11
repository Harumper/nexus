import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";

// SEC-CRIT on a real PostgreSQL: the isCritical flag read from the DB refuses
// the removal of a critical package BEFORE any MachineTask row exists (no
// RUNNING task, no apt lock taken), on the task path and the apt-locked path.
vi.hoisted(() => {
  if (process.env.NEXUS_TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.NEXUS_TEST_DATABASE_URL;
});
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: () => {} }));

const URL = process.env.NEXUS_TEST_DATABASE_URL;
describe.skipIf(!URL)("SEC-CRIT — on a real PostgreSQL", () => {
  const ID = "m-sec-crit";
  let prisma: typeof import("../../src/services/database.js").prisma;
  beforeAll(async () => {
    prisma = (await import("../../src/services/database.js")).prisma;
    await prisma.machine.upsert({ where: { id: ID }, create: { id: ID, name: ID, status: "ONLINE", isCritical: true }, update: { isCritical: true } });
  });
  afterAll(async () => {
    await prisma.machineTask.deleteMany({ where: { machineId: ID } });
    await prisma.machine.deleteMany({ where: { id: ID } });
    await prisma.$disconnect();
  });

  it("critical package removal refused, no task row; the same list on a non-critical machine goes on to the dispatch", async () => {
    const { startTaskedAction } = await import("../../src/services/task-dispatch.js");
    const { startLockedAction } = await import("../../src/services/locked-action.js");
    for (const packages of [["jq", "openssh-server"], ["ssh."]]) {
      const r = await startTaskedAction(ID, "package.remove", { packages }, { sub: "u1", role: "ADMIN" });
      expect(r).toMatchObject({ ok: false, reason: "refused", refusal: { code: "CRITICAL_PROTECTED" } });
    }
    expect(await startLockedAction(ID, { action_id: "system.reboot" }, { sub: "u1", role: "ADMIN" })).toMatchObject({ ok: false, reason: "refused" });
    expect(await prisma.machineTask.count({ where: { machineId: ID } })).toBe(0);

    await prisma.machine.update({ where: { id: ID }, data: { isCritical: false } });
    // not critical: the check lets it through; the task is recorded, then the
    // dispatch is refused (no agent connected) and the task discarded
    const r = await startTaskedAction(ID, "package.remove", { packages: ["openssh-server"] }, { sub: "u1", role: "ADMIN" });
    expect(r).toMatchObject({ ok: false, reason: "refused", refusal: { code: "AGENT_NOT_CONNECTED" } });
  });
});
