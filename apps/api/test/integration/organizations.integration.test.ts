import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { and, eq, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  organizationListDataSchema,
  teamActivityDataSchema,
  type OrganizationSummary,
  type TeamActivityData,
} from '@moyu/contracts';
import {
  artifacts,
  conversations,
  ensureDefaultOrganization,
  events,
  migrateAccounts,
  organizationMembers,
  organizationPublications,
  organizations,
  owners,
  repositories,
  sessions,
  taskLinks,
  type Database,
} from '@moyu/db';

import { buildApp } from '../../src/app';
import { hashSecret, randomToken } from '../../src/auth/crypto';
import { sessionCookieName } from '../../src/auth/cookies';
import { loadConfig } from '../../src/config';
import { releaseExpiredBindingClaim, renewBindingClaim } from '../../src/domain/shared-binding';
import { appendEvent } from '../../src/events/append';
import { createTestDatabase, type TestDatabase } from './helpers';

interface Harness {
  app: FastifyInstance;
  database: Database;
  organizationId: string;
  repositoryId: string;
  claimTtlMs: number;
  socksByLogin: Map<string, string>;
  cookiesByLogin: Map<string, string>;
  idsByLogin: Map<string, string>;
}

let testDatabase: TestDatabase;
let harness: Harness;
let ghDir = '';
let modeBridge: Server;
let modeCalls: { authorization: string | undefined; body: string }[] = [];
let supervisor: Server;
let supervisorCalls: string[] = [];
/** When set, the fake supervisor refuses the read-only preflight. */
let supervisorPreflightFailure: { status: number; code: string; message: string } | null = null;
/** When set, `github/switch` resolves only after this promise settles. */
let supervisorSwitchHold: Promise<void> | null = null;
/** Set to hold only the next switch call instead of every call. */
let supervisorSwitchHoldNextOnly = false;
let supervisorSwitchHoldUsed = false;
/** When set, a switch carrying this binding token is refused as superseded. */
let supervisorSupersededToken: string | null = null;
/** When true, the fake supervisor reports the runtime as not yet shared. */
let supervisorStatusPending = false;
/** Marks a preflight call that must have happened before any switch/stop. */
let supervisorPreflightCalls = 0;

function envelope(body: unknown): unknown {
  return (body as { data?: unknown }).data;
}

function writeFakeGh(directory: string): string {
  const path = join(directory, 'gh');
  writeFileSync(
    path,
    `#!/bin/sh
case "$*" in
  *user/repos*) echo '[[{"id":900,"full_name":"acme/widgets","default_branch":"main","private":true,"owner":{"id":501,"login":"acme","type":"Organization"},"permissions":{"admin":true,"push":true}}]]' ;;
  *repos/acme/widgets*) echo '{"id":900,"full_name":"acme/widgets","default_branch":"main","private":true,"owner":{"id":501,"login":"acme","type":"Organization"},"permissions":{"admin":true,"push":true}}' ;;
  *repos/acme/admin-new*) echo '{"id":903,"full_name":"acme/admin-new","default_branch":"main","private":true,"owner":{"id":501,"login":"acme","type":"Organization"},"permissions":{"admin":true,"push":true}}' ;;
  *repos/acme/preflight-target*) echo '{"id":905,"full_name":"acme/preflight-target","default_branch":"main","private":true,"owner":{"id":501,"login":"acme","type":"Organization"},"permissions":{"admin":true,"push":true}}' ;;
  *repos/acme/held-binding*) echo '{"id":906,"full_name":"acme/held-binding","default_branch":"main","private":true,"owner":{"id":501,"login":"acme","type":"Organization"},"permissions":{"admin":true,"push":true}}' ;;
  *repos/acme/unconfirmed*) echo '{"id":907,"full_name":"acme/unconfirmed","default_branch":"main","private":true,"owner":{"id":501,"login":"acme","type":"Organization"},"permissions":{"admin":true,"push":true}}' ;;
  *repos/acme/old-shared*) echo '{"id":908,"full_name":"acme/old-shared","default_branch":"main","private":true,"owner":{"id":501,"login":"acme","type":"Organization"},"permissions":{"admin":true,"push":true}}' ;;
  *repos/acme/dup-binding*) echo '{"id":909,"full_name":"acme/dup-binding","default_branch":"main","private":true,"owner":{"id":501,"login":"acme","type":"Organization"},"permissions":{"admin":true,"push":true}}' ;;
  *repos/acme/new-binding*) echo '{"id":910,"full_name":"acme/new-binding","default_branch":"main","private":true,"owner":{"id":501,"login":"acme","type":"Organization"},"permissions":{"admin":true,"push":true}}' ;;
  *repos/acme/second*) echo '{"id":904,"full_name":"acme/second","default_branch":"main","private":true,"owner":{"id":501,"login":"acme","type":"Organization"},"permissions":{"admin":true,"push":true}}' ;;
  *repos/acme/user-repo*) echo '{"id":901,"full_name":"acme/user-repo","default_branch":"main","private":true,"owner":{"id":777,"login":"acme","type":"User"},"permissions":{"admin":true,"push":true}}' ;;
  *repos/other/widgets*) echo '{"id":902,"full_name":"other/widgets","default_branch":"main","private":true,"owner":{"id":502,"login":"other","type":"Organization"},"permissions":{"admin":true,"push":true}}' ;;
  *) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
esac
`,
  );
  chmodSync(path, 0o755);
  return path;
}

async function createSession(
  database: Database,
  ownerId: string,
  options: { adminUnlocked?: boolean } = {},
): Promise<{ token: string; id: string }> {
  const token = randomToken(32);
  const [session] = await database
    .insert(sessions)
    .values({
      ownerId,
      tokenHash: hashSecret(token),
      authMethod: 'name',
      adminUnlockedAt: options.adminUnlocked ? new Date() : null,
      expiresAt: new Date(Date.now() + 86_400_000),
    })
    .returning();
  if (!session) throw new Error('session insert returned no row');
  return { token, id: session.id };
}

function cookie(key: string, value: string): string {
  return `${key}=${value}`;
}

beforeAll(async () => {
  testDatabase = await createTestDatabase();
  const database = testDatabase.db;
  await migrateAccounts(database);
  const seeded = await ensureDefaultOrganization(database);

  const accounts = await database.select().from(owners);
  const byLogin = new Map(accounts.map((account) => [account.loginName ?? '', account]));
  const admin = byLogin.get('sutrasky');
  const memberA = byLogin.get('Xero-Blip');
  const memberB = byLogin.get('Rikkanary');
  if (!admin || !memberA || !memberB) throw new Error('fixed accounts were not seeded');

  modeCalls = [];
  modeBridge = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    request.on('end', () => {
      modeCalls.push({ authorization: request.headers.authorization, body });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ sharedRepository: true }));
    });
  });
  await new Promise<void>((resolve) => modeBridge.listen(0, '127.0.0.1', resolve));
  const address = modeBridge.address();
  if (!address || typeof address === 'string') throw new Error('mode Bridge failed to listen');

  // A row the binding endpoint adopts in place: same repository row and
  // instance identity, now shared through the organisation.
  const [repository] = await database
    .insert(repositories)
    .values({
      ownerId: admin.id,
      fullName: 'acme/widgets',
      githubRepositoryId: 900,
      defaultBranch: 'main',
      status: 'active',
      bridgeUrl: `http://127.0.0.1:${address.port}`,
      bridgeCredentialRef: 'TEST_BRIDGE_TOKEN',
    })
    .returning();
  if (!repository) throw new Error('repository insert returned no row');

  supervisorCalls = [];
  supervisor = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://supervisor.test');
    supervisorCalls.push(`${request.method} ${url.pathname}`);
    response.setHeader('content-type', 'application/json');
    if (url.pathname.endsWith('/github/status')) {
      response.end(
        JSON.stringify({
          data: {
            mode: 'broker',
            prepared: true,
            current: !supervisorStatusPending,
            brokerReady: !supervisorStatusPending,
            online: true,
          },
        }),
      );
      return;
    }
    if (url.pathname.endsWith('/github/preflight')) {
      supervisorPreflightCalls += 1;
      if (supervisorPreflightFailure) {
        response.writeHead(supervisorPreflightFailure.status, {
          'content-type': 'application/json',
        });
        response.end(
          JSON.stringify({
            error: {
              code: supervisorPreflightFailure.code,
              message: supervisorPreflightFailure.message,
            },
          }),
        );
        return;
      }
      response.end(JSON.stringify({ data: { ok: true } }));
      return;
    }
    if (url.pathname.endsWith('/github/switch')) {
      // The body carries the binding token. Capture it so this fake can model a
      // supervisor that refuses a request superseded by a newer attempt.
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        let bindingToken: string | undefined;
        try {
          const body = chunks.length
            ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                bindingToken?: string;
              })
            : {};
          bindingToken = body.bindingToken;
        } catch {
          bindingToken = undefined;
        }
        const respond = async (): Promise<void> => {
          if (supervisorSupersededToken && bindingToken === supervisorSupersededToken) {
            response.writeHead(409, { 'content-type': 'application/json' });
            response.end(
              JSON.stringify({
                error: {
                  code: 'binding_token_superseded',
                  message: '该仓库的绑定已被另一次尝试接管；未停止或重新准备实例',
                },
              }),
            );
            return;
          }
          const repositoryId = url.pathname.split('/')[4]!;
          // Preparing a new instance supplies its repository-scoped Bridge credentials.
          await database
            .update(repositories)
            .set({
              bridgeUrl: `http://127.0.0.1:${(modeBridge.address() as { port: number }).port}`,
              bridgeCredentialRef: 'TEST_BRIDGE_TOKEN',
            })
            .where(and(eq(repositories.id, repositoryId), sql`${repositories.bridgeUrl} is null`));
          response.end(JSON.stringify({ data: { repositoryId, state: 'starting' } }));
        };
        const hold = supervisorSwitchHold;
        const holdThisCall = hold && (!supervisorSwitchHoldNextOnly || !supervisorSwitchHoldUsed);
        if (hold && holdThisCall) {
          supervisorSwitchHoldUsed = true;
        }
        void (holdThisCall ? hold : Promise.resolve()).then(respond).catch((error: unknown) => {
          response.writeHead(500);
          response.end(JSON.stringify({ error: { message: String(error) } }));
        });
      });
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  await new Promise<void>((resolve) => supervisor.listen(0, '127.0.0.1', resolve));
  const supervisorUrl = `http://127.0.0.1:${(supervisor.address() as { port: number }).port}`;

  ghDir = mkdtempSync(join(tmpdir(), 'moyu-org-gh-'));
  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'fatal',
    DATABASE_URL: testDatabase.url,
    WEBAUTHN_ORIGIN: 'http://127.0.0.1:3240',
    WEBAUTHN_RP_ID: '127.0.0.1',
    GITHUB_CLI: writeFakeGh(ghDir),
    AUTH_ACCOUNTS_ENABLED: 'true',
    BRIDGE_TOKEN: 'organization-mode-bridge-token-0123456789',
    SUPERVISOR_URL: supervisorUrl,
    SUPERVISOR_TOKEN: 'm5-test-supervisor-token-0123456789',
    // Keep the "handshake never confirms" case bounded in the test suite.
    SHARED_BINDING_CONFIRM_TIMEOUT_MS: '600',
    SHARED_BINDING_POLL_INTERVAL_MS: '50',
  });

  process.env.MOYU_CHAT_SOCKET = join(ghDir, 'missing-chat.sock');
  const app = buildApp({ config, database });
  await app.ready();

  const socks = new Map<string, string>();
  const cookies = new Map<string, string>();
  const ids = new Map<string, string>();
  for (const account of accounts) {
    if (!account.loginName) continue;
    const created = await createSession(database, account.id, {
      adminUnlocked: account.role === 'admin',
    });
    socks.set(account.loginName, created.token);
    cookies.set(account.loginName, cookie(sessionCookieName(config), created.token));
    ids.set(account.loginName, account.id);
  }
  // A second, locked administrator session proves binding needs the unlock.
  const lockedAdmin = await createSession(database, admin.id);
  cookies.set('sutrasky:locked', cookie(sessionCookieName(config), lockedAdmin.token));

  harness = {
    app,
    database,
    organizationId: seeded.organization.id,
    repositoryId: repository.id,
    claimTtlMs: config.sharedBindingClaimTtlMs,
    socksByLogin: socks,
    cookiesByLogin: cookies,
    idsByLogin: ids,
  };
}, 60_000);

