CREATE TABLE "reports" (
	"case_id" bigint PRIMARY KEY NOT NULL,
	"reader_address" text NOT NULL,
	"report_hash" text NOT NULL,
	"body_sealed" text NOT NULL,
	"critical" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
