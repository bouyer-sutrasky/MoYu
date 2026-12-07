import { randomUUID } from 'node:crypto';

import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';

import type {
  RecoveryGuide,
  RollbackData,
  RollbackListData,
  RollbackRequestInput,
  RollbackState,
  RollbackSummary,
} from '@moyu/contracts';
import {
  conversations,
  deliveries,
  messages,
  owners,
  publicationMergeOperations,
  publishedTaskLinks,
  organizationPublications,
  repositories,
  rollbackRequests,
  taskLinks,
  type Database,
  type OrganizationPublication,
  type PublicationMergeOperation,
  type Repository,
  type RollbackRequest,
} from '@moyu/db';

import type { AuthContext } from '../auth/sessions';
import type { ApiConfig } from '../config';
import {
  asMergePublisher,
  asRollbackPublisher,
  GitHubPublishError,
  type GitHubMergePublisher,
  type GitHubPullRequestDetail,
  type GitHubRollbackPublisher,
  type TreeEntry,
} from '../github/publish';
import { ApiProblem } from '../lib/errors';
import { isUniqueViolation } from '../lib/pg';
import {
  judgeRestored,
  type PathEntry,
  mergeTrees,
  summarizeVerdicts,
  type PathVerdict,
  type TreeMap,
} from './rollback-merge';
import { assessMergeEligibility } from './merges';
import { requireOrganizationMember } from './organizations';

/** How long an unproven completeness result is trusted before re-measuring. */
const ROLLBACK_COMPLETENESS_RETRY_MS = 30_000;
/** A rollback creation is retried after this long, so one crash cannot park it. */
const ROLLBACK_RETRY_INTERVAL_MS = 15_000;
/** Worker lease; longer than a GitHub round trip so normal work is not stolen. */
const ROLLBACK_LEASE_MS = 120_000;
const ROLLBACK_BATCH = 3;
const ROLLBACK_MAX_ATTEMPTS = 6;
/** GitHub's revert branch name pattern; a conflict branch is derived from it. */
const REVERT_BRANCH_PREFIX = 'revert-';

export interface RollbackServiceDependencies {
  config: ApiConfig;
  database: Database;
  publisher: import('../github/publish').GitHubPublisher;
}

/** Active states: these occupy the partial unique index and block a new attempt. */
export function isActiveRollback(state: string): boolean {
  return state === 'pending' || state === 'creating' || state === 'conflict' || state === 'open';
}

function accountOf(row: { loginName: string | null; displayName: string } | undefined): {
  loginName: string | null;
  displayName: string;
} {
  return row ?? { loginName: null, displayName: '未知账号' };
}

async function ownerAccount(
  database: Database,
  ownerId: string | null,
): Promise<{ loginName: string | null; displayName: string } | undefined> {
  if (!ownerId) return undefined;
  const [row] = await database
    .select({ loginName: owners.loginName, displayName: owners.displayName })
    .from(owners)
    .where(eq(owners.id, ownerId))
    .limit(1);
  return row;
}

function rollbackError(error: unknown): string {
  if (error instanceof Error) {
    // Drizzle wraps driver failures in an error whose message is the SQL text.
    // The driver error in `cause` carries the actionable PostgreSQL detail
    // (constraint name, invalid input), so it must lead the stored message.
    const cause = error.cause instanceof Error ? error.cause : null;
    if (cause) {
      return `${cause.message.slice(0, 400)} — ${error.message.split('\n')[0]?.slice(0, 100) ?? ''}`.slice(
        0,
        500,
      );
    }
    return error.message.slice(0, 500);
  }
  return String(error).slice(0, 500);
}

/** True when GitHub refused the revert because of a real merge conflict. */
function isRevertConflict(error: unknown): boolean {
  if (!(error instanceof GitHubPublishError)) return false;
  const message = error.message.toLowerCase();
  return (
    error.options.status === 409 ||
    error.options.status === 422 ||
    message.includes('conflict') ||
    message.includes('merge_conflict')
  );
}

/**
 * The member-visible state of one rollback. It is built from the persisted row
 * plus the rollback PR's own merge operation (which uses the stage-4 contract
 * unchanged), so the browser renders both PRs in the same language.
 */
interface RollbackReviewFacts {
  eligibility: NonNullable<RollbackSummary['eligibility']> | null;
  files: RollbackSummary['files'];
  filesTruncated: boolean;
  permissionsMissing: string[];
  canRequestMerge: boolean;
}

const EMPTY_REVIEW: RollbackReviewFacts = {
  eligibility: null,
  files: [],
  filesTruncated: false,
  permissionsMissing: [],
  canRequestMerge: false,
};

function toSummary(input: {
  row: RollbackRequest;
  requestedBy: { loginName: string | null; displayName: string };
  resolutionRequestedBy: { loginName: string | null; displayName: string } | null;
  mergeOperation: PublicationMergeOperation | null;
  mergeOperationRequestedBy: { loginName: string | null; displayName: string } | null;
  mergeOperationSource: { loginName: string | null; displayName: string } | null;
  review?: RollbackReviewFacts;
}): RollbackSummary {
  const { row } = input;
  const pullRequest =
    row.prNumber !== null && row.prUrl !== null
      ? {
          id: row.prId,
          number: row.prNumber,
          url: row.prUrl,
          title: row.prTitle,
          headSha: row.prHeadSha,
          state: (row.prState === 'merged'
            ? 'merged'
            : row.prState === 'closed'
              ? 'closed'
              : 'open') as 'open' | 'merged' | 'closed',
        }
      : null;
  return {
    id: row.id,
    state: row.state as RollbackState,
    requestedBy: accountOf(input.requestedBy),
    sourcePrNumber: row.sourcePrNumber,
    sourcePrUrl: row.sourcePrUrl,
    sourceMergedSha: row.sourceMergedSha,
    sourceBaseBranch: row.sourceBaseBranch,
    pullRequest,
    completeness: row.completeness as RollbackSummary['completeness'],
    completenessCheckedAt: row.completenessCheckedAt?.toISOString() ?? null,
    missingFiles: row.missingFiles ?? [],
    unverifiedFiles: row.unverifiedFiles ?? [],
    evidence: (row.evidence as 'complete' | 'partial' | 'missing' | null) ?? null,
    conflictFiles: row.conflictFiles ?? [],
    inProgress: isActiveRollback(row.state),
    mergeOperation: input.mergeOperation
      ? {
          id: input.mergeOperation.id,
          state: input.mergeOperation.state as NonNullable<
            RollbackSummary['mergeOperation']
          >['state'],
          requestedBy: accountOf(input.mergeOperationRequestedBy ?? undefined),
          source: accountOf(input.mergeOperationSource ?? undefined),
          execution:
            input.mergeOperation.executionLogin !== null ||
            input.mergeOperation.executionId !== null
              ? {
                  loginName: input.mergeOperation.executionLogin,
                  id: input.mergeOperation.executionId,
                }
              : null,
          expectedHeadSha: input.mergeOperation.expectedHeadSha,
          mergedSha: input.mergeOperation.mergedSha,
          message: input.mergeOperation.message,
          enqueued: input.mergeOperation.enqueuedAt !== null,
          confirmingMerge: false,
          createdAt: input.mergeOperation.createdAt.toISOString(),
          updatedAt: input.mergeOperation.updatedAt.toISOString(),
          mergedAt: input.mergeOperation.mergedAt?.toISOString() ?? null,
        }
      : null,
    eligibility: (input.review ?? EMPTY_REVIEW).eligibility,
    files: (input.review ?? EMPTY_REVIEW).files,
    filesTruncated: (input.review ?? EMPTY_REVIEW).filesTruncated,
    permissionsMissing: (input.review ?? EMPTY_REVIEW).permissionsMissing,
    canRequestMerge: (input.review ?? EMPTY_REVIEW).canRequestMerge,
    resolutionRequested: row.resolutionTaskId !== null || row.resolutionRequestedAt !== null,
    resolutionRequestedBy: input.resolutionRequestedBy
      ? accountOf(input.resolutionRequestedBy)
      : null,
    resolutionRequestedAt: row.resolutionRequestedAt?.toISOString() ?? null,
    manualResolutionRequired: shouldRequireManualResolution(row),
    message: row.message,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    mergedAt: row.mergedAt?.toISOString() ?? null,
  };
}

/**
 * Automatic resolution has a bounded budget. Once the record shows that budget
 * is spent, the UI must stop promising "Superagent is fixing it" and ask a
 * member to decide, even while the rollback PR stays reviewable.
 */
function shouldRequireManualResolution(row: RollbackRequest): boolean {
  if (row.state !== 'conflict') return false;
  if (!row.resolutionTaskId) return true;
  const response = row.response;
  if (typeof response !== 'object' || response === null) return false;
  return (response as { resolutionExhausted?: unknown }).resolutionExhausted === true;
}

async function loadRow(
  database: Database,
  organizationId: string,
  publicationId: string,
): Promise<{ publication: OrganizationPublication; repository: Repository }> {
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
  const [repository] = await database
    .select()
    .from(repositories)
    .where(eq(repositories.id, publication.repositoryId))
    .limit(1);
  if (!repository) throw ApiProblem.notFound('Team activity repository not found');
  return { publication, repository };
}

async function rollbackRows(database: Database, publicationId: string): Promise<RollbackRequest[]> {
  return database
    .select()
    .from(rollbackRequests)
    .where(eq(rollbackRequests.publicationId, publicationId))
    .orderBy(desc(rollbackRequests.createdAt), desc(rollbackRequests.id));
}

