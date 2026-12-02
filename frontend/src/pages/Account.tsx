import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { passwordFeedbackLines, type PasswordReasons } from "../lib/passwordFeedback";
import { toast } from "sonner";
import { UserCircle, KeyRound } from "lucide-react";
import { useAuth } from "../hooks/useAuth";
import { PageHeader, Card, CardHeader, CardTitle } from "../components/ui";

// INSTALL-2e — own profile + self-service password change (LOCAL accounts only;
// hidden for Keycloak). On success the backend revokes every other local session
// of the account and re-issues this session's cookie: nothing to do client-side
// (the dashboard WebSocket reconnects by itself with the new cookie).

const MIN_LENGTH = 12;
const inputClass =
  "w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring";

function ChangePasswordForm() {
  const { t } = useTranslation("auth");
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  // Server-side password policy refusal, explained line by line (zxcvbn feedback).
  const [details, setDetails] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    setDetails([]);
    if (next.length < MIN_LENGTH) return setError(t("account.errors.tooShort"));
    if (next !== confirm) return setError(t("account.errors.mismatch"));
    setSubmitting(true);
    try {
      const res = await fetch("/api/auth/change-password", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword: current, newPassword: next }),
      });
      if (res.ok) {
        setCurrent("");
        setNext("");
        setConfirm("");
        toast.success(t("account.success"));
        return;
      }
      if (res.status === 429) return setError(t("account.errors.tooManyAttempts"));
      const body = (await res.json().catch(() => ({}))) as { code?: string; error?: string; reasons?: PasswordReasons };
      if (body.code === "WEAK_PASSWORD") {
        setDetails(passwordFeedbackLines(t, body.reasons));
        return setError(t("passwordPolicy.title"));
      }
      if (body.code && ["INVALID_CURRENT_PASSWORD", "SAME_PASSWORD", "NOT_LOCAL_ACCOUNT"].includes(body.code)) {
        return setError(t(`account.errors.${body.code}`));
      }
      setError(body.error || t("account.errors.generic"));
    } catch {
      setError(t("account.errors.generic"));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      <p className="text-sm text-muted-foreground">{t("account.passwordIntro")}</p>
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
        <label htmlFor="pw-current" className="block text-sm font-medium text-foreground mb-1.5">{t("account.current")}</label>
        <input id="pw-current" type="password" autoComplete="current-password" value={current}
          onChange={(e) => setCurrent(e.target.value)} className={inputClass} required />
      </div>
      <div>
        <label htmlFor="pw-new" className="block text-sm font-medium text-foreground mb-1.5">{t("account.new")}</label>
        <input id="pw-new" type="password" autoComplete="new-password" value={next}
          onChange={(e) => setNext(e.target.value)} className={inputClass} required minLength={MIN_LENGTH} />
        <p className="text-xs text-muted-foreground mt-1">{t("account.help")}</p>
      </div>
      <div>
        <label htmlFor="pw-confirm" className="block text-sm font-medium text-foreground mb-1.5">{t("account.confirm")}</label>
        <input id="pw-confirm" type="password" autoComplete="new-password" value={confirm}
          onChange={(e) => setConfirm(e.target.value)} className={inputClass} required />
      </div>
      <button type="submit" disabled={submitting}
        className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 transition-colors">
        {submitting ? t("account.submitting") : t("account.submit")}
      </button>
    </form>
  );
}

export default function Account() {
  const { t } = useTranslation("auth");
  const { user, provider } = useAuth();
  const isKeycloak = provider === "keycloak";

  const rows: [string, string][] = [
    [t("account.username"), user?.username ?? ""],
    [t("account.email"), user?.email ?? ""],
    [t("account.role"), user?.role ?? ""],
    [t("account.provider"), isKeycloak ? t("account.providerKeycloak") : t("account.providerLocal")],
  ];

  return (
    <div className="p-6 max-w-2xl space-y-6">
      <PageHeader icon={UserCircle} title={t("account.title")} description={t("account.subtitle")} />
      <Card>
        <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 text-sm">
          {rows.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-muted-foreground">{k}</dt>
              <dd className="text-foreground break-all">{v}</dd>
            </div>
          ))}
        </dl>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <KeyRound className="w-4 h-4" /> {t("account.passwordTitle")}
          </CardTitle>
        </CardHeader>
        {isKeycloak ? <p className="text-sm text-muted-foreground">{t("account.keycloakNote")}</p> : <ChangePasswordForm />}
      </Card>
    </div>
  );
}
