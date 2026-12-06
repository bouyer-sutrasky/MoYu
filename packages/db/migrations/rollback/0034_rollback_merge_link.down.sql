-- Reverse 0034: drop the rollback↔merge-operation link.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0034_rollback_merge_link.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0034_rollback_merge_link.down.sql
--
-- Safety note: refuse while a rollback merge operation exists. Without the link
-- the audit can no longer tell a rollback PR's merge from a normal task PR's
-- merge, and the "已回滚" state could not be reconciled after a restore.
BEGIN;

DO $$
DECLARE
  linked bigint;
BEGIN
  SELECT count(*) INTO linked
    FROM "public"."publication_merge_operations"
   WHERE rollback_request_id IS NOT NULL;

  IF linked > 0 THEN
    RAISE EXCEPTION 'Refusing to reverse 0034: % rollback merge operation(s) exist. Export them first.', linked;
  END IF;
END $$;

ALTER TABLE "public"."publication_merge_operations" DROP COLUMN IF EXISTS "rollback_request_id";

DELETE FROM drizzle.__drizzle_migrations WHERE hash = :'hash';

COMMIT;
