import {
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnOptions,
} from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SupervisorConfig } from '../src/config';
import {
  GIT_CACHE_DIRECTORY,
  GIT_HTTP_TRANSPORT_ARGS,
  explainGitFailure,
  githubHttpsUrl,
  parseGitProgress,
  pickForwardedNetworkEnvironment,
  RepositoryGitCache,
} from '../src/git-cache';
import { buildInstancePrepareCommand } from '../src/manager';
import type { InstanceRow, RepositoryRow, SupervisorStore } from '../src/store';

const roots: string[] = [];
const tlsError = 'GnuTLS recv error (-110): The TLS connection was non-properly terminated.';

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, argv: string[]): string =>
  execFileSync('git', argv, { cwd, encoding: 'utf8' }).trim();

/** A local bare repository with one commit; no network or GitHub credentials are used. */
function originRepository(
  root: string,
  name = 'origin',
): { origin: string; work: string; commit: string } {
  const origin = join(root, `${name}.git`);
  const work = join(root, `${name}-seed`);
  git(root, ['init', '--bare', '--initial-branch=main', origin]);
  git(root, ['init', '--initial-branch=main', work]);
  git(work, ['config', 'user.name', 'MoYu Test']);
  git(work, ['config', 'user.email', 'test@example.invalid']);
  writeFileSync(join(work, 'README.md'), 'first\n');
  git(work, ['add', '.']);
  git(work, ['commit', '-m', 'first']);
  git(work, ['remote', 'add', 'origin', origin]);
  git(work, ['push', '-q', 'origin', 'main']);
  return { origin, work, commit: git(work, ['rev-parse', 'HEAD']) };
}

