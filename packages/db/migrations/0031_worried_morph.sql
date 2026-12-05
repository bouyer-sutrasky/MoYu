CREATE TABLE "publication_merge_operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"publication_id" uuid NOT NULL,
	"kind" text DEFAULT 'merge' NOT NULL,
	"pr_number" integer NOT NULL,
	"pr_id" bigint,
	"source_owner_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"client_request_id" text NOT NULL,
	"expected_head_sha" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"execution_login" text,
	"execution_id" bigint,
	"merged_sha" text,
	"merged_at" timestamp with time zone,
	"enqueued_at" timestamp with time zone,
	"message" text,
	"response" jsonb,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_checked_at" timestamp with time zone,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "publication_merge_operations_kind_check" CHECK ("publication_merge_operations"."kind" in ('merge', 'rollback')),
	CONSTRAINT "publication_merge_operations_state_check" CHECK ("publication_merge_operations"."state" in ('pending', 'merging', 'enqueued', 'dequeued', 'merged', 'failed', 'superseded')),
	CONSTRAINT "publication_merge_operations_head_check" CHECK (length("publication_merge_operations"."expected_head_sha") between 40 and 64),
	CONSTRAINT "publication_merge_operations_attempts_nonnegative" CHECK ("publication_merge_operations"."attempts" >= 0),
	CONSTRAINT "publication_merge_operations_pr_positive" CHECK ("publication_merge_operations"."pr_number" > 0)
);
--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "pr_base_branch" text;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "pr_mergeable" boolean;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "pr_merge_state_status" text;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "checks_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "merged_sha" text;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "merged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "publication_merge_operations" ADD CONSTRAINT "publication_merge_operations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publication_merge_operations" ADD CONSTRAINT "publication_merge_operations_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publication_merge_operations" ADD CONSTRAINT "publication_merge_operations_publication_id_organization_publications_id_fk" FOREIGN KEY ("publication_id") REFERENCES "public"."organization_publications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publication_merge_operations" ADD CONSTRAINT "publication_merge_operations_source_owner_id_owners_id_fk" FOREIGN KEY ("source_owner_id") REFERENCES "public"."owners"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publication_merge_operations" ADD CONSTRAINT "publication_merge_operations_requested_by_owners_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."owners"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "publication_merge_operations_head_uq" ON "publication_merge_operations" USING btree ("repository_id","pr_number","expected_head_sha");--> statement-breakpoint
CREATE UNIQUE INDEX "publication_merge_operations_request_uq" ON "publication_merge_operations" USING btree ("requested_by","repository_id","client_request_id");--> statement-breakpoint
CREATE INDEX "publication_merge_operations_work_idx" ON "publication_merge_operations" USING btree ("state","updated_at");--> statement-breakpoint
CREATE INDEX "publication_merge_operations_publication_idx" ON "publication_merge_operations" USING btree ("publication_id");