-- Reverse 0025: remove the multi-account columns, purpose binding and indexes.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0025_colossal_star_brand.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0025_colossal_star_brand.down.sql
--
-- Safety notes:
--   * Refuse while more than one account row exists, or while any account still
--     has a login name, because dropping that data cannot be undone and an old
--     single-owner build would attribute every row to the first owner.
--   * PostgreSQL cannot remove an enum value; bootstrap_code_purpose keeps the
--     unused 'enrollment' value after this rollback. New enum types are dropped.
--   * Export account rows and their owner UUIDs before running this if the
--     multi-account data may be needed again.
BEGIN;

DO $$
DECLARE
  account_rows bigint;
BEGIN
  SELECT count(*) INTO account_rows FROM "public"."owners";
  IF account_rows > 1 THEN
    RAISE EXCEPTION 'Refusing to reverse 0025: % owner rows exist. Export account data and reduce to the single legacy owner first.', account_rows;
  END IF;
END $$;

DROP INDEX IF EXISTS "public"."owners_login_name_normalized_uq";

ALTER TABLE "public"."sessions" DROP COLUMN IF EXISTS "admin_unlocked_at";
ALTER TABLE "public"."sessions" DROP COLUMN IF EXISTS "auth_method";
ALTER TABLE "public"."owners" DROP COLUMN IF EXISTS "login_verification_required";
ALTER TABLE "public"."owners" DROP COLUMN IF EXISTS "status";
ALTER TABLE "public"."owners" DROP COLUMN IF EXISTS "role";
ALTER TABLE "public"."owners" DROP COLUMN IF EXISTS "login_name_normalized";
ALTER TABLE "public"."owners" DROP COLUMN IF EXISTS "login_name";
ALTER TABLE "public"."auth_challenges" DROP COLUMN IF EXISTS "purpose";

DROP TYPE IF EXISTS "public"."session_auth_method";
DROP TYPE IF EXISTS "public"."auth_challenge_purpose";
DROP TYPE IF EXISTS "public"."account_status";
DROP TYPE IF EXISTS "public"."account_role";

DELETE FROM drizzle.__drizzle_migrations
 WHERE hash = :'hash';

COMMIT;
