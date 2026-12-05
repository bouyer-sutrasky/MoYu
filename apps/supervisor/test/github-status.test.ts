import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { SupervisorConfig } from '../src/config';
import { InstanceManager } from '../src/manager';

const repositoryId = '00000000-0000-4000-8000-000000000001';
let root: string;
let socketPath: string;
let broker: Server;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'moyu-status-'));
  socketPath = join(root, 'broker.sock');
  broker = createServer((request, response) => {
    const supplied = (request.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    response.setHeader('content-type', 'application/json');
    if (request.url === '/token' && supplied === 'client-token') {
      response.end(JSON.stringify({ token: 'scoped', expiresAt: Date.now() + 3_600_000 }));
      return;
    }
    response.writeHead(401);
    response.end(JSON.stringify({ error: 'invalid token' }));
  });
  await new Promise<void>((resolve) => broker.listen(socketPath, resolve));
});

afterAll(() => {
  broker.close();
  rmSync(root, { recursive: true, force: true });
});

describe('github credential generation status', () => {
  function setup() {
    const instanceEnvDir = join(root, 'instances');
    mkdirSync(instanceEnvDir, { recursive: true });
    const dshHome = join(root, 'dsh');
    mkdirSync(join(dshHome, 'homes', 'profile'), { recursive: true });
    writeFileSync(
      join(instanceEnvDir, `${repositoryId}.env`),
      [
        `MOYU_GITHUB_BROKER_SOCKET=${socketPath}`,
        'MOYU_GITHUB_BROKER_TOKEN=client-token',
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
    const instance = {
      repositoryId,
      fullName: 'acme/widgets',
      defaultBranch: 'main',
      state: 'online',
      desiredState: 'online',
      pid: process.pid,
      profile: 'profile',
      bridgePort: 9,
      ownership: {},
    };
    const store = {
      getRepository: async () => repository,
      getInstance: async () => instance,
      updateInstance: async () => undefined,
      listInstances: async () => [instance],
    };
    const config = {
      dshHome,
      instanceEnvDir,
      pinned: new Map(),
    } as unknown as SupervisorConfig;
    const manager = new InstanceManager(
      config,
      store as never,
      { info: () => undefined, warn: () => undefined, error: () => undefined } as never,
    );
    return { manager, instance };
  }

  it('distinguishes prepared credentials from the current adopted generation', async () => {
    const { manager, instance } = setup();
    const prepared = await manager.githubCredentialStatus(repositoryId);
    expect(prepared.prepared).toBe(true);
    expect(prepared.current).toBe(false);
    (manager as unknown as { adoptRuntimeHandle: (row: unknown) => void }).adoptRuntimeHandle(
      instance,
    );
    const current = await manager.githubCredentialStatus(repositoryId);
    expect(current.prepared).toBe(true);
    expect(current.current).toBe(true);
    expect(current.brokerReady).toBe(true);
  });
});
