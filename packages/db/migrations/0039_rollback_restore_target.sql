-- Restore-target rollback semantics (stage 5, issue #128).
--
-- A rollback now restores the whole tree of the source PR's first parent instead
-- of reverse-applying the PR and keeping later commits. That removes the automatic
-- completeness verdict, the conflicted-path bookkeeping and the conflict-resolution
-- task, and adds the one SHA a merge must reproduce.
ALTER TABLE "public"."rollback_requests"
  ADD COLUMN IF NOT EXISTS "base_parent_sha" text;

ALTER TABLE "public"."rollback_requests"
  DROP CONSTRAINT IF EXISTS "rollback_requests_completeness_check",
  DROP COLUMN IF EXISTS "completeness",
  DROP COLUMN IF EXISTS "completeness_head_sha",
  DROP COLUMN IF EXISTS "completeness_checked_at",
  DROP COLUMN IF EXISTS "missing_files",
  DROP COLUMN IF EXISTS "unverified_files",
  DROP COLUMN IF EXISTS "evidence",
  DROP COLUMN IF EXISTS "conflict_files",
  DROP COLUMN IF EXISTS "conflict_head_sha",
  DROP COLUMN IF EXISTS "resolution_conversation_id",
  DROP COLUMN IF EXISTS "resolution_task_id",
  DROP COLUMN IF EXISTS "resolution_requested_by",
  DROP COLUMN IF EXISTS "resolution_requested_at";
