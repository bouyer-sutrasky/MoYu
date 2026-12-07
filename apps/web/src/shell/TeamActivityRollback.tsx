import { useCallback, useEffect, useRef, useState } from 'react';

import type { RecoveryGuide, RollbackListData, RollbackSummary } from '@moyu/contracts';

import { Icon } from '../components/Icon';
import { api, ApiClientError } from '../lib/api';
import { describeApiError } from '../lib/errors';
import reviewStyles from './TeamActivityReview.module.css';
import styles from './TeamActivityRollback.module.css';

const ROLLBACK_STATE_LABELS: Record<RollbackSummary['state'], string> = {
  pending: '正在准备回滚',
  creating: '正在创建回滚 PR',
  conflict: '需要处理冲突',
  open: '回滚 PR 待审查与合并',
  closed: '回滚 PR 已关闭未合入',
  merged: '已回滚',
  failed: '回滚创建失败',
};

const COMPLETENESS_LABELS: Record<RollbackSummary['completeness'], string> = {
  unknown: '无法自动判定（需人工复核）',
  partial: '自动核对不完全支持已撤销',
  complete: '已完整撤销',
};

/**
 * The conclusion and the read coverage are shown separately: a readable conflict
 * that text cannot settle needs a person, while a failed read means the evidence
 * itself is missing. Collapsing the two once made an unread head look settled.
 */
function evidenceNote(
  completeness: RollbackSummary['completeness'],
  evidence: RollbackSummary['evidence'],
): string | null {
  if (evidence === 'missing') {
    return '这次自动核对没能读取证据（整次读取失败）：结果仅供参考，请管理员直接审查这个 head。';
  }
  if (evidence === 'partial') {
    return '自动核对只读到了部分文件，结论不完整：请管理员复核后再授权。';
  }
  if (completeness === 'unknown') {
    return '自动核对无法判定这个解法是否等价（例如同一行被先后改写，只有最后一条生效）：需管理员人工复核。';
  }
  if (completeness === 'partial') {
    return '自动核对认为有文件未按原样恢复，仅供参考；请管理员确认后再授权。';
  }
  return null;
}

const MERGE_STATE_LABELS: Record<NonNullable<RollbackSummary['mergeOperation']>['state'], string> =
  {
    pending: '机器人正在复核回滚 PR…',
    merging: '机器人正在合并回滚 PR…',
    enqueued: '回滚 PR 已加入合并队列',
    dequeued: '回滚 PR 已从合并队列移出',
    merged: '回滚 PR 已合并',
    failed: '回滚 PR 合并未完成',
    superseded: '回滚 PR 已更新，旧请求作废',
  };

function shortSha(sha: string | null): string {
  return sha ? sha.slice(0, 7) : '—';
}

function mergeOperationIsLive(summary: RollbackSummary): boolean {
  const state = summary.mergeOperation?.state;
  return state === 'pending' || state === 'merging' || state === 'enqueued';
}

/**
 * The rollback surface inside one team-activity row.
 *
 * Anyone of the five members may initiate a rollback of a merged PR. The panel
 * then shows the rollback PR exactly like a task PR — its full head SHA, checks,
 * approvals and diff — and reuses the same merge gate. 「需要处理冲突」 is a real
 * state here, not a generic failure: the rollback branch keeps every later
 * commit and Superagent can be asked to resolve the remaining paths.
 */
