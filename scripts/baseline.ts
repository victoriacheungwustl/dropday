/**
 * Baseline throughput of the local stack, to put load-test numbers in context.
 * Fires N requests at a path with C in flight and prints req/s.
 *
 *   npx tsx scripts/baseline.ts [path] [requests] [concurrency] [base]
 *
 * e.g. compare a route that never touches a Durable Object (/api/nothing-here)
 * with one that does a DO round trip (/api/events/load-test/queue/status).
 */
const [path = "/api/nothing-here", requests = "4000", concurrency = "256", base = "http://localhost:8787"] = process.argv.slice(2);
const total = Number(requests);
let sent = 0;
const started = performance.now();

async function worker() {
  while (sent++ < total) {
    const res = await fetch(base + path, { headers: { "X-User-Id": "baseline-user-0001" } });
    await res.text();
  }
}

await Promise.all(Array.from({ length: Number(concurrency) }, worker));
const seconds = (performance.now() - started) / 1000;
console.log(`${path}: ${total} requests, ${concurrency} in flight -> ${Math.round(total / seconds)} req/s`);

export {};
