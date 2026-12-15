// VERSION-BADGE — ONE version shown in the UI: the server's (`/api/version`,
// NEXUS_VERSION), in the sidebar. The hard-coded "v2" badge next to the logo
// (initial commit, the old "Nexus v2" rework) is gone; the agent protocol is
// shown only where it means something — the machine page (next to the agent
// version) and the technical docs — labelled "protocol v2".
import { describe, it, expect, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { resolve, join } from "node:path";

const root = resolve(__dirname, "../../..");
const read = (p: string) => readFileSync(resolve(root, p), "utf-8");

vi.mock("../../../frontend/src/services/api", () => ({ api: { getVersion: vi.fn() } }));

function files(dir: string, ext: RegExp, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) files(p, ext, out);
    else if (ext.test(n)) out.push(p);
  }
  return out;
}

describe("VERSION-BADGE — the sidebar", () => {
  it("no badge next to the logo: the logo block ends with the name", () => {
    const l = read("frontend/src/components/Layout.tsx");
    const logo = l.split("{/* Logo */}")[1].split("{/* Navigation */}")[0];
    expect(logo).toContain(">Nexus</span>");
    expect(logo.match(/<span/g)).toHaveLength(1);
    expect(logo).not.toMatch(/>\s*v2\s*</i);
  });
  it("the version shown is /api/version's, fetched through the shared build info", () => {
    const l = read("frontend/src/components/Layout.tsx");
    expect(l).toContain("getBuildInfo().then(setBuild)");
    expect(l).toContain('t("about.version", { version: build.version })');
    for (const f of files(resolve(root, "frontend/src"), /\.(ts|tsx)$/)) {
      if (f.endsWith("services/api.ts") || f.endsWith("services/build-info.ts")) continue;
      expect(readFileSync(f, "utf-8"), f).not.toContain("api.getVersion(");
    }
  });
  it("the version tooltip no longer carries the protocol", () => {
    for (const l of ["fr", "en"]) {
      const about = JSON.parse(read(`frontend/src/i18n/locales/${l}/common.json`)).about;
      expect(about.versionTitle, l).not.toMatch(/protoc/i);
      expect(about.version, l).toBe("Nexus {{version}}");
    }
    expect(read("frontend/src/components/Layout.tsx")).not.toContain("protocolVersion");
  });
});

describe("VERSION-BADGE — 'v2' only as the protocol, where it belongs", () => {
  it("no hard-coded v2 / V2 in any component or page", () => {
    for (const f of files(resolve(root, "frontend/src"), /\.tsx$/)) {
      const src = readFileSync(f, "utf-8");
      expect(src, f).not.toMatch(/>\s*v2\s*</i);
      expect(src, f).not.toMatch(/["'`]v2["'`]/i);
    }
  });
  it("in the texts, a version-2 mention is the protocol: machine page + technical docs only", () => {
    const hits: string[] = [];
    for (const f of files(resolve(root, "frontend/src/i18n/locales"), /\.json$/)) {
      const walk = (o: unknown, k: string) => {
        if (typeof o === "string") { if (/\bv2\b|v\{\{protocol\}\}/i.test(o)) hits.push(`${f.split("locales/")[1]}:${k}`); }
        else if (o && typeof o === "object") for (const [kk, v] of Object.entries(o)) walk(v, k ? `${k}.${kk}` : kk);
      };
      walk(JSON.parse(readFileSync(f, "utf-8")), "");
    }
    expect(hits.sort()).toEqual([
      "en/docs.json:security.cryptoProtocol",
      "en/machineDetail.json:overview.info.protocol",
      "fr/docs.json:security.cryptoProtocol",
      "fr/machineDetail.json:overview.info.protocol",
    ]);
    expect(JSON.parse(read("frontend/src/i18n/locales/fr/machineDetail.json")).overview.info.protocol).toBe("protocole v{{protocol}}");
    expect(JSON.parse(read("frontend/src/i18n/locales/fr/docs.json")).security.cryptoProtocol).toMatch(/^<b>Protocole v2<\/b>/);
    expect(read("frontend/src/pages/Docs.tsx")).toContain('i18nKey="security.cryptoProtocol"');
  });
  it("the docs' protocol number is the server's", () => {
    expect(read("backend/src/websocket/protocol.ts")).toContain("export const PROTOCOL_VERSION = 2;");
  });
});

describe("VERSION-BADGE — the machine page", async () => {
  const { agentLabel, getBuildInfo } = await import("../../../frontend/src/services/build-info");
  const { api } = await import("../../../frontend/src/services/api");
  const p = (n: number) => `protocole v${n}`;
  it("connected agent: version · protocol; otherwise the version alone", () => {
    expect(agentLabel("0.5.0", true, 2, p)).toBe("0.5.0 · protocole v2");
    expect(agentLabel("0.5.0", false, 2, p)).toBe("0.5.0");
    expect(agentLabel("0.5.0", true, null, p)).toBe("0.5.0");
    expect(agentLabel(null, true, 2, p)).toBe("? · protocole v2");
    expect(agentLabel("", false, undefined, p)).toBe("?");
  });
  it("the page shows it on the Agent row", () => {
    const m = read("frontend/src/pages/MachineDetail.tsx");
    expect(m).toContain('agentLabel(machine.agentVersion, machine.isConnected === true, build?.protocolVersion, (protocol) => t("overview.info.protocol", { protocol }))');
  });
  it("fetched once and shared; a failure is retried at the next call", async () => {
    const gv = api.getVersion as unknown as ReturnType<typeof vi.fn>;
    gv.mockRejectedValueOnce(new Error("offline"));
    await expect(getBuildInfo()).rejects.toThrow("offline");
    gv.mockResolvedValue({ version: "0.5.0", agentVersion: "0.5.0", minAgentVersion: "0.0.0", protocolVersion: 2 });
    const [a, b] = await Promise.all([getBuildInfo(), getBuildInfo()]);
    expect(a).toBe(b);
    expect(await getBuildInfo()).toBe(a);
    expect(gv).toHaveBeenCalledTimes(2);
  });
});
