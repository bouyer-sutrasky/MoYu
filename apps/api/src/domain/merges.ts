import { randomUUID } from 'node:crypto';

import { and, desc, eq, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';

import type {
  ActivityReviewData,
  MergeChecksState,
  MergeEligibility,
  MergeOperation,
  MergeOperationData,
  MergeReason,
  MergeRequestInput,
  MergeTimelineEntry,
  PullRequestFile,
} from '@moyu/contracts';
import {
  findOrganizationForMember,
  organizationPublications,
  owners,
  publicationMergeOperations,
  repositories,
  rollbackRequests,
  type Database,
  type DatabaseTransaction,
  type OrganizationPublication,
  type PublicationMergeOperation,
  type Repository,
  type RollbackRequest,
} from '@moyu/db';

import { requireAdminUnlocked } from '../auth/guards';
import type { AuthContext } from '../auth/sessions';
import type { ApiConfig } from '../config';
import {
  asMergePublisher,
  GitHubPublishError,
  type GitHubBranchProtection,
  type GitHubCheckRun,
  type GitHubCommitChecks,
  type GitHubMergePublisher,
  type GitHubMergeQueueEntry,
  type GitHubMergeResult,
  type GitHubPullRequestDetail,
  type GitHubPullRequestQueueState,
  type GitHubPullRequestReview,
  type GitHubPublisher,
  type GitHubStatusContext,
} from '../github/publish';
import { asRollbackPublisher } from '../github/publish';
import { ApiProblem } from '../lib/errors';
import { isUniqueViolation } from '../lib/pg';
import { requireOrganizationMember } from './organizations';
/** A claimed operation is retried after this long, so one crash cannot park it. */
const MERGE_RETRY_INTERVAL_MS = 15_000;
/** Worker lease; longer than a GitHub call so normal work is not stolen. */
const MERGE_LEASE_MS = 90_000;
const MERGE_BATCH = 5;
/** Bounded retries for an unconfirmed remote merge; the PR is re-read first. */
const MERGE_MAX_ATTEMPTS = 8;
/** How long a merge-queue entry is polled before the UI asks the member to recheck. */
const ENQUEUE_POLL_INTERVAL_MS = 5_000;

export interface MergeServiceDependencies {
  config: ApiConfig;
  database: Database;
  publisher: import('../github/publish').GitHubPublisher;
}

interface FactReadError {
  message: string;
  missing: string;
}

interface MergeFacts {
  pull: GitHubPullRequestDetail;
  protection: GitHubBranchProtection | null;
  checks: GitHubCommitChecks | null;
  reviews: GitHubPullRequestReview[] | null;
  queue: GitHubPullRequestQueueState | null;
  branchRulesError: FactReadError | null;
  checksError: FactReadError | null;
  reviewsError: FactReadError | null;
  queueError: FactReadError | null;
}

function reason(code: MergeReason['code'], message: string): MergeReason {
  return { code, message };
}

function checkStateFromRun(run: GitHubCheckRun): 'passed' | 'pending' | 'failed' {
  if (run.status !== 'completed') return 'pending';
  // GitHub accepts a skipped or neutral required check as satisfied.
  return run.conclusion === 'success' ||
    run.conclusion === 'skipped' ||
    run.conclusion === 'neutral'
    ? 'passed'
    : 'failed';
}

function latestRun(runs: GitHubCheckRun[]): GitHubCheckRun | null {
  // GitHub uses the current run for a check name, not the most recently
  // completed one. Re-runs get a newer run id; a queued run may have no
  // started time and an older run may complete later, so id is authoritative.
  return (
    [...runs]
      .sort((left, right) => {
        if (left.id !== null && right.id !== null && left.id !== right.id) {
          return left.id - right.id;
        }
        return (left.startedAt ?? left.completedAt ?? '').localeCompare(
          right.startedAt ?? right.completedAt ?? '',
        );
      })
      .at(-1) ?? null
  );
}

function checkStateFromStatus(status: GitHubStatusContext): 'passed' | 'pending' | 'failed' {
  if (status.state === 'success') return 'passed';
  if (status.state === 'pending') return 'pending';
  return 'failed';
}

function resolveRequiredChecks(
  protection: GitHubBranchProtection,
  checks: GitHubCommitChecks,
): {
  items: ActivityReviewData['eligibility']['requiredChecks']['items'];
  state: MergeChecksState;
} {
  const items = protection.requiredChecks.map((required) => {
    const matchingRuns = checks.runs.filter(
      (candidate) =>
        candidate.name === required.context &&
        (required.appId === null || candidate.appId === required.appId),
    );
    // An App-bound requirement can only be satisfied by a Check Run from that
    // App. Without an App restriction GitHub evaluates both signal types that
    // share the name: if both exist, both must pass.
    const run = latestRun(matchingRuns);
    const statuses =
      required.appId === null
        ? checks.statuses.filter((candidate) => candidate.context === required.context)
        : [];
    const status = statuses.at(-1) ?? null;
    if (required.appId !== null && !run) {
      return {
        name: required.context,
        appId: required.appId,
        state: 'unreported' as const,
        source: 'check_run' as const,
        ruleSource: required.origin,
        url: null,
        description: null,
      };
    }
    if (!run && !status) {
      return {
        name: required.context,
        appId: required.appId,
        state: 'unreported' as const,
        source: 'check_run' as const,
        ruleSource: required.origin,
        url: null,
        description: null,
      };
    }
    const runState = run ? checkStateFromRun(run) : null;
    const statusState = status ? checkStateFromStatus(status) : null;
    const states = [runState, statusState].filter(
      (state): state is 'passed' | 'pending' | 'failed' => state !== null,
    );
    const state = states.includes('failed')
      ? ('failed' as const)
      : states.includes('pending')
        ? ('pending' as const)
        : ('passed' as const);
    const description = [
      run ? `check run: ${run.conclusion ?? run.status}` : null,
      status ? `status: ${status.state}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    return {
      name: required.context,
      appId: required.appId,
      state,
      source: run ? ('check_run' as const) : ('status' as const),
      ruleSource: required.origin,
      url: run?.detailsUrl ?? status?.targetUrl ?? null,
      description: description || null,
    };
  });
  const state: MergeChecksState = items.some((item) => item.state === 'failed')
    ? 'failed'
    : items.some((item) => item.state === 'pending' || item.state === 'unreported')
      ? 'pending'
      : 'passed';
  return { items, state };
}

/**
 * Resolves the required-check summary without the rest of the merge gate. Used
 * by the team-activity poller so the collapsed row shows the real CI result.
 */
export function requiredChecksSummary(
  protection: GitHubBranchProtection | null,
  checks: GitHubCommitChecks | null,
): {
  configured: boolean;
  state: MergeChecksState;
  items: ActivityReviewData['eligibility']['requiredChecks']['items'];
} {
  if (!protection || !protection.requiresStatusChecks || protection.requiredChecks.length === 0) {
    return { configured: false, state: 'unknown', items: [] };
  }
  if (!checks) {
    return { configured: true, state: 'unknown', items: [] };
  }
  const resolved = resolveRequiredChecks(protection, checks);
  return { configured: true, state: resolved.state, items: resolved.items };
}

function latestReviewsByUser(
  reviews: GitHubPullRequestReview[],
  dismissStaleReviews: boolean,
  headSha: string,
): Array<{
  login: string | null;
  state: string;
  submittedAt: string | null;
  stale: boolean;
}> {
  const byUser = new Map<
    string,
    { login: string | null; state: string; submittedAt: string | null; stale: boolean }
  >();
  for (const review of reviews) {
    const key = review.login ?? `id:${review.userId ?? review.id}`;
    if (!review.login && review.userId === null) continue;
    // Only an approval decision changes a reviewer's standing. A later plain
    // comment leaves the previous APPROVED/CHANGES_REQUESTED in force, exactly
    // like GitHub's reviewDecision.
    if (review.state === 'COMMENTED' || review.state === 'PENDING') continue;
    if ((byUser.get(key)?.submittedAt ?? '') > (review.submittedAt ?? '')) continue;
    const stale =
      dismissStaleReviews &&
      review.commitId !== null &&
      headSha.length > 0 &&
      review.commitId !== headSha;
    byUser.set(key, {
      login: review.login,
      state: review.state,
      submittedAt: review.submittedAt,
      stale,
    });
  }
  return [...byUser.values()];
}

/**
 * Pure merge gate. It is shared by the UI review, the request path and the
 * worker re-check, so a direct API call cannot bypass a disabled button.
 */
export function assessMergeEligibility(input: {
  pull: GitHubPullRequestDetail | null;
  protection: GitHubBranchProtection | null;
  checks: GitHubCommitChecks | null;
  reviews: GitHubPullRequestReview[] | null;
  branchRulesError: FactReadError | null;
  checksError: FactReadError | null;
  reviewsError: FactReadError | null;
  queue?: GitHubPullRequestQueueState | null;
  queueError?: FactReadError | null;
  expectedHeadSha?: string | null;
}): {
  eligibility: MergeEligibility;
  reviewers: ActivityReviewData['reviewers'];
  /** Every review event, including plain comments, for the timeline. */
  timelineReviews: ActivityReviewData['reviewers'];
  missing: string[];
} {
  const reasons: MergeReason[] = [];
  const missing: string[] = [];
  const pull = input.pull;
  const emptyChecks = {
    configured: false,
    state: 'unknown' as MergeChecksState,
    items: [] as ActivityReviewData['eligibility']['requiredChecks']['items'],
  };
  const approvals = {
    required: 0,
    approved: 0,
    satisfied: true,
    unreadable: false,
  };
  let reviewers: ActivityReviewData['reviewers'] = [];
  if (!pull) {
    reasons.push(reason('pr_missing', '该 Issue 还没有关联的 PR，不能合并。'));
    return {
      eligibility: {
        eligible: false,
        headSha: null,
        baseBranch: '',
        requiredChecks: emptyChecks,
        approvals,
        mergeable: null,
        mergeStateStatus: null,
        reasons,
      },
      reviewers,
      timelineReviews: [],
      missing,
    };
  }

  if (input.expectedHeadSha && pull.headSha !== input.expectedHeadSha) {
    reasons.push(reason('head_changed', 'PR 已更新，请查看新版后重新发起合并。'));
  }
  if (pull.state !== 'open') {
    reasons.push(reason('pr_not_open', '该 PR 已不是开启状态，不能合并。'));
  }
  if (pull.draft) {
    reasons.push(reason('draft', '草稿 PR 不能合并；请先标记为可审查。'));
  }
  if (pull.mergeable === null) {
    reasons.push(reason('mergeability_unknown', 'GitHub 正在计算可合并状态，请刷新后再试。'));
  } else if (pull.mergeable === false) {
    reasons.push(reason('conflicts', '目标分支与当前 head 存在冲突，请先解决。'));
  }
  if (pull.mergeStateStatus === 'dirty') {
    if (!reasons.some((item) => item.code === 'conflicts')) {
      reasons.push(reason('conflicts', '目标分支与当前 head 存在冲突，请先解决。'));
    }
  }

  let requiredChecks = emptyChecks;
  if (input.branchRulesError) {
    reasons.push(
      reason(
        'branch_rules_unreadable',
        '缺少读取目标分支规则的权限；合并保持禁用。请为机器人补齐仓库 Administration 只读权限。',
      ),
    );
    missing.push('读取目标分支规则（App 需要 Administration: read）');
  } else if (input.protection === null) {
    reasons.push(
      reason(
        'required_checks_unconfigured',
        '目标分支未配置必需 CI 检查；合并保持禁用，请先配置分支规则。',
      ),
    );
  } else {
    const protection = input.protection;
    if (!protection.requiresStatusChecks || protection.requiredChecks.length === 0) {
      reasons.push(
        reason(
          'required_checks_unconfigured',
          '目标分支未配置必需 CI 检查；合并保持禁用，请先配置分支规则。',
        ),
      );
    } else if (input.checksError) {
      reasons.push(
        reason(
          'checks_unreadable',
          '缺少读取检查状态的权限，无法确认当前 head 的必需 CI；合并保持禁用。',
        ),
      );
      missing.push('读取提交检查（App 需要 Checks: read 与 Commit statuses: read）');
    } else if (input.checks) {
      const resolved = resolveRequiredChecks(protection, input.checks);
      requiredChecks = {
        configured: true,
        state: resolved.state,
        items: resolved.items,
      };
      if (resolved.state === 'failed') {
        const names = resolved.items
          .filter((item) => item.state === 'failed')
          .map((item) => item.name)
          .join('、');
        reasons.push(reason('checks_failed', `必需检查未通过：${names}。`));
      } else if (resolved.state === 'pending') {
        const unreported = resolved.items
          .filter((item) => item.state === 'unreported')
          .map((item) => item.name);
        if (unreported.length > 0) {
          reasons.push(
            reason(
              'checks_unreported',
              `必需检查尚未上报到当前 head：${unreported.join('、')}；不会登记等待绿灯的自动合并。`,
            ),
          );
        } else {
          reasons.push(reason('checks_pending', '必需检查仍在运行，请等待全绿后再合并。'));
        }
      }
    }
  }

  if (input.protection) {
    const reviewsRequired = input.protection.requiredApprovingReviews;
    approvals.required = reviewsRequired;
    if (reviewsRequired > 0) {
      if (input.reviewsError) {
        approvals.unreadable = true;
        reasons.push(
          reason('reviews_unreadable', '缺少读取 PR 审批的权限，无法确认必需审批；合并保持禁用。'),
        );
        missing.push('读取 PR 审批（App 需要 Pull requests: read）');
      } else if (input.reviews) {
        const latest = latestReviewsByUser(
          input.reviews,
          input.protection.dismissStaleReviews,
          pull.headSha,
        );
        reviewers = latest.map((review) => ({
          loginName: review.login,
          state:
            review.state === 'APPROVED'
              ? 'approved'
              : review.state === 'CHANGES_REQUESTED'
                ? 'changes_requested'
                : review.state === 'DISMISSED'
                  ? 'dismissed'
                  : review.state === 'PENDING'
                    ? 'pending'
                    : 'commented',
          submittedAt: review.submittedAt,
          stale: review.stale,
        }));
        approvals.approved = latest.filter(
          (review) =>
            review.state === 'APPROVED' &&
            !review.stale &&
            review.login !== pull.authorLogin &&
            !(review.login ?? '').endsWith('[bot]'),
        ).length;
        approvals.satisfied = approvals.approved >= reviewsRequired;
        if (!approvals.satisfied) {
          reasons.push(
            reason(
              'approvals_missing',
              `缺少必需审批：已有 ${approvals.approved}/${reviewsRequired} 个有效批准。`,
            ),
          );
        }
      }
    }
  }

  if (input.queueError) {
    reasons.push(
      reason(
        'merge_queue_unreadable',
        '缺少读取合并队列与合并方式的权限；无法确认 squash 合并，合并保持禁用。',
      ),
    );
    missing.push('读取合并队列与合并方式（App 需要 Pull requests: read）');
  } else if (input.queue?.isMergeQueueEnabled) {
    if (input.queue.mergeMethod === null) {
      reasons.push(
        reason(
          'merge_queue_method_unknown',
          '目标分支启用了合并队列，但无法确认队列的合并方式；不能保证 squash，合并保持禁用。',
        ),
      );
    } else if (input.queue.mergeMethod !== 'SQUASH') {
      reasons.push(
        reason(
          'merge_queue_method_unsupported',
          `目标合并队列使用 ${input.queue.mergeMethod}，工单要求 squash；不能合并，请调整队列设置。`,
        ),
      );
    }
  }

  if (pull.mergeStateStatus === 'blocked' && reasons.length === 0) {
    reasons.push(reason('merge_blocked', '分支规则尚未满足，请检查必需审批、对话与检查。'));
  }
  if (pull.mergeStateStatus === 'behind' && reasons.length === 0) {
    reasons.push(reason('merge_blocked', '当前分支落后于目标分支，请先更新分支。'));
  }

  return {
    eligibility: {
      eligible: reasons.length === 0,
      headSha: pull.headSha,
      baseBranch: pull.baseBranch,
      requiredChecks,
      approvals,
      mergeable: pull.mergeable,
      mergeStateStatus: pull.mergeStateStatus,
      reasons,
    },
    reviewers,
    timelineReviews: input.reviews
      ? input.reviews
          .filter((review) => review.submittedAt !== null && review.state !== 'PENDING')
          .map((review) => ({
            loginName: review.login,
            state:
              review.state === 'APPROVED'
                ? ('approved' as const)
                : review.state === 'CHANGES_REQUESTED'
                  ? ('changes_requested' as const)
                  : review.state === 'DISMISSED'
                    ? ('dismissed' as const)
                    : ('commented' as const),
            submittedAt: review.submittedAt,
            stale:
              Boolean(input.protection?.dismissStaleReviews) &&
              review.commitId !== null &&
              Boolean(input.pull) &&
              review.commitId !== input.pull?.headSha,
          }))
      : [],
    missing,
  };
}

async function readMergeFacts(
  publisher: GitHubMergePublisher,
  repository: Repository,
  prNumber: number,
  expectedHeadSha?: string | null,
): Promise<MergeFacts> {
  const pull = await publisher.getPullRequestDetail(repository.fullName, prNumber);
  let protection: GitHubBranchProtection | null = null;
  let branchRulesError: FactReadError | null = null;
  let checks: GitHubCommitChecks | null = null;
  let checksError: FactReadError | null = null;
  let reviews: GitHubPullRequestReview[] | null = null;
  let reviewsError: FactReadError | null = null;
  let queue: GitHubPullRequestQueueState | null = null;
  let queueError: FactReadError | null = null;

  const [protectionResult, checksResult, reviewsResult, queueResult] = await Promise.allSettled([
    publisher.getBranchProtection(repository.fullName, pull.baseBranch || repository.defaultBranch),
    publisher.getCommitChecks(repository.fullName, expectedHeadSha ?? pull.headSha),
    publisher.listPullRequestReviews(repository.fullName, prNumber),
    publisher.getPullRequestQueueState(repository.fullName, prNumber),
  ]);

  if (protectionResult.status === 'fulfilled') {
    protection = protectionResult.value;
  } else if (
    protectionResult.reason instanceof GitHubPublishError &&
    protectionResult.reason.options.status === 404
  ) {
    protection = null;
  } else {
    branchRulesError = {
      message:
        protectionResult.reason instanceof Error
          ? protectionResult.reason.message.slice(0, 400)
          : String(protectionResult.reason),
      missing:
        '读取目标分支规则（传统保护需 Administration: read；规则集需 Pull requests/Contents: read）',
    };
  }
  if (checksResult.status === 'fulfilled') {
    checks = checksResult.value;
  } else {
    checksError = {
      message:
        checksResult.reason instanceof Error
          ? checksResult.reason.message.slice(0, 400)
          : String(checksResult.reason),
      missing: '读取提交检查（App 需要 Checks: read 与 Commit statuses: read）',
    };
  }
  if (reviewsResult.status === 'fulfilled') {
    reviews = reviewsResult.value;
  } else {
    reviewsError = {
      message:
        reviewsResult.reason instanceof Error
          ? reviewsResult.reason.message.slice(0, 400)
          : String(reviewsResult.reason),
      missing: '读取 PR 审批（App 需要 Pull requests: read）',
    };
  }
  if (queueResult.status === 'fulfilled') {
    queue = queueResult.value;
  } else {
    queueError = {
      message:
        queueResult.reason instanceof Error
          ? queueResult.reason.message.slice(0, 400)
          : String(queueResult.reason),
      missing: '读取合并队列与合并方式（需要 Pull requests: read）',
    };
  }
  return {
    pull,
    protection,
    checks,
    reviews,
    queue,
    branchRulesError,
    checksError,
    reviewsError,
    queueError,
  };
}

async function ownerAccount(
  database: Database,
  ownerId: string,
): Promise<{ loginName: string | null; displayName: string }> {
  const [owner] = await database
    .select({ loginName: owners.loginName, displayName: owners.displayName })
    .from(owners)
    .where(eq(owners.id, ownerId))
    .limit(1);
  return owner ?? { loginName: null, displayName: '未知账号' };
}

function operationToContract(
  row: PublicationMergeOperation,
  requestedBy: { loginName: string | null; displayName: string },
  source: { loginName: string | null; displayName: string },
): MergeOperation {
  return {
    id: row.id,
    state: row.state as MergeOperation['state'],
    requestedBy,
    source,
    execution:
      row.executionLogin !== null || row.executionId !== null
        ? { loginName: row.executionLogin, id: row.executionId }
        : null,
    expectedHeadSha: row.expectedHeadSha,
    mergedSha: row.mergedSha,
    message: row.message,
    enqueued: row.enqueuedAt !== null,
    // Only the retryable enqueued state means "merged upstream, audit pending".
    // The confirmed record is retained in `response` for the audit trail, but a
    // terminal state must never keep showing the backfill label.
    confirmingMerge: row.state === 'enqueued' && hasConfirmedRemoteMerge(row),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    mergedAt: row.mergedAt?.toISOString() ?? null,
  };
}

async function latestOperation(
  database: Database,
  publicationId: string,
): Promise<PublicationMergeOperation | null> {
  const [row] = await database
    .select()
    .from(publicationMergeOperations)
    .where(eq(publicationMergeOperations.publicationId, publicationId))
    .orderBy(desc(publicationMergeOperations.createdAt), desc(publicationMergeOperations.id))
    .limit(1);
  return row ?? null;
}

function storedPullRequest(
  publication: OrganizationPublication,
  repository: Repository,
): ActivityReviewData['pullRequest'] {
  if (publication.prNumber === null || publication.prUrl === null) return null;
  const headSha = publication.prHeadSha;
  return {
    id: publication.prId,
    number: publication.prNumber,
    url: publication.prUrl,
    title: publication.issueTitle,
    state: (publication.prState === 'open' || publication.prState === 'merged'
      ? publication.prState
      : 'closed') as 'open' | 'merged' | 'closed',
    authorLogin: publication.prAuthorLogin,
    baseBranch: publication.prBaseBranch ?? repository.defaultBranch,
    headSha,
    shortHeadSha: headSha ? headSha.slice(0, 7) : null,
    mergeable: publication.prMergeable,
    mergeStateStatus: publication.prMergeStateStatus,
    draft: false,
    createdAt: publication.createdAt.toISOString(),
    mergedAt: publication.mergedAt?.toISOString() ?? null,
    mergeCommitSha: publication.mergedSha,
  };
}

function buildTimeline(input: {
  publication: OrganizationPublication;
  source: { loginName: string | null; displayName: string };
  pull: ActivityReviewData['pullRequest'];
  operation: PublicationMergeOperation | null;
  operationRequestedBy: { loginName: string | null; displayName: string } | null;
  reviewers: ActivityReviewData['reviewers'];
}): MergeTimelineEntry[] {
  const entries: MergeTimelineEntry[] = [];
  const sourceName = input.source.loginName ?? input.source.displayName;
  entries.push({
    id: `published:${input.publication.id}`,
    kind: 'published',
    label: `发布 Issue #${input.publication.issueNumber}`,
    actor: sourceName,
    detail: input.publication.issueTitle,
    at: input.publication.createdAt.toISOString(),
  });
  if (input.pull) {
    entries.push({
      id: `pr:${input.pull.number}`,
      kind: 'pull_request',
      label: `PR #${input.pull.number} 已创建`,
      actor: input.pull.authorLogin,
      detail: input.pull.headSha ? `head ${input.pull.headSha.slice(0, 7)}` : null,
      at: input.pull.createdAt ?? input.publication.createdAt.toISOString(),
    });
  }
  for (const reviewer of input.reviewers) {
    if (!reviewer.submittedAt) continue;
    const label =
      reviewer.state === 'approved'
        ? '批准了改动'
        : reviewer.state === 'changes_requested'
          ? '请求修改'
          : '留下审查意见';
    entries.push({
      id: `review:${reviewer.loginName ?? 'unknown'}:${reviewer.submittedAt}`,
      kind: 'review',
      label,
      actor: reviewer.loginName,
      detail: reviewer.stale ? '该审批已因新提交失效' : null,
      at: reviewer.submittedAt,
    });
  }
  if (input.operation && input.operationRequestedBy) {
    const requester =
      input.operationRequestedBy.loginName ?? input.operationRequestedBy.displayName;
    entries.push({
      id: `merge-requested:${input.operation.id}`,
      kind: 'merge_requested',
      label: '请求机器人合并',
      actor: requester,
      detail: `批准的 head ${input.operation.expectedHeadSha.slice(0, 7)}`,
      at: input.operation.createdAt.toISOString(),
    });
    if (input.operation.enqueuedAt) {
      entries.push({
        id: `enqueued:${input.operation.id}`,
        kind: 'enqueued',
        label: '已加入合并队列',
        actor: requester,
        detail: null,
        at: input.operation.enqueuedAt.toISOString(),
      });
    }
  }
  if (input.publication.mergedAt) {
    entries.push({
      id: `merged:${input.publication.id}`,
      kind: 'merged',
      label: '已合并',
      actor: input.operation?.executionLogin ?? input.publication.botLogin,
      detail: input.publication.mergedSha
        ? `squash ${input.publication.mergedSha.slice(0, 7)}`
        : null,
      at: input.publication.mergedAt.toISOString(),
    });
  } else if (input.publication.prState === 'closed') {
    entries.push({
      id: `closed:${input.publication.id}`,
      kind: 'closed',
      label: 'PR 已关闭且未合并',
      actor: null,
      detail: null,
      at: input.publication.updatedAt.toISOString(),
    });
  }
  return entries.sort((left, right) => left.at.localeCompare(right.at));
}

async function updatePublicationFacts(
  database: Database,
  publication: OrganizationPublication,
  repository: Repository,
  pull: GitHubPullRequestDetail,
  checksState: MergeChecksState,
  operation?: PublicationMergeOperation,
): Promise<OrganizationPublication> {
  const merged = pull.state === 'merged';
  const baseBranch = pull.baseBranch || repository.defaultBranch;
  const mergedSha = merged ? (pull.mergeCommitSha ?? operation?.mergedSha ?? null) : null;
  // Reading the review is not itself an activity change; only a real GitHub
  // state change may reorder the team feed.
  const changed =
    publication.prId !== pull.id ||
    publication.prHeadSha !== pull.headSha ||
    publication.prBaseBranch !== baseBranch ||
    publication.prMergeable !== pull.mergeable ||
    publication.prMergeStateStatus !== pull.mergeStateStatus ||
    publication.prState !== pull.state ||
    publication.prAuthorId !== pull.authorId ||
    publication.checksState !== checksState ||
    (merged && publication.mergedSha !== mergedSha);
  const [updated] = await database
    .update(organizationPublications)
    .set({
      prId: pull.id,
      prUrl: pull.url,
      prHeadSha: pull.headSha,
      prBaseBranch: baseBranch,
      prMergeable: pull.mergeable,
      prMergeStateStatus: pull.mergeStateStatus,
      prState: pull.state,
      prAuthorLogin: pull.authorLogin,
      prAuthorId: pull.authorId,
      checksState,
      checksCheckedAt: new Date(),
      ...(merged
        ? {
            mergedSha,
            mergedAt: pull.mergedAt ? new Date(pull.mergedAt) : publication.mergedAt,
          }
        : {}),
      ...(operation ? { requestedMergeBy: operation.requestedBy } : {}),
      updatedAt: changed ? new Date() : publication.updatedAt,
    })
    .where(eq(organizationPublications.id, publication.id))
    .returning();
  return updated ?? publication;
}

function fallbackPullRequest(
  publication: OrganizationPublication,
  repository: Repository,
): ActivityReviewData['pullRequest'] {
  return storedPullRequest(publication, repository);
}

/** A best-effort PR shape from persisted facts when GitHub cannot be read. */
function storedDetail(
  publication: OrganizationPublication,
  repository: Repository,
  pull: NonNullable<ActivityReviewData['pullRequest']>,
): GitHubPullRequestDetail | null {
  if (!pull.headSha) return null;
  return {
    id: pull.id ?? 0,
    number: pull.number,
    url: pull.url,
    state: pull.state,
    headSha: pull.headSha,
    authorLogin: pull.authorLogin,
    authorId: publication.prAuthorId,
    title: pull.title,
    baseBranch: pull.baseBranch || repository.defaultBranch,
    baseSha: '',
    draft: pull.draft,
    mergeable: publication.prMergeable,
    mergeStateStatus: publication.prMergeStateStatus,
    createdAt: pull.createdAt,
    mergedAt: pull.mergedAt,
    mergeCommitSha: pull.mergeCommitSha,
    mergedByLogin: null,
    mergedById: null,
  };
}

/**
 * Reads the shared review for one published row. Authorisation is organisation
 * membership only; this path never joins the private conversation/task that
 * produced the PR. Private task review keeps its existing owner check.
 */
export async function loadActivityReview(
  dependencies: MergeServiceDependencies,
  auth: AuthContext,
  organizationId: string,
  activityId: string,
  attempt = 0,
): Promise<ActivityReviewData> {
  const { database } = dependencies;
  await requireOrganizationMember(database, organizationId, auth.owner.id);
  const [publication] = await database
    .select()
    .from(organizationPublications)
    .where(
      and(
        eq(organizationPublications.id, activityId),
        eq(organizationPublications.organizationId, organizationId),
      ),
    )
    .limit(1);
  if (!publication) {
    throw ApiProblem.notFound('Team activity row not found');
  }
  const [repository] = await database
    .select()
    .from(repositories)
    .where(eq(repositories.id, publication.repositoryId))
    .limit(1);
  if (!repository) {
    throw ApiProblem.notFound('Team activity repository not found');
  }
  const source = await ownerAccount(database, publication.sourceOwnerId);
  const operation = await latestOperation(database, publication.id);
  const operationRequester = operation ? await ownerAccount(database, operation.requestedBy) : null;
  const mergePublisher = asMergePublisher(dependencies.publisher);
  const fetchedAt = new Date().toISOString();
  const base = {
    activityId: publication.id,
    issue: {
      number: publication.issueNumber,
      url: publication.issueUrl,
      title: publication.issueTitle,
    },
    source,
    permissions: { missing: [] as string[] },
  };

  if (publication.prNumber === null || publication.prUrl === null) {
    const noPull = assessMergeEligibility({
      pull: null,
      protection: null,
      checks: null,
      reviews: null,
      branchRulesError: null,
      checksError: null,
      reviewsError: null,
    });
    return {
      ...base,
      pullRequest: null,
      files: [],
      filesTruncated: false,
      mergeQueue: null,
      eligibility: noPull.eligibility,
      reviewers: [],
      timeline: buildTimeline({
        publication,
        source,
        pull: null,
        operation,
        operationRequestedBy: operationRequester,
        reviewers: [],
      }),
      operation: operation
        ? operationToContract(operation, operationRequester ?? source, source)
        : null,
      canRequestMerge: false,
      fetchedAt,
    };
  }

  if (!mergePublisher) {
    const fallback = fallbackPullRequest(publication, repository);
    const unavailable = assessMergeEligibility({
      pull: fallback ? storedDetail(publication, repository, fallback) : null,
      protection: null,
      checks: null,
      reviews: null,
      branchRulesError: {
        message: 'GitHub App installation identity is not configured',
        missing: '配置 GitHub App 机器人身份',
      },
      checksError: null,
      reviewsError: null,
    });
    return {
      ...base,
      pullRequest: fallback,
      files: [],
      filesTruncated: false,
      mergeQueue: null,
      eligibility: unavailable.eligibility,
      reviewers: [],
      timeline: buildTimeline({
        publication,
        source,
        pull: fallback,
        operation,
        operationRequestedBy: operationRequester,
        reviewers: [],
      }),
      operation: operation
        ? operationToContract(operation, operationRequester ?? source, source)
        : null,
      permissions: {
        missing: [
          '配置 GitHub App 机器人身份（Metadata/Contents/Pull requests/Issues/Checks/Commit statuses/Administration 只读）',
        ],
      },
      canRequestMerge: false,
      fetchedAt,
    };
  }

  try {
    await mergePublisher.getPullRequestDetail(repository.fullName, publication.prNumber);
  } catch (error) {
    const message =
      error instanceof Error ? error.message.slice(0, 400) : String(error).slice(0, 400);
    const fallback = fallbackPullRequest(publication, repository);
    const unavailable = assessMergeEligibility({
      pull: fallback ? storedDetail(publication, repository, fallback) : null,
      protection: null,
      checks: null,
      reviews: null,
      branchRulesError: { message, missing: '读取 GitHub PR 状态' },
      checksError: null,
      reviewsError: null,
    });
    return {
      ...base,
      pullRequest: fallback,
      files: [],
      filesTruncated: false,
      mergeQueue: null,
      eligibility: unavailable.eligibility,
      reviewers: [],
      timeline: buildTimeline({
        publication,
        source,
        pull: fallback,
        operation,
        operationRequestedBy: operationRequester,
        reviewers: [],
      }),
      operation: operation
        ? operationToContract(operation, operationRequester ?? source, source)
        : null,
      permissions: { missing: ['读取 GitHub PR 状态'] },
      canRequestMerge: false,
      fetchedAt,
    };
  }

  let facts = await readMergeFacts(mergePublisher, repository, publication.prNumber);

  let files: PullRequestFile[] = [];
  let filesTruncated = false;
  let filesError: string | null = null;
  try {
    const listed = await mergePublisher.listPullRequestFiles(
      repository.fullName,
      facts.pull.number,
    );
    files = listed.files.map((file) => ({
      filename: file.filename,
      previousFilename: file.previousFilename,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      changes: file.changes,
      patch: file.patch,
    }));
    filesTruncated = listed.truncated;
  } catch (error) {
    filesError = error instanceof Error ? error.message.slice(0, 400) : String(error).slice(0, 400);
  }

  // Bind the rendered diff to the head SHA shown to the member. If a push lands
  // between the PR read and the file read, start once more; a second movement
  // clears the diff and asks for a refresh rather than showing a mixed version.
  try {
    const verified = await mergePublisher.getPullRequestDetail(
      repository.fullName,
      facts.pull.number,
    );
    if (verified.headSha !== facts.pull.headSha) {
      if (attempt === 0) {
        return loadActivityReview(dependencies, auth, organizationId, activityId, 1);
      }
      try {
        facts = await readMergeFacts(
          mergePublisher,
          repository,
          publication.prNumber,
          verified.headSha,
        );
      } catch {
        facts = { ...facts, pull: verified };
      }
      files = [];
      filesTruncated = false;
      filesError = 'PR 在读取差异期间更新；请刷新查看新版。';
    }
  } catch {
    filesError = filesError ?? '无法再次确认差异对应的 head；请刷新后重试。';
  }

  const assessed = assessMergeEligibility({
    pull: facts.pull,
    protection: facts.protection,
    checks: facts.checks,
    reviews: facts.reviews,
    branchRulesError: facts.branchRulesError,
    checksError: facts.checksError,
    reviewsError: facts.reviewsError,
    queue: facts.queue,
    queueError: facts.queueError,
  });

  const updated = await updatePublicationFacts(
    database,
    publication,
    repository,
    facts.pull,
    assessed.eligibility.requiredChecks.state,
    operation ?? undefined,
  );
  const activeOperation =
    operation &&
    (operation.state === 'pending' ||
      operation.state === 'merging' ||
      operation.state === 'enqueued') &&
    operation.expectedHeadSha === facts.pull.headSha
      ? operation
      : null;
  const missing = [...assessed.missing];
  let eligibility = assessed.eligibility;
  if (filesError) {
    // A member who cannot see the current diff has not reviewed the version;
    // keep merging disabled until a refresh returns the files.
    missing.push('读取 PR 文件差异');
    eligibility = {
      ...eligibility,
      eligible: false,
      reasons: [
        ...eligibility.reasons,
        {
          code: 'permission_missing',
          message: '无法读取文件差异，合并保持禁用；请刷新后重试。',
        },
      ],
    };
  }
  return {
    ...base,
    pullRequest: {
      id: facts.pull.id,
      number: facts.pull.number,
      url: facts.pull.url,
      title: facts.pull.title,
      state: facts.pull.state,
      authorLogin: facts.pull.authorLogin,
      baseBranch: facts.pull.baseBranch || repository.defaultBranch,
      headSha: facts.pull.headSha,
      shortHeadSha: facts.pull.headSha.slice(0, 7),
      mergeable: facts.pull.mergeable,
      mergeStateStatus: facts.pull.mergeStateStatus,
      draft: facts.pull.draft,
      createdAt: facts.pull.createdAt,
      mergedAt: facts.pull.mergedAt,
      mergeCommitSha: facts.pull.mergeCommitSha,
    },
    files,
    filesTruncated,
    mergeQueue: facts.queue
      ? {
          enabled: facts.queue.isMergeQueueEnabled,
          mergeMethod: facts.queue.mergeMethod,
          entryState: facts.queue.entry?.state ?? null,
          position: facts.queue.entry?.position ?? null,
        }
      : null,
    eligibility,
    reviewers: assessed.reviewers,
    timeline: buildTimeline({
      publication: updated,
      source,
      pull: storedPullRequest(updated, repository),
      operation,
      operationRequestedBy: operationRequester,
      reviewers: assessed.timelineReviews,
    }),
    operation: operation
      ? operationToContract(operation, operationRequester ?? source, source)
      : null,
    permissions: { missing },
    canRequestMerge: eligibility.eligible && activeOperation === null,
    fetchedAt,
  };
}

async function activeMergeMembership(
  database: Database,
  organizationId: string,
  ownerId: string,
): Promise<boolean> {
  const access = await findOrganizationForMember(database, organizationId, ownerId);
  if (!access) return false;
  const [owner] = await database
    .select({ status: owners.status })
    .from(owners)
    .where(eq(owners.id, ownerId))
    .limit(1);
  return owner?.status === 'active';
}

async function insertOrReuseOperation(
  database: Database,
  input: {
    publication: OrganizationPublication;
    repository: Repository;
    requestedBy: string;
    clientRequestId: string;
    headSha: string;
    /** Set for a rollback PR; the publication stays the original task PR's row. */
    rollbackRequestId?: string | null;
    prNumber?: number;
    prId?: number | null;
    /** The passkey-unlocked administrator authorising a rollback merge. */
    authorizedBy?: string | null;
  },
): Promise<PublicationMergeOperation> {
  const expectedPrNumber = input.prNumber ?? input.publication.prNumber ?? 0;
  const expectedKind = input.rollbackRequestId ? 'rollback' : 'merge';
  const assertRequestScope = (row: PublicationMergeOperation, expected: typeof input): void => {
    if (
      row.publicationId !== expected.publication.id ||
      row.prNumber !== expectedPrNumber ||
      row.kind !== expectedKind ||
      (expected.rollbackRequestId ?? null) !== (row.rollbackRequestId ?? null)
    ) {
      throw ApiProblem.conflict(
        'clientRequestId 已用于另一条发布记录或 PR 的合并请求；请使用新的请求 ID',
      );
    }
  };
  const existingByRequest = await database
    .select()
    .from(publicationMergeOperations)
    .where(
      and(
        eq(publicationMergeOperations.requestedBy, input.requestedBy),
        eq(publicationMergeOperations.repositoryId, input.repository.id),
        eq(publicationMergeOperations.clientRequestId, input.clientRequestId),
      ),
    )
    .limit(1);
  if (existingByRequest[0]) {
    assertRequestScope(existingByRequest[0], input);
    if (existingByRequest[0].expectedHeadSha !== input.headSha) {
      throw ApiProblem.conflict('clientRequestId 已用于另一个 head 的合并请求');
    }
    if (
      existingByRequest[0].state === 'failed' ||
      existingByRequest[0].state === 'superseded' ||
      existingByRequest[0].state === 'dequeued'
    ) {
      const [retried] = await database
        .update(publicationMergeOperations)
        .set({
          state: 'pending',
          message: null,
          attempts: 0,
          leaseToken: null,
          leaseExpiresAt: null,
          // A retry is a fresh authorisation by the administrator who just
          // confirmed this head. Without it, a row left unauthorised by an earlier
          // attempt would be re-queued and then refused by the worker.
          ...(input.authorizedBy
            ? { authorizedBy: input.authorizedBy, authorizedAt: new Date() }
            : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(publicationMergeOperations.id, existingByRequest[0].id),
            sql`${publicationMergeOperations.state} in ('failed', 'superseded', 'dequeued')`,
          ),
        )
        .returning();
      if (retried) return retried;
      // Another member or the worker changed the terminal row first. Return the
      // row that actually won instead of overwriting its requester/lease.
      const [current] = await database
        .select()
        .from(publicationMergeOperations)
        .where(eq(publicationMergeOperations.id, existingByRequest[0].id))
        .limit(1);
      return current ?? existingByRequest[0];
    }
    return existingByRequest[0];
  }

  let inserted: PublicationMergeOperation | undefined;
  try {
    [inserted] = await database
      .insert(publicationMergeOperations)
      .values({
        organizationId: input.publication.organizationId,
        repositoryId: input.repository.id,
        publicationId: input.publication.id,
        kind: expectedKind,
        rollbackRequestId: input.rollbackRequestId ?? null,
        prNumber: expectedPrNumber,
        prId: input.prId ?? input.publication.prId,
        sourceOwnerId: input.publication.sourceOwnerId,
        requestedBy: input.requestedBy,
        clientRequestId: input.clientRequestId,
        expectedHeadSha: input.headSha,
        // Only a rollback merge carries an administrator authorisation; the caller
        // sets this from the authenticated, passkey-unlocked session.
        authorizedBy: input.authorizedBy ?? null,
        authorizedAt: input.authorizedBy ? new Date() : null,
      })
      .onConflictDoNothing({
        target: [
          publicationMergeOperations.repositoryId,
          publicationMergeOperations.prNumber,
          publicationMergeOperations.expectedHeadSha,
        ],
      })
      .returning();
  } catch (error) {
    if (!isUniqueViolation(error, 'publication_merge_operations_request_uq')) {
      throw error;
    }
    // A concurrent request used the same key. Re-read it and enforce the same
    // publication/PR binding; never silently reuse another PR's operation.
    const [raced] = await database
      .select()
      .from(publicationMergeOperations)
      .where(
        and(
          eq(publicationMergeOperations.requestedBy, input.requestedBy),
          eq(publicationMergeOperations.repositoryId, input.repository.id),
          eq(publicationMergeOperations.clientRequestId, input.clientRequestId),
        ),
      )
      .limit(1);
    if (!raced) {
      throw ApiProblem.conflict('合并请求发生并发冲突，请刷新后重试');
    }
    assertRequestScope(raced, input);
    if (raced.expectedHeadSha !== input.headSha) {
      throw ApiProblem.conflict('clientRequestId 已用于另一个 head 的合并请求');
    }
    return raced;
  }
  if (inserted) return inserted;

  const [coalesced] = await database
    .select()
    .from(publicationMergeOperations)
    .where(
      and(
        eq(publicationMergeOperations.repositoryId, input.repository.id),
        eq(publicationMergeOperations.prNumber, expectedPrNumber),
        eq(publicationMergeOperations.expectedHeadSha, input.headSha),
      ),
    )
    .limit(1);
  if (!coalesced) {
    throw ApiProblem.conflict('合并请求发生并发冲突，请刷新后重试');
  }
  // Concurrent clicks coalesce. The first valid requester is kept while the
  // operation is live; a failed or superseded one may be retried by the same or
  // a later member (the head is still the same, so it stays one audit row and
  // records the member who issued the currently valid request).
  if (
    coalesced.state === 'failed' ||
    coalesced.state === 'superseded' ||
    coalesced.state === 'dequeued'
  ) {
    const [retried] = await database
      .update(publicationMergeOperations)
      .set({
        requestedBy: input.requestedBy,
        clientRequestId: input.clientRequestId,
        state: 'pending',
        message: null,
        attempts: 0,
        leaseToken: null,
        leaseExpiresAt: null,
        // Same reasoning as the by-request retry: the administrator responding now
        // is the one authorising this attempt.
        ...(input.authorizedBy
          ? { authorizedBy: input.authorizedBy, authorizedAt: new Date() }
          : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(publicationMergeOperations.id, coalesced.id),
          sql`${publicationMergeOperations.state} in ('failed', 'superseded', 'dequeued')`,
        ),
      )
      .returning();
    if (retried) return retried;
    // A concurrent retry or the worker claimed the row between our read and
    // update; keep the current operation rather than clobbering its lease.
    const [current] = await database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.id, coalesced.id))
      .limit(1);
    return current ?? coalesced;
  }
  return coalesced;
}

export interface RollbackMergeTarget {
  /** The rollback request being merged. */
  rollbackRequestId: string;
  prNumber: number;
  prId: number | null;
  /** The rollback PR's head as rendered to the member. */
  headSha: string;
  expectedRequestId: string;
}

/**
 * Accepts a member-confirmed merge of a rollback PR.
 *
 * It is the stage-4 path with two changes: the operation is bound to the
 * rollback request (so only that PR can be merged) and the required CI, SHA
 * binding, approvals, rules and robot squash merge are exactly the same code, so
 * a rollback PR can never take a softer path than a task PR. Only the worker's
 * real merge marks the original PR 「已回滚」.
 */
/**
 * Records a rollback merge request.
 *
 * Members may initiate a rollback, follow it and read its diff, but they may not
 * merge it. The reverse application's effect on behaviour cannot be proven by line
 * counting (two orderings of the same assignment both look "reverted"), so a human
 * administrator decides: an administrator whose session is unlocked with the
 * administrator passkey reviews the exact head and authorises the merge. The
 * automated completeness result is input to that review, never a substitute for it.
 */
export async function requestRollbackMerge(
  dependencies: MergeServiceDependencies,
  auth: AuthContext,
  organizationId: string,
  publicationId: string,
  rollbackId: string,
  input: MergeRequestInput,
): Promise<MergeOperationData> {
  const { database } = dependencies;
  await requireOrganizationMember(database, organizationId, auth.owner.id);
  // A member must not be able to merge a rollback by calling the API directly.
  // The button reflects the same rule, so UI, API and worker agree.
  requireAdminUnlocked(auth);
  const [publication] = await database
    .select()
    .from(organizationPublications)
    .where(
      and(
        eq(organizationPublications.id, publicationId),
        eq(organizationPublications.organizationId, organizationId),
      ),
    )
    .limit(1);
  if (!publication) throw ApiProblem.notFound('Team activity row not found');
  const [rollback] = await database
    .select()
    .from(rollbackRequests)
    .where(
      and(
        eq(rollbackRequests.id, rollbackId),
        eq(rollbackRequests.publicationId, publicationId),
        eq(rollbackRequests.organizationId, organizationId),
      ),
    )
    .limit(1);
  if (!rollback) throw ApiProblem.notFound('Rollback request not found');
  if (rollback.prNumber === null || rollback.prUrl === null) {
    throw ApiProblem.conflict('回滚 PR 还没有创建完成，不能合并；请等待回滚分支就绪。');
  }
  if (rollback.state === 'closed' || rollback.state === 'failed') {
    throw ApiProblem.conflict(
      rollback.state === 'closed'
        ? '回滚 PR 已关闭且未合入；请重新发起回滚。'
        : '回滚创建失败；请重新发起回滚。',
    );
  }
  if (rollback.state === 'merged') {
    throw ApiProblem.conflict('该回滚 PR 已经合入。');
  }
  const [repository] = await database
    .select()
    .from(repositories)
    .where(eq(repositories.id, publication.repositoryId))
    .limit(1);
  if (!repository || repository.organizationId !== organizationId) {
    throw ApiProblem.conflict('共享仓库已移除或未绑定到该组织，合并保持关闭');
  }
  if (repository.deletionState !== 'none') {
    throw ApiProblem.conflict('共享仓库正在移除或已移除，不能合并');
  }
  const mergePublisher = asMergePublisher(dependencies.publisher);
  if (!mergePublisher) {
    throw ApiProblem.conflict('GitHub App 机器人安装身份尚未配置；无法读取检查、审批和执行合并');
  }

  const facts = await readMergeFacts(mergePublisher, repository, rollback.prNumber, input.headSha);
  if (facts.pull.headSha !== input.headSha) {
    throw ApiProblem.conflict('回滚 PR 已更新，请查看新版后重新发起合并');
  }
  const assessed = assessMergeEligibility({
    pull: facts.pull,
    protection: facts.protection,
    checks: facts.checks,
    reviews: facts.reviews,
    branchRulesError: facts.branchRulesError,
    checksError: facts.checksError,
    reviewsError: facts.reviewsError,
    queue: facts.queue,
    queueError: facts.queueError,
    expectedHeadSha: input.headSha,
  });
  if (!assessed.eligibility.eligible) {
    const detail = assessed.eligibility.reasons.map((item) => item.message).join('；');
    throw ApiProblem.conflict(`当前回滚版本不能合并：${detail}`);
  }
  // The administrator's request cannot outlive the state it was made against, so the
  // same precondition the worker applies is checked here too.
  const precondition = await rollbackMergePrecondition(
    dependencies.publisher,
    repository,
    rollback,
    facts.pull.headSha,
  );
  if (!precondition.ok) {
    throw ApiProblem.conflict(precondition.message);
  }

  const operation = await insertOrReuseOperation(database, {
    publication,
    repository,
    requestedBy: auth.owner.id,
    clientRequestId: input.clientRequestId,
    headSha: input.headSha,
    rollbackRequestId: rollback.id,
    prNumber: rollback.prNumber,
    prId: rollback.prId,
    authorizedBy: auth.owner.id,
  });
  const requester = await ownerAccount(database, operation.requestedBy);
  const source = await ownerAccount(database, operation.sourceOwnerId);
  return { operation: operationToContract(operation, requester, source) };
}

/**
 * Accepts a member-confirmed merge. The live head, required checks, approvals
 * and mergeability are re-read before the operation is recorded; an ineligible
 * version is rejected here, so calling the API directly cannot bypass the
 * disabled button. The operation itself is executed by the background worker,
 * which repeats the same gate immediately before calling GitHub.
 */
export async function requestPublicationMerge(
  dependencies: MergeServiceDependencies,
  auth: AuthContext,
  organizationId: string,
  activityId: string,
  input: MergeRequestInput,
): Promise<MergeOperationData> {
  const { database } = dependencies;
  await requireOrganizationMember(database, organizationId, auth.owner.id);
  const [publication] = await database
    .select()
    .from(organizationPublications)
    .where(
      and(
        eq(organizationPublications.id, activityId),
        eq(organizationPublications.organizationId, organizationId),
      ),
    )
    .limit(1);
  if (!publication) {
    throw ApiProblem.notFound('Team activity row not found');
  }
  if (publication.prNumber === null || publication.prUrl === null) {
    throw ApiProblem.conflict('该 Issue 还没有关联的 PR，不能合并');
  }
  const [repository] = await database
    .select()
    .from(repositories)
    .where(eq(repositories.id, publication.repositoryId))
    .limit(1);
  if (!repository || repository.organizationId !== organizationId) {
    throw ApiProblem.conflict('共享仓库已移除或未绑定到该组织，合并保持关闭');
  }
  if (repository.deletionState !== 'none') {
    throw ApiProblem.conflict('共享仓库正在移除或已移除，不能合并');
  }
  const mergePublisher = asMergePublisher(dependencies.publisher);
  if (!mergePublisher) {
    throw ApiProblem.conflict('GitHub App 机器人安装身份尚未配置；无法读取检查、审批和执行合并');
  }

  const facts = await readMergeFacts(
    mergePublisher,
    repository,
    publication.prNumber,
    input.headSha,
  );
  if (facts.pull.headSha !== input.headSha) {
    throw ApiProblem.conflict('PR 已更新，请查看新版后重新发起合并');
  }
  const assessed = assessMergeEligibility({
    pull: facts.pull,
    protection: facts.protection,
    checks: facts.checks,
    reviews: facts.reviews,
    branchRulesError: facts.branchRulesError,
    checksError: facts.checksError,
    reviewsError: facts.reviewsError,
    queue: facts.queue,
    queueError: facts.queueError,
    expectedHeadSha: input.headSha,
  });
  if (!assessed.eligibility.eligible) {
    const detail = assessed.eligibility.reasons.map((item) => item.message).join('；');
    throw ApiProblem.conflict(`当前版本不能合并：${detail}`);
  }

  const operation = await insertOrReuseOperation(database, {
    publication,
    repository,
    requestedBy: auth.owner.id,
    clientRequestId: input.clientRequestId,
    headSha: input.headSha,
  });
  // The collapsed row shows the first valid requester immediately, not only
  // after the worker's next projection refresh.
  await database
    .update(organizationPublications)
    .set({ requestedMergeBy: operation.requestedBy, updatedAt: new Date() })
    .where(eq(organizationPublications.id, publication.id));
  const requester = await ownerAccount(database, operation.requestedBy);
  const source = await ownerAccount(database, operation.sourceOwnerId);
  return { operation: operationToContract(operation, requester, source) };
}

interface ProcessContext {
  operation: PublicationMergeOperation;
  publication: OrganizationPublication;
  repository: Repository;
  /** Token written by the claim; every later write must present it. */
  leaseToken: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
}

async function markOperation(
  database: Database,
  operationId: string,
  leaseToken: string,
  values: Partial<{
    state: PublicationMergeOperation['state'];
    executionLogin: string | null;
    executionId: number | null;
    mergedSha: string | null;
    mergedAt: Date | null;
    enqueuedAt: Date | null;
    message: string | null;
    response: unknown;
    lastCheckedAt: Date | null;
    leaseToken: string | null;
    leaseExpiresAt: Date | null;
    updatedAt: Date;
  }>,
): Promise<boolean> {
  const [updated] = await database
    .update(publicationMergeOperations)
    .set({ updatedAt: new Date(), ...values })
    .where(
      and(
        eq(publicationMergeOperations.id, operationId),
        eq(publicationMergeOperations.leaseToken, leaseToken),
        sql`${publicationMergeOperations.state} not in ('merged', 'failed', 'superseded', 'dequeued')`,
      ),
    )
    .returning({ id: publicationMergeOperations.id });
  return Boolean(updated);
}

/** Records a merge that happened outside this member request (different head). */
/**
 * Refuses a rollback merge that cannot produce the restore target's Git tree.
 *
 * GitHub squash-merges onto the *current* target branch, so two facts must hold
 * right before any remote request: the rollback head still carries the restore
 * target's tree, and the target branch tip is still the baseline the rollback was
 * cut from. An unknown baseline, an unreadable tip or a moved tip all mean the
 * merged tree is not guaranteed, so the merge is refused instead of attempted.
 *
 * The same check guards the administrator's request and the worker's execution: a
 * branch can advance in between, and only the worker can prevent the squash.
 */
async function rollbackMergePrecondition(
  publisher: GitHubPublisher,
  repository: Repository,
  rollback: {
    baseParentSha: string | null;
    baseCommit: string | null;
    sourceBaseBranch: string;
  },
  headSha: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const treeReader = asRollbackPublisher(publisher);
  if (!treeReader?.getCommit || !treeReader.getBranchTip) {
    return { ok: false, message: '无法读取回滚提交的 Git tree；合并保持关闭。' };
  }
  if (!rollback.baseParentSha || !rollback.baseCommit) {
    return {
      ok: false,
      message: '回滚缺少恢复目标或创建基线；合并无法保证得到指定 tree，请重新发起回滚。',
    };
  }
  let headCommit;
  let targetCommit;
  let tip;
  try {
    [headCommit, targetCommit, tip] = await Promise.all([
      treeReader.getCommit(repository.fullName, headSha),
      treeReader.getCommit(repository.fullName, rollback.baseParentSha),
      treeReader.getBranchTip(repository.fullName, rollback.sourceBaseBranch),
    ]);
  } catch {
    return { ok: false, message: '无法读取目标分支或回滚提交；合并保持关闭，请稍后重试。' };
  }
  if (headCommit.treeSha !== targetCommit.treeSha) {
    return {
      ok: false,
      message: '回滚 head 的 Git tree 不是恢复目标；请关闭这个回滚 PR 后重新发起。',
    };
  }
  if (!tip) {
    return { ok: false, message: '无法读取目标分支 tip；合并保持关闭，请稍后重试。' };
  }
  if (tip.sha !== rollback.baseCommit) {
    return {
      ok: false,
      message:
        '目标分支在回滚 PR 创建后又有新提交；合并可能得不到恢复目标的 tree，请重新发起回滚。',
    };
  }
  return { ok: true };
}

async function recordExternalMerge(
  database: Database,
  publication: OrganizationPublication,
  pull: GitHubPullRequestDetail,
  operation?: PublicationMergeOperation,
  context?: {
    publisher: GitHubPublisher | null;
    repository: Repository;
    /** The worker's claim, so a late external merge cannot overwrite it. */
    leaseToken?: string;
  },
): Promise<void> {
  if (operation && isRollbackOperation(operation)) {
    await recordExternalRollbackMerge(
      database,
      operation,
      pull,
      context?.publisher ?? null,
      context?.repository ?? null,
      context?.leaseToken,
    );
    return;
  }
  await database
    .update(organizationPublications)
    .set({
      prState: 'merged',
      prHeadSha: pull.headSha,
      prId: pull.id,
      prUrl: pull.url,
      prBaseBranch: pull.baseBranch || publication.prBaseBranch,
      prMergeable: pull.mergeable,
      prMergeStateStatus: pull.mergeStateStatus,
      prAuthorLogin: pull.authorLogin,
      prAuthorId: pull.authorId,
      mergedSha: pull.mergeCommitSha,
      mergedAt: pull.mergedAt ? new Date(pull.mergedAt) : new Date(),
      updatedAt: new Date(),
    })
    .where(eq(organizationPublications.id, publication.id));
}

async function markMerged(
  database: Database,
  context: ProcessContext,
  pull: GitHubPullRequestDetail,
  fallbackSha: string | null,
  publisher: GitHubMergePublisher,
  options: { fallbackIdentity?: boolean } = {},
): Promise<boolean> {
  const publisherLabel: string | null = publisher.label;
  if (pull.headSha !== context.operation.expectedHeadSha) {
    // The member approved A, but B is what actually merged. Keep B's fact on
    // the publication and never turn A's request into a merged audit row with
    // B's squash SHA.
    if (pull.state === 'merged') {
      // Pass the operation: a rollback must update its own record, never overwrite
      // the original PR's merge columns with the rollback PR's facts.
      await recordExternalMerge(database, context.publication, pull, context.operation, {
        publisher,
        leaseToken: context.leaseToken,
        repository: context.repository,
      });
    }
    await failOperation(
      database,
      context,
      `PR 已更新并合入了另一版本（${pull.headSha.slice(0, 7)}）；成员批准的 head ${context.operation.expectedHeadSha.slice(0, 7)} 未被合并。`,
      'superseded',
    );
    return false;
  }
  const mergedSha = pull.mergeCommitSha ?? fallbackSha;
  const mergedAt = pull.mergedAt ? new Date(pull.mergedAt) : new Date();
  // A rollback merge only counts when the merged commit really has the restore
  // target's tree. Squashing onto a base that moved can keep newer commits, and a
  // rewritten head is not the restore target either; both must be reported as a
  // failed rollback instead of 「已回滚」.
  if (isRollbackOperation(context.operation)) {
    const [rollbackRow] = await database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, context.operation.rollbackRequestId!))
      .limit(1);
    // A rollback already confirmed for this exact merge must not be re-judged:
    // the audit pass only fills in the actor, and a transient read error here
    // would otherwise walk a merged rollback back to pending while the team feed
    // still says it was restored.
    const alreadyConfirmed =
      rollbackRow?.state === 'merged' && mergedSha !== null && rollbackRow.mergedSha === mergedSha;
    const verdict = alreadyConfirmed
      ? 'match'
      : rollbackRow
        ? await rollbackTreeVerdict(publisher, context.repository, rollbackRow, mergedSha)
        : 'unknown';
    if (verdict === 'mismatch' || verdict === 'unknown') {
      // Both non-success outcomes go through the locked writer for the same reason
      // as the queue paths: a waiting update could otherwise write with a snapshot
      // taken before another worker took the claim.
      const { lost } = await writeRollbackVerdict(
        database,
        { operation: context.operation, leaseToken: context.leaseToken },
        {
          headSha: pull.headSha,
          mergeCommitSha: mergedSha,
          mergedAt: pull.mergedAt ? new Date(pull.mergedAt) : new Date(),
        },
        verdict,
      );
      // The claim was lost: the newer worker owns the outcome, so this round must
      // not also write the authorisation state below.
      if (lost) return false;
      if (verdict === 'mismatch') {
        await failOperation(
          database,
          context,
          '回滚 PR 已合入，但合入提交的 Git tree 不是恢复目标；未标记已回滚。',
        );
        return false;
      }
      // A read failure is not an outcome. Keep the operation in its retryable audit
      // state, which only re-reads remote facts and never calls the merge API again.
      await markOperation(database, context.operation.id, context.leaseToken, {
        state: 'enqueued',
        message: '回滚 PR 已合入；暂时无法核对合入提交的 Git tree，稍后重试。',
        response: {
          remoteMerged: true,
          headSha: pull.headSha,
          mergeCommitSha: mergedSha,
          mergedAt: pull.mergedAt,
        },
        lastCheckedAt: new Date(),
        leaseToken: null,
        leaseExpiresAt: null,
      });
      return false;
    }
  }
  const execution = {
    login:
      pull.mergedByLogin ??
      (options.fallbackIdentity === false
        ? null
        : (context.operation.executionLogin ?? publisherLabel)),
    id:
      pull.mergedById ??
      (options.fallbackIdentity === false ? null : context.operation.executionId),
  };
  if (context.operation.kind === 'rollback') {
    // The audit row, the rollback record and the team feed are one fact here: they
    // commit together under the claim. Writing the audit row first and the rollback
    // projection afterwards left a window where a losing worker could still change
    // the rollback record.
    return finalizeRollbackInTransaction(database, context, mergedSha, mergedAt, execution);
  }
  return database.transaction(async (transaction) => {
    const [updated] = await transaction
      .update(publicationMergeOperations)
      .set({
        state: 'merged',
        mergedSha,
        mergedAt,
        executionLogin: execution.login,
        executionId: execution.id,
        message: null,
        updatedAt: new Date(),
        lastCheckedAt: new Date(),
      })
      .where(
        and(
          eq(publicationMergeOperations.id, context.operation.id),
          eq(publicationMergeOperations.leaseToken, context.leaseToken),
          sql`${publicationMergeOperations.state} not in ('merged', 'failed', 'superseded', 'dequeued')`,
        ),
      )
      .returning({ id: publicationMergeOperations.id });
    if (!updated) {
      // A newer worker owns the operation (or it already reached a terminal
      // state); a late response must not overwrite that result.
      return false;
    }
    await transaction
      .update(organizationPublications)
      .set({
        prState: 'merged',
        prHeadSha: pull.headSha,
        prId: pull.id,
        prUrl: pull.url,
        prBaseBranch: pull.baseBranch || context.repository.defaultBranch,
        prMergeable: pull.mergeable,
        prMergeStateStatus: pull.mergeStateStatus,
        prAuthorLogin: pull.authorLogin,
        prAuthorId: pull.authorId,
        mergedSha,
        mergedAt,
        checksState: 'passed',
        checksCheckedAt: new Date(),
        requestedMergeBy: context.operation.requestedBy,
        updatedAt: new Date(),
      })
      .where(eq(organizationPublications.id, context.publication.id));
    return true;
  });
}

