ALTER TABLE "rollback_requests" ADD COLUMN IF NOT EXISTS "completeness_head_sha" text;
ALTER TABLE "rollback_requests" ADD COLUMN IF NOT EXISTS "unverified_files" jsonb DEFAULT '[]'::jsonb NOT NULL;
