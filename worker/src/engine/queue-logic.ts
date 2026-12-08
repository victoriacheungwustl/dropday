/** Pure helpers for the waiting room (unit-tested separately from the Durable Object). */

/** Fisher–Yates shuffle using crypto randomness, so the on-sale lottery can't be predicted. */
export function shuffle<T>(items: T[], random: () => number = cryptoRandom): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function cryptoRandom(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0] / 2 ** 32;
}

/**
 * Rough wait estimate. Uses the measured admission rate when we have one.
 * Otherwise assumes the average shopper uses half their admission window,
 * which gives maxActive / (window / 2) admissions per second.
 * It's an estimate, so the UI says "about".
 */
export function estimateWaitSeconds(
  position: number,
  measuredPerSec: number,
  maxActive: number,
  admissionMs: number,
): number {
  const fallbackPerSec = maxActive / (admissionMs / 2 / 1000);
  const perSec = measuredPerSec > 0 ? measuredPerSec : fallbackPerSec;
  return Math.max(1, Math.ceil(position / perSec));
}
