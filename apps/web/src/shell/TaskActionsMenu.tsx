import clsx from 'clsx';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import type { TaskApproval, TaskSummary } from '@moyu/contracts';

import { Icon } from '../components/Icon';
import { Modal } from '../components/Modal';
import { api, ApiClientError } from '../lib/api';
import { describeApiError } from '../lib/errors';
import { formatMessageTime } from '../lib/format';
import styles from './TaskActionsMenu.module.css';

type LifecycleAction = 'complete' | 'reopen';

interface TaskActionsMenuProps {
  task: TaskSummary;
  disabled?: boolean;
  onOpenDetails: () => void;
  onTaskCommand: (action: LifecycleAction) => void;
  onRefresh: () => void;
  onSessionLost: () => void;
  /**
   * `header` renders the bordered action-menu button used by the conversation
   * actions; `row` renders the compact trigger inside one sidebar session row
   * and portals its menu so the scrolling list cannot clip it.
   */
  variant?: 'header' | 'row';
  /** Accessible name for the trigger, unique to the session row when needed. */
  triggerLabel?: string;
}

const APPROVAL_LABEL: Record<TaskApproval['state'], string> = {
  pending: '待审批',
  approved: '已批准',
  rejected: '已驳回',
  cancelled: '已取消',
};

/**
 * The conversation's `⋯` menu. Its items are driven by the server's
 * `availableActions`, so a completed task only offers reopening, a reviewed
 * task offers completion, and pending approvals offer the real decision flow.
 */
