import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildInstancePrepareCommand } from '../../src/manager';
import { readDeployment } from '../../src/deployment-config';
import { instanceIdentity, type RepositoryRow } from '../../src/store';
import { buildSupervisorServer } from '../../src/server';

const repositoryId = '00000000-0000-4000-8000-000000000001';
const ownerId = '00000000-0000-4000-8000-000000000002';
const organizationId = '00000000-0000-4000-8000-000000000003';
const sharedRepositories = [
  {
    id: '00000000-0000-4000-8000-000000000004',
    fullName: 'acme/shared',
    organizationId,
    pendingOrganizationId: null,
  },
  {
    id: '00000000-0000-4000-8000-000000000005',
    fullName: 'acme/pending',
    organizationId: null,
    pendingOrganizationId: organizationId,
  },
];
const personalGithubCli = '/opt/moyu/bin/gh-agent';

const PROFILE = `# test profile
- id: dsh-superagent
  config:
    stateDir: /tmp/state/p1
    promptMaxChars: 100000
    admissionContextMaxPages: 10
    admissionContextTimeoutMs: 15000
`;

describe('supervisor settings write boundary', () => {
  let root: string;
  let app: ReturnType<typeof buildSupervisorServer>;
  let instance: {
    repositoryId: string;
    fullName: string;
    state: 'online';
    port: number;
    profile: string;
    createdAt: Date;
  };
  let expectedInstanceId: string;
  let restartCalls: number;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'moyu-supervisor-boundary-'));
    mkdirSync(join(root, 'profiles', 'p1'), { recursive: true });
    writeFileSync(join(root, 'profiles', 'p1', 'cordis.patch.yml'), PROFILE, { mode: 0o600 });
    instance = {
      repositoryId,
      fullName: 'Bouyer12/settings-boundary',
      state: 'online',
      port: 9,
      profile: 'p1',
      createdAt: new Date('2026-03-01T00:00:00.000Z'),
    };
    expectedInstanceId = instanceIdentity(instance);
    restartCalls = 0;
    const config = {
      token: 'secret',
      dshHome: root,
      worktreeRoot: join(root, 'worktrees'),
      githubCli: personalGithubCli,
      githubAllowedUsers: ['Bouyer12'],
      githubAccount: 'Bouyer12',
      githubCommitEmail: 'agent@example.invalid',
      pinned: new Map([['acme/shared', { runtimeHome: join(root, 'pinned-home') }]]),
    };
    app = buildSupervisorServer({
      config: config as never,
      manager: {
        restart: async () => {
          restartCalls += 1;
          return { restarted: false, reason: 'active work' };
        },
      } as never,
      store: {
        getInstance: async (id: string) => {
          const shared = sharedRepositories.find((repository) => repository.id === id);
          return shared ? { ...instance, repositoryId: id, fullName: shared.fullName } : instance;
        },
        getRepository: async (id: string): Promise<RepositoryRow> => {
          const shared = sharedRepositories.find((repository) => repository.id === id);
          return {
            id,
            ownerId,
            fullName: shared?.fullName ?? instance.fullName,
            organizationId: shared?.organizationId ?? null,
            pendingOrganizationId: shared?.pendingOrganizationId ?? null,
            pendingBindingToken: null,
            pendingBindingStartedAt: null,
            defaultBranch: 'main',
            bridgeUrl: null,
            bridgeCredentialRef: null,
            checkCommands: null,
            status: 'active',
            deletionState: 'none',
          };
        },
        workspaceAllowedOwnerIds: async (repository: RepositoryRow) => [repository.ownerId],
      } as never,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined } as never,
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  });

  const auth = { authorization: 'Bearer secret' };

  it('rejects a missing or stale expected instance before proxying a settings write', async () => {
    const missing = await app.inject({
      method: 'PUT',
      url: `/control/v1/instances/${repositoryId}/panel/settings/executor`,
      headers: auth,
      payload: { value: {}, revision: 1 },
    });
    expect(missing.statusCode).toBe(422);

    const stale = await app.inject({
      method: 'PUT',
      url: `/control/v1/instances/${repositoryId}/panel/settings/executor`,
      headers: auth,
      payload: { value: {}, revision: 1, expectedInstanceId: 'old-instance' },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: 'instance_changed' } });
  });

  it('rejects managed executor fields with a field path and does not call the runtime', async () => {
    const response = await app.inject({
      method: 'PUT',
      url: `/control/v1/instances/${repositoryId}/panel/settings/executor`,
      headers: auth,
      payload: {
        value: { maxWorkers: 2, directory: '/tmp/other', prepare: 'rm -rf /' },
        revision: 1,
        expectedInstanceId,
      },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({
      error: { code: 'managed_field' },
      issues: expect.arrayContaining([
        expect.objectContaining({ path: 'maxWorkers' }),
        expect.objectContaining({ path: 'directory' }),
        expect.objectContaining({ path: 'prepare' }),
      ]),
    });
  });

  it('passes a value with the managed fields intact through to the panel boundary', async () => {
    const prepare = buildInstancePrepareCommand({
      fullName: instance.fullName,
      githubAccount: 'Bouyer12',
      githubCommitEmail: 'agent@example.invalid',
      cacheDir: join(root, 'worktrees', 'p1', '.repository.git'),
    });
    const response = await app.inject({
      method: 'PUT',
      url: `/control/v1/instances/${repositoryId}/panel/settings/executor`,
      headers: auth,
      payload: {
        value: {
          maxWorkers: 1,
          directory: join(root, 'worktrees', 'p1'),
          prepare,
          blockedCommands: ['rm -rf /'],
        },
        revision: 1,
        expectedInstanceId,
      },
    });
    // The fake port has no runtime; the important point is that validation did
    // not reject the request before the fixed panel call.
    expect(response.statusCode).toBe(503);
  });

  it.each(sharedRepositories)('enforces HTTPS and broker CLI for $fullName', async (row) => {
    const id = instanceIdentity({ ...instance, repositoryId: row.id });
    const directory = join(root, 'worktrees', 'p1');
    const input = {
      fullName: row.fullName,
      githubAccount: 'Bouyer12',
      githubCommitEmail: 'agent@example.invalid',
      cacheDir: join(directory, '.repository.git'),
    };
    const save = (block: string, value: Record<string, unknown>) =>
      app.inject({
        method: 'PUT',
        url: `/control/v1/instances/${row.id}/panel/settings/${block}`,
        headers: auth,
        payload: { value, revision: 1, expectedInstanceId: id },
      });
    const prepare = buildInstancePrepareCommand({
      ...input,
      remoteUrl: `https://github.com/${row.fullName}.git`,
    });
    const executor = { maxWorkers: 1, directory, prepare };
    const runtimeHome = row.organizationId ? join(root, 'pinned-home') : join(root, 'homes', 'p1');
    const github = { repository: row.fullName, cli: join(runtimeHome, 'bin', 'gh') };

    expect((await save('executor', executor)).statusCode).toBe(503);
    expect((await save('source:github', { config: github })).statusCode).toBe(503);

    const ssh = await save('executor', {
      ...executor,
      prepare: buildInstancePrepareCommand(input),
    });
    expect(ssh.statusCode).toBe(422);
    expect(ssh.json()).toMatchObject({
      error: { code: 'managed_field' },
      issues: [expect.objectContaining({ path: 'prepare' })],
    });
    const personal = await save('source:github', { config: { ...github, cli: personalGithubCli } });
    expect(personal.statusCode).toBe(422);
    expect(personal.json()).toMatchObject({
      error: { code: 'managed_field' },
      issues: [expect.objectContaining({ path: 'config.cli' })],
    });
  });

  it('serializes two Deployment saves on the same revision and persists the first one', async () => {
    const path = join(root, 'profiles', 'p1', 'cordis.patch.yml');
    const before = readDeployment(readFileSync(path, 'utf8'));
    const payload = {
      ops: [{ op: 'set', path: ['promptMaxChars'], value: 400000 }],
      revision: before.revision,
      expectedInstanceId,
    };
    const [first, second] = await Promise.all([
      app.inject({
        method: 'PUT',
        url: `/control/v1/instances/${repositoryId}/deployment`,
        headers: auth,
        payload,
      }),
      app.inject({
        method: 'PUT',
        url: `/control/v1/instances/${repositoryId}/deployment`,
        headers: auth,
        payload,
      }),
    ]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
    const after = readDeployment(readFileSync(path, 'utf8'));
    expect(after.value.promptMaxChars).toBe(400000);
    expect(restartCalls).toBe(1);
    const ok = first.statusCode === 200 ? first : second;
    expect(ok.json()).toMatchObject({
      data: {
        saved: true,
        restarting: false,
        restartRequired: true,
        snapshot: { instanceId: expectedInstanceId },
      },
    });
  });
});
