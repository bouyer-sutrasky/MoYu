import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  mergeOperationDataSchema,
  recoveryGuideSchema,
  rollbackDataSchema,
  rollbackListDataSchema,
} from '@moyu/contracts';
import {
  ensureDefaultOrganization,
  migrateAccounts,
  organizationPublications,
  owners,
  publicationMergeOperations,
  publishedTaskLinks,
  repositories,
  rollbackRequests,
  sessions,
  type Database,
  type Owner,
} from '@moyu/db';

import { buildApp } from '../../src/app';
import { hashSecret, randomToken } from '../../src/auth/crypto';
import { loadConfig, type ApiConfig } from '../../src/config';
import { processPublicationMergeOperations } from '../../src/domain/merges';
import { processRollbackOperations } from '../../src/domain/rollbacks';
import {
  GitHubPublishError,
  type GitHubBranchProtection,
  type GitHubBranchTip,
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
} from '../../src/github/publish';
import { createTestDatabase, type TestDatabase } from './helpers';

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
} as unknown as FastifyBaseLogger;

const SOURCE_HEAD = 'a'.repeat(40);
const SOURCE_MERGED = 'e'.repeat(40);
const ROLLBACK_HEAD = 'b'.repeat(40);
const ROLLBACK_MERGED = 'f'.repeat(40);
const TIP = 'c'.repeat(40);
const PARENT = 'd'.repeat(40);

type Entry = TreeEntry;

function entry(path: string, sha: string, mode = '100644'): Entry {
  return { path, sha, mode, type: 'blob' };
}

/**
 * A deterministic GitHub double. Every call still goes through the real API,
 * worker and browser paths; only the remote service is local. It models the
 * parts of the revert flow the worker depends on: the source PR is merged with a
 * known squash commit, and either GitHub's revert succeeds or it refuses with a
 * conflict and the worker must build the branch itself.
 */
class FakeRollbackPublisher implements GitHubRollbackPublisher {
  readonly kind = 'app' as const;
  readonly label = 'moyu-publisher[bot]';

  /** `clean` succeeds; `conflict` makes revertPullRequest refuse. */
  revertMode: 'clean' | 'conflict' = 'clean';
  /** GitHub's live view of the source PR; the projection may be stale. */
  sourceState: 'open' | 'merged' | 'closed' = 'merged';
  /** Overrides the reported squash commit; `null` simulates an unreadable one. */
  mergedShaOverride: string | null | undefined = undefined;
  rollbackExists = false;
  /** When set, `findPullRequestByHead` reports a PR left by an interrupted run. */
  adoptableBranch: string | null = null;
  rollbackState: 'open' | 'merged' | 'closed' = 'open';
  rollbackHead = ROLLBACK_HEAD;
  rollbackMergeable: boolean | null = true;
  rollbackMergeState = 'clean';
  rollbackCheckMode: 'passed' | 'failed' = 'passed';
  rollbackTitle = 'Revert "PR #77"（MoYu 回滚）';
  revertCalls: Array<{ number: number; title: string }> = [];
  rollbackMergeCalls: Array<{ number: number; sha: string }> = [];
  branchTips: Record<string, string> = { main: TIP };
  createPullRequestCalls = 0;
  createdBranches: string[] = [];
  updatedBranches: string[] = [];
  /** Trees keyed by commit sha; `TIP` and the squash commit are seeded. */
  trees: Record<string, Entry[]> = {
    // B changed login.tsx again after the PR merged, so a reverse application
    // of the PR genuinely conflicts on that path.
    [TIP]: [
      entry('login.tsx', 'later-edit'),
      entry('readme.md', 'r2'),
      entry('later.ts', 'later1'),
    ],
    [SOURCE_MERGED]: [entry('login.tsx', 'pr-version'), entry('readme.md', 'r1')],
    [PARENT]: [entry('login.tsx', 'before-pr'), entry('readme.md', 'r1')],
  };
  private treeBySha = new Map<string, Entry[]>();
  /** Files the source PR touched (ahead-of-parent comparison). */
  sourceFiles: GitHubPullRequestFile[] = [
    {
      filename: 'login.tsx',
      previousFilename: null,
      status: 'modified',
      additions: 2,
      deletions: 1,
      changes: 3,
      patch: '@@ -1 +1 @@\n-before-pr\n+pr-version',
    },
  ];
  protected detailReads = 0;

  constructor() {
    for (const [sha, entries] of Object.entries(this.trees)) {
      this.treeBySha.set(sha, entries);
    }
  }

