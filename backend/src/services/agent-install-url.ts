// INSTALL-4a — is AGENT_BACKEND_URL usable to install an agent?
//
// AGENT_BACKEND_URL is what the generated install commands point at: the target
// host downloads the binary and the install script from it, and the agent then
// connects to its wss:// form. A wrong value used to fail LATE — on the target
// host, after the single-use download tokens were spent (`install-agent.sh`
// refuses a non-wss:// URL, a placeholder domain does not resolve, a loopback
// address is the target itself). Now the add-machine wizard is DISABLED, with
// the reason, as long as the value is not usable. Never fatal at boot: the rest
// of Nexus (and the upgrade of already-enrolled agents) keeps working.
//
// Rules:
//   - set, parsable, no credentials / query / fragment;
//   - https:// (the agent requires TLS for the bootstrap, NEXUS-ENROLLMENT-001);
//   - not a loopback / unspecified address (the target host would talk to itself);
//   - not a documentation placeholder (example.com/.net/.org, *.example, *.invalid) —
//     .env.example ships one, and it used to be accepted silently.
// ALLOW_INSECURE_AGENT_URL=true (local dev only) lifts the https and loopback
// rules — never the placeholder one. The agent must then be installed with
// --insecure (it logs a WARNING on every boot).

export type AgentUrlReason =
  | "unset"
  | "unparsable"
  | "credentials"
  | "query"
  | "not_https"
  | "loopback"
  | "placeholder";

export interface AgentUrlProblem {
  reason: AgentUrlReason;
  url: string;
}

const PLACEHOLDER_DOMAINS = ["example.com", "example.net", "example.org"];
const PLACEHOLDER_TLDS = ["example", "invalid"];

function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (h === "0.0.0.0" || h === "[::]" || h === "[::1]") return true;
  // IPv4-mapped loopback: WHATWG URL normalizes [::ffff:127.0.0.1] to [::ffff:7f00:1]
  if (/^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(h)) return true;
  return false;
}

function isPlaceholderHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (PLACEHOLDER_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`))) return true;
  const tld = h.split(".").pop() || "";
  return PLACEHOLDER_TLDS.includes(tld);
}

export function agentInstallUrlProblem(
  raw: string | undefined = process.env.AGENT_BACKEND_URL,
  allowInsecure: boolean = process.env.ALLOW_INSECURE_AGENT_URL === "true",
): AgentUrlProblem | null {
  const url = (raw || "").trim();
  if (!url) return { reason: "unset", url };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { reason: "unparsable", url };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { reason: "unparsable", url };
  if (u.username || u.password) return { reason: "credentials", url: "(hidden: contains credentials)" };
  if (u.search || u.hash) return { reason: "query", url };
  if (isPlaceholderHost(u.hostname)) return { reason: "placeholder", url };
  if (!allowInsecure) {
    if (u.protocol !== "https:") return { reason: "not_https", url };
    if (isLoopbackHost(u.hostname)) return { reason: "loopback", url };
  }
  return null;
}

// One line for logs / API errors (English, like every server-side message).
export function describeAgentUrlProblem(p: AgentUrlProblem): string {
  const v = p.url ? ` (${p.url})` : "";
  switch (p.reason) {
    case "unset":
      return "AGENT_BACKEND_URL is not set";
    case "unparsable":
      return `AGENT_BACKEND_URL is not an http(s) URL${v}`;
    case "credentials":
      return "AGENT_BACKEND_URL must not contain credentials";
    case "query":
      return `AGENT_BACKEND_URL must not contain a query string or fragment${v}`;
    case "not_https":
      return `AGENT_BACKEND_URL must use https://${v} — agents require TLS (ALLOW_INSECURE_AGENT_URL=true for local dev only)`;
    case "loopback":
      return `AGENT_BACKEND_URL points to a loopback address${v} — the target host would contact itself`;
    case "placeholder":
      return `AGENT_BACKEND_URL is a documentation placeholder${v} — set the public URL of this Nexus`;
  }
}