/** True when this operation merges a rollback PR rather than the task PR. */
export function isRollbackOperation(operation: PublicationMergeOperation): boolean {
  return operation.kind === 'rollback' && operation.rollbackRequestId !== null;
}

/**
 * Records a merge of the rollback PR that happened outside this member request
 * (a different head, or an external merge). The source publication's own PR
 * columns must never be overwritten with the rollback PR's facts.
 */
/**
 * Judges a real merge by its commit's Git tree: the one verdict every landing path
 * uses (squash, merge queue, external merge, independent rollback sync).
 *
 * `unknown` means the read itself failed, so nothing may be concluded and the
 * caller must keep the rollback pending and retry. Only a successful read that
 * differs from the restore target is a `mismatch` -- writing a terminal failure
 * from a transient 5xx would report a wrong outcome and skip the retry.
 */
async function rollbackTreeVerdict(
  publisher: GitHubPublisher | null,
  repository: Repository,
  rollback: { baseParentSha: string | null },
  mergedSha: string | null,
): Promise<'match' | 'mismatch' | 'unknown'> {
  const treeReader = publisher ? asRollbackPublisher(publisher) : null;
  if (!treeReader?.getCommit || !mergedSha || !rollback.baseParentSha) return 'unknown';
  try {
    const [merged, target] = await Promise.all([
      treeReader.getCommit(repository.fullName, mergedSha),
      treeReader.getCommit(repository.fullName, rollback.baseParentSha),
    ]);
    return merged.treeSha === target.treeSha ? 'match' : 'mismatch';
  } catch {
    return 'unknown';
  }
}

