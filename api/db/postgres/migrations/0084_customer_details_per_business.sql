CREATE TYPE "public"."customer_income_band" AS ENUM('UNDER_5M', 'FROM_5M_TO_10M', 'FROM_10M_TO_20M', 'FROM_20M_TO_50M', 'OVER_50M');--> statement-breakpoint
CREATE TYPE "public"."customer_marital_status" AS ENUM('SINGLE', 'MARRIED', 'DIVORCED', 'WIDOWED');--> statement-breakpoint
ALTER TABLE "organization_customers" RENAME COLUMN "phone_consent_at" TO "info_consent_at";--> statement-breakpoint
ALTER TABLE "organization_customers" ADD COLUMN "display_name" text;--> statement-breakpoint
ALTER TABLE "organization_customers" ADD COLUMN "phone_number" text;--> statement-breakpoint
ALTER TABLE "organization_customers" ADD COLUMN "phone_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organization_customers" ADD COLUMN "date_of_birth" date;--> statement-breakpoint
ALTER TABLE "organization_customers" ADD COLUMN "gender" "customer_gender";--> statement-breakpoint
ALTER TABLE "organization_customers" ADD COLUMN "address" text;--> statement-breakpoint
ALTER TABLE "organization_customers" ADD COLUMN "occupation" text;--> statement-breakpoint
ALTER TABLE "organization_customers" ADD COLUMN "monthly_income" "customer_income_band";--> statement-breakpoint
ALTER TABLE "organization_customers" ADD COLUMN "marital_status" "customer_marital_status";--> statement-breakpoint
-- Offers per channel: nobody agreed to any before this, so every member starts with none.
ALTER TABLE "organization_customers" ADD COLUMN "email_marketing_consent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organization_customers" ADD COLUMN "sms_marketing_consent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organization_customers" ADD COLUMN "zalo_marketing_consent_at" timestamp with time zone;--> statement-breakpoint
-- Each business keeps what the customer told it. Every business gets the name the customer had; the
-- number, and when it was verified, only a business they agreed to share it with (OCT-424), as before.
-- A number was unique across customers, so it is unique within each business too.
UPDATE "organization_customers" SET
  "display_name" = "customers"."display_name",
  "phone_number" = CASE WHEN "organization_customers"."info_consent_at" IS NOT NULL THEN "customers"."phone_number" END,
  "phone_verified_at" = CASE
    WHEN "organization_customers"."info_consent_at" IS NOT NULL AND "customers"."phone_number" IS NOT NULL
    THEN "customers"."phone_verified_at"
  END
FROM "customers"
WHERE "organization_customers"."customer_id" = "customers"."id";--> statement-breakpoint
CREATE UNIQUE INDEX "org_customer_phone_idx" ON "organization_customers" USING btree ("organization_id","phone_number");--> statement-breakpoint
ALTER TABLE "customers" DROP CONSTRAINT "customers_phone_number_unique";--> statement-breakpoint
ALTER TABLE "customers" DROP COLUMN "phone_number";--> statement-breakpoint
ALTER TABLE "customers" DROP COLUMN "phone_verified_at";--> statement-breakpoint
ALTER TABLE "customers" DROP COLUMN "phone_consent_at";--> statement-breakpoint
ALTER TABLE "customers" DROP COLUMN "display_name";
