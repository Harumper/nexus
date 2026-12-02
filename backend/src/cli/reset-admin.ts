// INSTALL-2d — rescue CLI: create or reset a LOCAL administrator.
//
//   docker exec -it nexus-backend node dist/cli/reset-admin.js [--username admin]
//        [--email a@b] [--generate] [--force]
//
// The password NEVER goes on the command line (visible in `ps` and in the shell
// history): it is typed on stdin (hidden, twice) or piped on stdin, or generated
// with --generate and printed ONCE. Clears the lockout, re-enables the account,
// sets role ADMIN, audits. In keycloak-only mode local login is disabled: the
// command warns and does nothing unless --force.
// It also increments tokenVersion (INSTALL-2e): every local session of the
// account opened before the reset is revoked (HTTP at once, open dashboard
// WebSockets at the server's next revalidation, ≤ 60 s).

import crypto from "node:crypto";
import readline from "node:readline";
import { prisma } from "../services/database.js";
import { isLocalAuthEnabled } from "../services/keycloak.js";
import { resetLocalAdmin } from "../services/admin-reset.js";

const USAGE = `Usage: node dist/cli/reset-admin.js [--username <name>] [--email <email>] [--generate] [--force]

  --username <name>  account to create or reset (default: admin)
  --email <email>    email when the account is created (default: <name>@nexus.local)
  --generate         generate a strong password and print it once
  --force            act even when AUTH_MODE=keycloak (local login disabled)

The password is read from stdin (hidden prompt on a terminal, or piped), never
from the command line.`;

export interface CliOptions {
  username: string;
  email?: string;
  generate: boolean;
  force: boolean;
}

export function parseArgs(argv: string[]): CliOptions | { error: string } | { help: true } {
  const opts: CliOptions = { username: "admin", generate: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") return { help: true };
    if (a === "--generate") opts.generate = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--username" || a === "--email") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) return { error: `${a} needs a value` };
      if (a === "--username") opts.username = v;
      else opts.email = v;
    } else if (/^--?(p|pass|password|pwd)(=|$)/i.test(a)) {
      return {
        error:
          "Refusing a password on the command line (visible in ps and the shell history). " +
          "Type it when prompted, pipe it on stdin, or use --generate.",
      };
    } else {
      return { error: `Unknown argument: ${a}` };
    }
  }
  return opts;
}

function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    // Echo the question, not the keystrokes.
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
      if (s.includes(question)) process.stdout.write(s);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
  });
}

async function readPipedStdin(): Promise<string> {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data.split(/\r?\n/)[0] ?? "";
}

async function obtainPassword(opts: CliOptions): Promise<string | { error: string }> {
  if (opts.generate) return crypto.randomBytes(18).toString("base64url"); // 24 chars, 144 bits
  if (process.stdin.isTTY) {
    const p1 = await promptHidden(`New password for "${opts.username}": `);
    const p2 = await promptHidden("Repeat it: ");
    if (p1 !== p2) return { error: "The two passwords differ" };
    return p1;
  }
  const piped = await readPipedStdin();
  if (!piped) return { error: "No password on stdin (use a terminal: docker exec -it …, or --generate)" };
  return piped;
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
  if (!isLocalAuthEnabled()) {
    console.warn(
      `WARNING: AUTH_MODE=${process.env.AUTH_MODE} — local login is DISABLED; a local admin cannot sign in.`
    );
    if (!parsed.force) {
      console.warn("Nothing done. Re-run with --force to create/reset the local account anyway.");
      return 3;
    }
  }

  const password = await obtainPassword(parsed);
  if (typeof password !== "string") {
    console.error(`Error: ${password.error}`);
    return 1;
  }

  const result = await resetLocalAdmin({ username: parsed.username, email: parsed.email, password });
  if (!result.ok) {
    console.error(`Error: ${result.error}`);
    return 1;
  }
  console.log(
    `[reset-admin] Local administrator "${parsed.username}" ${result.action === "created" ? "created" : "reset"}` +
      (result.reactivated ? " (re-enabled)" : "") +
      (result.wasLocked ? " (lockout lifted)" : "") +
      "."
  );
  if (parsed.generate) {
    console.log(`[reset-admin] Generated password (shown ONCE, store it now): ${password}`);
  }
  return 0;
}

// Run only as a script (tests import parseArgs).
if (process.argv[1] && /reset-admin\.(js|ts)$/.test(process.argv[1])) {
  main()
    .then(async (code) => {
      await prisma.$disconnect().catch(() => {});
      process.exit(code);
    })
    .catch(async (err) => {
      console.error("[reset-admin] Fatal:", err);
      await prisma.$disconnect().catch(() => {});
      process.exit(1);
    });
}
