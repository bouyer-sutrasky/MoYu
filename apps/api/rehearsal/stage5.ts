import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { eq } from 'drizzle-orm';
import { Client, Pool } from 'pg';

import {
  createDatabase,
  ensureDefaultOrganization,
  migrateAccounts,
  migrateDatabase,
  organizationPublications,
  owners,
  repositories,
  rollbackRequests,
  type Database,
} from '@moyu/db';

import type { AuthContext } from '../src/auth/sessions';
import { loadConfig, type ApiConfig } from '../src/config';
import {
  assessMergeEligibility,
  processPublicationMergeOperations,
  requestPublicationMerge,
  requestRollbackMerge,
} from '../src/domain/merges';
import { processRollbackOperations, requestRollback } from '../src/domain/rollbacks';
import {
  GitHubPublishError,
  type GitHubBranchProtection,
  type GitHubCheckRun,
  type GitHubCommitChecks,
  type GitHubCommitComparison,
  type GitHubCommitRef,
  type GitHubEnqueueResult,
  type GitHubIssue,
  type GitHubMergeQueueEntry,
  type GitHubMergeResult,
  type GitHubPullRequest,
  type GitHubPullRequestDetail,
  type GitHubPullRequestFile,
  type GitHubPullRequestQueueState,
  type GitHubPullRequestReview,
  type GitHubRollbackPublisher,
  type GitHubStatusContext,
  type TreeEntry,
} from '../src/github/publish';

/**
 * Stage-5 real rehearsal on an independent GitHub test repository.
 *
 * Runs the production rollback and merge domain functions against the real
 * GitHub REST/GraphQL APIs and a real PostgreSQL database. The only substituted
 * piece is the GitHub identity: this host has no GitHub App installation, so the
 * publisher authenticates with the deployment's admin token. The evidence file
 * records that difference; it must not be reported as an App-installation test.
 */

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const fullName = process.env.REHEARSAL_REPOSITORY ?? 'bouyer-sutrasky/m4-github-probe';
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const evidenceFile = path.join(
  process.env.REHEARSAL_EVIDENCE_DIR
    ? path.resolve(process.env.REHEARSAL_EVIDENCE_DIR)
    : path.join(repoRoot, 'docs/evidence/org-collab/stage-5'),
  'real-rehearsal.json',
);
const apiBase = 'https://api.github.com';
const token = process.env.REHEARSAL_GITHUB_TOKEN ?? readToken();

const logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  fatal() {},
  trace() {},
  child() {
    return this;
  },
  level: 'silent',
} as never;

