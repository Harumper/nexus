import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { RefreshCw } from "lucide-react";
import { useAuth } from "../hooks/useAuth";
import {
  cleanAuthUrl,
  decideLoginGuard,
  LOGIN_RETRY_KEY,
} from "../services/login-guard";

// BUGS-R0 — never a silent sign-in screen (services/login-guard.ts): while
// `awaitingAuth`, a valid Keycloak session is taken over after a few seconds;
// otherwise the page is reloaded once (OIDC parameters removed), then the user
// gets a clear message and a "Sign in again" button. The remembered page
// (services/return-to.ts) is kept: signing in comes back to it.
export default function AuthStuckGuard({
  awaitingAuth,
  children,
}: {
  awaitingAuth: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation("auth");
  const {
    isAuthenticated,
    kcInitFailed,
    hasKeycloakSession,
    resumeKeycloak,
    loginKeycloak,
    authConfig,
  } = useAuth();
  const [prompt, setPrompt] = useState(false);
  const since = useRef(Date.now());
  const resumed = useRef(false);
  const acted = useRef(false);

  useEffect(() => {
    since.current = Date.now();
  }, [awaitingAuth]);

  useEffect(() => {
    if (isAuthenticated) {
      setPrompt(false);
      return;
    }
    const check = () => {
      if (acted.current) return;
      const action = decideLoginGuard({
        elapsedMs: Date.now() - since.current,
        authenticated: isAuthenticated,
        kcSession: hasKeycloakSession(),
        resumed: resumed.current,
        initFailed: kcInitFailed,
        awaitingAuth,
        retried: sessionStorage.getItem(LOGIN_RETRY_KEY) === "1",
      });
      if (action === "resume") {
        resumed.current = true;
        since.current = Date.now();
        resumeKeycloak();
      } else if (action === "retry") {
        acted.current = true;
        console.warn("[Auth] sign-in screen stuck — reloading once");
        sessionStorage.setItem(LOGIN_RETRY_KEY, "1");
        window.location.replace(cleanAuthUrl(window.location.href));
      } else if (action === "prompt") {
        acted.current = true;
        console.warn("[Auth] sign-in screen still stuck after a reload — asking the user");
        // A redirect to Keycloak still pending would replace the message with
        // the browser's error page: cancel it, the button starts a fresh one.
        window.stop();
        setPrompt(true);
      }
    };
    check();
    const id = setInterval(check, 1_000);
    return () => clearInterval(id);
  }, [isAuthenticated, kcInitFailed, awaitingAuth, hasKeycloakSession, resumeKeycloak]);

  if (!prompt) return <>{children}</>;

  const signInAgain = () => {
    if (authConfig?.keycloak) loginKeycloak();
    else window.location.replace(cleanAuthUrl(window.location.href));
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-4">
      <div
        role="alert"
        className="w-full max-w-sm mx-auto rounded-xl border border-border bg-card p-6 space-y-4 text-center"
      >
        <h1 className="text-lg font-semibold text-foreground">{t("stuck.title")}</h1>
        <p className="text-sm text-muted-foreground">{t("stuck.message")}</p>
        <button
          type="button"
          onClick={signInAgain}
          autoFocus
          className="w-full flex items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 transition-colors"
        >
          <RefreshCw className="w-4 h-4" />
          {t("stuck.button")}
        </button>
      </div>
    </div>
  );
}
