import { CasesErrorCode } from "@scanbridge/shared";
import { ContractCallError } from "@scanbridge/stellar";
import type { Agent } from "../agent.ts";
import type { OfferPushPayload, PushSendResult, PushSubscriptionRecord } from "../push.ts";
import {
  type AgentActionRecord,
  type CaseToRoute,
  deletePushSubscription,
  findCandidates,
  findCasesToRoute,
  findPushSubscriptions,
  hasDecision,
  previouslyOffered,
  recordAgentAction,
} from "../queries.ts";
import { every } from "../schedule.ts";
import { type Candidate, OFFER_SIZE, offerUntil, type Ranked, rank } from "./ranking.ts";

export interface RouterPushDeps {
  findSubscriptions(readers: readonly string[]): Promise<PushSubscriptionRecord[]>;
  send(subscription: PushSubscriptionRecord, payload: OfferPushPayload): Promise<PushSendResult>;
  drop(endpoint: string): Promise<void>;
}

export interface RouterDeps {
  findCases(now: Date): Promise<CaseToRoute[]>;
  previouslyOffered(caseId: bigint): Promise<string[]>;
  findCandidates(c: CaseToRoute, now: Date, exclude: string[]): Promise<Candidate[]>;
  /** The registry's own eligibility check, which includes jurisdiction. */
  isEligible(reader: string, modality: number, jurisdiction: string): Promise<boolean>;
  offer(caseId: bigint, readers: string[], until: Date): Promise<{ hash: string }>;
  hasDecision(caseId: bigint, decision: string): Promise<boolean>;
  record(action: AgentActionRecord): Promise<void>;
  /** Optional Web Push dispatcher for notifying shortlisted readers. */
  push?: RouterPushDeps | undefined;
  now(): Date;
}

export interface RouterReport {
  offered: number;
  waiting: number;
  failed: number;
}

/** Onchain checks per case at most, so one case cannot stall the pass. */
const MAX_CHECKS_PER_OFFER_SLOT = 3;

async function pick(deps: RouterDeps, c: CaseToRoute, ranked: Ranked[]): Promise<Ranked[]> {
  const want = OFFER_SIZE[c.urgency];
  const picked: Ranked[] = [];
  for (const candidate of ranked.slice(0, want * MAX_CHECKS_PER_OFFER_SLOT)) {
    if (picked.length === want) break;
    if (await deps.isEligible(candidate.address, c.modality, c.jurisdiction)) {
      picked.push(candidate);
    }
  }
  return picked;
}

/** Logs a no op decision once per case, not on every pass. */
async function noteOnce(deps: RouterDeps, c: CaseToRoute, decision: string, reason: string) {
  if (await deps.hasDecision(c.id, decision)) return;
  await deps.record({ agent: "router", caseId: c.id, input: {}, decision, reason });
}

/**
 * One router pass: every open case without a live shortlist gets the next
 * best eligible readers, sized by urgency. When the shortlist lapses the case
 * stays open to every eligible reader, and the next pass tries new names.
 */
export async function runRouter(deps: RouterDeps): Promise<RouterReport> {
  const now = deps.now();
  const report: RouterReport = { offered: 0, waiting: 0, failed: 0 };

  for (const c of await deps.findCases(now)) {
    const tried = await deps.previouslyOffered(c.id);
    const ranked = rank(await deps.findCandidates(c, now, tried), now);
    const picked = await pick(deps, c, ranked);

    if (picked.length === 0) {
      report.waiting += 1;
      if (tried.length === 0) {
        await noteOnce(deps, c, "no_candidates", "no eligible reader is available right now");
      } else {
        await noteOnce(
          deps,
          c,
          "exhausted",
          "every eligible reader has been offered the case; it stays open to all of them",
        );
      }
      continue;
    }

    const readers = picked.map((p) => p.address);
    const until = offerUntil(now, c.deadline);
    const input = { urgency: c.urgency, readers, until: until.toISOString(), ranking: picked };
    try {
      const { hash } = await deps.offer(c.id, readers, until);
      report.offered += 1;
      await deps.record({
        agent: "router",
        caseId: c.id,
        input,
        decision: "offer",
        reason: `top ${readers.length} of ${ranked.length} candidates for a ${c.urgency} case`,
        txHash: hash,
      });
      if (deps.push) {
        const subs = await deps.push.findSubscriptions(readers);
        const payload: OfferPushPayload = { modality: c.modality, urgency: c.urgency };
        for (const sub of subs) {
          try {
            const outcome = await deps.push.send(sub, payload);
            if (outcome === "gone") {
              await deps.push.drop(sub.endpoint);
            }
          } catch {
            // Delivery errors never roll back an already-landed onchain offer.
          }
        }
      }
    } catch (error) {
      const claimed =
        error instanceof ContractCallError && error.code === CasesErrorCode.WrongStatus;
      if (!claimed) report.failed += 1;
      await deps.record({
        agent: "router",
        caseId: c.id,
        input,
        decision: claimed ? "skip" : "error",
        reason: claimed ? "the case was claimed before the offer landed" : String(error),
      });
    }
  }
  return report;
}

export function createRouterAgent(intervalMs: number): Agent {
  let loop: ReturnType<typeof every> | undefined;
  return {
    name: "router",
    trigger: "on a timer: shortlist the best eligible readers for open cases",
    async start({ logger, db, cases, registry, agentAddress, pushSender }) {
      const push = pushSender
        ? {
            findSubscriptions: (readers: readonly string[]) => findPushSubscriptions(db, readers),
            send: pushSender,
            drop: (endpoint: string) => deletePushSubscription(db, endpoint),
          }
        : undefined;
      loop = every(
        intervalMs,
        async () => {
          const report = await runRouter({
            findCases: (now) => findCasesToRoute(db, now),
            previouslyOffered: (caseId) => previouslyOffered(db, caseId),
            findCandidates: (c, now, exclude) => findCandidates(db, c, now, exclude),
            isEligible: (reader, modality, jurisdiction) =>
              registry.isEligible(reader, modality, jurisdiction),
            offer: (caseId, readers, until) => cases.offer(agentAddress, caseId, readers, until),
            hasDecision: (caseId, decision) => hasDecision(db, "router", caseId, decision),
            record: (action) => recordAgentAction(db, action),
            push,
            now: () => new Date(),
          });
          if (report.offered + report.failed > 0) logger.info(report, "router pass");
        },
        (error) => logger.error({ err: error }, "router pass failed"),
      );
    },
    async stop() {
      await loop?.stop();
    },
  };
}
