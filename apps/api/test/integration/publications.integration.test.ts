import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
import { createTestDatabase, type TestDatabase } from './helpers';

interface Harness {
  app: FastifyInstance;
  database: Database;
  organizationId: string;
  repositoryId: string;
  cookiesByLogin: Map<string, string>;
  idsByLogin: Map<string, string>;
  ghDir: string;
}

let testDatabase: TestDatabase;
let harness: Harness;

function writeFakeGh(directory: string): string {
  const path = join(directory, 'gh');
  writeFileSync(
    path,
    `#!/bin/sh
set -eu
count_file="${directory}/issue-count"
marker_file="${directory}/marker-issue.json"
case "$*" in
  *"--method POST repos/acme/widgets/issues"*)
    count=0
    if [ -f "$count_file" ]; then count=$(cat "$count_file"); fi
    count=$((count + 1))
    echo "$count" > "$count_file"
    number=$((41 + count))
    id=$((7000 + count))
    printf '{"id":%s,"number":%s,"html_url":"https://github.com/acme/widgets/issues/%s","user":{"login":"moyu-publisher[bot]","id":9001}}' "$id" "$number" "$number"
    ;;
  *"repos/acme/widgets/issues?state=all"*)
    if [ -f "$marker_file" ]; then cat "$marker_file"; else echo '[]'; fi
    ;;
  *"repos/acme/widgets/pulls/"*)
    printf '{"id":8001,"number":77,"html_url":"https://github.com/acme/widgets/pull/77","state":"open","merged_at":null,"head":{"sha":"%s"},"user":{"login":"moyu-runner","id":9002}}' "$(printf 'a%.0s' $(seq 1 40))"
    ;;
  *"repos/acme/widgets"*)
    echo '{"id":900,"full_name":"acme/widgets","default_branch":"main","private":true,"owner":{"id":501,"login":"acme","type":"Organization"},"permissions":{"admin":true,"push":true}}'
    ;;
  *)
    echo 'gh: not found' >&2
    exit 1
    ;;
esac
`,
  );
  chmodSync(path, 0o755);
  return path;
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

  const ghDir = mkdtempSync(join(tmpdir(), 'moyu-gh-publish-'));
  const gh = writeFakeGh(ghDir);
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: testDatabase.url,
    GITHUB_CLI: gh,
    AUTH_ACCOUNTS_ENABLED: 'true',
    AUTH_COOKIE_SECURE: 'false',
    WEBAUTHN_ORIGIN: 'http://localhost:3100',
    WEBAUTHN_RP_ID: 'localhost',
    LOG_LEVEL: 'error',
  });
  const app = buildApp({ config, database });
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
    ghDir,
  };
});

afterAll(async () => {
  await harness?.app.close();
  await testDatabase?.drop();
  if (harness?.ghDir) rmSync(harness.ghDir, { recursive: true, force: true });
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
    expect(second.statusCode).toBe(202);
    const secondPublication = envelope(second.json()).publication as Record<string, unknown>;
    expect(secondPublication.id).toBe(firstPublication.id);

    const published = await waitForPublication(harness.app, cookie, firstPublication.id as string);
    expect(published.state).toBe('published');
    expect((published.issue as Record<string, unknown>).number).toBe(42);
    expect(published.conversationId).toBeTruthy();
    expect(published.taskId).toBeTruthy();

    // The fake GitHub counted exactly one issue creation.
    expect(readFileSync(join(harness.ghDir, 'issue-count'), 'utf8').trim()).toBe('1');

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
});
