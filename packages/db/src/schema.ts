// Offchain state. Onchain data (cases, readers) is a projection rebuilt by the
// indexer from contract events; the contracts stay the source of truth.
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const caseStatus = pgEnum("case_status", [
  "Open",
  "Claimed",
  "Reported",
  "Disputed",
  "Paid",
  "Refunded",
  "Split",
]);
export const urgency = pgEnum("urgency", ["Routine", "Urgent", "Stat"]);
export const recordStatus = pgEnum("record_status", ["Pending", "Active", "Suspended"]);

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const facilities = pgTable("facilities", {
  id: uuid("id").primaryKey().defaultRandom(),
  accountAddress: text("account_address").notNull().unique(),
  name: text("name").notNull(),
  country: text("country").notNull(),
  status: recordStatus("status").notNull().default("Pending"),
  createdAt: createdAt(),
});

export const readers = pgTable("readers", {
  id: uuid("id").primaryKey().defaultRandom(),
  accountAddress: text("account_address").notNull().unique(),
  displayName: text("display_name").notNull(),
  licenseNumber: text("license_number").notNull(),
  modalities: integer("modalities").notNull().default(0),
  jurisdictions: text("jurisdictions").array().notNull().default([]),
  licenseExpiry: timestamp("license_expiry", { withTimezone: true }),
  timezone: text("timezone").notNull().default("UTC"),
  status: recordStatus("status").notNull().default("Pending"),
  createdAt: createdAt(),
});

export const cases = pgTable(
  "cases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    onchainId: bigint("onchain_id", { mode: "bigint" }).unique(),
    facilityId: uuid("facility_id")
      .notNull()
      .references(() => facilities.id),
    readerId: uuid("reader_id").references(() => readers.id),
    modality: integer("modality").notNull(),
    urgency: urgency("urgency").notNull(),
    /** USDC in stroops (7 decimals). */
    price: bigint("price", { mode: "bigint" }).notNull(),
    status: caseStatus("status").notNull(),
    studyHash: text("study_hash").notNull(),
    reportHash: text("report_hash"),
    critical: boolean("critical").notNull().default(false),
    claimDeadline: timestamp("claim_deadline", { withTimezone: true }),
    reportDeadline: timestamp("report_deadline", { withTimezone: true }),
    reviewDeadline: timestamp("review_deadline", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("cases_status_idx").on(t.status), index("cases_facility_idx").on(t.facilityId)],
);

export const agentActions = pgTable(
  "agent_actions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agent: text("agent").notNull(),
    caseId: uuid("case_id").references(() => cases.id),
    input: jsonb("input").notNull(),
    decision: text("decision").notNull(),
    reason: text("reason").notNull(),
    txHash: text("tx_hash"),
    createdAt: createdAt(),
  },
  (t) => [index("agent_actions_case_idx").on(t.caseId)],
);

export const chainEvents = pgTable(
  "chain_events",
  {
    /** RPC event id, unique per event. */
    id: text("id").primaryKey(),
    contractId: text("contract_id").notNull(),
    ledger: integer("ledger").notNull(),
    txHash: text("tx_hash").notNull(),
    topic: jsonb("topic").notNull(),
    value: text("value").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("chain_events_ledger_idx").on(t.ledger)],
);

export const indexerCursors = pgTable(
  "indexer_cursors",
  {
    stream: text("stream").notNull(),
    cursor: text("cursor").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("indexer_cursors_stream_idx").on(t.stream)],
);