  reset(): void {
    this.revertMode = 'clean';
    this.sourceState = 'merged';
    this.mergedShaOverride = undefined;
    this.rollbackExists = false;
    this.adoptableBranch = null;
    this.rollbackState = 'open';
    this.rollbackHead = ROLLBACK_HEAD;
    this.rollbackMergeable = true;
    this.rollbackMergeState = 'clean';
    this.rollbackCheckMode = 'passed';
    this.rollbackTitle = 'Revert "PR #77"（MoYu 回滚）';
    this.revertCalls = [];
    this.rollbackMergeCalls = [];
    this.branchTips = { main: TIP };
    this.createPullRequestCalls = 0;
    this.createdBranches = [];
    this.updatedBranches = [];
    this.treeBySha = new Map();
    for (const [sha, entries] of Object.entries(this.trees)) {
      this.treeBySha.set(sha, entries);
    }
  }

  async createIssue(): Promise<GitHubIssue> {
    throw new Error('not used in rollback tests');
  }

  async findIssueByMarker(): Promise<GitHubIssue | null> {
    return null;
  }

  async getPullRequest(): Promise<GitHubPullRequest> {
    return this.sourceDetail();
  }

  async getPullRequestDetail(_fullName: string, number: number): Promise<GitHubPullRequestDetail> {
    this.detailReads += 1;
    if (number === 77) return this.sourceDetail();
    return this.rollbackDetail();
  }

  private sourceDetail(): GitHubPullRequestDetail {
    const merged = this.sourceState === 'merged';
    return {
      id: 8001,
      number: 77,
      url: 'https://github.com/acme/widgets/pull/77',
      state: this.sourceState,
      headSha: SOURCE_HEAD,
      authorLogin: 'moyu-publisher[bot]',
      authorId: 9001,
      title: 'Login page loses focus',
      baseBranch: 'main',
      baseSha: TIP,
      draft: false,
      mergeable: true,
      mergeStateStatus: 'clean',
      createdAt: '2026-12-05T09:55:00.000Z',
      mergedAt: merged ? '2026-12-05T10:30:00.000Z' : null,
      mergeCommitSha: merged
        ? this.mergedShaOverride === undefined
          ? SOURCE_MERGED
          : this.mergedShaOverride
        : null,
      mergedByLogin: merged ? 'moyu-publisher[bot]' : null,
      mergedById: merged ? 9001 : null,
    };
  }

  private rollbackDetail(): GitHubPullRequestDetail {
    const merged = this.rollbackState === 'merged';
    return {
      id: 8100,
      number: 78,
      url: 'https://github.com/acme/widgets/pull/78',
      state: this.rollbackState,
      headSha: this.rollbackHead,
      authorLogin: 'moyu-publisher[bot]',
      authorId: 9001,
      title: this.rollbackTitle,
      baseBranch: 'main',
      baseSha: TIP,
      draft: false,
      mergeable: merged ? true : this.rollbackMergeable,
      mergeStateStatus: merged ? 'unknown' : this.rollbackMergeState,
      createdAt: '2026-12-06T08:00:00.000Z',
      mergedAt: merged ? '2026-12-06T09:00:00.000Z' : null,
      mergeCommitSha: merged ? ROLLBACK_MERGED : null,
      mergedByLogin: merged ? 'moyu-publisher[bot]' : null,
      mergedById: merged ? 9001 : null,
    };
  }

  async getBranchProtection(): Promise<GitHubBranchProtection | null> {
    return {
      requiredChecks: [{ context: 'check', appId: null, origin: 'classic' }],
      requiredApprovingReviews: 1,
      dismissStaleReviews: false,
      requireConversationResolution: true,
      requiresStatusChecks: true,
    };
  }

  async getCommitChecks(): Promise<GitHubCommitChecks> {
    const failed = this.rollbackCheckMode === 'failed';
    const runs: GitHubCheckRun[] = [
      {
        id: 1,
        name: 'check',
        status: 'completed',
        conclusion: failed ? 'failure' : 'success',
        appId: 1,
        detailsUrl: 'https://github.com/acme/widgets/runs/1',
        startedAt: '2026-12-06T08:00:00.000Z',
        completedAt: '2026-12-06T08:05:00.000Z',
      },
    ];
    const statuses: GitHubStatusContext[] = [];
    return { runs, statuses };
  }

  async listPullRequestReviews(): Promise<GitHubPullRequestReview[]> {
    return [
      {
        id: 1,
        login: 'Rikkanary',
        userId: 10,
        state: 'APPROVED',
        submittedAt: '2026-12-06T08:10:00.000Z',
        commitId: this.rollbackHead,
      },
    ];
  }

  async listPullRequestFiles(): Promise<{
    files: GitHubPullRequestFile[];
    truncated: boolean;
  }> {
    return { files: this.sourceFiles, truncated: false };
  }

