import { baseEnvSchema, loadEnv } from "@scanbridge/shared";
import { pino } from "pino";
import { agents } from "./registry.ts";

const env = loadEnv(baseEnvSchema);
const logger = pino({ level: env.LOG_LEVEL });

for (const agent of agents) {
  await agent.start({ logger: logger.child({ agent: agent.name }) });
}
logger.info({ agents: agents.map((a) => a.name) }, "agents started");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    logger.info({ signal }, "stopping agents");
    await Promise.all(agents.map((a) => a.stop()));
    process.exit(0);
  });
}
