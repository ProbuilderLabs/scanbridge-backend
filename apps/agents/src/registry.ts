import type { Agent } from "./agent.ts";
import { intakeAgent } from "./agents/intake.ts";
import { keeperAgent } from "./agents/keeper.ts";
import { qaAgent } from "./agents/qa.ts";
import { routerAgent } from "./agents/router.ts";

export const agents: readonly Agent[] = [intakeAgent, routerAgent, keeperAgent, qaAgent];