  async mergePullRequest(
    _fullName: string,
    number: number,
    input: { sha: string; mergeMethod: 'squash' },
  ): Promise<GitHubMergeResult> {
    this.rollbackMergeCalls.push({ number, sha: input.sha });
    if (number === 78 && input.sha === this.rollbackHead) {
      this.rollbackState = 'merged';
      return {
        merged: true,
        sha: ROLLBACK_MERGED,
        message: 'Pull request successfully merged',
        enqueued: false,
        status: 200,
      };
    }
    return { merged: false, sha: null, message: 'head mismatch', enqueued: false, status: 409 };
  }

  async getPullRequestQueueState(): Promise<GitHubPullRequestQueueState> {
    return {
      pullRequestId: 'PR_node_78',
      headSha: this.rollbackHead,
      isInMergeQueue: false,
      isMergeQueueEnabled: false,
      mergeMethod: 'SQUASH',
      entry: null as GitHubMergeQueueEntry | null,
      state: this.rollbackState,
      baseBranch: 'main',
      mergeStateStatus: this.rollbackMergeState,
      mergedAt: this.rollbackState === 'merged' ? '2026-12-06T09:00:00.000Z' : null,
      mergeCommitSha: this.rollbackState === 'merged' ? ROLLBACK_MERGED : null,
    };
  }

  async enqueuePullRequest(): Promise<GitHubEnqueueResult> {
    return { enqueued: false, entry: null, message: 'not used' };
  }

  async getMergeCommit(): Promise<string | null> {
    return SOURCE_MERGED;
  }

  async getBranchTip(_fullName: string, branch: string): Promise<GitHubBranchTip | null> {
    const sha = this.branchTips[branch];
    return sha ? { name: branch, sha } : null;
  }

  async getCommit(_fullName: string, sha: string): Promise<GitHubCommitRef> {
    const tree = this.treeBySha.get(sha);
    if (!tree) {
      throw new GitHubPublishError('unknown commit', { status: 404, retryable: false });
    }
    const parents = sha === SOURCE_MERGED ? [PARENT] : sha === TIP ? ['9'.repeat(40)] : [];
    return {
      sha,
      treeSha: `tree:${sha}`,
      parents,
      message: '',
    };
  }

  async compareCommits(
    _fullName: string,
    base: string,
    _head: string,
  ): Promise<GitHubCommitComparison> {
    if (base === `${SOURCE_MERGED}^` || base === PARENT) {
      return {
        status: 'ahead',
        aheadBy: 1,
        behindBy: 0,
        files: this.sourceFiles,
        truncated: false,
      };
    }
    // The rollback branch against the tip: only the reverted file differs.
    return {
      status: 'ahead',
      aheadBy: 1,
      behindBy: 0,
      files: this.sourceFiles,
      truncated: false,
    };
  }

  async revertPullRequest(
    _fullName: string,
    number: number,
    input: { title: string; body: string },
  ): Promise<GitHubPullRequest> {
    this.revertCalls.push({ number, title: input.title });
    if (this.revertMode === 'conflict') {
      // This is the real error GitHub returns for an apply conflict.
      throw new GitHubPublishError('GraphQL: Merge conflict (revertPullRequest)', {
        status: 422,
        retryable: false,
      });
    }
    this.treeBySha.set(ROLLBACK_HEAD, this.trees[PARENT] ?? []);
    this.branchTips['revert-77-main'] = ROLLBACK_HEAD;
    return {
      id: 8100,
      number: 78,
      url: 'https://github.com/acme/widgets/pull/78',
      state: 'open',
      headSha: ROLLBACK_HEAD,
      authorLogin: 'moyu-publisher[bot]',
      authorId: 9001,
    };
  }

  async createBranch(_fullName: string, branch: string, sha: string): Promise<boolean> {
    this.createdBranches.push(branch);
    this.branchTips[branch] = sha;
    return true;
  }

  async deleteBranch(): Promise<void> {
    return undefined;
  }

  async listPullRequestCommits(): Promise<
    Array<{ sha: string; parents: string[]; message: string }>
  > {
    return [{ sha: '1'.repeat(40), parents: [TIP], message: 'revert' }];
  }

