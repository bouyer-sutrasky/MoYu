CREATE TYPE "public"."account_role" AS ENUM('admin', 'member');--> statement-breakpoint
CREATE TYPE "public"."account_status" AS ENUM('active', 'disabled');--> statement-breakpoint
CREATE TYPE "public"."auth_challenge_purpose" AS ENUM('login', 'admin_unlock', 'registration');--> statement-breakpoint
CREATE TYPE "public"."session_auth_method" AS ENUM('name', 'passkey');--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_enum enum
      JOIN pg_type type ON type.oid = enum.enumtypid
     WHERE type.typname = 'bootstrap_code_purpose'
       AND enum.enumlabel = 'enrollment'
  ) THEN
    EXECUTE 'ALTER TYPE "public"."bootstrap_code_purpose" ADD VALUE ''enrollment''';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "auth_challenges" ADD COLUMN "purpose" "auth_challenge_purpose";--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "login_name" text;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "login_name_normalized" text;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "role" "account_role" DEFAULT 'member' NOT NULL;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "status" "account_status" DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "login_verification_required" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "auth_method" "session_auth_method" DEFAULT 'passkey' NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "admin_unlocked_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "owners_login_name_normalized_uq" ON "owners" USING btree ("login_name_normalized") WHERE "owners"."login_name_normalized" is not null;