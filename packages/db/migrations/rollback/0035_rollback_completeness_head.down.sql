-- Reverse 0035: drop the head-bound completeness columns.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0035_rollback_completeness_head.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0035_rollback_completeness_head.down.sql
--
-- Safety note: these columns are what ties a completeness result to the head it
-- was measured on. Dropping them while a live rollback exists would re-open the
-- hole where a new head silently inherits the old result, so require every
-- attempt to be terminal first.
BEGIN;

DO $$
DECLARE
  live_rollbacks integer;
BEGIN
  SELECT count(*) INTO live_rollbacks
    FROM "public"."rollback_requests"
   WHERE state IN ('pending', 'creating', 'conflict', 'open');

  IF live_rollbacks > 0 THEN
    RAISE EXCEPTION 'Refusing to reverse 0035: % live rollback request(s) exist. Close or merge them first.', live_rollbacks;
  END IF;
END $$;

ALTER TABLE "public"."rollback_requests" DROP COLUMN IF EXISTS "unverified_files";
ALTER TABLE "public"."rollback_requests" DROP COLUMN IF EXISTS "completeness_head_sha";

DELETE FROM drizzle.__drizzle_migrations WHERE hash = :'hash';

COMMIT;
