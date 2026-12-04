CREATE TABLE "publication_operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"source_owner_id" uuid NOT NULL,
	"client_request_id" text NOT NULL,
	"request_fingerprint" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"base_branch" text NOT NULL,
	"model_id" text,
	"model_reasoning_effort" text,
	"source_conversation_id" uuid,
	"state" text DEFAULT 'publishing' NOT NULL,
	"issue_id" bigint,
	"issue_number" integer,
	"issue_url" text,
	"issue_author_login" text,
	"issue_author_id" bigint,
	"conversation_id" uuid,
	"task_id" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error" text,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "publication_operations_state_check" CHECK ("publication_operations"."state" in ('publishing', 'published', 'failed')),
	CONSTRAINT "publication_operations_attempts_nonnegative" CHECK ("publication_operations"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "published_task_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"remote_id" bigint,
	"remote_number" integer NOT NULL,
	"url" text NOT NULL,
	"head_sha" text,
	"author_login" text,
	"author_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "published_task_links_kind_check" CHECK ("published_task_links"."kind" in ('issue', 'pull_request')),
	CONSTRAINT "published_task_links_remote_number_positive" CHECK ("published_task_links"."remote_number" > 0)
);
--> statement-breakpoint
ALTER TABLE "organization_publications" DROP CONSTRAINT "organization_publications_pr_state_check";--> statement-breakpoint
ALTER TABLE "organization_publications" ALTER COLUMN "pr_state" SET DEFAULT 'published';--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "issue_id" bigint;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "pr_id" bigint;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "pr_author_login" text;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "pr_author_id" bigint;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "bot_login" text;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD COLUMN "bot_id" bigint;--> statement-breakpoint
ALTER TABLE "publication_operations" ADD CONSTRAINT "publication_operations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publication_operations" ADD CONSTRAINT "publication_operations_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publication_operations" ADD CONSTRAINT "publication_operations_source_owner_id_owners_id_fk" FOREIGN KEY ("source_owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publication_operations" ADD CONSTRAINT "publication_operations_source_conversation_id_conversations_id_fk" FOREIGN KEY ("source_conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publication_operations" ADD CONSTRAINT "publication_operations_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publication_operations" ADD CONSTRAINT "publication_operations_task_id_task_links_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task_links"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "published_task_links" ADD CONSTRAINT "published_task_links_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "published_task_links" ADD CONSTRAINT "published_task_links_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "published_task_links" ADD CONSTRAINT "published_task_links_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "published_task_links" ADD CONSTRAINT "published_task_links_task_id_task_links_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "publication_operations_owner_request_uq" ON "publication_operations" USING btree ("source_owner_id","repository_id","client_request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "publication_operations_repository_issue_uq" ON "publication_operations" USING btree ("repository_id","issue_number") WHERE "publication_operations"."issue_number" is not null;--> statement-breakpoint
CREATE INDEX "publication_operations_work_idx" ON "publication_operations" USING btree ("state","updated_at");--> statement-breakpoint
CREATE INDEX "publication_operations_owner_idx" ON "publication_operations" USING btree ("source_owner_id","repository_id");--> statement-breakpoint
CREATE UNIQUE INDEX "published_task_links_remote_uq" ON "published_task_links" USING btree ("repository_id","kind","remote_number");--> statement-breakpoint
CREATE UNIQUE INDEX "published_task_links_task_kind_uq" ON "published_task_links" USING btree ("task_id","kind");--> statement-breakpoint
CREATE INDEX "published_task_links_task_idx" ON "published_task_links" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "published_task_links_conversation_idx" ON "published_task_links" USING btree ("conversation_id");--> statement-breakpoint
ALTER TABLE "organization_publications" ADD CONSTRAINT "organization_publications_pr_state_check" CHECK ("organization_publications"."pr_state" in ('published', 'open', 'merged', 'closed'));