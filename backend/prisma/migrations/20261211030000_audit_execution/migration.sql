-- LYNIS-AGENT — how each Lynis audit ran. Existing rows came from agents up to
-- 0.4.0 (Lynis inside the agent's sandbox): LEGACY_AGENT, via the default.
CREATE TYPE "AuditExecution" AS ENUM ('TRANSIENT', 'UNIT_FALLBACK', 'LEGACY_AGENT');

ALTER TABLE "SecurityScan" ADD COLUMN "execution" "AuditExecution" NOT NULL DEFAULT 'LEGACY_AGENT';
