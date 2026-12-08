import { createHash } from 'node:crypto';

import { and, desc, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';

import {
  startTaskInputSchema,
  taskApprovalDecisionDataSchema,
  taskApprovalDecisionInputSchema,
  taskApprovalListDataSchema,
  taskApprovalSchema,
  taskCommandDataSchema,
  taskCommandInputSchema,
  type TaskApprovalDecisionInput,
} from '@moyu/contracts';
import {
  conversations,
  repositories,
  taskApprovals,
  taskLinks,
  taskOperations,
  type Conversation,
  type Database,
  type TaskLink,
  type TaskApproval,
  type TaskOperation,
} from '@moyu/db';

import type { Authenticate } from '../auth/guards';
import type { ApiConfig } from '../config';
import { canReopen, toTaskOperationSummary, toTaskSummary } from '../domain/serialize';
import { assertExecutionPrepared, wakeRepository } from '../domain/instances';
import { lockRepositoryForAdmission } from '../domain/repository-removal';
import { appendEvent } from '../events/append';
import { eventToWorkspaceEvent } from '../events/format';
import type { AppEventBus } from '../events/bus';
import { ApiProblem } from '../lib/errors';
import { parseInput, sendData } from '../lib/http';
import { postgresError } from '../lib/pg';

export interface TaskRouteDependencies {
  config: ApiConfig;
  database: Database;
  authenticate: Authenticate;
  events: AppEventBus;
}

type CommandKind = 'start' | 'pause' | 'resume' | 'retry' | 'complete' | 'reopen' | 'approval';

interface LoadedTask {
  task: TaskLink;
  conversation: Conversation;
}

interface CommandInput {
  expectedVersion: number;
  clientCommandId: string;
  planRevision?: number;
  /** Set only by the approval decision route: the runtime id and the platform row it belongs to. */
  approvalId?: string;
  approvalRowId?: string;
  decision?: 'approved' | 'rejected';
  note?: string;
}

/** States from which a human pause is meaningful; a stopped/terminal task is not paused again. */
const STOPPABLE = new Set(['discussing', 'queued', 'running', 'waiting_input', 'awaiting_review']);

const RETRYABLE = new Set(['failed', 'blocked']);

async function loadTask(database: Database, ownerId: string, taskId: string): Promise<LoadedTask> {
  const [row] = await database
    .select({ task: taskLinks, conversation: conversations })
    .from(taskLinks)
    .innerJoin(conversations, eq(taskLinks.conversationId, conversations.id))
    .where(and(eq(taskLinks.id, taskId), eq(conversations.ownerId, ownerId)))
    .limit(1);
  if (!row) {
    throw ApiProblem.notFound('Task not found');
  }
  return row;
}

/** Hash of the command intent, so a reused clientCommandId with a different payload is a conflict. */
function commandFingerprint(kind: CommandKind, input: CommandInput): string {
  const { approvalId, approvalRowId, decision, note, ...rest } = input;
  return createHash('sha256')
    .update(
      JSON.stringify({
        kind,
        ...rest,
        ...(kind === 'approval' ? { approvalId, approvalRowId, decision, note: note ?? null } : {}),
      }),
    )
    .digest('hex');
}

async function findOperation(
  database: Database,
  taskId: string,
  clientCommandId: string,
): Promise<TaskOperation | null> {
  const [row] = await database
    .select()
    .from(taskOperations)
    .where(
      and(eq(taskOperations.taskId, taskId), eq(taskOperations.clientCommandId, clientCommandId)),
    )
    .limit(1);
  return row ?? null;
}

/** The newest command for a task, which the API returns with the task projection. */
async function latestOperation(database: Database, taskId: string): Promise<TaskOperation | null> {
  const [row] = await database
    .select()
    .from(taskOperations)
    .where(eq(taskOperations.taskId, taskId))
    .orderBy(desc(taskOperations.createdAt), desc(taskOperations.id))
    .limit(1);
  return row ?? null;
}

/** Validates a command against the current task and returns the task mutations it implies. */
function planCommand(
  kind: CommandKind,
  task: TaskLink,
  input: CommandInput,
): {
  state?: TaskLink['state'];
  planRevision?: number;
  stopRequestedAt?: Date;
  evidence?: Record<string, unknown>;
} {
  if (input.expectedVersion !== task.version) {
    throw ApiProblem.conflict(`Task version changed (expected ${task.version})`);
  }
  if (kind === 'start') {
    if (task.executionMode !== 'discuss') {
      throw ApiProblem.conflict('Only a read-only discussion can be started');
    }
    if (!task.upstreamTicketId) {
      throw ApiProblem.conflict('The runtime has not accepted this task yet');
    }
    if (!task.baseCommit) {
      throw ApiProblem.conflict('The base commit is not resolved yet');
    }
    const planRevision = input.planRevision;
    if (!planRevision || planRevision < 1) {
      throw ApiProblem.invalid('planRevision must be at least 1');
    }
    if (task.planRevision !== null && planRevision <= task.planRevision) {
      throw ApiProblem.conflict('planRevision must be newer than the approved revision');
    }
    return { planRevision };
  }
  if (!task.upstreamTicketId) {
    throw ApiProblem.conflict('The runtime has not accepted this task yet');
  }
  if (kind === 'complete') {
    if (task.state !== 'awaiting_review') {
      throw ApiProblem.conflict('Only a task awaiting review can be marked completed');
    }
    if (task.pendingApprovals > 0) {
      throw ApiProblem.conflict('Handle the pending approvals before marking the task completed');
    }
    return {};
  }
  if (kind === 'reopen') {
    if (!canReopen(task)) {
      throw ApiProblem.conflict(
        'Only a completed task can be reopened; a merged, closed, dropped, or stopped task cannot',
      );
    }
    return {};
  }
  if (kind === 'approval') {
    if (!input.approvalId || !input.decision) {
      throw ApiProblem.invalid('The approval id and decision are required');
    }
    return {
      evidence: {
        approvalId: input.approvalId,
        approvalRowId: input.approvalRowId ?? null,
        decision: input.decision,
        ...(input.note ? { note: input.note } : {}),
      },
    };
  }
  if (kind === 'pause') {
    if (!STOPPABLE.has(task.state)) {
      // A stop whose proof could not be established keeps its blocked placeholder;
      // the same command then asks the runtime to check that original stop again.
      // Nothing else is a reason to send another stop.
      if (task.state === 'blocked' && task.stopEvidence['nextStep'] === 'recheck-stop') {
        return {};
      }
      throw ApiProblem.conflict('Only an active task can be stopped for later continuation');
    }
    return { state: 'stopping', stopRequestedAt: new Date() };
  }
  if (kind === 'resume') {
    if (task.state !== 'stopped') {
      throw ApiProblem.conflict('Only a stopped task can be resumed');
    }
    return {};
  }
  if (!RETRYABLE.has(task.state)) {
    throw ApiProblem.conflict('Only a failed or blocked task can be retried');
  }
  return {};
}

function publishTaskEvent(events: AppEventBus, event: unknown): void {
  const parsed = event
    ? eventToWorkspaceEvent(event as Parameters<typeof eventToWorkspaceEvent>[0])
    : null;
  if (parsed) events.publishWorkspaceEvent(parsed);
}

async function wakeForTaskCommand(
  dependencies: Pick<TaskRouteDependencies, 'config' | 'database'>,
  repositoryId: string,
  kind: CommandKind,
): Promise<void> {
  if (kind === 'pause' || kind === 'complete' || !dependencies.config.supervisorUrl) return;
  const [repository] = await dependencies.database
    .select()
    .from(repositories)
    .where(eq(repositories.id, repositoryId))
    .limit(1);
  if (!repository) return;
  await wakeRepository(
    dependencies.database,
    dependencies.config,
    repository,
    kind === 'retry' ? 'retry' : kind === 'resume' ? 'reply' : 'new_task',
  );
}

export interface TaskCommandDependencies {
  config: ApiConfig;
  database: Database;
  events: AppEventBus;
}

export interface TaskCommandResult {
  status: 200 | 202;
  data: unknown;
  repositoryId: string;
}

/**
 * The single command path shared by the public task routes and the
 * repository-scoped Superagent ticket actions. Keeping the operation,
 * version check and wake in one place prevents the ticket shortcut from
 * bypassing task admission.
 */
export async function runTaskCommand(
  dependencies: TaskCommandDependencies,
  ownerId: string,
  taskId: string,
  kind: CommandKind,
  input: CommandInput,
): Promise<TaskCommandResult> {
  const { database, events } = dependencies;
  const loaded = await loadTask(database, ownerId, taskId);
  const fingerprint = commandFingerprint(kind, input);

  // Idempotent replay of the same command returns the first operation, even
  // after the task moved on; a different payload under the same key conflicts.
  const existing = await findOperation(database, taskId, input.clientCommandId);
  if (existing) {
    if (existing.requestFingerprint !== fingerprint) {
      throw ApiProblem.conflict('clientCommandId was already used for a different task command');
    }
    const current = await loadTask(database, ownerId, taskId);
    await wakeForTaskCommand(dependencies, loaded.conversation.repositoryId, kind);
    return {
      status: 200,
      repositoryId: loaded.conversation.repositoryId,
      data: taskCommandDataSchema.parse({
        operation: toTaskOperationSummary(existing),
        task: toTaskSummary(current.task, existing),
      }),
    };
  }

  const planned = planCommand(kind, loaded.task, input);
  // Starting a discussion's execution or retrying a failed task needs the
  // repository copy; pause/resume keep the existing worktree and are not gated.
  if (kind === 'start' || kind === 'retry') {
    const [repository] = await database
      .select()
      .from(repositories)
      .where(eq(repositories.id, loaded.conversation.repositoryId))
      .limit(1);
    if (repository) await assertExecutionPrepared(database, dependencies.config, repository);
  }

  let result: {
    operation: TaskOperation;
    task: TaskLink;
    event: unknown;
  };
  try {
    result = await database.transaction(async (transaction) => {
      await lockRepositoryForAdmission(transaction, loaded.conversation.repositoryId);
      const [current] = await transaction
        .select()
        .from(taskLinks)
        .where(eq(taskLinks.id, taskId))
        .for('update');
      if (!current) {
        throw ApiProblem.notFound('Task not found');
      }
      // Re-check under the row lock so two concurrent commands cannot both
      // pass the version check; the active-operation index rejects the rest.
      if (input.expectedVersion !== current.version) {
        throw ApiProblem.conflict(`Task version changed (expected ${current.version})`);
      }
      const [operation] = await transaction
        .insert(taskOperations)
        .values({
          taskId,
          repositoryId: current.repositoryId,
          kind,
          clientCommandId: input.clientCommandId,
          requestFingerprint: fingerprint,
          requestedBy: ownerId,
          evidence: planned.evidence ?? {},
        })
        .returning();
      if (!operation) {
        throw new Error('task operation insert returned no row');
      }

      const now = new Date();
      const [updated] = await transaction
        .update(taskLinks)
        .set({
          ...(planned.state ? { state: planned.state, version: current.version + 1 } : {}),
          ...(planned.stopRequestedAt !== undefined
            ? { stopRequestedAt: planned.stopRequestedAt, stopEvidence: {} }
            : {}),
          ...(planned.planRevision !== undefined ? { planRevision: planned.planRevision } : {}),
          updatedAt: now,
        })
        .where(eq(taskLinks.id, taskId))
        .returning();
      if (!updated) {
        throw new Error('task update returned no row');
      }
      if (planned.planRevision !== undefined) {
        await transaction
          .update(conversations)
          .set({
            planRevision: planned.planRevision,
            baseCommit: loaded.conversation.baseCommit ?? current.baseCommit,
            updatedAt: now,
          })
          .where(eq(conversations.id, current.conversationId));
      }

      const event = await appendEvent(transaction, {
        type: 'task.state_changed',
        repositoryId: current.repositoryId,
        conversationId: current.conversationId,
        taskId,
        payload: { task: toTaskSummary(updated, operation) },
      });
      return { operation, task: updated, event };
    });
  } catch (error) {
    if (postgresError(error).constraint === 'task_operations_active_task_uq') {
      throw ApiProblem.conflict('Another task command is still being processed');
    }
    throw error;
  }

  await wakeForTaskCommand(dependencies, loaded.conversation.repositoryId, kind);
  publishTaskEvent(events, result.event);
  return {
    status: 202,
    repositoryId: loaded.conversation.repositoryId,
    data: taskCommandDataSchema.parse({
      operation: toTaskOperationSummary(result.operation),
      task: toTaskSummary(result.task, result.operation),
    }),
  };
}

/** The client projection of one approval row. */
function toTaskApproval(row: TaskApproval) {
  return taskApprovalSchema.parse({
    id: row.id,
    taskId: row.taskId,
    approvalId: row.approvalId,
    action: row.action,
    details: row.details,
    state: row.state,
    requestedAt: row.requestedAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    decidedBy: row.decidedBy,
    decisionNote: row.decisionNote,
    decisionOperationId: row.decisionOperationId,
    runtimeEvidence: row.runtimeEvidence,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

/**
 * The owner's decision on one real runtime approval request. The path names the
 * platform row; the runtime id and the account are recorded on a durable
 * operation, and the dispatcher sends the decision to the runtime. The approval
 * stays pending until the runtime confirms it, so a failed send cannot look
 * approved.
 */
async function runApprovalDecision(
  dependencies: TaskCommandDependencies,
  ownerId: string,
  taskId: string,
  approvalRowId: string,
  input: TaskApprovalDecisionInput,
): Promise<TaskCommandResult> {
  const { database } = dependencies;
  const loaded = await loadTask(database, ownerId, taskId);
  const [approval] = await database
    .select()
    .from(taskApprovals)
    .where(and(eq(taskApprovals.id, approvalRowId), eq(taskApprovals.taskId, loaded.task.id)))
    .limit(1);
  if (!approval) {
    throw ApiProblem.notFound('Approval request not found');
  }
  // A settled decision must be replayable by the same clientCommandId with the
  // same payload: the dispatcher may have completed it while the browser was
  // retrying. Let the shared command path compare the original fingerprint
  // first; only a genuinely new decision is limited to a pending request.
  const existing = await findOperation(database, taskId, input.clientCommandId);
  if (!existing && approval.state !== 'pending') {
    throw ApiProblem.conflict(
      `The approval request was already ${approval.state === 'cancelled' ? 'cancelled' : approval.state}`,
    );
  }
  const result = await runTaskCommand(dependencies, ownerId, taskId, 'approval', {
    expectedVersion: input.expectedVersion,
    clientCommandId: input.clientCommandId,
    approvalId: approval.approvalId,
    approvalRowId: approval.id,
    decision: input.decision,
    note: input.note,
  });
  const data = taskCommandDataSchema.parse(result.data);
  return {
    status: result.status,
    repositoryId: result.repositoryId,
    data: taskApprovalDecisionDataSchema.parse({
      operation: data.operation,
      approval: toTaskApproval(approval),
      task: data.task,
    }),
  };
}

export function registerTaskRoutes(
  app: FastifyInstance,
  dependencies: TaskRouteDependencies,
): void {
  const { config, database, authenticate, events } = dependencies;

  const command =
    (kind: CommandKind, schema: z.ZodType<Record<string, unknown>>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const auth = request.auth;
      if (!auth) {
        throw ApiProblem.unauthorized();
      }
      const params = request.params as { id?: string };
      const taskId = params.id ?? '';
      const input = parseInput(schema, request.body) as unknown as CommandInput;
      const result = await runTaskCommand(
        { config, database, events },
        auth.owner.id,
        taskId,
        kind,
        input,
      );
      return sendData(reply, request, result.data, result.status);
    };

  app.post(
    '/api/v1/tasks/:id/start',
    { preHandler: authenticate },
    command('start', startTaskInputSchema as unknown as z.ZodType<Record<string, unknown>>),
  );
  app.post(
    '/api/v1/tasks/:id/stop',
    { preHandler: authenticate },
    command('pause', taskCommandInputSchema as unknown as z.ZodType<Record<string, unknown>>),
  );
  app.post(
    '/api/v1/tasks/:id/resume',
    { preHandler: authenticate },
    command('resume', taskCommandInputSchema as unknown as z.ZodType<Record<string, unknown>>),
  );
  app.post(
    '/api/v1/tasks/:id/retry',
    { preHandler: authenticate },
    command('retry', taskCommandInputSchema as unknown as z.ZodType<Record<string, unknown>>),
  );
  app.post(
    '/api/v1/tasks/:id/complete',
    { preHandler: authenticate },
    command('complete', taskCommandInputSchema as unknown as z.ZodType<Record<string, unknown>>),
  );
  app.post(
    '/api/v1/tasks/:id/reopen',
    { preHandler: authenticate },
    command('reopen', taskCommandInputSchema as unknown as z.ZodType<Record<string, unknown>>),
  );

  app.get(
    '/api/v1/tasks/:id/approvals',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const auth = request.auth;
      if (!auth) throw ApiProblem.unauthorized();
      const params = request.params as { id?: string };
      const loaded = await loadTask(database, auth.owner.id, params.id ?? '');
      const rows = await database
        .select()
        .from(taskApprovals)
        .where(eq(taskApprovals.taskId, loaded.task.id))
        .orderBy(desc(taskApprovals.requestedAt), desc(taskApprovals.id));
      return sendData(
        reply,
        request,
        taskApprovalListDataSchema.parse({ approvals: rows.map(toTaskApproval) }),
        200,
      );
    },
  );

  app.post(
    '/api/v1/tasks/:id/approvals/:approvalId',
    { preHandler: authenticate },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const auth = request.auth;
      if (!auth) throw ApiProblem.unauthorized();
      const params = request.params as { id?: string; approvalId?: string };
      const input = parseInput(
        taskApprovalDecisionInputSchema as unknown as z.ZodType<TaskApprovalDecisionInput>,
        request.body,
      );
      const result = await runApprovalDecision(
        { config, database, events },
        auth.owner.id,
        params.id ?? '',
        params.approvalId ?? '',
        input,
      );
      return sendData(reply, request, result.data, result.status);
    },
  );
}

export { latestOperation };
