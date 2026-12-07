-- Reverse 0039: restore the reverse-application bookkeeping columns.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0039_rollback_restore_target.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0039_rollback_restore_target.down.sql
--
-- Safety note: the columns are recreated empty. Rollback history written under the
-- restore-target contract has no completeness/conflict data to restore, and the old
-- code would read the empty defaults as "unknown" rather than as a real measurement.
BEGIN;

ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "completeness" text NOT NULL DEFAULT 'unknown';
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "completeness_head_sha" text;
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "completeness_checked_at" timestamptz;
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "missing_files" jsonb NOT NULL DEFAULT '[]';
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "unverified_files" jsonb NOT NULL DEFAULT '[]';
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "evidence" text;
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "conflict_files" jsonb NOT NULL DEFAULT '[]';
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "conflict_head_sha" text;
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "resolution_conversation_id" uuid REFERENCES "public"."conversations"("id") ON DELETE SET NULL;
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "resolution_task_id" uuid REFERENCES "public"."task_links"("id") ON DELETE SET NULL;
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "resolution_requested_by" uuid REFERENCES "public"."owners"("id") ON DELETE SET NULL;
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "resolution_requested_at" timestamptz;

ALTER TABLE "public"."rollback_requests" DROP COLUMN IF EXISTS "base_parent_sha";

DELETE FROM drizzle.__drizzle_migrations WHERE hash = :'hash';

COMMIT;
