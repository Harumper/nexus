import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { waitFor } from "../helpers/wait-for.js";
import {
  createKcSession,
  decodeJwt,
  KC_GENERATION_KEY,
  type ChannelLike,
  type KcLike,
  type KcSession,
  type LockManagerLike,
} from "../../../frontend/src/services/kc-session";
import {
  clearReturnTo,
  peekReturnTo,
  RETURN_TO_KEY,
  sanitizeReturnTo,
  saveReturnTo,
  type KeyValueStore,
} from "../../../frontend/src/services/return-to";
import {
  cleanAuthUrl,
  decideLoginGuard,
  LOGIN_RESUME_MS,
  LOGIN_RETRY_KEY,
  LOGIN_STUCK_MS,
  type LoginGuardAction,
  type LoginGuardState,
} from "../../../frontend/src/services/login-guard";

// CI: this file runs real processes / bcrypt / real timers, several seconds on a
// loaded runner — an explicit generous timeout (the default 5 s is a hang guard,
// not a performance budget).
vi.setConfig({ testTimeout: 30_000 });

// BUGS-R0 1a/1b — the Keycloak session of the frontend (services/kc-session.ts)
// run for real against a fake Keycloak that REVOKES a refresh token on use
// ("Revoke Refresh Token" on, max reuse 0), with several tabs sharing a lock
// (Web Locks), a BroadcastChannel and localStorage.

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (payload: Record<string, unknown>) => `h.${b64url(payload)}.s`;

class FakeKeycloak {
  now = 1_000_000; // seconds, shared clock
  calls = 0;
  down = false;
  hangNext = false; // the next token request never answers (stalled connection)
  private seq = 0;
  private current = new Map<string, string>(); // sub -> the only valid refresh token
  constructor(public lifespan = 300) {}

  issue(sub: string) {
    this.seq++;
    const iat = this.now + this.seq / 1000; // strictly increasing generations
    const tokens = {
      access_token: jwt({ sub, iat, exp: iat + this.lifespan, n: this.seq }),
      refresh_token: jwt({ sub, typ: "Refresh", n: this.seq }),
      id_token: jwt({ sub, typ: "ID", n: this.seq }),
    };
    this.current.set(sub, tokens.refresh_token); // a newer one revokes the previous
    return tokens;
  }

  async refresh(rt: string) {
    this.calls++;
    if (this.hangNext) {
      this.hangNext = false;
      await new Promise(() => {});
    }
    await sleep(10);
    if (this.down) throw new TypeError("Failed to fetch");
    const sub = decodeJwt(rt)?.sub as string;
    if (this.current.get(sub) !== rt) {
      throw Object.assign(new Error("Server responded with an invalid status."), { response: { status: 400 } });
    }
    return this.issue(sub);
  }
}

// Mirrors keycloak-js 26: isTokenExpired / updateToken / clearToken on a 400.
class FakeKc implements KcLike {
  token?: string;
  tokenParsed?: KcLike["tokenParsed"];
  refreshToken?: string;
  refreshTokenParsed?: unknown;
  idToken?: string;
  idTokenParsed?: unknown;
  timeSkew: number | null = 0;
  authenticated = false;
  subject?: string;
  loginRequired = false;
  constructor(private server: FakeKeycloak) {}

  set(t: { access_token: string; refresh_token: string; id_token: string }) {
    this.token = t.access_token;
    this.tokenParsed = decodeJwt(t.access_token) as KcLike["tokenParsed"];
    this.refreshToken = t.refresh_token;
    this.idToken = t.id_token;
    this.subject = this.tokenParsed?.sub;
    this.authenticated = true;
  }
  isTokenExpired(minValidity = 0) {
    if (!this.tokenParsed || !this.refreshToken) throw new Error("Not authenticated");
    return (this.tokenParsed.exp as number) - this.server.now + (this.timeSkew ?? 0) - minValidity < 0;
  }
  async updateToken(minValidity: number) {
    if (!this.refreshToken) throw new Error("Unable to update token, no refresh token available.");
    if (minValidity !== -1 && !this.isTokenExpired(minValidity)) return false;
    try {
      this.set(await this.server.refresh(this.refreshToken));
      return true;
    } catch (err) {
      if ((err as { response?: { status?: number } }).response?.status === 400) {
        delete this.token;
        delete this.tokenParsed;
        delete this.refreshToken;
        this.authenticated = false;
      }
      throw err;
    }
  }
}

