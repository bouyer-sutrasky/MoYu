import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { and, eq, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  artifacts,
  authChallenges,
  bootstrapCodes,
  findAccountByLoginName,
  migrateAccounts,
  owners,
  passkeyCredentials,
  repositories,
  sessions as sessionRows,
  type Owner,
  type Repository,
} from '@moyu/db';

import { buildApp } from '../../src/app';
import {
  createBootstrapCode,
  recoverAccountAccess,
  resolveBootstrapToken,
} from '../../src/auth/bootstrap';
import { hashSecret, normalizeBootstrapCode } from '../../src/auth/crypto';
import { AUTH_STATE_LOCK_KEY } from '../../src/auth/locks';
import { loadConfig, type ApiConfig } from '../../src/config';
import { cookiePair, createTestDatabase, type TestDatabase } from './helpers';
import {
  buildRegistrationResponse,
  generatePasskeyMaterial,
  seedPasskey,
  signAssertion,
  type SeededPasskey,
} from './webauthn';

interface LoginResult {
  status: number;
  cookie: string;
  body: Record<string, unknown>;
}

describe('stage 1 fixed accounts, login policy and administrator unlock', () => {
  let testDatabase: TestDatabase;
  let app: FastifyInstance;
  let config: ApiConfig;
  let storageDir: string;
  let admin: Owner;
  let member: Owner;
  let repository: Repository;
  let adminPasskey: SeededPasskey;
  let memberPasskey: SeededPasskey;

  beforeAll(async () => {
    testDatabase = await createTestDatabase();
    await migrateAccounts(testDatabase.db);
    storageDir = await mkdtemp(path.join(tmpdir(), 'moyu-stage1-'));
    config = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'fatal',
      DATABASE_URL: testDatabase.url,
      WEBAUTHN_ORIGIN: 'https://moyu.sutrasky.com',
      WEBAUTHN_RP_ID: 'moyu.sutrasky.com',
      AUTH_COOKIE_SECURE: 'true',
      AUTH_ACCOUNTS_ENABLED: 'true',
      ARTIFACT_STORAGE_DIR: storageDir,
      WEB_DIST_DIR: '/nonexistent-web-build',
    });
    app = buildApp({ config, database: testDatabase.db });
    await app.ready();

    const resolvedAdmin = await findAccountByLoginName(testDatabase.db, 'sutrasky');
    const resolvedMember = await findAccountByLoginName(testDatabase.db, 'Xero-Blip');
    if (!resolvedAdmin || !resolvedMember) {
      throw new Error('fixed accounts were not seeded');
    }
    admin = resolvedAdmin;
    member = resolvedMember;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await testDatabase?.drop();
    if (storageDir) {
      await rm(storageDir, { recursive: true, force: true });
    }
  });

  async function loginByName(loginName: string, target = app): Promise<LoginResult> {
    const response = await target.inject({
      method: 'POST',
      url: '/api/v1/auth/accounts/login',
      payload: { loginName },
    });
    return {
      status: response.statusCode,
      cookie: cookiePair(response.headers['set-cookie']),
      body: response.json(),
    };
  }

  async function me(cookie: string, target = app) {
    return target.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } });
  }

  async function waitForAdvisoryWaiter(control: Client): Promise<void> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const result = await control.query<{ blocked: number }>(
        `select count(*)::int as blocked
           from pg_locks
          where not granted
            and locktype = 'advisory'
            and database = (select oid from pg_database where datname = current_database())`,
      );
      if ((result.rows[0]?.blocked ?? 0) > 0) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new Error('timed out waiting for a login blocked on the auth-state lock');
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async function challengeRow(ceremonyId: string) {
    const [row] = await testDatabase.db
      .select()
      .from(authChallenges)
      .where(eq(authChallenges.id, ceremonyId));
    if (!row) {
      throw new Error('challenge row not found');
    }
    return row;
  }

  it('seeds the state and lets fixed accounts sign in by name', async () => {
    const state = await app.inject({ method: 'GET', url: '/api/v1/auth/state' });
    expect(state.statusCode).toBe(200);
    expect(state.json().data).toMatchObject({
      initialized: true,
      activeCredentialCount: 0,
      setupOpen: true,
      recoveryOpen: false,
      accountsEnabled: true,
    });

    const signedIn = await loginByName('  SUTRASKY ');
    expect(signedIn.status).toBe(200);
    expect(signedIn.body.data).toMatchObject({
      status: 'signed_in',
      me: {
        owner: {
          loginName: 'sutrasky',
          role: 'admin',
          status: 'active',
        },
        session: { authMethod: 'name' },
        adminUnlocked: false,
        adminUnlockable: false,
      },
    });

    const memberLogin = await loginByName('xero-blip');
    expect(memberLogin.status).toBe(200);
    expect(memberLogin.body.data).toMatchObject({
      status: 'signed_in',
      me: { owner: { displayName: 'Xero-Blip', role: 'member' } },
    });

    const unknown = await loginByName('Someone-Else');
    expect(unknown.status).toBe(401);
    expect(unknown.cookie).toBe('');
  });

  it('rejects disabled accounts and blocks their live access', async () => {
    const login = await loginByName('Xero-Blip');
    expect(login.status).toBe(200);

    await testDatabase.db
      .update(owners)
      .set({ status: 'disabled' })
      .where(eq(owners.id, member.id));

    const blocked = await loginByName('Xero-Blip');
    expect(blocked.status).toBe(401);
    const existing = await me(login.cookie);
    expect(existing.statusCode).toBe(401);

    await testDatabase.db.update(owners).set({ status: 'active' }).where(eq(owners.id, member.id));
  });

  it('keeps multi-account login closed when the stage-1 gate is off', async () => {
    const gatedConfig = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'fatal',
      DATABASE_URL: testDatabase.url,
      WEBAUTHN_ORIGIN: 'https://moyu.sutrasky.com',
      WEBAUTHN_RP_ID: 'moyu.sutrasky.com',
      AUTH_COOKIE_SECURE: 'true',
      WEB_DIST_DIR: '/nonexistent-web-build',
    });
    const gatedApp = buildApp({ config: gatedConfig, database: testDatabase.db });
    await gatedApp.ready();
    try {
      const memberLogin = await loginByName('Xero-Blip', gatedApp);
      expect(memberLogin.status).toBe(401);
      const adminLogin = await loginByName('sutrasky', gatedApp);
      expect(adminLogin.status).toBe(200);
    } finally {
      await gatedApp.close();
    }
  });

  it('lets all five fixed accounts sign in by name', async () => {
    for (const loginName of ['sutrasky', 'Xero-Blip', 'IceLindesy666', 'Rikkanary', 'okarinQAQ']) {
      const login = await loginByName(loginName);
      expect(login.status, loginName).toBe(200);
      expect(login.body.data).toMatchObject({
        status: 'signed_in',
        me: { owner: { loginName } },
      });
    }
  });

  it('requires a binding code before the first passkey on an account', async () => {
    const login = await loginByName('Xero-Blip');
    const options = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/registration/options',
      headers: { cookie: login.cookie },
      payload: {},
    });
    expect(options.statusCode).toBe(409);
    expect(options.json().error.message).toContain('binding code');

    const anonymous = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/registration/options',
      payload: {},
    });
    expect(anonymous.statusCode).toBe(401);
  });

  it('issues account-bound enrollment and initial binding codes', async () => {
    const enrollment = await createBootstrapCode(testDatabase.db, config.bootstrapTtlMs, {
      loginName: 'IceLindesy666',
    });
    expect(enrollment.purpose).toBe('enrollment');
    expect(enrollment.account.loginName).toBe('IceLindesy666');

    const exchange = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/bootstrap/exchange',
      payload: { code: enrollment.code.toLowerCase() },
    });
    expect(exchange.statusCode).toBe(200);
    expect(exchange.json().data).toMatchObject({
      purpose: 'enrollment',
      account: { loginName: 'IceLindesy666', role: 'member' },
    });
    const bootstrapCookie = cookiePair(exchange.headers['set-cookie']);
    expect(bootstrapCookie).toMatch(/^__Host-moyu_bootstrap=/);

    const options = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/registration/options',
      headers: { cookie: bootstrapCookie },
      payload: { label: 'Enrollment key' },
    });
    expect(options.statusCode).toBe(200);
    const ceremony = await challengeRow(options.json().data.ceremonyId as string);
    expect(ceremony).toMatchObject({
      kind: 'registration',
      purpose: 'registration',
      ownerId: enrollment.account.id,
    });

    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/bootstrap/exchange',
      payload: { code: enrollment.code },
    });
    expect(replay.statusCode).toBe(401);

    const initial = await createBootstrapCode(testDatabase.db, config.bootstrapTtlMs);
    expect(initial.purpose).toBe('initial');
    expect(initial.account.role).toBe('admin');
  });

  it('guards administrator settings and binds unlock to account, session and purpose', async () => {
    adminPasskey = await seedPasskey(testDatabase.db, admin.id, 'Admin key');
    memberPasskey = await seedPasskey(testDatabase.db, member.id, 'Member key');

    const [seededRepository] = await testDatabase.db
      .insert(repositories)
      .values({
        ownerId: admin.id,
        fullName: `bouyer-sutrasky/stage1-${randomUUID()}`,
        defaultBranch: 'main',
        status: 'active',
      })
      .returning();
    if (!seededRepository) {
      throw new Error('repository seed failed');
    }
    repository = seededRepository;

    const login = await loginByName('sutrasky');
    const current = await me(login.cookie);
    expect(current.json().data.adminUnlockable).toBe(true);
    const sessionId = current.json().data.session.id as string;

    const settingsUrl = `/api/v1/repositories/${repository.id}/superagent/state`;
    const locked = await app.inject({
      method: 'GET',
      url: settingsUrl,
      headers: { cookie: login.cookie },
    });
    expect(locked.statusCode).toBe(403);
    expect(locked.json().error.message).toContain('Unlock');

    const unlockOptions = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/unlock/options',
      headers: { cookie: login.cookie },
      payload: {},
    });
    expect(unlockOptions.statusCode).toBe(200);
    const unlockCeremonyId = unlockOptions.json().data.ceremonyId as string;
    const unlockCeremony = await challengeRow(unlockCeremonyId);
    expect(unlockCeremony).toMatchObject({
      kind: 'authentication',
      purpose: 'admin_unlock',
      ownerId: admin.id,
    });
    expect(unlockCeremony.context.sessionId).toBe(sessionId);

    // A login ceremony and an unlock ceremony are not interchangeable.
    const wrongPurpose = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login/verify',
      payload: {
        ceremonyId: unlockCeremonyId,
        response: signAssertion(config, {
          challenge: unlockCeremony.challenge,
          passkey: adminPasskey,
        }),
      },
    });
    expect(wrongPurpose.statusCode).toBe(409);

    // A challenge issued for one session cannot unlock another.
    const secondLogin = await loginByName('sutrasky');
    const crossSession = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/unlock/verify',
      headers: { cookie: secondLogin.cookie },
      payload: {
        ceremonyId: unlockCeremonyId,
        response: signAssertion(config, {
          challenge: unlockCeremony.challenge,
          passkey: adminPasskey,
        }),
      },
    });
    expect(crossSession.statusCode).toBe(401);

    // Another account's credential cannot satisfy the administrator ceremony.
    const freshOptions = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/unlock/options',
      headers: { cookie: login.cookie },
      payload: {},
    });
    const freshCeremonyId = freshOptions.json().data.ceremonyId as string;
    const freshCeremony = await challengeRow(freshCeremonyId);
    const foreignCredential = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/unlock/verify',
      headers: { cookie: login.cookie },
      payload: {
        ceremonyId: freshCeremonyId,
        response: signAssertion(config, {
          challenge: freshCeremony.challenge,
          passkey: memberPasskey,
        }),
      },
    });
    expect(foreignCredential.statusCode).toBe(401);

    const memberLogin = await loginByName('Xero-Blip');
    const memberSettings = await app.inject({
      method: 'GET',
      url: settingsUrl,
      headers: { cookie: memberLogin.cookie },
    });
    expect(memberSettings.statusCode).toBe(403);
    const memberUnlock = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/unlock/options',
      headers: { cookie: memberLogin.cookie },
      payload: {},
    });
    expect(memberUnlock.statusCode).toBe(403);
  });

  it('rejects a credential revocation whose administrator unlock was cleared in flight', async () => {
    const extra = await seedPasskey(testDatabase.db, admin.id, 'In-flight revocation key');
    const login = await loginByName('sutrasky');
    const current = await me(login.cookie);
    const sessionId = current.json().data.session.id as string;

    const options = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/unlock/options',
      headers: { cookie: login.cookie },
      payload: {},
    });
    const ceremonyId = options.json().data.ceremonyId as string;
    const ceremony = await challengeRow(ceremonyId);
    const unlocked = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/unlock/verify',
      headers: { cookie: login.cookie },
      payload: {
        ceremonyId,
        response: signAssertion(config, { challenge: ceremony.challenge, passkey: adminPasskey }),
      },
    });
    expect(unlocked.statusCode).toBe(200);

    const control = new Client({ connectionString: testDatabase.url });
    await control.connect();
    try {
      await control.query('begin');
      await control.query('select pg_advisory_xact_lock($1::bigint)', [AUTH_STATE_LOCK_KEY]);

      // The route's pre-handler sees an unlocked session, then blocks on the
      // same lock used by credential writes. Clearing the unlock while it waits
      // must make the final in-transaction check reject the write.
      const pending = app.inject({
        method: 'DELETE',
        url: `/api/v1/auth/credentials/${extra.credential.id}`,
        headers: { cookie: login.cookie },
      });
      await waitForAdvisoryWaiter(control);
      await control.query('update sessions set admin_unlocked_at = null where id = $1', [
        sessionId,
      ]);
      await control.query('commit');

      const response = await pending;
      expect(response.statusCode).toBe(403);
    } finally {
      await control.query('rollback').catch(() => undefined);
      await control.end();
    }

    const [stored] = await testDatabase.db
      .select()
      .from(passkeyCredentials)
      .where(eq(passkeyCredentials.id, extra.credential.id));
    expect(stored?.revokedAt).toBeNull();
    const activeSessions = await testDatabase.db
      .select()
      .from(sessionRows)
      .where(and(eq(sessionRows.ownerId, admin.id), isNull(sessionRows.revokedAt)));
    expect(activeSessions.some((row) => row.id === sessionId)).toBe(true);
  });

  it('unlocks administrator settings with the administrator passkey only for that session', async () => {
    const login = await loginByName('sutrasky');
    const options = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/unlock/options',
      headers: { cookie: login.cookie },
      payload: {},
    });
    const ceremonyId = options.json().data.ceremonyId as string;
    const ceremony = await challengeRow(ceremonyId);

    const verified = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/unlock/verify',
      headers: { cookie: login.cookie },
      payload: {
        ceremonyId,
        response: signAssertion(config, { challenge: ceremony.challenge, passkey: adminPasskey }),
      },
    });
    expect(verified.statusCode).toBe(200);
    expect(verified.json().data).toMatchObject({ unlocked: true, me: { adminUnlocked: true } });

    const unlockedSettings = await app.inject({
      method: 'GET',
      url: `/api/v1/repositories/${repository.id}/superagent/state`,
      headers: { cookie: login.cookie },
    });
    // The supervisor is intentionally unconfigured; passing the guard means the
    // route reached its dependency check instead of returning 403.
    expect(unlockedSettings.statusCode).toBe(503);

    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/unlock/verify',
      headers: { cookie: login.cookie },
      payload: {
        ceremonyId,
        response: signAssertion(config, { challenge: ceremony.challenge, passkey: adminPasskey }),
      },
    });
    expect(replay.statusCode).toBe(409);

    const locked = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/lock',
      headers: { cookie: login.cookie },
      payload: {},
    });
    expect(locked.statusCode).toBe(200);
    const relocked = await app.inject({
      method: 'GET',
      url: `/api/v1/repositories/${repository.id}/superagent/state`,
      headers: { cookie: login.cookie },
    });
    expect(relocked.statusCode).toBe(403);
  });

  it('requires an administrator unlock before adding or revoking administrator passkeys', async () => {
    const secondAdmin = await seedPasskey(testDatabase.db, admin.id, 'Admin second key');
    const login = await loginByName('sutrasky');
    const current = await me(login.cookie);
    expect(current.json().data.adminUnlocked).toBe(false);

    const lockedOptions = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/registration/options',
      headers: { cookie: login.cookie },
      payload: {},
    });
    expect(lockedOptions.statusCode).toBe(403);
    expect(lockedOptions.json().error.message).toContain('Unlock');

    const lockedRevoke = await app.inject({
      method: 'DELETE',
      url: `/api/v1/auth/credentials/${secondAdmin.credential.id}`,
      headers: { cookie: login.cookie },
    });
    expect(lockedRevoke.statusCode).toBe(403);

    const options = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/unlock/options',
      headers: { cookie: login.cookie },
      payload: {},
    });
    const ceremonyId = options.json().data.ceremonyId as string;
    const ceremony = await challengeRow(ceremonyId);
    const unlocked = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/unlock/verify',
      headers: { cookie: login.cookie },
      payload: {
        ceremonyId,
        response: signAssertion(config, { challenge: ceremony.challenge, passkey: adminPasskey }),
      },
    });
    expect(unlocked.statusCode).toBe(200);

    const allowedOptions = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/registration/options',
      headers: { cookie: login.cookie },
      payload: { label: 'Admin third key' },
    });
    expect(allowedOptions.statusCode).toBe(200);

    const allowedRevoke = await app.inject({
      method: 'DELETE',
      url: `/api/v1/auth/credentials/${secondAdmin.credential.id}`,
      headers: { cookie: login.cookie },
    });
    expect(allowedRevoke.statusCode).toBe(200);
    const relocked = await app.inject({
      method: 'GET',
      url: `/api/v1/repositories/${repository.id}/superagent/state`,
      headers: { cookie: login.cookie },
    });
    expect(relocked.statusCode).toBe(403);
  });

  it('enforces login verification and revokes name-only sessions', async () => {
    const login = await loginByName('Xero-Blip');
    const enable = await app.inject({
      method: 'PUT',
      url: '/api/v1/auth/account/verification',
      headers: { cookie: login.cookie },
      payload: { required: true },
    });
    expect(enable.statusCode).toBe(200);
    expect(enable.json().data).toMatchObject({
      loginVerificationRequired: true,
      signedOut: true,
    });
    expect(enable.json().data.sessionsRevoked).toBeGreaterThanOrEqual(1);

    const revoked = await me(login.cookie);
    expect(revoked.statusCode).toBe(401);

    const challenged = await loginByName('Xero-Blip');
    expect(challenged.status).toBe(200);
    expect(challenged.body.data).toMatchObject({
      status: 'passkey_required',
      account: { loginName: 'Xero-Blip' },
    });
    const ceremonyId = (challenged.body.data as { ceremonyId: string }).ceremonyId;
    const ceremony = await challengeRow(ceremonyId);
    expect(ceremony).toMatchObject({
      kind: 'authentication',
      purpose: 'login',
      ownerId: member.id,
    });

    const garbage = {
      id: 'unknown-credential',
      rawId: 'unknown-credential',
      type: 'public-key',
      response: { clientDataJSON: 'AA', authenticatorData: 'AA', signature: 'AA' },
      clientExtensionResults: {},
    };
    const failed = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/accounts/login/verify',
      payload: { ceremonyId, response: garbage },
    });
    expect(failed.statusCode).toBe(401);
    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/accounts/login/verify',
      payload: { ceremonyId, response: garbage },
    });
    expect(replay.statusCode).toBe(409);

    const secondAttempt = await loginByName('Xero-Blip');
    const secondCeremonyId = (secondAttempt.body.data as { ceremonyId: string }).ceremonyId;
    const secondCeremony = await challengeRow(secondCeremonyId);
    const passkeyLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/accounts/login/verify',
      payload: {
        ceremonyId: secondCeremonyId,
        response: signAssertion(config, {
          challenge: secondCeremony.challenge,
          passkey: memberPasskey,
        }),
      },
    });
    expect(passkeyLogin.statusCode).toBe(200);
    expect(passkeyLogin.json().data.me.session.authMethod).toBe('passkey');
    const passkeyCookie = cookiePair(passkeyLogin.headers['set-cookie']);

    const disable = await app.inject({
      method: 'PUT',
      url: '/api/v1/auth/account/verification',
      headers: { cookie: passkeyCookie },
      payload: { required: false },
    });
    expect(disable.statusCode).toBe(200);
    expect(disable.json().data.loginVerificationRequired).toBe(false);

    const nameOnly = await loginByName('Xero-Blip');
    expect(nameOnly.body.data).toMatchObject({ status: 'signed_in' });
  });

  it('rechecks the login policy inside the name-session transaction', async () => {
    await testDatabase.db
      .update(owners)
      .set({ loginVerificationRequired: false })
      .where(eq(owners.id, member.id));
    const [before] = await testDatabase.db
      .select({ count: sql<number>`count(*)::int` })
      .from(sessionRows)
      .where(and(eq(sessionRows.ownerId, member.id), eq(sessionRows.authMethod, 'name')));
    const nameSessionsBefore = before?.count ?? 0;

    const control = new Client({ connectionString: testDatabase.url });
    await control.connect();
    try {
      await control.query('begin');
      await control.query('select pg_advisory_xact_lock($1::bigint)', [AUTH_STATE_LOCK_KEY]);
      await control.query('update owners set login_verification_required = true where id = $1', [
        member.id,
      ]);

      const pending = app.inject({
        method: 'POST',
        url: '/api/v1/auth/accounts/login',
        payload: { loginName: 'Xero-Blip' },
      });
      await waitForAdvisoryWaiter(control);
      await control.query('commit');

      const response = await pending;
      expect(response.statusCode).toBe(200);
      expect(response.json().data.status).toBe('passkey_required');
    } finally {
      await control.query('rollback').catch(() => undefined);
      await control.end();
      await testDatabase.db
        .update(owners)
        .set({ loginVerificationRequired: false })
        .where(eq(owners.id, member.id));
    }

    const [after] = await testDatabase.db
      .select({ count: sql<number>`count(*)::int` })
      .from(sessionRows)
      .where(and(eq(sessionRows.ownerId, member.id), eq(sessionRows.authMethod, 'name')));
    expect(after?.count ?? 0).toBe(nameSessionsBefore);
  });

  it('scopes binding-code invalidation to the target account', async () => {
    const iceCode = await createBootstrapCode(testDatabase.db, config.bootstrapTtlMs, {
      loginName: 'IceLindesy666',
    });
    const okarinCode = await createBootstrapCode(testDatabase.db, config.bootstrapTtlMs, {
      loginName: 'okarinQAQ',
    });

    const firstExchange = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/bootstrap/exchange',
      payload: { code: iceCode.code },
    });
    expect(firstExchange.statusCode).toBe(200);
    expect(firstExchange.json().data.account.loginName).toBe('IceLindesy666');

    const secondExchange = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/bootstrap/exchange',
      payload: { code: okarinCode.code },
    });
    expect(secondExchange.statusCode).toBe(200);
    expect(secondExchange.json().data.account.loginName).toBe('okarinQAQ');
  });

  it('recovers a lost passkey through an account-directed revocation and new code', async () => {
    const target = await findAccountByLoginName(testDatabase.db, 'Rikkanary');
    if (!target) {
      throw new Error('Rikkanary account missing');
    }
    await seedPasskey(testDatabase.db, target.id, 'Lost Rikkanary key');
    const login = await loginByName('Rikkanary');
    expect(login.status).toBe(200);
    const session = (await me(login.cookie)).json().data.session.id as string;

    const recovered = await recoverAccountAccess(testDatabase.db, config.bootstrapTtlMs, {
      loginName: 'Rikkanary',
    });
    expect(recovered.code.purpose).toBe('recovery');
    expect(recovered.revokedCredentialIds.length).toBeGreaterThanOrEqual(1);
    expect(recovered.revokedSessionIds).toContain(session);
    expect((await me(login.cookie)).statusCode).toBe(401);

    const exchange = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/bootstrap/exchange',
      payload: { code: recovered.code.code },
    });
    expect(exchange.statusCode).toBe(200);
    expect(exchange.json().data).toMatchObject({
      purpose: 'recovery',
      account: { loginName: 'Rikkanary' },
    });
  });

  it('rejects a binding-code exchange that loses the race with reissue', async () => {
    const target = await findAccountByLoginName(testDatabase.db, 'okarinQAQ');
    if (!target) {
      throw new Error('okarinQAQ account missing');
    }
    const code = await createBootstrapCode(testDatabase.db, config.bootstrapTtlMs, {
      loginName: 'okarinQAQ',
    });
    const [codeRow] = await testDatabase.db
      .select()
      .from(bootstrapCodes)
      .where(eq(bootstrapCodes.codeHash, hashSecret(normalizeBootstrapCode(code.code))));
    if (!codeRow) {
      throw new Error('binding code row missing');
    }

    const control = new Client({ connectionString: testDatabase.url });
    await control.connect();
    let exchangeStatus = 0;
    try {
      await control.query('begin');
      await control.query('select pg_advisory_xact_lock($1::bigint)', [AUTH_STATE_LOCK_KEY]);
      const pending = app.inject({
        method: 'POST',
        url: '/api/v1/auth/bootstrap/exchange',
        payload: { code: code.code },
      });
      await waitForAdvisoryWaiter(control);
      // Simulate a reissue/recovery that invalidates the code while the
      // exchange is waiting for the lock.
      await control.query('update bootstrap_codes set expires_at = now() where id = $1', [
        codeRow.id,
      ]);
      await control.query('commit');
      const response = await pending;
      exchangeStatus = response.statusCode;
    } finally {
      await control.query('rollback').catch(() => undefined);
      await control.end();
    }
    expect(exchangeStatus).toBe(401);
    const [after] = await testDatabase.db
      .select()
      .from(bootstrapCodes)
      .where(eq(bootstrapCodes.id, codeRow.id));
    expect(after?.tokenHash).toBeNull();
    expect(after?.consumedAt).toBeNull();
    expect(await resolveBootstrapToken(testDatabase.db, 'unused-token')).toBeNull();
  });

  it('rejects an exchange whose code expires while it waits for the lock', async () => {
    const code = await createBootstrapCode(testDatabase.db, 300, { loginName: 'okarinQAQ' });
    const [codeRow] = await testDatabase.db
      .select()
      .from(bootstrapCodes)
      .where(eq(bootstrapCodes.codeHash, hashSecret(normalizeBootstrapCode(code.code))));
    if (!codeRow) {
      throw new Error('binding code row missing');
    }

    const control = new Client({ connectionString: testDatabase.url });
    await control.connect();
    let status = 0;
    try {
      await control.query('begin');
      await control.query('select pg_advisory_xact_lock($1::bigint)', [AUTH_STATE_LOCK_KEY]);
      const pending = app.inject({
        method: 'POST',
        url: '/api/v1/auth/bootstrap/exchange',
        payload: { code: code.code },
      });
      await waitForAdvisoryWaiter(control);
      // The transaction started before the TTL; PostgreSQL now() would still be
      // that start time. The wall-clock check must reject after the wait.
      await new Promise((resolve) => setTimeout(resolve, 500));
      await control.query('commit');
      status = (await pending).statusCode;
    } finally {
      await control.query('rollback').catch(() => undefined);
      await control.end();
    }

    expect(status).toBe(401);
    const [after] = await testDatabase.db
      .select()
      .from(bootstrapCodes)
      .where(eq(bootstrapCodes.id, codeRow.id));
    expect(after?.tokenHash).toBeNull();
    expect(after?.consumedAt).toBeNull();
  });

  it('checks expiry with wall time after the lock, not earlier transaction time', async () => {
    const code = await createBootstrapCode(testDatabase.db, 5_000, { loginName: 'okarinQAQ' });
    const [codeRow] = await testDatabase.db
      .select()
      .from(bootstrapCodes)
      .where(eq(bootstrapCodes.codeHash, hashSecret(normalizeBootstrapCode(code.code))));
    if (!codeRow) {
      throw new Error('binding code row missing');
    }

    const early = new Client({ connectionString: testDatabase.url });
    const invalidator = new Client({ connectionString: testDatabase.url });
    await early.connect();
    await invalidator.connect();
    try {
      // `early` starts its transaction first, so its now() is before the
      // invalidation. `invalidator` acquires the lock later and expires the
      // code. The predicate must use the post-lock wall clock.
      await early.query('begin');
      await new Promise((resolve) => setTimeout(resolve, 50));
      await invalidator.query('begin');
      await invalidator.query('select pg_advisory_xact_lock($1::bigint)', [AUTH_STATE_LOCK_KEY]);
      await invalidator.query(
        'update bootstrap_codes set expires_at = clock_timestamp() where id = $1',
        [codeRow.id],
      );
      await invalidator.query('commit');

      await early.query('select pg_advisory_xact_lock($1::bigint)', [AUTH_STATE_LOCK_KEY]);
      const result = await early.query<{ transaction_now: boolean; wall_now: boolean }>(
        `select (expires_at > now()) as transaction_now,
                (expires_at > clock_timestamp()) as wall_now
           from bootstrap_codes where id = $1`,
        [codeRow.id],
      );
      expect(result.rows[0]?.transaction_now).toBe(true);
      expect(result.rows[0]?.wall_now).toBe(false);
    } finally {
      await early.query('rollback').catch(() => undefined);
      await early.end();
      await invalidator.end();
    }
  });

  it('rejects a binding registration whose token was reissued while verification ran', async () => {
    const target = await findAccountByLoginName(testDatabase.db, 'IceLindesy666');
    if (!target) {
      throw new Error('IceLindesy666 account missing');
    }
    const before = await testDatabase.db
      .select()
      .from(passkeyCredentials)
      .where(eq(passkeyCredentials.ownerId, target.id));
    expect(before).toHaveLength(0);

    const firstCode = await createBootstrapCode(testDatabase.db, config.bootstrapTtlMs, {
      loginName: 'IceLindesy666',
    });
    const exchange = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/bootstrap/exchange',
      payload: { code: firstCode.code },
    });
    expect(exchange.statusCode).toBe(200);
    const bootstrapCookie = cookiePair(exchange.headers['set-cookie']);
    const options = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/registration/options',
      headers: { cookie: bootstrapCookie },
      payload: { label: 'Stale token key' },
    });
    expect(options.statusCode).toBe(200);
    const staleChallenge = await challengeRow(options.json().data.ceremonyId as string);
    const staleMaterial = generatePasskeyMaterial();

    // Hold the auth-state lock so the request passes its pre-check and WebAuthn
    // verification, then blocks before the write transaction. Invalidating the
    // token while it waits must make the final transactional check reject.
    const rawBootstrapToken = bootstrapCookie.slice(bootstrapCookie.indexOf('=') + 1);
    const control = new Client({ connectionString: testDatabase.url });
    await control.connect();
    let staleVerify: Awaited<ReturnType<typeof app.inject>>;
    try {
      await control.query('begin');
      await control.query('select pg_advisory_xact_lock($1::bigint)', [AUTH_STATE_LOCK_KEY]);

      const pending = app.inject({
        method: 'POST',
        url: '/api/v1/auth/registration/verify',
        headers: { cookie: bootstrapCookie },
        payload: {
          ceremonyId: staleChallenge.id,
          response: buildRegistrationResponse(config, {
            challenge: staleChallenge.challenge,
            cosePublicKey: staleMaterial.cosePublicKey,
            credentialId: staleMaterial.credentialId,
          }),
        },
      });
      await waitForAdvisoryWaiter(control);
      await control.query(
        'update bootstrap_codes set token_expires_at = now() where token_hash = $1',
        [hashSecret(rawBootstrapToken)],
      );
      await control.query('commit');
      staleVerify = await pending;
    } finally {
      await control.query('rollback').catch(() => undefined);
      await control.end();
    }
    expect(staleVerify.statusCode).toBe(401);
    expect(staleVerify.json().error.message).toContain('no longer valid');
    const afterStale = await testDatabase.db
      .select()
      .from(passkeyCredentials)
      .where(eq(passkeyCredentials.ownerId, target.id));
    expect(afterStale).toHaveLength(0);

    // A genuinely reissued code still works, proving the stale rejection came
    // from the transactional token check rather than broken WebAuthn verification.
    const replacement = await createBootstrapCode(testDatabase.db, config.bootstrapTtlMs, {
      loginName: 'IceLindesy666',
    });
    expect(replacement.code).not.toBe(firstCode.code);
    const replacementExchange = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/bootstrap/exchange',
      payload: { code: replacement.code },
    });
    expect(replacementExchange.statusCode).toBe(200);
    const replacementCookie = cookiePair(replacementExchange.headers['set-cookie']);
    const replacementOptions = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/registration/options',
      headers: { cookie: replacementCookie },
      payload: { label: 'Replacement key' },
    });
    expect(replacementOptions.statusCode).toBe(200);
    const replacementChallenge = await challengeRow(
      replacementOptions.json().data.ceremonyId as string,
    );
    const material = generatePasskeyMaterial();
    const success = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/registration/verify',
      headers: { cookie: replacementCookie },
      payload: {
        ceremonyId: replacementChallenge.id,
        response: buildRegistrationResponse(config, {
          challenge: replacementChallenge.challenge,
          cosePublicKey: material.cosePublicKey,
          credentialId: material.credentialId,
        }),
      },
    });
    expect(success.statusCode).toBe(200);
    const afterSuccess = await testDatabase.db
      .select()
      .from(passkeyCredentials)
      .where(eq(passkeyCredentials.ownerId, target.id));
    expect(afterSuccess).toHaveLength(1);
  });

  it('rejects disabling verification after recovery revokes the session and passkey', async () => {
    await testDatabase.db
      .update(owners)
      .set({ loginVerificationRequired: true })
      .where(eq(owners.id, member.id));
    const challenged = await loginByName('Xero-Blip');
    const ceremonyId = (challenged.body.data as { ceremonyId: string }).ceremonyId;
    const ceremony = await challengeRow(ceremonyId);
    const passkeyLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/accounts/login/verify',
      payload: {
        ceremonyId,
        response: signAssertion(config, {
          challenge: ceremony.challenge,
          passkey: memberPasskey,
        }),
      },
    });
    expect(passkeyLogin.statusCode).toBe(200);
    const passkeyCookie = cookiePair(passkeyLogin.headers['set-cookie']);

    const control = new Client({ connectionString: testDatabase.url });
    await control.connect();
    let disableStatus = 0;
    try {
      await control.query('begin');
      await control.query('select pg_advisory_xact_lock($1::bigint)', [AUTH_STATE_LOCK_KEY]);
      const pending = app.inject({
        method: 'PUT',
        url: '/api/v1/auth/account/verification',
        headers: { cookie: passkeyCookie },
        payload: { required: false },
      });
      await waitForAdvisoryWaiter(control);
      // Simulate auth:recover committing while the disable request waits.
      await control.query(
        'update passkey_credentials set revoked_at = now() where owner_id = $1 and revoked_at is null',
        [member.id],
      );
      await control.query('update sessions set revoked_at = now() where owner_id = $1', [
        member.id,
      ]);
      await control.query('commit');
      const response = await pending;
      disableStatus = response.statusCode;
    } finally {
      await control.query('rollback').catch(() => undefined);
      await control.end();
    }

    expect(disableStatus).toBe(401);
    const [ownerRow] = await testDatabase.db.select().from(owners).where(eq(owners.id, member.id));
    expect(ownerRow?.loginVerificationRequired).toBe(true);
  });

  it('revokes sessions and closes protected attachment access immediately', async () => {
    const login = await loginByName('sutrasky');
    const second = await loginByName('sutrasky');
    const current = await me(login.cookie);
    const sessionId = current.json().data.session.id as string;

    const fileName = `stage1-${randomUUID()}.txt`;
    await writeFile(path.join(storageDir, fileName), 'protected stage 1 attachment', 'utf8');
    const [artifact] = await testDatabase.db
      .insert(artifacts)
      .values({
        repositoryId: repository.id,
        type: 'attachment',
        storageKey: fileName,
        mimeType: 'text/plain',
        sizeBytes: 29,
        sha256: 'stage1',
      })
      .returning();
    if (!artifact) {
      throw new Error('artifact seed failed');
    }

    const attachment = await app.inject({
      method: 'GET',
      url: `/api/v1/attachments/${artifact.id}`,
      headers: { cookie: login.cookie },
    });
    expect(attachment.statusCode).toBe(200);
    expect(attachment.body).toBe('protected stage 1 attachment');

    const revoke = await app.inject({
      method: 'DELETE',
      url: `/api/v1/auth/sessions/${sessionId}`,
      headers: { cookie: second.cookie },
    });
    expect(revoke.statusCode).toBe(200);

    const after = await app.inject({
      method: 'GET',
      url: `/api/v1/attachments/${artifact.id}`,
      headers: { cookie: login.cookie },
    });
    expect(after.statusCode).toBe(401);
  });

  it('clears the administrator unlock when the session logs out', async () => {
    const login = await loginByName('sutrasky');
    const options = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/unlock/options',
      headers: { cookie: login.cookie },
      payload: {},
    });
    const ceremonyId = options.json().data.ceremonyId as string;
    const ceremony = await challengeRow(ceremonyId);
    const verified = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/admin/unlock/verify',
      headers: { cookie: login.cookie },
      payload: {
        ceremonyId,
        response: signAssertion(config, { challenge: ceremony.challenge, passkey: adminPasskey }),
      },
    });
    expect(verified.statusCode).toBe(200);
    const sessionId = verified.json().data.me.session.id as string;

    const logout = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie: login.cookie },
      payload: {},
    });
    expect(logout.statusCode).toBe(200);
    expect((await me(login.cookie)).statusCode).toBe(401);

    const [row] = await testDatabase.db
      .select()
      .from(sessionRows)
      .where(eq(sessionRows.id, sessionId));
    expect(row?.revokedAt).not.toBeNull();
    expect(row?.adminUnlockedAt).toBeNull();
  });

  it('keeps the administrator identity and repository ownership addressable', async () => {
    const [row] = await testDatabase.db.select().from(owners).where(eq(owners.id, admin.id));
    expect(row?.loginName).toBe('sutrasky');
    expect(row?.role).toBe('admin');
    expect(repository.ownerId).toBe(admin.id);
  });

  it('does not expose credential identifiers through the public auth state', async () => {
    const state = await app.inject({ method: 'GET', url: '/api/v1/auth/state' });
    const body = JSON.stringify(state.json());
    expect(body).not.toContain(adminPasskey.credentialId);
    expect(body).not.toContain(memberPasskey.credentialId);
  });
});
