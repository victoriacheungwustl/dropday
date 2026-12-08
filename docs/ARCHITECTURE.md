# Architecture
<img width="1344" height="880" alt="preview (2)" src="https://github.com/user-attachments/assets/aa220ddf-f580-4775-8018-4567e69e2ce8" />


## System diagram

```
                ┌───────────────────────────────────────────────────────────────┐
                │  Browser: React + TypeScript (Vite build in /dist)            │
                │                                                               │
                │  Event page ─► Waiting room ─► Seat map ─► Checkout ─► Done   │
                │                 (poll 3s)       (WebSocket)                   │
                │  localStorage: anonymous userId   ·   clock offset from server │
                └──────────┬──────────────────────────┬─────────────────────────┘
                           │ HTTPS (JSON)              │ WebSocket
                           │ X-User-Id, Bearer token   │ ?userId&token
                           ▼                           ▼
   ┌──────────────────────────────────────────────────────────────────────────────┐
   │ Cloudflare Worker  (worker/src/index.ts): stateless router                   │
   │  • /api/*      → validate input, pick the DO by eventId (idFromName), forward│
   │  • everything else → static assets (React SPA, index.html fallback)          │
   └───────┬───────────────────────────────┬───────────────────────────┬──────────┘
           │ RPC                           │ RPC + WebSocket upgrade   │ SQL
           ▼                               ▼                           ▼
 ┌───────────────────────┐   ┌────────────────────────────────────┐  ┌───────────────┐
 │ QueueDO  (1 / event)  │   │ InventoryDO  (1 / event)           │  │ D1            │
 │ SQLite: line, meta    │   │ SQLite: seats, orders, meta        │  │ events        │
 │                       │   │ memory: InventoryEngine (Map)      │  │ orders        │
 │ • join / status       │   │                                    │  │ (history,     │
 │ • on-sale lottery     │   │ • verify admission token (HMAC)    │  │  reporting)   │
 │ • admit ≤ maxActive   │   │ • hold / release / best block      │  │               │
 │ • signs admission     │   │ • checkout (idempotent)            │  └───────▲───────┘
 │   tokens (HMAC)       │   │ • broadcast diffs to sockets       │          │
 └───────────────────────┘   │   (Hibernation API)                │          │
           ▲                 │ • alarm: release expired holds,    │──────────┘
           │ finish(userId)  │   flush orders to D1 (with retry)  │  INSERT OR IGNORE
           └─── after a ─────┤                                    │  (async, retried)
              successful     └────────────────────────────────────┘
              checkout
```

**Where the truth lives**

| Data | Source of truth | Why |
|---|---|---|
| Seat status, holds, sold seats | InventoryDO SQLite (cached in memory) | Single writer → no double sells |
| Completed orders | InventoryDO SQLite | The sale is final when this row is written |
| Order history / reporting | D1 (eventually consistent copy) | Queryable, off the critical path |
| Queue positions, admissions | QueueDO SQLite | One ordered line per event |
| Event metadata (name, venue, dates) | D1 | Plain relational data |
| Who you are | `localStorage` userId (demo only) | No auth, by design |

## Request flows

### 1. Join the queue

```
Browser                Worker                 QueueDO
  │ POST /queue/join     │                       │
  │─────────────────────►│ join(userId) ────────►│ runDrawIfDue()  (no-op before on-sale)
  │                      │                       │ insert row: ticket = NULL if before on-sale,
  │                      │                       │             else ticket = nextTicket++
  │◄─────────────────────│◄──────────────────────│ status → {before_sale} or {waiting, position}
```

- Joining twice is a no-op, so a refresh never loses your place.
- Before on-sale the user sees a countdown and the line "everyone here gets a random spot".

### 2. Get admitted

```
Browser (every 3s)     Worker                 QueueDO
  │ GET /queue/status    │                       │
  │─────────────────────►│ status(userId) ──────►│ runDrawIfDue(): first call after on-sale shuffles all
  │                      │                       │   early joiners into tickets 1..N (crypto shuffle)
  │                      │                       │ admitIfDue() (max once/sec):
  │                      │                       │   active rows past their window → expired
  │                      │                       │   slots = maxActive − active
  │                      │                       │   next `slots` waiting rows by ticket → active
  │                      │                       │ if active: sign {eventId, userId, exp} with HMAC
  │◄─────────────────────│◄──────────────────────│ {waiting, position, estimatedWaitSec} or {admitted, token}
```

- Position = number of waiting users with a lower ticket, plus one (indexed count).
- The wait estimate uses the measured admission rate over the last 2 minutes, leaving out the first batch. Before there's data, it assumes each shopper uses half their window. The UI words it as "about N minutes".

### 3. Hold a seat

