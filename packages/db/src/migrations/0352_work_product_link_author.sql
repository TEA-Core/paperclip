-- SUP-25804 (merged-PR attribution rule 3): nullable author columns on
-- issue_work_products recording who added a work product link to a card, read
-- by the done-transition guard's merged-PR attribution. No backfill: existing
-- rows keep NULL and the reader treats unknown provenance conservatively (it
-- does not count as board/reviewer provenance).
-- Rollback (restores the previous schema):
--   ALTER TABLE "issue_work_products" DROP CONSTRAINT IF EXISTS "issue_work_products_author_agent_id_agents_id_fk";
--   ALTER TABLE "issue_work_products" DROP COLUMN IF EXISTS "author_agent_id";
--   ALTER TABLE "issue_work_products" DROP COLUMN IF EXISTS "author_user_id";
--   ALTER TABLE "issue_work_products" DROP COLUMN IF EXISTS "author_type";
ALTER TABLE "issue_work_products" ADD COLUMN IF NOT EXISTS "author_type" text;--> statement-breakpoint
ALTER TABLE "issue_work_products" ADD COLUMN IF NOT EXISTS "author_user_id" text;--> statement-breakpoint
ALTER TABLE "issue_work_products" ADD COLUMN IF NOT EXISTS "author_agent_id" uuid;--> statement-breakpoint
DO $$ BEGIN
ALTER TABLE "issue_work_products" ADD CONSTRAINT "issue_work_products_author_agent_id_agents_id_fk" FOREIGN KEY ("author_agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
