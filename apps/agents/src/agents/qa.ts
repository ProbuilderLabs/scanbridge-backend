import type { Agent } from "../agent.ts";

export const qaAgent: Agent = {
  name: "qa",
  trigger: "report submitted: check completeness and page the facility on critical findings",
  async start({ logger }) {
    logger.info("qa registered; implementation arrives in milestone 2");
  },
  async stop() {},
};
