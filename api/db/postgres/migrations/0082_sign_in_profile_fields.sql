CREATE TYPE "public"."customer_gender" AS ENUM('MALE', 'FEMALE', 'OTHER');--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "sign_in_profile_fields" text[] DEFAULT '{}'::text[] NOT NULL;
