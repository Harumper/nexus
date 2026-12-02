import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import Setup from "../pages/Setup";

// INSTALL-2c — shows the first-admin setup screen while the backend reports
// needsSetup, the app otherwise.
//
// Boot race (CentralDispatch d1ab0ecf): right after `docker compose up` the
// backend may still be migrating while nginx already serves the UI, so the first
// status call can fail (502/network). A failure is NEVER cached as an answer:
// we keep retrying every 3 s until the backend replies. 404 = setup routes not
// registered (keycloak-only mode) → no setup.
const RETRY_MS = 3000;

type GateState = "checking" | "setup" | "ready";

export default function SetupGate({ children }: { children: ReactNode }) {
  const { t } = useTranslation("auth");
  const [state, setState] = useState<GateState>("checking");
  const [waiting, setWaiting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      try {
        const res = await fetch("/api/setup/status", { credentials: "include", cache: "no-store" });
        if (cancelled) return;
        if (res.status === 404) return setState("ready");
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { needsSetup?: boolean };
        if (!cancelled) setState(body.needsSetup === true ? "setup" : "ready");
      } catch {
        if (cancelled) return;
        setWaiting(true);
        timer = setTimeout(check, RETRY_MS);
      }
    };
    void check();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  if (state === "setup") return <Setup />;
  if (state === "ready") return <>{children}</>;
  return (
    <div className="min-h-screen flex flex-col items-center justify-center gap-3 bg-background">
      <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
      {waiting && <p className="text-sm text-muted-foreground">{t("setup.waitingBackend")}</p>}
    </div>
  );
}
