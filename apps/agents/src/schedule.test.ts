import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { every } from "./schedule.ts";

describe("every", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs at once, then after each interval", async () => {
    let runs = 0;
    const loop = every(
      1_000,
      async () => {
        runs += 1;
      },
      () => {},
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toBe(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(runs).toBe(4);
    await loop.stop();
  });

  it("never overlaps a slow run", async () => {
    let active = 0;
    let maxActive = 0;
    const loop = every(
      100,
      async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        active -= 1;
      },
      () => {},
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(maxActive).toBe(1);
    // stop waits for the run in flight to finish.
    const stopping = loop.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    await stopping;
  });

  it("reports errors and keeps going", async () => {
    const errors: unknown[] = [];
    let runs = 0;
    const loop = every(
      10,
      async () => {
        runs += 1;
        throw new Error("boom");
      },
      (e) => errors.push(e),
    );
    await vi.advanceTimersByTimeAsync(25);
    expect(runs).toBe(3);
    expect(errors).toHaveLength(3);
    await loop.stop();
  });

  it("stops scheduling after stop", async () => {
    let runs = 0;
    const loop = every(
      10,
      async () => {
        runs += 1;
      },
      () => {},
    );
    await vi.advanceTimersByTimeAsync(0);
    await loop.stop();
    await vi.advanceTimersByTimeAsync(100);
    expect(runs).toBe(1);
  });
});
