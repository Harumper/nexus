-- INSTALL-2e: local session generation (logout / password change / reset-admin
-- revoke every local session of the account). Default 0 = JWTs issued before
-- this migration (no "tv" claim, read as 0) stay valid at deployment.
ALTER TABLE "User" ADD COLUMN "tokenVersion" INTEGER NOT NULL DEFAULT 0;

ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'USER_PASSWORD_CHANGE';
