ALTER TYPE "public"."voucher_status" ADD VALUE 'REVOKED';--> statement-breakpoint
ALTER TABLE "vouchers" ADD COLUMN "revoked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "vouchers" ADD COLUMN "revoked_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "vouchers" ADD COLUMN "revoke_reason" text;--> statement-breakpoint
ALTER TABLE "vouchers" ADD CONSTRAINT "vouchers_revoked_by_user_id_system_users_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."system_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vouchers" ADD CONSTRAINT "vouchers_revoked_recorded" CHECK (("vouchers"."status"::text = 'REVOKED') = ("vouchers"."revoked_at" is not null and "vouchers"."revoke_reason" is not null));