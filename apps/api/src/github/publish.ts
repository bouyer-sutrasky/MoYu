import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** One entry of a git tree: path, mode, object type and object id. */
export interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

export type { TreeEntry as GitHubTreeEntry };

import type { ApiConfig } from '../config';

/** The hidden marker that makes a lost create response recoverable: the next
 * attempt finds the Issue GitHub already created instead of opening a second. */
export function publishMarker(operationId: string): string {
  return `<!-- moyu-publish:${operationId} -->`;
}

/** Removes any publish marker a member may have pasted into the snapshot body. */
export function sanitizeIssueBody(body: string): string {
  return body.replaceAll('<!-- moyu-publish:', '<!-- moyu-publish-removed:');
}

export interface GitHubIssue {
  id: number;
  number: number;
  url: string;
  authorLogin: string | null;
  authorId: number | null;
}

export interface GitHubPullRequest {
  id: number;
  number: number;
  url: string;
  /** `merged` is derived from GitHub's merged_at, not from the state string. */
  state: 'open' | 'merged' | 'closed';
  headSha: string;
  authorLogin: string | null;
  authorId: number | null;
  /** Head branch name; set when the caller created the PR (revert/rollback). */
  headRefName?: string | null;
}

/**
 * Everything the merge gate needs from the PR itself. `mergeable` is null while
 * GitHub is still computing it and must not be treated as "mergeable".
 */
export interface GitHubPullRequestDetail extends GitHubPullRequest {
  title: string;
  baseBranch: string;
  baseSha: string;
  draft: boolean;
  mergeable: boolean | null;
  mergeStateStatus: string | null;
  createdAt: string | null;
  mergedAt: string | null;
  mergeCommitSha: string | null;
  mergedByLogin: string | null;
  mergedById: number | null;
}

export interface GitHubRequiredCheck {
  context: string;
  appId: number | null;
  /** Which effective rule source required this check. */
  origin: 'classic' | 'ruleset';
}

/**
 * The subset of branch protection that decides merge eligibility. GitHub
 * refuses the read without repository administration permission; that refusal
 * is reported as a missing capability and keeps merging disabled.
 */
export interface GitHubBranchProtection {
  requiredChecks: GitHubRequiredCheck[];
  requiredApprovingReviews: number;
  dismissStaleReviews: boolean;
  requireConversationResolution: boolean;
  requiresStatusChecks: boolean;
}

export interface GitHubCheckRun {
  /** GitHub's monotonic run id: a rerun creates a newer id, so it is the
   * reliable "current run" signal when started times are null or out of order. */
  id: number | null;
  name: string;
  status: string;
  conclusion: string | null;
  appId: number | null;
  detailsUrl: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface GitHubStatusContext {
  /** Optional recency fields used when paging statuses; GitHub IDs increase. */
  id?: number | null;
  createdAt?: string | null;
  context: string;
  state: string;
  targetUrl: string | null;
  description: string | null;
}

export interface GitHubCommitChecks {
  runs: GitHubCheckRun[];
  statuses: GitHubStatusContext[];
}

export interface GitHubPullRequestReview {
  id: number;
  login: string | null;
  userId: number | null;
  state: string;
  submittedAt: string | null;
  /** Commit the review applied to; used to discard stale approvals. */
  commitId: string | null;
}

export interface GitHubPullRequestFile {
  filename: string;
  previousFilename: string | null;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch: string | null;
}

export interface GitHubMergeResult {
  merged: boolean;
  sha: string | null;
  message: string;
  /** True when GitHub added the PR to the target branch's merge queue. */
  enqueued: boolean;
  status: number;
}

/** One entry in GitHub's merge queue, read from the supported GraphQL API. */
export interface GitHubMergeQueueEntry {
  id: string;
  /** QUEUED | AWAITING_CHECKS | MERGEABLE | UNMERGEABLE | LOCKED. */
  state: string;
  position: number | null;
  enqueuedAt: string | null;
  estimatedTimeToMerge: number | null;
}

/**
 * The PR's queue state. `isMergeQueueEnabled` says whether the target branch
 * uses a merge queue at all; `entry` is the real queue entry, not a guess from
 * a synchronous merge response.
 */
export type GitHubMergeMethod = 'SQUASH' | 'MERGE' | 'REBASE';

export interface GitHubPullRequestQueueState {
  pullRequestId: string;
  headSha: string;
  isInMergeQueue: boolean;
  isMergeQueueEnabled: boolean;
  /** The queue's configured merge method; null when unreadable or unset. */
  mergeMethod: GitHubMergeMethod | null;
  entry: GitHubMergeQueueEntry | null;
  state: 'open' | 'merged' | 'closed';
  baseBranch: string;
  mergeStateStatus: string | null;
  mergedAt: string | null;
  mergeCommitSha: string | null;
}

export interface GitHubEnqueueResult {
  enqueued: boolean;
  entry: GitHubMergeQueueEntry | null;
  message: string;
}

/** A single commit as GitHub's git API returns it (tree + parents). */
export interface GitHubCommitRef {
  sha: string;
  treeSha: string;
  parents: string[];
  message: string;
}

/** One branch tip, by name. */
export interface GitHubBranchTip {
  name: string;
  sha: string;
}

/** The real diff GitHub computes between two commits. */
export interface GitHubCommitComparison {
  status: 'ahead' | 'behind' | 'identical' | 'diverged';
  aheadBy: number;
  behindBy: number;
  files: GitHubPullRequestFile[];
  /** True when GitHub did not enumerate every changed file. */
  truncated: boolean;
}

/**
 * The rollback operations the worker needs. They are optional on the publishing
 * interface so stage-3/4 fakes stay minimal; the rollback worker refuses to run
 * without them.
 */
export interface GitHubRollbackPublisher extends GitHubMergePublisher {
  /** The real squash commit a merged PR landed on the target branch. */
  getMergeCommit(fullName: string, number: number): Promise<string | null>;
  getBranchTip(fullName: string, branch: string): Promise<GitHubBranchTip | null>;
  getCommit(fullName: string, sha: string): Promise<GitHubCommitRef>;
  compareCommits(fullName: string, base: string, head: string): Promise<GitHubCommitComparison>;
  /** GitHub's own revert PR (`revertPullRequest`). Throws on conflict. */
  revertPullRequest(
    fullName: string,
    number: number,
    input: { title: string; body: string },
  ): Promise<GitHubPullRequest>;
  /** Creates a branch at `sha`; returns false when the branch exists already. */
  createBranch(fullName: string, branch: string, sha: string): Promise<boolean>;
  /** Deletes a rollback branch; a missing branch is not an error. */
  deleteBranch(fullName: string, branch: string): Promise<void>;
  /** The recursive tree of a commit, keyed by path. */
  getTree(fullName: string, sha: string): Promise<{ entries: TreeEntry[]; truncated: boolean }>;
  /** Writes a blob and returns its SHA. */
  createBlob(fullName: string, content: Buffer, encoding: 'base64' | 'utf-8'): Promise<string>;
  /** Creates a tree on top of `baseTree`; null entries delete a path. */
  createTree(
    fullName: string,
    baseTree: string,
    entries: Array<{ path: string; mode: string; type: string; sha: string | null }>,
  ): Promise<string>;
  /** Creates one commit with an explicit author and committer. */
  createCommit(
    fullName: string,
    input: {
      message: string;
      tree: string;
      parents: string[];
      author: { name: string; email: string; date: string };
    },
  ): Promise<string>;
  /** Points an existing branch at a new commit; `force` allows a fast rollback retry. */
  updateBranch(
    fullName: string,
    branch: string,
    sha: string,
    options: { force: boolean },
  ): Promise<void>;
  /** Opens a PR for an existing branch. */
  createPullRequest(
    fullName: string,
    input: { title: string; body: string; head: string; base: string; draft?: boolean },
  ): Promise<GitHubPullRequest>;
  /** Finds an existing PR by its head branch, in any state. */
  findPullRequestByHead(fullName: string, head: string): Promise<GitHubPullRequest | null>;
  /** Reads a single file's content at a ref (decoded). */
  getFileContent(
    fullName: string,
    path: string,
    ref: string,
  ): Promise<{ content: string; sha: string; encoding: string } | null>;
  listPullRequestCommits(
    fullName: string,
    number: number,
  ): Promise<Array<{ sha: string; parents: string[]; message: string }>>;
}

/** Narrows a publisher to the rollback-capable variant without casting. */
export function asRollbackPublisher(publisher: GitHubPublisher): GitHubRollbackPublisher | null {
  return typeof publisher.getMergeCommit === 'function' &&
    typeof publisher.getBranchTip === 'function' &&
    typeof publisher.getCommit === 'function' &&
    typeof publisher.compareCommits === 'function' &&
    typeof publisher.revertPullRequest === 'function' &&
    typeof publisher.createBranch === 'function' &&
    typeof publisher.deleteBranch === 'function' &&
    typeof publisher.getTree === 'function' &&
    typeof publisher.createBlob === 'function' &&
    typeof publisher.createTree === 'function' &&
    typeof publisher.createCommit === 'function' &&
    typeof publisher.updateBranch === 'function' &&
    typeof publisher.createPullRequest === 'function' &&
    typeof publisher.findPullRequestByHead === 'function' &&
    typeof publisher.getFileContent === 'function' &&
    typeof publisher.listPullRequestCommits === 'function'
    ? (publisher as GitHubRollbackPublisher)
    : null;
}

export interface CreateIssueInput {
  fullName: string;
  title: string;
  body: string;
  operationId: string;
  /**
   * Optional per-member GitHub PAT. When present, the Issue is authored by the
   * initiating human member instead of the GitHub App bot while PRs, checks,
   * merges and rollbacks remain on the App identity.
   */
  userToken?: string;
}

export interface VerifiedGitHubUser {
  login: string;
  id: number;
}

/**
 * Verifies a member's Fine-grained PAT against GitHub `GET /user` and rejects
 * bot/app accounts so published Issues are always authored by a real person.
 */
export async function verifyUserGithubToken(
  config: Pick<ApiConfig, 'githubApiBaseUrl' | 'githubPublishTimeoutMs'>,
  token: string,
  options: { repositoryFullName?: string } = {},
): Promise<VerifiedGitHubUser> {
  const trimmed = token.trim();
  let response: Response;
  try {
    response = await fetch(`${config.githubApiBaseUrl}/user`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${trimmed}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      },
      signal: AbortSignal.timeout(config.githubPublishTimeoutMs),
    });
  } catch {
    throw new GitHubPublishError('连接 GitHub 验证令牌超时，请稍后重试', {
      status: null,
      retryable: true,
    });
  }
  const text = await response.text();
  if (!response.ok) {
    if (response.status === 401) {
      throw new GitHubPublishError('GitHub Token 无效或已过期，请重新生成后再绑定', {
        status: 401,
        retryable: false,
      });
    }
    if (response.status === 403) {
      throw new GitHubPublishError(
        '该 Token 无法读取当前 GitHub 用户身份（HTTP 403），请确认使用个人 Fine-grained PAT',
        {
          status: 403,
          retryable: false,
        },
      );
    }
    throw new GitHubPublishError(`GitHub 验证令牌失败（HTTP ${response.status}）`, {
      status: response.status,
      retryable: response.status === 429 || response.status >= 500,
    });
  }
  let parsed: { login?: unknown; id?: unknown; type?: unknown } | null = null;
  try {
    parsed = text ? (JSON.parse(text) as { login?: unknown; id?: unknown; type?: unknown }) : null;
  } catch {
    throw new GitHubPublishError('GitHub 返回了无法解析的用户信息', {
      status: response.status,
      retryable: false,
    });
  }
  const login = typeof parsed?.login === 'string' ? parsed.login.trim() : '';
  const id = Number(parsed?.id);
  const type = typeof parsed?.type === 'string' ? parsed.type : undefined;
  if (!login || !Number.isSafeInteger(id) || id <= 0) {
    throw new GitHubPublishError('GitHub 未返回有效的用户身份信息', {
      status: null,
      retryable: false,
    });
  }
  if (login.endsWith('[bot]') || (type && type !== 'User')) {
    throw new GitHubPublishError('只能绑定个人 GitHub 账号的 PAT，不能使用机器人账号', {
      status: 422,
      retryable: false,
    });
  }
  if (options.repositoryFullName) {
    let repoResponse: Response;
    try {
      repoResponse = await fetch(`${config.githubApiBaseUrl}/repos/${options.repositoryFullName}`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${trimmed}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
        },
        signal: AbortSignal.timeout(config.githubPublishTimeoutMs),
      });
    } catch {
      throw new GitHubPublishError('连接 GitHub 校验仓库访问权限超时，请稍后重试', {
        status: null,
        retryable: true,
      });
    }
    if (!repoResponse.ok) {
      throw new GitHubPublishError(
        `该 Token 无法访问当前共享仓库 ${options.repositoryFullName}（HTTP ${repoResponse.status}），请确认 Fine-grained PAT 已勾选该仓库并授予 Issues 读写权限`,
        { status: repoResponse.status, retryable: false },
      );
    }
  }
  return { login, id };
}

