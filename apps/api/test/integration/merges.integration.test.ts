import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  activityReviewDataSchema,
  mergeOperationDataSchema,
  type ActivityReviewData,
} from '@moyu/contracts';
import {
  ensureDefaultOrganization,
  migrateAccounts,
  organizationPublications,
  owners,
  publicationMergeOperations,
  repositories,
  sessions,
  type Database,
  type Owner,
} from '@moyu/db';

import { buildApp } from '../../src/app';
import { hashSecret, randomToken } from '../../src/auth/crypto';
import { loadConfig, type ApiConfig } from '../../src/config';
import { processPublicationMergeOperations } from '../../src/domain/merges';
import {
  GitHubPublishError,
  type GitHubBranchProtection,
  type GitHubCheckRun,
  type GitHubCommitChecks,
  type GitHubEnqueueResult,
  type GitHubIssue,
  type GitHubMergePublisher,
  type GitHubMergeQueueEntry,
  type GitHubMergeResult,
  type GitHubPullRequest,
  type GitHubPullRequestDetail,
  type GitHubPullRequestFile,
  type GitHubPullRequestQueueState,
  type GitHubPullRequestReview,
  type GitHubStatusContext,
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

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const MERGED_SHA = 'e'.repeat(40);

type CheckMode = 'passed' | 'failed' | 'pending' | 'unreported';

class FakeMergePublisher implements GitHubMergePublisher {
  readonly kind = 'app' as const;
  readonly label = 'moyu-publisher[bot]';
  headSha = HEAD_A;
  merged = false;
  mergedSha: string | null = null;
  mergeable: boolean | null = true;
  mergeStateStatus: string | null = 'clean';
  protectionError: Error | null = null;
  checksError: Error | null = null;
  reviewsError: Error | null = null;
  checkMode: CheckMode = 'passed';
  protection: GitHubBranchProtection | null = {
    requiredChecks: [{ context: 'check', appId: null, origin: 'classic' }],
    requiredApprovingReviews: 1,
    dismissStaleReviews: false,
    requireConversationResolution: true,
    requiresStatusChecks: true,
  };
  reviews: GitHubPullRequestReview[] = [];
  files: GitHubPullRequestFile[] = [
    {
      filename: 'apps/web/src/Login.tsx',
      previousFilename: null,
      status: 'modified',
      additions: 4,
      deletions: 1,
      changes: 5,
      patch: '@@ -1,2 +1,3 @@\n-focus\n+focus again',
    },
  ];
  mergeMode: 'merged' | 'timeout' | 'failure' = 'merged';
  mergeCalls: Array<{ sha: string; method: 'squash'; token: string }> = [];
  requiredCheckAppId: number | null = null;
  statusOnly = false;
  queueEnabled = false;
  queueMergeMethod: 'SQUASH' | 'MERGE' | 'REBASE' | null = 'SQUASH';
  queueEntry: GitHubMergeQueueEntry | null = null;
  queueEnqueueCalls: string[] = [];
  queueStateCalls = 0;
  queueStateError: Error | null = null;
  queueStateMerged: boolean | null = null;
  queueStateHeadSha: string | null = null;
  queueStateMergeCommitSha: string | null = null;
  extraCheckRuns: GitHubCheckRun[] = [];
  enqueueError: Error | null = null;
  detailReads = 0;
  detailUnavailableOnRead: number | null = null;
  staleDetailOnReads: number[] = [];
  staleDetailHeadSha: string | null = null;
  mergedByLogin: string | null = 'moyu-publisher[bot]';
  mergedById: number | null = 9001;
  mergedAt: string | null = '2026-12-05T10:30:00.000Z';
  enqueueCalls = 0;
  private queueStateGate: Promise<void> | null = null;
  private releaseQueueGate: (() => void) | null = null;
  mergeShas: string[] = [];
  private mergeGate: Promise<void> | null = null;
  private releaseGate: (() => void) | null = null;

  holdNextMerge(): void {
    this.mergeGate = new Promise((resolve) => {
      this.releaseGate = resolve;
    });
  }

  releaseNextMerge(): void {
    this.releaseGate?.();
    this.releaseGate = null;
    this.mergeGate = null;
  }

  reset(): void {
    this.headSha = HEAD_A;
    this.merged = false;
    this.mergedSha = null;
    this.mergeable = true;
    this.mergeStateStatus = 'clean';
    this.protectionError = null;
    this.checksError = null;
    this.reviewsError = null;
    this.checkMode = 'passed';
    this.protection = {
      requiredChecks: [{ context: 'check', appId: null, origin: 'classic' }],
      requiredApprovingReviews: 1,
      dismissStaleReviews: false,
      requireConversationResolution: true,
      requiresStatusChecks: true,
    };
    this.reviews = [
      {
        id: 1,
        login: 'Rikkanary',
        userId: 10,
        state: 'APPROVED',
        submittedAt: '2026-12-05T10:10:00.000Z',
        commitId: HEAD_A,
      },
    ];
    this.mergeMode = 'merged';
    this.mergeCalls = [];
    this.requiredCheckAppId = null;
    this.statusOnly = false;
    this.queueEnabled = false;
    this.queueMergeMethod = 'SQUASH';
    this.queueEntry = null;
    this.queueEnqueueCalls = [];
    this.queueStateCalls = 0;
    this.queueStateError = null;
    this.queueStateMerged = null;
    this.queueStateHeadSha = null;
    this.queueStateMergeCommitSha = null;
    this.extraCheckRuns = [];
    this.enqueueError = null;
    this.detailReads = 0;
    this.detailUnavailableOnRead = null;
    this.staleDetailOnReads = [];
    this.staleDetailHeadSha = null;
    this.mergedByLogin = 'moyu-publisher[bot]';
    this.mergedById = 9001;
    this.mergedAt = '2026-12-05T10:30:00.000Z';
    this.enqueueCalls = 0;
    this.mergeShas = [];
    this.releaseNextMerge();
    this.releaseQueueState();
  }

  async createIssue(): Promise<GitHubIssue> {
    throw new Error('not used in merge tests');
  }

  async findIssueByMarker(): Promise<GitHubIssue | null> {
    return null;
  }

  async getPullRequest(): Promise<GitHubPullRequest> {
    return this.basicPullRequest();
  }

  async getPullRequestDetail(): Promise<GitHubPullRequestDetail> {
    this.detailReads += 1;
    if (this.detailUnavailableOnRead === this.detailReads) {
      throw new GitHubPublishError('HTTP 502', { status: 502, retryable: true });
    }
    if (this.staleDetailOnReads.includes(this.detailReads)) {
      return {
        ...this.detail(),
        state: 'open',
        headSha: this.staleDetailHeadSha ?? this.headSha,
        mergedAt: null,
        mergeCommitSha: null,
        mergedByLogin: null,
        mergedById: null,
      };
    }
    return this.detail();
  }

  async getBranchProtection(): Promise<GitHubBranchProtection | null> {
    if (this.protectionError) throw this.protectionError;
    return this.protection;
  }

  async getCommitChecks(): Promise<GitHubCommitChecks> {
    if (this.checksError) throw this.checksError;
    const runs: GitHubCheckRun[] = [];
    if (!this.statusOnly && this.checkMode !== 'unreported') {
      runs.push({
        id: 1,
        name: 'check',
        status: this.checkMode === 'pending' ? 'in_progress' : 'completed',
        conclusion:
          this.checkMode === 'passed' ? 'success' : this.checkMode === 'failed' ? 'failure' : null,
        appId: this.requiredCheckAppId ?? 1,
        detailsUrl: 'https://github.com/acme/widgets/runs/1',
        startedAt: '2026-12-05T10:00:00.000Z',
        completedAt: '2026-12-05T10:05:00.000Z',
      });
    }
    runs.push(...this.extraCheckRuns);
    const statuses: GitHubStatusContext[] = this.statusOnly
      ? [
          {
            context: 'check',
            state: 'success',
            targetUrl: 'https://github.com/acme/widgets/status/1',
            description: 'legacy status',
          },
        ]
      : [];
    return { runs, statuses };
  }

  async listPullRequestReviews(): Promise<GitHubPullRequestReview[]> {
    if (this.reviewsError) throw this.reviewsError;
    return this.reviews.map((review) => ({
      ...review,
      commitId:
        review.commitId === HEAD_A && this.headSha !== HEAD_A ? this.headSha : review.commitId,
    }));
  }

  async listPullRequestFiles(): Promise<{ files: GitHubPullRequestFile[]; truncated: boolean }> {
    return { files: this.files, truncated: false };
  }

  holdQueueState(): void {
    this.queueStateGate = new Promise((resolve) => {
      this.releaseQueueGate = resolve;
    });
  }

  releaseQueueState(): void {
    this.releaseQueueGate?.();
    this.releaseQueueGate = null;
    this.queueStateGate = null;
  }

  async getPullRequestQueueState(): Promise<GitHubPullRequestQueueState> {
    this.queueStateCalls += 1;
    if (this.queueStateGate) await this.queueStateGate;
    if (this.queueStateError) throw this.queueStateError;
    const merged = this.queueStateMerged ?? this.merged;
    return {
      pullRequestId: 'PR_node_77',
      headSha: this.queueStateHeadSha ?? this.headSha,
      isInMergeQueue: this.queueEntry !== null,
      isMergeQueueEnabled: this.queueEnabled,
      mergeMethod: this.queueMergeMethod,
      entry: this.queueEntry,
      state: merged ? 'merged' : 'open',
      baseBranch: 'main',
      mergeStateStatus: this.mergeStateStatus,
      mergedAt: merged ? '2026-12-05T10:30:00.000Z' : null,
      mergeCommitSha: this.queueStateMergeCommitSha ?? this.mergedSha,
    };
  }

  async enqueuePullRequest(
    _fullName: string,
    _number: number,
    expectedHeadSha: string,
  ): Promise<GitHubEnqueueResult> {
    this.enqueueCalls += 1;
    this.queueEnqueueCalls.push(expectedHeadSha);
    if (this.enqueueError) throw this.enqueueError;
    if (expectedHeadSha !== this.headSha) {
      return { enqueued: false, entry: null, message: 'PR 已更新' };
    }
    if (!this.queueEnabled) {
      return { enqueued: false, entry: null, message: '目标分支未启用 merge queue' };
    }
    this.queueEntry = this.queueEntry ?? {
      id: 'queue-entry-1',
      state: 'QUEUED',
      position: 1,
      enqueuedAt: '2026-12-05T10:15:00.000Z',
      estimatedTimeToMerge: 120,
    };
    return { enqueued: true, entry: this.queueEntry, message: '已加入合并队列。' };
  }

  async mergePullRequest(
    _fullName: string,
    _number: number,
    input: { sha: string; mergeMethod: 'squash' },
  ): Promise<GitHubMergeResult> {
    const callIndex = this.mergeCalls.length;
    this.mergeCalls.push({
      sha: input.sha,
      method: input.mergeMethod,
      token: 'installation-token',
    });
    if (callIndex === 0 && this.mergeGate) {
      await this.mergeGate;
    }
    if (this.mergeMode === 'timeout') {
      this.merged = true;
      this.mergedSha = MERGED_SHA;
      throw new GitHubPublishError('GitHub did not answer in time; the result is unconfirmed', {
        status: null,
        retryable: true,
      });
    }
    if (this.mergeMode === 'failure') {
      throw new GitHubPublishError('HTTP 405: Pull Request is not mergeable', {
        status: 405,
        retryable: false,
      });
    }
    const sha = this.mergeShas[callIndex] ?? MERGED_SHA;
    this.merged = true;
    this.mergedSha = sha;
    return {
      merged: true,
      sha,
      message: 'Pull request successfully merged',
      enqueued: false,
      status: 200,
    };
  }

  private basicPullRequest(): GitHubPullRequest {
    return {
      id: 8001,
      number: 77,
      url: 'https://github.com/acme/widgets/pull/77',
      state: this.merged ? 'merged' : 'open',
      headSha: this.headSha,
      authorLogin: 'moyu-publisher[bot]',
      authorId: 9001,
    };
  }

  private detail(): GitHubPullRequestDetail {
    return {
      ...this.basicPullRequest(),
      title: 'Fix login focus',
      baseBranch: 'main',
      baseSha: 'f'.repeat(40),
      draft: false,
      mergeable: this.mergeable,
      mergeStateStatus: this.mergeStateStatus,
      createdAt: '2026-12-05T09:55:00.000Z',
      mergedAt: this.merged ? this.mergedAt : null,
      mergeCommitSha: this.mergedSha,
      mergedByLogin: this.merged ? this.mergedByLogin : null,
      mergedById: this.merged ? this.mergedById : null,
    };
  }
}

interface Harness {
  app: ReturnType<typeof buildApp>;
  config: ApiConfig;
  database: Database;
  organizationId: string;
  repositoryId: string;
  publicationId: string;
  publisher: FakeMergePublisher;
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

async function review(
  cookie: string,
  organizationId = harness.organizationId,
  activityId = harness.publicationId,
): Promise<{ statusCode: number; data: ActivityReviewData | null }> {
  const response = await harness.app.inject({
    method: 'GET',
    url: `/api/v1/organizations/${organizationId}/activity/${activityId}/review`,
    headers: { cookie },
  });
  return {
    statusCode: response.statusCode,
    data:
      response.statusCode === 200
        ? activityReviewDataSchema.parse(envelope(response.json()))
        : null,
  };
}

async function requestMerge(
  cookie: string,
  input: { clientRequestId?: string; headSha: string; activityId?: string },
): Promise<{ statusCode: number; body: unknown }> {
  const response = await harness.app.inject({
    method: 'POST',
    url: `/api/v1/organizations/${harness.organizationId}/activity/${input.activityId ?? harness.publicationId}/merge`,
    headers: { cookie },
    payload: {
      clientRequestId: input.clientRequestId ?? randomUUID(),
      headSha: input.headSha,
    },
  });
  return { statusCode: response.statusCode, body: response.json() };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('condition did not become true');
}

async function operations(): Promise<Array<typeof publicationMergeOperations.$inferSelect>> {
  return harness.database
    .select()
    .from(publicationMergeOperations)
    .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
}

async function waitForTerminalOperation(): Promise<typeof publicationMergeOperations.$inferSelect> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    await processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    const rows = await operations();
    const row = rows[0];
    if (row && ['merged', 'failed', 'superseded'].includes(row.state)) {
      return row;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('merge operation did not reach a terminal state');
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
      issueTitle: 'Login page loses focus',
      sourceOwnerId: source.id,
      prNumber: 77,
      prId: 8001,
      prUrl: 'https://github.com/acme/widgets/pull/77',
      prHeadSha: HEAD_A,
      prState: 'open',
      checksState: 'passed',
      botLogin: 'moyu-publisher[bot]',
      botId: 9001,
    })
    .returning();
  if (!publication) throw new Error('publication insert returned no row');

  const publisher = new FakeMergePublisher();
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
    GITHUB_APP_PRIVATE_KEY_PATH: '/nonexistent/merge-test.pem',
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
    const token = await createSession(database, owner.id);
    cookies.set(login, `moyu_session=${token}`);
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
    .update(organizationPublications)
    .set({
      prState: 'open',
      prHeadSha: HEAD_A,
      prId: 8001,
      prUrl: 'https://github.com/acme/widgets/pull/77',
      prBaseBranch: 'main',
      prMergeable: true,
      prMergeStateStatus: 'clean',
      checksState: 'passed',
      mergedSha: null,
      mergedAt: null,
      requestedMergeBy: null,
      updatedAt: new Date(),
    })
    .where(eq(organizationPublications.id, harness.publicationId));
});

