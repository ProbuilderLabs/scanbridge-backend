import { describe, expect, it } from "vitest";
import { createAgents } from "./registry.ts";

describe("agent registry", () => {
  it("registers the four agents from the plan, once each", () => {
    const agents = createAgents({ keeperMs: 60_000, routerMs: 15_000 });
    expect(agents.map((a) => a.name).sort()).toEqual(["intake", "keeper", "qa", "router"]);
  });
});
