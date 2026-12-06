import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config';
import {
  createGitHubPublisher,
  GitHubPublishError,
  type GitHubPublisher,
} from '../src/github/publish';

let keyDir = '';
let server: Server;
let baseUrl = '';
let pages: Record<string, unknown>[][] = [];
let pageCount = 6;
let checkRunsPageMode: 'passed' | 'failed' | 'error' = 'passed';
let statusesPageMode: 'passed' | 'failed' | 'error' = 'passed';
let reviewsPageMode: 'approved' | 'error' = 'approved';
let rulesPageTwo404 = false;

function issueRow(input: { id: number; number: number; body: string; createdAt: string }) {
  return {
    id: input.id,
    number: input.number,
    html_url: `https://github.com/acme/widgets/issues/${input.number}`,
    body: input.body,
    created_at: input.createdAt,
    user: { login: 'moyu-publisher[bot]', id: 9001 },
  };
}

function listen(): Promise<void> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('no server address');
      baseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
}

beforeAll(async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  keyDir = mkdtempSync(join(tmpdir(), 'moyu-app-key-'));
  const keyPath = join(keyDir, 'key.pem');
  writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/repos/acme/widgets/installation') {
      response.end(JSON.stringify({ id: 77 }));
      return;
    }
    if (url.pathname === '/repos/acme/widgets/branches/main/protection') {
      response.end(
        JSON.stringify({
          required_status_checks: {
            strict: true,
            contexts: [],
            checks: [{ context: 'classic-check', app_id: 11 }],
          },
          required_pull_request_reviews: {
            required_approving_review_count: 1,
            dismiss_stale_reviews: false,
          },
          required_conversation_resolution: { enabled: false },
        }),
      );
      return;
    }
    if (url.pathname === '/repos/acme/widgets/rules/branches/main') {
      const page = Number(url.searchParams.get('page') ?? '1');
      if (page === 2 && rulesPageTwo404) {
        response.statusCode = 404;
        response.end(JSON.stringify({ message: 'rule page not found' }));
        return;
      }
      response.setHeader(
        'link',
        page === 1
          ? `<${baseUrl}/repos/acme/widgets/rules/branches/main?per_page=100&page=2>; rel="next"`
          : '',
      );
      response.end(
        JSON.stringify(
          page === 1
            ? [
                {
                  type: 'pull_request',
                  parameters: { required_approving_review_count: 1 },
                },
              ]
            : [
                {
                  type: 'pull_request',
                  parameters: {
                    required_approving_review_count: 2,
                    dismiss_stale_reviews_on_push: true,
                  },
                },
                {
                  type: 'required_status_checks',
                  parameters: {
                    required_status_checks: [{ context: 'ruleset-check', integration_id: 22 }],
                  },
                },
              ],
        ),
      );
      return;
    }
    if (url.pathname === '/repos/acme/widgets/commits/head/check-runs') {
      const page = Number(url.searchParams.get('page') ?? '1');
      if (page === 2 && checkRunsPageMode === 'error') {
        response.statusCode = 500;
        response.end(JSON.stringify({ message: 'check runs unavailable' }));
        return;
      }
      response.setHeader(
        'link',
        page === 1
          ? `<${baseUrl}/repos/acme/widgets/commits/head/check-runs?per_page=100&page=2>; rel="next"`
          : '',
      );
      response.end(
        JSON.stringify(
          page === 1
            ? []
            : [
                {
                  id: 2,
                  name: 'check',
                  status: 'completed',
                  conclusion: checkRunsPageMode === 'failed' ? 'failure' : 'success',
                  app: { id: 11 },
                  details_url: null,
                  started_at: '2026-12-05T10:00:00Z',
                  completed_at: '2026-12-05T10:05:00Z',
                },
              ],
        ),
      );
      return;
    }
    if (url.pathname === '/repos/acme/widgets/commits/head/statuses') {
      const page = Number(url.searchParams.get('page') ?? '1');
      if (page === 2 && statusesPageMode === 'error') {
        response.statusCode = 500;
        response.end(JSON.stringify({ message: 'statuses unavailable' }));
        return;
      }
      response.setHeader(
        'link',
        page === 1
          ? `<${baseUrl}/repos/acme/widgets/commits/head/statuses?per_page=100&page=2>; rel="next"`
          : '',
      );
      response.end(
        JSON.stringify([
          {
            id: page,
            context: 'check',
            state: page === 2 && statusesPageMode === 'failed' ? 'failure' : 'success',
            target_url: null,
            description: 'status',
            created_at: `2026-12-05T10:0${page}:00Z`,
          },
        ]),
      );
      return;
    }
    if (url.pathname === '/repos/acme/widgets/pulls/77/reviews') {
      const page = Number(url.searchParams.get('page') ?? '1');
      if (page === 2 && reviewsPageMode === 'error') {
        response.statusCode = 500;
        response.end(JSON.stringify({ message: 'reviews unavailable' }));
        return;
      }
      response.setHeader(
        'link',
        page === 1
          ? `<${baseUrl}/repos/acme/widgets/pulls/77/reviews?per_page=100&page=2>; rel="next"`
          : '',
      );
      response.end(
        JSON.stringify([
          {
            id: page,
            user: { login: 'reviewer', id: 5 },
            state: page === 2 ? 'APPROVED' : 'CHANGES_REQUESTED',
            submitted_at: `2026-12-05T11:0${page}:00Z`,
            commit_id: 'a'.repeat(40),
          },
        ]),
      );
      return;
    }
    if (url.pathname === '/app/installations/77/access_tokens') {
      response.end(
        JSON.stringify({ token: 'test-installation-token', expires_at: '2099-01-01T00:00:00Z' }),
      );
      return;
    }
    const pageMatch = /^\/repos\/acme\/widgets\/issues$/.exec(url.pathname);
    if (pageMatch) {
      const page = Number(url.searchParams.get('page') ?? '1');
      const index = page - 1;
      response.setHeader(
        'link',
        index + 1 < pageCount
          ? `<${baseUrl}/repos/acme/widgets/issues?state=all&per_page=100&sort=created&direction=desc&page=${page + 1}>; rel="next"`
          : '',
      );
      response.end(JSON.stringify(pages[index] ?? []));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ message: 'not found' }));
  });
  await listen();
  // The config is rebuilt per test, so keep the key path for those calls.
  (globalThis as { __appKeyPath?: string }).__appKeyPath = keyPath;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(keyDir, { recursive: true, force: true });
});

