-- LYNIS-UX-2: findings of each audit (comparison, fleet view) and accepted
-- findings. AuditAction gains FINDING_ACCEPTED / FINDING_REVOKED.
-- CreateEnum
CREATE TYPE "FindingAcceptanceStatus" AS ENUM ('ACCEPTED', 'NOT_APPLICABLE');

ALTER TYPE "AuditAction" ADD VALUE 'FINDING_ACCEPTED';
ALTER TYPE "AuditAction" ADD VALUE 'FINDING_REVOKED';

-- AlterTable
ALTER TABLE "SecurityScan" ADD COLUMN     "findingsSource" TEXT;

-- CreateTable
CREATE TABLE "SecurityFinding" (
    "id" TEXT NOT NULL,
    "scanId" TEXT NOT NULL,
    "machineId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "testId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "detail" TEXT,
    "field" TEXT,
    "value" TEXT,
    "prefval" TEXT,

    CONSTRAINT "SecurityFinding_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FindingAcceptance" (
    "id" TEXT NOT NULL,
    "machineId" TEXT NOT NULL,
    "testId" TEXT NOT NULL,
    "key" TEXT,
    "status" "FindingAcceptanceStatus" NOT NULL,
    "reason" TEXT NOT NULL,
    "userId" TEXT,
    "username" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "revokedBy" TEXT,

    CONSTRAINT "FindingAcceptance_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SecurityFinding_scanId_idx" ON "SecurityFinding"("scanId");

-- CreateIndex
CREATE INDEX "SecurityFinding_machineId_key_idx" ON "SecurityFinding"("machineId", "key");

-- CreateIndex
CREATE INDEX "SecurityFinding_key_idx" ON "SecurityFinding"("key");

-- CreateIndex
CREATE INDEX "FindingAcceptance_machineId_revokedAt_idx" ON "FindingAcceptance"("machineId", "revokedAt");

-- AddForeignKey
ALTER TABLE "SecurityFinding" ADD CONSTRAINT "SecurityFinding_scanId_fkey" FOREIGN KEY ("scanId") REFERENCES "SecurityScan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FindingAcceptance" ADD CONSTRAINT "FindingAcceptance_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine"("id") ON DELETE CASCADE ON UPDATE CASCADE;
