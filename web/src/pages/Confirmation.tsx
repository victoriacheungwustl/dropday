import type { EventInfo, OrderSummary } from "../../../worker/src/shared/types";
import { money, seatLabel } from "../lib/format";
import { DEFAULT_SECTIONS } from "../../../worker/src/engine/venue";

export function Confirmation({ event, order }: { event: EventInfo; order: OrderSummary }) {
  const names = Object.fromEntries(DEFAULT_SECTIONS.map((s) => [s.id, s.name]));
  return (
    <section className="card confirmation">
      <div className="confetti" aria-hidden="true">✦ ✧ ✦</div>
      <h1>You're going!</h1>
      <p>
        Your seats for <strong>{event.name}</strong> are confirmed. They're yours, and no one else can buy them.
      </p>
      <p className="order-id">
        Order <code>{order.orderId.slice(0, 8).toUpperCase()}</code>
        <small>Full ID: {order.orderId}</small>
      </p>
      <ul className="summary">
        {order.seatIds.map((id) => (
          <li key={id}>
            <span>{seatLabel(id, names[id.split("-")[0]])}</span>
          </li>
        ))}
      </ul>
      <p className="summary-total">
        <span>Paid</span>
        <strong>{money(order.totalCents)}</strong>
      </p>
      <p className="fineprint">Demo only: no payment was taken.</p>
    </section>
  );
}
