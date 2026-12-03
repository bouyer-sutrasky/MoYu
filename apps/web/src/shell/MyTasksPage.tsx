import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { ConversationSummary, RepositorySummary, TaskState } from '@moyu/contracts';

import { Icon } from '../components/Icon';
import { api, ApiClientError } from '../lib/api';
import { describeApiError } from '../lib/errors';
import { formatUpdatedAt, taskStateLabel } from '../lib/format';
import styles from './WorkspaceShell.module.css';

const OWNER_PAGE_SIZE = 100;

/**
 * The order and copy agreed for 我的任务. It is intentionally different from the
 * activity order: a failed check or a conflict is more actionable than a task
 * that is already waiting for review.
 */
const ATTENTION_RANK: Partial<Record<TaskState, number>> = {
  waiting_input: 0,
  failed: 1,
  blocked: 2,
  awaiting_review: 3,
};

const ATTENTION_LABELS: Partial<Record<TaskState, string>> = {
  waiting_input: '待补充',
  failed: '检查失败',
  blocked: '有冲突',
  awaiting_review: '待审查',
};

const RECENT_STATES = new Set(['queued', 'running', 'stopping']);

function taskState(conversation: ConversationSummary): TaskState | null {
  return conversation.task?.state ?? null;
}

function attentionConversations(conversations: ConversationSummary[]): ConversationSummary[] {
  return conversations
    .filter((conversation) => {
      const state = taskState(conversation);
      return state !== null && ATTENTION_RANK[state] !== undefined;
    })
    .sort((left, right) => {
      const rank =
        (ATTENTION_RANK[taskState(left)!] ?? 0) - (ATTENTION_RANK[taskState(right)!] ?? 0);
      if (rank !== 0) return rank;
      return left.updatedAt === right.updatedAt
        ? left.id.localeCompare(right.id)
        : left.updatedAt < right.updatedAt
          ? 1
          : -1;
    });
}

function recentConversations(conversations: ConversationSummary[]): ConversationSummary[] {
  return conversations.filter((conversation) => {
    const state = taskState(conversation);
    return state !== null && RECENT_STATES.has(state);
  });
}

function conversationTitle(conversation: ConversationSummary): string {
  return conversation.title ?? conversation.task?.question ?? '未命名任务';
}

function attentionLabel(state: TaskState): string {
  return ATTENTION_LABELS[state] ?? taskStateLabel(state);
}

