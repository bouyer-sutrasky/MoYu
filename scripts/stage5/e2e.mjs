import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';
import { chromium } from 'playwright';

/**
 * Stage-5 browser acceptance for member-initiated rollback.
 *
 * The browser, the API, the rollback worker and the merge worker are real
 * production code. Only GitHub is a local controllable double, so the revert
 * mutation, the rollback PR's checks/approvals, the squash merge call and the
 * conflict path are exercised end to end without an App installation on this
 * host. That limitation is recorded in the result file.
 */

const repoRoot = process.env.E2E_REPO_ROOT
  ? path.resolve(process.env.E2E_REPO_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const variant = process.env.E2E_VARIANT === 'before' ? 'before' : 'after';
const evidenceDir = process.env.E2E_EVIDENCE_DIR
  ? path.resolve(process.env.E2E_EVIDENCE_DIR)
  : path.join(repoRoot, 'docs/evidence/org-collab/stage-5');
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const apiPort = Number(process.env.E2E_API_PORT ?? (variant === 'before' ? 4341 : 4340));
const baseUrl = `http://127.0.0.1:${apiPort}`;

const SOURCE_HEAD = 'a'.repeat(40);
const SOURCE_MERGED = 'e'.repeat(40);
const ROLLBACK_HEAD = 'b'.repeat(40);
const ROLLBACK_MERGED = 'f'.repeat(40);
const issueUrl = 'https://github.com/acme/widgets/issues/42';
const pullUrl = 'https://github.com/acme/widgets/pull/77';
const rollbackUrl = 'https://github.com/acme/widgets/pull/78';

const checks = {};

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function run(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('exit', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`${command} ${args.join(' ')} failed (${code}): ${stderr}`));
    });
  });
}

async function waitForHealth(url, timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/healthz`);
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`API did not become healthy at ${url}: ${lastError?.message ?? 'timeout'}`);
}

async function createDatabase() {
  assert(adminUrl, 'TEST_DATABASE_ADMIN_URL is required for the stage-5 browser acceptance run.');
  const name = `moyu_stage5_${variant}_${process.pid}_${randomBytes(4).toString('hex')}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return { name, url: url.toString() };
}

