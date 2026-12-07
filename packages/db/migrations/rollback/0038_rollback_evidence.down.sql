-- Reverse 0038: drop the measurement-coverage column.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0038_rollback_evidence.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0038_rollback_evidence.down.sql
BEGIN;

ALTER TABLE "public"."rollback_requests" DROP COLUMN IF EXISTS "evidence";

DELETE FROM drizzle.__drizzle_migrations WHERE hash = :'hash';

COMMIT;
