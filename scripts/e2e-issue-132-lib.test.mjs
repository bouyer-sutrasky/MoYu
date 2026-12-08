import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { startApi } from './e2e-issue-132-lib.mjs';

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('startApi aborts a hanging health probe and reaps the child', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'moyu-e2e-health-'));
  const pidFile = path.join(root, 'child.pid');
  await mkdir(path.join(root, 'apps/api/dist'), { recursive: true });
  await mkdir(path.join(root, 'apps/web/dist'), { recursive: true });
  await writeFile(
    path.join(root, 'apps/api/dist/server.js'),
    "const http = require('node:http');\n" +
      "const fs = require('node:fs');\n" +
      'fs.writeFileSync(process.env.TEST_PID_FILE, String(process.pid));\n' +
      "http.createServer(() => {}).listen(Number(process.env.API_PORT), '127.0.0.1');\n",
  );
  const port = await freePort();
  const previousPidFile = process.env.TEST_PID_FILE;
  process.env.TEST_PID_FILE = pidFile;
  try {
    const started = Date.now();
    await assert.rejects(
      startApi({
        root,
        port,
        databaseUrl: 'postgres://unused',
        label: 'hanging',
        healthTimeoutMs: 500,
      }),
      /did not become healthy/,
    );
    assert.ok(Date.now() - started < 5000, 'probe timeout exceeded the test bound');
    const pid = Number(await readFile(pidFile, 'utf8'));
    assert.ok(Number.isInteger(pid) && pid > 0, 'child pid was not recorded');
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
  } finally {
    if (previousPidFile === undefined) delete process.env.TEST_PID_FILE;
    else process.env.TEST_PID_FILE = previousPidFile;
    await rm(root, { recursive: true, force: true });
  }
});
