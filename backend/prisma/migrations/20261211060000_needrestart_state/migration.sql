-- UPD-2e — why a reboot is required (heartbeat reboot_reasons) and the
-- agent's last needrestart scan of this boot. Additive, nullable / defaulted:
-- nothing to backfill (an agent before 0.5.0 never sends them).
ALTER TABLE "Machine" ADD COLUMN     "needRestart" JSONB,
ADD COLUMN     "rebootReasons" TEXT[] DEFAULT ARRAY[]::TEXT[];
