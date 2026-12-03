import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  findAccountByLoginName,
  migrateAccounts,
  sessions as sessionRows,
  type Owner,
} from '@moyu/db';

import { buildApp } from '../../src/app';
import { recoverAccountAccess } from '../../src/auth/bootstrap';
import { sessionCookieName } from '../../src/auth/cookies';
import { SessionService } from '../../src/auth/sessions';
import { loadConfig, type ApiConfig } from '../../src/config';
import { createAppEventBus } from '../../src/events/bus';
import { createTestDatabase, type TestDatabase } from './helpers';
import { seedPasskey } from './webauthn';

async function readUntilClose(response: Response, timeoutMs = 8000): Promise<boolean> {
  const reader = response.body?.getReader();
  if (!reader) {
    return true;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      (async () => {
        for (;;) {
          const { done } = await reader.read();
          if (done) {
            return true;
          }
        }
      })(),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    reader.releaseLock();
  }
}

/**
 * Returns true while the stream is still open. A timeout or any chunk means the
 * connection was not closed; a clean `done` means the server ended it.
 */
async function streamStaysOpen(
  response: Response,
  controller: AbortController,
  waitMs = 2500,
): Promise<boolean> {
  const reader = response.body?.getReader();
  if (!reader) {
    return false;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    const outcome = await Promise.race([
      reader.read().then((result) => (result.done ? 'closed' : 'data')),
      new Promise<'open'>((resolve) => {
        timer = setTimeout(() => resolve('open'), waitMs);
      }),
    ]);
    return outcome !== 'closed';
  } catch (error) {
    if ((error as { name?: string }).name === 'AbortError') {
      return true;
    }
    throw error;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    controller.abort();
    try {
      reader.releaseLock();
    } catch {
      // The aborted reader is already releasing.
    }
  }
}

describe('operator recovery closes only the target SSE stream', () => {
  let testDatabase: TestDatabase;
  let app: FastifyInstance;
  let config: ApiConfig;
  let service: SessionService;
  let admin: Owner;
  let member: Owner;
  let adminCookie: string;
  let memberCookie: string;
  let memberSessionId: string;
  let baseUrl: string;

  beforeAll(async () => {
    testDatabase = await createTestDatabase();
    await migrateAccounts(testDatabase.db);
    const resolvedAdmin = await findAccountByLoginName(testDatabase.db, 'sutrasky');
    const resolvedMember = await findAccountByLoginName(testDatabase.db, 'Xero-Blip');
    if (!resolvedAdmin || !resolvedMember) {
      throw new Error('fixed accounts missing');
    }
    admin = resolvedAdmin;
    member = resolvedMember;
    await seedPasskey(testDatabase.db, admin.id, 'SSE lost key');

    config = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'fatal',
      DATABASE_URL: testDatabase.url,
      WEBAUTHN_ORIGIN: 'http://127.0.0.1:3310',
      WEBAUTHN_RP_ID: '127.0.0.1',
      AUTH_ACCOUNTS_ENABLED: 'true',
    });
    service = new SessionService(testDatabase.db, config.sessionTtlMs, createAppEventBus());
    const adminSession = await service.create({
      ownerId: admin.id,
      authMethod: 'name',
      userAgent: 'recovery sse admin',
    });
    const memberSession = await service.create({
      ownerId: member.id,
      authMethod: 'name',
      userAgent: 'recovery sse member',
    });
    adminCookie = `${sessionCookieName(config)}=${adminSession.token}`;
    memberCookie = `${sessionCookieName(config)}=${memberSession.token}`;
    memberSessionId = memberSession.session.id;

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

  it('closes the recovered account stream promptly and keeps other accounts live', async () => {
    const memberController = new AbortController();
    const adminResponse = await fetch(`${baseUrl}/api/v1/events`, {
      headers: { cookie: adminCookie, accept: 'text/event-stream' },
    });
    const memberResponse = await fetch(`${baseUrl}/api/v1/events`, {
      headers: { cookie: memberCookie, accept: 'text/event-stream' },
      signal: memberController.signal,
    });
    expect(adminResponse.status).toBe(200);
    expect(memberResponse.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 300));

    const recovery = await recoverAccountAccess(testDatabase.db, config.bootstrapTtlMs, {
      loginName: 'sutrasky',
    });
    expect(recovery.code.purpose).toBe('recovery');

    const adminClosed = await readUntilClose(adminResponse, 5000);
    expect(adminClosed).toBe(true);

    if (!(await service.isActive(memberSessionId))) {
      throw new Error('member session unexpectedly became inactive');
    }
    expect(await streamStaysOpen(memberResponse, memberController)).toBe(true);

    const [adminSessionRow] = await testDatabase.db
      .select()
      .from(sessionRows)
      .where(eq(sessionRows.ownerId, admin.id));
    expect(adminSessionRow?.revokedAt).not.toBeNull();
    const memberSessions = await testDatabase.db
      .select()
      .from(sessionRows)
      .where(eq(sessionRows.ownerId, member.id));
    expect(memberSessions.every((row) => row.revokedAt === null)).toBe(true);
  }, 30_000);
});
