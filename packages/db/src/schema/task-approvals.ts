import { index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

import { taskApprovalState } from './enums';
import { owners } from './owners';
import { repositories } from './repositories';
import { taskLinks } from './task-links';
import { taskOperations } from './task-operations';

/**
 * One real approval request a runtime worker raised, and the owner's decision.
 * The runtime is the source of the request: rows are written only from bridge
 * events, never from browser input. The decision row keeps the account, time,
 * note and machine operation that carried it, which is the audit record.
 */
export const taskApprovals = pgTable(
  'task_approvals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => taskLinks.id, { onDelete: 'cascade' }),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    /** Stable id the runtime assigned to the request. */
    approvalId: text('approval_id').notNull(),
    action: text('action').notNull(),
    details: text('details'),
    state: taskApprovalState('state').notNull().default('pending'),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decidedBy: uuid('decided_by').references(() => owners.id, { onDelete: 'set null' }),
    decisionNote: text('decision_note'),
    decisionOperationId: uuid('decision_operation_id').references(() => taskOperations.id, {
      onDelete: 'set null',
    }),
    /** The raw runtime fact, kept so the audit does not depend on re-reading the bridge. */
    runtimeEvidence: jsonb('runtime_evidence')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('task_approvals_task_approval_uq').on(table.taskId, table.approvalId),
    index('task_approvals_task_state_idx').on(table.taskId, table.state),
  ],
);

export type TaskApproval = typeof taskApprovals.$inferSelect;
export type NewTaskApproval = typeof taskApprovals.$inferInsert;