  async getTree(
    _fullName: string,
    sha: string,
  ): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
    // Commits report `tree:<sha>`; the trees API is addressed by that tree id.
    const direct = this.treeBySha.get(sha);
    if (direct) return { entries: direct, truncated: false };
    if (sha.startsWith('tree:')) {
      return { entries: this.treeBySha.get(sha.slice(5)) ?? [], truncated: false };
    }
    return { entries: [], truncated: false };
  }

  async createBlob(): Promise<string> {
    return 'blob';
  }

  async createTree(
    _fullName: string,
    _baseTree: string,
    entries: Array<{ path: string; mode: string; type: string; sha: string | null }>,
  ): Promise<string> {
    const base = new Map((this.treeBySha.get(TIP) ?? []).map((item) => [item.path, item]));
    for (const item of entries) {
      if (item.sha === null) base.delete(item.path);
      else base.set(item.path, entry(item.path, item.sha, item.mode));
    }
    const treeSha = `tree:conflict:${this.createdBranches.length}`;
    this.treeBySha.set(treeSha, [...base.values()]);
    return treeSha;
  }

  async createCommit(
    _fullName: string,
    input: { message: string; tree: string; parents: string[] },
  ): Promise<string> {
    const sha = '2'.repeat(40);
    this.treeBySha.set(sha, this.treeBySha.get(input.tree) ?? []);
    return sha;
  }

  async updateBranch(_fullName: string, branch: string, sha: string): Promise<void> {
    this.updatedBranches.push(branch);
    this.branchTips[branch] = sha;
  }

  async createPullRequest(
    _fullName: string,
    input: { title: string; head: string; base: string },
  ): Promise<GitHubPullRequest> {
    this.createPullRequestCalls += 1;
    this.rollbackTitle = input.title;
    this.rollbackHead = this.branchTips[input.head] ?? this.rollbackHead;
    return {
      id: 8100,
      number: 78,
      url: 'https://github.com/acme/widgets/pull/78',
      state: 'open',
      headSha: this.rollbackHead,
      authorLogin: null,
      authorId: null,
    };
  }

  async findPullRequestByHead(_fullName: string, head: string): Promise<GitHubPullRequest | null> {
    // A lost revert response leaves a real PR behind; retries must adopt it.
    if (this.adoptableBranch && head === this.adoptableBranch) {
      return {
        id: 8200,
        number: 79,
        url: 'https://github.com/acme/widgets/pull/79',
        state: 'open',
        headSha: ROLLBACK_HEAD,
        authorLogin: 'moyu-publisher[bot]',
        authorId: 9001,
        headRefName: head,
      };
    }
    return null;
  }

  async getFileContent(): Promise<{ content: string; sha: string; encoding: string } | null> {
    return null;
  }
}

interface Harness {
  app: ReturnType<typeof buildApp>;
  config: ApiConfig;
  database: Database;
  organizationId: string;
  repositoryId: string;
  publicationId: string;
  publisher: FakeRollbackPublisher;
  cookies: Map<string, string>;
  owners: Map<string, Owner>;
}

let testDatabase: TestDatabase;
let harness: Harness;

function envelope(body: unknown): Record<string, unknown> {
  return (body as { data: Record<string, unknown> }).data;
}

