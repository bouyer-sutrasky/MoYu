import clsx from 'clsx';
import {
  useEffect,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { RepositorySummary } from '@moyu/contracts';

import { Icon } from '../components/Icon';
import {
  formatElapsed,
  formatUpdatedAt,
  repositoryActivationLabel,
  repositoryPreparationLabel,
  repositoryRuntimeLabel,
  runtimeResourceLabel,
  waitingForLabel,
} from '../lib/format';
import { RepositoryRemoval } from './RepositoryManagementDialog';
import { RepositoryCheckCommands } from './RepositorySettingsDialog';
import styles from './WorkspaceShell.module.css';

export type RepositoryAction = 'wake' | 'sleep' | 'retry' | 'retry_stop' | 'prepare';

const LONG_PRESS_MS = 220;
const DRAG_THRESHOLD_PX = 4;

interface RepositoryDragState {
  pointerId: number;
  startX: number;
  startScrollLeft: number;
  active: boolean;
  moved: boolean;
}

export function RepositoriesPage({
  repositories,
  repository,
  workRepositoryId,
  loading,
  error,
  runtimeError,
  repositoryActionBusy,
  repositoryActionError,
  onSelect,
  onUseInWork,
  onBack,
  onAdd,
  onBindShared,
  onReload,
  onRepositoryAction,
  onSaved,
  canManage,
  onSessionLost,
}: {
  repositories: RepositorySummary[];
  repository: RepositorySummary | null;
  workRepositoryId: string | null;
  loading: boolean;
  error: string | null;
  runtimeError: string | null;
  repositoryActionBusy: boolean;
  repositoryActionError: string | null;
  onSelect: (id: string) => void;
  onUseInWork: (id: string) => void;
  onBack: () => void;
  onAdd: () => void;
  onBindShared?: (() => void) | undefined;
  onReload: () => Promise<void>;
  onRepositoryAction: (action: RepositoryAction) => void;
  onSaved: (repository: RepositorySummary) => void;
  /** Deployment identity inventory and repository configuration are admin-only. */
  canManage: boolean;
  onSessionLost: () => void;
}) {
  const dragRef = useRef<RepositoryDragState | null>(null);
  const pressTimerRef = useRef<number | null>(null);
  const suppressClickRef = useRef(false);
  const tabsRef = useRef<HTMLElement | null>(null);

  useEffect(
    () => () => {
      if (pressTimerRef.current !== null) window.clearTimeout(pressTimerRef.current);
    },
    [],
  );

  // A hidden scrollbar leaves a vertical wheel as the only desktop input over
  // the strip. Translate that wheel into horizontal scrolling while the strip
  // still has content on either side; at the edges the page keeps scrolling.
  useEffect(() => {
    const element = tabsRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      if (event.shiftKey || event.ctrlKey || event.metaKey) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      if (element.scrollWidth <= element.clientWidth) return;
      const before = element.scrollLeft;
      element.scrollLeft = before + event.deltaY;
      if (element.scrollLeft !== before) event.preventDefault();
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, []);

  function clearPressTimer() {
    if (pressTimerRef.current === null) return;
    window.clearTimeout(pressTimerRef.current);
    pressTimerRef.current = null;
  }

  function beginRepositoryDrag(event: ReactPointerEvent<HTMLElement>) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const list = event.currentTarget;
    const pointerId = event.pointerId;
    clearPressTimer();
    suppressClickRef.current = false;
    dragRef.current = {
      pointerId,
      startX: event.clientX,
      startScrollLeft: list.scrollLeft,
      active: false,
      moved: false,
    };
    pressTimerRef.current = window.setTimeout(() => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== pointerId) return;
      drag.active = true;
      pressTimerRef.current = null;
      list.dataset.dragging = 'true';
      try {
        list.setPointerCapture(pointerId);
      } catch {
        // The pointer may disappear before the timer fires; pointercancel and
        // pointerleave still clean up the transient drag state.
      }
    }, LONG_PRESS_MS);
  }

  function moveRepositoryDrag(event: ReactPointerEvent<HTMLElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const delta = event.clientX - drag.startX;
    if (!drag.active) {
      if (Math.abs(delta) > DRAG_THRESHOLD_PX) {
        clearPressTimer();
        dragRef.current = null;
      }
      return;
    }
    if (Math.abs(delta) > DRAG_THRESHOLD_PX) drag.moved = true;
    event.preventDefault();
    event.currentTarget.scrollLeft = drag.startScrollLeft - delta;
  }

  function endRepositoryDrag(event: ReactPointerEvent<HTMLElement>, cancelled = false) {
    const drag = dragRef.current;
    clearPressTimer();
    if (!drag) return;
    if (drag.active) {
      suppressClickRef.current = drag.moved && !cancelled;
      const list = event.currentTarget;
      if (list.hasPointerCapture(event.pointerId)) {
        list.releasePointerCapture(event.pointerId);
      }
      list.removeAttribute('data-dragging');
    }
    dragRef.current = null;
  }

  function leaveRepositoryDrag() {
    if (dragRef.current?.active) return;
    clearPressTimer();
    dragRef.current = null;
  }

  function loseRepositoryDragCapture(event: ReactPointerEvent<HTMLElement>) {
    const drag = dragRef.current;
    if (!drag?.active) return;
    suppressClickRef.current = drag.moved;
    dragRef.current = null;
    event.currentTarget.removeAttribute('data-dragging');
  }

  function suppressRepositoryDragClick(event: ReactMouseEvent<HTMLElement>) {
    if (!suppressClickRef.current) return;
    suppressClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  }

  const runtime = repository?.runtime;
  const waiting = waitingForLabel(runtime?.waitingFor);
  const resource = runtimeResourceLabel(runtime?.resource);

  return (
    <>
      <header className={styles.pageHeader}>
        <h1>仓库</h1>
        <div className={styles.repositoryHeaderActions}>
          <button type="button" className={styles.secondaryButton} onClick={onAdd}>
            <Icon name="plus" size={16} />
            添加个人仓库
          </button>
          {onBindShared ? (
            <button type="button" className={styles.secondaryButton} onClick={onBindShared}>
              <Icon name="repository" size={16} />
              绑定共享仓库
            </button>
          ) : null}
        </div>
      </header>
      <nav
        ref={tabsRef}
        className={clsx(styles.pageTabs, styles.repositoryTabs)}
        aria-label="已接入仓库"
        onPointerDown={beginRepositoryDrag}
        onPointerMove={moveRepositoryDrag}
        onPointerUp={(event) => endRepositoryDrag(event)}
        onPointerCancel={(event) => endRepositoryDrag(event, true)}
        onPointerLeave={leaveRepositoryDrag}
        onLostPointerCapture={loseRepositoryDragCapture}
        onClickCapture={suppressRepositoryDragClick}
        onContextMenu={(event) => {
          if (dragRef.current || pressTimerRef.current !== null) event.preventDefault();
        }}
      >
        {repositories.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-current={item.id === repository?.id ? 'page' : undefined}
            onClick={() => onSelect(item.id)}
          >
            {item.fullName}
          </button>
        ))}
      </nav>
      {error ? (
        <div className={styles.sectionError} role="alert">
          <p>{error}</p>
          <button type="button" className={styles.textButton} onClick={() => void onReload()}>
            重试
          </button>
        </div>
      ) : null}
      {repository ? (
        <div key={repository.id} className={styles.repositoryPageBody}>
          <div className={styles.pageHeader}>
            <div>
              <h2>{repository.fullName}</h2>
              <p className={styles.pageMetadata}>默认分支 {repository.defaultBranch}</p>
            </div>
            <button
              type="button"
              className={styles.secondaryButton}
              disabled={repository.deletion.state === 'deleting'}
              onClick={() =>
                repository.id === workRepositoryId ? onBack() : onUseInWork(repository.id)
              }
            >
              {repository.id === workRepositoryId ? '返回 Work' : '在 Work 中使用'}
            </button>
          </div>
          {runtimeError ? (
            <p className={styles.runtimeError} role="alert">
              {runtimeError}
            </p>
          ) : null}
          {runtime ? (
            <div className={styles.repositoryRuntime} aria-live="polite">
              <div className={styles.runtimeTitle}>
                <span
                  className={clsx(styles.runtimeDot, styles[`runtime-${runtime.state}`])}
                  aria-hidden="true"
                />
                <strong>{repositoryRuntimeLabel(runtime)}</strong>
                <span className={styles.runtimeListener}>
                  {runtime.listener === 'active'
                    ? 'GitHub 监听中'
                    : runtime.listener === 'paused'
                      ? 'GitHub 监听暂停'
                      : '监听状态未知'}
                </span>
              </div>
              {(() => {
                const activation = runtime.activation;
                const label = repositoryActivationLabel(activation);
                if (!label) return null;
                const elapsed = formatElapsed(activation.elapsedMs);
                const retryAction = activation.retryAction;
                return (
                  <div className={styles.preparation} data-state={activation.phase}>
                    <div className={styles.preparationLine}>
                      <span>{label}</span>
                      {elapsed ? <span>已用时 {elapsed}</span> : null}
                      {retryAction &&
                      !repositoryActionBusy &&
                      (canManage || retryAction !== 'prepare') ? (
                        <button
                          type="button"
                          className={styles.textButton}
                          onClick={() => onRepositoryAction(retryAction)}
                        >
                          {retryAction === 'prepare'
                            ? '重试准备'
                            : retryAction === 'wake'
                              ? '唤醒'
                              : '重试启动'}
                        </button>
                      ) : null}
                    </div>
                    {activation.detail ? (
                      <span className={styles.preparationDetail} title={activation.detail}>
                        {activation.detail}
                      </span>
                    ) : null}
                  </div>
                );
              })()}
              {(() => {
                const preparation = runtime.preparation;
                const label = repositoryPreparationLabel(preparation);
                if (!label) return null;
                return (
                  <div className={styles.preparation} data-state={preparation.state}>
                    <div className={styles.preparationLine}>
                      <span>{label}</span>
                      {preparation.state === 'failed' && preparation.detail ? (
                        <span className={styles.preparationDetail} title={preparation.detail}>
                          {preparation.detail}
                        </span>
                      ) : null}
                    </div>
                    {preparation.state === 'preparing' && preparation.progress !== null ? (
                      <div
                        className={styles.preparationBar}
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={preparation.progress}
                      >
                        <span style={{ width: `${preparation.progress}%` }} />
                      </div>
                    ) : null}
                  </div>
                );
              })()}
              <p className={styles.runtimeReason}>{runtime.reason}</p>
              <div className={styles.runtimeMeta}>
                <span>
                  执行名额：
                  {runtime.executionSlot === 'busy'
                    ? '使用中'
                    : runtime.executionSlot === 'free'
                      ? '空闲'
                      : '未知'}
                </span>
                {waiting ? <span>{waiting}</span> : null}
                {resource ? <span>{resource}</span> : null}
                {runtime.lease ? <span>执行代次 {runtime.lease.fencingToken}</span> : null}
                <span>
                  检查命令：
                  {repository.checkCommands
                    ? `自定义 ${repository.checkCommands.length} 条`
                    : '全局默认'}
                </span>
                {runtime.lastProgressAt ? (
                  <span>最后进展 {formatUpdatedAt(runtime.lastProgressAt)}</span>
                ) : (
                  <span>暂无有效进展</span>
                )}
              </div>
              <div className={styles.runtimeActions}>
                {runtime.actions
                  .filter((action) => canManage || action.action !== 'prepare')
                  .map((action) => (
                    <button
                      key={action.action}
                      type="button"
                      className={styles.textButton}
                      disabled={!action.enabled || repositoryActionBusy}
                      title={action.unavailableReason ?? action.label}
                      onClick={() => onRepositoryAction(action.action)}
                    >
                      {repositoryActionBusy ? '处理中…' : action.label}
                    </button>
                  ))}
              </div>
              {repositoryActionError ? (
                <p className={styles.runtimeError} role="alert">
                  {repositoryActionError}
                </p>
              ) : null}
            </div>
          ) : null}
          {canManage ? (
            <>
              <RepositoryCheckCommands
                repository={repository}
                onSaved={onSaved}
                onSessionLost={onSessionLost}
              />
              <RepositoryRemoval
                repository={repository}
                onReload={onReload}
                onSessionLost={onSessionLost}
              />
            </>
          ) : null}
        </div>
      ) : (
        <p className={styles.sectionHint}>{loading ? '正在读取仓库…' : '尚未添加仓库。'}</p>
      )}
    </>
  );
}