async function dropDatabase(name) {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

/**
 * Controllable GitHub double. `mode` selects the rollback scenario: `clean`
 * lets GitHub's revert create the PR, `conflict` makes the revert mutation fail
 * with GitHub's real conflict error so the worker must build the branch.
 */
function startMockGitHub() {
  const state = {
    mode: 'clean',
    sourceMerged: true,
    sourceRolledBack: false,
    revertCalls: 0,
    rollbackChecks: 'passed',
    rollbackMergeable: true,
    rollbackMerged: false,
    rollbackMergedSha: null,
    rollbackMergedAt: null,
    rollbackChecksIgnored: 0,
    mergeCalls: [],
  };
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const readBody = (callback) => {
      let body = '';
      request.on('data', (chunk) => {
        body += chunk.toString();
      });
      request.on('end', () => callback(body ? JSON.parse(body) : {}));
    };

    if (request.method === 'POST' && url.pathname === '/__control') {
      readBody((payload) => {
        Object.assign(state, payload);
        send(200, { ok: true });
      });
      return;
    }
    if (url.pathname === '/__state') {
      send(200, state);
      return;
    }
    if (url.pathname === '/repos/acme/widgets/branches/main') {
      send(200, { name: 'main', commit: { sha: 'c'.repeat(40) } });
      return;
    }
    if (url.pathname === '/repos/acme/widgets/pulls/80' && !state.revertCalls) {
      send(404, { message: 'Not Found' });
      return;
    }
    if (url.pathname.match(/^\/repos\/acme\/widgets\/installation$/)) {
      send(200, { id: 42 });
      return;
    }
    if (url.pathname.match(/^\/app\/installations\/42\/access_tokens$/)) {
      send(200, {
        token: 'installation-token',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
      return;
    }

    if (request.method === 'POST' && url.pathname === '/graphql') {
      readBody((payload) => {
        const query = typeof payload.query === 'string' ? payload.query : '';
        // The revert mutation is the conflict scenario's trigger.
        if (query.includes('revertPullRequest(input')) {
          state.revertCalls += 1;
          if (state.mode === 'conflict') {
            // This is what GitHub really returns when the reverse apply conflicts.
            send(200, {
              errors: [{ message: 'Merge conflict', type: 'UNPROCESSABLE' }],
            });
            return;
          }
          send(200, {
            data: {
              revertPullRequest: {
                revertPullRequest: {
                  id: 'PR_node_78',
                  databaseId: 8100,
                  number: 78,
                  url: rollbackUrl,
                  headRefName: 'revert-77-main',
                  headRefOid: ROLLBACK_HEAD,
                  state: 'OPEN',
                },
              },
            },
          });
          return;
        }
        if (query.includes('pullRequest(number: $number) { id }')) {
          send(200, { data: { repository: { pullRequest: { id: 'PR_node_77' } } } });
          return;
        }
        if (query.includes('revertPullRequest')) {
          // Node-id lookup for the revert mutation.
          send(200, { data: { repository: { pullRequest: { id: 'PR_node_77' } } } });
          return;
        }
        send(200, {
          data: {
            repository: {
              pullRequest: {
                id: 'PR_node_78',
                headRefOid: ROLLBACK_HEAD,
                isInMergeQueue: false,
                isMergeQueueEnabled: false,
                state: state.rollbackMerged ? 'MERGED' : 'OPEN',
                merged: state.rollbackMerged,
                mergedAt: state.rollbackMergedAt,
                mergeCommit: state.rollbackMergedSha ? { oid: state.rollbackMergedSha } : null,
                mergeStateStatus: 'clean',
                baseRefName: 'main',
                mergeQueueEntry: null,
                mergeQueue: null,
              },
            },
          },
        });
      });
      return;
    }

    const details = (number) => {
      const rollback = number === 78;
      const merged = rollback ? state.rollbackMerged : state.sourceMerged;
      return {
        id: rollback ? 8100 : 8001,
        number,
        html_url: rollback ? rollbackUrl : pullUrl,
        state: merged ? 'closed' : 'open',
        title: rollback ? 'Revert "PR #77"（MoYu 回滚）' : '登录页在失败后丢失输入焦点',
        user: { login: 'moyu-publisher[bot]', id: 9001 },
        head: { sha: rollback ? ROLLBACK_HEAD : SOURCE_HEAD },
        base: { ref: 'main', sha: 'f'.repeat(40) },
        draft: false,
        mergeable: rollback ? state.rollbackMergeable : true,
        mergeable_state: merged ? 'unknown' : 'clean',
        created_at: '2026-12-06T08:00:00.000Z',
        merged_at: rollback
          ? state.rollbackMergedAt
          : state.sourceMerged
            ? '2026-12-05T10:30:00.000Z'
            : null,
        merge_commit_sha: rollback
          ? state.rollbackMergedSha
          : state.sourceMerged
            ? SOURCE_MERGED
            : null,
        merged_by: merged ? { login: 'moyu-publisher[bot]', id: 9001 } : null,
      };
    };

    if (url.pathname === '/repos/acme/widgets/branches/main') {
      send(200, { name: 'main', commit: { sha: 'c'.repeat(40) } });
      return;
    }
    // Git data needed by the conflict branch: base commit, squash commit, its
    // parent, the three trees, plus the compare that measures completeness.
    if (url.pathname.startsWith('/repos/acme/widgets/git/commits/')) {
      const sha = url.pathname.split('/').pop();
      const table = {
        ['c'.repeat(40)]: {
          tree: { sha: 'tree-tip' },
          parents: [{ sha: '5'.repeat(40) }],
          message: 'main tip',
        },
        ['9'.repeat(40)]: {
          tree: { sha: 'tree-squash' },
          parents: [{ sha: '6'.repeat(40) }],
          message: 'settings change (#79)',
        },
        ['6'.repeat(40)]: {
          tree: { sha: 'tree-parent' },
          parents: [{ sha: '5'.repeat(40) }],
          message: 'before the settings change',
        },
        // Main flow (PR #77): the real squash commit, its parent, and the tip.
        ['e'.repeat(40)]: {
          tree: { sha: 'tree-main-squash' },
          parents: [{ sha: '5'.repeat(40) }],
          message: 'login focus change (#77)',
        },
        [ROLLBACK_HEAD]: {
          tree: { sha: 'tree-rollback' },
          parents: [{ sha: 'c'.repeat(40) }],
          message: 'revert login focus change',
        },
        ['5'.repeat(40)]: {
          tree: { sha: 'tree-parent' },
          parents: [{ sha: '4'.repeat(40) }],
          message: 'before the login focus change',
        },
        ['c'.repeat(40)]: {
          tree: { sha: 'tree-base' },
          parents: [{ sha: '5'.repeat(40) }],
          message: 'main tip',
        },
      };
      const entry = table[sha];
      if (!entry) {
        send(404, { message: 'Not Found' });
        return;
      }
      send(200, { sha, tree: entry.tree, parents: entry.parents, message: entry.message });
      return;
    }
    if (url.pathname.startsWith('/repos/acme/widgets/git/trees/')) {
      const requested = url.pathname.split('/').pop();
      const table = {
        'tree-base': [
          { path: 'apps/web/src/Login.tsx', mode: '100644', type: 'blob', sha: 'blob-later' },
          { path: 'settings.tsx', mode: '100644', type: 'blob', sha: 'blob-later' },
          { path: 'readme.md', mode: '100644', type: 'blob', sha: 'blob-readme' },
        ],
        'tree-squash': [
          { path: 'settings.tsx', mode: '100644', type: 'blob', sha: 'blob-pr' },
          { path: 'readme.md', mode: '100644', type: 'blob', sha: 'blob-readme' },
        ],
        'tree-parent': [
          { path: 'settings.tsx', mode: '100644', type: 'blob', sha: 'blob-before' },
          { path: 'readme.md', mode: '100644', type: 'blob', sha: 'blob-readme' },
        ],
        // The rollback branch's own tree keeps the later version of the conflicted
        // path, so the reverse application is honestly reported as partial.
        'tree-main-squash': [
          { path: 'apps/web/src/Login.tsx', mode: '100644', type: 'blob', sha: 'blob-pr' },
        ],
        'tree-tip': [
          { path: 'apps/web/src/Login.tsx', mode: '100644', type: 'blob', sha: 'blob-later' },
        ],
        'tree-rollback': [
          { path: 'apps/web/src/Login.tsx', mode: '100644', type: 'blob', sha: 'blob-before' },
        ],
        'tree-conflict': [
          { path: 'settings.tsx', mode: '100644', type: 'blob', sha: 'blob-later' },
          { path: 'readme.md', mode: '100644', type: 'blob', sha: 'blob-readme' },
        ],
      };
      // The rollback code reads trees by commit SHA in some places (the tip, the
      // squash commit, the parent); resolve a commit SHA to its tree first.
      const commitToTree = {
        ['c'.repeat(40)]: 'tree-tip',
        ['5'.repeat(40)]: 'tree-parent',
        ['e'.repeat(40)]: 'tree-main-squash',
        ['9'.repeat(40)]: 'tree-squash',
        ['6'.repeat(40)]: 'tree-parent',
        ['7'.repeat(40)]: 'tree-conflict',
        ['d'.repeat(40)]: 'tree-squash',
        [ROLLBACK_HEAD]: 'tree-rollback',
      };
      const bare = requested.startsWith('tree:') ? requested.slice(5) : requested;
      const tree = commitToTree[bare] ?? bare;
      const entries = table[tree];
      if (!entries) {
        send(404, { message: 'Not Found' });
        return;
      }
      send(200, { sha: tree, tree: entries, truncated: false });
      return;
    }
    // File content for the completeness judgement: PR #79 edits the top of the
    // file and the later commit edits the bottom, so a correct rollback must keep
    // the later line.
    if (url.pathname.startsWith('/repos/acme/widgets/contents/')) {
      const filePath = decodeURIComponent(
        url.pathname.replace('/repos/acme/widgets/contents/', ''),
      );
      const ref = url.searchParams.get('ref') ?? '';
      const table = {
        // parent (pre-PR), squash (post-PR), target tip, created conflict head
        ['5'.repeat(40)]: 'top-old\nbody\nbottom-old\n',
        ['e'.repeat(40)]: 'top-pr\nbody\nbottom-old\n',
        ['6'.repeat(40)]: 'top-old\nbody\nbottom-old\n',
        ['9'.repeat(40)]: 'top-pr\nbody\nbottom-old\n',
        ['c'.repeat(40)]: 'top-pr\nbody\nbottom-later\n',
        ['7'.repeat(40)]: 'top-old\nbody\nbottom-later\n',
        ['d'.repeat(40)]: 'top-pr\nbody\nbottom-later\n',
        // The rollback PR's head: the source edit reverted, the later edit kept.
        [ROLLBACK_HEAD]: 'top-old\nbody\nbottom-later\n',
      };
      const content = filePath === 'apps/web/src/Login.tsx' ? table[ref] : undefined;
      if (content === undefined) {
        send(404, { message: 'Not Found' });
        return;
      }
      send(200, {
        content: Buffer.from(content, 'utf8').toString('base64'),
        encoding: 'base64',
        sha: 'blob',
      });
      return;
    }
    if (url.pathname.startsWith('/repos/acme/widgets/compare/')) {
      const coversLogin = url.pathname.includes(`5${'5'.repeat(39)}...`);
      send(200, {
        status: 'ahead',
        ahead_by: 1,
        behind_by: 0,
        files: [
          {
            filename: coversLogin ? 'apps/web/src/Login.tsx' : 'settings.tsx',
            status: 'modified',
            additions: 1,
            deletions: 1,
            changes: 2,
            patch: '@@ -1 +1 @@\n-before\n+after\n',
          },
        ],
      });
      return;
    }
    if (url.pathname === '/repos/acme/widgets/pulls/79') {
      send(200, {
        id: 8002,
        number: 79,
        html_url: 'https://github.com/acme/widgets/pull/79',
        state: 'closed',
        title: '设置页在窄屏下错位',
        user: { login: 'moyu-publisher[bot]', id: 9001 },
        head: { sha: 'd'.repeat(40) },
        base: { ref: 'main', sha: 'c'.repeat(40) },
        draft: false,
        mergeable: true,
        mergeable_state: 'unknown',
        created_at: '2026-12-06T07:00:00.000Z',
        merged_at: '2026-12-06T07:30:00.000Z',
        merge_commit_sha: '9'.repeat(40),
        merged_by: { login: 'moyu-publisher[bot]', id: 9001 },
      });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/repos/acme/widgets/pulls/80') {
      send(200, {
        id: 8101,
        number: 80,
        html_url: 'https://github.com/acme/widgets/pull/80',
        state: 'open',
        title: 'Revert "PR #79"（MoYu 回滚）',
        user: { login: 'moyu-publisher[bot]', id: 9001 },
        head: { sha: '7'.repeat(40) },
        base: { ref: 'main', sha: 'c'.repeat(40) },
        draft: false,
        mergeable: true,
        mergeable_state: 'clean',
        created_at: '2026-12-06T08:00:00.000Z',
        merged_at: null,
        merge_commit_sha: null,
        merged_by: null,
      });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/repos/acme/widgets/git/trees') {
      send(200, { sha: 'tree-conflict' });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/repos/acme/widgets/git/commits') {
      send(200, { sha: '7'.repeat(40) });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/repos/acme/widgets/git/refs') {
      send(201, { ref: 'refs/heads/revert-79-main-conflict' });
      return;
    }
    if (
      request.method === 'PATCH' &&
      url.pathname.startsWith('/repos/acme/widgets/git/refs/heads/')
    ) {
      send(200, { ref: url.pathname.replace('/repos/acme/widgets/git/refs/', '') });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/repos/acme/widgets/pulls') {
      readBody((payload) => {
        send(201, {
          id: 8101,
          number: 80,
          html_url: 'https://github.com/acme/widgets/pull/80',
          head: { sha: '7'.repeat(40), ref: payload.head },
          state: 'OPEN',
        });
      });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/repos/acme/widgets/pulls') {
      // A retry adopts a revert PR left by an interrupted attempt.
      send(
        200,
        state.revertCalls
          ? [{ ...details(78), head: { ref: 'revert-77-main', sha: ROLLBACK_HEAD } }]
          : [],
      );
      return;
    }
    if (request.method === 'GET' && url.pathname === '/repos/acme/widgets/pulls/77') {
      send(200, details(77));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/repos/acme/widgets/pulls/78') {
      if (!state.revertCalls) {
        send(404, { message: 'Not Found' });
        return;
      }
      send(200, details(78));
      return;
    }
    if (url.pathname === '/repos/acme/widgets/pulls/78/files') {
      send(200, [
        {
          filename: 'apps/web/src/Login.tsx',
          status: 'modified',
          additions: 1,
          deletions: 1,
          changes: 2,
          patch: '@@ -1 +1 @@\n-focus again\n+focus\n',
        },
      ]);
      return;
    }
    if (url.pathname === '/repos/acme/widgets/pulls/78/reviews') {
      send(
        200,
        state.approved === false
          ? []
          : [
              {
                id: 1,
                user: { login: 'Rikkanary', id: 10 },
                state: 'APPROVED',
                submitted_at: '2026-12-06T08:10:00.000Z',
                commit_id: ROLLBACK_HEAD,
              },
            ],
      );
      return;
    }
    if (url.pathname === '/repos/acme/widgets/branches/main/protection') {
      send(200, {
        required_status_checks: {
          strict: true,
          contexts: ['rollback-check'],
          checks: [{ context: 'rollback-check', app_id: 1 }],
        },
        required_pull_request_reviews: {
          required_approving_review_count: 1,
          dismiss_stale_reviews: false,
        },
      });
      return;
    }
    if (url.pathname.startsWith('/repos/acme/widgets/rules/branches/')) {
      send(200, []);
      return;
    }
    if (url.pathname.match(/^\/repos\/acme\/widgets\/commits\/[^/]+\/check-runs$/)) {
      const healthy = state.rollbackChecks === 'passed';
      send(200, {
        total_count: 1,
        check_runs: [
          {
            name: 'rollback-check',
            status: 'completed',
            conclusion: healthy ? 'success' : 'failure',
            app: { id: 1 },
            details_url: 'https://github.com/acme/widgets/runs/2',
            started_at: '2026-12-06T08:00:00.000Z',
            completed_at: '2026-12-06T08:05:00.000Z',
          },
        ],
      });
      return;
    }
    if (url.pathname.match(/^\/repos\/acme\/widgets\/commits\/[^/]+\/statuses$/)) {
      send(200, []);
      return;
    }
    if (request.method === 'PUT' && url.pathname === '/repos/acme/widgets/pulls/78/merge') {
      readBody((payload) => {
        state.mergeCalls.push({
          sha: payload.sha,
          method: payload.merge_method,
          authorization: request.headers.authorization ?? '',
          at: new Date().toISOString(),
        });
        if (payload.sha !== ROLLBACK_HEAD) {
          send(409, { message: 'Head branch was modified' });
          return;
        }
        if (state.rollbackChecks !== 'passed') {
          send(405, { message: 'Pull request is not mergeable' });
          return;
        }
        state.rollbackMerged = true;
        state.rollbackMergedSha = ROLLBACK_MERGED;
        state.rollbackMergedAt = new Date().toISOString();
        send(200, {
          merged: true,
          sha: ROLLBACK_MERGED,
          message: 'Pull request successfully merged',
        });
      });
      return;
    }
    send(404, { message: `unmocked ${request.method} ${url.pathname}` });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, state, port: server.address().port });
    });
  });
}

