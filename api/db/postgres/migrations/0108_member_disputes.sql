CREATE TABLE "member_disputes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"organization_customer_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"transaction_id" uuid,
	"voucher_ownership_id" uuid,
	"order_reference" text,
	"purchased_on" date,
	"purchase_amount" bigint,
	"note" text,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"resolution" text,
	"result_transaction_id" uuid,
	"result_voucher_ownership_id" uuid,
	"reject_reason" text,
	"reject_note" text,
	"resolve_note" text,
	"closed_by_id" uuid,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_disputes_kind" CHECK ("member_disputes"."kind" in ('NOT_CREDITED', 'RETURNED', 'VOUCHER_BROKEN', 'NOT_ME')),
	CONSTRAINT "member_disputes_subject" CHECK (case "member_disputes"."kind"
        when 'NOT_CREDITED' then "member_disputes"."order_reference" is not null and "member_disputes"."purchased_on" is not null
          and "member_disputes"."purchase_amount" > 0 and "member_disputes"."transaction_id" is null and "member_disputes"."voucher_ownership_id" is null
        when 'RETURNED' then "member_disputes"."transaction_id" is not null and "member_disputes"."voucher_ownership_id" is null
        when 'VOUCHER_BROKEN' then "member_disputes"."voucher_ownership_id" is not null and "member_disputes"."transaction_id" is null
        else num_nonnulls("member_disputes"."transaction_id", "member_disputes"."voucher_ownership_id") = 1 end),
	CONSTRAINT "member_disputes_status" CHECK (case "member_disputes"."status"
        when 'OPEN' then "member_disputes"."resolution" is null and "member_disputes"."reject_reason" is null and "member_disputes"."closed_at" is null
        when 'RESOLVED' then "member_disputes"."resolution" is not null and "member_disputes"."reject_reason" is null and "member_disputes"."closed_at" is not null
        when 'REJECTED' then "member_disputes"."reject_reason" is not null and "member_disputes"."resolution" is null and "member_disputes"."closed_at" is not null
        else false end)
);
--> statement-breakpoint
ALTER TABLE "member_disputes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "member_disputes" ADD CONSTRAINT "member_disputes_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_disputes" ADD CONSTRAINT "member_disputes_organization_customer_id_organization_customers_id_fk" FOREIGN KEY ("organization_customer_id") REFERENCES "public"."organization_customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_disputes" ADD CONSTRAINT "member_disputes_transaction_id_loyalty_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."loyalty_transactions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_disputes" ADD CONSTRAINT "member_disputes_voucher_ownership_id_voucher_ownerships_id_fk" FOREIGN KEY ("voucher_ownership_id") REFERENCES "public"."voucher_ownerships"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_disputes" ADD CONSTRAINT "member_disputes_result_transaction_id_loyalty_transactions_id_fk" FOREIGN KEY ("result_transaction_id") REFERENCES "public"."loyalty_transactions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_disputes" ADD CONSTRAINT "member_disputes_result_voucher_ownership_id_voucher_ownerships_id_fk" FOREIGN KEY ("result_voucher_ownership_id") REFERENCES "public"."voucher_ownerships"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_disputes" ADD CONSTRAINT "member_disputes_closed_by_id_system_users_id_fk" FOREIGN KEY ("closed_by_id") REFERENCES "public"."system_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "member_disputes_org_status_idx" ON "member_disputes" USING btree ("organization_id","status","created_at");--> statement-breakpoint
CREATE INDEX "member_disputes_member_idx" ON "member_disputes" USING btree ("organization_customer_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "member_disputes_open_tx_idx" ON "member_disputes" USING btree ("transaction_id") WHERE "member_disputes"."status" = 'OPEN';--> statement-breakpoint
CREATE UNIQUE INDEX "member_disputes_open_voucher_idx" ON "member_disputes" USING btree ("voucher_ownership_id") WHERE "member_disputes"."status" = 'OPEN';--> statement-breakpoint
CREATE UNIQUE INDEX "member_disputes_open_order_idx" ON "member_disputes" USING btree ("organization_customer_id","order_reference") WHERE "member_disputes"."status" = 'OPEN' and "member_disputes"."kind" = 'NOT_CREDITED';--> statement-breakpoint
CREATE POLICY "tenant_manage_member_disputes" ON "member_disputes" AS PERMISSIVE FOR ALL TO "authenticated" USING ("member_disputes"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));