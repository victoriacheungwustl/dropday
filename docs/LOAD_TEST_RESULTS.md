# Load test results

Each **Run** section was written by `scripts/load-test.ts --write` from one real run; none of its numbers were edited by hand.
The **Context** section at the end was added afterwards. It quotes the real output of `scripts/baseline.ts`.

**Environment for all runs:** local `wrangler dev` (one workerd process) and the load generator on the
same machine: darwin 24.6.0, 8 CPU cores (Apple M2), Node v24.14.0.
That means these numbers measure the *logic* under contention on a laptop, not Cloudflare's production network.

## Run: 1,000 users (2026-12-08T09:07:41.670Z)

Command: `npx tsx scripts/load-test.ts --users 1000 --write --fresh`

| Metric | Value |
|---|---|
| Simulated users | 1,000 |
| Client concurrency cap (in-flight requests) | 256 |
| Seats in venue | 468 |
| Hold attempts | 7,250 |
| Successful holds | 468 |
| Rejected holds | 6,782 (SEAT_HELD: 5323, SEAT_SOLD: 1459) |
| Checkout requests (incl. double-submits) | 482 |
| Users who double-submitted checkout | 39 |
| Orders created (server) | 443 |
| Distinct order ids seen by clients | 443 |
| Seats sold | 468 / 468 |
| Rush duration | 8.46 s |
| Rush requests | 7,732 |
| Throughput | 914 req/s |
| Latency p50 / p95 / p99 (hold + checkout) | 274 ms / 368 ms / 420 ms |
| Hold latency p50 / p95 | 271 ms / 351 ms |
| Checkout latency p50 / p95 | 354 ms / 400 ms |
| Queue status latency p50 / p95 (setup phase) | 269 ms / 381 ms |
| Transport errors | 0 |

| Invariant | Result |
|---|---|
| Zero seats sold twice | ✅ PASS |
| Every sold seat has exactly one order (and every ordered seat is sold) | ✅ PASS (468 sold seats checked) |
| No seat successfully held by two users | ✅ PASS |
| Double-submitted checkouts created one order each (idempotency) | ✅ PASS (39 double-submits, 0 produced two orders) |
| Orders seen by clients == orders recorded by server | ✅ PASS (443 vs 443) |
| No checkout failed for a user with valid holds | ✅ PASS |

**All invariants held.**

## Run: 2,000 users (2026-12-08T09:08:06.498Z)

Command: `npx tsx scripts/load-test.ts --users 2000 --write`

| Metric | Value |
|---|---|
| Simulated users | 2,000 |
| Client concurrency cap (in-flight requests) | 256 |
| Seats in venue | 468 |
| Hold attempts | 15,200 |
| Successful holds | 468 |
| Rejected holds | 14,732 (SEAT_HELD: 11507, SEAT_SOLD: 3225) |
| Checkout requests (incl. double-submits) | 510 |
| Users who double-submitted checkout | 45 |
| Orders created (server) | 465 |
| Distinct order ids seen by clients | 465 |
| Seats sold | 468 / 468 |
| Rush duration | 17.17 s |
| Rush requests | 15,710 |
| Throughput | 915 req/s |
| Latency p50 / p95 / p99 (hold + checkout) | 277 ms / 367 ms / 413 ms |
| Hold latency p50 / p95 | 276 ms / 358 ms |
| Checkout latency p50 / p95 | 348 ms / 422 ms |
| Queue status latency p50 / p95 (setup phase) | 259 ms / 366 ms |
| Transport errors | 0 |

| Invariant | Result |
|---|---|
| Zero seats sold twice | ✅ PASS |
| Every sold seat has exactly one order (and every ordered seat is sold) | ✅ PASS (468 sold seats checked) |
| No seat successfully held by two users | ✅ PASS |
| Double-submitted checkouts created one order each (idempotency) | ✅ PASS (45 double-submits, 0 produced two orders) |
| Orders seen by clients == orders recorded by server | ✅ PASS (465 vs 465) |
| No checkout failed for a user with valid holds | ✅ PASS |

**All invariants held.**

## Context: what limits these numbers?

Measured right after the runs above with `scripts/baseline.ts` (same machine, same `wrangler dev`, 4000 requests, 256 in flight):

```
/api/nothing-here: 4000 requests, 256 in flight -> 1433 req/s                  (Worker only, no Durable Object)
/api/events/load-test/queue/status: 4000 requests, 256 in flight -> 885 req/s  (one trivial DO round trip)
```

How to read it:

- Hold/checkout throughput during the rush (~915 req/s) is about the same as a **trivial** DO round trip
  (~885 req/s) on this machine. So the seat logic itself (check, write, persist) isn't the local
  bottleneck. The ceiling comes from local workerd's per-request DO overhead.
- Latency is mostly **queueing**. With 256 requests in flight and ~915 req/s served, Little's law predicts
  256 / 915 ≈ 280 ms average wait, which matches the measured p50 (~277 ms). Fewer in-flight requests means lower latency.
- Throughput stays flat from 1,000 to 2,000 users. More users just means the rush lasts longer (more
  rejected attempts once seats run out), because every request goes through **one** InventoryDO.
  This is the deliberate single-writer tradeoff (see DECISIONS.md #1). In production the waiting room
  caps how many users reach the DO at once, and the scaling path is sharding by section.
- I also tried caching the imported HMAC key, guessing that signature checks were expensive. There was
  no measurable change (970 → 933 req/s across two earlier 1,000-user runs that were superseded by the runs above; within noise), which supports the conclusion that the DO round
  trip dominates.
- These numbers are from a laptop. They are **not** a prediction of Cloudflare production throughput.
