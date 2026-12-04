CREATE TABLE "organization_publications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"issue_number" integer NOT NULL,
	"issue_url" text NOT NULL,
	"issue_title" text NOT NULL,
	"source_owner_id" uuid NOT NULL,
	"pr_number" integer,
	"pr_url" text,
	"pr_head_sha" text,
	"pr_state" text DEFAULT 'open' NOT NULL,
	"checks_state" text DEFAULT 'unknown' NOT NULL,
	"requested_merge_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_publications_pr_state_check" CHECK ("organization_publications"."pr_state" in ('open', 'merged', 'closed')),
	CONSTRAINT "organization_publications_checks_state_check" CHECK ("organization_publications"."checks_state" in ('pending', 'passed', 'failed', 'unknown'))
);
--> statement-breakpoint
CREATE TABLE "organization_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"role" "account_role" DEFAULT 'member' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"display_name" text NOT NULL,
	"github_org_login" text,
	"github_org_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "organization_id" uuid;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD CONSTRAINT "organization_publications_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD CONSTRAINT "organization_publications_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD CONSTRAINT "organization_publications_source_owner_id_owners_id_fk" FOREIGN KEY ("source_owner_id") REFERENCES "public"."owners"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_publications" ADD CONSTRAINT "organization_publications_requested_merge_by_owners_id_fk" FOREIGN KEY ("requested_merge_by") REFERENCES "public"."owners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_members" ADD CONSTRAINT "organization_members_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_members" ADD CONSTRAINT "organization_members_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "organization_publications_issue_uq" ON "organization_publications" USING btree ("organization_id","repository_id","issue_number");--> statement-breakpoint
CREATE UNIQUE INDEX "organization_publications_pr_uq" ON "organization_publications" USING btree ("repository_id","pr_number") WHERE "organization_publications"."pr_number" is not null;--> statement-breakpoint
CREATE INDEX "organization_publications_activity_idx" ON "organization_publications" USING btree ("organization_id","pr_state","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "organization_members_org_owner_uq" ON "organization_members" USING btree ("organization_id","owner_id");--> statement-breakpoint
CREATE INDEX "organization_members_owner_idx" ON "organization_members" USING btree ("owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "organizations_display_name_uq" ON "organizations" USING btree ("display_name");--> statement-breakpoint
CREATE UNIQUE INDEX "organizations_github_org_id_uq" ON "organizations" USING btree ("github_org_id") WHERE "organizations"."github_org_id" is not null;--> statement-breakpoint
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE set null ON UPDATE no action;