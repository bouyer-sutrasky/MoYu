import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('a real Git credential request uses the broker helper, not the raw script entry', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'moyu-git-broker-'));
  const keyPath = join(temp, 'key.pem');
  const tokensPath = join(temp, 'tokens.json');
  const socketPath = join(temp, 'broker.sock');
  writeFileSync(
    keyPath,
    generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }),
    { mode: 0o400 },
  );
  writeFileSync(tokensPath, JSON.stringify({ 'git-client': 'acme/widgets' }), { mode: 0o600 });

  const api = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/repos/acme/widgets/installation') {
      response.end(JSON.stringify({ id: 77 }));
      return;
    }
    if (request.url === '/app/installations/77/access_tokens') {
      response.end(
        JSON.stringify({
          token: 'installation-token',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end('{}');
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  const apiBase = `http://127.0.0.1:${api.address().port}`;

  const brokerProcess = spawn(
    process.execPath,
    [new URL('./github-app-broker.mjs', import.meta.url).pathname],
    {
      env: {
        PATH: process.env.PATH,
        MOYU_GITHUB_APP_ID: '42',
        MOYU_GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
        MOYU_GITHUB_BROKER_SOCKET: socketPath,
        MOYU_GITHUB_BROKER_TOKENS_FILE: tokensPath,
        MOYU_GITHUB_API_BASE_URL: apiBase,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let brokerError = '';
  brokerProcess.stderr.on('data', (chunk) => (brokerError += chunk));
  t.after(() => {
    brokerProcess.kill('SIGTERM');
    api.closeAllConnections();
    api.close();
    rmSync(temp, { recursive: true, force: true });
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (existsSync(socketPath)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(existsSync(socketPath), `broker did not start: ${brokerError}`);

  const helper = new URL('./github-app-credential.mjs', import.meta.url).pathname;
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    MOYU_GITHUB_BROKER_SOCKET: socketPath,
    MOYU_GITHUB_BROKER_TOKEN: 'git-client',
    MOYU_GITHUB_REPOSITORY: 'acme/widgets',
    MOYU_GITHUB_API_BASE_URL: apiBase,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'credential.https://github.com.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'credential.https://github.com.helper',
    GIT_CONFIG_VALUE_1: `${process.execPath} ${helper} --git-credential`,
  };
  const fill = await new Promise((resolve, reject) => {
    const child = spawn('git', ['credential', 'fill'], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('exit', (code) => (code === 0 ? resolve({ stdout }) : reject(new Error(stderr))));
    child.stdin.end('protocol=https\nhost=github.com\npath=acme/widgets.git\n\n');
  });
  assert.match(fill.stdout, /username=x-access-token/);
  assert.match(fill.stdout, /password=installation-token/);

  // The same helper environment is present for a real cache clone and update.
  const source = join(temp, 'source');
  const remote = join(temp, 'remote.git');
  const cache = join(temp, 'cache');
  assert.equal(spawnSync('git', ['init', '-q', source]).status, 0);
  writeFileSync(join(source, 'README.md'), 'first\n');
  assert.equal(spawnSync('git', ['-C', source, 'add', '.']).status, 0);
  assert.equal(
    spawnSync('git', [
      '-C',
      source,
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@e',
      'commit',
      '-q',
      '-m',
      'first',
    ]).status,
    0,
  );
  assert.equal(spawnSync('git', ['clone', '-q', '--bare', source, remote]).status, 0);
  const clone = spawnSync('git', ['clone', '-q', remote, cache], { env });
  assert.equal(clone.status, 0, clone.stderr?.toString());
  writeFileSync(join(source, 'README.md'), 'second\n');
  assert.equal(spawnSync('git', ['-C', source, 'add', '.']).status, 0);
  assert.equal(
    spawnSync('git', [
      '-C',
      source,
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@e',
      'commit',
      '-q',
      '-m',
      'second',
    ]).status,
    0,
  );
  assert.equal(spawnSync('git', ['-C', source, 'push', '-q', remote, 'HEAD:main']).status, 0);
  const fetch = spawnSync('git', ['-C', cache, 'fetch', '-q', 'origin', 'main'], { env });
  assert.equal(fetch.status, 0, fetch.stderr?.toString());
});
