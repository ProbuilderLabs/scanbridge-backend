CREATE TYPE "public"."case_status" AS ENUM('Open', 'Claimed', 'Reported', 'Disputed', 'Paid', 'Refunded', 'Split');--> statement-breakpoint
CREATE TYPE "public"."record_status" AS ENUM('Pending', 'Active', 'Suspended');--> statement-breakpoint
CREATE TYPE "public"."urgency" AS ENUM('Routine', 'Urgent', 'Stat');--> statement-breakpoint
CREATE TABLE "agent_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agent" text NOT NULL,
	"case_id" bigint,
	"input" jsonb NOT NULL,
	"decision" text NOT NULL,
	"reason" text NOT NULL,
	"tx_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cases" (
	"id" bigint PRIMARY KEY NOT NULL,
	"facility_address" text NOT NULL,
	"reader_address" text,
	"modality" integer NOT NULL,
	"jurisdiction" text NOT NULL,
	"urgency" "urgency" NOT NULL,
	"price" bigint NOT NULL,
	"status" "case_status" NOT NULL,
	"deadline" timestamp with time zone,
	"report_hash" text,
	"dispute_reason_hash" text,
	"reader_amount" bigint,
	"facility_refund" bigint,
	"fee" bigint,
	"opened_at" timestamp with time zone NOT NULL,
	"settled_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chain_events" (
	"id" text PRIMARY KEY NOT NULL,
	"contract_id" text NOT NULL,
	"name" text,
	"ledger" integer NOT NULL,
	"ledger_closed_at" timestamp with time zone NOT NULL,
	"tx_hash" text NOT NULL,
	"topic" jsonb NOT NULL,
	"value" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "facilities" (
	"account_address" text PRIMARY KEY NOT NULL,
	"country" text NOT NULL,
	"status" "record_status" DEFAULT 'Pending' NOT NULL,
	"verified_by" text,
	"suspend_reason" text,
	"name" text,
	"registered_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "indexer_cursors" (
	"stream" text PRIMARY KEY NOT NULL,
	"cursor" text NOT NULL,
	"ledger" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "offers" (
	"case_id" bigint NOT NULL,
	"reader_address" text NOT NULL,
	"until" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "offers_case_id_reader_address_pk" PRIMARY KEY("case_id","reader_address")
);
--> statement-breakpoint
CREATE TABLE "readers" (
	"account_address" text PRIMARY KEY NOT NULL,
	"status" "record_status" DEFAULT 'Pending' NOT NULL,
	"available" boolean DEFAULT false NOT NULL,
	"modalities" integer DEFAULT 0 NOT NULL,
	"license_expiry" timestamp with time zone,
	"verified_by" text,
	"suspend_reason" text,
	"completed" integer DEFAULT 0 NOT NULL,
	"claim_expired" integer DEFAULT 0 NOT NULL,
	"disputes_lost" integer DEFAULT 0 NOT NULL,
	"disputes_won" integer DEFAULT 0 NOT NULL,
	"display_name" text,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"registered_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "studies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"facility_address" text NOT NULL,
	"case_id" bigint,
	"study_hash" text NOT NULL,
	"object_key" text NOT NULL,
	"data_key_wrapped" text NOT NULL,
	"manifest" jsonb NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studies_case_id_unique" UNIQUE("case_id"),
	CONSTRAINT "studies_study_hash_unique" UNIQUE("study_hash")
);
--> statement-breakpoint
CREATE INDEX "agent_actions_case_idx" ON "agent_actions" USING btree ("case_id");--> statement-breakpoint
CREATE INDEX "cases_status_deadline_idx" ON "cases" USING btree ("status","deadline");--> statement-breakpoint
CREATE INDEX "cases_facility_idx" ON "cases" USING btree ("facility_address");--> statement-breakpoint
CREATE INDEX "cases_reader_idx" ON "cases" USING btree ("reader_address");--> statement-breakpoint
CREATE INDEX "chain_events_ledger_idx" ON "chain_events" USING btree ("ledger");--> statement-breakpoint
CREATE INDEX "studies_facility_idx" ON "studies" USING btree ("facility_address");