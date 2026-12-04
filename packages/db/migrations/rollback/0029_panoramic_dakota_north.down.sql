-- Reverse 0029: remove the stage-3 publication operation log and the trusted
-- remote-object → task mapping.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0029_panoramic_dakota_north.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0029_panoramic_dakota_north.down.sql
--
-- Safety notes:
--   * Refuse while any publication operation is still `publishing`: a remote
--     Issue may exist whose local task was never written. Reconcile it first.
--   * Refuse while any publication operation exists. Export them before
--     deleting, because dropping the rows loses the Issue/PR numeric ids and
--     the only trusted mapping from a published GitHub object to a private
--     task. `organization_publications` must be emptied before 0026 can be
--     reversed, so this table is usually cleared together with it.
--   * `organization_publications.pr_state='published'` rows have no PR yet;
--     they cannot satisfy the stage-2 constraint that only knows open/merged/
--     closed. Export/remove them (or record them as open once a PR exists)
--     before reversing.
BEGIN;

DO $$
DECLARE
  unsettled bigint;
  operations bigint;
  published_only bigint;
BEGIN
  SELECT count(*) INTO unsettled
    FROM "public"."publication_operations"
   WHERE state = 'publishing';
  IF unsettled > 0 THEN
    RAISE EXCEPTION 'Refusing to reverse 0029: % publication operation(s) still have an unresolved remote outcome; reconcile them first', unsettled;
  END IF;

  SELECT count(*) INTO operations FROM "public"."publication_operations";
  IF operations > 0 THEN
    RAISE EXCEPTION 'Refusing to reverse 0029: % publication operation(s) exist. Export them first.', operations;
  END IF;

  SELECT count(*) INTO published_only
    FROM "public"."organization_publications"
   WHERE pr_state = 'published';
  IF published_only > 0 THEN
    RAISE EXCEPTION 'Refusing to reverse 0029: % team-activity row(s) have no PR yet. Export or resolve them before restoring the stage-2 constraint.', published_only;
  END IF;
END $$;

ALTER TABLE "public"."organization_publications" DROP CONSTRAINT IF EXISTS "organization_publications_pr_state_check";
ALTER TABLE "public"."organization_publications" ALTER COLUMN "pr_state" SET DEFAULT 'open';
ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "bot_id";
ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "bot_login";
ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "pr_author_id";
ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "pr_author_login";
ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "pr_id";
ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "issue_id";
ALTER TABLE "public"."organization_publications" ADD CONSTRAINT "organization_publications_pr_state_check" CHECK ("pr_state" in ('open', 'merged', 'closed'));

DROP TABLE IF EXISTS "public"."published_task_links";
DROP TABLE IF EXISTS "public"."publication_operations";

DELETE FROM drizzle.__drizzle_migrations WHERE hash = :'hash';

COMMIT;