/**
 * The GitHub identity used to publish. App mode uses an installation token of
 * the App bound to the target repository (the Issue author is `<app>[bot]`);
 * CLI mode uses the deployment's dedicated account, which is explicitly not an
 * App installation and must not be described as one.
 */
export interface GitHubPublisher {
  readonly kind: 'app' | 'unconfigured';
  /** Human-readable identity label for logs and the organisation capability. */
  readonly label: string;
  createIssue(input: CreateIssueInput): Promise<GitHubIssue>;
  /**
   * Finds the Issue a previous uncertain attempt created, if any. `notBefore`
   * is the request time: pagination must reach back past it, and a scan that
   * cannot prove coverage returns an unconfirmed error instead of `null`.
   */
  findIssueByMarker(
    fullName: string,
    operationId: string,
    options: { notBefore: string },
  ): Promise<GitHubIssue | null>;
  getPullRequest(fullName: string, number: number): Promise<GitHubPullRequest>;
  /**
   * Merge-gate reads. They are optional on the interface so stage-3 publishing
   * tests can keep a minimal fake; production App mode always implements them,
   * and the merge domain refuses to proceed when they are absent.
   */
  getPullRequestDetail?(fullName: string, number: number): Promise<GitHubPullRequestDetail>;
  getBranchProtection?(fullName: string, branch: string): Promise<GitHubBranchProtection | null>;
  getCommitChecks?(fullName: string, ref: string): Promise<GitHubCommitChecks>;
  listPullRequestReviews?(fullName: string, number: number): Promise<GitHubPullRequestReview[]>;
  listPullRequestFiles?(
    fullName: string,
    number: number,
  ): Promise<{ files: GitHubPullRequestFile[]; truncated: boolean }>;
  mergePullRequest?(
    fullName: string,
    number: number,
    input: { sha: string; mergeMethod: 'squash' },
  ): Promise<GitHubMergeResult>;
  getPullRequestQueueState?(fullName: string, number: number): Promise<GitHubPullRequestQueueState>;
  enqueuePullRequest?(
    fullName: string,
    number: number,
    expectedHeadSha: string,
  ): Promise<GitHubEnqueueResult>;
  /** Optional rollback reads/writes; see `GitHubRollbackPublisher`. */
  getMergeCommit?(fullName: string, number: number): Promise<string | null>;
  getBranchTip?(fullName: string, branch: string): Promise<GitHubBranchTip | null>;
  getCommit?(fullName: string, sha: string): Promise<GitHubCommitRef>;
  compareCommits?(fullName: string, base: string, head: string): Promise<GitHubCommitComparison>;
  revertPullRequest?(
    fullName: string,
    number: number,
    input: { title: string; body: string },
  ): Promise<GitHubPullRequest>;
  createBranch?(fullName: string, branch: string, sha: string): Promise<boolean>;
  deleteBranch?(fullName: string, branch: string): Promise<void>;
  getTree?(fullName: string, sha: string): Promise<{ entries: TreeEntry[]; truncated: boolean }>;
  createBlob?(fullName: string, content: Buffer, encoding: 'base64' | 'utf-8'): Promise<string>;
  createTree?(
    fullName: string,
    baseTree: string,
    entries: Array<{ path: string; mode: string; type: string; sha: string | null }>,
  ): Promise<string>;
  createCommit?(
    fullName: string,
    input: {
      message: string;
      tree: string;
      parents: string[];
      author: { name: string; email: string; date: string };
    },
  ): Promise<string>;
  updateBranch?(
    fullName: string,
    branch: string,
    sha: string,
    options: { force: boolean },
  ): Promise<void>;
  createPullRequest?(
    fullName: string,
    input: { title: string; body: string; head: string; base: string; draft?: boolean },
  ): Promise<GitHubPullRequest>;
  findPullRequestByHead?(fullName: string, head: string): Promise<GitHubPullRequest | null>;
  getFileContent?(
    fullName: string,
    path: string,
    ref: string,
  ): Promise<{ content: string; sha: string; encoding: string } | null>;
  listPullRequestCommits?(
    fullName: string,
    number: number,
  ): Promise<Array<{ sha: string; parents: string[]; message: string }>>;
}

