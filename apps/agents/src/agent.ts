import type { Db } from "@scanbridge/db";
import type { casesClient, registryClient } from "@scanbridge/stellar";
import type { Logger } from "pino";
import type { PushSender } from "./push.ts";

export interface AgentContext {
  logger: Logger;
  db: Db;
  /** The agent wallet's address; it holds the router role on the cases contract. */
  agentAddress: string;
  cases: ReturnType<typeof casesClient>;
  registry: ReturnType<typeof registryClient>;
  /** Optional VAPID Web Push sender; omitted when VAPID keys are not configured. */
  pushSender?: PushSender | undefined;
}

export interface Agent {
  name: "router" | "keeper" | "qa";
  /** What wakes the agent up, in plain words. */
  trigger: string;
  start(ctx: AgentContext): Promise<void>;
  stop(): Promise<void>;
}
