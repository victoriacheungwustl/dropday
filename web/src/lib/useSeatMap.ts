import { useCallback, useEffect, useRef, useState } from "react";
import type { SeatChange, SeatView, SectionInfo, ServerMessage } from "../../../worker/src/shared/types";
import { getUserId, noteServerTime } from "./api";

export type ConnectionState = "connecting" | "live" | "reconnecting";

export interface SeatMapState {
  connection: ConnectionState;
  sections: SectionInfo[];
  seats: Record<string, SeatView>;
  holdMs: number;
  version: number;
}

/**
 * Live seat map over a WebSocket.
 *  - On connect the server sends a full snapshot + version.
 *  - After that it sends diffs, each carrying the next version number.
 *  - If a diff skips a version, we missed something: ask for a fresh snapshot.
 *  - On disconnect, reconnect with exponential backoff + jitter. The server sends a
 *    fresh snapshot on every connect, so the map is never stale after a blip.
 */
export function useSeatMap(eventId: string, token: string | null, onChanges?: (changes: SeatChange[]) => void) {
  const [state, setState] = useState<SeatMapState>({
    connection: "connecting",
    sections: [],
    seats: {},
    holdMs: 0,
    version: -1,
  });
  const versionRef = useRef(-1);
  const onChangesRef = useRef(onChanges);
  onChangesRef.current = onChanges;

  useEffect(() => {
    if (!token) return;
    let socket: WebSocket | null = null;
    let attempt = 0;
    let stopped = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let pingTimer: ReturnType<typeof setInterval> | undefined;

    const connect = () => {
      const protocol = location.protocol === "https:" ? "wss" : "ws";
      const params = new URLSearchParams({ userId: getUserId(), token });
      socket = new WebSocket(`${protocol}://${location.host}/api/events/${encodeURIComponent(eventId)}/ws?${params}`);

      socket.onopen = () => {
        attempt = 0;
        // "ping" is answered by the runtime without waking the Durable Object (hibernation).
        pingTimer = setInterval(() => socket?.readyState === WebSocket.OPEN && socket.send("ping"), 20_000);
      };

      socket.onmessage = (event) => {
        if (event.data === "pong") return;
        const message = JSON.parse(event.data) as ServerMessage;
        noteServerTime(message.serverNow);

        if (message.type === "snapshot") {
          versionRef.current = message.version;
          const seats: Record<string, SeatView> = {};
          for (const seat of message.seats) seats[seat.id] = seat;
          setState({ connection: "live", sections: message.sections, seats, holdMs: message.holdMs, version: message.version });
          return;
        }

        if (message.version !== versionRef.current + 1) {
          // Version gap: a diff was missed (or arrived out of order). Don't guess — resync.
          socket?.send(JSON.stringify({ type: "snapshot" }));
          return;
        }
        versionRef.current = message.version;
        setState((prev) => {
          const seats = { ...prev.seats };
          for (const change of message.changes) {
            const existing = seats[change.id];
            if (existing) seats[change.id] = { ...existing, ...change };
          }
          return { ...prev, seats, version: message.version };
        });
        onChangesRef.current?.(message.changes);
      };

      socket.onclose = () => {
        clearInterval(pingTimer);
        if (stopped) return;
        setState((prev) => ({ ...prev, connection: "reconnecting" }));
        const delay = Math.min(10_000, 500 * 2 ** attempt) * (0.5 + Math.random() / 2);
        attempt++;
        reconnectTimer = setTimeout(connect, delay);
      };
    };

    connect();
    return () => {
      stopped = true;
      clearTimeout(reconnectTimer);
      clearInterval(pingTimer);
      socket?.close();
    };
  }, [eventId, token]);

  /**
   * Apply a server-confirmed result right away (e.g. the hold response) without
   * waiting for the broadcast. This isn't optimistic: the server already said yes.
   */
  const applyConfirmed = useCallback((changes: SeatChange[]) => {
    setState((prev) => {
      const seats = { ...prev.seats };
      for (const change of changes) {
        if (seats[change.id]) seats[change.id] = { ...seats[change.id], ...change };
      }
      return { ...prev, seats };
    });
  }, []);

  return { ...state, applyConfirmed };
}
