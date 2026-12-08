import { type Db, schema } from "@scanbridge/db";
import { CASE_STATUSES, type CaseStatus, isTerminalStatus } from "@scanbridge/shared";
import { decodeEvent, eventName, type RpcEvent } from "@scanbridge/stellar";
import { eq, inArray, sql } from "drizzle-orm";
import { type Change, project } from "./project.ts";

const { cases, chainEvents, facilities, indexerCursors, offers, readers } = schema;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface Cursor {
  cursor: string;
  ledger: number;
}

export interface IngestResult {
  /** Events seen for the first time. */
  stored: number;
  /** Of those, events that changed a projection. */
  projected: number;
  /** Known events that could not be decoded; stored raw, not projected. */
  failed: { id: string; error: string }[];
}

const now = () => new Date();

async function apply(tx: Tx, change: Change): Promise<void> {
  switch (change.kind) {
    case "facility.insert":
      await tx
        .insert(facilities)
        .values({
          accountAddress: change.address,
          country: change.country,
          registeredAt: change.registeredAt,
        })
        .onConflictDoNothing();
      return;
    case "facility.update":
      await tx
        .update(facilities)
        .set({ ...change.patch, updatedAt: now() })
        .where(eq(facilities.accountAddress, change.address));
      return;
    case "reader.insert":
      await tx
        .insert(readers)
        .values({ accountAddress: change.address, registeredAt: change.registeredAt })
        .onConflictDoNothing();
      return;
    case "reader.update":
      await tx
        .update(readers)
        .set({ ...change.patch, updatedAt: now() })
        .where(eq(readers.accountAddress, change.address));
      return;
    case "reader.count": {
      const column = readers[change.stat];
      await tx
        .update(readers)
        .set({ [change.stat]: sql`${column} + 1`, updatedAt: now() })
        .where(eq(readers.accountAddress, change.address));
      return;
    }
    case "case.insert": {
      const { kind: _, ...row } = change;
      await tx
        .insert(cases)
        .values({ ...row, status: "Open" })
        .onConflictDoNothing();
      return;
    }
    case "case.update":
      await tx
        .update(cases)
        .set({ ...change.patch, updatedAt: now() })
        .where(eq(cases.id, change.id));
      return;
    case "offers.replace":
      await tx.delete(offers).where(eq(offers.caseId, change.caseId));
      await tx
        .insert(offers)
        .values(
          change.readers.map((readerAddress) => ({
            caseId: change.caseId,
            readerAddress,
            until: change.until,
          })),
        )
        .onConflictDoNothing();
      return;
    case "offers.clear":
      await tx.delete(offers).where(eq(offers.caseId, change.caseId));
      return;
  }
}

export function createStore(db: Db) {
  return {
    async getCursor(stream: string): Promise<Cursor | null> {
      const [row] = await db
        .select({ cursor: indexerCursors.cursor, ledger: indexerCursors.ledger })
        .from(indexerCursors)
        .where(eq(indexerCursors.stream, stream));
      return row ?? null;
    },

    /**
     * Stores a page of events, updates the projections and moves the cursor,
     * all in one transaction. Events already stored are skipped, so a page can
     * be ingested again after a crash without double counting.
     */
    async ingest(stream: string, events: readonly RpcEvent[], next: Cursor): Promise<IngestResult> {
      return db.transaction(async (tx) => {
        const result: IngestResult = { stored: 0, projected: 0, failed: [] };
        for (const event of events) {
          const name = safeName(event);
          const inserted = await tx
            .insert(chainEvents)
            .values({
              id: event.id,
              contractId: event.contractId,
              name,
              ledger: event.ledger,
              ledgerClosedAt: new Date(event.ledgerClosedAt),
              txHash: event.txHash,
              topic: event.topic,
              value: event.value,
            })
            .onConflictDoNothing()
            .returning({ id: chainEvents.id });
          if (inserted.length === 0) continue;
          result.stored += 1;

          let decoded: ReturnType<typeof decodeEvent>;
          try {
            decoded = decodeEvent(event);
          } catch (error) {
            result.failed.push({ id: event.id, error: String(error) });
            continue;
          }
          if (!decoded) continue;
          for (const change of project(decoded, {
            at: new Date(event.ledgerClosedAt),
            txHash: event.txHash,
          })) {
            await apply(tx, change);
          }
          result.projected += 1;
        }
        await tx
          .insert(indexerCursors)
          .values({ stream, ...next })
          .onConflictDoUpdate({
            target: indexerCursors.stream,
            set: { ...next, updatedAt: now() },
          });
        return result;
      });
    },

    async listNonTerminalCases(): Promise<
      { id: bigint; status: CaseStatus; readerAddress: string | null; price: bigint }[]
    > {
      const activeStatuses = CASE_STATUSES.filter((status) => !isTerminalStatus(status));
      return db
        .select({
          id: cases.id,
          status: cases.status,
          readerAddress: cases.readerAddress,
          price: cases.price,
        })
        .from(cases)
        .where(inArray(cases.status, activeStatuses));
    },

    async updateCaseProjection(
      id: bigint,
      patch: Partial<{ status: CaseStatus; readerAddress: string | null; price: bigint }>,
    ): Promise<void> {
      await db
        .update(cases)
        .set({ ...patch, updatedAt: now() })
        .where(eq(cases.id, id));
    },
  };
}

function safeName(event: RpcEvent): string | null {
  try {
    return eventName(event);
  } catch {
    return null;
  }
}

export type Store = ReturnType<typeof createStore>;
