# DropDay

A small ticket on-sale system: a fair virtual waiting room, a live seat map, seat holds with timers, and idempotent checkout. It's built to **never sell the same seat twice** under a traffic spike.

**Stack:** React + TypeScript + Vite · Cloudflare Workers · Durable Objects (SQLite) · D1 · WebSockets (Hibernation API) · Vitest

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): system diagram and every request flow
- [`docs/DECISIONS.md`](docs/DECISIONS.md): design decisions, alternatives, and tradeoffs
- [`docs/LOAD_TEST_RESULTS.md`](docs/LOAD_TEST_RESULTS.md): real load-test output (2,000 simultaneous users)
- [`docs/INTERVIEW_NOTES.md`](docs/INTERVIEW_NOTES.md): pitch, tradeoffs, lessons

## Run it locally

Requires Node 20+ (tested on Node 24). No Cloudflare account needed for local dev.

```bash
npm install
cp .dev.vars.example .dev.vars   # local secret for signing admission tokens
npm run dev                      # builds the frontend, applies D1 migrations locally, starts wrangler dev
```

Open **http://localhost:8787**. Everything (Worker, Durable Objects, D1, static frontend) runs locally in `wrangler dev`.

**Frontend hot reload (optional):** keep `npm run dev` running, then in a second terminal run `npm run dev:web` and open http://localhost:5173. Vite proxies `/api` (including WebSockets) to wrangler.

### Try the full flow (2 minutes)

1. Open **http://localhost:8787/admin** (local password: `admin`, from `.dev.vars`) → click **Demo mode** (60s holds) and **Set on-sale to now + 30s**.
2. Open the event page in two different browsers (or one normal + one private window) and click **Join the line** in both.
3. When the countdown ends, both get a random place in line and are admitted to the seat map.
4. Hold a seat in one window and watch it turn hatched ("held by someone") in the other, live.
5. Try **Best seats for…** to grab N adjacent seats in one go (all or none).
6. Check out in one window → confirmation with an order ID. In the other, let the 60s timer run out → "Your hold expired — the seats went back on sale."
7. Watch the counts on `/admin` (in line, active, held, sold, orders in DO vs. D1).

Set **Max active shoppers** to 1 on the admin page to see the waiting room hold people back.

## Tests

```bash
npm test                 # Vitest unit tests: hold rules, expiry, checkout, idempotency, best block, tokens, queue helpers
npm run typecheck        # frontend, worker and scripts
```

With `npm run dev` running in another terminal:

```bash
# Scripts use ADMIN_PASSWORD from the environment, defaulting to the local value "admin".
npx tsx scripts/smoke-test.ts                  # end-to-end: queue → holds → WebSocket diffs → double-submit checkout → D1 sync
npm run load-test -- --users 1000              # simultaneous rush + invariant checks (zero double-sells, etc.)
npm run load-test -- --users 2000 --write      # also append the results to docs/LOAD_TEST_RESULTS.md
npx tsx scripts/baseline.ts /api/nothing-here  # raw local throughput, for context
```

Load test options: `--users N`, `--concurrency N` (in-flight cap, default 256), `--base URL`, `--write`, `--fresh`.

## Deploy to Cloudflare

First time only:

```bash
npx wrangler login
npx wrangler d1 create dropday          # copy the printed database_id into wrangler.jsonc (d1_databases[0].database_id)
npx wrangler secret put ADMISSION_SECRET   # paste a long random string, e.g. from: openssl rand -hex 32
npx wrangler secret put ADMIN_PASSWORD     # the password for /admin
```

Then, every time:

```bash
npm run deploy    # builds the frontend, applies D1 migrations remotely, deploys Worker + assets + Durable Objects
```

One Worker serves both the API and the React build (static assets), so it's a single deploy. `/admin` is protected by `ADMIN_PASSWORD`. If that secret isn't set, the admin API stays locked.

## Project layout

```
worker/src/index.ts            Worker: API router, admin endpoints
worker/src/inventory-do.ts     InventoryDO: seats, holds, checkout, WebSocket broadcast, alarm
worker/src/queue-do.ts         QueueDO: waiting room, on-sale lottery, admission tokens
worker/src/engine/             Pure, synchronous, unit-tested logic (seat rules, tokens, queue helpers, venue)
worker/src/shared/types.ts     Wire types shared by Worker and frontend
worker/test/                   Vitest unit tests
web/src/                       React app (pages, SVG seat map, WebSocket hook)
scripts/                       smoke test, load test, baseline
migrations/                    D1 schema
docs/                          architecture, decisions, load-test results, interview notes
```

## Notes

- **No real auth.** Each browser gets an anonymous id in `localStorage`. A real system would use accounts (see DECISIONS #16).
- **No real payments.** "Pay" just finalizes the order.
- The default event (`midnight-static`) creates itself on first visit with on-sale 2 minutes out. Use `/admin` to reset it at any time.
