-- Reverse 0032: remove the stage-5 rollback request history.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0032_rollback_requests.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0032_rollback_requests.down.sql
--
-- Safety notes:
--   * Refuse while any rollback request exists. The table is the only record of
--     which member asked for which source PR, which squash commit it reverts and
--     which rollback PR / branch was opened. Export it before reversing.
--   * Refuse while a rollback request has actually merged. Dropping the row
--     would lose the fact that the original PR is now rolled back on the target
--     branch, which the team activity feed and the recovery runbook both read.
BEGIN;

DO $$
DECLARE
  requests bigint;
  merged_requests bigint;
BEGIN
  SELECT count(*) INTO requests FROM "public"."rollback_requests";
  IF requests > 0 THEN
    RAISE EXCEPTION 'Refusing to reverse 0032: % rollback request(s) exist. Export them first.', requests;
  END IF;

  SELECT count(*) INTO merged_requests
    FROM "public"."rollback_requests"
   WHERE state = 'merged' OR merged_sha IS NOT NULL;
  IF merged_requests > 0 THEN
    RAISE EXCEPTION 'Refusing to reverse 0032: % rollback request(s) actually merged. Export them first.', merged_requests;
  END IF;
END $$;

DROP TABLE IF EXISTS "public"."rollback_requests";

DELETE FROM drizzle.__drizzle_migrations WHERE hash = :'hash';

COMMIT;
