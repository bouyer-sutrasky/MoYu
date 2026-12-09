import { spawn } from 'node:child_process';
import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { SupervisorConfig } from '../src/config';
import type { SupervisorLogger } from '../src/logger';
import { InstanceManager } from '../src/manager';
import type { InstanceRow, RepositoryRow, SupervisorStore } from '../src/store';

const roots: string[] = [];
const children: number[] = [];

afterEach(() => {
  for (const pid of children.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
  trace: () => undefined,
  fatal: () => undefined,
  child: () => logger,
} as unknown as SupervisorLogger;

function baseInstance(): InstanceRow {
  return {
    repositoryId: '11111111-1111-4111-8111-111111111111',
    fullName: 'acme/widgets',
    defaultBranch: 'main',
    state: 'online',
    desiredState: 'online',
    reasonCode: 'listening',
    reasonDetail: null,
    waitingFor: null,
    queuePriority: 0,
    wakeRequestedAt: null,
    activationRequestedAt: null,
    lastActivityAt: null,
    lastProgressAt: null,
    lastStartedAt: null,
    lastOnlineAt: null,
    lastStoppedAt: null,
    lastHealthAt: null,
    pid: null,
    port: null,
    bridgePort: null,
    profile: 'p1',
    ownership: {},
    attemptCount: 1,
    errorCode: null,
    errorDetail: null,
    memoryCurrentBytes: null,
    memoryPeakBytes: null,
    memoryLimitBytes: null,
    memoryEvents: {},
    resourceState: 'ok',
    resourceDetail: null,
    resourceCheckedAt: null,
    gitState: 'none',
    gitPhase: null,
    gitProgress: null,
    gitDetail: null,
    gitStartedAt: null,
    gitFinishedAt: null,
    gitAttempts: 0,
    gitHead: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

/** A live process that plays the runtime the switch would otherwise stop. */
function liveRuntime(): number {
  const child = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
  if (!child.pid) throw new Error('no pid');
  child.unref();
  children.push(child.pid);
  return child.pid;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function harness(options: {
  socket: string;
  instance: InstanceRow;
  pendingBindingToken?: string | null;
}) {
  const root = mkdtempSync(join(tmpdir(), 'moyu-shared-switch-'));
  roots.push(root);
  const updates: Array<Record<string, unknown>> = [];
  let stopped = false;
  const repository: RepositoryRow = {
    id: options.instance.repositoryId,
    ownerId: '22222222-2222-4222-8222-222222222222',
    organizationId: null,
    // The platform records the intent before asking the supervisor to switch.
    pendingOrganizationId: '33333333-3333-4333-8333-333333333333',
    pendingBindingToken: options.pendingBindingToken ?? null,
    pendingBindingStartedAt: options.pendingBindingToken ? new Date() : null,
    fullName: 'acme/widgets',
    defaultBranch: 'main',
    bridgeUrl: null,
    bridgeCredentialRef: null,
    checkCommands: null,
    status: 'active',
    deletionState: 'none',
  };
  const store = {
    getRepository: async () => ({ ...repository }),
    getInstance: async () => ({ ...options.instance }),
    listInstances: async () => [{ ...options.instance }],
    updateInstance: async (_id: string, patch: Record<string, unknown>) => {
      updates.push(patch);
    },
    setBridgeBinding: async () => undefined,
    syncRepositoryStatus: async () => undefined,
  } as unknown as SupervisorStore;
  const config = {
    dshHome: join(root, 'dsh'),
    profileTemplateDir: join(root, 'profile-template'),
    profilePrefix: 'm6c',
    portRange: { start: 39_000, end: 39_020 },
    credentialsDir: join(root, 'credentials'),
    instanceEnvDir: join(root, 'instances'),
    logDir: join(root, 'logs'),
    worktreeRoot: join(root, 'worktrees'),
    pinned: new Map([
      [
        'acme/widgets',
        {
          repository: 'acme/widgets',
          profile: 'm6c-pinned',
          dshPort: 39_030,
          bridgePort: 39_031,
          runtimeUid: 65_533,
          runtimeGid: 65_533,
          runtimeHome: join(root, 'homes', 'pinned'),
        },
      ],
    ]),
    githubAppBrokerUid: 65_534,
    githubAppBrokerGid: 65_534,
    githubAppBrokerSocket: options.socket,
    githubAppBrokerTokensFile: join(root, 'broker-tokens.json'),
    githubAppRuntimeHelper: join(root, 'broker-helper.mjs'),
    githubCli: '/usr/bin/gh',
    reviewCheckSetpriv: '/usr/bin/setpriv',
    stopTimeoutMs: 1000,
  } as unknown as SupervisorConfig;
  const manager = new InstanceManager(config, store, logger);
  // Any stop attempt would flip this flag through the instance update path.
  const originalUpdate = store.updateInstance;
  store.updateInstance = async (id, patch) => {
    if (patch.desiredState === 'sleeping' || patch.state === 'stopping') stopped = true;
    return originalUpdate(id, patch);
  };
  return {
    manager,
    updates,
    stopped: () => stopped,
  };
}

/** A socket file whose broker already exited, as left behind by a crash. */
async function staleSocket(root: string): Promise<string> {
  const path = join(root, 'broker.sock');
  const child = spawn(
    process.execPath,
    [
      '-e',
      `require('node:net').createServer(() => {}).listen(${JSON.stringify(path)}, () => console.log('ready'))`,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  await new Promise<void>((resolve, reject) => {
    child.stdout?.once('data', () => resolve());
    child.once('error', reject);
  });
  child.kill('SIGKILL');
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  return path;
}

describe('shared credential switch', () => {
  it('refuses on a stale broker socket and never stops the running instance', async () => {
    const pid = liveRuntime();
    const instance = { ...baseInstance(), pid };
    const h = harness({
      socket: await staleSocket(mkdtempSync(join(tmpdir(), 'moyu-stale-'))),
      instance,
    });
    await expect(h.manager.switchGithubCredentials(instance.repositoryId)).rejects.toMatchObject({
      code: 'shared_binding_preflight_failed',
      statusCode: 409,
    });
    expect(h.stopped()).toBe(false);
    expect(h.updates).toHaveLength(0);
    // The live process the switch would have stopped is still running.
    expect(pidAlive(pid)).toBe(true);
  });

  it('refuses a superseded attempt before it can stop the instance', async () => {
    const pid = liveRuntime();
    const instance = { ...baseInstance(), pid };
    const root = mkdtempSync(join(tmpdir(), 'moyu-superseded-'));
    roots.push(root);
    const h = harness({
      socket: join(root, 'broker.sock'),
      instance,
      pendingBindingToken: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    await expect(
      h.manager.switchGithubCredentials(instance.repositoryId, {
        bindingToken: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      }),
    ).rejects.toMatchObject({
      code: 'binding_token_superseded',
      statusCode: 409,
    });
    // No stop, no preparation, no state write and no touched process.
    expect(h.stopped()).toBe(false);
    expect(h.updates).toHaveLength(0);
    expect(pidAlive(pid)).toBe(true);
  });

  it('preflights a personal row without writing anything', async () => {
    const pid = liveRuntime();
    const instance = { ...baseInstance(), pid };
    const root = mkdtempSync(join(tmpdir(), 'moyu-preflight-'));
    roots.push(root);
    const socket = join(root, 'missing.sock');
    const h = harness({ socket, instance });
    await expect(h.manager.sharedSwitchPreflight(instance.repositoryId)).rejects.toMatchObject({
      code: 'shared_binding_preflight_failed',
    });
    expect(h.updates).toHaveLength(0);
    expect(pidAlive(pid)).toBe(true);
    expect(lstatSafe(socket)).toBe(false);
  });
});

function lstatSafe(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
