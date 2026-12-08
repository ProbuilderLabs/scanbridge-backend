CREATE TYPE "public"."case_status" AS ENUM('Open', 'Claimed', 'Reported', 'Disputed', 'Paid', 'Refunded', 'Split');--> statement-breakpoint
CREATE TYPE "public"."record_status" AS ENUM('Pending', 'Active', 'Suspended');--> statement-breakpoint
CREATE TYPE "public"."urgency" AS ENUM('Routine', 'Urgent', 'Stat');--> statement-breakpoint
CREATE TABLE "agent_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agent" text NOT NULL,
	"case_id" uuid,
	"input" jsonb NOT NULL,
	"decision" text NOT NULL,
	"reason" text NOT NULL,
	"tx_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"onchain_id" bigint,
	"facility_id" uuid NOT NULL,
	"reader_id" uuid,
	"modality" integer NOT NULL,
	"urgency" "urgency" NOT NULL,
	"price" bigint NOT NULL,
	"status" "case_status" NOT NULL,
	"study_hash" text NOT NULL,
	"report_hash" text,
	"critical" boolean DEFAULT false NOT NULL,
	"claim_deadline" timestamp with time zone,
	"report_deadline" timestamp with time zone,
	"review_deadline" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cases_onchain_id_unique" UNIQUE("onchain_id")
);
--> statement-breakpoint
CREATE TABLE "chain_events" (
	"id" text PRIMARY KEY NOT NULL,
	"contract_id" text NOT NULL,
	"ledger" integer NOT NULL,
	"tx_hash" text NOT NULL,
	"topic" jsonb NOT NULL,
	"value" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "facilities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_address" text NOT NULL,
	"name" text NOT NULL,
	"country" text NOT NULL,
	"status" "record_status" DEFAULT 'Pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "facilities_account_address_unique" UNIQUE("account_address")
);
--> statement-breakpoint
CREATE TABLE "indexer_cursors" (
	"stream" text NOT NULL,
	"cursor" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "readers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_address" text NOT NULL,
	"display_name" text NOT NULL,
	"license_number" text NOT NULL,
	"modalities" integer DEFAULT 0 NOT NULL,
	"jurisdictions" text[] DEFAULT '{}' NOT NULL,
	"license_expiry" timestamp with time zone,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"status" "record_status" DEFAULT 'Pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "readers_account_address_unique" UNIQUE("account_address")
);
--> statement-breakpoint
ALTER TABLE "agent_actions" ADD CONSTRAINT "agent_actions_case_id_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."cases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cases" ADD CONSTRAINT "cases_facility_id_facilities_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cases" ADD CONSTRAINT "cases_reader_id_readers_id_fk" FOREIGN KEY ("reader_id") REFERENCES "public"."readers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_actions_case_idx" ON "agent_actions" USING btree ("case_id");--> statement-breakpoint
CREATE INDEX "cases_status_idx" ON "cases" USING btree ("status");--> statement-breakpoint
CREATE INDEX "cases_facility_idx" ON "cases" USING btree ("facility_id");--> statement-breakpoint
CREATE INDEX "chain_events_ledger_idx" ON "chain_events" USING btree ("ledger");--> statement-breakpoint
CREATE UNIQUE INDEX "indexer_cursors_stream_idx" ON "indexer_cursors" USING btree ("stream");