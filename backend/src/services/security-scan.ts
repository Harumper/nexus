import { prisma } from "./database.js";
import { evaluateHardeningAlerts } from "./alert-engine.js";
import { normalizeAudit } from "./lynis-findings.js";
import { applyAutoAcceptances } from "./finding-acceptances.js";
import { executionOf } from "./audit-baseline.js";

// Raw data returned by the security.audit agent action.
export interface AuditData {
  hardening_index?: number;
  warning_count?: number;
  suggestion_count?: number;
  lynis_version?: string;
  fail2ban_active?: boolean;
  auto_updates_active?: boolean;
  ssh_hardened?: boolean;
  firewall_active?: boolean;
  [k: string]: unknown;
}

/** LYNIS-UX-2 — findings are kept for this many most recent audits per machine (the scan rows themselves stay, for the trend). */
export const FINDINGS_KEEP_PER_MACHINE = 100;

// Persists a history point (summary) from an audit result, WITH its findings
// (LYNIS-UX-2: comparison between audits, fleet view), then (re)evaluates the
// posture alerts for the machine. Called when the agent returns its
// security.audit response (asynchronous dispatch).
export async function recordSecurityScan(machineId: string, data: AuditData): Promise<void> {
  const n = normalizeAudit(data);
  await prisma.securityScan.create({
    data: {
      machineId,
      hardeningIndex: typeof data.hardening_index === "number" ? data.hardening_index : -1,
      warningCount: Number(data.warning_count) || 0,
      suggestionCount: Number(data.suggestion_count) || 0,
      lynisVersion: data.lynis_version || null,
      fail2banActive: !!data.fail2ban_active,
      autoUpdatesActive: !!data.auto_updates_active,
      sshHardened: !!data.ssh_hardened,
      firewallActive: !!data.firewall_active,
      findingsSource: n.source,
      execution: executionOf(data),
      findings: {
        create: n.findings.map((f) => ({
          machineId,
          key: f.key,
          testId: f.testId,
          kind: f.kind,
          text: f.text,
          detail: f.detail,
          field: f.field,
          value: f.value,
          prefval: f.prefval,
        })),
      },
    },
  });
  await pruneOldFindings(machineId);
  // LYNIS-AGENT — e.g. IP forwarding with Docker present: "not applicable", automatically.
  await applyAutoAcceptances(machineId, n.findings, data);

  // The score just measured may cross an alert threshold.
  await evaluateHardeningAlerts(machineId);
}

/** Drops the findings of the audits older than the last FINDINGS_KEEP_PER_MACHINE (scan rows kept). */
export async function pruneOldFindings(machineId: string, keep = FINDINGS_KEEP_PER_MACHINE): Promise<number> {
  const old = await prisma.securityScan.findMany({
    where: { machineId },
    orderBy: { scannedAt: "desc" },
    skip: keep,
    select: { id: true },
  });
  if (old.length === 0) return 0;
  const r = await prisma.securityFinding.deleteMany({ where: { scanId: { in: old.map((s) => s.id) } } });
  return r.count;
}