/** The merge gate requires every read below; production App mode provides them. */
export interface GitHubMergePublisher extends GitHubPublisher {
  getPullRequestDetail(fullName: string, number: number): Promise<GitHubPullRequestDetail>;
  getBranchProtection(fullName: string, branch: string): Promise<GitHubBranchProtection | null>;
  getCommitChecks(fullName: string, ref: string): Promise<GitHubCommitChecks>;
  listPullRequestReviews(fullName: string, number: number): Promise<GitHubPullRequestReview[]>;
  listPullRequestFiles(
    fullName: string,
    number: number,
  ): Promise<{ files: GitHubPullRequestFile[]; truncated: boolean }>;
  mergePullRequest(
    fullName: string,
    number: number,
    input: { sha: string; mergeMethod: 'squash' },
  ): Promise<GitHubMergeResult>;
  getPullRequestQueueState(fullName: string, number: number): Promise<GitHubPullRequestQueueState>;
  enqueuePullRequest(
    fullName: string,
    number: number,
    expectedHeadSha: string,
  ): Promise<GitHubEnqueueResult>;
}

/** Narrows a publisher to the merge-capable variant without casting in callers. */
export function asMergePublisher(publisher: GitHubPublisher): GitHubMergePublisher | null {
  return typeof publisher.getPullRequestDetail === 'function' &&
    typeof publisher.getBranchProtection === 'function' &&
    typeof publisher.getCommitChecks === 'function' &&
    typeof publisher.listPullRequestReviews === 'function' &&
    typeof publisher.listPullRequestFiles === 'function' &&
    typeof publisher.mergePullRequest === 'function' &&
    typeof publisher.getPullRequestQueueState === 'function' &&
    typeof publisher.enqueuePullRequest === 'function'
    ? (publisher as GitHubMergePublisher)
    : null;
}

export class GitHubPublishError extends Error {
  constructor(
    message: string,
    readonly options: { status: number | null; retryable: boolean },
  ) {
    super(message);
    this.name = 'GitHubPublishError';
  }
}

function parseIssue(row: Record<string, unknown>): GitHubIssue {
  const user = row.user as { login?: unknown; id?: unknown } | undefined;
  const number = Number(row.number);
  const id = Number(row.id);
  const url = typeof row.html_url === 'string' ? row.html_url : null;
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(number) || number <= 0 || !url) {
    throw new GitHubPublishError('GitHub returned an Issue without a numeric identity', {
      status: null,
      retryable: false,
    });
  }
  return {
    id,
    number,
    url,
    authorLogin: typeof user?.login === 'string' ? user.login : null,
    authorId: Number.isSafeInteger(Number(user?.id)) ? Number(user?.id) : null,
  };
}

function parsePullRequest(row: Record<string, unknown>): GitHubPullRequest {
  const user = row.user as { login?: unknown; id?: unknown } | undefined;
  const number = Number(row.number);
  const id = Number(row.id);
  const url = typeof row.html_url === 'string' ? row.html_url : null;
  const head = row.head as { sha?: unknown } | undefined;
  const headSha = typeof head?.sha === 'string' ? head.sha : '';
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(number) || number <= 0 || !url) {
    throw new GitHubPublishError('GitHub returned a pull request without a numeric identity', {
      status: null,
      retryable: false,
    });
  }
  if (!headSha) {
    throw new GitHubPublishError('GitHub returned a pull request without its head SHA', {
      status: null,
      retryable: false,
    });
  }
  const merged = row.merged_at != null || row.merged === true;
  const state = merged ? 'merged' : row.state === 'open' ? 'open' : 'closed';
  return {
    id,
    number,
    url,
    state,
    headSha,
    authorLogin: typeof user?.login === 'string' ? user.login : null,
    authorId: Number.isSafeInteger(Number(user?.id)) ? Number(user?.id) : null,
  };
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function nullableNumber(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parsePullRequestDetail(row: Record<string, unknown>): GitHubPullRequestDetail {
  const basic = parsePullRequest(row);
  const base = row.base as { ref?: unknown; sha?: unknown } | undefined;
  const mergedBy = row.merged_by as { login?: unknown; id?: unknown } | undefined;
  const mergeable = typeof row.mergeable === 'boolean' ? row.mergeable : null;
  return {
    ...basic,
    title: typeof row.title === 'string' ? row.title : '',
    baseBranch: typeof base?.ref === 'string' ? base.ref : '',
    baseSha: typeof base?.sha === 'string' ? base.sha : '',
    draft: row.draft === true,
    mergeable,
    mergeStateStatus: nullableString(row.mergeable_state),
    createdAt: nullableString(row.created_at),
    mergedAt: nullableString(row.merged_at),
    mergeCommitSha: nullableString(row.merge_commit_sha),
    mergedByLogin: nullableString(mergedBy?.login),
    mergedById: nullableNumber(mergedBy?.id),
  };
}

function parseBranchProtection(row: Record<string, unknown>): GitHubBranchProtection {
  const required = row.required_status_checks as
    | { checks?: unknown; contexts?: unknown }
    | null
    | undefined;
  const checks: GitHubRequiredCheck[] = [];
  if (Array.isArray(required?.checks)) {
    for (const item of required.checks) {
      if (typeof item !== 'object' || item === null) continue;
      const record = item as { context?: unknown; app_id?: unknown };
      if (typeof record.context === 'string' && record.context.length > 0) {
        checks.push({
          context: record.context,
          appId: nullableNumber(record.app_id),
          origin: 'classic',
        });
      }
    }
  }
  if (Array.isArray(required?.contexts)) {
    for (const context of required.contexts) {
      if (typeof context !== 'string' || context.length === 0) continue;
      if (!checks.some((item) => item.context === context)) {
        checks.push({ context, appId: null, origin: 'classic' });
      }
    }
  }
  const reviews = row.required_pull_request_reviews as
    | { required_approving_review_count?: unknown; dismiss_stale_reviews?: unknown }
    | null
    | undefined;
  const conversation = row.required_conversation_resolution as
    | boolean
    | { enabled?: unknown }
    | null
    | undefined;
  return {
    requiredChecks: checks,
    requiredApprovingReviews: Math.max(
      0,
      nullableNumber(reviews?.required_approving_review_count) ?? 0,
    ),
    dismissStaleReviews: reviews?.dismiss_stale_reviews === true,
    requireConversationResolution:
      conversation === true ||
      (typeof conversation === 'object' && conversation !== null && conversation.enabled === true),
    requiresStatusChecks: required != null,
  };
}

function parseCheckRuns(row: Record<string, unknown> | unknown[]): GitHubCheckRun[] {
  const rows = Array.isArray(row) ? row : Array.isArray(row.check_runs) ? row.check_runs : [];
  const runs: GitHubCheckRun[] = [];
  for (const item of rows) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.name !== 'string') continue;
    const app = record.app as { id?: unknown } | undefined;
    runs.push({
      id: nullableNumber(record.id),
      name: record.name,
      status: typeof record.status === 'string' ? record.status : 'queued',
      conclusion: nullableString(record.conclusion),
      appId: nullableNumber(app?.id),
      detailsUrl: nullableString(record.details_url),
      startedAt: nullableString(record.started_at),
      completedAt: nullableString(record.completed_at),
    });
  }
  return runs;
}

function parseStatuses(row: Record<string, unknown> | unknown[]): GitHubStatusContext[] {
  const rows = Array.isArray(row) ? row : Array.isArray(row.statuses) ? row.statuses : [];
  const statuses: GitHubStatusContext[] = [];
  for (const item of rows) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.context !== 'string') continue;
    statuses.push({
      id: nullableNumber(record.id),
      createdAt: nullableString(record.created_at),
      context: record.context,
      state: typeof record.state === 'string' ? record.state : 'pending',
      targetUrl: nullableString(record.target_url),
      description: nullableString(record.description),
    });
  }
  return statuses;
}

function parseReviews(row: unknown): GitHubPullRequestReview[] {
  if (!Array.isArray(row)) return [];
  const reviews: GitHubPullRequestReview[] = [];
  for (const item of row) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const user = record.user as { login?: unknown; id?: unknown } | undefined;
    reviews.push({
      id: Number(record.id),
      login: nullableString(user?.login),
      userId: nullableNumber(user?.id),
      state: typeof record.state === 'string' ? record.state : 'PENDING',
      submittedAt: nullableString(record.submitted_at),
      commitId: nullableString(record.commit_id),
    });
  }
  return reviews;
}

function parseFiles(row: unknown): GitHubPullRequestFile[] {
  if (!Array.isArray(row)) return [];
  const files: GitHubPullRequestFile[] = [];
  for (const item of row) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.filename !== 'string') continue;
    files.push({
      filename: record.filename,
      previousFilename: nullableString(record.previous_filename),
      status: typeof record.status === 'string' ? record.status : 'modified',
      additions: nullableNumber(record.additions) ?? 0,
      deletions: nullableNumber(record.deletions) ?? 0,
      changes: nullableNumber(record.changes) ?? 0,
      patch: nullableString(record.patch),
    });
  }
  return files;
}

