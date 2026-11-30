CREATE TYPE "public"."payment_transfer_action" AS ENUM('PAY', 'REFUND', 'IGNORE');--> statement-breakpoint
ALTER TYPE "public"."payment_transfer_status" ADD VALUE 'REFUNDED';--> statement-breakpoint
CREATE TABLE "payment_transfer_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"transfer_id" uuid NOT NULL,
	"action" "payment_transfer_action" NOT NULL,
	"reason" text NOT NULL,
	"amount_vnd" bigint,
	"order_id" uuid,
	"bank_reference" text,
	"actor_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "payment_transfer_actions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payment_transfers" ALTER COLUMN "sepay_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "license_orders" ADD COLUMN "monthly_price_vnd" integer;--> statement-breakpoint
ALTER TABLE "license_orders" ADD COLUMN "entitlements" jsonb;--> statement-breakpoint
UPDATE "license_orders" SET "monthly_price_vnd" = "license_plans"."monthly_price_vnd", "entitlements" = "license_plans"."entitlements" FROM "license_plans" WHERE "license_plans"."id" = "license_orders"."plan_id";--> statement-breakpoint
ALTER TABLE "license_orders" ALTER COLUMN "monthly_price_vnd" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "license_orders" ALTER COLUMN "entitlements" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_transfers" ADD COLUMN "sepay_transaction_id" text;--> statement-breakpoint
ALTER TABLE "payment_transfers" ADD COLUMN "refunded_vnd" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_transfer_actions" ADD CONSTRAINT "payment_transfer_actions_transfer_id_payment_transfers_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "public"."payment_transfers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_transfer_actions" ADD CONSTRAINT "payment_transfer_actions_order_id_license_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."license_orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_transfer_actions" ADD CONSTRAINT "payment_transfer_actions_actor_id_system_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."system_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payment_transfer_actions_transfer_idx" ON "payment_transfer_actions" USING btree ("transfer_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_transfers_sepay_transaction_id_idx" ON "payment_transfers" USING btree ("sepay_transaction_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_transfers_reference_idx" ON "payment_transfers" USING btree ("account_number","transfer_type","amount_vnd","reference_code") WHERE "payment_transfers"."reference_code" is not null;--> statement-breakpoint
ALTER TABLE "payment_transfers" ADD CONSTRAINT "payment_transfers_has_sepay_id" CHECK ("payment_transfers"."sepay_id" is not null or "payment_transfers"."sepay_transaction_id" is not null);--> statement-breakpoint
ALTER TABLE "payment_transfers" ADD CONSTRAINT "payment_transfers_refund_not_negative" CHECK ("payment_transfers"."refunded_vnd" >= 0);