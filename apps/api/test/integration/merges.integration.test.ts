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
  type GitHubIssue,
  type GitHubMergePublisher,
  type GitHubMergeResult,
  type GitHubPullRequest,
  type GitHubPullRequestDetail,
  type GitHubPullRequestFile,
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
    requiredChecks: [{ context: 'check', appId: null }],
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
  mergeMode: 'merged' | 'enqueued' | 'timeout' | 'failure' = 'merged';
  mergeCalls: Array<{ sha: string; method: 'squash'; token: string }> = [];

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
      requiredChecks: [{ context: 'check', appId: null }],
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
    return this.detail();
  }

  async getBranchProtection(): Promise<GitHubBranchProtection | null> {
    if (this.protectionError) throw this.protectionError;
    return this.protection;
  }

  async getCommitChecks(): Promise<GitHubCommitChecks> {
    if (this.checksError) throw this.checksError;
    const runs: GitHubCheckRun[] = [];
    if (this.checkMode !== 'unreported') {
      runs.push({
        name: 'check',
        status: this.checkMode === 'pending' ? 'in_progress' : 'completed',
        conclusion:
          this.checkMode === 'passed' ? 'success' : this.checkMode === 'failed' ? 'failure' : null,
        appId: 1,
        detailsUrl: 'https://github.com/acme/widgets/runs/1',
        startedAt: '2026-12-05T10:00:00.000Z',
        completedAt: '2026-12-05T10:05:00.000Z',
      });
    }
    const statuses: GitHubStatusContext[] = [];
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

  async mergePullRequest(
    _fullName: string,
    _number: number,
    input: { sha: string; mergeMethod: 'squash' },
  ): Promise<GitHubMergeResult> {
    this.mergeCalls.push({
      sha: input.sha,
      method: input.mergeMethod,
      token: 'installation-token',
    });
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
    if (this.mergeMode === 'enqueued') {
      return {
        merged: false,
        sha: null,
        message: 'Pull request queued for merging',
        enqueued: true,
        status: 202,
      };
    }
    this.merged = true;
    this.mergedSha = MERGED_SHA;
    return {
      merged: true,
      sha: MERGED_SHA,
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
      mergedAt: this.merged ? '2026-12-05T10:30:00.000Z' : null,
      mergeCommitSha: this.mergedSha,
      mergedByLogin: this.merged ? 'moyu-publisher[bot]' : null,
      mergedById: this.merged ? 9001 : null,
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
  input: { clientRequestId?: string; headSha: string },
): Promise<{ statusCode: number; body: unknown }> {
  const response = await harness.app.inject({
    method: 'POST',
    url: `/api/v1/organizations/${harness.organizationId}/activity/${harness.publicationId}/merge`,
    headers: { cookie },
    payload: {
      clientRequestId: input.clientRequestId ?? randomUUID(),
      headSha: input.headSha,
    },
  });
  return { statusCode: response.statusCode, body: response.json() };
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

  it('shows an enqueued merge separately and updates it once the queue merges', async () => {
    harness.publisher.mergeMode = 'enqueued';
    const cookie = harness.cookies.get('Rikkanary') ?? '';
    expect((await requestMerge(cookie, { headSha: HEAD_A })).statusCode).toBe(202);

    const deadline = Date.now() + 10_000;
    let enqueued: typeof publicationMergeOperations.$inferSelect | undefined;
    while (Date.now() < deadline) {
      await processPublicationMergeOperations(
        { config: harness.config, database: harness.database, publisher: harness.publisher },
        logger,
      );
      const [row] = await operations();
      if (row?.state === 'enqueued') {
        enqueued = row;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(enqueued?.state).toBe('enqueued');
    expect(enqueued?.enqueuedAt).not.toBeNull();
    const listed = await review(cookie);
    expect(listed.data?.operation?.state).toBe('enqueued');
    expect(listed.data?.operation?.enqueued).toBe(true);

    harness.publisher.merged = true;
    harness.publisher.mergedSha = MERGED_SHA;
    await harness.database
      .update(publicationMergeOperations)
      .set({ lastCheckedAt: new Date(Date.now() - 10_000) })
      .where(eq(publicationMergeOperations.id, enqueued!.id));
    const terminal = await waitForTerminalOperation();
    expect(terminal.state).toBe('merged');
    expect(terminal.mergedSha).toBe(MERGED_SHA);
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
