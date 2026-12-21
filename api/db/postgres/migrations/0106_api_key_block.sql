ALTER TABLE "api_credentials" ADD COLUMN "blocked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "api_credentials" ADD COLUMN "block_reason_code" text;--> statement-breakpoint
ALTER TABLE "api_credentials" ADD COLUMN "block_note" text;--> statement-breakpoint
ALTER TABLE "api_credentials" ADD CONSTRAINT "api_credentials_block" CHECK (("api_credentials"."blocked_at" is null) = ("api_credentials"."block_reason_code" is null));