function publisherFor(): GitHubPublisher {
  const keyPath = (globalThis as { __appKeyPath?: string }).__appKeyPath ?? '';
  return createGitHubPublisher(
    loadConfig({
      NODE_ENV: 'test',
      GITHUB_APP_ID: '42',
      GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
      GITHUB_APP_SLUG: 'moyu-publisher',
      GITHUB_API_BASE_URL: baseUrl,
    }),
  );
}

describe('App installation Issue recovery', () => {
  it('keeps paging past the first five pages until the request time is covered', async () => {
    const now = Date.now();
    pageCount = 6;
    pages = Array.from({ length: 6 }, (_, pageIndex) =>
      Array.from({ length: 100 }, (_, rowIndex) => {
        const sequence = pageIndex * 100 + rowIndex;
        return issueRow({
          id: 1000 + sequence,
          number: 1000 + sequence,
          body: sequence === 505 ? '<!-- moyu-publish:operation-on-page-six -->' : 'ordinary issue',
          // Page 1 is newest; page 6 reaches back before the request.
          createdAt: new Date(now - sequence * 60_000).toISOString(),
        });
      }),
    );
    // The request is older than the sixth page's newest row and newer than the
    // page's oldest, so coverage requires reaching page six (and not page one).
    const issue = await publisherFor().findIssueByMarker('acme/widgets', 'operation-on-page-six', {
      notBefore: new Date(now - 700 * 60_000).toISOString(),
    });
    expect(issue?.number).toBe(1505);
  });

  it('does not stop when the first page ends in the same second as the request', async () => {
    const requestSecond = '2026-12-04T12:00:00.500Z';
    pageCount = 2;
    pages = [
      Array.from({ length: 100 }, (_, index) =>
        issueRow({
          id: 3000 + index,
          number: 3000 + index,
          body: 'same-second page one',
          // GitHub reports whole seconds: the page's oldest row shares the
          // request second but the marker is on the next page.
          createdAt: '2026-12-04T12:00:00Z',
        }),
      ),
      [
        issueRow({
          id: 9999,
          number: 9999,
          body: '<!-- moyu-publish:same-second-marker -->',
          createdAt: '2026-12-04T12:00:00Z',
        }),
      ],
    ];
    const issue = await publisherFor().findIssueByMarker('acme/widgets', 'same-second-marker', {
      notBefore: requestSecond,
    });
    expect(issue?.number).toBe(9999);
  });

  it('returns null only after paging past the request time without a marker', async () => {
    const now = Date.now();
    pageCount = 6;
    pages = Array.from({ length: 6 }, (_, pageIndex) =>
      Array.from({ length: 100 }, (_, rowIndex) => {
        const sequence = pageIndex * 100 + rowIndex;
        return issueRow({
          id: 2000 + sequence,
          number: 2000 + sequence,
          body: 'no marker here',
          createdAt: new Date(now - (sequence + 600) * 60_000).toISOString(),
        });
      }),
    );
    const issue = await publisherFor().findIssueByMarker('acme/widgets', 'missing-operation', {
      notBefore: new Date(now - 750 * 60_000).toISOString(),
    });
    expect(issue).toBeNull();
  });

  it('treats an unconfigured publisher as pending, not as a personal account', async () => {
    const publisher = createGitHubPublisher(
      loadConfig({
        NODE_ENV: 'test',
        WEBAUTHN_ORIGIN: 'http://localhost:3100',
        WEBAUTHN_RP_ID: 'localhost',
      }),
    );
    expect(publisher.kind).toBe('unconfigured');
    await expect(
      publisher.createIssue({
        fullName: 'acme/widgets',
        title: 'x',
        body: 'x',
        operationId: 'x',
      }),
    ).rejects.toBeInstanceOf(GitHubPublishError);
  });
});

