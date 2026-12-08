import { describe, expect, it } from "vitest";
import { InventoryEngine } from "../src/engine/inventory-engine";
import { DEFAULT_SECTIONS, generateSeats } from "../src/engine/venue";

const HOLD_MS = 5 * 60_000;
const T0 = 1_000_000;

function newEngine() {
  let n = 0;
  return new InventoryEngine(DEFAULT_SECTIONS, generateSeats(), [], 0, { newOrderId: () => `order-${++n}` });
}

describe("hold", () => {
  it("holds an open seat for the user with an expiry", () => {
    const engine = newEngine();
    const result = engine.hold("alice", "FLR-A-1", T0, HOLD_MS);
    expect(result.ok).toBe(true);
    const seat = engine.seats.get("FLR-A-1")!;
    expect(seat.status).toBe("held");
    expect(seat.holderId).toBe("alice");
    expect(seat.holdExpiresAt).toBe(T0 + HOLD_MS);
    expect(engine.version).toBe(1);
  });

  it("rejects a seat held by someone else", () => {
    const engine = newEngine();
    engine.hold("alice", "FLR-A-1", T0, HOLD_MS);
    const result = engine.hold("bob", "FLR-A-1", T0 + 1, HOLD_MS);
    expect(result).toMatchObject({ ok: false, code: "SEAT_HELD" });
    expect(engine.seats.get("FLR-A-1")!.holderId).toBe("alice");
  });

  it("rejects a sold seat", () => {
    const engine = newEngine();
    engine.hold("alice", "FLR-A-1", T0, HOLD_MS);
    engine.checkout("alice", ["FLR-A-1"], "k1", T0 + 10);
    expect(engine.hold("bob", "FLR-A-1", T0 + 20, HOLD_MS)).toMatchObject({ ok: false, code: "SEAT_SOLD" });
  });

  it("rejects unknown seats", () => {
    expect(newEngine().hold("alice", "NOPE-1", T0, HOLD_MS)).toMatchObject({ ok: false, code: "SEAT_NOT_FOUND" });
  });

  it("re-holding your own seat is a no-op success (no version bump, no extended timer)", () => {
    const engine = newEngine();
    engine.hold("alice", "FLR-A-1", T0, HOLD_MS);
    const again = engine.hold("alice", "FLR-A-1", T0 + 1000, HOLD_MS);
    expect(again.ok).toBe(true);
    expect(engine.version).toBe(1);
    expect(engine.seats.get("FLR-A-1")!.holdExpiresAt).toBe(T0 + HOLD_MS);
  });

  it("enforces max 4 holds per user", () => {
    const engine = newEngine();
    for (let i = 1; i <= 4; i++) expect(engine.hold("alice", `FLR-A-${i}`, T0, HOLD_MS).ok).toBe(true);
    expect(engine.hold("alice", "FLR-A-5", T0, HOLD_MS)).toMatchObject({ ok: false, code: "HOLD_LIMIT" });
    // Another user is unaffected.
    expect(engine.hold("bob", "FLR-A-5", T0, HOLD_MS).ok).toBe(true);
  });

  it("frees a slot in the limit once a hold expires", () => {
    const engine = newEngine();
    for (let i = 1; i <= 4; i++) engine.hold("alice", `FLR-A-${i}`, T0, HOLD_MS);
    expect(engine.hold("alice", "FLR-A-5", T0 + HOLD_MS, HOLD_MS).ok).toBe(true);
  });

  it("lets a user release their own hold but not someone else's", () => {
    const engine = newEngine();
    engine.hold("alice", "FLR-A-1", T0, HOLD_MS);
    expect(engine.release("bob", "FLR-A-1", T0)).toMatchObject({ ok: false, code: "NOT_YOUR_HOLD" });
    expect(engine.release("alice", "FLR-A-1", T0).ok).toBe(true);
    expect(engine.seats.get("FLR-A-1")!.status).toBe("open");
  });
});