/**
 * The tree verdict a rollback row already proves for this merge SHA, if any.
 *
 * Only a recorded `merged` row carrying the same SHA proves the restore: every
 * path that sets it judged the real merge commit's tree first. A retry that only
 * has to finish the old authorisation's invalidation reuses that proof instead of
 * reading the same commit again, so a transient read cannot undo a confirmed
 * rollback while the team feed still says 「已回滚」.
 */
function recordedRollbackVerdict(
  row: { state: string; mergedSha: string | null } | undefined,
  mergedSha: string | null,
): 'match' | null {
  return row && mergedSha !== null && row.state === 'merged' && row.mergedSha === mergedSha
    ? 'match'
    : null;
}

/** Refuses to overwrite a rollback row already merged for this exact commit. */
function confirmedMergeGuard(mergedSha: string | null) {
  return sql`not (
    ${rollbackRequests.state} = 'merged'
    and ${rollbackRequests.mergedSha} is not distinct from ${mergedSha}
  )`;
}

/**
 * Records a merge of the rollback PR that happened outside this member request
 * (a different head, or an external merge). The source publication's own PR
 * columns must never be overwritten with the rollback PR's facts, and the result
 * is written under the worker's claim when one is supplied so a late worker cannot
 * undo a restore another worker confirmed.
 */
