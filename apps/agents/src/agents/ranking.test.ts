import { describe, expect, it } from "vitest";
import { type Candidate, offerUntil, rank, score } from "./ranking.ts";

// 13:00 in Lagos (UTC+1), 03:00 the next day in Auckland (UTC+13).
const at = new Date("2026-12-08T12:00:00Z");

const base: Candidate = {
  address: "GA",
  completed: 0,
  claimExpired: 0,
  disputesLost: 0,
  disputesWon: 0,
  activeCases: 0,
  timezone: "Africa/Lagos",
};

describe("score", () => {
  it("starts new readers in the middle", () => {
    expect(score(base, at)).toEqual({
      address: "GA",
      score: 0.8,
      parts: { reliability: 0.5, quality: 1, load: 1, daytime: 1 },
    });
  });

  it("rewards finished cases and punishes missed deadlines", () => {
    const steady = score({ ...base, completed: 20 }, at);
    const flaky = score({ ...base, completed: 10, claimExpired: 10 }, at);
    expect(steady.parts.reliability).toBeGreaterThan(0.9);
    expect(flaky.parts.reliability).toBe(0.5);
    expect(steady.score).toBeGreaterThan(flaky.score);
  });

  it("punishes lost disputes and spreads load", () => {
    expect(score({ ...base, completed: 8, disputesLost: 2 }, at).parts.quality).toBe(0.833);
    expect(score({ ...base, activeCases: 3 }, at).parts.load).toBe(0.25);
  });

  it("prefers readers for whom it is daytime", () => {
    expect(score({ ...base, timezone: "Pacific/Auckland" }, at).parts.daytime).toBe(0.5);
    expect(score({ ...base, timezone: "Africa/Lagos" }, at).parts.daytime).toBe(1);
  });

  it("falls back to UTC for unknown time zones", () => {
    expect(score({ ...base, timezone: "Mars/Olympus" }, at).parts.daytime).toBe(1);
  });
});

describe("rank", () => {
  it("orders best first and breaks ties by address", () => {
    const ranked = rank(
      [
        { ...base, address: "GC" },
        { ...base, address: "GB", completed: 30 },
        { ...base, address: "GA" },
      ],
      at,
    );
    expect(ranked.map((r) => r.address)).toEqual(["GB", "GA", "GC"]);
  });
});

describe("offerUntil", () => {
  it("is fifteen minutes out, capped at the claim deadline", () => {
    expect(offerUntil(at, new Date("2026-12-09T00:00:00Z"))).toEqual(
      new Date("2026-12-08T12:15:00Z"),
    );
    expect(offerUntil(at, new Date("2026-12-08T12:05:00Z"))).toEqual(
      new Date("2026-12-08T12:05:00Z"),
    );
  });
});
