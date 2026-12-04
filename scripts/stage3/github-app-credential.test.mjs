import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const script = new URL('./github-app-credential.mjs', import.meta.url).pathname;
const execFileAsync = promisify(execFile);
const temp = mkdtempSync(join(tmpdir(), 'moyu-app-helper-'));
const keyPath = join(temp, 'key.pem');
writeFileSync(
  keyPath,
  generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
    type: 'pkcs8',
    format: 'pem',
  }),
);

const server = createServer((request, response) => {
  response.setHeader('content-type', 'application/json');
  if (request.url === '/repos/acme/widgets/installation') {
    response.end(JSON.stringify({ id: 77 }));
    return;
  }
  if (request.url === '/app/installations/77/access_tokens') {
    response.end(
      JSON.stringify({ token: 'installation-token', expires_at: '2099-01-01T00:00:00Z' }),
    );
    return;
  }
  if (request.url === '/repos/acme/widgets') {
    response.end(JSON.stringify({ full_name: 'acme/widgets' }));
    return;
  }
  response.statusCode = 404;
  response.end(JSON.stringify({ message: 'not found' }));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

const env = {
  ...process.env,
  MOYU_GITHUB_APP_ID: '42',
  MOYU_GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
  MOYU_GITHUB_REPOSITORY: 'acme/widgets',
  MOYU_GITHUB_API_BASE_URL: base,
};

test.after(() => {
  server.closeAllConnections();
  server.close();
  rmSync(temp, { recursive: true, force: true });
});

test('git credential helper returns an installation token for the repository', async () => {
  // The helper decides its mode from argv[1]; invoke through a symlink so the
  // basename matches the deployed credential-helper name.
  const helperPath = join(temp, 'git-credential-moyu-app');
  await execFileAsync('ln', ['-s', script, helperPath]);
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
});

test('gh wrapper runs the real gh with an installation token', async () => {
  const wrapperPath = join(temp, 'gh');
  await execFileAsync('ln', ['-s', script, wrapperPath]);
  const realGh = join(temp, 'real-gh');
  writeFileSync(realGh, `#!/bin/sh\necho "token=$GH_TOKEN"\necho "args=$*"\n`);
  chmodSync(realGh, 0o755);
  const { stdout: output } = await execFileAsync(wrapperPath, ['pr', 'create'], {
    env: { ...env, MOYU_REAL_GH: realGh },
    encoding: 'utf8',
  });
  assert.match(output, /token=installation-token/);
  assert.match(output, /args=pr create/);
});

test('--check reports the resolved repository and installation', async () => {
  const { stdout: output } = await execFileAsync(script, ['--check'], { env, encoding: 'utf8' });
  const parsed = JSON.parse(output);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.repository, 'acme/widgets');
  assert.equal(parsed.installationId, 'resolved-from-repository');
});