async function recordExternalRollbackMerge(
  database: Database,
  operation: PublicationMergeOperation,
  pull: GitHubPullRequestDetail,
  publisher: GitHubPublisher | null,
  repository: Repository | null,
  leaseToken?: string,
): Promise<void> {
  if (!operation.rollbackRequestId) return;
  const [existing] = await database
    .select()
    .from(rollbackRequests)
    .where(eq(rollbackRequests.id, operation.rollbackRequestId))
    .limit(1);
  if (!existing) return;
  // Only a merge whose commit really has the restore target's tree counts as
  // rolled back. A merge that landed another tree is reported as a failed rollback
  // with the actual SHA, so the team feed never claims a restore that did not happen.
  const verdict =
    publisher && repository
      ? await rollbackTreeVerdict(publisher, repository, existing, pull.mergeCommitSha)
      : 'unknown';
  const merged = {
    headSha: pull.headSha,
    mergeCommitSha: pull.mergeCommitSha,
    mergedAt: pull.mergedAt ? new Date(pull.mergedAt) : new Date(),
  };
  if (leaseToken) {
    // Same protected write the queue paths use: locking the operation row makes the
    // lease transfer and this result serial, and the rollback/feed change together.
    await writeRollbackVerdict(database, { operation, leaseToken }, merged, verdict);
    return;
  }
  const patch = rollbackVerdictPatch(verdict, merged);
  await database.transaction(async (transaction) => {
    const [updated] = await transaction
      .update(rollbackRequests)
      .set(patch)
      .where(
        and(
          eq(rollbackRequests.id, operation.rollbackRequestId!),
          confirmedMergeGuard(pull.mergeCommitSha),
        ),
      )
      .returning();
    if (!updated || patch.state !== 'merged') return;
    await transaction
      .update(organizationPublications)
      .set({
        rollbackState: 'merged',
        rollbackPrNumber: updated.prNumber,
        rollbackPrUrl: updated.prUrl,
        rollbackRequestedBy: updated.requestedBy,
        rollbackCompleteness: null,
        rollbackMergedSha: updated.mergedSha,
        rollbackMergedAt: updated.mergedAt,
        updatedAt: new Date(),
      })
      .where(eq(organizationPublications.id, updated.publicationId));
  });
}

