CREATE TYPE "public"."campaign_image_kind" AS ENUM('COVER', 'DETAIL');--> statement-breakpoint
CREATE TABLE "campaign_images" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"kind" "campaign_image_kind" NOT NULL,
	"position" integer NOT NULL,
	"content_type" text NOT NULL,
	"byte_size" integer NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_images_size" CHECK ("campaign_images"."byte_size" > 0)
);
--> statement-breakpoint
ALTER TABLE "campaign_images" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "campaign_images" ADD CONSTRAINT "campaign_images_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_images" ADD CONSTRAINT "campaign_images_created_by_user_id_system_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."system_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_images" ADD CONSTRAINT "campaign_images_campaign_fk" FOREIGN KEY ("organization_id","campaign_id") REFERENCES "public"."campaigns"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "campaign_images_campaign_idx" ON "campaign_images" USING btree ("campaign_id","kind","position");--> statement-breakpoint
CREATE UNIQUE INDEX "campaign_images_one_cover_idx" ON "campaign_images" USING btree ("campaign_id") WHERE "campaign_images"."kind" = 'COVER';--> statement-breakpoint
CREATE POLICY "tenant_manage_campaign_images" ON "campaign_images" AS PERMISSIVE FOR ALL TO "authenticated" USING ("campaign_images"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));