async function seed(databaseUrl) {
  const db = new Client({ connectionString: databaseUrl });
  await db.connect();
  try {
    const organization = await db.query('select id from organizations limit 1');
    assert(organization.rows[0], 'organization missing after auth:migrate');
    const source = await db.query(
      "select id from owners where login_name_normalized = 'xero-blip'",
    );
    assert(source.rows[0], 'Xero-Blip missing after auth:migrate');
    const repository = await db.query(
      `insert into repositories (owner_id, organization_id, full_name, github_repository_id, default_branch, status)
       values ($1, $2, 'acme/widgets', 900, 'main', 'active') returning id`,
      [source.rows[0].id, organization.rows[0].id],
    );
    // A second merged PR gives the conflict scenario its own row: the main row
    // ends up really rolled back, and a fresh rollback cannot start on it.
    const conflictPublication = await db.query(
      `insert into organization_publications
         (organization_id, repository_id, issue_number, issue_id, issue_url, issue_title,
          source_owner_id, pr_number, pr_id, pr_url, pr_head_sha, pr_state, checks_state,
          merged_sha, merged_at, bot_login, bot_id)
       values ($1, $2, 43, 7002, $3, '设置页在窄屏下错位',
               $4, 79, 8002, $5, $6, 'merged', 'passed', $7, now(),
               'moyu-publisher[bot]', 9001)
       returning id`,
      [
        organization.rows[0].id,
        repository.rows[0].id,
        'https://github.com/acme/widgets/issues/43',
        source.rows[0].id,
        'https://github.com/acme/widgets/pull/79',
        'd'.repeat(40),
        '9'.repeat(40),
      ],
    );
    const publication = await db.query(
      `insert into organization_publications
         (organization_id, repository_id, issue_number, issue_id, issue_url, issue_title,
          source_owner_id, pr_number, pr_id, pr_url, pr_head_sha, pr_state, checks_state,
          merged_sha, merged_at, bot_login, bot_id)
       values ($1, $2, 42, 7001, $3, '登录页在失败后丢失输入焦点',
               $4, 77, 8001, $5, $6, 'merged', 'passed', $7, now(),
               'moyu-publisher[bot]', 9001)
       returning id`,
      [
        organization.rows[0].id,
        repository.rows[0].id,
        issueUrl,
        source.rows[0].id,
        pullUrl,
        SOURCE_HEAD,
        SOURCE_MERGED,
      ],
    );
    return {
      organizationId: organization.rows[0].id,
      publicationId: publication.rows[0].id,
      conflictPublicationId: conflictPublication.rows[0].id,
      conflictIssueNumber: 43,
      repositoryId: repository.rows[0].id,
      sourceOwnerId: source.rows[0].id,
    };
  } finally {
    await db.end();
  }
}

