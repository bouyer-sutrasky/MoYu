-- Reverse 0042: remove the binding-attempt token.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0042_unique_master_chief.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0042_pending_binding_token.down.sql
--
-- Safety note: reversing this while a binding holds a token would let a second
-- concurrent bind claim the same pending marker. Confirm no attempt is in
-- flight (`select id, full_name from repositories where pending_binding_token is
-- not null`) before reversing.
BEGIN;

ALTER TABLE "public"."repositories"
  DROP COLUMN IF EXISTS "pending_binding_started_at";

ALTER TABLE "public"."repositories"
  DROP COLUMN IF EXISTS "pending_binding_token";

DELETE FROM drizzle.__drizzle_migrations WHERE hash = :'hash';

COMMIT;
