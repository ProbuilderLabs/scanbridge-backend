import { describe, expect, it } from "vitest";
import { toJson } from "./json.ts";

describe("toJson", () => {
  it("turns bigints and dates into strings, deeply", () => {
    expect(
      toJson({ id: 1n, at: new Date("2026-12-08T00:00:00Z"), list: [2n, { n: 3n }], ok: true }),
    ).toEqual({ id: "1", at: "2026-12-08T00:00:00.000Z", list: ["2", { n: "3" }], ok: true });
  });

  it("keeps null and plain values", () => {
    expect(toJson({ a: null, b: "x", c: 4 })).toEqual({ a: null, b: "x", c: 4 });
  });
});
