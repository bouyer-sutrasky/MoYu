import { useCallback, useEffect, useRef, useState } from 'react';

import type { ActivityReviewData, MergeOperationState } from '@moyu/contracts';

import { Icon } from '../components/Icon';
import { api, ApiClientError } from '../lib/api';
import { describeApiError } from '../lib/errors';
import styles from './TeamActivityReview.module.css';

const OPERATION_LABELS: Record<MergeOperationState, string> = {
  pending: '机器人正在复核并合并…',
  merging: '机器人正在合并…',
  enqueued: '已加入合并队列，等待 GitHub 完成合并',
  dequeued: '已从合并队列移出，请查看原因后重试',
  merged: '已合并',
  failed: '合并未完成',
  superseded: 'PR 已更新，旧请求已作废',
};

const FILE_STATUS_LABELS: Record<string, string> = {
  added: '新增',
  removed: '删除',
  modified: '修改',
  renamed: '重命名',
  copied: '复制',
  changed: '变更',
  unchanged: '未变化',
};

const REVIEW_STATE_LABELS: Record<ActivityReviewData['reviewers'][number]['state'], string> = {
  approved: '已批准',
  changes_requested: '请求修改',
  commented: '已评论',
  dismissed: '已被驳回',
  pending: '待处理',
};

function operationIsLive(state: MergeOperationState | null): boolean {
  return state === 'pending' || state === 'merging' || state === 'enqueued';
}

function shortSha(sha: string | null): string {
  return sha ? sha.slice(0, 7) : '—';
}

/**
 * The in-row "查看改动" surface. It is fetched only after the member expands
 * the row and is authorised by organisation membership on the server. The
 * merge button submits the exact full head SHA rendered below; the server
 * refuses any other head. Private task material is not part of this payload.
 */
