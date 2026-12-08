import { DurableObject } from "cloudflare:workers";
import { InventoryEngine, type Mutation, type Order, type Seat } from "./engine/inventory-engine";
import { verifyAdmission } from "./engine/token";
import { DEFAULT_SECTIONS, generateSeats } from "./engine/venue";
import { requireSecret, type Env } from "./env";
import type { OrderSummary, SeatChange, SectionInfo, ServerMessage } from "./shared/types";

/**
 * InventoryDO: one per event, the single source of truth for every seat.
 *
 * Durable Objects handle one request at a time *between awaits*. The rule in this
 * file: authenticate first (that needs an await for WebCrypto), then run the
 * check-then-write on seat state with no await at all. The engine is synchronous
 * and DO SQLite calls (`ctx.storage.sql.exec`) are synchronous too, so nothing
 * can interleave.
 */

type WireFailure = { ok: false; code: string; message: string; suggestions?: string[] };

export type HoldResponse = { ok: true; seatIds: string[]; expiresAt: number } | WireFailure;
export type CheckoutResponse = { ok: true; order: OrderSummary; replayed: boolean } | WireFailure;

interface SocketAttachment {
  userId: string;
}

const D1_RETRY_MAX_MS = 60_000;

export class InventoryDO extends DurableObject<Env> {
  private engine!: InventoryEngine;
  private eventId: string | null = null;
  private holdMs = 5 * 60_000;
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Answer heartbeat pings without waking the object (Hibernation API).
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      this.createTables();
      this.loadFromStorage();
    });
  }

  // ---------------------------------------------------------------- setup

  private createTables(): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS seats (
      id TEXT PRIMARY KEY, section_id TEXT NOT NULL, row TEXT NOT NULL, number INTEGER NOT NULL,
      price_cents INTEGER NOT NULL, status TEXT NOT NULL, holder_id TEXT, hold_expires_at INTEGER, order_id TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS orders (
      order_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
      seat_ids TEXT NOT NULL, total_cents INTEGER NOT NULL, created_at INTEGER NOT NULL,
      synced_to_d1 INTEGER NOT NULL DEFAULT 0, UNIQUE (user_id, idempotency_key))`);
  }

  private loadFromStorage(): void {
    const meta = this.readMeta();
    this.eventId = meta.eventId ?? null;
    this.holdMs = meta.holdMs ? Number(meta.holdMs) : this.holdMs;
    const sections: SectionInfo[] = meta.sections ? JSON.parse(meta.sections) : DEFAULT_SECTIONS;

    const seats: Seat[] = this.sql
      .exec("SELECT * FROM seats")
      .toArray()
      .map((r) => ({
        id: r.id as string,
        sectionId: r.section_id as string,
        row: r.row as string,
        number: r.number as number,
        priceCents: r.price_cents as number,
        status: r.status as Seat["status"],
        holderId: (r.holder_id as string | null) ?? null,
        holdExpiresAt: (r.hold_expires_at as number | null) ?? null,
        orderId: (r.order_id as string | null) ?? null,
      }));
    const orders: Order[] = this.sql
      .exec("SELECT * FROM orders")
      .toArray()
      .map((r) => ({
        orderId: r.order_id as string,
        userId: r.user_id as string,
        idempotencyKey: r.idempotency_key as string,
        seatIds: JSON.parse(r.seat_ids as string),
        totalCents: r.total_cents as number,
        createdAt: r.created_at as number,
      }));
    this.engine = new InventoryEngine(sections, seats, orders, Number(meta.version ?? 0));
  }

  private readMeta(): Record<string, string> {
    const meta: Record<string, string> = {};
    for (const row of this.sql.exec("SELECT key, value FROM meta")) meta[row.key as string] = row.value as string;
    return meta;
  }

  private writeMeta(key: string, value: string | number): void {
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", key, String(value));
  }

  // ---------------------------------------------------------------- admin RPCs

  /** Wipe and regenerate the venue. Open seat-map sockets get closed so clients refetch. */
  async reset(eventId: string, holdMs: number): Promise<void> {
    this.sql.exec("DELETE FROM seats");
    this.sql.exec("DELETE FROM orders");
    this.sql.exec("DELETE FROM meta");
    const seats = generateSeats(DEFAULT_SECTIONS);
    for (const s of seats) {
      this.sql.exec(
        "INSERT INTO seats (id, section_id, row, number, price_cents, status) VALUES (?, ?, ?, ?, ?, 'open')",
        s.id, s.sectionId, s.row, s.number, s.priceCents,
      );
    }
    this.writeMeta("eventId", eventId);
    this.writeMeta("holdMs", holdMs);
    this.writeMeta("sections", JSON.stringify(DEFAULT_SECTIONS));
    this.writeMeta("version", 0);
    this.loadFromStorage();
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(4000, "event reset");
      } catch {
        // already closed
      }
    }
    await this.ctx.storage.deleteAlarm();
  }

  async setHoldMs(holdMs: number): Promise<void> {
    this.holdMs = holdMs;
    this.writeMeta("holdMs", holdMs);
  }

  async stats(): Promise<{ open: number; held: number; sold: number; orders: number; unsyncedOrders: number; version: number; sockets: number; holdMs: number }> {
    const unsynced = this.sql.exec("SELECT COUNT(*) AS n FROM orders WHERE synced_to_d1 = 0").one().n as number;
    return {
      ...this.engine.counts(Date.now()),
      orders: this.engine.ordersByKey.size,
      unsyncedOrders: unsynced,
      version: this.engine.version,
      sockets: this.ctx.getWebSockets().length,
      holdMs: this.holdMs,
    };
  }

  /** Every seat with its order id. Used by the load test to verify nothing was double-sold. */
  async auditSoldSeats(): Promise<{ seats: { id: string; status: string; orderId: string | null }[]; orders: OrderSummary[] }> {
    const seats = [...this.engine.seats.values()].map((s) => ({ id: s.id, status: s.status, orderId: s.orderId }));
    const orders = [...this.engine.ordersByKey.values()].map((o) => this.toSummary(o));
    return { seats, orders };
  }

  // ---------------------------------------------------------------- user RPCs

  async snapshot(token: string, userId: string): Promise<ServerMessage | WireFailure> {
    const denied = await this.authorize(token, userId);
    if (denied) return denied;
    return this.snapshotMessage(userId);
  }

  async hold(token: string, userId: string, seatId: string): Promise<HoldResponse> {
    const denied = await this.authorize(token, userId);
    if (denied) return denied;

    // ---- critical section: no `await` until the state is saved ----
    const now = Date.now();
    this.sweepExpired(now);
    const result = this.engine.hold(userId, seatId, now, this.holdMs);
    if (!result.ok) return result;
    this.applyMutation(result, now);
    // ---- end critical section ----

    await this.scheduleAlarm();
    return { ok: true, seatIds: result.seats.map((s) => s.id), expiresAt: result.seats[0].holdExpiresAt! };
  }

  async holdBest(token: string, userId: string, sectionId: string, quantity: number): Promise<HoldResponse> {
    const denied = await this.authorize(token, userId);
    if (denied) return denied;

    const now = Date.now();
    this.sweepExpired(now);
    const result = this.engine.holdBestBlock(userId, sectionId, quantity, now, this.holdMs);
    if (!result.ok) return result;
    this.applyMutation(result, now);

    await this.scheduleAlarm();
    return { ok: true, seatIds: result.seats.map((s) => s.id), expiresAt: result.seats[0].holdExpiresAt! };
  }

  async release(token: string, userId: string, seatId: string): Promise<{ ok: true } | WireFailure> {
    const denied = await this.authorize(token, userId);
    if (denied) return denied;

    const now = Date.now();
    this.sweepExpired(now);
    const result = this.engine.release(userId, seatId, now);
    if (!result.ok) return result;
    this.applyMutation(result, now);

    await this.scheduleAlarm();
    return { ok: true };
  }

  async checkout(token: string, userId: string, seatIds: string[], idempotencyKey: string): Promise<CheckoutResponse> {
    // An expired admission token is fine here: the hold itself (checked by the engine)
    // is what entitles the user to buy. The token only gates acquiring seats.
    const denied = await this.authorize(token, userId, { allowExpired: true });
    if (denied) return denied;

    const now = Date.now();
    this.sweepExpired(now);
    const result = this.engine.checkout(userId, seatIds, idempotencyKey, now);
    if (!result.ok) return result;
    if (!result.replayed) {
      // The sale becomes final when this row and the seat rows are written to DO storage.
      const o = result.order;
      this.sql.exec(
        "INSERT INTO orders (order_id, user_id, idempotency_key, seat_ids, total_cents, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        o.orderId, o.userId, o.idempotencyKey, JSON.stringify(o.seatIds), o.totalCents, o.createdAt,
      );
      this.applyMutation(result, now);
    }

    // D1 (history) is updated by the alarm, off the critical path, with retries.
    await this.scheduleAlarm();
    return { ok: true, order: this.toSummary(result.order), replayed: result.replayed };
  }

  async getOrder(userId: string, orderId: string): Promise<OrderSummary | null> {
    for (const order of this.engine.ordersByKey.values()) {
      if (order.orderId === orderId && order.userId === userId) return this.toSummary(order);
    }
    return null;
  }

  // ---------------------------------------------------------------- WebSockets

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
    const url = new URL(request.url);
    const userId = url.searchParams.get("userId") ?? "";
    const token = url.searchParams.get("token") ?? "";
    const denied = await this.authorize(token, userId);
    if (denied) return Response.json(denied, { status: 401 });

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    // acceptWebSocket (not server.accept()) = Hibernation API: the DO can be evicted
    // from memory while sockets stay open, so idle connections cost nothing.
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ userId } satisfies SocketAttachment);
    server.send(JSON.stringify(this.snapshotMessage(userId)));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // The only client message: "send me a fresh snapshot" (after a version gap).
    if (typeof message !== "string") return;
    try {
      const parsed = JSON.parse(message);
      if (parsed?.type === "snapshot") {
        const { userId } = ws.deserializeAttachment() as SocketAttachment;
        ws.send(JSON.stringify(this.snapshotMessage(userId)));
      }
    } catch {
      // ignore malformed messages
    }
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, "closing");
    } catch {
      // already closed
    }
  }

  // ---------------------------------------------------------------- alarm

  /** Releases expired holds and flushes pending orders to D1. */
  async alarm(): Promise<void> {
    this.sweepExpired(Date.now());
    await this.flushOrdersToD1();
    await this.scheduleAlarm();
  }

  /** One alarm per DO, so schedule it for whichever comes first: next hold expiry or next D1 retry. */
  private async scheduleAlarm(): Promise<void> {
    const candidates: number[] = [];
    const nextExpiry = this.engine.nextExpiry();
    if (nextExpiry !== null) candidates.push(nextExpiry);

    const pending = this.sql.exec("SELECT COUNT(*) AS n FROM orders WHERE synced_to_d1 = 0").one().n as number;
    if (pending > 0) candidates.push(Number(this.readMeta().d1RetryAt ?? 0) || Date.now());

    if (candidates.length === 0) {
      await this.ctx.storage.deleteAlarm();
    } else {
      await this.ctx.storage.setAlarm(Math.min(...candidates));
    }
  }

  private async flushOrdersToD1(): Promise<void> {
    const rows = this.sql.exec("SELECT * FROM orders WHERE synced_to_d1 = 0 LIMIT 100").toArray();
    if (rows.length === 0 || !this.eventId) return;
    try {
      // INSERT OR IGNORE makes the write idempotent, so retrying after a partial failure is safe.
      const statement = this.env.DB.prepare(
        "INSERT OR IGNORE INTO orders (order_id, event_id, user_id, seat_ids, total_cents, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      await this.env.DB.batch(
        rows.map((r) => statement.bind(r.order_id, this.eventId, r.user_id, r.seat_ids, r.total_cents, r.created_at)),
      );
      for (const r of rows) this.sql.exec("UPDATE orders SET synced_to_d1 = 1 WHERE order_id = ?", r.order_id);
      this.writeMeta("d1Attempts", 0);
      this.writeMeta("d1RetryAt", 0);
    } catch (err) {
      const attempts = Number(this.readMeta().d1Attempts ?? 0) + 1;
      const backoff = Math.min(D1_RETRY_MAX_MS, 1000 * 2 ** attempts);
      this.writeMeta("d1Attempts", attempts);
      this.writeMeta("d1RetryAt", Date.now() + backoff);
      console.error(`D1 order sync failed (attempt ${attempts}), retrying in ${backoff}ms`, err);
    }
  }

  // ---------------------------------------------------------------- helpers

  private async authorize(token: string, userId: string, opts: { allowExpired?: boolean } = {}): Promise<WireFailure | null> {
    if (!this.eventId) return { ok: false, code: "NO_EVENT", message: "This event hasn't been set up yet." };
    if (!userId) return { ok: false, code: "UNAUTHORIZED", message: "Missing user id." };
    const now = opts.allowExpired ? 0 : Date.now();
    const result = await verifyAdmission(token, requireSecret(this.env), { eventId: this.eventId, userId }, now);
    if (!result.ok) {
      return { ok: false, code: "NOT_ADMITTED", message: "Your spot in the seat map has expired or is invalid. Please rejoin the line." };
    }
    return null;
  }

  private sweepExpired(now: number): void {
    const result = this.engine.releaseExpired(now);
    if (result.changed.length > 0) this.applyMutation(result, now);
  }

  /** Persist changed seats (synchronously) and push the diff to every connected seat map. */
  private applyMutation(mutation: Mutation, now: number): void {
    for (const s of mutation.changed) {
      this.sql.exec(
        "UPDATE seats SET status = ?, holder_id = ?, hold_expires_at = ?, order_id = ? WHERE id = ?",
        s.status, s.holderId, s.holdExpiresAt, s.orderId, s.id,
      );
    }
    this.writeMeta("version", mutation.version);
    this.broadcast(mutation, now);
  }

  private broadcast(mutation: Mutation, now: number): void {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;

    // Most viewers get the same diff, so serialize it once. Only the holders of
    // changed seats need a personal copy (with mine=true and their expiry).
    const holders = new Set(mutation.changed.map((s) => s.holderId).filter((id): id is string => id !== null));
    const shared = this.diffMessage(mutation, null, now);

    for (const ws of sockets) {
      const { userId } = ws.deserializeAttachment() as SocketAttachment;
      const message = holders.has(userId) ? this.diffMessage(mutation, userId, now) : shared;
      try {
        ws.send(message);
      } catch {
        // Socket is closing; its client will reconnect and get a fresh snapshot.
      }
    }
  }

  private diffMessage(mutation: Mutation, viewerId: string | null, now: number): string {
    const changes: SeatChange[] = mutation.changed.map((s) => this.engine.changeFor(s, viewerId, now));
    return JSON.stringify({ type: "diff", version: mutation.version, serverNow: now, changes } satisfies ServerMessage);
  }

  private snapshotMessage(userId: string): ServerMessage {
    const now = Date.now();
    return {
      type: "snapshot",
      version: this.engine.version,
      serverNow: now,
      holdMs: this.holdMs,
      sections: this.engine.sections,
      seats: this.engine.snapshot(userId, now),
    };
  }

  private toSummary(order: Order): OrderSummary {
    return {
      orderId: order.orderId,
      eventId: this.eventId ?? "",
      seatIds: order.seatIds,
      totalCents: order.totalCents,
      createdAt: order.createdAt,
    };
  }
}
