ALTER TABLE "end_users" RENAME TO "customers";--> statement-breakpoint
ALTER TABLE "organization_end_users" RENAME TO "organization_customers";--> statement-breakpoint
ALTER TYPE "public"."end_user_status" RENAME TO "customer_status";--> statement-breakpoint
ALTER TABLE "customers" RENAME CONSTRAINT "end_users_pkey" TO "customers_pkey";--> statement-breakpoint
ALTER TABLE "organization_customers" RENAME CONSTRAINT "organization_end_users_pkey" TO "organization_customers_pkey";--> statement-breakpoint
ALTER TABLE "organization_customers" RENAME COLUMN "end_user_id" TO "customer_id";--> statement-breakpoint
ALTER TABLE "credit_ownerships" RENAME COLUMN "organization_end_user_id" TO "organization_customer_id";--> statement-breakpoint
ALTER TABLE "loyalty_transactions" RENAME COLUMN "organization_end_user_id" TO "organization_customer_id";--> statement-breakpoint
ALTER TABLE "voucher_ownerships" RENAME COLUMN "organization_end_user_id" TO "organization_customer_id";--> statement-breakpoint
ALTER TABLE "sandbox_credit_balances" RENAME COLUMN "organization_end_user_id" TO "organization_customer_id";--> statement-breakpoint
ALTER TABLE "sandbox_loyalty_transactions" RENAME COLUMN "organization_end_user_id" TO "organization_customer_id";--> statement-breakpoint
ALTER TABLE "unrecognised_activities" RENAME COLUMN "organization_end_user_id" TO "organization_customer_id";--> statement-breakpoint
ALTER TABLE "customers" RENAME CONSTRAINT "end_users_sui_address_unique" TO "customers_sui_address_unique";--> statement-breakpoint
ALTER TABLE "customers" RENAME CONSTRAINT "end_users_email_unique" TO "customers_email_unique";--> statement-breakpoint
ALTER TABLE "customers" RENAME CONSTRAINT "end_users_phone_number_unique" TO "customers_phone_number_unique";--> statement-breakpoint
ALTER POLICY "end_users_can_view_own_profile" ON "customers" RENAME TO "customers_can_view_own_profile";--> statement-breakpoint
ALTER TABLE "organization_customers" RENAME CONSTRAINT "organization_end_users_organization_id_organizations_id_fk" TO "organization_customers_organization_id_organizations_id_fk";--> statement-breakpoint
ALTER TABLE "organization_customers" RENAME CONSTRAINT "organization_end_users_end_user_id_end_users_id_fk" TO "organization_customers_customer_id_customers_id_fk";--> statement-breakpoint
ALTER INDEX "org_end_user_unique_idx" RENAME TO "org_customer_unique_idx";--> statement-breakpoint
ALTER INDEX "org_end_user_org_id_idx" RENAME TO "org_customer_org_id_idx";--> statement-breakpoint
ALTER POLICY "tenant_or_user_access_org_end_user" ON "organization_customers" RENAME TO "tenant_or_user_access_org_customer";--> statement-breakpoint
ALTER TABLE "credit_ownerships" RENAME CONSTRAINT "credit_ownerships_organization_end_user_id_organization_end_users_id_fk" TO "credit_ownerships_organization_customer_id_organization_customers_id_fk";--> statement-breakpoint
ALTER TABLE "credit_ownerships" RENAME CONSTRAINT "credit_ownerships_organization_end_user_id_unique" TO "credit_ownerships_organization_customer_id_unique";--> statement-breakpoint
ALTER TABLE "loyalty_transactions" RENAME CONSTRAINT "loyalty_transactions_organization_end_user_id_organization_end_users_id_fk" TO "loyalty_transactions_organization_customer_id_organization_customers_id_fk";--> statement-breakpoint
ALTER TABLE "voucher_ownerships" RENAME CONSTRAINT "voucher_ownerships_organization_end_user_id_organization_end_users_id_fk" TO "voucher_ownerships_organization_customer_id_organization_customers_id_fk";--> statement-breakpoint
ALTER TABLE "sandbox_credit_balances" RENAME CONSTRAINT "sandbox_credit_balances_organization_end_user_id_organization_end_users_id_fk" TO "sandbox_credit_balances_organization_customer_id_organization_customers_id_fk";--> statement-breakpoint
ALTER TABLE "sandbox_loyalty_transactions" RENAME CONSTRAINT "sandbox_loyalty_transactions_organization_end_user_id_organization_end_users_id_fk" TO "sandbox_loyalty_transactions_organization_customer_id_organization_customers_id_fk";--> statement-breakpoint
ALTER TABLE "unrecognised_activities" RENAME CONSTRAINT "unrecognised_activities_organization_end_user_id_organization_end_users_id_fk" TO "unrecognised_activities_organization_customer_id_organization_customers_id_fk";
