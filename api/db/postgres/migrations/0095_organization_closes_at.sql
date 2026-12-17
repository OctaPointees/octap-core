ALTER TABLE "organizations" ADD COLUMN "closes_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "voucher_ownerships" ADD COLUMN "capped_by_closure" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "voucher_ownerships" ADD COLUMN "expires_at_before_closure" timestamp with time zone;