// One browser: Web Locks (FIFO mutex), a BroadcastChannel bus (never delivered
// to the sender, asynchronous, optional delay) and localStorage, shared by tabs.
class Browser {
  store = new Map<string, string>();
  busDelayMs = 0;
  inFlight = 0; // broadcasts posted and not yet handled by their listener
  private tail: Promise<unknown> = Promise.resolve();
  private listeners = new Set<{ owner: object; fn: (e: { data: unknown }) => void }>();

  // FIFO like Web Locks; a waiter whose signal aborts leaves the queue (AbortError).
  locks: LockManagerLike = {
    request: <T,>(_name: string, opts: { signal?: AbortSignal }, cb: () => Promise<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        let started = false;
        let aborted = false;
        opts.signal?.addEventListener("abort", () => {
          if (!started) {
            aborted = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          }
        });
        this.tail = this.tail.then(async () => {
          if (aborted) return;
          started = true;
          try {
            resolve(await cb());
          } catch (e) {
            reject(e);
          }
        });
      }),
  };
  storage: KeyValueStore = {
    getItem: (k) => this.store.get(k) ?? null,
    setItem: (k, v) => void this.store.set(k, v),
    removeItem: (k) => void this.store.delete(k),
  };
  channel(): ChannelLike {
    const owner = {};
    const mine = new Set<(e: { data: unknown }) => void>();
    return {
      postMessage: (data) => {
        for (const l of this.listeners) {
          if (l.owner !== owner) {
            this.inFlight++;
            setTimeout(async () => {
              try {
                await l.fn({ data: structuredClone(data) });
              } finally {
                this.inFlight--;
              }
            }, this.busDelayMs);
          }
        }
      },
      addEventListener: (_t, fn) => {
        mine.add(fn);
        this.listeners.add({ owner, fn });
      },
      removeEventListener: (_t, fn) => {
        mine.delete(fn);
        for (const l of this.listeners) if (l.fn === fn) this.listeners.delete(l);
      },
      close: () => {
        for (const l of this.listeners) if (l.owner === owner) this.listeners.delete(l);
      },
    };
  }
}

interface Tab {
  kc: FakeKc;
  session: KcSession;
  tokens: string[];
  ended: number;
}

// every broadcast posted so far has reached its listeners (and been handled)
const delivered = (browser: Browser) => waitFor("the tabs' broadcasts to be delivered", () => browser.inFlight === 0);

function openTab(server: FakeKeycloak, browser: Browser | null, sub = "u1", limits: { lockWaitMs?: number; refreshMaxMs?: number } = {}): Tab {
  const kc = new FakeKc(server);
  kc.set(server.issue(sub)); // its own code exchange at load
  const tab: Tab = { kc, session: null as unknown as KcSession, tokens: [], ended: 0 };
  tab.session = createKcSession({
    kc,
    locks: browser?.locks ?? null,
    channel: browser?.channel() ?? null,
    store: browser?.storage ?? null,
    onToken: (t) => tab.tokens.push(t),
    onSessionEnded: () => tab.ended++,
    sleep,
    ...limits,
  });
  tab.session.publish();
  return tab;
}

