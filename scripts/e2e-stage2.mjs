/**
 * Stage-2 browser acceptance and evidence run.
 *
 * This script is deliberately an acceptance harness, not a production path: it
 * creates an isolated PostgreSQL database, registers an administrator passkey
 * with Playwright's CDP virtual authenticator, starts the built API against a
 * controlled `gh` shim, and captures the desktop/mobile before/after evidence.
 *
 * Usage:
 *   TEST_DATABASE_ADMIN_URL=postgres://... E2E_EVIDENCE_DIR=docs/evidence/... \
 *     node scripts/e2e-stage2.mjs
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { chmodSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import pg from 'pg';
import { chromium } from 'playwright';

const { Client } = pg;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
const evidenceDir = process.env.E2E_EVIDENCE_DIR
  ? path.resolve(process.env.E2E_EVIDENCE_DIR)
  : path.join(repoRoot, `docs/evidence/org-collab/stage-2/run-${stamp}`);
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const afterPort = Number(process.env.E2E_API_PORT ?? 4412);
const beforePort = Number(process.env.E2E_BEFORE_PORT ?? 4414);
const afterBase = `http://localhost:${afterPort}`;
const beforeBase = `http://localhost:${beforePort}`;
const beforeRoot = process.env.E2E_BEFORE_ROOT ?? '/tmp/moyu-stage2-before';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function run(command, args, env) {
  return execFileSync(command, args, {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function createDatabase(prefix) {
  assert(adminUrl, 'TEST_DATABASE_ADMIN_URL is required for the stage-2 browser run.');
  const name = `${prefix}_${process.pid}_${randomBytes(5).toString('hex')}`;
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

async function waitForHealth(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/healthz`);
      const body = await response.json().catch(() => null);
      if (response.ok && body?.data?.service === 'moyu-api') return;
      lastError = new Error(
        response.ok ? 'healthz belongs to a different service' : `HTTP ${response.status}`,
      );
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`API did not become healthy at ${url}: ${lastError?.message ?? 'timeout'}`);
}

async function attachVirtualAuthenticator(context, page) {
  const client = await context.newCDPSession(page);
  await client.send('WebAuthn.enable');
  const { authenticatorId } = await client.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { client, authenticatorId };
}

async function login(page, baseUrl, loginName) {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('#login-name').fill(loginName);
  await page.getByRole('button', { name: '进入工作台' }).click();
  // The login form disappearing proves the authenticated shell rendered. The
  // sidebar itself is off-canvas on mobile, so it is not a valid login marker
  // for every viewport.
  await page.locator('#login-name').waitFor({ state: 'detached', timeout: 25_000 });
  await page.getByRole('main').first().waitFor({ state: 'visible', timeout: 25_000 });
}

async function submitLoginInPlace(page, loginName) {
  await page.locator('#login-name').fill(loginName);
  await page.getByRole('button', { name: '进入工作台' }).click();
  await page.locator('#login-name').waitFor({ state: 'detached', timeout: 25_000 });
  await page.getByRole('main').first().waitFor({ state: 'visible', timeout: 25_000 });
}

async function screenshot(page, name) {
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(evidenceDir, name), animations: 'disabled' });
}

async function json(page, url, options = {}) {
  return page.evaluate(
    async ({ url, options }) => {
      const response = await fetch(url, options);
      let body = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      return { status: response.status, body };
    },
    { url, options },
  );
}

async function startFakeChat(socketPath) {
  const avatar = 'a'.repeat(64);
  const sent = [];
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1n8AAAAASUVORK5CYII=',
    'base64',
  );
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://chat.test');
    if (url.pathname.includes('/images/') || url.pathname.includes('/media/')) {
      response.setHeader('content-type', 'image/png');
      response.end(png);
      return;
    }
    response.setHeader('content-type', 'application/json');
    if (url.pathname.endsWith('/profile')) {
      response.end(
        JSON.stringify({
          botName: 'MoYu 机器人',
          userAvatar: avatar,
          botAvatar: avatar,
        }),
      );
      return;
    }
    if (url.pathname.endsWith('/stickers')) {
      response.end(JSON.stringify({ stickers: [] }));
      return;
    }
    if (url.pathname.endsWith('/messages')) {
      if (request.method === 'POST') {
        const chunks = [];
        request.on('data', (chunk) => chunks.push(chunk));
        request.on('end', () => {
          let text = '阶段 2 管理员 Chat';
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (typeof parsed.text === 'string' && parsed.text) text = parsed.text;
          } catch {
            // Keep the default text for a malformed body.
          }
          const message = { id: sent.length + 2, self: true, text, image: null, at: Date.now() };
          sent.push(message);
          response.end(JSON.stringify(message));
        });
        return;
      }
      response.end(
        JSON.stringify({
          messages: [
            { id: 1, self: false, text: '管理员 Chat 已就绪', image: null, at: Date.now() - 1000 },
            ...sent,
          ],
          hasOlder: false,
          busy: false,
          error: null,
          profile: { botName: 'MoYu 机器人', userAvatar: avatar, botAvatar: avatar },
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  return server;
}

function writeFakeGh(directory) {
  const file = path.join(directory, 'gh');
  return writeFile(
    file,
    `#!/bin/sh
case "$*" in
  *repos/acme/widgets*) echo '{"id":900,"full_name":"acme/widgets","default_branch":"main","private":true,"owner":{"id":501,"login":"acme","type":"Organization"},"permissions":{"admin":true,"push":true}}' ;;
  *repos/acme/personal*) echo '{"id":901,"full_name":"acme/personal","default_branch":"main","private":true,"owner":{"id":777,"login":"acme","type":"User"},"permissions":{"admin":true,"push":true}}' ;;
  *) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
esac
`,
  ).then(() => chmodSync(file, 0o755));
}

async function seedRepository(databaseUrl, ownerLogin) {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const owner = await client.query('select id from owners where login_name_normalized = $1', [
      ownerLogin,
    ]);
    assert(owner.rows[0], `owner ${ownerLogin} not found for repository seed`);
    await client.query(
      `insert into repositories (owner_id, full_name, default_branch, status, bridge_url, bridge_credential_ref)
       values ($1, 'acme/widgets', 'main', 'active', null, null)
       on conflict (full_name) do nothing`,
      [owner.rows[0].id],
    );
  } finally {
    await client.end();
  }
}

async function seedPublication(databaseUrl) {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const organization = await client.query('select id from organizations limit 1');
    const repository = await client.query(
      "select id from repositories where full_name = 'acme/widgets'",
    );
    const source = await client.query(
      "select id, login_name from owners where login_name_normalized = 'xero-blip'",
    );
    const reviewer = await client.query(
      "select id, login_name from owners where login_name_normalized = 'rikkanary'",
    );
    assert(organization.rows[0], 'organization missing');
    assert(repository.rows[0], 'shared repository missing');
    assert(source.rows[0], 'source account missing');
    await client.query(
      `insert into organization_publications
         (organization_id, repository_id, issue_number, issue_url, issue_title, source_owner_id,
          pr_number, pr_url, pr_head_sha, pr_state, checks_state, requested_merge_by)
       values ($1, $2, 7, 'https://github.com/acme/widgets/issues/7',
               '登录页在手机上的间距', $3, 11, 'https://github.com/acme/widgets/pull/11',
               repeat('a', 40), 'open', 'passed', $4)`,
      [organization.rows[0].id, repository.rows[0].id, source.rows[0].id, reviewer.rows[0].id],
    );
  } finally {
    await client.end();
  }
}

/**
 * A minimal machine runtime for the binding path: the supervisor wakes the
 * pending repository row and the Bridge confirms shared mode. It deliberately
 * does not execute tasks; the stage-2 checks stop at the shared repository.
 */
