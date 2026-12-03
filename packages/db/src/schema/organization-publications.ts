import { sql } from 'drizzle-orm';
import {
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
    issueUrl: text('issue_url').notNull(),
    issueTitle: text('issue_title').notNull(),
    /** Account that initiated the published task, shown publicly. */
    sourceOwnerId: uuid('source_owner_id')
      .notNull()
      .references(() => owners.id, { onDelete: 'restrict' }),
    prNumber: integer('pr_number'),
    prUrl: text('pr_url'),
    prHeadSha: text('pr_head_sha'),
    /** `open` is what the UI shows as awaiting review; merged/closed are terminal. */
    prState: text('pr_state').notNull().default('open'),
    /** Latest known required-check outcome; `unknown` is shown as not reported. */
    checksState: text('checks_state').notNull().default('unknown'),
    requestedMergeBy: uuid('requested_merge_by').references(() => owners.id, {
      onDelete: 'set null',
    }),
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
      sql`${table.prState} in ('open', 'merged', 'closed')`,
    ),
    check(
      'organization_publications_checks_state_check',
      sql`${table.checksState} in ('pending', 'passed', 'failed', 'unknown')`,
    ),
  ],
);

export type OrganizationPublication = typeof organizationPublications.$inferSelect;
export type NewOrganizationPublication = typeof organizationPublications.$inferInsert;
