// BUGS-R0 1a — Keycloak token refresh: robust, and coordinated between tabs.
//
// Before: a 10 s timer called kc.updateToken(30) and ANY failure (Wi-Fi blip,
// laptop waking up, Keycloak restarting) ran kc.login() → full redirect → the
// user landed on "/" and lost the page. A 401 from the API ran kc.logout() and
// ended the SSO session.
//
// Now:
// - a network failure is NOT the end of the session: the token is simply
//   refreshed again at the next tick / when the tab becomes visible / when the
//   browser is back online;
// - only a refresh REJECTED by Keycloak (400/401: invalid_grant, session over)
//   ends the session → onSessionEnded (the caller remembers the page, then
//   kc.login());
// - a 401 from the API forces ONE refresh, and the request is retried once —
//   never a logout;
// - between tabs: ONE tab refreshes at a time (Web Locks), the new tokens are
//   broadcast to the other tabs of the same origin (BroadcastChannel), which
//   adopt them instead of spending their own refresh token. With "Revoke Refresh
//   Token" on, two tabs refreshing in parallel would invalidate each other.
//   A generation marker (the token's iat, a number — never a token, nothing
//   that names the user) is written to localStorage BEFORE the lock is released: a tab that gets the lock next sees
//   that a newer token exists and waits for its broadcast.
//
// No React, no keycloak-js import, no DOM type: everything is injected (the
// backend test suite runs it with fakes).

import type { KeyValueStore } from "./return-to";

export interface KcLike {
  token?: string;
  tokenParsed?: { exp?: number; iat?: number; sub?: string; [k: string]: unknown };
  refreshToken?: string;
  refreshTokenParsed?: unknown;
  idToken?: string;
  idTokenParsed?: unknown;
  timeSkew?: number | null;
  authenticated?: boolean;
  subject?: string;
  loginRequired: boolean;
  updateToken(minValidity: number): Promise<boolean>;
  isTokenExpired(minValidity?: number): boolean;
}

export interface LockManagerLike {
  request<T>(name: string, options: { signal?: AbortSignal }, callback: () => Promise<T>): Promise<T>;
}

export interface ChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  close(): void;
}

export interface KcSessionDeps {
  kc: KcLike;
  /** navigator.locks (absent outside a secure context: then no cross-tab lock). */
  locks?: LockManagerLike | null;
  /** new BroadcastChannel(KC_CHANNEL) */
  channel?: ChannelLike | null;
  /** localStorage — holds only the generation marker (a number). */
  store?: KeyValueStore | null;
  /** A new access token is in use (refreshed here or adopted from another tab). */
  onToken: (token: string) => void;
  /** Keycloak refused the refresh: the session is over (remember the page, then kc.login()). Called once. */
  onSessionEnded: () => void;
  sleep?: (ms: number) => Promise<void>;
  /** Longest wait for the lock: past it, refresh WITHOUT it (the holder is a frozen tab / a hung request). */
  lockWaitMs?: number;
  /** Longest time a refresh may take (a hung token request): past it, "network" and the lock is released. */
  refreshMaxMs?: number;
}

export type RefreshOutcome = "fresh" | "refreshed" | "network" | "ended";

export interface KcSession {
  /** Refreshes if the token expires within minValidity seconds (coordinated between tabs). */
  refresh(minValidity?: number): Promise<RefreshOutcome>;
  /** Before an API call: a token valid for 30 s more, best effort (never throws). */
  ensureFresh(): Promise<void>;
  /** After a 401 sent with `staleToken`: true if another token is now in use (retry the call once). */
  recover(staleToken: string | null): Promise<boolean>;
  /** Tell the other tabs about our current tokens (after init: a fresh code exchange). */
  publish(): void;
  stop(): void;
}

export const KC_CHANNEL = "nexus-kc-tokens";
export const KC_LOCK = "nexus-kc-refresh";
export const KC_GENERATION_KEY = "nexus_kc_generation";
const MESSAGE_TYPE = "nexus-kc-tokens";
const ADOPT_WAIT_MS = 2000;

interface TokensMessage {
  type: typeof MESSAGE_TYPE;
  token: string;
  refreshToken: string;
  idToken?: string;
  timeSkew?: number | null;
}

/** JWT payload, or null (never throws). */
export function decodeJwt(jwt: string | undefined): Record<string, unknown> | null {
  if (!jwt) return null;
  const part = jwt.split(".")[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    return payload && typeof payload === "object" ? payload : null;
  } catch {
    return null;
  }
}

const num = (v: unknown) => (typeof v === "number" ? v : 0);

/** Keycloak answered and refused (400 invalid_grant / 401), vs the network failed. */
function isRejectedByKeycloak(err: unknown): boolean {
  const status = (err as { response?: { status?: unknown } } | null)?.response?.status;
  return status === 400 || status === 401;
}

