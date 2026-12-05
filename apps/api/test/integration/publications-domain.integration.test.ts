import { and, eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  conversations,
  deliveries,
  ensureDefaultOrganization,
  messages,
  migrateAccounts,
  organizationPublications,
  owners,
  publicationOperations,
  publishedTaskLinks,
  repositories,
  taskLinks,
  type Database,
} from '@moyu/db';

import { loadConfig } from '../../src/config';
import {
  processPublishingOperations,
  reconcilePublishedPullRequests,
  retryPublication,
} from '../../src/domain/publications';
import {
  GitHubPublishError,
  type GitHubIssue,
  type GitHubPublisher,
  type GitHubPullRequest,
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

const issue: GitHubIssue = {
  id: 7001,
  number: 42,
  url: 'https://github.com/acme/widgets/issues/42',
  authorLogin: 'moyu-publisher[bot]',
  authorId: 9001,
};

const pull: GitHubPullRequest = {
  id: 8001,
  number: 77,
  url: 'https://github.com/acme/widgets/pull/77',
  state: 'open',
  headSha: 'a'.repeat(40),
  authorLogin: 'moyu-runner',
  authorId: 9002,
};

let testDatabase: TestDatabase;
let database: Database;
let ownerId: string;
let repositoryId: string;
let organizationId: string;

let issueSequence = 0;

function nextIssue(): GitHubIssue {
  issueSequence += 1;
  return {
    ...issue,
    id: 7000 + issueSequence,
    number: 41 + issueSequence,
    url: `https://github.com/acme/widgets/issues/${41 + issueSequence}`,
  };
}

function makePublisher(overrides: Partial<GitHubPublisher> = {}): GitHubPublisher & {
  creates: number;
  finds: number;
} {
  const localIssue = nextIssue();
  const state = { creates: 0, finds: 0 };
  const publisher: GitHubPublisher & { creates: number; finds: number } = {
    kind: 'app',
    label: 'moyu-publisher[bot]',
    creates: 0,
    finds: 0,
    async createIssue() {
      state.creates += 1;
      publisher.creates = state.creates;
      return localIssue;
    },
    async findIssueByMarker(
      _fullName: string,
      _operationId: string,
      _options: { notBefore: string },
    ) {
      state.finds += 1;
      publisher.finds = state.finds;
      return null;
    },
    async getPullRequest() {
      return pull;
    },
    ...overrides,
  };
  return publisher;
}

async function seedOperation(input: { attempts?: number; title?: string }): Promise<string> {
  const [row] = await database
    .insert(publicationOperations)
    .values({
      organizationId,
      repositoryId,
      sourceOwnerId: ownerId,
      clientRequestId: `req-${crypto.randomUUID()}`,
      requestFingerprint: 'f'.repeat(64),
      title: input.title ?? 'Add a settings link',
      body: 'Please add a settings link to the footer.',
      baseBranch: 'main',
      attempts: input.attempts ?? 0,
      ...(input.attempts
        ? { createdAt: new Date(Date.now() - 60_000), updatedAt: new Date(Date.now() - 60_000) }
        : {}),
    })
    .returning();
  if (!row) throw new Error('operation insert returned no row');
  return row.id;
}

function dependencies(publisher: GitHubPublisher) {
  return {
    config: loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: testDatabase.url,
      GITHUB_CLI: '/bin/false',
      WEBAUTHN_ORIGIN: 'http://localhost:3100',
      WEBAUTHN_RP_ID: 'localhost',
    }),
    database,
    publisher,
  };
}

beforeAll(async () => {
  testDatabase = await createTestDatabase();
  database = testDatabase.db;
  await migrateAccounts(database);
  const seeded = await ensureDefaultOrganization(database);
  organizationId = seeded.organization.id;
  const [owner] = await database.select().from(owners).limit(1);
  if (!owner) throw new Error('no owner seeded');
  ownerId = owner.id;
  const [repository] = await database
    .insert(repositories)
    .values({
      ownerId,
      organizationId,
      fullName: 'acme/widgets',
      githubRepositoryId: 900,
      defaultBranch: 'main',
      status: 'active',
    })
    .returning();
  if (!repository) throw new Error('repository insert returned no row');
  repositoryId = repository.id;
});

afterAll(async () => {
  await testDatabase.drop();
});