export function TeamActivityReview({
  organizationId,
  activityId,
  issueNumber,
  onSessionLost,
  onMerged,
}: {
  organizationId: string;
  activityId: string;
  issueNumber: number;
  onSessionLost: () => void;
  onMerged: () => void;
}) {
  const [review, setReview] = useState<ActivityReviewData | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const requestRef = useRef(0);

  const load = useCallback(
    async (silent = false) => {
      const token = ++requestRef.current;
      if (!silent) {
        setStatus('loading');
        setError(null);
      }
      try {
        const result = await api.organizationActivityReview(organizationId, activityId);
        if (!mountedRef.current || token !== requestRef.current) return;
        setReview(result);
        setStatus('ready');
        setError(null);
      } catch (caught) {
        if (!mountedRef.current || token !== requestRef.current) return;
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        setStatus('error');
        setError(describeApiError(caught));
      }
    },
    [activityId, onSessionLost, organizationId],
  );

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
    };
  }, [load]);

  const operationState = review?.operation?.state ?? null;

  // Poll while a merge request is live (including a merge-queue entry) so the
  // row shows the real GitHub outcome without the member refreshing.
  useEffect(() => {
    if (!operationIsLive(operationState)) return;
    const timer = window.setInterval(() => {
      void load(true);
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [load, operationState]);

  const onMergedRef = useRef(onMerged);
  onMergedRef.current = onMerged;

  useEffect(() => {
    if (operationState === 'merged') onMergedRef.current();
  }, [operationState]);

  async function requestMerge() {
    const pull = review?.pullRequest;
    if (!pull?.headSha || requesting) return;
    setRequesting(true);
    setMergeError(null);
    // A fresh key per explicit click: the server coalesces concurrent clicks by
    // repository/PR/head, while a key from an old head must not block the new
    // version after a reload.
    const clientRequestId = crypto.randomUUID();
    try {
      const result = await api.requestOrganizationMerge(organizationId, activityId, {
        clientRequestId,
        headSha: pull.headSha,
      });
      if (!mountedRef.current) return;
      setReview((current) =>
        current ? { ...current, operation: result.operation, canRequestMerge: false } : current,
      );
      await load(true);
    } catch (caught) {
      if (!mountedRef.current) return;
      if (caught instanceof ApiClientError && caught.status === 401) {
        onSessionLost();
        return;
      }
      setMergeError(describeApiError(caught));
      // A stale SHA or changed checks means the rendered version is no longer
      // current; re-read so the member sees the new head and disable reasons.
      await load(true);
    } finally {
      if (mountedRef.current) setRequesting(false);
    }
  }

  if (status === 'loading' && !review) {
    return (
      <div className={styles.panel} role="region" aria-label={`Issue #${issueNumber} 的改动`}>
        <p className={styles.loading}>正在读取改动与检查状态…</p>
      </div>
    );
  }
  if (status === 'error' || !review) {
    return (
      <div className={styles.panel} role="region" aria-label={`Issue #${issueNumber} 的改动`}>
        <div className={styles.errorRow} role="alert">
          <span>{error ?? '无法读取改动。'}</span>
          <button type="button" className={styles.linkButton} onClick={() => void load()}>
            重试
          </button>
        </div>
      </div>
    );
  }

  const pull = review.pullRequest;
  const eligibility = review.eligibility;
  const operation = review.operation;
  const live = operationIsLive(operation?.state ?? null);
  const buttonDisabled = !review.canRequestMerge || requesting || live || !pull?.headSha;

  return (
    <div className={styles.panel} role="region" aria-label={`Issue #${issueNumber} 的改动`}>
      <div className={styles.headline}>
        <div className={styles.headlineMain}>
          <span className={styles.eyebrow}>
            <Icon name="branch" size={14} /> 本次改动
          </span>
          {pull ? (
            <p className={styles.headlineTitle}>
              PR #{pull.number} · {pull.title || `Issue #${issueNumber}`}
            </p>
          ) : (
            <p className={styles.headlineTitle}>该 Issue 还没有关联 PR</p>
          )}
        </div>
        <div className={styles.headlineFacts}>
          <span>发起账号：{review.source.loginName ?? review.source.displayName}</span>
          <span>目标分支：{pull?.baseBranch ?? '—'}</span>
          <span>
            head：<code>{shortSha(pull?.headSha ?? null)}</code>
          </span>
          <button
            type="button"
            className={styles.linkButton}
            onClick={() => void load()}
            disabled={status === 'loading'}
          >
            刷新检查与差异
          </button>
        </div>
      </div>

      {pull ? (
        <>
          <section className={styles.section} aria-label="检查与审批">
            <h3>检查与审批</h3>
            <div className={styles.badges}>
              <span
                className={styles.badge}
                data-tone={
                  eligibility.requiredChecks.state === 'passed'
                    ? 'success'
                    : eligibility.requiredChecks.state === 'failed'
                      ? 'danger'
                      : 'warn'
                }
              >
                必需 CI：
                {eligibility.requiredChecks.configured
                  ? eligibility.requiredChecks.state === 'passed'
                    ? '全部通过'
                    : eligibility.requiredChecks.state === 'failed'
                      ? '失败'
                      : '等待中'
                  : '未配置'}
              </span>
              <span
                className={styles.badge}
                data-tone={
                  eligibility.approvals.unreadable
                    ? 'danger'
                    : eligibility.approvals.satisfied
                      ? 'success'
                      : 'warn'
                }
              >
                审批：{eligibility.approvals.approved}/{eligibility.approvals.required}
                {eligibility.approvals.satisfied ? ' 已满足' : ' 未满足'}
              </span>
              <span
                className={styles.badge}
                data-tone={
                  eligibility.mergeable === true
                    ? 'success'
                    : eligibility.mergeable === false
                      ? 'danger'
                      : 'warn'
                }
              >
                可合并状态：{eligibility.mergeStateStatus ?? '未知'}
              </span>
              {review.mergeQueue?.enabled ? (
                <span
                  className={styles.badge}
                  data-tone={review.mergeQueue.mergeMethod === 'SQUASH' ? 'success' : 'danger'}
                >
                  队列合并方式：
                  {review.mergeQueue.mergeMethod ?? '不可读'}
                </span>
              ) : null}
            </div>
            {eligibility.requiredChecks.items.length > 0 ? (
              <ul className={styles.checkList}>
                {eligibility.requiredChecks.items.map((item) => (
                  <li
                    key={`${item.name}:${item.source}:${item.ruleSource ?? ''}`}
                    className={styles.checkItem}
                  >
                    <span className={styles.checkName}>
                      {item.url ? (
                        <a href={item.url} target="_blank" rel="noreferrer">
                          {item.name}
                        </a>
                      ) : (
                        item.name
                      )}
                      {item.ruleSource
                        ? `（${item.ruleSource === 'classic' ? '传统保护' : '规则集'}）`
                        : ''}
                    </span>
                    <span className={styles.checkState} data-state={item.state}>
                      {item.state === 'passed'
                        ? '通过'
                        : item.state === 'failed'
                          ? '失败'
                          : item.state === 'pending'
                            ? '运行中'
                            : '未上报'}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
            {review.reviewers.length > 0 ? (
              <ul className={styles.reviewerList}>
                {review.reviewers.map((reviewer) => (
                  <li key={`${reviewer.loginName ?? 'unknown'}:${reviewer.submittedAt ?? ''}`}>
                    {reviewer.loginName ?? '未知账号'} · {REVIEW_STATE_LABELS[reviewer.state]}
                    {reviewer.stale ? '（新提交后失效）' : ''}
                  </li>
                ))}
              </ul>
            ) : null}
            {review.permissions.missing.length > 0 ? (
              <ul className={styles.missingList}>
                {review.permissions.missing.map((item) => (
                  <li key={item}>缺少能力：{item}</li>
                ))}
              </ul>
            ) : null}
          </section>

          <section className={styles.section} aria-label="文件差异">
            <h3>文件差异（{review.files.length}）</h3>
            {review.files.length === 0 ? (
              <p className={styles.empty}>GitHub 没有返回文件差异。</p>
            ) : (
              <ul className={styles.fileList}>
                {review.files.map((file) => (
                  <li key={file.filename} className={styles.fileItem}>
                    <details>
                      <summary>
                        <span className={styles.fileName}>{file.filename}</span>
                        <span className={styles.fileMeta}>
                          {FILE_STATUS_LABELS[file.status] ?? file.status} · +{file.additions} −
                          {file.deletions}
                        </span>
                      </summary>
                      {file.patch ? (
                        <pre className={styles.patch}>{file.patch}</pre>
                      ) : (
                        <p className={styles.empty}>
                          该文件为二进制或差异过大，GitHub 未提供补丁。
                        </p>
                      )}
                    </details>
                  </li>
                ))}
              </ul>
            )}
            {review.filesTruncated ? (
              <p className={styles.empty}>
                差异文件较多，仅显示前 300 个；完整改动请打开 GitHub PR。
              </p>
            ) : null}
          </section>

          <section className={styles.section} aria-label="时间线">
            <h3>时间线</h3>
            <ol className={styles.timeline}>
              {review.timeline.map((entry) => (
                <li key={entry.id}>
                  <span className={styles.timelineDot} data-kind={entry.kind} />
                  <span className={styles.timelineLabel}>{entry.label}</span>
                  <span className={styles.timelineMeta}>
                    {entry.actor ? `${entry.actor} · ` : ''}
                    {new Date(entry.at).toLocaleString('zh-CN', { hour12: false })}
                    {entry.detail ? ` · ${entry.detail}` : ''}
                  </span>
                </li>
              ))}
            </ol>
          </section>

          <section className={styles.merge} aria-label="合并">
            {operation ? (
              <div className={styles.operation} data-state={operation.state}>
                <p className={styles.operationState}>
                  {operation.confirmingMerge
                    ? '已合入，正在核对最终审计信息'
                    : OPERATION_LABELS[operation.state]}
                  {operation.mergedSha ? (
                    <code className={styles.operationSha}> {operation.mergedSha.slice(0, 7)}</code>
                  ) : null}
                </p>
                <p className={styles.operationMeta}>
                  请求合并：{operation.requestedBy.loginName ?? operation.requestedBy.displayName}
                  {operation.execution?.loginName
                    ? ` · 执行身份：${operation.execution.loginName}`
                    : ''}
                  {` · 批准的 head：${operation.expectedHeadSha.slice(0, 7)}`}
                </p>
                {operation.message ? (
                  <p className={styles.operationMessage}>{operation.message}</p>
                ) : null}
              </div>
            ) : null}

            {eligibility.reasons.length > 0 ? (
              <ul className={styles.reasonList} role="status">
                {eligibility.reasons.map((item) => (
                  <li key={`${item.code}:${item.message}`}>{item.message}</li>
                ))}
              </ul>
            ) : null}

            <div className={styles.mergeActions}>
              <button
                type="button"
                className={styles.primaryButton}
                disabled={buttonDisabled}
                onClick={() => void requestMerge()}
              >
                <Icon name="chevron-down" size={15} />
                {requesting
                  ? '正在提交…'
                  : live
                    ? '合并进行中…'
                    : operation?.state === 'merged'
                      ? '已合并'
                      : review.canRequestMerge
                        ? '请求 Superagent 合并'
                        : '合并不可用'}
              </button>
              <span className={styles.mergeHint}>
                将以 squash 合并成员刚刚看到的完整 head
                <code> {shortSha(pull.headSha)}</code>。
              </span>
            </div>
            {mergeError ? (
              <p className={styles.errorRow} role="alert">
                {mergeError}
              </p>
            ) : null}
          </section>
        </>
      ) : (
        <p className={styles.empty}>PR 创建并上报后，这里会显示目标分支、检查、差异和合并按钮。</p>
      )}
    </div>
  );
}