function instanceRow(repositoryId: string): InstanceRow {
  return {
    repositoryId,
    fullName: 'acme/widgets',
    defaultBranch: 'main',
    state: 'sleeping',
    desiredState: 'sleeping',
    reasonCode: 'never_started',
    reasonDetail: null,
    waitingFor: null,
    queuePriority: 100,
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
    attemptCount: 0,
    errorCode: null,
    errorDetail: null,
    memoryCurrentBytes: null,
    memoryPeakBytes: null,
    memoryLimitBytes: null,
    memoryEvents: {},
    resourceState: 'unknown',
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
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function harness(
  remote: string,
  options: { timeoutMs?: number; identity?: { uid: number; gid: number } } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'moyu-git-cache-'));
  roots.push(root);
  const worktreeRoot = join(root, 'worktrees');
  mkdirSync(join(worktreeRoot, 'p1'), { recursive: true });
  const repositoryId = '11111111-1111-4111-8111-111111111111';
  const row = instanceRow(repositoryId);
  const repository: RepositoryRow = {
    id: repositoryId,
    ownerId: '22222222-2222-4222-8222-222222222222',
    organizationId: null,
    pendingOrganizationId: null,
    pendingBindingToken: null,
    pendingBindingStartedAt: null,
    fullName: 'acme/widgets',
    defaultBranch: 'main',
    bridgeUrl: null,
    bridgeCredentialRef: null,
    checkCommands: null,
    status: 'provisioning',
    deletionState: 'none',
  };
  const updates: Partial<InstanceRow>[] = [];
  const store = {
    getRepository: async () => ({ ...repository }),
    getInstance: async () => row,
    listInstances: async () => [row],
    updateInstance: async (_id: string, fields: Partial<InstanceRow>) => {
      Object.assign(row, fields);
      updates.push(fields);
    },
  } as unknown as SupervisorStore;
  const config = {
    worktreeRoot,
    repoPrepareTimeoutMs: options.timeoutMs ?? 30_000,
    pinned: new Map(),
    reviewCheckSetpriv: '/usr/bin/setpriv',
  } as unknown as SupervisorConfig;
  let setpriv = config.reviewCheckSetpriv;
  if (options.identity) {
    // The unit test host may not hold CAP_SETUID, so stand in for setpriv with a
    // script that drops the option list and executes exactly what follows `--`.
    setpriv = join(root, 'fake-setpriv');
    writeFileSync(setpriv, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n');
    chmodSync(setpriv, 0o755);
    config.reviewCheckSetpriv = setpriv;
    config.pinned.set('acme/widgets', {
      repository: 'acme/widgets',
      profile: 'p1',
      dshPort: 0,
      bridgePort: 0,
      runtimeUid: options.identity.uid,
      runtimeGid: options.identity.gid,
      runtimeHome: join(root, 'identity-home'),
    });
  }
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  const cacheFor = (url: string) =>
    new RepositoryGitCache(config, store, logger as never, {
      remoteUrl: () => url,
      env: { GIT_ALLOW_PROTOCOL: 'file:ext' },
    });
  return {
    root,
    worktreeRoot,
    repositoryId,
    row,
    updates,
    store,
    config,
    logger,
    setpriv,
    cacheFor,
    cache: cacheFor(remote),
  };
}

async function waitForRow(
  row: InstanceRow,
  state: InstanceRow['gitState'],
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (row.gitState !== state) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${state}; last=${row.gitState} ${row.gitDetail}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('repository Git copy preparation', () => {
  it('clones a bare mirror once and reports the real ready commit', async () => {
    const h = harness('');
    const { origin, commit } = originRepository(h.root);
    const cache = h.cacheFor(origin);
    const started = await cache.begin(h.repositoryId);
    expect(started.gitState).toBe('preparing');
    await waitForRow(h.row, 'ready');
    expect(h.row.gitHead).toBe(commit);
    expect(h.row.gitProgress).toBe(100);
    const directory = join(h.worktreeRoot, 'p1', GIT_CACHE_DIRECTORY);
    expect(git(directory, ['rev-parse', '--is-bare-repository'])).toBe('true');
    expect(git(directory, ['config', '--get', 'remote.origin.url'])).toBe(origin);
    expect(git(directory, ['rev-parse', 'refs/heads/main'])).toBe(commit);
    expect(h.updates.some((update) => update.gitPhase === 'verifying')).toBe(true);
  });

  it('clones and updates the mirror through setpriv with git named after --', async () => {
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    const h = harness('', { identity: { uid, gid } });
    const { origin, work } = originRepository(h.root);
    const calls: { command: string; args: string[] }[] = [];
    const recordingSpawn = (
      command: string,
      args: readonly string[],
      options: SpawnOptions,
    ): ChildProcess => {
      calls.push({ command, args: [...args] });
      return spawn(command, args, options);
    };
    const cache = new RepositoryGitCache(h.config, h.store, h.logger as never, {
      remoteUrl: () => origin,
      spawn: recordingSpawn,
      env: { GIT_ALLOW_PROTOCOL: 'file:ext' },
    });

    await cache.begin(h.repositoryId);
    await waitForRow(h.row, 'ready');
    expect(calls.some((call) => call.args.includes('clone'))).toBe(true);

    writeFileSync(join(work, 'next.txt'), 'next\n');
    git(work, ['add', '.']);
    git(work, ['commit', '-m', 'next']);
    git(work, ['push', '-q', 'origin', 'main']);
    const next = git(work, ['rev-parse', 'HEAD']);
    await cache.begin(h.repositoryId);
    await waitForRow(h.row, 'ready');
    expect(h.row.gitHead).toBe(next);
    expect(calls.some((call) => call.args.includes('fetch'))).toBe(true);

    for (const call of calls) {
      expect(call.command).toBe(h.setpriv);
      const separator = call.args.indexOf('--');
      expect(separator).toBeGreaterThanOrEqual(0);
      // Regression: without this literal `git`, setpriv executes `clone` and
      // reports "failed to execute clone: No such file or directory".
      expect(call.args[separator + 1]).toBe('git');
      if (call.args.includes('clone') || call.args.includes('fetch')) {
        const start = separator + 2;
        expect(call.args.slice(start, start + GIT_HTTP_TRANSPORT_ARGS.length)).toEqual(
          GIT_HTTP_TRANSPORT_ARGS,
        );
      }
    }
  });

  it.each([
    { error: tlsError, retryDelayMs: 0, attempts: 2, state: 'ready' },
    { error: tlsError, retryDelayMs: 0, attempts: 3, state: 'failed' },
    { error: 'Repository not found', retryDelayMs: 0, attempts: 1, state: 'failed' },
    { error: tlsError, retryDelayMs: 30_000, attempts: 1, state: 'failed' },
  ] as const)(
    'uses $attempts clone attempt(s) for "$error" with $retryDelayMs ms backoff',
    async ({ error, retryDelayMs, attempts, state }) => {
      const h = harness('');
      const { origin, commit } = originRepository(h.root);
      const warn = vi.spyOn(h.logger, 'warn');
      const clones: { args: readonly string[]; hadPartial: boolean }[] = [];
      const cache = new RepositoryGitCache(h.config, h.store, h.logger as never, {
        remoteUrl: () => origin,
        retryDelayMs,
        spawn: (command, args, options) => {
          if (args.includes('clone')) {
            const partial = args.at(-1)!;
            clones.push({ args, hadPartial: existsSync(partial) });
            if (clones.length === 1 || state === 'failed') {
              mkdirSync(partial);
              writeFileSync(join(partial, 'incomplete'), 'partial copy');
              return spawn(
                process.execPath,
                ['-e', 'console.error(process.argv[1]); process.exitCode = 128', error],
                options,
              );
            }
          }
          return spawn(command, args, options);
        },
      });

      await cache.begin(h.repositoryId);
      await waitForRow(h.row, state);
      expect(clones).toHaveLength(attempts);
      for (const clone of clones) {
        expect(clone.args.slice(0, GIT_HTTP_TRANSPORT_ARGS.length)).toEqual(
          GIT_HTTP_TRANSPORT_ARGS,
        );
        expect(clone.hadPartial).toBe(false);
      }
      expect(warn).toHaveBeenCalledTimes(attempts - 1);
      if (state === 'ready') {
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ event: 'supervisor.git_prepare_retry', attempt: 1 }),
          expect.any(String),
        );
        expect(h.row.gitHead).toBe(commit);
      } else {
        expect(h.row.gitDetail).toContain(error);
      }
      expect(h.row.gitAttempts).toBe(1);
      expect(readdirSync(join(h.worktreeRoot, 'p1'))).toEqual(
        state === 'ready' ? [GIT_CACHE_DIRECTORY] : [],
      );
    },
  );

  it('joins two concurrent preparations instead of starting a second clone', async () => {
    const h = harness('');
    const { origin } = originRepository(h.root);
    let cloneStarts = 0;
    const countingSpawn = (
      command: string,
      args: readonly string[],
      options: SpawnOptions,
    ): ChildProcess => {
      if (args.includes('clone') || args.includes('fetch')) cloneStarts += 1;
      return spawn(command, args, options);
    };
    const cache = new RepositoryGitCache(h.config, h.store, h.logger as never, {
      remoteUrl: () => origin,
      spawn: countingSpawn,
    });
    // Both calls enter before either has awaited the store update; this is the
    // exact interleaving that used to start two clones and bump attempts twice.
    const [first, second] = await Promise.all([
      cache.begin(h.repositoryId),
      cache.begin(h.repositoryId),
    ]);
    expect(first.gitState).toBe('preparing');
    expect(second.gitState).toBe('preparing');
    await waitForRow(h.row, 'ready');
    expect(h.row.gitAttempts).toBe(1);
    expect(cloneStarts).toBe(1);
    // Exactly one durable transition into `preparing`, not two reservations.
    expect(h.updates.filter((update) => update.gitAttempts !== undefined)).toHaveLength(1);
  });

  it('keeps preparing when the status read-back fails after the reservation', async () => {
    const h = harness('');
    const { origin } = originRepository(h.root);
    const read = h.store.getInstance.bind(h.store);
    let calls = 0;
    h.store.getInstance = async (repositoryId: string) => {
      calls += 1;
      // The reservation write succeeded; the immediate read-back fails once.
      if (calls === 2) throw new Error('status read-back failed');
      return read(repositoryId);
    };
    const cache = h.cacheFor(origin);
    const started = await cache.begin(h.repositoryId);
    // The caller still gets the reservation, not a rejected start.
    expect(started.gitState).toBe('preparing');
    await waitForRow(h.row, 'ready');
    expect(h.row.gitAttempts).toBe(1);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(h.row.gitState).toBe('ready');
  });

  it('updates a ready copy with new branch commits instead of cloning again', async () => {
    const h = harness('');
    const { origin, commit, work } = originRepository(h.root);
    const cache = h.cacheFor(origin);
    await cache.begin(h.repositoryId);
    await waitForRow(h.row, 'ready');
    expect(h.row.gitHead).toBe(commit);
    writeFileSync(join(work, 'next.txt'), 'next\n');
    git(work, ['add', '.']);
    git(work, ['commit', '-m', 'next']);
    git(work, ['push', '-q', 'origin', 'main']);
    const next = git(work, ['rev-parse', 'HEAD']);
    await cache.begin(h.repositoryId);
    await waitForRow(h.row, 'ready');
    expect(h.row.gitHead).toBe(next);
    expect(h.row.gitAttempts).toBe(2);
    const directory = join(h.worktreeRoot, 'p1', GIT_CACHE_DIRECTORY);
    expect(git(directory, ['rev-parse', 'refs/heads/main'])).toBe(next);
  });

  it('times out a slow preparation, cleans the partial copy and stays retryable', async () => {
    const h = harness('', { timeoutMs: 200 });
    const hang = join(h.root, 'hang-transport');
    writeFileSync(hang, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
    const cache = h.cacheFor(`ext::${hang}`);
    await cache.begin(h.repositoryId);
    await waitForRow(h.row, 'failed', 10_000);
    expect(h.row.gitDetail).toContain('超时');
    expect(h.row.gitState).toBe('failed');
    const profile = join(h.worktreeRoot, 'p1');
    expect(readdirSync(profile).filter((name) => name.startsWith(GIT_CACHE_DIRECTORY))).toEqual([]);
  });

  it('records a failed preparation without leaving a usable or partial copy', async () => {
    const h = harness(join(tmpdir(), 'moyu-no-such-remote.git'));
    await h.cache.begin(h.repositoryId);
    await waitForRow(h.row, 'failed');
    expect(h.row.gitDetail).toContain('仓库副本准备失败');
    const profile = join(h.worktreeRoot, 'p1');
    expect(readdirSync(profile).filter((name) => name.startsWith(GIT_CACHE_DIRECTORY))).toEqual([]);
  });

  it('retries at repository level after a failure and becomes ready', async () => {
    const h = harness(join(tmpdir(), 'moyu-no-such-remote.git'));
    await h.cache.begin(h.repositoryId);
    await waitForRow(h.row, 'failed');
    const { origin } = originRepository(h.root);
    const retry = h.cacheFor(origin);
    await retry.begin(h.repositoryId);
    await waitForRow(h.row, 'ready');
    expect(h.row.gitAttempts).toBe(2);
    expect(h.row.gitState).toBe('ready');
  });

  it('turns a preparation interrupted by a supervisor restart into a retryable failure', async () => {
    const h = harness('');
    const partial = join(h.worktreeRoot, 'p1', `${GIT_CACHE_DIRECTORY}.partial-1`);
    mkdirSync(partial, { recursive: true });
    writeFileSync(join(partial, 'half'), 'x');
    h.row.gitState = 'preparing';
    h.row.gitPhase = 'receiving';
    await h.cacheFor('').recover();
    expect(h.row.gitState).toBe('failed');
    expect(h.row.gitDetail).toContain('重启');
    expect(() => statSync(partial)).toThrow();
  });
});