describe('layered branch rules', () => {
  it('pages through rulesets and merges every applicable rule', async () => {
    const protection = await publisherFor().getBranchProtection!('acme/widgets', 'main');
    expect(protection?.requiredApprovingReviews).toBe(2);
    expect(protection?.dismissStaleReviews).toBe(true);
    expect(protection?.requiredChecks).toEqual([
      { context: 'classic-check', appId: 11, origin: 'classic' },
      { context: 'ruleset-check', appId: 22, origin: 'ruleset' },
    ]);
  });
});

describe('paginated checks, statuses and reviews', () => {
  it('reads later check-run pages and preserves failures', async () => {
    checkRunsPageMode = 'passed';
    let checks = await publisherFor().getCommitChecks!('acme/widgets', 'head');
    expect(checks.runs.map((run) => run.name)).toEqual(['check']);
    expect(checks.runs[0]?.conclusion).toBe('success');

    checkRunsPageMode = 'failed';
    checks = await publisherFor().getCommitChecks!('acme/widgets', 'head');
    expect(checks.runs[0]?.conclusion).toBe('failure');

    checkRunsPageMode = 'error';
    await expect(publisherFor().getCommitChecks!('acme/widgets', 'head')).rejects.toBeInstanceOf(
      GitHubPublishError,
    );
  });

  it('reads later status pages and keeps the newest same-named status', async () => {
    checkRunsPageMode = 'passed';
    statusesPageMode = 'passed';
    const checks = await publisherFor().getCommitChecks!('acme/widgets', 'head');
    expect(checks.statuses).toHaveLength(1);
    expect(checks.statuses[0]?.state).toBe('success');

    statusesPageMode = 'failed';
    await expect(publisherFor().getCommitChecks!('acme/widgets', 'head')).resolves.toMatchObject({
      statuses: [{ context: 'check', state: 'failure' }],
    });

    statusesPageMode = 'error';
    await expect(publisherFor().getCommitChecks!('acme/widgets', 'head')).rejects.toBeInstanceOf(
      GitHubPublishError,
    );
  });

  it('reads later review pages so a later approval replaces an earlier rejection', async () => {
    checkRunsPageMode = 'passed';
    statusesPageMode = 'passed';
    reviewsPageMode = 'approved';
    const reviews = await publisherFor().listPullRequestReviews!('acme/widgets', 77);
    expect(reviews).toHaveLength(2);
    expect(reviews.at(-1)?.state).toBe('APPROVED');

    reviewsPageMode = 'error';
    await expect(publisherFor().listPullRequestReviews!('acme/widgets', 77)).rejects.toBeInstanceOf(
      GitHubPublishError,
    );
  });
});

describe('branch-rule pagination failures', () => {
  it('does not treat a later-page 404 as no rulesets', async () => {
    rulesPageTwo404 = true;
    await expect(
      publisherFor().getBranchProtection!('acme/widgets', 'main'),
    ).rejects.toBeInstanceOf(GitHubPublishError);
    rulesPageTwo404 = false;
  });
});
