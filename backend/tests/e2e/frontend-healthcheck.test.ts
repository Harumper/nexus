import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Frontend healthcheck: `wget http://localhost/` failed in nginx:alpine
// (localhost = ::1, nginx listens on IPv4) and, since the INSTALL-4d redirect,
// would follow the 301 to the PUBLIC https port, absent inside the container.
// → http://127.0.0.1/nginx-health, answered on port 80 WITHOUT redirect.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

describe("frontend healthcheck", () => {
  it("docker-compose.yml checks 127.0.0.1/nginx-health", () => {
    const dev = read("docker-compose.yml");
    const frontend = dev.slice(dev.indexOf("\n  frontend:\n"));
    expect(frontend).toContain('"http://127.0.0.1/nginx-health"');
    expect(dev).not.toContain('"http://localhost/"');
  });

  it("/nginx-health is answered on port 80 before any redirect, in both nginx configs", () => {
    const https = read("frontend/nginx-https.conf");
    const port80 = https.slice(0, https.indexOf("listen 443"));
    expect(port80).toMatch(/location = \/nginx-health \{[^}]*return 200/);
    expect(port80.indexOf("location = /nginx-health")).toBeLessThan(port80.indexOf("return 301"));
    expect(read("frontend/nginx-http.conf")).toMatch(/location = \/nginx-health \{[^}]*return 200/);
  });
});
