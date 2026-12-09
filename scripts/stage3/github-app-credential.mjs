#!/usr/bin/env node
/**
 * Runtime-side GitHub credential client.
 *
 * This process never reads the GitHub App private key. It asks the trusted
 * credential broker (github-app-broker.mjs) for a short-lived installation token
 * already scoped to the bound repository. Deploy this file twice on the task
 * user's PATH:
 *
 *   gh                      -> this file (wrapper that injects the broker token)
 *   git-credential-moyu-app -> this file (git credential helper)
 *
 * Environment (task user):
 *   MOYU_GITHUB_BROKER_SOCKET
 *   MOYU_GITHUB_BROKER_TOKEN   (client token, not the App signing key)
 *   MOYU_GITHUB_REPOSITORY=owner/repo
 *   MOYU_REAL_GH (optional, default /usr/bin/gh)
 *
 * `--check` asks the broker for a token and verifies it against the repository.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

function loadClientConfig() {
  const home = process.env.HOME;
  if (!home) return {};
  const path = join(home, '.config', 'moyu-broker', 'client.json');
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return {
      socket: typeof parsed.socket === 'string' && parsed.socket ? parsed.socket : undefined,
      token: typeof parsed.token === 'string' && parsed.token ? parsed.token : undefined,
      repository:
        typeof parsed.repository === 'string' && parsed.repository ? parsed.repository : undefined,
    };
  } catch {
    return {};
  }
}

const fallbackConfig = loadClientConfig();
const socketPath = process.env.MOYU_GITHUB_BROKER_SOCKET || fallbackConfig.socket;
const clientToken = process.env.MOYU_GITHUB_BROKER_TOKEN || fallbackConfig.token;
const repository = process.env.MOYU_GITHUB_REPOSITORY || fallbackConfig.repository;
const apiBase = (process.env.MOYU_GITHUB_API_BASE_URL ?? 'https://api.github.com').replace(
  /\/$/,
  '',
);

function required(name, value) {
  if (!value) {
    console.error(`github-app-credential: ${name} is required`);
    process.exit(1);
  }
  return value;
}

function brokerGrant(repo) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ repository: repo });
    const req = request(
      {
        socketPath: required('MOYU_GITHUB_BROKER_SOCKET', socketPath),
        path: '/token',
        method: 'POST',
        headers: {
          authorization: `Bearer ${required('MOYU_GITHUB_BROKER_TOKEN', clientToken)}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
        timeout: 15_000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) {
            reject(new Error(`broker -> HTTP ${res.statusCode}: ${text}`));
            return;
          }
          try {
            const parsed = JSON.parse(text);
            if (typeof parsed.token !== 'string' || !parsed.token) {
              reject(new Error('broker returned no token'));
              return;
            }
            resolve({
              token: parsed.token,
              permissions:
                parsed.permissions &&
                typeof parsed.permissions === 'object' &&
                !Array.isArray(parsed.permissions)
                  ? parsed.permissions
                  : undefined,
              identity:
                parsed.identity &&
                typeof parsed.identity.login === 'string' &&
                typeof parsed.identity.id === 'number'
                  ? { login: parsed.identity.login, id: parsed.identity.id }
                  : undefined,
            });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('broker request timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

async function brokerToken(repo) {
  return (await brokerGrant(repo)).token;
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
    if (fields.protocol && fields.protocol !== 'https') {
      process.exit(0); // Do not answer non-HTTPS credential requests.
    }
    const repo =
      repository ??
      (fields.path ? String(fields.path).replace(/\.git$/, '') : undefined) ??
      undefined;
    if (!repo) {
      console.error('github-app-credential: credential input has no repository path');
      process.exit(1);
    }
    try {
      const token = await brokerToken(repo);
      process.stdout.write(`username=x-access-token\npassword=${token}\n\n`);
    } catch (error) {
      console.error(`github-app-credential: ${error.message}`);
      process.exit(1);
    }
  });
}

async function githubRepository(token, repo) {
  const response = await fetch(`${apiBase}/repos/${repo}`, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`/repos/${repo} -> HTTP ${response.status}`);
  return response.json();
}

async function main() {
  const mode = basename(process.argv[1] ?? '');
  if (process.argv.includes('--check')) {
    const repo = required('MOYU_GITHUB_REPOSITORY', repository);
    const grant = await brokerGrant(repo);
    const data = await githubRepository(grant.token, repo);
    console.log(
      JSON.stringify({
        ok: true,
        repository: data.full_name,
        scopedTokenIssued: true,
        push: grant.permissions?.contents === 'write',
        ...(grant.identity ? { account: grant.identity } : {}),
      }),
    );
    return;
  }
  if (process.argv.includes('--git-credential') || mode === 'git-credential-moyu-app') {
    const operation = process.argv[2];
    if (operation === 'store' || operation === 'erase') return;
    credentialMode();
    return;
  }
  if (mode === 'gh') {
    const repo = required('MOYU_GITHUB_REPOSITORY', repository);
    const token = await brokerToken(repo);
    // An empty per-process gh config prevents a copied personal gh-agent
    // config or keyring entry from taking precedence over GH_TOKEN.
    const configDir = mkdtempSync(join(tmpdir(), 'moyu-gh-'));
    const child = spawn(process.env.MOYU_REAL_GH ?? '/usr/bin/gh', process.argv.slice(2), {
      stdio: 'inherit',
      env: {
        ...process.env,
        GH_TOKEN: token,
        GITHUB_TOKEN: '',
        GH_CONFIG_DIR: configDir,
      },
    });
    child.on('exit', (code) => {
      rmSync(configDir, { recursive: true, force: true });
      process.exit(code ?? 1);
    });
    return;
  }
  console.error('github-app-credential: invoke as gh, git-credential-moyu-app, or with --check');
  process.exit(1);
}

main().catch((error) => {
  console.error(`github-app-credential: ${error.message}`);
  process.exit(1);
});
