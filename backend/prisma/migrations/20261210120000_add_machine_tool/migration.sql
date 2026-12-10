-- BUGS-R0 2b: last known state of a tool the Security tab depends on (lynis).
CREATE TABLE "MachineTool" (
    "id" TEXT NOT NULL,
    "machineId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "installed" BOOLEAN NOT NULL,
    "version" TEXT,
    "path" TEXT,
    "source" TEXT NOT NULL,
    "detectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MachineTool_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MachineTool_machineId_name_key" ON "MachineTool"("machineId", "name");

ALTER TABLE "MachineTool" ADD CONSTRAINT "MachineTool_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine"("id") ON DELETE CASCADE ON UPDATE CASCADE;