async function rollbackMergeOperation(
  database: Database,
  rollbackId: string,
): Promise<PublicationMergeOperation | null> {
  const [row] = await database
    .select()
    .from(publicationMergeOperations)
    .where(eq(publicationMergeOperations.rollbackRequestId, rollbackId))
    .orderBy(desc(publicationMergeOperations.createdAt), desc(publicationMergeOperations.id))
    .limit(1);
  return row ?? null;
}

/**
 * Whether a new rollback may be initiated right now. It requires a really
 * merged source PR with a known squash commit; it refuses while another rollback
 * is live. A closed/unmerged rollback does not block a new attempt.
 */
export function assessRollbackEligibility(input: {
  publication: OrganizationPublication;
  repository: Repository;
  rollbacks: RollbackRequest[];
}): { canInitiate: boolean; reasons: Array<{ code: string; message: string }> } {
  const reasons: Array<{ code: string; message: string }> = [];
  const { publication, repository, rollbacks } = input;
  if (publication.prNumber === null || publication.prUrl === null) {
    reasons.push({ code: 'pr_missing', message: '该 Issue 还没有关联 PR，不能回滚。' });
  }
  if (publication.prState !== 'merged') {
    reasons.push({ code: 'pr_not_merged', message: '只有已合并的 PR 才能发起回滚。' });
  }
  if (!publication.mergedSha) {
    reasons.push({
      code: 'merged_sha_missing',
      message: '还无法确认原 PR 实际合入的 squash 提交；请先刷新合并结果。',
    });
  }
  if (repository.organizationId !== publication.organizationId) {
    reasons.push({ code: 'repository_unbound', message: '共享仓库已不再绑定到该组织。' });
  }
  if (repository.deletionState !== 'none') {
    reasons.push({ code: 'repository_removing', message: '共享仓库正在移除或已移除。' });
  }
  if (publication.rollbackState === 'merged') {
    reasons.push({ code: 'already_rolled_back', message: '该 PR 已经被回滚并合入。' });
  }
  const live = rollbacks.find((row) => isActiveRollback(row.state));
  if (live) {
    reasons.push({
      code: 'rollback_in_progress',
      message: '该 PR 已有一个进行中的回滚请求；重复请求会复用同一操作。',
    });
  }
  return { canInitiate: reasons.length === 0, reasons };
}

/** The read model of the expandable row: history plus whether a new rollback is allowed. */
export async function loadRollbackOverview(
  dependencies: RollbackServiceDependencies,
  auth: AuthContext,
  organizationId: string,
  publicationId: string,
): Promise<RollbackListData> {
  const { database } = dependencies;
  await requireOrganizationMember(database, organizationId, auth.owner.id);
  const { publication, repository } = await loadRow(database, organizationId, publicationId);
  const rows = await rollbackRows(database, publication.id);
  // Only a passkey-unlocked administrator may authorise the rollback merge, so the
  // button reflects exactly that: role plus a live unlock on this session.
  const adminUnlocked = auth.owner.role === 'admin' && Boolean(auth.session.adminUnlockedAt);
  const summaries: RollbackSummary[] = [];
  for (const row of rows) {
    const review = await reviewFacts(dependencies, row, repository, adminUnlocked);
    const requestedBy = await ownerAccount(database, row.requestedBy);
    const resolutionRequestedBy = await ownerAccount(database, row.resolutionRequestedBy);
    const operation = await rollbackMergeOperation(database, row.id);
    const operationRequester = operation
      ? await ownerAccount(database, operation.requestedBy)
      : undefined;
    const operationSource = operation
      ? await ownerAccount(database, operation.sourceOwnerId)
      : undefined;
    summaries.push(
      toSummary({
        row,
        requestedBy: accountOf(requestedBy),
        resolutionRequestedBy: resolutionRequestedBy ? accountOf(resolutionRequestedBy) : null,
        mergeOperation: operation,
        mergeOperationRequestedBy: operationRequester ? accountOf(operationRequester) : null,
        mergeOperationSource: operationSource ? accountOf(operationSource) : null,
        review,
      }),
    );
  }
  const eligibility = assessRollbackEligibility({ publication, repository, rollbacks: rows });
  return {
    rollbacks: summaries,
    canInitiate: eligibility.canInitiate,
    reasons: eligibility.reasons,
  };
}

/**
 * Writes the projection onto the published row. Only a really merged rollback
 * may set `rollback_state='merged'` (and the merged SHA/time); everything else
 * is progress, so the team feed never claims a PR was rolled back early.
 */
export async function syncRollbackProjection(
  database: Database,
  publication: OrganizationPublication,
  row: RollbackRequest,
): Promise<void> {
  const merged = row.state === 'merged';
  await database
    .update(organizationPublications)
    .set({
      rollbackPrNumber: row.prNumber,
      rollbackPrUrl: row.prUrl,
      rollbackState: row.state,
      rollbackRequestedBy: row.requestedBy,
      rollbackCompleteness: row.completeness,
      ...(merged
        ? {
            rollbackMergedSha: row.mergedSha,
            rollbackMergedAt: row.mergedAt,
            updatedAt: new Date(),
          }
        : {}),
      updatedAt: merged ? new Date() : publication.updatedAt,
    })
    .where(eq(organizationPublications.id, publication.id));
}

/**
 * Accepts a member's 「发起回滚」. The source PR, its real squash commit and the
 * target branch are read from the published row — never from the browser — and
 * the merge state is re-confirmed with GitHub. Duplicate or concurrent requests
 * reuse the live attempt (same publication + squash commit), so the same restore
 * is never started twice. Closed, unmerged history is retained and does not
 * prevent a fresh attempt.
 */
export async function requestRollback(
  dependencies: RollbackServiceDependencies,
  auth: AuthContext,
  organizationId: string,
  publicationId: string,
  input: RollbackRequestInput,
): Promise<RollbackData> {
  const { database } = dependencies;
  await requireOrganizationMember(database, organizationId, auth.owner.id);
  const { publication, repository } = await loadRow(database, organizationId, publicationId);
  const rollbackPublisher = asRollbackPublisher(dependencies.publisher);
  if (!rollbackPublisher) {
    throw ApiProblem.conflict(
      'GitHub App 机器人安装身份尚未配置；无法创建回滚 PR。请管理员配置后重试。',
    );
  }
  if (publication.prNumber === null || publication.prUrl === null) {
    throw ApiProblem.conflict('该 Issue 还没有关联的 PR，不能回滚');
  }
  if (repository.organizationId !== organizationId) {
    throw ApiProblem.conflict('共享仓库已移除或未绑定到该组织，回滚保持关闭');
  }
  if (repository.deletionState !== 'none') {
    throw ApiProblem.conflict('共享仓库正在移除或已移除，不能回滚');
  }

  // Confirm the live PR really merged, instead of trusting a stale projection.
  let detail: GitHubPullRequestDetail;
  try {
    detail = await rollbackPublisher.getPullRequestDetail(
      repository.fullName,
      publication.prNumber,
    );
  } catch (error) {
    throw ApiProblem.unavailable(`无法读取原 PR 状态：${rollbackError(error)}`);
  }
  if (detail.state !== 'merged') {
    throw ApiProblem.conflict('只有已合并的 PR 才能发起回滚；该 PR 当前不是已合并状态。');
  }
  const mergedSha = detail.mergeCommitSha ?? publication.mergedSha;
  if (!mergedSha) {
    throw ApiProblem.conflict('无法确认原 PR 实际合入的 squash 提交；不能发起回滚。');
  }
  // A projection may lag behind GitHub. The live squash commit is authoritative,
  // so a stale projection is repaired instead of blocking the member forever.
  const source = publication;
  if (source.mergedSha !== null && source.mergedSha !== mergedSha) {
    await database
      .update(organizationPublications)
      .set({ mergedSha, prState: 'merged', updatedAt: new Date() })
      .where(eq(organizationPublications.id, source.id));
    source.mergedSha = mergedSha;
  }

  const existingRows = await rollbackRows(database, publication.id);
  const live = existingRows.find((row) => isActiveRollback(row.state));
  if (live) {
    // Reuse the same live attempt. Return the exact persisted row so two clicks
    // (or two members) converge on one rollback PR.
    return loadRollbackData(dependencies, organizationId, live.id, true);
  }
  if (publication.rollbackState === 'merged') {
    throw ApiProblem.conflict('该 PR 已经被回滚并合入，不能再次回滚。');
  }

  const [sameRequest] = await database
    .select()
    .from(rollbackRequests)
    .where(
      and(
        eq(rollbackRequests.requestedBy, auth.owner.id),
        eq(rollbackRequests.repositoryId, repository.id),
        eq(rollbackRequests.clientRequestId, input.clientRequestId),
      ),
    )
    .limit(1);
  if (sameRequest) {
    if (
      sameRequest.publicationId !== publication.id ||
      sameRequest.sourcePrNumber !== publication.prNumber
    ) {
      throw ApiProblem.conflict('clientRequestId 已用于另一条 PR 或另一个合并提交的回滚请求');
    }
    return loadRollbackData(dependencies, organizationId, sameRequest.id, true);
  }

  const baseBranch = detail.baseBranch || repository.defaultBranch;
  let inserted: RollbackRequest | undefined;
  try {
    [inserted] = await database
      .insert(rollbackRequests)
      .values({
        organizationId,
        repositoryId: repository.id,
        publicationId: publication.id,
        sourcePrNumber: publication.prNumber,
        sourcePrUrl: publication.prUrl,
        sourceMergedSha: mergedSha,
        sourceBaseBranch: baseBranch,
        requestedBy: auth.owner.id,
        clientRequestId: input.clientRequestId,
      })
      .onConflictDoNothing({ target: rollbackRequests.id })
      .returning();
  } catch (error) {
    if (isUniqueViolation(error, 'rollback_requests_active_uq')) {
      // A concurrent request created the live attempt first: reuse it.
      const raced = (await rollbackRows(database, publication.id)).find((row) =>
        isActiveRollback(row.state),
      );
      if (raced) return loadRollbackData(dependencies, organizationId, raced.id, true);
    }
    if (isUniqueViolation(error, 'rollback_requests_request_uq')) {
      const [raced] = await database
        .select()
        .from(rollbackRequests)
        .where(
          and(
            eq(rollbackRequests.requestedBy, auth.owner.id),
            eq(rollbackRequests.repositoryId, repository.id),
            eq(rollbackRequests.clientRequestId, input.clientRequestId),
          ),
        )
        .limit(1);
      if (raced) return loadRollbackData(dependencies, organizationId, raced.id, true);
    }
    throw error;
  }
  if (!inserted) {
    const raced = (await rollbackRows(database, publication.id)).find((row) =>
      isActiveRollback(row.state),
    );
    if (raced) return loadRollbackData(dependencies, organizationId, raced.id, true);
    throw ApiProblem.conflict('回滚请求发生并发冲突，请刷新后重试');
  }

  // The collapsed row shows the requester and the pending state immediately.
  await syncRollbackProjection(database, publication, inserted);
  return loadRollbackData(dependencies, organizationId, inserted.id, false);
}