export function createKcSession(deps: KcSessionDeps): KcSession {
  const { kc, locks, channel, store, onToken, onSessionEnded } = deps;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let ended = false;

  const iat = () => num(kc.tokenParsed?.iat);
  const exp = () => num(kc.tokenParsed?.exp);
  const subject = () => (typeof kc.tokenParsed?.sub === "string" ? kc.tokenParsed.sub : kc.subject);

  function markerIat(): number {
    try {
      return Number(store?.getItem(KC_GENERATION_KEY)) || 0;
    } catch {
      return 0;
    }
  }

  function publish(): void {
    if (!kc.token || !kc.refreshToken) return;
    try {
      store?.setItem(KC_GENERATION_KEY, String(iat()));
    } catch {
      // storage full/disabled: the broadcast still works
    }
    const msg: TokensMessage = {
      type: MESSAGE_TYPE,
      token: kc.token,
      refreshToken: kc.refreshToken,
      idToken: kc.idToken,
      timeSkew: kc.timeSkew,
    };
    try {
      channel?.postMessage(msg);
    } catch {
      // channel closed
    }
  }

  // Another tab's tokens: taken only if they are NEWER and for the SAME user.
  function adopt(data: unknown): void {
    if (ended) return;
    const m = data as Partial<TokensMessage> | null;
    if (!m || m.type !== MESSAGE_TYPE || typeof m.token !== "string" || typeof m.refreshToken !== "string") return;
    const p = decodeJwt(m.token);
    if (!p) return;
    const cur = subject();
    if (cur && p.sub !== cur) return;
    const newer = num(p.iat) > iat() || (num(p.iat) === iat() && num(p.exp) > exp());
    if (kc.token && !newer) return;
    kc.token = m.token;
    kc.tokenParsed = p as KcLike["tokenParsed"];
    kc.refreshToken = m.refreshToken;
    kc.refreshTokenParsed = decodeJwt(m.refreshToken) ?? undefined;
    if (typeof m.idToken === "string") {
      kc.idToken = m.idToken;
      kc.idTokenParsed = decodeJwt(m.idToken) ?? undefined;
    }
    // Same browser, same clock: the sender's skew is ours.
    if (typeof m.timeSkew === "number") kc.timeSkew = m.timeSkew;
    kc.authenticated = true;
    onToken(m.token);
  }
  const onMessage = (ev: { data: unknown }) => adopt(ev.data);
  channel?.addEventListener("message", onMessage);

  async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
    for (let waited = 0; !cond() && waited < ms; waited += 50) await sleep(50);
    return cond();
  }

  function end(): RefreshOutcome {
    if (!ended) {
      ended = true;
      onSessionEnded();
    }
    return "ended";
  }

  // A tab holding the lock may never release it in time: Chrome FREEZES
  // background tabs, and a token request has no timeout of its own. Every other
  // tab waits on this lock before its API calls — so both waits are bounded.
  const lockWaitMs = deps.lockWaitMs ?? 10_000;
  const refreshMaxMs = deps.refreshMaxMs ?? 15_000;
  const bounded = (fn: () => Promise<RefreshOutcome>) =>
    Promise.race([fn(), sleep(refreshMaxMs).then((): RefreshOutcome => "network")]);
  async function withLock(fn: () => Promise<RefreshOutcome>): Promise<RefreshOutcome> {
    if (!locks) return bounded(fn);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), lockWaitMs);
    try {
      return await locks.request(KC_LOCK, { signal: abort.signal }, () => {
        clearTimeout(timer);
        return bounded(fn);
      });
    } catch (err) {
      if (abort.signal.aborted) return bounded(fn); // lock not granted in time: go without it
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  const expiring = (minValidity: number) => {
    if (!kc.token || !kc.tokenParsed || !kc.refreshToken) return true;
    try {
      return kc.isTokenExpired(minValidity);
    } catch {
      return true;
    }
  };

  // force = a 401 was answered to `staleToken`: refresh unless it was already replaced.
  async function doRefresh(minValidity: number, staleToken?: string | null): Promise<RefreshOutcome> {
    const force = staleToken !== undefined;
    const needed = () => (force ? !kc.token || kc.token === staleToken : expiring(minValidity));
    if (ended) return "ended";
    if (!needed()) return force ? "refreshed" : "fresh";

    return withLock(async () => {
      if (ended) return "ended";
      if (!needed()) return force ? "refreshed" : "fresh";
      // A newer token exists in another tab (its marker is newer than ours):
      // wait for its broadcast rather than spend a refresh token it revoked.
      if (markerIat() > iat() && (await waitFor(() => !needed(), ADOPT_WAIT_MS))) return "refreshed";

      const before = iat();
      try {
        const did = await kc.updateToken(force ? -1 : minValidity);
        if (did && kc.token) {
          publish();
          onToken(kc.token);
          return "refreshed";
        }
        return "fresh";
      } catch (err) {
        // "no refresh token" (cleared by an earlier 400) counts as rejected.
        if (isRejectedByKeycloak(err) || !kc.refreshToken) {
          // Rotated meanwhile by another tab whose broadcast is still on its way?
          if (await waitFor(() => !!kc.token && iat() > before, ADOPT_WAIT_MS)) return "refreshed";
          return end();
        }
        return "network"; // offline, DNS, Keycloak down: retried at the next tick
      }
    });
  }

  return {
    refresh: (minValidity = 30) => doRefresh(minValidity),
    async ensureFresh() {
      try {
        await doRefresh(30);
      } catch {
        // best effort: the call goes with the current token
      }
    },
    async recover(staleToken) {
      try {
        const r = await doRefresh(-1, staleToken ?? "");
        return r === "refreshed" && !!kc.token && kc.token !== staleToken;
      } catch {
        return false;
      }
    },
    publish,
    stop() {
      ended = true;
      if (channel) {
        channel.removeEventListener("message", onMessage);
        try {
          channel.close();
        } catch {
          // already closed
        }
      }
    },
  };
}
