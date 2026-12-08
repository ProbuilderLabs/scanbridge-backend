import { type Db, schema } from "@scanbridge/db";
import type { Urgency } from "@scanbridge/shared";
import { and, asc, eq, gt, inArray, lt, ne, notInArray, sql } from "drizzle-orm";
import { type CaseSnapshot, KEPT_STATUSES } from "./agents/keeper.ts";
import type { Candidate } from "./agents/ranking.ts";

const { agentActions, cases, offers, pushSubscriptions, readers } = schema;

/** Cases whose deadline has passed, oldest first, from the indexer projection. */
export async function findOverdueCases(db: Db, now: Date, limit = 50): Promise<CaseSnapshot[]> {
  return db
    .select({ id: cases.id, status: cases.status, deadline: cases.deadline })
    .from(cases)
    .where(and(inArray(cases.status, KEPT_STATUSES), lt(cases.deadline, now)))
    .orderBy(asc(cases.deadline))
    .limit(limit);
}

export interface AgentActionRecord {
  agent: string;
  caseId: bigint | null;
  input: unknown;
  decision: string;
  reason: string;
  txHash?: string | null;
}

/** Appends to the audit trail every agent decision goes into. */
export async function recordAgentAction(db: Db, action: AgentActionRecord): Promise<void> {
  await db.insert(schema.agentActions).values({ ...action, txHash: action.txHash ?? null });
}

export interface CaseToRoute {
  id: bigint;
  facilityAddress: string;
  modality: number;
  jurisdiction: string;
  urgency: Urgency;
  /** Claim deadline. */
  deadline: Date;
}

/** Open cases still inside their claim window with no live shortlist. */
export async function findCasesToRoute(db: Db, now: Date, limit = 20): Promise<CaseToRoute[]> {
  const liveOffer = db
    .select({ one: sql`1` })
    .from(offers)
    .where(and(eq(offers.caseId, cases.id), gt(offers.until, now)));
  const rows = await db
    .select({
      id: cases.id,
      facilityAddress: cases.facilityAddress,
      modality: cases.modality,
      jurisdiction: cases.jurisdiction,
      urgency: cases.urgency,
      deadline: cases.deadline,
    })
    .from(cases)
    .where(and(eq(cases.status, "Open"), gt(cases.deadline, now), sql`not exists ${liveOffer}`))
    // STAT first, then oldest.
    .orderBy(
      sql`case ${cases.urgency} when 'Stat' then 0 when 'Urgent' then 1 else 2 end`,
      asc(cases.openedAt),
    )
    .limit(limit);
  return rows.map((r) => ({ ...r, deadline: r.deadline as Date }));
}

/**
 * Readers who look eligible from the projection: active, available, licence
 * valid, verified for the modality, not the facility itself and not already
 * tried. Jurisdiction is not projected, so the router confirms each pick with
 * the registry's `is_eligible` before offering.
 */
export async function findCandidates(
  db: Db,
  c: Pick<CaseToRoute, "facilityAddress" | "modality">,
  now: Date,
  exclude: readonly string[] = [],
): Promise<Candidate[]> {
  const activeCases = sql<number>`(
    select count(*)::int from ${cases}
    where ${cases.readerAddress} = ${readers.accountAddress} and ${cases.status} = 'Claimed'
  )`;
  return db
    .select({
      address: readers.accountAddress,
      completed: readers.completed,
      claimExpired: readers.claimExpired,
      disputesLost: readers.disputesLost,
      disputesWon: readers.disputesWon,
      activeCases,
      timezone: readers.timezone,
    })
    .from(readers)
    .where(
      and(
        eq(readers.status, "Active"),
        eq(readers.available, true),
        gt(readers.licenseExpiry, now),
        sql`(${readers.modalities} & ${c.modality}) <> 0`,
        ne(readers.accountAddress, c.facilityAddress),
        exclude.length > 0 ? notInArray(readers.accountAddress, [...exclude]) : undefined,
      ),
    );
}

/** Readers the router has already offered this case to, in any round. */
export async function previouslyOffered(db: Db, caseId: bigint): Promise<string[]> {
  const rows = await db
    .select({ input: agentActions.input })
    .from(agentActions)
    .where(
      and(
        eq(agentActions.agent, "router"),
        eq(agentActions.caseId, caseId),
        eq(agentActions.decision, "offer"),
      ),
    );
  return [...new Set(rows.flatMap((r) => (r.input as { readers?: string[] }).readers ?? []))];
}

/** Whether an agent already logged `decision` for a case, to avoid repeats. */
export async function hasDecision(
  db: Db,
  agent: string,
  caseId: bigint,
  decision: string,
): Promise<boolean> {
  const [row] = await db
    .select({ one: sql`1` })
    .from(agentActions)
    .where(
      and(
        eq(agentActions.agent, agent),
        eq(agentActions.caseId, caseId),
        eq(agentActions.decision, decision),
      ),
    )
    .limit(1);
  return Boolean(row);
}

/** Stored push subscriptions for a set of reader addresses. */
export async function findPushSubscriptions(db: Db, readerAddresses: readonly string[]) {
  if (readerAddresses.length === 0) return [];
  return db
    .select({
      endpoint: pushSubscriptions.endpoint,
      p256dh: pushSubscriptions.p256dh,
      auth: pushSubscriptions.auth,
    })
    .from(pushSubscriptions)
    .where(inArray(pushSubscriptions.readerAddress, [...readerAddresses]));
}

/** Drops an expired or revoked push subscription reported as gone by the push service. */
export async function deletePushSubscription(db: Db, endpoint: string): Promise<void> {
  await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
}