describe("BUGS-R0 1a — two tabs, refresh token revoked on use", () => {
  it("WITHOUT coordination the model reproduces the bug: two parallel refreshes, one tab's session ends", async () => {
    const server = new FakeKeycloak();
    const a = openTab(server, null);
    const b = openTab(server, null); // its code exchange revoked A's refresh token
    server.now += 290; // both expire within 30 s
    const [ra, rb] = await Promise.all([a.session.refresh(30), b.session.refresh(30)]);
    expect([ra, rb].sort()).toEqual(["ended", "refreshed"]);
    expect(a.ended + b.ended).toBe(1);
  });

  it("WITH coordination: ONE refresh, the other tab adopts the token, nobody's session ends", async () => {
    const server = new FakeKeycloak();
    const browser = new Browser();
    const a = openTab(server, browser);
    await delivered(browser);
    const b = openTab(server, browser); // newer: A adopts B's tokens (its own refresh token is revoked)
    await delivered(browser);
    expect(a.kc.refreshToken).toBe(b.kc.refreshToken);

    server.now += 290;
    const [ra, rb] = await Promise.all([a.session.refresh(30), b.session.refresh(30)]);
    expect(server.calls).toBe(1);
    // one refreshed, the other found a fresh token or adopted it ("refreshed" after waiting)
    for (const r of [ra, rb]) expect(["fresh", "refreshed"]).toContain(r);
    await delivered(browser);
    expect(a.kc.token).toBe(b.kc.token);
    expect(a.kc.refreshToken).toBe(b.kc.refreshToken);
    expect(a.ended + b.ended).toBe(0);
    // the next cycle works from either tab
    server.now += 290;
    expect(await a.session.refresh(30)).toBe("refreshed");
    expect(["fresh", "refreshed"]).toContain(await b.session.refresh(30)); // adopted, not refreshed
    expect(server.calls).toBe(2);
    expect(a.ended + b.ended).toBe(0);
  });

  it("three tabs, broadcast slower than the lock hand-off: the marker makes them wait — still ONE refresh", async () => {
    const server = new FakeKeycloak();
    const browser = new Browser();
    const tabs = [openTab(server, browser), openTab(server, browser), openTab(server, browser)];
    await delivered(browser);
    browser.busDelayMs = 300; // the message arrives after the next tab holds the lock
    server.now += 290;
    const r = await Promise.all(tabs.map((t) => t.session.refresh(30)));
    expect(server.calls).toBe(1);
    for (const x of r) expect(["fresh", "refreshed"]).toContain(x);
    expect(tabs.reduce((n, t) => n + t.ended, 0)).toBe(0);
    expect(new Set(tabs.map((t) => t.kc.token)).size).toBe(1);
    expect(browser.store.get(KC_GENERATION_KEY)).toMatch(/^[0-9.]+$/); // marker = the iat, never a token
    expect([...browser.store.keys()]).toEqual([KC_GENERATION_KEY]);
  });

  it("a 401 from the API (stale token): ONE forced refresh shared by the tabs, the call is retried", async () => {
    const server = new FakeKeycloak();
    const browser = new Browser();
    const a = openTab(server, browser);
    await delivered(browser);
    const b = openTab(server, browser);
    await delivered(browser);
    const stale = a.kc.token!;
    expect(await a.session.recover(stale)).toBe(true);
    expect(server.calls).toBe(1);
    await delivered(browser);
    // B got its 401 with the same token: already replaced by A's broadcast → no new refresh
    expect(await b.session.recover(stale)).toBe(true);
    expect(server.calls).toBe(1);
    expect(a.ended + b.ended).toBe(0);
  });
});

describe("BUGS-R0 1a — a tab stuck while holding the lock never blocks the others", () => {
  it("hung token request in A (or A frozen): A gives up after refreshMaxMs, B stops waiting after lockWaitMs and refreshes", async () => {
    const server = new FakeKeycloak();
    const browser = new Browser();
    const limits = { lockWaitMs: 200, refreshMaxMs: 600 };
    const a = openTab(server, browser, "u1", limits);
    await delivered(browser);
    const b = openTab(server, browser, "u1", limits);
    await delivered(browser);
    server.now += 290;
    server.hangNext = true;
    const pa = a.session.refresh(30); // takes the lock, its request never answers
    await waitFor("A's token request (A holds the lock)", () => server.calls === 1);
    const t0 = Date.now();
    expect(await b.session.refresh(30)).toBe("refreshed");
    expect(Date.now() - t0).toBeLessThan(500); // ~lockWaitMs, not forever
    expect(await pa).toBe("network"); // bounded too: the lock is released
    expect(a.ended + b.ended).toBe(0);
    await delivered(browser);
    expect(a.kc.token).toBe(b.kc.token); // A adopted B's tokens
  });
});

