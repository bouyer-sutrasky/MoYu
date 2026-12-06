ALTER TABLE "organization_publications" ADD COLUMN "rollback_pr_number" integer;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "rollback_pr_url" text;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "rollback_state" text;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "rollback_requested_by" uuid;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "rollback_completeness" text;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "rollback_merged_sha" text;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "rollback_merged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD CONSTRAINT "organization_publications_rollback_requested_by_owners_id_fk" FOREIGN KEY ("rollback_requested_by") REFERENCES "public"."owners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD CONSTRAINT "organization_publications_rollback_state_check" CHECK ("organization_publications"."rollback_state" is null or "organization_publications"."rollback_state" in ('pending', 'creating', 'conflict', 'open', 'closed', 'merged', 'failed'));--> statement-breakpoint
ALTER TABLE "organization_publications" ADD CONSTRAINT "organization_publications_rollback_completeness_check" CHECK ("organization_publications"."rollback_completeness" is null or "organization_publications"."rollback_completeness" in ('unknown', 'partial', 'complete'));