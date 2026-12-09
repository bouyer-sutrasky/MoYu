ALTER TABLE "repositories" ADD COLUMN "pending_binding_token" uuid;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "pending_binding_started_at" timestamp with time zone;