ALTER TABLE "license_usage" ADD COLUMN "refused_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "license_usage" ADD COLUMN "last_refused_at" timestamp with time zone;