export function MyTasksPage({
  repositories,
  selectedRepositoryId,
  onOpenConversation,
  onNewTask,
  onSessionLost,
}: {
  repositories: RepositorySummary[];
  selectedRepositoryId: string | null;
  onOpenConversation: (target: { conversationId: string; repositoryId: string }) => void;
  onNewTask: () => void;
  onSessionLost: () => void;
}) {
  const [pending, setPending] = useState<ConversationSummary[]>([]);
  const [all, setAll] = useState<ConversationSummary[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);

  const load = useCallback(
    async (silent = false) => {
      const token = ++requestRef.current;
      if (!silent) {
        setStatus('loading');
        setError(null);
      }
      try {
        const [pendingData, allData] = await Promise.all([
          api.conversationsAll({ limit: OWNER_PAGE_SIZE, pending: true }),
          api.conversationsAll({ limit: OWNER_PAGE_SIZE }),
        ]);
        if (token !== requestRef.current) return;
        setPending(pendingData.conversations);
        setAll(allData.conversations);
        setStatus('ready');
        setError(null);
      } catch (caught) {
        if (token !== requestRef.current) return;
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        setStatus('error');
        setError(describeApiError(caught));
      }
    },
    [onSessionLost],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const repositoryNames = useMemo(
    () => new Map(repositories.map((repository) => [repository.id, repository.fullName])),
    [repositories],
  );
  const attention = useMemo(() => attentionConversations(pending), [pending]);
  const recent = useMemo(() => recentConversations(all).slice(0, 12), [all]);
  const loading = status === 'loading' && pending.length === 0 && all.length === 0;
  const newTaskDisabledReason = selectedRepositoryId
    ? null
    : repositories.length === 0
      ? '请先在「仓库」中添加仓库'
      : '请先选择一个仓库';

  function open(conversation: ConversationSummary) {
    onOpenConversation({
      conversationId: conversation.id,
      repositoryId: conversation.repositoryId,
    });
  }

  function repositoryName(conversation: ConversationSummary): string {
    return repositoryNames.get(conversation.repositoryId) ?? '未知仓库';
  }

  return (
    <div className={styles.tasksPage}>
      <header className={styles.pageHeader}>
        <div>
          <h1>我的任务</h1>
          <p className={styles.pageMetadata}>
            跨仓库汇总需要你处理的会话；打开后回到对应仓库继续。
          </p>
        </div>
        <div className={styles.tasksToolbar}>
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() => void load(true)}
            disabled={status === 'loading'}
          >
            <Icon name="search" size={15} />
            刷新
          </button>
          <button
            type="button"
            className={styles.primaryButton}
            onClick={onNewTask}
            disabled={newTaskDisabledReason !== null}
            title={newTaskDisabledReason ?? '使用当前仓库新建任务'}
          >
            <Icon name="plus" />
            新建任务
          </button>
        </div>
      </header>

      {newTaskDisabledReason ? (
        <p className={styles.tasksHint} role="status">
          新建任务需要仓库：{newTaskDisabledReason}。
        </p>
      ) : null}

      {error ? (
        <div className={styles.tasksError} role="alert">
          <span>{error}</span>
          <button type="button" className={styles.textButton} onClick={() => void load()}>
            重试
          </button>
        </div>
      ) : null}

      <section className={styles.tasksSection} aria-labelledby="tasks-attention-heading">
        <div className={styles.homeSectionHeading}>
          <h2 id="tasks-attention-heading">待处理</h2>
          <span className={styles.homeCount}>{attention.length}</span>
        </div>
        {loading ? (
          <p className={styles.homeEmpty}>正在读取任务…</p>
        ) : attention.length === 0 ? (
          <p className={styles.homeEmpty}>没有需要你现在处理的任务。</p>
        ) : (
          <ul className={styles.tasksList}>
            {attention.map((conversation) => (
              <TaskRow
                key={conversation.id}
                conversation={conversation}
                repositoryName={repositoryName(conversation)}
                attention
                onOpen={open}
              />
            ))}
          </ul>
        )}
      </section>

      <section className={styles.tasksSection} aria-labelledby="tasks-recent-heading">
        <div className={styles.homeSectionHeading}>
          <h2 id="tasks-recent-heading">最近任务</h2>
          <span className={styles.homeCount}>{recent.length}</span>
        </div>
        {loading ? (
          <p className={styles.homeEmpty}>正在读取任务…</p>
        ) : recent.length === 0 ? (
          <p className={styles.homeEmpty}>
            还没有最近任务。{repositories.length === 0 ? '先添加仓库，再新建任务。' : ''}
          </p>
        ) : (
          <ul className={styles.tasksList}>
            {recent.map((conversation) => (
              <TaskRow
                key={conversation.id}
                conversation={conversation}
                repositoryName={repositoryName(conversation)}
                onOpen={open}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function TaskRow({
  conversation,
  repositoryName,
  attention = false,
  onOpen,
}: {
  conversation: ConversationSummary;
  repositoryName: string;
  attention?: boolean;
  onOpen: (conversation: ConversationSummary) => void;
}) {
  const state = taskState(conversation);
  const label = attention
    ? state
      ? attentionLabel(state)
      : '待处理'
    : taskStateLabel(state, conversation.task?.decision);
  return (
    <li className={styles.taskRow}>
      <button type="button" className={styles.taskRowButton} onClick={() => onOpen(conversation)}>
        <span className={styles.taskRowMain}>
          <span className={styles.taskRepo} title={repositoryName}>
            {repositoryName}
          </span>
          <strong className={styles.taskRowTitle}>{conversationTitle(conversation)}</strong>
        </span>
        <span className={styles.taskRowMeta}>
          <span className={styles.taskState} data-state={state ?? 'unknown'}>
            {label}
          </span>
          <span className={styles.taskTime}>{formatUpdatedAt(conversation.updatedAt)}</span>
        </span>
      </button>
    </li>
  );
}
