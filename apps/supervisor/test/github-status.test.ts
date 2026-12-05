import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { chownSync, chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { SupervisorConfig } from '../src/config';
import type { InstanceRow } from '../src/store';
import { InstanceManager } from '../src/manager';

const repositoryId = '00000000-0000-4000-8000-000000000001';
let root: string;
let socketPath: string;
let broker: Server;
const validTokens = new Set(['client-token']);
const isRoot = process.getuid?.() === 0;
const taskUid = isRoot ? 65_533 : (process.getuid?.() ?? 0);
const taskGid = isRoot ? 65_533 : (process.getgid?.() ?? 0);
const brokerGid = isRoot ? 65_534 : taskGid;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'moyu-status-'));
  socketPath = join(root, 'broker.sock');
  broker = createServer((request, response) => {
    const supplied = (request.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    response.setHeader('content-type', 'application/json');
    if (request.url === '/token' && validTokens.has(supplied)) {
      response.end(JSON.stringify({ token: 'scoped', expiresAt: Date.now() + 3_600_000 }));
      return;
    }
    response.writeHead(401);
    response.end(JSON.stringify({ error: 'invalid token' }));
  });
  await new Promise<void>((resolve) => broker.listen(socketPath, resolve));
  chmodSync(root, isRoot ? 0o755 : 0o700);
  if (isRoot) chownSync(socketPath, 65_534, brokerGid);
  chmodSync(socketPath, isRoot ? 0o660 : 0o600);
});

afterAll(() => {
  broker.close();
  rmSync(root, { recursive: true, force: true });
});

function runtimeProcess(token: string): ChildProcess {
  // Only the supplementary broker group grants socket access; the probe must
  // carry the Runtime's real supplementary groups, not --clear-groups.
  if (isRoot) {
    return spawn(
      '/usr/bin/setpriv',
      [`--reuid=${taskUid}`, `--regid=${taskGid}`, `--groups=${brokerGid}`, 'sleep', '30'],
      {
        stdio: 'ignore',
        env: {
          PATH: process.env.PATH,
          MOYU_GITHUB_BROKER_SOCKET: socketPath,
          MOYU_GITHUB_BROKER_TOKEN: token,
          MOYU_GITHUB_REPOSITORY: 'acme/widgets',
        },
      },
    );
  }
  return spawn('sleep', ['30'], {
    env: {
      PATH: process.env.PATH,
      MOYU_GITHUB_BROKER_SOCKET: socketPath,
      MOYU_GITHUB_BROKER_TOKEN: token,
      MOYU_GITHUB_REPOSITORY: 'acme/widgets',
    },
    stdio: 'ignore',
  });
}

describe('github credential generation status', () => {
  function setup(token: string, pid: number) {
    const instanceEnvDir = join(root, 'instances');
    mkdirSync(instanceEnvDir, { recursive: true });
    const dshHome = join(root, 'dsh');
    mkdirSync(join(dshHome, 'homes', 'profile'), { recursive: true });
    writeFileSync(
      join(instanceEnvDir, `${repositoryId}.env`),
      [
        `MOYU_GITHUB_BROKER_SOCKET=${socketPath}`,
        `MOYU_GITHUB_BROKER_TOKEN=${token}`,
        'MOYU_GITHUB_REPOSITORY=acme/widgets',
      ].join('\n'),
    );
    const repository = {
      id: repositoryId,
      ownerId: 'owner',
      organizationId: 'org',
      fullName: 'acme/widgets',
      defaultBranch: 'main',
      bridgeUrl: null,
      bridgeCredentialRef: null,
      checkCommands: null,
      status: 'active',
      deletionState: 'none',
    };
    const row = {
      repositoryId,
      fullName: 'acme/widgets',
      defaultBranch: 'main',
      state: 'online',
      desiredState: 'online',
      pid,
      profile: 'profile',
      bridgePort: 9,
      ownership: {},
    } as unknown as InstanceRow;
    const store = {
      getRepository: async () => repository,
      getInstance: async () => row,
      updateInstance: async () => undefined,
      listInstances: async () => [row],
    };
    const config = {
      dshHome,
      instanceEnvDir,
      pinned: new Map([
        [
          'acme/widgets',
          {
            profile: 'profile',
            dshPort: 1,
            bridgePort: 2,
            runtimeUid: taskUid,
            runtimeGid: taskGid,
          },
        ],
      ]),
      reviewCheckSetpriv: '/usr/bin/setpriv',
    } as unknown as SupervisorConfig;
    const manager = new InstanceManager(
      config,
      store as never,
      { info: () => undefined, warn: () => undefined, error: () => undefined } as never,
    );
    return { manager, row };
  }

  it('requires the running process credential, not only the prepared env', async () => {
    const first = runtimeProcess('client-token');
    const second = runtimeProcess('next-token');
    const cleanup = () => {
      first.kill('SIGTERM');
      second.kill('SIGTERM');
    };
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const { manager, row } = setup('client-token', first.pid!);
      const prepared = await manager.githubCredentialStatus(repositoryId);
      expect(prepared.prepared).toBe(true);
      expect(prepared.current).toBe(false);
      manager.adoptRuntimeHandle(row);
      const current = await manager.githubCredentialStatus(repositoryId);
      expect(current.current).toBe(true);

      // Rotate the on-disk token and revoke the old one. The still-running
      // process keeps the old token, so current must become false.
      validTokens.clear();
      validTokens.add('next-token');
      const rotated = setup('next-token', first.pid!);
      rotated.manager.adoptRuntimeHandle(rotated.row);
      const stale = await rotated.manager.githubCredentialStatus(repositoryId);
      expect(stale.prepared).toBe(true);
      expect(stale.current).toBe(false);

      // A controlled restart with the new token restores confirmation.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const restarted = setup('next-token', second.pid!);
      restarted.manager.adoptRuntimeHandle(restarted.row);
      const recovered = await restarted.manager.githubCredentialStatus(repositoryId);
      expect(recovered.current).toBe(true);
    } finally {
      cleanup();
    }
  });
});