afterAll(async () => {
  delete process.env.TEST_BRIDGE_TOKEN;
  await harness?.app.close();
  await new Promise<void>((resolve) => modeBridge?.close(() => resolve()));
  await new Promise<void>((resolve) => supervisor?.close(() => resolve()));
  await testDatabase?.drop();
  if (ghDir) rmSync(ghDir, { recursive: true, force: true });
});

async function getOrganizations(login: string) {
  return harness.app.inject({
    method: 'GET',
    url: '/api/v1/organizations',
    headers: { cookie: harness.cookiesByLogin.get(login)! },
  });
}

function parseOrganizations(response: { json: () => unknown }): OrganizationSummary[] {
  return organizationListDataSchema.parse(envelope(response.json())).organizations;
}

async function getActivity(login: string, query = '') {
  return harness.app.inject({
    method: 'GET',
    url: `/api/v1/organizations/${harness.organizationId}/activity${query}`,
    headers: { cookie: harness.cookiesByLogin.get(login)! },
  });
}

function parseActivity(response: { json: () => unknown }): TeamActivityData {
  return teamActivityDataSchema.parse(envelope(response.json()));
}

async function bind(login: string, fullName: string) {
  return harness.app.inject({
    method: 'POST',
    url: `/api/v1/organizations/${harness.organizationId}/repository`,
    headers: { cookie: harness.cookiesByLogin.get(login)! },
    payload: { fullName },
  });
}

/** Waits until the binding attempt for this repository has claimed its marker. */
async function waitForPendingClaim(repositoryId: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const [row] = await harness.database
      .select({ token: repositories.pendingBindingToken })
      .from(repositories)
      .where(eq(repositories.id, repositoryId));
    if (row?.token) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('binding attempt never claimed the pending marker');
}

/** Removes a repository row created by a binding test so later cases start clean. */
async function removeBoundTestRepository(repositoryId: string): Promise<void> {
  await harness.database.delete(repositories).where(eq(repositories.id, repositoryId));
}

async function listRepositories(login: string) {
  return harness.app.inject({
    method: 'GET',
    url: '/api/v1/repositories',
    headers: { cookie: harness.cookiesByLogin.get(login)! },
  });
}

