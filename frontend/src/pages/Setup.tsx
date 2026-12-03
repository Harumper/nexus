import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { passwordFeedbackLines, type PasswordReasons } from "../lib/passwordFeedback";
import { ShieldCheck } from "lucide-react";

// INSTALL-2c — first local administrator, guarded by the install token printed
// in the backend logs. On success the backend opens the session (httpOnly
// cookie); a full reload lets the auth provider restore it.

const MIN_LENGTH = 12;
const inputClass =
  "w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring";

export default function Setup() {
  const { t } = useTranslation("auth");
  const [token, setToken] = useState("");
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  // Server-side password policy refusal, explained line by line (zxcvbn feedback).
  const [details, setDetails] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    setDetails([]);
    if (password.length < MIN_LENGTH) return setError(t("setup.errors.tooShort"));
    if (password !== confirm) return setError(t("setup.errors.mismatch"));
    setSubmitting(true);
    try {
      const res = await fetch("/api/setup/admin", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: token.trim(), username: username.trim(), email: email.trim(), password }),
      });
      if (res.ok) {
        window.location.assign("/");
        return;
      }
      if (res.status === 429) return setError(t("setup.errors.tooManyAttempts"));
      const body = (await res.json().catch(() => ({}))) as { code?: string; error?: string; reasons?: PasswordReasons };
      // INSTALL-4a — the UI is opened at a URL that is not in FRONTEND_URL: the most
      // common first-install mistake. Explain it with the origin actually used.
      if (body.code === "ORIGIN_NOT_ALLOWED") {
        setDetails([
          t("setup.errors.originFix", { origin: window.location.origin }),
          t("setup.errors.originRestart"),
        ]);
        return setError(t("setup.errors.ORIGIN_NOT_ALLOWED", { origin: window.location.origin }));
      }
      if (body.code === "ADMIN_EXISTS") {
        setError(t("setup.errors.ADMIN_EXISTS"));
        setTimeout(() => window.location.assign("/"), 1500);
        return;
      }
      if (body.code === "WEAK_PASSWORD") {
        setDetails(passwordFeedbackLines(t, body.reasons));
        return setError(t("passwordPolicy.title"));
      }
      if (body.code && ["INVALID_TOKEN", "USERNAME_TAKEN", "EMAIL_TAKEN"].includes(body.code)) {
        return setError(t(`setup.errors.${body.code}`));
      }
      setError(body.error || t("setup.errors.generic"));
    } catch {
      setError(t("setup.errors.generic"));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-4">
      <div className="w-full max-w-md mx-auto">
        <div className="text-center mb-6">
          <img src="/nexus-logo.svg" alt="Nexus" className="h-12 mx-auto mb-4 dark:hidden" />
          <img src="/nexus-logo-dark.svg" alt="Nexus" className="h-12 mx-auto mb-4 hidden dark:block" />
          <h1 className="text-lg font-semibold text-foreground flex items-center justify-center gap-2">
            <ShieldCheck className="w-5 h-5 text-primary" />
            {t("setup.title")}
          </h1>
          <p className="text-sm text-muted-foreground mt-2">{t("setup.intro")}</p>
          <code className="block mt-2 text-xs text-muted-foreground break-all">{t("setup.tokenHint")}</code>
        </div>

        <form onSubmit={submit} className="rounded-xl border border-border bg-card p-6 space-y-4">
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
            <label htmlFor="setup-token" className="block text-sm font-medium text-foreground mb-1.5">
              {t("setup.tokenLabel")}
            </label>
            <input id="setup-token" type="text" autoComplete="off" spellCheck={false} value={token}
              onChange={(e) => setToken(e.target.value)} className={`${inputClass} font-mono`} required autoFocus />
          </div>
          <div>
            <label htmlFor="setup-username" className="block text-sm font-medium text-foreground mb-1.5">
              {t("setup.usernameLabel")}
            </label>
            <input id="setup-username" type="text" autoComplete="username" value={username}
              onChange={(e) => setUsername(e.target.value)} className={inputClass} required pattern="[a-zA-Z0-9][a-zA-Z0-9_.\-]{1,31}" />
          </div>
          <div>
            <label htmlFor="setup-email" className="block text-sm font-medium text-foreground mb-1.5">
              {t("setup.emailLabel")}
            </label>
            <input id="setup-email" type="email" autoComplete="email" value={email}
              onChange={(e) => setEmail(e.target.value)} className={inputClass} required />
          </div>
          <div>
            <label htmlFor="setup-password" className="block text-sm font-medium text-foreground mb-1.5">
              {t("setup.passwordLabel")}
            </label>
            <input id="setup-password" type="password" autoComplete="new-password" value={password}
              onChange={(e) => setPassword(e.target.value)} className={inputClass} required minLength={MIN_LENGTH} />
            <p className="text-xs text-muted-foreground mt-1">{t("setup.passwordHelp")}</p>
          </div>
          <div>
            <label htmlFor="setup-confirm" className="block text-sm font-medium text-foreground mb-1.5">
              {t("setup.confirmLabel")}
            </label>
            <input id="setup-confirm" type="password" autoComplete="new-password" value={confirm}
              onChange={(e) => setConfirm(e.target.value)} className={inputClass} required />
          </div>
          <button type="submit" disabled={submitting}
            className="w-full rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 transition-colors">
            {submitting ? t("setup.submitting") : t("setup.submit")}
          </button>
        </form>
      </div>
    </div>
  );
}
