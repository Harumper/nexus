-- INSTALL-2c/2d: audit the first-admin creation (setup wizard) and the
-- reset-admin CLI.
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'USER_CREATE';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'USER_PASSWORD_RESET';
