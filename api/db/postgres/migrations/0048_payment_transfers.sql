CREATE TYPE "public"."payment_transfer_source" AS ENUM('WEBHOOK', 'RECONCILE');--> statement-breakpoint
CREATE TYPE "public"."payment_transfer_status" AS ENUM('RECEIVED', 'MATCHED', 'UNMATCHED', 'IGNORED');--> statement-breakpoint
CREATE TABLE "payment_transfers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sepay_id" bigint NOT NULL,
	"source" "payment_transfer_source" NOT NULL,
	"gateway" text NOT NULL,
	"account_number" text NOT NULL,
	"transfer_type" text NOT NULL,
	"amount_vnd" bigint NOT NULL,
	"code" text,
	"content" text NOT NULL,
	"reference_code" text,
	"transaction_at" timestamp with time zone NOT NULL,
	"raw" jsonb NOT NULL,
	"status" "payment_transfer_status" DEFAULT 'RECEIVED' NOT NULL,
	"reason" text,
	"organization_id" uuid,
	"order_id" uuid,
	"overpaid_vnd" bigint DEFAULT 0 NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "payment_transfers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "license_orders" ADD COLUMN "license_id" uuid;--> statement-breakpoint
ALTER TABLE "payment_transfers" ADD CONSTRAINT "payment_transfers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_transfers" ADD CONSTRAINT "payment_transfers_order_id_license_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."license_orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_transfers_sepay_id_idx" ON "payment_transfers" USING btree ("sepay_id");--> statement-breakpoint
CREATE INDEX "payment_transfers_received_idx" ON "payment_transfers" USING btree ("received_at") WHERE "payment_transfers"."status" = 'RECEIVED';--> statement-breakpoint
CREATE INDEX "payment_transfers_order_idx" ON "payment_transfers" USING btree ("order_id");--> statement-breakpoint
ALTER TABLE "license_orders" ADD CONSTRAINT "license_orders_license_id_licenses_id_fk" FOREIGN KEY ("license_id") REFERENCES "public"."licenses"("id") ON DELETE set null ON UPDATE no action;