describe("expiry", () => {
  it("treats an expired hold as open on read, even before the sweep runs", () => {
    const engine = newEngine();
    engine.hold("alice", "FLR-A-1", T0, HOLD_MS);
    const seat = engine.seats.get("FLR-A-1")!;
    expect(engine.effectiveStatus(seat, T0 + HOLD_MS - 1)).toBe("held");
    expect(engine.effectiveStatus(seat, T0 + HOLD_MS)).toBe("open");
    // Someone else can grab it without waiting for the alarm.
    expect(engine.hold("bob", "FLR-A-1", T0 + HOLD_MS, HOLD_MS).ok).toBe(true);
  });

  it("releaseExpired returns the released seats and bumps the version once", () => {
    const engine = newEngine();
    engine.hold("alice", "FLR-A-1", T0, HOLD_MS);
    engine.hold("bob", "FLR-A-2", T0 + 1000, HOLD_MS);
    expect(engine.nextExpiry()).toBe(T0 + HOLD_MS);

    const sweep = engine.releaseExpired(T0 + HOLD_MS);
    expect(sweep.changed.map((s) => s.id)).toEqual(["FLR-A-1"]);
    expect(engine.version).toBe(3);
    expect(engine.seats.get("FLR-A-1")!.status).toBe("open");
    expect(engine.nextExpiry()).toBe(T0 + 1000 + HOLD_MS);

    // Nothing to release => no version bump.
    expect(engine.releaseExpired(T0 + HOLD_MS).changed).toHaveLength(0);
    expect(engine.version).toBe(3);
  });
});

describe("checkout", () => {
  it("sells seats held by the user and records an order", () => {
    const engine = newEngine();
    engine.hold("alice", "FLR-A-1", T0, HOLD_MS);
    engine.hold("alice", "UPR-A-1", T0, HOLD_MS);
    const result = engine.checkout("alice", ["FLR-A-1", "UPR-A-1"], "k1", T0 + 100);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.order.totalCents).toBe(18900 + 6900);
    expect(engine.seats.get("FLR-A-1")).toMatchObject({ status: "sold", orderId: "order-1" });
    expect(engine.nextExpiry()).toBeNull();
  });

  it("rejects checkout of a seat the user doesn't hold, and sells nothing", () => {
    const engine = newEngine();
    engine.hold("alice", "FLR-A-1", T0, HOLD_MS);
    engine.hold("bob", "FLR-A-2", T0, HOLD_MS);
    const result = engine.checkout("alice", ["FLR-A-1", "FLR-A-2"], "k1", T0);
    expect(result).toMatchObject({ ok: false, code: "HOLD_INVALID" });
    expect(engine.seats.get("FLR-A-1")!.status).toBe("held");
  });

  it("rejects checkout after the hold expired", () => {
    const engine = newEngine();
    engine.hold("alice", "FLR-A-1", T0, HOLD_MS);
    expect(engine.checkout("alice", ["FLR-A-1"], "k1", T0 + HOLD_MS)).toMatchObject({
      ok: false,
      code: "HOLD_INVALID",
    });
  });

  it("rejects an empty or duplicated seat list", () => {
    const engine = newEngine();
    engine.hold("alice", "FLR-A-1", T0, HOLD_MS);
    expect(engine.checkout("alice", [], "k1", T0)).toMatchObject({ ok: false, code: "BAD_REQUEST" });
    expect(engine.checkout("alice", ["FLR-A-1", "FLR-A-1"], "k2", T0)).toMatchObject({
      ok: false,
      code: "BAD_REQUEST",
    });
  });

  it("is idempotent: same key returns the original order, no second sale", () => {
    const engine = newEngine();
    engine.hold("alice", "FLR-A-1", T0, HOLD_MS);
    const first = engine.checkout("alice", ["FLR-A-1"], "k1", T0);
    const versionAfterFirst = engine.version;
    const second = engine.checkout("alice", ["FLR-A-1"], "k1", T0 + 5);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.order.orderId).toBe(first.order.orderId);
    expect(second.replayed).toBe(true);
    expect(engine.version).toBe(versionAfterFirst);
    expect(engine.ordersByKey.size).toBe(1);
  });

  it("scopes idempotency keys per user", () => {
    const engine = newEngine();
    engine.hold("alice", "FLR-A-1", T0, HOLD_MS);
    engine.hold("bob", "FLR-A-2", T0, HOLD_MS);
    const a = engine.checkout("alice", ["FLR-A-1"], "same", T0);
    const b = engine.checkout("bob", ["FLR-A-2"], "same", T0);
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) expect(a.order.orderId).not.toBe(b.order.orderId);
  });
});

