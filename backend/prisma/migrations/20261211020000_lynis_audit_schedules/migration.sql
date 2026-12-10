-- LYNIS-UX-4: scheduled Lynis audits + two alert conditions
-- (HARDENING_INDEX_DROP, NEW_LYNIS_WARNING), evaluated after each audit.
-- CreateEnum
CREATE TYPE "AuditScheduleScope" AS ENUM ('MACHINE', 'GROUP');

-- CreateEnum
CREATE TYPE "AuditCadence" AS ENUM ('DAILY', 'WEEKLY');

ALTER TYPE "AlertConditionType" ADD VALUE 'HARDENING_INDEX_DROP';
ALTER TYPE "AlertConditionType" ADD VALUE 'NEW_LYNIS_WARNING';

-- CreateTable
CREATE TABLE "SecurityAuditSchedule" (
    "id" TEXT NOT NULL,
    "scope" "AuditScheduleScope" NOT NULL,
    "machineId" TEXT,
    "groupId" TEXT,
    "cadence" "AuditCadence" NOT NULL,
    "dayOfWeek" INTEGER,
    "hour" INTEGER NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "lastRunAt" TIMESTAMP(3),

    CONSTRAINT "SecurityAuditSchedule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SecurityAuditSchedule_machineId_key" ON "SecurityAuditSchedule"("machineId");

-- CreateIndex
CREATE UNIQUE INDEX "SecurityAuditSchedule_groupId_key" ON "SecurityAuditSchedule"("groupId");

-- AddForeignKey
ALTER TABLE "SecurityAuditSchedule" ADD CONSTRAINT "SecurityAuditSchedule_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SecurityAuditSchedule" ADD CONSTRAINT "SecurityAuditSchedule_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "MachineGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;
