import type { Logger } from "pino";

export interface AgentContext {
  logger: Logger;
}

export interface Agent {
  name: "intake" | "router" | "keeper" | "qa";
  /** What wakes the agent up, in plain words. */
  trigger: string;
  start(ctx: AgentContext): Promise<void>;
  stop(): Promise<void>;
}
