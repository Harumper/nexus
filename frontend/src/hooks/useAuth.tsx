import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
  type ReactNode,
} from "react";
import Keycloak from "keycloak-js";
import { api } from "../services/api";
import { createKcSession, KC_CHANNEL, type KcSession } from "../services/kc-session";
import { saveReturnTo } from "../services/return-to";
import { LOGIN_RETRY_KEY } from "../services/login-guard";
import type { AuthState, AuthConfig } from "../types";

interface AuthContextType extends AuthState {
  login: (username: string, password: string) => Promise<void>;
  loginKeycloak: () => void;
  logout: () => Promise<void>;
  loading: boolean;
  authConfig: AuthConfig | null;
  /** Keycloak init failed (code exchange refused, init error). */
  kcInitFailed: boolean;
  /** keycloak-js holds an unexpired token the app has not taken (BUGS-R0). */
  hasKeycloakSession: () => boolean;
  /** Take over that session: signed in from the token, /me fetched behind. */
  resumeKeycloak: () => boolean;
}

const AuthContext = createContext<AuthContextType | null>(null);

const TOKEN_KEY = "nexus_token";
const PROVIDER_KEY = "nexus_provider";

// Module-level guard — survives React StrictMode remount
// (useRef resets on unmount/remount, unlike a module variable)
let authInitStarted = false;

