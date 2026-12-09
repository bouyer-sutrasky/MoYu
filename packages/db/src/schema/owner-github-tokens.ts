import { bigint, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { owners } from './owners';

/**
 * Encrypted per-member GitHub Fine-grained PAT used exclusively to create
 * public GitHub Issues under the initiating member's real human account.
 * PR creation, checks, merges and rollbacks remain on the GitHub App identity.
 */
export const ownerGithubTokens = pgTable('owner_github_tokens', {
  ownerId: uuid('owner_id')
    .primaryKey()
    .references(() => owners.id, { onDelete: 'cascade' }),
  githubLogin: text('github_login').notNull(),
  githubUserId: bigint('github_user_id', { mode: 'number' }).notNull(),
  tokenCiphertext: text('token_ciphertext').notNull(),
  tokenPreview: text('token_preview').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type OwnerGithubToken = typeof ownerGithubTokens.$inferSelect;
export type NewOwnerGithubToken = typeof ownerGithubTokens.$inferInsert;
