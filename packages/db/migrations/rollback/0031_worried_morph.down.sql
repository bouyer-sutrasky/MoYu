-- Reverse 0031: remove the stage-4 merge-operation audit and the merge facts
-- added to the team-activity projection.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0031_worried_morph.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0031_worried_morph.down.sql
--
-- Safety notes:
--   * Refuse while any merge operation exists. The table is the only audit of
--     who requested which head, which GitHub identity executed it and which
--     squash commit actually landed. Export it before reversing.
--   * Refuse while a published row records a merged commit. That means a real
--     merge landed; dropping the columns would lose the SHA the stage-5 rollback
--     path needs.
BEGIN;

DO $$
DECLARE
  operations bigint;
  merged_rows bigint;
BEGIN
  SELECT count(*) INTO operations FROM "public"."publication_merge_operations";
  IF operations > 0 THEN
    RAISE EXCEPTION 'Refusing to reverse 0031: % merge operation(s) exist. Export them first.', operations;
  END IF;

  SELECT count(*) INTO merged_rows
    FROM "public"."organization_publications"
   WHERE merged_sha IS NOT NULL;
  IF merged_rows > 0 THEN
    RAISE EXCEPTION 'Refusing to reverse 0031: % publication row(s) record a landed merge SHA. Export them first.', merged_rows;
  END IF;
END $$;

DROP TABLE IF EXISTS "public"."publication_merge_operations";

ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "merged_at";
ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "merged_sha";
ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "checks_checked_at";
ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "pr_merge_state_status";
ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "pr_mergeable";
ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "pr_base_branch";

DELETE FROM drizzle.__drizzle_migrations WHERE hash = :'hash';

COMMIT;
