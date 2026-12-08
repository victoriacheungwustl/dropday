import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EventInfo, OrderSummary, SeatChange, SeatView } from "../../../worker/src/shared/types";
import { api, ApiRequestError } from "../lib/api";
import { clock, money } from "../lib/format";
import { useNow } from "../lib/useNow";
import { useSeatMap } from "../lib/useSeatMap";
import { SeatMap, displayStatus } from "../components/SeatMap";
import { Header } from "../components/Header";

interface Props {
  event: EventInfo;
  token: string;
  admissionExpiresAt: number;
  onConfirmed: (order: OrderSummary) => void;
  onAdmissionLost: () => void;
}

interface Notice {
  id: number;
  tone: "info" | "warn" | "error";
  text: string;
}

/**
 * The hold timer turns urgent under 60s. In demo mode (60s holds) that would mean
 * "urgent" from the first second, so the threshold is capped at a third of the hold.
 */
function urgentThreshold(holdMs: number): number {
  return Math.min(60_000, holdMs > 0 ? holdMs / 3 : 60_000);
}

export function Shopping({ event, token, admissionExpiresAt, onConfirmed, onAdmissionLost }: Props) {
  const now = useNow(250);
  const map = useSeatMap(event.id, token);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [view, setView] = useState<"map" | "checkout">("map");
  const [notices, setNotices] = useState<Notice[]>([]);
  const releasing = useRef(new Set<string>());
  const noticeId = useRef(0);

  const notify = useCallback((text: string, tone: Notice["tone"] = "info") => {
    const id = ++noticeId.current;
    setNotices((list) => [...list.slice(-2), { id, tone, text }]);
    setTimeout(() => setNotices((list) => list.filter((n) => n.id !== id)), 8000);
  }, []);

  const sectionName = useCallback(
    (id: string) => map.sections.find((s) => s.id === id)?.name ?? id,
    [map.sections],
  );

  // My active holds, using server time. A hold past its expiry disappears here at
  // the same moment the server starts treating it as open.
  const myHolds = useMemo(
    () =>
      Object.values(map.seats)
        .filter((s) => displayStatus(s, pending, now) === "mine")
        .sort((a, b) => a.id.localeCompare(b.id)),
    [map.seats, pending, now],
  );
  const earliestExpiry = myHolds.length ? Math.min(...myHolds.map((s) => s.expiresAt!)) : null;
  const total = myHolds.reduce((sum, s) => sum + s.priceCents, 0);

  // Tell the user clearly when a hold runs out (but not when they released it themselves).
  const previousHolds = useRef<Map<string, SeatView>>(new Map());
  useEffect(() => {
    const current = new Map(myHolds.map((s) => [s.id, s]));
    const lost: SeatView[] = [];
    for (const [id, seat] of previousHolds.current) {
      if (!current.has(id) && !releasing.current.has(id) && map.seats[id]?.status !== "sold") lost.push(seat);
    }
    for (const id of releasing.current) if (!current.has(id)) releasing.current.delete(id);
    previousHolds.current = current;
    if (lost.length > 0) {
      const names = lost.map((s) => `${sectionName(s.sectionId)} ${s.row}${s.number}`).join(", ");
      notify(`Your hold expired — ${lost.length === 1 ? "the seat" : "the seats"} (${names}) went back on sale.`, "warn");
    }
  }, [myHolds, map.seats, notify, sectionName]);

  // Admission window over and nothing held: send them back to the event page.
  useEffect(() => {
    if (now >= admissionExpiresAt && myHolds.length === 0 && map.connection === "live") onAdmissionLost();
  }, [now, admissionExpiresAt, myHolds.length, map.connection, onAdmissionLost]);

  const confirmSeats = useCallback(
    (seatIds: string[], expiresAt: number) => {
      const changes: SeatChange[] = seatIds.map((id) => ({ id, status: "held", mine: true, expiresAt }));
      map.applyConfirmed(changes);
    },
    [map],
  );

  function handleError(err: unknown) {
    if (err instanceof ApiRequestError) notify(err.message, err.code === "NETWORK" ? "error" : "warn");
    else notify("Something went wrong. Please try again.", "error");
  }

  async function onSeatClick(seat: SeatView) {
    const status = displayStatus(seat, pending, now);
    if (status === "pending") return;
    if (status === "sold" || status === "held") {
      notify(status === "sold" ? "That seat is sold." : "Someone else is holding that seat right now.");
      return;
    }

    // No optimistic UI: show "holding…" until the server confirms. A false "you got it!" is worse than a short wait.
    setPending((p) => new Set(p).add(seat.id));
    try {
      if (status === "mine") {
        releasing.current.add(seat.id);
        await api("DELETE", `/events/${event.id}/holds/${encodeURIComponent(seat.id)}`, { token });
        map.applyConfirmed([{ id: seat.id, status: "open", mine: false, expiresAt: null }]);
      } else {
        const res = await api<{ seatIds: string[]; expiresAt: number }>("POST", `/events/${event.id}/holds`, {
          token,
          body: { seatId: seat.id },
        });
        confirmSeats(res.seatIds, res.expiresAt);
      }
    } catch (err) {
      releasing.current.delete(seat.id);
      handleError(err);
    } finally {
      setPending((p) => {
        const next = new Set(p);
        next.delete(seat.id);
        return next;
      });
    }
  }

  const urgentMs = urgentThreshold(map.holdMs);
  const timerUrgent = earliestExpiry !== null && earliestExpiry - now < urgentMs;

  if (view === "checkout") {
    return (
      <div className="page page-light">
        <Header />
        <main className="container narrow">
          <Checkout
            event={event}
            token={token}
            holds={myHolds}
            total={total}
            earliestExpiry={earliestExpiry}
            now={now}
            urgentMs={urgentMs}
            sectionName={sectionName}
            onBack={() => setView("map")}
            onConfirmed={onConfirmed}
          />
        </main>
        <Notices notices={notices} />
      </div>
    );
  }

  return (
    <div className="page page-dark">
      <Header dark />
      <main className="shop">
        <div className="shop-head">
          <div>
            <h1 className="shop-title">{event.name}</h1>
            <p className="muted-on-dark">
              {event.venue} · Shopping window {now < admissionExpiresAt ? clock(admissionExpiresAt - now) : "ended"}
            </p>
          </div>
          <ConnectionBadge state={map.connection} />
        </div>

        <div className="shop-grid">
          <section className="map-panel" aria-label="Seat map">
            {map.connection === "connecting" && map.version < 0 ? (
              <p className="center muted-on-dark">Loading the seat map…</p>
            ) : (
              <SeatMap sections={map.sections} seats={map.seats} pending={pending} now={now} onSeatClick={onSeatClick} />
            )}
          </section>

          <aside className="cart-panel">
            <BestSeats event={event} token={token} sections={map.sections} disabled={myHolds.length >= 4} onHeld={confirmSeats} onError={handleError} notify={notify} />

            <div className="cart">
              <h2>Your seats</h2>
              {myHolds.length === 0 ? (
                <p className="muted-on-dark">Tap an available seat to hold it. You can hold up to 4.</p>
              ) : (
                <>
                  <p className={`hold-timer ${timerUrgent ? "urgent" : ""}`} role="timer" aria-live={timerUrgent ? "assertive" : "off"}>
                    {timerUrgent ? "Hurry! Your hold ends in " : "These seats are yours for "}
                    <strong>{clock(earliestExpiry! - now)}</strong>
                  </p>
                  <ul className="cart-list">
                    {myHolds.map((seat) => (
                      <li key={seat.id}>
                        <span>
                          {sectionName(seat.sectionId)} · Row {seat.row} · Seat {seat.number}
                          <small> {clock(seat.expiresAt! - now)} left</small>
                        </span>
                        <span className="cart-price">{money(seat.priceCents)}</span>
                        <button className="btn-link" onClick={() => onSeatClick(seat)} aria-label={`Release ${seat.id}`}>
                          Remove
                        </button>
                      </li>
                    ))}
                  </ul>
                  <p className="cart-total">
                    <span>Total</span>
                    <strong>{money(total)}</strong>
                  </p>
                  <button className="btn btn-primary btn-lg btn-block" onClick={() => setView("checkout")}>
                    Checkout
                  </button>
                </>
              )}
            </div>
          </aside>
        </div>
      </main>
      <Notices notices={notices} dark />
    </div>
  );
}

