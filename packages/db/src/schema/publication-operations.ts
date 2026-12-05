import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { conversations } from './conversations';
import { organizations } from './organizations';
import { owners } from './owners';
import { repositories } from './repositories';
import { taskLinks } from './task-links';

/**
 * One private "publish to GitHub and start" request. It records the initiating
 * account, the target repository, the confirmed title/body snapshot, the client
 * request id and the pending local delivery before GitHub is touched, so a
 * repeated click is answered from the same row and a retry can reconcile the
 * remote object instead of creating a second Issue.
 *
 * The row is private: `GET /publications` only returns rows of the current
 * account. The public team-activity projection is written separately after the
 * Issue exists.
 */
export const publicationOperations = pgTable(
  'publication_operations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'restrict' }),
    /** The member who confirmed this snapshot; not derivable from a browser name. */
    sourceOwnerId: uuid('source_owner_id')
      .notNull()
      .references(() => owners.id, { onDelete: 'cascade' }),
    clientRequestId: text('client_request_id').notNull(),
    /** SHA-256 of the confirmed payload; a reused key with a different payload is a 409. */
    requestFingerprint: text('request_fingerprint').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    baseBranch: text('base_branch').notNull(),
    modelId: text('model_id'),
    modelReasoningEffort: text('model_reasoning_effort'),
    /** Private discussion task the snapshot came from, when published after "先讨论". */
    sourceConversationId: uuid('source_conversation_id').references(() => conversations.id, {
      onDelete: 'set null',
    }),
    /** `publishing` holds an uncertain remote outcome; only a confirmed failure is `failed`. */
    state: text('state').notNull().default('publishing'),
    /** GitHub's numeric Issue database id, saved before any private task row is created. */
    issueId: bigint('issue_id', { mode: 'number' }),
    issueNumber: integer('issue_number'),
    issueUrl: text('issue_url'),
    /** The GitHub identity that created the Issue (installation bot or dedicated account). */
    issueAuthorLogin: text('issue_author_login'),
    issueAuthorId: bigint('issue_author_id', { mode: 'number' }),
    /** Private conversation and task created after the remote Issue exists. */
    conversationId: uuid('conversation_id').references(() => conversations.id, {
      onDelete: 'set null',
    }),
    taskId: uuid('task_id').references(() => taskLinks.id, { onDelete: 'set null' }),
    attempts: integer('attempts').notNull().default(0),
    error: text('error'),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('publication_operations_owner_request_uq').on(
      table.sourceOwnerId,
      table.repositoryId,
      table.clientRequestId,
    ),
    uniqueIndex('publication_operations_repository_issue_uq')
      .on(table.repositoryId, table.issueNumber)
      .where(sql`${table.issueNumber} is not null`),
    index('publication_operations_work_idx').on(table.state, table.updatedAt),
    index('publication_operations_owner_idx').on(table.sourceOwnerId, table.repositoryId),
    check(
      'publication_operations_state_check',
      sql`${table.state} in ('publishing', 'published', 'failed')`,
    ),
    check('publication_operations_attempts_nonnegative', sql`${table.attempts} >= 0`),
  ],
);

export type PublicationOperation = typeof publicationOperations.$inferSelect;
export type NewPublicationOperation = typeof publicationOperations.$inferInsert;
