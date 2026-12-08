import { useCallback, useEffect, useState } from "react";
import type { EventInfo, OrderSummary, QueueStatus } from "../../../worker/src/shared/types";
import { api, ApiRequestError, serverNow } from "../lib/api";
import { clock, roughDuration } from "../lib/format";
import { useNow } from "../lib/useNow";
import { Shopping } from "./Shopping";
import { Confirmation } from "./Confirmation";
import { Header } from "../components/Header";

/**
 * The whole buyer journey for one event, as a small state machine:
 *   event page -> waiting room -> seat map (+ checkout) -> confirmation
 * The server's queue status decides which stage we're in, so a refresh
 * always resumes in the right place.
 */

type Stage =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "event"; notice?: string }
  | { kind: "waiting"; status: QueueStatus }
  | { kind: "shopping"; token: string; admissionExpiresAt: number }
  | { kind: "confirmed"; order: OrderSummary };

const POLL_MS = 3000;

export function EventFlow({ eventId }: { eventId: string }) {
  const [event, setEvent] = useState<EventInfo | null>(null);
  const [stage, setStage] = useState<Stage>({ kind: "loading" });
  const [joining, setJoining] = useState(false);

  const applyStatus = useCallback((status: QueueStatus, notice?: string) => {
    switch (status.state) {
      case "admitted":
        setStage({ kind: "shopping", token: status.token, admissionExpiresAt: status.admissionExpiresAt });
        break;
      case "before_sale":
      case "waiting":
        setStage({ kind: "waiting", status });
        break;
      case "expired":
        setStage({ kind: "event", notice: notice ?? "Your shopping window ended. You can rejoin the line." });
        break;
      case "done":
      case "not_in_line":
        setStage({ kind: "event", notice });
        break;
    }
  }, []);

  // Initial load: event details + where this user is in the flow.
  useEffect(() => {
    (async () => {
      try {
        const { event } = await api<{ event: EventInfo }>("GET", `/events/${encodeURIComponent(eventId)}`);
        setEvent(event);
        applyStatus(await api<QueueStatus>("GET", `/events/${encodeURIComponent(eventId)}/queue/status`));
      } catch (err) {
        setStage({ kind: "error", message: err instanceof ApiRequestError ? err.message : "Couldn't load this event." });
      }
    })();
  }, [eventId, applyStatus]);

  // Waiting room polls instead of using a WebSocket: positions change slowly and
  // there may be tens of thousands of waiters, so a cheap GET every 3s is the better fit.
  const waiting = stage.kind === "waiting";
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(async () => {
      try {
        applyStatus(await api<QueueStatus>("GET", `/events/${encodeURIComponent(eventId)}/queue/status`));
      } catch {
        // Transient failure: keep the last known position and try again next tick.
      }
    }, POLL_MS);
    return () => clearInterval(id);
  }, [waiting, eventId, applyStatus]);

  async function join() {
    setJoining(true);
    try {
      applyStatus(await api<QueueStatus>("POST", `/events/${encodeURIComponent(eventId)}/queue/join`));
    } catch (err) {
      setStage({ kind: "event", notice: err instanceof ApiRequestError ? err.message : "Couldn't join the line." });
    } finally {
      setJoining(false);
    }
  }

  async function leave() {
    await api("POST", `/events/${encodeURIComponent(eventId)}/queue/leave`).catch(() => {});
    setStage({ kind: "event", notice: "You left the line." });
  }

  if (stage.kind === "loading") return <Shell><p className="center muted">Loading…</p></Shell>;
  if (stage.kind === "error" || !event) {
    return (
      <Shell>
        <div className="card center">
          <h1>Hmm.</h1>
          <p>{stage.kind === "error" ? stage.message : "Event not found."}</p>
        </div>
      </Shell>
    );
  }

  if (stage.kind === "shopping") {
    return (
      <Shopping
        event={event}
        token={stage.token}
        admissionExpiresAt={stage.admissionExpiresAt}
        onConfirmed={(order) => {
          localStorage.setItem(`dropday.lastOrder.${event.id}`, JSON.stringify(order));
          setStage({ kind: "confirmed", order });
        }}
        onAdmissionLost={() =>
          setStage({ kind: "event", notice: "Your shopping window ended and you weren't holding any seats. You can rejoin the line." })
        }
      />
    );
  }

  if (stage.kind === "confirmed") {
    return (
      <Shell>
        <Confirmation event={event} order={stage.order} />
      </Shell>
    );
  }

  return (
    <Shell>
      <EventHero event={event} />
      {stage.kind === "waiting" ? (
        <WaitingRoom status={stage.status} onLeave={leave} />
      ) : (
        <JoinCard event={event} notice={stage.notice} joining={joining} onJoin={join} />
      )}
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="page">
      <Header />
      <main className="container">{children}</main>
    </div>
  );
}

