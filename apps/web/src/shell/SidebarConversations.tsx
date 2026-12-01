import type { ConversationSummary, TaskState } from '@moyu/contracts';

import { formatUpdatedAt, taskStateLabel } from '../lib/format';
import styles from './SidebarConversations.module.css';

interface SidebarConversationsProps {
  repositoryId: string | null;
  conversations: ConversationSummary[];
  selectedId: string | null;
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: string | null;
  hasMore: boolean;
  moreStatus: 'idle' | 'loading' | 'error';
  moreError: string | null;
  onSelect: (id: string) => void;
  onRetry: () => void;
  onLoadMore: () => void;
}

const STATE_INDICATORS: Partial<Record<TaskState, 'active' | 'attention' | 'error'>> = {
  pending_admission: 'active',
  discussing: 'active',
  queued: 'active',
  running: 'active',
  stopping: 'active',
  waiting_input: 'attention',
  awaiting_review: 'attention',
  blocked: 'error',
  failed: 'error',
  closed_unmerged: 'error',
};

export function SidebarConversations({
  repositoryId,
  conversations,
  selectedId,
  status,
  error,
  hasMore,
  moreStatus,
  moreError,
  onSelect,
  onRetry,
  onLoadMore,
}: SidebarConversationsProps) {
  return (
    <section className={styles.region} aria-labelledby="conversation-heading">
      <h2 id="conversation-heading">会话</h2>
      <div className={styles.viewport}>
        <div className={styles.scroll}>
          {!repositoryId ? (
            <p className={styles.hint}>请先选择仓库</p>
          ) : status === 'loading' && conversations.length === 0 ? (
            <p className={styles.hint} role="status">
              正在读取会话…
            </p>
          ) : status === 'error' ? (
            <div className={styles.feedback} role="alert">
              <p>{error ?? '会话列表不可用'}</p>
              <button type="button" onClick={onRetry}>
                重试
              </button>
            </div>
          ) : conversations.length === 0 ? (
            <p className={styles.hint}>还没有会话</p>
          ) : (
            <ul className={styles.rows}>
              {conversations.map(({ id, title, task, updatedAt }) => {
                const label = title ?? '未命名任务';
                const time = formatUpdatedAt(updatedAt);
                const taskStatus = task ? taskStateLabel(task.state, task.decision) : null;
                const indicator = task ? STATE_INDICATORS[task.state] : undefined;

                return (
                  <li key={id}>
                    <button
                      type="button"
                      className={styles.row}
                      aria-current={id === selectedId ? 'true' : undefined}
                      aria-description={taskStatus ? `${taskStatus} · ${time}` : time}
                      title={
                        taskStatus ? `${label} · ${taskStatus} · ${time}` : `${label} · ${time}`
                      }
                      data-conversation-id={id}
                      onClick={() => onSelect(id)}
                    >
                      {indicator ? (
                        <span
                          className={styles.indicator}
                          data-tone={indicator}
                          aria-hidden="true"
                        />
                      ) : null}
                      <span className={styles.title}>{label}</span>
                      <time className={styles.time} dateTime={updatedAt} aria-hidden="true">
                        {formatUpdatedAt(updatedAt, true)}
                      </time>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {hasMore || moreStatus === 'error' ? (
            <div className={styles.feedback}>
              {moreStatus === 'error' ? (
                <p role="alert">{moreError ?? '加载更多任务失败'}</p>
              ) : null}
              <button type="button" onClick={onLoadMore} disabled={moreStatus === 'loading'}>
                {moreStatus === 'error'
                  ? '重试'
                  : moreStatus === 'loading'
                    ? '正在加载更多任务…'
                    : '加载更多任务'}
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}
