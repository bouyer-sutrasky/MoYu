import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';
import { chromium } from 'playwright';

const repoRoot = process.env.E2E_REPO_ROOT
  ? path.resolve(process.env.E2E_REPO_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const variant = process.env.E2E_VARIANT === 'before' ? 'before' : 'after';
const evidenceDir = process.env.E2E_EVIDENCE_DIR
  ? path.resolve(process.env.E2E_EVIDENCE_DIR)
  : path.join(repoRoot, 'docs/evidence/org-collab/stage-4');
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const apiPort = Number(process.env.E2E_API_PORT ?? (variant === 'before' ? 4321 : 4320));
const baseUrl = `http://127.0.0.1:${apiPort}`;

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const MERGED_SHA = 'e'.repeat(40);
const issueUrl = 'https://github.com/acme/widgets/issues/42';
const pullUrl = 'https://github.com/acme/widgets/pull/77';

const checks = {};

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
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

async function waitForHealth(url, timeoutMs = 30_000) {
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
  assert(adminUrl, 'TEST_DATABASE_ADMIN_URL is required for the stage-4 browser acceptance run.');
  const name = `moyu_stage4_${variant}_${process.pid}_${randomBytes(4).toString('hex')}`;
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
 * Controllable GitHub API double. Every call still goes through the production
 * App-token path, so the browser exercises the real API and worker; only the
 * remote GitHub service is local. This is test evidence, not a claim that a
 * real App installation was verified in this run.
 */
function startMockGitHub() {
  const state = {
    headSha: HEAD_A,
    checkMode: 'failed',
    mergeable: true,
    mergeStateStatus: 'clean',
    merged: false,
    mergedSha: null,
    mergedAt: null,
    queue: false,
    mergeMode: 'normal',
    enqueued: false,
    reviews: [
      {
        id: 1,
        user: { login: 'Rikkanary', id: 10 },
        state: 'APPROVED',
        submitted_at: '2026-12-05T10:10:00.000Z',
        commit_id: HEAD_A,
      },
    ],
  };
  const calls = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (request.method === 'POST' && url.pathname === '/__control') {
      let body = '';
      request.on('data', (chunk) => {
        body += chunk.toString();
      });
      request.on('end', () => {
        const payload = JSON.parse(body || '{}');
        Object.assign(state, payload);
        send(200, { ok: true });
      });
      return;
    }
    if (url.pathname === '/__state') {
      send(200, { ...state, calls });
      return;
    }
    const authorization = request.headers.authorization ?? '';
    if (request.method === 'POST' && url.pathname === '/graphql') {
      let body = '';
      request.on('data', (chunk) => {
        body += chunk.toString();
      });
      request.on('end', () => {
        const payload = JSON.parse(body || '{}');
        const query = typeof payload.query === 'string' ? payload.query : '';
        if (query.includes('enqueuePullRequest')) {
          send(200, {
            data: {
              enqueuePullRequest: {
                mergeQueueEntry: {
                  id: 'queue-entry-1',
                  state: 'QUEUED',
                  position: 1,
                  enqueuedAt: new Date().toISOString(),
                  estimatedTimeToMerge: 120,
                },
              },
            },
          });
          return;
        }
        send(200, {
          data: {
            repository: {
              pullRequest: {
                id: 'PR_node_77',
                headRefOid: state.headSha,
                isInMergeQueue: false,
                isMergeQueueEnabled: false,
                state: state.merged ? 'MERGED' : 'OPEN',
                merged: state.merged,
                mergedAt: state.mergedAt,
                mergeCommit: state.mergedSha ? { oid: state.mergedSha } : null,
                mergeStateStatus: state.mergeStateStatus,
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
    if (url.pathname === '/repos/acme/widgets/installation') {
      send(200, { id: 42 });
      return;
    }
    if (url.pathname === '/app/installations/42/access_tokens') {
      send(200, {
        token: 'installation-token',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
      return;
    }
    if (url.pathname === '/repos/acme/widgets/pulls/77' && request.method === 'GET') {
      send(200, {
        id: 8001,
        number: 77,
        html_url: pullUrl,
        state: state.merged ? 'closed' : 'open',
        title: 'Fix login focus',
        user: { login: 'moyu-publisher[bot]', id: 9001 },
        head: { sha: state.headSha },
        base: { ref: 'main', sha: 'f'.repeat(40) },
        draft: false,
        mergeable: state.mergeable,
        mergeable_state: state.merged
          ? 'unknown'
          : state.mergeable
            ? state.mergeStateStatus
            : 'dirty',
        created_at: '2026-12-05T09:55:00.000Z',
        merged_at: state.mergedAt,
        merge_commit_sha: state.mergedSha,
        merged_by: state.merged ? { login: 'moyu-publisher[bot]', id: 9001 } : null,
      });
      return;
    }
    if (url.pathname === '/repos/acme/widgets/branches/main/protection') {
      send(200, {
        required_status_checks: {
          strict: true,
          contexts: ['check'],
          checks: [{ context: 'check', app_id: 1 }],
        },
        required_pull_request_reviews: {
          required_approving_review_count: 1,
          dismiss_stale_reviews: false,
        },
        required_conversation_resolution: { enabled: true },
      });
      return;
    }
    if (url.pathname === '/repos/acme/widgets/rules/branches/main') {
      send(200, []);
      return;
    }
    if (url.pathname === '/repos/acme/widgets/commits/placeholder/check-runs') {
      send(200, { total_count: 0, check_runs: [] });
      return;
    }
    if (url.pathname.match(/^\/repos\/acme\/widgets\/commits\/[^/]+\/check-runs$/)) {
      const runs = [];
      if (state.checkMode !== 'unreported') {
        runs.push({
          name: 'check',
          status: state.checkMode === 'pending' ? 'in_progress' : 'completed',
          conclusion:
            state.checkMode === 'passed'
              ? 'success'
              : state.checkMode === 'failed'
                ? 'failure'
                : null,
          app: { id: 1 },
          details_url: 'https://github.com/acme/widgets/runs/1',
          started_at: '2026-12-05T10:00:00.000Z',
          completed_at: '2026-12-05T10:05:00.000Z',
        });
      }
      send(200, { total_count: runs.length, check_runs: runs });
      return;
    }
    if (url.pathname.match(/^\/repos\/acme\/widgets\/commits\/[^/]+\/statuses$/)) {
      send(200, []);
      return;
    }
    if (url.pathname.match(/^\/repos\/acme\/widgets\/commits\/[^/]+\/status$/)) {
      send(200, { state: 'success', statuses: [] });
      return;
    }
    if (url.pathname === '/repos/acme/widgets/pulls/77/reviews') {
      send(
        200,
        state.reviews.map((review) => ({
          ...review,
          commit_id: state.headSha,
        })),
      );
      return;
    }
    if (url.pathname === '/repos/acme/widgets/pulls/77/files') {
      send(200, [
        {
          filename: 'apps/web/src/Login.tsx',
          status: 'modified',
          additions: 4,
          deletions: 1,
          changes: 5,
          patch:
            '@@ -12,7 +12,10 @@ export function Login() {\n-  const value = state;\n+  const value = state.trim();\n',
        },
        {
          filename: 'docs/LOGIN-FOCUS.md',
          status: 'added',
          additions: 3,
          deletions: 0,
          changes: 3,
          patch: '@@ -0,0 +1,3 @@\n+Keep focus in the name field.\n',
        },
      ]);
      return;
    }
    if (request.method === 'PUT' && url.pathname === '/repos/acme/widgets/pulls/77/merge') {
      let body = '';
      request.on('data', (chunk) => {
        body += chunk.toString();
      });
      request.on('end', () => {
        const payload = JSON.parse(body || '{}');
        calls.push({
          sha: payload.sha,
          mergeMethod: payload.merge_method,
          authorization,
          at: new Date().toISOString(),
        });
        if (state.mergeMode === 'timeout') {
          state.merged = true;
          state.mergedSha = MERGED_SHA;
          state.mergedAt = new Date().toISOString();
          send(500, { message: 'simulated lost merge response' });
          return;
        }
        if (state.mergeMode === 'enqueue') {
          state.enqueued = true;
          setTimeout(() => {
            state.merged = true;
            state.mergedSha = MERGED_SHA;
            state.mergedAt = new Date().toISOString();
          }, 1200);
          send(202, { merged: false, message: 'Pull request queued for merging' });
          return;
        }
        if (payload.sha !== state.headSha) {
          send(409, { message: 'Head branch was modified' });
          return;
        }
        if (state.checkMode !== 'passed') {
          send(405, { message: 'Pull request is not mergeable' });
          return;
        }
        state.merged = true;
        state.mergedSha = MERGED_SHA;
        state.mergedAt = new Date().toISOString();
        send(200, { merged: true, sha: MERGED_SHA, message: 'Pull request successfully merged' });
      });
      return;
    }
    send(404, { message: `unmocked ${request.method} ${url.pathname}` });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, state, calls, port: server.address().port });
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
    const publication = await db.query(
      `insert into organization_publications
         (organization_id, repository_id, issue_number, issue_id, issue_url, issue_title,
          source_owner_id, pr_number, pr_id, pr_url, pr_head_sha, pr_state, checks_state, bot_login, bot_id)
       values ($1, $2, 42, 7001, $3, '登录页在失败后丢失输入焦点',
               $4, 77, 8001, $5, $6, 'open', 'failed', 'moyu-publisher[bot]', 9001)
       returning id`,
      [
        organization.rows[0].id,
        repository.rows[0].id,
        issueUrl,
        source.rows[0].id,
        pullUrl,
        HEAD_A,
      ],
    );
    return {
      organizationId: organization.rows[0].id,
      publicationId: publication.rows[0].id,
      repositoryId: repository.rows[0].id,
      sourceOwnerId: source.rows[0].id,
    };
  } finally {
    await db.end();
  }
}

async function login(page, loginName = 'Rikkanary') {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  try {
    await page.locator('#login-name').waitFor({ timeout: 20_000 });
  } catch (error) {
    process.stderr.write(`LOGIN PAGE FAILED at ${page.url()}\n${await page.content()}\n`);
    throw error;
  }
  await page.locator('#login-name').fill(loginName);
  await page.getByRole('button', { name: '进入工作台' }).click();
  // The sidebar is a drawer on phones, so wait for the shared main region.
  await page.locator('#main-content').waitFor({ state: 'visible', timeout: 20_000 });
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
  await page.screenshot({
    path: path.join(evidenceDir, `${variant}-${name}.png`),
    fullPage: false,
  });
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
    const keyPath = path.join(tmpdir(), `moyu-stage4-${variant}-${process.pid}.pem`);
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
      const light = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: 'light',
        locale: 'zh-CN',
      });
      const page = await light.newPage();
      await login(page);
      await openTeam(page);
      assert(
        (await page.getByRole('button', { name: /查看改动/ }).count()) === 0,
        'baseline unexpectedly exposes the stage-4 expand action',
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
      await screenshot(mobilePage, 'mobile-light');
      await mobile.close();
      checks.beforeLacksExpand = true;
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
      await page.getByRole('region', { name: 'Issue #42 的改动' }).waitFor();
      const panel = page.getByRole('region', { name: 'Issue #42 的改动' });
      await panel.getByText('必需检查未通过').waitFor();
      assert(
        await panel.getByRole('button', { name: '合并不可用' }).isDisabled(),
        'failed checks did not disable the merge button',
      );
      checks.failedChecksDisableUi = true;
      await screenshot(page, 'desktop-light-failed');

      const directFailure = await page.evaluate(
        async ({ organizationId, publicationId, headSha }) => {
          const response = await fetch(
            `/api/v1/organizations/${organizationId}/activity/${publicationId}/merge`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ clientRequestId: crypto.randomUUID(), headSha }),
            },
          );
          return { status: response.status, body: await response.json() };
        },
        {
          organizationId: seedIds.organizationId,
          publicationId: seedIds.publicationId,
          headSha: HEAD_A,
        },
      );
      assert(directFailure.status === 409, 'direct merge API accepted an ineligible PR');
      checks.directApiRejectsFailedChecks = true;

      await fetchControl({
        checkMode: 'passed',
        headSha: HEAD_A,
        reviews: [
          {
            id: 1,
            user: { login: 'Rikkanary', id: 10 },
            state: 'APPROVED',
            submitted_at: '2026-12-05T10:10:00.000Z',
            commit_id: HEAD_A,
          },
        ],
      });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await openTeam(page);
      await page.getByRole('button', { name: 'Issue #42 查看改动' }).click();
      const readyPanel = page.getByRole('region', { name: 'Issue #42 的改动' });
      await readyPanel.getByRole('button', { name: '请求 Superagent 合并' }).waitFor();
      await readyPanel.locator('code', { hasText: 'aaaaaaa' }).first().waitFor();
      await readyPanel.getByText('apps/web/src/Login.tsx').waitFor();
      await readyPanel.getByText('check', { exact: true }).first().waitFor();
      checks.fullHeadAndDiffRendered = true;
      await screenshot(page, 'desktop-light');

      // Push B while A was approved: the old button and old request must fail.
      await fetchControl({ headSha: HEAD_B, checkMode: 'failed' });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await openTeam(page);
      await page.getByRole('button', { name: 'Issue #42 查看改动' }).click();
      const stalePanel = page.getByRole('region', { name: 'Issue #42 的改动' });
      await stalePanel.locator('code', { hasText: 'bbbbbbb' }).first().waitFor();
      const staleDirect = await page.evaluate(
        async ({ organizationId, publicationId, headSha }) => {
          const response = await fetch(
            `/api/v1/organizations/${organizationId}/activity/${publicationId}/merge`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ clientRequestId: crypto.randomUUID(), headSha }),
            },
          );
          return response.status;
        },
        {
          organizationId: seedIds.organizationId,
          publicationId: seedIds.publicationId,
          headSha: HEAD_A,
        },
      );
      assert(staleDirect === 409, 'old SHA merged after the PR had moved to B');
      checks.oldHeadRejected = true;

      await fetchControl({
        checkMode: 'passed',
        headSha: HEAD_B,
        reviews: [
          {
            id: 2,
            user: { login: 'Rikkanary', id: 10 },
            state: 'APPROVED',
            submitted_at: '2026-12-05T10:20:00.000Z',
            commit_id: HEAD_B,
          },
        ],
      });
      // Another ordinary member requests the merge of the updated version.
      const second = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: 'light',
        locale: 'zh-CN',
      });
      const secondPage = await second.newPage();
      await login(secondPage, 'IceLindesy666');
      await openTeam(secondPage);
      await secondPage.getByRole('button', { name: 'Issue #42 查看改动' }).click();
      const mergePanel = secondPage.getByRole('region', { name: 'Issue #42 的改动' });
      await mergePanel.getByRole('button', { name: '请求 Superagent 合并' }).click();
      await mergePanel.locator('[data-state="merged"]').waitFor({ timeout: 25_000 });
      checks.secondMemberMerged = true;
      const mockState = await fetchState();
      const lastCall = mockState.calls.at(-1);
      assert(lastCall?.sha === HEAD_B, 'the merge request did not use the confirmed B SHA');
      assert(lastCall?.mergeMethod === 'squash', 'the merge was not a squash merge');
      assert(
        lastCall?.authorization === 'Bearer installation-token',
        'the merge did not use the App installation identity',
      );
      checks.mergeIdentityAndSha = true;
      await screenshot(secondPage, 'desktop-light-merged');
      await second.close();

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
      const horizontalOverflow = await mobilePage.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert(horizontalOverflow <= 1, `mobile inline review overflows by ${horizontalOverflow}px`);
      await screenshot(mobilePage, 'mobile-light');
      checks.mobileInlineExpand = true;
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
      await darkPage.getByRole('region', { name: 'Issue #42 的改动' }).waitFor();
      await screenshot(darkPage, 'desktop-dark');
      await dark.close();
      await light.close();
    }

    const db = new Client({ connectionString: database.url });
    await db.connect();
    let publication;
    try {
      const columns =
        variant === 'after'
          ? 'pr_state, pr_head_sha, merged_sha, merged_at, requested_merge_by'
          : 'pr_state, pr_head_sha';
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
      note: 'GitHub is a local controllable API double; the App token path, API, worker and browser are real. Real GitHub App installation and merge identity remain to be verified on the owner test repository.',
    };
    await writeFile(
      path.join(evidenceDir, `${variant}-e2e-result.json`),
      JSON.stringify(result, null, 2),
    );
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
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
