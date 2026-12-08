-- Reverse 0039: restore the reverse-application bookkeeping columns.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0039_rollback_restore_target.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0039_rollback_restore_target.down.sql
--
-- Safety note: the columns are recreated empty. Rollback history written under the
-- restore-target contract has no completeness/conflict data to restore, and the old
-- code would read the empty defaults as "unknown" rather than as a real measurement.
-- The deleted history is therefore gone; export `rollback_requests` before reversing
-- if the old fields must be kept.
--
-- `evidence` is restored because it belongs to 0038: reversing only this migration
-- has to leave the schema 0038 produced, otherwise the ledger says "at 0038" while
-- the column that version introduced is missing.
BEGIN;

-- The guarded DROPs below are expected to be no-ops on a fully migrated database;
-- their NOTICEs are not failures, and psql writes NOTICEs to stderr.
SET LOCAL client_min_messages = warning;

ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "completeness" text NOT NULL DEFAULT 'unknown';
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "completeness_head_sha" text;
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "completeness_checked_at" timestamptz;
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "missing_files" jsonb NOT NULL DEFAULT '[]';
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "unverified_files" jsonb NOT NULL DEFAULT '[]';
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "conflict_files" jsonb NOT NULL DEFAULT '[]';
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "conflict_head_sha" text;
-- 0038 added `evidence`; 0039 dropped it. Reversing only 0039 must land exactly on
-- the 0038 schema, so the column comes back here and 0038's own reverse removes it.
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "evidence" text;
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "resolution_conversation_id" uuid;
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "resolution_task_id" uuid;
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "resolution_requested_by" uuid;
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "resolution_requested_at" timestamptz;

-- Recreate the original named constraints. 0032 created them with these exact
-- names, so a reverse has to reproduce the schema it replaced rather than an
-- equivalent one: a later forward migration and any tooling that inspects by name
-- both depend on it.
-- Guarded: a database migrated only up to an earlier revision may still carry the
-- original constraint, and re-adding it would fail. Dropping first makes the reverse
-- idempotent while still producing the exact original definition.
ALTER TABLE "public"."rollback_requests" DROP CONSTRAINT IF EXISTS "rollback_requests_completeness_check";
ALTER TABLE "public"."rollback_requests" ADD CONSTRAINT "rollback_requests_completeness_check" CHECK ("rollback_requests"."completeness" in ('unknown', 'partial', 'complete'));
ALTER TABLE "public"."rollback_requests" DROP CONSTRAINT IF EXISTS "rollback_requests_resolution_conversation_id_conversations_id_f";
ALTER TABLE "public"."rollback_requests" ADD CONSTRAINT "rollback_requests_resolution_conversation_id_conversations_id_f" FOREIGN KEY ("resolution_conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;
ALTER TABLE "public"."rollback_requests" DROP CONSTRAINT IF EXISTS "rollback_requests_resolution_task_id_task_links_id_fk";
ALTER TABLE "public"."rollback_requests" ADD CONSTRAINT "rollback_requests_resolution_task_id_task_links_id_fk" FOREIGN KEY ("resolution_task_id") REFERENCES "public"."task_links"("id") ON DELETE set null ON UPDATE no action;
ALTER TABLE "public"."rollback_requests" DROP CONSTRAINT IF EXISTS "rollback_requests_resolution_requested_by_owners_id_fk";
ALTER TABLE "public"."rollback_requests" ADD CONSTRAINT "rollback_requests_resolution_requested_by_owners_id_fk" FOREIGN KEY ("resolution_requested_by") REFERENCES "public"."owners"("id") ON DELETE set null ON UPDATE no action;

ALTER TABLE "public"."rollback_requests" DROP COLUMN IF EXISTS "base_parent_sha";

DELETE FROM drizzle.__drizzle_migrations WHERE hash = :'hash';

COMMIT;