async function startFakeRuntime(databaseUrl) {
  const bridgeToken = 'stage2-repository-bridge-token-0123456789';
  const supervisorToken = 'stage2-supervisor-token-0123456789';
  const db = new Client({ connectionString: databaseUrl });
  await db.connect();
  const bridge = createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${bridgeToken}`) {
      response.writeHead(401).end();
      return;
    }
    if (request.method === 'POST' && request.url === '/bridge/v1/mode') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ sharedRepository: true }));
      return;
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ ok: true, configured: true }));
  });
  bridge.listen(0, '127.0.0.1');
  await once(bridge, 'listening');
  const bridgePort = bridge.address().port;

  const supervisor = createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${supervisorToken}`) {
      response.writeHead(401).end();
      return;
    }
    const match = request.url?.match(/^\/control\/v1\/instances\/([^/]+)\/wake$/);
    if (request.method === 'POST' && match) {
      const repositoryId = decodeURIComponent(match[1]);
      void (async () => {
        await db.query(
          `update repositories set bridge_url = $2, bridge_credential_ref = $3, status = 'active', updated_at = now()
             where id = $1`,
          [repositoryId, `http://127.0.0.1:${bridgePort}`, 'STAGE2_REPO_BRIDGE_TOKEN'],
        );
        await db.query(
          `insert into repository_instances (repository_id, state, desired_state, reason_code, last_health_at, last_started_at)
           values ($1, 'online', 'online', 'listening', now(), now())
           on conflict (repository_id) do update set state = 'online', desired_state = 'online',
             reason_code = 'listening', last_health_at = now(), last_started_at = now(), updated_at = now()`,
          [repositoryId],
        );
      })()
        .catch(() => {})
        .finally(() => {
          response.setHeader('content-type', 'application/json');
          response.end(
            JSON.stringify({
              data: { accepted: true, duplicate: false, instance: { state: 'online' } },
            }),
          );
        });
      return;
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: { accepted: true, duplicate: false } }));
  });
  supervisor.listen(0, '127.0.0.1');
  await once(supervisor, 'listening');
  return {
    bridgeUrl: `http://127.0.0.1:${bridgePort}`,
    supervisorUrl: `http://127.0.0.1:${supervisor.address().port}`,
    bridgeToken,
    supervisorToken,
    close: async () => {
      await db.end();
      await new Promise((resolve) => bridge.close(resolve));
      await new Promise((resolve) => supervisor.close(resolve));
    },
  };
}

