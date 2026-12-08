import type { Agent } from "../agent.ts";

export const intakeAgent: Agent = {
  name: "intake",
  trigger: "upload completed: check, encrypt and store the study, then open the case",
  async start({ logger }) {
    logger.info("intake registered; implementation arrives in milestone 2");
  },
  async stop() {},
};
