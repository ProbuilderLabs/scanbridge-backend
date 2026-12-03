/**
 * Read endpoints over the indexer's projections. Everything here is public
 * onchain data, so these routes need no sign in; offchain profile fields are
 * added once accounts land.
 */
import { type Db, schema } from "@scanbridge/db";
import { CASE_STATUSES } from "@scanbridge/shared";
import { and, desc, eq, gt, inArray, lt, type SQL, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { toJson } from "../json.ts";

const { cases, facilities, offers, readers } = schema;

const address = z.string().regex(/^[GC][A-Z2-7]{55}$/, "not a Stellar address");
const caseId = z
  .string()
  .regex(/^\d{1,19}$/, "not a case id")
  .transform((s) => BigInt(s));

/** Statuses whose price is still locked in the escrow. */
const HELD = ["Open", "Claimed", "Reported", "Disputed"] as const;

const listQuery = z.object({
  /** One status or several, comma separated: `Paid,Refunded,Split`. */
  status: z
    .string()
    .transform((s) => s.split(","))
    .pipe(z.array(z.enum(CASE_STATUSES)).min(1))
    .optional(),
  facility: address.optional(),
  reader: address.optional(),
  /** Return cases with a smaller id than this, for paging back. */
  before: caseId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const earningsQuery = z.object({
  /** Return payouts settled before this case's payout, for paging back. */
  before: caseId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/** Statuses where a reader holds the case and its price is still in escrow. */
const IN_PROGRESS = ["Claimed", "Reported", "Disputed"] as const;

function invalid(error: z.ZodError) {
  return { error: "invalid_request", issues: error.issues.map((i) => i.message) };
}

export function chainRoutes(db: Db) {
  const app = new Hono();

  app.get("/cases", async (c) => {
    const parsed = listQuery.safeParse(c.req.query());
    if (!parsed.success) return c.json(invalid(parsed.error), 400);
    const q = parsed.data;
    const filters: (SQL | undefined)[] = [
      q.status ? inArray(cases.status, q.status) : undefined,
      q.facility ? eq(cases.facilityAddress, q.facility) : undefined,
      q.reader ? eq(cases.readerAddress, q.reader) : undefined,
      q.before ? lt(cases.id, q.before) : undefined,
    ];
    const rows = await db
      .select()
      .from(cases)
      .where(and(...filters))
      .orderBy(desc(cases.id))
      .limit(q.limit);
    const last = rows.at(-1);
    return c.json({
      cases: toJson(rows),
      next: rows.length === q.limit && last ? last.id.toString() : null,
    });
  });

  app.get("/cases/:id", async (c) => {
    const id = caseId.safeParse(c.req.param("id"));
    if (!id.success) return c.json(invalid(id.error), 400);
    const [row] = await db.select().from(cases).where(eq(cases.id, id.data));
    if (!row) return c.json({ error: "not_found" }, 404);
    const shortlist = await db
      .select({ reader: offers.readerAddress, until: offers.until })
      .from(offers)
      .where(eq(offers.caseId, id.data));
    return c.json({ case: toJson(row), offers: toJson(shortlist) });
  });

  app.get("/readers/:address", async (c) => {
    const a = address.safeParse(c.req.param("address"));
    if (!a.success) return c.json(invalid(a.error), 400);
    const [row] = await db.select().from(readers).where(eq(readers.accountAddress, a.data));
    if (!row) return c.json({ error: "not_found" }, 404);
    return c.json({ reader: toJson(row) });
  });

  /** The reader's inbox: cases they are shortlisted for right now. */
  app.get("/readers/:address/offers", async (c) => {
    const a = address.safeParse(c.req.param("address"));
    if (!a.success) return c.json(invalid(a.error), 400);
    const rows = await db
      .select({
        caseId: cases.id,
        modality: cases.modality,
        jurisdiction: cases.jurisdiction,
        urgency: cases.urgency,
        price: cases.price,
        claimBy: cases.deadline,
        until: offers.until,
      })
      .from(offers)
      .innerJoin(cases, eq(cases.id, offers.caseId))
      .where(
        and(
          eq(offers.readerAddress, a.data),
          gt(offers.until, new Date()),
          eq(cases.status, "Open"),
        ),
      )
      .orderBy(offers.until);
    return c.json({ offers: toJson(rows) });
  });

  app.get("/facilities/:address", async (c) => {
    const a = address.safeParse(c.req.param("address"));
    if (!a.success) return c.json(invalid(a.error), 400);
    const [row] = await db.select().from(facilities).where(eq(facilities.accountAddress, a.data));
    if (!row) return c.json({ error: "not_found" }, 404);
    return c.json({ facility: toJson(row) });
  });

  /** Case counts per status and the amount still in escrow, for the facility's dashboard. */
  app.get("/facilities/:address/summary", async (c) => {
    const a = address.safeParse(c.req.param("address"));
    if (!a.success) return c.json(invalid(a.error), 400);
    const rows = await db
      .select({
        status: cases.status,
        count: sql<number>`count(*)::int`,
        total: sql<string>`sum(${cases.price})::text`,
      })
      .from(cases)
      .where(eq(cases.facilityAddress, a.data))
      .groupBy(cases.status);
    const counts = Object.fromEntries(CASE_STATUSES.map((s) => [s, 0]));
    let held = 0n;
    for (const row of rows) {
      counts[row.status] = row.count;
      if ((HELD as readonly string[]).includes(row.status)) held += BigInt(row.total);
    }
    return c.json({ counts, held: held.toString() });
  });

  /**
   * What a reader has been paid, month by month, what is still in escrow on
   * cases they hold, and each payout with the transaction that made it.
   */
  app.get("/readers/:address/earnings", async (c) => {
    const a = address.safeParse(c.req.param("address"));
    if (!a.success) return c.json(invalid(a.error), 400);
    const q = earningsQuery.safeParse(c.req.query());
    if (!q.success) return c.json(invalid(q.error), 400);
    const { before, limit } = q.data;

    const paidOut = and(
      eq(cases.readerAddress, a.data),
      inArray(cases.status, ["Paid", "Split"]),
      gt(cases.readerAmount, 0n),
    );
    const month = sql<string>`to_char(${cases.settledAt} at time zone 'UTC', 'YYYY-MM')`;
    const [[paid], months, held, payouts] = await Promise.all([
      db
        .select({
          total: sql<string>`coalesce(sum(${cases.readerAmount}), 0)::text`,
          cases: sql<number>`count(*)::int`,
        })
        .from(cases)
        .where(paidOut),
      db
        .select({
          month,
          total: sql<string>`sum(${cases.readerAmount})::text`,
          cases: sql<number>`count(*)::int`,
        })
        .from(cases)
        .where(
          and(
            paidOut,
            sql`${cases.settledAt} >= date_trunc('month', now() at time zone 'UTC') at time zone 'UTC' - interval '11 months'`,
          ),
        )
        .groupBy(month)
        .orderBy(month),
      db
        .select({
          status: cases.status,
          count: sql<number>`count(*)::int`,
          gross: sql<string>`sum(${cases.price})::text`,
        })
        .from(cases)
        .where(and(eq(cases.readerAddress, a.data), inArray(cases.status, [...IN_PROGRESS])))
        .groupBy(cases.status),
      db
        .select({
          caseId: cases.id,
          modality: cases.modality,
          urgency: cases.urgency,
          status: cases.status,
          price: cases.price,
          readerAmount: cases.readerAmount,
          settledAt: cases.settledAt,
          settledTx: cases.settledTx,
        })
        .from(cases)
        .where(
          and(
            paidOut,
            before === undefined
              ? undefined
              : sql`(${cases.settledAt}, ${cases.id}) < (select settled_at, id from cases where id = ${before})`,
          ),
        )
        .orderBy(desc(cases.settledAt), desc(cases.id))
        .limit(limit),
    ]);

    const inProgress = Object.fromEntries(
      IN_PROGRESS.map((s) => [s, { count: 0, gross: "0" }]),
    ) as Record<(typeof IN_PROGRESS)[number], { count: number; gross: string }>;
    for (const row of held) {
      inProgress[row.status as (typeof IN_PROGRESS)[number]] = {
        count: row.count,
        gross: row.gross,
      };
    }
    return c.json({
      paid: paid ?? { total: "0", cases: 0 },
      months,
      inProgress,
      payouts: toJson(payouts),
    });
  });

  /** Public network figures for the landing page. */
  app.get("/stats", async (c) => {
    const settled = inArray(cases.status, ["Paid", "Split"]);
    const [[read], [specialists]] = await Promise.all([
      db
        .select({
          count: sql<number>`count(*)::int`,
          paid: sql<string>`coalesce(sum(${cases.readerAmount}), 0)::text`,
          medianSeconds: sql<
            number | null
          >`percentile_cont(0.5) within group (order by extract(epoch from ${cases.settledAt} - ${cases.openedAt}))`,
        })
        .from(cases)
        .where(settled),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(readers)
        .where(eq(readers.status, "Active")),
    ]);
    c.header("Cache-Control", "public, max-age=60");
    return c.json({
      casesRead: read?.count ?? 0,
      paidToReaders: read?.paid ?? "0",
      medianTurnaroundSeconds:
        read?.medianSeconds == null ? null : Math.round(Number(read.medianSeconds)),
      verifiedReaders: specialists?.count ?? 0,
    });
  });

  return app;
}