/**
 * Writes one rollback result under the worker's claim.
 *
 * The operation row is locked FOR UPDATE before the lease is checked, so a newer
 * worker cannot take the claim between the check and the write: SQL statement
 * snapshots would otherwise let the old worker wait on the rollback row and then
 * write with a stale snapshot. The rollback row and the team-feed projection are
 * committed in the same transaction, and a row already merged for the same commit
 * is never regressed.
 *
 * Returns whether this call wrote anything and whether the claim was lost.
 */
/**
 * Finalizes a confirmed rollback merge: the audit row and the rollback projection
 * commit together, and nothing is written when the worker no longer holds the claim.
 *
 * The operation row is locked first for the same reason as the verdict writer: the
 * lease transfer and this terminal write must be serial, never interleaved between
 * a read and an update.
 */
/**
 * The one lock order every rollback result write uses: the merge operation first,
 * then the rollback row.
 *
 * Both writers (the verdict writer and the audit finalisation) take these two rows,
 * so a late verdict from an expired worker and a current worker finishing the audit
 * must never take them in opposite orders -- that is a deadlock PostgreSQL can only
 * resolve by aborting one of them. The operation row is locked FOR UPDATE by id and
 * the claim is then checked on the values that locked read returned: under READ
 * COMMITTED that read re-evaluates after waiting, so it can never decide from a
 * snapshot taken before the lease moved.
 *
 * Returns null when the claim is no longer held or the operation is terminal.
 */
async function lockClaim(
  transaction: DatabaseTransaction,
  claim: { operation: PublicationMergeOperation; leaseToken: string },
): Promise<{ id: string } | null> {
  const [claimed] = await transaction
    .select({
      id: publicationMergeOperations.id,
      leaseToken: publicationMergeOperations.leaseToken,
      state: publicationMergeOperations.state,
    })
    .from(publicationMergeOperations)
    .where(eq(publicationMergeOperations.id, claim.operation.id))
    .for('update')
    .limit(1);
  if (
    !claimed ||
    claimed.leaseToken !== claim.leaseToken ||
    ['merged', 'failed', 'superseded', 'dequeued'].includes(claimed.state)
  ) {
    return null;
  }
  return { id: claimed.id };
}

/** Locks the rollback row this claim may write; always called after `lockClaim`. */
async function lockRollbackRow(
  transaction: DatabaseTransaction,
  claim: { operation: PublicationMergeOperation },
): Promise<RollbackRequest | undefined> {
  const [locked] = await transaction
    .select()
    .from(rollbackRequests)
    .where(eq(rollbackRequests.id, claim.operation.rollbackRequestId!))
    .for('update')
    .limit(1);
  return locked;
}

async function finalizeRollbackInTransaction(
  database: Database,
  context: ProcessContext,
  mergedSha: string | null,
  mergedAt: Date,
  execution: { login: string | null; id?: number | null },
): Promise<boolean> {
  const claim = { operation: context.operation, leaseToken: context.leaseToken };
  let finalized = false;
  await database.transaction(async (transaction) => {
    if (!(await lockClaim(transaction, claim))) return;
    const existing = await lockRollbackRow(transaction, claim);
    // A row that recorded another commit proves a different merge: never touch it.
    if (!existing) return;
    if (existing.state === 'merged' && existing.mergedSha !== mergedSha) return;
    // The verdict pass may already have recorded this exact restore with its
    // projection; only the audit row is still missing then. Never rewrite a row
    // that another worker confirmed for a different commit.
    if (existing.state !== 'merged') {
      const [updated] = await transaction
        .update(rollbackRequests)
        .set({
          state: 'merged',
          mergedSha,
          mergedAt,
          message: null,
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(rollbackRequests.id, context.operation.rollbackRequestId!),
            confirmedMergeGuard(mergedSha),
          ),
        )
        .returning();
      if (!updated) return;
      await transaction
        .update(organizationPublications)
        .set({
          rollbackState: 'merged',
          rollbackPrNumber: updated.prNumber,
          rollbackPrUrl: updated.prUrl,
          rollbackRequestedBy: updated.requestedBy,
          rollbackCompleteness: null,
          rollbackMergedSha: mergedSha,
          rollbackMergedAt: mergedAt,
          updatedAt: new Date(),
        })
        .where(eq(organizationPublications.id, updated.publicationId));
    }
    const [audit] = await transaction
      .update(publicationMergeOperations)
      .set({
        state: 'merged',
        mergedSha,
        mergedAt,
        executionLogin: execution.login,
        executionId: execution.id ?? null,
        message: null,
        updatedAt: new Date(),
        lastCheckedAt: new Date(),
      })
      .where(
        and(
          eq(publicationMergeOperations.id, claim.operation.id),
          eq(publicationMergeOperations.leaseToken, claim.leaseToken),
          sql`${publicationMergeOperations.state} not in ('merged', 'failed', 'superseded', 'dequeued')`,
        ),
      )
      .returning({ id: publicationMergeOperations.id });
    finalized = Boolean(audit);
  });
  return finalized;
}

async function writeRollbackVerdict(
  database: Database,
  claim: { operation: PublicationMergeOperation; leaseToken: string },
  merged: { headSha: string; mergeCommitSha: string | null; mergedAt: Date },
  verdict: 'match' | 'mismatch' | 'unknown',
): Promise<{ written: boolean; lost: boolean }> {
  const patch = rollbackVerdictPatch(verdict, merged);
  let written = false;
  let lost = false;
  await database.transaction(async (transaction) => {
    // Same lock order as every other rollback result write: operation, then the
    // rollback row. Taking them in the opposite order here deadlocked against the
    // audit finalisation whenever a late verdict met a current worker finishing.
    if (!(await lockClaim(transaction, claim))) {
      lost = true;
      return;
    }
    // Only now touch the rollback row, still under both locks.
    if (!(await lockRollbackRow(transaction, claim))) return;
    const [updated] = await transaction
      .update(rollbackRequests)
      .set(patch)
      .where(
        and(
          eq(rollbackRequests.id, claim.operation.rollbackRequestId!),
          confirmedMergeGuard(merged.mergeCommitSha),
        ),
      )
      .returning();
    if (!updated) return;
    written = true;
    if (patch.state !== 'merged') return;
    await transaction
      .update(organizationPublications)
      .set({
        rollbackState: 'merged',
        rollbackPrNumber: updated.prNumber,
        rollbackPrUrl: updated.prUrl,
        rollbackRequestedBy: updated.requestedBy,
        rollbackCompleteness: null,
        rollbackMergedSha: updated.mergedSha,
        rollbackMergedAt: updated.mergedAt,
        updatedAt: new Date(),
      })
      .where(eq(organizationPublications.id, updated.publicationId));
  });
  return { written, lost };
}

/** The final remote facts required before a merge can become the audit base. */
function completeMergedDetail(
  detail: GitHubPullRequestDetail | null,
  expectedHead: string,
): boolean {
  return (
    detail !== null &&
    detail.headSha === expectedHead &&
    detail.state === 'merged' &&
    detail.mergeCommitSha !== null &&
    detail.mergedAt !== null &&
    detail.mergedByLogin !== null &&
    detail.mergedById !== null
  );
}

/** True when a prior attempt already persisted an authoritative remote merge. */
function hasConfirmedRemoteMerge(operation: PublicationMergeOperation): boolean {
  const response = operation.response;
  if (typeof response !== 'object' || response === null) return false;
  return (response as { remoteMerged?: unknown }).remoteMerged === true;
}

/** Backfills the audit only; it never re-reads or re-issues the merge. */
/** Whether the snapshot carries who merged it and when. */
function containsAuditIdentity(detail: GitHubPullRequestDetail): boolean {
  return detail.mergedAt !== null && detail.mergedByLogin !== null && detail.mergedById !== null;
}

/** Whether the snapshot carries the audit fields a finished merge needs. */
function auditFieldsPresent(detail: GitHubPullRequestDetail): boolean {
  return detail.mergedAt !== null && detail.mergedByLogin !== null && detail.mergedById !== null;
}

/** The queue-confirmed merge recorded on the operation, if any. */
function confirmedMergeFacts(operation: PublicationMergeOperation): {
  headSha: string;
  mergeCommitSha: string | null;
  mergedAt: string | null;
} | null {
  const response = operation.response;
  if (typeof response !== 'object' || response === null) return null;
  const record = response as {
    remoteMerged?: unknown;
    headSha?: unknown;
    mergeCommitSha?: unknown;
    mergedAt?: unknown;
  };
  if (record.remoteMerged !== true || typeof record.headSha !== 'string') return null;
  return {
    headSha: record.headSha,
    mergeCommitSha: typeof record.mergeCommitSha === 'string' ? record.mergeCommitSha : null,
    mergedAt: typeof record.mergedAt === 'string' ? record.mergedAt : null,
  };
}

