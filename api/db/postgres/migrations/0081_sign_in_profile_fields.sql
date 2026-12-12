CREATE TYPE "public"."customer_gender" AS ENUM('MALE', 'FEMALE', 'OTHER');--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "sign_in_profile_fields" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "end_users" ADD COLUMN "date_of_birth" date;--> statement-breakpoint
ALTER TABLE "end_users" ADD COLUMN "gender" "customer_gender";--> statement-breakpoint
ALTER TABLE "end_users" ADD COLUMN "address" text;--> statement-breakpoint
ALTER TABLE "organization_end_users" ADD COLUMN "shared_profile_fields" text[] DEFAULT '{}'::text[] NOT NULL;