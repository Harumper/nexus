// AUDIT-REDACT — convert the audit entries written before secrets were masked.
//
//   docker exec nexus-backend node dist/cli/redact-audit.js            # dry run: count only
//   docker exec nexus-backend node dist/cli/redact-audit.js --apply    # rewrite
//
// Rewrites AuditLog.details into the current format: secrets → "[redacted]",
// script / uploaded file → { sha256, bytes } (+ path for fs.upload), SSH public
// key → fingerprint. Idempotent (a second --apply rewrites 0 rows). Take a DB
// backup first: the old values are gone for good once rewritten — that is the
// point, but it also means the operation cannot be undone.

import { prisma } from "../services/database.js";
import { migrateLegacyAuditEntries } from "../services/audit-redact-migration.js";

const USAGE = `Usage: node dist/cli/redact-audit.js [--apply] [--batch <n>]

  (no flag)    dry run: count the audit entries that still hold a secret,
               a script body, a file content or an SSH key in clear
  --apply      rewrite them into the current format (irreversible: back up first)
  --batch <n>  rows per transaction (default 500)`;

export function parseArgs(argv: string[]): { apply: boolean; batchSize: number } | { error: string } | { help: true } {
  const out = { apply: false, batchSize: 500 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") return { help: true };
    if (a === "--apply") out.apply = true;
    else if (a === "--batch") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1 || n > 10_000) return { error: "--batch needs an integer between 1 and 10000" };
      out.batchSize = n;
    } else return { error: `Unknown argument: ${a}` };
  }
  return out;
}

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if ("help" in parsed) {
    console.log(USAGE);
    return 0;
  }
  if ("error" in parsed) {
    console.error(`Error: ${parsed.error}\n\n${USAGE}`);
    return 2;
  }
  const r = await migrateLegacyAuditEntries({ apply: parsed.apply, batchSize: parsed.batchSize });
  const verb = r.applied ? "rewritten" : "to rewrite";
  console.log(`[redact-audit] ${r.scanned} entries scanned, ${r.changed} ${verb}.`);
  for (const [k, n] of Object.entries(r.byAction).sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${n}`);
  if (!r.applied && r.changed > 0) console.log("[redact-audit] Dry run — nothing changed. Back up the DB, then re-run with --apply.");
  return 0;
}

if (process.argv[1] && /redact-audit\.(js|ts)$/.test(process.argv[1])) {
  main()
    .then(async (code) => {
      await prisma.$disconnect().catch(() => {});
      process.exit(code);
    })
    .catch(async (err) => {
      console.error("[redact-audit] Fatal:", err);
      await prisma.$disconnect().catch(() => {});
      process.exit(1);
    });
}
