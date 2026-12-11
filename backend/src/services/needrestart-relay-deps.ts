// UPD-2e — the database side of the needrestart relay (kept out of
// needrestart-state.ts, which stays pure and testable without a database).
import { Prisma } from "@prisma/client";
import { prisma } from "./database.js";
import type { NeedRestartState } from "./needrestart-state.js";

export { relayNeedRestart } from "./needrestart-state.js";

export async function saveNeedRestartState(machineId: string, state: NeedRestartState): Promise<void> {
  await prisma.machine.update({ where: { id: machineId }, data: { needRestart: state as unknown as Prisma.InputJsonValue } });
}
