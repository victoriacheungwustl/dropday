# Interview cheat sheet

## 60-second pitch

> DropDay is a small ticket on-sale system for the moment thousands of people want the same few hundred seats at once. It runs on Cloudflare: a stateless Worker in front of two Durable Objects per event. A **QueueDO** is the virtual waiting room. Anyone who joins before on-sale gets a random spot, so clicking fastest doesn't help, and it lets in at most N shoppers at a time with HMAC-signed admission tokens. An **InventoryDO** is the single source of truth for every seat. Because a Durable Object handles one request at a time, and I made sure nothing in the check-then-write path awaits, it can't double-sell without any locks. Seats are *held* with a TTL so you don't lose them mid-payment. An alarm releases expired holds, and every connected seat map sees changes live over hibernatable WebSockets using snapshot + versioned diffs. Checkout is idempotent, the sale becomes final in the DO's own storage, and D1 gets a copy for reporting asynchronously, with retries. I load-tested it with 2,000 simultaneous users fighting over 468 seats: zero double-sells, every sold seat in exactly one order, and every double-submitted checkout produced one order.

## The 5 most interesting tradeoffs

1. **Single writer vs. throughput.** One InventoryDO per event makes correctness structural (no locks, no deadlocks, one rule: no `await` between check and write). The cost is a hard throughput ceiling. The load test shows throughput stays flat from 1k to 2k users and the rush just takes longer. The answer is the waiting room in front (caps concurrency) and, if needed, **sharding by section**. Cross-section orders would then need two-phase holds or a one-section-per-order rule.

2. **Holds with TTL: an alarm *and* lazy expiry.** The alarm makes expiry *visible* (seats turn green for everyone on time). Treating expired holds as open on every read/write makes it *correct* even if the alarm is late. Neither is enough alone. Abuse (bots re-holding) is limited by the 4-seat cap, but a real system needs bot detection and per-account limits.

3. **Polling for the queue, WebSockets for the seat map.** Same app, opposite choices, for the same reason: match the transport to the data. The queue has many users and slow-changing data, so a cheap GET every 3s. The seat map has few admitted users and fast-changing data where staleness breaks trust, so push, with versions to detect gaps and hibernation so idle sockets are free.

4. **Strong consistency where it matters, eventual where it doesn't.** The sale is final the moment the DO writes it to its own SQLite. D1 (history/reporting) is updated afterwards by the alarm with idempotent inserts and backoff. A D1 outage never blocks a sale. The cost is that D1 can lag briefly, so the confirmation page and audit read from the DO.

5. **Trust over speed in the UI.** No optimistic UI for holds: "holding…" until the server says yes, because a false "you got it" is worse than 100ms. Countdowns run on **server time** (offset from `serverNow`), so a wrong laptop clock can't make the timer lie. Idempotency keys mean a double-click can't double-charge.

*(Runner-up: signed admission tokens. The InventoryDO verifies them locally instead of calling the QueueDO on every hold, which keeps the queue off the hot path. The cost is that tokens can't be revoked, so they're short-lived.)*

## A problem I hit and how I fixed it

**Design bug: admission expiry vs. hold expiry.** Holds last 5 minutes and admission windows last 10. While building checkout I noticed that someone who holds seats at minute 9 would see "these seats are yours for 4:59" and then get rejected at checkout one minute later, because their admission token had expired. The UI would be lying. **Fix:** split what each control means. The admission token controls *acquiring* seats (holds need an unexpired token). Checkout verifies the token's signature, user, and event but ignores its expiry, because the engine's "you still hold these and they haven't expired" check is the real entitlement. The cost: a session can overrun its admission window by up to one hold-length, so for a few minutes `maxActive` can be slightly exceeded. (DECISIONS #10.)

**Runtime bug:** the first `wrangler dev` start crashed with *"Incorrect type for map entry 'DEFAULT_EVENT_ID': not of type function or ExportedHandler"*. The Workers runtime treats **every named export of the entry module** as a handler or Durable Object class, and I had exported a string constant from `index.ts`. Fix: don't export non-handlers from the entry file.

**Wrong guess, corrected by measuring:** I assumed HMAC key import on every hold was the hot spot and cached the `CryptoKey`. The load test showed no change (970 → 933 req/s, noise). A baseline script then showed that local wrangler serves ~1,430 req/s with no DO and ~885 req/s for a *trivial* DO call, which is about what holds achieve. So the per-request DO round trip dominates, not my code. Lesson: measure before optimizing. And the latency is mostly queueing: 256 in flight ÷ ~915 req/s ≈ 280 ms, which matches the measured p50 (Little's law).

## What I'd do next with more time

- **Shard inventory by section** (one DO per section) for throughput, with two-phase holds for cross-section orders.
- **Real accounts + bot defense:** login, per-account and per-card limits, Turnstile/proof-of-work on join, rate limits per IP/ASN, a cooldown after expired holds, and anomaly detection on hold patterns.
- **Real payments:** a payment intent created at checkout, the seats marked "pending payment" with a short extension, finalized on the provider's webhook (idempotent), released on failure. The idempotency key flows through to the provider.
- **Multi-region:** DOs live in one location each, so far-away users pay latency on every hold. Place the event's DO near the expected audience (location hints), serve snapshots from a cache, and keep the single writer.
- **Queue at scale:** O(1) position (`ticket − admittedThroughTicket`), signed "queue tickets" so status polls can be served by the edge cache without touching the DO, and adaptive batch size based on the measured checkout rate.
- **Observability:** metrics for hold contention, checkout conversion, alarm lag, D1 sync backlog, and socket counts. Alert on alarm lag and on a growing sync backlog.
- **Better "best seats":** score across rows, sightline weights per venue, price-band search.
- **Tests:** run the DOs under `@cloudflare/vitest-pool-workers` in CI, and commit the headless-browser flow test.
