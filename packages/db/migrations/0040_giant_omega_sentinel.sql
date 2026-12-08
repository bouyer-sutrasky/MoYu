DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'task_approval_state') THEN
    CREATE TYPE "public"."task_approval_state" AS ENUM('pending', 'approved', 'rejected', 'cancelled');
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
                  WHERE t.typname = 'task_operation_kind' AND e.enumlabel = 'complete') THEN
    ALTER TYPE "public"."task_operation_kind" ADD VALUE 'complete';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
                  WHERE t.typname = 'task_operation_kind' AND e.enumlabel = 'reopen') THEN
    ALTER TYPE "public"."task_operation_kind" ADD VALUE 'reopen';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
                  WHERE t.typname = 'task_operation_kind' AND e.enumlabel = 'approval') THEN
    ALTER TYPE "public"."task_operation_kind" ADD VALUE 'approval';
  END IF;
END $$;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "task_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"approval_id" text NOT NULL,
	"action" text NOT NULL,
	"details" text,
	"state" "task_approval_state" DEFAULT 'pending' NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"decision_note" text,
	"decision_operation_id" uuid,
	"runtime_evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "task_links" ADD COLUMN IF NOT EXISTS "runtime_ended" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "task_links" ADD COLUMN IF NOT EXISTS "completed_confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_links" ADD COLUMN IF NOT EXISTS "completed_confirmed_by" uuid;--> statement-breakpoint
ALTER TABLE "task_links" ADD COLUMN IF NOT EXISTS "reopened_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_links" ADD COLUMN IF NOT EXISTS "reopened_by" uuid;--> statement-breakpoint
ALTER TABLE "task_links" ADD COLUMN IF NOT EXISTS "reopen_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "task_links" ADD COLUMN IF NOT EXISTS "pending_approvals" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "task_operations" ADD COLUMN IF NOT EXISTS "requested_by" uuid;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'task_approvals_task_id_task_links_id_fk') THEN
    ALTER TABLE "task_approvals" ADD CONSTRAINT "task_approvals_task_id_task_links_id_fk"
      FOREIGN KEY ("task_id") REFERENCES "public"."task_links"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'task_approvals_repository_id_repositories_id_fk') THEN
    ALTER TABLE "task_approvals" ADD CONSTRAINT "task_approvals_repository_id_repositories_id_fk"
      FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'task_approvals_decided_by_owners_id_fk') THEN
    ALTER TABLE "task_approvals" ADD CONSTRAINT "task_approvals_decided_by_owners_id_fk"
      FOREIGN KEY ("decided_by") REFERENCES "public"."owners"("id") ON DELETE set null ON UPDATE no action;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'task_approvals_decision_operation_id_task_operations_id_fk') THEN
    ALTER TABLE "task_approvals" ADD CONSTRAINT "task_approvals_decision_operation_id_task_operations_id_fk"
      FOREIGN KEY ("decision_operation_id") REFERENCES "public"."task_operations"("id") ON DELETE set null ON UPDATE no action;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'task_links_completed_confirmed_by_owners_id_fk') THEN
    ALTER TABLE "task_links" ADD CONSTRAINT "task_links_completed_confirmed_by_owners_id_fk"
      FOREIGN KEY ("completed_confirmed_by") REFERENCES "public"."owners"("id") ON DELETE set null ON UPDATE no action;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'task_links_reopened_by_owners_id_fk') THEN
    ALTER TABLE "task_links" ADD CONSTRAINT "task_links_reopened_by_owners_id_fk"
      FOREIGN KEY ("reopened_by") REFERENCES "public"."owners"("id") ON DELETE set null ON UPDATE no action;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'task_operations_requested_by_owners_id_fk') THEN
    ALTER TABLE "task_operations" ADD CONSTRAINT "task_operations_requested_by_owners_id_fk"
      FOREIGN KEY ("requested_by") REFERENCES "public"."owners"("id") ON DELETE set null ON UPDATE no action;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'task_links_pending_approvals_nonnegative') THEN
    ALTER TABLE "task_links" ADD CONSTRAINT "task_links_pending_approvals_nonnegative"
      CHECK ("task_links"."pending_approvals" >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'task_links_reopen_count_nonnegative') THEN
    ALTER TABLE "task_links" ADD CONSTRAINT "task_links_reopen_count_nonnegative"
      CHECK ("task_links"."reopen_count" >= 0);
  END IF;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "task_approvals_task_approval_uq" ON "task_approvals" USING btree ("task_id","approval_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "task_approvals_task_state_idx" ON "task_approvals" USING btree ("task_id","state");
