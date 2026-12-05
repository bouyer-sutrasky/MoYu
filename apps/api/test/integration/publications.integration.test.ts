import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { teamActivityDataSchema } from '@moyu/contracts';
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
  sessions,
  taskLinks,
  type Database,
} from '@moyu/db';

import { buildApp } from '../../src/app';
import { hashSecret, randomToken } from '../../src/auth/crypto';
import { loadConfig } from '../../src/config';
import type { GitHubIssue, GitHubPublisher, GitHubPullRequest } from '../../src/github/publish';
import { createTestDatabase, type TestDatabase } from './helpers';

interface Harness {
  app: FastifyInstance;
  database: Database;
  organizationId: string;
  repositoryId: string;
  cookiesByLogin: Map<string, string>;
  idsByLogin: Map<string, string>;
  publisher: FakePublisher;
}

interface FakePublisher extends GitHubPublisher {
  creates: number;
}

function fakePublisher(): FakePublisher {
  const publisher: FakePublisher = {
    kind: 'app',
    label: 'moyu-publisher[bot]',
    creates: 0,
    async createIssue() {
      publisher.creates += 1;
      const sequence = publisher.creates;
      return {
        id: 7000 + sequence,
        number: 41 + sequence,
        url: `https://github.com/acme/widgets/issues/${41 + sequence}`,
        authorLogin: 'moyu-publisher[bot]',
        authorId: 9001,
      } satisfies GitHubIssue;
    },
    async findIssueByMarker() {
      return null;
    },
    async getPullRequest(_fullName, number): Promise<GitHubPullRequest> {
      return {
        id: 8000 + number,
        number,
        url: `https://github.com/acme/widgets/pull/${number}`,
        state: 'open',
        headSha: 'a'.repeat(40),
        authorLogin: 'moyu-publisher[bot]',
        authorId: 9001,
      };
    },
  };
  return publisher;
}

let testDatabase: TestDatabase;
let harness: Harness;
let supervisor: Server;
let brokerReady = true;
let firstPublishedRequestId = '';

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

function envelope(body: unknown): Record<string, unknown> {
  return (body as { data: Record<string, unknown> }).data;
}

async function waitForPublication(
  app: FastifyInstance,
  cookie: string,
  publicationId: string,
): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/publications/${publicationId}`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    const publication = envelope(response.json()).publication as Record<string, unknown>;
    if (publication.state !== 'publishing') {
      return publication;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('publication did not settle');
}

beforeAll(async () => {
  supervisor = createServer((request, response) => {
    if (request.url?.endsWith('/github/status')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          data: {
            mode: 'broker',
            prepared: true,
            current: brokerReady,
            brokerReady,
            online: true,
          },
        }),
      );
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  await new Promise<void>((resolve) => supervisor.listen(0, '127.0.0.1', resolve));
  const supervisorUrl = `http://127.0.0.1:${(supervisor.address() as AddressInfo).port}`;
  testDatabase = await createTestDatabase();
  const database = testDatabase.db;
  await migrateAccounts(database);
  const seededOrganization = await ensureDefaultOrganization(database);
  const accounts = await database.select().from(owners);
  const byLogin = new Map(accounts.map((account) => [account.loginName ?? '', account]));
  const admin = byLogin.get('sutrasky');
  const memberA = byLogin.get('Xero-Blip');
  const memberB = byLogin.get('IceLindesy666');
  if (!admin || !memberA || !memberB) throw new Error('fixed accounts were not seeded');

  const [repository] = await database
    .insert(repositories)
    .values({
      ownerId: admin.id,
      organizationId: seededOrganization.organization.id,
      fullName: 'acme/widgets',
      githubRepositoryId: 900,
      defaultBranch: 'main',
      status: 'active',
    })
    .returning();
  if (!repository) throw new Error('repository insert returned no row');

  const publisher = fakePublisher();
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: testDatabase.url,
    GITHUB_CLI: '/bin/false',
    AUTH_ACCOUNTS_ENABLED: 'true',
    AUTH_COOKIE_SECURE: 'false',
    WEBAUTHN_ORIGIN: 'http://localhost:3100',
    WEBAUTHN_RP_ID: 'localhost',
    SUPERVISOR_URL: supervisorUrl,
    SUPERVISOR_TOKEN: 'm5-test-supervisor-token-0123456789',
    LOG_LEVEL: 'error',
  });
  const app = buildApp({ config, database, publisher });
  await app.ready();

  const cookieByName = new Map<string, string>();
  const idByName = new Map<string, string>();
  for (const account of [admin, memberA, memberB]) {
    const login = account.loginName ?? '';
    const token = await createSession(database, account.id);
    cookieByName.set(login, `moyu_session=${token}`);
    idByName.set(login, account.id);
  }

  harness = {
    app,
    database,
    organizationId: seededOrganization.organization.id,
    repositoryId: repository.id,
    cookiesByLogin: cookieByName,
    idsByLogin: idByName,
    publisher,
  };
});