describe('Git progress and failure explanation', () => {
  it.each([tlsError, 'RPC failed; HTTP/2 stream closed', 'fatal: early EOF'])(
    'explains a network failure and retains the Git diagnostic for "%s"',
    (stderr) => {
      const detail = explainGitFailure({ phase: 'connecting', timedOut: false, stderr });
      expect(detail).toContain('连接 GitHub 失败（阶段 connecting）');
      expect(detail).toContain(stderr);
    },
  );

  it('maps Git progress lines to phases and keeps an absent percentage absent', () => {
    const start = { phase: 'connecting' as const, percent: null, detail: null };
    expect(parseGitProgress('Receiving objects:  43% (430/1000), 1.2 MiB', start)).toMatchObject({
      phase: 'receiving',
      percent: 43,
    });
    expect(parseGitProgress('Resolving deltas:  71% (71/100)', start)).toMatchObject({
      phase: 'resolving',
      percent: 71,
    });
    expect(parseGitProgress('Receiving objects: 100% (1000/1000), done.', start)).toMatchObject({
      phase: 'finalizing',
      percent: 100,
    });
    expect(parseGitProgress('remote: Total 1000', start)).toMatchObject({
      phase: 'finalizing',
      percent: null,
    });
  });

  it('explains a timeout, an auth failure and a missing repository in Chinese', () => {
    expect(explainGitFailure({ phase: 'receiving', timedOut: true, stderr: '' })).toContain('超时');
    expect(
      explainGitFailure({
        phase: 'connecting',
        timedOut: false,
        stderr: 'Permission denied (publickey).',
      }),
    ).toContain('SSH 凭据');
    expect(
      explainGitFailure({
        phase: 'connecting',
        timedOut: false,
        stderr: 'Repository not found',
      }),
    ).toContain('仓库地址不存在');
  });
});

