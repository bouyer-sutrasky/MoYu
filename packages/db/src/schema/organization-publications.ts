import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { organizations } from './organizations';
import { owners } from './owners';
import { repositories } from './repositories';

/**
 * Published team information only. A row is written when a task's issue and PR
 * have actually been published (stage 3); it deliberately stores no private
 * conversation, message, attachment, model or task id. Team activity reads this
 * table, so a shared row can never expose the private task behind it.
 *
 * `issueNumber` is unique per repository, and one issue aggregates its PR (and,
 * from stage 5, its rollback PR) into one team activity row.
 */
export const organizationPublications = pgTable(
  'organization_publications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    issueNumber: integer('issue_number').notNull(),
    /** GitHub's numeric Issue database id; stable across renames and transfers. */
    issueId: bigint('issue_id', { mode: 'number' }),
    issueUrl: text('issue_url').notNull(),
    issueTitle: text('issue_title').notNull(),
    /** Account that initiated the published task, shown publicly. */
    sourceOwnerId: uuid('source_owner_id')
      .notNull()
      .references(() => owners.id, { onDelete: 'restrict' }),
    prNumber: integer('pr_number'),
    prId: bigint('pr_id', { mode: 'number' }),
    prUrl: text('pr_url'),
    prHeadSha: text('pr_head_sha'),
    /** Base branch GitHub reports for the PR; merge rules are read for this branch. */
    prBaseBranch: text('pr_base_branch'),
    /** `true`/`false` from GitHub; null means GitHub has not computed mergeability yet. */
    prMergeable: boolean('pr_mergeable'),
    /** GitHub's mergeable_state, e.g. clean/blocked/dirty/behind/unstable. */
    prMergeStateStatus: text('pr_merge_state_status'),
    /** When required checks were last resolved for `prHeadSha`. */
    checksCheckedAt: timestamp('checks_checked_at', { withTimezone: true }),
    /** The actual squash commit once a member-requested merge lands. */
    mergedSha: text('merged_sha'),
    mergedAt: timestamp('merged_at', { withTimezone: true }),
    /** `published` means the Issue exists but no PR is reported yet. */
    prState: text('pr_state').notNull().default('published'),
    /** GitHub identity that authored the PR (the runtime's robot account). */
    prAuthorLogin: text('pr_author_login'),
    prAuthorId: bigint('pr_author_id', { mode: 'number' }),
    /**
     * When the API last polled GitHub for this open PR. It is independent from
     * `updatedAt` (which orders team activity), so every open PR gets its turn
     * even when the first ten pages of the feed do not change.
     */
    prPolledAt: timestamp('pr_polled_at', { withTimezone: true }),
    /** GitHub identity that created the Issue through the repository's installation. */
    botLogin: text('bot_login'),
    botId: bigint('bot_id', { mode: 'number' }),
    /** Latest known required-check outcome; `unknown` is shown as not reported. */
    checksState: text('checks_state').notNull().default('unknown'),
    requestedMergeBy: uuid('requested_merge_by').references(() => owners.id, {
      onDelete: 'set null',
    }),
    /**
     * Projection of the newest rollback attempt for this PR (stage 5). The
     * detailed, immutable history lives in `rollback_requests`; these columns
     * keep the collapsed team-activity row a single-table read.
     *
     * `rollback_state = 'merged'` is the only signal that the PR was actually
     * rolled back; an open or conflicted rollback PR is not.
     */
    rollbackPrNumber: integer('rollback_pr_number'),
    rollbackPrUrl: text('rollback_pr_url'),
    rollbackState: text('rollback_state'),
    rollbackRequestedBy: uuid('rollback_requested_by').references(() => owners.id, {
      onDelete: 'set null',
    }),
    rollbackCompleteness: text('rollback_completeness'),
    rollbackMergedSha: text('rollback_merged_sha'),
    rollbackMergedAt: timestamp('rollback_merged_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('organization_publications_issue_uq').on(
      table.organizationId,
      table.repositoryId,
      table.issueNumber,
    ),
    uniqueIndex('organization_publications_pr_uq')
      .on(table.repositoryId, table.prNumber)
      .where(sql`${table.prNumber} is not null`),
    index('organization_publications_activity_idx').on(
      table.organizationId,
      table.prState,
      table.updatedAt,
    ),
    check(
      'organization_publications_pr_state_check',
      sql`${table.prState} in ('published', 'open', 'merged', 'closed')`,
    ),
    check(
      'organization_publications_checks_state_check',
      sql`${table.checksState} in ('pending', 'passed', 'failed', 'unknown')`,
    ),
    check(
      'organization_publications_rollback_state_check',
      sql`${table.rollbackState} is null or ${table.rollbackState} in ('pending', 'creating', 'conflict', 'open', 'closed', 'merged', 'failed')`,
    ),
    check(
      'organization_publications_rollback_completeness_check',
      sql`${table.rollbackCompleteness} is null or ${table.rollbackCompleteness} in ('unknown', 'partial', 'complete')`,
    ),
  ],
);

export type OrganizationPublication = typeof organizationPublications.$inferSelect;
export type NewOrganizationPublication = typeof organizationPublications.$inferInsert;
