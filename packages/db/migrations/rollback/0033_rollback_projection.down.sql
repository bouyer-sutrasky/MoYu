-- Reverse 0033: remove the stage-5 rollback projection from team activity.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0033_rollback_projection.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0033_rollback_projection.down.sql
--
-- Safety notes:
--   * Refuse while any publication row records a rollback. `rollback_requests`
--     keeps the full history, but dropping these columns would make an already
--     rolled-back PR look rollback-eligible to the older build. Export the
--     projection (or roll back every rollback PR first) before reversing.
BEGIN;

DO $$
DECLARE
  projected bigint;
BEGIN
  SELECT count(*) INTO projected
    FROM "public"."organization_publications"
   WHERE rollback_state IS NOT NULL OR rollback_merged_sha IS NOT NULL;

  IF projected > 0 THEN
    RAISE EXCEPTION 'Refusing to reverse 0033: % publication row(s) record a rollback. Export them first.', projected;
  END IF;
END $$;

ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "rollback_merged_at";
ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "rollback_merged_sha";
ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "rollback_completeness";
ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "rollback_requested_by";
ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "rollback_state";
ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "rollback_pr_url";
ALTER TABLE "public"."organization_publications" DROP COLUMN IF EXISTS "rollback_pr_number";

DELETE FROM drizzle.__drizzle_migrations WHERE hash = :'hash';

COMMIT;
