import { type Db, schema } from "@scanbridge/db";
import { and, asc, inArray, lt } from "drizzle-orm";
import { type CaseSnapshot, KEPT_STATUSES } from "./agents/keeper.ts";

const { cases } = schema;

/** Cases whose deadline has passed, oldest first, from the indexer projection. */
export async function findOverdueCases(db: Db, now: Date, limit = 50): Promise<CaseSnapshot[]> {
  return db
    .select({ id: cases.id, status: cases.status, deadline: cases.deadline })
    .from(cases)
    .where(and(inArray(cases.status, KEPT_STATUSES), lt(cases.deadline, now)))
    .orderBy(asc(cases.deadline))
    .limit(limit);
}
