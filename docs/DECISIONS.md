# Design decisions

Each entry: **Decision / Alternatives considered / Why / Tradeoff we accepted.**
Entries 1–7 come from the project brief. Entries 8+ are decisions made during the build.

---

## 1. One InventoryDO per event = single source of truth for seats

- **Decision:** All seat state for an event lives in one Durable Object (`worker/src/inventory-do.ts`). It handles requests one at a time, so "is this seat open?" and "mark it held" can't interleave with another request.
- **Alternatives:** Postgres with row locks (`SELECT … FOR UPDATE`), optimistic concurrency (`UPDATE … WHERE status='open'` and check rows affected), or Redis locks (`SET NX` with TTLs).
- **Why:** You get correctness from the structure, not from locking discipline. There are no distributed locks to get wrong, no lock timeouts, and no deadlocks. The rule that keeps it correct is simple and easy to check: **never `await` anything in the middle of a check-then-write.** The engine is synchronous and DO SQLite calls are synchronous, so the critical section in every handler has no `await` in it.
- **Tradeoff:** One object per event is a throughput ceiling. Every hold and checkout for the event goes through one single-threaded object. The load test shows this: throughput stays flat from 1,000 to 2,000 users, and more users just makes the rush take longer (see `LOAD_TEST_RESULTS.md`). **Scaling path:** shard by section (one DO per section, e.g. `eventId:FLR`). Holds within a section are still single-writer. A checkout that spans sections then needs a two-phase step (or a rule that one order comes from one section). Not implemented because the waiting room already caps load at the DO and 468 seats don't need it.

## 2. Holds with a TTL instead of buy-on-click

- **Decision:** Clicking a seat *holds* it for 5 minutes (60s in demo mode). Each hold stores `holderId` + `holdExpiresAt`. A DO **alarm** is set to the earliest expiry. It releases expired holds, broadcasts the change, and reschedules. Reads also treat an expired hold as open (`effectiveStatus`), so state is correct even if the alarm is late. Max **4** holds per user.
- **Alternatives:** Buy-on-click (no holds). A periodic sweep (cron) instead of a precise alarm. Lazy expiry only (no alarm).
- **Why:** Checkout takes time, and losing a seat mid-payment is the worst experience. The alarm makes expiry *visible* to other users (the seat turns green on their map at the right moment). Lazy expiry makes it *correct* even if the alarm fires late. You need both.
- **Tradeoff:** Holds can be abused: a bot can keep re-holding 4 seats. The cap limits the damage but doesn't stop it. A real system adds bot detection, per-account/payment-method limits, and a cooldown after an expired hold.
- **Detail:** Re-holding a seat you already hold is a no-op success. It does **not** extend the timer, otherwise you could hold a seat forever by clicking it every 4 minutes.

## 3. Virtual waiting room in front of the seat map