afterAll(async () => {
  await harness?.app.close();
  await new Promise<void>((resolve) => supervisor?.close(() => resolve()));
  await testDatabase?.drop();
});

describe('publishing a private requirement', () => {
  it('creates exactly one Issue and one private task for a double click, then projects the published row', async () => {
    const cookie = harness.cookiesByLogin.get('Xero-Blip') ?? '';
    const payload = {
      repositoryId: harness.repositoryId,
      clientRequestId: `publish-${randomUUID()}`,
      title: 'Login page loses focus after a failed sign-in',
      body: 'After a failed sign-in the focus moves to the browser chrome instead of the name field.',
      baseBranch: 'main',
      model: null,
    };

    firstPublishedRequestId = payload.clientRequestId;
    const first = await harness.app.inject({
      method: 'POST',
      url: `/api/v1/organizations/${harness.organizationId}/publications`,
      headers: { cookie },
      payload,
    });
    expect([200, 202]).toContain(first.statusCode);
    const firstPublication = envelope(first.json()).publication as Record<string, unknown>;

    const second = await harness.app.inject({
      method: 'POST',
      url: `/api/v1/organizations/${harness.organizationId}/publications`,
      headers: { cookie },
      payload,
    });
    expect([200, 202]).toContain(second.statusCode);
    const secondPublication = envelope(second.json()).publication as Record<string, unknown>;
    expect(secondPublication.id).toBe(firstPublication.id);

    const published = await waitForPublication(harness.app, cookie, firstPublication.id as string);
    expect(published.state).toBe('published');
    expect((published.issue as Record<string, unknown>).number).toBe(42);
    expect(published.conversationId).toBeTruthy();
    expect(published.taskId).toBeTruthy();

    // The fake publisher counted exactly one issue creation.
    expect(harness.publisher.creates).toBe(1);

    const operations = await harness.database
      .select()
      .from(publicationOperations)
      .where(eq(publicationOperations.id, firstPublication.id as string));
    expect(operations).toHaveLength(1);

    const [conversation] = await harness.database
      .select()
      .from(conversations)
      .where(eq(conversations.id, published.conversationId as string));
    expect(conversation?.source).toBe('github');
    expect(conversation?.externalKey).toBe('github:42');
    expect(conversation?.ownerId).toBe(harness.idsByLogin.get('Xero-Blip'));

    const [task] = await harness.database
      .select()
      .from(taskLinks)
      .where(eq(taskLinks.id, published.taskId as string));
    expect(task?.state).toBe('pending_admission');

    const [message] = await harness.database
      .select()
      .from(messages)
      .where(eq(messages.conversationId, conversation?.id ?? ''));
    expect(message?.body).toContain('发起人：Xero-Blip');
    expect(message?.body).toContain('https://github.com/acme/widgets/issues/42');
    const [delivery] = await harness.database
      .select()
      .from(deliveries)
      .where(eq(deliveries.messageId, message?.id ?? ''));
    expect(delivery?.state).toBe('pending');

    const links = await harness.database
      .select()
      .from(publishedTaskLinks)
      .where(eq(publishedTaskLinks.taskId, task?.id ?? ''));
    expect(links.map((link) => link.kind)).toEqual(['issue']);

    const activityResponse = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/organizations/${harness.organizationId}/activity`,
      headers: { cookie },
    });
    expect(activityResponse.statusCode).toBe(200);
    const activity = teamActivityDataSchema.parse(envelope(activityResponse.json()));
    const row = activity.items.find((item) => item.issue.number === 42);
    expect(row).toBeTruthy();
    expect(row?.status).toBe('published');
    expect(row?.source.loginName).toBe('Xero-Blip');
    expect(row?.issue.id).toBe(7001);
    expect(row?.pullRequest).toBeNull();

    const [publication] = await harness.database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.issueNumber, 42));
    expect(publication?.botLogin).toBe('moyu-publisher[bot]');
    expect(publication?.botId).toBe(9001);
  });

  it('rejects the same request id with a different snapshot', async () => {
    const cookie = harness.cookiesByLogin.get('Xero-Blip') ?? '';
    const clientRequestId = `conflict-${randomUUID()}`;
    const base = {
      repositoryId: harness.repositoryId,
      clientRequestId,
      title: 'First snapshot',
      body: 'First body',
      baseBranch: 'main',
      model: null,
    };
    const first = await harness.app.inject({
      method: 'POST',
      url: `/api/v1/organizations/${harness.organizationId}/publications`,
      headers: { cookie },
      payload: base,
    });
    expect([200, 202]).toContain(first.statusCode);

    const conflicting = await harness.app.inject({
      method: 'POST',
      url: `/api/v1/organizations/${harness.organizationId}/publications`,
      headers: { cookie },
      payload: { ...base, title: 'A different snapshot' },
    });
    expect(conflicting.statusCode).toBe(409);
  });

  it('gives two members independent Issues and private tasks for similar requirements', async () => {
    const cookieA = harness.cookiesByLogin.get('Xero-Blip') ?? '';
    const cookieB = harness.cookiesByLogin.get('IceLindesy666') ?? '';
    const common = {
      repositoryId: harness.repositoryId,
      title: 'Add a compact settings link',
      body: 'The footer needs a compact settings link so the page can be reached without scrolling.',
      baseBranch: 'main',
      model: null,
    };
    const responseA = await harness.app.inject({
      method: 'POST',
      url: `/api/v1/organizations/${harness.organizationId}/publications`,
      headers: { cookie: cookieA },
      payload: { ...common, clientRequestId: `same-a-${randomUUID()}` },
    });
    const responseB = await harness.app.inject({
      method: 'POST',
      url: `/api/v1/organizations/${harness.organizationId}/publications`,
      headers: { cookie: cookieB },
      payload: { ...common, clientRequestId: `same-b-${randomUUID()}` },
    });
    expect([200, 202]).toContain(responseA.statusCode);
    expect([200, 202]).toContain(responseB.statusCode);
    const publicationA = envelope(responseA.json()).publication as Record<string, unknown>;
    const publicationB = envelope(responseB.json()).publication as Record<string, unknown>;
    expect(publicationA.id).not.toBe(publicationB.id);

    const settledA = await waitForPublication(harness.app, cookieA, publicationA.id as string);
    const settledB = await waitForPublication(harness.app, cookieB, publicationB.id as string);
    expect(settledA.conversationId).not.toBe(settledB.conversationId);
    expect(settledA.taskId).not.toBe(settledB.taskId);
    expect((settledA.issue as Record<string, unknown>).number).not.toBe(
      (settledB.issue as Record<string, unknown>).number,
    );

    // A publication is private to its initiating account.
    const otherRead = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/publications/${publicationA.id}`,
      headers: { cookie: cookieB },
    });
    expect(otherRead.statusCode).toBe(404);
    const otherList = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/publications?repositoryId=${harness.repositoryId}`,
      headers: { cookie: cookieB },
    });
    expect(otherList.statusCode).toBe(200);
    const listed = envelope(otherList.json()).publications as { id: string }[];
    expect(listed.some((item) => item.id === publicationA.id)).toBe(false);
    expect(listed.some((item) => item.id === publicationB.id)).toBe(true);
  });

  it('answers a refreshed browser by client request id and never opens a second Issue', async () => {
    const cookie = harness.cookiesByLogin.get('Xero-Blip') ?? '';
    const response = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/publications?repositoryId=${harness.repositoryId}&clientRequestId=${encodeURIComponent(firstPublishedRequestId)}`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    const listed = envelope(response.json()).publications as Record<string, unknown>[];
    expect(listed).toHaveLength(1);
    const recovered = listed[0]!;
    expect(recovered.state).toBe('published');
    expect((recovered.issue as Record<string, unknown>).number).toBe(42);

    const before = harness.publisher.creates;
    const repost = await harness.app.inject({
      method: 'POST',
      url: `/api/v1/organizations/${harness.organizationId}/publications`,
      headers: { cookie },
      payload: {
        repositoryId: harness.repositoryId,
        clientRequestId: firstPublishedRequestId,
        title: 'Login page loses focus after a failed sign-in',
        body: 'After a failed sign-in the focus moves to the browser chrome instead of the name field.',
        baseBranch: 'main',
        model: null,
      },
    });
    expect([200, 202]).toContain(repost.statusCode);
    expect(harness.publisher.creates).toBe(before);
  });

  it('compiles every discussion round and the Superagent result into the editable draft', async () => {
    const cookie = harness.cookiesByLogin.get('Xero-Blip') ?? '';
    const [discussion] = await harness.database
      .insert(conversations)
      .values({
        ownerId: harness.idsByLogin.get('Xero-Blip') ?? '',
        repositoryId: harness.repositoryId,
        mode: 'work',
        executionMode: 'discuss',
        source: 'web',
        baseBranch: 'main',
        title: '登录页问题的讨论',
      })
      .returning();
    if (!discussion) throw new Error('discussion insert returned no row');
    await harness.database.insert(taskLinks).values({
      conversationId: discussion.id,
      repositoryId: harness.repositoryId,
      state: 'discussing',
      baseBranch: 'main',
      executionMode: 'discuss',
    });
    await harness.database.insert(messages).values([
      {
        conversationId: discussion.id,
        direction: 'inbound',
        kind: 'user',
        body: '第一轮：失败登录后焦点应回到账号名输入框。',
        source: 'web',
      },
      {
        conversationId: discussion.id,
        direction: 'outbound',
        kind: 'result',
        body: '## 方案\n保留焦点并显示可读错误。',
        source: 'bridge',
      },
      {
        conversationId: discussion.id,
        direction: 'inbound',
        kind: 'user',
        body: '第二轮：错误文案要说明账号名大小写不敏感。',
        source: 'web',
      },
      {
        conversationId: discussion.id,
        direction: 'inbound',
        kind: 'user',
        body: '按刚才的方案做。',
        source: 'web',
      },
    ]);

    const draftResponse = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${discussion.id}/publish-draft`,
      headers: { cookie },
    });
    expect(draftResponse.statusCode).toBe(200);
    const draft = envelope(draftResponse.json()).draft as {
      title: string;
      body: string;
      sourceConversationId: string;
    };
    expect(draft.sourceConversationId).toBe(discussion.id);
    expect(draft.title).toContain('方案');
    expect(draft.body).toContain('第一轮：失败登录后焦点应回到账号名输入框。');
    expect(draft.body).toContain('第二轮：错误文案要说明账号名大小写不敏感。');
    expect(draft.body).toContain('按刚才的方案做。');
    expect(draft.body).toContain('Superagent 讨论结论');
    expect(draft.body).toContain('保留焦点并显示可读错误。');

    // The compiled draft is only a suggestion: publishing still uses the
    // exact snapshot the member confirmed in the preview.
    const publish = await harness.app.inject({
      method: 'POST',
      url: `/api/v1/organizations/${harness.organizationId}/publications`,
      headers: { cookie },
      payload: {
        repositoryId: harness.repositoryId,
        clientRequestId: `discussion-${randomUUID()}`,
        title: draft.title,
        body: draft.body,
        baseBranch: 'main',
        model: null,
        sourceConversationId: discussion.id,
      },
    });
    expect([200, 202]).toContain(publish.statusCode);
    const publication = envelope(publish.json()).publication as Record<string, unknown>;
    expect(publication.sourceConversationId).toBe(discussion.id);
    await waitForPublication(harness.app, cookie, publication.id as string);
  });

  it('fails closed when no App installation identity is configured', async () => {
    const cookie = harness.cookiesByLogin.get('Xero-Blip') ?? '';
    const unconfiguredApp = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        DATABASE_URL: testDatabase.url,
        AUTH_ACCOUNTS_ENABLED: 'true',
        AUTH_COOKIE_SECURE: 'false',
        WEBAUTHN_ORIGIN: 'http://localhost:3100',
        WEBAUTHN_RP_ID: 'localhost',
        LOG_LEVEL: 'error',
      }),
      database: harness.database,
      publisher: {
        kind: 'unconfigured',
        label: 'unconfigured',
        async createIssue() {
          throw new Error('must not be called');
        },
        async findIssueByMarker() {
          return null;
        },
        async getPullRequest() {
          throw new Error('must not be called');
        },
      } satisfies GitHubPublisher,
    });
    await unconfiguredApp.ready();
    try {
      const response = await unconfiguredApp.inject({
        method: 'POST',
        url: `/api/v1/organizations/${harness.organizationId}/publications`,
        headers: { cookie },
        payload: {
          repositoryId: harness.repositoryId,
          clientRequestId: `unconfigured-${randomUUID()}`,
          title: '不应发布',
          body: '缺少安装身份时不能回退到专用账号。',
          baseBranch: 'main',
          model: null,
        },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.message).toContain('机器人安装身份');
    } finally {
      await unconfiguredApp.close();
    }
  });
  it('refuses publication until the runtime confirms broker credentials', async () => {
    brokerReady = false;
    const response = await harness.app.inject({
      method: 'POST',
      url: `/api/v1/organizations/${harness.organizationId}/publications`,
      headers: { cookie: harness.cookiesByLogin.get('Xero-Blip')! },
      payload: {
        repositoryId: harness.repositoryId,
        clientRequestId: `broker-pending-${randomUUID()}`,
        title: '等待 Runtime 确认凭据',
        body: '共享发布守卫',
        baseBranch: 'main',
      },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.message).toMatch(/broker|凭据/);
    brokerReady = true;
  });
  it('fails closed when no supervisor can confirm shared credentials', async () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: testDatabase.url,
      GITHUB_CLI: '/bin/false',
      AUTH_ACCOUNTS_ENABLED: 'true',
      AUTH_COOKIE_SECURE: 'false',
      WEBAUTHN_ORIGIN: 'http://localhost:3100',
      WEBAUTHN_RP_ID: 'localhost',
      LOG_LEVEL: 'error',
    });
    const app = buildApp({ config, database: harness.database, publisher: harness.publisher });
    await app.ready();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/v1/organizations/${harness.organizationId}/publications`,
        headers: { cookie: harness.cookiesByLogin.get('Xero-Blip')! },
        payload: {
          repositoryId: harness.repositoryId,
          clientRequestId: `no-supervisor-${randomUUID()}`,
          title: '未配置 Supervisor',
          body: '发布必须 fail closed',
          baseBranch: 'main',
        },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.message).toMatch(/Supervisor/);
    } finally {
      await app.close();
    }
  });
});
