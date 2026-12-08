import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';

import type { OrganizationSummary, TeamActivityData, TeamActivityItem } from '@moyu/contracts';

import { Icon } from '../components/Icon';
import { api, ApiClientError } from '../lib/api';
import { describeApiError } from '../lib/errors';
import { formatUpdatedAt } from '../lib/format';
import { TeamActivityReview } from './TeamActivityReview';
import { TeamActivityRollback } from './TeamActivityRollback';
import styles from './WorkspaceShell.module.css';

const ACTIVITY_LIMIT = 50;

const ACTIVITY_STATUS_LABELS: Record<TeamActivityItem['status'], string> = {
  awaiting_review: '待审阅',
  merged: '已合并',
  closed: '已关闭',
  published: '已发布',
};

const PR_STATE_LABELS: Record<NonNullable<TeamActivityItem['pullRequest']>['state'], string> = {
  open: '开启中',
  merged: '已合并',
  closed: '已关闭',
};

const ROLLBACK_BADGE_LABELS: Record<NonNullable<TeamActivityItem['rollback']>['state'], string> = {
  pending: '回滚准备中',
  creating: '正在创建回滚 PR',
  conflict: '回滚需要处理冲突',
  open: '回滚 PR 待审查',
  closed: '回滚已关闭未合入',
  merged: '已回滚',
  failed: '回滚创建失败',
};

const CHECK_LABELS: Record<NonNullable<TeamActivityItem['pullRequest']>['checks'], string> = {
  pending: '检查中',
  passed: '检查通过',
  failed: '检查失败',
  unknown: '检查未知',
};

function accountLabel(account: { loginName: string | null; displayName: string }): string {
  return account.loginName ?? account.displayName;
}

/**
 * The shared organisation surface. It shows only what the organisation contract
 * exposes (public Issue/PR data); private task ids, prompts and messages are not
 * part of this page. Mutation is limited to the administrator repository
 * binding and the server re-checks role plus Passkey unlock.
 */