- **Decision:** `QueueDO` (one per event). Users who join **before** on-sale get a **random** position at on-sale (Fisher–Yates with crypto randomness). Users who join **after** on-sale go to the back in arrival order. At most `maxActive` users (default 100) are in the seat map at once. As people check out, leave, or their admission window ends, the next ones are admitted. Admission issues a **signed token** (HMAC-SHA256: `eventId`, `userId`, `exp`). The InventoryDO rejects holds without a valid token. The waiting room **polls every 3s**.
- **Alternatives:** No queue (everyone hits inventory). Pure FIFO (rewards fast clickers and bots). WebSocket push for queue position.
- **Why:** The queue protects the InventoryDO from the full spike (decision 1's bottleneck) and makes access fair. The lottery means nobody gains by hammering refresh at 9:59:59. Polling: the position changes slowly, there may be tens of thousands of waiters, and a cached-friendly GET every 3s is simpler and cheaper than holding that many sockets open. The seat map is the opposite case (few users, fast-changing state), so it gets WebSockets (decision 4).
- **Tradeoff:** Polling means a waiter learns they're admitted up to 3s late. The lottery feels unfair to people who joined early and expected first place, so the copy explains it up front.

## 4. WebSockets for the live seat map

- **Decision:** On connect, the server sends a full snapshot plus a version number. After that it sends small diffs `{ version, changes: [{ id, status, mine, expiresAt }] }`. The version increments once per *operation*. The client reconnects with exponential backoff and jitter (0.5s → 10s cap), and gets a fresh snapshot on every connect. If it sees a version gap, it asks for a snapshot instead of guessing. The Hibernation API (`ctx.acceptWebSocket`) is used so idle connections cost nothing, and heartbeat pings are answered by `setWebSocketAutoResponse` without waking the DO.
- **Alternatives:** Polling every 2s (simple, but wasteful and always up to 2s stale). Server-Sent Events (one-way is enough, but the Hibernation API is WebSocket-only).
- **Why:** "Seats change color as others grab them" is the core trust feature. Snapshot + versioned diffs is the standard way to keep a replica correct: diffs are cheap, and the version tells you for certain when you've missed something.
- **Tradeoff:** More moving parts than polling (reconnect logic, gap detection). The admission token is checked only at **connect**. A socket opened just before the token expires keeps receiving read-only updates. That's acceptable because the seat map is public information and every write re-checks the token.

## 5. No optimistic UI for holds

- **Decision:** Clicking a seat shows a spinning "holding…" ring until the server confirms. Only then does it turn into "yours" (yellow check).
- **Alternatives:** Optimistic UI: show it as yours right away and roll back on failure.
- **Why:** Under contention, rollbacks would be common. Showing "you got it!" and then taking it back is worse than a ~100ms wait, and it damages trust in every later confirmation. Optimistic UI is fine for non-critical things (zoom, which seat is focused).
- **Tradeoff:** Clicks feel slightly slower under load. To keep it snappy, the client applies the server's confirmed response immediately (`applyConfirmed`) instead of waiting for the broadcast diff.

## 6. Idempotent checkout

- **Decision:** The client generates a UUID idempotency key per checkout *attempt*. Network/5xx retries and double-clicks reuse it. A definitive failure starts a new attempt with a new key. The InventoryDO stores orders keyed by `(userId, idempotencyKey)` (a `UNIQUE` constraint in DO SQLite), and a repeat returns the original order with `replayed: true`.
- **Alternatives:** Disable the button (doesn't help with network retries or two tabs). Dedupe on "same user + same seats" (fails when someone legitimately buys again).
- **Why:** Prevents double charges, which is the most expensive bug in commerce. The smoke test fires two identical checkouts *concurrently*, and the load test double-submits for 10% of users. Every pair produced one order.
- **Tradeoff:** Only successes are remembered. A retry after a failure re-runs the checks, which is what you want: a "hold expired" failure shouldn't be stuck forever. Keys are scoped per user so one user can't replay another user's key.

## 7. Durable Object storage is the source of truth; D1 is for history

- **Decision:** At checkout, the InventoryDO checks every requested seat is still held by this user and not expired, marks them sold, and inserts the order into its **own** SQLite. That's the moment the sale is final. The order is copied to D1 *afterwards* by the DO alarm, with `INSERT OR IGNORE` (idempotent) and exponential backoff on failure (1s → 60s cap).
- **Alternatives:** Write D1 inside the checkout (two systems on the critical path, and an `await` in the middle). Make D1 the source of truth (cross-region DB latency on every hold, and no single-writer guarantee).
- **Why:** Strong consistency where it matters (who owns a seat) and eventual consistency where it's fine (reporting, history). D1 being down never blocks a sale.
- **Tradeoff:** D1 can briefly lag behind reality (the admin page shows "N syncing" when it does). Anything that must be exact (the confirmation page, the audit) reads from the DO, not D1.

---

## 8. Seat rules live in a plain synchronous class (`InventoryEngine`), separate from the Durable Object

- **Decision:** `worker/src/engine/inventory-engine.ts` contains every rule (hold, release, best block, checkout, expiry) as synchronous methods over an in-memory `Map`. Each mutation returns the seats it changed. The DO is a thin shell: load from SQLite at startup → call the engine → write the changed rows → broadcast → schedule the alarm.
- **Alternatives:** Put logic directly in the DO and test with `@cloudflare/vitest-pool-workers`.
- **Why:** (a) Tests run in ~100ms with plain Vitest. (b) The "no await in the critical section" rule is enforced by construction: a synchronous method *can't* await. (c) It's easier to explain in a code review.
- **Tradeoff:** Persistence and broadcasting aren't covered by unit tests. They're covered by `scripts/smoke-test.ts` and the load test, which run against real `wrangler dev`.

## 9. Authenticate before the critical section

- **Decision:** Token verification (WebCrypto, which is async) happens *first*. Only after it returns do we read seat state, and then everything to the end of the write is synchronous.
- **Why:** An `await` *before* reading state is harmless (we haven't looked at anything yet). An `await` *between* reading and writing would let another request change the seat in between.
- **Tradeoff:** None really. It's just a rule to follow in every handler, and it's commented in the code.

## 10. Checkout accepts an *expired* admission token if the holds are still valid

- **Decision:** `hold` requires an unexpired token. `checkout` checks the token's signature, user, and event, but ignores `exp`. The engine's "hold still yours and unexpired" check is the real gate.
- **Why:** Found while designing. Without this, a user who held a seat at minute 9 of a 10-minute admission window would see "yours for 4:59" and then get rejected at checkout a minute later. The token controls *acquiring* seats; the hold timer is the promise we showed the user.
- **Tradeoff:** A user's session can run up to one hold-length past their admission window. The QueueDO frees their slot when the window ends, so for a few minutes there can be slightly more than `maxActive` people in the seat map.

## 11. One alarm for two jobs: hold expiry and D1 retries

- **Decision:** A DO has one alarm, so it's scheduled for `min(next hold expiry, next D1 retry time)`. The alarm handler sweeps expired holds, then flushes unsynced orders, then reschedules.
- **Alternatives:** `ctx.waitUntil(syncToD1())` after checkout. A separate cron trigger.
- **Why:** Alarms are durable and retried by the platform, so a D1 outage is handled without any extra infrastructure.
- **Tradeoff:** Slightly more complex scheduling code (`scheduleAlarm`).

## 12. Signed (stateless) admission tokens instead of asking the QueueDO

- **Decision:** The InventoryDO verifies an HMAC signature locally instead of calling the QueueDO ("is this user admitted?") on every hold.
- **Why:** Keeps the QueueDO off the hot path. The seat DO is the bottleneck, so adding a cross-object call per hold would make it worse.
- **Tradeoff:** Tokens can't be revoked before they expire, so lifetimes are short (10 min, 3 min in demo mode). The secret comes from `ADMISSION_SECRET` (`.dev.vars` locally, `wrangler secret` in production). The Worker refuses to run without it instead of falling back to a default.

## 13. Lazy queue admission during polls

- **Decision:** The QueueDO admits the next batch when someone polls `status` (throttled to once per second), not on a timer. The on-sale lottery also runs lazily on the first request after on-sale time.
- **Why:** While anyone is waiting, someone is polling, so there's no need for a timer. It's simpler and has nothing to schedule.
- **Tradeoff:** If literally no one polls, no one is admitted (fine, because there's no one to admit). Position is computed with an indexed `COUNT(*) … WHERE ticket < ?`. That's fine at tens of thousands of users. At millions you'd keep a running "admitted through ticket N" counter and compute `ticket − N`.

## 14. Per-viewer diffs; holder ids are never broadcast

- **Decision:** Diffs say `held` + `mine: true/false`, never *who* holds a seat. The DO knows each socket's user (`serializeAttachment`). Most viewers get one shared serialized diff. Only the holders of changed seats get a personal copy.
- **Why:** User ids are the only identity in this demo, so leaking them would let someone impersonate another user. Even with real accounts, who holds what is private.
- **Tradeoff:** A little extra work per broadcast.

## 15. Version increments per operation, not per seat

- **Decision:** A "best 4 seats" hold changes 4 seats but produces **one** diff with one version.
- **Why:** The all-or-none hold is atomic on the server, so clients should see it atomically too, never 2 of 4 seats.

## 16. Anonymous user ids, no real auth

- **Decision:** On first visit the client generates `u-<uuid>` and keeps it in `localStorage`. It's sent as `X-User-Id` (header) or `?userId=` (WebSocket).
- **Why:** The brief asks for no real auth, and it keeps the demo frictionless.
- **Tradeoff / real system:** Anyone who learns your id can act as you. A real system uses real accounts (session cookie / OAuth), ties admission tokens to the account, and limits purchases per verified account and payment method, which is also the main anti-scalper lever.

## 17. Countdowns use server time

- **Decision:** Every response and socket message carries `serverNow`. The client keeps an offset and runs all countdowns on server time.
- **Why:** If a laptop clock is 30s fast, "yours for 0:30" would be a lie. Trust means the timer matches what the server will enforce.
- **Tradeoff:** Network latency adds a small error (tens of ms). That's fine for whole-second displays.

## 18. The client mirrors the server's expiry rule

- **Decision:** When a hold's timer reaches 0:00, the client immediately shows it as expired and tells the user ("Your hold expired — the seat went back on sale."), without waiting for the alarm's broadcast.
- **Why:** It matches what the server already enforces (decision 2's lazy rule). The broadcast then confirms it.

## 19. "Best seats for N": definition and all-or-none

- **Decision:** In the chosen section, scan rows front to back (rows are stored stage-first). In the first row that has N adjacent open seats, pick the block whose center is closest to the row's center. Hold all N in **one** request, or none. If no block exists, the error lists other sections that do have one, and the UI suggests them.
- **Why all-or-none:** A group of friends wants seats *together*. Ending up with 2 of 4 is a bad outcome, and doing it as N separate requests would race with other users. Because the search and the holds happen in the same synchronous step, a found block can't be taken partway through.
- **What I'd improve:** Score across rows (row C dead-center may beat row A on the aisle), allow "same seats across two rows", weight by sightlines per venue, and let the user pick a price band instead of a section.

## 20. Moving on-sale time into the future re-opens the lottery

- **Decision:** If an admin pushes on-sale time back into the future, everyone still waiting loses their ticket number and is re-drawn at the new time.
- **Why:** The rule "joined before on-sale → random spot" should hold for whatever the current on-sale time is. This is the demo's main path: join early → admin clicks "now + 30s" → watch the lottery.

## 21. Urgent-timer threshold in demo mode

- **Decision:** The hold timer turns urgent (coral, "Hurry!") under `min(60s, hold length ÷ 3)`. That's 60s normally and 20s in demo mode.
- **Why:** With 60s demo holds, "urgent under 60s" means urgent from the first second, so it stops meaning anything. Caught from a screenshot during UI testing.

## 22. Seat states don't rely on color

- **Decision:** Open = solid dot, Yours = larger dot + check mark + white ring, Held by someone = hatched ring, Sold = small dark dot + ×. Every seat has an `aria-label` ("Floor, row A, seat 7, $189, Held by someone else"). The map is one tab stop (roving tabindex). Arrow keys move between seats and across sections, and Enter/Space holds or releases.
- **Why:** Brief requirement, and around 8% of men have some color-vision deficiency. One tab stop instead of 468 makes keyboard use practical.
- **Detail:** Unavailable seats use `aria-disabled` but still respond to clicks, so the user gets an explanation ("Someone else is holding that seat") instead of a dead click.

## 23. Admin behind a shared password; the default event seeds itself

- **Decision:** `/api/admin/*` requires an `X-Admin-Password` header matching the `ADMIN_PASSWORD` secret (`admin` in local `.dev.vars`; `wrangler secret put` in production). It's compared in constant time with `crypto.subtle.timingSafeEqual`. If the secret isn't set, the admin API **fails closed** (503) instead of being open. The admin page asks for the password once and keeps it in `sessionStorage` for that tab. The first request for the default event creates it, so a fresh clone works with no setup.
- **Alternatives:** No auth (the original demo plan). It was changed before the first public deploy, because anyone with the URL could reset the event. Cloudflare Access (SSO in front of `/admin*`) is the better production answer but needs extra account setup.
- **Tradeoff:** One shared password, no per-person accounts, no audit log, no rate limiting on guesses. Fine for a portfolio demo; a real admin would use SSO and log every action. The auto-seed has a small race: two simultaneous *first-ever* requests could both seed. That's harmless here (the second reset is identical) and doesn't happen after the first visit.

## 24. Testing strategy

- **Decision:** Three layers. (1) Vitest unit tests on the pure engine, token, and queue helpers (28 tests). (2) `scripts/smoke-test.ts`: a full end-to-end flow with two users against real `wrangler dev`, including WebSocket diffs, concurrent double-submit, and D1 sync. (3) `scripts/load-test.ts`: 1,000–2,000 simultaneous users plus invariant checks against the DO's own audit. During the build, a headless-browser script also clicked through every UI flow (join → lottery → hold → live update on a second browser → keyboard hold → best seats → checkout → expiry), but it isn't committed (it depends on Playwright).
- **Why:** Each layer catches what the one below can't: logic bugs → wiring/persistence bugs → concurrency bugs.

## 25. Load-test client caps in-flight requests (default 256)

- **Decision:** All users start at the same instant, but at most 256 HTTP requests are in flight at once (`--concurrency`).
- **Why:** Without a cap, the laptop running both the client and the server becomes the thing being measured. Reported latency therefore includes queueing at the single DO, and the results doc explains this with Little's law.

## 26. Small frontend dependencies

- **Decision:** React + Vite only. A ~15-line path router, `useState`/hooks for state, plain CSS.
- **Why:** Three routes and one live data source don't need React Router or a state library, and every line is easy to explain.