async function loadRollbackData(
  dependencies: RollbackServiceDependencies,
  organizationId: string,
  rollbackId: string,
  reused: boolean,
): Promise<RollbackData> {
  const { database } = dependencies;
  const [row] = await database
    .select()
    .from(rollbackRequests)
    .where(
      and(eq(rollbackRequests.id, rollbackId), eq(rollbackRequests.organizationId, organizationId)),
    )
    .limit(1);
  if (!row) throw ApiProblem.notFound('Rollback request not found');
  const requestedBy = await ownerAccount(database, row.requestedBy);
  const resolutionRequestedBy = await ownerAccount(database, row.resolutionRequestedBy);
  const operation = await rollbackMergeOperation(database, row.id);
  const operationRequester = operation
    ? await ownerAccount(database, operation.requestedBy)
    : undefined;
  const operationSource = operation
    ? await ownerAccount(database, operation.sourceOwnerId)
    : undefined;
  return {
    reused,
    rollback: toSummary({
      row,
      requestedBy: accountOf(requestedBy),
      resolutionRequestedBy: resolutionRequestedBy ? accountOf(resolutionRequestedBy) : null,
      mergeOperation: operation,
      mergeOperationRequestedBy: operationRequester ? accountOf(operationRequester) : null,
      mergeOperationSource: operationSource ? accountOf(operationSource) : null,
    }),
  };
}

/**
 * Reads the shared stage-4 review of the rollback PR itself: the exact head SHA,
 * checks, approvals and diff a member must see before requesting its merge. This
 * uses the same gate as a task PR, so a rollback PR cannot be merged with a
 * weaker rule.
 */
async function reviewFacts(
  dependencies: RollbackServiceDependencies,
  row: RollbackRequest,
  repository: Repository,
  /** Whether the viewer's session is unlocked with the administrator passkey. */
  adminUnlocked: boolean,
): Promise<RollbackReviewFacts & { conflicts: string[] }> {
  const publisher = asMergePublisher(dependencies.publisher);
  if (!publisher || row.prNumber === null) return { ...EMPTY_REVIEW, conflicts: [] };
  let detail: GitHubPullRequestDetail;
  try {
    detail = await publisher.getPullRequestDetail(repository.fullName, row.prNumber);
  } catch {
    return {
      ...EMPTY_REVIEW,
      permissionsMissing: ['读取回滚 PR 状态'],
      conflicts: [],
    };
  }
  let facts;
  try {
    facts = await readRollbackMergeFacts(publisher, repository, row.prNumber);
  } catch {
    return {
      ...EMPTY_REVIEW,
      permissionsMissing: ['读取回滚 PR 的检查与审批'],
      conflicts: [],
    };
  }
  const assessed = assessMergeEligibility({ ...facts, expectedHeadSha: detail.headSha });
  // The automated text check is advisory only, and deliberately outside the
  // authorisation gate: line counting cannot prove that a resolved conflict
  // restores the original behaviour (a shell honours only the last assignment), so
  // it sometimes rejects a correct resolution. What gates a rollback merge is the
  // same thing that gates every other merge -- required checks, repository
  // approvals and GitHub's own mergeability for the exact head -- plus a
  // passkey-unlocked administrator deciding whether the reverse application is
  // right. We still tell the administrator what the check could not establish.
  const measuredHead = row.completenessHeadSha;
  const measurementCurrent = measuredHead !== null && measuredHead === detail.headSha;
  const evidence = (row.evidence as 'complete' | 'partial' | 'missing' | null) ?? null;
  if (!measurementCurrent || row.completeness !== 'complete' || evidence === 'missing') {
    assessed.eligibility = {
      ...assessed.eligibility,
      reasons: [
        ...assessed.eligibility.reasons,
        {
          code: 'rollback_incomplete',
          message:
            evidence === 'missing'
              ? '自动核对没有读到证据（整次读取失败），结果仅供参考；请管理员直接审查这个 head。'
              : !measurementCurrent
                ? '自动核对尚未针对这个 head 运行；请管理员直接审查这个 head。'
                : row.completeness === 'partial'
                  ? '自动核对不完全支持「已撤销」（部分文件未能按原样恢复），仅供参考；请管理员审查这个 head。'
                  : evidence === 'partial'
                    ? '自动核对只读到了部分文件，结论不完整，仅供参考；请管理员审查这个 head。'
                    : '自动核对无法判定这个解冲突解法是否等价（仅供参考）；请管理员审查这个 head。',
        },
      ],
    };
  }
  if ((row.conflictFiles ?? []).length > 0) {
    // Historical, not a gate: these paths overlapped later commits when the branch
    // was built. GitHub's mergeability decides whether the current head still
    // conflicts; this note only explains why the branch looks unusual.
    assessed.eligibility = {
      ...assessed.eligibility,
      reasons: [
        ...assessed.eligibility.reasons,
        {
          code: 'rollback_incomplete',
          message:
            '这个回滚分支在建立时与后续改动重叠（历史记录）；当前 head 是否可合入由 GitHub 的可合并状态决定。',
        },
      ],
    };
  }
  let files: RollbackSummary['files'] = [];
  let filesTruncated = false;
  let permissionsMissing = [...assessed.missing];
  try {
    const listed = await publisher.listPullRequestFiles(repository.fullName, row.prNumber);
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
  } catch {
    permissionsMissing = [...permissionsMissing, '读取回滚 PR 文件差异'];
  }
  const activeOperation = await rollbackMergeOperation(dependencies.database, row.id);
  const live =
    activeOperation !== null &&
    (activeOperation.state === 'pending' ||
      activeOperation.state === 'merging' ||
      activeOperation.state === 'enqueued');
  return {
    eligibility: assessed.eligibility,
    files,
    filesTruncated,
    permissionsMissing,
    // Merging a rollback is an administrator decision, not a member one: the
    // reverse application's behavioural effect cannot be proven automatically, so a
    // passkey-unlocked administrator reviews this exact head and authorises it. The
    // automated completeness result is advisory input to that review and never part
    // of the gate. The button, the direct API and the worker all enforce one rule.
    canRequestMerge:
      adminUnlocked &&
      assessed.eligibility.eligible &&
      !live &&
      !row.mergedSha &&
      row.state !== 'closed' &&
      row.state !== 'failed' &&
      row.state !== 'merged',
    conflicts: [],
  };
}

/**
 * The merge-gate facts for one rollback PR, mirroring the stage-4 reader. It is
 * separate only because the rollback PR number lives on the rollback row.
 */
