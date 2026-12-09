import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const helper = new URL('./github-app-credential.mjs', import.meta.url).pathname;
const broker = new URL('./github-app-broker.mjs', import.meta.url).pathname;
const temp = mkdtempSync(join(tmpdir(), 'moyu-app-broker-'));
const keyPath = join(temp, 'key.pem');
writeFileSync(
  keyPath,
  generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
    type: 'pkcs8',
    format: 'pem',
  }),
);
chmodSync(keyPath, 0o600);
const tokensPath = join(temp, 'tokens.json');
writeFileSync(tokensPath, JSON.stringify({ 'client-token': 'acme/widgets' }));
const socketPath = join(temp, 'broker.sock');
let scopedBody = null;

const api = createServer((request, response) => {
  response.setHeader('content-type', 'application/json');
  if (request.url === '/repos/acme/widgets/installation') {
    response.end(JSON.stringify({ id: 77, app_slug: 'moyu-test' }));
    return;
  }
  if (request.url === '/users/moyu-test%5Bbot%5D') {
    response.end(JSON.stringify({ login: 'moyu-test[bot]', id: 9001 }));
    return;
  }
  if (request.url === '/app/installations/77/access_tokens') {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      scopedBody = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      response.end(
        JSON.stringify({
          token: 'installation-token',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          permissions: scopedBody.permissions,
        }),
      );
    });
    return;
  }
  if (request.url === '/repos/acme/widgets') {
    response.end(JSON.stringify({ full_name: 'acme/widgets' }));
    return;
  }
  response.statusCode = 404;
  response.end(JSON.stringify({ message: 'not found' }));
});
await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
const { port } = api.address();
const base = `http://127.0.0.1:${port}`;

const brokerProcess = spawn(broker, [], {
  env: {
    ...process.env,
    MOYU_GITHUB_APP_ID: '42',
    MOYU_GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
    MOYU_GITHUB_BROKER_SOCKET: socketPath,
    MOYU_GITHUB_BROKER_TOKENS_FILE: tokensPath,
    MOYU_GITHUB_API_BASE_URL: base,
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});
let brokerError = '';
brokerProcess.stderr.on('data', (chunk) => (brokerError += chunk));
const ready = (async () => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (existsSync(socketPath)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`broker did not start: ${brokerError}`);
})();
await ready;

const env = {
  ...process.env,
  MOYU_GITHUB_BROKER_SOCKET: socketPath,
  MOYU_GITHUB_BROKER_TOKEN: 'client-token',
  MOYU_GITHUB_REPOSITORY: 'acme/widgets',
  MOYU_GITHUB_API_BASE_URL: base,
};
delete env.MOYU_GITHUB_APP_ID;
delete env.MOYU_GITHUB_APP_PRIVATE_KEY_PATH;
delete env.MOYU_GITHUB_BROKER_TOKENS_FILE;

test.after(() => {
  brokerProcess.kill('SIGTERM');
  api.closeAllConnections();
  api.close();
  rmSync(temp, { recursive: true, force: true });
});

test('broker scopes the installation token to the bound repository and permissions', async () => {
  const helperPath = join(temp, 'git-credential-moyu-app');
  await execFileAsync('ln', ['-s', helper, helperPath]);
  const child = spawn(helperPath, [], { env });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  child.stdin.end('protocol=https\nhost=github.com\npath=acme/widgets.git\n\n');
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 0, stderr);
  assert.match(stdout, /username=x-access-token/);
  assert.match(stdout, /password=installation-token/);
  assert.deepEqual(scopedBody.repositories, ['widgets']);
  assert.deepEqual(scopedBody.permissions, {
    metadata: 'read',
    issues: 'write',
    contents: 'write',
    pull_requests: 'write',
  });
});

test('gh wrapper runs real gh with a token from the broker and isolated config', async () => {
  const wrapperPath = join(temp, 'gh');
  await execFileAsync('ln', ['-s', helper, wrapperPath]);
  const realGh = join(temp, 'real-gh');
  writeFileSync(
    realGh,
    '#!/bin/sh\necho "token=$GH_TOKEN"\necho "cfg=$GH_CONFIG_DIR"\necho "args=$*"\n',
  );
  chmodSync(realGh, 0o755);
  const { stdout } = await execFileAsync(wrapperPath, ['pr', 'create'], {
    env: { ...env, MOYU_REAL_GH: realGh },
    encoding: 'utf8',
  });
  assert.match(stdout, /token=installation-token/);
  assert.match(stdout, /args=pr create/);
  assert.doesNotMatch(stdout, /cfg=$/);
});

test('helper refuses a client token that is not bound to the repository', async () => {
  const helperPath = join(temp, 'git-credential-moyu-app');
  if (!existsSync(helperPath)) await execFileAsync('ln', ['-s', helper, helperPath]);
  const child = spawn(helperPath, [], {
    env: { ...env, MOYU_GITHUB_BROKER_TOKEN: 'wrong-token' },
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  child.stdin.end('protocol=https\nhost=github.com\npath=acme/widgets.git\n\n');
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.notEqual(code, 0);
  assert.match(stderr, /HTTP 401/);
});

test('helper cannot sign locally even when the key path is visible', async () => {
  const withoutBroker = { ...process.env, MOYU_GITHUB_REPOSITORY: 'acme/widgets' };
  delete withoutBroker.MOYU_GITHUB_BROKER_SOCKET;
  delete withoutBroker.MOYU_GITHUB_BROKER_TOKEN;
  withoutBroker.MOYU_GITHUB_APP_PRIVATE_KEY_PATH = keyPath;
  withoutBroker.MOYU_GITHUB_APP_ID = '42';
  await assert.rejects(
    execFileAsync(helper, ['--check'], { env: withoutBroker, encoding: 'utf8' }),
  );
});

test('--check reports the repository, bot identity, and push access resolved through the broker', async () => {
  const { stdout } = await execFileAsync(helper, ['--check'], { env, encoding: 'utf8' });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.repository, 'acme/widgets');
  assert.equal(parsed.scopedTokenIssued, true);
  assert.equal(parsed.push, true);
  assert.deepEqual(parsed.account, { login: 'moyu-test[bot]', id: 9001 });
});

test('helper falls back to $HOME/.config/moyu-broker/client.json when subprocess strips token env', async () => {
  const runtimeHome = join(temp, 'runtime-home');
  const clientDir = join(runtimeHome, '.config', 'moyu-broker');
  mkdirSync(clientDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(clientDir, 'client.json'),
    JSON.stringify({
      socket: socketPath,
      token: 'client-token',
      repository: 'acme/widgets',
    }),
    { mode: 0o600 },
  );
  const strippedEnv = {
    PATH: process.env.PATH,
    HOME: runtimeHome,
    MOYU_GITHUB_API_BASE_URL: base,
  };
  const { stdout } = await execFileAsync(helper, ['--check'], {
    env: strippedEnv,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.repository, 'acme/widgets');
  assert.equal(parsed.push, true);
  assert.deepEqual(parsed.account, { login: 'moyu-test[bot]', id: 9001 });
});
