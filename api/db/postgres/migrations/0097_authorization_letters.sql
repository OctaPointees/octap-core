ALTER TABLE "organization_registration_certificates" ADD COLUMN "authorization_mimetype" text;--> statement-breakpoint
ALTER TABLE "organization_registration_certificates" ADD COLUMN "authorization_file_encrypted" "bytea";--> statement-breakpoint
ALTER TABLE "organization_registration_certificates" ADD COLUMN "authorization_file_key" text;--> statement-breakpoint
ALTER TABLE "organization_registration_certificates" ADD COLUMN "representative_photos_encrypted" "bytea";--> statement-breakpoint
ALTER TABLE "organization_registration_certificates" ADD COLUMN "representative_photos_key" text;--> statement-breakpoint
ALTER TABLE "organization_registration_certificates" ADD COLUMN "authorization_signed_on" date;--> statement-breakpoint
ALTER TABLE "organization_registration_certificates" ADD COLUMN "authorization_expires_on" date;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "authorized_until" timestamp with time zone;