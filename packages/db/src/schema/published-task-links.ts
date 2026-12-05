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
import { repositories } from './repositories';
import { taskLinks } from './task-links';

/**
 * Trusted mapping from a published GitHub object to the one private task that
 * owns its execution. Dispatcher imports of a shared repository consult this
 * table by remote object number/id instead of guessing an owner from the
 * repository owner or from the PR body signature.
 *
 * `kind=issue` is written when the publication is created; `kind=pull_request`
 * is written when the runtime reports the PR and refreshed with the real
 * numeric id, head SHA and author from GitHub. The table is internal: team
 * activity still reads only `organization_publications`.
 */
export const publishedTaskLinks = pgTable(
  'published_task_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'restrict' }),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id')
      .notNull()
      .references(() => taskLinks.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    remoteId: bigint('remote_id', { mode: 'number' }),
    remoteNumber: integer('remote_number').notNull(),
    url: text('url').notNull(),
    /** Full head SHA for a PR; null for an Issue or until GitHub reports it. */
    headSha: text('head_sha'),
    /** GitHub identity that authored the remote object. */
    authorLogin: text('author_login'),
    authorId: bigint('author_id', { mode: 'number' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('published_task_links_remote_uq').on(
      table.repositoryId,
      table.kind,
      table.remoteNumber,
    ),
    uniqueIndex('published_task_links_task_kind_uq').on(table.taskId, table.kind),
    index('published_task_links_task_idx').on(table.taskId),
    index('published_task_links_conversation_idx').on(table.conversationId),
    check('published_task_links_kind_check', sql`${table.kind} in ('issue', 'pull_request')`),
    check('published_task_links_remote_number_positive', sql`${table.remoteNumber} > 0`),
  ],
);

export type PublishedTaskLink = typeof publishedTaskLinks.$inferSelect;
export type NewPublishedTaskLink = typeof publishedTaskLinks.$inferInsert;
