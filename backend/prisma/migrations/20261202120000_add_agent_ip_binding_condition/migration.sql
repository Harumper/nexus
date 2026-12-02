-- INSTALL-2b-1 follow-up: event-driven alert when an authentic agent (valid
-- signature) is refused because its resolved IP differs from Machine.boundIp.
ALTER TYPE "AlertConditionType" ADD VALUE IF NOT EXISTS 'AGENT_IP_BINDING_VIOLATION';