async function readRollbackMergeFacts(
  publisher: GitHubMergePublisher,
  repository: Repository,
  prNumber: number,
): Promise<{
  pull: GitHubPullRequestDetail;
  protection: Awaited<ReturnType<GitHubMergePublisher['getBranchProtection']>>;
  checks: Awaited<ReturnType<GitHubMergePublisher['getCommitChecks']>>;
  reviews: Awaited<ReturnType<GitHubMergePublisher['listPullRequestReviews']>>;
  queue: Awaited<ReturnType<GitHubMergePublisher['getPullRequestQueueState']>>;
  branchRulesError: null;
  checksError: null;
  reviewsError: null;
  queueError: null;
}> {
  const pull = await publisher.getPullRequestDetail(repository.fullName, prNumber);
  const [protection, checks, reviews, queue] = await Promise.all([
    publisher.getBranchProtection(repository.fullName, pull.baseBranch || repository.defaultBranch),
    publisher.getCommitChecks(repository.fullName, pull.headSha),
    publisher.listPullRequestReviews(repository.fullName, prNumber),
    publisher.getPullRequestQueueState(repository.fullName, prNumber),
  ]);
  return {
    pull,
    protection,
    checks,
    reviews,
    queue,
    branchRulesError: null,
    checksError: null,
    reviewsError: null,
    queueError: null,
  };
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

interface RollbackContext {
  row: RollbackRequest;
  publication: OrganizationPublication;
  repository: Repository;
  leaseToken: string;
}

async function markRollback(
  database: Database,
  rollbackId: string,
  leaseToken: string,
  values: Partial<{
    state: RollbackState;
    branch: string | null;
    prId: number | null;
    prNumber: number | null;
    prUrl: string | null;
    prHeadSha: string | null;
    prTitle: string | null;
    prState: string | null;
    completeness: string;
    completenessHeadSha: string | null;
    completenessCheckedAt: Date | null;
    missingFiles: string[];
    unverifiedFiles: string[];
    /** `complete` | `partial` | `missing`: how much the last read covered. */
    evidence: string | null;
    conflictFiles: string[];
    /** The head a conflict was first observed at; null once no conflict stands. */
    conflictHeadSha: string | null;
    baseCommit: string | null;
    message: string | null;
    response: unknown;
    mergedSha: string | null;
    mergedAt: Date | null;
    leaseToken: string | null;
    leaseExpiresAt: Date | null;
    updatedAt: Date;
  }>,
): Promise<boolean> {
  const [updated] = await database
    .update(rollbackRequests)
    .set({ updatedAt: new Date(), ...values })
    .where(
      and(
        eq(rollbackRequests.id, rollbackId),
        eq(rollbackRequests.leaseToken, leaseToken),
        sql`${rollbackRequests.state} in ('pending', 'creating', 'conflict', 'open')`,
      ),
    )
    .returning({ id: rollbackRequests.id });
  return Boolean(updated);
}

/** A readable author identity for the rollback commit, from the App label. */
function authorOf(label: string): { name: string; email: string; date: string } {
  const slug = label.replace(/\[bot\]$/, '').replace(/[^A-Za-z0-9._-]/g, '') || 'moyu-publisher';
  return {
    name: label,
    email: `${slug}[bot]@users.noreply.github.com`,
    date: new Date().toISOString(),
  };
}

function treeMap(entries: TreeEntry[]): TreeMap {
  const map: TreeMap = new Map();
  for (const entry of entries) {
    // GitHub's recursive listing includes `type=tree` directory entries, whose
    // object ids are derived from the files below them. A directory is not content:
    // keeping it would make every changed directory look like a changed path (and
    // every rollback inside one look like it touched an unrelated path).
    if (entry.type === 'tree') continue;
    map.set(entry.path, entry);
  }
  return map;
}

function rollbackBody(input: {
  row: RollbackRequest;
  requesterLabel: string;
  sourceTitle: string;
  completeness?: 'unknown' | 'partial' | 'complete';
  conflicts?: string[];
}): string {
  const lines = [
    `This is by an automated agent, not a human.`,
    '',
    `回滚 MoYu 团队动态中已合并的 PR #${input.row.sourcePrNumber}（${input.sourceTitle}）。`,
    `- 原 PR：${input.row.sourcePrUrl}`,
    `- 原合并提交（squash）：\`${input.row.sourceMergedSha}\``,
    `- 发起回滚账号：${input.requesterLabel}`,
    `- 回滚目标分支：\`${input.row.sourceBaseBranch}\``,
  ];
  if (input.completeness === 'partial') {
    lines.push(
      `- 完整性：仅部分撤销。反向应用后仍未恢复的原文件：${(input.conflicts ?? [])
        .slice(0, 40)
        .map((path) => `\`${path}\``)
        .join('、')}`,
    );
  }
  lines.push(
    '',
    '回滚 PR 与普通 PR 走同一套 CI、SHA 绑定、审批与机器人合并流程；只有本 PR 实际合入后才把原 PR 标记为「已回滚」。',
    '代码回滚只承诺撤销代码改动；数据库迁移与部署的恢复方式见 MoYu 运行手册的「回滚与恢复」一节。',
  );
  return lines.join('\n');
}

function conflictBranchFor(revertBranch: string, rollbackId: string): string {
  // GitHub creates `revert-<n>-<base>`; the conflict branch keeps that readable
  // identity so the two PRs are obviously the same restore, and adds the rollback
  // request id so distinct attempts can never collide on one ref.
  return `${revertBranch}-conflict-${rollbackId.slice(0, 8)}`;
}

/**
 * Creates the rollback PR for one claimed request.
 *
 * The order matters:
 * 1. read the current target tip (the base of the reverse application),
 * 2. ask GitHub for its own revert — this is a real git merge and succeeds for
 *    the clean case, which is the normal path a member sees;
 * 3. if GitHub refuses with a conflict, build a conservative three-way branch
 *    that keeps every later commit, record the remaining conflicted paths as
 *    「需要处理冲突」 and hand them to Superagent for assistance.
 */
async function createRollback(
  dependencies: RollbackServiceDependencies,
  publisher: GitHubRollbackPublisher,
  context: RollbackContext,
  logger: FastifyBaseLogger,
): Promise<void> {
  const { database } = dependencies;
  const { row, publication, repository } = context;
  const requester = await ownerAccount(database, row.requestedBy);
  const requesterLabel = requester?.loginName ?? requester?.displayName ?? '成员';

  const baseTip = await publisher.getBranchTip(repository.fullName, row.sourceBaseBranch);
  if (!baseTip) {
    await markRollback(database, row.id, context.leaseToken, {
      state: 'failed',
      message: `目标分支 ${row.sourceBaseBranch} 不存在；无法回滚。`,
    });
    return;
  }

  // Record the base commit before touching GitHub, so a retried attempt reports
  // the same starting point and the member can see what the reverse application
  // was applied to.
  await markRollback(database, row.id, context.leaseToken, {
    state: 'creating',
    baseCommit: baseTip.sha,
    message: '正在创建回滚 PR。',
  });

  const title = `Revert "PR #${row.sourcePrNumber}"（MoYu 回滚）`;

  // A previous attempt may have created GitHub's revert PR but lost the response
  // (timeout, crash). Adopting that PR is the only way to keep "one rollback per
  // source merge": calling the revert mutation again would open a second one.
  const expectedBranch = `${REVERT_BRANCH_PREFIX}${row.sourcePrNumber}-${row.sourceBaseBranch.replaceAll('/', '-')}`;
  const adopted = row.branch
    ? null
    : await publisher.findPullRequestByHead(repository.fullName, expectedBranch);
  if (adopted) {
    let adoptedCompleteness: {
      completeness: 'complete' | 'partial' | 'unknown';
      missingFiles: string[];
      unverifiedFiles: string[];
      evidence: 'complete' | 'partial' | 'missing';
      headSha: string;
    } = {
      completeness: 'unknown',
      missingFiles: [],
      unverifiedFiles: [],
      evidence: 'missing',
      headSha: adopted.headSha,
    };
    if (adopted.headSha) {
      try {
        adoptedCompleteness = await measureCompleteness(
          publisher,
          repository,
          row,
          baseTip.sha,
          adopted.headSha,
        );
      } catch {
        adoptedCompleteness = {
          completeness: 'unknown',
          missingFiles: [],
          unverifiedFiles: [],
          evidence: 'missing',
          headSha: adopted.headSha,
        };
      }
    }
    await recordCreatedPullRequest(database, context, {
      prId: adopted.id,
      prNumber: adopted.number,
      prUrl: adopted.url,
      prHeadSha: adopted.headSha,
      prTitle: title,
      branch: expectedBranch,
      completeness: adoptedCompleteness.completeness,
      completenessHeadSha: adoptedCompleteness.headSha,
      missingFiles: adoptedCompleteness.missingFiles,
      unverifiedFiles: adoptedCompleteness.unverifiedFiles,
      evidence: adoptedCompleteness.evidence,
      response: { revert: 'adopted', completeness: adoptedCompleteness.completeness },
    });
    logger.info(
      {
        event: 'publication.rollback_adopted',
        publicationId: publication.id,
        rollbackPrNumber: adopted.number,
      },
      'adopted the rollback PR left by an interrupted attempt',
    );
    return;
  }

  let created;
  try {
    created = await publisher.revertPullRequest(repository.fullName, row.sourcePrNumber, {
      title,
      body: rollbackBody({
        row,
        requesterLabel,
        sourceTitle: publication.issueTitle,
      }),
    });
  } catch (error) {
    if (isRevertConflict(error)) {
      await createConflictBranch(dependencies, publisher, context, baseTip.sha, logger, error);
      return;
    }
    return handleCreationFailure(database, context, error);
  }

  // GitHub's own revert is the normal path; still measure what it restored so the
  // member sees a real completeness statement instead of an unexplained blank.
  let cleanCompleteness: {
    completeness: 'complete' | 'partial' | 'unknown';
    missingFiles: string[];
    unverifiedFiles: string[];
    evidence: 'complete' | 'partial' | 'missing';
    headSha: string;
  } = {
    completeness: 'unknown',
    missingFiles: [],
    unverifiedFiles: [],
    evidence: 'missing',
    headSha: created.headSha,
  };
  if (created.headSha) {
    try {
      cleanCompleteness = await measureCompleteness(
        publisher,
        repository,
        row,
        baseTip.sha,
        created.headSha,
      );
    } catch {
      cleanCompleteness = {
        completeness: 'unknown',
        missingFiles: [],
        unverifiedFiles: [],
        evidence: 'missing',
        headSha: created.headSha,
      };
    }
  }

  await recordCreatedPullRequest(database, context, {
    prId: created.id,
    prNumber: created.number,
    prUrl: created.url,
    prHeadSha: created.headSha,
    prTitle: title,
    branch: created.headRefName ?? expectedBranch,
    completeness: cleanCompleteness.completeness,
    completenessHeadSha: cleanCompleteness.headSha,
    missingFiles: cleanCompleteness.missingFiles,
    unverifiedFiles: cleanCompleteness.unverifiedFiles,
    evidence: cleanCompleteness.evidence,
    response: {
      revert: 'github',
      headRefName: created.headRefName ?? expectedBranch,
      completeness: cleanCompleteness.completeness,
    },
  });
  logger.info(
    {
      event: 'publication.rollback_created',
      publicationId: publication.id,
      sourcePrNumber: row.sourcePrNumber,
      rollbackPrNumber: created.number,
    },
    'member-requested rollback PR created',
  );
}

async function handleCreationFailure(
  database: Database,
  context: RollbackContext,
  error: unknown,
): Promise<void> {
  const retryable = error instanceof GitHubPublishError ? error.options.retryable : false;
  if (retryable && context.row.attempts < ROLLBACK_MAX_ATTEMPTS) {
    await markRollback(database, context.row.id, context.leaseToken, {
      state: 'pending',
      message: `创建回滚 PR 暂未确认（第 ${context.row.attempts} 次），稍后核对：${rollbackError(error)}`,
    });
    return;
  }
  await markRollback(database, context.row.id, context.leaseToken, {
    state: 'failed',
    message: `创建回滚 PR 失败：${rollbackError(error)}`,
  });
}

/**
 * Measures whether the rollback branch really restored what the source PR changed
 * on `rollbackHeadSha`, and nothing else.
 *
 * Two independent checks, both bound to this head:
 *
 * 1. For every path the source PR touched, the head must equal the correct
 *    reverse application. Content alone is not enough — an executable-bit-only
 *    change has identical bytes — so the git tree entries (mode/type/object id)
 *    are read too, which also covers binary paths by object identity.
 * 2. The head must not change any path outside that set. Otherwise a rollback
 *    that correctly restores `a.ts` while also reverting `b.ts` (or that inherited
 *    stray commits from a reused branch) would look complete.
 *
 * Anything unreadable stays `unknown`, and `unknown` blocks the robot merge the
 * same way `partial` does.
 */
async function measureCompleteness(
  publisher: GitHubRollbackPublisher,
  repository: Repository,
  row: RollbackRequest,
  /** The target tip the reverse application started from (the `ours` side). */
  baseCommit: string | null,
  rollbackHeadSha: string,
): Promise<{
  completeness: 'complete' | 'partial' | 'unknown';
  missingFiles: string[];
  unverifiedFiles: string[];
  /** `missing` means the whole measurement could not run, not that a file is absent. */
  evidence: 'complete' | 'partial' | 'missing';
  headSha: string;
}> {
  const unreadable = {
    completeness: 'unknown' as const,
    missingFiles: [],
    unverifiedFiles: [],
    evidence: 'missing' as const,
    headSha: rollbackHeadSha,
  };
  const squash = await publisher.getCommit(repository.fullName, row.sourceMergedSha);
  const parentSha = squash.parents[0];
  if (!parentSha) return unreadable;
  const parent = await publisher.getCommit(repository.fullName, parentSha);
  const comparison = await publisher.compareCommits(
    repository.fullName,
    parent.sha,
    row.sourceMergedSha,
  );
  if (comparison.truncated) return unreadable;

  const tipSha = baseCommit;
  if (!tipSha) return unreadable;

  // The tree entries are the authority for mode, type and binary identity.
  const [preTree, postTree, tipTree, headTree] = await Promise.all([
    publisher.getTree(repository.fullName, parent.treeSha),
    publisher.getTree(repository.fullName, squash.treeSha),
    publisher.getTree(repository.fullName, tipSha),
    publisher.getTree(repository.fullName, rollbackHeadSha),
  ]);
  if (preTree.truncated || postTree.truncated || tipTree.truncated || headTree.truncated) {
    return unreadable;
  }
  const preEntries = treeMap(preTree.entries);
  const postEntries = treeMap(postTree.entries);
  const tipEntries = treeMap(tipTree.entries);
  const headEntries = treeMap(headTree.entries);

  const readAt = async (ref: string, path: string): Promise<string | null | undefined> => {
    try {
      const file = await publisher.getFileContent(repository.fullName, path, ref);
      if (!file) return null;
      // GitHub wraps base64 content at 60 characters; normalise before decoding.
      if (file.encoding === 'base64') {
        return Buffer.from(file.content.replace(/\s+/g, ''), 'base64').toString('utf8');
      }
      return file.content;
    } catch {
      // `undefined` means "could not read", which is different from "absent".
      return undefined;
    }
  };
  const entryAt = (map: TreeMap, path: string): PathEntry | null => {
    const entry = map.get(path);
    return entry ? { sha: entry.sha, mode: entry.mode, type: entry.type } : null;
  };

  // `unreadable` marks a verdict that is `unknown` because the content could not be
  // read, as opposed to a genuine conflict that no line count can settle.
  const verdicts: Array<{ path: string; verdict: PathVerdict; unreadable?: boolean }> = [];

  // 1. Every path the source PR touched, judged on content *and* tree entry.
  const sourcePaths = new Set<string>();
  for (const file of comparison.files) {
    sourcePaths.add(file.filename);
    if (file.previousFilename) sourcePaths.add(file.previousFilename);
  }
  for (const path of sourcePaths) {
    const [pre, post, tip, head] = await Promise.all([
      readAt(parent.sha, path),
      readAt(row.sourceMergedSha, path),
      readAt(tipSha, path),
      readAt(rollbackHeadSha, path),
    ]);
    if (pre === undefined || post === undefined || tip === undefined || head === undefined) {
      // A read failure, not a judgement: mark it so the conflict-clearing logic can
      // tell "we could not look" apart from "a person must decide".
      verdicts.push({ path, verdict: 'unknown', unreadable: true });
      continue;
    }
    verdicts.push({
      path,
      verdict: judgeRestored({
        pre,
        post,
        tip,
        head,
        entries: {
          pre: entryAt(preEntries, path),
          post: entryAt(postEntries, path),
          tip: entryAt(tipEntries, path),
          head: entryAt(headEntries, path),
        },
      }),
    });
  }

  // 2. Nothing outside that set may change between the tip and the head. A
  //    rollback that also rewrites an unrelated file is not a rollback of this PR.
  //
  //    GitHub's recursive tree also lists `type=tree` directory entries, and a
  //    directory's object id changes whenever any file below it changes. Those
  //    entries are derived, not content: judging them would reject every rollback
  //    inside a subdirectory. Only leaf entries (blobs, gitlinks, symlinks) count.
  const outsidePaths = new Set<string>();
  for (const map of [tipEntries, headEntries]) {
    for (const [path, entry] of map) {
      if (sourcePaths.has(path)) continue;
      // Directories are derived from their contents, not content themselves.
      if (entry.type === 'tree') continue;
      outsidePaths.add(path);
    }
  }
  for (const path of outsidePaths) {
    const before = tipEntries.get(path);
    const after = headEntries.get(path);
    const same =
      (before === undefined && after === undefined) ||
      (before !== undefined &&
        after !== undefined &&
        before.sha === after.sha &&
        before.mode === after.mode &&
        before.type === after.type);
    if (same) continue;
    // A directory that only changed because a source path below it changed is
    // expected; a leaf change is not.
    if (before?.type === 'tree' || after?.type === 'tree') continue;
    // Report it as an unexpected change, not as a missing source file: the
    // distinction tells the member which kind of defect to fix.
    verdicts.push({ path, verdict: 'not-restored' });
  }

  const summary = summarizeVerdicts(verdicts);
  return { ...summary, headSha: rollbackHeadSha };
}

async function recordCreatedPullRequest(
  database: Database,
  context: RollbackContext,
  input: {
    prId: number;
    prNumber: number;
    prUrl: string;
    prHeadSha: string;
    prTitle: string;
    branch: string | null;
    response: unknown;
    conflictFiles?: string[];
    missingFiles?: string[];
    unverifiedFiles?: string[];
    /** `complete` | `partial` | `missing`: coverage of the measurement just taken. */
    evidence?: string | null;
    completeness?: string;
    /** The head the measurement belongs to; required whenever completeness is set. */
    completenessHeadSha?: string;
  },
): Promise<void> {
  const [updated] = await database
    .update(rollbackRequests)
    .set({
      state: 'open',
      branch: input.branch,
      prId: input.prId,
      prNumber: input.prNumber,
      prUrl: input.prUrl,
      prHeadSha: input.prHeadSha,
      prTitle: input.prTitle,
      prState: 'open',
      conflictFiles: input.conflictFiles ?? [],
      // Remember the head this conflict was first observed at, so clearing it can
      // require a genuinely different head (see reconcileOpenRollback).
      conflictHeadSha:
        (input.conflictFiles ?? []).length > 0
          ? (input.completenessHeadSha ?? input.prHeadSha)
          : null,
      missingFiles: input.missingFiles ?? [],
      unverifiedFiles: input.unverifiedFiles ?? [],
      evidence: input.evidence ?? null,
      completeness: input.completeness ?? 'unknown',
      // The measurement only counts for the head it was taken on. An `unknown`
      // result is still bound: it proves we looked at this head and could not
      // verify it, which the merge gate must treat as "blocked", not "never run".
      completenessHeadSha: input.completenessHeadSha ?? input.prHeadSha,
      completenessCheckedAt: input.completeness ? new Date() : null,
      message: null,
      response: input.response,
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(rollbackRequests.id, context.row.id),
        eq(rollbackRequests.leaseToken, context.leaseToken),
        sql`${rollbackRequests.state} in ('pending', 'creating', 'conflict', 'open')`,
      ),
    )
    .returning();
  if (!updated) return;
  await syncRollbackProjection(database, context.publication, updated);
}

/**
 * Builds a reviewable conflict branch. It never pretends the revert is clean:
 * the resulting PR body and the row's `conflict_files` name exactly what is left,
 * and the member sees 「需要处理冲突」 until the branch is corrected.
 */
async function createConflictBranch(
  dependencies: RollbackServiceDependencies,
  publisher: GitHubRollbackPublisher,
  context: RollbackContext,
  baseSha: string,
  logger: FastifyBaseLogger,
  cause: unknown,
): Promise<void> {
  const { database } = dependencies;
  const { row, publication, repository } = context;
  const baseCommit = await publisher.getCommit(repository.fullName, baseSha);
  const squash = await publisher.getCommit(repository.fullName, row.sourceMergedSha);
  if (squash.parents.length !== 1) {
    await markRollback(database, row.id, context.leaseToken, {
      state: 'failed',
      message: `原合并提交 ${row.sourceMergedSha.slice(0, 7)} 不是单父提交；无法推导反向应用。`,
    });
    return;
  }
  const parent = await publisher.getCommit(repository.fullName, squash.parents[0]!);

  // The trees API takes a tree SHA. Passing the commit SHA happens to resolve on
  // GitHub today, but the tree id from each commit is the documented input.
  const [oursTree, baseTree_, theirsTree] = await Promise.all([
    publisher.getTree(repository.fullName, baseCommit.treeSha),
    publisher.getTree(repository.fullName, squash.treeSha),
    publisher.getTree(repository.fullName, parent.treeSha),
  ]);
  if (oursTree.truncated || baseTree_.truncated || theirsTree.truncated) {
    await markRollback(database, row.id, context.leaseToken, {
      state: 'failed',
      message: '目标仓库树过大，GitHub 未能完整返回；为避免丢失改动，未创建回滚分支。',
    });
    return;
  }

  const merged = mergeTrees(
    treeMap(baseTree_.entries),
    treeMap(oursTree.entries),
    treeMap(theirsTree.entries),
  );

  // Build the tree with explicit writes and deletions on top of the tip.
  const baseEntries = treeMap(oursTree.entries);
  const changed = merged.entries.filter((entry) => {
    const current = baseEntries.get(entry.path);
    return !current || current.sha !== entry.sha || current.mode !== entry.mode;
  });
  const deleted = [...baseEntries.keys()].filter(
    (path) => !merged.entries.some((e) => e.path === path),
  );
  if (changed.length === 0 && deleted.length === 0 && merged.conflicts.length === 0) {
    // Nothing to restore at all: the PR's changes are already gone from the
    // target branch, so there is no rollback to review.
    await markRollback(database, row.id, context.leaseToken, {
      state: 'failed',
      message: '反向应用没有产生任何改动（原 PR 的改动可能已被后续提交撤销）。',
    });
    return;
  }
  // Every conflicted path keeps the current tip version, so a pure conflict can
  // leave nothing to write. GitHub rejects an empty tree array ("Invalid tree
  // info"), so reuse the tip tree verbatim and still open a reviewable PR.
  const treeEntries = [
    ...changed.map((entry) => ({
      path: entry.path,
      mode: entry.mode,
      type: entry.type,
      sha: entry.sha,
    })),
    ...deleted.map((path) => {
      const entry = baseEntries.get(path)!;
      return { path, mode: entry.mode, type: entry.type, sha: null as string | null };
    }),
  ];
  const treeSha =
    treeEntries.length === 0
      ? baseCommit.treeSha
      : await publisher.createTree(repository.fullName, baseCommit.treeSha, treeEntries);
  const commitSha = await publisher.createCommit(repository.fullName, {
    message: `Revert "PR #${row.sourcePrNumber}" (conflict-assisted reverse application)\n\nThis reverts squash commit ${row.sourceMergedSha}. Later commits on ${row.sourceBaseBranch} are preserved; conflicted paths remain for review.`,
    tree: treeSha,
    parents: [baseSha],
    author: authorOf(publisher.label),
  });

  const requester = await ownerAccount(database, row.requestedBy);
  // The branch name carries the rollback request id, so two different rollback
  // attempts (or a pre-existing branch from anything else) can never share a ref.
  // The readable prefix keeps the PR understandable in GitHub's UI.
  const branch = conflictBranchFor(
    `${REVERT_BRANCH_PREFIX}${row.sourcePrNumber}-${row.sourceBaseBranch.replaceAll('/', '-')}`,
    row.id,
  );
  let branchHead = commitSha;
  const branchCreated = await publisher.createBranch(repository.fullName, branch, commitSha);
  if (!branchCreated) {
    // The ref already exists. Only this rollback request may own it, and only when
    // it is exactly the commit this attempt made (an interrupted retry). Any other
    // tip — a member's conflict-resolution commit, or a stranger's branch — is
    // never overwritten: reuse that tip and let the member review it.
    const existing = await publisher.getBranchTip(repository.fullName, branch);
    if (!existing) {
      await markRollback(database, row.id, context.leaseToken, {
        state: 'failed',
        message: `回滚分支 ${branch} 已存在但无法读取其 tip；为避免覆盖他人提交，未改动该分支。`,
      });
      return;
    }
    if (existing.sha === row.baseCommit) {
      // Our own earlier attempt wrote only the base commit and never finished.
      await publisher.updateBranch(repository.fullName, branch, commitSha, { force: false });
    } else if (existing.sha !== commitSha) {
      // Someone (or a previous attempt that already pushed a fix) moved the
      // branch. Keep their commits; the PR below points at the existing tip.
      branchHead = existing.sha;
      logger.warn(
        {
          event: 'publication.rollback_branch_reused',
          publicationId: publication.id,
          branch,
          tip: existing.sha,
        },
        'reused an existing rollback branch without overwriting its commits',
      );
    }
  }

  // Measure what the branch head actually restores, bound to that exact head.
  const completeness = await measureCompleteness(publisher, repository, row, baseSha, branchHead);

  const conflictTitle = `Revert "PR #${row.sourcePrNumber}"（MoYu 回滚，需要处理冲突）`;
  const created = await publisher.createPullRequest(repository.fullName, {
    title: conflictTitle,
    body: rollbackBody({
      row,
      requesterLabel: requester?.loginName ?? requester?.displayName ?? '成员',
      sourceTitle: publication.issueTitle,
      completeness: completeness.completeness,
      conflicts: merged.conflicts.map((conflict) => conflict.path),
    }),
    head: branch,
    base: row.sourceBaseBranch,
  });

  await recordCreatedPullRequest(database, context, {
    prId: created.id,
    prNumber: created.number,
    prUrl: created.url,
    prHeadSha: created.headSha,
    prTitle: conflictTitle,
    branch,
    response: {
      revert: 'conflict-assisted',
      cause: rollbackError(cause),
      conflictingPaths: merged.conflicts.map((conflict) => conflict.path),
    },
    conflictFiles: merged.conflicts.map((conflict) => conflict.path),
    missingFiles: completeness.missingFiles,
    unverifiedFiles: completeness.unverifiedFiles,
    evidence: completeness.evidence,
    completeness: completeness.completeness,
  });
  // The conflict is the member-visible state until the branch is corrected.
  const [updated] = await database
    .update(rollbackRequests)
    .set({
      state: 'conflict',
      message:
        merged.conflicts.length > 0
          ? `需要处理冲突：${merged.conflicts.length} 个文件与后续提交重叠。回滚分支已保留后续提交；请由 Superagent 协助解决后重新审查。`
          : '反向应用已完成，但未能证明完整撤销原改动；请审查回滚 PR。',
      updatedAt: new Date(),
    })
    .where(eq(rollbackRequests.id, row.id))
    .returning();
  if (updated) await syncRollbackProjection(database, publication, updated);
  logger.info(
    {
      event: 'publication.rollback_conflict',
      publicationId: publication.id,
      rollbackPrNumber: created.number,
      conflicts: merged.conflicts.length,
    },
    'rollback branch created with conflicts for assisted resolution',
  );
}

/**
 * Re-reads the rollback PR and converges the row on GitHub's truth. Used for
 * every worker tick of an existing rollback, so a PR closed by a person or merged
 * by the bot from another path is reflected without guessing.
 */
async function reconcileOpenRollback(
  dependencies: RollbackServiceDependencies,
  publisher: GitHubRollbackPublisher,
  context: RollbackContext,
): Promise<void> {
  const { database } = dependencies;
  const { row } = context;
  if (row.prNumber === null) {
    await markRollback(database, row.id, context.leaseToken, {
      state: 'pending',
      message: '回滚 PR 尚未记录；稍后重新创建。',
    });
    return;
  }
  let detail: GitHubPullRequestDetail;
  try {
    detail = await publisher.getPullRequestDetail(context.repository.fullName, row.prNumber);
  } catch (error) {
    await markRollback(database, row.id, context.leaseToken, {
      state: 'pending',
      message: `读取回滚 PR 状态失败，稍后重试：${rollbackError(error)}`,
    });
    return;
  }

  // Head changes invalidate the previous measurement. Re-measure every time the
  // stored head differs from the live one, so a complete version replaced by an
  // incomplete one cannot keep its green result (and a fixed version cannot stay
  // blocked by a stale partial).
  const headMoved = row.prHeadSha !== detail.headSha;
  const patch: Parameters<typeof markRollback>[3] = {
    prHeadSha: detail.headSha,
    prState: detail.state,
  };
  // Re-measure when the head moved, when no result is bound to it, or when the
  // previous attempt could not prove the restore. The last case must retry:
  // otherwise a transient read failure would block the rollback forever.
  const staleUnproven =
    row.completeness !== 'complete' &&
    (row.completenessCheckedAt === null ||
      Date.now() - row.completenessCheckedAt.getTime() > ROLLBACK_COMPLETENESS_RETRY_MS);
  if (headMoved || row.completenessHeadSha !== detail.headSha || staleUnproven) {
    try {
      const measured = await measureCompleteness(
        publisher,
        context.repository,
        row,
        row.baseCommit,
        detail.headSha,
      );
      patch.completeness = measured.completeness;
      patch.completenessHeadSha = measured.headSha;
      patch.completenessCheckedAt = new Date();
      patch.missingFiles = measured.missingFiles;
      patch.unverifiedFiles = measured.unverifiedFiles;
      patch.evidence = measured.evidence;
      // A conflict is a *historical* observation: "when we tried the reverse
      // application at head X, these paths overlapped later commits". It is not a
      // judgement about the current head, and it must not gate merging -- the real
      // conflict gate is GitHub's mergeability, read fresh for the head an
      // administrator authorises. So a new head simply clears the record; whether
      // the resolution is right is the administrator's review, and the automated
      // verdict stays advisory.
      const conflictedAt = row.conflictHeadSha ?? null;
      const headIsNewer = conflictedAt === null || conflictedAt !== detail.headSha;
      if (headIsNewer) {
        patch.conflictFiles = [];
        patch.conflictHeadSha = null;
        // The conflict message described a state that no longer holds.
        if (row.state === 'conflict') patch.message = null;
      }
    } catch (error) {
      // Could not measure: bind the head and record that no evidence was read. The
      // result is advisory, so this does not by itself block an administrator.
      patch.completeness = 'unknown';
      patch.completenessHeadSha = detail.headSha;
      patch.completenessCheckedAt = new Date();
      patch.missingFiles = [];
      patch.unverifiedFiles = [];
      // The call itself failed, so nothing was read at all.
      patch.evidence = 'missing';
      patch.message = `无法完成自动核对（证据缺失，仅供参考）：${rollbackError(error)}`;
    }
  }
  if (detail.state === 'merged') {
    const mergedSha = detail.mergeCommitSha;
    // Only a real merge of the rollback PR marks the source PR rolled back. A
    // merge we cannot attribute to a squash commit stays unresolved instead of
    // claiming success.
    if (!mergedSha) {
      patch.state = 'open';
      patch.message = '回滚 PR 已合入，但还无法读取实际合并提交；稍后核对。';
      await markRollback(database, row.id, context.leaseToken, patch);
      return;
    }
    patch.state = 'merged';
    patch.mergedSha = mergedSha;
    patch.mergedAt = detail.mergedAt ? new Date(detail.mergedAt) : new Date();
    patch.message = null;
  } else if (detail.state === 'closed') {
    patch.state = 'closed';
    patch.message = '回滚 PR 已关闭且未合入；历史保留，可重新发起回滚。';
  } else {
    // Stay in the conflict state only while a conflicted path is still unresolved
    // on the head a member would merge.
    const stillConflicted = (patch.conflictFiles ?? row.conflictFiles).length > 0;
    patch.state = row.state === 'conflict' && stillConflicted ? 'conflict' : 'open';
  }
  const updated = await markRollback(database, row.id, context.leaseToken, {
    ...patch,
    leaseToken: null,
    leaseExpiresAt: null,
  });
  if (!updated) return;
  const [current] = await database
    .select()
    .from(rollbackRequests)
    .where(eq(rollbackRequests.id, row.id))
    .limit(1);
  if (current) await syncRollbackProjection(database, context.publication, current);
  if (patch.state === 'merged') {
    await linkRollbackPullRequest(database, current ?? row);
  }
}

/** Registers the rollback PR as a published remote object of the same task. */
async function linkRollbackPullRequest(database: Database, row: RollbackRequest): Promise<void> {
  if (row.prNumber === null || row.prUrl === null) return;
  const [link] = await database
    .select()
    .from(publishedTaskLinks)
    .where(
      and(
        eq(publishedTaskLinks.repositoryId, row.repositoryId),
        eq(publishedTaskLinks.kind, 'pull_request'),
        eq(publishedTaskLinks.remoteNumber, row.sourcePrNumber),
      ),
    )
    .limit(1);
  if (!link) return;
  await database
    .insert(publishedTaskLinks)
    .values({
      organizationId: row.organizationId,
      repositoryId: row.repositoryId,
      conversationId: link.conversationId,
      taskId: link.taskId,
      kind: 'pull_request',
      remoteId: row.prId,
      remoteNumber: row.prNumber,
      url: row.prUrl,
      headSha: row.prHeadSha,
      authorLogin: null,
      authorId: null,
    })
    .onConflictDoNothing();
}

async function claimRollback(
  database: Database,
  logger: FastifyBaseLogger,
): Promise<RollbackContext | null> {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - ROLLBACK_RETRY_INTERVAL_MS);
  const candidates = await database
    .select({ row: rollbackRequests })
    .from(rollbackRequests)
    .where(
      sql`(
        (${rollbackRequests.state} = 'pending' AND (${rollbackRequests.attempts} = 0 OR ${rollbackRequests.updatedAt} < ${staleBefore}))
        OR (${rollbackRequests.state} = 'creating' AND (${rollbackRequests.leaseExpiresAt} IS NULL OR ${rollbackRequests.leaseExpiresAt} < ${now}))
        OR (${rollbackRequests.state} IN ('conflict', 'open')
            AND (${rollbackRequests.leaseExpiresAt} IS NULL OR ${rollbackRequests.leaseExpiresAt} < ${now})
            AND ${rollbackRequests.updatedAt} < ${staleBefore})
      )`,
    )
    .orderBy(asc(rollbackRequests.updatedAt), asc(rollbackRequests.id))
    .limit(1);
  const candidate = candidates[0]?.row;
  if (!candidate) return null;

  const leaseToken = randomUUID();
  const leaseExpiresAt = new Date(now.getTime() + ROLLBACK_LEASE_MS);
  const [claimed] = await database
    .update(rollbackRequests)
    .set({
      attempts: sql`${rollbackRequests.attempts} + 1`,
      leaseToken,
      leaseExpiresAt,
      updatedAt: now,
      ...(candidate.state === 'pending' ? { state: 'creating' as const } : {}),
    })
    .where(
      and(
        eq(rollbackRequests.id, candidate.id),
        sql`(
          (${rollbackRequests.state} = 'pending' AND (${rollbackRequests.attempts} = 0 OR ${rollbackRequests.updatedAt} < ${staleBefore}))
          OR (${rollbackRequests.state} = 'creating' AND (${rollbackRequests.leaseExpiresAt} IS NULL OR ${rollbackRequests.leaseExpiresAt} < ${now}))
          OR (${rollbackRequests.state} IN ('conflict', 'open')
              AND (${rollbackRequests.leaseExpiresAt} IS NULL OR ${rollbackRequests.leaseExpiresAt} < ${now})
              AND ${rollbackRequests.updatedAt} < ${staleBefore})
        )`,
      ),
    )
    .returning();
  if (!claimed) {
    logger.debug({ event: 'publication.rollback_claim_raced' }, 'rollback claim raced');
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
    await markRollback(database, claimed.id, leaseToken, {
      state: 'failed',
      message: '发布记录或目标仓库不存在；回滚未创建。',
    });
    return null;
  }
  return { row: claimed, publication, repository, leaseToken };
}

/**
 * Advances every claimable rollback once. Creation goes through GitHub's own
 * revert first; reconciliation only reads state. Nothing in this loop re-merges
 * a PR — that stays the stage-4 worker's job.
 */
export async function processRollbackOperations(
  dependencies: RollbackServiceDependencies,
  logger: FastifyBaseLogger,
): Promise<number> {
  const publisher = asRollbackPublisher(dependencies.publisher);
  if (!publisher) return 0;
  let processed = 0;
  for (let index = 0; index < ROLLBACK_BATCH; index += 1) {
    const context = await claimRollback(dependencies.database, logger);
    if (!context) break;
    try {
      if (context.row.state === 'pending' && context.row.prNumber === null) {
        await createRollback(dependencies, publisher, context, logger);
      } else if (context.row.state === 'creating' && context.row.prNumber === null) {
        // A crash may have left a rollback PR behind; GitHub's revert is not
        // re-issued blindly. Look for the branch/PR identity first.
        await createRollback(dependencies, publisher, context, logger);
      } else {
        await reconcileOpenRollback(dependencies, publisher, context);
      }
      processed += 1;
    } catch (error) {
      logger.warn(
        {
          err: error,
          event: 'publication.rollback_worker_failed',
          rollbackId: context.row.id,
        },
        'rollback worker iteration failed',
      );
      await markRollback(dependencies.database, context.row.id, context.leaseToken, {
        state: 'pending',
        message: `回滚处理失败，稍后核对：${rollbackError(error)}`,
      });
      processed += 1;
    }
  }
  return processed;
}

/**
 * Asks Superagent to resolve the conflicts on the rollback branch. The request
 * creates a private follow-up task on the same repository (base branch = the
 * rollback PR's head branch), so the work goes through the normal task lifecycle:
 * members review the new head, and the rollback PR's own CI/approval gate still
 * decides whether it may merge.
 *
 * The task is private to the repository's shared runtime, exactly like a published
 * task, and it never changes the source PR's audit fields.
 */
export async function requestConflictResolution(
  dependencies: RollbackServiceDependencies,
  auth: AuthContext,
  organizationId: string,
  publicationId: string,
  rollbackId: string,
): Promise<RollbackData> {
  const { database } = dependencies;
  await requireOrganizationMember(database, organizationId, auth.owner.id);
  const { publication, repository } = await loadRow(database, organizationId, publicationId);
  const [rollback] = await database
    .select()
    .from(rollbackRequests)
    .where(
      and(eq(rollbackRequests.id, rollbackId), eq(rollbackRequests.publicationId, publication.id)),
    )
    .limit(1);
  if (!rollback) throw ApiProblem.notFound('Rollback request not found');
  if (!rollback.branch || rollback.prNumber === null) {
    throw ApiProblem.conflict('回滚分支尚未创建完成；请等待回滚 PR 创建后再请求协助。');
  }
  if (rollback.state !== 'conflict') {
    throw ApiProblem.conflict(
      rollback.state === 'merged'
        ? '该回滚 PR 已合入，不需要再解决冲突。'
        : '回滚 PR 当前没有待解决的冲突。',
    );
  }
  if (rollback.resolutionTaskId) {
    // Idempotent: asking twice returns the same task instead of starting two.
    return loadRollbackData(dependencies, organizationId, rollback.id, true);
  }

  const requester = await ownerAccount(database, rollback.requestedBy);
  const ownerLabel = requester?.loginName ?? requester?.displayName ?? '成员';
  const now = new Date();
  const [updated] = await database.transaction(async (transaction) => {
    const [conversation] = await transaction
      .insert(conversations)
      .values({
        ownerId: auth.owner.id,
        repositoryId: repository.id,
        mode: 'work',
        executionMode: 'execute',
        source: 'github',
        externalKey: `rollback-conflict:${rollback.id}`,
        externalUrl: rollback.prUrl,
        baseBranch: rollback.branch!,
        title: `解决回滚 #${rollback.sourcePrNumber} 的冲突`,
      })
      .returning();
    if (!conversation) throw new Error('conversation insert returned no row');
    const [task] = await transaction
      .insert(taskLinks)
      .values({
        conversationId: conversation.id,
        repositoryId: repository.id,
        state: 'pending_admission',
        baseBranch: rollback.branch!,
        executionMode: 'execute',
      })
      .returning();
    if (!task) throw new Error('task insert returned no row');
    const body = [
      `请在回滚分支 \`${rollback.branch}\` 上解决回滚 PR #${rollback.prNumber} 的冲突。`,
      '',
      `- 原 PR：${rollback.sourcePrUrl}`,
      `- 原合并提交（squash）：\`${rollback.sourceMergedSha}\``,
      `- 需要处理冲突的文件：${(rollback.conflictFiles ?? []).map((path) => `\`${path}\``).join('、') || '见回滚 PR 差异'}`,
      '',
      '要求：只撤销原 PR 的改动，保留目标分支上后续提交的改动；不得吞掉他人的后续修改。',
      '解决后在回滚分支推送新的提交，让成员重新审查回滚 PR 的新版本。',
      '代码回滚只承诺撤销代码改动；如果原 PR 涉及数据库迁移或部署，请单独说明未自动回退的部分。',
      `发起协助账号：${ownerLabel}`,
    ].join('\n');
    const [message] = await transaction
      .insert(messages)
      .values({
        conversationId: conversation.id,
        direction: 'inbound',
        kind: 'user',
        clientMessageId: `rollback-conflict:${rollback.id}`,
        body,
        source: 'web',
      })
      .returning();
    if (!message) throw new Error('message insert returned no row');
    await transaction.insert(deliveries).values({
      messageId: message.id,
      upstreamTriggerId: `workspace:${message.id}`,
    });
    const [row] = await transaction
      .update(rollbackRequests)
      .set({
        resolutionConversationId: conversation.id,
        resolutionTaskId: task.id,
        resolutionRequestedBy: auth.owner.id,
        resolutionRequestedAt: now,
        message: '已请求 Superagent 在回滚分支解决冲突；解决后请重新审查新版回滚 PR。',
        updatedAt: now,
      })
      .where(
        and(
          eq(rollbackRequests.id, rollback.id),
          sql`${rollbackRequests.resolutionTaskId} is null`,
        ),
      )
      .returning();
    return [row];
  });
  if (!updated) {
    // Another member asked first; converge on that task.
    return loadRollbackData(dependencies, organizationId, rollback.id, true);
  }
  await syncRollbackProjection(database, publication, updated);
  return loadRollbackData(dependencies, organizationId, rollback.id, false);
}

// ---------------------------------------------------------------------------
// Recovery guide
// ---------------------------------------------------------------------------

const MIGRATION_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/;

/**
 * Derives the recovery note a member needs before merging a rollback PR. Code is
 * what the rollback PR really restores; database migrations and deployment are
 * separate because a code revert cannot undo them. Migration names are read from
 * the repository's commit history, not guessed: if the tree cannot be read, the
 * guide says so instead of promising a clean database rollback.
 */
export async function buildRecoveryGuide(
  dependencies: RollbackServiceDependencies,
  auth: AuthContext,
  organizationId: string,
  publicationId: string,
): Promise<RecoveryGuide> {
  const { database } = dependencies;
  await requireOrganizationMember(database, organizationId, auth.owner.id);
  const { publication, repository } = await loadRow(database, organizationId, publicationId);
  const rows = await rollbackRows(database, publication.id);
  const latest = rows[0] ?? null;
  const publisher = asRollbackPublisher(dependencies.publisher);

  let migrations: string[] = [];
  let known = false;
  const mergedSha = latest?.sourceMergedSha ?? publication.mergedSha;
  if (publisher && mergedSha) {
    try {
      const comparison = await publisher.compareCommits(
        repository.fullName,
        `${mergedSha}^`,
        mergedSha,
      );
      migrations = comparison.files
        .map((file) => file.filename)
        .filter((path) => {
          const name = path.split('/').at(-1) ?? '';
          return path.startsWith('packages/db/migrations/') && MIGRATION_PATTERN.test(name);
        })
        .sort();
      known = true;
    } catch {
      known = false;
    }
  }

  const steps: string[] = [];
  if (latest?.prUrl) {
    steps.push(`审查回滚 PR ${latest.prUrl} 的实际差异，确认它只撤销原改动并保留后续提交。`);
  } else {
    steps.push('先在团队动态中发起回滚；回滚 PR 创建后再核对实际差异。');
  }
  steps.push(
    '回滚 PR 与普通 PR 走同一套 CI、SHA 绑定、审批与机器人合并流程；只有它实际合入后才把原 PR 标记为「已回滚」。',
  );
  steps.push(
    '合并前用 GitHub 的「Files changed」逐项核对；若显示「需要处理冲突」，先让 Superagent 在回滚分支解决冲突，再由成员审查新版。',
  );
  if (latest && latest.completeness === 'partial') {
    steps.push(
      `当前反向应用只恢复了部分内容；仍未恢复的原文件：${(latest.missingFiles ?? []).join('、') || '见回滚 PR 差异'}。`,
    );
  }

  return {
    sourcePrNumber: publication.prNumber ?? 0,
    code: {
      summary:
        '从目标分支当前版本反向应用原 PR 实际落入的 squash 提交；只承诺撤销代码改动，后续提交保留。',
      rollbackPrUrl: latest?.prUrl ?? null,
      branch: latest?.branch ?? null,
      completeness: (latest?.completeness ?? 'unknown') as RecoveryGuide['code']['completeness'],
      steps,
    },
    database: {
      known,
      migrations,
      summary: known
        ? migrations.length === 0
          ? '原 PR 未新增数据库迁移；代码回滚不需要数据库恢复。'
          : `原 PR 新增了 ${migrations.length} 个数据库迁移；代码回滚不会自动撤销它们。`
        : '无法读取原 PR 的迁移文件清单；请人工核对后再决定是否恢复数据库。',
      steps: [
        '先确认原 PR 是否新增或修改了 packages/db/migrations 下的迁移。',
        '需要回退时先停止 API 与 dispatcher，导出受影响的表与新产生的关联记录，再执行对应的 rollback SQL。',
        '不要直接删除迁移账本行来「假装回滚」；按迁移自带的安全检查导出数据后再回退。',
      ],
    },
    deployment: {
      summary: '代码回滚不会自动回退已发布的运行时与部署配置；需要按线上制品版本单独恢复。',
      steps: [
        '核对线上运行的 release 目录与制品 SHA，确认它和原 PR 的关系。',
        '如需回退部署，切回上一个不可变 release 目录（同一组服务指向同一版本），再回读健康检查。',
        '数据库与部署的回退都要在维护窗口执行；先备份并演练恢复，再操作线上。',
      ],
    },
  };
}
