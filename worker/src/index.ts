import { requireSecret, type Env } from "./env";
import type { EventInfo } from "./shared/types";

export { InventoryDO } from "./inventory-do";
export { QueueDO } from "./queue-do";

/**
 * The Worker is a thin, stateless router. It validates input, picks the right
 * Durable Object for the event, and forwards the call. Non-/api paths never
 * reach this code; the static React build serves them (see wrangler.jsonc).
 */

const DEFAULT_EVENT_ID = "midnight-static";

const HOLD_MS = { normal: 5 * 60_000, demo: 60_000 };
// The admission window must leave room to pick seats *and* check out.
const ADMISSION_MS = { normal: 10 * 60_000, demo: 3 * 60_000 };

const USER_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await route(request, env, ctx);
    } catch (err) {
      console.error(err);
      return json({ ok: false, message: "Something went wrong on our side. Please try again.", code: "INTERNAL" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  requireSecret(env);
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]
  const method = request.method;

  // ---- admin: a shared password is enough for a demo; a real system would use SSO + an audit log ----
  if (parts[1] === "admin") {
    const denied = checkAdminPassword(request, env);
    if (denied) return denied;
    if (parts[2] === "events" && parts[3]) return handleAdmin(request, env, parts[3], parts[4] ?? "", method);
    if (parts[2] === "check") return json({ ok: true });
    return json({ ok: false, message: "Not found", code: "NOT_FOUND" }, 404);
  }

  if (parts[1] !== "events" || !parts[2]) return json({ ok: false, message: "Not found", code: "NOT_FOUND" }, 404);
  const eventId = parts[2];
  const action = parts.slice(3).join("/");

  if (method === "GET" && action === "") {
    const event = await getOrSeedEvent(env, eventId);
    if (!event) return json({ ok: false, message: "Event not found", code: "NOT_FOUND" }, 404);
    return json({ event, serverNow: Date.now() });
  }

  // Everything below is per-user.
  const userId = request.headers.get("X-User-Id") ?? url.searchParams.get("userId") ?? "";
  if (!USER_ID_PATTERN.test(userId)) return json({ ok: false, message: "Missing or invalid user id.", code: "BAD_USER" }, 400);
  const token = bearer(request) ?? url.searchParams.get("token") ?? "";

  const queue = env.QUEUE.get(env.QUEUE.idFromName(eventId));
  const inventory = env.INVENTORY.get(env.INVENTORY.idFromName(eventId));

  switch (`${method} ${action}`) {
    case "POST queue/join":
      if (!(await getOrSeedEvent(env, eventId))) return json({ ok: false, message: "Event not found", code: "NOT_FOUND" }, 404);
      return json(await queue.join(userId));
    case "GET queue/status":
      return json(await queue.status(userId));
    case "POST queue/leave":
      await queue.finish(userId);
      return json({ ok: true });

    case "GET ws":
      // Hand the WebSocket upgrade straight to the InventoryDO, which verifies the token.
      return inventory.fetch(request);
    case "GET seats":
      return result(await inventory.snapshot(token, userId));

    case "POST holds": {
      const body = await readJson<{ seatId?: string }>(request);
      if (!body?.seatId) return badRequest("seatId is required");
      return result(await inventory.hold(token, userId, body.seatId));
    }
    case "POST holds/best": {
      const body = await readJson<{ sectionId?: string; quantity?: number }>(request);
      if (!body?.sectionId || typeof body.quantity !== "number") return badRequest("sectionId and quantity are required");
      return result(await inventory.holdBest(token, userId, body.sectionId, body.quantity));
    }
    case "POST checkout": {
      const body = await readJson<{ seatIds?: string[]; idempotencyKey?: string }>(request);
      if (!Array.isArray(body?.seatIds) || typeof body?.idempotencyKey !== "string") {
        return badRequest("seatIds and idempotencyKey are required");
      }
      const response = await inventory.checkout(token, userId, body.seatIds, body.idempotencyKey);
      // Free this user's seat-map slot for the next person in line. Not on the critical path.
      if (response.ok) ctx.waitUntil(queue.finish(userId));
      return result(response);
    }
  }

  // DELETE holds/:seatId
  if (method === "DELETE" && parts[3] === "holds" && parts[4]) {
    return result(await inventory.release(token, userId, decodeURIComponent(parts[4])));
  }
  // GET orders/:orderId
  if (method === "GET" && parts[3] === "orders" && parts[4]) {
    const order = await inventory.getOrder(userId, parts[4]);
    return order ? json({ order }) : json({ ok: false, message: "Order not found", code: "NOT_FOUND" }, 404);
  }

  return json({ ok: false, message: "Not found", code: "NOT_FOUND" }, 404);
}

// ---------------------------------------------------------------- admin

async function handleAdmin(request: Request, env: Env, eventId: string, action: string, method: string): Promise<Response> {
  const queue = env.QUEUE.get(env.QUEUE.idFromName(eventId));
  const inventory = env.INVENTORY.get(env.INVENTORY.idFromName(eventId));

  if (method === "GET" && action === "stats") {
    const event = await getEvent(env, eventId);
    if (!event) return json({ ok: false, message: "Event not found", code: "NOT_FOUND" }, 404);
    const [q, inv, d1] = await Promise.all([
      queue.stats(),
      inventory.stats(),
      env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE event_id = ?").bind(eventId).first<{ n: number }>(),
    ]);
    return json({ event, queue: q, inventory: inv, d1Orders: d1?.n ?? 0, serverNow: Date.now() });
  }

  if (method === "GET" && action === "audit") {
    return json(await inventory.auditSoldSeats());
  }

  const body = (await readJson<Record<string, unknown>>(request)) ?? {};

  if (method === "POST" && action === "reset") {
    const event = await setupEvent(env, eventId, {
      name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : undefined,
      venue: typeof body.venue === "string" && body.venue.trim() ? body.venue.trim() : undefined,
      onSaleInSec: typeof body.onSaleInSec === "number" ? body.onSaleInSec : undefined,
      maxActive: typeof body.maxActive === "number" ? body.maxActive : undefined,
      demoMode: typeof body.demoMode === "boolean" ? body.demoMode : undefined,
    });
    return json({ event });
  }

  const event = await getEvent(env, eventId);
  if (!event) return json({ ok: false, message: "Event not found — reset it first", code: "NOT_FOUND" }, 404);

  if (method === "POST" && action === "onsale") {
    const inSec = typeof body.inSeconds === "number" ? body.inSeconds : 30;
    const onSaleAt = Date.now() + inSec * 1000;
    await queue.configure({ onSaleAt });
    await env.DB.prepare("UPDATE events SET on_sale_at = ? WHERE id = ?").bind(onSaleAt, eventId).run();
    return json({ event: { ...event, onSaleAt } });
  }

  if (method === "POST" && action === "demo") {
    const demoMode = body.enabled === true;
    await inventory.setHoldMs(demoMode ? HOLD_MS.demo : HOLD_MS.normal);
    await queue.configure({ admissionMs: demoMode ? ADMISSION_MS.demo : ADMISSION_MS.normal });
    await env.DB.prepare("UPDATE events SET demo_mode = ? WHERE id = ?").bind(demoMode ? 1 : 0, eventId).run();
    return json({ event: { ...event, demoMode } });
  }

  if (method === "POST" && action === "max-active") {
    const maxActive = Math.max(1, Math.floor(Number(body.maxActive) || 100));
    await queue.configure({ maxActive });
    await env.DB.prepare("UPDATE events SET max_active = ? WHERE id = ?").bind(maxActive, eventId).run();
    return json({ event: { ...event, maxActive } });
  }

  return json({ ok: false, message: "Not found", code: "NOT_FOUND" }, 404);
}

interface SetupOptions {
  name?: string;
  venue?: string;
  onSaleInSec?: number;
  maxActive?: number;
  demoMode?: boolean;
}

/** Create or reset an event: D1 metadata row + fresh QueueDO + fresh InventoryDO. */
async function setupEvent(env: Env, eventId: string, opts: SetupOptions): Promise<EventInfo> {
  const now = Date.now();
  const event: EventInfo = {
    id: eventId,
    name: opts.name ?? "Midnight Static — Live",
    venue: opts.venue ?? "The Foundry Arena",
    startsAt: eveningShowTime(now),
    onSaleAt: now + (opts.onSaleInSec ?? 60) * 1000,
    demoMode: opts.demoMode ?? false,
    maxActive: opts.maxActive ?? 100,
  };
  const mode = event.demoMode ? "demo" : "normal";

  await env.QUEUE.get(env.QUEUE.idFromName(eventId)).reset({
    eventId,
    onSaleAt: event.onSaleAt,
    maxActive: event.maxActive,
    admissionMs: ADMISSION_MS[mode],
  });
  await env.INVENTORY.get(env.INVENTORY.idFromName(eventId)).reset(eventId, HOLD_MS[mode]);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM orders WHERE event_id = ?").bind(eventId),
    env.DB.prepare(
      `INSERT OR REPLACE INTO events (id, name, venue, starts_at, on_sale_at, demo_mode, max_active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(event.id, event.name, event.venue, event.startsAt, event.onSaleAt, event.demoMode ? 1 : 0, event.maxActive, now),
  ]);
  return event;
}

/** Two weeks out, 8pm US Central (02:00 UTC next day). Just demo data. */
function eveningShowTime(now: number): number {
  const date = new Date(now + 14 * 24 * 3600_000);
  date.setUTCHours(26, 0, 0, 0);
  return date.getTime();
}

async function getEvent(env: Env, eventId: string): Promise<EventInfo | null> {
  const row = await env.DB.prepare("SELECT * FROM events WHERE id = ?").bind(eventId).first<Record<string, unknown>>();
  if (!row) return null;
  return {
    id: row.id as string,
    name: row.name as string,
    venue: row.venue as string,
    startsAt: row.starts_at as number,
    onSaleAt: row.on_sale_at as number,
    demoMode: row.demo_mode === 1,
    maxActive: row.max_active as number,
  };
}

/** First visit on a fresh install: create the demo event so the app works with zero setup. */
async function getOrSeedEvent(env: Env, eventId: string): Promise<EventInfo | null> {
  const event = await getEvent(env, eventId);
  if (event) return event;
  if (eventId !== DEFAULT_EVENT_ID) return null;
  return setupEvent(env, eventId, { onSaleInSec: 120 });
}

/**
 * Compares the X-Admin-Password header to the ADMIN_PASSWORD secret in constant time,
 * so response timing doesn't reveal how much of a guess was right.
 * Fails closed: with no secret configured, the admin API is locked rather than open.
 */
function checkAdminPassword(request: Request, env: Env): Response | null {
  if (!env.ADMIN_PASSWORD) {
    return json({ ok: false, message: "Admin is disabled: set the ADMIN_PASSWORD secret.", code: "ADMIN_DISABLED" }, 503);
  }
  const encoder = new TextEncoder();
  const given = encoder.encode(request.headers.get("X-Admin-Password") ?? "");
  const expected = encoder.encode(env.ADMIN_PASSWORD);
  // timingSafeEqual requires equal lengths; the length check leaks only the length.
  const ok = given.byteLength === expected.byteLength && crypto.subtle.timingSafeEqual(given, expected);
  return ok ? null : json({ ok: false, message: "Wrong admin password.", code: "ADMIN_UNAUTHORIZED" }, 401);
}

// ---------------------------------------------------------------- http helpers

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

/** Map an RPC result to an HTTP status so clients (and the load test) can rely on status codes. */
function result(data: { ok?: boolean; code?: string } | object): Response {
  if ("ok" in data && data.ok === false) {
    const code = (data as { code?: string }).code;
    const status =
      code === "NOT_ADMITTED" || code === "UNAUTHORIZED" ? 401
      : code === "NO_EVENT" || code === "SEAT_NOT_FOUND" ? 404
      : code === "BAD_REQUEST" ? 400
      : 409; // conflicts: seat taken, hold limit, hold invalid, no block
    return json(data, status);
  }
  return json(data);
}

function badRequest(message: string): Response {
  return json({ ok: false, message: message, code: "BAD_REQUEST" }, 400);
}

function bearer(request: Request): string | null {
  const header = request.headers.get("Authorization");
  return header?.startsWith("Bearer ") ? header.slice(7) : null;
}

async function readJson<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}
