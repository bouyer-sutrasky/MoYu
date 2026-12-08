-- Reverse 0041: remove the pending organisation binding column.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0041_lazy_kingpin.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0041_pending_organization.down.sql
--
-- Safety note: a row with `pending_organization_id` set is a binding that never
-- completed. Reversing drops that intent; the previous code has no in-progress
-- binding state and would treat the repository as personal again. Confirm no
-- binding is in flight (`select id, full_name from repositories where
-- pending_organization_id is not null`) before reversing.
BEGIN;

ALTER TABLE "public"."repositories"
  DROP CONSTRAINT IF EXISTS "repositories_pending_organization_id_organizations_id_fk";

ALTER TABLE "public"."repositories"
  DROP COLUMN IF EXISTS "pending_organization_id";

DELETE FROM drizzle.__drizzle_migrations WHERE hash = :'hash';

COMMIT;
