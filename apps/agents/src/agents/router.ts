import type { Agent } from "../agent.ts";

export const routerAgent: Agent = {
  name: "router",
  trigger: "case opened or claim expired: rank eligible specialists and send offers",
  async start({ logger }) {
    logger.info("router registered; implementation arrives in milestone 2");
  },
  async stop() {},
};
