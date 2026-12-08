import { taskDecisionSchema } from '@moyu/contracts';
import type {
  AttachmentSummary,
  ConversationSummary,
  DeliverySummary,
  Message,
  ModelSelection,
  TaskDecision,
  TaskOperationSummary,
  TaskSummary,
} from '@moyu/contracts';
import { decodeModelId } from '@moyu/runtime-client';
import type {
  Conversation,
  Delivery,
  Message as MessageRow,
  TaskLink,
  TaskOperation,
} from '@moyu/db';

export function toDeliverySummary(delivery: Delivery | null): DeliverySummary | null {
  if (!delivery) {
    return null;
  }
  const state = delivery.readAt ? 'read' : delivery.state === 'pending' ? 'stored' : delivery.state;
  return {
    state,
    attemptCount: delivery.attemptCount,
    lastError: delivery.lastError,
    deliveredAt: delivery.deliveredAt?.toISOString() ?? null,
    handedToWorkerAt: delivery.handedToWorkerAt?.toISOString() ?? null,
    readAt: delivery.readAt?.toISOString() ?? null,
  };
}

export function toMessage(
  row: MessageRow,
  delivery: Delivery | null,
  attachments: AttachmentSummary[] = [],
): Message {
  return {
    id: row.id,
    conversationId: row.conversationId,
    direction: row.direction,
    kind: row.kind as Message['kind'],
    clientMessageId: row.clientMessageId,
    body: row.body,
    replyToMessageId: row.replyToMessageId,
    source: row.source,
    createdAt: row.createdAt.toISOString(),
    delivery: toDeliverySummary(delivery),
    attachments,
  };
}

export function toModelSelection(conversation: Conversation): ModelSelection | null {
  const identity = decodeModelId(conversation.modelId);
  if (!identity) {
    return null;
  }
  return {
    provider: identity.provider,
    model: identity.model,
    reasoningEffort: conversation.modelReasoningEffort,
  };
}

export function toTaskOperationSummary(row: TaskOperation): TaskOperationSummary {
  return {
    id: row.id,
    taskId: row.taskId,
    kind: row.kind,
    state: row.state,
    evidence: row.evidence,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The stored decision, or null when the task has none or an unreadable legacy value. */
export function toTaskDecision(task: Pick<TaskLink, 'decision'>): TaskDecision | null {
  if (!task.decision || Object.keys(task.decision).length === 0) {
    return null;
  }
  const parsed = taskDecisionSchema.safeParse(task.decision);
  return parsed.success ? parsed.data : null;
}

/** The stored runtime terminal fact, or null when the platform has not projected one. */
export function toRuntimeEnded(value: Record<string, unknown>): TaskSummary['runtimeEnded'] {
  if (!value || typeof value !== 'object') return null;
  const { at, by, outcome, reason } = value;
  if (typeof at !== 'string' || typeof by !== 'string' || typeof outcome !== 'string') {
    return null;
  }
  if (by !== 'executor' && by !== 'human') return null;
  if (!['completed', 'merged', 'closed', 'dropped', 'stopped'].includes(outcome)) return null;
  return {
    at,
    by,
    outcome: outcome as NonNullable<TaskSummary['runtimeEnded']>['outcome'],
    ...(typeof reason === 'string' && reason ? { reason } : {}),
  };
}

/**
 * Whether the owner may reopen a completed task. A merged, closed-unmerged,
 * dropped, or stopped task needs a new task; a completed one keeps its history
 * and worktree, so reopening continues the same conversation.
 */
export function canReopen(task: Pick<TaskLink, 'state' | 'runtimeEnded'>): boolean {
  if (task.state !== 'completed') return false;
  const ended = toRuntimeEnded(task.runtimeEnded);
  return ended == null || ended.outcome === 'completed';
}

export function toTaskSummary(
  task: TaskLink,
  lastOperation: TaskOperation | null = null,
): TaskSummary {
  const identity = decodeModelId(task.modelId);
  const decision = toTaskDecision(task);
  return {
    id: task.id,
    conversationId: task.conversationId,
    repositoryId: task.repositoryId,
    state: task.state,
    upstreamTicketId: task.upstreamTicketId,
    upstreamThreadId: task.upstreamThreadId,
    baseBranch: task.baseBranch,
    baseCommit: task.baseCommit,
    model: identity
      ? {
          provider: identity.provider,
          model: identity.model,
          reasoningEffort: task.modelReasoningEffort,
        }
      : null,
    executionMode: task.executionMode,
    question: task.question,
    questionMessageId: task.questionMessageId,
    prUrl: task.prUrl,
    prNumber: task.prNumber,
    planRevision: task.planRevision,
    stopRequestedAt: task.stopRequestedAt?.toISOString() ?? null,
    stoppedAt: task.stoppedAt?.toISOString() ?? null,
    stopEvidence: task.stopEvidence,
    decision,
    conflict: decision?.reason?.some((reason) => /conflict/i.test(reason.code)) ?? false,
    lastOperation: lastOperation ? toTaskOperationSummary(lastOperation) : null,
    runtimeEnded: toRuntimeEnded(task.runtimeEnded),
    completedConfirmedAt: task.completedConfirmedAt?.toISOString() ?? null,
    completedConfirmedBy: task.completedConfirmedBy,
    reopenedAt: task.reopenedAt?.toISOString() ?? null,
    reopenedBy: task.reopenedBy,
    reopenCount: task.reopenCount,
    pendingApprovals: task.pendingApprovals,
    availableActions: {
      complete: task.state === 'awaiting_review' && task.pendingApprovals === 0,
      reopen: canReopen(task),
      approvals: task.pendingApprovals > 0,
    },
    version: task.version,
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString(),
  };
}

export function toConversationSummary(
  conversation: Conversation,
  task: TaskLink | null,
  title: string | null,
  lastOperation: TaskOperation | null = null,
): ConversationSummary {
  return {
    id: conversation.id,
    repositoryId: conversation.repositoryId,
    mode: conversation.mode,
    executionMode: conversation.executionMode,
    source: conversation.source,
    externalKey: conversation.externalKey,
    externalUrl: conversation.externalUrl,
    planRevision: conversation.planRevision,
    baseBranch: conversation.baseBranch,
    baseCommit: conversation.baseCommit,
    model: toModelSelection(conversation),
    title,
    createdAt: conversation.createdAt.toISOString(),
    updatedAt: conversation.updatedAt.toISOString(),
    task: task ? toTaskSummary(task, lastOperation) : null,
  };
}
