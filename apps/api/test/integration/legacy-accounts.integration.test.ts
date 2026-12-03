import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  migrateAccounts,
  owners,
  repositories,
  sessions as sessionRows,
  type Owner,
} from '@moyu/db';

import { buildApp } from '../../src/app';
import { sessionCookieName } from '../../src/auth/cookies';
import { hashSecret, randomToken } from '../../src/auth/crypto';
import { SessionService } from '../../src/auth/sessions';
import { loadConfig, type ApiConfig } from '../../src/config';
import { createAppEventBus } from '../../src/events/bus';
import { createTestDatabase, type TestDatabase } from './helpers';

describe('legacy owner selection closes unselected sessions', () => {
  let testDatabase: TestDatabase;
  let app: FastifyInstance;
  let config: ApiConfig;
  let service: SessionService;
  let chosen: Owner;
  let preserved: Owner;
  let chosenToken: string;
  let preservedToken: string;
  let preservedSessionId: string;
  let baseUrl: string;

  beforeAll(async () => {
    testDatabase = await createTestDatabase();
    const inserted = await testDatabase.db
      .insert(owners)
      .values([{ displayName: 'Chosen Legacy' }, { displayName: 'Preserved Legacy' }])
      .returning();
    const chosenRow = inserted[0];
    const preservedRow = inserted[1];
    if (!chosenRow || !preservedRow) {
      throw new Error('legacy owner seed failed');
    }
    chosen = chosenRow;
    preserved = preservedRow;

    await testDatabase.db.insert(repositories).values([
      {
        ownerId: chosen.id,
        fullName: 'bouyer-sutrasky/legacy-chosen',
        defaultBranch: 'main',
        status: 'active',
      },
      {
        ownerId: preserved.id,
        fullName: 'bouyer-sutrasky/legacy-preserved',
        defaultBranch: 'main',
        status: 'active',
      },
    ]);

    chosenToken = randomToken(32);
    preservedToken = randomToken(32);
    const insertedSessions = await testDatabase.db
      .insert(sessionRows)
      .values([
        {
          ownerId: chosen.id,
          tokenHash: hashSecret(chosenToken),
          authMethod: 'name',
          expiresAt: new Date(Date.now() + 86_400_000),
        },
        {
          ownerId: preserved.id,
          tokenHash: hashSecret(preservedToken),
          authMethod: 'name',
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      ])
      .returning();
    const preservedSession = insertedSessions[1];
    if (!preservedSession) {
      throw new Error('preserved session seed failed');
    }
    preservedSessionId = preservedSession.id;

    const migrated = await migrateAccounts(testDatabase.db, { adminOwnerId: chosen.id });
    expect(migrated.mappedLegacyOwnerId).toBe(chosen.id);
    expect(migrated.unmappedLegacyOwnerIds).toEqual([preserved.id]);

    config = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'fatal',
      DATABASE_URL: testDatabase.url,
      WEBAUTHN_ORIGIN: 'http://127.0.0.1:3320',
      WEBAUTHN_RP_ID: '127.0.0.1',
      AUTH_ACCOUNTS_ENABLED: 'true',
    });
    service = new SessionService(testDatabase.db, config.sessionTtlMs, createAppEventBus());
    app = buildApp({ config, database: testDatabase.db });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (!address || typeof address === 'string') {
      throw new Error('API did not bind a TCP port');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await testDatabase?.drop();
  });

  it('keeps the selected owner usable and blocks the preserved owner', async () => {
    const chosenCookie = `${sessionCookieName(config)}=${chosenToken}`;
    const preservedCookie = `${sessionCookieName(config)}=${preservedToken}`;

    const chosenMe = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { cookie: chosenCookie },
    });
    expect(chosenMe.status).toBe(200);
    const chosenBody = (await chosenMe.json()) as {
      data: { owner: { loginName: string | null } };
    };
    expect(chosenBody.data.owner.loginName).toBe('sutrasky');

    const preservedMe = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { cookie: preservedCookie },
    });
    expect(preservedMe.status).toBe(401);

    const preservedEvents = await fetch(`${baseUrl}/api/v1/events`, {
      headers: { cookie: preservedCookie, accept: 'text/event-stream' },
    });
    expect(preservedEvents.status).toBe(401);

    const controller = new AbortController();
    const chosenEvents = await fetch(`${baseUrl}/api/v1/events`, {
      headers: { cookie: chosenCookie, accept: 'text/event-stream' },
      signal: controller.signal,
    });
    expect(chosenEvents.status).toBe(200);
    controller.abort();

    const [preservedRow] = await testDatabase.db
      .select()
      .from(owners)
      .where(eq(owners.id, preserved.id));
    expect(preservedRow?.status).toBe('disabled');
    const preservedRepositories = await testDatabase.db
      .select()
      .from(repositories)
      .where(eq(repositories.ownerId, preserved.id));
    expect(preservedRepositories).toHaveLength(1);
    expect(await service.resolve(preservedToken)).toBeNull();
    expect(await service.isActive(preservedSessionId)).toBe(false);
    const chosenContext = await service.resolve(chosenToken);
    expect(chosenContext?.owner.loginName).toBe('sutrasky');
  }, 30_000);
});
