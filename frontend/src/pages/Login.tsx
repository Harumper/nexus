import { useState, useEffect, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useAuth } from "../hooks/useAuth";
import { KeyRound, LogIn } from "lucide-react";
import { getErrorMessage } from "../services/errors";
import { ApiError } from "../services/api";
import AuthStuckGuard from "../components/AuthStuckGuard";

const hasOidcReturn = () =>
  window.location.hash.includes("code=") || window.location.search.includes("code=");

// BUGS-R0 — the screen waits for authentication, not for the user, while the
// auth is loading, an OIDC code is being exchanged, or Keycloak-only mode is
// about to redirect: AuthStuckGuard makes sure that never lasts silently.
export default function Login() {
  const { loading, authConfig } = useAuth();
  const awaitingAuth =
    loading ||
    hasOidcReturn() ||
    (authConfig?.mode === "keycloak" && authConfig.keycloak != null);
  return (
    <AuthStuckGuard awaitingAuth={awaitingAuth}>
      <LoginScreen />
    </AuthStuckGuard>
  );
}

function LoginScreen() {
  const { t } = useTranslation("auth");
  const { login, loginKeycloak, authConfig, loading: authLoading } = useAuth();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  // INSTALL-4a — how to fix an Origin refusal (UI opened at an address not in FRONTEND_URL).
  const [details, setDetails] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);

  // If keycloak-only mode, redirect automatically
  // IMPORTANT: do not redirect if an OIDC code is in the URL (return from Keycloak,
  // the AuthProvider is exchanging the code) OR if auth is still loading.
  useEffect(() => {
    if (authLoading) return;
    if (hasOidcReturn()) return;
    if (authConfig?.mode === "keycloak" && authConfig.keycloak) {
      loginKeycloak();
    }
  }, [authConfig, loginKeycloak, authLoading]);

  const handleLocalLogin = async (e: FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !password.trim()) {
      setError(t("errors.emptyFields"));
      return;
    }
    setError("");
    setDetails([]);
    setLoading(true);
    try {
      await login(username.trim(), password);
    } catch (err) {
      if (err instanceof ApiError && err.code === "ORIGIN_NOT_ALLOWED") {
        const origin = window.location.origin;
        setError(t("errors.ORIGIN_NOT_ALLOWED", { origin }));
        setDetails([t("errors.originFix", { origin }), t("errors.originRestart")]);
      } else if ((err as { status?: number })?.status === 429) {
        setError(t("errors.tooManyAttempts"));
      } else {
        setError(getErrorMessage(err, t("errors.invalidCredentials")));
      }
    } finally {
      setLoading(false);
    }
  };

  const handleKeycloakLogin = () => {
    loginKeycloak();
  };

  if (authLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
      </div>
    );
  }

  const showKeycloak = authConfig?.keycloak != null;
  const showLocal = authConfig?.local ?? true;

  return (
    <div className="min-h-screen flex items-center justify-center bg-background">
      <div className="w-full max-w-sm mx-auto">
        {/* Logo */}
        <div className="text-center mb-8">
          <img
            src="/nexus-logo.svg"
            alt="Nexus"
            className="h-12 mx-auto mb-4 dark:hidden"
          />
          <img
            src="/nexus-logo-dark.svg"
            alt="Nexus"
            className="h-12 mx-auto mb-4 hidden dark:block"
          />
          <p className="text-muted-foreground mt-1">
            {t("tagline")}
          </p>
        </div>

        <div className="space-y-4">
          {/* Keycloak SSO button */}
          {showKeycloak && (
            <button
              onClick={handleKeycloakLogin}
              className="w-full flex items-center justify-center gap-3 rounded-xl border border-border bg-card px-4 py-3 text-sm font-medium text-foreground hover:bg-muted transition-colors"
            >
              <KeyRound className="w-5 h-5 text-primary" />
              {t("ssoButton")}
            </button>
          )}

          {/* Separator if both modes are active */}
          {showKeycloak && showLocal && (
            <div className="flex items-center gap-4">
              <div className="flex-1 h-px bg-border" />
              <span className="text-xs text-muted-foreground">{t("separator")}</span>
              <div className="flex-1 h-px bg-border" />
            </div>
          )}

          {/* Local form */}
          {showLocal && (
            <form onSubmit={handleLocalLogin}>
              <div className="rounded-xl border border-border bg-card p-6 space-y-4">
                {error && (
                  <div className="rounded-lg bg-destructive/10 border border-destructive/20 px-4 py-3 text-sm text-destructive">
                    {error}
                    {details.length > 0 && (
                      <ul className="list-disc ps-5 mt-2 space-y-1">
                        {details.map((d) => <li key={d}>{d}</li>)}
                      </ul>
                    )}
                  </div>
                )}

                <div>
                  <label
                    htmlFor="username"
                    className="block text-sm font-medium text-foreground mb-1.5"
                  >
                    {t("usernameLabel")}
                  </label>
                  <input
                    id="username"
                    name="username"
                    type="text"
                    autoComplete="username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                    placeholder="admin"
                    required
                    autoFocus={!showKeycloak}
                  />
                </div>

                <div>
                  <label
                    htmlFor="password"
                    className="block text-sm font-medium text-foreground mb-1.5"
                  >
                    {t("passwordLabel")}
                  </label>
                  <input
                    id="password"
                    name="password"
                    type="password"
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                    required
                  />
                </div>

                <button
                  type="submit"
                  disabled={loading}
                  className="w-full flex items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 transition-colors"
                >
                  <LogIn className="w-4 h-4" />
                  {loading ? t("submitting") : t("submit")}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}