// BUGS-R0 1b — remember the current page before any redirect to Keycloak (F5's
// check-sso, kc.login() after a refused refresh): the return lands on /login,
// which then goes back to it (App.tsx, AfterLogin). /login itself is ignored.
const rememberPage = () => saveReturnTo(window.location, sessionStorage);
const LOGIN_REDIRECT = () => window.location.origin + "/login";
// Removes the refresh timers/listeners of the Keycloak session (one per page).
let stopKcTimers: () => void = () => {};

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({
    user: null,
    token: null,
    isAuthenticated: false,
    provider: null,
  });
  const [loading, setLoading] = useState(true);
  const [authConfig, setAuthConfig] = useState<AuthConfig | null>(null);
  const [kcInitFailed, setKcInitFailed] = useState(false);
  const keycloakRef = useRef<Keycloak | null>(null);
  const kcSessionRef = useRef<KcSession | null>(null);

  // 1. Load the backend auth config at startup
  useEffect(() => {
    if (authInitStarted) return;
    authInitStarted = true;

    fetch("/api/auth/config")
      .then((r) => r.json())
      .then(async (config: AuthConfig) => {
        setAuthConfig(config);

        const savedProvider = sessionStorage.getItem(PROVIDER_KEY);

        // Always prepare the Keycloak instance if configured
        // (so loginKeycloak() works even in "both" mode)
        if (config.keycloak) {
          const kc = new Keycloak({
            url: config.keycloak.url,
            realm: config.keycloak.realm,
            clientId: config.keycloak.clientId,
          });
          keycloakRef.current = kc;
        }

        // Detect an OIDC code in the URL (return from Keycloak)
        const hasOidcCode = window.location.hash.includes("code=") ||
          window.location.search.includes("code=");

        // Authenticate according to the mode
        if (hasOidcCode && config.keycloak) {
          // Return from Keycloak with a code — force processing
          await initKeycloak(config, true);
        } else if (
          config.keycloak &&
          (config.mode === "keycloak" || savedProvider === "keycloak")
        ) {
          await initKeycloak(config, false);
        } else if (config.local) {
          await restoreLocalSession();
        } else if (config.keycloak) {
          await initKeycloak(config, false);
        }

        setLoading(false);
      })
      .catch(() => {
        // If the backend is unavailable, try local
        restoreLocalSession().finally(() => setLoading(false));
      });
  }, []);

  // Init Keycloak (reuses the instance already created in keycloakRef)
  const initKeycloak = async (config: AuthConfig, forceLogin = false) => {
    if (!config.keycloak) return;

    const kc = keycloakRef.current || new Keycloak({
      url: config.keycloak.url,
      realm: config.keycloak.realm,
      clientId: config.keycloak.clientId,
    });
    keycloakRef.current = kc;

    try {
      // check-sso without a silent page = a full redirect to Keycloak and back
      // to /login: remember where we were (no-op on the code return, at /login).
      if (!forceLogin) rememberPage();
      const authenticated = await kc.init({
        onLoad: forceLogin ? "login-required" : "check-sso",
        checkLoginIframe: false,
        redirectUri: LOGIN_REDIRECT(),
      });

      if (forceLogin && !authenticated) setKcInitFailed(true);
      if (authenticated && kc.token) {
        // keycloak-js would call kc.login() BY ITSELF on a refused refresh when
        // initialized with login-required (code return): the session decides.
        kc.loginRequired = false;
        api.setToken(kc.token);
        sessionStorage.setItem(TOKEN_KEY, kc.token);
        sessionStorage.setItem(PROVIDER_KEY, "keycloak");

        // Automatic token refresh, coordinated between tabs
        if (!kcSessionRef.current) startKcSession(kc);

        // Fetch user info
        try {
          const user = await api.me();
          setState({
            user,
            token: kc.token,
            isAuthenticated: true,
            provider: "keycloak",
          });
        } catch {
          // Keycloak token valid but /me fails?
          setState({
            user: {
              id: kc.subject || "",
              username:
                (kc.tokenParsed as any)?.preferred_username || "unknown",
              email: (kc.tokenParsed as any)?.email || "",
              role: "READONLY",
              createdAt: new Date().toISOString(),
            },
            token: kc.token,
            isAuthenticated: true,
            provider: "keycloak",
          });
        }
      }
    } catch (err) {
      console.error("[Auth] Keycloak init failed:", err);
      setKcInitFailed(true);
    }
  };

  // BUGS-R0 — the sign-in screen's safety net (components/AuthStuckGuard.tsx).
  const hasKeycloakSession = useCallback(() => {
    const kc = keycloakRef.current;
    if (!kc?.authenticated || !kc.token) return false;
    try {
      return !kc.isTokenExpired(5);
    } catch {
      return false;
    }
  }, []);

  const resumeKeycloak = useCallback(() => {
    const kc = keycloakRef.current;
    if (!kc || !hasKeycloakSession() || !kc.token) return false;
    console.warn("[Auth] valid Keycloak session not taken by the app — resuming it");
    kc.loginRequired = false;
    api.setToken(kc.token);
    sessionStorage.setItem(TOKEN_KEY, kc.token);
    sessionStorage.setItem(PROVIDER_KEY, "keycloak");
    if (!kcSessionRef.current) startKcSession(kc);
    const claims = (kc.tokenParsed ?? {}) as { preferred_username?: string; email?: string };
    setState({
      user: {
        id: kc.subject || "",
        username: claims.preferred_username || "unknown",
        email: claims.email || "",
        role: "READONLY",
        createdAt: new Date().toISOString(),
      },
      token: kc.token,
      isAuthenticated: true,
      provider: "keycloak",
    });
    setLoading(false);
    // The real user (role) behind, without blocking the screen.
    api.me().then(
      (user) => setState((prev) => (prev.isAuthenticated ? { ...prev, user } : prev)),
      () => {},
    );
    return true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasKeycloakSession]);

  // A successful sign-in gives the next stuck screen its automatic reload back.
  useEffect(() => {
    if (state.isAuthenticated) sessionStorage.removeItem(LOGIN_RETRY_KEY);
  }, [state.isAuthenticated]);

  // BUGS-R0 1a — token refresh (services/kc-session.ts): a network failure is
  // retried (next tick, tab visible again, back online), never a redirect; only
  // a refresh REFUSED by Keycloak ends the session → remember the page, kc.login().
  // One tab refreshes at a time; the others adopt its tokens.
  const startKcSession = (kc: Keycloak) => {
    const session = createKcSession({
      kc,
      locks: typeof navigator !== "undefined" && navigator.locks ? navigator.locks : null,
      channel: typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(KC_CHANNEL) : null,
      store: localStorage,
      onToken: (token) => {
        api.setToken(token);
        sessionStorage.setItem(TOKEN_KEY, token);
        setState((prev) => (prev.token === token ? prev : { ...prev, token }));
      },
      onSessionEnded: () => {
        console.warn("[Auth] Keycloak refused the token refresh — signing in again");
        stopKcTimers();
        rememberPage();
        kc.login({ redirectUri: LOGIN_REDIRECT() });
      },
    });
    kcSessionRef.current = session;
    api.setAuthSession(session);
    // Our tokens come from a fresh code exchange: the other tabs adopt them.
    session.publish();

    const tick = () => void session.refresh(30);
    const onVisible = () => {
      if (document.visibilityState === "visible") tick();
    };
    const interval = setInterval(tick, 10_000);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", tick);
    window.addEventListener("focus", tick);
    stopKcTimers = () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", tick);
      window.removeEventListener("focus", tick);
    };
  };

  // Restore local session via httpOnly cookie: we simply call
  // /me, the cookie is sent automatically by the browser (credentials).
  // If 200 → active session. If 401 → not logged in, back to login.
  const restoreLocalSession = async () => {
    const provider = sessionStorage.getItem(PROVIDER_KEY);
    if (provider === "keycloak") return; // handled by initKeycloak

    try {
      const user = await api.me();
      setState({
        user,
        token: null, // never stored on the JS side for local auth anymore
        isAuthenticated: true,
        provider: "local",
      });
    } catch {
      // No active session: OK, the user will go to /login
      sessionStorage.removeItem(PROVIDER_KEY);
    }
  };

  // Local login: the backend sets an httpOnly cookie, we have nothing to
  // store on the JS side. We just mark the provider so the next boot
  // knows what to try.
  const login = useCallback(async (username: string, password: string) => {
    const response = await api.login(username, password);
    sessionStorage.setItem(PROVIDER_KEY, "local");
    setState({
      user: response.user,
      token: null,
      isAuthenticated: true,
      provider: "local",
    });
  }, []);

  // Keycloak login (redirect to Keycloak — same instance as the AuthProvider)
  const loginKeycloak = useCallback(() => {
    const kc = keycloakRef.current;
    if (!kc) {
      console.error("[Auth] Keycloak instance not available");
      return;
    }
    // kc.login() builds the URL and redirects, no prior init needed
    // The return to /login with the code will be handled by the AuthProvider on remount
    kc.login({ redirectUri: LOGIN_REDIRECT() });
  }, []);

  // Logout: for local auth, call /api/auth/logout which clears the
  // httpOnly cookie on the server side BEFORE clearing the state. Otherwise a re-mount
  // (StrictMode dev, F5, or re-render) would see the cookie still valid,
  // restoreLocalSession would call /me successfully and the user would come back
  // to the dashboard "on their own".
  // For Keycloak, redirect to the OIDC logout which invalidates the session on the IdP side.
  const logout = useCallback(async () => {
    const provider = sessionStorage.getItem(PROVIDER_KEY);

    if (provider === "keycloak" && keycloakRef.current) {
      // Keycloak handles its own logout flow via redirect — no local cookie
      // to clear, we clear the state then trigger the redirect.
      stopKcTimers();
      kcSessionRef.current?.stop();
      kcSessionRef.current = null;
      api.setAuthSession(null);
      sessionStorage.removeItem(TOKEN_KEY);
      sessionStorage.removeItem(PROVIDER_KEY);
      api.setToken(null);
      setState({
        user: null,
        token: null,
        isAuthenticated: false,
        provider: null,
      });
      keycloakRef.current.logout({
        redirectUri: LOGIN_REDIRECT(),
      });
      return;
    }

    // Local auth: must await the backend cookie clear, otherwise the
    // browser keeps the cookie and /me re-authenticates on the next render.
    try {
      await api.logout();
    } catch (err) {
      console.warn("[Auth] logout call failed (cookie may persist):", err);
    }

    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(PROVIDER_KEY);
    api.setToken(null);
    setState({
      user: null,
      token: null,
      isAuthenticated: false,
      provider: null,
    });
  }, []);

  // Register the 401 callback on the API client — LOCAL auth only: with
  // Keycloak a 401 goes through the session (one forced refresh + one retry),
  // never a logout (BUGS-R0 1a).
  useEffect(() => {
    api.setOnUnauthorized(() => {
      console.warn("[Auth] Session expired — forcing logout");
      logout();
    });
  }, [logout]);

  return (
    <AuthContext.Provider
      value={{
        ...state,
        login,
        loginKeycloak,
        logout,
        loading,
        authConfig,
        kcInitFailed,
        hasKeycloakSession,
        resumeKeycloak,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextType {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
