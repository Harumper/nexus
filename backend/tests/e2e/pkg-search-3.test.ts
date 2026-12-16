import { describe, it, expect, afterAll } from "vitest";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";

// PKG-SEARCH-3 — the backend's apt catalog is gone: the Packages tab searches
// the machine's own apt (PKG-SEARCH-1/2). No table, no daily download from
// archive.ubuntu.com, no /api/packages/* route, no distribution menu.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const MIGRATION = "backend/prisma/migrations/20261216120000_drop_apt_package_catalog/migration.sql";

function files(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((n) => {
    const p = `${dir}/${n}`;
    return statSync(join(ROOT, p)).isDirectory() ? files(p) : [p];
  });
}

describe("no catalog left", () => {
  it("the service, the route and their wiring are gone", () => {
    expect(existsSync(join(ROOT, "backend/src/services/apt-catalog.ts"))).toBe(false);
    expect(existsSync(join(ROOT, "backend/src/routes/packages.ts"))).toBe(false);
    const index = read("backend/src/index.ts");
    expect(index).not.toMatch(/packagesRoutes|AptCatalog|apt-refresh/);
    // the install / remove task routes stay
    expect(index).toContain("await app.register(packageTaskRoutes);");
  });

  it("no live code, schema or doc mentions it (migrations are history)", () => {
    const live = [
      ...files("backend/src"), ...files("frontend/src"),
      "backend/prisma/schema.prisma", "README.md", "CLAUDE.md", "THREAT-MODEL.md",
    ];
    const re = /AptPackage|aptPackage|apt-catalog|AptCatalog|archive\.ubuntu\.com|\/api\/packages\/|searchVector|tsvector|Packages\.gz/;
    const hits = live.filter((f) => /\.(ts|tsx|json|prisma|md)$/.test(f) && re.test(read(f)));
    // CLAUDE.md names the removal itself
    expect(hits.filter((f) => f !== "CLAUDE.md")).toEqual([]);
    expect(read("CLAUDE.md")).not.toMatch(/AptPackage|apt-catalog|archive\.ubuntu\.com|tsvector/);
  });

  it("one migration drops the table (its indexes go with it), nothing else", () => {
    const sql = read(MIGRATION).split("\n").filter((l) => l.trim() && !l.startsWith("--"));
    expect(sql).toEqual(['DROP TABLE IF EXISTS "AptPackage";']);
    const all = readdirSync(join(ROOT, "backend/prisma/migrations")).filter((n) => n !== "migration_lock.toml").sort();
    expect(all.at(-1)).toBe("20261216120000_drop_apt_package_catalog");
  });
});

const URL = process.env.NEXUS_TEST_DATABASE_URL;
describe.skipIf(!URL)("on a real PostgreSQL (migrations applied)", () => {
  const db = new PrismaClient({ datasources: { db: { url: URL } } });
  afterAll(() => db.$disconnect());

  it("the AptPackage table and its indexes no longer exist", async () => {
    const rows = await db.$queryRaw<{ name: string }[]>`
      SELECT relname AS name FROM pg_class WHERE relname LIKE 'AptPackage%'`;
    expect(rows).toEqual([]);
  });
});
