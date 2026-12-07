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

import { conversations } from './conversations';
import { organizationPublications } from './organization-publications';
import { organizations } from './organizations';
import { owners } from './owners';
import { repositories } from './repositories';
import { taskLinks } from './task-links';

/**
 * One member-initiated rollback of a merged task PR.
 *
 * The row is created when a member clicks 「发起回滚」 and is advanced by the
 * rollback worker: it records the exact source PR, the actual squash commit
 * that landed on the target branch, the requesting account and the rollback PR
 * (including a conflict-start branch when GitHub refuses a clean revert).
 *
 * History is kept after the rollback PR is closed unmerged, so a later member
 * may initiate a fresh rollback. Only rows in an active state occupy the
 * partial unique index, which is what makes duplicate/concurrent clicks reuse
 * the in-progress operation instead of opening a second rollback PR.
 */
export const rollbackRequests = pgTable(
  'rollback_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'restrict' }),
    /** The published row whose PR is being rolled back. */
    publicationId: uuid('publication_id')
      .notNull()
      .references(() => organizationPublications.id, { onDelete: 'cascade' }),
    sourcePrNumber: integer('source_pr_number').notNull(),
    sourcePrUrl: text('source_pr_url').notNull(),
    /** The squash commit GitHub actually landed for the source PR. */
    sourceMergedSha: text('source_merged_sha').notNull(),
    sourceBaseBranch: text('source_base_branch').notNull(),
    /** Target branch tip read right before the rollback branch was created. */
    baseCommit: text('base_commit'),
    /** Account that pressed 「发起回滚」. Kept for the audit trail. */
    requestedBy: uuid('requested_by')
      .notNull()
      .references(() => owners.id, { onDelete: 'restrict' }),
    clientRequestId: text('client_request_id').notNull(),
    /** pending | creating | conflict | open | closed | merged | failed */
    state: text('state').notNull().default('pending'),
    /** Branch the rollback PR uses (GitHub's revert-<n>-<base> or our conflict branch). */
    branch: text('branch'),
    prId: bigint('pr_id', { mode: 'number' }),
    prNumber: integer('pr_number'),
    prUrl: text('pr_url'),
    prHeadSha: text('pr_head_sha'),
    prTitle: text('pr_title'),
    /** `open` | `merged` | `closed` as last read from GitHub. */
    prState: text('pr_state'),
    /** File-level completeness of the reverse application. */
    completeness: text('completeness').notNull().default('unknown'),
    /**
     * The rollback head this measurement belongs to. A new commit on the rollback
     * branch invalidates the old result, so the merge gate compares this with the
     * head a member reviewed instead of trusting a stale value.
     */
    completenessHeadSha: text('completeness_head_sha'),
    completenessCheckedAt: timestamp('completeness_checked_at', { withTimezone: true }),
    /** Files the reverse application has not (yet) restored. Public paths only. */
    missingFiles: jsonb('missing_files').$type<string[]>().notNull().default([]),
    /** Source paths whose restoration could not be proven (unreadable content). */
    unverifiedFiles: jsonb('unverified_files').$type<string[]>().notNull().default([]),
    /**
     * Read coverage of the last measurement: `complete` when every snapshot was
     * read, `partial` when some reads failed, `missing` when the whole measurement
     * could not run. It is separate from `completeness` (the conclusion) so an
     * incomplete read never looks like readable, settled content.
     */
    evidence: text('evidence'),
    /** Candidate conflict files: source files also touched after the squash commit. */
    conflictFiles: jsonb('conflict_files').$type<string[]>().notNull().default([]),
    /**
     * The rollback head that first showed these conflicts. Clearing them requires a
     * *different* head, compared with this value rather than with the previous
     * stored head — otherwise a resolution head whose first measurement failed
     * would never be able to unblock.
     */
    conflictHeadSha: text('conflict_head_sha'),
    /** Private follow-up task asking Superagent to resolve a conflict on the branch. */
    resolutionConversationId: uuid('resolution_conversation_id').references(
      () => conversations.id,
      { onDelete: 'set null' },
    ),
    resolutionTaskId: uuid('resolution_task_id').references(() => taskLinks.id, {
      onDelete: 'set null',
    }),
    resolutionRequestedBy: uuid('resolution_requested_by').references(() => owners.id, {
      onDelete: 'set null',
    }),
    resolutionRequestedAt: timestamp('resolution_requested_at', { withTimezone: true }),
    /** Readable state/disable reason; never contains a credential. */
    message: text('message'),
    /** Raw GitHub revert response subset, kept to diagnose lost responses. */
    response: jsonb('response'),
    attempts: integer('attempts').notNull().default(0),
    leaseToken: uuid('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    /** Actual squash commit of the rollback PR once it really merged. */
    mergedSha: text('merged_sha'),
    mergedAt: timestamp('merged_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('rollback_requests_request_uq').on(
      table.requestedBy,
      table.repositoryId,
      table.clientRequestId,
    ),
    // One live rollback per source merge. Closed/failed rows fall out of the
    // index and therefore keep history without blocking a new attempt.
    uniqueIndex('rollback_requests_active_uq')
      .on(table.repositoryId, table.publicationId, table.sourceMergedSha)
      .where(sql`${table.state} in ('pending', 'creating', 'conflict', 'open')`),
    index('rollback_requests_work_idx').on(table.state, table.updatedAt),
    index('rollback_requests_publication_idx').on(table.publicationId, table.createdAt),
    check(
      'rollback_requests_state_check',
      sql`${table.state} in ('pending', 'creating', 'conflict', 'open', 'closed', 'merged', 'failed')`,
    ),
    check(
      'rollback_requests_completeness_check',
      sql`${table.completeness} in ('unknown', 'partial', 'complete')`,
    ),
    check(
      'rollback_requests_source_sha_check',
      sql`length(${table.sourceMergedSha}) between 40 and 64`,
    ),
    check('rollback_requests_attempts_nonnegative', sql`${table.attempts} >= 0`),
    check('rollback_requests_source_pr_positive', sql`${table.sourcePrNumber} > 0`),
  ],
);

export type RollbackRequest = typeof rollbackRequests.$inferSelect;
export type NewRollbackRequest = typeof rollbackRequests.$inferInsert;
