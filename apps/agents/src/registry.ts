import type { Agent } from "./agent.ts";
import { createKeeperAgent } from "./agents/keeper.ts";
import { qaAgent } from "./agents/qa.ts";
import { createRouterAgent } from "./agents/router.ts";

export interface AgentIntervals {
  keeperMs: number;
  routerMs: number;
}

export function createAgents(intervals: AgentIntervals): readonly Agent[] {
  return [createRouterAgent(intervals.routerMs), createKeeperAgent(intervals.keeperMs), qaAgent];
}
