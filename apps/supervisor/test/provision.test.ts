import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { SupervisorConfig } from '../src/config';
import {
  assertSharedRuntimeIdentity,
  assertSharedSwitchPreflight,
  instanceProcessEnvironment,
  prepareInstance,
  requestBrokerToken,
} from '../src/provision';

const dynamicRepositoryId = '00000000-0000-4000-8000-000000000001';
const secondDynamicRepositoryId = '00000000-0000-4000-8000-000000000002';
const pinnedRepositoryId = '00000000-0000-4000-8000-000000000003';
const sharedRepositoryId = '00000000-0000-4000-8000-000000000004';

interface StoredInstance {
  repositoryId: string;
  state: string;
  desiredState: string;
  reasonCode: string;
  profile?: string | null;
  port?: number | null;
  bridgePort?: number | null;
}

describe('runtime home provisioning', () => {
  let root: string;
  let dshHome: string;
  let config: SupervisorConfig;
  let store: {
    getRepository: (id: string) => Promise<unknown>;
    getInstance: (id: string) => Promise<StoredInstance | null>;
    listInstances: () => Promise<StoredInstance[]>;
    setBridgeBinding: () => Promise<void>;
    createInstance: (
      id: string,
      state: string,
      desiredState: string,
      reasonCode: string,
      fields?: Record<string, unknown>,
    ) => Promise<void>;
    updateInstance: (id: string, fields: Record<string, unknown>) => Promise<void>;
  };
  const repositories = new Map<string, Record<string, unknown>>();
  const instances = new Map<string, StoredInstance>();

  /**
   * The same credential lookup `deploy/bin/gh-agent` performs: it resolves the
   * config from HOME unless GH_CONFIG_DIR is set, then hands it to `gh`. The
   * fixture proves the launched environment can resolve the account; it never
   * talks to GitHub.
   */
  function writeAccountFixture(): string {
    const path = join(root, 'gh-agent-account-check');
    writeFileSync(
      path,
      [
        '#!/bin/sh',
        ': "${HOME:=/nonexistent}"',
        ': "${GH_CONFIG_DIR:=$HOME/.config/gh-agent}"',
        'test -r "$GH_CONFIG_DIR/hosts.yml" || { echo "not logged in" >&2; exit 1; }',
        'grep -q "user: Bouyer12" "$GH_CONFIG_DIR/hosts.yml" || { echo "wrong account" >&2; exit 1; }',
        'echo \'{"login":"Bouyer12"}\'',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    return path;
  }

  let configBroker: { socket: string; tokens: string; helper: string };
  let brokerServer: ReturnType<typeof createHttpServer> | undefined;
  let handshakes = 0;

  function writeBrokerFixture(): void {
    const helper = join(root, 'github-app-credential.mjs');
    writeFileSync(helper, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const tokens = join(root, 'broker-tokens.json');
    writeFileSync(tokens, JSON.stringify({ legacy: 'other/repo' }), { mode: 0o600 });
    brokerServer = createHttpServer((request, response) => {
      const supplied = (request.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      const allowed = JSON.parse(readFileSync(tokens, 'utf8')) as Record<string, string>;
      const repo = allowed[supplied];
      if (request.url !== '/token' || !repo) {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'invalid token' }));
        return;
      }
      handshakes += 1;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ token: `scoped-${repo}`, expiresAt: Date.now() + 3_600_000 }));
    });
    configBroker = {
      socket: join(root, 'broker.sock'),
      tokens,
      helper,
    };
    brokerServer.listen(configBroker.socket);
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'moyu-provision-'));
    dshHome = join(root, 'dsh');
    const templateDir = join(root, 'profile-template');
    mkdirSync(join(templateDir, 'node_modules', 'dsh-superagent'), { recursive: true });
    writeFileSync(
      join(templateDir, 'cordis.patch.yml'),
      ['- id: dsh-superagent', '  config:', '    stateDir: __STATE_DIR__', ''].join('\n'),
      { mode: 0o600 },
    );
    // The supervisor's agent GitHub account. A runtime HOME without a copy of
    // this directory is exactly the field failure this test covers.
    mkdirSync(join(root, '.config', 'gh-agent'), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(root, '.config', 'gh-agent', 'hosts.yml'),
      ['github.com:', '    user: Bouyer12', '    oauth_token: test-token', ''].join('\n'),
      { mode: 0o600 },
    );
    writeBrokerFixture();
    mkdirSync(join(root, '.ssh'), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(root, '.ssh', 'config'),
      ['Host github.com', '  IdentityFile ' + join(root, '.ssh', 'id_ed25519'), ''].join('\n'),
      { mode: 0o600 },
    );
    writeFileSync(join(root, '.ssh', 'id_ed25519'), 'test-key', { mode: 0o600 });
    mkdirSync(dshHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(dshHome, '.env'), 'DSH_TEST=1\n', { mode: 0o400 });
    writeFileSync(join(dshHome, '.credentials.yaml'), 'test: true\n', { mode: 0o400 });

    repositories.set(dynamicRepositoryId, {
      id: dynamicRepositoryId,
      ownerId: 'owner',
      fullName: 'Bouyer12/dynamic-one',
      defaultBranch: 'main',
      bridgeUrl: null,
      bridgeCredentialRef: null,
      checkCommands: null,
      status: 'active',
    });
    repositories.set(secondDynamicRepositoryId, {
      ...(repositories.get(dynamicRepositoryId) as Record<string, unknown>),
      id: secondDynamicRepositoryId,
      fullName: 'Bouyer12/dynamic-two',
    });
    repositories.set(pinnedRepositoryId, {
      ...(repositories.get(dynamicRepositoryId) as Record<string, unknown>),
      id: pinnedRepositoryId,
      fullName: 'Bouyer12/pinned-one',
    });
    repositories.set(sharedRepositoryId, {
      ...(repositories.get(dynamicRepositoryId) as Record<string, unknown>),
      id: sharedRepositoryId,
      fullName: 'bouyer-sutrasky/shared-one',
      organizationId: 'org-1',
    });
    for (const id of [dynamicRepositoryId, secondDynamicRepositoryId, pinnedRepositoryId]) {
      (repositories.get(id) as Record<string, unknown>).organizationId = null;
    }

    store = {
      getRepository: async (id) => repositories.get(id) ?? null,
      getInstance: async (id) => instances.get(id) ?? null,
      listInstances: async () => [...instances.values()],
      setBridgeBinding: async () => undefined,
      createInstance: async (id, state, desiredState, reasonCode, fields = {}) => {
        instances.set(id, {
          repositoryId: id,
          state,
          desiredState,
          reasonCode,
          ...(fields as Partial<StoredInstance>),
        });
      },
      updateInstance: async (id, fields) => {
        const current = instances.get(id);
        if (current) Object.assign(current, fields);
      },
    };

    config = {
      dshHome,
      profileTemplateDir: templateDir,
      profilePrefix: 'm6c',
      portRange: { start: 39_000, end: 39_020 },
      credentialsDir: join(root, 'credentials'),
      instanceEnvDir: join(root, 'instances'),
      logDir: join(root, 'logs'),
      worktreeRoot: join(root, 'worktrees'),
      githubConfigDir: join(root, '.config', 'gh-agent'),
      pinned: new Map(),
    } as unknown as SupervisorConfig;
  });

  afterAll(() => {
    brokerServer?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('gives dynamically allocated profiles an isolated home that resolves the GitHub account', async () => {
    const first = await prepareInstance(config, store as never, dynamicRepositoryId);
    const second = await prepareInstance(config, store as never, secondDynamicRepositoryId);

    expect(first.profile).not.toBe(second.profile);
    expect(first.runtimeHome).toBe(join(dshHome, 'homes', first.profile));
    expect(second.runtimeHome).toBe(join(dshHome, 'homes', second.profile));
    expect(first.runtimeHome).not.toBe(second.runtimeHome);

    for (const prepared of [first, second]) {
      const home = prepared.runtimeHome!;
      expect(existsSync(join(home, '.config', 'gh-agent', 'hosts.yml'))).toBe(true);
      expect(existsSync(join(home, '.ssh', 'config'))).toBe(true);
      expect(existsSync(join(home, '.env'))).toBe(true);
      expect(existsSync(join(home, '.credentials.yaml'))).toBe(true);
      expect(lstatSync(join(home, 'profiles')).isSymbolicLink()).toBe(true);
      // The profile patch points the runtime state at this home, not the
      // shared supervisor state.
      const patch = readFileSync(
        join(dshHome, 'profiles', prepared.profile, 'cordis.patch.yml'),
        'utf8',
      );
      expect(patch).toContain(`stateDir: ${join(home, 'state', prepared.profile)}`);

      const environment = instanceProcessEnvironment(prepared, config, { PATH: '/usr/bin:/bin' });
      expect(environment.HOME).toBe(home);
      expect(environment.DSH_HOME).toBe(home);
      expect(environment.TMPDIR).toBe(join(home, 'tmp'));
      expect(environment.XDG_CACHE_HOME).toBe(join(home, 'cache'));
      // `dsh` loads the isolated `$HOME/.env` itself; the supervisor must not
      // silently merge the shared one into the process environment.
      expect(environment.DSH_TEST).toBe(undefined);
      expect(readFileSync(join(home, '.env'), 'utf8')).toContain('DSH_TEST=1');

      const account = execFileSync(writeAccountFixture(), [], { env: environment });
      expect(account.toString().trim()).toBe('{"login":"Bouyer12"}');
    }
  });

  it('keeps the pinned runtime home and identity regression intact', async () => {
    const pinnedHome = join(root, 'homes', 'pinned');
    (config.pinned as Map<string, unknown>).set('Bouyer12/pinned-one', {
      repository: 'Bouyer12/pinned-one',
      profile: 'm6c-pinned',
      dshPort: 39_030,
      bridgePort: 39_031,
      runtimeUid: process.getuid?.(),
      runtimeGid: process.getgid?.(),
      runtimeHome: pinnedHome,
    });

    const prepared = await prepareInstance(config, store as never, pinnedRepositoryId);
    expect(prepared.profile).toBe('m6c-pinned');
    expect(prepared.runtimeHome).toBe(pinnedHome);
    expect(prepared.runtimeUid).toBe(process.getuid?.());
    expect(existsSync(join(pinnedHome, '.config', 'gh-agent', 'hosts.yml'))).toBe(true);
    expect(existsSync(join(pinnedHome, 'profiles'))).toBe(true);
    expect(lstatSync(join(pinnedHome, 'profiles')).isSymbolicLink()).toBe(true);
  });

  it('rejects shared runtime identities equal to the Supervisor or broker', () => {
    const repository = {
      organizationId: 'org',
      fullName: 'bouyer-sutrasky/shared-one',
    } as never;
    const base = {
      ...config,
      githubAppBrokerUid: 65_534,
    } as SupervisorConfig;
    const supervisorUid = process.getuid?.();
    expect(() =>
      assertSharedRuntimeIdentity(base, repository, {
        runtimeUid: supervisorUid,
        runtimeGid: 65_533,
      }),
    ).toThrow(/Supervisor UID/);
    expect(() =>
      assertSharedRuntimeIdentity(base, repository, {
        runtimeUid: 65_534,
        runtimeGid: 65_533,
      }),
    ).toThrow(/broker UID/);
    expect(() =>
      assertSharedRuntimeIdentity(base, repository, {
        runtimeUid: 65_533,
        runtimeGid: 65_533,
      }),
    ).not.toThrow();
  });

  it('refuses a shared switch preflight before the old instance is stopped', async () => {
    const repository = {
      organizationId: 'org',
      pendingOrganizationId: null,
      fullName: 'bouyer-sutrasky/shared-one',
    } as never;
    const pinned = { runtimeUid: 65_533, runtimeGid: 65_533 };
    const missingUid = { ...config } as SupervisorConfig;
    await expect(assertSharedSwitchPreflight(missingUid, repository, pinned)).rejects.toThrow(
      /GITHUB_APP_BROKER_UID/,
    );
    await expect(assertSharedSwitchPreflight(missingUid, repository, pinned)).rejects.toMatchObject(
      { code: 'shared_binding_preflight_failed', statusCode: 409 },
    );

    const boundary = {
      ...config,
      githubAppBrokerUid: 65_534,
      githubAppBrokerSocket: configBroker.socket,
      githubAppBrokerTokensFile: configBroker.tokens,
      githubAppRuntimeHelper: configBroker.helper,
    } as SupervisorConfig;
    await expect(
      assertSharedSwitchPreflight(boundary, repository, pinned),
    ).resolves.toBeUndefined();
    await expect(
      assertSharedSwitchPreflight(
        { ...boundary, githubAppBrokerSocket: join(root, 'missing-broker.sock') },
        repository,
        pinned,
      ),
    ).rejects.toThrow(/broker socket is missing/);
  });

  it('refuses a stale broker socket even though the file still exists', async () => {
    // A broker that exited leaves its socket file behind. The path checks pass,
    // so only a real connection can tell the difference.
    const stale = join(root, 'stale-broker.sock');
    // SIGKILL a broker that already bound the socket: the kernel leaves the
    // socket file behind, which is exactly the crashed-broker field case.
    const broker = spawn(
      process.execPath,
      [
        '-e',
        `require('node:net').createServer(() => {}).listen(${JSON.stringify(stale)}, () => console.log('ready'))`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await new Promise<void>((resolve, reject) => {
      broker.stdout?.once('data', () => resolve());
      broker.once('error', reject);
    });
    broker.kill('SIGKILL');
    await new Promise<void>((resolve) => broker.once('exit', () => resolve()));
    expect(existsSync(stale)).toBe(true);
    expect(lstatSync(stale).isSocket()).toBe(true);

    const repository = {
      organizationId: 'org',
      pendingOrganizationId: null,
      fullName: 'bouyer-sutrasky/shared-one',
    } as never;
    const boundary = {
      ...config,
      githubAppBrokerUid: 65_534,
      githubAppBrokerSocket: stale,
      githubAppBrokerTokensFile: configBroker.tokens,
      githubAppRuntimeHelper: configBroker.helper,
    } as SupervisorConfig;
    await expect(
      assertSharedSwitchPreflight(
        boundary,
        repository,
        { runtimeUid: 65_533, runtimeGid: 65_533 },
        { assumeShared: true },
      ),
    ).rejects.toMatchObject({
      code: 'shared_binding_preflight_failed',
      statusCode: 409,
    });
    await expect(
      assertSharedSwitchPreflight(
        boundary,
        repository,
        { runtimeUid: 65_533, runtimeGid: 65_533 },
        { assumeShared: true },
      ),
    ).rejects.toThrow(/not accepting connections/);
  });

  it('assumes shared for a repository the platform has not recorded yet', async () => {
    const personal = {
      organizationId: null,
      pendingOrganizationId: null,
      fullName: 'bouyer-sutrasky/shared-one',
    } as never;
    const pinned = { runtimeUid: 65_533, runtimeGid: 65_533 };
    // Without a shared marker the real preflight is a no-op; the platform uses
    // `assumeShared` because it validates the target before writing the binding.
    await expect(
      assertSharedSwitchPreflight({ ...config } as SupervisorConfig, personal, pinned),
    ).resolves.toBeUndefined();
    await expect(
      assertSharedSwitchPreflight({ ...config } as SupervisorConfig, personal, pinned, {
        assumeShared: true,
      }),
    ).rejects.toThrow(/GITHUB_APP_BROKER_UID/);
  });

  it.skipIf(process.getuid?.() !== 0)(
    'wires shared repositories to the broker and never copies personal gh config',
    async () => {
      const sharedConfig = {
        ...config,
        pinned: new Map([
          [
            'bouyer-sutrasky/shared-one',
            {
              profile: 'shared',
              dshPort: 39_010,
              bridgePort: 39_011,
              runtimeUid: 65_533,
              runtimeGid: 65_533,
            },
          ],
        ]),
        githubAppBrokerUid: 65_534,
        githubAppBrokerGid: 65_534,
        githubAppBrokerSocket: configBroker.socket,
        githubAppBrokerTokensFile: configBroker.tokens,
        githubAppRuntimeHelper: configBroker.helper,
      } as SupervisorConfig;
      const prepared = await prepareInstance(sharedConfig, store as never, sharedRepositoryId);
      const home = prepared.runtimeHome!;
      expect(prepared.githubCli).toBe(join(home, 'bin', 'gh'));
      expect(existsSync(join(home, '.config', 'gh-agent', 'hosts.yml'))).toBe(false);
      expect(existsSync(join(home, '.ssh'))).toBe(false);
      expect(lstatSync(join(home, 'bin', 'gh')).isSymbolicLink()).toBe(true);
      const env = readFileSync(prepared.envFile, 'utf8');
      expect(env).toContain(`MOYU_GITHUB_BROKER_SOCKET=${configBroker.socket}`);
      expect(env).toContain('MOYU_GITHUB_REPOSITORY=bouyer-sutrasky/shared-one');
      expect(env).toContain('GIT_CONFIG_COUNT=2');
      expect(env).toContain('GIT_CONFIG_VALUE_0=\n');
      const tokens = JSON.parse(readFileSync(configBroker.tokens, 'utf8')) as Record<
        string,
        string
      >;
      expect(
        Object.values(tokens).filter((value) => value === 'bouyer-sutrasky/shared-one'),
      ).toHaveLength(1);
      expect(tokens.legacy).toBe('other/repo');
      const token = Object.entries(tokens).find(
        ([, value]) => value === 'bouyer-sutrasky/shared-one',
      )![0];
      expect(env).toContain(`MOYU_GITHUB_BROKER_TOKEN=${token}`);
      expect(env).toContain(`GIT_CONFIG_VALUE_1=${join(home, 'bin', 'git-credential-moyu-app')}`);
      const clientConfigPath = join(home, '.config', 'moyu-broker', 'client.json');
      expect(existsSync(clientConfigPath)).toBe(true);
      expect(lstatSync(clientConfigPath).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(clientConfigPath, 'utf8'))).toEqual({
        socket: configBroker.socket,
        token,
        repository: 'bouyer-sutrasky/shared-one',
      });
      expect(handshakes).toBeGreaterThan(0);
      const refreshed = await requestBrokerToken(
        configBroker.socket,
        token,
        'bouyer-sutrasky/shared-one',
      );
      expect(refreshed).toBe('scoped-bouyer-sutrasky/shared-one');

      // A later prepare while the instance is online must keep the running
      // generation's client token rather than revoking it.
      const again = await prepareInstance(sharedConfig, store as never, sharedRepositoryId);
      const againEnv = readFileSync(again.envFile, 'utf8');
      expect(againEnv).toContain(`MOYU_GITHUB_BROKER_TOKEN=${token}`);
    },
  );

  it.skipIf(process.getuid?.() !== 0)(
    'rejects a regular file that is not a Unix broker socket',
    async () => {
      const notSocket = join(root, 'not-a-socket');
      writeFileSync(notSocket, '');
      const broken = {
        ...config,
        pinned: new Map([
          [
            'bouyer-sutrasky/shared-one',
            {
              profile: 'shared',
              dshPort: 39_010,
              bridgePort: 39_011,
              runtimeUid: 65_533,
              runtimeGid: 65_533,
            },
          ],
        ]),
        githubAppBrokerUid: 65_534,
        githubAppBrokerGid: 65_534,
        githubAppBrokerSocket: notSocket,
        githubAppBrokerTokensFile: configBroker.tokens,
        githubAppRuntimeHelper: configBroker.helper,
      } as SupervisorConfig;
      await expect(prepareInstance(broken, store as never, sharedRepositoryId)).rejects.toThrow(
        /not a socket/,
      );
    },
  );

  it('refuses a shared repository without a pinned runtime identity', async () => {
    const unprepared = {
      ...config,
      githubAppBrokerUid: 65_534,
      githubAppBrokerGid: 65_534,
      githubAppBrokerSocket: configBroker.socket,
      githubAppBrokerTokensFile: configBroker.tokens,
      githubAppRuntimeHelper: configBroker.helper,
    } as SupervisorConfig;
    await expect(prepareInstance(unprepared, store as never, sharedRepositoryId)).rejects.toThrow(
      /pinned low-privilege/,
    );
  });

  it.skipIf(process.getuid?.() !== 0)(
    'blocks a shared repository when the broker socket is unavailable',
    async () => {
      const broken = {
        ...config,
        pinned: new Map([
          [
            'bouyer-sutrasky/shared-one',
            {
              profile: 'shared',
              dshPort: 39_010,
              bridgePort: 39_011,
              runtimeUid: 65_533,
              runtimeGid: 65_533,
            },
          ],
        ]),
        githubAppBrokerUid: 65_534,
        githubAppBrokerGid: 65_534,
        githubAppBrokerSocket: join(root, 'missing-broker.sock'),
        githubAppBrokerTokensFile: configBroker.tokens,
        githubAppRuntimeHelper: configBroker.helper,
      } as SupervisorConfig;
      await expect(prepareInstance(broken, store as never, sharedRepositoryId)).rejects.toThrow(
        /broker socket is missing/,
      );
    },
  );

  it('fails preparation with an actionable error when the supervisor has no GitHub config', async () => {
    const broken = { ...config, githubConfigDir: join(root, 'missing-gh-config') };
    await expect(
      prepareInstance(broken as never, store as never, pinnedRepositoryId),
    ).rejects.toThrow(/GitHub CLI configuration is missing/);
  });
});