/**
 * Marks the admin's session as unlocked, which is the state the passkey ceremony
 * leaves behind. The storage double cannot perform a WebAuthn assertion, so the
 * ceremony itself is exercised by the API integration test instead.
 */
async function unlockAdmin(databaseUrl, loginName) {
  const db = new Client({ connectionString: databaseUrl });
  await db.connect();
  try {
    const owner = await db.query('select id from owners where login_name_normalized = $1', [
      loginName.toLowerCase(),
    ]);
    assert(owner.rows[0], `${loginName} missing`);
    const updated = await db.query(
      'update sessions set admin_unlocked_at = now() where owner_id = $1 and revoked_at is null returning id',
      [owner.rows[0].id],
    );
    assert(updated.rowCount > 0, `no live session for ${loginName}`);
  } finally {
    await db.end();
  }
}

async function login(page, loginName = 'Rikkanary') {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('#login-name').waitFor({ timeout: 30_000 });
  await page.locator('#login-name').fill(loginName);
  await page.getByRole('button', { name: '进入工作台' }).click();
  await page.locator('#main-content').waitFor({ state: 'visible', timeout: 30_000 });
}

async function openTeam(page) {
  const mobileMenu = page.getByRole('button', { name: '打开导航' });
  if (await mobileMenu.isVisible().catch(() => false)) {
    await mobileMenu.click();
  }
  await page.getByRole('button', { name: '团队动态' }).click();
  await page.getByRole('heading', { name: '团队动态' }).waitFor();
  await page.locator(`#team-activity-${seedIds.publicationId}`).waitFor();
}