export function TaskActionsMenu({
  task,
  disabled = false,
  onOpenDetails,
  onTaskCommand,
  onRefresh,
  onSessionLost,
  variant = 'header',
  triggerLabel = '任务操作',
}: TaskActionsMenuProps) {
  const [open, setOpen] = useState(false);
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const [approvals, setApprovals] = useState<TaskApproval[]>([]);
  const [approvalsStatus, setApprovalsStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>(
    'idle',
  );
  const [approvalsError, setApprovalsError] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [decisionStatus, setDecisionStatus] = useState<string | null>(null);
  const [rowMenuPosition, setRowMenuPosition] = useState<{ top: number; left: number } | null>(
    null,
  );
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const openRef = useRef(open);
  openRef.current = open;

  const canComplete = task.availableActions?.complete ?? false;
  const canReopen = task.availableActions?.reopen ?? false;
  const hasApprovals =
    (task.availableActions?.approvals ?? false) || (task.pendingApprovals ?? 0) > 0;
  const pendingCount = approvals.filter((approval) => approval.state === 'pending').length;

  useEffect(() => {
    setOpen(false);
    setApprovalsOpen(false);
    setApprovals([]);
    setApprovalsStatus('idle');
    setApprovalsError(null);
    setDecisionError(null);
    setDecisionStatus(null);
    setNotes({});
  }, [task.id]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  // A portaled row menu leaves focus on the trigger, so Tab would walk into the
  // page behind it. Move focus to the first enabled item and give it back on
  // close; Escape closes first so the restore sees a still-mounted trigger.
  useEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const first = menuRef.current?.querySelector<HTMLButtonElement>(
      '[role="menuitem"]:not(:disabled)',
    );
    first?.focus();
    return () => {
      if (trigger?.isConnected) trigger.focus();
    };
  }, [open]);

  // A row menu lives in a scrollable list; close it when the anchor moves so a
  // portaled menu never floats over unrelated rows.
  useEffect(() => {
    if (!open || variant !== 'row') return;
    const close = () => setOpen(false);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [open, variant]);

  // Measure after render and keep the portaled row menu inside the viewport,
  // flipping above the trigger when there is no room below.
  useLayoutEffect(() => {
    if (!open || variant !== 'row') {
      setRowMenuPosition(null);
      return;
    }
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const anchor = trigger.getBoundingClientRect();
    const size = menu.getBoundingClientRect();
    const margin = 8;
    const left = Math.max(
      margin,
      Math.min(anchor.right - size.width, window.innerWidth - margin - size.width),
    );
    const below = anchor.bottom + 6;
    const top =
      below + size.height <= window.innerHeight - margin
        ? below
        : Math.max(margin, anchor.top - size.height - 6);
    setRowMenuPosition({ top, left });
  }, [open, variant]);

  const loadApprovals = useCallback(async () => {
    setApprovalsStatus('loading');
    setApprovalsError(null);
    try {
      const result = await api.taskApprovals(task.id);
      setApprovals(result.approvals);
      setApprovalsStatus('ready');
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.status === 401) {
        onSessionLost();
        return;
      }
      setApprovalsStatus('error');
      setApprovalsError(describeApiError(caught));
    }
  }, [task.id, onSessionLost]);

  const openApprovals = useCallback(() => {
    setOpen(false);
    setApprovalsOpen(true);
    void loadApprovals();
  }, [loadApprovals]);

  const decide = useCallback(
    async (approval: TaskApproval, decision: 'approved' | 'rejected') => {
      if (decidingId || approval.state !== 'pending') return;
      setDecidingId(approval.id);
      setDecisionError(null);
      setDecisionStatus(null);
      try {
        const result = await api.decideTaskApproval(task.id, approval.id, {
          expectedVersion: task.version,
          clientCommandId: crypto.randomUUID(),
          decision,
          ...((notes[approval.id] ?? '').trim() ? { note: (notes[approval.id] ?? '').trim() } : {}),
        });
        setApprovals((current) =>
          current.map((item) => (item.id === approval.id ? result.approval : item)),
        );
        setDecisionStatus(
          decision === 'approved'
            ? '已提交批准；运行时确认后生效。'
            : '已提交驳回；运行时确认后生效。',
        );
        onRefresh();
      } catch (caught) {
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        setDecisionError(describeApiError(caught));
      } finally {
        setDecidingId(null);
      }
    },
    [decidingId, notes, onRefresh, onSessionLost, task.id, task.version],
  );

  const menu = (
    <div
      ref={menuRef}
      className={clsx(styles.menu, variant === 'row' && styles.menuPortaled)}
      role="menu"
      aria-label="任务操作"
      style={
        variant === 'row'
          ? {
              position: 'fixed',
              // The layout effect measures and repositions before the browser
              // paints, so no hidden gate is needed; a hidden element would also
              // be unfocusable for the keyboard entry below.
              top: rowMenuPosition?.top ?? 0,
              left: rowMenuPosition?.left ?? 0,
              right: 'auto',
            }
          : undefined
      }
    >
      <button
        type="button"
        role="menuitem"
        className={styles.item}
        onClick={() => {
          setOpen(false);
          onOpenDetails();
        }}
      >
        <Icon name="panel" size={14} />
        查看任务详情
      </button>
      <div className={styles.separator} role="separator" />
      {hasApprovals ? (
        <button
          type="button"
          role="menuitem"
          className={styles.item}
          data-testid="task-actions-approvals"
          onClick={openApprovals}
        >
          <Icon name="task" size={14} />
          处理审批
          {pendingCount > 0 ? <span className={styles.badge}>{pendingCount}</span> : null}
        </button>
      ) : null}
      <button
        type="button"
        role="menuitem"
        className={styles.item}
        data-testid="task-actions-complete"
        disabled={!canComplete || disabled}
        title={canComplete ? undefined : '只有待审阅且没有待审批事项的任务可以标记完成'}
        onClick={() => {
          setOpen(false);
          onTaskCommand('complete');
        }}
      >
        <Icon name="task" size={14} />
        标记完成
      </button>
      <button
        type="button"
        role="menuitem"
        className={styles.item}
        data-testid="task-actions-reopen"
        disabled={!canReopen || disabled}
        title={canReopen ? undefined : '只有已完成的任务可以重新打开'}
        onClick={() => {
          setOpen(false);
          onTaskCommand('reopen');
        }}
      >
        <Icon name="session" size={14} />
        重新打开
      </button>
    </div>
  );

  return (
    <div className={styles.root} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={clsx(
          styles.trigger,
          variant === 'header' && 'moyu-secondary-button',
          variant === 'row' && styles.rowTrigger,
        )}
        aria-label={triggerLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="task-actions-menu"
        data-variant={variant}
        onClick={() => {
          // Recompute the portaled row position on every open, never a stale one.
          setRowMenuPosition(null);
          setOpen((current) => !current);
        }}
      >
        ⋯
      </button>
      {open ? (variant === 'row' ? createPortal(menu, document.body) : menu) : null}

      {approvalsOpen ? (
        <Modal
          title="处理审批"
          description="审批事项来自执行器在运行时提出的真实请求；批准或驳回会记录账号、时间、备注与操作编号。"
          onClose={() => setApprovalsOpen(false)}
          wide
        >
          {approvalsStatus === 'loading' ? (
            <p className={styles.status} aria-busy="true">
              正在读取审批事项…
            </p>
          ) : null}
          {approvalsStatus === 'error' ? (
            <div>
              <p className={styles.error} role="alert">
                {approvalsError ?? '读取审批事项失败。'}
              </p>
              <button
                type="button"
                className={styles.secondary}
                onClick={() => void loadApprovals()}
              >
                重试
              </button>
            </div>
          ) : null}
          {approvalsStatus === 'ready' && approvals.length === 0 ? (
            <p className={styles.status}>当前没有审批事项。</p>
          ) : null}
          {approvalsStatus === 'ready' && approvals.length > 0 ? (
            <div className={styles.list}>
              {approvals.map((approval) => (
                <article key={approval.id} className={styles.approval} data-testid="approval-row">
                  <div className={styles.approvalHead}>
                    <span className={styles.approvalAction}>{approval.action}</span>
                    <span className={styles.state} data-state={approval.state}>
                      {APPROVAL_LABEL[approval.state]}
                    </span>
                  </div>
                  {approval.details ? <p className={styles.details}>{approval.details}</p> : null}
                  <p className={styles.meta}>
                    运行时提出于 {formatMessageTime(approval.requestedAt)}
                    {approval.decidedAt
                      ? ` · ${APPROVAL_LABEL[approval.state]}于 ${formatMessageTime(approval.decidedAt)}`
                      : ''}
                  </p>
                  {approval.decisionNote ? (
                    <p className={styles.note}>备注：{approval.decisionNote}</p>
                  ) : null}
                  {approval.state === 'pending' ? (
                    <>
                      <textarea
                        className={styles.noteInput}
                        placeholder="可选：给执行器的说明"
                        value={notes[approval.id] ?? ''}
                        disabled={decidingId === approval.id}
                        onChange={(event) =>
                          setNotes((current) => ({
                            ...current,
                            [approval.id]: event.target.value,
                          }))
                        }
                      />
                      <div className={styles.actions}>
                        <button
                          type="button"
                          className={styles.primary}
                          disabled={decidingId !== null}
                          onClick={() => void decide(approval, 'approved')}
                        >
                          {decidingId === approval.id ? '提交中…' : '批准'}
                        </button>
                        <button
                          type="button"
                          className={styles.secondary}
                          disabled={decidingId !== null}
                          onClick={() => void decide(approval, 'rejected')}
                        >
                          驳回
                        </button>
                      </div>
                    </>
                  ) : null}
                </article>
              ))}
            </div>
          ) : null}
          {decisionError ? (
            <p className={styles.error} role="alert">
              {decisionError}
            </p>
          ) : null}
          {decisionStatus ? (
            <p className={styles.status} role="status">
              {decisionStatus}
            </p>
          ) : null}
        </Modal>
      ) : null}
    </div>
  );
}
