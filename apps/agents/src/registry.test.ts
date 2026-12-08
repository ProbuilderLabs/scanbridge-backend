import { describe, expect, it } from "vitest";
import { agents } from "./registry.ts";

describe("agent registry", () => {
  it("registers the four agents from the plan, once each", () => {
    expect(agents.map((a) => a.name).sort()).toEqual(["intake", "keeper", "qa", "router"]);
  });
});
