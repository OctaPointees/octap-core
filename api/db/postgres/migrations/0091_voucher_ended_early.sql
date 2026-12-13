ALTER TABLE "vouchers" ADD COLUMN "ended_early_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "vouchers" ADD COLUMN "ended_early_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "vouchers" ADD CONSTRAINT "vouchers_ended_early_by_user_id_system_users_id_fk" FOREIGN KEY ("ended_early_by_user_id") REFERENCES "public"."system_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vouchers" ADD CONSTRAINT "vouchers_ended_early_expired" CHECK ("vouchers"."ended_early_at" is null or "vouchers"."status"::text = 'EXPIRED');