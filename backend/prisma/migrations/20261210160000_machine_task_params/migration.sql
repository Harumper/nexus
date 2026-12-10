-- BUGS-R0 2c — a task keeps its (validated) params: which packages a
-- PACKAGE_INSTALL / PACKAGE_REMOVE is about, for a screen that comes back to it.
ALTER TABLE "MachineTask" ADD COLUMN "params" JSONB;
