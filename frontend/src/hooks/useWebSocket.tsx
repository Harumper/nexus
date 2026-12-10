import { useEffect, useRef, useCallback, useState } from "react";
import type { WSDashboardMessage } from "../types";

interface UseWebSocketOptions {
  onMessage?: (msg: WSDashboardMessage) => void;
  enabled?: boolean;
}

export function useWebSocket({ onMessage, enabled = true }: UseWebSocketOptions) {
  const wsRef = useRef<WebSocket | null>(null);
  const [connected, setConnected] = useState(false);

  // Store onMessage in a ref to prevent the hook from reconnecting
  // every time the parent re-renders (onMessage = new reference on
  // each render → useEffect retrigger → close + reopen WS = flapping).
  const onMessageRef = useRef(onMessage);
  onMessageRef.current = onMessage;

  // One connection LIFETIME per effect run (mount, enabled → true). Everything a
  // socket does is ignored once its lifetime ended or once it is no longer the
  // current socket: a socket closing late (unmount, StrictMode remount, enabled
  // flipping) must neither reconnect nor deliver messages to a screen that
  // left — that orphan socket was never closed and reported outcomes twice.
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let current: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const open = () => {
      if (!alive) return;
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = `${protocol}//${window.location.host}/ws/dashboard`;
      // Local auth (post-migration): httpOnly cookie sent automatically
      // by the browser on the WebSocket upgrade — no token on the JS side.
      // Keycloak auth: token on the JS side (kc.token), passed via Sec-WebSocket-Protocol
      // to avoid it appearing in logs/URL.
      const token = sessionStorage.getItem("nexus_token");
      let ws: WebSocket;
      try {
        ws = token ? new WebSocket(wsUrl, ["nexus-auth", token]) : new WebSocket(wsUrl);
      } catch {
        timer = setTimeout(open, 3000);
        return;
      }
      current = ws;
      wsRef.current = ws;
      const mine = () => alive && current === ws;

      ws.onopen = () => {
        if (mine()) setConnected(true);
      };
      ws.onmessage = (event) => {
        if (!mine()) return;
        try {
          const msg: WSDashboardMessage = JSON.parse(event.data);
          onMessageRef.current?.(msg);
        } catch {
          // ignore malformed messages
        }
      };
      ws.onclose = () => {
        if (!mine()) return;
        setConnected(false);
        timer = setTimeout(open, 3000);
      };
      ws.onerror = () => {
        ws.close();
      };
    };

    open();
    return () => {
      // Intentional disconnect: this lifetime ends, its socket is closed and
      // nothing it does afterwards counts.
      alive = false;
      clearTimeout(timer);
      current?.close();
      if (wsRef.current === current) wsRef.current = null;
      current = null;
      setConnected(false);
    };
  }, [enabled]);

  const send = useCallback((msg: WSDashboardMessage) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
    }
  }, []);

  return { connected, send };
}
