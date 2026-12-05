import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const TASK_UID = 65_533;
const TASK_GID = 65_533;
const canSwitchUid = process.getuid?.() === 0;
const temp = mkdtempSync(join(tmpdir(), 'moyu-cross-uid-'));
const keyPath = join(temp, 'key.pem');
const tokensPath = join(temp, 'tokens.json');
const socketPath = join(temp, 'broker.sock');
const helperCopy = join(temp, 'github-app-credential.mjs');

test(
  'task uid reads broker credentials but never the signing key',
  { skip: !canSwitchUid },
  async (t) => {
    chmodSync(temp, 0o755);
    copyFileSync(new URL('./github-app-credential.mjs', import.meta.url), helperCopy);
    chmodSync(helperCopy, 0o755);
    writeFileSync(
      keyPath,
      generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
        type: 'pkcs8',
        format: 'pem',
      }),
      { mode: 0o400 },
    );
    const writeTokens = (tokens) =>
      writeFileSync(tokensPath, JSON.stringify(tokens), { mode: 0o600 });
    writeTokens({ 'first-client': 'acme/widgets' });

    const api = createServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/repos/acme/widgets/installation') {
        response.end(JSON.stringify({ id: 77 }));
        return;
      }
      if (request.url === '/repos/acme/widgets') {
        response.end(JSON.stringify({ full_name: 'acme/widgets' }));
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

    // The broker stays in the trusted uid; it is the only reader of the key.
    const brokerProcess = spawn(
      process.execPath,
      [new URL('./github-app-broker.mjs', import.meta.url).pathname],
      {
        cwd: temp,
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
    // The task user needs the socket but not the key or mapping file.
    chmodSync(socketPath, 0o666);

    const runHelper = (token) =>
      new Promise((resolve) => {
        const taskNode = existsSync('/usr/bin/node') ? '/usr/bin/node' : process.execPath;
        const child = spawn(taskNode, [helperCopy, '--check'], {
          uid: TASK_UID,
          gid: TASK_GID,
          cwd: temp,
          env: {
            PATH: process.env.PATH,
            MOYU_GITHUB_BROKER_SOCKET: socketPath,
            MOYU_GITHUB_BROKER_TOKEN: token,
            MOYU_GITHUB_REPOSITORY: 'acme/widgets',
            MOYU_GITHUB_API_BASE_URL: apiBase,
          },
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => (stdout += chunk));
        child.stderr.on('data', (chunk) => (stderr += chunk));
        child.on('exit', (code) => resolve({ code, stdout, stderr }));
      });

    const first = await runHelper('first-client');
    assert.equal(first.code, 0, first.stderr);

    const keyReadable = await new Promise((resolve) => {
      const child = spawn('/bin/sh', ['-c', `test -r '${keyPath}'`], {
        uid: TASK_UID,
        gid: TASK_GID,
        stdio: 'ignore',
      });
      child.on('exit', (code) => resolve(code === 0));
    });
    assert.equal(keyReadable, false);

    // Rotate the mapping atomically: old client token is rejected, new one works.
    writeTokens({ 'second-client': 'acme/widgets' });
    const old = await runHelper('first-client');
    assert.notEqual(old.code, 0);
    const next = await runHelper('second-client');
    assert.equal(next.code, 0, next.stderr);
  },
);
