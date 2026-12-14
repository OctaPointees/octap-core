ALTER TYPE "public"."evidence_drive_state" ADD VALUE 'CHOOSING_FOLDER' BEFORE 'CONNECTED';--> statement-breakpoint
ALTER TABLE "evidence_drive_connections" ALTER COLUMN "root_folder_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "evidence_drive_connections" ADD COLUMN "location_name" text;--> statement-breakpoint
ALTER TABLE "evidence_drive_connections" ADD COLUMN "in_shared_drive" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Connections made before folders could be chosen saved to the account's own My Drive.
UPDATE "evidence_drive_connections" SET "location_name" = 'My Drive' WHERE "root_folder_id" IS NOT NULL;
