-- Reverse 0028: remove the internal routed-target reference.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0028_routing_target.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0028_routing_target.down.sql
--
-- A pending reference means the dispatcher has not confirmed the target task's
-- owner yet. Refuse until those handoffs resolve or are cleared, so an account
-- boundary is not silently forgotten on a downgrade.
BEGIN;

DO $$
DECLARE
  pending bigint;
BEGIN
  SELECT count(*) INTO pending FROM "public"."task_links"
   WHERE routing_target_ticket_id IS NOT NULL;
  IF pending > 0 THEN
    RAISE EXCEPTION 'Refusing to reverse 0028: % routed decision(s) still have an internal target reference; resolve or clear them first', pending;
  END IF;
END $$;

ALTER TABLE "public"."task_links" DROP COLUMN IF EXISTS routing_target_ticket_id;

DELETE FROM drizzle.__drizzle_migrations WHERE hash = :'hash';

COMMIT;