async function backfillMergedAudit(
  database: Database,
  publisher: GitHubMergePublisher,
  context: ProcessContext,
): Promise<void> {
  const { operation, repository } = context;
  const target = await operationTarget(database, operation);
  if (!target) {
    await failOperation(database, context, '回滚 PR 尚未创建完成；稍后核对。');
    return;
  }
  let detail: GitHubPullRequestDetail | null = null;
  try {
    detail = await publisher.getPullRequestDetail(repository.fullName, target.pullNumber);
  } catch {
    detail = null;
  }
  // The queue already confirmed which head and commit merged; that decision is
  // persisted on the operation. REST is only trusted to *enrich* the audit when it
  // reports the same merged head and the same commit. A different head or SHA is a
  // lagging snapshot, not a supersession, and must never replace the confirmed SHA.
  const confirmed = confirmedMergeFacts(operation);
  if (
    confirmed &&
    isRollbackOperation(operation) &&
    confirmed.headSha !== operation.expectedHeadSha
  ) {
    // The queue already confirmed that another head merged, and that fact lives on
    // the operation. The same rule as the first poll decides the restore from the
    // recorded SHA, so a permanently unreadable REST PR detail cannot block it.
    // A queue payload without a merge SHA may only be completed from a REST detail
    // that confirms the same merged head; a different head is never adopted.
    const filledSha = consistentMergedSha(confirmed, detail);
    const mergedSha = confirmed.mergeCommitSha ?? filledSha;
    if (filledSha !== null) {
      const filled = await persistFilledMergeSha(
        database,
        operation,
        context.leaseToken,
        confirmed.headSha,
        filledSha,
      );
      // The claim was lost or the stored row moved on: this round must not write
      // any rollback, projection or authorisation state under the stale lease.
      if (!filled) return;
    }
    await settleQueuedOtherHead(database, context, publisher, {
      headSha: confirmed.headSha,
      mergeCommitSha: mergedSha,
      mergedAt: confirmed.mergedAt ? new Date(confirmed.mergedAt) : new Date(),
    });
    return;
  }
  if (confirmed && detail) {
    const sameMerge =
      detail.state === 'merged' &&
      detail.headSha === confirmed.headSha &&
      (confirmed.mergeCommitSha === null || detail.mergeCommitSha === confirmed.mergeCommitSha);
    const superseded =
      detail.state === 'merged' &&
      detail.headSha !== confirmed.headSha &&
      detail.mergeCommitSha !== null &&
      // A rollback keeps the queue's confirmed facts: its verdict has to come from
      // that SHA, so a contradicting REST snapshot waits instead of ending it.
      !isRollbackOperation(operation);
    if (superseded) {
      // REST confirms that a *different* head really merged: the authorised one did
      // not, so the request is superseded rather than left waiting forever.
      await failOperation(
        database,
        context,
        `PR 已更新为 ${detail.headSha.slice(0, 7)}；成员批准的 head ${operation.expectedHeadSha.slice(0, 7)} 未被合并。`,
        'superseded',
      );
      return;
    }
    if (sameMerge && auditFieldsPresent(detail)) {
      await markMerged(
        database,
        context,
        { ...detail, mergedAt: confirmed.mergedAt ?? detail.mergedAt },
        confirmed.mergeCommitSha,
        publisher,
        { fallbackIdentity: false },
      );
      return;
    }
    // A stale or incomplete snapshot never replaces the confirmed SHA; wait for a
    // consistent detail instead of ending the audit from it.
    await markOperation(database, operation.id, context.leaseToken, {
      state: 'enqueued',
      message: 'GitHub 已确认该 PR 合入；正在重试读取实际提交、合入时间与执行者，之后会完成审计。',
      response: operation.response,
      lastCheckedAt: new Date(),
      leaseToken: null,
      leaseExpiresAt: null,
    });
    return;
  }
  if (detail && completeMergedDetail(detail, operation.expectedHeadSha)) {
    await markMerged(database, context, detail, operation.mergedSha, publisher, {
      fallbackIdentity: false,
    });
    return;
  }
  await markOperation(database, operation.id, context.leaseToken, {
    state: 'enqueued',
    message: 'GitHub 已确认该 PR 合入；正在重试读取实际提交、合入时间与执行者，之后会完成审计。',
    response: operation.response,
    lastCheckedAt: new Date(),
    leaseToken: null,
    leaseExpiresAt: null,
  });
}

/**
 * GitHub has confirmed the merge, but the final PR facts are incomplete.
 * Persist the confirmed fact in a retryable state. `pollEnqueued` only reads
 * remote state; it never calls the merge API, so this cannot merge twice.
 */
/**
 * Records a merge the queue reported, without a readable PR detail.
 *
 * The queue's merge SHA is a real GitHub fact, so the tree judgement can still be
 * made from it. `unknown` keeps the rollback pending instead of claiming either
 * outcome, so a later reconcile can finish the check.
 */
/** The rollback row an operation belongs to, or a null-shaped placeholder. */
async function rollbackForOperation(
  database: Database,
  operation: PublicationMergeOperation,
): Promise<{ baseParentSha: string | null }> {
  const [row] = await database
    .select()
    .from(rollbackRequests)
    .where(eq(rollbackRequests.id, operation.rollbackRequestId!))
    .limit(1);
  return { baseParentSha: row?.baseParentSha ?? null };
}

/**
 * Stores the merge a queue snapshot confirmed, without touching the operation's
 * state or lease.
 *
 * Once GitHub says a merge happened, that fact must survive a failed projection
 * write: otherwise the next tick could read a lagging `open` snapshot, find no queue
 * entry, and wrongly mark the operation `dequeued`.
 */
async function persistConfirmedMerge(
  database: Database,
  operation: PublicationMergeOperation,
  leaseToken: string,
  queue: GitHubPullRequestQueueState,
): Promise<boolean> {
  const response = {
    ...(typeof operation.response === 'object' && operation.response !== null
      ? operation.response
      : {}),
    remoteMerged: true,
    headSha: queue.headSha,
    mergeCommitSha: queue.mergeCommitSha,
    mergedAt: queue.mergedAt,
  };
  // Only the worker that holds this claim may record the fact: a late response
  // from an expired lease must never overwrite newer evidence, and a terminal
  // operation must never be reopened into the audit path.
  const [updated] = await database
    .update(publicationMergeOperations)
    .set({ response, state: 'enqueued', updatedAt: new Date() })
    .where(
      and(
        eq(publicationMergeOperations.id, operation.id),
        eq(publicationMergeOperations.leaseToken, leaseToken),
        sql`${publicationMergeOperations.state} not in ('merged', 'failed', 'superseded', 'dequeued')`,
      ),
    )
    .returning({ id: publicationMergeOperations.id });
  return Boolean(updated);
}

/** The REST merge SHA only when the queue omitted it and the same head merged. */
function consistentMergedSha(
  confirmed: { headSha: string; mergeCommitSha: string | null },
  detail: GitHubPullRequestDetail | null,
): string | null {
  if (confirmed.mergeCommitSha !== null) return null;
  if (!detail || detail.state !== 'merged' || detail.headSha !== confirmed.headSha) return null;
  return detail.mergeCommitSha;
}

/**
 * Persists a missing queue SHA completed from a consistent REST merge detail.
 *
 * Guarded like the confirmed-fact write, and additionally re-checked against the
 * stored row: it only fills the SHA while that row still records the same head and
 * still has no SHA, so it can never replace a known merge commit.
 */
async function persistFilledMergeSha(
  database: Database,
  operation: PublicationMergeOperation,
  leaseToken: string,
  headSha: string,
  mergedSha: string,
): Promise<boolean> {
  const [current] = await database
    .select({ response: publicationMergeOperations.response })
    .from(publicationMergeOperations)
    .where(
      and(
        eq(publicationMergeOperations.id, operation.id),
        eq(publicationMergeOperations.leaseToken, leaseToken),
      ),
    )
    .limit(1);
  const stored = current?.response as { headSha?: unknown; mergeCommitSha?: unknown } | undefined;
  if (!stored || stored.headSha !== headSha) return false;
  if (typeof stored.mergeCommitSha === 'string') return false;
  const response = {
    ...(typeof current?.response === 'object' && current?.response !== null ? stored : {}),
    remoteMerged: true,
    headSha,
    mergeCommitSha: mergedSha,
  };
  const [updated] = await database
    .update(publicationMergeOperations)
    .set({ response, state: 'enqueued', updatedAt: new Date() })
    .where(
      and(
        eq(publicationMergeOperations.id, operation.id),
        eq(publicationMergeOperations.leaseToken, leaseToken),
        sql`${publicationMergeOperations.state} not in ('merged', 'failed', 'superseded', 'dequeued')`,
      ),
    )
    .returning({ id: publicationMergeOperations.id });
  return Boolean(updated);
}
/** The rollback patch for one tree verdict, so every writer builds it identically. */
function rollbackVerdictPatch(
  verdict: 'match' | 'mismatch' | 'unknown',
  merged: { headSha: string; mergeCommitSha: string | null; mergedAt: Date },
): {
  state: 'merged' | 'failed' | 'open';
  message: string;
  prState: 'merged';
  prHeadSha: string;
  mergedSha: string | null;
  mergedAt: Date;
  leaseToken: null;
  leaseExpiresAt: null;
  updatedAt: Date;
} {
  const base = {
    prState: 'merged' as const,
    prHeadSha: merged.headSha,
    mergedSha: merged.mergeCommitSha,
    mergedAt: merged.mergedAt,
    leaseToken: null,
    leaseExpiresAt: null,
    updatedAt: new Date(),
  };
  if (verdict === 'match') {
    return {
      ...base,
      state: 'merged',
      message: '回滚 PR 已由其他操作合入；已按 GitHub 事实更新记录。',
    };
  }
  if (verdict === 'mismatch') {
    return {
      ...base,
      state: 'failed',
      message: `回滚 PR 已合入（${(merged.mergeCommitSha ?? '').slice(0, 7)}），但合入提交的 Git tree 不是恢复目标；未标记已回滚，请核对后重新发起。`,
    };
  }
  return {
    ...base,
    state: 'open',
    message: `回滚 PR 已合入（${(merged.mergeCommitSha ?? '').slice(0, 7)}），但暂时无法核对合入提交的 Git tree；稍后重试。`,
  };
}

/** What the rollback row proves for this merge after the guarded write. */
async function storedVerdictAfterWrite(
  database: Database,
  context: ProcessContext,
  merged: { mergeCommitSha: string | null },
): Promise<'match' | 'mismatch' | 'unknown'> {
  const [row] = await database
    .select()
    .from(rollbackRequests)
    .where(eq(rollbackRequests.id, context.operation.rollbackRequestId!))
    .limit(1);
  if (!row) return 'unknown';
  if (recordedRollbackVerdict(row, merged.mergeCommitSha) === 'match') return 'match';
  return row.state === 'failed' ? 'mismatch' : 'unknown';
}

async function recordQueueMergedRollback(
  database: Database,
  context: ProcessContext,
  publisher: GitHubMergePublisher,
  merged: { headSha: string; mergeCommitSha: string | null; mergedAt: Date },
  /** A verdict already computed for this exact merge, so it is not read twice. */
  knownVerdict?: 'match' | 'mismatch' | 'unknown',
): Promise<{ verdict: 'match' | 'mismatch' | 'unknown'; written: boolean; lost: boolean }> {
  const [rollback] = await database
    .select()
    .from(rollbackRequests)
    .where(eq(rollbackRequests.id, context.operation.rollbackRequestId!))
    .limit(1);
  if (!rollback) return { verdict: 'unknown', written: false, lost: false };
  const verdict =
    knownVerdict ??
    recordedRollbackVerdict(rollback, merged.mergeCommitSha) ??
    (await rollbackTreeVerdict(publisher, context.repository, rollback, merged.mergeCommitSha));
  const { written, lost } = await writeRollbackVerdict(
    database,
    { operation: context.operation, leaseToken: context.leaseToken },
    merged,
    verdict,
  );
  // Report what the row now proves, so a caller holding a stale negative verdict
  // does not act on it after another worker confirmed the same merge. `written` is
  // false when the lease was lost (or the row was already confirmed elsewhere), and
  // every caller must stop before touching any other state.
  const effective =
    verdict === 'match' ? 'match' : await storedVerdictAfterWrite(database, context, merged);
  return { verdict: effective, written, lost };
}

/**
 * Settles the request when the queue confirmed that a different head merged.
 *
 * The restore is judged from the queue's real merge SHA, and both the first poll
 * and every later audit backfill go through this one rule. A tree read failure is
 * not an outcome: the operation stays on the audit path retrying the same
 * persisted SHA, because ending it here would leave only the REST-dependent sync,
 * which cannot verify the saved merge commit. A definitive verdict invalidates the
 * old authorisation as superseded; the source publication is never written with
 * the rollback PR's facts.
 */
async function settleQueuedOtherHead(
  database: Database,
  context: ProcessContext,
  publisher: GitHubMergePublisher,
  merged: { headSha: string; mergeCommitSha: string | null; mergedAt: Date },
): Promise<void> {
  const { verdict, lost } = await recordQueueMergedRollback(database, context, publisher, merged);
  // The claim was lost while the tree was read: a newer worker owns the operation,
  // so this round must not write the authorisation outcome.
  if (lost) return;
  if (verdict === 'unknown') {
    await markOperation(database, context.operation.id, context.leaseToken, {
      state: 'enqueued',
      message: `PR 已更新并合入另一版本（${merged.headSha.slice(0, 7)}）；暂时无法核对合入提交的 Git tree，稍后按同一 SHA 重试。`,
      lastCheckedAt: new Date(),
      leaseToken: null,
      leaseExpiresAt: null,
    });
    return;
  }
  await failOperation(
    database,
    context,
    `PR 已更新为 ${merged.headSha.slice(0, 7)}；成员批准的 head ${context.operation.expectedHeadSha.slice(0, 7)} 未被合并。`,
    'superseded',
  );
}

/**
 * Handles a queue snapshot that already reports a merge, before any gate that could
 * refuse the request. Returns true when the snapshot was consumed.
 *
 * A rollback whose confirmation arrived for another head persists the queue facts
 * first, so a later failure still routes to the read-only audit, then settles through
 * the shared rule. A queue payload may omit the merge SHA: it is filled only from a
 * REST detail that confirms the same merged head, never from a different one.
 */
async function confirmQueueMergedFirst(
  database: Database,
  context: ProcessContext,
  publisher: GitHubMergePublisher,
  pull: GitHubPullRequestDetail,
  queue: GitHubPullRequestQueueState | null,
): Promise<boolean> {
  if (!queue || queue.state !== 'merged') return false;
  const operation = context.operation;
  if (!isRollbackOperation(operation)) return false;
  // A REST snapshot is only usable when it agrees with the queue about which head
  // merged and which commit it produced. A snapshot that claims another head, or
  // the same head with a different SHA, is a different merge and must be decided by
  // the queue fact, never by its own SHA.
  // When the queue confirmed a merge of a DIFFERENT head, that must always be
  // persisted and settled through the retryable rule below -- even if REST agrees
  // with the queue. Only an agreeing snapshot for the same (authorised) head may be
  // left to the ordinary success/audit path.
  if (
    queue.headSha === operation.expectedHeadSha &&
    pull.state === 'merged' &&
    pull.headSha === queue.headSha &&
    (queue.mergeCommitSha === null || pull.mergeCommitSha === queue.mergeCommitSha)
  ) {
    return false;
  }
  // First confirmation writes the queue head and any SHA taken from an agreeing
  // REST detail in ONE guarded write. The fill-only helper needs an empty queue SHA
  // already stored for this head, which does not exist yet on the first pass, so it
  // would reject and leave nothing persisted for the next round.
  const filledSha = consistentMergedSha(queue, pull);
  const mergedSha = queue.mergeCommitSha ?? filledSha;
  const persisted = await persistConfirmedMerge(database, operation, context.leaseToken, {
    ...queue,
    mergeCommitSha: mergedSha,
  });
  if (!persisted) return true;
  if (queue.headSha === operation.expectedHeadSha) {
    // The authorised head is what the queue merged: the restore still has to be
    // judged by that commit's tree, but nothing may be merged again. Enter the
    // read-only audit, which fills the actor and finishes from this saved SHA.
    await awaitMergedAudit(database, context, {
      ...queue,
      mergeCommitSha: mergedSha,
    });
    return true;
  }
  await settleQueuedOtherHead(database, context, publisher, {
    headSha: queue.headSha,
    mergeCommitSha: mergedSha,
    mergedAt: queue.mergedAt ? new Date(queue.mergedAt) : new Date(),
  });
  return true;
}

async function awaitMergedAudit(
  database: Database,
  context: ProcessContext,
  facts: GitHubPullRequestDetail | GitHubPullRequestQueueState,
): Promise<void> {
  await markOperation(database, context.operation.id, context.leaseToken, {
    // The audit-pending state is not a queue wait: never invent enqueue
    // evidence for a plain squash merge that GitHub never queued.
    state: 'enqueued',
    message: 'GitHub 已确认该 PR 合入；正在重试读取实际提交、合入时间与执行者，之后会完成审计。',
    response: {
      remoteMerged: true,
      headSha: facts.headSha,
      mergeCommitSha: facts.mergeCommitSha,
      mergedAt: facts.mergedAt,
    },
    lastCheckedAt: new Date(),
    leaseToken: null,
    leaseExpiresAt: null,
  });
}

