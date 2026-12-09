import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { decryptSecret, encryptSecret, maskTokenPreview } from '../src/auth/crypto';
import { loadConfig } from '../src/config';
import {
  createGitHubPublisher,
  GitHubPublishError,
  verifyUserGithubToken,
} from '../src/github/publish';

let keyDir = '';
let server: Server;
let baseUrl = '';
let lastCreateIssueAuth = '';

beforeAll(async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  keyDir = mkdtempSync(join(tmpdir(), 'moyu-pat-key-'));
  writeFileSync(join(keyDir, 'key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
  server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const auth = request.headers.authorization ?? '';

    if (url.pathname === '/user') {
      if (auth === 'Bearer github_pat_human_valid_1234') {
        response.end(JSON.stringify({ login: 'Bouyer12', id: 202233540, type: 'User' }));
        return;
      }
      if (auth === 'Bearer github_pat_bot_token_9999') {
        response.end(JSON.stringify({ login: 'sutrasky-moyu[bot]', id: 9001, type: 'Bot' }));
        return;
      }
      if (auth === 'Bearer github_pat_no_repo_5678') {
        response.end(JSON.stringify({ login: 'Rikkanary', id: 1002, type: 'User' }));
        return;
      }
      response.statusCode = 401;
      response.end(JSON.stringify({ message: 'Bad credentials' }));
      return;
    }

    if (url.pathname === '/repos/acme/widgets' && request.method === 'GET') {
      if (auth === 'Bearer github_pat_human_valid_1234') {
        response.end(JSON.stringify({ id: 55, full_name: 'acme/widgets' }));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ message: 'Not Found' }));
      return;
    }

    if (url.pathname === '/repos/acme/widgets/installation') {
      response.end(JSON.stringify({ id: 77 }));
      return;
    }

    if (url.pathname === '/app/installations/77/access_tokens') {
      response.end(
        JSON.stringify({
          token: 'ghs_installation_token',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      );
      return;
    }

    if (url.pathname === '/repos/acme/widgets/issues' && request.method === 'POST') {
      lastCreateIssueAuth = auth;
      response.statusCode = 201;
      response.end(
        JSON.stringify({
          id: 7010,
          number: 99,
          html_url: 'https://github.com/acme/widgets/issues/99',
          user:
            auth === 'Bearer github_pat_human_valid_1234'
              ? { login: 'Bouyer12', id: 202233540 }
              : { login: 'moyu-publisher[bot]', id: 9001 },
        }),
      );
      return;
    }

    response.statusCode = 404;
    response.end(JSON.stringify({ message: 'not found' }));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('no server address');
      baseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(keyDir, { recursive: true, force: true });
});

describe('Fine-grained PAT crypto & verification', () => {
  it('round-trips encrypted tokens and rejects tampered ciphertext', () => {
    const raw = 'github_pat_11EXAMPLE_SECRET_TOKEN_9876';
    const ciphertext = encryptSecret(raw, 'test-master-secret-key-012345');
    expect(ciphertext).not.toContain(raw);
    expect(decryptSecret(ciphertext, 'test-master-secret-key-012345')).toBe(raw);
    expect(() => decryptSecret(`${ciphertext}tampered`, 'test-master-secret-key-012345')).toThrow();
    expect(() => decryptSecret(ciphertext, 'wrong-secret-key-0123456789')).toThrow();
    expect(maskTokenPreview(raw)).toBe('github_pat_...9876');
  });

  it('verifies a human PAT and rejects invalid, bot, or repo-inaccessible tokens', async () => {
    const config = { githubApiBaseUrl: baseUrl, githubPublishTimeoutMs: 5_000 };
    await expect(
      verifyUserGithubToken(config, 'github_pat_human_valid_1234', {
        repositoryFullName: 'acme/widgets',
      }),
    ).resolves.toEqual({ login: 'Bouyer12', id: 202233540 });

    await expect(verifyUserGithubToken(config, 'github_pat_invalid_0000')).rejects.toThrow(
      GitHubPublishError,
    );
    await expect(verifyUserGithubToken(config, 'github_pat_bot_token_9999')).rejects.toThrow(
      /机器人/,
    );
    await expect(
      verifyUserGithubToken(config, 'github_pat_no_repo_5678', {
        repositoryFullName: 'acme/widgets',
      }),
    ).rejects.toThrow(/无法访问当前共享仓库/);
  });

  it('uses the member PAT for createIssue while keeping installation tokens for App operations', async () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      WEBAUTHN_ORIGIN: 'http://localhost:3000',
      WEBAUTHN_RP_ID: 'localhost',
      GITHUB_APP_ID: '123',
      GITHUB_APP_PRIVATE_KEY_PATH: join(keyDir, 'key.pem'),
      GITHUB_APP_SLUG: 'moyu-publisher',
      GITHUB_API_BASE_URL: baseUrl,
    });
    const publisher = createGitHubPublisher(config);
    const created = await publisher.createIssue({
      fullName: 'acme/widgets',
      title: 'Member authored issue',
      body: 'Body text',
      operationId: '00000000-0000-4000-8000-000000000001',
      userToken: 'github_pat_human_valid_1234',
    });
    expect(lastCreateIssueAuth).toBe('Bearer github_pat_human_valid_1234');
    expect(created.authorLogin).toBe('Bouyer12');
    expect(created.authorId).toBe(202233540);
  });
});
