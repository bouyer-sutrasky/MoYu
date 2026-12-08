import clsx from 'clsx';
import { useEffect, useState } from 'react';

import type {
  ConversationSummary,
  Message,
  PublicationSummary,
  RepositorySummary,
} from '@moyu/contracts';

import { Icon } from '../components/Icon';
import {
  DELIVERY_STATE_LABELS,
  MESSAGE_KIND_LABELS,
  formatMessageTime,
  formatModel,
  formatPrLabel,
  shortCommit,
  taskDecisionSummary,
  taskStateLabel,
} from '../lib/format';
import { MarkdownMessage } from './markdown';
import './markdown.css';
import { NewTaskFromTaskDialog } from './NewTaskFromTaskDialog';
import { NewTaskPanel } from './NewTaskPanel';
import { PublicationDialog } from './PublicationDialog';
import { TaskActionsMenu } from './TaskActionsMenu';
import { WorkbenchHome } from './WorkbenchHome';
import styles from './WorkspaceShell.module.css';

type LoadStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface ProgressEntry {
  id: string;
  text: string;
  at: string;
}

interface ConversationPaneProps {
  repository: RepositorySummary | null;
  repositories: RepositorySummary[];
  conversation: ConversationSummary | null;
  conversationStatus: LoadStatus;
  conversationError: string | null;
  messages: Message[];
  messagesStatus: LoadStatus;
  messagesError: string | null;
  messagesHasMoreOlder: boolean;
  messagesOlderStatus: 'idle' | 'loading' | 'error';
  messagesOlderError: string | null;
  progress: ProgressEntry[];
  creatingTask: boolean;
  taskCommandBusy: boolean;
  taskCommandError: string | null;
  onTaskCommand: (action: 'start' | 'stop' | 'resume' | 'retry' | 'complete' | 'reopen') => void;
  /** Re-read the conversation and messages after an approval decision. */
  onTaskRefresh: () => void;
  onRetryConversation: () => void;
  onRetryMessages: () => void;
  onLoadOlderMessages: () => void;
  onRetryOlderMessages: () => void;
  onOpenDetails: () => void;
  onNewTask: () => void;
  onCancelNewTask: () => void;
  onCreatedTask: (conversation: ConversationSummary) => void;
  onSessionLost: () => void;
  /** Every conversation of the selected repository, for the home page rows. */
  conversations: ConversationSummary[];
  conversationsLoading: boolean;
  /** Server-ordered pending tasks and total, independent of the loaded history. */
  pendingConversations: ConversationSummary[];
  pendingCount: number;
  pendingHasMore: boolean;
  pendingLoading: boolean;
  onOpenConversation: (conversationId: string) => void;
  /** Replaces the current Work repository from the home page switcher. */
  onSwitchRepository: (repositoryId: string) => void;
  onViewAllPending: () => void;
  onRepositoryAction: (action: 'wake' | 'sleep' | 'retry' | 'retry_stop' | 'prepare') => void;
  repositoryActionBusy: boolean;
  repositoryActionError: string | null;
  onOpenRepositories: () => void;
  /** The bound organisation target when this repository is the shared one. */
  organization: {
    id: string;
    displayName: string;
    publisher: { configured: boolean; login: string | null };
  } | null;
  ownerId: string;
  /** This account's recent publications for the repository. */
  publications: PublicationSummary[];
  onPublished: (publication: PublicationSummary) => void;
  onPublicationStatus: (publication: PublicationSummary) => void;
  onOpenPublication: (publication: PublicationSummary) => void;
  /** Entry point the shell asked for when opening the new-task panel. */
  newTaskEntry: 'publish' | 'discuss' | 'execute';
}

function DeliveryBadge({ message }: { message: Message }) {
  const delivery = message.delivery;
  if (!delivery) {
    return null;
  }
  return (
    <span
      className={styles.deliveryBadge}
      data-state={delivery.state}
      title={delivery.lastError ?? undefined}
    >
      {delivery.state === 'delivered' && delivery.handedToWorkerAt
        ? '执行器已接收'
        : DELIVERY_STATE_LABELS[delivery.state]}
    </span>
  );
}

