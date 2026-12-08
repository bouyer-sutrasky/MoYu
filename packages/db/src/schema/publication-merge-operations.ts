import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { organizationPublications } from './organization-publications';
import { organizations } from './organizations';
import { owners } from './owners';
import { repositories } from './repositories';
import { rollbackRequests } from './rollback-requests';

/**
 * One member-confirmed merge attempt for exactly one rendered head SHA.
 *
 * The unique key `(repository_id, pr_number, expected_head_sha)` is what makes
 * two simultaneous clicks one operation: the first row wins and keeps the first
 * valid requester. The row is the audit record, preserving the task initiator
 * (`sourceOwnerId`), the member who requested the merge, the GitHub execution
 * identity, the approved full head SHA, the actual squash commit and all times.
 *
 * Stage 5's rollback PR uses the same table and the same judgement/execution
 * path (`kind='rollback'`); only the publication association remains the source
 * PR row.
 */
export const publicationMergeOperations = pgTable(
  'publication_merge_operations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'restrict' }),
    publicationId: uuid('publication_id')
      .notNull()
      .references(() => organizationPublications.id, { onDelete: 'cascade' }),
    /** `merge` for a task PR; `rollback` for the rollback PR's own merge. */
    kind: text('kind').notNull().default('merge'),
    /** The rollback request whose PR this operation merges; null for task PRs. */
    rollbackRequestId: uuid('rollback_request_id').references(() => rollbackRequests.id, {
      onDelete: 'cascade',
    }),
    prNumber: integer('pr_number').notNull(),
    prId: bigint('pr_id', { mode: 'number' }),
    /** Task initiator at request time, copied for the audit trail. */
    sourceOwnerId: uuid('source_owner_id')
      .notNull()
      .references(() => owners.id, { onDelete: 'restrict' }),
    /** First valid requesting member; later concurrent clicks do not replace it. */
    requestedBy: uuid('requested_by')
      .notNull()
      .references(() => owners.id, { onDelete: 'restrict' }),
    /**
     * The passkey-unlocked administrator who reviewed this exact head and
     * authorised the rollback merge. Null for ordinary task merges, which any
     * member may request.
     */
    authorizedBy: uuid('authorized_by').references(() => owners.id, { onDelete: 'restrict' }),
    authorizedAt: timestamp('authorized_at', { withTimezone: true }),
    clientRequestId: text('client_request_id').notNull(),
    /** The complete head SHA the member saw and confirmed. */
    expectedHeadSha: text('expected_head_sha').notNull(),
    state: text('state').notNull().default('pending'),
    /** GitHub App installation identity that executed (or will execute) the merge. */
    executionLogin: text('execution_login'),
    executionId: bigint('execution_id', { mode: 'number' }),
    /** The actual squash commit GitHub reports after the merge. */
    mergedSha: text('merged_sha'),
    mergedAt: timestamp('merged_at', { withTimezone: true }),
    enqueuedAt: timestamp('enqueued_at', { withTimezone: true }),
    /** Readable status/disable reason; never contains a credential. */
    message: text('message'),
    /** Raw GitHub merge response subset, kept for diagnosing queue behaviour. */
    response: jsonb('response'),
    attempts: integer('attempts').notNull().default(0),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
    /**
     * Worker lease. A claim writes a fresh token and expiry; every later write
     * must present the same token, so a worker whose lease expired cannot
     * overwrite the terminal state produced by the worker that took over.
     */
    leaseToken: uuid('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('publication_merge_operations_head_uq').on(
      table.repositoryId,
      table.prNumber,
      table.expectedHeadSha,
    ),
    uniqueIndex('publication_merge_operations_request_uq').on(
      table.requestedBy,
      table.repositoryId,
      table.clientRequestId,
    ),
    index('publication_merge_operations_work_idx').on(table.state, table.updatedAt),
    index('publication_merge_operations_publication_idx').on(table.publicationId),
    check('publication_merge_operations_kind_check', sql`${table.kind} in ('merge', 'rollback')`),
    check(
      'publication_merge_operations_state_check',
      sql`${table.state} in ('pending', 'merging', 'enqueued', 'dequeued', 'merged', 'failed', 'superseded')`,
    ),
    check(
      'publication_merge_operations_head_check',
      sql`length(${table.expectedHeadSha}) between 40 and 64`,
    ),
    check('publication_merge_operations_attempts_nonnegative', sql`${table.attempts} >= 0`),
    check('publication_merge_operations_pr_positive', sql`${table.prNumber} > 0`),
  ],
);

export type PublicationMergeOperation = typeof publicationMergeOperations.$inferSelect;
export type NewPublicationMergeOperation = typeof publicationMergeOperations.$inferInsert;
