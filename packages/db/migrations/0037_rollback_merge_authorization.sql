ALTER TABLE "publication_merge_operations" ADD COLUMN IF NOT EXISTS "authorized_by" uuid;
ALTER TABLE "publication_merge_operations" ADD COLUMN IF NOT EXISTS "authorized_at" timestamp with time zone;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'publication_merge_operations_authorized_by_owners_id_fk'
  ) THEN
    ALTER TABLE "publication_merge_operations"
      ADD CONSTRAINT "publication_merge_operations_authorized_by_owners_id_fk"
      FOREIGN KEY ("authorized_by") REFERENCES "public"."owners"("id") ON DELETE restrict;
  END IF;
END $$;

-- Existing rollback operations were requested under the previous rule (any
-- member). They have no passkey-authorised administrator, so record that absence
-- honestly instead of inventing an authoriser; the worker refuses to execute them.