async function failOperation(
  database: Database,
  context: ProcessContext,
  message: string,
  state: 'failed' | 'superseded' | 'dequeued' = 'failed',
): Promise<boolean> {
  return markOperation(database, context.operation.id, context.leaseToken, {
    state,
    message,
    lastCheckedAt: new Date(),
  });
}

async function verifyAndMerge(
  dependencies: MergeServiceDependencies,
  publisher: GitHubMergePublisher,
  context: ProcessContext,
  logger: FastifyBaseLogger,
): Promise<void> {
  const { database } = dependencies;
  const { operation, publication, repository } = context;

  const target = await operationTarget(database, operation);
  if (!target) {
    await failOperation(database, context, '回滚 PR 尚未创建完成，不能合并；请等待回滚分支就绪。');
    return;
  }
  const prNumber = target.pullNumber;

  if (!(await activeMergeMembership(database, publication.organizationId, operation.requestedBy))) {
    await failOperation(database, context, '请求合并的账号已停用或不再是组织成员；未执行合并。');
    return;
  }
  if (
    repository.organizationId !== publication.organizationId ||
    repository.deletionState !== 'none'
  ) {
    await failOperation(database, context, '共享仓库已移除或不再绑定到该组织；未执行合并。');
    return;
  }

  let facts: MergeFacts;
  try {
    facts = await readMergeFacts(publisher, repository, prNumber, operation.expectedHeadSha);
  } catch (error) {
    if (operation.attempts >= MERGE_MAX_ATTEMPTS) {
      await failOperation(
        database,
        context,
        `无法确认 PR 状态：${errorMessage(error)}；请刷新核对 GitHub。`,
      );
    } else {
      await markOperation(database, operation.id, context.leaseToken, {
        state: 'pending',
        message: `读取 PR 状态失败，稍后核对：${errorMessage(error)}`,
      });
    }
    return;
  }

  const pull = facts.pull;
  // The audit is bound to the member-approved head. Check the head before the
  // merged flag: a different head merged by someone else must invalidate A's
  // request and must never inherit B's squash SHA.
  // A rollback merge may only run when a passkey-unlocked administrator reviewed
  // this exact head and authorised it. The completeness measurement is advisory:
  // whether a resolution really undoes A's behaviour is a human judgement, so the
  // worker never substitutes a line count for the administrator's decision.
  if (isRollbackOperation(operation)) {
    if (!operation.authorizedBy) {
      await failOperation(
        database,
        context,
        '回滚合并需要管理员复核并授权；这次操作没有管理员授权记录，机器人拒绝执行。',
      );
      return;
    }
    // A historical conflict record is not a stop: GitHub's mergeability for this
    // exact head is the conflict gate, and it is re-read below like any other merge.
  }

  // A merge the queue already reported outranks a lagging REST snapshot: the queue
  // read the real merge and the target tip has usually advanced to it, so no REST
  // early exit and no pre-execution gate may mask it. Same head enters the read-only
  // audit; another head is judged by that real SHA and invalidates the authorisation.
  if (await confirmQueueMergedFirst(database, context, publisher, pull, facts.queue)) return;

  if (pull.headSha !== operation.expectedHeadSha) {
    if (pull.state === 'merged') {
      await recordExternalMerge(database, publication, pull, context.operation, {
        publisher,
        repository,
        leaseToken: context.leaseToken,
      });
      await failOperation(
        database,
        context,
        `PR 已更新并合入了另一版本（${pull.headSha.slice(0, 7)}）；成员批准的 head ${operation.expectedHeadSha.slice(0, 7)} 未被合并。`,
        'superseded',
      );
    } else {
      await updatePublicationFacts(database, publication, repository, pull, 'unknown', operation);
      await failOperation(
        database,
        context,
        'PR 已更新，旧合并请求已作废；请查看新版后重新合并。',
        'superseded',
      );
    }
    return;
  }
  if (pull.state === 'merged') {
    if (completeMergedDetail(pull, operation.expectedHeadSha)) {
      await markMerged(database, context, pull, operation.mergedSha, publisher, {
        fallbackIdentity: false,
      });
    } else {
      await awaitMergedAudit(database, context, pull);
    }
    return;
  }
  if (pull.state !== 'open') {
    await failOperation(database, context, 'PR 已关闭，合并请求不再有效。');
    return;
  }

  const assessed = assessMergeEligibility({
    pull,
    protection: facts.protection,
    checks: facts.checks,
    reviews: facts.reviews,
    branchRulesError: facts.branchRulesError,
    checksError: facts.checksError,
    reviewsError: facts.reviewsError,
    queue: facts.queue,
    queueError: facts.queueError,
    expectedHeadSha: operation.expectedHeadSha,
  });
  if (!assessed.eligibility.eligible) {
    await updatePublicationFacts(
      database,
      publication,
      repository,
      pull,
      assessed.eligibility.requiredChecks.state,
      operation,
    );
    await failOperation(
      database,
      context,
      `机器人复核未通过：${assessed.eligibility.reasons.map((item) => item.message).join('；')}`,
    );
    return;
  }

  const queue = facts.queue;
  if (!queue) {
    await failOperation(database, context, '无法读取目标分支的 merge queue 状态；未执行合并。');
    return;
  }
  if (queue.headSha !== operation.expectedHeadSha) {
    if (queue.state === 'merged' && !isRollbackOperation(operation)) {
      await recordExternalMerge(
        database,
        publication,
        {
          ...pull,
          // The queue is what confirmed the merge; the REST snapshot may still be
          // stale (open, or another head), so its fields must not decide the SHA.
          state: 'merged',
          headSha: queue.headSha,
          mergeCommitSha: queue.mergeCommitSha,
          mergedAt: queue.mergedAt,
        },
        context.operation,
        { publisher, repository },
      );
    }
    await failOperation(
      database,
      context,
      `PR 已更新为 ${queue.headSha.slice(0, 7)}，旧合并请求已作废；请查看新版后重新合并。`,
      'superseded',
    );
    return;
  }

  // Re-checked only for a remote request that has not been sent yet. The
  // administrator authorised a head against a specific target branch; if that
  // branch advanced while this operation waited, a squash now could keep the newer
  // commits and land a tree nobody approved.
  if (isRollbackOperation(operation)) {
    const [rollbackRow] = await database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, operation.rollbackRequestId!))
      .limit(1);
    if (!rollbackRow) {
      await failOperation(database, context, '回滚记录已不存在；未执行合并。');
      return;
    }
    const check = await rollbackMergePrecondition(
      publisher,
      repository,
      rollbackRow,
      operation.expectedHeadSha,
    );
    if (!check.ok) {
      await failOperation(database, context, check.message);
      return;
    }
  }

  if (queue.isMergeQueueEnabled) {
    if (queue.mergeMethod !== 'SQUASH') {
      await failOperation(
        database,
        context,
        queue.mergeMethod === null
          ? '无法确认合并队列使用 squash；成员要求的是 squash 合并，未入队。'
          : `合并队列使用 ${queue.mergeMethod}，成员要求的是 squash；未入队。`,
        'failed',
      );
      return;
    }
    if (queue.entry) {
      await markOperation(database, operation.id, context.leaseToken, {
        state: 'enqueued',
        enqueuedAt: operation.enqueuedAt ?? new Date(),
        executionLogin: operation.executionLogin ?? publisher.label,
        message: queueMessage(queue.entry),
        response: queue.entry,
        lastCheckedAt: new Date(),
        leaseToken: null,
        leaseExpiresAt: null,
      });
      return;
    }
    let enqueued;
    try {
      enqueued = await publisher.enqueuePullRequest(
        repository.fullName,
        prNumber,
        operation.expectedHeadSha,
      );
    } catch (error) {
      if (error instanceof GitHubPublishError && error.options.retryable) {
        // A lost enqueue response may still have enqueued the PR: read the real
        // queue entry before retrying, then bound the attempts.
        let confirmed: GitHubPullRequestQueueState | null = null;
        try {
          confirmed = await publisher.getPullRequestQueueState(repository.fullName, prNumber);
        } catch {
          confirmed = null;
        }
        if (confirmed && confirmed.headSha !== operation.expectedHeadSha) {
          if (confirmed.state === 'merged' && isRollbackOperation(context.operation)) {
            // The lost enqueue response landed another head. Persist the queue's
            // confirmed facts first, then settle with the shared rule: a transient
            // tree read keeps retrying the saved SHA instead of ending the request,
            // so the audit backfill can finish it even when REST is unreadable.
            const persisted = await persistConfirmedMerge(
              database,
              context.operation,
              context.leaseToken,
              confirmed,
            );
            if (!persisted) return;
            await settleQueuedOtherHead(database, context, publisher, {
              headSha: confirmed.headSha,
              mergeCommitSha: confirmed.mergeCommitSha,
              mergedAt: confirmed.mergedAt ? new Date(confirmed.mergedAt) : new Date(),
            });
            return;
          }
          if (confirmed.state === 'merged') {
            let detail: GitHubPullRequestDetail | null = null;
            try {
              detail = await publisher.getPullRequestDetail(repository.fullName, prNumber);
            } catch {
              detail = null;
            }
            // A REST snapshot only proves the merge when it says so itself and
            // agrees with the queue's head. A stale open detail carries no
            // mergeCommitSha that could be trusted.
            const confirmedDetail =
              detail &&
              detail.state === 'merged' &&
              detail.headSha === confirmed.headSha &&
              detail.mergeCommitSha !== null
                ? detail
                : null;
            if (confirmedDetail) {
              await recordExternalMerge(database, publication, confirmedDetail, context.operation, {
                publisher,
                repository,
                leaseToken: context.leaseToken,
              });
            } else {
              await database
                .update(organizationPublications)
                .set({
                  prState: 'merged',
                  prHeadSha: confirmed.headSha,
                  mergedSha: confirmed.mergeCommitSha,
                  mergedAt: confirmed.mergedAt ? new Date(confirmed.mergedAt) : new Date(),
                  updatedAt: new Date(),
                })
                .where(eq(organizationPublications.id, publication.id));
            }
          }
          await failOperation(
            database,
            context,
            `PR 已更新为 ${confirmed.headSha.slice(0, 7)}；成员批准的 head ${operation.expectedHeadSha.slice(0, 7)} 未被合并。`,
            'superseded',
          );
          return;
        }
        if (confirmed?.state === 'merged') {
          // Preserve the confirmed merge fact, but mark the operation merged
          // only after the final PR read supplies the actual commit, time and
          // actor. A missing SHA or an unreadable final read is retryable, not
          // a failed merge.
          let final: GitHubPullRequestDetail | null = null;
          try {
            final = await publisher.getPullRequestDetail(repository.fullName, prNumber);
          } catch {
            final = null;
          }
          if (final && final.headSha !== operation.expectedHeadSha) {
            if (final.state === 'merged') {
              await recordExternalMerge(database, publication, final, context.operation, {
                publisher,
                repository,
                leaseToken: context.leaseToken,
              });
            }
            await failOperation(
              database,
              context,
              `PR 已更新为 ${final.headSha.slice(0, 7)}；成员批准的 head ${operation.expectedHeadSha.slice(0, 7)} 未被合并。`,
              'superseded',
            );
            return;
          }
          if (final && completeMergedDetail(final, operation.expectedHeadSha)) {
            await markMerged(database, context, final, operation.mergedSha, publisher, {
              fallbackIdentity: false,
            });
            return;
          }
          await awaitMergedAudit(database, context, confirmed);
          return;
        }
        if (confirmed?.entry) {
          await markOperation(database, operation.id, context.leaseToken, {
            state: 'enqueued',
            enqueuedAt: new Date(),
            executionLogin: operation.executionLogin ?? publisher.label,
            message: queueMessage(confirmed.entry),
            response: confirmed.entry,
            lastCheckedAt: new Date(),
            leaseToken: null,
            leaseExpiresAt: null,
          });
          return;
        }
        if (operation.attempts >= MERGE_MAX_ATTEMPTS) {
          await failOperation(
            database,
            context,
            `加入合并队列连续失败 ${operation.attempts} 次：${errorMessage(error)}`,
          );
        } else {
          await markOperation(database, operation.id, context.leaseToken, {
            state: 'pending',
            message: `加入合并队列暂未确认（第 ${operation.attempts} 次），稍后核对：${errorMessage(error)}`,
          });
        }
      } else {
        await failOperation(database, context, `加入合并队列失败：${errorMessage(error)}`);
      }
      return;
    }
    if (!enqueued.enqueued) {
      await failOperation(
        database,
        context,
        `未能加入合并队列：${enqueued.message || 'GitHub 未返回队列条目'}`,
      );
      return;
    }
    await markOperation(database, operation.id, context.leaseToken, {
      state: 'enqueued',
      enqueuedAt: new Date(),
      executionLogin: operation.executionLogin ?? publisher.label,
      message: queueMessage(enqueued.entry),
      response: enqueued.entry ?? enqueued,
      lastCheckedAt: new Date(),
      leaseToken: null,
      leaseExpiresAt: null,
    });
    logger.info(
      {
        event: 'publication.merge_enqueued',
        publicationId: publication.id,
        prNumber: prNumber,
        expectedHeadSha: operation.expectedHeadSha,
        queueEntry: enqueued.entry,
      },
      'member-requested merge enqueued through GitHub merge queue',
    );
    return;
  }

  // No merge queue: squash exactly the confirmed SHA.
  let result: GitHubMergeResult;
  try {
    result = await publisher.mergePullRequest(repository.fullName, prNumber, {
      sha: operation.expectedHeadSha,
      mergeMethod: 'squash',
    });
  } catch (error) {
    const githubError = error instanceof GitHubPublishError ? error : null;
    // Re-read before deciding; the merge may have succeeded while the response
    // was lost. Head first, then merged.
    let after: GitHubPullRequestDetail | null = null;
    try {
      after = await publisher.getPullRequestDetail(repository.fullName, prNumber);
    } catch {
      after = null;
    }
    if (after) {
      if (after.headSha !== operation.expectedHeadSha) {
        if (after.state === 'merged') {
          await recordExternalMerge(database, publication, after, context.operation, {
            publisher,
            repository,
            leaseToken: context.leaseToken,
          });
        }
        await failOperation(
          database,
          context,
          `PR 已更新并合入了另一版本（${after.headSha.slice(0, 7)}）；成员批准的 head ${operation.expectedHeadSha.slice(0, 7)} 未被合并。`,
          'superseded',
        );
        return;
      }
      if (after.state === 'merged') {
        if (completeMergedDetail(after, operation.expectedHeadSha)) {
          await markMerged(database, context, after, operation.mergedSha, publisher, {
            fallbackIdentity: false,
          });
        } else {
          await awaitMergedAudit(database, context, after);
        }
        return;
      }
    }
    const retryable =
      githubError === null || githubError.options.retryable || githubError.options.status === 405;
    if (retryable && operation.attempts < MERGE_MAX_ATTEMPTS) {
      await markOperation(database, operation.id, context.leaseToken, {
        state: 'pending',
        message: `GitHub 未确认合并结果，正在核对：${errorMessage(error)}`,
      });
    } else {
      await failOperation(database, context, `合并未完成：${errorMessage(error)}`);
    }
    return;
  }

  if (!result.merged) {
    await failOperation(
      database,
      context,
      result.message || 'GitHub 未合并该 PR；请刷新查看最新检查与分支规则。',
    );
    return;
  }

  let after: GitHubPullRequestDetail | null = null;
  try {
    after = await publisher.getPullRequestDetail(repository.fullName, prNumber);
  } catch {
    after = null;
  }
  if (after && completeMergedDetail(after, operation.expectedHeadSha)) {
    const marked = await markMerged(database, context, after, result.sha, publisher, {
      fallbackIdentity: false,
    });
    if (marked) {
      logger.info(
        {
          event: 'publication.merge_completed',
          publicationId: publication.id,
          prNumber: prNumber,
          expectedHeadSha: operation.expectedHeadSha,
          mergedSha: after.mergeCommitSha ?? result.sha,
        },
        'member-requested merge completed',
      );
    }
    return;
  }
  await awaitMergedAudit(database, context, {
    ...pull,
    state: 'merged',
    mergeCommitSha: after?.mergeCommitSha ?? result.sha ?? pull.mergeCommitSha,
    mergedAt: after?.mergedAt ?? null,
    mergedByLogin: after?.mergedByLogin ?? null,
    mergedById: after?.mergedById ?? null,
  });
}

