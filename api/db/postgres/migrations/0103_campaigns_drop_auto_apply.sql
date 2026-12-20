ALTER TABLE "campaigns" DROP CONSTRAINT "campaigns_auto_apply_boosts";--> statement-breakpoint
DROP INDEX "campaigns_org_auto_apply_idx";--> statement-breakpoint
ALTER TABLE "campaigns" DROP COLUMN "auto_apply";