function EventHero({ event }: { event: EventInfo }) {
  const date = new Date(event.startsAt).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return (
    <section className="hero">
      <p className="eyebrow">On sale soon · {event.venue}</p>
      <h1>{event.name}</h1>
      <p className="hero-meta">{date}</p>
    </section>
  );
}

function JoinCard({ event, notice, joining, onJoin }: { event: EventInfo; notice?: string; joining: boolean; onJoin: () => void }) {
  const now = useNow(250);
  const msToSale = event.onSaleAt - now;
  const lastOrder = readLastOrder(event.id);
  return (
    <section className="card join-card">
      {notice && <p className="notice" role="status">{notice}</p>}
      {msToSale > 0 ? (
        <>
          <p className="label">Tickets go on sale in</p>
          <p className="countdown" aria-live="off">{clock(msToSale)}</p>
          <p className="fineprint">
            Join the line now. When sales open, everyone already in line gets a <strong>random</strong> spot, so there's no
            need to refresh at exactly the right second.
          </p>
        </>
      ) : (
        <>
          <p className="label">Tickets are on sale now</p>
          <p className="fineprint">New arrivals join the back of the line in the order they arrive.</p>
        </>
      )}
      <button className="btn btn-primary btn-lg" onClick={onJoin} disabled={joining}>
        {joining ? "Joining…" : "Join the line"}
      </button>
      {lastOrder && (
        <p className="fineprint">
          Your last order: <code>{lastOrder.orderId.slice(0, 8).toUpperCase()}</code> · {lastOrder.seatIds.length} seat(s)
        </p>
      )}
    </section>
  );
}

function WaitingRoom({ status, onLeave }: { status: QueueStatus; onLeave: () => void }) {
  const now = useNow(250);
  return (
    <section className="card waiting-card" aria-live="polite">
      {status.state === "before_sale" ? (
        <>
          <p className="label">You're in the waiting room</p>
          <p className="countdown">{clock(status.onSaleAt - now)}</p>
          <p>
            When the countdown hits zero, everyone here gets a random place in line. Keep this tab open; we'll move you
            along automatically.
          </p>
        </>
      ) : status.state === "waiting" ? (
        <>
          <p className="label">You're in line</p>
          <p className="position">
            #{status.position.toLocaleString()}
          </p>
          <p>
            Estimated wait: <strong>{roughDuration(status.estimatedWaitSec)}</strong>. We let people in a batch at a time so the
            seat map stays fast for everyone. This page updates every few seconds.
          </p>
        </>
      ) : null}
      <div className="pulse-bar" aria-hidden="true"><span /></div>
      <button className="btn btn-ghost" onClick={onLeave}>Leave the line</button>
      <p className="fineprint">Updated {Math.max(0, Math.round((now - status.serverNow) / 1000))}s ago · {new Date(serverNow()).toLocaleTimeString()}</p>
    </section>
  );
}

function readLastOrder(eventId: string): OrderSummary | null {
  try {
    const raw = localStorage.getItem(`dropday.lastOrder.${eventId}`);
    return raw ? (JSON.parse(raw) as OrderSummary) : null;
  } catch {
    return null;
  }
}
