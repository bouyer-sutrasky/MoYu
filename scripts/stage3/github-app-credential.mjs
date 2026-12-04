#!/usr/bin/env node
/**
 * Runtime-side GitHub App installation credentials.
 *
 * Deploy this file twice in a directory placed first on the test runtime's PATH:
 *
 *   gh                      -> this file (wrapper that mints an installation token)
 *   git-credential-moyu-app -> this file (git credential helper)
 *
 * Environment (per repository instance, never in the repository):
 *   MOYU_GITHUB_APP_ID
 *   MOYU_GITHUB_APP_PRIVATE_KEY_PATH
 *   MOYU_GITHUB_REPOSITORY=owner/repo
 *   MOYU_GITHUB_INSTALLATION_ID (optional; otherwise resolved from the repository)
 *   MOYU_GITHUB_API_BASE_URL (optional, default https://api.github.com)
 *   MOYU_REAL_GH (optional, default /usr/bin/gh)
 *
 * With that setup `git push` uses the installation token through the credential
 * helper and `gh pr create` goes through the wrapper, so Issue, branch and PR
 * share the same robot identity. `--check` verifies the installation and token.
 */
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { basename } from 'node:path';

const apiBase = (process.env.MOYU_GITHUB_API_BASE_URL ?? 'https://api.github.com').replace(
  /\/$/,
  '',
);
const appId = process.env.MOYU_GITHUB_APP_ID;
const keyPath = process.env.MOYU_GITHUB_APP_PRIVATE_KEY_PATH;
const repository = process.env.MOYU_GITHUB_REPOSITORY;
const configuredInstallation = process.env.MOYU_GITHUB_INSTALLATION_ID;

function required(name, value) {
  if (!value) {
    console.error(`github-app-credential: ${name} is required`);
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
  if (!response.ok) {
    throw new Error(`${path} -> HTTP ${response.status}`);
  }
  return response.json();
}

async function installationToken() {
  const jwt = appJwt();
  let installationId = configuredInstallation;
  if (!installationId) {
    if (!repository) {
      throw new Error('MOYU_GITHUB_INSTALLATION_ID or MOYU_GITHUB_REPOSITORY is required');
    }
    const installation = await request(`/repos/${repository}/installation`, {
      headers: { authorization: `Bearer ${jwt}` },
    });
    installationId = String(installation.id);
  }
  const token = await request(`/app/installations/${installationId}/access_tokens`, {
    method: 'POST',
    headers: { authorization: `Bearer ${jwt}` },
  });
  return token.token;
}

function credentialMode() {
  const chunks = [];
  process.stdin.on('data', (chunk) => chunks.push(chunk));
  process.stdin.on('end', async () => {
    const input = Buffer.concat(chunks).toString('utf8');
    const fields = Object.fromEntries(
      input
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const index = line.indexOf('=');
          return [line.slice(0, index), line.slice(index + 1)];
        }),
    );
    const repo =
      repository ??
      (fields.path ? String(fields.path).replace(/\.git$/, '') : undefined) ??
      undefined;
    if (!repo) {
      console.error('github-app-credential: credential input has no repository path');
      process.exit(1);
    }
    if (fields.protocol && fields.protocol !== 'https') {
      process.exit(0); // Do not answer non-HTTPS credential requests.
    }
    try {
      const token = await installationTokenFor(repo);
      process.stdout.write(`username=x-access-token\npassword=${token}\n\n`);
    } catch (error) {
      console.error(`github-app-credential: ${error.message}`);
      process.exit(1);
    }
  });
}

async function installationTokenFor(repo) {
  if (repo === repository) return installationToken();
  const jwt = appJwt();
  const installation = await request(`/repos/${repo}/installation`, {
    headers: { authorization: `Bearer ${jwt}` },
  });
  const token = await request(`/app/installations/${installation.id}/access_tokens`, {
    method: 'POST',
    headers: { authorization: `Bearer ${jwt}` },
  });
  return token.token;
}

async function main() {
  const mode = basename(process.argv[1] ?? '');
  if (process.argv.includes('--check')) {
    const repo = required('MOYU_GITHUB_REPOSITORY', repository);
    const token = await installationTokenFor(repo);
    const response = await request(`/repos/${repo}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    console.log(
      JSON.stringify({
        ok: true,
        repository: response.full_name,
        installationId: configuredInstallation ?? 'resolved-from-repository',
        tokenIssued: true,
      }),
    );
    return;
  }
  if (mode === 'git-credential-moyu-app') {
    const operation = process.argv[2];
    if (operation === 'store' || operation === 'erase') {
      return; // Nothing to persist: tokens are minted on demand.
    }
    credentialMode();
    return;
  }
  if (mode === 'gh') {
    const token = await installationToken();
    const child = spawn(process.env.MOYU_REAL_GH ?? '/usr/bin/gh', process.argv.slice(2), {
      stdio: 'inherit',
      env: { ...process.env, GH_TOKEN: token, GITHUB_TOKEN: '' },
    });
    child.on('exit', (code) => process.exit(code ?? 1));
    return;
  }
  console.error('github-app-credential: invoke as gh, git-credential-moyu-app, or with --check');
  process.exit(1);
}

main().catch((error) => {
  console.error(`github-app-credential: ${error.message}`);
  process.exit(1);
});