describe('forwarded network environment', () => {
  it('forwards proxy and CA settings and merges the bypass lists with loopback hosts', () => {
    const network = {
      HTTP_PROXY: 'http://proxy.example:8080',
      HTTPS_PROXY: 'http://proxy.example:8443',
      ALL_PROXY: 'socks5://proxy.example:1080',
      http_proxy: 'http://proxy.example:8081',
      https_proxy: 'http://proxy.example:8444',
      all_proxy: 'socks5://proxy.example:1081',
      SSL_CERT_FILE: '/etc/ca.pem',
      SSL_CERT_DIR: '/etc/certs',
      GIT_SSL_CAINFO: '/etc/git.pem',
      GIT_SSL_CAPATH: '/etc/git-certs',
    };
    const bypass = 'internal.example,localhost,sibling.example,127.0.0.1,::1';
    expect(
      pickForwardedNetworkEnvironment({
        ...network,
        NO_PROXY: 'internal.example, localhost',
        no_proxy: 'sibling.example,internal.example,,localhost',
        SUPERVISOR_TOKEN: 'fixture-secret',
      }),
    ).toEqual({ ...network, NO_PROXY: bypass, no_proxy: bypass });
    expect(pickForwardedNetworkEnvironment({ all_proxy: network.all_proxy })).toEqual({
      all_proxy: network.all_proxy,
      NO_PROXY: '127.0.0.1,localhost,::1',
      no_proxy: '127.0.0.1,localhost,::1',
    });
  });

  it('leaves bypass settings alone when no proxy is configured', () => {
    expect(pickForwardedNetworkEnvironment({ HTTPS_PROXY: '', NO_PROXY: '' })).toEqual({});
    expect(pickForwardedNetworkEnvironment({ no_proxy: 'internal.example' })).toEqual({
      no_proxy: 'internal.example',
    });
  });
});