function queueMessage(entry: GitHubMergeQueueEntry | null): string {
  if (!entry) return '已加入合并队列，等待 GitHub 完成合并。';
  const position = entry.position !== null ? `，位置 ${entry.position}` : '';
  return `已加入合并队列（${entry.state}${position}），等待 GitHub 完成合并。`;
}

async function pollEnqueued(
  dependencies: MergeServiceDependencies,
  publisher: GitHubMergePublisher,
  context: ProcessContext,
): Promise<void> {
  const { database } = dependencies;
  const { operation, publication, repository } = context;
  const target = await operationTarget(database, operation);
  if (!target) {
    await failOperation(database, context, '回滚 PR 尚未创建完成；稍后核对。');
    return;
  }
  const prNumber = target.pullNumber;
  // A remotely confirmed merge is one-way and must not depend on the GraphQL
  // queue endpoint: backfill from the REST PR detail before any queue read.
  if (hasConfirmedRemoteMerge(operation)) {
    await backfillMergedAudit(database, publisher, context);
    return;
  }
  let queue: GitHubPullRequestQueueState;
  try {
    queue = await publisher.getPullRequestQueueState(repository.fullName, prNumber);
  } catch (error) {
    await markOperation(database, operation.id, context.leaseToken, {
      state: 'enqueued',
      message: `合并队列状态核对失败，稍后重试：${errorMessage(error)}`,
      lastCheckedAt: new Date(),
      leaseToken: null,
      leaseExpiresAt: null,
    });
    return;
  }

  if (queue.state === 'merged') {
    // Persist the confirmed merge before anything that can throw. If a later
    // transaction or read fails, the next tick must retry *this* merge result --
    // never go back to a queue snapshot that may have gone stale open.
    const persisted = await persistConfirmedMerge(database, operation, context.leaseToken, queue);
    // Lost the claim (a newer worker owns the operation, or it reached a terminal
    // state): stop here so a stale response cannot reopen or overwrite it.
    if (!persisted) return;
    // The queue snapshot is the authority for what landed: which head merged and
    // which commit it produced. REST may lag (still open, another head) or even
    // disagree on the SHA, so it is only used to enrich the audit when it confirms
    // exactly the same facts. Judging the wrong SHA would approve or reject a
    // restore nobody merged, and marking an authorised head that in fact merged as
    // "superseded" would deny it the credit it earned.
    let detail: GitHubPullRequestDetail | null = null;
    try {
      detail = await publisher.getPullRequestDetail(repository.fullName, prNumber);
    } catch {
      detail = null;
    }
    if (!detail) {
      // Nothing readable at all. A rollback can still be judged from the queue's
      // confirmed SHA; anything else waits for the audit fields.
      if (!isRollbackOperation(operation)) {
        await awaitMergedAudit(database, context, queue);
        return;
      }
      const mergedAt = queue.mergedAt ? new Date(queue.mergedAt) : new Date();
      if (queue.headSha !== operation.expectedHeadSha) {
        // Same rule as the audit backfill: a failed tree read keeps retrying the
        // saved SHA instead of ending the operation as superseded.
        await settleQueuedOtherHead(database, context, publisher, {
          headSha: queue.headSha,
          mergeCommitSha: queue.mergeCommitSha,
          mergedAt,
        });
        return;
      }
      const { verdict, lost } = await recordQueueMergedRollback(database, context, publisher, {
        headSha: queue.headSha,
        mergeCommitSha: queue.mergeCommitSha,
        mergedAt,
      });
      // Lost the claim during the tree read: a newer worker owns the operation and
      // this round must not write or complete any audit state.
      if (lost) return;
      // The authorised head merged, but the audit may only end when the tree says
      // the restore happened. A mismatch is a failed request; an unreadable tree
      // stays retryable, so the rollback record and the audit can never disagree.
      if (verdict === 'match') {
        // The tree is confirmed, but the audit is not: nobody knows yet who merged
        // it. Ending in `merged` here would make the operation terminal, so the
        // identity could never be filled in later. Keep the confirmed facts and let
        // the audit retry complete the record.
        await awaitMergedAudit(database, context, queue);
        return;
      }
      if (verdict === 'mismatch') {
        await failOperation(
          database,
          context,
          '回滚 PR 已合入，但合入提交的 Git tree 不是恢复目标；未标记已回滚。',
        );
        return;
      }
      await awaitMergedAudit(database, context, queue);
      return;
    }
    // The queue decides head and SHA. REST may only contribute audit fields when it
    // independently confirms the same merge; a lagging open snapshot or another
    // commit would otherwise smuggle in a foreign actor, timestamp or SHA.
    const agrees =
      detail.state === 'merged' &&
      detail.headSha === queue.headSha &&
      detail.mergeCommitSha !== null &&
      detail.mergeCommitSha === queue.mergeCommitSha;
    const facts: GitHubPullRequestDetail = agrees
      ? {
          ...detail,
          headSha: queue.headSha,
          mergeCommitSha: queue.mergeCommitSha,
          mergedAt: queue.mergedAt ?? detail.mergedAt,
        }
      : {
          ...detail,
          state: 'merged',
          headSha: queue.headSha,
          mergeCommitSha: queue.mergeCommitSha,
          mergedAt: queue.mergedAt ?? null,
          mergedByLogin: null,
          mergedById: null,
        };
    if (queue.headSha === operation.expectedHeadSha) {
      // The authorised head merged. A rollback still has to be judged by the real
      // tree before its record may claim the restore, and that judgement does not
      // depend on the audit fields. Record it now so the rollback state is correct
      // even while the audit is still catching up.
      if (isRollbackOperation(operation)) {
        // One read decides both the rollback record and the authorisation outcome:
        // two reads of the same merge could disagree on a transient failure and
        // leave a pending rollback next to a failed request.
        const verdict = await rollbackTreeVerdict(
          publisher,
          repository,
          await rollbackForOperation(database, operation),
          queue.mergeCommitSha,
        );
        const recorded = await recordQueueMergedRollback(
          database,
          context,
          publisher,
          {
            headSha: queue.headSha,
            mergeCommitSha: queue.mergeCommitSha,
            mergedAt: queue.mergedAt ? new Date(queue.mergedAt) : new Date(),
          },
          verdict,
        );
        // The verdict transaction lost the claim: stop here so markMerged cannot
        // re-read the tree and write by rollback id under the stale lease.
        if (recorded.lost) return;
        if (verdict === 'mismatch') {
          await failOperation(
            database,
            context,
            '回滚 PR 已合入，但合入提交的 Git tree 不是恢复目标；未标记已回滚。',
          );
          return;
        }
      }
      // Ending the audit needs the actor and timestamp too: without them the record
      // would be terminal but incomplete, and no later poll could fix it.
      if (!agrees || !containsAuditIdentity(detail)) {
        await awaitMergedAudit(database, context, queue);
        return;
      }
      await markMerged(database, context, facts, queue.mergeCommitSha, publisher, {
        fallbackIdentity: false,
      });
      return;
    }
    if (isRollbackOperation(operation)) {
      // Same rule as the no-detail branch and the audit backfill.
      await settleQueuedOtherHead(database, context, publisher, {
        headSha: queue.headSha,
        mergeCommitSha: queue.mergeCommitSha,
        mergedAt: queue.mergedAt ? new Date(queue.mergedAt) : new Date(),
      });
      return;
    }
    await recordExternalMerge(database, publication, facts, context.operation, {
      publisher,
      repository,
      leaseToken: context.leaseToken,
    });
    await failOperation(
      database,
      context,
      `PR 已更新为 ${queue.headSha.slice(0, 7)}；成员批准的 head ${operation.expectedHeadSha.slice(0, 7)} 未被合并。`,
      'superseded',
    );
    return;
  }

  if (queue.state !== 'open') {
    await failOperation(database, context, '合并队列关闭了该 PR，未完成合并。');
    return;
  }
  if (queue.isMergeQueueEnabled && queue.entry) {
    await markOperation(database, operation.id, context.leaseToken, {
      state: 'enqueued',
      enqueuedAt: operation.enqueuedAt ?? new Date(),
      executionLogin: operation.executionLogin ?? publisher.label,
      message: queueMessage(queue.entry),
      response: queue.entry,
      lastCheckedAt: new Date(),
      leaseToken: null,
      leaseExpiresAt: null,
    });
    return;
  }

  // The PR is open but no longer has a queue entry: GitHub removed it after a
  // queue check failed. Keep the member-visible reason and allow a new request
  // once the live eligibility is satisfied again.
  const reason = queue.isMergeQueueEnabled
    ? `merge queue 状态为 ${queue.mergeStateStatus ?? '未知'}`
    : '目标分支已不再启用 merge queue';
  await failOperation(
    database,
    context,
    `已从合并队列移出（${reason}）；请处理失败检查或分支规则后重新请求合并。`,
    'dequeued',
  );
}

async function operationTarget(
  database: Database,
  operation: PublicationMergeOperation,
): Promise<{ pullNumber: number; baseBranch: string | null } | null> {
  if (operation.kind === 'rollback' && operation.rollbackRequestId) {
    const [rollback] = await database
      .select({
        prNumber: rollbackRequests.prNumber,
        baseBranch: rollbackRequests.sourceBaseBranch,
      })
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, operation.rollbackRequestId))
      .limit(1);
    if (!rollback?.prNumber) return null;
    return { pullNumber: rollback.prNumber, baseBranch: rollback.baseBranch };
  }
  return { pullNumber: operation.prNumber, baseBranch: null };
}

async function claimOperation(
  database: Database,
  logger: FastifyBaseLogger,
): Promise<ProcessContext | null> {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - MERGE_RETRY_INTERVAL_MS);
  const enqueuedBefore = new Date(now.getTime() - ENQUEUE_POLL_INTERVAL_MS);
  const candidates = await database
    .select({ operation: publicationMergeOperations })
    .from(publicationMergeOperations)
    .where(
      sql`(
        (${publicationMergeOperations.state} = 'pending' AND (${publicationMergeOperations.attempts} = 0 OR ${publicationMergeOperations.updatedAt} < ${staleBefore}))
        OR (${publicationMergeOperations.state} = 'merging' AND (${publicationMergeOperations.leaseExpiresAt} IS NULL OR ${publicationMergeOperations.leaseExpiresAt} < ${now}))
        OR (${publicationMergeOperations.state} = 'enqueued'
            AND (${publicationMergeOperations.lastCheckedAt} IS NULL OR ${publicationMergeOperations.lastCheckedAt} < ${enqueuedBefore})
            AND (${publicationMergeOperations.leaseExpiresAt} IS NULL OR ${publicationMergeOperations.leaseExpiresAt} < ${now}))
      )`,
    )
    .orderBy(publicationMergeOperations.updatedAt, publicationMergeOperations.id)
    .limit(1);
  const candidate = candidates[0]?.operation;
  if (!candidate) return null;

  const leaseToken = randomUUID();
  const leaseExpiresAt = new Date(now.getTime() + MERGE_LEASE_MS);
  const [claimed] =
    candidate.state === 'enqueued'
      ? await database
          .update(publicationMergeOperations)
          .set({
            lastCheckedAt: now,
            leaseToken,
            leaseExpiresAt,
            updatedAt: now,
          })
          .where(
            and(
              eq(publicationMergeOperations.id, candidate.id),
              eq(publicationMergeOperations.state, 'enqueued'),
              sql`(${publicationMergeOperations.lastCheckedAt} IS NULL OR ${publicationMergeOperations.lastCheckedAt} < ${enqueuedBefore})
                  AND (${publicationMergeOperations.leaseExpiresAt} IS NULL OR ${publicationMergeOperations.leaseExpiresAt} < ${now})`,
            ),
          )
          .returning()
      : await database
          .update(publicationMergeOperations)
          .set({
            state: 'merging',
            attempts: sql`${publicationMergeOperations.attempts} + 1`,
            leaseToken,
            leaseExpiresAt,
            updatedAt: now,
          })
          .where(
            and(
              eq(publicationMergeOperations.id, candidate.id),
              sql`(
                (${publicationMergeOperations.state} = 'pending' AND (${publicationMergeOperations.attempts} = 0 OR ${publicationMergeOperations.updatedAt} < ${staleBefore}))
                OR (${publicationMergeOperations.state} = 'merging' AND (${publicationMergeOperations.leaseExpiresAt} IS NULL OR ${publicationMergeOperations.leaseExpiresAt} < ${now}))
              )`,
            ),
          )
          .returning();
  if (!claimed) {
    logger.debug({ event: 'publication.merge_claim_raced' }, 'merge operation claim raced');
    return null;
  }
  const [publication] = await database
    .select()
    .from(organizationPublications)
    .where(eq(organizationPublications.id, claimed.publicationId))
    .limit(1);
  const [repository] = await database
    .select()
    .from(repositories)
    .where(eq(repositories.id, claimed.repositoryId))
    .limit(1);
  if (!publication || !repository) {
    await markOperation(database, claimed.id, leaseToken, {
      state: 'failed',
      message: '发布记录或目标仓库不存在；合并未执行。',
    });
    return null;
  }
  return { operation: claimed, publication, repository, leaseToken };
}

/**
 * Advances every claimable merge once. The worker re-checks everything the
 * member's click depended on, executes the squash merge with the confirmed SHA,
 * and reconciles lost responses by reading the PR before deciding.
 */
export async function processPublicationMergeOperations(
  dependencies: MergeServiceDependencies,
  logger: FastifyBaseLogger,
): Promise<number> {
  const publisher = asMergePublisher(dependencies.publisher);
  if (!publisher) return 0;
  let processed = 0;
  for (let index = 0; index < MERGE_BATCH; index += 1) {
    const context = await claimOperation(dependencies.database, logger);
    if (!context) break;
    try {
      if (context.operation.state === 'enqueued' || hasConfirmedRemoteMerge(context.operation)) {
        // A persisted merge fact is itself the routing decision: whatever else
        // failed, only the read-only audit may run next, never the merge path.
        await pollEnqueued(dependencies, publisher, context);
      } else {
        await verifyAndMerge(dependencies, publisher, context, logger);
      }
      processed += 1;
    } catch (error) {
      logger.warn(
        {
          err: error,
          event: 'publication.merge_worker_failed',
          operationId: context.operation.id,
        },
        'merge worker iteration failed',
      );
      // The in-memory operation predates this pass, so a fact persisted during it
      // (for example a queue-confirmed merge) is invisible here. Decide from the
      // latest stored row: a failure while handling an already-confirmed merge must
      // not send it back to pending, where the next pass could issue a new remote
      // request or re-run the pre-execution gates.
      const [latest] = await dependencies.database
        .select()
        .from(publicationMergeOperations)
        .where(eq(publicationMergeOperations.id, context.operation.id))
        .limit(1);
      if (
        latest?.state === 'enqueued' ||
        (latest && hasConfirmedRemoteMerge(latest)) ||
        context.operation.state === 'enqueued' ||
        hasConfirmedRemoteMerge(context.operation)
      ) {
        await markOperation(dependencies.database, context.operation.id, context.leaseToken, {
          state: 'enqueued',
          message: `合并已由 GitHub 确认，正在重试核对：${errorMessage(error)}`,
          lastCheckedAt: new Date(),
          leaseToken: null,
          leaseExpiresAt: null,
        });
      } else {
        await markOperation(dependencies.database, context.operation.id, context.leaseToken, {
          state: 'pending',
          message: `合并处理失败，稍后核对：${errorMessage(error)}`,
        });
      }
      processed += 1;
    }
  }
  return processed;
}