function BestSeats({
  event,
  token,
  sections,
  disabled,
  onHeld,
  onError,
  notify,
}: {
  event: EventInfo;
  token: string;
  sections: { id: string; name: string; priceCents: number }[];
  disabled: boolean;
  onHeld: (seatIds: string[], expiresAt: number) => void;
  onError: (err: unknown) => void;
  notify: (text: string, tone?: Notice["tone"]) => void;
}) {
  const [quantity, setQuantity] = useState(2);
  const [sectionId, setSectionId] = useState("");
  const [busy, setBusy] = useState(false);
  const chosen = sectionId || sections[0]?.id || "";

  async function find() {
    setBusy(true);
    try {
      const res = await api<{ seatIds: string[]; expiresAt: number }>("POST", `/events/${event.id}/holds/best`, {
        token,
        body: { sectionId: chosen, quantity },
      });
      onHeld(res.seatIds, res.expiresAt);
      notify(`Got ${res.seatIds.length} seats together. They're held for you.`);
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === "NO_BLOCK") {
        const alt = (err.suggestions ?? []).map((id) => sections.find((s) => s.id === id)?.name ?? id);
        notify(alt.length ? `${err.message} Try ${alt.join(" or ")}.` : `${err.message} No section has ${quantity} together right now.`, "warn");
      } else onError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="best-seats"
      onSubmit={(e) => {
        e.preventDefault();
        find();
      }}
    >
      <h2>Best seats for…</h2>
      <div className="best-row">
        <label>
          <span className="sr-only">Number of seats</span>
          <select value={quantity} onChange={(e) => setQuantity(Number(e.target.value))}>
            {[1, 2, 3, 4].map((n) => (
              <option key={n} value={n}>
                {n} {n === 1 ? "seat" : "seats"}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span className="sr-only">Section</span>
          <select value={chosen} onChange={(e) => setSectionId(e.target.value)}>
            {sections.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} · {money(s.priceCents)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <button className="btn btn-secondary btn-block" disabled={busy || disabled || !chosen}>
        {busy ? "Finding…" : "Find best seats"}
      </button>
      <p className="fineprint-dark">Seats together in one row, as close to the stage and center as possible. All or nothing.</p>
    </form>
  );
}

function Checkout({
  event,
  token,
  holds,
  total,
  earliestExpiry,
  now,
  urgentMs,
  sectionName,
  onBack,
  onConfirmed,
}: {
  event: EventInfo;
  token: string;
  holds: SeatView[];
  total: number;
  earliestExpiry: number | null;
  now: number;
  urgentMs: number;
  sectionName: (id: string) => string;
  onBack: () => void;
  onConfirmed: (order: OrderSummary) => void;
}) {
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One idempotency key per checkout attempt. Retries of the same attempt (double
  // clicks, network retries) reuse it, so the server can't create a second order.
  const idempotencyKey = useRef(crypto.randomUUID());

  async function pay() {
    setPaying(true);
    setError(null);
    const seatIds = holds.map((s) => s.id);
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await api<{ order: OrderSummary }>("POST", `/events/${event.id}/checkout`, {
          token,
          body: { seatIds, idempotencyKey: idempotencyKey.current },
        });
        onConfirmed(res.order);
        return;
      } catch (err) {
        const retryable = err instanceof ApiRequestError && (err.code === "NETWORK" || err.status >= 500);
        if (retryable && attempt < 3) {
          await new Promise((r) => setTimeout(r, 400 * attempt));
          continue;
        }
        // A definitive "no" ends this attempt; the next attempt gets a fresh key.
        idempotencyKey.current = crypto.randomUUID();
        setError(err instanceof ApiRequestError ? err.message : "Payment failed. Nothing was charged.");
        setPaying(false);
        return;
      }
    }
  }

  const urgent = earliestExpiry !== null && earliestExpiry - now < urgentMs;

  if (holds.length === 0 && !paying) {
    return (
      <section className="card">
        <h1>Your hold expired</h1>
        <p>The seats went back on sale and nothing was charged. Head back to the map to pick again.</p>
        <button className="btn btn-primary" onClick={onBack}>Back to seat map</button>
      </section>
    );
  }

  return (
    <section className="card checkout">
      <button className="btn-link back" onClick={onBack} disabled={paying}>← Back to seat map</button>
      <h1>Checkout</h1>
      {earliestExpiry !== null && (
        <p className={`hold-timer light ${urgent ? "urgent" : ""}`} role="timer">
          {urgent ? "Hurry! Your hold ends in " : "These seats are yours for "}
          <strong>{clock(earliestExpiry - now)}</strong>
        </p>
      )}
      <ul className="summary">
        {holds.map((s) => (
          <li key={s.id}>
            <span>
              {sectionName(s.sectionId)} · Row {s.row} · Seat {s.number}
            </span>
            <span>{money(s.priceCents)}</span>
          </li>
        ))}
      </ul>
      <p className="summary-total">
        <span>Total</span>
        <strong>{money(total)}</strong>
      </p>
      {error && <p className="error" role="alert">{error}</p>}
      <button className="btn btn-primary btn-lg btn-block" onClick={pay} disabled={paying}>
        {paying ? "Processing…" : `Pay ${money(total)}`}
      </button>
      <p className="fineprint">Demo only: no real payment is taken.</p>
    </section>
  );
}

function ConnectionBadge({ state }: { state: string }) {
  const text = state === "live" ? "Live" : state === "connecting" ? "Connecting…" : "Reconnecting…";
  return (
    <span className={`badge badge-${state}`} role="status">
      <span className="dot" aria-hidden="true" /> {text}
    </span>
  );
}

function Notices({ notices, dark }: { notices: Notice[]; dark?: boolean }) {
  return (
    <div className={`notices ${dark ? "dark" : ""}`} aria-live="polite">
      {notices.map((n) => (
        <p key={n.id} className={`toast toast-${n.tone}`}>
          {n.text}
        </p>
      ))}
    </div>
  );
}