async function createSession(database: Database, ownerId: string): Promise<string> {
  const token = randomToken(32);
  await database.insert(sessions).values({
    ownerId,
    tokenHash: hashSecret(token),
    authMethod: 'name',
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  return token;
}

function url(suffix: string): string {
  return `/api/v1/organizations/${harness.organizationId}/activity/${harness.publicationId}${suffix}`;
}

async function rollbacks(cookie: string) {
  const response = await harness.app.inject({
    method: 'GET',
    url: url('/rollbacks'),
    headers: { cookie },
  });
  return {
    statusCode: response.statusCode,
    data:
      response.statusCode === 200 ? rollbackListDataSchema.parse(envelope(response.json())) : null,
  };
}

async function initiate(cookie: string, clientRequestId = randomUUID()) {
  const response = await harness.app.inject({
    method: 'POST',
    url: url('/rollbacks'),
    headers: { cookie },
    payload: { clientRequestId },
  });
  return { statusCode: response.statusCode, body: response.json() };
}

async function requestResolution(cookie: string, rollbackId: string) {
  const response = await harness.app.inject({
    method: 'POST',
    url: url(`/rollbacks/${rollbackId}/resolution`),
    headers: { cookie },
    payload: {},
  });
  return { statusCode: response.statusCode, body: response.json() };
}

async function requestRollbackMerge(cookie: string, rollbackId: string, headSha: string) {
  const response = await harness.app.inject({
    method: 'POST',
    url: url(`/rollbacks/${rollbackId}/merge`),
    headers: { cookie },
    payload: { clientRequestId: randomUUID(), headSha },
  });
  return { statusCode: response.statusCode, body: response.json() };
}

async function recovery(cookie: string) {
  const response = await harness.app.inject({
    method: 'GET',
    url: url('/recovery-guide'),
    headers: { cookie },
  });
  return {
    statusCode: response.statusCode,
    data: response.statusCode === 200 ? recoveryGuideSchema.parse(envelope(response.json())) : null,
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('condition did not become true');
}

async function runRollbackWorker(): Promise<void> {
  await processRollbackOperations(
    { config: harness.config, database: harness.database, publisher: harness.publisher },
    logger,
  );
}

async function runMergeWorker(): Promise<void> {
  await processPublicationMergeOperations(
    { config: harness.config, database: harness.database, publisher: harness.publisher },
    logger,
  );
}

async function latestRollback() {
  const [row] = await harness.database
    .select()
    .from(rollbackRequests)
    .where(eq(rollbackRequests.publicationId, harness.publicationId))
    .limit(1);
  return row;
}

beforeAll(async () => {
  testDatabase = await createTestDatabase();
  const database = testDatabase.db;
  await migrateAccounts(database);
  const seeded = await ensureDefaultOrganization(database);
  const accounts = await database.select().from(owners);
  const byLogin = new Map(accounts.map((account) => [account.loginName ?? '', account]));
  const admin = byLogin.get('sutrasky');
  const source = byLogin.get('Xero-Blip');
  if (!admin || !source) throw new Error('fixed accounts were not seeded');
  const [repository] = await database
    .insert(repositories)
    .values({
      ownerId: admin.id,
      organizationId: seeded.organization.id,
      fullName: 'acme/widgets',
      githubRepositoryId: 900,
      defaultBranch: 'main',
      status: 'active',
    })
    .returning();
  if (!repository) throw new Error('repository insert returned no row');
  const [publication] = await database
    .insert(organizationPublications)
    .values({
      organizationId: seeded.organization.id,
      repositoryId: repository.id,
      issueNumber: 42,
      issueId: 7001,
      issueUrl: 'https://github.com/acme/widgets/issues/42',
      issueTitle: '登录页在失败后丢失输入焦点',
      sourceOwnerId: source.id,
      prNumber: 77,
      prId: 8001,
      prUrl: 'https://github.com/acme/widgets/pull/77',
      prHeadSha: SOURCE_HEAD,
      prState: 'merged',
      mergedSha: SOURCE_MERGED,
      mergedAt: new Date('2026-12-05T10:30:00.000Z'),
      checksState: 'passed',
      botLogin: 'moyu-publisher[bot]',
      botId: 9001,
    })
    .returning();
  if (!publication) throw new Error('publication insert returned no row');

  const publisher = new FakeRollbackPublisher();
  publisher.reset();
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: testDatabase.url,
    GITHUB_CLI: '/bin/false',
    AUTH_ACCOUNTS_ENABLED: 'true',
    AUTH_COOKIE_SECURE: 'false',
    WEBAUTHN_ORIGIN: 'http://localhost:3100',
    WEBAUTHN_RP_ID: 'localhost',
    GITHUB_APP_ID: '12345',
    GITHUB_APP_PRIVATE_KEY_PATH: '/nonexistent/rollback-test.pem',
    LOG_LEVEL: 'error',
  });
  const app = buildApp({ config, database, publisher, backgroundWorkers: false });
  await app.ready();

  const cookies = new Map<string, string>();
  const ownerMap = new Map<string, Owner>();
  for (const login of ['sutrasky', 'Xero-Blip', 'IceLindesy666', 'Rikkanary', 'okarinQAQ']) {
    const owner = byLogin.get(login);
    if (!owner) throw new Error(`${login} was not seeded`);
    ownerMap.set(login, owner);
    cookies.set(login, `moyu_session=${await createSession(database, owner.id)}`);
  }
  harness = {
    app,
    config,
    database,
    organizationId: seeded.organization.id,
    repositoryId: repository.id,
    publicationId: publication.id,
    publisher,
    cookies,
    owners: ownerMap,
  };
});

beforeEach(async () => {
  harness.publisher.reset();
  await harness.database
    .delete(publicationMergeOperations)
    .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
  await harness.database
    .delete(rollbackRequests)
    .where(eq(rollbackRequests.publicationId, harness.publicationId));
  await harness.database
    .update(organizationPublications)
    .set({
      prState: 'merged',
      prHeadSha: SOURCE_HEAD,
      mergedSha: SOURCE_MERGED,
      mergedAt: new Date('2026-12-05T10:30:00.000Z'),
      rollbackState: null,
      rollbackPrNumber: null,
      rollbackPrUrl: null,
      rollbackRequestedBy: null,
      rollbackCompleteness: null,
      rollbackMergedSha: null,
      rollbackMergedAt: null,
    })
    .where(eq(organizationPublications.id, harness.publicationId));
});

afterAll(async () => {
  await harness?.app.close();
  await testDatabase?.drop();
});

describe('member-initiated rollback', () => {
  it('creates a clean rollback PR through GitHub revert and keeps the audit', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    const accepted = await initiate(cookie);
    expect(accepted.statusCode).toBe(202);
    const body = rollbackDataSchema.parse(envelope(accepted.body));
    expect(body.reused).toBe(false);
    expect(body.rollback.state).toBe('pending');
    expect(body.rollback.sourceMergedSha).toBe(SOURCE_MERGED);
    expect(body.rollback.requestedBy.loginName).toBe('Rikkanary');
    expect(body.rollback.canRequestMerge).toBe(false);

    await runRollbackWorker();
    const row = await latestRollback();
    expect(row?.state).toBe('open');
    expect(row?.prNumber).toBe(78);
    expect(row?.prUrl).toBe('https://github.com/acme/widgets/pull/78');
    expect(harness.publisher.revertCalls).toEqual([
      { number: 77, title: expect.stringContaining('Revert') },
    ]);
    // The clean path proves what it restored instead of leaving an empty state.
    expect(row?.completeness).toBe('complete');
    expect(row?.missingFiles).toEqual([]);

    const overview = await rollbacks(cookie);
    expect(overview.data?.rollbacks).toHaveLength(1);
    expect(overview.data?.rollbacks[0]?.state).toBe('open');
    expect(overview.data?.rollbacks[0]?.sourcePrNumber).toBe(77);
    expect(overview.data?.canInitiate).toBe(false);
    expect(overview.data?.reasons.map((item) => item.code)).toContain('rollback_in_progress');
  });

  it('reuses a live rollback for duplicate and concurrent requests from any member', async () => {
    const first = harness.cookies.get('okarinQAQ') ?? '';
    const second = harness.cookies.get('IceLindesy666') ?? '';
    const [one, two] = await Promise.all([initiate(first), initiate(second)]);
    expect(one.statusCode).toBe(202);
    expect(two.statusCode).toBe(202);
    const rows = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    expect(rows).toHaveLength(1);
    // The first valid requester is kept, whoever's response arrived first.
    expect([
      harness.owners.get('okarinQAQ')?.id,
      harness.owners.get('IceLindesy666')?.id,
    ]).toContain(rows[0]?.requestedBy);
    const repeated = await initiate(first);
    expect(repeated.statusCode).toBe(202);
    expect(rollbackDataSchema.parse(envelope(repeated.body)).reused).toBe(true);
    expect(
      await harness.database
        .select()
        .from(rollbackRequests)
        .where(eq(rollbackRequests.publicationId, harness.publicationId)),
    ).toHaveLength(1);
  });

  it('refuses to roll back a PR that is not merged or lacks its squash SHA', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    harness.publisher.sourceState = 'open';
    await harness.database
      .update(organizationPublications)
      .set({ prState: 'open' })
      .where(eq(organizationPublications.id, harness.publicationId));
    const notMerged = await initiate(cookie);
    expect(notMerged.statusCode).toBe(409);
    expect(JSON.stringify(notMerged.body)).toContain('已合并');

    // A merged PR whose squash commit cannot be read (the projection and
    // GitHub's `merge_commit_sha` are both empty) must not start a rollback.
    harness.publisher.sourceState = 'merged';
    harness.publisher.mergedShaOverride = null;
    await harness.database
      .update(organizationPublications)
      .set({ prState: 'merged', mergedSha: null })
      .where(eq(organizationPublications.id, harness.publicationId));
    const missingSha = await initiate(cookie);
    expect(missingSha.statusCode, JSON.stringify(missingSha.body)).toBe(409);
    expect(JSON.stringify(missingSha.body)).toContain('squash');
    expect(JSON.stringify(missingSha.body)).toContain('无法确认');
    harness.publisher.mergedShaOverride = undefined;
  });

  it('adopts a revert PR left behind by an interrupted attempt instead of opening a second one', async () => {
    harness.publisher.adoptableBranch = 'revert-77-main';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    expect(row?.state).toBe('open');
    expect(row?.prNumber).toBe(79);
    expect(row?.message).toBeNull();
    // The revert mutation was never re-issued, so no second PR can exist.
    expect(harness.publisher.revertCalls).toHaveLength(0);
  });

  it('keeps closed history and allows a fresh rollback afterwards', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    expect((await latestRollback())?.state).toBe('open');

    // A person closes the rollback PR without merging. The worker only re-reads
    // open rollbacks periodically, so age the row past its poll interval.
    harness.publisher.rollbackState = 'closed';
    await harness.database
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runRollbackWorker();
    const closed = await latestRollback();
    expect(closed?.state).toBe('closed');
    const afterClose = await rollbacks(cookie);
    expect(afterClose.data?.canInitiate).toBe(true);

    // A new attempt creates a second row; the closed one is kept as history.
    harness.publisher.rollbackState = 'open';
    const again = await initiate(cookie);
    expect(again.statusCode).toBe(202);
    expect(rollbackDataSchema.parse(envelope(again.body)).rollback.state).toBe('pending');
    await runRollbackWorker();
    const rows = await harness.database
      .select()
      .from(rollbackRequests)
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.state).sort()).toEqual(['closed', 'open']);
  });

  it('marks 「需要处理冲突」 and keeps later commits when GitHub refuses the revert', async () => {
    harness.publisher.revertMode = 'conflict';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();

    const row = await latestRollback();
    expect(row?.state, String(row?.message)).toBe('conflict');
    expect(row?.conflictFiles).toEqual(['login.tsx']);
    expect(row?.prNumber).toBe(78);
    expect(harness.publisher.createPullRequestCalls).toBe(1);
    // The conflict branch starts from the current tip, so B's later work stays.
    expect(harness.publisher.createdBranches[0]).toContain('revert-77-main-conflict');

    const overview = await rollbacks(cookie);
    const summary = overview.data?.rollbacks[0];
    expect(summary?.state).toBe('conflict');
    expect(summary?.conflictFiles).toEqual(['login.tsx']);
    // The conflicted path keeps B's later version, so the reverse application is
    // honestly reported as partial instead of claiming a clean restore.
    expect(summary?.completeness).toBe('partial');
    expect(summary?.missingFiles).toEqual(['login.tsx']);

    // A member asks Superagent for help; the request is idempotent.
    const asked = await requestResolution(cookie, row!.id);
    expect(asked.statusCode).toBe(202);
    const resolved = rollbackDataSchema.parse(envelope(asked.body)).rollback;
    expect(resolved.resolutionRequested).toBe(true);
    expect(resolved.resolutionRequestedBy?.loginName).toBe('Rikkanary');
    const again = await requestResolution(cookie, row!.id);
    expect(again.statusCode).toBe(202);
    const taskCount = await harness.database
      .select()
      .from(publishedTaskLinks)
      .where(eq(publishedTaskLinks.repositoryId, harness.repositoryId));
    expect(taskCount.length).toBe(0);
  });

  it('merges the rollback PR through the stage-4 gate and only then marks the source PR rolled back', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    expect(row?.state).toBe('open');

    // The rendered rollback diff must be the real head, and merging is allowed
    // only for that head with CI and approvals satisfied.
    const overview = await rollbacks(cookie);
    expect(overview.data?.rollbacks[0]?.canRequestMerge).toBe(true);
    expect(overview.data?.rollbacks[0]?.pullRequest?.headSha).toBe(ROLLBACK_HEAD);

    // A stale head is refused, exactly like a task PR.
    const stale = await requestRollbackMerge(cookie, row!.id, SOURCE_HEAD);
    expect(stale.statusCode).toBe(409);

    const merge = harness.cookies.get('IceLindesy666') ?? '';
    const accepted = await requestRollbackMerge(merge, row!.id, ROLLBACK_HEAD);
    expect(accepted.statusCode).toBe(202);
    const operation = mergeOperationDataSchema.parse(envelope(accepted.body)).operation;
    expect(operation.expectedHeadSha).toBe(ROLLBACK_HEAD);

    // Before the worker merges, the source PR is not marked rolled back.
    const [before] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(before?.rollbackState).toBe('open');

    await waitFor(async () => {
      await runMergeWorker();
      const [publication] = await harness.database
        .select()
        .from(organizationPublications)
        .where(eq(organizationPublications.id, harness.publicationId));
      return publication?.rollbackState === 'merged';
    });
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.rollbackState).toBe('merged');
    expect(publication?.rollbackMergedSha).toBe(ROLLBACK_MERGED);
    // The source PR's own squash SHA is untouched by the rollback.
    expect(publication?.mergedSha).toBe(SOURCE_MERGED);
    expect(harness.publisher.rollbackMergeCalls).toEqual([{ number: 78, sha: ROLLBACK_HEAD }]);

    const merged = await latestRollback();
    expect(merged?.state).toBe('merged');
    expect(merged?.mergedSha).toBe(ROLLBACK_MERGED);
  });

  it('keeps the rollback merge disabled when its own CI fails and rejects a direct call', async () => {
    harness.publisher.rollbackCheckMode = 'failed';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    const overview = await rollbacks(cookie);
    expect(overview.data?.rollbacks[0]?.canRequestMerge).toBe(false);
    expect(overview.data?.rollbacks[0]?.eligibility?.reasons.map((item) => item.code)).toContain(
      'checks_failed',
    );
    const direct = await requestRollbackMerge(cookie, row!.id, ROLLBACK_HEAD);
    expect(direct.statusCode).toBe(409);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('refuses to merge a rollback that only partially restores the source change', async () => {
    harness.publisher.revertMode = 'conflict';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    expect(row?.state).toBe('conflict');
    expect(row?.completeness).toBe('partial');

    const overview = await rollbacks(cookie);
    expect(overview.data?.rollbacks[0]?.canRequestMerge).toBe(false);
    expect(overview.data?.rollbacks[0]?.eligibility?.reasons.map((item) => item.code)).toContain(
      'rollback_incomplete',
    );

    // A member who ignores the disabled button is still refused by the API.
    const direct = await requestRollbackMerge(cookie, row!.id, ROLLBACK_HEAD);
    expect(direct.statusCode).toBe(409);
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);

    // Even an operation created before the completeness check cannot merge.
    const headSha = (await harness.publisher.getPullRequestDetail('acme/widgets', 78)).headSha;
    const created = await harness.database
      .insert(publicationMergeOperations)
      .values({
        organizationId: harness.organizationId,
        repositoryId: harness.repositoryId,
        publicationId: harness.publicationId,
        kind: 'rollback',
        rollbackRequestId: row!.id,
        prNumber: 78,
        sourceOwnerId: harness.owners.get('Xero-Blip')!.id,
        requestedBy: harness.owners.get('IceLindesy666')!.id,
        clientRequestId: randomUUID(),
        expectedHeadSha: headSha,
        state: 'pending',
      })
      .returning();
    expect(created).toHaveLength(1);
    await runMergeWorker();
    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.id, created[0]!.id));
    expect(operation?.state).toBe('failed');
    expect(operation?.message).toContain('部分文件');
    expect(harness.publisher.rollbackMergeCalls).toHaveLength(0);
  });

  it('keeps reusing the same operation when the rollback PR receives a new head while open', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    const firstMerge = await requestRollbackMerge(cookie, row!.id, ROLLBACK_HEAD);
    expect(firstMerge.statusCode).toBe(202);

    // A new push changes the rollback head before the worker executes.
    harness.publisher.rollbackHead = '9'.repeat(40);
    await harness.database
      .update(rollbackRequests)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(rollbackRequests.publicationId, harness.publicationId));
    await runMergeWorker();
    const [operation] = await harness.database
      .select()
      .from(publicationMergeOperations)
      .where(eq(publicationMergeOperations.rollbackRequestId, row!.id));
    expect(operation?.state).toBe('superseded');
    // The member must review the new head; the source PR is not rolled back.
    // The rollback worker converges the stored head before the panel re-reads it.
    await runRollbackWorker();
    const overview = await rollbacks(cookie);
    expect(overview.data?.rollbacks[0]?.pullRequest?.headSha).toBe('9'.repeat(40));
    expect(overview.data?.rollbacks[0]?.state).toBe('open');
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.rollbackState).toBe('open');
  });

  it('refuses a rollback once the PR was already rolled back', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const row = await latestRollback();
    await requestRollbackMerge(cookie, row!.id, ROLLBACK_HEAD);
    await waitFor(async () => {
      await runMergeWorker();
      const [publication] = await harness.database
        .select()
        .from(organizationPublications)
        .where(eq(organizationPublications.id, harness.publicationId));
      return publication?.rollbackState === 'merged';
    });

    const refused = await initiate(cookie);
    expect(refused.statusCode).toBe(409);
    expect(JSON.stringify(refused.body)).toContain('已经被回滚');
    const overview = await rollbacks(cookie);
    expect(overview.data?.canInitiate).toBe(false);
    expect(overview.data?.reasons.map((item) => item.code)).toContain('already_rolled_back');
  });

  it('returns the recovery guide with code, database and deployment separately', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    const guide = await recovery(cookie);
    expect(guide.statusCode).toBe(200);
    expect(guide.data?.sourcePrNumber).toBe(77);
    expect(guide.data?.code.steps.length).toBeGreaterThan(0);
    expect(guide.data?.database.steps.length).toBeGreaterThan(0);
    expect(guide.data?.deployment.steps.length).toBeGreaterThan(0);
    expect(guide.data?.code.summary).toContain('代码');
  });

  it('scopes every rollback read and write to the organisation membership', async () => {
    const outsider = await harness.database
      .insert(owners)
      .values({ displayName: 'Outsider', loginName: 'outsider', role: 'member' })
      .returning();
    const token = await createSession(harness.database, outsider[0]!.id);
    const cookie = `moyu_session=${token}`;
    const listed = await rollbacks(cookie);
    expect(listed.statusCode).toBe(404);
    const created = await initiate(cookie);
    expect(created.statusCode).toBe(404);
    const row = await latestRollback();
    expect(row).toBeUndefined();
    await harness.database.delete(owners).where(eq(owners.id, outsider[0]!.id));
  });

  it('keeps the rollback environment free of private task material', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    await initiate(cookie);
    await runRollbackWorker();
    const response = await harness.app.inject({
      method: 'GET',
      url: url('/rollbacks'),
      headers: { cookie },
    });
    const body = JSON.stringify(response.json());
    // The rollback payload may carry public GitHub facts and a readable status
    // message, but never the private task that produced the PR.
    expect(body).not.toContain('conversationId');
    expect(body).not.toContain('attachment');
    expect(body).not.toContain('prompt');
    expect(body).not.toContain('ticketId');
  });
});