/**
 * Repository rulesets are readable with ordinary repository access, unlike
 * classic branch protection which requires repository administration. The gate
 * prefers classic protection, then falls back to these rules so a correctly
 * permissioned App can still verify CI and approvals.
 */
/**
 * GitHub layers classic branch protection and repository rulesets: both apply
 * and the stricter setting wins for the same rule type. Required checks are a
 * union (all of them must pass); approval counts take the maximum; the boolean
 * constraints are ORed. Returning null means no protection or ruleset applied.
 */
export function mergeBranchProtections(
  classic: GitHubBranchProtection | null,
  ruleset: GitHubBranchProtection | null,
): GitHubBranchProtection | null {
  if (!classic) return ruleset;
  if (!ruleset) return classic;
  const requiredChecks = [...classic.requiredChecks];
  for (const check of ruleset.requiredChecks) {
    if (
      !requiredChecks.some((item) => item.context === check.context && item.appId === check.appId)
    ) {
      requiredChecks.push(check);
    }
  }
  return {
    requiredChecks,
    requiredApprovingReviews: Math.max(
      classic.requiredApprovingReviews,
      ruleset.requiredApprovingReviews,
    ),
    dismissStaleReviews: classic.dismissStaleReviews || ruleset.dismissStaleReviews,
    requireConversationResolution:
      classic.requireConversationResolution || ruleset.requireConversationResolution,
    requiresStatusChecks: classic.requiresStatusChecks || ruleset.requiresStatusChecks,
  };
}

export function parseBranchRules(row: unknown): GitHubBranchProtection | null {
  if (!Array.isArray(row)) return null;
  let requiresStatusChecks = false;
  const requiredChecks: GitHubRequiredCheck[] = [];
  let requiredApprovingReviews = 0;
  let dismissStaleReviews = false;
  let requireConversationResolution = false;
  for (const item of row) {
    if (typeof item !== 'object' || item === null) continue;
    const rule = item as { type?: unknown; parameters?: unknown };
    const parameters =
      typeof rule.parameters === 'object' && rule.parameters !== null
        ? (rule.parameters as Record<string, unknown>)
        : {};
    if (rule.type === 'required_status_checks') {
      requiresStatusChecks = true;
      const contexts = Array.isArray(parameters.required_status_checks)
        ? parameters.required_status_checks
        : [];
      for (const context of contexts) {
        if (typeof context !== 'object' || context === null) continue;
        const entry = context as { context?: unknown; integration_id?: unknown };
        if (typeof entry.context === 'string' && entry.context.length > 0) {
          requiredChecks.push({
            context: entry.context,
            appId: nullableNumber(entry.integration_id),
            origin: 'ruleset',
          });
        }
      }
    }
    if (rule.type === 'pull_request') {
      // Multiple rulesets can each contribute a pull_request rule. GitHub
      // applies all of them, so accumulate the strictest approval count and OR
      // the boolean constraints instead of letting a later rule overwrite.
      requiredApprovingReviews = Math.max(
        requiredApprovingReviews,
        nullableNumber(parameters.required_approving_review_count) ?? 0,
      );
      dismissStaleReviews =
        dismissStaleReviews || parameters.dismiss_stale_reviews_on_push === true;
      requireConversationResolution =
        requireConversationResolution ||
        parameters.required_review_thread_resolution === true ||
        parameters.require_last_push_approval === true;
    }
  }
  if (
    !requiresStatusChecks &&
    requiredChecks.length === 0 &&
    requiredApprovingReviews === 0 &&
    !requireConversationResolution
  ) {
    return null;
  }
  return {
    requiredChecks,
    requiredApprovingReviews,
    dismissStaleReviews,
    requireConversationResolution,
    requiresStatusChecks,
  };
}

function parseMergeQueueEntry(value: unknown): GitHubMergeQueueEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const entry = value as {
    id?: unknown;
    state?: unknown;
    position?: unknown;
    enqueuedAt?: unknown;
    estimatedTimeToMerge?: unknown;
  };
  if (typeof entry.id !== 'string' || entry.id.length === 0) return null;
  return {
    id: entry.id,
    state: typeof entry.state === 'string' ? entry.state : 'QUEUED',
    position: nullableNumber(entry.position),
    enqueuedAt: nullableString(entry.enqueuedAt),
    estimatedTimeToMerge: nullableNumber(entry.estimatedTimeToMerge),
  };
}

function parseMergeMethod(value: unknown): GitHubMergeMethod | null {
  return value === 'SQUASH' || value === 'MERGE' || value === 'REBASE' ? value : null;
}

/**
 * The queue/merge-method read. These strings are exported so a schema test can
 * validate exactly what the client sends against the official GitHub schema.
 * `PullRequest` has no `mergeCommitSha` field: the squash commit is
 * `mergeCommit { oid }`.
 */
