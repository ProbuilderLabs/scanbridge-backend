// Two kinds of tables live here:
//
// - Projections of onchain state (facilities, readers, cases, offers), keyed by
//   Stellar address or onchain case id and written only by the indexer from
//   contract events. The contracts stay the source of truth; these tables can
//   be dropped and rebuilt by replaying events.
// - Offchain state (profiles, studies, agent actions) written by the API and
//   the agents.
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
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

const tz = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => tz("created_at").notNull().defaultNow();
const updatedAt = () => tz("updated_at").notNull().defaultNow();
/** Token amounts in the token's smallest unit (USDC has 7 decimals). */
const amount = (name: string) => bigint(name, { mode: "bigint" });

// ---- projections --------------------------------------------------------

export const facilities = pgTable("facilities", {
  accountAddress: text("account_address").primaryKey(),
  country: text("country").notNull(),
  status: recordStatus("status").notNull().default("Pending"),
  verifiedBy: text("verified_by"),
  suspendReason: text("suspend_reason"),
  /** Offchain profile, filled in during onboarding. */
  name: text("name"),
  registeredAt: tz("registered_at").notNull(),
  updatedAt: updatedAt(),
});

export const readers = pgTable("readers", {
  accountAddress: text("account_address").primaryKey(),
  status: recordStatus("status").notNull().default("Pending"),
  available: boolean("available").notNull().default(false),
  /** Bit flags, see `Modality` in @scanbridge/shared. */
  modalities: integer("modalities").notNull().default(0),
  licenseExpiry: tz("license_expiry"),
  verifiedBy: text("verified_by"),
  suspendReason: text("suspend_reason"),
  completed: integer("completed").notNull().default(0),
  claimExpired: integer("claim_expired").notNull().default(0),
  disputesLost: integer("disputes_lost").notNull().default(0),
  disputesWon: integer("disputes_won").notNull().default(0),
  /** Offchain profile, filled in during onboarding. */
  displayName: text("display_name"),
  timezone: text("timezone").notNull().default("UTC"),
  registeredAt: tz("registered_at").notNull(),
  updatedAt: updatedAt(),
});

export const cases = pgTable(
  "cases",
  {
    id: bigint("id", { mode: "bigint" }).primaryKey(),
    facilityAddress: text("facility_address").notNull(),
    readerAddress: text("reader_address"),
    modality: integer("modality").notNull(),
    jurisdiction: text("jurisdiction").notNull(),
    urgency: urgency("urgency").notNull(),
    price: amount("price").notNull(),
    status: caseStatus("status").notNull(),
    /** Mirrors the contract: claim by, report by or review ends, by status. */
    deadline: tz("deadline"),
    reportHash: text("report_hash"),
    disputeReasonHash: text("dispute_reason_hash"),
    readerAmount: amount("reader_amount"),
    facilityRefund: amount("facility_refund"),
    fee: amount("fee"),
    openedAt: tz("opened_at").notNull(),
    settledAt: tz("settled_at"),
    /** The transaction that paid out or refunded the case. */
    settledTx: text("settled_tx"),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("cases_status_deadline_idx").on(t.status, t.deadline),
    index("cases_facility_idx").on(t.facilityAddress),
    index("cases_reader_idx").on(t.readerAddress),
  ],
);

export const offers = pgTable(
  "offers",
  {
    caseId: bigint("case_id", { mode: "bigint" }).notNull(),
    readerAddress: text("reader_address").notNull(),
    until: tz("until").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.caseId, t.readerAddress] })],
);

// ---- offchain -----------------------------------------------------------

export const studies = pgTable(
  "studies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    facilityAddress: text("facility_address").notNull(),
    /** Set once the intake agent has opened the case onchain. */
    caseId: bigint("case_id", { mode: "bigint" }).unique(),
    studyHash: text("study_hash").notNull().unique(),
    objectKey: text("object_key").notNull(),
    /** Per study data key, wrapped by the master key. */
    dataKeyWrapped: text("data_key_wrapped").notNull(),
    manifest: jsonb("manifest").notNull(),
    /** Region and clinical question for the reader, sealed with the study's data key. */
    briefSealed: text("brief_sealed"),
    deletedAt: tz("deleted_at"),
    createdAt: createdAt(),
  },
  (t) => [index("studies_facility_idx").on(t.facilityAddress)],
);

/**
 * Resumable uploads (tus) of single deidentified files, before they become a
 * study. Each chunk is sealed with the upload's own data key and stored as a
 * separate object, listed in `parts` in order. Rows expire after a day.
 */
export const uploads = pgTable(
  "uploads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    facilityAddress: text("facility_address").notNull(),
    length: bigint("length", { mode: "number" }).notNull(),
    offset: bigint("offset", { mode: "number" }).notNull().default(0),
    parts: jsonb("parts").$type<{ key: string; bytes: number }[]>().notNull().default([]),
    dataKeyWrapped: text("data_key_wrapped").notNull(),
    expiresAt: tz("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("uploads_facility_idx").on(t.facilityAddress)],
);

/**
 * Signed reports, sealed with the study's data key. Their canonical hash is
 * what the reader puts onchain with `submit_report`, so the facility can
 * check the text it reads is the text the reader signed.
 */
export const reports = pgTable("reports", {
  caseId: bigint("case_id", { mode: "bigint" }).primaryKey(),
  readerAddress: text("reader_address").notNull(),
  reportHash: text("report_hash").notNull(),
  bodySealed: text("body_sealed").notNull(),
  critical: boolean("critical").notNull().default(false),
  /** When the facility confirmed it has acted on a critical finding, and who did. */
  acknowledgedAt: tz("acknowledged_at"),
  acknowledgedBy: text("acknowledged_by"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const agentActions = pgTable(
  "agent_actions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agent: text("agent").notNull(),
    caseId: bigint("case_id", { mode: "bigint" }),
    input: jsonb("input").notNull(),
    decision: text("decision").notNull(),
    reason: text("reason").notNull(),
    txHash: text("tx_hash"),
    createdAt: createdAt(),
  },
  (t) => [index("agent_actions_case_idx").on(t.caseId)],
);

/** Web Push (VAPID) subscriptions registered by signed-in readers for offer alerts. */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    readerAddress: text("reader_address").notNull(),
    endpoint: text("endpoint").notNull().unique(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("push_subscriptions_reader_idx").on(t.readerAddress)],
);

// ---- indexer bookkeeping ------------------------------------------------

export const chainEvents = pgTable(
  "chain_events",
  {
    /** RPC event id, unique per event. Inserting it is what makes replay safe. */
    id: text("id").primaryKey(),
    contractId: text("contract_id").notNull(),
    name: text("name"),
    ledger: integer("ledger").notNull(),
    ledgerClosedAt: tz("ledger_closed_at").notNull(),
    txHash: text("tx_hash").notNull(),
    /** Base64 XDR, as returned by RPC. */
    topic: jsonb("topic").notNull(),
    value: text("value").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("chain_events_ledger_idx").on(t.ledger)],
);

export const indexerCursors = pgTable("indexer_cursors", {
  stream: text("stream").primaryKey(),
  cursor: text("cursor").notNull(),
  /** Latest ledger seen, for lag reporting. */
  ledger: integer("ledger").notNull(),
  updatedAt: updatedAt(),
});
