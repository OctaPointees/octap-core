CREATE TABLE "sandbox_voucher_ownerships" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"organization_customer_id" uuid NOT NULL,
	"voucher_id" uuid NOT NULL,
	"credential_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"serial_code" text NOT NULL,
	"status" "voucher_ownership_status" NOT NULL,
	"points_cost" bigint NOT NULL,
	"claim_transaction_id" uuid,
	"refund_policy_snapshot" jsonb NOT NULL,
	"expires_at" timestamp with time zone,
	"use_digest" text,
	"use_idempotency_key" text,
	"use_order_reference" text,
	"use_prepared_at" timestamp with time zone,
	"redeemed_at" timestamp with time zone,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sandbox_voucher_ownerships_serial_code_unique" UNIQUE("serial_code"),
	CONSTRAINT "sandbox_voucher_own_use_digest" CHECK ("sandbox_voucher_ownerships"."use_digest" is null or "sandbox_voucher_ownerships"."use_digest" like 'sandbox\_%'),
	CONSTRAINT "sandbox_voucher_own_points_cost" CHECK ("sandbox_voucher_ownerships"."points_cost" >= 0)
);
--> statement-breakpoint
ALTER TABLE "sandbox_voucher_ownerships" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "sandbox_loyalty_transactions" DROP CONSTRAINT "sandbox_tx_type";--> statement-breakpoint
ALTER TABLE "sandbox_loyalty_transactions" ADD COLUMN "reverses_transaction_id" uuid;--> statement-breakpoint
ALTER TABLE "sandbox_voucher_ownerships" ADD CONSTRAINT "sandbox_voucher_ownerships_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandbox_voucher_ownerships" ADD CONSTRAINT "sandbox_voucher_ownerships_organization_customer_id_organization_customers_id_fk" FOREIGN KEY ("organization_customer_id") REFERENCES "public"."organization_customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandbox_voucher_ownerships" ADD CONSTRAINT "sandbox_voucher_ownerships_voucher_id_vouchers_id_fk" FOREIGN KEY ("voucher_id") REFERENCES "public"."vouchers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandbox_voucher_ownerships" ADD CONSTRAINT "sandbox_voucher_ownerships_credential_id_api_credentials_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."api_credentials"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandbox_voucher_ownerships" ADD CONSTRAINT "sandbox_voucher_ownerships_claim_transaction_id_sandbox_loyalty_transactions_id_fk" FOREIGN KEY ("claim_transaction_id") REFERENCES "public"."sandbox_loyalty_transactions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sandbox_voucher_own_org_key_idx" ON "sandbox_voucher_ownerships" USING btree ("organization_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "sandbox_voucher_own_member_idx" ON "sandbox_voucher_ownerships" USING btree ("organization_customer_id","claimed_at");--> statement-breakpoint
CREATE INDEX "sandbox_voucher_own_use_digest_idx" ON "sandbox_voucher_ownerships" USING btree ("use_digest");--> statement-breakpoint
ALTER TABLE "sandbox_loyalty_transactions" ADD CONSTRAINT "sandbox_tx_reverses_fk" FOREIGN KEY ("reverses_transaction_id") REFERENCES "public"."sandbox_loyalty_transactions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sandbox_loyalty_tx_reverses_idx" ON "sandbox_loyalty_transactions" USING btree ("reverses_transaction_id");--> statement-breakpoint
ALTER TABLE "sandbox_loyalty_transactions" ADD CONSTRAINT "sandbox_tx_reversal" CHECK (("sandbox_loyalty_transactions"."transaction_type" = 'REVERSAL') = ("sandbox_loyalty_transactions"."reverses_transaction_id" is not null));--> statement-breakpoint
ALTER TABLE "sandbox_loyalty_transactions" ADD CONSTRAINT "sandbox_tx_type" CHECK ("sandbox_loyalty_transactions"."transaction_type" in ('EARN', 'REDEEM', 'REVERSAL'));--> statement-breakpoint
CREATE POLICY "tenant_manage_sandbox_voucher_ownerships" ON "sandbox_voucher_ownerships" AS PERMISSIVE FOR ALL TO "authenticated" USING ("sandbox_voucher_ownerships"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));