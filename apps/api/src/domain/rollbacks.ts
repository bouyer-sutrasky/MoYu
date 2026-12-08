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
  owners,
  publicationMergeOperations,
  publishedTaskLinks,
  organizationPublications,
  repositories,
  rollbackRequests,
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
  type GitHubPullRequest,
  type GitHubPullRequestDetail,
  type GitHubRollbackPublisher,
} from '../github/publish';
import { ApiProblem } from '../lib/errors';
import { isUniqueViolation } from '../lib/pg';
import { assessMergeEligibility } from './merges';
import { requireOrganizationMember } from './organizations';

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

/**
 * The member-visible state of one rollback. It is built from the persisted row
 * plus the rollback PR's own merge operation (which uses the stage-4 contract
 * unchanged), so the browser renders both PRs in the same language.
 */
interface RollbackReviewFacts {
  eligibility: NonNullable<RollbackSummary['eligibility']> | null;
  /** The rollback PR head these facts describe; the button submits exactly this. */
  headSha: string | null;
  /** First parent of the source squash commit: the tree a merge restores. */
  restoreTargetSha: string | null;
  files: RollbackSummary['files'];
  filesTruncated: boolean;
  /** The head the diff was read at, or null when it could not be pinned to one. */
  diffHeadSha: string | null;
  /** The reviewed head's tree, and whether the target branch moved under it. */
  headTreeSha: string | null;
  baseMoved: boolean;
  permissionsMissing: string[];
  canRequestMerge: boolean;
}

const EMPTY_REVIEW: RollbackReviewFacts = {
  eligibility: null,
  headSha: null,
  restoreTargetSha: null,
  files: [],
  filesTruncated: false,
  diffHeadSha: null,
  headTreeSha: null,
  baseMoved: false,
  permissionsMissing: [],
  canRequestMerge: false,
};

