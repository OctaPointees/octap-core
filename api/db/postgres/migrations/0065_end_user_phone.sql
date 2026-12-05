ALTER TABLE "end_users" ADD COLUMN "phone_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "end_users" ADD COLUMN "phone_consent_at" timestamp with time zone;