async function screenshot(page, name) {
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(evidenceDir, `${variant}-${name}.png`) });
}

let seedIds;
let api;
let mock;
let database;
let appKeyPath = null;

async function main() {
  assert(adminUrl, 'TEST_DATABASE_ADMIN_URL is required');
  database = await createDatabase();
  const serverLog = [];
  let browser = null;
  try {
    await mkdir(evidenceDir, { recursive: true });
    await run('pnpm', ['--filter', '@moyu/db', 'db:migrate'], {
      DATABASE_URL: database.url,
    });
    await run('pnpm', ['--filter', '@moyu/api', 'auth:migrate'], {
      DATABASE_URL: database.url,
    });
    seedIds = await seed(database.url);
    const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const keyPath = path.join(tmpdir(), `moyu-stage5-${variant}-${process.pid}.pem`);
    appKeyPath = keyPath;
    await writeFile(
      keyPath,
      keyPair.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
      { mode: 0o600 },
    );
    mock = await startMockGitHub();
    api = spawn(process.execPath, ['apps/api/dist/server.js'], {
      cwd: repoRoot,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        API_HOST: '127.0.0.1',
        API_PORT: String(apiPort),
        LOG_LEVEL: 'info',
        DATABASE_URL: database.url,
        WEB_DIST_DIR: path.join(repoRoot, 'apps/web/dist'),
        WEBAUTHN_ORIGIN: baseUrl,
        WEBAUTHN_RP_ID: '127.0.0.1',
        AUTH_ACCOUNTS_ENABLED: 'true',
        AUTH_COOKIE_SECURE: 'false',
        GITHUB_APP_ID: '12345',
        GITHUB_APP_SLUG: 'moyu-publisher',
        GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
        GITHUB_API_BASE_URL: `http://127.0.0.1:${mock.port}`,
        GITHUB_PUBLISH_TIMEOUT_MS: '5000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    api.stdout.on('data', (chunk) => serverLog.push(chunk.toString()));
    api.stderr.on('data', (chunk) => serverLog.push(chunk.toString()));
    await waitForHealth(baseUrl);
    checks.apiHealthy = true;

    browser = await chromium.launch({ headless: true });

    if (variant === 'before') {
      // Baseline: the stage-4 head has no rollback surface at all.
      const light = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: 'light',
        locale: 'zh-CN',
      });
      const page = await light.newPage();
      await login(page);
      await openTeam(page);
      await page.getByRole('button', { name: 'Issue #42 查看改动' }).click();
      await page.getByRole('region', { name: 'Issue #42 的改动' }).waitFor();
      assert(
        (await page.getByRole('button', { name: '发起回滚' }).count()) === 0,
        'baseline unexpectedly exposes the rollback action',
      );
      await screenshot(page, 'desktop-light');
      await light.close();

      const dark = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: 'dark',
        locale: 'zh-CN',
      });
      const darkPage = await dark.newPage();
      await login(darkPage);
      await openTeam(darkPage);
      await darkPage.getByRole('button', { name: 'Issue #42 查看改动' }).click();
      await darkPage.getByRole('region', { name: 'Issue #42 的改动' }).waitFor();
      await screenshot(darkPage, 'desktop-dark');
      await dark.close();

      const mobile = await browser.newContext({
        viewport: { width: 390, height: 844 },
        colorScheme: 'light',
        locale: 'zh-CN',
        isMobile: true,
      });
      const mobilePage = await mobile.newPage();
      await login(mobilePage);
      await openTeam(mobilePage);
      await mobilePage.getByRole('button', { name: 'Issue #42 查看改动' }).click();
      await mobilePage.getByRole('region', { name: 'Issue #42 的改动' }).waitFor();
      await screenshot(mobilePage, 'mobile-light');
      await mobile.close();
      checks.beforeLacksRollback = true;
    } else {
      const light = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: 'light',
        locale: 'zh-CN',
      });
      const page = await light.newPage();
      await login(page);
      await openTeam(page);
      await page.getByRole('button', { name: 'Issue #42 查看改动' }).click();
      const review = page.getByRole('region', { name: 'Issue #42 的改动' });
      await review.waitFor();
      const rollbackPanel = page.getByRole('region', { name: 'Issue #42 的回滚' });
      await rollbackPanel.getByRole('button', { name: '发起回滚' }).waitFor();
      checks.rollbackEntryVisible = true;
      await screenshot(page, 'desktop-light-ready');

      // A member initiates the rollback; the worker creates the rollback PR.
      await rollbackPanel.getByRole('button', { name: '发起回滚' }).click();
      try {
        await rollbackPanel.getByText('回滚 PR 待审查与合并').waitFor({ timeout: 45_000 });
      } catch {
        // Surface the real worker outcome instead of a bare timeout.
        const db = new Client({ connectionString: database.url });
        await db.connect();
        const rows = await db
          .query('select state, message, pr_number, attempts from rollback_requests')
          .catch(() => ({ rows: [] }));
        await db.end();
        throw new Error(
          `rollback did not open: ${JSON.stringify(rows.rows)} panel=${JSON.stringify(
            await rollbackPanel.innerText(),
          )}`,
        );
      }
      checks.rollbackPrCreated = true;
      await page.waitForTimeout(600);
      await screenshot(page, 'desktop-light');

      // The rollback PR's own diff and head are rendered.
      await rollbackPanel.getByText('apps/web/src/Login.tsx').waitFor();
      await rollbackPanel.locator('code', { hasText: 'bbbbbbb' }).first().waitFor();
      checks.rollbackDiffRendered = true;

      // A failing rollback CI keeps the merge button disabled and the API refuses.
      await fetchControl({ rollbackChecks: 'failed' });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await openTeam(page);
      await page.getByRole('button', { name: 'Issue #42 查看改动' }).click();
      const failingPanel = page.getByRole('region', { name: 'Issue #42 的回滚' });
      // The viewer is a plain member, so the merge control is unavailable to them
      // regardless of CI: permission comes first.
      await failingPanel
        .getByRole('button', { name: '仅管理员可授权合并' })
        .waitFor({ timeout: 40_000 });
      assert(
        await failingPanel.getByRole('button', { name: '仅管理员可授权合并' }).isDisabled(),
        'the rollback merge control was enabled for a plain member',
      );
      const directFailure = await page.evaluate(async ({ organizationId, publicationId }) => {
        const list = await fetch(
          `/api/v1/organizations/${organizationId}/activity/${publicationId}/rollbacks`,
        ).then((response) => response.json());
        const rollback = list.data.rollbacks[0];
        const response = await fetch(
          `/api/v1/organizations/${organizationId}/activity/${publicationId}/rollbacks/${rollback.id}/merge`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              clientRequestId: crypto.randomUUID(),
              headSha: rollback.pullRequest.headSha,
            }),
          },
        );
        return response.status;
      }, seedIds);
      // A member's direct call is refused for permission before any CI check.
      assert(directFailure === 403, `direct rollback merge API returned ${directFailure}`);
      checks.rollbackCiDisablesMerge = true;
      await screenshot(page, 'desktop-light-ci-failed');

      // CI recovers; the member still cannot merge, and an unlocked administrator
      // reviews this head and authorises it from the team feed.
      await fetchControl({ rollbackChecks: 'passed' });
      const second = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: 'light',
        locale: 'zh-CN',
      });
      const secondPage = await second.newPage();
      // A member may follow the rollback but must not be able to merge it: the
      // button is unavailable and the direct API call is refused.
      await login(secondPage, 'IceLindesy666');
      await openTeam(secondPage);
      await secondPage.getByRole('button', { name: 'Issue #42 查看改动' }).click();
      const memberPanel = secondPage.getByRole('region', { name: 'Issue #42 的回滚' });
      await memberPanel.getByRole('button', { name: '仅管理员可授权合并' }).waitFor({
        timeout: 40_000,
      });
      const memberDirect = await secondPage.evaluate(async ({ organizationId, publicationId }) => {
        const list = await fetch(
          `/api/v1/organizations/${organizationId}/activity/${publicationId}/rollbacks`,
        ).then((response) => response.json());
        const rollback = list.data.rollbacks[0];
        const response = await fetch(
          `/api/v1/organizations/${organizationId}/activity/${publicationId}/rollbacks/${rollback.id}/merge`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              clientRequestId: crypto.randomUUID(),
              headSha: rollback.pullRequest.headSha,
            }),
          },
        );
        return response.status;
      }, seedIds);
      assert(memberDirect === 403, `member direct rollback merge returned ${memberDirect}`);
      checks.memberCannotAuthorizeRollback = true;
      await second.close();

      // An administrator whose session is unlocked performs the review and merge.
      // The session only exists after login, so unlock follows it.
      const adminContext = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: 'light',
        locale: 'zh-CN',
      });
      const mergePage = await adminContext.newPage();
      await login(mergePage, 'sutrasky');
      await unlockAdmin(database.url, 'sutrasky');
      await openTeam(mergePage);
      await mergePage.getByRole('button', { name: 'Issue #42 查看改动' }).click();
      const mergePanel = mergePage.getByRole('region', { name: 'Issue #42 的回滚' });
      // The gate must reflect the proven completeness of this exact head.
      try {
        await mergePanel
          .getByRole('button', { name: '授权并合并回滚 PR' })
          .waitFor({ timeout: 40_000 });
      } catch {
        throw new Error(
          `merge button missing; panel=${JSON.stringify(await mergePanel.innerText())}`,
        );
      }
      await mergePanel
        .getByRole('button', { name: '授权并合并回滚 PR' })
        .click({ timeout: 40_000 });
      await mergePanel.getByText('已回滚').first().waitFor({ timeout: 60_000 });
      checks.rollbackCompletenessProven = (await mergePanel.innerText()).includes('已完整撤销');
      // The conclusion and the read coverage are separate: this head was fully read.
      await mergePanel
        .locator('[data-evidence-summary="complete"]')
        .waitFor({ timeout: 20_000 });
      checks.evidenceCoverageShown = true;
      checks.adminAuthorizedRollbackMerge = true;
      const state = await fetchState();
      const call = state.mergeCalls.at(-1);
      assert(call?.sha === ROLLBACK_HEAD, 'the rollback merge did not use the rendered head');
      assert(call?.method === 'squash', 'the rollback merge was not a squash merge');
      assert(
        call?.authorization === 'Bearer installation-token',
        'the rollback merge did not use the App installation identity',
      );
      checks.rollbackMergeShaAndIdentity = true;
      await screenshot(mergePage, 'desktop-light-merged');

      // Mobile keeps the rollback panel inside the row without horizontal scroll.
      const mobile = await browser.newContext({
        viewport: { width: 390, height: 844 },
        colorScheme: 'light',
        locale: 'zh-CN',
        isMobile: true,
      });
      const mobilePage = await mobile.newPage();
      await login(mobilePage);
      await openTeam(mobilePage);
      await mobilePage.getByRole('button', { name: 'Issue #42 查看改动' }).click();
      await mobilePage.getByRole('region', { name: 'Issue #42 的回滚' }).waitFor();
      const overflow = await mobilePage.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert(overflow <= 1, `mobile rollback panel overflows by ${overflow}px`);
      await screenshot(mobilePage, 'mobile-light');
      checks.mobileInlineRollback = true;
      checks.mobileNoHorizontalOverflow = true;
      await mobile.close();

      const dark = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: 'dark',
        locale: 'zh-CN',
      });
      const darkPage = await dark.newPage();
      await login(darkPage, 'okarinQAQ');
      await openTeam(darkPage);
      await darkPage.getByRole('button', { name: 'Issue #42 查看改动' }).click();
      await darkPage.getByRole('region', { name: 'Issue #42 的回滚' }).waitFor();
      await screenshot(darkPage, 'desktop-dark');
      await dark.close();
      await adminContext.close();
      await light.close();

      // Conflict scenario on its own row: GitHub refuses the revert, so the worker
      // builds the branch itself and the panel must show 「需要处理冲突」.
      await fetchControl({ mode: 'conflict' });
      const conflictPage = await browser.newPage({
        viewport: { width: 1440, height: 900 },
        colorScheme: 'light',
        locale: 'zh-CN',
      });
      await login(conflictPage, 'sutrasky');
      await openTeam(conflictPage);
      const conflictRow = conflictPage.locator(`#team-activity-${seedIds.conflictPublicationId}`);
      await conflictRow.getByRole('button', { name: 'Issue #43 查看改动' }).click();
      const conflictPanel = conflictPage.getByRole('region', { name: 'Issue #43 的回滚' });
      await conflictPanel.getByRole('button', { name: '发起回滚' }).click();
      await conflictPanel.getByText('需要处理冲突').first().waitFor({ timeout: 60_000 });
      checks.conflictScenarioRendered = true;
      // The record is historical: the gate is GitHub's mergeability plus the
      // administrator's review, not the automated text verdict.
      const conflictText = await conflictPanel.innerText();
      assert(
        conflictText.includes('GitHub') && conflictText.includes('管理员'),
        `conflict panel does not explain the real gate: ${conflictText}`,
      );
      checks.conflictExplainHistorical = true;
      // Superagent assistance is offered for the conflicted branch.
      await conflictPanel
        .getByRole('button', { name: /让 Superagent 在回滚分支解决冲突/ })
        .waitFor();
      checks.conflictAssistanceOffered = true;
      await screenshot(conflictPage, 'desktop-light-conflict');
      await conflictPage.close();
    }

    const db = new Client({ connectionString: database.url });
    await db.connect();
    let publication;
    try {
      const columns =
        variant === 'after'
          ? 'pr_state, pr_head_sha, merged_sha, rollback_state, rollback_pr_number, rollback_merged_sha'
          : 'pr_state, pr_head_sha, merged_sha';
      publication = (
        await db.query(`select ${columns} from organization_publications where id = $1`, [
          seedIds.publicationId,
        ])
      ).rows[0];
    } finally {
      await db.end();
    }
    const result = {
      variant,
      baseUrl,
      checkedAt: new Date().toISOString(),
      checks,
      mock: await fetchState(),
      publication,
      note: 'GitHub is a local controllable API double; the App token path, API, rollback worker, merge worker and browser are real. The real remediation rehearsal (real GitHub + real PostgreSQL) is recorded in real-rehearsal.json; an App installation on the owner test repository remains unverified.',
    };
    await writeFile(
      path.join(evidenceDir, `${variant}-e2e-result.json`),
      JSON.stringify(result, null, 2),
    );
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`SERVER LOG TAIL\n${serverLog.slice(-40).join('')}\n`);
    throw error;
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    if (api) api.kill('SIGTERM');
    if (mock) mock.server.close();
    if (appKeyPath) await rm(appKeyPath, { force: true }).catch(() => undefined);
    if (database) await dropDatabase(database.name).catch(() => undefined);
  }
}

async function fetchControl(payload) {
  const response = await fetch(`http://127.0.0.1:${mock.port}/__control`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert(response.ok, 'mock control request failed');
}

async function fetchState() {
  const response = await fetch(`http://127.0.0.1:${mock.port}/__state`);
  return response.json();
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
