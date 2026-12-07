-- Record how much of the rollback measurement was actually read.
--
-- `completeness` is the conclusion ("does the reverse application restore the
-- original behaviour?"); `evidence` is the coverage ("did we manage to read every
-- snapshot at all?"). Keeping them apart means a readable conflict that text cannot
-- settle is reported as needing review, while a truncated comparison or tree read is
-- reported as missing evidence instead of looking like readable content.
ALTER TABLE "public"."rollback_requests" ADD COLUMN IF NOT EXISTS "evidence" text;