describe('publication recovery', () => {
  it('recovers a lost create answer by finding the Issue marker before creating again', async () => {
    const operationId = await seedOperation({ attempts: 1 });
    const recoveredIssue = nextIssue();
    const publisher = makePublisher({
      async findIssueByMarker() {
        publisher.finds += 1;
        return recoveredIssue;
      },
    });
    const processed = await processPublishingOperations(dependencies(publisher), logger);
    expect(processed).toBeGreaterThan(0);
    expect(publisher.creates).toBe(0);
    expect(publisher.finds).toBeGreaterThan(0);

    const [row] = await database
      .select()
      .from(publicationOperations)
      .where(eq(publicationOperations.id, operationId));
    expect(row?.state).toBe('published');
    expect(row?.issueNumber).toBe(42);
    expect(row?.issueUrl).toBe(issue.url);
    expect(row?.conversationId).not.toBeNull();
    expect(row?.taskId).not.toBeNull();

    const [conversation] = await database
      .select()
      .from(conversations)
      .where(eq(conversations.id, row?.conversationId ?? ''));
    expect(conversation?.source).toBe('github');
    expect(conversation?.externalKey).toBe('github:42');

    const [task] = await database
      .select()
      .from(taskLinks)
      .where(eq(taskLinks.id, row?.taskId ?? ''));
    expect(task?.state).toBe('pending_admission');

    const links = await database
      .select()
      .from(publishedTaskLinks)
      .where(eq(publishedTaskLinks.taskId, row?.taskId ?? ''));
    expect(links.map((link) => link.kind)).toEqual(['issue']);
    expect(links[0]?.remoteNumber).toBe(42);

    const [message] = await database
      .select()
      .from(messages)
      .where(eq(messages.conversationId, row?.conversationId ?? ''));
    expect(message?.body).toContain('发起人：');
    expect(message?.body).toContain(issue.url);
    const [delivery] = await database
      .select()
      .from(deliveries)
      .where(eq(deliveries.messageId, message?.id ?? ''));
    expect(delivery?.state).toBe('pending');

    const [publication] = await database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.issueNumber, 42));
    expect(publication?.prState).toBe('published');
    expect(publication?.issueId).toBe(7001);
    expect(publication?.botLogin).toBe('moyu-publisher[bot]');

    // A second tick must not create or replay anything for the finished row.
    await processPublishingOperations(dependencies(publisher), logger);
    expect(publisher.creates).toBe(0);
  });

  it('keeps an uncertain remote outcome publishing instead of marking it failed', async () => {
    const operationId = await seedOperation({ title: 'Uncertain request' });
    const failing = makePublisher({
      async createIssue() {
        throw new GitHubPublishError('network timeout', { status: null, retryable: true });
      },
      async findIssueByMarker() {
        return null;
      },
    });
    await processPublishingOperations(dependencies(failing), logger);
    const [row] = await database
      .select()
      .from(publicationOperations)
      .where(eq(publicationOperations.id, operationId));
    expect(row?.state).toBe('publishing');
    expect(row?.error).toContain('network timeout');

    // Make the row claimable again and let the next attempt succeed.
    await database
      .update(publicationOperations)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(publicationOperations.id, operationId));
    const succeeding = makePublisher();
    await processPublishingOperations(dependencies(succeeding), logger);
    const [finished] = await database
      .select()
      .from(publicationOperations)
      .where(eq(publicationOperations.id, operationId));
    expect(finished?.state).toBe('published');
    expect(succeeding.finds).toBeGreaterThan(0);
  });

  it('keeps a retry uncertain when the marker lookup fails, then reuses the original Issue', async () => {
    const operationId = await seedOperation({ attempts: 1 });
    const retriedIssue = nextIssue();
    const denied = makePublisher({
      async createIssue() {
        denied.creates += 1;
        throw new Error('must not create before the marker check succeeds');
      },
      async findIssueByMarker() {
        denied.finds += 1;
        throw new GitHubPublishError('GitHub publish failed: forbidden (HTTP 403)', {
          status: 403,
          retryable: false,
        });
      },
    });
    await processPublishingOperations(dependencies(denied), logger);
    const [pending] = await database
      .select()
      .from(publicationOperations)
      .where(eq(publicationOperations.id, operationId));
    expect(pending?.state).toBe('publishing');
    expect(pending?.error).toContain('无法确认');
    expect(denied.creates).toBe(0);

    // Restore read permission and press retry after the normal retry interval.
    // The row keeps its attempt count, so the next attempt checks the marker
    // before it may create anything and cannot race an in-flight attempt.
    await database
      .update(publicationOperations)
      .set({ updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(publicationOperations.id, operationId));
    const retried = await retryPublication(database, ownerId, operationId);
    expect(retried.publication.state).toBe('publishing');
    const recovered = makePublisher({
      async findIssueByMarker() {
        recovered.finds += 1;
        return retriedIssue;
      },
    });
    await processPublishingOperations(dependencies(recovered), logger);
    const [published] = await database
      .select()
      .from(publicationOperations)
      .where(eq(publicationOperations.id, operationId));
    expect(published?.state).toBe('published');
    expect(published?.issueNumber).toBe(retriedIssue.number);
    expect(recovered.creates).toBe(0);
    expect(recovered.finds).toBeGreaterThan(0);
  });

  it('polls every open published PR, including the eleventh oldest row', async () => {
    const publications = await database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.issueNumber, 42));
    if (publications.length === 0) throw new Error('published row missing');
    for (let index = 0; index < 11; index += 1) {
      await database.insert(organizationPublications).values({
        organizationId,
        repositoryId,
        issueNumber: 200 + index,
        issueUrl: `https://github.com/acme/widgets/issues/${200 + index}`,
        issueTitle: `Poll row ${index + 1}`,
        sourceOwnerId: ownerId,
        prNumber: 300 + index,
        prUrl: `https://github.com/acme/widgets/pull/${300 + index}`,
        prState: 'open',
      });
    }
    const seen: number[] = [];
    const publisher = makePublisher({
      async getPullRequest(_fullName: string, number: number) {
        seen.push(number);
        return {
          ...pull,
          id: 9000 + number,
          number,
          url: `https://github.com/acme/widgets/pull/${number}`,
          headSha: `head-${number}`,
        };
      },
    });
    await reconcilePublishedPullRequests(dependencies(publisher), logger);
    await reconcilePublishedPullRequests(dependencies(publisher), logger);
    const rows = await database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.repositoryId, repositoryId));
    const polled = rows.filter((row) => row.prNumber !== null && row.prNumber >= 300);
    expect(polled).toHaveLength(11);
    expect(polled.every((row) => row.prHeadSha === `head-${row.prNumber}`)).toBe(true);
    expect(seen).toContain(310);
  });

  it('refreshes the published PR facts and the task mapping from GitHub', async () => {
    const [publication] = await database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.issueNumber, 42));
    if (!publication) throw new Error('published row missing');
    await database
      .update(organizationPublications)
      .set({
        prNumber: 77,
        prUrl: pull.url,
        prState: 'open',
        updatedAt: new Date(Date.now() - 60_000),
      })
      .where(eq(organizationPublications.id, publication.id));

    const publisher = makePublisher();
    const updated = await reconcilePublishedPullRequests(dependencies(publisher), logger);
    expect(updated).toBeGreaterThan(0);

    const [refreshed] = await database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.id, publication.id));
    expect(refreshed?.prId).toBe(8001);
    expect(refreshed?.prHeadSha).toBe(pull.headSha);
    expect(refreshed?.prState).toBe('open');
    expect(refreshed?.prAuthorLogin).toBe('moyu-runner');

    const [operation] = await database
      .select()
      .from(publicationOperations)
      .where(eq(publicationOperations.issueNumber, 42));
    expect(operation?.taskId).toBeTruthy();
    const [link] = await database
      .select()
      .from(publishedTaskLinks)
      .where(
        and(
          eq(publishedTaskLinks.taskId, operation?.taskId ?? ''),
          eq(publishedTaskLinks.kind, 'pull_request'),
        ),
      );
    expect(link?.remoteId).toBe(8001);
    expect(link?.remoteNumber).toBe(77);
    expect(link?.headSha).toBe(pull.headSha);
  });

  it('marks a definite GitHub rejection as retryable and only reopens it on request', async () => {
    const operationId = await seedOperation({ title: 'Definite rejection' });
    const rejecting = makePublisher({
      async createIssue() {
        throw new GitHubPublishError('GitHub publish failed: rejected (HTTP 422)', {
          status: 422,
          retryable: false,
        });
      },
      async findIssueByMarker() {
        return null;
      },
    });
    await processPublishingOperations(dependencies(rejecting), logger);
    const [failed] = await database
      .select()
      .from(publicationOperations)
      .where(eq(publicationOperations.id, operationId));
    expect(failed?.state).toBe('failed');
    expect(failed?.error).toContain('422');

    const retried = await retryPublication(database, ownerId, operationId);
    expect(retried.publication.state).toBe('publishing');
    const succeeding = makePublisher();
    await processPublishingOperations(dependencies(succeeding), logger);
    const [published] = await database
      .select()
      .from(publicationOperations)
      .where(eq(publicationOperations.id, operationId));
    expect(published?.state).toBe('published');
    expect(succeeding.creates).toBe(1);
  });
});
