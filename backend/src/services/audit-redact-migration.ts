// AUDIT-REDACT — one-off rewrite of the AuditLog rows written before secrets
// were masked (agent.upgrade token, script bodies, uploaded files, SSH keys…).
// Run with src/cli/redact-audit.ts. Dry run by default; --apply rewrites.
//
// - Same code path as the live writes (convertAuditDetails → auditActionParams /
//   redactSensitive): no second implementation that could drift.
// - Idempotent: only rows whose converted details differ are updated; a second
//   run finds 0.
// - Batches of `batchSize` rows (keyset pagination on id), one transaction per
//   batch, so a large table is never loaded at once and a crash leaves every
//   row either old or converted (re-run to finish).
// - Leaves a trace: one SECURITY_ALERT entry (event audit_legacy_redacted) with
//   the number of rows rewritten per action.

import { isDeepStrictEqual } from "node:util";
import { prisma } from "./database.js";
import { convertAuditDetails, redactSensitive } from "./audit-redact.js";

export interface MigrationReport {
  scanned: number;
  changed: number; // rows that differ from the current format (rewritten if apply)
  byAction: Record<string, number>; // key: action or action:action_id
  applied: boolean;
}

export async function migrateLegacyAuditEntries(opts: { apply: boolean; batchSize?: number }): Promise<MigrationReport> {
  const batchSize = opts.batchSize ?? 500;
  const report: MigrationReport = { scanned: 0, changed: 0, byAction: {}, applied: opts.apply };
  let cursor: string | undefined;

  for (;;) {
    const rows = await prisma.auditLog.findMany({
      select: { id: true, action: true, details: true },
      orderBy: { id: "asc" },
      take: batchSize,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1].id;
    report.scanned += rows.length;

    const updates: { id: string; details: unknown }[] = [];
    for (const r of rows) {
      if (r.details === null) continue;
      const converted = convertAuditDetails(r.action, r.details);
      if (isDeepStrictEqual(converted, r.details)) continue;
      updates.push({ id: r.id, details: converted });
      const d = r.details as Record<string, unknown>;
      const key = r.action === "ACTION_REQUEST" && typeof d?.action_id === "string" ? `${r.action}:${d.action_id}` : r.action;
      report.byAction[key] = (report.byAction[key] ?? 0) + 1;
    }
    report.changed += updates.length;

    if (opts.apply && updates.length > 0) {
      await prisma.$transaction(
        updates.map((u) => prisma.auditLog.update({ where: { id: u.id }, data: { details: u.details as any } }))
      );
    }
    if (rows.length < batchSize) break;
  }

  if (opts.apply && report.changed > 0) {
    await prisma.auditLog.create({
      data: {
        action: "SECURITY_ALERT",
        resource: "audit",
        details: redactSensitive({ event: "audit_legacy_redacted", rewritten: report.changed, byAction: report.byAction }),
      },
    });
  }
  return report;
}
