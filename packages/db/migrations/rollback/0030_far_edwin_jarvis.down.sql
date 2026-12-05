-- Reverse 0030: remove the independent PR polling cursor.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0030_far_edwin_jarvis.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0030_far_edwin_jarvis.down.sql
--
-- The cursor is transient polling state, so no business data is lost. Reverse
-- 0030 before 0029 (which drops the publication projection it belongs to).
BEGIN;

ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "pr_polled_at";

DELETE FROM drizzle.__drizzle_migrations WHERE hash = :'hash';

COMMIT;
