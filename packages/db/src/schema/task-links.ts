import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

import { conversations } from './conversations';
import { executionMode, taskState } from './enums';
import { owners } from './owners';
import { repositories } from './repositories';
import { runtimeLeases } from './runtime-leases';

/**
 * One conversation owns at most one task. The upstream ticket id is filled only
 * after the runtime accepts the task; a stored Trigger is not a Ticket.
 */
export const taskLinks = pgTable(
  'task_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'restrict' }),
    upstreamTicketId: text('upstream_ticket_id'),
    upstreamThreadId: text('upstream_thread_id'),
    state: taskState('state').notNull().default('pending_admission'),
    version: integer('version').notNull().default(0),
    baseBranch: text('base_branch').notNull(),
    baseCommit: text('base_commit'),
    modelId: text('model_id'),
    modelReasoningEffort: text('model_reasoning_effort'),
    executionMode: executionMode('execution_mode').notNull().default('execute'),
    /** Plan revision the owner approved when a discussion became execution. */
    planRevision: integer('plan_revision'),
    /** When a human pause was requested; the task shows `stopping` until evidence arrives. */
    stopRequestedAt: timestamp('stop_requested_at', { withTimezone: true }),
    /** When the runtime proved the worker and its background work ended; only then is the task `stopped`. */
    stoppedAt: timestamp('stopped_at', { withTimezone: true }),
    /** Runtime evidence for the stop (PID/cgroup, session idle, jobs before/after). */
    stopEvidence: jsonb('stop_evidence').$type<Record<string, unknown>>().notNull().default({}),
    /**
     * The last admission decision that explains this task: the runtime's reasons
     * and, when it attached the message to another Ticket, the routing handoff.
     * Empty until a decision names this task, and never inferred from state alone.
     */
    decision: jsonb('decision').$type<Record<string, unknown>>().notNull().default({}),
    /**
     * Internal runtime ticket a routed decision still has to resolve. It is not
     * exposed to clients: only after the target task and its owner are confirmed
     * does the decision copy target fields into the client-visible result.
     */
    routingTargetTicketId: text('routing_target_ticket_id'),
    /** Execution admission lease held while a resumed task runs. */
    runtimeLeaseId: uuid('runtime_lease_id').references(() => runtimeLeases.id, {
      onDelete: 'set null',
    }),
    /** Current question the worker asked a person, when the ticket waits for input. */
    question: text('question'),
    questionMessageId: uuid('question_message_id'),
    /** Current pull request the ticket delivered, when the runtime reported or bound one. */
    prUrl: text('pr_url'),
    prNumber: integer('pr_number'),
    /**
     * When the current PR pointer was last set from an artifact event. An older
     * historical PR event must not overwrite the current one on replay.
     */
    prUpdatedAt: timestamp('pr_updated_at', { withTimezone: true }),
    lastEventSeq: bigint('last_event_seq', { mode: 'bigint' }),
    /**
     * The runtime terminal fact the platform last projected. A round end keeps
     * the owner's confirmation state open; a PR merge/close or a person's stop
     * is terminal. Cleared when the task is reopened.
     */
    runtimeEnded: jsonb('runtime_ended').$type<Record<string, unknown>>().notNull().default({}),
    /** When the owner confirmed completion, and which account did. */
    completedConfirmedAt: timestamp('completed_confirmed_at', { withTimezone: true }),
    completedConfirmedBy: uuid('completed_confirmed_by').references(() => owners.id, {
      onDelete: 'set null',
    }),
    /** When the owner last reopened this task, and which account did. */
    reopenedAt: timestamp('reopened_at', { withTimezone: true }),
    reopenedBy: uuid('reopened_by').references(() => owners.id, { onDelete: 'set null' }),
    reopenCount: integer('reopen_count').notNull().default(0),
    /** Pending runtime approval requests, mirrored for list rendering and menu state. */
    pendingApprovals: integer('pending_approvals').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('task_links_conversation_uq').on(table.conversationId),
    uniqueIndex('task_links_repository_upstream_ticket_uq')
      .on(table.repositoryId, table.upstreamTicketId)
      .where(sql`${table.upstreamTicketId} is not null`),
    index('task_links_state_idx').on(table.state),
    check('task_links_version_nonnegative', sql`${table.version} >= 0`),
    check('task_links_pending_approvals_nonnegative', sql`${table.pendingApprovals} >= 0`),
    check('task_links_reopen_count_nonnegative', sql`${table.reopenCount} >= 0`),
    // A task must belong to the same repository as its conversation. The
    // existing single-column FKs keep their delete semantics; this composite key
    // rejects a task that points at another repository's conversation.
    foreignKey({
      name: 'task_links_conversation_repository_fk',
      columns: [table.conversationId, table.repositoryId],
      foreignColumns: [conversations.id, conversations.repositoryId],
    }).onDelete('cascade'),
  ],
);

export type TaskLink = typeof taskLinks.$inferSelect;
export type NewTaskLink = typeof taskLinks.$inferInsert;
