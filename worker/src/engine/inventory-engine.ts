import type { SectionInfo, SeatChange, SeatStatus, SeatView } from "../shared/types";

/**
 * InventoryEngine: all seat rules for one event, as plain synchronous code.
 *
 * Why synchronous: the InventoryDO runs one request at a time, but only as long
 * as the handler doesn't `await` anything. Every method here is sync, so a
 * "check the seat is open, then mark it held" sequence can never interleave with
 * another request. The DO persists the returned changes with synchronous SQLite
 * calls, so the whole check-then-write-then-save path has no await in it.
 */

export interface Seat {
  id: string;
  sectionId: string;
  row: string;
  number: number;
  priceCents: number;
  status: SeatStatus;
  holderId: string | null;
  holdExpiresAt: number | null;
  orderId: string | null;
}

export interface Order {
  orderId: string;
  userId: string;
  idempotencyKey: string;
  seatIds: string[];
  totalCents: number;
  createdAt: number;
}

export type ErrorCode =
  | "SEAT_NOT_FOUND"
  | "SEAT_HELD"
  | "SEAT_SOLD"
  | "HOLD_LIMIT"
  | "NOT_YOUR_HOLD"
  | "HOLD_INVALID"
  | "BAD_REQUEST"
  | "NO_BLOCK";

export interface Failure {
  ok: false;
  code: ErrorCode;
  message: string;
  /** For NO_BLOCK: sections that do have a block of the requested size. */
  suggestions?: string[];
}

/** Every mutation returns the seats it changed so the caller can persist + broadcast them. */
export interface Mutation {
  version: number;
  changed: Seat[];
}

export type HoldResult = ({ ok: true; seats: Seat[] } & Mutation) | Failure;
export type ReleaseResult = ({ ok: true } & Mutation) | Failure;
export type CheckoutResult = ({ ok: true; order: Order; replayed: boolean } & Mutation) | Failure;

export interface EngineOptions {
  maxHoldsPerUser: number;
  newOrderId: () => string;
}

const DEFAULT_OPTIONS: EngineOptions = {
  maxHoldsPerUser: 4,
  newOrderId: () => crypto.randomUUID(),
};

export class InventoryEngine {
  readonly seats = new Map<string, Seat>();
  /** Completed orders keyed by `${userId}:${idempotencyKey}`. */
  readonly ordersByKey = new Map<string, Order>();
  version: number;
  private readonly options: EngineOptions;

  constructor(
    readonly sections: SectionInfo[],
    seats: Seat[],
    orders: Order[] = [],
    version = 0,
    options: Partial<EngineOptions> = {},
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    for (const seat of seats) this.seats.set(seat.id, { ...seat });
    for (const order of orders) this.ordersByKey.set(orderKey(order.userId, order.idempotencyKey), order);
    this.version = version;
  }

  // ---------- reads ----------

  /**
   * A hold past its expiry counts as open even if the alarm hasn't swept it yet.
   * This keeps reads correct when the alarm runs late.
   */
  effectiveStatus(seat: Seat, now: number): SeatStatus {
    if (seat.status === "held" && seat.holdExpiresAt !== null && seat.holdExpiresAt <= now) {
      return "open";
    }
    return seat.status;
  }

  activeHoldsFor(userId: string, now: number): Seat[] {
    const held: Seat[] = [];
    for (const seat of this.seats.values()) {
      if (seat.holderId === userId && this.effectiveStatus(seat, now) === "held") held.push(seat);
    }
    return held;
  }

  viewFor(seat: Seat, viewerId: string | null, now: number): SeatView {
    const change = this.changeFor(seat, viewerId, now);
    return {
      ...change,
      sectionId: seat.sectionId,
      row: seat.row,
      number: seat.number,
      priceCents: seat.priceCents,
    };
  }