function toSummary(input: {
  row: RollbackRequest;
  requestedBy: { loginName: string | null; displayName: string };
  mergeOperation: PublicationMergeOperation | null;
  mergeOperationRequestedBy: { loginName: string | null; displayName: string } | null;
  mergeOperationSource: { loginName: string | null; displayName: string } | null;
  review?: RollbackReviewFacts;
}): RollbackSummary {
  const { row } = input;
  const review = input.review ?? EMPTY_REVIEW;
  // The rendered version is the one the review actually read, so the diff on screen
  // and the SHA the button submits can never disagree. A stale projection only
  // matters when the live read failed: then there is no diff and no authorisation.
  const renderedHeadSha = review.headSha ?? row.prHeadSha;
  const pullRequest =
    row.prNumber !== null && row.prUrl !== null
      ? {
          id: row.prId,
          number: row.prNumber,
          url: row.prUrl,
          title: row.prTitle,
          headSha: renderedHeadSha,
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
    restoreTargetSha: review.restoreTargetSha ?? row.baseParentSha ?? null,
    diffHeadSha: review.diffHeadSha,
    files: review.files,
    filesTruncated: review.filesTruncated,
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
    eligibility: review.eligibility,
    permissionsMissing: review.permissionsMissing,
    canRequestMerge: review.canRequestMerge,
    message: row.message,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    mergedAt: row.mergedAt?.toISOString() ?? null,
  };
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
      rollbackCompleteness: null,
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
 *
 * The restore target is `base_parent_sha`: the first parent of the source PR's
 * squash commit. Merging this PR restores the whole tree that commit's parent had,
 * so every later change on the target branch is undone with it. That is the
 * contract, and it is what the diff must show.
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
  // The diff is read at the merged PR's head, and the same head is what the button
  // submits and what eligibility is judged against. Presenting one version's diff
  // while authorising another would let an administrator approve changes they
  // never saw, so anything that cannot be pinned to this head is refused instead.
  let files: RollbackSummary['files'] = [];
  let filesTruncated = false;
  let permissionsMissing = [...assessed.missing];
  let diffHeadSha: string | null = null;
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
    // Re-read the head after the diff. If it moved during the read, the diff may
    // belong to the previous commit, so it is withheld rather than shown next to a
    // different SHA -- the administrator must not authorise what they did not see.
    // Two further reads must agree with the facts read. One extra read could itself
    // be the moved version, which would look stable and hide the change.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const afterRead = await publisher.getPullRequestDetail(repository.fullName, row.prNumber);
      if (afterRead.headSha !== detail.headSha) {
        diffHeadSha = null;
        break;
      }
      diffHeadSha = afterRead.headSha;
    }
    if (diffHeadSha === null) {
      files = [];
      permissionsMissing = [...permissionsMissing, '回滚 PR 在你查看时更新了；请刷新后重新审查'];
    }
  } catch {
    files = [];
    permissionsMissing = [...permissionsMissing, '读取回滚 PR 文件差异'];
  }
  const activeOperation = await rollbackMergeOperation(dependencies.database, row.id);
  const live =
    activeOperation !== null &&
    (activeOperation.state === 'pending' ||
      activeOperation.state === 'merging' ||
      activeOperation.state === 'enqueued');

  // The merge must produce the restore target's tree. GitHub squashes the PR head
  // onto the *current* base, so if the target branch moved after this rollback was
  // built, merging can keep the newer commits and land a different tree. Two things
  // are therefore checked, and both are visible to the reviewer:
  //   1. the rollback head's tree is still the restore target's tree;
  //   2. the target branch tip is still the base this rollback was cut from.
  // Either change invalidates the review, so the rollback has to be rebuilt and
  // re-authorised rather than merged against a base nobody approved.
  let headTreeSha: string | null = null;
  let headTreeOk = false;
  let baseMoved = false;
  const treeReader = asRollbackPublisher(dependencies.publisher);
  if (treeReader && treeReader.getCommit) {
    try {
      const headCommit = await treeReader.getCommit(repository.fullName, detail.headSha);
      headTreeSha = headCommit.treeSha;
      headTreeOk =
        row.baseParentSha !== null &&
        headTreeSha === (await restoreTreeOf(treeReader, repository, row.baseParentSha));
      const tip = treeReader.getBranchTip
        ? await treeReader.getBranchTip(repository.fullName, row.sourceBaseBranch)
        : null;
      baseMoved = row.baseCommit !== null && tip !== null && tip.sha !== row.baseCommit;
    } catch {
      permissionsMissing = [...permissionsMissing, '读取回滚 PR 的提交树'];
    }
  } else {
    permissionsMissing = [...permissionsMissing, '读取回滚 PR 的提交树'];
  }
  if (!headTreeOk) {
    assessed.eligibility = {
      ...assessed.eligibility,
      eligible: false,
      reasons: [
        ...assessed.eligibility.reasons,
        {
          code: 'rollback_tree_changed',
          message:
            '回滚 head 的 Git tree 已不是恢复目标；请关闭这个回滚 PR 后重新发起，让 MoYu 按恢复目标重建分支。',
        },
      ],
    };
  }
  if (baseMoved) {
    assessed.eligibility = {
      ...assessed.eligibility,
      eligible: false,
      reasons: [
        ...assessed.eligibility.reasons,
        {
          code: 'rollback_base_moved',
          message:
            '目标分支在回滚 PR 创建后又有新提交；合并可能得不到恢复目标的 tree。请关闭这个回滚 PR 后重新发起，再重新授权。',
        },
      ],
    };
  }
  return {
    eligibility: assessed.eligibility,
    headSha: detail.headSha,
    headTreeSha,
    baseMoved,
    restoreTargetSha: row.baseParentSha ?? null,
    files,
    filesTruncated,
    diffHeadSha,
    permissionsMissing,
    // Merging a rollback is an administrator decision, not a member one: the
    // passkey-unlocked administrator reviews this exact head and authorises it. The
    // button, the direct API and the worker all enforce that one rule, together
    // with the stage-4 required checks, approvals and mergeability read above.
    // A diff that could not be pinned is reported, not turned into a gate: the
    // direct API still binds the authorisation to the live head, and a read
    // failure must not become a permission the administrator cannot exercise.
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

/** The Git tree of the restore target commit: what a merge must reproduce. */
async function restoreTreeOf(
  publisher: Pick<GitHubRollbackPublisher, 'getCommit' | 'label'>,
  repository: Repository,
  restoreTargetSha: string,
): Promise<string> {
  const commit = await publisher.getCommit(repository.fullName, restoreTargetSha);
  return commit.treeSha;
}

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
    /** First parent of the source squash commit; the tree a merge restores. */
    baseParentSha: string | null;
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

function rollbackBody(input: {
  row: RollbackRequest;
  requesterLabel: string;
  sourceTitle: string;
  restoreTargetSha?: string | null;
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
  if (input.restoreTargetSha) {
    lines.push(
      `- 恢复目标（原 PR 合入前的版本）：\`${input.restoreTargetSha}\``,
      '合入后目标分支的 Git tree 将与恢复目标完全一致：原 PR 之后落在该分支上的改动也会一起撤销。',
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
 * The contract is a tree reset, not a textual revert: the restore target is the
 * first parent of the source PR's squash commit, and merging the rollback PR must
 * leave the target branch's tree exactly as that commit had it. Building it from
 * the current tip with a single commit whose tree is the restore target's tree
 * makes that exact by construction — no three-way merge, no conflicts, and later
 * changes are undone together with the source PR, as the stage-5 contract says.
 *
 * The PR is still a normal PR: required CI, repository approvals, the full head
 * SHA binding and an unlocked administrator authorise it, and only a real merge
 * marks the source PR rolled back.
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

  // The restore target is the source merge's first parent: the tree that existed
  // immediately before the PR landed. Both the branch content and the UI come from
  // this one SHA, so what a member reviews is what a merge produces.
  const squash = await publisher.getCommit(repository.fullName, row.sourceMergedSha);
  const restoreTargetSha = squash.parents[0] ?? null;
  if (!restoreTargetSha) {
    await markRollback(database, row.id, context.leaseToken, {
      state: 'failed',
      message: `原合并提交 ${row.sourceMergedSha.slice(0, 7)} 没有父提交；无法确定恢复目标。`,
    });
    return;
  }
  const restoreTarget = await publisher.getCommit(repository.fullName, restoreTargetSha);

  // The baseline is whatever the first attempt recorded, never the current tip: a
  // retry after the target branch advanced must still describe (and adopt) the
  // object the first attempt created. Taking the new tip here would silently hide
  // the movement and could make adoption compare against the wrong parent.
  const baseCommit = row.baseCommit ?? (await readTargetTip(publisher, repository, row));
  if (!baseCommit) {
    await markRollback(database, row.id, context.leaseToken, {
      state: 'failed',
      message: `目标分支 ${row.sourceBaseBranch} 不存在；无法回滚。`,
    });
    return;
  }

  // Record the target and the baseline before touching GitHub, so a retried attempt
  // reports the same restore target and the member can see what was reset.
  await markRollback(database, row.id, context.leaseToken, {
    state: 'creating',
    baseCommit,
    baseParentSha: restoreTargetSha,
    message: '正在创建回滚 PR。',
  });

  const title = `Revert "PR #${row.sourcePrNumber}"（MoYu 回滚）`;

  // The ref is derived from this request, and creation, adoption and retry all use
  // the same name. Looking a PR up by a different (unsuffixed) name is how a retry
  // could adopt an unrelated old PR instead of the object this attempt created.
  const branch = conflictBranchFor(
    `${REVERT_BRANCH_PREFIX}${row.sourcePrNumber}-${row.sourceBaseBranch.replaceAll('/', '-')}`,
    row.id,
  );

  // A retry must adopt what the previous attempt created instead of building a
  // second object. Identity is the ref plus the two facts that define the content:
  // the restore target tree and the base commit the branch was cut from.
  const adopted = await findRollbackObject(publisher, repository, branch, {
    restoreTargetSha,
    baseCommit,
    restoreTreeSha: restoreTarget.treeSha,
  });
  if (adopted) {
    await recordCreatedPullRequest(database, context, {
      prId: adopted.pull.id,
      prNumber: adopted.pull.number,
      prUrl: adopted.pull.url,
      prHeadSha: adopted.pull.headSha,
      prTitle: title,
      branch,
      response: { revert: 'adopted', headSha: adopted.headSha },
    });
    logger.info(
      {
        event: 'publication.rollback_adopted',
        publicationId: publication.id,
        rollbackPrNumber: adopted.pull.number,
        branch,
      },
      'adopted the rollback object left by an interrupted attempt',
    );
    return;
  }

  let created;
  try {
    // One commit on top of the current tip whose tree is the restore target's: the
    // merge of this PR rewrites the branch back to that exact tree.
    const commitSha = await publisher.createCommit(repository.fullName, {
      message: `Revert "PR #${row.sourcePrNumber}"（MoYu 回滚）\n\nRestores the tree of ${restoreTargetSha}, the parent of squash commit ${row.sourceMergedSha}. Later changes on ${row.sourceBaseBranch} are undone with it.`,
      tree: restoreTarget.treeSha,
      parents: [baseCommit],
      author: authorOf(publisher.label),
    });
    const branchCreated = await publisher.createBranch(repository.fullName, branch, commitSha);
    if (!branchCreated) {
      // The ref survived an earlier attempt (the response was lost). Reuse it only
      // when it is exactly the commit this request describes; a different tip is
      // somebody else's work and must never be overwritten or silently adopted.
      const existing = await publisher.getBranchTip(repository.fullName, branch);
      const commit = existing ? await publisher.getCommit(repository.fullName, existing.sha) : null;
      const sameContent =
        existing !== null &&
        commit !== null &&
        commit.treeSha === restoreTarget.treeSha &&
        commit.parents.length === 1 &&
        commit.parents[0] === baseCommit;
      if (!sameContent) {
        await markRollback(database, row.id, context.leaseToken, {
          state: 'failed',
          message: `回滚分支 ${branch} 已存在且内容不是本次恢复目标；为避免覆盖他人提交，未改动该分支。`,
        });
        return;
      }
    }
    created = await publisher.createPullRequest(repository.fullName, {
      title,
      body: rollbackBody({
        row,
        requesterLabel,
        sourceTitle: publication.issueTitle,
        restoreTargetSha,
      }),
      head: branch,
      base: row.sourceBaseBranch,
    });
  } catch (error) {
    return handleCreationFailure(database, context, error);
  }

  // The branch content is the restore target's tree, so what a member reviews is
  // exactly what a merge produces.
  await recordCreatedPullRequest(database, context, {
    prId: created.id,
    prNumber: created.number,
    prUrl: created.url,
    prHeadSha: created.headSha,
    prTitle: title,
    branch: created.headRefName ?? branch,
    response: { revert: 'tree-reset', restoreTargetSha, headRefName: created.headRefName },
  });
  logger.info(
    {
      event: 'publication.rollback_created',
      publicationId: publication.id,
      sourcePrNumber: row.sourcePrNumber,
      rollbackPrNumber: created.number,
      restoreTargetSha,
    },
    'member-requested rollback PR created',
  );
}

/**
 * Finds the remote object a previous attempt of *this* request created.
 *
 * Identity is the request's own ref plus the content that must be there: the tree
 * of the restore target and the base commit the branch was cut from. Matching on
 * the ref alone could adopt an unrelated same-named PR, and matching on nothing at
 * all would rebuild a second branch on every retry.
 */
/** The target branch tip, or null when it cannot be read (treated as absent). */
async function readTargetTip(
  publisher: GitHubRollbackPublisher,
  repository: Repository,
  row: RollbackRequest,
): Promise<string | null> {
  if (!publisher.getBranchTip) return null;
  try {
    const tip = await publisher.getBranchTip(repository.fullName, row.sourceBaseBranch);
    return tip?.sha ?? null;
  } catch {
    return null;
  }
}

async function findRollbackObject(
  publisher: GitHubRollbackPublisher,
  repository: Repository,
  branch: string,
  expected: { restoreTargetSha: string; baseCommit: string; restoreTreeSha: string },
): Promise<{ pull: GitHubPullRequest; headSha: string } | null> {
  const tip = await publisher.getBranchTip(repository.fullName, branch);
  if (!tip) return null;
  let commit;
  try {
    commit = await publisher.getCommit(repository.fullName, tip.sha);
  } catch {
    return null;
  }
  const matches =
    commit.treeSha === expected.restoreTreeSha &&
    commit.parents.length === 1 &&
    commit.parents[0] === expected.baseCommit;
  if (!matches) return null;
  const pull = await publisher.findPullRequestByHead(repository.fullName, branch);
  if (!pull) return null;
  return { pull, headSha: tip.sha };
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
/**
 * Judges a real merge by its commit's Git tree.
 *
 * `unknown` means the read itself failed and nothing may be concluded; only a
 * successful read that differs from the restore target is a `mismatch`. Every path
 * that records a merge -- the merge worker and this independent rollback sync --
 * goes through the same judgement, so an external merge cannot bypass it.
 */
async function rollbackTreeVerdict(
  publisher: GitHubRollbackPublisher,
  repository: Repository,
  row: RollbackRequest,
  mergedSha: string,
): Promise<{ kind: 'match' } | { kind: 'mismatch' } | { kind: 'unknown' }> {
  if (!row.baseParentSha || !publisher.getCommit) return { kind: 'unknown' };
  try {
    const [merged, target] = await Promise.all([
      publisher.getCommit(repository.fullName, mergedSha),
      publisher.getCommit(repository.fullName, row.baseParentSha),
    ]);
    return merged.treeSha === target.treeSha ? { kind: 'match' } : { kind: 'mismatch' };
  } catch {
    return { kind: 'unknown' };
  }
}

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

  const patch: Parameters<typeof markRollback>[3] = {
    prHeadSha: detail.headSha,
    prState: detail.state,
  };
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
    // An external merge (nobody used a MoYu merge operation) arrives here, so this
    // path has to make the same tree judgement as the merge worker: the merged
    // commit must have the restore target's tree. A read failure is *not* a
    // mismatch -- keep the rollback pending and retry, because claiming either
    // outcome from a failed read would be a guess.
    const verdict = await rollbackTreeVerdict(publisher, context.repository, row, mergedSha);
    if (verdict.kind === 'unknown') {
      patch.state = 'open';
      patch.mergedSha = mergedSha;
      patch.mergedAt = detail.mergedAt ? new Date(detail.mergedAt) : new Date();
      patch.message = `回滚 PR 已合入（${mergedSha.slice(0, 7)}），但暂时无法核对合入提交的 Git tree；稍后重试。`;
      // Release the lease: the retry is scheduled by the worker interval, and a
      // held lease would delay it by the whole lease window.
      await markRollback(database, row.id, context.leaseToken, {
        ...patch,
        leaseToken: null,
        leaseExpiresAt: null,
      });
      return;
    }
    if (verdict.kind === 'mismatch') {
      patch.state = 'failed';
      patch.mergedSha = mergedSha;
      patch.mergedAt = detail.mergedAt ? new Date(detail.mergedAt) : new Date();
      patch.message = `回滚 PR 已合入（${mergedSha.slice(0, 7)}），但合入提交的 Git tree 不是恢复目标；未标记已回滚，请核对后重新发起。`;
    } else {
      patch.state = 'merged';
      patch.mergedSha = mergedSha;
      patch.mergedAt = detail.mergedAt ? new Date(detail.mergedAt) : new Date();
      patch.message = null;
    }
  } else if (detail.state === 'closed') {
    patch.state = 'closed';
    patch.message = '回滚 PR 已关闭且未合入；历史保留，可重新发起回滚。';
  } else {
    // An open rollback PR is reviewable: the diff is the restore target's tree and
    // an unlocked administrator decides whether to authorise the merge.
    patch.state = 'open';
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
    steps.push(
      `审查回滚 PR ${latest.prUrl} 的实际差异：合入后目标分支的 Git tree 应与恢复目标一致。`,
    );
  } else {
    steps.push('先在团队动态中发起回滚；回滚 PR 创建后再核对实际差异。');
  }
  steps.push(
    '回滚 PR 与普通 PR 走同一套 CI、SHA 绑定、审批与机器人合并流程；只有它实际合入后才把原 PR 标记为「已回滚」。',
  );
  if (latest?.baseParentSha) {
    steps.push(
      `恢复目标是 \`${latest.baseParentSha}\`（原 PR 合入前的版本）；合入后该分支上更晚的改动也会一起撤销，请确认这是预期结果。`,
    );
  }

  return {
    sourcePrNumber: publication.prNumber ?? 0,
    code: {
      summary:
        '从目标分支当前 tip 创建回滚 PR，合入后整棵 Git tree 恢复为原 PR 合入前的版本（squash 提交的第一父提交）。',
      restoreTargetSha: latest?.baseParentSha ?? null,
      rollbackPrUrl: latest?.prUrl ?? null,
      branch: latest?.branch ?? null,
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