export function TeamActivityRollback({
  organizationId,
  activityId,
  issueNumber,
  onSessionLost,
  onChanged,
}: {
  organizationId: string;
  activityId: string;
  issueNumber: number;
  onSessionLost: () => void;
  onChanged: () => void;
}) {
  const [overview, setOverview] = useState<RollbackListData | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [guide, setGuide] = useState<RecoveryGuide | null>(null);
  const [guideError, setGuideError] = useState<string | null>(null);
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
        const result = await api.organizationRollbacks(organizationId, activityId);
        if (!mountedRef.current || token !== requestRef.current) return;
        setOverview(result);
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

  // Poll while a rollback is being prepared or awaiting review, so the row shows
  // GitHub's real outcome (conflict, open PR, merged) without a manual refresh.
  const live = overview?.rollbacks.some((item) => item.inProgress || mergeOperationIsLive(item));
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => {
      void load(true);
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [live, load]);

  const latest = overview?.rollbacks[0] ?? null;

  async function initiateRollback() {
    if (busy) return;
    setBusy('initiate');
    setActionError(null);
    try {
      await api.requestOrganizationRollback(organizationId, activityId, {
        clientRequestId: crypto.randomUUID(),
      });
      await load(true);
      onChanged();
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.status === 401) {
        onSessionLost();
        return;
      }
      setActionError(describeApiError(caught));
      await load(true);
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function requestResolution(summary: RollbackSummary) {
    if (busy) return;
    setBusy('resolution');
    setActionError(null);
    try {
      await api.requestRollbackResolution(organizationId, activityId, summary.id);
      await load(true);
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.status === 401) {
        onSessionLost();
        return;
      }
      setActionError(describeApiError(caught));
      await load(true);
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function requestMerge(summary: RollbackSummary) {
    const headSha = summary.pullRequest?.headSha;
    if (!headSha || busy) return;
    setBusy('merge');
    setActionError(null);
    try {
      await api.requestRollbackMerge(organizationId, activityId, summary.id, {
        clientRequestId: crypto.randomUUID(),
        headSha,
      });
      await load(true);
      onChanged();
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.status === 401) {
        onSessionLost();
        return;
      }
      setActionError(describeApiError(caught));
      await load(true);
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function loadGuide() {
    if (guide || guideError) return;
    try {
      setGuide(await api.recoveryGuide(organizationId, activityId));
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.status === 401) {
        onSessionLost();
        return;
      }
      setGuideError(describeApiError(caught));
    }
  }

  if (status === 'loading' && !overview) {
    return (
      <section className={styles.panel} aria-label={`Issue #${issueNumber} 的回滚`}>
        <p className={reviewStyles.loading}>正在读取回滚状态…</p>
      </section>
    );
  }
  if (status === 'error' || !overview) {
    return (
      <section className={styles.panel} aria-label={`Issue #${issueNumber} 的回滚`}>
        <div className={reviewStyles.errorRow} role="alert">
          <span>{error ?? '无法读取回滚状态。'}</span>
          <button type="button" className={reviewStyles.linkButton} onClick={() => void load()}>
            重试
          </button>
        </div>
      </section>
    );
  }

  const eligibility = latest?.eligibility ?? null;

  return (
    <section className={styles.panel} aria-label={`Issue #${issueNumber} 的回滚`}>
      <div className={styles.headline}>
        <div>
          <span className={reviewStyles.eyebrow}>
            <Icon name="branch" size={14} /> 回滚
          </span>
          <p className={styles.headlineTitle}>
            {latest ? ROLLBACK_STATE_LABELS[latest.state] : '该 PR 还没有发起回滚'}
          </p>
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className={reviewStyles.linkButton}
            disabled={busy !== null}
            onClick={() => void load()}
          >
            刷新回滚状态
          </button>
          <button
            type="button"
            className={styles.primaryButton}
            disabled={busy !== null || !overview.canInitiate}
            onClick={() => void initiateRollback()}
          >
            <Icon name="branch" size={15} />
            {busy === 'initiate'
              ? '正在发起…'
              : latest?.state === 'closed' || latest?.state === 'failed'
                ? '重新发起回滚'
                : '发起回滚'}
          </button>
        </div>
      </div>

      {!overview.canInitiate && overview.reasons.length > 0 ? (
        <ul className={styles.reasonList} role="status">
          {overview.reasons.map((reason) => (
            <li key={`${reason.code}:${reason.message}`}>{reason.message}</li>
          ))}
        </ul>
      ) : null}

      {latest ? (
        <>
          <dl className={styles.facts}>
            <div>
              <dt>原 PR</dt>
              <dd>
                <a href={latest.sourcePrUrl} target="_blank" rel="noreferrer">
                  #{latest.sourcePrNumber}
                </a>
                <span className={styles.factMeta}>
                  原合并提交 <code>{shortSha(latest.sourceMergedSha)}</code>
                </span>
              </dd>
            </div>
            <div>
              <dt>发起回滚</dt>
              <dd>{latest.requestedBy.loginName ?? latest.requestedBy.displayName}</dd>
            </div>
            <div>
              <dt>目标分支</dt>
              <dd>
                <code>{latest.sourceBaseBranch}</code>
              </dd>
            </div>
            <div>
              <dt>撤销完整性（自动核对，仅供参考）</dt>
              <dd data-completeness={latest.completeness} data-evidence={latest.evidence ?? 'none'}>
                {COMPLETENESS_LABELS[latest.completeness]}
              </dd>
            </div>
            <div>
              <dt>自动核对读取覆盖</dt>
              <dd data-evidence-summary={latest.evidence ?? 'none'}>
                {latest.evidence === 'missing'
                  ? '证据缺失（整次读取失败）'
                  : latest.evidence === 'partial'
                    ? '部分文件未能读取'
                    : latest.evidence === 'complete'
                      ? '全部读取完成'
                      : '尚未运行'}
                {evidenceNote(latest.completeness, latest.evidence) ? (
                  <span className={styles.factMeta}>
                    {evidenceNote(latest.completeness, latest.evidence)}
                  </span>
                ) : null}
              </dd>
            </div>
          </dl>

          {latest.pullRequest ? (
            <p className={styles.pullRequest}>
              <span>回滚 PR：</span>
              <a href={latest.pullRequest.url} target="_blank" rel="noreferrer">
                #{latest.pullRequest.number}
              </a>
              <span className={styles.factMeta}>
                回滚 PR 的 head <code>{shortSha(latest.pullRequest.headSha)}</code>
              </span>
            </p>
          ) : null}

          {latest.state === 'conflict' ? (
            <div className={styles.conflict} role="status">
              <p>
                需要处理冲突：反向应用保留了目标分支上的后续提交，但以下路径与后续改动重叠，需要人工或
                Superagent 在回滚分支上解决。推一个新的 head 后这条记录会转为历史；能否合入仍由
                GitHub 的可合并状态和已解锁管理员的复核决定。
              </p>
              {latest.conflictFiles.length > 0 ? (
                <ul className={styles.fileList}>
                  {latest.conflictFiles.map((path) => (
                    <li key={path}>
                      <code>{path}</code>
                    </li>
                  ))}
                </ul>
              ) : null}
              {latest.missingFiles.length > 0 ? (
                <p className={styles.note}>
                  仍未恢复的原文件：
                  {latest.missingFiles.map((path) => (
                    <code key={path}>{path}</code>
                  ))}
                </p>
              ) : null}
              <div className={styles.inlineActions}>
                <button
                  type="button"
                  className={styles.primaryButton}
                  disabled={busy !== null || latest.resolutionRequested}
                  onClick={() => void requestResolution(latest)}
                >
                  <Icon name="sparkles" size={15} />
                  {latest.resolutionRequested
                    ? '已请求 Superagent 协助'
                    : busy === 'resolution'
                      ? '正在请求…'
                      : '让 Superagent 在回滚分支解决冲突'}
                </button>
                {latest.manualResolutionRequired ? (
                  <p className={styles.note}>
                    自动协助已停止；请由成员直接在回滚分支解决，或关闭回滚 PR 后重新发起。
                  </p>
                ) : null}
              </div>
            </div>
          ) : null}

          {latest.state !== 'conflict' && latest.conflictFiles.length > 0 ? (
            <p className={styles.note} data-conflict-history>
              历史冲突记录（仅供参考）：建立回滚分支时以下路径与后续改动重叠——
              {latest.conflictFiles.map((path) => (
                <code key={path}>{path}</code>
              ))}
              。当前 head 是否可合入由 GitHub 的可合并状态、必需检查和已解锁管理员的复核决定。
            </p>
          ) : null}

          {latest.state === 'closed' ? (
            <p className={styles.note}>回滚 PR 已关闭且未合入。该记录已保留；可以重新发起回滚。</p>
          ) : null}

          {latest.unverifiedFiles.length > 0 ? (
            <p className={styles.note} data-unverified>
              无法证实以下文件已撤销（读取失败或内容无法逐行判定）；复核通过前合并保持禁用：
              {latest.unverifiedFiles.map((path) => (
                <code key={path}>{path}</code>
              ))}
            </p>
          ) : null}

          {latest.message ? <p className={styles.note}>{latest.message}</p> : null}

          {latest.pullRequest && latest.state !== 'merged' && latest.state !== 'closed' ? (
            <div className={styles.review}>
              <h3>回滚 PR 的检查与审批</h3>
              {eligibility ? (
                <div className={reviewStyles.badges}>
                  <span
                    className={reviewStyles.badge}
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
                    className={reviewStyles.badge}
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
                    className={reviewStyles.badge}
                    data-tone={eligibility.mergeable === true ? 'success' : 'warn'}
                  >
                    可合并状态：{eligibility.mergeStateStatus ?? '未知'}
                  </span>
                </div>
              ) : null}
              {latest.permissionsMissing.length > 0 ? (
                <ul className={reviewStyles.missingList}>
                  {latest.permissionsMissing.map((item) => (
                    <li key={item}>缺少能力：{item}</li>
                  ))}
                </ul>
              ) : null}
              {eligibility && eligibility.reasons.length > 0 ? (
                <ul className={styles.reasonList} role="status">
                  {eligibility.reasons.map((item) => (
                    <li key={`${item.code}:${item.message}`}>{item.message}</li>
                  ))}
                </ul>
              ) : null}
              {latest.files.length > 0 ? (
                <ul className={styles.diffList}>
                  {latest.files.map((file) => (
                    <li key={file.filename}>
                      <details>
                        <summary>
                          <code>{file.filename}</code> · +{file.additions} −{file.deletions}
                        </summary>
                        {file.patch ? <pre className={styles.patch}>{file.patch}</pre> : null}
                      </details>
                    </li>
                  ))}
                </ul>
              ) : null}
              {latest.filesTruncated ? (
                <p className={styles.note}>
                  差异文件较多，仅显示前 300 个；完整改动请打开 GitHub PR。
                </p>
              ) : null}

              {latest.mergeOperation ? (
                <div className={styles.operation} data-state={latest.mergeOperation.state}>
                  <p>
                    {MERGE_STATE_LABELS[latest.mergeOperation.state]}
                    {latest.mergeOperation.mergedSha ? (
                      <code className={styles.operationSha}>
                        {' '}
                        {latest.mergeOperation.mergedSha.slice(0, 7)}
                      </code>
                    ) : null}
                  </p>
                  <p className={styles.factMeta}>
                    请求合并：
                    {latest.mergeOperation.requestedBy.loginName ??
                      latest.mergeOperation.requestedBy.displayName}
                    {` · 批准的 head：${shortSha(latest.mergeOperation.expectedHeadSha)}`}
                  </p>
                  {latest.mergeOperation.message ? (
                    <p className={styles.note}>{latest.mergeOperation.message}</p>
                  ) : null}
                </div>
              ) : null}

              <div className={styles.inlineActions}>
                <button
                  type="button"
                  className={styles.primaryButton}
                  disabled={
                    busy !== null || !latest.canRequestMerge || mergeOperationIsLive(latest)
                  }
                  onClick={() => void requestMerge(latest)}
                >
                  <Icon name="chevron-down" size={15} />
                  {busy === 'merge'
                    ? '正在提交…'
                    : mergeOperationIsLive(latest)
                      ? '回滚合并进行中…'
                      : latest.mergeOperation?.state === 'merged'
                        ? '回滚 PR 已合并'
                        : latest.canRequestMerge
                          ? '授权并合并回滚 PR'
                          : '仅管理员可授权合并'}
                </button>
                <span className={styles.factMeta}>
                  由已通过管理员 Passkey 解锁的管理员复核这个完整 head
                  <code> {shortSha(latest.pullRequest.headSha)}</code>
                  是否撤销原 PR 并保留后续改动后授权；之后仍沿用阶段四的 CI、审批与机器人 squash
                  合并。自动核对结果仅供参考。
                </span>
              </div>
            </div>
          ) : null}

          <div className={styles.recovery}>
            <button
              type="button"
              className={reviewStyles.linkButton}
              onClick={() => void loadGuide()}
            >
              查看代码、数据库与部署的恢复方式
            </button>
            {guideError ? <p className={styles.note}>{guideError}</p> : null}
            {guide ? (
              <div className={styles.guide}>
                <section>
                  <h4>代码</h4>
                  <p>{guide.code.summary}</p>
                  <ul>
                    {guide.code.steps.map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ul>
                </section>
                <section>
                  <h4>数据库迁移</h4>
                  <p>{guide.database.summary}</p>
                  <ul>
                    {guide.database.steps.map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ul>
                </section>
                <section>
                  <h4>部署</h4>
                  <p>{guide.deployment.summary}</p>
                  <ul>
                    {guide.deployment.steps.map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ul>
                </section>
              </div>
            ) : null}
          </div>
        </>
      ) : null}

      {actionError ? (
        <p className={reviewStyles.errorRow} role="alert">
          {actionError}
        </p>
      ) : null}
    </section>
  );
}
