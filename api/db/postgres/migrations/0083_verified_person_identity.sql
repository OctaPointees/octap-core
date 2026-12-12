ALTER TABLE "system_users" ADD COLUMN "identity_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "system_users" ADD COLUMN "identity_full_name" text;--> statement-breakpoint
ALTER TABLE "system_users" ADD COLUMN "identity_national_id_encrypted" text;--> statement-breakpoint
ALTER TABLE "system_users" ADD COLUMN "identity_national_id_last4" text;--> statement-breakpoint
ALTER TABLE "system_users" ADD COLUMN "identity_national_id_lookup" text;--> statement-breakpoint
ALTER TABLE "system_users" ADD CONSTRAINT "system_users_identity_national_id_lookup_unique" UNIQUE("identity_national_id_lookup");