export function TeamActivityPage({
  isAdmin,
  adminUnlocked,
  onAdminUnlock,
  onRepositoryBound,
  onOpenRepositories,
  onOpenActivity,
  targetActivityId,
  onSessionLost,
}: {
  isAdmin: boolean;
  adminUnlocked: boolean;
  onAdminUnlock: () => Promise<boolean>;
  /** Refresh the shell's repository list after the shared repo is bound. */
  onRepositoryBound: () => void;
  /** Opens the existing repository management surface to start a pending instance. */
  onOpenRepositories: () => void;
  /** Writes the row's in-app location into the address. */
  onOpenActivity: (activityId: string) => void;
  /** Row to restore from the address after login or refresh. */
  targetActivityId: string | null;
  onSessionLost: () => void;
}) {
  const [organizations, setOrganizations] = useState<OrganizationSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [organizationsStatus, setOrganizationsStatus] = useState<'loading' | 'ready' | 'error'>(
    'loading',
  );
  const [organizationsError, setOrganizationsError] = useState<string | null>(null);
  const [activity, setActivity] = useState<TeamActivityData | null>(null);
  const [activityStatus, setActivityStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>(
    'idle',
  );
  const [activityError, setActivityError] = useState<string | null>(null);
  const [fullName, setFullName] = useState('');
  const [binding, setBinding] = useState(false);
  const [bindError, setBindError] = useState<string | null>(null);
  const [bindNotice, setBindNotice] = useState<string | null>(null);
  const [pendingTarget, setPendingTarget] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  // Keep the pending target across a visit to repository management, so the
  // administrator can return and confirm without retyping it.
  useEffect(() => {
    if (!selectedId) return;
    const stored = sessionStorage.getItem(`moyu:pending-binding:${selectedId}`);
    if (stored) {
      setPendingTarget(stored);
      setFullName(stored);
    }
  }, [selectedId]);
  const [unlocking, setUnlocking] = useState(false);
  const organizationsRequestRef = useRef(0);
  const activityRequestRef = useRef(0);
  /** The organisation whose activity is currently on screen, updated on render. */
  const organizationIdRef = useRef<string | null>(null);

  const loadOrganizations = useCallback(
    async (silent = false) => {
      const token = ++organizationsRequestRef.current;
      if (!silent) {
        setOrganizationsStatus('loading');
        setOrganizationsError(null);
      }
      try {
        const result = await api.organizations();
        if (token !== organizationsRequestRef.current) return;
        setOrganizations(result.organizations);
        setSelectedId((current) =>
          current && result.organizations.some((organization) => organization.id === current)
            ? current
            : (result.organizations[0]?.id ?? null),
        );
        setOrganizationsStatus('ready');
        setOrganizationsError(null);
      } catch (caught) {
        if (token !== organizationsRequestRef.current) return;
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        setOrganizationsStatus('error');
        setOrganizationsError(describeApiError(caught));
      }
    },
    [onSessionLost],
  );

  const loadActivity = useCallback(
    async (organizationId: string, silent = false) => {
      // A refresh started for organisation A must not run after the owner has
      // switched to B: it would take the newest request token and project A's
      // rows under B. The current organisation is the only valid target.
      if (organizationIdRef.current !== organizationId) return;
      const token = ++activityRequestRef.current;
      if (!silent) {
        setActivityStatus('loading');
        setActivityError(null);
      }
      try {
        const result = await api.organizationActivity(organizationId, {
          limit: ACTIVITY_LIMIT,
        });
        if (token !== activityRequestRef.current || organizationIdRef.current !== organizationId) {
          return;
        }
        setActivity(result);
        setActivityStatus('ready');
        setActivityError(null);
      } catch (caught) {
        if (token !== activityRequestRef.current || organizationIdRef.current !== organizationId) {
          return;
        }
        if (caught instanceof ApiClientError && caught.status === 401) {
          onSessionLost();
          return;
        }
        setActivityStatus('error');
        setActivityError(describeApiError(caught));
      }
    },
    [onSessionLost],
  );

  useEffect(() => {
    void loadOrganizations();
  }, [loadOrganizations]);

  const organization =
    organizations.find((item) => item.id === selectedId) ?? organizations[0] ?? null;
  const organizationId = organization?.id ?? null;
  organizationIdRef.current = organizationId;

  /**
   * Reloads the organisation projection and the current organisation's team
   * activity together. The header button used to re-read only the organisation
   * list, so pressing it could not refresh the visible activity at all.
   */
  const refreshTeamActivity = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await loadOrganizations(true);
      // The owner may have switched organisations while the list was loading;
      // refresh whatever is selected now, never the organisation from the
      // closure that started the click.
      const current = organizationIdRef.current;
      if (current) await loadActivity(current, true);
    } finally {
      setRefreshing(false);
    }
  }, [loadOrganizations, loadActivity, refreshing]);

  useEffect(() => {
    if (!organizationId) {
      activityRequestRef.current += 1;
      setActivity(null);
      setActivityStatus('idle');
      setActivityError(null);
      return;
    }
    void loadActivity(organizationId);
  }, [organizationId, loadActivity]);

  // A deep link names a published row that may be outside the first page. Fetch
  // it explicitly and place it first so the restored address is useful even
  // when the activity list has grown.
  useEffect(() => {
    if (!organizationId || !targetActivityId) return;
    if (activity?.items.some((item) => item.id === targetActivityId)) return;
    let cancelled = false;
    void (async () => {
      try {
        const restored = await api.organizationActivity(organizationId, {
          activityId: targetActivityId,
        });
        if (
          cancelled ||
          organizationIdRef.current !== organizationId ||
          restored.items.length === 0
        ) {
          return;
        }
        const item = restored.items[0]!;
        setActivity((current) =>
          current
            ? {
                ...current,
                items: [item, ...current.items.filter((entry) => entry.id !== item.id)],
                empty: false,
              }
            : restored,
        );
      } catch {
        // A missing publication row is not a page failure; the normal list is
        // still usable and the highlighted row simply cannot be restored.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activity, organizationId, targetActivityId]);

  useEffect(() => {
    if (!targetActivityId || !activity?.items.some((item) => item.id === targetActivityId)) {
      return;
    }
    const element = document.getElementById(`team-activity-${targetActivityId}`);
    element?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [activity, targetActivityId]);

  async function bindRepository(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const target = organization;
    const value = fullName.trim();
    if (!target || !value || binding) return;
    setBinding(true);
    setBindError(null);
    setBindNotice(null);
    try {
      const result = await api.bindOrganizationRepository(target.id, value);
      setOrganizations((current) =>
        current.map((item) => (item.id === result.organization.id ? result.organization : item)),
      );
      const repository = result.organization.repository;
      if (!repository) {
        // The server registered a provisioning row; keep the target so the
        // administrator can start it and confirm the binding afterwards.
        setPendingTarget(value);
        sessionStorage.setItem(`moyu:pending-binding:${target.id}`, value);
        setBindNotice(
          `已登记 ${value} 为待启动共享仓库。请先在“仓库管理”启动 Runtime，再回到本页再次绑定确认。`,
        );
        onRepositoryBound();
        return;
      }
      setPendingTarget(null);
      sessionStorage.removeItem(`moyu:pending-binding:${target.id}`);
      setFullName('');
      setBindNotice(
        repository.status === 'active'
          ? `已绑定共享仓库 ${repository.fullName}。`
          : `共享模式已确认；共享仓库 ${repository.fullName} 等待 Runtime 启动。`,
      );
      onRepositoryBound();
      await loadActivity(target.id, true);
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.status === 401) {
        onSessionLost();
        return;
      }
      // A binding conflict carries the administrator's next action (for
      // example a missing pinned runtime identity), so this form keeps the
      // server text instead of the generic conflict sentence.
      setBindError(
        caught instanceof ApiClientError && caught.status === 409
          ? `绑定未完成：${caught.message}`
          : describeApiError(caught),
      );
    } finally {
      setBinding(false);
    }
  }

  async function unlockAdmin() {
    if (unlocking) return;
    setUnlocking(true);
    try {
      await onAdminUnlock();
    } finally {
      setUnlocking(false);
    }
  }

  const items = activity?.items ?? [];
  const memberNames = organization?.members.map(accountLabel).join('、') ?? '';

  return (
    <div className={styles.teamPage}>
      <header className={styles.pageHeader}>
        <div>
          <h1>团队动态</h1>
          <p className={styles.pageMetadata}>
            已发布 Issue 与 PR 的公开进展；不展示任何私人任务、消息或附件。
          </p>
        </div>
        <div className={styles.tasksToolbar}>
          {organizations.length > 1 ? (
            <label className={styles.teamSwitcher}>
              组织
              <select
                value={organizationId ?? ''}
                onChange={(event) => setSelectedId(event.target.value)}
              >
                {organizations.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.displayName}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <button
            type="button"
            className={styles.secondaryButton}
            disabled={refreshing}
            title="重新加载组织信息与团队动态"
            onClick={() => void refreshTeamActivity()}
          >
            <Icon name="search" size={15} />
            {refreshing ? '刷新中…' : '刷新'}
          </button>
        </div>
      </header>

      {organizationsStatus === 'loading' && !organization ? (
        <p className={styles.homeEmpty}>正在读取组织信息…</p>
      ) : organizationsStatus === 'error' ? (
        <div className={styles.tasksError} role="alert">
          <span>{organizationsError}</span>
          <button
            type="button"
            className={styles.textButton}
            onClick={() => void loadOrganizations()}
          >
            重试
          </button>
        </div>
      ) : !organization ? (
        <p className={styles.homeEmpty}>还没有可用的组织。管理员初始化后会显示团队信息。</p>
      ) : (
        <>
          <section className={styles.teamCard} aria-labelledby="team-organization-heading">
            <div className={styles.teamCardHeading}>
              <div>
                <p className={styles.homeEyebrow}>
                  <Icon name="users" size={14} /> 组织
                </p>
                <h2 id="team-organization-heading">{organization.displayName}</h2>
              </div>
              <span className={styles.teamRoleBadge}>
                {organization.membershipRole === 'admin' ? '管理员' : '成员'}
              </span>
            </div>

            <dl className={styles.teamFacts}>
              <div>
                <dt>GitHub 组织</dt>
                <dd>{organization.githubOrgLogin ?? '尚未关联 GitHub 组织'}</dd>
              </div>
              <div>
                <dt>成员</dt>
                <dd>
                  {organization.members.length} 人
                  {memberNames ? <span className={styles.teamMembers}>{memberNames}</span> : null}
                </dd>
              </div>
              <div>
                <dt>共享仓库</dt>
                <dd>
                  <span className={styles.teamRepository}>
                    <span
                      className={styles.teamBindingStatus}
                      data-state={organization.repository ? 'bound' : 'unbound'}
                    >
                      {organization.repository ? '已绑定' : '未绑定'}
                    </span>
                    {organization.repository ? (
                      <>
                        <code>{organization.repository.fullName}</code>
                        <span className={styles.teamRepositoryId}>
                          ID {organization.repository.id}
                        </span>
                      </>
                    ) : (
                      <span className={styles.teamRepositoryId}>等待管理员绑定仓库</span>
                    )}
                  </span>
                </dd>
              </div>
            </dl>

            {isAdmin ? (
              adminUnlocked ? (
                <form
                  className={styles.teamBindForm}
                  onSubmit={(event) => void bindRepository(event)}
                >
                  <label className={styles.teamBindLabel} htmlFor="team-repository-fullname">
                    共享仓库（owner/name）
                  </label>
                  <div className={styles.teamBindRow}>
                    <input
                      id="team-repository-fullname"
                      className={styles.teamInput}
                      value={fullName}
                      onChange={(event) => setFullName(event.target.value)}
                      placeholder="bouyer-sutrasky/MoYu"
                      maxLength={200}
                      disabled={binding}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <button
                      type="submit"
                      className={styles.primaryButton}
                      disabled={binding || fullName.trim().length === 0}
                    >
                      <Icon name="repository" size={15} />
                      {binding ? '正在绑定…' : '绑定仓库'}
                    </button>
                  </div>
                  <p className={styles.teamHint}>
                    网页只提交仓库名；服务端会核对 GitHub 组织、仓库与所需权限。
                  </p>
                </form>
              ) : (
                <div className={styles.teamLocked}>
                  <p>绑定共享仓库需要管理员 Passkey 解锁。</p>
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    disabled={unlocking}
                    onClick={() => void unlockAdmin()}
                  >
                    <Icon name="key" size={15} />
                    {unlocking ? '等待认证器…' : '需要管理员 Passkey 解锁'}
                  </button>
                </div>
              )
            ) : null}

            {bindError ? (
              <p className={styles.tasksError} role="alert">
                {bindError}
              </p>
            ) : null}
            {bindNotice ? (
              <div
                className={styles.teamNotice}
                role="status"
                data-binding-state={pendingTarget ? 'pending' : 'bound'}
              >
                <p>{bindNotice}</p>
                {pendingTarget ? (
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    onClick={onOpenRepositories}
                  >
                    <Icon name="repository" size={15} />
                    打开仓库管理
                  </button>
                ) : null}
              </div>
            ) : null}
          </section>

          <section className={styles.teamActivity} aria-labelledby="team-activity-heading">
            <div className={styles.homeSectionHeading}>
              <h2 id="team-activity-heading">已发布动态</h2>
              {activity && activityStatus === 'ready' ? (
                <span className={styles.homeCount}>{items.length}</span>
              ) : null}
            </div>
            {activityStatus === 'loading' ? (
              <p className={styles.homeEmpty}>正在读取团队动态…</p>
            ) : activityStatus === 'error' ? (
              <div className={styles.tasksError} role="alert">
                <span>{activityError}</span>
                {organizationId ? (
                  <button
                    type="button"
                    className={styles.textButton}
                    onClick={() => void loadActivity(organizationId)}
                  >
                    重试
                  </button>
                ) : null}
              </div>
            ) : items.length === 0 ? (
              <p className={styles.homeEmpty}>还没有已发布的团队动态。</p>
            ) : (
              <ul className={styles.teamList}>
                {items.map((item) => (
                  <TeamActivityRow
                    key={item.id}
                    item={item}
                    organizationId={organization.id}
                    highlighted={item.id === targetActivityId}
                    onOpenActivity={onOpenActivity}
                    onChanged={() => void loadActivity(organization.id, true)}
                    onSessionLost={onSessionLost}
                  />
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function TeamActivityRow({
  item,
  organizationId,
  highlighted,
  onOpenActivity,
  onChanged,
  onSessionLost,
}: {
  item: TeamActivityItem;
  organizationId: string;
  highlighted: boolean;
  onOpenActivity: (activityId: string) => void;
  onChanged: () => void;
  onSessionLost: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const pullRequest = item.pullRequest;
  return (
    <li
      id={`team-activity-${item.id}`}
      className={styles.teamRow}
      data-highlighted={highlighted ? 'true' : undefined}
    >
      <div className={styles.teamRowTop}>
        <a className={styles.teamIssueLink} href={item.issue.url} target="_blank" rel="noreferrer">
          <span className={styles.teamIssueNumber}>#{item.issue.number}</span>
          {item.issue.title}
        </a>
        <span className={styles.teamStatusBadge} data-status={item.status}>
          {ACTIVITY_STATUS_LABELS[item.status]}
        </span>
      </div>
      <div className={styles.teamMeta}>
        <span>提交：{accountLabel(item.source)}</span>
        {item.requestedBy ? <span>请求人：{accountLabel(item.requestedBy)}</span> : null}
        {pullRequest ? (
          <span className={styles.teamPullRequest}>
            <a href={pullRequest.url} target="_blank" rel="noreferrer">
              PR #{pullRequest.number}
            </a>
            <span>{PR_STATE_LABELS[pullRequest.state]}</span>
            <span data-checks={pullRequest.checks}>{CHECK_LABELS[pullRequest.checks]}</span>
          </span>
        ) : (
          <span>PR 未创建</span>
        )}
        {item.rollback ? (
          <span className={styles.teamRollback} data-rollback={item.rollback.state}>
            {ROLLBACK_BADGE_LABELS[item.rollback.state]}
            {item.rollback.prNumber ? ` · #${item.rollback.prNumber}` : ''}
          </span>
        ) : null}
        <span>更新于 {formatUpdatedAt(item.updatedAt)}</span>
        <button
          type="button"
          className={styles.teamRowLink}
          aria-label={`定位 Issue #${item.issue.number} 的团队动态`}
          onClick={() => onOpenActivity(item.id)}
        >
          站内定位
        </button>
        <button
          type="button"
          className={styles.teamRowLink}
          aria-expanded={expanded}
          aria-controls={`team-activity-review-${item.id}`}
          aria-label={`Issue #${item.issue.number} 查看改动`}
          onClick={() => setExpanded((value) => !value)}
        >
          查看改动
        </button>
      </div>
      {expanded ? (
        <div id={`team-activity-review-${item.id}`}>
          <TeamActivityReview
            organizationId={organizationId}
            activityId={item.id}
            issueNumber={item.issue.number}
            onSessionLost={onSessionLost}
            onMerged={onChanged}
          />
          {/* Rollback is offered only for a PR that really merged; an open or
              closed PR has nothing to reverse. */}
          {pullRequest?.state === 'merged' ? (
            <TeamActivityRollback
              organizationId={organizationId}
              activityId={item.id}
              issueNumber={item.issue.number}
              onSessionLost={onSessionLost}
              onChanged={onChanged}
            />
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