```
Browser               Worker                InventoryDO
  │ click seat → show "holding…" (no optimistic success)
  │ POST /holds {seatId} │                       │
  │─────────────────────►│ hold(token,user,seat)►│ await verifyAdmission(token)      ← the only await, BEFORE state
  │                      │                       │ ── critical section (all synchronous) ──
  │                      │                       │ releaseExpired(now)               (lazy expiry)
  │                      │                       │ engine.hold(): exists? sold? held by other?
  │                      │                       │               user already holds 4?
  │                      │                       │   → status=held, holder, expiresAt=now+holdMs, version++
  │                      │                       │ UPDATE seats … (sync SQLite)
  │                      │                       │ broadcast diff to every socket (per-viewer "mine")
  │                      │                       │ ── end critical section ──
  │                      │                       │ await setAlarm(earliest expiry)
  │◄─────────────────────│◄──────────────────────│ 200 {seatIds, expiresAt}  or 409 {code, message}
  │ seat turns "yours" + countdown        other browsers: seat turns "held" via WebSocket diff
```

- **Best seats for N** (`POST /holds/best`) takes the same path. The engine finds the frontmost row with N adjacent open seats, picks the block closest to center, and holds all N in that one synchronous step (all or none). The result goes out as one diff with one version.
- **Seat map socket:** `GET /ws?userId&token` is forwarded to the InventoryDO. It verifies the token, calls `ctx.acceptWebSocket` (hibernatable), and sends a snapshot `{version, seats, sections, holdMs, serverNow}`. Every later diff carries `version`. If the client sees a gap, it sends `{"type":"snapshot"}` to resync. On disconnect it reconnects with exponential backoff and jitter and gets a fresh snapshot.

### 4. Checkout

```
Browser               Worker                InventoryDO                       D1
  │ POST /checkout {seatIds, idempotencyKey}     │                              │
  │─────────────────────►│ checkout(...) ───────►│ await verify(token, allowExpired)
  │                      │                       │ ── critical section ──
  │                      │                       │ seen (user,key) before? → return same order (replayed)
  │                      │                       │ every seat: held by this user AND not expired?
  │                      │                       │   no  → 409 HOLD_INVALID, nothing sold
  │                      │                       │   yes → seats=sold, INSERT order   ← SALE IS FINAL
  │                      │                       │ broadcast "sold" diff
  │                      │                       │ ── end ──
  │                      │                       │ setAlarm(now) for D1 sync
  │◄─────────────────────│◄──────────────────────│ 200 {order}
  │                      │ waitUntil(queue.finish(user))  → frees the seat-map slot for the next person
  │                      │                       │ alarm(): INSERT OR IGNORE into D1 ─────────────►│
  │                      │                       │   failure → retry with backoff 1s…60s
```

- The client reuses the idempotency key for retries of the same attempt (network errors, 5xx, double clicks), so at most one order is created.
- An expired *admission* token is accepted here on purpose: the hold is what entitles you to buy (DECISIONS #10).

### 5. Hold expires

```
InventoryDO alarm (fires at the earliest holdExpiresAt)
  │ releaseExpired(now): every held seat with expiresAt ≤ now → open, version++
  │ UPDATE seats … ; broadcast diff {status: open}
  │ flush pending orders to D1 (if any)
  │ setAlarm(next earliest expiry or D1 retry) / deleteAlarm() if nothing pending
  ▼
Holder's browser:   timer hits 0:00 → seat leaves the cart immediately (client mirrors the rule)
                    toast: "Your hold expired — the seat went back on sale."
Everyone else:      seat turns green again via the diff
```

Even if the alarm fires late, correctness doesn't change: every read and every write treats an expired hold as open (`effectiveStatus`), and every request starts by sweeping expired holds.

## Code map

```
worker/src/
  index.ts               Worker router, admin endpoints, event setup
  inventory-do.ts        InventoryDO: persistence, sockets, alarm, auth
  queue-do.ts            QueueDO: line, lottery, admission, token signing
  engine/
    inventory-engine.ts  All seat rules, pure + synchronous (unit tested)
    token.ts             HMAC admission tokens (unit tested)
    queue-logic.ts       shuffle + wait estimate (unit tested)
    venue.ts             Fake venue generator (3 sections, 468 seats)
  shared/types.ts        Wire types shared with the frontend
web/src/
  pages/EventFlow.tsx    Event page + waiting room + stage machine
  pages/Shopping.tsx     Seat map screen, cart, best seats, checkout
  pages/Admin.tsx        Demo controls + live counts
  components/SeatMap.tsx SVG map, keyboard nav, non-color glyphs
  lib/useSeatMap.ts      WebSocket client: snapshot, diffs, gaps, backoff
  lib/api.ts             fetch wrapper, anonymous id, server clock offset
scripts/
  smoke-test.ts          End-to-end checks against wrangler dev
  load-test.ts           1–2k concurrent users + invariant verification
  baseline.ts            Raw throughput of the local stack (for context)
migrations/0001_init.sql D1 schema
```