function MessageItem({ message }: { message: Message }) {
  const inbound = message.direction === 'inbound';
  return (
    <div className={clsx(styles.messageRow, inbound && styles.messageRowInbound)}>
      <article
        className={clsx(
          styles.messageBubble,
          inbound ? styles.messageBubbleInbound : styles.messageBubbleOutbound,
        )}
        data-message-id={message.id}
      >
        <header className={styles.messageMeta}>
          <span className={styles.messageAuthor}>
            {inbound ? '你' : MESSAGE_KIND_LABELS[message.kind]}
          </span>
          <time dateTime={message.createdAt}>{formatMessageTime(message.createdAt)}</time>
          {inbound ? <DeliveryBadge message={message} /> : null}
        </header>
        <div className={styles.messageBody} data-message-body="">
          <MarkdownMessage source={message.body} />
        </div>
        {message.attachments.length > 0 ? (
          <ul className={styles.messageAttachments} aria-label="附件">
            {message.attachments.map((attachment) => (
              <li key={attachment.id}>
                <a
                  className={styles.messageAttachment}
                  href={attachment.downloadUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-kind={attachment.kind}
                >
                  <Icon name="file" size={13} />
                  <span className={styles.messageAttachmentName}>{attachment.filename}</span>
                  <span className={styles.messageAttachmentSize}>
                    {attachment.sizeBytes < 1024
                      ? `${attachment.sizeBytes} B`
                      : attachment.sizeBytes < 1024 * 1024
                        ? `${(attachment.sizeBytes / 1024).toFixed(1)} KiB`
                        : `${(attachment.sizeBytes / (1024 * 1024)).toFixed(1)} MiB`}
                  </span>
                </a>
              </li>
            ))}
          </ul>
        ) : null}
      </article>
    </div>
  );
}

export function ConversationPane({
  repository,
  conversation,
  conversationStatus,
  conversationError,
  messages,
  messagesStatus,
  messagesError,
  messagesHasMoreOlder,
  messagesOlderStatus,
  messagesOlderError,
  progress,
  creatingTask,
  taskCommandBusy,
  taskCommandError,
  onTaskCommand,
  onTaskRefresh,
  repositories,
  onRetryConversation,
  onRetryMessages,
  onLoadOlderMessages,
  onRetryOlderMessages,
  onOpenDetails,
  onNewTask,
  onCancelNewTask,
  onCreatedTask,
  onSessionLost,
  conversations,
  conversationsLoading,
  pendingConversations,
  pendingCount,
  pendingHasMore,
  pendingLoading,
  onOpenConversation,
  onSwitchRepository,
  onViewAllPending,
  onRepositoryAction,
  repositoryActionBusy,
  repositoryActionError,
  onOpenRepositories,
  organization,
  ownerId,
  publications,
  onPublished,
  onPublicationStatus,
  onOpenPublication,
  newTaskEntry,
}: ConversationPaneProps) {
  const [publishOpen, setPublishOpen] = useState(false);
  const [newTaskFromTaskOpen, setNewTaskFromTaskOpen] = useState(false);
  // Declared before any early return: the pane can move from the home state to a
  // conversation in one render (for example right after publishing), and a hook
  // added after a conditional return would change the hook count and crash.
  useEffect(() => {
    setPublishOpen(false);
    setNewTaskFromTaskOpen(false);
  }, [conversation?.id]);
  if (!repository) {
    return (
      <div className={styles.conversation}>
        <div className={styles.hero}>
          <span className={styles.heroIcon}>
            <Icon name="cloud" size={26} />
          </span>
          <p className={styles.heroEyebrow}>Work 模式</p>
          <h1 className={styles.heroTitle}>先选择一个仓库</h1>
          <button type="button" className={styles.secondaryButton} onClick={onOpenRepositories}>
            打开仓库
          </button>
        </div>
      </div>
    );
  }

  if (creatingTask) {
    return (
      <NewTaskPanel
        repository={repository}
        ownerId={ownerId}
        organization={organization}
        initialEntry={newTaskEntry}
        pendingPublication={
          publications.find(
            (publication) =>
              publication.sourceConversationId === null &&
              (publication.state === 'publishing' || publication.state === 'failed'),
          ) ?? null
        }
        onCancel={onCancelNewTask}
        onCreated={onCreatedTask}
        onPublished={onPublished}
        onSessionLost={onSessionLost}
      />
    );
  }

  if (conversationStatus === 'loading' && !conversation) {
    return (
      <div className={styles.conversationView}>
        <div className={styles.paneState} aria-busy="true">
          <Icon name="session" size={16} />
          正在读取会话…
        </div>
      </div>
    );
  }

  if (conversationStatus === 'error' && !conversation) {
    return (
      <div className={styles.conversationView}>
        <div className={styles.paneError} role="alert">
          <strong>会话加载失败</strong>
          <p>{conversationError ?? '无法读取该会话。'}</p>
          <button type="button" className={styles.secondaryButton} onClick={onRetryConversation}>
            重试
          </button>
        </div>
      </div>
    );
  }

  if (!conversation) {
    return (
      <WorkbenchHome
        repository={repository}
        repositories={repositories}
        conversations={conversations}
        conversationsLoading={conversationsLoading}
        pendingConversations={pendingConversations}
        pendingCount={pendingCount}
        pendingHasMore={pendingHasMore}
        pendingLoading={pendingLoading}
        organization={organization}
        publications={publications}
        onNewTask={onNewTask}
        onSwitchRepository={onSwitchRepository}
        onOpenConversation={onOpenConversation}
        onOpenPublication={onOpenPublication}
        onViewAllPending={onViewAllPending}
        onRepositoryAction={onRepositoryAction}
        repositoryActionBusy={repositoryActionBusy}
        repositoryActionError={repositoryActionError}
      />
    );
  }

  const task = conversation.task;
  const baseBranch = task?.baseBranch ?? conversation.baseBranch;
  const baseCommit = task?.baseCommit ?? conversation.baseCommit;
  const latestProgress = progress.length > 0 ? progress[progress.length - 1] : null;
  const taskState = task?.state ?? null;
  const pendingOperation =
    task?.lastOperation &&
    (task.lastOperation.state === 'queued' || task.lastOperation.state === 'running')
      ? task.lastOperation
      : null;
  const canStart =
    task?.executionMode === 'discuss' &&
    !!task.upstreamTicketId &&
    (taskState === 'discussing' ||
      taskState === 'waiting_input' ||
      taskState === 'awaiting_review');
  const canStop =
    taskState === 'discussing' ||
    taskState === 'queued' ||
    taskState === 'running' ||
    taskState === 'waiting_input' ||
    taskState === 'awaiting_review';
  const canResume = taskState === 'stopped';
  // A stop whose proof timed out keeps its blocked placeholder and says how to check it again; retry is not an exit while the
  // runtime still holds the paused worker and its lease.
  const canRecheckStop = taskState === 'blocked' && task?.stopEvidence?.nextStep === 'recheck-stop';
  const canRetry = (taskState === 'failed' || taskState === 'blocked') && !canRecheckStop;
  const actionDisabled = taskCommandBusy || !!pendingOperation;
  const canStartFromTask = task?.state === 'completed' || task?.state === 'closed_unmerged';
  const operationLabel: Record<string, string> = {
    start: '启动执行',
    pause: '停止',
    resume: '继续',
    retry: '重试',
  };

  const lastInboundMessage = [...messages]
    .reverse()
    .find((message) => message.direction === 'inbound');
  const existingPublication = conversation
    ? (publications.find((publication) => publication.sourceConversationId === conversation.id) ??
      null)
    : null;
  const decision = task?.decision ?? null;
  const decisionSummary = taskDecisionSummary(decision);
  const decisionTone =
    decision?.outcome === 'routed'
      ? (decision.routingState ?? 'handed_off')
      : decision
        ? 'rejected'
        : null;

  return (
    <div className={styles.conversationView}>
      <header className={styles.conversationHeader}>
        <div className={styles.conversationHeaderMain}>
          <div className={styles.conversationTitleRow}>
            <h1 className={styles.conversationHeading}>{conversation.title ?? '未命名任务'}</h1>
            <span className={styles.statePill} data-state={task?.state ?? 'unknown'}>
              <span className={styles.stateDot} aria-hidden="true" />
              {taskStateLabel(task?.state, decision)}
            </span>
            {canStartFromTask && task ? (
              <button
                type="button"
                className={styles.secondaryButton}
                onClick={() => setNewTaskFromTaskOpen(true)}
                data-testid="new-task-from-task"
              >
                基于此任务新建
              </button>
            ) : null}
            {organization &&
            task?.executionMode === 'discuss' &&
            taskState !== 'completed' &&
            taskState !== 'closed_unmerged' ? (
              <button
                type="button"
                className={styles.secondaryButton}
                onClick={() => setPublishOpen(true)}
                data-testid="publish-discussion"
                disabled={!organization.publisher.configured}
                title={
                  organization.publisher.configured
                    ? undefined
                    : '等待管理员配置机器人安装身份后才能发布'
                }
              >
                发布到 GitHub 并开始
              </button>
            ) : null}
            {taskState === 'not_accepted' ? (
              <button type="button" className={styles.secondaryButton} onClick={onNewTask}>
                新建任务
              </button>
            ) : null}
          </div>
          <div className={styles.conversationMeta}>
            <span className={styles.metaItem}>
              <Icon name="branch" size={13} />
              {repository.fullName}
            </span>
            <span className={styles.metaItem}>
              分支 {baseBranch}
              {baseCommit ? (
                <>
                  {' @ '}
                  <span className={styles.metaCommit}>{shortCommit(baseCommit)}</span>
                </>
              ) : (
                ' · 起点待记录'
              )}
            </span>
            <span className={styles.metaItem}>
              模型 {formatModel(task?.model ?? conversation.model)}
            </span>
            {conversation.source === 'github' ? (
              <span className={styles.metaItem} title={conversation.externalUrl ?? undefined}>
                GitHub 汇入 · {conversation.externalKey ?? '来源未知'}
              </span>
            ) : null}
            {task?.planRevision ? (
              <span className={styles.metaItem}>计划 v{task.planRevision}</span>
            ) : null}
            {task?.prUrl ? (
              <a
                className={styles.prLink}
                href={task.prUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                {formatPrLabel(task.prNumber)}
              </a>
            ) : null}
          </div>
          {decisionTone ? (
            <div className={styles.taskDecisionNotice} data-tone={decisionTone}>
              <div className={styles.taskDecisionHeadline}>
                <strong>{decisionSummary.headline}</strong>
                {decisionSummary.targetConversationId ? (
                  <button
                    type="button"
                    className={styles.taskDecisionLink}
                    onClick={() => onOpenConversation(decisionSummary.targetConversationId!)}
                  >
                    查看目标工单
                  </button>
                ) : null}
              </div>
              {decisionSummary.detail ? <p>{decisionSummary.detail}</p> : null}
            </div>
          ) : null}
          {canRecheckStop ? (
            <div
              className={styles.taskDecisionNotice}
              data-tone="deferred"
              data-testid="pause-recheck-notice"
            >
              <div className={styles.taskDecisionHeadline}>
                <strong>停止状态尚未确认</strong>
              </div>
              <p>
                {typeof task?.stopEvidence?.problem === 'string' && task.stopEvidence.problem
                  ? `${task.stopEvidence.problem}。`
                  : ''}
                重新核对会要求运行时确认 worker
                与后台任务已停止；确认后任务才能继续，未确认时保持受阻。
              </p>
            </div>
          ) : null}
        </div>
        <div className={styles.conversationActions}>
          {canStart ? (
            <button
              type="button"
              className={styles.primaryButton}
              disabled={actionDisabled}
              onClick={() => onTaskCommand('start')}
              title="同一会话、同一工作目录、同一 PR 转为执行态"
            >
              按此方案开始执行
            </button>
          ) : null}
          {canStop ? (
            <button
              type="button"
              className={styles.secondaryButton}
              disabled={actionDisabled}
              onClick={() => onTaskCommand('stop')}
            >
              停止
            </button>
          ) : null}
          {canRecheckStop ? (
            <button
              type="button"
              className={styles.primaryButton}
              disabled={actionDisabled}
              onClick={() => onTaskCommand('stop')}
              title="重新核对原暂停操作：确认 worker 与后台任务已停止后才允许继续"
            >
              重新核对停止
            </button>
          ) : null}
          {canResume ? (
            <button
              type="button"
              className={styles.primaryButton}
              disabled={actionDisabled}
              onClick={() => onTaskCommand('resume')}
            >
              继续
            </button>
          ) : null}
          {canRetry ? (
            <button
              type="button"
              className={styles.secondaryButton}
              disabled={actionDisabled}
              onClick={() => onTaskCommand('retry')}
            >
              重试
            </button>
          ) : null}
          {task ? (
            <TaskActionsMenu
              task={task}
              disabled={actionDisabled}
              onOpenDetails={onOpenDetails}
              onTaskCommand={onTaskCommand}
              onRefresh={onTaskRefresh}
              onSessionLost={onSessionLost}
            />
          ) : null}
          <button type="button" className={styles.secondaryButton} onClick={onOpenDetails}>
            <Icon name="panel" />
            详情
          </button>
        </div>
      </header>

      {pendingOperation ? (
        <p className={styles.operationHint} role="status">
          正在处理：{operationLabel[pendingOperation.kind] ?? pendingOperation.kind}（
          {pendingOperation.state === 'queued' ? '等待运行时' : '等待运行时确认'}）
        </p>
      ) : null}
      {taskCommandError ? (
        <p className={styles.operationHint} data-kind="error" role="alert">
          {taskCommandError}
        </p>
      ) : null}

      {latestProgress ? (
        <div className={styles.progressStrip}>
          <span className={styles.progressLabel}>最新进度</span>
          <p className={styles.progressText}>{latestProgress.text}</p>
          <time className={styles.progressTime} dateTime={latestProgress.at}>
            {formatMessageTime(latestProgress.at)}
          </time>
          <details className={styles.progressLog}>
            <summary>进度日志（{progress.length}）</summary>
            <ol>
              {progress.map((entry) => (
                <li key={entry.id}>
                  <time dateTime={entry.at}>{formatMessageTime(entry.at)}</time>
                  <span>{entry.text}</span>
                </li>
              ))}
            </ol>
          </details>
        </div>
      ) : null}

      {task?.question ? (
        <div className={styles.questionBanner} role="status">
          <span className={styles.questionIcon}>
            <Icon name="chat" size={16} />
          </span>
          <div>
            <strong>执行器正在等待回复</strong>
            <p>{task.question}</p>
          </div>
        </div>
      ) : null}

      <section className={styles.messageList} aria-label="会话消息">
        {messagesHasMoreOlder || messagesOlderStatus === 'error' ? (
          <div className={styles.historyControl}>
            {messagesOlderStatus === 'error' ? (
              <>
                <span>更早消息加载失败：{messagesOlderError ?? '请重试'}</span>
                <button type="button" className={styles.textButton} onClick={onRetryOlderMessages}>
                  重试加载更早消息
                </button>
              </>
            ) : (
              <button
                type="button"
                className={styles.historyButton}
                onClick={onLoadOlderMessages}
                disabled={messagesOlderStatus === 'loading'}
              >
                {messagesOlderStatus === 'loading' ? '正在加载更早消息…' : '加载更早消息'}
              </button>
            )}
          </div>
        ) : messages.length > 0 && messagesStatus === 'ready' ? (
          <p className={styles.historyEnd}>已显示全部消息</p>
        ) : null}

        {messagesStatus === 'loading' && messages.length === 0 ? (
          <p className={styles.paneHint} aria-busy="true">
            正在读取消息…
          </p>
        ) : null}

        {messagesStatus === 'error' ? (
          <div className={styles.paneError} role="alert">
            <strong>消息加载失败</strong>
            <p>{messagesError ?? '无法读取消息。'}</p>
            <button type="button" className={styles.textButton} onClick={onRetryMessages}>
              重试
            </button>
          </div>
        ) : null}

        {messagesStatus !== 'loading' && messages.length === 0 && messagesStatus !== 'error' ? (
          <div className={styles.messageEmpty}>
            <Icon name="chat" size={18} />
            <p>还没有消息</p>
            <span>在下方输入任务，发送后才会投递给执行器；任务当前处于待接单状态。</span>
          </div>
        ) : null}

        {messages.map((message) => (
          <MessageItem key={message.id} message={message} />
        ))}
      </section>
      {newTaskFromTaskOpen && task ? (
        <NewTaskFromTaskDialog
          taskId={task.id}
          repositories={repositories}
          onCancel={() => setNewTaskFromTaskOpen(false)}
          onCreated={(created) => {
            setNewTaskFromTaskOpen(false);
            onCreatedTask(created);
          }}
          onSessionLost={onSessionLost}
        />
      ) : null}
      {publishOpen && organization ? (
        <PublicationDialog
          organization={organization}
          repository={repository}
          ownerId={ownerId}
          sourceConversationId={conversation.id}
          initialTitle={conversation.title ?? ''}
          initialBody={lastInboundMessage?.body ?? ''}
          baseBranch={task?.baseBranch ?? conversation.baseBranch}
          model={task?.model ?? conversation.model}
          existing={existingPublication}
          onClose={() => setPublishOpen(false)}
          onStatus={onPublicationStatus}
          onPublished={(publication) => {
            setPublishOpen(false);
            onPublished(publication);
          }}
          onSessionLost={onSessionLost}
        />
      ) : null}
    </div>
  );
}
