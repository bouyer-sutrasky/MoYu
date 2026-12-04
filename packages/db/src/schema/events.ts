import { sql } from 'drizzle-orm';
import {
  bigserial,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { conversations } from './conversations';
import { owners } from './owners';
import { repositories } from './repositories';
import { taskLinks } from './task-links';

/**
 * Persistent event log backing SSE catch-up. seq is a decimal string at the API
 * boundary; sourceEventId is the provider dedupe key for imported events.
 */
export const events = pgTable(
  'events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    seq: bigserial('seq', { mode: 'bigint' }).notNull(),
    /**
     * Persisted visibility scope. Events created for a conversation or task
     * store that owner here, so deleting the conversation/task later (cleanup)
     * cannot turn a private event into a repository broadcast. Null means the
     * event is a repository-level or global platform event.
     */
    ownerId: uuid('owner_id').references(() => owners.id, { onDelete: 'set null' }),
    type: text('type').notNull(),
    source: text('source').notNull().default('internal'),
    sourceEventId: text('source_event_id'),
    repositoryId: uuid('repository_id').references(() => repositories.id, {
      onDelete: 'set null',
    }),
    conversationId: uuid('conversation_id').references(() => conversations.id, {
      onDelete: 'set null',
    }),
    taskId: uuid('task_id').references(() => taskLinks.id, { onDelete: 'set null' }),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('events_seq_uq').on(table.seq),
    // Provider de-duplication is per repository: the same upstream event id in two
    // repositories is two different events, and a global index would refuse the
    // second one.
    uniqueIndex('events_source_event_uq')
      .on(table.repositoryId, table.source, table.sourceEventId)
      .where(sql`${table.sourceEventId} is not null`),
    index('events_owner_seq_idx').on(table.ownerId, table.seq),
    index('events_repository_seq_idx').on(table.repositoryId, table.seq),
    index('events_conversation_seq_idx').on(table.conversationId, table.seq),
  ],
);

export type Event = typeof events.$inferSelect;
export type NewEvent = typeof events.$inferInsert;
