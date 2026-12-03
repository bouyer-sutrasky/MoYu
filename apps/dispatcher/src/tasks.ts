import {
  taskDecisionSchema,
  taskStateSchema,
  type ModelSelection,
  type TaskDecision,
  type TaskSummary,
} from '@moyu/contracts';

import { decodeModelId } from './runtime';

export interface TaskRow {
  id: string;
  conversationId: string;
  repositoryId: string;
  state: string;
  upstreamTicketId: string | null;
  upstreamThreadId: string | null;
  baseBranch: string;
  baseCommit: string | null;
  modelId: string | null;
  modelReasoningEffort: string | null;
  executionMode: 'execute' | 'discuss';
  question: string | null;
  questionMessageId: string | null;
  prUrl: string | null;
  prNumber: number | null;
  prUpdatedAt: Date | null;
  planRevision: number | null;
  stopRequestedAt: Date | null;
  stoppedAt: Date | null;
  stopEvidence: Record<string, unknown>;
  decision: Record<string, unknown>;
  routingTargetTicketId: string | null;
  runtimeLeaseId: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export const TASK_COLUMNS = `
  t.id, t.conversation_id as "conversationId", t.repository_id as "repositoryId", t.state,
  t.upstream_ticket_id as "upstreamTicketId", t.upstream_thread_id as "upstreamThreadId",
  t.base_branch as "baseBranch", t.base_commit as "baseCommit", t.model_id as "modelId",
  t.model_reasoning_effort as "modelReasoningEffort", t.execution_mode as "executionMode",
  t.question, t.question_message_id as "questionMessageId", t.pr_url as "prUrl", t.pr_number as "prNumber",
  t.pr_updated_at as "prUpdatedAt",
  t.plan_revision as "planRevision", t.stop_requested_at as "stopRequestedAt", t.stopped_at as "stoppedAt",
  t.stop_evidence as "stopEvidence", t.decision as "decision",
  t.routing_target_ticket_id as "routingTargetTicketId", t.runtime_lease_id as "runtimeLeaseId",
  t.version, t.created_at as "createdAt", t.updated_at as "updatedAt"
`;

/** The stored decision, parsed, or null for an empty or legacy value. */
export function taskDecision(row: Pick<TaskRow, 'decision'>): TaskDecision | null {
  if (!row.decision || Object.keys(row.decision).length === 0) return null;
  const parsed = taskDecisionSchema.safeParse(row.decision);
  return parsed.success ? parsed.data : null;
}

export function taskModel(row: TaskRow): ModelSelection | null {
  const identity = decodeModelId(row.modelId);
  if (!identity) return null;
  // The Bridge's strict model schema rejects an explicit `null` effort; omit
  // the key instead so an instance-default model with no effort still delivers.
  return {
    provider: identity.provider,
    model: identity.model,
    ...(row.modelReasoningEffort ? { reasoningEffort: row.modelReasoningEffort } : {}),
  };
}

export function taskSummary(row: TaskRow): TaskSummary {
  return {
    id: row.id,
    conversationId: row.conversationId,
    repositoryId: row.repositoryId,
    state: taskStateSchema.catch('pending_admission').parse(row.state),
    upstreamTicketId: row.upstreamTicketId,
    upstreamThreadId: row.upstreamThreadId,
    baseBranch: row.baseBranch,
    baseCommit: row.baseCommit,
    model: taskModel(row),
    executionMode: row.executionMode,
    question: row.question,
    questionMessageId: row.questionMessageId,
    prUrl: row.prUrl,
    prNumber: row.prNumber,
    planRevision: row.planRevision,
    stopRequestedAt: row.stopRequestedAt?.toISOString() ?? null,
    stoppedAt: row.stoppedAt?.toISOString() ?? null,
    stopEvidence: row.stopEvidence,
    decision: taskDecision(row),
    lastOperation: null,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * The platform projection of a runtime ticket snapshot. The Bridge already uses
 * the platform's state names; a snapshot value outside the enum is refused
 * instead of being coerced into a wrong state.
 */
export function stateFromSnapshot(value: unknown): string | null {
  const parsed = taskStateSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Maps an upstream ticket outcome to the platform's projection state. */
export function endedState(outcome: unknown): string {
  switch (outcome) {
    case 'merged':
    case 'completed':
    case 'dropped':
      return 'completed';
    case 'closed':
      return 'closed_unmerged';
    case 'stopped':
      return 'stopped';
    default:
      return 'completed';
  }
}