describe('the task prepare command built from the repository copy', () => {
  it('uses the bound repository HTTPS origin for shared worktrees', () => {
    const prepare = buildInstancePrepareCommand({
      fullName: 'acme/widgets',
      githubAccount: 'Bouyer12',
      githubCommitEmail: '202233540+Bouyer12@users.noreply.github.com',
      cacheDir: '/worktrees/acme/.repository.git',
      remoteUrl: githubHttpsUrl('acme/widgets'),
    });
    expect(prepare).toContain("REMOTE='https://github.com/acme/widgets.git'");
    expect(prepare).toContain('-c http.version=HTTP/1.1');
  });

  function command(cacheDir: string, remote: string): string {
    return buildInstancePrepareCommand({
      fullName: 'acme/widgets',
      githubAccount: 'Bouyer12',
      githubCommitEmail: '202233540+Bouyer12@users.noreply.github.com',
      cacheDir,
      remoteUrl: remote,
    });
  }

  it('checks out the frozen commit from the copy without contacting the remote', () => {
    const root = mkdtempSync(join(tmpdir(), 'moyu-prepare-command-'));
    roots.push(root);
    const { origin, commit } = originRepository(root);
    const cache = join(root, 'cache.git');
    execFileSync('git', ['clone', '--mirror', origin, cache]);
    const destination = join(root, 'task');
    execFileSync('sh', ['-c', command(cache, origin)], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        DSH_SUPERAGENT_DIR: destination,
        DSH_SUPERAGENT_NAME: 'fix-t1',
        DSH_SUPERAGENT_WORKSPACE_BASE_COMMIT: commit,
        DSH_SUPERAGENT_WORKSPACE_BASE_BRANCH: 'main',
        // Any remote access would fail: the proof is that none is needed.
        GIT_SSH_COMMAND: 'false',
      },
    });
    expect(git(destination, ['rev-parse', 'HEAD'])).toBe(commit);
    expect(git(destination, ['config', '--get', 'remote.origin.url'])).toBe(origin);
    expect(git(destination, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('agent/fix-t1');
    expect(git(destination, ['config', '--get', 'user.name'])).toBe('Bouyer12');
    expect(git(destination, ['config', '--get', 'user.email'])).toBe(
      '202233540+Bouyer12@users.noreply.github.com',
    );
    expect(readdirSync(root).some((name) => name.includes('.preparing-'))).toBe(false);
  });

  it('fetches only the missing frozen commit when the copy is older than the branch', () => {
    const root = mkdtempSync(join(tmpdir(), 'moyu-prepare-fetch-'));
    roots.push(root);
    const { origin, commit, work } = originRepository(root);
    const cache = join(root, 'cache.git');
    execFileSync('git', ['clone', '--mirror', origin, cache]);
    writeFileSync(join(work, 'next.txt'), 'next\n');
    git(work, ['add', '.']);
    git(work, ['commit', '-m', 'next']);
    git(work, ['push', '-q', 'origin', 'main']);
    const next = git(work, ['rev-parse', 'HEAD']);
    const destination = join(root, 'task');
    execFileSync('sh', ['-c', command(cache, origin)], {
      cwd: root,
      env: {
        ...process.env,
        DSH_SUPERAGENT_DIR: destination,
        DSH_SUPERAGENT_NAME: 'fix-t2',
        DSH_SUPERAGENT_WORKSPACE_BASE_COMMIT: next,
        DSH_SUPERAGENT_WORKSPACE_BASE_BRANCH: 'main',
        GIT_TERMINAL_PROMPT: '0',
      },
      encoding: 'utf8',
    });
    expect(git(destination, ['rev-parse', 'HEAD'])).toBe(next);
    expect(git(destination, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('agent/fix-t2');
    expect(commit).not.toBe(next);
  });

  it.each([
    { branch: 'main', error: tlsError, transient: true },
    { branch: 'HEAD', error: tlsError, transient: true },
    { branch: 'main', error: 'fatal: Authentication failed', transient: false },
  ])('prepares a missing commit from $branch after "$error"', ({ branch, error, transient }) => {
    const root = mkdtempSync(join(tmpdir(), 'moyu-prepare-retry-'));
    roots.push(root);
    const { origin, work } = originRepository(root);
    const cache = join(root, 'cache.git');
    execFileSync('git', ['clone', '--mirror', origin, cache]);
    git(work, ['commit', '--allow-empty', '-m', 'frozen commit']);
    git(work, ['push', '-q', 'origin', 'main']);
    const commit = git(work, ['rev-parse', 'HEAD']);

    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const bin = join(root, 'bin');
    const fetchLog = join(root, 'fetch.log');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh
case " $* " in
  *" fetch --no-tags origin "*)
    if [ "$GIT_TERMINAL_PROMPT" != 0 ]; then exit 99; fi
    if [ ! -f "$TEST_FETCH_LOG" ]; then
      printf '%s\\n' "$*" >> "$TEST_FETCH_LOG"
      printf '%s\\n' "$TEST_FETCH_ERROR" >&2
      exit 128
    fi
    printf '%s\\n' "$*" >> "$TEST_FETCH_LOG"
    ;;
esac
exec "$TEST_REAL_GIT" "$@"
`,
      { mode: 0o755 },
    );
    const destination = join(root, 'task');
    const result = spawnSync('sh', ['-c', command(cache, origin)], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
        TEST_REAL_GIT: realGit,
        TEST_FETCH_LOG: fetchLog,
        TEST_FETCH_ERROR: error,
        DSH_SUPERAGENT_DIR: destination,
        DSH_SUPERAGENT_NAME: 'fix-retry',
        DSH_SUPERAGENT_WORKSPACE_BASE_COMMIT: commit,
        DSH_SUPERAGENT_WORKSPACE_BASE_BRANCH: branch,
        MOYU_GIT_FETCH_RETRY_DELAY_SECONDS: '0',
      },
    });

    expect(result.status, result.stderr).toBe(transient ? 0 : 128);
    const attempts = readFileSync(fetchLog, 'utf8').trim().split('\n');
    const ref = branch === 'HEAD' ? commit : '+refs/heads/main:refs/remotes/origin/main';
    expect(attempts).toHaveLength(transient ? 2 : 1);
    for (const attempt of attempts) {
      expect(attempt).toContain(
        `${GIT_HTTP_TRANSPORT_ARGS.join(' ')} fetch --no-tags origin ${ref}`,
      );
    }
    if (transient) {
      expect(git(destination, ['rev-parse', 'HEAD'])).toBe(commit);
      expect(result.stderr).not.toContain(error);
    } else {
      expect(result.stderr).toContain(error);
      expect(existsSync(destination)).toBe(false);
    }
    expect(readdirSync(root).filter((name) => /\.preparing-|\.fetch-err$/.test(name))).toEqual([]);
  });

  it('refuses to run when the repository copy is not ready and leaves no task directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'moyu-prepare-missing-'));
    roots.push(root);
    const destination = join(root, 'task');
    const result = spawnSync(
      'sh',
      ['-c', command(join(root, 'missing.git'), 'file:///nonexistent')],
      {
        cwd: root,
        env: {
          ...process.env,
          DSH_SUPERAGENT_DIR: destination,
          DSH_SUPERAGENT_NAME: 'fix-t3',
          DSH_SUPERAGENT_WORKSPACE_BASE_COMMIT: '0'.repeat(40),
          DSH_SUPERAGENT_WORKSPACE_BASE_BRANCH: 'main',
        },
        encoding: 'utf8',
      },
    );
    expect(result.status).toBe(75);
    expect(result.stderr).toContain('Git 副本尚未准备好');
    expect(() => statSync(destination)).toThrow();
    expect(readdirSync(root).some((name) => name.includes('.preparing-'))).toBe(false);
  });
});
