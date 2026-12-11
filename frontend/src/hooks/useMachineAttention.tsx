import { useState, useEffect, useCallback, useRef } from "react";
import { api } from "../services/api";
import { useWebSocket } from "./useWebSocket";
import { countsFromCheckEvent } from "../services/update-counts";
import type { MachineUpdateCounts, WSDashboardMessage } from "../types";
import {
  ATTENTION_READ_MS,
  shouldPoll,
  signalsToFetch,
  type KnownSignals,
} from "../services/attention-policy";

interface SslCert { subject?: string; path: string; days_remaining: number }
interface FailedService { unit?: string; description?: string }
export interface ActiveAlert {
  id: string;
  machineId: string;
  status: "FIRING" | "ACKNOWLEDGED";
  rule: { name: string; severity: string; conditionType: string };
  details: { value?: number; threshold?: number } | null;
}

// UPD-2b — health_summary's `updates` is NOT read (raw apt list): the count is the last check's.
interface HealthData { services?: { failed?: FailedService[]; count?: number } }
interface SslData { certs?: SslCert[]; min_days?: number }

export interface MachineAttentionData {
  alerts: ActiveAlert[];
  failedServices: FailedService[];
  /** UPD-2b — updates apt would install now (last list check); 0 when never checked. */
  updatesCount: number;
  securityUpdates: number;
  /** Phased / kept back / held: listed, not installed now (shown apart). */
  deferredUpdates: number;
  /** When that list was checked (null = never). */
  updatesCheckedAt: string | null;
  certs: SslCert[];
  minCertDays: number | null;
  /** When the health / certificate signals shown were obtained (null = never). */
  healthAt: string | null;
  sslAt: string | null;
  loading: boolean;
  // True only during the very FIRST load (before any result), so a healthy
  // machine doesn't flicker a skeleton on each re-read.
  initialLoading: boolean;
  error: string;
  /** Asks the AGENT again (health + certificates), on the user's demand. */
  reload: () => Promise<void>;
}

/**
 * A machine's critical signals: FIRING alerts, failed services, pending
 * updates, expiring certs.
 *
 * BUGS-R0 2e — shows what the BACKEND last saw (GET /machines/:id/signals,
 * fed by the alert evaluators and any health / ssl answer), re-read every
 * ATTENTION_READ_MS only while the tab is visible — no agent call. The agent
 * is asked only when the backend knows nothing yet, or by reload().
 */
export function useMachineAttention(machineId: string, enabled = true): MachineAttentionData {
  const [alerts, setAlerts] = useState<ActiveAlert[]>([]);
  const [health, setHealth] = useState<{ data: HealthData; at: string } | null>(null);
  const [ssl, setSsl] = useState<{ data: SslData; at: string } | null>(null);
  const [updates, setUpdates] = useState<MachineUpdateCounts | null>(null);
  // UPD-2b — a check that ends (button, after an update, sweep) refreshes the count at once
  useWebSocket({
    enabled,
    onMessage: (msg: WSDashboardMessage) => {
      const c = countsFromCheckEvent(msg, machineId);
      if (c) setUpdates(c);
    },
  });
  const [loading, setLoading] = useState(true);
  const [firstLoadDone, setFirstLoadDone] = useState(false);
  const [error, setError] = useState("");
  const busy = useRef(false);

  const loadAlerts = useCallback(async () => {
    const res = await api.getActiveAlerts().catch((err) => {
      console.warn("[Attention] alerts:", err);
      return null;
    });
    if (res) setAlerts((res ?? []).filter((a) => a.machineId === machineId) as ActiveAlert[]);
  }, [machineId]);

  // Backend only: alerts + the last known signals.
  const readKnown = useCallback(async (): Promise<KnownSignals | null> => {
    const [, known] = await Promise.all([
      loadAlerts(),
      api.machineSignals(machineId).catch((err) => {
        console.warn("[Attention] signals:", err);
        return null;
      }),
    ]);
    if (known?.health) setHealth(known.health as { data: HealthData; at: string });
    if (known?.ssl) setSsl(known.ssl as { data: SslData; at: string });
    if (known && "updates" in known) setUpdates(known.updates ?? null);
    return known;
  }, [machineId, loadAlerts]);

  // The agent: only what is asked (the backend keeps the answers too).
  const askAgent = useCallback(
    async (which: { health: boolean; ssl: boolean }) => {
      const now = new Date().toISOString();
      await Promise.all([
        which.health &&
          api
            .dispatchActionSync<HealthData>(machineId, "system.health_summary", undefined, 20_000)
            .then((r) => r?.data && setHealth({ data: r.data, at: now }))
            .catch((err) => console.warn("[Attention] health:", err)),
        which.ssl &&
          api
            .sslScan(machineId)
            .then((r) => r?.data && setSsl({ data: r.data as SslData, at: now }))
            .catch((err) => console.warn("[Attention] ssl:", err)),
      ]);
    },
    [machineId]
  );

  const reload = useCallback(async () => {
    if (!enabled || busy.current) return;
    busy.current = true;
    setLoading(true);
    setError("");
    try {
      await Promise.all([loadAlerts(), askAgent({ health: true, ssl: true })]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "load failed");
    } finally {
      busy.current = false;
      setLoading(false);
      setFirstLoadDone(true);
    }
  }, [enabled, loadAlerts, askAgent]);

  // Opening the page: what the backend knows; the agent only for what it does not.
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setHealth(null);
    setSsl(null);
    setUpdates(null);
    (async () => {
      setLoading(true);
      try {
        const known = await readKnown();
        if (cancelled) return;
        const missing = signalsToFetch(known);
        if (missing.health || missing.ssl) await askAgent(missing);
      } finally {
        if (!cancelled) {
          setLoading(false);
          setFirstLoadDone(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled, readKnown, askAgent]);

  // Re-read the backend's state while the tab is visible; nothing while hidden,
  // one re-read when it becomes visible again.
  useEffect(() => {
    if (!enabled) return;
    const tick = () => {
      if (shouldPoll(document.visibilityState) && !busy.current) void readKnown();
    };
    const interval = setInterval(tick, ATTENTION_READ_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [enabled, readKnown]);

  return {
    alerts,
    failedServices: health?.data?.services?.failed ?? [],
    updatesCount: updates?.pending ?? 0,
    securityUpdates: updates?.security ?? 0,
    deferredUpdates: updates?.deferred ?? 0,
    updatesCheckedAt: updates?.checkedAt ?? null,
    certs: ssl?.data?.certs ?? [],
    minCertDays: ssl?.data?.min_days ?? null,
    healthAt: health?.at ?? null,
    sslAt: ssl?.at ?? null,
    loading,
    initialLoading: loading && !firstLoadDone,
    error,
    reload,
  };
}
