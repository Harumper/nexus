-- BUGS-R0 2c-1 — MachineTask: long actions followed from start to end.

-- CreateEnum
CREATE TYPE "MachineTaskStatus" AS ENUM ('RUNNING', 'SUCCEEDED', 'FAILED', 'EXPIRED');

-- CreateTable
CREATE TABLE "MachineTask" (
    "id" TEXT NOT NULL,
    "machineId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "lockKey" TEXT,
    "status" "MachineTaskStatus" NOT NULL DEFAULT 'RUNNING',
    "requestId" TEXT NOT NULL,
    "userId" TEXT,
    "progress" INTEGER NOT NULL DEFAULT 0,
    "log" TEXT,
    "result" JSONB,
    "errorCode" TEXT,
    "error" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "MachineTask_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MachineTask_requestId_key" ON "MachineTask"("requestId");

-- CreateIndex
CREATE INDEX "MachineTask_machineId_kind_startedAt_idx" ON "MachineTask"("machineId", "kind", "startedAt");

-- CreateIndex
CREATE INDEX "MachineTask_status_expiresAt_idx" ON "MachineTask"("status", "expiresAt");

-- One RUNNING task per machine and lock key (not expressible in schema.prisma).
CREATE UNIQUE INDEX "MachineTask_running_lock_key" ON "MachineTask"("machineId", "lockKey") WHERE "status" = 'RUNNING' AND "lockKey" IS NOT NULL;

-- AddForeignKey
ALTER TABLE "MachineTask" ADD CONSTRAINT "MachineTask_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine"("id") ON DELETE CASCADE ON UPDATE CASCADE;
