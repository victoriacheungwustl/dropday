/**
 * End-to-end smoke test against a running `wrangler dev` (default http://localhost:8787).
 * Walks the whole flow with two users and checks every rule the brief cares about.
 *
 *   npx tsx scripts/smoke-test.ts [baseUrl]
 */
import assert from "node:assert/strict";

const BASE = process.argv[2] ?? "http://localhost:8787";
const EVENT = "smoke-test";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "admin"; // matches .dev.vars.example
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api(method: string, path: string, userId?: string, token?: string, body?: unknown) {
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(userId ? { "X-User-Id": userId } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(path.startsWith("/admin") ? { "X-Admin-Password": ADMIN_PASSWORD } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json()) as any };
}

function step(name: string) {
  console.log(`✓ ${name}`);
}

async function admit(userId: string): Promise<string> {
  await api("POST", `/events/${EVENT}/queue/join`, userId);
  for (let i = 0; i < 20; i++) {
    const { data } = await api("GET", `/events/${EVENT}/queue/status`, userId);
    if (data.state === "admitted") return data.token;
    await sleep(500);
  }
  throw new Error(`${userId} was never admitted`);
}

async function main() {
  const locked = await fetch(`${BASE}/api/admin/events/${EVENT}/stats`);
  assert.equal(locked.status, 401);
  step("admin API rejects requests without the password -> 401");

  await api("POST", `/admin/events/${EVENT}/reset`, undefined, undefined, { onSaleInSec: 0, maxActive: 10, demoMode: true });
  step("event reset (demo mode, on sale now)");

  const alice = "smoke-alice-0001";
  const bob = "smoke-bob-00000001";

  // Hold without admission is rejected.
  let r = await api("POST", `/events/${EVENT}/holds`, alice, "bogus", { seatId: "FLR-A-1" });
  assert.equal(r.status, 401);
  step("hold without a valid admission token -> 401");

  const aliceToken = await admit(alice);
  const bobToken = await admit(bob);
  step("both users admitted from the queue");

  // Bob opens the live seat map.
  const wsUrl = `${BASE.replace("http", "ws")}/api/events/${EVENT}/ws?userId=${bob}&token=${encodeURIComponent(bobToken)}`;
  const ws = new WebSocket(wsUrl);
  const messages: any[] = [];
  ws.onmessage = (e) => messages.push(JSON.parse(String(e.data)));
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  await sleep(200);
  assert.equal(messages[0]?.type, "snapshot");
  assert.equal(messages[0].seats.length, 468);
  const startVersion = messages[0].version;
  step(`websocket snapshot received (468 seats, version ${startVersion})`);

  r = await api("POST", `/events/${EVENT}/holds`, alice, aliceToken, { seatId: "FLR-A-1" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.expiresAt - Date.now() <= 60_000 + 1000, "demo mode should give a 60s hold");
  step("alice holds FLR-A-1 (60s demo hold)");

  await sleep(200);
  const diff = messages.find((m) => m.type === "diff" && m.changes.some((c: any) => c.id === "FLR-A-1"));
  assert.ok(diff, "bob should receive a diff");
  assert.equal(diff.version, startVersion + 1);
  assert.deepEqual(diff.changes[0], { id: "FLR-A-1", status: "held", mine: false, expiresAt: null });
  step("bob's seat map got the diff (held, not mine, no holder id leaked)");

  r = await api("POST", `/events/${EVENT}/holds`, bob, bobToken, { seatId: "FLR-A-1" });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, "SEAT_HELD");
  step("bob can't hold alice's seat -> 409 SEAT_HELD");

  for (const n of [2, 3, 4]) {
    r = await api("POST", `/events/${EVENT}/holds`, alice, aliceToken, { seatId: `FLR-A-${n}` });
    assert.equal(r.status, 200);
  }
  r = await api("POST", `/events/${EVENT}/holds`, alice, aliceToken, { seatId: "FLR-A-5" });
  assert.equal(r.data.code, "HOLD_LIMIT");
  step("max 4 holds per user enforced");

  r = await api("DELETE", `/events/${EVENT}/holds/FLR-A-4`, alice, aliceToken);
  assert.equal(r.status, 200);
  step("alice released FLR-A-4");

  const key = `smoke-${Date.now()}`;
  const seatIds = ["FLR-A-1", "FLR-A-2", "FLR-A-3"];
  // Double-click: two identical checkout requests at the same time.
  const [c1, c2] = await Promise.all([
    api("POST", `/events/${EVENT}/checkout`, alice, aliceToken, { seatIds, idempotencyKey: key }),
    api("POST", `/events/${EVENT}/checkout`, alice, aliceToken, { seatIds, idempotencyKey: key }),
  ]);
  assert.equal(c1.status, 200);
  assert.equal(c2.status, 200);
  assert.equal(c1.data.order.orderId, c2.data.order.orderId);
  assert.equal(c1.data.order.totalCents, 3 * 18900);
  step(`double-submitted checkout created ONE order (${c1.data.order.orderId.slice(0, 8)}…)`);

  r = await api("GET", `/events/${EVENT}/orders/${c1.data.order.orderId}`, alice);
  assert.equal(r.status, 200);
  step("order can be fetched for the confirmation page");

  r = await api("POST", `/events/${EVENT}/holds/best`, bob, bobToken, { sectionId: "FLR", quantity: 4 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.seatIds, ["FLR-A-7", "FLR-A-8", "FLR-A-9", "FLR-A-10"]);
  step(`best 4 seats for bob: ${r.data.seatIds.join(", ")}`);

  // D1 is written by the DO alarm shortly after checkout.
  let stats: any;
  for (let i = 0; i < 20; i++) {
    stats = (await api("GET", `/admin/events/${EVENT}/stats`)).data;
    if (stats.d1Orders === 1) break;
    await sleep(250);
  }
  assert.equal(stats.d1Orders, 1);
  assert.equal(stats.inventory.sold, 3);
  assert.equal(stats.inventory.held, 4);
  step("order replicated to D1 by the alarm; admin stats correct (3 sold, 4 held)");

  ws.close();
  console.log("\nAll smoke checks passed.");
}

main().catch((err) => {
  console.error("\nSMOKE TEST FAILED:", err);
  process.exit(1);
});