describe('organisation workspace, binding and private-data isolation', () => {
  it('shows one shared organisation to all five fixed accounts before binding', async () => {
    for (const login of ['sutrasky', 'Xero-Blip', 'IceLindesy666', 'Rikkanary', 'okarinQAQ']) {
      const response = await getOrganizations(login);
      expect(response.statusCode).toBe(200);
      const [organization] = parseOrganizations(response);
      expect(organization?.displayName).toBe('back in panheadGG');
      expect(organization?.members).toHaveLength(5);
      expect(organization?.repository).toBeNull();
    }
    const admin = parseOrganizations(await getOrganizations('sutrasky'))[0]!;
    expect(admin.membershipRole).toBe('admin');
    const member = parseOrganizations(await getOrganizations('Xero-Blip'))[0]!;
    expect(member.membershipRole).toBe('member');
  });

  it('preflights the broker before writing anything and keeps the old instance', async () => {
    process.env.TEST_BRIDGE_TOKEN = 'repository-specific-token-0123456789';
    const liveBridge = `http://127.0.0.1:${(modeBridge.address() as { port: number }).port}`;
    const adminId = harness.idsByLogin.get('sutrasky')!;
    const [repository] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        fullName: 'acme/preflight-target',
        githubRepositoryId: 905,
        defaultBranch: 'main',
        status: 'active',
        bridgeUrl: liveBridge,
        bridgeCredentialRef: 'TEST_BRIDGE_TOKEN',
      })
      .returning();
    supervisorCalls = [];
    supervisorPreflightCalls = 0;
    modeCalls = [];
    supervisorPreflightFailure = {
      status: 409,
      code: 'shared_binding_preflight_failed',
      message:
        'The GitHub App broker is not accepting connections on /run/broker.sock: ECONNREFUSED',
    };
    try {
      const response = await bind('sutrasky', 'acme/preflight-target');
      expect(response.statusCode).toBe(409);
      const body = response.json() as { error?: { message?: string } };
      expect(body.error?.message).toContain('原实例未被停止');
      expect(body.error?.message).toContain('ECONNREFUSED');
      const [row] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, repository!.id));
      // The preflight refusal happens before any write: no confirmed binding,
      // no pending marker, and the supervisor was never asked to switch.
      expect(row?.organizationId).toBeNull();
      expect(row?.pendingOrganizationId).toBeNull();
      expect(supervisorCalls.some((call) => call.endsWith('/github/switch'))).toBe(false);
      expect(supervisorPreflightCalls).toBe(1);
      // The old Runtime keeps its personal mode: latching shared mode used to
      // happen before this preflight and survived the database rollback.
      expect(modeCalls).toEqual([]);
    } finally {
      supervisorPreflightFailure = null;
      await removeBoundTestRepository(repository!.id);
    }
  });

  it('keeps member access closed until the broker handshake confirms the binding', async () => {
    process.env.TEST_BRIDGE_TOKEN = 'repository-specific-token-0123456789';
    const liveBridge = `http://127.0.0.1:${(modeBridge.address() as { port: number }).port}`;
    const adminId = harness.idsByLogin.get('sutrasky')!;
    const [repository] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        fullName: 'acme/held-binding',
        githubRepositoryId: 906,
        defaultBranch: 'main',
        status: 'active',
        bridgeUrl: liveBridge,
        bridgeCredentialRef: 'TEST_BRIDGE_TOKEN',
      })
      .returning();
    let releaseSwitch!: () => void;
    supervisorSwitchHold = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    supervisorStatusPending = false;
    modeCalls = [];
    try {
      const pending = bind('sutrasky', 'acme/held-binding');

      // While the switch is held, a concurrent member read must not see the
      // repository as shared, and the row must carry only the pending marker.
      let observed: { organizationId: string | null; pendingOrganizationId: string | null } | null =
        null;
      for (let attempt = 0; attempt < 100 && !observed?.pendingOrganizationId; attempt += 1) {
        const [row] = await harness.database
          .select({
            organizationId: repositories.organizationId,
            pendingOrganizationId: repositories.pendingOrganizationId,
          })
          .from(repositories)
          .where(eq(repositories.id, repository!.id));
        observed = row ?? null;
        if (!observed?.pendingOrganizationId)
          await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(observed?.pendingOrganizationId).toBe(harness.organizationId);
      expect(observed?.organizationId).toBeNull();
      // Member access is still closed because the column that grants it is not
      // written, and the Runtime has not been latched shared either.
      expect(modeCalls).toEqual([]);

      const concurrentMemberRepositories = (
        envelope((await listRepositories('IceLindesy666')).json()) as {
          repositories: Array<{ id: string }>;
        }
      ).repositories;
      expect(concurrentMemberRepositories.some((item) => item.id === repository!.id)).toBe(false);
      const concurrentRead = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${repository!.id}/runtime`,
        headers: { cookie: harness.cookiesByLogin.get('IceLindesy666')! },
      });
      expect(concurrentRead.statusCode).toBe(404);

      releaseSwitch();
      const completed = await pending;
      expect(completed.statusCode).toBe(200);
      const [row] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, repository!.id));
      expect(row?.organizationId).toBe(harness.organizationId);
      expect(row?.pendingOrganizationId).toBeNull();
    } finally {
      supervisorSwitchHold = null;
      supervisorStatusPending = false;
      await removeBoundTestRepository(repository!.id);
    }
  });

  it('keeps the binding closed when the broker handshake never confirms', async () => {
    process.env.TEST_BRIDGE_TOKEN = 'repository-specific-token-0123456789';
    const liveBridge = `http://127.0.0.1:${(modeBridge.address() as { port: number }).port}`;
    const adminId = harness.idsByLogin.get('sutrasky')!;
    const [repository] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        fullName: 'acme/unconfirmed',
        githubRepositoryId: 907,
        defaultBranch: 'main',
        status: 'active',
        bridgeUrl: liveBridge,
        bridgeCredentialRef: 'TEST_BRIDGE_TOKEN',
      })
      .returning();
    // The runtime never reports the broker credentials as current.
    supervisorStatusPending = true;
    modeCalls = [];
    try {
      const response = await bind('sutrasky', 'acme/unconfirmed');
      expect(response.statusCode).toBe(409);
      // The Runtime is never asked to latch shared mode when the handshake
      // fails, so the surviving runtime keeps its personal credentials.
      expect(modeCalls).toEqual([]);
      const [row] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, repository!.id));
      expect(row?.organizationId).toBeNull();
      expect(row?.pendingOrganizationId).toBeNull();
      const memberRepositories = (
        envelope((await listRepositories('IceLindesy666')).json()) as {
          repositories: Array<{ id: string }>;
        }
      ).repositories;
      expect(memberRepositories.some((item) => item.id === repository!.id)).toBe(false);
    } finally {
      supervisorStatusPending = false;
      await removeBoundTestRepository(repository!.id);
    }
  });

  it('refuses to restore an old shared target while a new binding is in flight', async () => {
    process.env.TEST_BRIDGE_TOKEN = 'repository-specific-token-0123456789';
    const liveBridge = `http://127.0.0.1:${(modeBridge.address() as { port: number }).port}`;
    const adminId = harness.idsByLogin.get('sutrasky')!;
    const [oldTarget] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        organizationId: harness.organizationId,
        fullName: 'acme/old-shared',
        githubRepositoryId: 908,
        defaultBranch: 'main',
        status: 'sleeping',
        deletionState: 'removed',
        removedAt: new Date(),
      })
      .returning();
    const [newTarget] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        fullName: 'acme/new-binding',
        githubRepositoryId: 910,
        defaultBranch: 'main',
        status: 'active',
        bridgeUrl: liveBridge,
        bridgeCredentialRef: 'TEST_BRIDGE_TOKEN',
      })
      .returning();
    let releaseSwitch!: () => void;
    supervisorSwitchHold = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    modeCalls = [];
    try {
      const pending = bind('sutrasky', 'acme/new-binding');
      // Surface an early refusal instead of waiting out the whole timeout.
      const early = await Promise.race([
        waitForPendingClaim(newTarget!.id).then(() => null),
        pending,
      ]);
      if (early) throw new Error(`bind returned early: ${early.statusCode} ${early.body}`);

      // The old shared repository is removed, so restoring it is otherwise
      // allowed. While the new binding only holds a pending marker, the restore
      // must still see a target and refuse: otherwise the in-flight binding
      // confirms later and the organisation ends up with two shared rows.
      const restore = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/repositories',
        headers: { cookie: harness.cookiesByLogin.get('sutrasky')! },
        payload: { fullName: 'acme/old-shared' },
      });
      expect(restore.statusCode).toBe(409);
      expect(restore.json().error.message).toContain('第二个共享目标');

      releaseSwitch();
      const bound = await pending;
      expect(bound.statusCode).toBe(200);

      // The organisation exposes exactly one shared repository.
      const targets = await harness.database
        .select({ id: repositories.id, fullName: repositories.fullName })
        .from(repositories)
        .where(
          and(
            or(
              eq(repositories.organizationId, harness.organizationId),
              eq(repositories.pendingOrganizationId, harness.organizationId),
            ),
            sql`${repositories.deletionState} <> 'removed'`,
          ),
        );
      expect(targets).toEqual([{ id: newTarget!.id, fullName: 'acme/new-binding' }]);
      const [oldRow] = await harness.database
        .select({ deletionState: repositories.deletionState })
        .from(repositories)
        .where(eq(repositories.id, oldTarget!.id));
      expect(oldRow?.deletionState).toBe('removed');
    } finally {
      supervisorSwitchHold = null;
      await removeBoundTestRepository(newTarget!.id);
      await removeBoundTestRepository(oldTarget!.id);
    }
  }, 20_000);

  it('allows one switch per repository and never undoes a confirmed binding', async () => {
    process.env.TEST_BRIDGE_TOKEN = 'repository-specific-token-0123456789';
    const liveBridge = `http://127.0.0.1:${(modeBridge.address() as { port: number }).port}`;
    const adminId = harness.idsByLogin.get('sutrasky')!;
    const [repository] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        fullName: 'acme/dup-binding',
        githubRepositoryId: 909,
        defaultBranch: 'main',
        status: 'active',
        bridgeUrl: liveBridge,
        bridgeCredentialRef: 'TEST_BRIDGE_TOKEN',
      })
      .returning();
    let releaseSwitch!: () => void;
    supervisorSwitchHold = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    supervisorCalls = [];
    const switchCalls = () =>
      supervisorCalls.filter((call) => call.endsWith('/github/switch')).length;
    try {
      const first = bind('sutrasky', 'acme/dup-binding');
      await waitForPendingClaim(repository!.id);

      // A duplicate submission shares the organisation and the repository. It
      // must not start a second switch, and its failure must not clear the
      // pending marker the first attempt owns.
      const duplicate = await bind('sutrasky', 'acme/dup-binding');
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json().error.message).toContain('正在切换');
      expect(switchCalls()).toBe(1);

      releaseSwitch();
      expect((await first).statusCode).toBe(200);
      let [row] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, repository!.id));
      expect(row?.organizationId).toBe(harness.organizationId);
      expect(row?.pendingOrganizationId).toBeNull();
      expect(row?.pendingBindingToken).toBeNull();

      // A later request that fails must not revoke the confirmed binding.
      await harness.database
        .update(repositories)
        .set({ bridgeUrl: 'http://127.0.0.1:9' })
        .where(eq(repositories.id, repository!.id));
      const failing = await bind('sutrasky', 'acme/dup-binding');
      expect(failing.statusCode).toBe(409);
      [row] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, repository!.id));
      expect(row?.organizationId).toBe(harness.organizationId);
      expect(row?.pendingOrganizationId).toBeNull();
      expect(row?.pendingBindingToken).toBeNull();
    } finally {
      supervisorSwitchHold = null;
      await removeBoundTestRepository(repository!.id);
    }
  });

  it('releases an expired pending occupancy when the old target cannot be rebound', async () => {
    process.env.TEST_BRIDGE_TOKEN = 'repository-specific-token-0123456789';
    const adminId = harness.idsByLogin.get('sutrasky')!;
    // `acme/stuck-binding` has no GitHub entry: retrying it fails before the
    // claim, exactly like a repository that no longer passes the preflight.
    const [stuck] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        pendingOrganizationId: harness.organizationId,
        pendingBindingToken: randomUUID(),
        pendingBindingStartedAt: new Date(Date.now() - 20 * 60 * 1000),
        fullName: 'acme/stuck-binding',
        githubRepositoryId: 911,
        defaultBranch: 'main',
        status: 'active',
      })
      .returning();
    const [oldTarget] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        organizationId: harness.organizationId,
        fullName: 'acme/old-shared',
        githubRepositoryId: 908,
        defaultBranch: 'main',
        status: 'sleeping',
        deletionState: 'removed',
        removedAt: new Date(),
      })
      .returning();
    try {
      // The administrator cannot free the claim by retrying the stuck row.
      expect((await bind('sutrasky', 'acme/stuck-binding')).statusCode).toBe(403);

      const restore = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/repositories',
        headers: { cookie: harness.cookiesByLogin.get('sutrasky')! },
        payload: { fullName: 'acme/old-shared' },
      });
      expect(restore.statusCode).toBe(201);

      // The dead claim is gone, so the restored repository is the only target.
      const [stuckRow] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, stuck!.id));
      expect(stuckRow?.pendingOrganizationId).toBeNull();
      expect(stuckRow?.pendingBindingToken).toBeNull();
      expect(stuckRow?.pendingBindingStartedAt).toBeNull();
      const targets = await harness.database
        .select({ id: repositories.id, fullName: repositories.fullName })
        .from(repositories)
        .where(
          and(
            or(
              eq(repositories.organizationId, harness.organizationId),
              eq(repositories.pendingOrganizationId, harness.organizationId),
            ),
            sql`${repositories.deletionState} <> 'removed'`,
          ),
        );
      expect(targets).toEqual([{ id: oldTarget!.id, fullName: 'acme/old-shared' }]);
    } finally {
      await removeBoundTestRepository(stuck!.id);
      await removeBoundTestRepository(oldTarget!.id);
    }
  });

  it('lets a replacement repository take over an expired pending occupancy', async () => {
    process.env.TEST_BRIDGE_TOKEN = 'repository-specific-token-0123456789';
    const liveBridge = `http://127.0.0.1:${(modeBridge.address() as { port: number }).port}`;
    const adminId = harness.idsByLogin.get('sutrasky')!;
    const [stuck] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        pendingOrganizationId: harness.organizationId,
        pendingBindingToken: randomUUID(),
        pendingBindingStartedAt: new Date(Date.now() - 20 * 60 * 1000),
        fullName: 'acme/stuck-binding',
        githubRepositoryId: 911,
        defaultBranch: 'main',
        status: 'active',
      })
      .returning();
    const [replacement] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        fullName: 'acme/dup-binding',
        githubRepositoryId: 909,
        defaultBranch: 'main',
        status: 'active',
        bridgeUrl: liveBridge,
        bridgeCredentialRef: 'TEST_BRIDGE_TOKEN',
      })
      .returning();
    supervisorCalls = [];
    try {
      const bound = await bind('sutrasky', 'acme/dup-binding');
      expect(bound.statusCode).toBe(200);
      const [replacementRow] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, replacement!.id));
      expect(replacementRow?.organizationId).toBe(harness.organizationId);
      const [stuckRow] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, stuck!.id));
      expect(stuckRow?.pendingOrganizationId).toBeNull();
      expect(stuckRow?.pendingBindingToken).toBeNull();
      expect(supervisorCalls.filter((call) => call.endsWith('/github/switch'))).toHaveLength(1);
    } finally {
      await removeBoundTestRepository(stuck!.id);
      await removeBoundTestRepository(replacement!.id);
    }
  });

  it('keeps an unexpired pending occupancy blocking a second target', async () => {
    const adminId = harness.idsByLogin.get('sutrasky')!;
    const token = randomUUID();
    const [stuck] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        pendingOrganizationId: harness.organizationId,
        pendingBindingToken: token,
        pendingBindingStartedAt: new Date(),
        fullName: 'acme/stuck-binding',
        githubRepositoryId: 911,
        defaultBranch: 'main',
        status: 'active',
      })
      .returning();
    const [oldTarget] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        organizationId: harness.organizationId,
        fullName: 'acme/old-shared',
        githubRepositoryId: 908,
        defaultBranch: 'main',
        status: 'sleeping',
        deletionState: 'removed',
        removedAt: new Date(),
      })
      .returning();
    try {
      const restore = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/repositories',
        headers: { cookie: harness.cookiesByLogin.get('sutrasky')! },
        payload: { fullName: 'acme/old-shared' },
      });
      expect(restore.statusCode).toBe(409);
      expect(restore.json().error.message).toContain('第二个共享目标');
      supervisorCalls = [];
      expect((await bind('sutrasky', 'acme/dup-binding')).statusCode).toBe(409);
      expect(supervisorCalls.filter((call) => call.endsWith('/github/switch'))).toHaveLength(0);

      const [stuckRow] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, stuck!.id));
      expect(stuckRow?.pendingOrganizationId).toBe(harness.organizationId);
      expect(stuckRow?.pendingBindingToken).toBe(token);
    } finally {
      await removeBoundTestRepository(stuck!.id);
      await removeBoundTestRepository(oldTarget!.id);
    }
  });

  it('refuses a superseded attempt before it can switch the instance', async () => {
    process.env.TEST_BRIDGE_TOKEN = 'repository-specific-token-0123456789';
    const liveBridge = `http://127.0.0.1:${(modeBridge.address() as { port: number }).port}`;
    const adminId = harness.idsByLogin.get('sutrasky')!;
    const [repository] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        fullName: 'acme/dup-binding',
        githubRepositoryId: 909,
        defaultBranch: 'main',
        status: 'active',
        bridgeUrl: liveBridge,
        bridgeCredentialRef: 'TEST_BRIDGE_TOKEN',
      })
      .returning();
    let releaseSwitch!: () => void;
    supervisorSwitchHold = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    supervisorSwitchHoldNextOnly = true;
    supervisorSwitchHoldUsed = false;
    modeCalls = [];
    supervisorCalls = [];
    try {
      const first = bind('sutrasky', 'acme/dup-binding');
      await waitForPendingClaim(repository!.id);
      const [claimed] = await harness.database
        .select({ token: repositories.pendingBindingToken })
        .from(repositories)
        .where(eq(repositories.id, repository!.id));
      const supersededToken = claimed!.token!;
      // Simulate the owning attempt having stalled past the takeover window.
      await harness.database
        .update(repositories)
        .set({ pendingBindingStartedAt: new Date(Date.now() - 20 * 60 * 1000) })
        .where(eq(repositories.id, repository!.id));

      const second = await bind('sutrasky', 'acme/dup-binding');
      expect(second.statusCode).toBe(200);
      expect(modeCalls).toHaveLength(1);

      // The supervisor refuses the superseded switch, as a real one would when
      // the request finally acquires the lock.
      supervisorSupersededToken = supersededToken;
      releaseSwitch();
      const stale = await first;
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error.message).toContain('接管');
      // No shared-mode write and no change to the taker's confirmed binding.
      expect(modeCalls).toHaveLength(1);
      const [row] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, repository!.id));
      expect(row?.organizationId).toBe(harness.organizationId);
      expect(row?.pendingOrganizationId).toBeNull();
      expect(row?.pendingBindingToken).toBeNull();
    } finally {
      supervisorSwitchHold = null;
      supervisorSwitchHoldNextOnly = false;
      supervisorSwitchHoldUsed = false;
      supervisorSupersededToken = null;
      await removeBoundTestRepository(repository!.id);
    }
  });

  it('stops a superseded attempt from writing shared mode after its switch', async () => {
    process.env.TEST_BRIDGE_TOKEN = 'repository-specific-token-0123456789';
    const liveBridge = `http://127.0.0.1:${(modeBridge.address() as { port: number }).port}`;
    const adminId = harness.idsByLogin.get('sutrasky')!;
    const [repository] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        fullName: 'acme/dup-binding',
        githubRepositoryId: 909,
        defaultBranch: 'main',
        status: 'active',
        bridgeUrl: liveBridge,
        bridgeCredentialRef: 'TEST_BRIDGE_TOKEN',
      })
      .returning();
    let releaseSwitch!: () => void;
    supervisorSwitchHold = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    supervisorSwitchHoldNextOnly = true;
    supervisorSwitchHoldUsed = false;
    supervisorSupersededToken = null;
    modeCalls = [];
    try {
      const first = bind('sutrasky', 'acme/dup-binding');
      await waitForPendingClaim(repository!.id);
      await harness.database
        .update(repositories)
        .set({ pendingBindingStartedAt: new Date(Date.now() - 20 * 60 * 1000) })
        .where(eq(repositories.id, repository!.id));

      const second = await bind('sutrasky', 'acme/dup-binding');
      expect(second.statusCode).toBe(200);
      expect(modeCalls).toHaveLength(1);

      // The old switch is accepted, but the claim was taken over: the heartbeat
      // before the shared-mode write must stop it there.
      releaseSwitch();
      const stale = await first;
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error.message).toContain('未写入共享模式');
      expect(modeCalls).toHaveLength(1);
      const [row] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, repository!.id));
      expect(row?.organizationId).toBe(harness.organizationId);
      expect(row?.pendingBindingToken).toBeNull();
    } finally {
      supervisorSwitchHold = null;
      supervisorSwitchHoldNextOnly = false;
      supervisorSwitchHoldUsed = false;
      await removeBoundTestRepository(repository!.id);
    }
  });

  it('cannot renew an expired claim and never clears a renewed one', async () => {
    const adminId = harness.idsByLogin.get('sutrasky')!;
    const token = randomUUID();
    const [repository] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        pendingOrganizationId: harness.organizationId,
        pendingBindingToken: token,
        pendingBindingStartedAt: new Date(),
        fullName: 'acme/claim-probe',
        githubRepositoryId: 912,
        defaultBranch: 'main',
        status: 'active',
      })
      .returning();
    try {
      // A live claim can renew.
      expect(
        await renewBindingClaim(harness.database, repository!.id, token, harness.claimTtlMs),
      ).toBe(true);
      // Once it expired, renewal is refused: a stalled request cannot come back.
      await harness.database
        .update(repositories)
        .set({ pendingBindingStartedAt: new Date(Date.now() - harness.claimTtlMs - 60_000) })
        .where(eq(repositories.id, repository!.id));
      expect(
        await renewBindingClaim(harness.database, repository!.id, token, harness.claimTtlMs),
      ).toBe(false);

      // The cleanup holds the row while a renewal is already waiting, so the
      // two operations are mutually exclusive for this row.
      let renewal: Promise<boolean> | undefined;
      await harness.database.transaction(async (transaction) => {
        const [observed] = await transaction
          .select({ token: repositories.pendingBindingToken })
          .from(repositories)
          .where(eq(repositories.id, repository!.id))
          .for('update');
        renewal = renewBindingClaim(
          harness.database,
          repository!.id,
          observed!.token!,
          harness.claimTtlMs,
        );
        const [cleared] = await transaction
          .update(repositories)
          .set({
            pendingOrganizationId: null,
            pendingBindingToken: null,
            pendingBindingStartedAt: null,
          })
          .where(eq(repositories.id, repository!.id))
          .returning({ id: repositories.id });
        expect(cleared).toBeDefined();
      });
      expect(await renewal!).toBe(false);
      const [clearedRow] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, repository!.id));
      expect(clearedRow?.pendingBindingToken).toBeNull();

      // A live claim is never cleaned up: the cleanup refuses instead.
      await harness.database
        .update(repositories)
        .set({
          pendingOrganizationId: harness.organizationId,
          pendingBindingToken: token,
          pendingBindingStartedAt: new Date(),
        })
        .where(eq(repositories.id, repository!.id));
      const occupied = await harness.database.transaction((transaction) =>
        releaseExpiredBindingClaim(
          transaction,
          repository!.id,
          harness.organizationId,
          harness.claimTtlMs,
        ),
      );
      expect(occupied).toEqual({ released: false, occupiedBy: 'acme/claim-probe' });
      const [liveRow] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, repository!.id));
      expect(liveRow?.pendingBindingToken).toBe(token);
    } finally {
      await removeBoundTestRepository(repository!.id);
    }
  });

  it('pauses a restore cleanup while the old attempt renews and refuses that renewal', async () => {
    process.env.TEST_BRIDGE_TOKEN = 'repository-specific-token-0123456789';
    const liveBridge = `http://127.0.0.1:${(modeBridge.address() as { port: number }).port}`;
    const adminId = harness.idsByLogin.get('sutrasky')!;
    const [oldTarget] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        organizationId: harness.organizationId,
        fullName: 'acme/old-shared',
        githubRepositoryId: 908,
        defaultBranch: 'main',
        status: 'sleeping',
        deletionState: 'removed',
        removedAt: new Date(),
      })
      .returning();
    const [pendingTarget] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        fullName: 'acme/dup-binding',
        githubRepositoryId: 909,
        defaultBranch: 'main',
        status: 'active',
        bridgeUrl: liveBridge,
        bridgeCredentialRef: 'TEST_BRIDGE_TOKEN',
      })
      .returning();
    let releaseSwitch!: () => void;
    supervisorSwitchHold = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    supervisorSwitchHoldNextOnly = true;
    supervisorSwitchHoldUsed = false;
    modeCalls = [];
    supervisorCalls = [];
    try {
      // The old attempt claims the marker and waits at its instance switch.
      const first = bind('sutrasky', 'acme/dup-binding');
      await waitForPendingClaim(pendingTarget!.id);
      await harness.database
        .update(repositories)
        .set({ pendingBindingStartedAt: new Date(Date.now() - harness.claimTtlMs - 60_000) })
        .where(eq(repositories.id, pendingTarget!.id));

      // Hold the pending row: the restore reads the expired candidate, then
      // pauses before it can clear anything. The old request is released at the
      // same moment, so its renewal queues behind that lock.
      const lock = harness.database.transaction(async (transaction) => {
        await transaction
          .select({ id: repositories.id })
          .from(repositories)
          .where(eq(repositories.id, pendingTarget!.id))
          .for('update');
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      const restore = harness.app.inject({
        method: 'POST',
        url: '/api/v1/repositories',
        headers: { cookie: harness.cookiesByLogin.get('sutrasky')! },
        payload: { fullName: 'acme/old-shared' },
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      releaseSwitch();
      const stale = await first;
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error.message).toContain('未写入共享模式');
      await lock;
      const restored = await restore;
      expect(restored.statusCode).toBe(201);

      // The superseded attempt never wrote shared mode, and the organisation
      // ends with exactly the restored repository.
      expect(modeCalls).toHaveLength(0);
      expect(supervisorCalls.filter((call) => call.endsWith('/github/switch'))).toHaveLength(1);
      const [pendingRow] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, pendingTarget!.id));
      expect(pendingRow?.pendingOrganizationId).toBeNull();
      expect(pendingRow?.pendingBindingToken).toBeNull();
      const targets = await harness.database
        .select({ id: repositories.id, fullName: repositories.fullName })
        .from(repositories)
        .where(
          and(
            or(
              eq(repositories.organizationId, harness.organizationId),
              eq(repositories.pendingOrganizationId, harness.organizationId),
            ),
            sql`${repositories.deletionState} <> 'removed'`,
          ),
        );
      expect(targets).toEqual([{ id: oldTarget!.id, fullName: 'acme/old-shared' }]);
    } finally {
      supervisorSwitchHold = null;
      supervisorSwitchHoldNextOnly = false;
      supervisorSwitchHoldUsed = false;
      await removeBoundTestRepository(pendingTarget!.id);
      await removeBoundTestRepository(oldTarget!.id);
    }
  });

  it('fails a renewal that waited past the claim deadline', async () => {
    const adminId = harness.idsByLogin.get('sutrasky')!;
    const token = randomUUID();
    const [repository] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        pendingOrganizationId: harness.organizationId,
        pendingBindingToken: token,
        // Still inside the TTL when the renewal starts, but it expires while
        // the renewal waits for the row lock below.
        pendingBindingStartedAt: new Date(Date.now() - harness.claimTtlMs + 500),
        fullName: 'acme/claim-probe',
        githubRepositoryId: 912,
        defaultBranch: 'main',
        status: 'active',
      })
      .returning();
    let releaseHolder!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    try {
      const holder = harness.database.transaction(async (transaction) => {
        await transaction
          .select({ id: repositories.id })
          .from(repositories)
          .where(eq(repositories.id, repository!.id))
          .for('update');
        await barrier;
      });
      // Starts inside the TTL and blocks on the row lock.
      const renewal = renewBindingClaim(
        harness.database,
        repository!.id,
        token,
        harness.claimTtlMs,
      );
      await new Promise((resolve) => setTimeout(resolve, 800));
      releaseHolder();
      await holder;
      // The database evaluates the deadline after acquiring the lock, so the
      // stale timestamp from before the wait cannot renew an expired claim.
      expect(await renewal).toBe(false);
      const [row] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, repository!.id));
      expect(row?.pendingBindingToken).toBe(token);
    } finally {
      await removeBoundTestRepository(repository!.id);
    }
  });

  it('refuses the switch when the first renewal is already expired', async () => {
    process.env.TEST_BRIDGE_TOKEN = 'repository-specific-token-0123456789';
    const liveBridge = `http://127.0.0.1:${(modeBridge.address() as { port: number }).port}`;
    const adminId = harness.idsByLogin.get('sutrasky')!;
    const [repository] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        fullName: 'acme/dup-binding',
        githubRepositoryId: 909,
        defaultBranch: 'main',
        status: 'active',
        bridgeUrl: liveBridge,
        bridgeCredentialRef: 'TEST_BRIDGE_TOKEN',
      })
      .returning();
    // Model a claim that is already expired when the request reaches its
    // pre-switch renewal, so the request must stop before touching the Runtime.
    await harness.database.execute(
      sql.raw(`
        CREATE OR REPLACE FUNCTION moyu_test_expire_pending_claim() RETURNS trigger AS $$
        BEGIN
          IF NEW.id = '${repository!.id}'::uuid
             AND NEW.pending_binding_token IS NOT NULL
             AND OLD.pending_binding_token IS DISTINCT FROM NEW.pending_binding_token THEN
            NEW.pending_binding_started_at := statement_timestamp() - interval '1 hour';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
      `),
    );
    await harness.database.execute(
      sql.raw(
        'CREATE TRIGGER moyu_test_expire_pending_claim BEFORE UPDATE ON repositories FOR EACH ROW EXECUTE FUNCTION moyu_test_expire_pending_claim()',
      ),
    );
    supervisorCalls = [];
    modeCalls = [];
    try {
      const response = await bind('sutrasky', 'acme/dup-binding');
      expect(response.statusCode).toBe(409);
      expect(response.json().error.message).toContain('未切换实例');
      // The request stopped at its renewal: no instance switch, no shared mode.
      expect(supervisorCalls.filter((call) => call.endsWith('/github/switch'))).toHaveLength(0);
      expect(modeCalls).toHaveLength(0);
      const [row] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, repository!.id));
      expect(row?.organizationId).toBeNull();
      expect(row?.pendingOrganizationId).toBeNull();
      expect(row?.pendingBindingToken).toBeNull();
    } finally {
      await harness.database.execute(
        sql.raw('DROP TRIGGER IF EXISTS moyu_test_expire_pending_claim ON repositories'),
      );
      await harness.database.execute(
        sql.raw('DROP FUNCTION IF EXISTS moyu_test_expire_pending_claim()'),
      );
      await removeBoundTestRepository(repository!.id);
    }
  });

  it('releases an incomplete pending occupancy left by the 0041 upgrade', async () => {
    process.env.TEST_BRIDGE_TOKEN = 'repository-specific-token-0123456789';
    const liveBridge = `http://127.0.0.1:${(modeBridge.address() as { port: number }).port}`;
    const adminId = harness.idsByLogin.get('sutrasky')!;
    // 0042 added the token columns; a row that was already pending under 0041
    // has the organisation marker but neither a token nor a start time.
    const [legacy] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        pendingOrganizationId: harness.organizationId,
        pendingBindingToken: null,
        pendingBindingStartedAt: null,
        fullName: 'acme/stuck-binding',
        githubRepositoryId: 911,
        defaultBranch: 'main',
        status: 'active',
      })
      .returning();
    const [replacement] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        fullName: 'acme/dup-binding',
        githubRepositoryId: 909,
        defaultBranch: 'main',
        status: 'active',
        bridgeUrl: liveBridge,
        bridgeCredentialRef: 'TEST_BRIDGE_TOKEN',
      })
      .returning();
    supervisorCalls = [];
    modeCalls = [];
    try {
      const bound = await bind('sutrasky', 'acme/dup-binding');
      expect(bound.statusCode).toBe(200);

      const [legacyRow] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, legacy!.id));
      expect(legacyRow?.pendingOrganizationId).toBeNull();
      expect(legacyRow?.pendingBindingToken).toBeNull();
      expect(legacyRow?.pendingBindingStartedAt).toBeNull();
      const [replacementRow] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, replacement!.id));
      expect(replacementRow?.organizationId).toBe(harness.organizationId);
      expect(replacementRow?.pendingOrganizationId).toBeNull();
      expect(supervisorCalls.filter((call) => call.endsWith('/github/switch'))).toHaveLength(1);
      const targets = await harness.database
        .select({ id: repositories.id, fullName: repositories.fullName })
        .from(repositories)
        .where(
          and(
            or(
              eq(repositories.organizationId, harness.organizationId),
              eq(repositories.pendingOrganizationId, harness.organizationId),
            ),
            sql`${repositories.deletionState} <> 'removed'`,
          ),
        );
      expect(targets).toEqual([{ id: replacement!.id, fullName: 'acme/dup-binding' }]);
    } finally {
      await removeBoundTestRepository(legacy!.id);
      await removeBoundTestRepository(replacement!.id);
    }
  });

  it('releases an expired occupancy whose timestamp has PostgreSQL microseconds', async () => {
    const adminId = harness.idsByLogin.get('sutrasky')!;
    const token = randomUUID();
    // Written by SQL so the column keeps a sub-millisecond component that a
    // JavaScript Date cannot represent; the clear must not compare that value.
    const inserted = await harness.database.execute(sql`
      insert into repositories (
        owner_id, pending_organization_id, pending_binding_token,
        pending_binding_started_at, full_name, github_repository_id,
        default_branch, status
      ) values (
        ${adminId}, ${harness.organizationId}, ${token},
        statement_timestamp() - interval '1 hour' + interval '123 microseconds',
        'acme/claim-probe', 912, 'main', 'active'
      )
      returning id
    `);
    const repositoryId = (inserted.rows[0] as { id: string }).id;
    try {
      const released = await harness.database.transaction((transaction) =>
        releaseExpiredBindingClaim(
          transaction,
          repositoryId,
          harness.organizationId,
          harness.claimTtlMs,
        ),
      );
      expect(released).toEqual({ released: true });
      const [row] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, repositoryId));
      expect(row?.pendingOrganizationId).toBeNull();
      expect(row?.pendingBindingToken).toBeNull();
      expect(row?.pendingBindingStartedAt).toBeNull();
    } finally {
      await removeBoundTestRepository(repositoryId);
    }
  });

  it('binds a replacement over a microsecond-precision expired occupancy', async () => {
    process.env.TEST_BRIDGE_TOKEN = 'repository-specific-token-0123456789';
    const liveBridge = `http://127.0.0.1:${(modeBridge.address() as { port: number }).port}`;
    const adminId = harness.idsByLogin.get('sutrasky')!;
    const token = randomUUID();
    const inserted = await harness.database.execute(sql`
      insert into repositories (
        owner_id, pending_organization_id, pending_binding_token,
        pending_binding_started_at, full_name, github_repository_id,
        default_branch, status
      ) values (
        ${adminId}, ${harness.organizationId}, ${token},
        statement_timestamp() - interval '1 hour' + interval '123 microseconds',
        'acme/stuck-binding', 911, 'main', 'active'
      )
      returning id
    `);
    const legacyId = (inserted.rows[0] as { id: string }).id;
    const [replacement] = await harness.database
      .insert(repositories)
      .values({
        ownerId: adminId,
        fullName: 'acme/dup-binding',
        githubRepositoryId: 909,
        defaultBranch: 'main',
        status: 'active',
        bridgeUrl: liveBridge,
        bridgeCredentialRef: 'TEST_BRIDGE_TOKEN',
      })
      .returning();
    supervisorCalls = [];
    try {
      const bound = await bind('sutrasky', 'acme/dup-binding');
      expect(bound.statusCode).toBe(200);
      const [legacyRow] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, legacyId));
      expect(legacyRow?.pendingOrganizationId).toBeNull();
      expect(legacyRow?.pendingBindingToken).toBeNull();
      expect(legacyRow?.pendingBindingStartedAt).toBeNull();
      const [replacementRow] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.id, replacement!.id));
      expect(replacementRow?.organizationId).toBe(harness.organizationId);
      const targets = await harness.database
        .select({ id: repositories.id, fullName: repositories.fullName })
        .from(repositories)
        .where(
          and(
            or(
              eq(repositories.organizationId, harness.organizationId),
              eq(repositories.pendingOrganizationId, harness.organizationId),
            ),
            sql`${repositories.deletionState} <> 'removed'`,
          ),
        );
      expect(targets).toEqual([{ id: replacement!.id, fullName: 'acme/dup-binding' }]);
    } finally {
      await removeBoundTestRepository(legacyId);
      await removeBoundTestRepository(replacement!.id);
    }
  });

  it('reuses the first binding row after a broker failure and confirms it by short name', async () => {
    process.env.TEST_BRIDGE_TOKEN = 'repository-specific-token-0123456789';
    supervisorStatusPending = true;
    modeCalls = [];
    try {
      expect((await bind('sutrasky', 'acme/admin-new')).statusCode).toBe(409);
      expect(modeCalls).toHaveLength(0);
      const [failed] = await harness.database
        .select()
        .from(repositories)
        .where(eq(repositories.fullName, 'acme/admin-new'));
      expect(failed).toMatchObject({
        organizationId: null,
        pendingOrganizationId: null,
        pendingBindingToken: null,
      });
      const repositoryId = failed!.id;
      expect((await listRepositories('Xero-Blip')).body).not.toContain(repositoryId);

      supervisorStatusPending = false;
      const resumed = await bind('sutrasky', 'admin-new');
      expect(resumed.statusCode).toBe(200);
      expect(resumed.json().data.organization.repository.id).toBe(repositoryId);
      expect((await listRepositories('Xero-Blip')).body).toContain(repositoryId);
      expect((await bind('sutrasky', 'acme/admin-new')).statusCode).toBe(200);
      const bindingEvents = await harness.database
        .select()
        .from(events)
        .where(
          and(eq(events.repositoryId, repositoryId), eq(events.type, 'repository.shared_bound')),
        );
      expect(bindingEvents).toHaveLength(1);
      expect(bindingEvents[0]).toMatchObject({ ownerId: null, payload: {} });
    } finally {
      supervisorStatusPending = false;
      const [row] = await harness.database
        .select({ id: repositories.id })
        .from(repositories)
        .where(eq(repositories.fullName, 'acme/admin-new'));
      if (row) await removeBoundTestRepository(row.id);
    }
  });

  it('requires an unlocked administrator and a GitHub organisation to bind', async () => {
    // The repository carries its own credential; the global BRIDGE_TOKEN differs.
    process.env.TEST_BRIDGE_TOKEN = 'repository-specific-token-0123456789';
    const liveBridge = `http://127.0.0.1:${(modeBridge.address() as { port: number }).port}`;
    await harness.database
      .update(repositories)
      .set({ bridgeUrl: 'http://127.0.0.1:9' })
      .where(eq(repositories.id, harness.repositoryId));
    // Unconfirmed Runtime mode keeps member access closed.
    expect((await bind('sutrasky', 'acme/widgets')).statusCode).toBe(409);
    await harness.database
      .update(repositories)
      .set({ bridgeUrl: liveBridge })
      .where(eq(repositories.id, harness.repositoryId));

    const locked = await bind('sutrasky:locked', 'acme/widgets');
    expect(locked.statusCode).toBe(403);
    const member = await bind('Xero-Blip', 'acme/widgets');
    expect(member.statusCode).toBe(403);
    const personal = await bind('sutrasky', 'acme/user-repo');
    expect(personal.statusCode).toBe(422);

    supervisorCalls = [];
    const bound = await bind('sutrasky', 'acme/widgets');
    expect(bound.statusCode).toBe(200);
    expect(supervisorCalls).toContain(
      'POST /control/v1/instances/' + harness.repositoryId + '/github/switch',
    );
    expect(
      supervisorCalls.filter((call) =>
        call.endsWith(`/instances/${harness.repositoryId}/github/status`),
      ).length,
    ).toBeGreaterThan(0);
    const organization = organizationListDataSchema.parse(
      envelope((await getOrganizations('Xero-Blip')).json()),
    ).organizations[0]!;
    expect(organization.repository?.id).toBe(harness.repositoryId);
    expect(organization.repository?.fullName).toBe('acme/widgets');
    expect(organization.repository?.githubRepositoryId).toBe(900);
    expect(organization.githubOrgLogin).toBe('acme');
    expect(organization.githubOrgId).toBe(501);

    const [row] = await harness.database
      .select()
      .from(repositories)
      .where(eq(repositories.id, harness.repositoryId));
    expect(row?.organizationId).toBe(harness.organizationId);
    // Binding adopts the existing row; it must not drop the existing runtime
    // bridge, which is what keeps the same instance serving all five accounts.
    expect(row?.bridgeUrl).toBe(
      `http://127.0.0.1:${(modeBridge.address() as { port: number }).port}`,
    );
    expect(row?.bridgeCredentialRef).toBe('TEST_BRIDGE_TOKEN');
    expect(modeCalls).toContainEqual(
      expect.objectContaining({
        authorization: 'Bearer repository-specific-token-0123456789',
        body: JSON.stringify({ sharedRepository: true }),
      }),
    );

    // Re-binding the same verified repository is idempotent.
    expect((await bind('sutrasky', 'acme/widgets')).statusCode).toBe(200);

    // A different GitHub organisation cannot redirect the same shared binding.
    const other = await bind('sutrasky', 'other/widgets');
    expect(other.statusCode).toBe(409);

    // The same organisation cannot have a second shared target; the page must
    // keep pointing at the first binding.
    const second = await bind('sutrasky', 'acme/second');
    expect(second.statusCode).toBe(409);
    const afterSecond = parseOrganizations(await getOrganizations('Xero-Blip'))[0]!;
    expect(afterSecond.repository?.fullName).toBe('acme/widgets');
    const sharedRows = await harness.database
      .select({ id: repositories.id })
      .from(repositories)
      .where(eq(repositories.organizationId, harness.organizationId));
    expect(sharedRows).toHaveLength(1);
  });

  it('lists the same shared repository row for every member and keeps personal rows private', async () => {
    const admin = harness.idsByLogin.get('sutrasky')!;
    const [personal] = await harness.database
      .insert(repositories)
      .values({
        ownerId: admin,
        fullName: 'acme/personal-only',
        defaultBranch: 'main',
        status: 'active',
      })
      .returning();

    for (const login of ['Xero-Blip', 'IceLindesy666', 'Rikkanary', 'okarinQAQ']) {
      const listed = await listRepositories(login);
      expect(listed.statusCode).toBe(200);
      const repositories = (
        envelope(listed.json()) as {
          repositories: Array<{ id: string; organizationId: string | null }>;
        }
      ).repositories;
      expect(repositories.find((repository) => repository.id === harness.repositoryId)).toEqual(
        expect.objectContaining({ organizationId: harness.organizationId }),
      );
      expect(repositories.some((repository) => repository.id === personal?.id)).toBe(false);
    }

    const member = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/repositories/${personal?.id}/runtime`,
      headers: { cookie: harness.cookiesByLogin.get('Xero-Blip')! },
    });
    expect(member.statusCode).toBe(404);
  });

  it('lets an ordinary member start a private discussion on the shared repository', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { cookie: harness.cookiesByLogin.get('IceLindesy666')! },
      payload: {
        repositoryId: harness.repositoryId,
        mode: 'work',
        executionMode: 'discuss',
        baseBranch: 'main',
        model: null,
        clientRequestId: `member-discuss-${randomUUID()}`,
      },
    });
    expect(response.statusCode).toBe(201);
    const conversation = (
      envelope(response.json()) as {
        conversation: {
          id: string;
          executionMode: string;
          repositoryId: string;
          task: { id: string } | null;
        };
      }
    ).conversation;
    expect(conversation.executionMode).toBe('discuss');
    expect(conversation.repositoryId).toBe(harness.repositoryId);
    if (!conversation.task) throw new Error('discussion task was not created');

    // The task stays private to its owner, but the owner can read its review
    // projection even though the repository row belongs to another account.
    const review = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/tasks/${conversation.task.id}/review`,
      headers: { cookie: harness.cookiesByLogin.get('IceLindesy666')! },
    });
    expect(review.statusCode).toBe(200);
    const foreignReview = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/tasks/${conversation.task.id}/review`,
      headers: { cookie: harness.cookiesByLogin.get('Rikkanary')! },
    });
    expect(foreignReview.statusCode).toBe(404);

    // 我的任务 uses the persisted check report, not a guessed state. An
    // awaiting-review task with a failed run must expose checkState=failed.
    await harness.database.insert(artifacts).values({
      repositoryId: harness.repositoryId,
      conversationId: conversation.id,
      taskId: conversation.task.id,
      type: 'check_report',
      metadata: {
        collectedAt: new Date().toISOString(),
        state: 'available',
        reason: null,
        runs: [
          {
            id: 'run-1',
            command: 'pnpm check',
            exitCode: 1,
            passed: false,
            timedOut: false,
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            durationMs: 1,
            summary: 'failed',
            output: 'failed',
            outputTruncated: false,
          },
        ],
      },
    });
    const conversations = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/conversations',
      headers: { cookie: harness.cookiesByLogin.get('IceLindesy666')! },
    });
    const listedConversation = (
      envelope(conversations.json()) as {
        conversations: Array<{ id: string; task: { checkState?: string } | null }>;
      }
    ).conversations.find((item) => item.id === conversation.id);
    expect(listedConversation?.task?.checkState).toBe('failed');

    const listed = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/conversations',
      headers: { cookie: harness.cookiesByLogin.get('IceLindesy666')! },
    });
    expect(listed.statusCode).toBe(200);
    expect(
      (envelope(listed.json()) as { conversations: Array<{ id: string }> }).conversations.some(
        (item) => item.id === conversation.id,
      ),
    ).toBe(true);

    // Another member cannot see this private discussion in their own list.
    const other = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/conversations',
      headers: { cookie: harness.cookiesByLogin.get('okarinQAQ')! },
    });
    expect(
      (envelope(other.json()) as { conversations: Array<{ id: string }> }).conversations.some(
        (item) => item.id === conversation.id,
      ),
    ).toBe(false);
  });

  it('shows only published team activity, aggregated by issue, with awaiting review first', async () => {
    const empty = parseActivity(await getActivity('Xero-Blip'));
    expect(empty).toEqual({ items: [], nextCursor: null, hasMore: false, empty: true });

    const sourceA = harness.idsByLogin.get('Xero-Blip')!;
    await harness.database.insert(organizationPublications).values([
      {
        organizationId: harness.organizationId,
        repositoryId: harness.repositoryId,
        issueNumber: 7,
        issueUrl: 'https://github.com/acme/widgets/issues/7',
        issueTitle: 'Published login fix',
        sourceOwnerId: sourceA,
        prNumber: 11,
        prUrl: 'https://github.com/acme/widgets/pull/11',
        prHeadSha: 'a'.repeat(40),
        prState: 'merged',
        checksState: 'passed',
        updatedAt: new Date('2026-12-03T03:00:00.000Z'),
      },
      {
        organizationId: harness.organizationId,
        repositoryId: harness.repositoryId,
        issueNumber: 8,
        issueUrl: 'https://github.com/acme/widgets/issues/8',
        issueTitle: 'Published review pending',
        sourceOwnerId: sourceA,
        prNumber: 12,
        prUrl: 'https://github.com/acme/widgets/pull/12',
        prHeadSha: 'b'.repeat(40),
        prState: 'open',
        checksState: 'passed',
        requestedMergeBy: harness.idsByLogin.get('Rikkanary')!,
        updatedAt: new Date('2026-12-03T02:00:00.000Z'),
      },
    ]);

    const activity = parseActivity(await getActivity('Rikkanary'));
    expect(activity.items.map((item) => item.issue.number)).toEqual([8, 7]);
    expect(activity.items[0]?.status).toBe('awaiting_review');
    expect(activity.items[0]?.requestedBy?.loginName).toBe('Rikkanary');
    expect(activity.items[1]?.status).toBe('merged');
    expect(activity.empty).toBe(false);

    const firstPage = parseActivity(await getActivity('Rikkanary', '?limit=1'));
    expect(firstPage.items.map((item) => item.issue.number)).toEqual([8]);
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.nextCursor).not.toBeNull();
    const secondPage = parseActivity(
      await getActivity('Rikkanary', `?limit=1&cursor=${firstPage.nextCursor}`),
    );
    expect(secondPage.items.map((item) => item.issue.number)).toEqual([7]);
    expect(secondPage.hasMore).toBe(false);

    // The public row has a stable in-app deep link target.
    const single = parseActivity(
      await getActivity('Rikkanary', `?activityId=${firstPage.items[0]!.id}`),
    );
    expect(single.items.map((item) => item.id)).toEqual([firstPage.items[0]!.id]);
    expect(single.items[0]?.issue.number).toBe(8);
    expect(single.hasMore).toBe(false);
    const missing = await getActivity('Rikkanary', `?activityId=${randomUUID()}`);
    expect(missing.statusCode).toBe(404);
  });

  it('keeps another account’s private conversation, messages, attachment, search and task control out of reach', async () => {
    const database = harness.database;
    const ownerA = harness.idsByLogin.get('Xero-Blip')!;
    const [conversation] = await database
      .insert(conversations)
      .values({
        ownerId: ownerA,
        repositoryId: harness.repositoryId,
        baseBranch: 'main',
        title: 'A private task',
        clientRequestId: `private-${randomUUID()}`,
      })
      .returning();
    if (!conversation) throw new Error('conversation insert returned no row');
    const [task] = await database
      .insert(taskLinks)
      .values({
        conversationId: conversation.id,
        repositoryId: harness.repositoryId,
        state: 'running',
        baseBranch: 'main',
      })
      .returning();
    if (!task) throw new Error('task insert returned no row');
    await database.execute(
      `insert into messages (conversation_id, direction, kind, body, source)
       values ('${conversation.id}', 'inbound', 'user', 'A secret message body', 'web')`,
    );
    const [attachment] = await database
      .insert(artifacts)
      .values({
        conversationId: conversation.id,
        repositoryId: harness.repositoryId,
        type: 'attachment',
        mimeType: 'text/plain',
        sizeBytes: 12,
        storageKey: 'secret-storage-key',
        metadata: { filename: 'secret.txt' },
      })
      .returning();
    if (!attachment) throw new Error('attachment insert returned no row');

    const ownerB = harness.cookiesByLogin.get('Rikkanary')!;
    const detail = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conversation.id}`,
      headers: { cookie: ownerB },
    });
    expect(detail.statusCode).toBe(404);

    const messages = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conversation.id}/messages`,
      headers: { cookie: ownerB },
    });
    expect(messages.statusCode).toBe(404);

    const download = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/attachments/${attachment.id}`,
      headers: { cookie: ownerB },
    });
    expect(download.statusCode).toBe(404);

    const taskControl = await harness.app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${task.id}/stop`,
      headers: { cookie: ownerB },
      payload: {
        expectedVersion: task.version,
        clientCommandId: randomUUID(),
      },
    });
    expect(taskControl.statusCode).toBe(404);

    const search = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/history/search?q=secret',
      headers: { cookie: ownerB },
    });
    expect(search.statusCode).toBe(200);
    expect((envelope(search.json()) as { items: unknown[] }).items).toHaveLength(0);
    // The durable activity feed is owner-scoped too: A's attention event must
    // not appear in B's bell even though both use the same shared repository.
    await harness.database.transaction((transaction) =>
      appendEvent(transaction, {
        type: 'task.state_changed',
        source: 'test',
        repositoryId: harness.repositoryId,
        conversationId: conversation.id,
        taskId: task.id,
        payload: { task: { id: task.id, state: 'awaiting_review', version: task.version } },
      }),
    );
    const activityFeed = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/activity',
      headers: { cookie: ownerB },
    });
    expect(activityFeed.statusCode).toBe(200);
    expect(JSON.stringify(activityFeed.json())).not.toContain('A private task');

    const ownDetail = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conversation.id}`,
      headers: { cookie: harness.cookiesByLogin.get('Xero-Blip')! },
    });
    expect(ownDetail.statusCode).toBe(200);

    // The published team activity row is visible to the other member and never
    // includes the private task title or message body.
    await database.insert(organizationPublications).values({
      organizationId: harness.organizationId,
      repositoryId: harness.repositoryId,
      issueNumber: 9,
      issueUrl: 'https://github.com/acme/widgets/issues/9',
      issueTitle: 'Published from a private discussion',
      sourceOwnerId: ownerA,
      prNumber: 13,
      prUrl: 'https://github.com/acme/widgets/pull/13',
      prState: 'open',
      checksState: 'unknown',
    });
    const activity = parseActivity(await getActivity('Rikkanary'));
    const published = activity.items.find((item) => item.issue.number === 9);
    expect(published?.source.loginName).toBe('Xero-Blip');
    expect(JSON.stringify(activity)).not.toContain('A private task');
    expect(JSON.stringify(activity)).not.toContain('A secret message body');

    // The SSE replay applies the same owner gate: B receives a repository-level
    // event but not A's private conversation event.
    const repositoryEvent = await database.transaction((transaction) =>
      appendEvent(transaction, {
        type: 'runtime.state_changed',
        source: 'test',
        repositoryId: harness.repositoryId,
        payload: { status: 'online', detail: 'repository level' },
      }),
    );
    const privateEvent = await database.transaction((transaction) =>
      appendEvent(transaction, {
        type: 'message.created',
        source: 'test',
        repositoryId: harness.repositoryId,
        conversationId: conversation.id,
        taskId: task.id,
        payload: { messageId: randomUUID(), direction: 'inbound' },
      }),
    );
    if (!repositoryEvent || !privateEvent) throw new Error('event insert returned no row');

    const address = await harness.app.listen({ port: 0, host: '127.0.0.1' });
    const baseUrl = address.replace(/\/$/, '');
    const controller = new AbortController();
    const response = await fetch(`${baseUrl}/api/v1/events?after=0`, {
      headers: {
        cookie: ownerB,
        accept: 'text/event-stream',
      },
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    const body = await readSome(response, 400);
    controller.abort();
    expect(body).toContain(repositoryEvent.id);
    expect(body).not.toContain(privateEvent.id);
    expect(body).not.toContain('A secret message body');

    // Cleanup deletes the conversation and task; the event foreign keys become
    // null but the persisted owner must keep the private replay out of B's feed.
    await database.delete(conversations).where(eq(conversations.id, conversation.id));
    const cleanedController = new AbortController();
    const cleanedResponse = await fetch(`${baseUrl}/api/v1/events?after=0`, {
      headers: { cookie: ownerB, accept: 'text/event-stream' },
      signal: cleanedController.signal,
    });
    const cleanedForB = await readSome(cleanedResponse, 400);
    cleanedController.abort();
    expect(cleanedForB).not.toContain(privateEvent.id);

    const ownerAController = new AbortController();
    const ownerAResponse = await fetch(`${baseUrl}/api/v1/events?after=0`, {
      headers: {
        cookie: harness.cookiesByLogin.get('Xero-Blip')!,
        accept: 'text/event-stream',
      },
      signal: ownerAController.signal,
    });
    const replayForA = await readSome(ownerAResponse, 400);
    ownerAController.abort();
    expect(replayForA).toContain(privateEvent.id);
  }, 20_000);

  it('does not let restoring a removed repository recreate a second shared target', async () => {
    await harness.database
      .update(repositories)
      .set({ deletionState: 'removed', removedAt: new Date() })
      .where(eq(repositories.id, harness.repositoryId));
    const rebound = await bind('sutrasky', 'acme/second');
    expect(rebound.statusCode).toBe(200);
    const [second] = await harness.database
      .select()
      .from(repositories)
      .where(eq(repositories.fullName, 'acme/second'));
    expect(second?.organizationId).toBe(harness.organizationId);
    expect(second?.pendingBindingToken).toBeNull();
    expect(rebound.json().data.organization.repository.id).toBe(second!.id);
    expect((await listRepositories('Xero-Blip')).body).toContain(second!.id);

    const restore = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/repositories',
      headers: { cookie: harness.cookiesByLogin.get('sutrasky')! },
      payload: { fullName: 'acme/widgets' },
    });
    expect(restore.statusCode).toBe(409);
    expect(restore.json().error.message).toContain('第二个共享目标');

    const activeTargets = await harness.database
      .select({ id: repositories.id, fullName: repositories.fullName })
      .from(repositories)
      .where(
        and(
          eq(repositories.organizationId, harness.organizationId),
          sql`${repositories.deletionState} <> 'removed'`,
        ),
      );
    expect(activeTargets).toEqual([{ id: second!.id, fullName: 'acme/second' }]);
  });

  it('serialises a concurrent restore and bind so at most one shared target survives', async () => {
    process.env.TEST_BRIDGE_TOKEN = 'repository-specific-token-0123456789';
    const liveBridge = `http://127.0.0.1:${(modeBridge.address() as { port: number }).port}`;
    await harness.database
      .update(repositories)
      .set({ deletionState: 'removed', removedAt: new Date() })
      .where(eq(repositories.fullName, 'acme/second'));
    // Give the pending row a usable Runtime binding so the bind can actually
    // complete when it wins the organisation lock.
    await harness.database
      .update(repositories)
      .set({ bridgeUrl: liveBridge, bridgeCredentialRef: 'TEST_BRIDGE_TOKEN' })
      .where(eq(repositories.fullName, 'acme/admin-new'));
    const cookie = { cookie: harness.cookiesByLogin.get('sutrasky')! };
    try {
      const [restore, bindNew] = await Promise.all([
        harness.app.inject({
          method: 'POST',
          url: '/api/v1/repositories',
          headers: cookie,
          payload: { fullName: 'acme/widgets' },
        }),
        harness.app.inject({
          method: 'POST',
          url: `/api/v1/organizations/${harness.organizationId}/repository`,
          headers: cookie,
          payload: { fullName: 'acme/admin-new' },
        }),
      ]);
      const statuses = [restore.statusCode, bindNew.statusCode];
      const succeeded = (status: number) => status >= 200 && status < 300;
      if (!statuses.every((status) => succeeded(status) || status === 409)) {
        throw new Error(
          `unexpected statuses ${statuses.join(',')}: restore=${restore.body} bind=${bindNew.body}`,
        );
      }
      // Both requests take the organisation lock, so they cannot both succeed.
      // Both requests take the organisation lock, so exactly one wins.
      expect(statuses.filter(succeeded)).toHaveLength(1);
      expect(statuses.filter((status) => status === 409)).toHaveLength(1);

      // The restore is refused while another repository holds a pending or
      // confirmed target, so a losing bind can leave zero targets but never two.
      const activeTargets = await harness.database
        .select({ id: repositories.id, fullName: repositories.fullName })
        .from(repositories)
        .where(
          and(
            or(
              eq(repositories.organizationId, harness.organizationId),
              eq(repositories.pendingOrganizationId, harness.organizationId),
            ),
            sql`${repositories.deletionState} <> 'removed'`,
          ),
        );
      expect(activeTargets.length).toBeLessThanOrEqual(1);
    } finally {
      // Restore the deterministic state the remaining assertions expect: the
      // original widgets target active, no second target, no admin-new row.
      await harness.database
        .delete(repositories)
        .where(eq(repositories.fullName, 'acme/admin-new'));
      await harness.database
        .update(repositories)
        .set({ deletionState: 'none', removedAt: null, status: 'active' })
        .where(eq(repositories.id, harness.repositoryId));
      await harness.database
        .update(repositories)
        .set({ deletionState: 'removed', removedAt: new Date() })
        .where(eq(repositories.fullName, 'acme/second'));
    }
  });

  it('rejects every Chat and Superagent management call before the backend without admin unlock', async () => {
    const member = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/chat/profile',
      headers: { cookie: harness.cookiesByLogin.get('Xero-Blip')! },
    });
    expect(member.statusCode).toBe(403);

    const lockedAdmin = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/chat/profile',
      headers: { cookie: harness.cookiesByLogin.get('sutrasky:locked')! },
    });
    expect(lockedAdmin.statusCode).toBe(403);

    const unlockedAdmin = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/chat/profile',
      headers: { cookie: harness.cookiesByLogin.get('sutrasky')! },
    });
    // It reaches the backend proxy now, which fails closed because the chat
    // agent socket is not configured in this test. A 503 here proves the
    // authorization gate allowed only the unlocked administrator through.
    expect(unlockedAdmin.statusCode).not.toBe(403);

    const settings = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/repositories/${harness.repositoryId}/superagent/settings`,
      headers: { cookie: harness.cookiesByLogin.get('Xero-Blip')! },
    });
    expect(settings.statusCode).toBe(403);

    // The deployment identity's repository inventory and repository
    // configuration are administrator-only surfaces.
    const memberInventory = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/github/repositories',
      headers: { cookie: harness.cookiesByLogin.get('Xero-Blip')! },
    });
    expect(memberInventory.statusCode).toBe(403);
    const lockedInventory = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/github/repositories',
      headers: { cookie: harness.cookiesByLogin.get('sutrasky:locked')! },
    });
    expect(lockedInventory.statusCode).toBe(403);
    const memberAdd = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/repositories',
      headers: { cookie: harness.cookiesByLogin.get('Xero-Blip')! },
      payload: { fullName: 'acme/admin-new' },
    });
    expect(memberAdd.statusCode).toBe(403);
    const memberPrepare = await harness.app.inject({
      method: 'POST',
      url: `/api/v1/repositories/${harness.repositoryId}/prepare`,
      headers: { cookie: harness.cookiesByLogin.get('Xero-Blip')! },
    });
    expect(memberPrepare.statusCode).toBe(403);

    const adminInventory = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/github/repositories',
      headers: { cookie: harness.cookiesByLogin.get('sutrasky')! },
    });
    expect(adminInventory.statusCode).toBe(200);
    const adminAdd = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/repositories',
      headers: { cookie: harness.cookiesByLogin.get('sutrasky')! },
      payload: { fullName: 'acme/admin-new' },
    });
    expect(adminAdd.statusCode).toBe(201);
  });
});

async function readSome(response: Response, timeoutMs: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: string[] = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const race = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(
          () => resolve({ done: true, value: undefined }),
          Math.max(1, deadline - Date.now()),
        ),
      ),
    ]);
    if (race.done) break;
    if (race.value) chunks.push(Buffer.from(race.value).toString('utf8'));
  }
  await reader.cancel().catch(() => {});
  return chunks.join('');
}

// A membership row must exist for the seeded accounts; this guards the seed used
// by every test above against a silent schema/seed regression.
describe('organisation membership seed', () => {
  it('adds every fixed account exactly once', async () => {
    const members = await harness.database
      .select()
      .from(organizationMembers)
      .where(eq(organizationMembers.organizationId, harness.organizationId));
    expect(members).toHaveLength(5);
    const organizationRows = await harness.database.select().from(organizations);
    expect(organizationRows).toHaveLength(1);
  });
});
