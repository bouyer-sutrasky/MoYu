-- Reverse 0036: drop the conflict-head column.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0036_rollback_conflict_head.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0036_rollback_conflict_head.down.sql
--
-- Safety note: this column is what lets a resolved conflict head unblock after a
-- first read failure, and what stops a stale conflict from clearing on the same
-- head. Dropping it while a conflicted rollback is still live would lose the only
-- record of the head the conflict was observed at, so require them to be terminal.
BEGIN;

DO $$
DECLARE
  live_conflicts integer;
BEGIN
  SELECT count(*) INTO live_conflicts
    FROM "public"."rollback_requests"
   WHERE jsonb_array_length(conflict_files) > 0
     AND state IN ('pending', 'creating', 'conflict', 'open');

  IF live_conflicts > 0 THEN
    RAISE EXCEPTION 'Refusing to reverse 0036: % conflicted rollback request(s) are still live. Merge or close them first.', live_conflicts;
  END IF;
END $$;

ALTER TABLE "public"."rollback_requests" DROP COLUMN IF EXISTS "conflict_head_sha";

DELETE FROM drizzle.__drizzle_migrations WHERE hash = :'hash';

COMMIT;
