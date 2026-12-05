import { and, eq } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { BridgeEvent } from '@moyu/contracts';
import {
  conversations,
  ensureDefaultOrganization,
  migrateAccounts,
  organizationPublications,
  owners,
  publishedTaskLinks,
  repositories,
  taskLinks,
  type Database,
} from '@moyu/db';

import type { DispatcherLogger } from '../../src/logger';
import type { RepositoryBinding } from '../../src/runtime';
import { applyEvent } from '../../src/sync';
import { createTestDatabase, type TestDatabase } from './helpers';

const logger: DispatcherLogger = { info() {}, warn() {}, error() {} };

let testDatabase: TestDatabase;
let database: Database;
let repository: RepositoryBinding;
let conversationId: string;
let taskId: string;

async function withTransaction(work: (client: pg.PoolClient) => Promise<void>) {
  const client = await testDatabase.pool.connect();
  try {
    await client.query('begin');
    await work(client);
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

beforeAll(async () => {
  testDatabase = await createTestDatabase();
  database = testDatabase.db;
  await migrateAccounts(database);
  const seeded = await ensureDefaultOrganization(database);
  const [owner] = await database.select().from(owners).limit(1);
  if (!owner) throw new Error('no owner seeded');
  const [repositoryRow] = await database
    .insert(repositories)
    .values({
      ownerId: owner.id,
      organizationId: seeded.organization.id,
      fullName: 'acme/widgets',
      githubRepositoryId: 900,
      defaultBranch: 'main',
      status: 'active',
    })
    .returning();
  if (!repositoryRow) throw new Error('repository insert returned no row');
  repository = {
    id: repositoryRow.id,
    fullName: repositoryRow.fullName,
    defaultBranch: repositoryRow.defaultBranch,
    bridgeUrl: null,
    bridgeCredentialRef: null,
  };

  const [conversation] = await database
    .insert(conversations)
    .values({
      ownerId: owner.id,
      repositoryId: repository.id,
      mode: 'work',
      executionMode: 'execute',
      source: 'github',
      externalKey: 'github:42',
      baseBranch: 'main',
      title: 'Published requirement',
    })
    .returning();
  if (!conversation) throw new Error('conversation insert returned no row');
  conversationId = conversation.id;
  const [task] = await database
    .insert(taskLinks)
    .values({
      conversationId,
      repositoryId: repository.id,
      upstreamTicketId: 'workspace-ticket-1',
      state: 'awaiting_review',
      baseBranch: 'main',
      executionMode: 'execute',
    })
    .returning();
  if (!task) throw new Error('task insert returned no row');
  taskId = task.id;

  await database.insert(publishedTaskLinks).values({
    organizationId: seeded.organization.id,
    repositoryId: repository.id,
    conversationId,
    taskId,
    kind: 'issue',
    remoteId: 7001,
    remoteNumber: 42,
    url: 'https://github.com/acme/widgets/issues/42',
    authorLogin: 'moyu-publisher[bot]',
    authorId: 9001,
  });
  await database.insert(organizationPublications).values({
    organizationId: seeded.organization.id,
    repositoryId: repository.id,
    issueNumber: 42,
    issueId: 7001,
    issueUrl: 'https://github.com/acme/widgets/issues/42',
    issueTitle: 'Published requirement',
    sourceOwnerId: owner.id,
    prState: 'published',
  });
});

afterAll(async () => {
  await testDatabase.drop();
});

describe('shared repository import mapping', () => {
  it('associates a known remote Issue with the published task instead of creating a private task', async () => {
    const event: BridgeEvent = {
      seq: 1,
      id: 'import-known-issue',
      type: 'ticket.imported',
      at: new Date().toISOString(),
      data: {
        ticketId: 'github-ticket-99',
        externalId: 'github:42',
        number: 42,
        isPr: false,
        title: 'Published requirement',
        url: 'https://github.com/acme/widgets/issues/42',
        state: 'queued',
        base: { branch: 'main' },
        text: 'A teammate replied on GitHub.',
        triggerId: 'trigger-99',
      },
    };
    await withTransaction(async (client) => {
      await applyEvent(client, repository, event, logger);
    });

    const conversationRows = await database
      .select()
      .from(conversations)
      .where(eq(conversations.repositoryId, repository.id));
    expect(conversationRows).toHaveLength(1);
    const taskRows = await database
      .select()
      .from(taskLinks)
      .where(eq(taskLinks.repositoryId, repository.id));
    expect(taskRows).toHaveLength(1);
    expect(taskRows[0]?.upstreamTicketId).toBe('workspace-ticket-1');
  });

  it('still skips a shared import when no remote mapping exists', async () => {
    const event: BridgeEvent = {
      seq: 2,
      id: 'import-unknown-issue',
      type: 'ticket.imported',
      at: new Date().toISOString(),
      data: {
        ticketId: 'github-ticket-100',
        externalId: 'github:43',
        number: 43,
        isPr: false,
        title: 'Unknown issue',
        url: 'https://github.com/acme/widgets/issues/43',
        state: 'queued',
        base: { branch: 'main' },
      },
    };
    await withTransaction(async (client) => {
      await applyEvent(client, repository, event, logger);
    });
    const conversationRows = await database
      .select()
      .from(conversations)
      .where(eq(conversations.repositoryId, repository.id));
    expect(conversationRows).toHaveLength(1);
  });

  it('projects a reported pull request into the published row and task mapping', async () => {
    const event: BridgeEvent = {
      seq: 3,
      id: 'artifact-pr-77',
      type: 'artifact.created',
      at: new Date().toISOString(),
      data: {
        ticketId: 'workspace-ticket-1',
        url: 'https://github.com/acme/widgets/pull/77',
        number: 77,
        title: 'Published requirement',
      },
    };
    await withTransaction(async (client) => {
      await applyEvent(client, repository, event, logger);
    });

    const [task] = await database.select().from(taskLinks).where(eq(taskLinks.id, taskId));
    expect(task?.prNumber).toBe(77);
    expect(task?.prUrl).toBe('https://github.com/acme/widgets/pull/77');

    const [publication] = await database
      .select()
      .from(organizationPublications)
      .where(eq(organizationPublications.issueNumber, 42));
    expect(publication?.prNumber).toBe(77);
    expect(publication?.prState).toBe('open');

    const [link] = await database
      .select()
      .from(publishedTaskLinks)
      .where(
        and(eq(publishedTaskLinks.taskId, taskId), eq(publishedTaskLinks.kind, 'pull_request')),
      );
    expect(link?.remoteNumber).toBe(77);
    expect(link?.url).toBe('https://github.com/acme/widgets/pull/77');
  });
});
