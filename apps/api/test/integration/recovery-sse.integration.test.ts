import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  appendEvent,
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
import { createAppEventBus, type AppEventBus } from '../../src/events/bus';
import { eventToWorkspaceEvent } from '../../src/events/format';
import { createTestDatabase, type TestDatabase } from './helpers';
import { seedPasskey } from './webauthn';

const decoder = new TextDecoder();

/**
 * Reads until the server closes the stream, returning the text it received and
 * whether the close happened before the timeout.
 */
async function readUntilClose(
  response: Response,
  timeoutMs: number,
): Promise<{ closed: boolean; text: string }> {
  const reader = response.body?.getReader();
  if (!reader) {
    return { closed: true, text: '' };
  }
  const startedAt = Date.now();
  let text = '';
  let timer: NodeJS.Timeout | undefined;
  try {
    const closed = await Promise.race([
      (async () => {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            return true;
          }
          text += decoder.decode(value);
        }
      })(),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    return { closed, text: `${text}\n__elapsed_ms=${Date.now() - startedAt}` };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    reader.releaseLock();
  }
}

async function readUntilContains(
  response: Response,
  marker: string,
  timeoutMs: number,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error('SSE response has no body');
  }
  let text = '';
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      (async () => {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            return;
          }
          text += decoder.decode(value);
          if (text.includes(marker)) {
            return;
          }
        }
      })(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    return text;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    reader.releaseLock();
  }
}

describe('operator recovery closes only the target SSE stream', () => {
  let testDatabase: TestDatabase;
  let app: FastifyInstance;
  let config: ApiConfig;
  let service: SessionService;
  let eventBus: AppEventBus;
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
    eventBus = createAppEventBus();
    service = new SessionService(testDatabase.db, config.sessionTtlMs, eventBus);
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

    app = buildApp({ config, database: testDatabase.db, eventBus });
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

  it('drops a post-recovery event on the target stream and keeps other accounts live', async () => {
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

    // Publish through the bus immediately after recovery. The target stream's
    // bus-triggered flush must revalidate and close without writing this event.
    const marker = `post-recovery-${Date.now()}`;
    const row = await testDatabase.db.transaction(async (transaction) =>
      appendEvent(transaction, {
        type: 'task.progress',
        source: 'test',
        payload: {
          ticketId: 'ticket-recovery-sse',
          text: marker,
          at: new Date().toISOString(),
        },
      }),
    );
    if (!row) {
      throw new Error('event insert returned no row');
    }
    const event = eventToWorkspaceEvent(row);
    if (!event) {
      throw new Error('event did not validate as a workspace event');
    }
    eventBus.publishWorkspaceEvent(event);

    const adminResult = await readUntilClose(adminResponse, 3000);
    expect(adminResult.closed).toBe(true);
    expect(adminResult.text).not.toContain(marker);
    const elapsed = Number(
      /__elapsed_ms=(\d+)/.exec(adminResult.text)?.[1] ?? Number.MAX_SAFE_INTEGER,
    );
    expect(elapsed).toBeLessThan(3000);

    if (!(await service.isActive(memberSessionId))) {
      throw new Error('member session unexpectedly became inactive');
    }
    const memberText = await readUntilContains(memberResponse, marker, 5000);
    expect(memberText).toContain(marker);
    memberController.abort();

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

  it('does not leak a post-recovery event into an in-flight replay batch', async () => {
    const adminSession = await service.create({
      ownerId: admin.id,
      authMethod: 'passkey',
      userAgent: 'in-flight replay admin',
    });
    const replayCookie = `${sessionCookieName(config)}=${adminSession.token}`;

    const preRow = await testDatabase.db.transaction(async (transaction) =>
      appendEvent(transaction, {
        type: 'task.progress',
        source: 'test',
        payload: {
          ticketId: 'ticket-replay',
          text: 'before-recovery',
          at: new Date().toISOString(),
        },
      }),
    );
    if (!preRow) {
      throw new Error('pre-recovery event insert failed');
    }

    const control = new Client({ connectionString: testDatabase.url });
    await control.connect();
    const marker = `in-flight-recovery-${Date.now()}`;
    try {
      await control.query('begin');
      await control.query('lock table events in access exclusive mode');

      const adminResponse = await fetch(`${baseUrl}/api/v1/events`, {
        headers: { cookie: replayCookie, accept: 'text/event-stream' },
      });
      expect(adminResponse.status).toBe(200);

      // The replay transaction has read the live session and is now blocked on
      // the event rows, so its repeatable-read snapshot predates recovery.
      const deadline = Date.now() + 10_000;
      for (;;) {
        const blocked = await control.query<{ count: number }>(
          `select count(*)::int as count
             from pg_stat_activity
            where datname = current_database()
              and pid <> pg_backend_pid()
              and state = 'active'
              and wait_event_type = 'Lock'
              and query ilike '%from "events"%'`,
        );
        if ((blocked.rows[0]?.count ?? 0) > 0) {
          break;
        }
        if (Date.now() >= deadline) {
          throw new Error('event replay did not block on the events table lock');
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      await recoverAccountAccess(testDatabase.db, config.bootstrapTtlMs, {
        loginName: 'sutrasky',
      });

      await control.query(
        `insert into events (type, source, payload)
         values ('task.progress', 'test', $1::jsonb)`,
        [
          JSON.stringify({
            ticketId: 'ticket-replay',
            text: marker,
            at: new Date().toISOString(),
          }),
        ],
      );
      await control.query('commit');

      const adminResult = await readUntilClose(adminResponse, 3000);
      expect(adminResult.closed).toBe(true);
      expect(adminResult.text).not.toContain(marker);

      const memberResponse = await fetch(`${baseUrl}/api/v1/events`, {
        headers: { cookie: memberCookie, accept: 'text/event-stream' },
      });
      expect(memberResponse.status).toBe(200);
      const memberText = await readUntilContains(memberResponse, marker, 5000);
      expect(memberText).toContain(marker);
      await memberResponse.body?.cancel().catch(() => undefined);
    } finally {
      await control.query('rollback').catch(() => undefined);
      await control.end();
    }
  }, 60_000);
});