  /** The per-viewer diff for one seat. Holder ids are never sent to other users. */
  changeFor(seat: Seat, viewerId: string | null, now: number): SeatChange {
    const status = this.effectiveStatus(seat, now);
    const mine = status === "held" && viewerId !== null && seat.holderId === viewerId;
    return { id: seat.id, status, mine, expiresAt: mine ? seat.holdExpiresAt : null };
  }

  snapshot(viewerId: string | null, now: number): SeatView[] {
    return [...this.seats.values()].map((seat) => this.viewFor(seat, viewerId, now));
  }

  /** Earliest pending hold expiry, used to schedule the DO alarm. */
  nextExpiry(): number | null {
    let earliest: number | null = null;
    for (const seat of this.seats.values()) {
      if (seat.status === "held" && seat.holdExpiresAt !== null) {
        if (earliest === null || seat.holdExpiresAt < earliest) earliest = seat.holdExpiresAt;
      }
    }
    return earliest;
  }

  counts(now: number): { open: number; held: number; sold: number } {
    const counts = { open: 0, held: 0, sold: 0 };
    for (const seat of this.seats.values()) counts[this.effectiveStatus(seat, now)]++;
    return counts;
  }

  // ---------- writes ----------

  /** Turn expired holds back into open seats. Called by the alarm and before each request. */
  releaseExpired(now: number): Mutation {
    const changed: Seat[] = [];
    for (const seat of this.seats.values()) {
      if (seat.status === "held" && seat.holdExpiresAt !== null && seat.holdExpiresAt <= now) {
        clearHold(seat);
        changed.push(seat);
      }
    }
    return this.commit(changed);
  }

  hold(userId: string, seatId: string, now: number, holdMs: number): HoldResult {
    const seat = this.seats.get(seatId);
    if (!seat) return fail("SEAT_NOT_FOUND", "That seat doesn't exist.");

    const status = this.effectiveStatus(seat, now);
    if (status === "sold") return fail("SEAT_SOLD", "Sorry — that seat was just sold.");
    if (status === "held") {
      if (seat.holderId === userId) return { ok: true, seats: [seat], version: this.version, changed: [] };
      return fail("SEAT_HELD", "Someone else is holding that seat right now.");
    }

    if (this.activeHoldsFor(userId, now).length >= this.options.maxHoldsPerUser) {
      return fail("HOLD_LIMIT", `You can hold up to ${this.options.maxHoldsPerUser} seats at a time.`);
    }

    setHold(seat, userId, now + holdMs);
    return { ok: true, seats: [seat], ...this.commit([seat]) };
  }

  release(userId: string, seatId: string, now: number): ReleaseResult {
    const seat = this.seats.get(seatId);
    if (!seat) return fail("SEAT_NOT_FOUND", "That seat doesn't exist.");
    if (this.effectiveStatus(seat, now) !== "held" || seat.holderId !== userId) {
      return fail("NOT_YOUR_HOLD", "You aren't holding that seat.");
    }
    clearHold(seat);
    return { ok: true, ...this.commit([seat]) };
  }

  /**
   * "Best seats for N": find N adjacent open seats in one row of a section and
   * hold all of them, or none. "Best" = the frontmost row that has a block, and
   * within that row the block closest to the center.
   */
  holdBestBlock(userId: string, sectionId: string, quantity: number, now: number, holdMs: number): HoldResult {
    const section = this.sections.find((s) => s.id === sectionId);
    if (!section) return fail("BAD_REQUEST", "Unknown section.");
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > this.options.maxHoldsPerUser) {
      return fail("BAD_REQUEST", `Pick between 1 and ${this.options.maxHoldsPerUser} seats.`);
    }

    const alreadyHeld = this.activeHoldsFor(userId, now).length;
    if (alreadyHeld + quantity > this.options.maxHoldsPerUser) {
      return fail(
        "HOLD_LIMIT",
        `You're already holding ${alreadyHeld} seat(s); the limit is ${this.options.maxHoldsPerUser}.`,
      );
    }

