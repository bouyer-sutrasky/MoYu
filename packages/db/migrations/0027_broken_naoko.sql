DROP INDEX "conversations_repository_external_uq";--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "owner_id" uuid;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- Backfill the visibility scope for existing events. Rows whose conversation/task
-- was already deleted by an earlier cleanup cannot be attributed; they stay null
-- and are therefore no longer broadcast (the safer default).
UPDATE "events" AS e SET "owner_id" = c."owner_id" FROM "conversations" AS c WHERE e."conversation_id" = c."id" AND e."owner_id" IS NULL;--> statement-breakpoint
UPDATE "events" AS e SET "owner_id" = c."owner_id" FROM "task_links" AS t JOIN "conversations" AS c ON c."id" = t."conversation_id" WHERE e."task_id" = t."id" AND e."owner_id" IS NULL;--> statement-breakpoint
CREATE INDEX "events_owner_seq_idx" ON "events" USING btree ("owner_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_repository_external_uq" ON "conversations" USING btree ("owner_id","repository_id","source","external_key") WHERE "conversations"."external_key" is not null;