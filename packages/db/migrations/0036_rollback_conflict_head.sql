ALTER TABLE "rollback_requests" ADD COLUMN IF NOT EXISTS "conflict_head_sha" text;
-- Existing conflicted rows already know the head they were measured at; adopt it so
-- a resolution pushed after this migration is detected as a new head.
UPDATE "rollback_requests"
SET "conflict_head_sha" = "completeness_head_sha"
WHERE "conflict_head_sha" IS NULL
  AND jsonb_array_length("conflict_files") > 0;