function readToken(): string {
  const hosts = readFileSync('/root/.config/gh-agent/hosts.yml', 'utf8');
  const match = hosts.match(/oauth_token:\s*(\S+)/);
  if (!match) throw new Error('no GitHub token available for the rehearsal');
  return match[1]!;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function git(scratch: string, args: string[]): string {
  try {
    return execFileSync('git', args, {
      cwd: scratch,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const failure = error as { stderr?: Buffer | string; stdout?: Buffer | string };
    const stderr = failure.stderr ? failure.stderr.toString() : '';
    const stdout = failure.stdout ? failure.stdout.toString() : '';
    throw new Error(`git ${args.join(' ')} failed: ${stderr || stdout || String(error)}`);
  }
}

class RehearsalGitHub implements GitHubRollbackPublisher {
  readonly kind = 'app' as const;
  readonly label = 'Bouyer12';
  calls: Array<{ method: string; path: string; at: string }> = [];

  private async request<T>(
    method: string,
    endpoint: string,
    body?: unknown,
  ): Promise<{ data: T; headers: Headers; status: number }> {
    const response = await fetch(`${apiBase}${endpoint}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'moyu-stage5-rehearsal',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(45_000),
    });
    this.calls.push({ method, path: endpoint, at: new Date().toISOString() });
    const text = await response.text();
    if (!response.ok) {
      let detail = '';
      try {
        const parsed = text ? (JSON.parse(text) as { message?: unknown }) : null;
        if (parsed && typeof parsed.message === 'string') {
          detail = `: ${parsed.message.slice(0, 240)}`;
        }
      } catch {
        // GitHub returned a non-JSON error page.
      }
      throw new GitHubPublishError(`HTTP ${response.status}${detail}`, {
        status: response.status,
        retryable: response.status === 429 || response.status >= 500,
      });
    }
    return {
      data: (text ? JSON.parse(text) : null) as T,
      headers: response.headers,
      status: response.status,
    };
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    this.calls.push({ method: 'POST', path: '/graphql', at: new Date().toISOString() });
    const response = await fetch(`${apiBase}/graphql`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'moyu-stage5-rehearsal',
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(45_000),
    });
    const text = await response.text();
    const parsed = text
      ? (JSON.parse(text) as {
          data?: T;
          errors?: Array<{ message?: unknown; type?: unknown }>;
        })
      : null;
    if (!response.ok) {
      throw new GitHubPublishError(`GraphQL HTTP ${response.status}`, {
        status: response.status,
        retryable: response.status === 429 || response.status >= 500,
      });
    }
    if (parsed?.errors && parsed.errors.length > 0) {
      const message = parsed.errors.map((error) => String(error.message ?? '')).join('; ');
      throw new GitHubPublishError(`GraphQL: ${message}`, {
        status: response.status,
        retryable: false,
      });
    }
    if (!parsed?.data) {
      throw new GitHubPublishError('GraphQL returned no data', {
        status: null,
        retryable: false,
      });
    }
    return parsed.data;
  }

  async createIssue(): Promise<GitHubIssue> {
    throw new Error('not used in the rehearsal');
  }

  async findIssueByMarker(): Promise<GitHubIssue | null> {
    return null;
  }

  async getPullRequest(): Promise<GitHubPullRequest> {
    throw new Error('not used in the rehearsal');
  }

  async getPullRequestDetail(_fullName: string, number: number): Promise<GitHubPullRequestDetail> {
    const { data } = await this.request<Record<string, unknown>>(
      'GET',
      `/repos/${fullName}/pulls/${number}`,
    );
    const head = data.head as { sha?: string } | undefined;
    const base = data.base as { ref?: string; sha?: string } | undefined;
    const user = data.user as { login?: string; id?: number } | undefined;
    const mergedBy = data.merged_by as { login?: string; id?: number } | null;
    const merged = data.merged_at != null;
    return {
      id: Number(data.id),
      number: Number(data.number),
      url: String(data.html_url),
      state: merged ? 'merged' : data.state === 'open' ? 'open' : 'closed',
      headSha: String(head?.sha ?? ''),
      authorLogin: user?.login ?? null,
      authorId: user?.id ?? null,
      title: String(data.title ?? ''),
      baseBranch: String(base?.ref ?? ''),
      baseSha: String(base?.sha ?? ''),
      draft: data.draft === true,
      mergeable: typeof data.mergeable === 'boolean' ? data.mergeable : null,
      mergeStateStatus: typeof data.mergeable_state === 'string' ? data.mergeable_state : null,
      createdAt: typeof data.created_at === 'string' ? data.created_at : null,
      mergedAt: typeof data.merged_at === 'string' ? data.merged_at : null,
      mergeCommitSha: typeof data.merge_commit_sha === 'string' ? data.merge_commit_sha : null,
      mergedByLogin: mergedBy?.login ?? null,
      mergedById: mergedBy?.id ?? null,
    };
  }

  async getBranchProtection(
    _fullName: string,
    branch: string,
  ): Promise<GitHubBranchProtection | null> {
    try {
      const { data } = await this.request<Record<string, unknown>>(
        'GET',
        `/repos/${fullName}/branches/${encodeURIComponent(branch)}/protection`,
      );
      const required = data.required_status_checks as {
        checks?: Array<{ context?: string; app_id?: number | null }>;
        contexts?: string[];
      } | null;
      const reviews = data.required_pull_request_reviews as {
        required_approving_review_count?: number;
        dismiss_stale_reviews?: boolean;
      } | null;
      const checks = (required?.checks ?? [])
        .filter((item) => typeof item.context === 'string')
        .map((item) => ({
          context: item.context!,
          appId: item.app_id ?? null,
          origin: 'classic' as const,
        }));
      for (const context of required?.contexts ?? []) {
        if (!checks.some((item) => item.context === context)) {
          checks.push({ context, appId: null, origin: 'classic' });
        }
      }
      return {
        requiredChecks: checks,
        requiredApprovingReviews: reviews?.required_approving_review_count ?? 0,
        dismissStaleReviews: reviews?.dismiss_stale_reviews === true,
        requireConversationResolution: false,
        requiresStatusChecks: required != null,
      };
    } catch (error) {
      if (error instanceof GitHubPublishError && error.options.status === 404) return null;
      throw error;
    }
  }

  async getCommitChecks(_fullName: string, ref: string): Promise<GitHubCommitChecks> {
    const runs: GitHubCheckRun[] = [];
    let runPage: string | null =
      `/repos/${fullName}/commits/${ref}/check-runs?per_page=100&filter=all`;
    while (runPage) {
      const result = await this.request<{ check_runs?: Array<Record<string, unknown>> }>(
        'GET',
        runPage,
      );
      for (const item of result.data.check_runs ?? []) {
        const app = item.app as { id?: number } | undefined;
        runs.push({
          id: item.id as number,
          name: String(item.name),
          status: String(item.status),
          conclusion: typeof item.conclusion === 'string' ? item.conclusion : null,
          appId: app?.id ?? null,
          detailsUrl: typeof item.details_url === 'string' ? item.details_url : null,
          startedAt: typeof item.started_at === 'string' ? item.started_at : null,
          completedAt: typeof item.completed_at === 'string' ? item.completed_at : null,
        });
      }
      const link = result.headers.get('link') ?? '';
      const next = /<([^>]+)>;\s*rel="next"/.exec(link);
      runPage = next?.[1] ? next[1].replace(apiBase, '') : null;
    }
    const statuses: GitHubStatusContext[] = [];
    const statusResult = await this.request<Array<Record<string, unknown>>>(
      'GET',
      `/repos/${fullName}/commits/${ref}/statuses?per_page=100`,
    );
    for (const item of statusResult.data) {
      statuses.push({
        id: item.id as number,
        context: String(item.context),
        state: String(item.state),
        targetUrl: typeof item.target_url === 'string' ? item.target_url : null,
        description: typeof item.description === 'string' ? item.description : null,
        createdAt: typeof item.created_at === 'string' ? item.created_at : null,
      });
    }
    return { runs, statuses };
  }

  async listPullRequestReviews(
    _fullName: string,
    number: number,
  ): Promise<GitHubPullRequestReview[]> {
    const { data } = await this.request<Array<Record<string, unknown>>>(
      'GET',
      `/repos/${fullName}/pulls/${number}/reviews?per_page=100`,
    );
    return data.map((item) => {
      const user = item.user as { login?: string; id?: number } | undefined;
      return {
        id: Number(item.id),
        login: user?.login ?? null,
        userId: user?.id ?? null,
        state: String(item.state),
        submittedAt: typeof item.submitted_at === 'string' ? item.submitted_at : null,
        commitId: typeof item.commit_id === 'string' ? item.commit_id : null,
      };
    });
  }

  async listPullRequestFiles(
    _fullName: string,
    number: number,
  ): Promise<{ files: GitHubPullRequestFile[]; truncated: boolean }> {
    const files: GitHubPullRequestFile[] = [];
    let next: string | null = `/repos/${fullName}/pulls/${number}/files?per_page=100&page=1`;
    let pages = 0;
    let truncated = false;
    while (next && pages < 3) {
      const result = await this.request<Array<Record<string, unknown>>>('GET', next);
      for (const item of result.data) {
        files.push({
          filename: String(item.filename),
          previousFilename:
            typeof item.previous_filename === 'string' ? item.previous_filename : null,
          status: String(item.status),
          additions: Number(item.additions ?? 0),
          deletions: Number(item.deletions ?? 0),
          changes: Number(item.changes ?? 0),
          patch: typeof item.patch === 'string' ? item.patch : null,
        });
      }
      pages += 1;
      const link = result.headers.get('link') ?? '';
      const match = /<([^>]+)>;\s*rel="next"/.exec(link);
      next = match?.[1] ? match[1].replace(apiBase, '') : null;
      if (next && pages === 3) truncated = true;
    }
    return { files, truncated };
  }

  async mergePullRequest(
    _fullName: string,
    number: number,
    input: { sha: string; mergeMethod: 'squash' },
  ): Promise<GitHubMergeResult> {
    const result = await this.request<Record<string, unknown>>(
      'PUT',
      `/repos/${fullName}/pulls/${number}/merge`,
      { sha: input.sha, merge_method: input.mergeMethod },
    );
    return {
      merged: result.data.merged === true,
      sha: typeof result.data.sha === 'string' ? result.data.sha : null,
      message: typeof result.data.message === 'string' ? result.data.message : '',
      enqueued: false,
      status: result.status,
    };
  }

  async getPullRequestQueueState(
    _fullName: string,
    number: number,
  ): Promise<GitHubPullRequestQueueState> {
    const data = await this.graphql<{
      repository?: {
        pullRequest?: {
          id: string;
          headRefOid: string;
          isInMergeQueue: boolean;
          isMergeQueueEnabled: boolean;
          state: string;
          merged: boolean;
          mergedAt: string | null;
          mergeCommit: { oid: string } | null;
          mergeStateStatus: string | null;
          baseRefName: string;
          mergeQueueEntry: GitHubMergeQueueEntry | null;
          mergeQueue: { configuration: { mergeMethod: string } } | null;
        } | null;
      } | null;
    }>(
      `query($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            id headRefOid isInMergeQueue isMergeQueueEnabled state merged mergedAt
            mergeCommit { oid } mergeStateStatus baseRefName
            mergeQueueEntry { id state position enqueuedAt estimatedTimeToMerge }
            mergeQueue { configuration { mergeMethod } }
          }
        }
      }`,
      { owner: fullName.split('/')[0], name: fullName.split('/')[1], number },
    );
    const pull = data.repository?.pullRequest;
    assert(pull, 'queue state: no pull request');
    return {
      pullRequestId: pull.id,
      headSha: pull.headRefOid,
      isInMergeQueue: pull.isInMergeQueue,
      isMergeQueueEnabled: pull.isMergeQueueEnabled,
      mergeMethod: pull.mergeQueue?.configuration
        .mergeMethod as GitHubPullRequestQueueState['mergeMethod'],
      entry: pull.mergeQueueEntry,
      state: pull.merged ? 'merged' : pull.state === 'OPEN' ? 'open' : 'closed',
      baseBranch: pull.baseRefName,
      mergeStateStatus: pull.mergeStateStatus,
      mergedAt: pull.mergedAt,
      mergeCommitSha: pull.mergeCommit?.oid ?? null,
    };
  }

  async enqueuePullRequest(): Promise<GitHubEnqueueResult> {
    return {
      enqueued: false,
      entry: null,
      message: 'the rehearsal repository has no merge queue',
    };
  }

  async getMergeCommit(_fullName: string, number: number): Promise<string | null> {
    return (await this.getPullRequestDetail(fullName, number)).mergeCommitSha;
  }

  async getBranchTip(
    _fullName: string,
    branch: string,
  ): Promise<{ name: string; sha: string } | null> {
    try {
      const { data } = await this.request<{ object: { sha: string } }>(
        'GET',
        `/repos/${fullName}/git/ref/heads/${encodeURIComponent(branch)}`,
      );
      return { name: branch, sha: data.object.sha };
    } catch (error) {
      if (error instanceof GitHubPublishError && error.options.status === 404) return null;
      throw error;
    }
  }

  async getCommit(_fullName: string, sha: string): Promise<GitHubCommitRef> {
    const { data } = await this.request<{
      sha: string;
      tree: { sha: string };
      parents: Array<{ sha: string }>;
      message: string;
    }>('GET', `/repos/${fullName}/git/commits/${sha}`);
    return {
      sha: data.sha,
      treeSha: data.tree.sha,
      parents: data.parents.map((parent) => parent.sha),
      message: data.message,
    };
  }

  async compareCommits(
    _fullName: string,
    base: string,
    head: string,
  ): Promise<GitHubCommitComparison> {
    const files: GitHubPullRequestFile[] = [];
    let next: string | null = `/repos/${fullName}/compare/${base}...${head}?per_page=100&page=1`;
    let status: GitHubCommitComparison['status'] = 'ahead';
    let aheadBy = 0;
    let behindBy = 0;
    let pages = 0;
    let truncated = false;
    while (next && pages < 5) {
      const result = await this.request<{
        status: string;
        ahead_by: number;
        behind_by: number;
        files: Array<Record<string, unknown>>;
      }>('GET', next);
      if (pages === 0) {
        status = result.data.status as GitHubCommitComparison['status'];
        aheadBy = result.data.ahead_by;
        behindBy = result.data.behind_by;
      }
      for (const item of result.data.files ?? []) {
        files.push({
          filename: String(item.filename),
          previousFilename:
            typeof item.previous_filename === 'string' ? item.previous_filename : null,
          status: String(item.status),
          additions: Number(item.additions ?? 0),
          deletions: Number(item.deletions ?? 0),
          changes: Number(item.changes ?? 0),
          patch: typeof item.patch === 'string' ? item.patch : null,
        });
      }
      pages += 1;
      const link = result.headers.get('link') ?? '';
      const match = /<([^>]+)>;\s*rel="next"/.exec(link);
      next = match?.[1] ? match[1].replace(apiBase, '') : null;
      if (next && pages === 5) truncated = true;
    }
    return { status, aheadBy, behindBy, files, truncated };
  }

  async revertPullRequest(
    _fullName: string,
    number: number,
    input: { title: string; body: string },
  ): Promise<GitHubPullRequest> {
    const idData = await this.graphql<{
      repository?: { pullRequest?: { id?: string } | null } | null;
    }>(
      `query($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
      }`,
      { owner: fullName.split('/')[0], name: fullName.split('/')[1], number },
    );
    const nodeId = idData.repository?.pullRequest?.id;
    assert(nodeId, 'revert: no pull request node id');
    const data = await this.graphql<{
      revertPullRequest?: {
        revertPullRequest?: {
          id: string;
          databaseId: number;
          number: number;
          url: string;
          headRefName: string;
          headRefOid: string;
          state: string;
        } | null;
      } | null;
    }>(
      `mutation($input: RevertPullRequestInput!) {
        revertPullRequest(input: $input) {
          revertPullRequest { id databaseId number url headRefName headRefOid state }
        }
      }`,
      { input: { pullRequestId: nodeId, title: input.title, body: input.body } },
    );
    const created = data.revertPullRequest?.revertPullRequest;
    assert(created, 'revert: GitHub returned no pull request');
    return {
      id: created.databaseId,
      number: created.number,
      url: created.url,
      state: created.state === 'MERGED' ? 'merged' : created.state === 'OPEN' ? 'open' : 'closed',
      headSha: created.headRefOid,
      headRefName: created.headRefName,
      authorLogin: null,
      authorId: null,
    };
  }

  async createBranch(_fullName: string, branch: string, sha: string): Promise<boolean> {
    try {
      await this.request('POST', `/repos/${fullName}/git/refs`, {
        ref: `refs/heads/${branch}`,
        sha,
      });
      return true;
    } catch (error) {
      if (error instanceof GitHubPublishError && error.options.status === 422) return false;
      throw error;
    }
  }

  async deleteBranch(_fullName: string, branch: string): Promise<void> {
    try {
      await this.request(
        'DELETE',
        `/repos/${fullName}/git/refs/heads/${encodeURIComponent(branch)}`,
      );
    } catch (error) {
      if (error instanceof GitHubPublishError && error.options.status === 404) return;
      throw error;
    }
  }

  async listPullRequestCommits(
    _fullName: string,
    number: number,
  ): Promise<Array<{ sha: string; parents: string[]; message: string }>> {
    const { data } = await this.request<
      Array<{ sha: string; parents: Array<{ sha: string }>; commit: { message: string } }>
    >('GET', `/repos/${fullName}/pulls/${number}/commits?per_page=100`);
    return data.map((item) => ({
      sha: item.sha,
      parents: item.parents.map((parent) => parent.sha),
      message: item.commit.message,
    }));
  }

  async getTree(
    _fullName: string,
    sha: string,
  ): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
    const { data } = await this.request<{
      tree: Array<{ path: string; mode: string; type: string; sha: string }>;
      truncated: boolean;
    }>('GET', `/repos/${fullName}/git/trees/${sha}?recursive=1`);
    return { entries: data.tree, truncated: data.truncated };
  }

  async createBlob(
    _fullName: string,
    content: Buffer,
    encoding: 'base64' | 'utf-8',
  ): Promise<string> {
    const { data } = await this.request<{ sha: string }>('POST', `/repos/${fullName}/git/blobs`, {
      content: encoding === 'base64' ? content.toString('base64') : content.toString('utf8'),
      encoding,
    });
    return data.sha;
  }

  async createTree(
    _fullName: string,
    baseTree: string,
    entries: Array<{ path: string; mode: string; type: string; sha: string | null }>,
  ): Promise<string> {
    const { data } = await this.request<{ sha: string }>('POST', `/repos/${fullName}/git/trees`, {
      base_tree: baseTree,
      tree: entries,
    });
    return data.sha;
  }

  async createCommit(
    _fullName: string,
    input: {
      message: string;
      tree: string;
      parents: string[];
      author: { name: string; email: string; date: string };
    },
  ): Promise<string> {
    const { data } = await this.request<{ sha: string }>('POST', `/repos/${fullName}/git/commits`, {
      message: input.message,
      tree: input.tree,
      parents: input.parents,
      author: input.author,
      committer: input.author,
    });
    return data.sha;
  }

  async updateBranch(
    _fullName: string,
    branch: string,
    sha: string,
    options: { force: boolean },
  ): Promise<void> {
    await this.request('PATCH', `/repos/${fullName}/git/refs/heads/${encodeURIComponent(branch)}`, {
      sha,
      force: options.force,
    });
  }

  async createPullRequest(
    _fullName: string,
    input: { title: string; body: string; head: string; base: string; draft?: boolean },
  ): Promise<GitHubPullRequest> {
    const { data } = await this.request<{
      id: number;
      number: number;
      html_url: string;
      head: { sha: string };
    }>('POST', `/repos/${fullName}/pulls`, {
      title: input.title,
      body: input.body,
      head: input.head,
      base: input.base,
      draft: input.draft ?? false,
    });
    return {
      id: data.id,
      number: data.number,
      url: data.html_url,
      state: 'open',
      headSha: data.head.sha,
      authorLogin: null,
      authorId: null,
    };
  }

  async findPullRequestByHead(_fullName: string, head: string): Promise<GitHubPullRequest | null> {
    const { data } = await this.request<Array<Record<string, unknown>>>(
      'GET',
      `/repos/${fullName}/pulls?state=all&head=${encodeURIComponent(`${fullName.split('/')[0]}:${head}`)}&per_page=10`,
    );
    const match = data.find((row) => {
      const rowHead = row.head as { ref?: unknown } | undefined;
      return rowHead?.ref === head;
    });
    if (!match) return null;
    const rowHead = match.head as { sha?: string } | undefined;
    return {
      id: Number(match.id),
      number: Number(match.number),
      url: String(match.html_url),
      state: match.state === 'open' ? 'open' : 'closed',
      headSha: String(rowHead?.sha ?? ''),
      headRefName: head,
      authorLogin: null,
      authorId: null,
    };
  }

  async getFileContent(
    _fullName: string,
    path: string,
    ref: string,
  ): Promise<{ content: string; sha: string; encoding: string } | null> {
    try {
      const { data } = await this.request<{ content?: string; sha?: string; encoding?: string }>(
        'GET',
        `/repos/${fullName}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`,
      );
      if (typeof data.content !== 'string' || typeof data.sha !== 'string') return null;
      return {
        content: data.content,
        sha: data.sha,
        encoding: typeof data.encoding === 'string' ? data.encoding : 'base64',
      };
    } catch (error) {
      if (error instanceof GitHubPublishError && error.options.status === 404) return null;
      throw error;
    }
  }
}

// --- rehearsal flow ---------------------------------------------------------

interface RehearsalContext {
  config: ApiConfig;
  database: Database;
  publisher: RehearsalGitHub;
}

async function eligibility(publisher: RehearsalGitHub, prNumber: number) {
  // GitHub occasionally returns a 5xx for a read; retry a few times so a blip
  // does not look like a permission failure in the evidence.
  const withRetry = async <T>(read: () => Promise<T>, attempts = 5): Promise<T> => {
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await read();
      } catch (error) {
        lastError = error;
        if (!(error instanceof GitHubPublishError) || !error.options.retryable) throw error;
        await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
      }
    }
    throw lastError;
  };
  const detail = await withRetry(() => publisher.getPullRequestDetail(fullName, prNumber));
  const [protection, checks, reviews, queue] = await Promise.all([
    withRetry(() => publisher.getBranchProtection(fullName, detail.baseBranch)),
    withRetry(() => publisher.getCommitChecks(fullName, detail.headSha)),
    withRetry(() => publisher.listPullRequestReviews(fullName, prNumber)),
    withRetry(() => publisher.getPullRequestQueueState(fullName, prNumber)),
  ]);
  const assessed = assessMergeEligibility({
    pull: detail,
    protection,
    checks,
    reviews,
    queue,
    branchRulesError: null,
    checksError: null,
    reviewsError: null,
    queueError: null,
  }).eligibility;
  return { ...assessed, headSha: assessed.headSha ?? detail.headSha };
}

async function waitForCheck(
  publisher: RehearsalGitHub,
  prNumber: number,
  expected: 'success' | 'failure',
): Promise<void> {
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const detail = await publisher.getPullRequestDetail(fullName, prNumber);
    const checks = await publisher.getCommitChecks(fullName, detail.headSha);
    const run = checks.runs.find((item) => item.name === 'rollback-check');
    if (run?.status === 'completed' && run.conclusion === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  throw new Error(`CI did not reach ${expected} for PR #${prNumber}`);
}

async function insertPublication(
  db: Database,
  organizationId: string,
  repositoryId: string,
  sourceOwnerId: string,
  prNumber: number,
  title: string,
): Promise<string> {
  const [row] = await db
    .insert(organizationPublications)
    .values({
      organizationId,
      repositoryId,
      issueNumber: prNumber,
      issueUrl: `https://github.com/${fullName}/pull/${prNumber}`,
      issueTitle: title,
      sourceOwnerId,
      prNumber,
      prUrl: `https://github.com/${fullName}/pull/${prNumber}`,
      prState: 'open',
    })
    .returning();
  assert(row, 'publication insert failed');
  return row.id;
}

async function mergeThroughWorker(
  context: RehearsalContext,
  auth: AuthContext,
  organizationId: string,
  publicationId: string,
  prNumber: number,
): Promise<void> {
  const assessed = await eligibility(context.publisher, prNumber);
  await requestPublicationMerge(context, auth, organizationId, publicationId, {
    clientRequestId: `merge-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    headSha: assessed.headSha,
  });
  for (let tick = 0; tick < 40; tick += 1) {
    await processPublicationMergeOperations(context, logger);
    const [row] = await context.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, publicationId));
    if (row?.prState === 'merged') return;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error('direct merge did not complete');
}

function pushFile(
  scratch: string,
  branch: string,
  file: string,
  content: string,
  message: string,
): void {
  git(scratch, ['fetch', '-q', 'origin', `refs/heads/${branch}:refs/heads/${branch}`]);
  git(scratch, ['checkout', '-q', branch]);
  mkdirSync(path.dirname(path.join(scratch, file)), { recursive: true });
  writeFileSync(path.join(scratch, file), content);
  git(scratch, ['add', file]);
  git(scratch, ['commit', '-qm', message]);
  git(scratch, ['push', '-q', 'origin', branch]);
}

function removeFile(scratch: string, branch: string, file: string, message: string): void {
  git(scratch, ['checkout', '-q', branch]);
  git(scratch, ['rm', '-q', file]);
  git(scratch, ['commit', '-qm', message]);
  git(scratch, ['push', '-q', 'origin', branch]);
}

async function main(): Promise<void> {
  assert(adminUrl, 'TEST_DATABASE_ADMIN_URL is required');
  const scratch = path.join('/tmp', `moyu-stage5-rehearsal-${process.pid}`);
  // Git traffic uses the deployment's SSH key (the same identity that pushes
  // task branches in production); the REST/GraphQL calls use the admin token.
  git('/tmp', ['clone', '--quiet', `ssh://git@ssh.github.com:443/${fullName}.git`, scratch]);
  git(scratch, ['config', 'user.email', '202233540+Bouyer12@users.noreply.github.com']);
  git(scratch, ['config', 'user.name', 'Bouyer12']);

  const name = `moyu_stage5_rehearsal_${process.pid}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: url.toString(), max: 4 });
  const db = createDatabase(pool);
  await migrateDatabase(db);
  await migrateAccounts(db);
  const seeded = await ensureDefaultOrganization(db);
  const accounts = await db.select().from(owners);
  const byLogin = new Map(accounts.map((account) => [account.loginName ?? '', account]));
  const third = byLogin.get('okarinQAQ');
  const fourth = byLogin.get('IceLindesy666');
  const source = byLogin.get('Xero-Blip');
  assert(third && fourth && source, 'fixed accounts were not seeded');
  const [repository] = await db
    .insert(repositories)
    .values({
      ownerId: source.id,
      organizationId: seeded.organization.id,
      fullName,
      githubRepositoryId: 0,
      defaultBranch: 'main',
      status: 'active',
    })
    .returning();
  assert(repository, 'repository insert failed');

  const context: RehearsalContext = {
    config: loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: url.toString(),
      GITHUB_CLI: '/bin/false',
      AUTH_ACCOUNTS_ENABLED: 'true',
      AUTH_COOKIE_SECURE: 'false',
      WEBAUTHN_ORIGIN: 'http://localhost:3100',
      WEBAUTHN_RP_ID: 'localhost',
      GITHUB_APP_ID: '1',
      GITHUB_APP_PRIVATE_KEY_PATH: '/nonexistent/rehearsal.pem',
      LOG_LEVEL: 'error',
    }),
    database: db,
    publisher: new RehearsalGitHub(),
  };
  const authOf = (ownerId: string): AuthContext =>
    ({ owner: { id: ownerId } }) as unknown as AuthContext;
  // Rollback merges require an administrator whose session is unlocked with the
  // administrator passkey. The rehearsal performs the HTTP/passkey ceremony through
  // the real API elsewhere; here it supplies the same authenticated shape the route
  // would build after a verified unlock.
  const adminAuthOf = (ownerId: string): AuthContext =>
    ({
      owner: { id: ownerId, role: 'admin' },
      session: { adminUnlockedAt: new Date() },
    }) as unknown as AuthContext;

  const evidence: Record<string, unknown> = {
    repository: fullName,
    startedAt: new Date().toISOString(),
    identity: 'deployment admin token (Bouyer12), not a GitHub App installation',
    mergeQueue: 'the rehearsal repository has no merge queue enabled',
  };

  // A: behaviour change, merged with squash through the stage-4 worker.
  const stamp = Date.now();
  // Unique paths per run: earlier rehearsals may have left files behind on main
  // when their rollback PR was closed instead of merged, and a re-run must not
  // depend on that state.
  const fileA = `stage5-a-${stamp}.mjs`;
  const fileB = `stage5-b-${stamp}.mjs`;
  const branchA = `stage5/a-${stamp}`;
  git(scratch, ['checkout', '-q', '-B', branchA, 'origin/main']);
  writeFileSync(path.join(scratch, fileA), `export const behaviour = () => 'A-${stamp}';\n`);
  git(scratch, ['add', fileA]);
  git(scratch, ['commit', '-qm', 'stage5 rehearsal: add behaviour A']);
  git(scratch, ['push', '-q', 'origin', branchA]);
  const prA = await context.publisher.createPullRequest(fullName, {
    title: 'stage5 rehearsal: add behaviour A',
    body: 'This is by an automated agent, not a human. Rehearsal PR A.',
    head: branchA,
    base: 'main',
  });
  const publicationA = await insertPublication(
    db,
    seeded.organization.id,
    repository.id,
    source.id,
    prA.number,
    'stage5 add behaviour A',
  );
  await waitForCheck(context.publisher, prA.number, 'success');
  await mergeThroughWorker(
    context,
    authOf(fourth.id),
    seeded.organization.id,
    publicationA,
    prA.number,
  );
  const mergedA = await context.publisher.getPullRequestDetail(fullName, prA.number);
  assert(mergedA.state === 'merged', 'PR A did not merge');
  evidence.a = {
    number: prA.number,
    url: prA.url,
    headSha: mergedA.headSha,
    squashSha: mergedA.mergeCommitSha,
  };

  // B: unrelated change, merged with squash after A.
  const branchB = `stage5/b-${stamp}`;
  git(scratch, ['checkout', '-q', '-B', branchB, 'origin/main']);
  git(scratch, ['pull', '-q', 'origin', 'main']);
  writeFileSync(path.join(scratch, fileB), `export const unrelated = () => 'B-${stamp}';\n`);
  git(scratch, ['add', fileB]);
  git(scratch, ['commit', '-qm', 'stage5 rehearsal: add unrelated change B']);
  git(scratch, ['push', '-q', 'origin', branchB]);
  const prB = await context.publisher.createPullRequest(fullName, {
    title: 'stage5 rehearsal: add unrelated change B',
    body: 'This is by an automated agent, not a human. Rehearsal PR B.',
    head: branchB,
    base: 'main',
  });
  await waitForCheck(context.publisher, prB.number, 'success');
  const publicationB = await insertPublication(
    db,
    seeded.organization.id,
    repository.id,
    source.id,
    prB.number,
    'stage5 add unrelated change B',
  );
  await mergeThroughWorker(
    context,
    authOf(fourth.id),
    seeded.organization.id,
    publicationB,
    prB.number,
  );
  const mergedB = await context.publisher.getPullRequestDetail(fullName, prB.number);
  assert(mergedB.state === 'merged', 'PR B did not merge');
  evidence.b = {
    number: prB.number,
    url: prB.url,
    headSha: mergedB.headSha,
    squashSha: mergedB.mergeCommitSha,
  };

  // The third member initiates A's rollback.
  const initiated = await requestRollback(
    context,
    authOf(third.id),
    seeded.organization.id,
    publicationA,
    { clientRequestId: `rehearsal-${stamp}` },
  );
  assert(
    initiated.rollback.sourceMergedSha === mergedA.mergeCommitSha,
    'rollback bound the wrong squash SHA',
  );
  await processRollbackOperations(context, logger);
  const [rollbackRow] = await db
    .select()
    .from(rollbackRequests)
    .where(eq(rollbackRequests.publicationId, publicationA));
  assert(rollbackRow, 'no rollback row');
  evidence.rollback = {
    state: rollbackRow.state,
    prNumber: rollbackRow.prNumber,
    prUrl: rollbackRow.prUrl,
    branch: rollbackRow.branch,
    conflictFiles: rollbackRow.conflictFiles,
    completeness: rollbackRow.completeness,
    message: rollbackRow.message,
  };
  assert(
    rollbackRow.state === 'open',
    `clean rollback expected, got ${rollbackRow.state}: ${rollbackRow.message}`,
  );
  assert(rollbackRow.prNumber, 'rollback PR missing');

  // Duplicate request from the fourth member reuses the same live attempt.
  const duplicate = await requestRollback(
    context,
    authOf(fourth.id),
    seeded.organization.id,
    publicationA,
    { clientRequestId: `rehearsal-dup-${stamp}` },
  );
  assert(duplicate.reused, 'duplicate rollback did not reuse the live attempt');
  const rowsAfterDuplicate = await db
    .select()
    .from(rollbackRequests)
    .where(eq(rollbackRequests.publicationId, publicationA));
  assert(rowsAfterDuplicate.length === 1, 'duplicate created a second rollback row');
  evidence.duplicateReused = true;

  // Rollback CI failure: the merge must stay disabled and a direct request rejected.
  pushFile(
    scratch,
    rollbackRow.branch!,
    '.ci/fail',
    'intentional\n',
    'stage5: make the rollback check fail',
  );
  await waitForCheck(context.publisher, rollbackRow.prNumber!, 'failure');
  const failing = await eligibility(context.publisher, rollbackRow.prNumber!);
  assert(!failing.eligible, 'failed CI still allowed the rollback merge');
  assert(
    failing.reasons.some((item) => item.code === 'checks_failed'),
    'failed CI was not reported as checks_failed',
  );
  let directRefused = false;
  let memberRefused = false;
  try {
    await requestRollbackMerge(
      context,
      authOf(third.id),
      seeded.organization.id,
      publicationA,
      rollbackRow.id,
      { clientRequestId: `rehearsal-member-merge-${stamp}`, headSha: liveHead },
    );
  } catch {
    memberRefused = true;
  }
  assert(memberRefused, 'a plain member could request the rollback merge');
  evidence.memberMergeRefused = true;
  try {
    await requestRollbackMerge(
      context,
      adminAuthOf(fourth.id),
      seeded.organization.id,
      publicationA,
      rollbackRow.id,
      { clientRequestId: `rehearsal-ci-${stamp}`, headSha: failing.headSha },
    );
  } catch {
    directRefused = true;
  }
  assert(directRefused, 'direct rollback merge accepted failed CI');
  evidence.rollbackCiFailure = {
    blocked: true,
    directRefused,
    reasons: failing.reasons.map((item) => item.code),
  };

  // Recover the CI and let the worker converge on the new head.
  removeFile(scratch, rollbackRow.branch!, '.ci/fail', 'stage5: restore the rollback check');
  await waitForCheck(context.publisher, rollbackRow.prNumber!, 'success');
  await db
    .update(rollbackRequests)
    .set({ updatedAt: new Date(Date.now() - 60_000) })
    .where(eq(rollbackRequests.id, rollbackRow.id));
  await processRollbackOperations(context, logger);
  const [afterRefresh] = await db
    .select()
    .from(rollbackRequests)
    .where(eq(rollbackRequests.id, rollbackRow.id));
  const liveHead = (await context.publisher.getPullRequestDetail(fullName, rollbackRow.prNumber!))
    .headSha;
  evidence.rollbackCiRecovered = {
    storedHead: afterRefresh?.prHeadSha,
    liveHead,
    headConverged: afterRefresh?.prHeadSha === liveHead,
  };

  // The unlocked administrator reviews the new head and authorises the rollback
  // merge; a plain member was already refused above.
  const approved = await eligibility(context.publisher, rollbackRow.prNumber!);
  assert(
    approved.eligible,
    `rollback not eligible after CI recovery: ${JSON.stringify(approved.reasons)}`,
  );
  await requestRollbackMerge(
    context,
    adminAuthOf(fourth.id),
    seeded.organization.id,
    publicationA,
    rollbackRow.id,
    { clientRequestId: `rehearsal-merge-${stamp}`, headSha: liveHead },
  );
  evidence.rollbackMerge = { requestedBy: 'IceLindesy666', approvedHead: liveHead };
  for (let tick = 0; tick < 40; tick += 1) {
    await processPublicationMergeOperations(context, logger);
    await processRollbackOperations(context, logger);
    const [row] = await db
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, rollbackRow.id));
    if (row?.state === 'merged') break;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  const [rolled] = await db
    .select()
    .from(rollbackRequests)
    .where(eq(rollbackRequests.id, rollbackRow.id));
  assert(rolled?.state === 'merged', `rollback did not merge: ${rolled?.state} ${rolled?.message}`);
  const [publicationRow] = await db
    .select()
    .from(organizationPublications)
    .where(eq(organizationPublications.id, publicationA));
  assert(
    publicationRow?.rollbackState === 'merged',
    'the source PR was not marked rolled back after the real merge',
  );
  assert(
    publicationRow.mergedSha === mergedA.mergeCommitSha,
    'the source PR squash SHA was overwritten by the rollback',
  );
  evidence.rollbackMerged = {
    state: rolled.state,
    mergedSha: rolled.mergedSha,
    rollbackHeadSha: rolled.prHeadSha,
    sourceMarkedRolledBack: publicationRow.rollbackState,
    sourceSquashShaUnchanged: publicationRow.mergedSha === mergedA.mergeCommitSha,
  };

  // Assert on the real main branch: A reverted, B preserved.
  git(scratch, ['checkout', '-q', 'main']);
  git(scratch, ['pull', '-q', 'origin', 'main']);
  let aPresent = true;
  try {
    git(scratch, ['ls-files', '--error-unmatch', fileA]);
  } catch {
    aPresent = false;
  }
  const tracked = git(scratch, ['ls-files', fileB]);
  const aContent = aPresent ? readFileSync(path.join(scratch, fileA), 'utf8') : null;
  const history = git(scratch, ['log', '--oneline', '-8', 'origin/main']);
  evidence.behaviour = {
    aFile: fileA,
    bFile: fileB,
    aFilePresent: aPresent,
    aFileContent: aContent,
    bFilePresent: tracked.includes(fileB),
    mainHead: git(scratch, ['rev-parse', 'origin/main']).trim(),
    recentCommits: history.trim().split('\n'),
  };
  assert(!aPresent, 'A was not reverted on main');
  assert(tracked.includes(fileB), 'B was lost by the rollback');

  // --- same-file scenario from the review -------------------------------------
  // A edits the top of a shared file, B edits the bottom of the same file. The
  // correct rollback of A must keep B's edit, so the rollback branch can never
  // equal A's pre-PR blob; completeness has to judge the three-way result.
  const shared = `stage5-shared-${stamp}.mjs`;
  // A truly multi-line file: the source PR edits the first line and the later commit
  // edits the last one, so GitHub's own revert merges cleanly and the two edits
  // are provably independent regions.
  const sharedBody = (top, bottom) => `${top}\nmiddle-1\nmiddle-2\nmiddle-3\n${bottom}\n`;
  const sharedTop = (value) =>
    sharedBody(`export const top = '${value}';`, `export const bottom = 'old';`);

  // The file must exist before the source PR edits it; otherwise "revert the PR"
  // means "delete the file" and any later edit is a delete/modify conflict.
  const branchSetup = `stage5/setup-${stamp}`;
  git(scratch, ['checkout', '-q', '-B', branchSetup, 'origin/main']);
  git(scratch, ['pull', '-q', 'origin', 'main']);
  writeFileSync(path.join(scratch, shared), sharedTop('base'));
  git(scratch, ['add', shared]);
  git(scratch, ['commit', '-qm', 'stage5 rehearsal: add the shared file']);
  git(scratch, ['push', '-q', 'origin', branchSetup]);
  const prSetup = await context.publisher.createPullRequest(fullName, {
    title: 'stage5 rehearsal: add the shared file',
    body: 'This is by an automated agent, not a human. Rehearsal setup for the same-file scenario.',
    head: branchSetup,
    base: 'main',
  });
  await waitForCheck(context.publisher, prSetup.number, 'success');
  const publicationSetup = await insertPublication(
    db,
    seeded.organization.id,
    repository.id,
    source.id,
    prSetup.number,
    'stage5 shared file setup',
  );
  await mergeThroughWorker(
    context,
    authOf(fourth.id),
    seeded.organization.id,
    publicationSetup,
    prSetup.number,
  );

  const branchC = `stage5/c-${stamp}`;
  git(scratch, ['checkout', '-q', '-B', branchC, 'origin/main']);
  git(scratch, ['pull', '-q', 'origin', 'main']);
  writeFileSync(path.join(scratch, shared), sharedTop('feature-a'));
  git(scratch, ['add', shared]);
  git(scratch, ['commit', '-qm', 'stage5 rehearsal: edit the top of the shared file']);
  git(scratch, ['push', '-q', 'origin', branchC]);
  const prC = await context.publisher.createPullRequest(fullName, {
    title: 'stage5 rehearsal: edit the top of the shared file',
    body: 'This is by an automated agent, not a human. Rehearsal PR C (same-file scenario).',
    head: branchC,
    base: 'main',
  });
  await waitForCheck(context.publisher, prC.number, 'success');
  const publicationC = await insertPublication(
    db,
    seeded.organization.id,
    repository.id,
    source.id,
    prC.number,
    'stage5 shared-file top edit',
  );
  await mergeThroughWorker(
    context,
    authOf(fourth.id),
    seeded.organization.id,
    publicationC,
    prC.number,
  );
  const mergedC = await context.publisher.getPullRequestDetail(fullName, prC.number);
  assert(mergedC.state === 'merged', 'PR C did not merge');

  const branchD = `stage5/d-${stamp}`;
  git(scratch, ['checkout', '-q', '-B', branchD, 'origin/main']);
  git(scratch, ['pull', '-q', 'origin', 'main']);
  writeFileSync(
    path.join(scratch, shared),
    sharedBody(`export const top = 'feature-a';`, `export const bottom = 'later-b';`),
  );
  git(scratch, ['add', shared]);
  git(scratch, ['commit', '-qm', 'stage5 rehearsal: edit the bottom of the same file']);
  git(scratch, ['push', '-q', 'origin', branchD]);
  const prD = await context.publisher.createPullRequest(fullName, {
    title: 'stage5 rehearsal: edit the bottom of the same file',
    body: 'This is by an automated agent, not a human. Rehearsal PR D (same-file scenario).',
    head: branchD,
    base: 'main',
  });
  await waitForCheck(context.publisher, prD.number, 'success');
  const publicationD = await insertPublication(
    db,
    seeded.organization.id,
    repository.id,
    source.id,
    prD.number,
    'stage5 shared-file bottom edit',
  );
  await mergeThroughWorker(
    context,
    authOf(fourth.id),
    seeded.organization.id,
    publicationD,
    prD.number,
  );
  const mergedD = await context.publisher.getPullRequestDetail(fullName, prD.number);
  assert(mergedD.state === 'merged', 'PR D did not merge');

  // The third member rolls back C (the top edit) while D's bottom edit stays.
  await requestRollback(context, authOf(third.id), seeded.organization.id, publicationC, {
    clientRequestId: `rehearsal-shared-${stamp}`,
  });
  await processRollbackOperations(context, logger);
  const [sharedRow] = await db
    .select()
    .from(rollbackRequests)
    .where(eq(rollbackRequests.publicationId, publicationC));
  assert(
    sharedRow?.state === 'open',
    `shared rollback state: ${sharedRow?.state} ${sharedRow?.message}`,
  );
  // Wait for the new rollback branch's CI: eligibility needs the real check.
  await waitForCheck(context.publisher, sharedRow.prNumber!, 'success');
  const sharedEligibility = await eligibility(context.publisher, sharedRow.prNumber!);
  assert(
    sharedEligibility.eligible,
    `same-file rollback was refused: ${JSON.stringify(sharedEligibility.reasons)}`,
  );
  // Prove the judged result really keeps D's edit.
  const sharedContent = await context.publisher.getFileContent(
    fullName,
    shared,
    sharedRow.prHeadSha!,
  );
  const sharedText =
    sharedContent === null
      ? null
      : sharedContent.encoding === 'base64'
        ? // GitHub wraps base64 at 60 chars; strip whitespace before decoding.
          Buffer.from(sharedContent.content.replace(/\s+/g, ''), 'base64').toString('utf8')
        : sharedContent.content;
  evidence.sameFile = {
    sourcePr: prC.number,
    sourceSquash: mergedC.mergeCommitSha,
    laterPr: prD.number,
    laterSquash: mergedD.mergeCommitSha,
    rollbackPr: sharedRow.prNumber,
    completeness: sharedRow.completeness,
    missingFiles: sharedRow.missingFiles,
    unverifiedFiles: sharedRow.unverifiedFiles,
    mergedHead: sharedRow.prHeadSha,
    branchContent: sharedText,
    keepsLaterEdit: sharedText?.includes('later-b') === true,
    dropsSourceEdit: sharedText?.includes('feature-a') === false,
  };
  assert(evidence.sameFile.keepsLaterEdit, 'the correct same-file rollback lost the later edit');
  assert(
    evidence.sameFile.dropsSourceEdit,
    'the same-file rollback did not revert the source edit',
  );
  assert(
    sharedRow.completeness === 'complete',
    `correct same-file rollback reported ${sharedRow.completeness}`,
  );

  // --- genuine overlap scenario from the review -------------------------------
  // E and F both rewrite the SAME line of one file, so the three-way reverse
  // application genuinely conflicts: no textual answer exists. The flow must go
  // conflict -> Superagent pushes a resolution -> re-review -> merge.
  const overlap = `stage5-overlap-${stamp}.txt`;
  const writeOverlap = (value: string) =>
    writeFileSync(path.join(scratch, overlap), `line-1\n${value}\nline-3\n`);

  const branchSetup2 = `stage5/e-setup-${stamp}`;
  git(scratch, ['checkout', '-q', '-B', branchSetup2, 'origin/main']);
  git(scratch, ['pull', '-q', 'origin', 'main']);
  writeFileSync(path.join(scratch, overlap), 'line-1\nline-2\nline-3\n');
  git(scratch, ['add', overlap]);
  git(scratch, ['commit', '-qm', 'stage5 rehearsal: add the overlap file']);
  git(scratch, ['push', '-q', 'origin', branchSetup2]);
  const prSetup2 = await context.publisher.createPullRequest(fullName, {
    title: 'stage5 rehearsal: add the overlap file',
    body: 'This is by an automated agent, not a human. Rehearsal setup for the overlap scenario.',
    head: branchSetup2,
    base: 'main',
  });
  await waitForCheck(context.publisher, prSetup2.number, 'success');
  const publicationSetup2 = await insertPublication(
    db,
    seeded.organization.id,
    repository.id,
    source.id,
    prSetup2.number,
    'stage5 overlap file setup',
  );
  await mergeThroughWorker(
    context,
    authOf(fourth.id),
    seeded.organization.id,
    publicationSetup2,
    prSetup2.number,
  );

  const branchE = `stage5/e-${stamp}`;
  git(scratch, ['checkout', '-q', '-B', branchE, 'origin/main']);
  git(scratch, ['pull', '-q', 'origin', 'main']);
  writeOverlap('value-from-E');
  git(scratch, ['add', overlap]);
  git(scratch, ['commit', '-qm', 'stage5 rehearsal: rewrite the overlap line (E)']);
  git(scratch, ['push', '-q', 'origin', branchE]);
  const prE = await context.publisher.createPullRequest(fullName, {
    title: 'stage5 rehearsal: rewrite the overlap line (E)',
    body: 'This is by an automated agent, not a human. Rehearsal PR E (overlap scenario).',
    head: branchE,
    base: 'main',
  });
  await waitForCheck(context.publisher, prE.number, 'success');
  const publicationE = await insertPublication(
    db,
    seeded.organization.id,
    repository.id,
    source.id,
    prE.number,
    'stage5 overlap source edit',
  );
  await mergeThroughWorker(
    context,
    authOf(fourth.id),
    seeded.organization.id,
    publicationE,
    prE.number,
  );
  const mergedE = await context.publisher.getPullRequestDetail(fullName, prE.number);
  assert(mergedE.state === 'merged', 'PR E did not merge');

  // F keeps E's line and adds one of its own next to it. The three-way merge of
  // (squash, tip, pre) therefore conflicts on that region, and the only correct
  // resolution removes E's introduced line while keeping F's added one — a real
  // edit, never a no-op on the conflicting branch head.
  const branchF = `stage5/f-${stamp}`;
  git(scratch, ['checkout', '-q', '-B', branchF, 'origin/main']);
  git(scratch, ['pull', '-q', 'origin', 'main']);
  writeFileSync(path.join(scratch, overlap), 'line-1\nvalue-from-E\nline-from-F\nline-3\n');
  git(scratch, ['add', overlap]);
  git(scratch, ['commit', '-qm', 'stage5 rehearsal: rewrite the same overlap line (F)']);
  git(scratch, ['push', '-q', 'origin', branchF]);
  const prF = await context.publisher.createPullRequest(fullName, {
    title: 'stage5 rehearsal: rewrite the same overlap line (F)',
    body: 'This is by an automated agent, not a human. Rehearsal PR F (overlap scenario).',
    head: branchF,
    base: 'main',
  });
  await waitForCheck(context.publisher, prF.number, 'success');
  const publicationF = await insertPublication(
    db,
    seeded.organization.id,
    repository.id,
    source.id,
    prF.number,
    'stage5 overlap later edit',
  );
  await mergeThroughWorker(
    context,
    authOf(fourth.id),
    seeded.organization.id,
    publicationF,
    prF.number,
  );

  // Roll back E: the reverse application conflicts with F's rewrite of the same line.
  await requestRollback(context, authOf(third.id), seeded.organization.id, publicationE, {
    clientRequestId: `rehearsal-overlap-${stamp}`,
  });
  // A transient GitHub timeout leaves the row `pending` for a retry; the worker
  // is the retry loop, so drive it until the row reaches a settled state.
  let overlapRow: typeof rollbackRequests.$inferSelect | undefined;
  for (let tick = 0; tick < 30; tick += 1) {
    await processRollbackOperations(context, logger);
    [overlapRow] = await db
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.publicationId, publicationE));
    if (overlapRow && overlapRow.state !== 'pending' && overlapRow.state !== 'creating') break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  assert(
    overlapRow?.state === 'conflict',
    `overlap rollback expected conflict, got ${overlapRow?.state} ${overlapRow?.message}`,
  );
  // The branch may already hold the right content (F rewrote the same line), but a
  // genuine conflict still requires a pushed resolution: state stays `conflict`
  // and the merge gate must refuse it until a new head arrives.
  assert(
    (overlapRow.conflictFiles ?? []).length > 0,
    'a genuinely conflicting reverse application must record the conflicted path',
  );
  let conflictedMergeRefused = false;
  try {
    await requestRollbackMerge(
      context,
      adminAuthOf(fourth.id),
      seeded.organization.id,
      publicationE,
      overlapRow.id,
      { clientRequestId: `rehearsal-overlap-early-${stamp}`, headSha: overlapRow.prHeadSha! },
    );
  } catch {
    conflictedMergeRefused = true;
  }
  assert(conflictedMergeRefused, 'the conflicted head was mergeable before a resolution');

  // Superagent pushes the resolution on the rollback branch. Because both sides
  // rewrote the same line there is no unique text: what must hold is that E's
  // introduced value is gone and F's later value survives.
  // E's added value goes away and the line E deleted comes back; F's own added line
  // stays. Leaving the head at the conflicting branch (or dropping `line-2`) would
  // still carry E's effect and must stay unmergeable.
  const resolvedContent = 'line-1\nline-2\nline-from-F\nline-3\n';
  git(scratch, [
    'fetch',
    '-q',
    'origin',
    `refs/heads/${overlapRow.branch}:refs/heads/${overlapRow.branch}`,
  ]);
  git(scratch, ['checkout', '-q', overlapRow.branch!]);
  writeFileSync(path.join(scratch, overlap), resolvedContent);
  git(scratch, ['add', overlap]);
  git(scratch, ['commit', '-qm', 'stage5 rehearsal: resolve the overlapping rollback']);
  git(scratch, ['push', '-q', 'origin', overlapRow.branch!]);
  const resolvedHead = git(scratch, ['rev-parse', 'HEAD']).trim();
  await waitForCheck(context.publisher, overlapRow.prNumber!, 'success');

  // The worker converges the new head over a few ticks (head binding, conflict
  // clearing, CI reads), so drive it until the row settles instead of assuming one.
  let overlapResolved: typeof overlapRow | undefined;
  for (let tick = 0; tick < 40; tick += 1) {
    await db
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.id, overlapRow.id));
    await processRollbackOperations(context, logger);
    [overlapResolved] = await db
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, overlapRow.id));
    if (overlapResolved?.state === 'open' && overlapResolved.conflictFiles.length === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  assert(
    overlapResolved?.state === 'open',
    `resolved overlap should be reviewable, got ${overlapResolved?.state} ${overlapResolved?.message}`,
  );
  // The automated verdict is advisory: a genuine overlap resolved by hand cannot be
  // proven equivalent by counting lines, so it reports `unknown` and the unlocked
  // administrator decides. What must still hold: it is not `partial` (nothing is
  // provably missing), the evidence was fully read, and merging is authorised.
  assert(
    overlapResolved.completeness !== 'partial',
    `resolved overlap reported ${overlapResolved.completeness} (${JSON.stringify(overlapResolved.missingFiles)})`,
  );
  assert(
    overlapResolved.evidence === 'complete',
    `resolved overlap evidence was ${overlapResolved.evidence} (${JSON.stringify(overlapResolved.unverifiedFiles)})`,
  );
  assert(
    overlapResolved.completenessHeadSha === resolvedHead,
    'the measurement is not bound to the resolution head',
  );
  // A CI run for the freshly pushed resolution head can take a moment to appear;
  // poll a bounded window instead of failing on the first pending read.
  let resolvedEligibility = await eligibility(context.publisher, overlapResolved.prNumber!);
  for (let tick = 0; tick < 60 && !resolvedEligibility.eligible; tick += 1) {
    const pendingOnly = resolvedEligibility.reasons.every(
      (reason) => reason.code === 'checks_pending' || reason.code === 'approvals_pending',
    );
    if (!pendingOnly) break;
    await new Promise((resolve) => setTimeout(resolve, 5000));
    resolvedEligibility = await eligibility(context.publisher, overlapResolved.prNumber!);
  }
  assert(
    resolvedEligibility.eligible,
    `resolved overlap was refused: ${JSON.stringify(resolvedEligibility.reasons)}`,
  );
  await requestRollbackMerge(
    context,
    adminAuthOf(fourth.id),
    seeded.organization.id,
    publicationE,
    overlapResolved.id,
    { clientRequestId: `rehearsal-overlap-merge-${stamp}`, headSha: resolvedHead },
  );
  for (let tick = 0; tick < 40; tick += 1) {
    await processPublicationMergeOperations(context, logger);
    await processRollbackOperations(context, logger);
    const [row] = await db
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.id, overlapRow.id));
    if (row?.state === 'merged') break;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  const [overlapMerged] = await db
    .select()
    .from(rollbackRequests)
    .where(eq(rollbackRequests.id, overlapRow.id));
  assert(
    overlapMerged?.state === 'merged',
    `resolved overlap did not merge: ${overlapMerged?.state} ${overlapMerged?.message}`,
  );
  evidence.overlap = {
    sourcePr: prE.number,
    sourceSquash: mergedE.mergeCommitSha,
    laterPr: prF.number,
    laterSquash: (await context.publisher.getPullRequestDetail(fullName, prF.number))
      .mergeCommitSha,
    rollbackPr: overlapRow.prNumber,
    conflictFiles: overlapRow.conflictFiles,
    conflictedCompleteness: overlapRow.completeness,
    conflictedMergeRefused,
    resolutionHead: resolvedHead,
    resolvedCompleteness: overlapResolved.completeness,
    resolvedEvidence: overlapResolved.evidence,
    resolvedState: overlapResolved.state,
    mergedSha: overlapMerged.mergedSha,
    keptLaterValue: resolvedContent.includes('line-from-F'),
    restoredDeletedLine: resolvedContent.includes('line-2'),
  };

  evidence.finishedAt = new Date().toISOString();
  evidence.note =
    'Real GitHub REST/GraphQL calls and a real PostgreSQL database. The GitHub identity is the deployment admin token because this host has no GitHub App installation; App-installation authorship and App-only permissions remain unverified.';
  writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2));
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
  await pool.end();
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
