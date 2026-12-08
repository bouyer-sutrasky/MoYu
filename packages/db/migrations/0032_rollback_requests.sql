CREATE TABLE "rollback_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"publication_id" uuid NOT NULL,
	"source_pr_number" integer NOT NULL,
	"source_pr_url" text NOT NULL,
	"source_merged_sha" text NOT NULL,
	"source_base_branch" text NOT NULL,
	"base_commit" text,
	"requested_by" uuid NOT NULL,
	"client_request_id" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"branch" text,
	"pr_id" bigint,
	"pr_number" integer,
	"pr_url" text,
	"pr_head_sha" text,
	"pr_title" text,
	"pr_state" text,
	"completeness" text DEFAULT 'unknown' NOT NULL,
	"completeness_checked_at" timestamp with time zone,
	"missing_files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"conflict_files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"resolution_conversation_id" uuid,
	"resolution_task_id" uuid,
	"resolution_requested_by" uuid,
	"resolution_requested_at" timestamp with time zone,
	"message" text,
	"response" jsonb,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"merged_sha" text,
	"merged_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rollback_requests_state_check" CHECK ("rollback_requests"."state" in ('pending', 'creating', 'conflict', 'open', 'closed', 'merged', 'failed')),
	CONSTRAINT "rollback_requests_completeness_check" CHECK ("rollback_requests"."completeness" in ('unknown', 'partial', 'complete')),
	CONSTRAINT "rollback_requests_source_sha_check" CHECK (length("rollback_requests"."source_merged_sha") between 40 and 64),
	CONSTRAINT "rollback_requests_attempts_nonnegative" CHECK ("rollback_requests"."attempts" >= 0),
	CONSTRAINT "rollback_requests_source_pr_positive" CHECK ("rollback_requests"."source_pr_number" > 0)
);
--> statement-breakpoint
ALTER TABLE "rollback_requests" ADD CONSTRAINT "rollback_requests_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rollback_requests" ADD CONSTRAINT "rollback_requests_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rollback_requests" ADD CONSTRAINT "rollback_requests_publication_id_organization_publications_id_fk" FOREIGN KEY ("publication_id") REFERENCES "public"."organization_publications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rollback_requests" ADD CONSTRAINT "rollback_requests_requested_by_owners_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."owners"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rollback_requests" ADD CONSTRAINT "rollback_requests_resolution_conversation_id_conversations_id_fk" FOREIGN KEY ("resolution_conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rollback_requests" ADD CONSTRAINT "rollback_requests_resolution_task_id_task_links_id_fk" FOREIGN KEY ("resolution_task_id") REFERENCES "public"."task_links"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rollback_requests" ADD CONSTRAINT "rollback_requests_resolution_requested_by_owners_id_fk" FOREIGN KEY ("resolution_requested_by") REFERENCES "public"."owners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "rollback_requests_request_uq" ON "rollback_requests" USING btree ("requested_by","repository_id","client_request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "rollback_requests_active_uq" ON "rollback_requests" USING btree ("repository_id","publication_id","source_merged_sha") WHERE "rollback_requests"."state" in ('pending', 'creating', 'conflict', 'open');--> statement-breakpoint
CREATE INDEX "rollback_requests_work_idx" ON "rollback_requests" USING btree ("state","updated_at");--> statement-breakpoint
CREATE INDEX "rollback_requests_publication_idx" ON "rollback_requests" USING btree ("publication_id","created_at");