async function startApi({ port, databaseUrl, webDist, cwd = repoRoot, extraEnv = {} }) {
  const log = [];
  const api = spawn(process.execPath, ['apps/api/dist/server.js'], {
    cwd,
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
      WEB_DIST_DIR: webDist,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  api.stdout.on('data', (chunk) => log.push(chunk.toString()));
  api.stderr.on('data', (chunk) => log.push(chunk.toString()));
  await waitForHealth(`http://127.0.0.1:${port}`);
  if (api.exitCode !== null) {
    throw new Error(`API on port ${port} exited before serving: ${log.join('').slice(-2000)}`);
  }
  return { api, log };
}

async function stopApi(api) {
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

async function main() {
  await mkdir(evidenceDir, { recursive: true });
  const afterDatabase = await createDatabase('moyu_stage2_after');
  const beforeDatabase = await createDatabase('moyu_stage2_before');
  const workDir = await mkdtemp(path.join(tmpdir(), 'moyu-stage2-'));
  const chatSocket = path.join(workDir, 'chat.sock');
  const artifactDir = path.join(workDir, 'attachments');
  await mkdir(artifactDir, { recursive: true });
  await writeFakeGh(workDir);

  let after;
  let before;
  let chat;
  let fakeRuntime;
  let browser;
  const checks = {};
  try {
    // ---- after: current branch -------------------------------------------------
    run('pnpm', ['--filter', '@moyu/db', 'db:migrate'], { DATABASE_URL: afterDatabase.url });
    run('pnpm', ['--filter', '@moyu/api', 'auth:migrate'], { DATABASE_URL: afterDatabase.url });
    const bootstrap = run('pnpm', ['--filter', '@moyu/api', 'auth:bootstrap'], {
      DATABASE_URL: afterDatabase.url,
    });
    const code = bootstrap.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}\b/)?.[0];
    assert(code, 'bootstrap did not print a binding code');

    process.stdout.write('step: fake chat ready\n');
    chat = await startFakeChat(chatSocket);
    fakeRuntime = await startFakeRuntime(afterDatabase.url);
    after = await startApi({
      port: afterPort,
      databaseUrl: afterDatabase.url,
      webDist: path.join(repoRoot, 'apps/web/dist'),
      extraEnv: {
        MOYU_CHAT_SOCKET: chatSocket,
        GITHUB_CLI: path.join(workDir, 'gh'),
        ARTIFACT_STORAGE_DIR: artifactDir,
        SUPERVISOR_URL: fakeRuntime.supervisorUrl,
        SUPERVISOR_TOKEN: fakeRuntime.supervisorToken,
        STAGE2_REPO_BRIDGE_TOKEN: fakeRuntime.bridgeToken,
      },
    });
    browser = await chromium.launch({ headless: true });
    process.stdout.write('step: browser ready\n');

    // Administrator registers a virtual passkey and sees the locked entries.
    const adminLight = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'light',
      locale: 'zh-CN',
    });
    const adminPage = await adminLight.newPage();
    await attachVirtualAuthenticator(adminLight, adminPage);
    await adminPage.goto(`${afterBase}/setup`, { waitUntil: 'domcontentloaded' });
    await adminPage.locator('#bootstrap-code').fill(code);
    await adminPage.getByRole('button', { name: '验证绑定码' }).click();
    await adminPage.getByRole('button', { name: '创建 Passkey' }).waitFor({ timeout: 20_000 });
    await adminPage.locator('#passkey-label').fill('Stage 2 virtual authenticator');
    await adminPage.getByRole('button', { name: '创建 Passkey' }).click();
    await adminPage.getByLabel('工作台导航').waitFor({ state: 'visible', timeout: 25_000 });
    checks.adminRegistered = true;
    process.stdout.write('step: admin registered\n');
    checks.adminLockedChatEntry = await adminPage
      .getByRole('tab', { name: /Chat/ })
      .getAttribute('aria-label')
      .then((label) => label?.includes('解锁') ?? false);
    await screenshot(adminPage, 'after-admin-locked-desktop-light.png');

    // Same administrator account on the phone, so the mobile Before/After pair
    // compares the same role and viewport rather than switching accounts.
    const adminMobile = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: 'light',
      locale: 'zh-CN',
      isMobile: true,
    });
    const adminMobilePage = await adminMobile.newPage();
    await login(adminMobilePage, afterBase, 'sutrasky');
    await adminMobilePage.getByRole('heading', { name: '我的任务' }).waitFor();
    await adminMobilePage.getByRole('button', { name: '打开导航' }).click();
    await adminMobilePage.getByLabel('当前账号').waitFor();
    await screenshot(adminMobilePage, 'after-admin-drawer-mobile-light.png');

    // Unbound organisation state, then Passkey unlock and bind the shared repo.
    await adminPage.getByRole('button', { name: '团队动态' }).click();
    await adminPage.getByRole('heading', { name: '团队动态' }).waitFor();
    await adminPage.getByText('等待管理员绑定仓库').waitFor();
    await screenshot(adminPage, 'after-team-unbound-desktop-light.png');
    await adminPage.getByRole('button', { name: '需要管理员 Passkey 解锁' }).click();
    await adminPage.locator('#team-repository-fullname').waitFor({ timeout: 25_000 });
    checks.adminUnlock = true;
    await adminPage.locator('#team-repository-fullname').fill('acme/widgets');
    await adminPage.getByRole('button', { name: '绑定仓库' }).click();
    // First binding only registers a provisioning target; members must not see
    // it until the instance starts and the administrator confirms again.
    await adminPage.getByText('待启动共享仓库').waitFor({ timeout: 15_000 });
    checks.repositoryBindingPending = true;
    assert(
      (await adminPage.locator('#team-repository-fullname').inputValue()) === 'acme/widgets',
      'pending binding cleared the target repository name',
    );
    await screenshot(adminPage, 'after-team-binding-pending-desktop-light.png');

    const pendingMemberContext = await browser.newContext({
      viewport: { width: 1200, height: 820 },
      locale: 'zh-CN',
    });
    const pendingMemberPage = await pendingMemberContext.newPage();
    await login(pendingMemberPage, afterBase, 'Xero-Blip');
    const pendingMemberRepos = await json(pendingMemberPage, '/api/v1/repositories');
    assert(
      !pendingMemberRepos.body.data.repositories.some(
        (repository) => repository.fullName === 'acme/widgets',
      ),
      'member saw the shared repository before Runtime confirmation',
    );
    checks.pendingMemberInvisible = true;
    await pendingMemberContext.close();

    // Start the pending runtime through the normal repository management entry.
    await adminPage.getByRole('button', { name: '打开仓库管理' }).click();
    await adminPage.getByRole('heading', { name: '仓库', exact: true }).waitFor();
    const wakeResponse = adminPage.waitForResponse(
      (response) =>
        response.url().includes('/wake') && response.request().method() === 'POST' && response.ok(),
      { timeout: 15_000 },
    );
    await adminPage.getByRole('button', { name: '唤醒实例' }).first().click();
    await wakeResponse;
    checks.pendingRuntimeStarted = true;

    // Return to Team: the pending target is retained and the second bind now
    // confirms shared mode before members see the repository.
    await adminPage.getByRole('button', { name: '团队动态' }).click();
    await adminPage.getByRole('heading', { name: '团队动态' }).waitFor();
    await adminPage.locator('#team-repository-fullname').waitFor();
    assert(
      (await adminPage.locator('#team-repository-fullname').inputValue()) === 'acme/widgets',
      'pending target was not retained across repository management',
    );
    await adminPage.getByRole('button', { name: '绑定仓库' }).click();
    await adminPage.getByText('已绑定共享仓库 acme/widgets').waitFor({ timeout: 15_000 });
    checks.repositoryBinding = true;
    process.stdout.write('step: repository bound\n');
    await screenshot(adminPage, 'after-team-bound-desktop-light.png');

    // Reload once so the shell's repository list includes the newly bound row,
    // then enter Chat from Work, the normal sidebar path.
    process.stdout.write('step: reload admin\n');
    const afterRepositories = await json(adminPage, '/api/v1/repositories');
    const sharedRepository = afterRepositories.body.data.repositories.find(
      (repository) => repository.fullName === 'acme/widgets',
    );
    assert(sharedRepository, 'bound repository did not appear in the repository API');
    await adminPage.goto(`${afterBase}/?repo=${sharedRepository.id}`, {
      waitUntil: 'domcontentloaded',
    });
    await adminPage.getByLabel('工作台导航').waitFor({ state: 'visible', timeout: 20_000 });
    process.stdout.write('step: work clicked\n');
    await adminPage.getByRole('heading', { name: 'widgets' }).waitFor({ timeout: 20_000 });
    process.stdout.write('step: work visible\n');
    await adminPage.getByRole('tab', { name: /Chat/ }).click();
    await adminPage
      .getByRole('heading', { name: '我的任务' })
      .waitFor({ state: 'detached' })
      .catch(() => {});
    await adminPage.getByLabel('机器人聊天').waitFor({ timeout: 15_000 });
    await adminPage.getByText('管理员 Chat 已就绪').waitFor({ timeout: 15_000 });
    checks.adminChat = true;
    const chatText = '阶段 2 写入验收';
    const chatWrite = await json(adminPage, '/api/v1/chat/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: randomUUID(), text: chatText, image: null }),
    });
    assert(chatWrite.status === 200, `admin Chat write expected 200, got ${chatWrite.status}`);
    const chatRead = await json(adminPage, '/api/v1/chat/messages');
    assert(
      chatRead.body.data.messages.some((message) => message.text === chatText),
      'admin Chat write was not read back',
    );
    await screenshot(adminPage, 'after-admin-chat-desktop-light.png');

    // The non-empty avatar must render before the switch, so its later absence
    // proves the account change cleared it rather than the fixture being empty.
    await adminPage.getByRole('button', { name: '设置', exact: true }).click();
    await adminPage.getByRole('heading', { name: '设置', exact: true }).waitFor();
    await adminPage.getByRole('button', { name: '聊天头像', exact: true }).click();
    await adminPage.locator('img[alt="我的头像"]').first().waitFor({ state: 'attached' });
    await adminPage.waitForFunction(() => {
      const image = document.querySelector('img[alt="我的头像"]');
      return Boolean(image && image.complete && image.naturalWidth > 0);
    });
    assert(
      (await adminPage.locator('img[alt="我的头像"]').count()) > 0,
      'non-empty avatar did not render before the account switch',
    );
    await adminPage.getByRole('tab', { name: 'Work' }).click();
    await adminPage.getByRole('heading', { name: 'widgets' }).waitFor();

    // Cancelling the unlock closes the write surface again.
    const relock = await json(adminPage, '/api/v1/auth/admin/lock', { method: 'POST' });
    assert(relock.status === 200, `admin relock expected 200, got ${relock.status}`);
    const afterLockWrite = await json(adminPage, '/api/v1/chat/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: randomUUID(), text: 'should be refused', image: null }),
    });
    assert(afterLockWrite.status === 403, 'relocked admin Chat write was not refused');

    // Same browser, 换号 from a settings address: the administrator leaves, a
    // member signs in, and the old account's target query is cleared.
    await adminPage.getByRole('button', { name: '设置', exact: true }).click();
    await adminPage.getByRole('heading', { name: '设置', exact: true }).waitFor();
    assert(
      adminPage.url().includes('settings='),
      'settings entry did not put an addressable target in the URL',
    );
    await adminPage.getByRole('button', { name: '换号' }).click();
    await adminPage.locator('#login-name').waitFor({ state: 'visible', timeout: 20_000 });
    // Assert the post-logout address on the page the user is actually on; the
    // login helper would navigate to the base URL and hide a stale query.
    assert(
      new URL(adminPage.url()).search === '',
      `account switch kept the previous account's address: ${adminPage.url()}`,
    );
    await submitLoginInPlace(adminPage, 'Xero-Blip');
    await adminPage.getByRole('heading', { name: '我的任务' }).waitFor();
    assert(
      (await adminPage.getByRole('tab').count()) === 1,
      'Chat tab survived an account switch to a member',
    );
    const switchedBody = await adminPage.locator('body').innerText();
    assert(
      !switchedBody.includes('管理员 Chat 已就绪'),
      'previous administrator Chat content survived the account switch',
    );
    checks.sameBrowserAccountSwitch = true;
    const memberChatWrite = await json(adminPage, '/api/v1/chat/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: randomUUID(),
        text: 'member should be refused',
        image: null,
      }),
    });
    assert(memberChatWrite.status === 403, 'member Chat write was not refused');
    assert(
      (await adminPage.locator('img[alt="我的头像"]').count()) === 0,
      "the previous account's non-empty avatar survived the switch",
    );
    await screenshot(adminPage, 'after-switch-member-desktop-light.png');

    // A locked administrator session is still rejected before the agent.
    const adminLocked = await browser.newContext({ viewport: { width: 1200, height: 820 } });
    const adminLockedPage = await adminLocked.newPage();
    await login(adminLockedPage, afterBase, 'sutrasky');
    const lockedChat = await json(adminLockedPage, '/api/v1/chat/profile');
    assert(lockedChat.status === 403, `locked admin chat expected 403, got ${lockedChat.status}`);
    const lockedChatWrite = await json(adminLockedPage, '/api/v1/chat/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: randomUUID(),
        text: 'locked should be refused',
        image: null,
      }),
    });
    assert(lockedChatWrite.status === 403, 'locked admin Chat write was not refused');
    checks.lockedAdminChatRejected = true;
    // A locked Chat entry starts the WebAuthn ceremony. Headless Chromium has
    // no user-visible prompt to dismiss, so the browser's credential call
    // rejects with NotAllowedError (the same cancellation the app handles) once.
    await adminLockedPage.evaluate(() => {
      const credentials = globalThis.navigator.credentials;
      const original = credentials.get.bind(credentials);
      let cancelled = false;
      credentials.get = async (...args) => {
        if (!cancelled) {
          cancelled = true;
          throw new globalThis.DOMException(
            'The operation either timed out or was not allowed.',
            'NotAllowedError',
          );
        }
        return original(...args);
      };
    });
    await adminLockedPage.getByRole('tab', { name: /Chat（需要管理员 Passkey 解锁）/ }).click();
    await adminLockedPage.getByText(/本次未解锁，已取消/).waitFor({ timeout: 15_000 });
    await adminLockedPage.getByRole('heading', { name: '我的任务' }).waitFor();
    assert(
      (await adminLockedPage.getByRole('tab', { name: 'Chat', exact: true }).count()) === 0,
      'cancelled unlock still opened Chat',
    );

    // A normal member lands on My Tasks with no Chat or SuperAgent entry.
    const memberLight = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'light',
      locale: 'zh-CN',
    });
    const memberPage = await memberLight.newPage();
    await login(memberPage, afterBase, 'Xero-Blip');
    await memberPage.getByRole('heading', { name: '我的任务' }).waitFor({ timeout: 20_000 });
    checks.memberMyTasks = true;
    checks.memberChatTabAbsent = (await memberPage.getByRole('tab').count()) === 1;
    const memberChat = await json(memberPage, '/api/v1/chat/profile');
    assert(memberChat.status === 403, `member chat expected 403, got ${memberChat.status}`);
    const memberBind = await json(
      memberPage,
      `/api/v1/organizations/${await memberPage.evaluate(async () => {
        const response = await fetch('/api/v1/organizations');
        const body = await response.json();
        return body.data.organizations[0].id;
      })}/repository`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fullName: 'acme/widgets' }),
      },
    );
    assert(memberBind.status === 403, `member bind expected 403, got ${memberBind.status}`);
    checks.memberManagementRejected = true;
    await screenshot(memberPage, 'after-my-tasks-member-desktop-light.png');

    // Shared repository id is the same for the five accounts. The administrator
    // listing was captured before the same-browser switch, so it is still the
    // administrator's own session evidence.
    const adminShared = afterRepositories.body.data.repositories.find(
      (repository) => repository.fullName === 'acme/widgets',
    );
    const memberRepositories = await json(memberPage, '/api/v1/repositories');
    const memberShared = memberRepositories.body.data.repositories.find(
      (repository) => repository.fullName === 'acme/widgets',
    );
    assert(adminShared && memberShared, 'shared repository missing from a listing');
    assert(adminShared.id === memberShared.id, 'members see different shared repository ids');
    assert(adminShared.organizationId, 'shared repository is not marked as organisation owned');
    checks.sharedRepositoryId = true;

    const fiveAccountChecks = {};
    for (const loginName of ['Xero-Blip', 'IceLindesy666', 'Rikkanary', 'okarinQAQ', 'sutrasky']) {
      const accountContext = await browser.newContext({
        viewport: { width: 1200, height: 820 },
        locale: 'zh-CN',
      });
      const accountPage = await accountContext.newPage();
      await login(accountPage, afterBase, loginName);
      const listed = await json(accountPage, '/api/v1/repositories');
      const shared = listed.body.data.repositories.find(
        (repository) => repository.fullName === 'acme/widgets',
      );
      assert(
        listed.status === 200 && shared?.id === adminShared.id,
        `${loginName} does not see the same shared repository id`,
      );
      const tabCount = await accountPage.getByRole('tab').count();
      if (loginName !== 'sutrasky') {
        assert(tabCount === 1, `${loginName} unexpectedly has a Chat tab`);
      }
      fiveAccountChecks[loginName] = {
        sharedRepositoryId: shared.id,
        chatVisible: tabCount > 1,
      };
      await accountContext.close();
    }
    checks.fiveAccounts = fiveAccountChecks;

    // A member can start a private discussion on the shared repository; another
    // member cannot read its detail or find it in search.
    const discussion = await json(memberPage, '/api/v1/conversations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repositoryId: memberShared.id,
        mode: 'work',
        executionMode: 'discuss',
        baseBranch: 'main',
        model: null,
        clientRequestId: `stage2-${randomUUID()}`,
      }),
    });
    assert(discussion.status === 201, `member discussion expected 201, got ${discussion.status}`);
    checks.memberPrivateDiscussion = true;
    const privateConversationId = discussion.body.data.conversation.id;

    const otherMember = await browser.newContext({ viewport: { width: 1200, height: 820 } });
    const otherPage = await otherMember.newPage();
    await login(otherPage, afterBase, 'Rikkanary');
    const foreignDetail = await json(otherPage, `/api/v1/conversations/${privateConversationId}`);
    assert(
      foreignDetail.status === 404,
      `foreign conversation expected 404, got ${foreignDetail.status}`,
    );
    const foreignSearch = await json(otherPage, '/api/v1/history/search?q=stage2');
    assert(
      Array.isArray(foreignSearch.body.data.items) && foreignSearch.body.data.items.length === 0,
      'foreign account found a private conversation through search',
    );
    checks.crossAccountIsolation = true;

    // Published team activity is readable by every member and does not contain
    // the private discussion's content.
    await seedPublication(afterDatabase.url);
    await memberPage.getByRole('button', { name: '团队动态' }).click();
    await memberPage.getByRole('heading', { name: '团队动态' }).waitFor();
    await memberPage.getByText('登录页在手机上的间距').waitFor({ timeout: 15_000 });
    const memberTeamText = await memberPage.getByRole('main').innerText();
    assert(!memberTeamText.includes('stage2'), 'team activity leaked private discussion text');
    checks.teamActivityVisible = true;
    await screenshot(memberPage, 'after-team-published-member-desktop-light.png');

    // The published row has an in-app location: opening the address while
    // signed out restores it after login and a refresh keeps the highlight.
    const activityApi = await json(
      memberPage,
      `/api/v1/organizations/${await memberPage.evaluate(async () => {
        const response = await fetch('/api/v1/organizations');
        const body = await response.json();
        return body.data.organizations[0].id;
      })}/activity`,
    );
    const activityRowId = activityApi.body.data.items[0].id;
    const deepLinkContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'light',
      locale: 'zh-CN',
    });
    const deepLinkPage = await deepLinkContext.newPage();
    const deepLink = `${afterBase}/?view=organization&activity=${activityRowId}`;
    await deepLinkPage.goto(deepLink, { waitUntil: 'domcontentloaded' });
    await login(deepLinkPage, deepLink, 'Xero-Blip');
    await deepLinkPage.getByRole('heading', { name: '团队动态' }).waitFor();
    await deepLinkPage
      .locator(`#team-activity-${activityRowId}[data-highlighted='true']`)
      .waitFor({ timeout: 15_000 });
    assert(
      deepLinkPage.url().includes(`activity=${activityRowId}`),
      'team-activity deep link was not preserved',
    );
    await deepLinkPage.reload({ waitUntil: 'domcontentloaded' });
    await deepLinkPage
      .locator(`#team-activity-${activityRowId}[data-highlighted='true']`)
      .waitFor({ timeout: 15_000 });
    checks.teamActivityDeepLink = true;
    await deepLinkContext.close();

    // Mobile entry and the account/switch drawer.
    const memberMobile = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: 'light',
      locale: 'zh-CN',
      isMobile: true,
    });
    const mobilePage = await memberMobile.newPage();
    await login(mobilePage, afterBase, 'Xero-Blip');
    await mobilePage.getByRole('heading', { name: '我的任务' }).waitFor();
    await screenshot(mobilePage, 'after-my-tasks-member-mobile-light.png');
    await mobilePage.getByRole('button', { name: '打开导航' }).click();
    await mobilePage.getByLabel('当前账号').waitFor();
    await screenshot(mobilePage, 'after-account-drawer-mobile-light.png');

    // Dark theme, desktop: the same published row and the sidebar account.
    const memberDark = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'dark',
      locale: 'zh-CN',
    });
    const adminDark = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'dark',
      locale: 'zh-CN',
    });
    const adminDarkPage = await adminDark.newPage();
    await login(adminDarkPage, afterBase, 'sutrasky');
    await adminDarkPage.getByRole('heading', { name: '我的任务' }).waitFor();
    await screenshot(adminDarkPage, 'after-admin-my-tasks-desktop-dark.png');
    const adminDarkMobile = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: 'dark',
      locale: 'zh-CN',
      isMobile: true,
    });
    const adminDarkMobilePage = await adminDarkMobile.newPage();
    await login(adminDarkMobilePage, afterBase, 'sutrasky');
    await adminDarkMobilePage.getByRole('heading', { name: '我的任务' }).waitFor();
    await adminDarkMobilePage.getByRole('button', { name: '打开导航' }).click();
    await screenshot(adminDarkMobilePage, 'after-admin-drawer-mobile-dark.png');

    const darkPage = await memberDark.newPage();
    await login(darkPage, afterBase, 'Xero-Blip');
    await darkPage.getByRole('heading', { name: '我的任务' }).waitFor();
    await screenshot(darkPage, 'after-my-tasks-member-desktop-dark.png');
    await darkPage.getByRole('button', { name: '团队动态' }).click();
    await darkPage.getByText('登录页在手机上的间距').waitFor();
    await screenshot(darkPage, 'after-team-published-desktop-dark.png');

    // ---- before: stage-1 build -------------------------------------------------
    run('pnpm', ['--filter', '@moyu/db', 'db:migrate'], { DATABASE_URL: beforeDatabase.url });
    run('pnpm', ['--filter', '@moyu/api', 'auth:migrate'], { DATABASE_URL: beforeDatabase.url });
    await seedRepository(beforeDatabase.url, 'sutrasky');
    before = await startApi({
      port: beforePort,
      databaseUrl: beforeDatabase.url,
      webDist: path.join(beforeRoot, 'apps/web/dist'),
      cwd: beforeRoot,
    });
    const beforeAdmin = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'light',
      locale: 'zh-CN',
    });
    const beforePage = await beforeAdmin.newPage();
    await login(beforePage, beforeBase, 'sutrasky');
    await beforePage.getByRole('heading', { name: 'widgets' }).waitFor({ timeout: 20_000 });
    checks.beforeWorkbench = true;
    await screenshot(beforePage, 'before-work-admin-desktop-light.png');

    const beforeMember = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'light',
      locale: 'zh-CN',
    });
    const beforeMemberPage = await beforeMember.newPage();
    await login(beforeMemberPage, beforeBase, 'Xero-Blip');
    await beforeMemberPage.getByRole('tab', { name: 'Chat' }).waitFor({ timeout: 20_000 });
    await screenshot(beforeMemberPage, 'before-member-sidebar-desktop-light.png');

    const beforeDark = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'dark',
      locale: 'zh-CN',
    });
    const beforeDarkPage = await beforeDark.newPage();
    await login(beforeDarkPage, beforeBase, 'sutrasky');
    await beforeDarkPage.getByRole('heading', { name: 'widgets' }).waitFor({ timeout: 20_000 });
    await screenshot(beforeDarkPage, 'before-work-admin-desktop-dark.png');

    const beforeDarkMobile = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: 'dark',
      locale: 'zh-CN',
      isMobile: true,
    });
    const beforeDarkMobilePage = await beforeDarkMobile.newPage();
    await login(beforeDarkMobilePage, beforeBase, 'sutrasky');
    await beforeDarkMobilePage.getByRole('heading', { name: 'widgets' }).waitFor({
      timeout: 20_000,
    });
    await beforeDarkMobilePage.getByRole('button', { name: '打开导航' }).click();
    await screenshot(beforeDarkMobilePage, 'before-work-drawer-mobile-dark.png');

    const beforeMobile = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: 'light',
      locale: 'zh-CN',
      isMobile: true,
    });
    const beforeMobilePage = await beforeMobile.newPage();
    await login(beforeMobilePage, beforeBase, 'sutrasky');
    await beforeMobilePage.getByRole('heading', { name: 'widgets' }).waitFor({ timeout: 20_000 });
    await beforeMobilePage.getByRole('button', { name: '打开导航' }).click();
    await beforeMobilePage.getByRole('navigation', { name: '设置入口' }).waitFor();
    await screenshot(beforeMobilePage, 'before-work-drawer-mobile-light.png');

    const records = {
      runAt: new Date().toISOString(),
      afterPort,
      beforePort,
      checks,
      screenshots: [
        'after-admin-locked-desktop-light.png',
        'after-admin-drawer-mobile-light.png',
        'after-team-unbound-desktop-light.png',
        'after-team-binding-pending-desktop-light.png',
        'after-team-bound-desktop-light.png',
        'after-admin-chat-desktop-light.png',
        'after-switch-member-desktop-light.png',
        'after-my-tasks-member-desktop-light.png',
        'after-team-published-member-desktop-light.png',
        'after-my-tasks-member-mobile-light.png',
        'after-account-drawer-mobile-light.png',
        'after-team-published-desktop-dark.png',
        'after-my-tasks-member-desktop-dark.png',
        'after-admin-my-tasks-desktop-dark.png',
        'after-admin-drawer-mobile-dark.png',
        'before-work-admin-desktop-light.png',
        'before-work-drawer-mobile-dark.png',
        'before-work-admin-desktop-dark.png',
        'before-member-sidebar-desktop-light.png',
        'before-work-drawer-mobile-light.png',
      ],
    };
    await writeFile(path.join(evidenceDir, 'e2e-result.json'), JSON.stringify(records, null, 2));
    process.stdout.write(`Stage-2 evidence written to ${evidenceDir}\n`);
  } finally {
    await browser?.close().catch(() => {});
    await stopApi(after?.api);
    await stopApi(before?.api);
    await fakeRuntime?.close().catch(() => {});
    chat?.closeAllConnections?.();
    await new Promise((resolve) => {
      if (!chat) return resolve();
      const timer = setTimeout(resolve, 2000);
      chat.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    await dropDatabase(afterDatabase.name).catch(() => {});
    await dropDatabase(beforeDatabase.name).catch(() => {});
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((error) => {
  process.stderr.write(`Stage-2 e2e failed: ${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
