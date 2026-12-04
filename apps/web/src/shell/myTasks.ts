import type { ConversationSummary, TaskState } from '@moyu/contracts';

/**
 * My Tasks attention classification. It uses explicit persisted signals where
 * they exist: the latest review check report (`checkState`) and the runtime's
 * conflict reason (`conflict`). Generic `failed` and `blocked` states keep
 * their real meaning instead of being relabelled as check failures/conflicts.
 */
export type AttentionKind =
  | 'needs_input'
  | 'check_failed'
  | 'conflict'
  | 'review'
  | 'blocked'
  | 'failed';

export interface AttentionEntry {
  kind: AttentionKind;
  label: string;
  rank: number;
}

const LABELS: Record<AttentionKind, string> = {
  needs_input: '待补充',
  check_failed: '检查失败',
  conflict: '有冲突',
  review: '待审查',
  blocked: '受阻',
  failed: '失败',
};

const RANKS: Record<AttentionKind, number> = {
  needs_input: 0,
  check_failed: 1,
  conflict: 2,
  review: 3,
  blocked: 4,
  failed: 4,
};

const RECENT_STATES = new Set(['queued', 'running', 'stopping']);

export function taskState(conversation: ConversationSummary): TaskState | null {
  return conversation.task?.state ?? null;
}

export function attentionFor(conversation: ConversationSummary): AttentionEntry | null {
  const task = conversation.task;
  const state = taskState(conversation);
  if (!task || !state) return null;

  let kind: AttentionKind | null = null;
  if (state === 'waiting_input') kind = 'needs_input';
  else if (task.checkState === 'failed') kind = 'check_failed';
  else if (task.conflict === true) kind = 'conflict';
  else if (state === 'awaiting_review') kind = 'review';
  else if (state === 'blocked') kind = 'blocked';
  else if (state === 'failed') kind = 'failed';
  if (!kind) return null;
  return { kind, label: LABELS[kind], rank: RANKS[kind] };
}

export function attentionTasks(conversations: ConversationSummary[]): ConversationSummary[] {
  return conversations
    .map((conversation) => ({ conversation, attention: attentionFor(conversation) }))
    .filter(
      (entry): entry is { conversation: ConversationSummary; attention: AttentionEntry } =>
        entry.attention !== null,
    )
    .sort((left, right) => {
      if (left.attention.rank !== right.attention.rank) {
        return left.attention.rank - right.attention.rank;
      }
      return left.conversation.updatedAt === right.conversation.updatedAt
        ? left.conversation.id.localeCompare(right.conversation.id)
        : left.conversation.updatedAt < right.conversation.updatedAt
          ? 1
          : -1;
    })
    .map((entry) => entry.conversation);
}

export function recentTasks(conversations: ConversationSummary[]): ConversationSummary[] {
  return conversations.filter((conversation) => {
    const state = taskState(conversation);
    return state !== null && RECENT_STATES.has(state);
  });
}