describe("best block (all or none)", () => {
  it("picks the frontmost row, centered block", () => {
    const engine = newEngine();
    const result = engine.holdBestBlock("alice", "FLR", 4, T0, HOLD_MS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 16 seats per row, center is 8.5 → seats 7-10 in row A.
    expect(result.seats.map((s) => s.id)).toEqual(["FLR-A-7", "FLR-A-8", "FLR-A-9", "FLR-A-10"]);
    expect(engine.version).toBe(1);
  });

  it("skips rows where no adjacent block exists", () => {
    const engine = newEngine();
    // Break row A into gaps of 3 by holding every 4th seat.
    for (const n of [4, 8, 12, 16]) engine.hold("bob", `FLR-A-${n}`, T0, HOLD_MS);
    const result = engine.holdBestBlock("alice", "FLR", 4, T0, HOLD_MS);
    expect(result.ok && result.seats[0].row).toBe("B");
  });

  it("holds nothing when no block exists, and suggests other sections", () => {
    const engine = newEngine();
    // Sell every other seat in the Floor so no 2 adjacent are open.
    let user = 0;
    for (const seat of [...engine.seats.values()].filter((s) => s.sectionId === "FLR" && s.number % 2 === 0)) {
      const id = `u${user++}`;
      engine.hold(id, seat.id, T0, HOLD_MS);
      engine.checkout(id, [seat.id], "k", T0);
    }
    const before = engine.version;
    const result = engine.holdBestBlock("alice", "FLR", 2, T0, HOLD_MS);
    expect(result).toMatchObject({ ok: false, code: "NO_BLOCK", suggestions: ["LWR", "UPR"] });
    expect(engine.version).toBe(before);
    expect(engine.activeHoldsFor("alice", T0)).toHaveLength(0);
  });

  it("respects the hold limit including existing holds", () => {
    const engine = newEngine();
    engine.hold("alice", "UPR-H-1", T0, HOLD_MS);
    engine.hold("alice", "UPR-H-2", T0, HOLD_MS);
    expect(engine.holdBestBlock("alice", "FLR", 3, T0, HOLD_MS)).toMatchObject({ ok: false, code: "HOLD_LIMIT" });
    expect(engine.holdBestBlock("alice", "FLR", 2, T0, HOLD_MS).ok).toBe(true);
  });

  it("validates quantity", () => {
    const engine = newEngine();
    expect(engine.holdBestBlock("alice", "FLR", 0, T0, HOLD_MS)).toMatchObject({ ok: false, code: "BAD_REQUEST" });
    expect(engine.holdBestBlock("alice", "FLR", 5, T0, HOLD_MS)).toMatchObject({ ok: false, code: "BAD_REQUEST" });
  });
});

describe("snapshot", () => {
  it("only reveals expiry and 'mine' to the holder", () => {
    const engine = newEngine();
    engine.hold("alice", "FLR-A-1", T0, HOLD_MS);
    const forAlice = engine.snapshot("alice", T0).find((s) => s.id === "FLR-A-1")!;
    const forBob = engine.snapshot("bob", T0).find((s) => s.id === "FLR-A-1")!;
    expect(forAlice).toMatchObject({ status: "held", mine: true, expiresAt: T0 + HOLD_MS });
    expect(forBob).toMatchObject({ status: "held", mine: false, expiresAt: null });
  });
});