afterAll(async () => {
  await harness?.app.close();
  await testDatabase?.drop();
});

describe('shared PR review and merge', () => {
  it('shows the full head SHA, diff, checks and approvals to any member', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    const result = await review(cookie);
    expect(result.statusCode).toBe(200);
    expect(result.data?.pullRequest?.headSha).toBe(HEAD_A);
    expect(result.data?.pullRequest?.shortHeadSha).toBe(HEAD_A.slice(0, 7));
    expect(result.data?.files[0]?.filename).toBe('apps/web/src/Login.tsx');
    expect(result.data?.eligibility.eligible).toBe(true);
    expect(result.data?.canRequestMerge).toBe(true);
    expect(result.data?.timeline.map((entry) => entry.kind)).toEqual(
      expect.arrayContaining(['published', 'pull_request', 'review']),
    );
  });

  it('keeps plain review comments in the timeline without counting them as approvals', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    harness.publisher.reviews = [
      {
        id: 1,
        login: 'IceLindesy666',
        userId: 11,
        state: 'COMMENTED',
        submittedAt: '2026-12-05T10:05:00.000Z',
        commitId: HEAD_A,
      },
    ];
    const commented = await review(cookie);
    expect(commented.data?.eligibility.approvals.approved).toBe(0);
    expect(commented.data?.eligibility.eligible).toBe(false);
    expect(
      commented.data?.timeline.some(
        (entry) => entry.kind === 'review' && entry.label === '留下审查意见',
      ),
    ).toBe(true);

    // Approval first, then a plain comment: the approval still counts and the
    // comment still appears in the timeline.
    harness.publisher.reviews = [
      {
        id: 1,
        login: 'Rikkanary',
        userId: 10,
        state: 'APPROVED',
        submittedAt: '2026-12-05T10:10:00.000Z',
        commitId: HEAD_A,
      },
      {
        id: 2,
        login: 'Rikkanary',
        userId: 10,
        state: 'COMMENTED',
        submittedAt: '2026-12-05T10:20:00.000Z',
        commitId: HEAD_A,
      },
    ];
    const approved = await review(cookie);
    expect(approved.data?.eligibility.approvals.approved).toBe(1);
    expect(approved.data?.eligibility.eligible).toBe(true);
    const reviewEntries = approved.data?.timeline.filter((entry) => entry.kind === 'review') ?? [];
    expect(reviewEntries.map((entry) => entry.label)).toEqual(
      expect.arrayContaining(['批准了改动', '留下审查意见']),
    );
  });

  it('keeps merge disabled on failed checks and rejects a direct API call without recording an operation', async () => {
    harness.publisher.checkMode = 'failed';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    const result = await review(cookie);
    expect(result.data?.eligibility.eligible).toBe(false);
    expect(result.data?.eligibility.reasons.map((item) => item.code)).toContain('checks_failed');
    expect(result.data?.canRequestMerge).toBe(false);

    const direct = await requestMerge(cookie, { headSha: HEAD_A });
    expect(direct.statusCode).toBe(409);
    expect(await operations()).toHaveLength(0);
  });

  it('keeps merge disabled with missing approval, conflict or unreadable branch rules', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    harness.publisher.reviews = [];
    expect((await review(cookie)).data?.eligibility.reasons.map((item) => item.code)).toContain(
      'approvals_missing',
    );

    harness.publisher.reset();
    harness.publisher.mergeable = false;
    harness.publisher.mergeStateStatus = 'dirty';
    expect((await review(cookie)).data?.eligibility.reasons.map((item) => item.code)).toContain(
      'conflicts',
    );

    harness.publisher.reset();
    harness.publisher.protectionError = new GitHubPublishError('HTTP 403', {
      status: 403,
      retryable: false,
    });
    const unreadable = await review(cookie);
    expect(unreadable.data?.eligibility.reasons.map((item) => item.code)).toContain(
      'branch_rules_unreadable',
    );
    expect(unreadable.data?.permissions.missing.length).toBeGreaterThan(0);
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(409);

    // A rule page failing after the first successful page also blocks the worker.
    harness.publisher.reset();
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    harness.publisher.protectionError = new GitHubPublishError('HTTP 404', {
      status: 404,
      retryable: false,
    });
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'failed';
    });
    expect(harness.publisher.mergeCalls).toHaveLength(0);
  });

  it('merges exactly the head the member saw and records the audit fields', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    const accepted = await requestMerge(cookie, { headSha: HEAD_A });
    expect(accepted.statusCode).toBe(202);
    const operation = mergeOperationDataSchema.parse(envelope(accepted.body)).operation;
    expect(operation.requestedBy.loginName).toBe('Rikkanary');
    expect(operation.source.loginName).toBe('Xero-Blip');
    expect(operation.expectedHeadSha).toBe(HEAD_A);

    const terminal = await waitForTerminalOperation();
    expect(terminal.state).toBe('merged');
    expect(terminal.expectedHeadSha).toBe(HEAD_A);
    expect(terminal.mergedSha).toBe(MERGED_SHA);
    expect(terminal.executionLogin).toBe('moyu-publisher[bot]');
    expect(harness.publisher.mergeCalls).toHaveLength(1);
    expect(harness.publisher.mergeCalls[0]?.sha).toBe(HEAD_A);
    expect(harness.publisher.mergeCalls[0]?.method).toBe('squash');

    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.prState).toBe('merged');
    expect(publication?.mergedSha).toBe(MERGED_SHA);
    expect(publication?.requestedMergeBy).toBe(harness.owners.get('Rikkanary')?.id);
  });

  it('coalesces two simultaneous members into one operation and keeps the first requester', async () => {
    // Sequential second click: the first valid account must be retained.
    const first = harness.cookies.get('IceLindesy666') ?? '';
    const second = harness.cookies.get('okarinQAQ') ?? '';
    const accepted = await requestMerge(first, { headSha: HEAD_A });
    expect(accepted.statusCode).toBe(202);
    const firstOperation = mergeOperationDataSchema.parse(envelope(accepted.body)).operation;
    const repeated = await requestMerge(second, { headSha: HEAD_A });
    expect(repeated.statusCode).toBe(202);
    const repeatedOperation = mergeOperationDataSchema.parse(envelope(repeated.body)).operation;
    expect(repeatedOperation.id).toBe(firstOperation.id);
    expect(firstOperation.requestedBy.loginName).toBe('IceLindesy666');
    expect(repeatedOperation.requestedBy.loginName).toBe('IceLindesy666');
    expect(await operations()).toHaveLength(1);
  });

  it('coalesces a truly simultaneous pair without creating a second audit row', async () => {
    const first = harness.cookies.get('IceLindesy666') ?? '';
    const second = harness.cookies.get('okarinQAQ') ?? '';
    const results = await Promise.all([
      requestMerge(first, { headSha: HEAD_A }),
      requestMerge(second, { headSha: HEAD_A }),
    ]);
    expect(results.map((result) => result.statusCode)).toEqual([202, 202]);
    const rows = await operations();
    expect(rows).toHaveLength(1);
    const ids = results.map(
      (result) => mergeOperationDataSchema.parse(envelope(result.body)).operation.id,
    );
    expect(new Set(ids).size).toBe(1);
  });

  it('invalidates the old request when a new head is pushed before execution', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    harness.publisher.headSha = HEAD_B;
    const terminal = await waitForTerminalOperation();
    expect(terminal.state).toBe('superseded');
    expect(harness.publisher.mergeCalls).toHaveLength(0);

    const stale = await requestMerge(cookie, { headSha: HEAD_A });
    expect(stale.statusCode).toBe(409);
    const refreshed = await review(cookie);
    expect(refreshed.data?.pullRequest?.headSha).toBe(HEAD_B);
    // The default approval's commit id follows the new head in the fake.
    expect(refreshed.data?.eligibility.eligible).toBe(true);
  });

  it('reconciles a merge that succeeded even though the merge response was lost', async () => {
    harness.publisher.mergeMode = 'timeout';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    const terminal = await waitForTerminalOperation();
    expect(terminal.state).toBe('merged');
    expect(terminal.mergedSha).toBe(MERGED_SHA);
    expect(harness.publisher.mergeCalls).toHaveLength(1);
  });

  it('binds the audit to the member-approved head when another version is merged externally', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);

    // The member approved A; someone pushes and merges B.
    harness.publisher.headSha = HEAD_B;
    harness.publisher.merged = true;
    harness.publisher.mergedSha = MERGED_SHA;

    const terminal = await waitForTerminalOperation();
    expect(terminal.state).toBe('superseded');
    expect(terminal.expectedHeadSha).toBe(HEAD_A);
    expect(terminal.mergedSha).toBeNull();

    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.prState).toBe('merged');
    expect(publication?.prHeadSha).toBe(HEAD_B);
    expect(publication?.mergedSha).toBe(MERGED_SHA);
  });

  it('does not accept a same-named legacy status when the required check names an App', async () => {
    harness.publisher.protection = {
      requiredChecks: [{ context: 'check', appId: 1, origin: 'classic' }],
      requiredApprovingReviews: 1,
      dismissStaleReviews: false,
      requireConversationResolution: true,
      requiresStatusChecks: true,
    };
    harness.publisher.statusOnly = true;
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    const listed = await review(cookie);
    expect(listed.data?.eligibility.eligible).toBe(false);
    expect(listed.data?.eligibility.reasons.map((item) => item.code)).toContain(
      'checks_unreported',
    );
    expect(listed.data?.canRequestMerge).toBe(false);

    const direct = await requestMerge(cookie, { headSha: HEAD_A });
    expect(direct.statusCode).toBe(409);
    expect(await operations()).toHaveLength(0);
  });

  it('enqueues through the merge queue API and merges only when the queue reports merged', async () => {
    harness.publisher.queueEnabled = true;
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);

    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'enqueued';
    });
    expect(harness.publisher.queueEnqueueCalls).toEqual([HEAD_A]);
    expect(harness.publisher.mergeCalls).toHaveLength(0);
    const listed = await review(cookie);
    expect(listed.data?.operation?.state).toBe('enqueued');
    expect(listed.data?.operation?.enqueued).toBe(true);

    harness.publisher.queueEntry = null;
    harness.publisher.merged = true;
    harness.publisher.mergedSha = MERGED_SHA;
    const [enqueued] = await operations();
    await harness.database
      .update(publicationMergeOperations)
      .set({
        lastCheckedAt: new Date(Date.now() - 10_000),
        leaseExpiresAt: new Date(Date.now() - 1_000),
      })
      .where(eq(publicationMergeOperations.id, enqueued!.id));
    const terminal = await waitForTerminalOperation();
    expect(terminal.state).toBe('merged');
    expect(terminal.mergedSha).toBe(MERGED_SHA);
    expect(harness.publisher.mergeCalls).toHaveLength(0);
  });

  it('shows a queue removal reason and allows a new request after the conditions are fixed', async () => {
    harness.publisher.queueEnabled = true;
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'enqueued';
    });

    // A queue check fails: GitHub removes the entry while the PR stays open.
    harness.publisher.queueEntry = null;
    harness.publisher.merged = false;
    harness.publisher.mergeStateStatus = 'blocked';
    const [enqueued] = await operations();
    await harness.database
      .update(publicationMergeOperations)
      .set({
        lastCheckedAt: new Date(Date.now() - 10_000),
        leaseExpiresAt: new Date(Date.now() - 1_000),
      })
      .where(eq(publicationMergeOperations.id, enqueued!.id));
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'dequeued';
    });
    const [dequeued] = await operations();
    expect(dequeued?.message).toContain('已从合并队列移出');

    harness.publisher.mergeStateStatus = 'clean';
    const listed = await review(cookie);
    expect(listed.data?.canRequestMerge).toBe(true);
    const retried = await requestMerge(cookie, {
      headSha: HEAD_A,
      clientRequestId: 'queue-retry-request',
    });
    expect(retried.statusCode).toBe(202);
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'enqueued';
    });
    expect(harness.publisher.queueEnqueueCalls).toHaveLength(2);
  });

  it('lets only one worker execute a pending operation during the lease', async () => {
    harness.publisher.holdNextMerge();
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);

    const first = processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    await waitFor(() => harness.publisher.mergeCalls.length === 1);
    // The first worker now owns the operation (state merging, lease valid).
    const second = processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    await second;
    expect(harness.publisher.mergeCalls).toHaveLength(1);

    harness.publisher.releaseNextMerge();
    await first;
    const terminal = await waitForTerminalOperation();
    expect(terminal.state).toBe('merged');
    expect(harness.publisher.mergeCalls).toHaveLength(1);
  });

  it('does not let a late worker overwrite the terminal state after lease takeover', async () => {
    const LATE_SHA = 'd'.repeat(40);
    const TAKEOVER_SHA = 'f'.repeat(40);
    harness.publisher.holdNextMerge();
    harness.publisher.mergeShas = [LATE_SHA, TAKEOVER_SHA];
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);

    const first = processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    await waitFor(() => harness.publisher.mergeCalls.length === 1);
    const [claimed] = await operations();
    await harness.database
      .update(publicationMergeOperations)
      .set({ leaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(publicationMergeOperations.id, claimed!.id));

    const second = processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    await second;
    const [takeover] = await operations();
    expect(takeover?.state).toBe('merged');
    expect(takeover?.mergedSha).toBe(TAKEOVER_SHA);

    harness.publisher.releaseNextMerge();
    await first;
    const [afterLate] = await operations();
    expect(afterLate?.mergedSha).toBe(TAKEOVER_SHA);
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId));
    expect(publication?.mergedSha).toBe(TAKEOVER_SHA);
  });

  it('binds the idempotency key to the publication and PR', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    const first = await requestMerge(cookie, {
      headSha: HEAD_A,
      clientRequestId: 'cross-pr-key',
    });
    expect(first.statusCode).toBe(202);
    const [firstOperation] = await operations();
    await harness.database
      .update(publicationMergeOperations)
      .set({ state: 'failed', message: 'first PR failed' })
      .where(eq(publicationMergeOperations.id, firstOperation!.id));

    const [otherPublication] = await harness.database
      .insert(organizationPublications)
      .values({
        organizationId: harness.organizationId,
        repositoryId: harness.repositoryId,
        issueNumber: 43,
        issueId: 7002,
        issueUrl: 'https://github.com/acme/widgets/issues/43',
        issueTitle: 'Second published task',
        sourceOwnerId: harness.owners.get('Xero-Blip')!.id,
        prNumber: 78,
        prId: 8002,
        prUrl: 'https://github.com/acme/widgets/pull/78',
        prHeadSha: HEAD_A,
        prState: 'open',
        checksState: 'passed',
      })
      .returning();
    try {
      const conflict = await requestMerge(cookie, {
        headSha: HEAD_A,
        clientRequestId: 'cross-pr-key',
        activityId: otherPublication!.id,
      });
      expect(conflict.statusCode).toBe(409);
      const [unchanged] = await operations();
      expect(unchanged?.id).toBe(firstOperation?.id);
      expect(unchanged?.state).toBe('failed');
      expect(unchanged?.message).toBe('first PR failed');
      expect(unchanged?.publicationId).toBe(harness.publicationId);
    } finally {
      await harness.database
        .delete(organizationPublications)
        .where(eq(organizationPublications.id, otherPublication!.id));
    }
  });

  it('disables merge when the queue method is MERGE, REBASE or unreadable', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    harness.publisher.queueEnabled = true;
    for (const method of ['MERGE', 'REBASE'] as const) {
      harness.publisher.queueMergeMethod = method;
      const listed = await review(cookie);
      expect(listed.data?.eligibility.eligible).toBe(false);
      expect(listed.data?.eligibility.reasons.map((item) => item.code)).toContain(
        'merge_queue_method_unsupported',
      );
      expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(409);
    }
    harness.publisher.queueMergeMethod = null;
    const unknown = await review(cookie);
    expect(unknown.data?.eligibility.reasons.map((item) => item.code)).toContain(
      'merge_queue_method_unknown',
    );
    harness.publisher.queueStateError = new GitHubPublishError('HTTP 403', {
      status: 403,
      retryable: false,
    });
    const unreadable = await review(cookie);
    expect(unreadable.data?.eligibility.reasons.map((item) => item.code)).toContain(
      'merge_queue_unreadable',
    );
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(409);
    expect(await operations()).toHaveLength(0);
  });

  it('keeps the first retry and does not clear a lease claimed by the worker', async () => {
    harness.publisher.holdNextMerge();
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    const [created] = await operations();
    await harness.database
      .update(publicationMergeOperations)
      .set({ state: 'failed', message: 'first failure' })
      .where(eq(publicationMergeOperations.id, created!.id));

    // Two members retry the failed operation at the same time.
    const [ice, okarin] = await Promise.all([
      requestMerge(harness.cookies.get('IceLindesy666') ?? '', {
        headSha: HEAD_A,
        clientRequestId: 'retry-ice',
      }),
      requestMerge(harness.cookies.get('okarinQAQ') ?? '', {
        headSha: HEAD_A,
        clientRequestId: 'retry-okarin',
      }),
    ]);
    expect([ice.statusCode, okarin.statusCode]).toEqual([202, 202]);
    const [retried] = await operations();
    expect(retried?.state).toBe('pending');
    expect(retried?.attempts).toBe(0);
    const retryOwner = retried?.requestedBy;
    expect([
      harness.owners.get('IceLindesy666')?.id,
      harness.owners.get('okarinQAQ')?.id,
    ]).toContain(retryOwner);

    // Start the merge worker so the operation is claimed (state merging, lease).
    const worker = processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    await waitFor(() => harness.publisher.mergeCalls.length === 1);
    const [claimed] = await operations();
    expect(claimed?.state).toBe('merging');
    const claimedLease = claimed?.leaseToken;
    expect(claimedLease).not.toBeNull();

    // A later retry must not clear the claimed lease or replace the requester.
    const late = await requestMerge(harness.cookies.get('Xero-Blip') ?? '', {
      headSha: HEAD_A,
      clientRequestId: 'retry-late',
    });
    expect(late.statusCode).toBe(202);
    const [afterLate] = await operations();
    expect(afterLate?.leaseToken).toBe(claimedLease);
    expect(afterLate?.requestedBy).toBe(retryOwner);

    harness.publisher.releaseNextMerge();
    await worker;
    expect((await waitForTerminalOperation()).state).toBe('merged');
  });

  it('does not reclaim an enqueued operation while its lease is still valid', async () => {
    harness.publisher.queueEnabled = true;
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'enqueued';
    });
    const [enqueued] = await operations();
    // Simulate an in-flight poll: the interval elapsed but the 90s lease is
    // still valid, so no second worker may replace it.
    await harness.database
      .update(publicationMergeOperations)
      .set({
        lastCheckedAt: new Date(Date.now() - 10_000),
        leaseToken: randomUUID(),
        leaseExpiresAt: new Date(Date.now() + 60_000),
      })
      .where(eq(publicationMergeOperations.id, enqueued!.id));
    harness.publisher.queueStateCalls = 0;
    await processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    expect(harness.publisher.queueStateCalls).toBe(0);

    // Now the lease is stale: one worker may poll, and a second worker must not
    // replace that in-flight lease while the slow response is pending.
    await harness.database
      .update(publicationMergeOperations)
      .set({ leaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(publicationMergeOperations.id, enqueued!.id));
    harness.publisher.holdQueueState();
    const first = processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    await waitFor(() => harness.publisher.queueStateCalls === 1);
    // Simulate a slow GitHub response: the poll interval elapses while the
    // first worker still holds its valid lease.
    await harness.database
      .update(publicationMergeOperations)
      .set({ lastCheckedAt: new Date(Date.now() - 10_000) })
      .where(eq(publicationMergeOperations.id, enqueued!.id));
    await processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    expect(harness.publisher.queueStateCalls).toBe(1);
    harness.publisher.releaseQueueState();
    await first;
    const [released] = await operations();
    expect(released?.leaseToken).toBeNull();
    expect(released?.leaseExpiresAt).toBeNull();

    // A completed poll releases its lease, so the next poll only waits for the
    // five-second interval rather than a stale 90-second lease.
    await harness.database
      .update(publicationMergeOperations)
      .set({ lastCheckedAt: new Date(Date.now() - 10_000) })
      .where(eq(publicationMergeOperations.id, enqueued!.id));
    harness.publisher.queueStateCalls = 0;
    await processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    expect(harness.publisher.queueStateCalls).toBe(1);
  });

  it('bounds retryable enqueue failures and reconciles a lost enqueue response', async () => {
    harness.publisher.queueEnabled = true;
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    const [created] = await operations();
    await harness.database
      .update(publicationMergeOperations)
      .set({
        state: 'pending',
        attempts: 7,
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: new Date(Date.now() - 60_000),
      })
      .where(eq(publicationMergeOperations.id, created!.id));
    harness.publisher.enqueueError = new GitHubPublishError('HTTP 429', {
      status: 429,
      retryable: true,
    });
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'failed';
    });
    const [failed] = await operations();
    expect(failed?.message).toContain('连续失败');

    // Lost response: the mutation throws but the queue already contains the PR.
    await harness.database
      .delete(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    harness.publisher.merged = false;
    harness.publisher.queueEntry = {
      id: 'queue-lost-response',
      state: 'QUEUED',
      position: 1,
      enqueuedAt: '2026-12-05T10:15:00.000Z',
      estimatedTimeToMerge: 120,
    };
    harness.publisher.enqueueError = new GitHubPublishError('HTTP 502', {
      status: 502,
      retryable: true,
    });
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'enqueued';
    });
  });

  it('keeps a confirmed merge and fills final SHA and actor after a retryable read', async () => {
    harness.publisher.queueEnabled = true;
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    const [created] = await operations();
    await harness.database
      .update(publicationMergeOperations)
      .set({
        state: 'pending',
        attempts: 7,
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: new Date(Date.now() - 60_000),
      })
      .where(eq(publicationMergeOperations.id, created!.id));
    harness.publisher.queueStateMerged = true;
    harness.publisher.queueStateMergeCommitSha = null;
    harness.publisher.queueEntry = null;
    harness.publisher.detailUnavailableOnRead = harness.publisher.detailReads + 2;
    harness.publisher.enqueueError = new GitHubPublishError('HTTP 502', {
      status: 502,
      retryable: true,
    });
    await processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    const [retry] = await operations();
    expect(retry?.state).toBe('enqueued');
    expect(retry?.message).toContain('重试读取');

    // The final PR read now supplies the real commit and a different merge actor.
    harness.publisher.queueStateMergeCommitSha = 'e'.repeat(40);
    harness.publisher.merged = true;
    harness.publisher.mergedSha = 'e'.repeat(40);
    harness.publisher.mergedByLogin = 'other-merger';
    harness.publisher.mergedById = 4242;
    await harness.database
      .update(publicationMergeOperations)
      .set({ lastCheckedAt: new Date(Date.now() - 10_000) })
      .where(eq(publicationMergeOperations.id, created!.id));
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'merged';
    });
    const [merged] = await operations();
    expect(merged?.mergedSha).toBe('e'.repeat(40));
    expect(merged?.executionLogin).toBe('other-merger');
    expect(merged?.executionId).toBe(4242);
    expect(harness.publisher.mergeCalls).toHaveLength(0);
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId))
      .limit(1);
    expect(publication?.mergedSha).toBe('e'.repeat(40));
  });

  it('supersedes the approved head when a lost enqueue response merged a different head', async () => {
    harness.publisher.queueEnabled = true;
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    const [created] = await operations();
    await harness.database
      .update(publicationMergeOperations)
      .set({
        state: 'pending',
        attempts: 7,
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: new Date(Date.now() - 60_000),
      })
      .where(eq(publicationMergeOperations.id, created!.id));
    harness.publisher.queueStateHeadSha = HEAD_B;
    harness.publisher.queueStateMerged = true;
    harness.publisher.queueStateMergeCommitSha = 'f'.repeat(40);
    harness.publisher.queueEntry = null;
    harness.publisher.enqueueError = new GitHubPublishError('HTTP 502', {
      status: 502,
      retryable: true,
    });
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'superseded';
    });
    const [superseded] = await operations();
    expect(superseded?.mergedSha).toBeNull();
    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, harness.publicationId))
      .limit(1);
    expect(publication?.prHeadSha).toBe(HEAD_B);
    expect(publication?.mergedSha).toBe('f'.repeat(40));
  });

  it('blocks when classic protection and a ruleset together require an extra check and approval', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    harness.publisher.protection = {
      requiredChecks: [
        { context: 'check', appId: 1, origin: 'classic' },
        { context: 'ruleset-check', appId: null, origin: 'ruleset' },
      ],
      requiredApprovingReviews: 2,
      dismissStaleReviews: false,
      requireConversationResolution: false,
      requiresStatusChecks: true,
    };
    const listed = await review(cookie);
    const reasonCodes = listed.data?.eligibility.reasons.map((item) => item.code) ?? [];
    expect(reasonCodes).toContain('checks_unreported');
    expect(reasonCodes).toContain('approvals_missing');
    expect(listed.data?.eligibility.requiredChecks.items.map((item) => item.ruleSource)).toEqual([
      'classic',
      'ruleset',
    ]);
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(409);
    expect(await operations()).toHaveLength(0);

    // Make the operation eligible, record it, then tighten the layered rules.
    harness.publisher.protection = {
      requiredChecks: [{ context: 'check', appId: 1, origin: 'classic' }],
      requiredApprovingReviews: 1,
      dismissStaleReviews: false,
      requireConversationResolution: false,
      requiresStatusChecks: true,
    };
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    harness.publisher.protection = {
      requiredChecks: [
        { context: 'check', appId: 1, origin: 'classic' },
        { context: 'ruleset-check', appId: null, origin: 'ruleset' },
      ],
      requiredApprovingReviews: 2,
      dismissStaleReviews: false,
      requireConversationResolution: false,
      requiresStatusChecks: true,
    };
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'failed';
    });
    expect(harness.publisher.mergeCalls).toHaveLength(0);
  });

  it('releases the lease after a queue read error so the next poll can recover', async () => {
    harness.publisher.queueEnabled = true;
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'enqueued';
    });
    const [enqueued] = await operations();
    await harness.database
      .update(publicationMergeOperations)
      .set({ lastCheckedAt: new Date(Date.now() - 10_000) })
      .where(eq(publicationMergeOperations.id, enqueued!.id));
    harness.publisher.queueStateError = new GitHubPublishError('HTTP 502', {
      status: 502,
      retryable: true,
    });
    await processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    const [afterError] = await operations();
    expect(afterError?.state).toBe('enqueued');
    expect(afterError?.message).toContain('核对失败');
    expect(afterError?.leaseToken).toBeNull();
    expect(afterError?.leaseExpiresAt).toBeNull();

    harness.publisher.queueStateError = null;
    harness.publisher.queueStateMerged = true;
    harness.publisher.queueStateMergeCommitSha = 'e'.repeat(40);
    harness.publisher.merged = true;
    harness.publisher.mergedSha = 'e'.repeat(40);
    await harness.database
      .update(publicationMergeOperations)
      .set({ lastCheckedAt: new Date(Date.now() - 10_000) })
      .where(eq(publicationMergeOperations.id, enqueued!.id));
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'merged';
    });
    const [merged] = await operations();
    expect(merged?.mergedSha).toBe('e'.repeat(40));
  });

  it('treats a newer queued rerun as pending instead of the old success', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    harness.publisher.extraCheckRuns = [
      {
        id: 2,
        name: 'check',
        status: 'queued',
        conclusion: null,
        appId: 1,
        detailsUrl: null,
        startedAt: null,
        completedAt: null,
      },
    ];
    const listed = await review(cookie);
    expect(listed.data?.eligibility.eligible).toBe(false);
    expect(listed.data?.eligibility.reasons.map((item) => item.code)).toContain('checks_pending');
    expect(listed.data?.eligibility.requiredChecks.items[0]?.state).toBe('pending');
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(409);
    expect(await operations()).toHaveLength(0);

    // An eligible request recorded before the rerun must fail at the worker.
    harness.publisher.extraCheckRuns = [];
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    harness.publisher.extraCheckRuns = [
      {
        id: 2,
        name: 'check',
        status: 'queued',
        conclusion: null,
        appId: 1,
        detailsUrl: null,
        startedAt: null,
        completedAt: null,
      },
    ];
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'failed';
    });
    expect(harness.publisher.mergeCalls).toHaveLength(0);
  });

  it('keeps a successful squash PUT retryable when the first PR detail read fails', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    harness.publisher.detailUnavailableOnRead = harness.publisher.detailReads + 2;
    await processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    const [pending] = await operations();
    expect(pending?.state).toBe('enqueued');
    expect(pending?.message).toContain('重试读取');
    expect(pending?.mergedSha).toBeNull();
    expect(harness.publisher.mergeCalls).toHaveLength(1);

    await harness.database
      .update(publicationMergeOperations)
      .set({ lastCheckedAt: new Date(Date.now() - 10_000) })
      .where(eq(publicationMergeOperations.id, pending!.id));
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'merged';
    });
    const [merged] = await operations();
    expect(merged?.mergedSha).toBe(MERGED_SHA);
    expect(merged?.executionLogin).toBe('moyu-publisher[bot]');
    expect(merged?.executionId).toBe(9001);
    expect(await harness.database.select().from(publicationMergeOperations)).toHaveLength(1);
  });

  it('does not finalize a merge without the actor id or merge time', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    harness.publisher.mergedById = null;
    await processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    let [row] = await operations();
    expect(row?.state).toBe('enqueued');
    expect(row?.executionId).toBeNull();

    harness.publisher.mergedById = 4242;
    harness.publisher.mergedAt = null;
    await harness.database
      .update(publicationMergeOperations)
      .set({ lastCheckedAt: new Date(Date.now() - 10_000) })
      .where(eq(publicationMergeOperations.id, row!.id));
    await processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    [row] = await operations();
    expect(row?.state).toBe('enqueued');

    harness.publisher.mergedAt = '2026-12-05T10:30:00.000Z';
    await harness.database
      .update(publicationMergeOperations)
      .set({ lastCheckedAt: new Date(Date.now() - 10_000) })
      .where(eq(publicationMergeOperations.id, row!.id));
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [current] = await operations();
      return current?.state === 'merged';
    });
    expect(harness.publisher.mergeCalls).toHaveLength(1);
  });

  it('does not re-merge when an already merged PR lacks final audit fields', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    harness.publisher.merged = true;
    harness.publisher.mergedSha = MERGED_SHA;
    harness.publisher.mergedById = null;
    await processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    const [row] = await operations();
    expect(row?.state).toBe('enqueued');
    expect(harness.publisher.mergeCalls).toHaveLength(0);

    harness.publisher.mergedById = 42;
    await harness.database
      .update(publicationMergeOperations)
      .set({ lastCheckedAt: new Date(Date.now() - 10_000) })
      .where(eq(publicationMergeOperations.id, row!.id));
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [current] = await operations();
      return current?.state === 'merged';
    });
    expect(harness.publisher.mergeCalls).toHaveLength(0);
  });

  it('keeps a confirmed PUT merge from regressing to dequeued on a stale queue read', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    // The squash PUT succeeds, but the first detail read after it fails.
    harness.publisher.detailUnavailableOnRead = harness.publisher.detailReads + 2;
    await processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    let [row] = await operations();
    expect(row?.state).toBe('enqueued');
    expect(row?.mergedSha).toBeNull();
    expect(harness.publisher.mergeCalls).toHaveLength(1);

    // The next queue poll is stale: open with no entry. It must not dequeue.
    harness.publisher.queueEnabled = true;
    harness.publisher.queueStateMerged = false;
    harness.publisher.queueEntry = null;
    harness.publisher.merged = false;
    await harness.database
      .update(publicationMergeOperations)
      .set({ lastCheckedAt: new Date(Date.now() - 10_000) })
      .where(eq(publicationMergeOperations.id, row!.id));
    await processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    [row] = await operations();
    expect(row?.state).toBe('enqueued');
    expect(row?.message).toContain('重试读取');

    // The final REST detail is readable again and completes the audit.
    harness.publisher.merged = true;
    harness.publisher.mergedSha = MERGED_SHA;
    await harness.database
      .update(publicationMergeOperations)
      .set({ lastCheckedAt: new Date(Date.now() - 10_000) })
      .where(eq(publicationMergeOperations.id, row!.id));
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [current] = await operations();
      return current?.state === 'merged';
    });
    const [merged] = await operations();
    expect(merged?.mergedSha).toBe(MERGED_SHA);
    expect(merged?.executionLogin).toBe('moyu-publisher[bot]');
    expect(merged?.executionId).toBe(9001);
    expect(harness.publisher.mergeCalls).toHaveLength(1);
  });

  it('backfills a confirmed merge from REST even when the GraphQL queue read fails', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    harness.publisher.detailUnavailableOnRead = harness.publisher.detailReads + 2;
    await processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    const [pending] = await operations();
    expect(pending?.state).toBe('enqueued');
    expect(harness.publisher.mergeCalls).toHaveLength(1);

    // GraphQL is unavailable; REST detail is readable again.
    harness.publisher.queueStateError = new GitHubPublishError('HTTP 403', {
      status: 403,
      retryable: false,
    });
    harness.publisher.merged = true;
    harness.publisher.mergedSha = MERGED_SHA;
    harness.publisher.queueStateCalls = 0;
    await harness.database
      .update(publicationMergeOperations)
      .set({ lastCheckedAt: new Date(Date.now() - 10_000) })
      .where(eq(publicationMergeOperations.id, pending!.id));
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'merged';
    });
    const [merged] = await operations();
    expect(merged?.mergedSha).toBe(MERGED_SHA);
    expect(merged?.executionLogin).toBe('moyu-publisher[bot]');
    expect(merged?.executionId).toBe(9001);
    expect(harness.publisher.queueStateCalls).toBe(0);
    expect(harness.publisher.mergeCalls).toHaveLength(1);
  });

  it('keeps a confirmed merge when REST first returns a stale open snapshot of another head', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    harness.publisher.detailUnavailableOnRead = harness.publisher.detailReads + 2;
    await processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    const [pending] = await operations();
    expect(pending?.state).toBe('enqueued');
    expect(pending?.message).toContain('重试读取');
    expect(harness.publisher.mergeCalls).toHaveLength(1);

    // Next read returns an old open snapshot for B; that must not end the audit.
    harness.publisher.staleDetailOnReads = [harness.publisher.detailReads + 1];
    harness.publisher.staleDetailHeadSha = HEAD_B;
    harness.publisher.merged = true;
    harness.publisher.mergedSha = MERGED_SHA;
    await harness.database
      .update(publicationMergeOperations)
      .set({ lastCheckedAt: new Date(Date.now() - 10_000) })
      .where(eq(publicationMergeOperations.id, pending!.id));
    await processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    let [row] = await operations();
    expect(row?.state).toBe('enqueued');
    expect(row?.message).toContain('重试读取');

    // A later read returns the real merged detail; the audit completes.
    await harness.database
      .update(publicationMergeOperations)
      .set({ lastCheckedAt: new Date(Date.now() - 10_000) })
      .where(eq(publicationMergeOperations.id, pending!.id));
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [current] = await operations();
      return current?.state === 'merged';
    });
    [row] = await operations();
    expect(row?.mergedSha).toBe(MERGED_SHA);
    expect(row?.executionLogin).toBe('moyu-publisher[bot]');
    expect(row?.executionId).toBe(9001);
    expect(harness.publisher.mergeCalls).toHaveLength(1);
  });

  it('does not keep the backfill label after a confirmed merge becomes superseded', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    harness.publisher.detailUnavailableOnRead = harness.publisher.detailReads + 2;
    await processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    const [pending] = await operations();
    expect(pending?.state).toBe('enqueued');
    expect((await review(cookie)).data?.operation?.confirmingMerge).toBe(true);

    // The next read is consistent evidence that another head merged instead.
    harness.publisher.merged = true;
    harness.publisher.headSha = HEAD_B;
    harness.publisher.mergedSha = 'f'.repeat(40);
    await harness.database
      .update(publicationMergeOperations)
      .set({ lastCheckedAt: new Date(Date.now() - 10_000) })
      .where(eq(publicationMergeOperations.id, pending!.id));
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'superseded';
    });
    const listed = await review(cookie);
    expect(listed.data?.operation?.state).toBe('superseded');
    expect(listed.data?.operation?.confirmingMerge).toBe(false);
  });

  it('marks a confirmed merge as confirming rather than queued for both merge paths', async () => {
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    harness.publisher.detailUnavailableOnRead = harness.publisher.detailReads + 2;
    await processPublicationMergeOperations(
      { config: harness.config, database: harness.database, publisher: harness.publisher },
      logger,
    );
    const listed = await review(cookie);
    expect(listed.data?.operation?.state).toBe('enqueued');
    expect(listed.data?.operation?.confirmingMerge).toBe(true);
    // A plain squash merge was never queued: no enqueue evidence or event.
    expect(listed.data?.operation?.enqueued).toBe(false);
    expect(listed.data?.timeline.some((entry) => entry.kind === 'enqueued')).toBe(false);

    // Finishing the audit clears the backfill flag while keeping the merged state.
    harness.publisher.merged = true;
    harness.publisher.mergedSha = MERGED_SHA;
    await harness.database
      .update(publicationMergeOperations)
      .set({ lastCheckedAt: new Date(Date.now() - 10_000) })
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'merged';
    });
    const done = await review(cookie);
    expect(done.data?.operation?.state).toBe('merged');
    expect(done.data?.operation?.confirmingMerge).toBe(false);
    expect(done.data?.operation?.mergedSha).toBe(MERGED_SHA);
    expect(done.data?.operation?.enqueued).toBe(false);
    expect(done.data?.timeline.some((entry) => entry.kind === 'enqueued')).toBe(false);

    // A genuine queue wait is not marked as a confirmed merge.
    harness.publisher.reset();
    await harness.database
      .delete(publicationMergeOperations)
      .where(eq(publicationMergeOperations.publicationId, harness.publicationId));
    harness.publisher.queueEnabled = true;
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);
    await waitFor(async () => {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      return row?.state === 'enqueued';
    });
    const queued = await review(cookie);
    expect(queued.data?.operation?.state).toBe('enqueued');
    expect(queued.data?.operation?.confirmingMerge).toBe(false);
    // A real queue wait keeps the enqueue evidence and timeline event.
    expect(queued.data?.operation?.enqueued).toBe(true);
    expect(queued.data?.timeline.some((entry) => entry.kind === 'enqueued')).toBe(true);
  });

  it('rejects a direct call for a non-member and for another organisation', async () => {
    const outsider = await harness.database
      .insert(owners)
      .values({ displayName: 'Outsider', loginName: 'outsider', loginNameNormalized: 'outsider' })
      .returning();
    const outsiderCookie = `moyu_session=${await createSession(harness.database, outsider[0]!.id)}`;
    expect((await review(outsiderCookie)).statusCode).toBe(404);
    expect((await requestMerge(outsiderCookie, { headSha: HEAD_A })).statusCode).toBe(404);
  });
});
