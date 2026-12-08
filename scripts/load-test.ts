/**
 * Load test: many simulated buyers rush the same seats at the same instant.
 *
 *   npx tsx scripts/load-test.ts --users 1000 [--base http://localhost:8787] [--concurrency 256] [--write]
 *
 * Phases
 *   1. Setup:  reset a dedicated event; every user joins the line before on-sale and
 *              waits to be admitted (maxActive = users so everyone gets in).
 *   2. Rush:   all users are released by one shared promise at the same moment. Each one wants
 *              1–4 seats, tries random seats until it has them (or gives up), then checks out.
 *              10% of users double-submit checkout with the same idempotency key.
 *   3. Verify: pull the InventoryDO's own audit and assert
 *              - zero seats sold twice
 *              - every sold seat belongs to exactly one order (and vice versa)
 *              - no seat was successfully held by two users
 *              - double-submitted checkouts produced one order
 *
 * --write appends this run's summary to docs/LOAD_TEST_RESULTS.md (--fresh starts the file over).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, platform, release } from "node:os";

// ---------------------------------------------------------------- config

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const BASE = arg("base", "http://localhost:8787");
const USERS = Number(arg("users", "1000"));
const CONCURRENCY = Number(arg("concurrency", "256"));
const EVENT = arg("event", "load-test");
const WRITE = process.argv.includes("--write");
const ADMIN_HEADERS = { "X-Admin-Password": process.env.ADMIN_PASSWORD ?? "admin" }; // matches .dev.vars.example
const MAX_ATTEMPTS_PER_USER = 8;
const DOUBLE_SUBMIT_RATE = 0.1;

// ---------------------------------------------------------------- http + metrics

/** Caps in-flight requests so the client machine doesn't become the bottleneck. */
class Semaphore {
  private waiting: (() => void)[] = [];
  constructor(private available: number) {}
  async acquire() {
    if (this.available > 0) {
      this.available--;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }
  release() {
    const next = this.waiting.shift();
    if (next) next();
    else this.available++;
  }
}
const gate = new Semaphore(CONCURRENCY);

type Kind = "join" | "status" | "hold" | "checkout";
const latencies: Record<Kind, number[]> = { join: [], status: [], hold: [], checkout: [] };
let rushRequests = 0;
let inRush = false;
let transportErrors = 0;

async function call(kind: Kind, method: string, path: string, userId: string, token?: string, body?: unknown) {
  await gate.acquire();
  const started = performance.now();
  try {
    const res = await fetch(`${BASE}/api${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-User-Id": userId,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json()) as any;
    latencies[kind].push(performance.now() - started);
    if (inRush) rushRequests++;
    return { status: res.status, data };
  } catch (err) {
    transportErrors++;
    return { status: 0, data: { code: "TRANSPORT", message: String(err) } };
  } finally {
    gate.release();
  }
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- simulation

interface UserResult {
  userId: string;
  heldSeats: string[];
  holdAttempts: number;
  holdRejections: Record<string, number>;
  orderIds: string[];
  checkoutFailures: number;
  doubleSubmitted: boolean;
}

async function main() {
  console.log(`DropDay load test → ${BASE}  users=${USERS}  concurrency=${CONCURRENCY}\n`);

  // ---- phase 1: setup ----
  const reset = await fetch(`${BASE}/api/admin/events/${EVENT}/reset`, {
    method: "POST",
    headers: ADMIN_HEADERS,
    body: JSON.stringify({ onSaleInSec: 5, maxActive: USERS, name: "Load Test" }),
  });
  if (!reset.ok) throw new Error(`reset failed: ${reset.status}`);

  const userIds = Array.from({ length: USERS }, (_, i) => `load-${String(i).padStart(5, "0")}-${Math.random().toString(36).slice(2, 8)}`);
  const setupStart = performance.now();
  await Promise.all(userIds.map((u) => call("join", "POST", `/events/${EVENT}/queue/join`, u)));
  console.log(`setup: ${USERS} users joined the line before on-sale in ${((performance.now() - setupStart) / 1000).toFixed(1)}s`);

  const tokens = new Map<string, string>();
  const positions: number[] = [];
  await Promise.all(
    userIds.map(async (u) => {
      for (let i = 0; i < 200; i++) {
        const { data } = await call("status", "GET", `/events/${EVENT}/queue/status`, u);
        if (data.state === "admitted") {
          tokens.set(u, data.token);
          return;
        }
        if (data.state === "waiting") positions.push(data.position);
        await sleep(400 + Math.random() * 400);
      }
    }),
  );
  if (tokens.size !== USERS) throw new Error(`only ${tokens.size}/${USERS} users were admitted`);
  console.log(`setup: all ${USERS} users admitted via the lottery\n`);

  // ---- phase 2: the rush ----
  const seatIds = await allSeatIds(userIds[0], tokens.get(userIds[0])!);
  let release!: () => void;
  const startingGun = new Promise<void>((r) => (release = r));

  const results = userIds.map((userId) => simulateUser(userId, tokens.get(userId)!, seatIds, startingGun));
  console.log(`rush: releasing ${USERS} users at once…`);
  inRush = true;
  const rushStart = performance.now();
  release();
  const users = await Promise.all(results);
  const rushMs = performance.now() - rushStart;
  inRush = false;

  // ---- phase 3: verify against the source of truth ----
  const audit = (await (await fetch(`${BASE}/api/admin/events/${EVENT}/audit`, { headers: ADMIN_HEADERS })).json()) as {
    seats: { id: string; status: string; orderId: string | null }[];
    orders: { orderId: string; seatIds: string[] }[];
  };
  const checks = verify(users, audit);

  // ---- summary ----
  const holdsOk = users.reduce((n, u) => n + u.heldSeats.length, 0);
  const holdAttempts = users.reduce((n, u) => n + u.holdAttempts, 0);
  const rejections: Record<string, number> = {};
  for (const u of users) for (const [code, n] of Object.entries(u.holdRejections)) rejections[code] = (rejections[code] ?? 0) + n;
  const rejected = Object.values(rejections).reduce((a, b) => a + b, 0);
  const clientOrders = new Set(users.flatMap((u) => u.orderIds));
  const sold = audit.seats.filter((s) => s.status === "sold").length;
  const rushLatencies = [...latencies.hold, ...latencies.checkout];
  const rows: [string, string][] = [
    ["Simulated users", USERS.toLocaleString()],
    ["Client concurrency cap (in-flight requests)", String(CONCURRENCY)],
    ["Seats in venue", String(audit.seats.length)],
    ["Hold attempts", holdAttempts.toLocaleString()],
    ["Successful holds", holdsOk.toLocaleString()],
    ["Rejected holds", `${rejected.toLocaleString()} (${Object.entries(rejections).map(([c, n]) => `${c}: ${n}`).join(", ") || "none"})`],
    ["Checkout requests (incl. double-submits)", latencies.checkout.length.toLocaleString()],
    ["Users who double-submitted checkout", String(users.filter((u) => u.doubleSubmitted).length)],
    ["Orders created (server)", audit.orders.length.toLocaleString()],
    ["Distinct order ids seen by clients", clientOrders.size.toLocaleString()],
    ["Seats sold", `${sold} / ${audit.seats.length}`],
    ["Rush duration", `${(rushMs / 1000).toFixed(2)} s`],
    ["Rush requests", rushRequests.toLocaleString()],
    ["Throughput", `${(rushRequests / (rushMs / 1000)).toFixed(0)} req/s`],
    ["Latency p50 / p95 / p99 (hold + checkout)", `${fmt(percentile(rushLatencies, 50))} / ${fmt(percentile(rushLatencies, 95))} / ${fmt(percentile(rushLatencies, 99))}`],
    ["Hold latency p50 / p95", `${fmt(percentile(latencies.hold, 50))} / ${fmt(percentile(latencies.hold, 95))}`],
    ["Checkout latency p50 / p95", `${fmt(percentile(latencies.checkout, 50))} / ${fmt(percentile(latencies.checkout, 95))}`],
    ["Queue status latency p50 / p95 (setup phase)", `${fmt(percentile(latencies.status, 50))} / ${fmt(percentile(latencies.status, 95))}`],
    ["Transport errors", String(transportErrors)],
  ];

  console.log("\n" + rows.map(([k, v]) => `${k.padEnd(46)} ${v}`).join("\n"));
  console.log("\nInvariants:");
  for (const c of checks) console.log(`  ${c.pass ? "PASS" : "FAIL"}  ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
  const allPass = checks.every((c) => c.pass);
  console.log(allPass ? "\nALL INVARIANTS HOLD ✅" : "\nINVARIANT VIOLATION ❌");

  if (WRITE) writeResults(rows, checks, allPass);
  process.exit(allPass ? 0 : 1);
}

async function allSeatIds(userId: string, token: string): Promise<string[]> {
  const res = await fetch(`${BASE}/api/events/${EVENT}/seats`, { headers: { "X-User-Id": userId, Authorization: `Bearer ${token}` } });
  const data = (await res.json()) as { seats: { id: string }[] };
  return data.seats.map((s) => s.id);
}

async function simulateUser(userId: string, token: string, seatIds: string[], startingGun: Promise<void>): Promise<UserResult> {
  const result: UserResult = { userId, heldSeats: [], holdAttempts: 0, holdRejections: {}, orderIds: [], checkoutFailures: 0, doubleSubmitted: false };
  const want = 1 + Math.floor(Math.random() * 4);
  await startingGun;

  for (let attempt = 0; attempt < MAX_ATTEMPTS_PER_USER && result.heldSeats.length < want; attempt++) {
    const seatId = seatIds[Math.floor(Math.random() * seatIds.length)];
    if (result.heldSeats.includes(seatId)) continue;
    result.holdAttempts++;
    const { status, data } = await call("hold", "POST", `/events/${EVENT}/holds`, userId, token, { seatId });
    if (status === 200) result.heldSeats.push(seatId);
    else result.holdRejections[data.code ?? `HTTP_${status}`] = (result.holdRejections[data.code ?? `HTTP_${status}`] ?? 0) + 1;
  }
  if (result.heldSeats.length === 0) return result;

  const body = { seatIds: result.heldSeats, idempotencyKey: `${userId}-attempt-1` };
  result.doubleSubmitted = Math.random() < DOUBLE_SUBMIT_RATE;
  const submits = result.doubleSubmitted ? 2 : 1;
  const responses = await Promise.all(
    Array.from({ length: submits }, () => call("checkout", "POST", `/events/${EVENT}/checkout`, userId, token, body)),
  );
  for (const r of responses) {
    if (r.status === 200) result.orderIds.push(r.data.order.orderId);
    else result.checkoutFailures++;
  }
  return result;
}

interface Check {
  name: string;
  pass: boolean;
  detail?: string;
}

function verify(
  users: UserResult[],
  audit: { seats: { id: string; status: string; orderId: string | null }[]; orders: { orderId: string; seatIds: string[] }[] },
): Check[] {
  const checks: Check[] = [];

  // 1. Zero seats sold twice: no seat id appears in more than one order.
  const seatToOrders = new Map<string, string[]>();
  for (const order of audit.orders) for (const id of order.seatIds) seatToOrders.set(id, [...(seatToOrders.get(id) ?? []), order.orderId]);
  const doubleSold = [...seatToOrders.entries()].filter(([, orders]) => orders.length > 1);
  checks.push({ name: "Zero seats sold twice", pass: doubleSold.length === 0, detail: doubleSold.length ? `${doubleSold.length} seats in multiple orders` : undefined });

  // 2. Every sold seat has exactly one order, and that order points back at it.
  const soldSeats = audit.seats.filter((s) => s.status === "sold");
  const orphanSold = soldSeats.filter((s) => (seatToOrders.get(s.id)?.length ?? 0) !== 1 || seatToOrders.get(s.id)![0] !== s.orderId);
  const orderedButNotSold = [...seatToOrders.keys()].filter((id) => audit.seats.find((s) => s.id === id)?.status !== "sold");
  checks.push({
    name: "Every sold seat has exactly one order (and every ordered seat is sold)",
    pass: orphanSold.length === 0 && orderedButNotSold.length === 0,
    detail: `${soldSeats.length} sold seats checked`,
  });

  // 3. No seat was successfully held by two different users during the rush.
  const holders = new Map<string, string>();
  let doubleHeld = 0;
  for (const u of users) {
    for (const id of u.heldSeats) {
      if (holders.has(id) && holders.get(id) !== u.userId) doubleHeld++;
      holders.set(id, u.userId);
    }
  }
  checks.push({ name: "No seat successfully held by two users", pass: doubleHeld === 0, detail: doubleHeld ? `${doubleHeld} conflicts` : undefined });

  // 4. Double-submitted checkouts returned the same order id; client and server agree on orders.
  const dupes = users.filter((u) => u.doubleSubmitted && u.orderIds.length === 2);
  const idempotencyBroken = dupes.filter((u) => u.orderIds[0] !== u.orderIds[1]);
  checks.push({
    name: "Double-submitted checkouts created one order each (idempotency)",
    pass: idempotencyBroken.length === 0,
    detail: `${dupes.length} double-submits, ${idempotencyBroken.length} produced two orders`,
  });
  const clientOrders = new Set(users.flatMap((u) => u.orderIds));
  const serverOrders = new Set(audit.orders.map((o) => o.orderId));
  const agree = clientOrders.size === serverOrders.size && [...clientOrders].every((id) => serverOrders.has(id));
  checks.push({ name: "Orders seen by clients == orders recorded by server", pass: agree, detail: `${clientOrders.size} vs ${serverOrders.size}` });

  // 5. Every user who held seats got an order (holds were fresh, so checkout should never fail).
  const failedCheckouts = users.reduce((n, u) => n + u.checkoutFailures, 0);
  checks.push({ name: "No checkout failed for a user with valid holds", pass: failedCheckouts === 0, detail: failedCheckouts ? `${failedCheckouts} failed` : undefined });
  return checks;
}

function fmt(ms: number): string {
  return `${ms.toFixed(0)} ms`;
}

function writeResults(rows: [string, string][], checks: Check[], allPass: boolean) {
  const file = new URL("../docs/LOAD_TEST_RESULTS.md", import.meta.url);
  const header = `# Load test results

Generated by \`scripts/load-test.ts --write\`. Each section is one real run, appended by the script.
Nothing here was edited by hand.

**Environment for all runs:** local \`wrangler dev\` (one workerd process) and the load generator on the
same machine: ${platform()} ${release()}, ${cpus().length} CPU cores (${cpus()[0]?.model ?? "unknown"}), Node ${process.version}.
That means these numbers measure the *logic* under contention on a laptop, not Cloudflare's production network.
`;
  const section = `
## Run: ${USERS.toLocaleString()} users (${new Date().toISOString()})

Command: \`npx tsx scripts/load-test.ts ${process.argv.slice(2).join(" ")}\`

| Metric | Value |
|---|---|
${rows.map(([k, v]) => `| ${k} | ${v} |`).join("\n")}

| Invariant | Result |
|---|---|
${checks.map((c) => `| ${c.name} | ${c.pass ? "✅ PASS" : "❌ FAIL"}${c.detail ? ` (${c.detail})` : ""} |`).join("\n")}

**${allPass ? "All invariants held." : "INVARIANT VIOLATION."}**
`;
  const fresh = process.argv.includes("--fresh") || !existsSync(file);
  writeFileSync(file, (fresh ? header : readFileSync(file, "utf8")) + section);
  console.log("\nAppended results to docs/LOAD_TEST_RESULTS.md");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