    const block = this.findBestBlock(section, quantity, now);
    if (!block) {
      const suggestions = this.sections
        .filter((s) => s.id !== sectionId && this.findBestBlock(s, quantity, now) !== null)
        .map((s) => s.id);
      return { ok: false, code: "NO_BLOCK", message: `No ${quantity} seats together in ${section.name}.`, suggestions };
    }

    // All-or-none: the block was found and verified open in this same synchronous
    // step, so holding every seat in it cannot partially fail.
    for (const seat of block) setHold(seat, userId, now + holdMs);
    return { ok: true, seats: block, ...this.commit(block) };
  }

  findBestBlock(section: SectionInfo, quantity: number, now: number): Seat[] | null {
    const center = (section.seatsPerRow + 1) / 2;
    for (const row of section.rows) {
      let best: Seat[] | null = null;
      let bestDistance = Infinity;
      for (let start = 1; start + quantity - 1 <= section.seatsPerRow; start++) {
        const candidate: Seat[] = [];
        for (let n = start; n < start + quantity; n++) {
          const seat = this.seats.get(`${section.id}-${row}-${n}`);
          if (!seat || this.effectiveStatus(seat, now) !== "open") break;
          candidate.push(seat);
        }
        if (candidate.length !== quantity) continue;
        const blockCenter = start + (quantity - 1) / 2;
        const distance = Math.abs(blockCenter - center);
        if (distance < bestDistance) {
          best = candidate;
          bestDistance = distance;
        }
      }
      if (best) return best;
    }
    return null;
  }

  /**
   * Final sale. Every requested seat must still be held by this user and not
   * expired, or nothing is sold. A repeated idempotency key returns the
   * original order instead of creating a second one.
   */
  checkout(userId: string, seatIds: string[], idempotencyKey: string, now: number): CheckoutResult {
    const key = orderKey(userId, idempotencyKey);
    const existing = this.ordersByKey.get(key);
    if (existing) return { ok: true, order: existing, replayed: true, version: this.version, changed: [] };

    if (!idempotencyKey) return fail("BAD_REQUEST", "Missing idempotency key.");
    const unique = [...new Set(seatIds)];
    if (unique.length === 0 || unique.length !== seatIds.length) return fail("BAD_REQUEST", "Invalid seat list.");

    const seats: Seat[] = [];
    for (const id of unique) {
      const seat = this.seats.get(id);
      if (!seat || seat.holderId !== userId || this.effectiveStatus(seat, now) !== "held") {
        return fail("HOLD_INVALID", "Your hold on one or more seats has ended. Nothing was charged.");
      }
      seats.push(seat);
    }

    const order: Order = {
      orderId: this.options.newOrderId(),
      userId,
      idempotencyKey,
      seatIds: unique,
      totalCents: seats.reduce((sum, s) => sum + s.priceCents, 0),
      createdAt: now,
    };
    for (const seat of seats) {
      seat.status = "sold";
      seat.holdExpiresAt = null;
      seat.orderId = order.orderId;
    }
    this.ordersByKey.set(key, order);
    return { ok: true, order, replayed: false, ...this.commit(seats) };
  }

  /** Bump the version once per operation that changed anything. Clients use it to detect missed diffs. */
  private commit(changed: Seat[]): Mutation {
    if (changed.length > 0) this.version++;
    return { version: this.version, changed };
  }
}

function setHold(seat: Seat, userId: string, expiresAt: number): void {
  seat.status = "held";
  seat.holderId = userId;
  seat.holdExpiresAt = expiresAt;
}

function clearHold(seat: Seat): void {
  seat.status = "open";
  seat.holderId = null;
  seat.holdExpiresAt = null;
}

function orderKey(userId: string, idempotencyKey: string): string {
  return `${userId}:${idempotencyKey}`;
}

function fail(code: ErrorCode, message: string): Failure {
  return { ok: false, code, message };
}
