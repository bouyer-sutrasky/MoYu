-- Reverse 0040: remove the owner-confirmation mirrors and approval audit.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0040_giant_omega_sentinel.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0040_giant_omega_sentinel.down.sql
--
-- Safety notes:
--   * `task_approvals` is the only platform-side record of which account approved
--     or rejected which real runtime approval request. Export it before reversing.
--   * The three task_operation_kind values cannot be removed from a PostgreSQL
--     enum without rewriting the type. Reversing the application code is safe while
--     they remain: older code never inserts them. A full type rebuild is not done
--     here because it would lock and rewrite `task_operations`.
--   * Task rows keep their history; only the new mirror columns are dropped.
BEGIN;

DROP TABLE IF EXISTS "public"."task_approvals";

ALTER TABLE "public"."task_operations" DROP COLUMN IF EXISTS "requested_by";

ALTER TABLE "public"."task_links"
  DROP COLUMN IF EXISTS "runtime_ended",
  DROP COLUMN IF EXISTS "completed_confirmed_at",
  DROP COLUMN IF EXISTS "completed_confirmed_by",
  DROP COLUMN IF EXISTS "reopened_at",
  DROP COLUMN IF EXISTS "reopened_by",
  DROP COLUMN IF EXISTS "reopen_count",
  DROP COLUMN IF EXISTS "pending_approvals";

DROP TYPE IF EXISTS "public"."task_approval_state";

DELETE FROM drizzle.__drizzle_migrations WHERE hash = :'hash';

COMMIT;
