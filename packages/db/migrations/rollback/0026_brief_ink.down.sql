-- Reverse 0026: remove organisation membership, shared-repository binding and
-- the published team-activity table.
--
-- Run with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--   -v hash="$(sha256sum packages/db/migrations/0026_brief_ink.sql | cut -d' ' -f1)" \
--   -f packages/db/migrations/rollback/0026_brief_ink.down.sql
--
-- Safety notes:
--   * Refuse while any repository is bound to an organisation, or while a
--     published team-activity row exists. Dropping those rows would make the
--     old single-owner build treat a shared repository as personal and lose the
--     published Issue/PR index. Unbind repositories and export organisation
--     publications first.
--   * Personal repositories and the rest of the existing schema are untouched.
BEGIN;

DO $$
DECLARE
  bound_repositories bigint;
  published_rows bigint;
BEGIN
  SELECT count(*) INTO bound_repositories
    FROM "public"."repositories"
   WHERE "organization_id" IS NOT NULL;
  IF bound_repositories > 0 THEN
    RAISE EXCEPTION 'Refusing to reverse 0026: % repository row(s) are bound to an organisation. Unbind them first.', bound_repositories;
  END IF;

  SELECT count(*) INTO published_rows FROM "public"."organization_publications";
  IF published_rows > 0 THEN
    RAISE EXCEPTION 'Refusing to reverse 0026: % published team-activity row(s) exist. Export them first.', published_rows;
  END IF;
END $$;

ALTER TABLE "public"."repositories" DROP CONSTRAINT IF EXISTS "repositories_organization_id_organizations_id_fk";
ALTER TABLE "public"."repositories" DROP COLUMN IF EXISTS "organization_id";

DROP TABLE IF EXISTS "public"."organization_publications";
DROP TABLE IF EXISTS "public"."organization_members";
DROP TABLE IF EXISTS "public"."organizations";

DELETE FROM drizzle.__drizzle_migrations
 WHERE hash = :'hash';

COMMIT;