describe("BUGS-R0 1a — failures", () => {
  it("network failure (Keycloak down, offline, waking up): 'network', the session is NOT ended, the next tick refreshes", async () => {
    const server = new FakeKeycloak();
    const a = openTab(server, new Browser());
    server.now += 290;
    server.down = true;
    expect(await a.session.refresh(30)).toBe("network");
    expect(await a.session.recover(a.kc.token!)).toBe(false);
    expect(a.ended).toBe(0);
    expect(a.kc.refreshToken).toBeTruthy();
    server.down = false;
    expect(await a.session.refresh(30)).toBe("refreshed");
    expect(a.tokens.at(-1)).toBe(a.kc.token);
  });

  it("refresh REFUSED by Keycloak (session over): onSessionEnded once, whatever the number of callers", async () => {
    const server = new FakeKeycloak();
    const a = openTab(server, new Browser());
    server.issue("u1"); // revokes A's refresh token (session ended / rotated elsewhere, no broadcast)
    server.now += 290;
    const r = await Promise.all([a.session.refresh(30), a.session.ensureFresh(), a.session.recover(a.kc.token!)]);
    expect(r[0]).toBe("ended");
    expect(a.ended).toBe(1);
    expect(await a.session.refresh(30)).toBe("ended");
    expect(a.ended).toBe(1);
  });

  it("a token still valid: no call to Keycloak", async () => {
    const server = new FakeKeycloak();
    const a = openTab(server, new Browser());
    expect(await a.session.refresh(30)).toBe("fresh");
    await a.session.ensureFresh();
    expect(server.calls).toBe(0);
  });

  it("adoption: never an OLDER token, never another user's", async () => {
    const server = new FakeKeycloak();
    const browser = new Browser();
    const a = openTab(server, browser, "u1");
    const other = openTab(server, browser, "u2");
    await delivered(browser);
    expect(decodeJwt(a.kc.token)?.sub).toBe("u1");
    const old = { ...server.issue("u1") };
    const a2 = server.issue("u1");
    a.kc.set(a2);
    const ch = browser.channel();
    ch.postMessage({ type: "nexus-kc-tokens", token: old.access_token, refreshToken: old.refresh_token });
    await delivered(browser);
    expect(a.kc.token).toBe(a2.access_token);
    expect(other.kc.subject).toBe("u2");
  });
});

