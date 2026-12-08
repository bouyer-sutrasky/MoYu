/* global AbortController, fetch, setTimeout, clearTimeout */
import { spawn } from 'node:child_process';
import path from 'node:path';

/**
 * Waits for the API health endpoint within one overall deadline. Every request
 * and its response-body read is bounded by the remaining time: a server that
 * accepts the connection but never answers cannot keep the caller waiting past
 * the deadline, so `startApi` can always reap the child it started.
 */
export async function waitForHealth(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    try {
      const response = await fetch(`${url}/healthz`, { signal: controller.signal });
      // The same signal aborts a body that stalls after the headers.
      const body = await response.json().catch(() => null);
      if (response.ok && body?.data?.service === 'moyu-api') return;
      lastError = new Error(
        response.ok ? 'healthz belongs to another service' : `HTTP ${response.status}`,
      );
    } catch (error) {
      lastError = error;
    } finally {
      clearTimeout(timer);
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`API did not become healthy at ${url}: ${lastError?.message ?? 'timeout'}`);
}

export async function stopApi(api) {
  if (!api || api.exitCode !== null) return;
  api.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      api.kill('SIGKILL');
      resolve();
    }, 5000);
    api.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function startApi({ root, port, databaseUrl, label, healthTimeoutMs = 30_000 }) {
  const log = [];
  const api = spawn(process.execPath, ['apps/api/dist/server.js'], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      API_HOST: '127.0.0.1',
      API_PORT: String(port),
      LOG_LEVEL: 'warn',
      DATABASE_URL: databaseUrl,
      WEBAUTHN_ORIGIN: `http://localhost:${port}`,
      WEBAUTHN_RP_ID: 'localhost',
      AUTH_ACCOUNTS_ENABLED: 'true',
      AUTH_COOKIE_SECURE: 'false',
      AUTH_BOOTSTRAP_TTL_MINUTES: '10',
      WEB_DIST_DIR: path.join(root, 'apps/web/dist'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  api.stdout.on('data', (chunk) => log.push(chunk.toString()));
  api.stderr.on('data', (chunk) => log.push(chunk.toString()));
  try {
    await waitForHealth(`http://127.0.0.1:${port}`, healthTimeoutMs);
  } catch (error) {
    // A health-check timeout must not leak the child: the caller does not have
    // the handle yet, so this is the only place that can reap it.
    await stopApi(api);
    throw new Error(`${label} API did not become healthy: ${log.join('').slice(-2000)}`, {
      cause: error,
    });
  }
  if (api.exitCode !== null) {
    await stopApi(api);
    throw new Error(`${label} API exited before serving: ${log.join('').slice(-2000)}`);
  }
  return api;
}
