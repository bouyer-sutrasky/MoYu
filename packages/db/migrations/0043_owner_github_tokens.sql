CREATE TABLE "owner_github_tokens" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"github_login" text NOT NULL,
	"github_user_id" bigint NOT NULL,
	"token_ciphertext" text NOT NULL,
	"token_preview" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "owner_github_tokens" ADD CONSTRAINT "owner_github_tokens_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;
