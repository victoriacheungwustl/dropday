import { describe, expect, it } from "vitest";
import { estimateWaitSeconds, shuffle } from "../src/engine/queue-logic";

describe("shuffle", () => {
  it("returns a permutation without mutating the input", () => {
    const input = Array.from({ length: 100 }, (_, i) => i);
    const out = shuffle(input);
    expect(out).toHaveLength(100);
    expect([...out].sort((a, b) => a - b)).toEqual(input);
    expect(input[0]).toBe(0);
  });

  it("is roughly uniform: each item lands first about equally often", () => {
    const firsts = new Map<string, number>();
    for (let i = 0; i < 6000; i++) {
      const first = shuffle(["a", "b", "c"])[0];
      firsts.set(first, (firsts.get(first) ?? 0) + 1);
    }
    for (const count of firsts.values()) expect(count).toBeGreaterThan(1700);
  });
});

describe("estimateWaitSeconds", () => {
  it("uses the measured rate when available", () => {
    expect(estimateWaitSeconds(100, 2, 100, 600_000)).toBe(50);
  });
  it("falls back to maxActive / half-window", () => {
    // 100 users per 300s = 1/3 per sec -> position 10 waits 30s
    expect(estimateWaitSeconds(10, 0, 100, 600_000)).toBe(30);
  });
});
