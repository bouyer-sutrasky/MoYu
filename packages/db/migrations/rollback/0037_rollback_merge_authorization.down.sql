-- Reverse 0037: drop the rollback-merge authorisation columns.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0037_rollback_merge_authorization.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0037_rollback_merge_authorization.down.sql
--
-- Safety note: this column is the only record of which administrator authorised a
-- rollback merge. Dropping it while an operation is still live would let the worker
-- execute a merge nobody authorised, so require them to be terminal.
--
-- `enqueued` counts as live: the operation has already been handed to GitHub's merge
-- queue, which can complete the merge remotely after our local state has moved on.
-- Reversing while one is queued would delete the authorisation record of a merge
-- GitHub may still perform.
BEGIN;

DO $$
DECLARE
  live integer;
BEGIN
  SELECT count(*) INTO live
    FROM "public"."publication_merge_operations"
   WHERE kind = 'rollback'
     AND state IN ('pending', 'merging', 'enqueued');

  IF live > 0 THEN
    RAISE EXCEPTION 'Refusing to reverse 0037: % rollback merge operation(s) are still live (pending, merging or enqueued).', live;
  END IF;
END $$;

ALTER TABLE "public"."publication_merge_operations"
  DROP CONSTRAINT IF EXISTS "publication_merge_operations_authorized_by_owners_id_fk";
ALTER TABLE "public"."publication_merge_operations" DROP COLUMN IF EXISTS "authorized_at";
ALTER TABLE "public"."publication_merge_operations" DROP COLUMN IF EXISTS "authorized_by";

DELETE FROM drizzle.__drizzle_migrations WHERE hash = :'hash';

COMMIT;
