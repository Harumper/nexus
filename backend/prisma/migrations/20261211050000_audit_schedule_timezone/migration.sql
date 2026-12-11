-- LYNIS-UX-6a — a scheduled audit = a local time (hour, minute) in an IANA time
-- zone; its slots are computed by croner (services/audit-scheduler.ts).
-- Existing schedules: timeZone 'UTC', minute 0 = exactly the same runs as before.
ALTER TABLE "SecurityAuditSchedule" ADD COLUMN "minute" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "SecurityAuditSchedule" ADD CONSTRAINT "SecurityAuditSchedule_minute_range" CHECK ("minute" >= 0 AND "minute" <= 59);
ALTER TABLE "SecurityAuditSchedule" ADD COLUMN "timeZone" TEXT NOT NULL DEFAULT 'UTC';
-- the sweep's cursor; null = a schedule from before UX-6a (the sweep derives it)
ALTER TABLE "SecurityAuditSchedule" ADD COLUMN "nextRunAt" TIMESTAMP(3);

-- the slot a scheduled audit fulfils: two sweeps (two backends) never start the
-- same slot twice on a machine. NULL (audits started by hand) never collides.
ALTER TABLE "MachineTask" ADD COLUMN "scheduledSlot" TIMESTAMP(3);
CREATE UNIQUE INDEX "MachineTask_machineId_scheduledSlot_key" ON "MachineTask"("machineId", "scheduledSlot");