export const PULL_REQUEST_QUEUE_STATE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      headRefOid
      isInMergeQueue
      isMergeQueueEnabled
      state
      merged
      mergedAt
      mergeCommit { oid }
      mergeStateStatus
      baseRefName
      mergeQueueEntry { id state position enqueuedAt estimatedTimeToMerge }
      mergeQueue { configuration { mergeMethod } }
    }
  }
}`;

export const ENQUEUE_PULL_REQUEST_MUTATION = `mutation($input: EnqueuePullRequestInput!) {
  enqueuePullRequest(input: $input) {
    mergeQueueEntry { id state position enqueuedAt estimatedTimeToMerge }
  }
}`;

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

/** Mints GitHub App JWTs and per-repository installation tokens. */
class AppGitHubPublisher implements GitHubMergePublisher {
  readonly kind = 'app' as const;
  readonly label: string;
  private privateKey: string | null = null;
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();

  constructor(
    private readonly config: ApiConfig & {
      githubAppId: number;
      githubAppPrivateKeyPath: string;
    },
    label: string,
  ) {
    this.label = label;
  }

  private appJwt(): string {
    if (this.privateKey === null) {
      try {
        this.privateKey = readFileSync(this.config.githubAppPrivateKeyPath, 'utf8');
      } catch {
        throw new GitHubPublishError(
          'GitHub App private key is not readable; the request was not sent',
          { status: null, retryable: false },
        );
      }
    }
    const now = Math.floor(Date.now() / 1000);
    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64url(
      JSON.stringify({ iat: now - 60, exp: now + 540, iss: this.config.githubAppId }),
    );
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${payload}`);
    signer.end();
    return `${header}.${payload}.${signer.sign(this.privateKey).toString('base64url')}`;
  }

  private async request<T>(
    path: string,
    init: { method?: string; token: string; body?: unknown },
  ): Promise<{ data: T; headers: Headers; status: number }> {
    let response: Response;
    try {
      response = await fetch(`${this.config.githubApiBaseUrl}${path}`, {
        method: init.method ?? 'GET',
        headers: {
          authorization: `Bearer ${init.token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(this.config.githubPublishTimeoutMs),
      });
    } catch {
      throw new GitHubPublishError('GitHub did not answer in time; the result is unconfirmed', {
        status: null,
        retryable: true,
      });
    }
    const text = await response.text();
    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500;
      let detail = '';
      try {
        const parsed = text ? (JSON.parse(text) as { message?: unknown }) : null;
        if (parsed && typeof parsed.message === 'string') {
          detail = `: ${parsed.message.slice(0, 240)}`;
        }
      } catch {
        // GitHub returned a non-JSON error page; the status is still useful.
      }
      throw new GitHubPublishError(
        `GitHub request failed with HTTP ${response.status}${detail}${retryable ? ' (retryable)' : ''}`,
        { status: response.status, retryable },
      );
    }
    try {
      return {
        data: (text ? JSON.parse(text) : null) as T,
        headers: response.headers,
        status: response.status,
      };
    } catch {
      throw new GitHubPublishError('GitHub returned unreadable JSON', {
        status: response.status,
        retryable: false,
      });
    }
  }

  private async graphqlRequest<T>(
    query: string,
    variables: Record<string, unknown>,
    token: string,
  ): Promise<T> {
    const endpoint = `${this.config.githubApiBaseUrl.replace(/\/$/, '')}/graphql`;
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(this.config.githubPublishTimeoutMs),
      });
    } catch {
      throw new GitHubPublishError(
        'GitHub GraphQL did not answer in time; the result is unconfirmed',
        {
          status: null,
          retryable: true,
        },
      );
    }
    const text = await response.text();
    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500;
      throw new GitHubPublishError(
        `GitHub GraphQL failed with HTTP ${response.status}${retryable ? ' (retryable)' : ''}`,
        { status: response.status, retryable },
      );
    }
    let parsed: { data?: T; errors?: Array<{ message?: unknown; type?: unknown }> } | null = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      throw new GitHubPublishError('GitHub GraphQL returned unreadable JSON', {
        status: response.status,
        retryable: false,
      });
    }
    if (parsed?.errors && parsed.errors.length > 0) {
      const message = parsed.errors
        .map((error) => (typeof error.message === 'string' ? error.message : String(error)))
        .join('; ')
        .slice(0, 500);
      const type = parsed.errors[0]?.type;
      throw new GitHubPublishError(
        `GitHub GraphQL rejected the request: ${message}${typeof type === 'string' ? ` (${type})` : ''}`,
        { status: response.status, retryable: false },
      );
    }
    if (!parsed || parsed.data === undefined) {
      throw new GitHubPublishError('GitHub GraphQL returned no data', {
        status: response.status,
        retryable: false,
      });
    }
    return parsed.data;
  }

  private async installationToken(fullName: string): Promise<string> {
    const cached = this.tokens.get(fullName);
    if (cached && cached.expiresAt > Date.now() + 60_000) {
      return cached.token;
    }
    const jwt = this.appJwt();
    const installation = await this.request<{ id: number }>(`/repos/${fullName}/installation`, {
      token: jwt,
    });
    const token = await this.request<{ token: string; expires_at: string }>(
      `/app/installations/${installation.data.id}/access_tokens`,
      { method: 'POST', token: jwt },
    );
    const expiresAt = Date.parse(token.data.expires_at);
    this.tokens.set(fullName, {
      token: token.data.token,
      expiresAt: Number.isNaN(expiresAt) ? Date.now() + 50 * 60_000 : expiresAt,
    });
    return token.data.token;
  }

  async createIssue(input: CreateIssueInput): Promise<GitHubIssue> {
    const token = input.userToken ?? (await this.installationToken(input.fullName));
    const body = `${sanitizeIssueBody(input.body)}\n\n${publishMarker(input.operationId)}\n`;
    const created = await this.request<Record<string, unknown>>(`/repos/${input.fullName}/issues`, {
      method: 'POST',
      token,
      body: { title: input.title, body },
    });
    return parseIssue(created.data);
  }

  async findIssueByMarker(
    fullName: string,
    operationId: string,
    options: { notBefore: string },
  ): Promise<GitHubIssue | null> {
    const marker = publishMarker(operationId);
    const notBefore = Date.parse(options.notBefore);
    const token = await this.installationToken(fullName);
    // listForRepo is ordered by creation. Keep paging until the oldest Issue on
    // the page predates the request; stopping at a fixed page count could miss
    // the marker and create a second Issue.
    let path = `/repos/${fullName}/issues?state=all&per_page=100&sort=created&direction=desc`;
    for (let page = 0; page < 100 && path; page += 1) {
      const result = await this.request<Record<string, unknown>[]>(path, { token });
      const found = result.data.find(
        (row) => typeof row.body === 'string' && row.body.includes(marker),
      );
      if (found) {
        return parseIssue(found);
      }
      const oldest = result.data.reduce((value, row) => {
        const createdAt = typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN;
        return Number.isNaN(createdAt) ? value : Math.min(value, createdAt);
      }, Number.POSITIVE_INFINITY);
      // GitHub timestamps have second precision while the request time has
      // milliseconds. Only stop when the whole page is older than the request
      // *second* (plus a small clock-skew margin); a page ending in the same
      // second may still be followed by the marker.
      const cutoff = Number.isFinite(notBefore)
        ? Math.floor(notBefore / 1000) * 1000 - 5_000
        : Number.NEGATIVE_INFINITY;
      const covered = Number.isFinite(notBefore) && oldest < cutoff;
      const link = result.headers.get('link') ?? '';
      const next = /<([^>]+)>;\s*rel="next"/.exec(link);
      if (covered || !next?.[1]) {
        return null;
      }
      path = next[1].replace(this.config.githubApiBaseUrl, '');
    }
    throw new GitHubPublishError(
      'GitHub pagination did not reach the publication request time; the Issue may exist',
      { status: null, retryable: true },
    );
  }

  async getPullRequest(fullName: string, number: number): Promise<GitHubPullRequest> {
    const token = await this.installationToken(fullName);
    const result = await this.request<Record<string, unknown>>(
      `/repos/${fullName}/pulls/${number}`,
      { token },
    );
    return parsePullRequest(result.data);
  }

  async getPullRequestDetail(fullName: string, number: number): Promise<GitHubPullRequestDetail> {
    const token = await this.installationToken(fullName);
    const result = await this.request<Record<string, unknown>>(
      `/repos/${fullName}/pulls/${number}`,
      { token },
    );
    return parsePullRequestDetail(result.data);
  }

  /** Pages through every repository rule that applies to the branch. */
  /**
   * Reads every page of a list endpoint. A missing page means the gate cannot
   * prove the complete result, so it throws instead of silently accepting the
   * first page; the caller keeps merging disabled.
   */
  private async requestPages<T>(path: string, token: string): Promise<T[]> {
    let next = path;
    const rows: T[] = [];
    for (let page = 0; page < 100 && next; page += 1) {
      const result = await this.request<T[]>(next, { token });
      if (!Array.isArray(result.data)) {
        throw new GitHubPublishError('GitHub returned an incomplete page', {
          status: null,
          retryable: true,
        });
      }
      rows.push(...result.data);
      const link = result.headers.get('link') ?? '';
      const match = /<([^>]+)>;\s*rel="next"/.exec(link);
      next = match?.[1]?.replace(this.config.githubApiBaseUrl, '') ?? '';
    }
    if (next) {
      throw new GitHubPublishError('GitHub pagination did not complete', {
        status: null,
        retryable: true,
      });
    }
    return rows;
  }

  /** Check-runs list pages are objects with a `check_runs` array. */
  private async requestCheckRunPages(
    path: string,
    token: string,
  ): Promise<Record<string, unknown>[]> {
    let next = path;
    const rows: Record<string, unknown>[] = [];
    for (let page = 0; page < 100 && next; page += 1) {
      const result = await this.request<unknown>(next, { token });
      const data = result.data;
      const pageRows = Array.isArray(data)
        ? data
        : typeof data === 'object' &&
            data !== null &&
            Array.isArray((data as { check_runs?: unknown }).check_runs)
          ? (data as { check_runs: Record<string, unknown>[] }).check_runs
          : null;
      if (!pageRows) {
        throw new GitHubPublishError('GitHub returned an incomplete check-run page', {
          status: null,
          retryable: true,
        });
      }
      rows.push(...pageRows);
      const link = result.headers.get('link') ?? '';
      const match = /<([^>]+)>;\s*rel="next"/.exec(link);
      next = match?.[1]?.replace(this.config.githubApiBaseUrl, '') ?? '';
    }
    if (next) {
      throw new GitHubPublishError('GitHub check-run pagination did not complete', {
        status: null,
        retryable: true,
      });
    }
    return rows;
  }

  private async getBranchRules(
    fullName: string,
    branch: string,
    token: string,
  ): Promise<unknown[] | null> {
    let next = `/repos/${fullName}/rules/branches/${encodeURIComponent(branch)}?per_page=100`;
    const rules: unknown[] = [];
    for (let page = 0; page < 100 && next; page += 1) {
      let result;
      try {
        result = await this.request<unknown>(next, { token });
      } catch (error) {
        // Only the first request can mean "this branch has no rulesets". A
        // later page failing means the known rules are incomplete; propagate
        // the error so the caller stays disabled.
        if (page === 0 && error instanceof GitHubPublishError && error.options.status === 404) {
          return null;
        }
        throw error;
      }
      if (!Array.isArray(result.data)) {
        throw new GitHubPublishError('GitHub returned an incomplete rules page', {
          status: null,
          retryable: true,
        });
      }
      rules.push(...result.data);
      const link = result.headers.get('link') ?? '';
      const match = /<([^>]+)>;\s*rel="next"/.exec(link);
      next = match?.[1]?.replace(this.config.githubApiBaseUrl, '') ?? '';
    }
    if (next) {
      throw new GitHubPublishError('GitHub rules pagination did not complete', {
        status: null,
        retryable: true,
      });
    }
    return rules;
  }

  /**
   * The target branch's merged merge rules. GitHub layers classic branch
   * protection and repository rulesets: both can apply, and the stricter
   * setting wins for each rule type. Read both and combine; if either source
   * cannot be read the complete rule set is unknown, so the caller keeps
   * merging disabled.
   */
  async getBranchProtection(
    fullName: string,
    branch: string,
  ): Promise<GitHubBranchProtection | null> {
    const token = await this.installationToken(fullName);
    const [classicResult, rulesResult] = await Promise.allSettled([
      this.request<Record<string, unknown>>(
        `/repos/${fullName}/branches/${encodeURIComponent(branch)}/protection`,
        { token },
      ),
      this.getBranchRules(fullName, branch, token),
    ]);
    let classic: GitHubBranchProtection | null = null;
    let ruleset: GitHubBranchProtection | null = null;
    if (classicResult.status === 'fulfilled') {
      classic = parseBranchProtection(classicResult.value.data);
    } else if (
      !(classicResult.reason instanceof GitHubPublishError) ||
      classicResult.reason.options.status !== 404
    ) {
      throw classicResult.reason;
    }
    if (rulesResult.status === 'fulfilled') {
      ruleset = rulesResult.value === null ? null : parseBranchRules(rulesResult.value);
    } else {
      // getBranchRules already maps a first-request 404 to null; any rejection
      // here means an incomplete read, including a later-page 404.
      throw rulesResult.reason;
    }
    return mergeBranchProtections(classic, ruleset);
  }

  async getCommitChecks(fullName: string, ref: string): Promise<GitHubCommitChecks> {
    const token = await this.installationToken(fullName);
    // Both APIs matter and both can be longer than one page. Read every page;
    // an incomplete read throws so the caller stays disabled.
    const [runRows, statusRows] = await Promise.all([
      this.requestCheckRunPages(
        `/repos/${fullName}/commits/${ref}/check-runs?per_page=100&filter=all`,
        token,
      ),
      this.requestPages<Record<string, unknown>>(
        `/repos/${fullName}/commits/${ref}/statuses?per_page=100`,
        token,
      ),
    ]);
    const byContext = new Map<string, GitHubStatusContext>();
    for (const status of parseStatuses(statusRows)) {
      const previous = byContext.get(status.context);
      const previousRank =
        previous?.id ?? (previous?.createdAt ? Date.parse(previous.createdAt) : 0);
      const rank = status.id ?? (status.createdAt ? Date.parse(status.createdAt) : 0);
      if (!previous || rank >= previousRank) byContext.set(status.context, status);
    }
    return { runs: parseCheckRuns(runRows), statuses: [...byContext.values()] };
  }

  async listPullRequestReviews(
    fullName: string,
    number: number,
  ): Promise<GitHubPullRequestReview[]> {
    const token = await this.installationToken(fullName);
    const rows = await this.requestPages<unknown>(
      `/repos/${fullName}/pulls/${number}/reviews?per_page=100`,
      token,
    );
    return parseReviews(rows);
  }

  async listPullRequestFiles(
    fullName: string,
    number: number,
  ): Promise<{ files: GitHubPullRequestFile[]; truncated: boolean }> {
    const token = await this.installationToken(fullName);
    const files: GitHubPullRequestFile[] = [];
    let path: string | null = `/repos/${fullName}/pulls/${number}/files?per_page=100&page=1`;
    let pages = 0;
    let truncated = false;
    while (path && pages < 3) {
      const result: { data: unknown; headers: Headers } = await this.request<unknown>(path, {
        token,
      });
      files.push(...parseFiles(result.data));
      pages += 1;
      const link = result.headers.get('link') ?? '';
      const next = /<([^>]+)>;\s*rel="next"/.exec(link);
      path = next?.[1] ? next[1].replace(this.config.githubApiBaseUrl, '') : null;
      if (path && pages === 3) {
        truncated = true;
      }
    }
    return { files, truncated };
  }

  /**
   * Squash-merges exactly the SHA the member reviewed. GitHub refuses the call
   * when the branch moved, which is the last line of defence against merging a
   * version the member did not see. A merge-queue repository answers with an
   * enqueued result instead of `merged=true`; the worker keeps polling until the
   * real merge lands.
   */
  async mergePullRequest(
    fullName: string,
    number: number,
    input: { sha: string; mergeMethod: 'squash' },
  ): Promise<GitHubMergeResult> {
    const token = await this.installationToken(fullName);
    const result = await this.request<Record<string, unknown>>(
      `/repos/${fullName}/pulls/${number}/merge`,
      {
        method: 'PUT',
        token,
        body: { sha: input.sha, merge_method: input.mergeMethod },
      },
    );
    const message = typeof result.data?.message === 'string' ? result.data.message : '';
    const merged = result.data?.merged === true;
    const sha = nullableString(result.data?.sha);
    return {
      merged,
      sha,
      message,
      enqueued: !merged && (result.status === 202 || /queue/i.test(message)),
      status: result.status,
    };
  }

  /**
   * Reads the PR's real merge-queue state with GitHub's supported GraphQL API.
   * `isMergeQueueEnabled` is authoritative for choosing the enqueue path; a
   * synchronous merge response is never used to guess whether a queue exists.
   */
  async getPullRequestQueueState(
    fullName: string,
    number: number,
  ): Promise<GitHubPullRequestQueueState> {
    const token = await this.installationToken(fullName);
    const [owner, name] = fullName.split('/');
    if (!owner || !name) {
      throw new GitHubPublishError('repository must be owner/name', {
        status: null,
        retryable: false,
      });
    }
    const data = await this.graphqlRequest<{
      repository?: {
        pullRequest?: {
          id?: unknown;
          headRefOid?: unknown;
          isInMergeQueue?: unknown;
          isMergeQueueEnabled?: unknown;
          state?: unknown;
          merged?: unknown;
          mergedAt?: unknown;
          mergeCommit?: { oid?: unknown } | null;
          mergeStateStatus?: unknown;
          baseRefName?: unknown;
          mergeQueueEntry?: unknown;
          mergeQueue?: { configuration?: { mergeMethod?: unknown } | null } | null;
        } | null;
      } | null;
    }>(PULL_REQUEST_QUEUE_STATE_QUERY, { owner, name, number }, token);
    const pull = data.repository?.pullRequest;
    if (!pull || typeof pull.id !== 'string' || typeof pull.headRefOid !== 'string') {
      throw new GitHubPublishError('GitHub returned no pull request for the queue state', {
        status: null,
        retryable: false,
      });
    }
    const merged = pull.merged === true || pull.state === 'MERGED';
    return {
      pullRequestId: pull.id,
      headSha: pull.headRefOid,
      isInMergeQueue: pull.isInMergeQueue === true,
      entry: parseMergeQueueEntry(pull.mergeQueueEntry),
      state: merged ? 'merged' : pull.state === 'OPEN' ? 'open' : 'closed',
      baseBranch: typeof pull.baseRefName === 'string' ? pull.baseRefName : '',
      mergeStateStatus: nullableString(pull.mergeStateStatus),
      mergedAt: nullableString(pull.mergedAt),
      mergeCommitSha: nullableString(pull.mergeCommit?.oid),
      mergeMethod: parseMergeMethod(pull.mergeQueue?.configuration?.mergeMethod),
      isMergeQueueEnabled: pull.isMergeQueueEnabled === true,
    };
  }

  /**
   * Adds the PR to the merge queue with the expected head SHA. GitHub rejects
   * the mutation when the branch moved or the queue is unavailable; the error
   * is propagated so the operation is invalidated rather than silently merged.
   */
  async enqueuePullRequest(
    fullName: string,
    number: number,
    expectedHeadSha: string,
  ): Promise<GitHubEnqueueResult> {
    const state = await this.getPullRequestQueueState(fullName, number);
    if (state.headSha !== expectedHeadSha) {
      return { enqueued: false, entry: null, message: 'PR 已更新，旧 head 不能入队。' };
    }
    if (state.entry) {
      return { enqueued: true, entry: state.entry, message: 'PR 已在合并队列中。' };
    }
    if (!state.isMergeQueueEnabled) {
      return {
        enqueued: false,
        entry: null,
        message: '目标分支未启用 merge queue。',
      };
    }
    if (state.mergeMethod !== 'SQUASH') {
      return {
        enqueued: false,
        entry: null,
        message:
          state.mergeMethod === null
            ? '无法读取合并队列的合并方式；不能保证 squash 合并。'
            : `合并队列使用 ${state.mergeMethod}，与工单要求的 squash 不一致。`,
      };
    }
    const token = await this.installationToken(fullName);
    const data = await this.graphqlRequest<{
      enqueuePullRequest?: { mergeQueueEntry?: unknown } | null;
    }>(
      ENQUEUE_PULL_REQUEST_MUTATION,
      {
        input: { pullRequestId: state.pullRequestId, expectedHeadOid: expectedHeadSha },
      },
      token,
    );
    const entry = parseMergeQueueEntry(data.enqueuePullRequest?.mergeQueueEntry);
    return {
      enqueued: true,
      entry,
      message: entry ? '已加入合并队列。' : 'GitHub 已接受入队请求，等待队列条目。',
    };
  }

  // ---------------------------------------------------------------------------
  // Stage 5 rollback operations
  // ---------------------------------------------------------------------------

  /** The squash commit a merged PR actually landed, from the PR detail. */
  async getMergeCommit(fullName: string, number: number): Promise<string | null> {
    return (await this.getPullRequestDetail(fullName, number)).mergeCommitSha;
  }

  async getBranchTip(fullName: string, branch: string): Promise<GitHubBranchTip | null> {
    const token = await this.installationToken(fullName);
    try {
      const result = await this.request<Record<string, unknown>>(
        `/repos/${fullName}/branches/${encodeURIComponent(branch)}`,
        { token },
      );
      const commit = result.data.commit as { sha?: unknown } | undefined;
      const sha = nullableString(commit?.sha);
      if (!sha) {
        throw new GitHubPublishError('GitHub returned a branch without a commit', {
          status: null,
          retryable: false,
        });
      }
      return { name: branch, sha };
    } catch (error) {
      if (error instanceof GitHubPublishError && error.options.status === 404) return null;
      throw error;
    }
  }

  async getCommit(fullName: string, sha: string): Promise<GitHubCommitRef> {
    const token = await this.installationToken(fullName);
    const result = await this.request<Record<string, unknown>>(
      `/repos/${fullName}/git/commits/${sha}`,
      { token },
    );
    return parseCommitRef(result.data);
  }

  /**
   * The real diff between two commits, paged. Truncation is reported rather than
   * silently assumed complete, because a member must see every file the reverse
   * application changes.
   */
  async compareCommits(
    fullName: string,
    base: string,
    head: string,
  ): Promise<GitHubCommitComparison> {
    const token = await this.installationToken(fullName);
    const files: GitHubPullRequestFile[] = [];
    let next: string | null = `/repos/${fullName}/compare/${base}...${head}?per_page=100&page=1`;
    let pages = 0;
    let truncated = false;
    let summary: { status: GitHubCommitComparison['status']; aheadBy: number; behindBy: number } = {
      status: 'ahead',
      aheadBy: 0,
      behindBy: 0,
    };
    const allowed = new Set(['ahead', 'behind', 'identical', 'diverged']);
    while (next && pages < 10) {
      const result: { data: unknown; headers: Headers } = await this.request<unknown>(next, {
        token,
      });
      const data = result.data as {
        status?: unknown;
        ahead_by?: unknown;
        behind_by?: unknown;
        files?: unknown;
      } | null;
      if (!data || typeof data !== 'object') {
        throw new GitHubPublishError('GitHub returned an incomplete comparison', {
          status: null,
          retryable: true,
        });
      }
      if (pages === 0) {
        const status = typeof data.status === 'string' ? data.status : '';
        summary = {
          status: allowed.has(status) ? (status as GitHubCommitComparison['status']) : 'ahead',
          aheadBy: nullableNumber(data.ahead_by) ?? 0,
          behindBy: nullableNumber(data.behind_by) ?? 0,
        };
      }
      files.push(...parseFiles(data.files ?? []));
      pages += 1;
      const link = result.headers.get('link') ?? '';
      const match = /<([^>]+)>;\s*rel="next"/.exec(link);
      next = match?.[1]?.replace(this.config.githubApiBaseUrl, '') ?? null;
      if (next && pages === 10) truncated = true;
    }
    return { ...summary, files, truncated };
  }

  /**
   * GitHub's own revert. GitHub reads the PR's merge commit, creates
   * `revert-<n>-<branch>` at the current target tip and opens a PR. A conflict is
   * reported as an HTTP 422/409 with GitHub's message; the caller turns that into
   * the member-visible 「需要处理冲突」 state.
   */
  async revertPullRequest(
    fullName: string,
    number: number,
    input: { title: string; body: string },
  ): Promise<GitHubPullRequest> {
    const token = await this.installationToken(fullName);
    const detail = await this.getPullRequestDetail(fullName, number);
    if (detail.state !== 'merged') {
      throw new GitHubPublishError('只能回滚已合并的 PR', { status: 422, retryable: false });
    }
    const data = await this.graphqlRequest<{
      revertPullRequest?: {
        revertPullRequest?: {
          id?: unknown;
          databaseId?: unknown;
          number?: unknown;
          url?: unknown;
          headRefName?: unknown;
          headRefOid?: unknown;
          merged?: unknown;
          state?: unknown;
        } | null;
      } | null;
    }>(
      REVERT_PULL_REQUEST_MUTATION,
      {
        input: {
          pullRequestId: await this.pullRequestNodeId(fullName, number, token),
          title: input.title,
          body: input.body,
        },
      },
      token,
    );
    const created = data.revertPullRequest?.revertPullRequest;
    if (!created || typeof created.url !== 'string' || typeof created.number !== 'number') {
      throw new GitHubPublishError('GitHub 未返回产物', { status: null, retryable: false });
    }
    // `id` is a GraphQL node id string; the numeric database id is `databaseId`
    // and is what the audit stores (a NaN id would fail the bigint insert).
    const databaseId = nullableNumber(created.databaseId);
    if (databaseId === null) {
      throw new GitHubPublishError('GitHub 未返回 PR 的数字 ID', {
        status: null,
        retryable: false,
      });
    }
    return {
      id: databaseId,
      number: Number(created.number),
      url: created.url,
      state: created.merged === true ? 'merged' : created.state === 'OPEN' ? 'open' : 'closed',
      headSha: typeof created.headRefOid === 'string' ? created.headRefOid : '',
      headRefName: typeof created.headRefName === 'string' ? created.headRefName : null,
      authorLogin: null,
      authorId: null,
    };
  }

  private async pullRequestNodeId(
    fullName: string,
    number: number,
    token: string,
  ): Promise<string> {
    const data = await this.graphqlRequest<{
      repository?: { pullRequest?: { id?: unknown } | null } | null;
    }>(
      `query($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
      }`,
      { owner: fullName.split('/')[0], name: fullName.split('/')[1], number },
      token,
    );
    const id = data.repository?.pullRequest?.id;
    if (typeof id !== 'string' || id.length === 0) {
      throw new GitHubPublishError('GitHub 未返回 PR 的节点标识', {
        status: null,
        retryable: false,
      });
    }
    return id;
  }

  async listPullRequestCommits(
    fullName: string,
    number: number,
  ): Promise<Array<{ sha: string; parents: string[]; message: string }>> {
    const token = await this.installationToken(fullName);
    const rows = await this.requestPages<Record<string, unknown>>(
      `/repos/${fullName}/pulls/${number}/commits?per_page=100`,
      token,
    );
    return rows
      .map((row) => {
        const parents = Array.isArray(row.parents)
          ? (row.parents as Array<{ sha?: unknown }>)
              .map((parent) => (typeof parent.sha === 'string' ? parent.sha : ''))
              .filter((sha) => sha.length > 0)
          : [];
        const commit = row.commit as { message?: unknown } | undefined;
        return {
          sha: typeof row.sha === 'string' ? row.sha : '',
          parents,
          message: typeof commit?.message === 'string' ? commit.message : '',
        };
      })
      .filter((commit) => commit.sha.length > 0);
  }

  /**
   * Creates a branch at an exact commit. GitHub answers 422 when the ref exists;
   * that is reported as `false` so a retried creation is idempotent instead of
   * overwriting someone else's branch.
   */
  async createBranch(fullName: string, branch: string, sha: string): Promise<boolean> {
    const token = await this.installationToken(fullName);
    try {
      await this.request(`/repos/${fullName}/git/refs`, {
        method: 'POST',
        token,
        body: { ref: `refs/heads/${branch}`, sha },
      });
      return true;
    } catch (error) {
      if (error instanceof GitHubPublishError && error.options.status === 422) return false;
      throw error;
    }
  }

  async deleteBranch(fullName: string, branch: string): Promise<void> {
    const token = await this.installationToken(fullName);
    try {
      await this.request(`/repos/${fullName}/git/refs/heads/${encodeURIComponent(branch)}`, {
        method: 'DELETE',
        token,
      });
    } catch (error) {
      if (error instanceof GitHubPublishError && error.options.status === 404) return;
      throw error;
    }
  }

  /** Every entry of a commit's tree, recursively. Truncation is reported, never hidden. */
  async getTree(
    fullName: string,
    sha: string,
  ): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
    const token = await this.installationToken(fullName);
    const result = await this.request<{ tree?: unknown; truncated?: unknown }>(
      `/repos/${fullName}/git/trees/${sha}?recursive=1`,
      { token },
    );
    const rows = Array.isArray(result.data.tree) ? result.data.tree : [];
    const entries: TreeEntry[] = [];
    for (const row of rows) {
      if (typeof row !== 'object' || row === null) continue;
      const record = row as { path?: unknown; mode?: unknown; type?: unknown; sha?: unknown };
      if (
        typeof record.path !== 'string' ||
        typeof record.mode !== 'string' ||
        typeof record.type !== 'string' ||
        typeof record.sha !== 'string'
      ) {
        continue;
      }
      entries.push({ path: record.path, mode: record.mode, type: record.type, sha: record.sha });
    }
    return { entries, truncated: result.data.truncated === true };
  }

  async createBlob(
    fullName: string,
    content: Buffer,
    encoding: 'base64' | 'utf-8',
  ): Promise<string> {
    const token = await this.installationToken(fullName);
    const result = await this.request<{ sha?: unknown }>(`/repos/${fullName}/git/blobs`, {
      method: 'POST',
      token,
      body:
        encoding === 'base64'
          ? { content: content.toString('base64'), encoding: 'base64' }
          : { content: content.toString('utf8'), encoding: 'utf-8' },
    });
    const sha = nullableString(result.data.sha);
    if (!sha) {
      throw new GitHubPublishError('GitHub returned a blob without a SHA', {
        status: null,
        retryable: false,
      });
    }
    return sha;
  }

  async createTree(
    fullName: string,
    baseTree: string,
    entries: Array<{ path: string; mode: string; type: string; sha: string | null }>,
  ): Promise<string> {
    const token = await this.installationToken(fullName);
    const result = await this.request<{ sha?: unknown }>(`/repos/${fullName}/git/trees`, {
      method: 'POST',
      token,
      // Nested paths are accepted by this endpoint (verified against the real
      // API): a path such as `a/b/c.txt` creates the intermediate trees.
      body: {
        base_tree: baseTree,
        tree: entries.map((entry) =>
          entry.sha === null
            ? { path: entry.path, mode: entry.mode, type: entry.type, sha: null }
            : { path: entry.path, mode: entry.mode, type: entry.type, sha: entry.sha },
        ),
      },
    });
    const sha = nullableString(result.data.sha);
    if (!sha) {
      throw new GitHubPublishError('GitHub returned a tree without a SHA', {
        status: null,
        retryable: false,
      });
    }
    return sha;
  }

  async createCommit(
    fullName: string,
    input: {
      message: string;
      tree: string;
      parents: string[];
      author: { name: string; email: string; date: string };
    },
  ): Promise<string> {
    const token = await this.installationToken(fullName);
    const result = await this.request<{ sha?: unknown }>(`/repos/${fullName}/git/commits`, {
      method: 'POST',
      token,
      body: {
        message: input.message,
        tree: input.tree,
        parents: input.parents,
        author: input.author,
        committer: input.author,
      },
    });
    const sha = nullableString(result.data.sha);
    if (!sha) {
      throw new GitHubPublishError('GitHub returned a commit without a SHA', {
        status: null,
        retryable: false,
      });
    }
    return sha;
  }

  async updateBranch(
    fullName: string,
    branch: string,
    sha: string,
    options: { force: boolean },
  ): Promise<void> {
    const token = await this.installationToken(fullName);
    await this.request(`/repos/${fullName}/git/refs/heads/${encodeURIComponent(branch)}`, {
      method: 'PATCH',
      token,
      body: { sha, force: options.force },
    });
  }

  async createPullRequest(
    fullName: string,
    input: { title: string; body: string; head: string; base: string; draft?: boolean },
  ): Promise<GitHubPullRequest> {
    const token = await this.installationToken(fullName);
    const result = await this.request<Record<string, unknown>>(`/repos/${fullName}/pulls`, {
      method: 'POST',
      token,
      body: {
        title: input.title,
        body: input.body,
        head: input.head,
        base: input.base,
        draft: input.draft ?? false,
      },
    });
    return parsePullRequest(result.data);
  }

  /**
   * Finds a PR by head branch. A lost revert response leaves a real PR behind;
   * adopting it on retry is what prevents a second rollback PR for one request.
   */
  async findPullRequestByHead(fullName: string, head: string): Promise<GitHubPullRequest | null> {
    const token = await this.installationToken(fullName);
    const [owner] = fullName.split('/');
    const result = await this.request<Record<string, unknown>[]>(
      `/repos/${fullName}/pulls?state=all&head=${encodeURIComponent(`${owner}:${head}`)}&per_page=10`,
      { token },
    );
    const rows = Array.isArray(result.data) ? result.data : [];
    const match = rows.find((row) => {
      const rowHead = row.head as { ref?: unknown } | undefined;
      return rowHead?.ref === head;
    });
    return match ? parsePullRequest(match) : null;
  }

  async getFileContent(
    fullName: string,
    path: string,
    ref: string,
  ): Promise<{ content: string; sha: string; encoding: string } | null> {
    const token = await this.installationToken(fullName);
    try {
      const result = await this.request<{
        content?: unknown;
        sha?: unknown;
        encoding?: unknown;
      }>(
        `/repos/${fullName}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`,
        { token },
      );
      if (typeof result.data.content !== 'string' || typeof result.data.sha !== 'string') {
        return null;
      }
      return {
        content: result.data.content,
        sha: result.data.sha,
        encoding: typeof result.data.encoding === 'string' ? result.data.encoding : 'base64',
      };
    } catch (error) {
      if (error instanceof GitHubPublishError && error.options.status === 404) return null;
      throw error;
    }
  }
}

export const REVERT_PULL_REQUEST_MUTATION = `mutation($input: RevertPullRequestInput!) {
  revertPullRequest(input: $input) {
    revertPullRequest {
      id
      databaseId
      number
      url
      headRefName
      baseRefName
      headRefOid
      isDraft
      state
      title
    }
  }
}`;

function parseCommitRef(row: Record<string, unknown>): GitHubCommitRef {
  const commit = row.commit as
    | { message?: unknown; tree?: { sha?: unknown }; parent?: unknown }
    | undefined;
  const parents = Array.isArray(row.parents)
    ? (row.parents as Array<{ sha?: unknown }>)
        .map((parent) => (typeof parent.sha === 'string' ? parent.sha : ''))
        .filter((sha) => sha.length > 0)
    : Array.isArray(commit?.parent)
      ? (commit.parent as Array<{ sha?: unknown }>)
          .map((parent) => (typeof parent.sha === 'string' ? parent.sha : ''))
          .filter((sha) => sha.length > 0)
      : [];
  const sha = typeof row.sha === 'string' ? row.sha : '';
  const treeSha =
    typeof row.tree === 'object' && row.tree !== null
      ? nullableString((row.tree as { sha?: unknown }).sha)
      : (nullableString(commit?.tree?.sha) ?? null);
  if (!sha || !treeSha) {
    throw new GitHubPublishError('GitHub returned a commit without identity or tree', {
      status: null,
      retryable: false,
    });
  }
  return {
    sha,
    treeSha,
    parents,
    message:
      typeof row.message === 'string'
        ? row.message
        : typeof commit?.message === 'string'
          ? commit.message
          : '',
  };
}

/**
 * Builds the publisher from configuration. The App identity is preferred;
 * the dedicated-account CLI is an explicit fallback whose identity is recorded
 * so a deployment never claims App authorship it does not have.
 */
export function createGitHubPublisher(config: ApiConfig): GitHubPublisher {
  if (config.githubAppId && config.githubAppPrivateKeyPath) {
    const slug = config.githubAppSlug ?? 'moyu-publisher';
    return new AppGitHubPublisher(
      {
        ...config,
        githubAppId: config.githubAppId,
        githubAppPrivateKeyPath: config.githubAppPrivateKeyPath,
      },
      `${slug}[bot]`,
    );
  }
  return new UnconfiguredGitHubPublisher();
}

/**
 * Publishing without an App installation is not allowed to fall back to a
 * member or a dedicated personal account. The organisation page and publish
 * preview show "waiting for administrator" instead.
 */
class UnconfiguredGitHubPublisher implements GitHubPublisher {
  readonly kind = 'unconfigured' as const;
  readonly label = 'unconfigured';

  private unavailable(): never {
    throw new GitHubPublishError(
      'GitHub App installation identity is not configured; an administrator must configure it before publishing',
      { status: null, retryable: false },
    );
  }

  async createIssue(): Promise<GitHubIssue> {
    return this.unavailable();
  }

  async findIssueByMarker(): Promise<GitHubIssue | null> {
    return this.unavailable();
  }

  async getPullRequest(): Promise<GitHubPullRequest> {
    return this.unavailable();
  }
}
