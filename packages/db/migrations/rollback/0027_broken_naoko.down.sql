-- Reverse 0027: restore the repository-wide imported-conversation uniqueness and
-- remove the persisted event visibility owner.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0027_broken_naoko.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0027_broken_naoko.down.sql
--
-- Safety notes:
--   * Refuse when two accounts in one repository imported the same external
--     conversation; the old schema cannot represent those rows and merging them
--     would cross account boundaries. Export and resolve those conversations
--     first.
--   * Dropping events.owner_id loses the persisted visibility scope. Before
--     rolling back, export events and stop API/dispatcher writers; after the
--     old build starts, private events whose conversation/task was cleaned up
--     cannot be attributed again.
BEGIN;

DO $$
DECLARE
  duplicate_groups bigint;
BEGIN
  SELECT count(*) INTO duplicate_groups FROM (
    SELECT repository_id, source, external_key
      FROM "public"."conversations"
     WHERE external_key IS NOT NULL
     GROUP BY repository_id, source, external_key
    HAVING count(*) > 1
  ) duplicates;
  IF duplicate_groups > 0 THEN
    RAISE EXCEPTION 'Refusing to reverse 0027: % imported conversation key(s) belong to more than one owner. Resolve them first.', duplicate_groups;
  END IF;
END $$;

DROP INDEX IF EXISTS "public"."events_owner_seq_idx";
ALTER TABLE "public"."events" DROP CONSTRAINT IF EXISTS "events_owner_id_owners_id_fk";
ALTER TABLE "public"."events" DROP COLUMN IF EXISTS "owner_id";

DROP INDEX IF EXISTS "public"."conversations_repository_external_uq";
CREATE UNIQUE INDEX "conversations_repository_external_uq"
    ON "public"."conversations" USING btree ("repository_id", "source", "external_key")
 WHERE "external_key" IS NOT NULL;

DELETE FROM drizzle.__drizzle_migrations
 WHERE hash = :'hash';

COMMIT;
