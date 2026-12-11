import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// /health through nginx (supervision): the exact path is the backend's /health
// as is (JSON, 200 / 503 when the database is unreachable, never the version —
// release-version.test.ts); any other /health* path, any case, is a 404 and
// never the SPA's index.html. Proven against real containers (curl: 200 json,
// 503 json with the database stopped, 404 on /health/ /healthz /HEALTH…,
// 502/504 within 3 s with the backend stopped).

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const block = (conf: string, head: string) => {
  const i = conf.indexOf(head);
  expect(i, `${head} missing`).toBeGreaterThanOrEqual(0);
  return conf.slice(i, conf.indexOf("}", i) + 1);
};
// the server that serves the application (https config: the 443 one, not the redirect)
const appServer = (conf: string) => (conf.includes("listen 443") ? conf.slice(conf.indexOf("listen 443")) : conf);

describe("/health through nginx", () => {
  for (const f of ["frontend/nginx-http.conf", "frontend/nginx-https.conf"]) {
    const conf = appServer(read(f));

    it(`${f}: the exact path goes to the backend's /health, with short timeouts`, () => {
      const exact = block(conf, "location = /health {");
      // no URI part: the request path (/health) reaches the backend unchanged
      expect(exact).toContain("proxy_pass http://nexus-backend:3000;");
      expect(exact).toMatch(/proxy_connect_timeout 3s;/);
      expect(exact).toMatch(/proxy_read_timeout 10s;/);
      expect(exact).toContain("proxy_set_header X-Forwarded-For $remote_addr;");
      expect(exact).not.toContain("try_files");
    });

    it(`${f}: any other /health* path, any case, is a 404 (never index.html)`, () => {
      const other = block(conf, "location ~* ^/health {");
      expect(other).toMatch(/\{\s*return 404;\s*\}/);
      // a prefix (^~) location would be case-sensitive: /HEALTH would reach the SPA
      expect(conf).not.toMatch(/location \^~ \/health/);
    });
  }

  it("https (443): /nginx-health is a 404, never the SPA; port 80 keeps the container healthcheck", () => {
    const conf = read("frontend/nginx-https.conf");
    expect(block(appServer(conf), "location ~* ^/nginx-health {")).toMatch(/\{\s*return 404;\s*\}/);
    expect(appServer(conf)).not.toContain("location = /nginx-health"); // exact + case-sensitive: /NGINX-health would reach the SPA
    expect(block(conf.slice(0, conf.indexOf("listen 443")), "location = /nginx-health {")).toContain('return 200 "ok\\n";');
  });

  it("the https config's port 80 only redirects /health (the check is served over https)", () => {
    const conf = read("frontend/nginx-https.conf");
    const port80 = conf.slice(0, conf.indexOf("listen 443"));
    expect(port80).not.toContain("location = /health");
  });

  it("README: the URL, its answers and the 404 for other paths are documented", () => {
    const readme = read("README.md");
    const sec = readme.slice(readme.indexOf("### Supervision — health check URL"), readme.indexOf("## Project structure"));
    expect(sec).toContain("https://<your Nexus>/health");
    expect(sec).toContain('`503` | `{"status":"error","db":"unreachable",…}`');
    expect(sec).toContain("`502` / `504`");
    expect(sec).toContain("answers `404`, never the web interface's page");
    expect(sec).toContain("Content-Type: application/json");
  });
});
