CREATE TABLE "assistant_chats" (
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"chat_id" uuid NOT NULL,
	"title" text NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"turns" jsonb NOT NULL,
	"turn_count" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"saved_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assistant_chats_pk" PRIMARY KEY("organization_id","user_id","chat_id"),
	CONSTRAINT "assistant_chats_turn_count" CHECK ("assistant_chats"."turn_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "assistant_chats" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "assistant_chats" ADD CONSTRAINT "assistant_chats_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assistant_chats_owner_updated_idx" ON "assistant_chats" USING btree ("organization_id","user_id","updated_at","chat_id");--> statement-breakpoint
CREATE POLICY "tenant_read_assistant_chats" ON "assistant_chats" AS PERMISSIVE FOR SELECT TO "authenticated" USING ("assistant_chats"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));--> statement-breakpoint
CREATE POLICY "tenant_insert_assistant_chats" ON "assistant_chats" AS PERMISSIVE FOR INSERT TO "authenticated" WITH CHECK ("assistant_chats"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));--> statement-breakpoint
CREATE POLICY "tenant_update_assistant_chats" ON "assistant_chats" AS PERMISSIVE FOR UPDATE TO "authenticated" USING ("assistant_chats"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))) WITH CHECK ("assistant_chats"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));--> statement-breakpoint
CREATE POLICY "tenant_delete_assistant_chats" ON "assistant_chats" AS PERMISSIVE FOR DELETE TO "authenticated" USING ("assistant_chats"."organization_id"::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')));