describe("BUGS-R0 1b — the page is remembered across an authentication round trip", () => {
  const mem = (): KeyValueStore & { m: Map<string, string> } => {
    const m = new Map<string, string>();
    return { m, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
  };

  it("only an in-app path: no absolute / protocol-relative URL, no /login, no control character", () => {
    for (const ok of ["/", "/machines/abc?tab=security#x", "/docs?topic=agents", "/loginx"]) {
      expect(sanitizeReturnTo(ok), ok).toBe(ok);
    }
    for (const bad of ["", "//evil.com", "/\\evil.com", "https://evil.com", "evil.com", "/login", "/login?error=x", "/login#code=1", "/login/x", "/\t/evil.com", "/a\nb", "/a\\b", "x".repeat(3000), null, 42]) {
      expect(sanitizeReturnTo(bad), String(bad)).toBeNull();
    }
  });

  it("save / peek / clear; /login is never saved; default '/'", () => {
    const s = mem();
    expect(peekReturnTo(s)).toBe("/");
    saveReturnTo({ pathname: "/machines/m1", search: "?tab=security", hash: "" }, s);
    saveReturnTo({ pathname: "/login", search: "", hash: "#state=1&code=2" }, s); // the code return does not overwrite it
    expect(peekReturnTo(s)).toBe("/machines/m1?tab=security");
    expect(peekReturnTo(s)).toBe("/machines/m1?tab=security"); // peek does not consume (StrictMode double render)
    clearReturnTo(s);
    expect(s.m.has(RETURN_TO_KEY)).toBe(false);
    s.m.set(RETURN_TO_KEY, "//evil.com");
    expect(peekReturnTo(s)).toBe("/");
  });

  it("wiring: F5 (check-sso), kc.login() after a refused refresh, ProtectedRoute and /login all go through it", () => {
    const auth = read("frontend/src/hooks/useAuth.tsx");
    const app = read("frontend/src/App.tsx");
    // check-sso = full redirect: the page is remembered BEFORE kc.init
    expect(auth.indexOf("if (!forceLogin) rememberPage();")).toBeGreaterThan(0);
    expect(auth.indexOf("if (!forceLogin) rememberPage();")).toBeLessThan(auth.indexOf("await kc.init("));
    // refused refresh → remember, then kc.login with the /login return
    expect(auth).toMatch(/onSessionEnded: \(\) => \{[\s\S]*?rememberPage\(\);\s*kc\.login\(\{ redirectUri: LOGIN_REDIRECT\(\) \}\);/);
    expect(app).toContain("saveReturnTo(location, sessionStorage);");
    expect(app).toContain("isAuthenticated ? <AfterLogin /> : <Login />");
    expect(app).not.toContain('isAuthenticated ? <Navigate to="/" replace />');
  });
});

describe("BUGS-R0 1a — wiring", () => {
  const auth = read("frontend/src/hooks/useAuth.tsx");
  const api = read("frontend/src/services/api.ts");

  it("no bare kc.login() on a refresh failure, keycloak-js never logs in by itself, the session replaces the 10 s updateToken loop", () => {
    expect(auth).not.toContain("kc.login();");
    expect(auth).not.toContain("setupTokenRefresh");
    expect(auth).toContain("kc.loginRequired = false;");
    expect(auth).toContain("createKcSession({");
    expect(auth).toContain("new BroadcastChannel(KC_CHANNEL)");
    expect(auth).toContain("navigator.locks");
    expect(auth).toMatch(/addEventListener\("visibilitychange", onVisible\)/);
    expect(auth).toMatch(/addEventListener\("online", tick\)/);
  });

  it("api.ts: with Keycloak a 401 is recover() + ONE retry, never the logout callback", () => {
    expect(api).toContain("await this.authSession.ensureFresh();");
    expect(api).toMatch(/if \(response\.status === 401 && this\.authSession\) \{[\s\S]*?if \(!retried && \(await this\.authSession\.recover\(sentToken\)\)\) \{\s*return this\.request<T>\(path, options, true\);/);
    expect(api).toMatch(/\} else if \(response\.status === 401 && !path\.startsWith\("\/auth\/"\)\) \{[\s\S]*?this\.onUnauthorized\?\.\(\);/);
  });
});

// BUGS-R0 — the sign-in screen's safety net. A screen driven like
// AuthStuckGuard does (one check per second, resume once, the reload flag in
// the tab's sessionStorage), for the case seen once on the bench: tab B left
// on /login, no backend call, no Keycloak error.
interface ScreenRun {
  actions: Array<{ at: number; action: LoginGuardAction }>;
  final: LoginGuardAction | "signed-in" | "still-waiting";
}
function runScreen(opts: {
  awaitingAuth: boolean;
  initFailed?: boolean;
  /** keycloak-js holds a valid token from this ms on (null = never). */
  kcSessionAt?: number | null;
  /** the resume signs the app in. */
  resumeWorks?: boolean;
  tab: KeyValueStore;
  untilMs?: number;
}): ScreenRun {
  const actions: ScreenRun["actions"] = [];
  let since = 0;
  let resumed = false;
  let authenticated = false;
  for (let now = 0; now <= (opts.untilMs ?? 120_000); now += 1_000) {
    const action = decideLoginGuard({
      elapsedMs: now - since,
      authenticated,
      kcSession: opts.kcSessionAt != null && now >= opts.kcSessionAt,
      resumed,
      initFailed: opts.initFailed ?? false,
      awaitingAuth: opts.awaitingAuth,
      retried: opts.tab.getItem(LOGIN_RETRY_KEY) === "1",
    });
    if (action === "wait") continue;
    actions.push({ at: now, action });
    if (action === "resume") {
      resumed = true;
      since = now;
      if (opts.resumeWorks) {
        authenticated = true;
        opts.tab.removeItem(LOGIN_RETRY_KEY); // useAuth: success clears the flag
        return { actions, final: "signed-in" };
      }
      continue;
    }
    if (action === "retry") opts.tab.setItem(LOGIN_RETRY_KEY, "1");
    return { actions, final: action };
  }
  return { actions, final: "still-waiting" };
}

describe("BUGS-R0 — never a silent /login", () => {
  const tab = () => {
    const m = new Map<string, string>();
    return {
      m,
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
    };
  };

  it("bench tab B (auth never completes, no error): one reload after the delay, then a clear message with a button — never stuck", () => {
    const t = tab();
    const first = runScreen({ awaitingAuth: true, tab: t });
    expect(first.final).toBe("retry");
    expect(first.actions).toEqual([{ at: LOGIN_STUCK_MS, action: "retry" }]);
    // the reloaded page is stuck again: no second reload (no loop), the prompt
    const second = runScreen({ awaitingAuth: true, tab: t });
    expect(second.final).toBe("prompt");
    expect(second.actions).toEqual([{ at: LOGIN_STUCK_MS, action: "prompt" }]);
  });

  it("a valid Keycloak session the app did not take: taken over after a few seconds, no reload", () => {
    const t = tab();
    const run = runScreen({ awaitingAuth: true, kcSessionAt: 0, resumeWorks: true, tab: t });
    expect(run.final).toBe("signed-in");
    expect(run.actions).toEqual([{ at: LOGIN_RESUME_MS, action: "resume" }]);
    expect(LOGIN_RESUME_MS).toBeLessThan(LOGIN_STUCK_MS);
    // even on the sign-in form (not waiting for auth)
    const form = runScreen({ awaitingAuth: false, kcSessionAt: 2_000, resumeWorks: true, tab: tab() });
    expect(form.final).toBe("signed-in");
  });

  it("a takeover that does not complete falls back to the reload, then the prompt", () => {
    const t = tab();
    const run = runScreen({ awaitingAuth: false, kcSessionAt: 0, resumeWorks: false, tab: t });
    expect(run.actions).toEqual([
      { at: LOGIN_RESUME_MS, action: "resume" },
      { at: LOGIN_RESUME_MS + LOGIN_STUCK_MS, action: "retry" },
    ]);
    expect(runScreen({ awaitingAuth: true, tab: t }).final).toBe("prompt");
  });

  it("a refused code exchange (init failed): no wait, reload at once, then the prompt", () => {
    const t = tab();
    expect(runScreen({ awaitingAuth: true, initFailed: true, tab: t }).actions).toEqual([{ at: 0, action: "retry" }]);
    expect(runScreen({ awaitingAuth: true, initFailed: true, tab: t }).actions).toEqual([{ at: 0, action: "prompt" }]);
  });

  it("the sign-in form waiting for the user is left alone (no reload under their fingers)", () => {
    expect(runScreen({ awaitingAuth: false, tab: tab(), untilMs: 3_600_000 }).final).toBe("still-waiting");
  });

  it("a successful sign-in gives the automatic reload back", () => {
    const t = tab();
    runScreen({ awaitingAuth: true, tab: t });
    expect(t.m.get(LOGIN_RETRY_KEY)).toBe("1");
    runScreen({ awaitingAuth: true, kcSessionAt: 0, resumeWorks: true, tab: t });
    expect(t.m.has(LOGIN_RETRY_KEY)).toBe(false);
    expect(runScreen({ awaitingAuth: true, tab: t }).final).toBe("retry");
  });

  it("exhaustive: whatever the state, a screen waiting for auth past the delay always acts", () => {
    const b = [false, true];
    for (const kcSession of b) for (const resumed of b) for (const initFailed of b) for (const retried of b) {
      const s: LoginGuardState = {
        elapsedMs: LOGIN_STUCK_MS, authenticated: false, kcSession, resumed, initFailed, awaitingAuth: true, retried,
      };
      expect(decideLoginGuard(s), JSON.stringify(s)).not.toBe("wait");
      expect(decideLoginGuard({ ...s, authenticated: true })).toBe("wait");
    }
  });

  it("the reload drops the OIDC return parameters (a used code is never replayed) and keeps the rest", () => {
    expect(cleanAuthUrl("https://n.example/login?code=abc&state=x&session_state=y&iss=z")).toBe("/login");
    expect(cleanAuthUrl("https://n.example/login#state=x&session_state=y&code=abc")).toBe("/login");
    expect(cleanAuthUrl("https://n.example/login?error=login_required&state=x")).toBe("/login");
    expect(cleanAuthUrl("https://n.example/docs?bench=A#section")).toBe("/docs?bench=A#section");
    expect(cleanAuthUrl("https://n.example/machines/1?tab=ssl&code=abc")).toBe("/machines/1?tab=ssl");
  });

  it("wiring: /login and the route loader are guarded, the prompt is a real way out, strings exist in fr and en", () => {
    const login = read("frontend/src/pages/Login.tsx");
    const app = read("frontend/src/App.tsx");
    const guard = read("frontend/src/components/AuthStuckGuard.tsx");
    const auth = read("frontend/src/hooks/useAuth.tsx");
    expect(login).toMatch(/<AuthStuckGuard awaitingAuth=\{awaitingAuth\}>\s*<LoginScreen \/>/);
    expect(login).toMatch(/const awaitingAuth =\s*loading \|\|\s*hasOidcReturn\(\) \|\|/);
    expect(app).toMatch(/<AuthStuckGuard awaitingAuth>\s*<PageLoader \/>/);
    // retry = one reload, flagged, without the OIDC parameters; prompt = message + button
    expect(guard).toMatch(/sessionStorage\.setItem\(LOGIN_RETRY_KEY, "1"\);\s*window\.location\.replace\(cleanAuthUrl\(window\.location\.href\)\);/);
    expect(guard).toContain('role="alert"');
    expect(guard).toMatch(/window\.stop\(\);\s*setPrompt\(true\);/);
    expect(guard).toContain("onClick={signInAgain}");
    expect(guard).toContain("loginKeycloak();");
    // init failures are surfaced; success clears the flag; the takeover never re-creates a session
    expect(auth).toMatch(/console\.error\("\[Auth\] Keycloak init failed:", err\);\s*setKcInitFailed\(true\);/);
    expect(auth).toContain("if (state.isAuthenticated) sessionStorage.removeItem(LOGIN_RETRY_KEY);");
    expect(auth.match(/if \(!kcSessionRef\.current\) startKcSession\(kc\);/g)).toHaveLength(2);
    for (const lang of ["fr", "en"]) {
      const stuck = JSON.parse(read(`frontend/src/i18n/locales/${lang}/auth.json`)).stuck;
      for (const k of ["title", "message", "button"]) expect(stuck?.[k], `${lang}.${k}`).toBeTruthy();
    }
    expect(JSON.parse(read("frontend/src/i18n/locales/fr/auth.json")).stuck.button).toBe("Se reconnecter");
  });
});
