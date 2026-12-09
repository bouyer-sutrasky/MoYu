#!/usr/bin/env node
/**
 * Trusted GitHub App credential broker.
 *
 * Run this process as a dedicated uid that is the only reader of the App private
 * key. Repository task users never receive the signing key; they call this
 * broker over a group-accessible Unix socket with their own client token and
 * receive a short-lived installation token scoped to their bound repository.
 *
 * Environment (broker uid only):
 *   MOYU_GITHUB_APP_ID
 *   MOYU_GITHUB_APP_PRIVATE_KEY_PATH   (0400, owned by the broker uid)
 *   MOYU_GITHUB_BROKER_SOCKET          (e.g. /run/moyu-github-app/broker.sock)
 *   MOYU_GITHUB_BROKER_TOKENS_FILE     (0600 JSON: { "<client-token>": "owner/repo" })
 *   MOYU_GITHUB_API_BASE_URL           (optional)
 *
 * Protocol: POST /token with `authorization: Bearer <client-token>` and
 * `{"repository":"owner/repo"}`. The response is `{"token","expiresAt"}`. The
 * minted token is restricted with `repositories` and explicit permissions.
 */
import { createSign, timingSafeEqual } from 'node:crypto';
import { chmodSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';

const apiBase = (process.env.MOYU_GITHUB_API_BASE_URL ?? 'https://api.github.com').replace(
  /\/$/,
  '',
);
const appId = process.env.MOYU_GITHUB_APP_ID;
const keyPath = process.env.MOYU_GITHUB_APP_PRIVATE_KEY_PATH;
const socketPath = process.env.MOYU_GITHUB_BROKER_SOCKET;
const tokensFile = process.env.MOYU_GITHUB_BROKER_TOKENS_FILE;

function required(name, value) {
  if (!value) {
    console.error(`github-app-broker: ${name} is required`);
    process.exit(1);
  }
  return value;
}

function base64url(value) {
  return Buffer.from(value).toString('base64url');
}

function appJwt() {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: Number(appId) }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  signer.end();
  return `${header}.${payload}.${signer
    .sign(readFileSync(required('MOYU_GITHUB_APP_PRIVATE_KEY_PATH', keyPath), 'utf8'))
    .toString('base64url')}`;
}

async function request(path, init = {}) {
  const response = await fetch(`${apiBase}${path}`, {
    ...init,
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`${path} -> HTTP ${response.status}`);
  return response.json();
}

const cache = new Map();
const identityCache = new Map();
const requestedPermissions = {
  metadata: 'read',
  issues: 'write',
  contents: 'write',
  pull_requests: 'write',
};

async function resolveBotIdentity(jwt, token, installationSlug) {
  let slug = typeof installationSlug === 'string' && installationSlug ? installationSlug : null;
  if (!slug) {
    try {
      const app = await request('/app', { headers: { authorization: `Bearer ${jwt}` } });
      if (typeof app?.slug === 'string' && app.slug) slug = app.slug;
    } catch {
      return null;
    }
  }
  if (!slug) return null;
  const cached = identityCache.get(slug);
  if (cached) return cached;
  const botLogin = `${slug}[bot]`;
  try {
    const user = await request(`/users/${encodeURIComponent(botLogin)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (
      typeof user?.login === 'string' &&
      user.login &&
      typeof user?.id === 'number' &&
      Number.isInteger(user.id) &&
      user.id > 0
    ) {
      const identity = { login: user.login, id: user.id };
      identityCache.set(slug, identity);
      return identity;
    }
  } catch {
    return null;
  }
  return null;
}

function allowedTokens() {
  const parsed = JSON.parse(
    readFileSync(required('MOYU_GITHUB_BROKER_TOKENS_FILE', tokensFile), 'utf8'),
  );
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('broker token file must be a JSON object');
  }
  return parsed;
}

function tokenMatches(candidate, allowed) {
  let match = '';
  const candidateBuffer = Buffer.from(candidate);
  for (const token of Object.keys(allowed)) {
    const expected = Buffer.from(token);
    if (expected.length === candidateBuffer.length && timingSafeEqual(expected, candidateBuffer)) {
      match = token;
    }
  }
  return match;
}

async function scopedToken(repository) {
  const [owner, name] = repository.split('/');
  if (!owner || !name) throw new Error('repository must be owner/name');
  const cached = cache.get(repository);
  if (cached && cached.expiresAt - Date.now() > 60_000) return cached;
  const jwt = appJwt();
  const installation = await request(`/repos/${repository}/installation`, {
    headers: { authorization: `Bearer ${jwt}` },
  });
  const result = await request(`/app/installations/${installation.id}/access_tokens`, {
    method: 'POST',
    headers: { authorization: `Bearer ${jwt}` },
    body: JSON.stringify({
      repositories: [name],
      permissions: requestedPermissions,
    }),
  });
  const permissions =
    result.permissions &&
    typeof result.permissions === 'object' &&
    !Array.isArray(result.permissions)
      ? result.permissions
      : requestedPermissions;
  const identity = await resolveBotIdentity(jwt, result.token, installation.app_slug);
  const token = {
    token: result.token,
    expiresAt: Date.parse(result.expires_at) || Date.now() + 3_600_000,
    permissions,
    ...(identity ? { identity } : {}),
  };
  cache.set(repository, token);
  return token;
}

const server = createServer((req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.method !== 'POST' || req.url !== '/token') {
    send(404, { error: 'not found' });
    return;
  }
  const supplied = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  let allowed;
  try {
    allowed = allowedTokens();
  } catch (error) {
    send(503, { error: error instanceof Error ? error.message : 'token file unavailable' });
    return;
  }
  const clientToken = tokenMatches(supplied, allowed);
  if (!clientToken) {
    send(401, { error: 'invalid client token' });
    return;
  }
  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size <= 4096) chunks.push(chunk);
  });
  req.on('end', async () => {
    try {
      if (size > 4096) {
        send(413, { error: 'request body is too large' });
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (body.repository !== allowed[clientToken]) {
        send(403, { error: 'repository is not bound to this client token' });
        return;
      }
      const token = await scopedToken(body.repository);
      send(200, token);
    } catch (error) {
      send(502, { error: error instanceof Error ? error.message : 'token request failed' });
    }
  });
});

required('MOYU_GITHUB_APP_ID', appId);
required('MOYU_GITHUB_APP_PRIVATE_KEY_PATH', keyPath);
required('MOYU_GITHUB_BROKER_SOCKET', socketPath);
required('MOYU_GITHUB_BROKER_TOKENS_FILE', tokensFile);
rmSync(socketPath, { force: true });
server.listen(socketPath, () => {
  chmodSync(socketPath, 0o660);
  console.log(`github-app-broker: listening on ${socketPath}`);
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => {
      rmSync(socketPath, { force: true });
      process.exit(0);
    });
  });
}
