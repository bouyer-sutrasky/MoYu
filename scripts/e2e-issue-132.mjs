#!/usr/bin/env node
/* global setTimeout, document, window */
/**
 * Issue #132 browser evidence: Work repository memory, administrator-entry
 * permission prompt, Work home switching/layout, repository strip scrolling,
 * Team activity refresh and the explicit shared-repository binding state.
 *
 * This is an acceptance harness, not a production path. It runs the unchanged
 * main release and this branch side by side against two isolated databases,
 * seeds the same repository/organisation/publication fixture into both, and
 * captures the same scenario in each so the Before/After pair is meaningful.
 *
 * Required environment:
 *   E2E_BEFORE_DATABASE_URL  empty database owned by the test role
 *   E2E_AFTER_DATABASE_URL   empty database owned by the test role
 * Optional:
 *   E2E_BEFORE_ROOT          prebuilt main checkout (defaults to the deployed
 *                            db558b72cc81 release, which is commit db558b7)
 *   E2E_EVIDENCE_DIR         output directory
 *   E2E_BEFORE_PORT / E2E_AFTER_PORT
 */
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import pg from 'pg';
import { chromium } from 'playwright';

import { startApi, stopApi } from './e2e-issue-132-lib.mjs';

const { Client } = pg;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
const evidenceDir = process.env.E2E_EVIDENCE_DIR
  ? path.resolve(process.env.E2E_EVIDENCE_DIR)
  : path.join(repoRoot, `docs/evidence/issue-132/run-${stamp}`);
const beforeRoot = process.env.E2E_BEFORE_ROOT ?? '/opt/moyu-m6c/releases/db558b72cc81';
const beforePort = Number(process.env.E2E_BEFORE_PORT ?? 4512);
const afterPort = Number(process.env.E2E_AFTER_PORT ?? 4514);
const beforeDatabaseUrl = process.env.E2E_BEFORE_DATABASE_URL;
const afterDatabaseUrl = process.env.E2E_AFTER_DATABASE_URL;

const REPOSITORY_NAMES = Array.from(
  { length: 6 },
  (_, index) => `sutrasky/moyu-ui-lab-${String(index + 1).padStart(2, '0')}-long-repository`,
);
const WORK_REPOSITORY = REPOSITORY_NAMES[0];
const SHARED_REPOSITORY = REPOSITORY_NAMES[1];
const SELECTED_REPOSITORY = REPOSITORY_NAMES[2];
const SWITCHED_REPOSITORY = REPOSITORY_NAMES[3];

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

async function login(page, baseUrl) {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('#login-name').fill('sutrasky');
  await page.getByRole('button', { name: '进入工作台' }).click();
  await page.locator('#login-name').waitFor({ state: 'detached', timeout: 25_000 });
  await page.getByRole('main').first().waitFor({ state: 'visible', timeout: 25_000 });
}

async function screenshot(page, name) {
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(evidenceDir, name), animations: 'disabled' });
}

async function prepareDatabase(databaseUrl, label) {
  assert(databaseUrl, `${label} database URL is required`);
  run('pnpm', ['--filter', '@moyu/db', 'db:migrate'], { DATABASE_URL: databaseUrl });
  run('pnpm', ['--filter', '@moyu/api', 'auth:migrate'], { DATABASE_URL: databaseUrl });
  const bootstrap = run('pnpm', ['--filter', '@moyu/api', 'auth:bootstrap'], {
    DATABASE_URL: databaseUrl,
  });
  const code = bootstrap.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}\b/)?.[0];
  assert(code, `${label} bootstrap did not print a binding code`);

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const owner = await client.query(
      "select id from owners where login_name_normalized = 'sutrasky'",
    );
    const organization = await client.query('select id from organizations limit 1');
    const member = await client.query(
      "select id from owners where login_name_normalized = 'xero-blip'",
    );
    assert(owner.rows[0], `${label} administrator is missing`);
    assert(organization.rows[0], `${label} organisation is missing`);
    const repositoryIds = [];
    for (const fullName of REPOSITORY_NAMES) {
      const inserted = await client.query(
        `insert into repositories (owner_id, full_name, default_branch, status)
         values ($1, $2, 'main', 'active')
         on conflict (full_name) do update set owner_id = excluded.owner_id
         returning id`,
        [owner.rows[0].id, fullName],
      );
      repositoryIds.push(inserted.rows[0].id);
    }
    // One shared target for the Team page; the remaining rows stay personal so
    // the Work home can switch between them.
    await client.query('update repositories set organization_id = $1 where id = $2', [
      organization.rows[0].id,
      repositoryIds[1],
    ]);
    await client.query(
      `insert into organization_publications
         (organization_id, repository_id, issue_number, issue_url, issue_title,
          source_owner_id, pr_number, pr_url, pr_head_sha, pr_state, checks_state)
       values ($1, $2, 901, 'https://github.com/sutrasky/moyu-ui-lab-02-long-repository/issues/901',
               '仓库记忆与 Work 交互验收', $3, 902,
               'https://github.com/sutrasky/moyu-ui-lab-02-long-repository/pull/902',
               repeat('a', 40), 'open', 'passed')`,
      [organization.rows[0].id, repositoryIds[1], member.rows[0]?.id ?? owner.rows[0].id],
    );

    // A second organisation makes the Team page render its organisation
    // switcher, which the refresh-race regression needs.
    const second = await client.query(
      `insert into organizations (display_name)
       values ('Second Lab')
       on conflict (display_name) do update set updated_at = now()
       returning id`,
    );
    const secondOrganizationId = second.rows[0].id;
    await client.query(
      `insert into organization_members (organization_id, owner_id, role)
       values ($1, $2, 'admin')
       on conflict (organization_id, owner_id) do nothing`,
      [secondOrganizationId, owner.rows[0].id],
    );
    await client.query('update repositories set organization_id = $1 where id = $2', [
      secondOrganizationId,
      repositoryIds[4],
    ]);
    await client.query(
      `insert into organization_publications
         (organization_id, repository_id, issue_number, issue_url, issue_title,
          source_owner_id, pr_number, pr_url, pr_head_sha, pr_state, checks_state)
       values ($1, $2, 905, 'https://github.com/sutrasky/moyu-ui-lab-05-long-repository/issues/905',
               '第二组织动态', $3, 906,
               'https://github.com/sutrasky/moyu-ui-lab-05-long-repository/pull/906',
               repeat('c', 40), 'open', 'passed')`,
      [secondOrganizationId, repositoryIds[4], member.rows[0]?.id ?? owner.rows[0].id],
    );

    return {
      code,
      ownerId: owner.rows[0].id,
      organizationId: organization.rows[0].id,
      secondOrganizationId,
      repositoryIds,
    };
  } finally {
    await client.end();
  }
}

/** Drives the shell's real runtime poll: a preparing Git copy updates repositories every 2s. */
async function setGitPreparation(state, repositoryId, gitState) {
  const client = new Client({ connectionString: state.databaseUrl });
  await client.connect();
  try {
    const updated = await client.query(
      `update repository_instances
          set git_state = $2,
              git_phase = $3,
              git_progress = $4,
              git_started_at = case when $2 = 'preparing' then now() else git_started_at end,
              updated_at = now()
        where repository_id = $1`,
      [
        repositoryId,
        gitState,
        gitState === 'preparing' ? 'receiving' : null,
        gitState === 'preparing' ? 42 : null,
      ],
    );
    if (updated.rowCount === 0) {
      await client.query(
        `insert into repository_instances (repository_id, git_state, git_phase, git_progress, git_started_at)
         values ($1, $2, $3, $4, case when $2 = 'preparing' then now() else null end)`,
        [
          repositoryId,
          gitState,
          gitState === 'preparing' ? 'receiving' : null,
          gitState === 'preparing' ? 42 : null,
        ],
      );
    }
  } finally {
    await client.end();
  }
}

async function insertRefreshPublication(state) {
  const client = new Client({ connectionString: state.databaseUrl });
  await client.connect();
  try {
    await client.query(
      `insert into organization_publications
         (organization_id, repository_id, issue_number, issue_url, issue_title,
          source_owner_id, pr_number, pr_url, pr_head_sha, pr_state, checks_state)
       values ($1, $2, 903, 'https://github.com/sutrasky/moyu-ui-lab-02-long-repository/issues/903',
               '刷新后出现的团队动态', $3, 904,
               'https://github.com/sutrasky/moyu-ui-lab-02-long-repository/pull/904',
               repeat('b', 40), 'open', 'passed')`,
      [state.organizationId, state.repositoryIds[1], state.ownerId],
    );
  } finally {
    await client.end();
  }
}

function repositoryByName(state, fullName) {
  const index = REPOSITORY_NAMES.indexOf(fullName);
  return state.repositoryIds[index];
}

async function waitForTeamFacts(page) {
  await page.locator('#main-content dl').first().waitFor({ timeout: 15_000 });
  await page.waitForFunction(
    () => {
      const section = document.querySelector('section[aria-labelledby="team-activity-heading"]');
      if (!section) return false;
      const text = section.textContent ?? '';
      return (
        !text.includes('正在读取团队动态') &&
        (section.querySelector('ul li') !== null || text.includes('还没有已发布的团队动态'))
      );
    },
    null,
    { timeout: 15_000 },
  );
}

async function banner(page, label) {
  const nav = page.getByLabel('已接入仓库');
  const box = await nav.boundingBox();
  assert(box, `${label}: repository strip is not visible`);
  return { nav, box };
}

async function exercise(state, version, browser, checks) {
  const base = `http://localhost:${state.port}`;
  const prefix = version === 'before' ? 'before' : 'after';
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    locale: 'zh-CN',
  });
  const page = await context.newPage();
  await attachVirtualAuthenticator(context, page);

  await page.goto(`${base}/setup`, { waitUntil: 'domcontentloaded' });
  await page.locator('#bootstrap-code').fill(state.code);
  await page.getByRole('button', { name: '验证绑定码' }).click();
  await page.getByRole('button', { name: '创建 Passkey' }).waitFor({ timeout: 20_000 });
  await page.locator('#passkey-label').fill(`Issue 132 ${prefix} virtual authenticator`);
  await page.getByRole('button', { name: '创建 Passkey' }).click();
  await page.getByLabel('工作台导航').waitFor({ state: 'visible', timeout: 25_000 });

  const workRepositoryId = repositoryByName(state, WORK_REPOSITORY);
  const selectedRepositoryId = repositoryByName(state, SELECTED_REPOSITORY);

  await page.goto(`${base}/?repo=${workRepositoryId}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'moyu-ui-lab-01-long-repository' }).waitFor({
    timeout: 20_000,
  });

  // 1 + 5: administrator entry has no decorative key icon; the three Work
  // buttons are separate, aligned hit areas.
  const chatTab = page.getByRole('tab', { name: /Chat/ });
  checks[`${prefix}.chatEntrySvgCount`] = await chatTab.locator('svg').count();
  const newTaskButton = page.getByRole('button', { name: /^(新建任务|提 Issue 并开始)$/ });
  const discussButton = page.getByRole('button', { name: '先讨论', exact: true });
  const switchButton = page.getByTestId('change-repository');
  checks[`${prefix}.workHomeButtons`] = {
    newTask: await newTaskButton.count(),
    discuss: await discussButton.count(),
    changeRepository: await switchButton.count(),
  };
  const boxes = await Promise.all(
    [newTaskButton, discussButton, switchButton].map(async (locator) =>
      (await locator.count()) > 0 ? locator.boundingBox() : null,
    ),
  );
  const [newTaskBox, discussBox, switchBox] = boxes;
  const newTaskDiscussGap =
    newTaskBox && discussBox ? discussBox.x - (newTaskBox.x + newTaskBox.width) : null;
  const discussSwitchGap =
    discussBox && switchBox ? switchBox.x - (discussBox.x + discussBox.width) : null;
  checks[`${prefix}.workHomeNewTaskDiscussGap`] = newTaskDiscussGap;
  checks[`${prefix}.workHomeDiscussSwitchGap`] = discussSwitchGap;
  checks[`${prefix}.workHomeButtonsSeparated`] =
    newTaskDiscussGap !== null &&
    newTaskDiscussGap > 0 &&
    discussSwitchGap !== null &&
    discussSwitchGap > 0;
  checks[`${prefix}.discussSwitchSeparated`] = discussSwitchGap !== null && discussSwitchGap > 0;
  await screenshot(page, `${prefix}-home-buttons-desktop-light.png`);

  if (version === 'after') {
    await switchButton.click();
    await page.getByRole('dialog', { name: '更换仓库' }).waitFor();
    await screenshot(page, `${prefix}-repository-switcher-desktop-light.png`);
    await page
      .getByRole('dialog', { name: '更换仓库' })
      .getByRole('button', { name: new RegExp(SWITCHED_REPOSITORY) })
      .click();
    await page.getByRole('heading', { name: 'moyu-ui-lab-04-long-repository' }).waitFor({
      timeout: 15_000,
    });
    checks[`${prefix}.repositorySwitched`] = true;
    await page.goto(`${base}/?repo=${workRepositoryId}`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'moyu-ui-lab-01-long-repository' }).waitFor();
  }

  // 1: clicking a locked administrator entry explains the permission instead
  // of relying on an icon.
  await chatTab.click();
  if (version === 'after') {
    await page.getByRole('dialog', { name: '需要管理员权限' }).waitFor({ timeout: 10_000 });
    checks[`${prefix}.chatPermissionPrompt`] = true;
    await screenshot(page, `${prefix}-chat-permission-desktop-light.png`);
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.getByRole('dialog', { name: '需要管理员权限' }).waitFor({ state: 'detached' });
  } else {
    // The old build immediately runs the Passkey ceremony (the virtual
    // authenticator accepts it) and never shows the permission prompt. Query
    // the dialog instead of asserting the old behaviour from a constant.
    await page.waitForTimeout(800);
    checks[`${prefix}.chatPermissionPrompt`] =
      (await page.getByRole('dialog', { name: '需要管理员权限' }).count()) > 0;
    await screenshot(page, `${prefix}-chat-click-desktop-light.png`);
    await page.goto(`${base}/?repo=${workRepositoryId}`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'moyu-ui-lab-01-long-repository' }).waitFor();
  }

  // 2: selecting another repository in 仓库 must survive leaving and
  // re-entering the entry.
  await page.getByRole('button', { name: '仓库', exact: true }).click();
  await page.getByRole('heading', { name: '仓库', exact: true }).waitFor();
  const repositoryStrip = await banner(page, 'repositories');
  checks[`${prefix}.repositoryStripOverflow`] = await repositoryStrip.nav.evaluate(
    (element) => element.scrollWidth > element.clientWidth,
  );
  await repositoryStrip.nav.getByRole('button', { name: SELECTED_REPOSITORY, exact: true }).click();
  await page.getByRole('heading', { name: 'moyu-ui-lab-03-long-repository' }).waitFor();
  await page.getByRole('button', { name: '我的任务', exact: true }).click();
  await page.getByRole('heading', { name: '我的任务' }).waitFor();
  await page.getByRole('button', { name: '仓库', exact: true }).click();
  await page.getByRole('heading', { name: '仓库', exact: true }).waitFor();
  const restoredHeading = await page.locator('#main-content h2').first().innerText();
  checks[`${prefix}.restoredRepository`] = restoredHeading;
  checks[`${prefix}.restoredRepositoryIsSelected`] = restoredHeading === SELECTED_REPOSITORY;
  await screenshot(page, `${prefix}-repositories-restored-desktop-light.png`);

  // 6: the strip reaches both edges with a vertical wheel on desktop.
  const strip = await banner(page, 'strip-wheel');
  await page.mouse.move(strip.box.x + 40, strip.box.y + strip.box.height / 2);
  await page.mouse.wheel(0, 500);
  await page.waitForTimeout(300);
  checks[`${prefix}.stripWheelScrollLeft`] = await strip.nav.evaluate(
    (element) => element.scrollLeft,
  );
  await screenshot(page, `${prefix}-repository-strip-wheel-desktop-light.png`);

  // Superagent entry restores the same last-opened repository.
  await page.getByRole('button', { name: 'SuperAgent', exact: true }).click();
  if (version === 'after') {
    const gate = page.getByRole('dialog', { name: '需要管理员权限' });
    if (await gate.count()) {
      await gate.getByRole('button', { name: '用管理员 Passkey 解锁' }).click();
    }
  }
  await page.locator('#superagent-repository').waitFor({ timeout: 20_000 });
  checks[`${prefix}.superagentRepository`] = await page
    .locator('#superagent-repository')
    .inputValue();
  checks[`${prefix}.superagentRepositoryIsSelected`] =
    checks[`${prefix}.superagentRepository`] === selectedRepositoryId;

  // 3 + 4: the explicit shared binding state and a refresh that really reloads
  // team activity.
  await page.getByRole('button', { name: '团队动态', exact: true }).click();
  await page.getByRole('heading', { name: '团队动态' }).waitFor();
  await waitForTeamFacts(page);
  checks[`${prefix}.teamBindingBadge`] = await page.getByText('已绑定', { exact: true }).count();
  checks[`${prefix}.teamSharedRepositoryVisible`] = await page
    .getByText(SHARED_REPOSITORY, { exact: true })
    .count();
  if (checks[`${prefix}.teamBindingBadge`] !== 1) {
    checks[`${prefix}.teamBadgeLoose`] = await page.getByText('已绑定').count();
    checks[`${prefix}.teamUnboundLoose`] = await page.getByText('未绑定').count();
    checks[`${prefix}.teamFactsHtml`] = await page.locator('#main-content dl').first().innerHTML();
    checks[`${prefix}.teamMainText`] = (await page.locator('#main-content').innerText()).slice(
      0,
      600,
    );
  }
  await screenshot(page, `${prefix}-team-bound-desktop-light.png`);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '团队动态' }).waitFor();
  await waitForTeamFacts(page);
  checks[`${prefix}.teamUrlAfterReload`] = page.url();
  checks[`${prefix}.teamBindingBadgeAfterReload`] = await page
    .getByText('已绑定', { exact: true })
    .count();
  const activityList = page.locator('section[aria-labelledby="team-activity-heading"] ul');
  const beforeRefreshCount = await activityList.locator('li').count();
  await insertRefreshPublication(state);
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await page
    .waitForFunction(
      (count) =>
        document.querySelectorAll('section[aria-labelledby="team-activity-heading"] ul li').length >
        count,
      beforeRefreshCount,
      { timeout: version === 'after' ? 8_000 : 1_500 },
    )
    .catch(() => undefined);
  checks[`${prefix}.activityItemsBeforeRefresh`] = beforeRefreshCount;
  checks[`${prefix}.activityItemsAfterRefresh`] = await activityList.locator('li').count();
  checks[`${prefix}.refreshLoadedNewActivity`] =
    checks[`${prefix}.activityItemsAfterRefresh`] > beforeRefreshCount;
  await screenshot(page, `${prefix}-team-refreshed-desktop-light.png`);

  await context.close();
}

async function mobileStrip(state, version, browser, checks) {
  const base = `http://localhost:${state.port}`;
  const prefix = version === 'before' ? 'before' : 'after';
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: 'light',
    locale: 'zh-CN',
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  await login(page, base);
  await page.getByRole('button', { name: '打开导航' }).click();
  await page.getByRole('button', { name: '仓库', exact: true }).click();
  await page.getByRole('heading', { name: '仓库', exact: true }).waitFor();
  const strip = await banner(page, 'mobile strip');
  const beforeScroll = await strip.nav.evaluate((element) => element.scrollLeft);
  const client = await context.newCDPSession(page);
  const y = strip.box.y + strip.box.height / 2;
  const startX = strip.box.x + strip.box.width - 24;
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: startX, y }],
  });
  for (let step = 1; step <= 8; step += 1) {
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: startX - step * 26, y }],
    });
    await page.waitForTimeout(5);
  }
  await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(400);
  checks[`${prefix}.mobileStripScrollBefore`] = beforeScroll;
  checks[`${prefix}.mobileStripScrollAfter`] = await strip.nav.evaluate(
    (element) => element.scrollLeft,
  );
  await screenshot(page, `${prefix}-repository-strip-mobile-light.png`);
  await context.close();
}

async function managementHeading(page) {
  await page.getByRole('heading', { name: '仓库', exact: true }).waitFor({ timeout: 20_000 });
  const heading = page.locator('#main-content h2').first();
  await heading.waitFor({ timeout: 20_000 });
  return heading.innerText();
}

/**
 * A direct link and a browser history entry must count as opening that
 * repository. The test first seeds A as the remembered repository, opens B (or
 * a management URL for C) through the address, and then checks that leaving
 * and re-entering 仓库 uses the target from the address rather than A.
 */
async function directLinkMemory(state, version, browser, checks) {
  const base = `http://localhost:${state.port}`;
  const prefix = version === 'before' ? 'before' : 'after';
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    locale: 'zh-CN',
  });
  const page = await context.newPage();
  await login(page, base);
  const A = repositoryByName(state, WORK_REPOSITORY);
  const B = repositoryByName(state, SELECTED_REPOSITORY);
  const C = repositoryByName(state, REPOSITORY_NAMES[4]);
  const key = `moyu.lastOpenedRepository:${state.ownerId}`;
  const seedRemembered = (repositoryId) =>
    page.evaluate(
      ({ key: storageKey, repositoryId: value }) => window.localStorage.setItem(storageKey, value),
      { key, repositoryId },
    );

  // Work direct link: A is remembered, the valid ?repo=B link is opened, and
  // then a bare entry is loaded. 仓库 must use the repository the link adopted,
  // not the previously remembered one.
  await page.goto(`${base}/?repo=${A}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'moyu-ui-lab-01-long-repository' }).waitFor();
  await seedRemembered(A);
  await page.goto(`${base}/?repo=${B}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'moyu-ui-lab-03-long-repository' }).waitFor();
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '我的任务' }).waitFor();
  await page.getByRole('button', { name: '仓库', exact: true }).click();
  checks[`${prefix}.workDirectLinkRemembered`] =
    (await managementHeading(page)) === SELECTED_REPOSITORY;

  // Management direct link: A is remembered; a valid view=repositories
  //&manageRepo=C address opens C, and the bare entry afterwards must still use C.
  await page.goto(`${base}/?repo=${A}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'moyu-ui-lab-01-long-repository' }).waitFor();
  await seedRemembered(A);
  await page.goto(`${base}/?view=repositories&manageRepo=${C}`, {
    waitUntil: 'domcontentloaded',
  });
  checks[`${prefix}.managementDirectLinkRemembered`] =
    (await managementHeading(page)) === REPOSITORY_NAMES[4];
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '我的任务' }).waitFor();
  await page.getByRole('button', { name: '仓库', exact: true }).click();
  checks[`${prefix}.managementDirectLinkSurvivedLeave`] =
    (await managementHeading(page)) === REPOSITORY_NAMES[4];

  // Browser history: A -> B -> Back to A -> Forward to B. The forward entry
  // must be remembered when the owner later enters 仓库 from the bare entry.
  await page.goto(`${base}/?repo=${A}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'moyu-ui-lab-01-long-repository' }).waitFor();
  await page.goto(`${base}/?repo=${B}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'moyu-ui-lab-03-long-repository' }).waitFor();
  await page.goBack({ waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'moyu-ui-lab-01-long-repository' }).waitFor();
  await page.goForward({ waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'moyu-ui-lab-03-long-repository' }).waitFor();
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '我的任务' }).waitFor();
  await page.getByRole('button', { name: '仓库', exact: true }).click();
  checks[`${prefix}.historyDirectLinkRemembered`] =
    (await managementHeading(page)) === SELECTED_REPOSITORY;

  // An unavailable repository link must fall back for the current address
  // without becoming the remembered repository. A is remembered, C is the
  // most recent task, and the invalid B link falls back to C.
  const invalidRepository = '00000000-0000-4000-8000-000000000000';
  const lastTaskKey = `moyu.lastTaskRepository:${state.ownerId}`;
  await page.evaluate(
    ({ key: storageKey, repositoryId }) => window.localStorage.setItem(storageKey, repositoryId),
    { key: lastTaskKey, repositoryId: C },
  );
  await seedRemembered(A);
  await setGitPreparation(state, C, 'preparing');
  try {
    await page.goto(`${base}/?repo=${invalidRepository}`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'moyu-ui-lab-05-long-repository' }).waitFor();
    // The shell polls the preparing repository every 2s and re-applies the
    // same fallback route after each repository-state update.
    const reapplied = await page
      .waitForResponse(
        (response) =>
          response.url().includes(`/api/v1/repositories/${C}/runtime`) && response.status() === 200,
        { timeout: 10_000 },
      )
      .then(() => true)
      .catch(() => false);
    await page.waitForTimeout(reapplied ? 800 : 1500);
    checks[`${prefix}.fallbackRouteReapplied`] = reapplied;
  } finally {
    await setGitPreparation(state, C, 'none');
  }
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '我的任务' }).waitFor();
  await page.getByRole('button', { name: '仓库', exact: true }).click();
  checks[`${prefix}.invalidLinkKeepsRememberedRepository`] =
    (await managementHeading(page)) === WORK_REPOSITORY;

  // The Work context can be invalid while the management target in the same
  // address is valid. Repairing the Work context must not mark that management
  // target as a fallback: B itself is an owner-opened destination.
  await page.goto(`${base}/?repo=${A}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'moyu-ui-lab-01-long-repository' }).waitFor();
  await seedRemembered(A);
  await page.goto(`${base}/?repo=${invalidRepository}&view=repositories&manageRepo=${B}`, {
    waitUntil: 'domcontentloaded',
  });
  checks[`${prefix}.invalidWorkContextKeepsManagementTarget`] =
    (await managementHeading(page)) === SELECTED_REPOSITORY;
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '我的任务' }).waitFor();
  await page.getByRole('button', { name: '仓库', exact: true }).click();
  checks[`${prefix}.invalidWorkContextManagementSurvivedLeave`] =
    (await managementHeading(page)) === SELECTED_REPOSITORY;

  await context.close();
}

/**
 * Refresh on organisation A, switch to B before the delayed organisation list
 * resolves, and prove the refresh callback cannot project A's activity under B.
 */
async function teamRefreshRace(state, version, browser, checks) {
  const base = `http://localhost:${state.port}`;
  const prefix = version === 'before' ? 'before' : 'after';
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    locale: 'zh-CN',
  });
  const page = await context.newPage();
  await login(page, base);
  await page.getByRole('button', { name: '团队动态', exact: true }).click();
  await page.getByRole('heading', { name: '团队动态' }).waitFor();
  await waitForTeamFacts(page);
  await page.getByText('仓库记忆与 Work 交互验收').first().waitFor();

  await page.route('**/api/v1/organizations', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await route.continue();
  });
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  const switcher = page.getByLabel('组织');
  await switcher.waitFor();
  await switcher.selectOption({ label: 'Second Lab' });
  await page.getByText('第二组织动态').first().waitFor({ timeout: 15_000 });
  await page
    .getByRole('button', { name: '刷新中…', exact: true })
    .waitFor({ state: 'detached', timeout: 15_000 })
    .catch(() => undefined);
  await page.waitForTimeout(1500);

  const visible = await page.locator('#main-content').innerText();
  checks[`${prefix}.refreshRaceKeptCurrentOrganization`] =
    visible.includes('第二组织动态') && !visible.includes('仓库记忆与 Work 交互验收');
  checks[`${prefix}.refreshRaceSelectedOrganization`] = await switcher.inputValue();
  await page.unroute('**/api/v1/organizations');
  await context.close();
}

/** Desktop and mobile dark-mode captures required by the deployment standard. */
async function darkScreens(state, version, browser, checks) {
  const base = `http://localhost:${state.port}`;
  const prefix = version === 'before' ? 'before' : 'after';
  const workRepositoryId = repositoryByName(state, WORK_REPOSITORY);

  const desktop = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: 'dark',
    locale: 'zh-CN',
  });
  const desktopPage = await desktop.newPage();
  await login(desktopPage, base);
  await desktopPage.goto(`${base}/?repo=${workRepositoryId}`, {
    waitUntil: 'domcontentloaded',
  });
  await desktopPage.getByRole('heading', { name: 'moyu-ui-lab-01-long-repository' }).waitFor();
  checks[`${prefix}.darkDesktop`] = await desktopPage.evaluate(
    () => window.matchMedia('(prefers-color-scheme: dark)').matches,
  );
  await screenshot(desktopPage, `${prefix}-home-buttons-desktop-dark.png`);
  await desktopPage.getByRole('button', { name: '团队动态', exact: true }).click();
  await desktopPage.getByRole('heading', { name: '团队动态' }).waitFor();
  await waitForTeamFacts(desktopPage);
  await screenshot(desktopPage, `${prefix}-team-bound-desktop-dark.png`);
  await desktop.close();

  const mobile = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: 'dark',
    locale: 'zh-CN',
    isMobile: true,
    hasTouch: true,
  });
  const mobilePage = await mobile.newPage();
  await login(mobilePage, base);
  await mobilePage.getByRole('button', { name: '打开导航' }).click();
  await mobilePage.getByRole('button', { name: '仓库', exact: true }).click();
  await mobilePage.getByRole('heading', { name: '仓库', exact: true }).waitFor();
  checks[`${prefix}.darkMobile`] = await mobilePage.evaluate(
    () => window.matchMedia('(prefers-color-scheme: dark)').matches,
  );
  await screenshot(mobilePage, `${prefix}-repository-strip-mobile-dark.png`);
  await mobile.close();
}

async function main() {
  assert(beforeDatabaseUrl, 'E2E_BEFORE_DATABASE_URL is required');
  assert(afterDatabaseUrl, 'E2E_AFTER_DATABASE_URL is required');
  await mkdir(evidenceDir, { recursive: true });

  const checks = {};
  const beforeState = {
    ...(await prepareDatabase(beforeDatabaseUrl, 'before')),
    databaseUrl: beforeDatabaseUrl,
    port: beforePort,
  };
  const afterState = {
    ...(await prepareDatabase(afterDatabaseUrl, 'after')),
    databaseUrl: afterDatabaseUrl,
    port: afterPort,
  };
  process.stdout.write('stage: databases seeded\n');

  let beforeApi;
  let afterApi;
  let browser;
  try {
    beforeApi = await startApi({
      root: beforeRoot,
      port: beforePort,
      databaseUrl: beforeDatabaseUrl,
      label: 'before',
    });
    afterApi = await startApi({
      root: repoRoot,
      port: afterPort,
      databaseUrl: afterDatabaseUrl,
      label: 'after',
    });
    process.stdout.write('stage: APIs ready\n');
    browser = await chromium.launch({ headless: true });

    await exercise(beforeState, 'before', browser, checks);
    process.stdout.write('stage: before captured\n');
    await exercise(afterState, 'after', browser, checks);
    process.stdout.write('stage: after captured\n');
    await mobileStrip(beforeState, 'before', browser, checks);
    await mobileStrip(afterState, 'after', browser, checks);
    process.stdout.write('stage: mobile strips captured\n');
    await directLinkMemory(beforeState, 'before', browser, checks);
    await directLinkMemory(afterState, 'after', browser, checks);
    process.stdout.write('stage: direct-link memory captured\n');
    await teamRefreshRace(beforeState, 'before', browser, checks);
    await teamRefreshRace(afterState, 'after', browser, checks);
    process.stdout.write('stage: refresh race captured\n');
    await darkScreens(beforeState, 'before', browser, checks);
    await darkScreens(afterState, 'after', browser, checks);
    process.stdout.write('stage: dark screens captured\n');

    // Every after artefact must clear its acceptance boundary; the before run
    // records the observed defect instead of asserting it is fixed.
    const accepted = [
      checks['after.chatEntrySvgCount'] === 1,
      checks['after.workHomeButtons'].changeRepository === 1,
      checks['after.workHomeButtonsSeparated'] === true,
      checks['after.discussSwitchSeparated'] === true,
      checks['after.repositorySwitched'] === true,
      checks['after.chatPermissionPrompt'] === true,
      checks['after.restoredRepositoryIsSelected'] === true,
      checks['after.superagentRepositoryIsSelected'] === true,
      checks['after.teamBindingBadge'] === 1,
      checks['after.teamBindingBadgeAfterReload'] === 1,
      checks['after.refreshLoadedNewActivity'] === true,
      checks['after.stripWheelScrollLeft'] > 0,
      checks['after.mobileStripScrollAfter'] > 0,
      checks['after.workDirectLinkRemembered'] === true,
      checks['after.managementDirectLinkRemembered'] === true,
      checks['after.managementDirectLinkSurvivedLeave'] === true,
      checks['after.historyDirectLinkRemembered'] === true,
      checks['after.invalidLinkKeepsRememberedRepository'] === true,
      checks['after.fallbackRouteReapplied'] === true,
      checks['after.invalidWorkContextKeepsManagementTarget'] === true,
      checks['after.invalidWorkContextManagementSurvivedLeave'] === true,
      checks['after.refreshRaceKeptCurrentOrganization'] === true,
      checks['after.darkDesktop'] === true,
      checks['after.darkMobile'] === true,
    ];
    checks.accepted = accepted.every(Boolean);
    await writeFile(path.join(evidenceDir, 'checks.json'), `${JSON.stringify(checks, null, 2)}\n`);
    await writeFile(
      path.join(evidenceDir, 'README.md'),
      `# Issue #132 浏览器证据\n\n` +
        `- Before: main 释放版 \`db558b7\`（\`${beforeRoot}\`）\n` +
        `- After: 本分支构建（\`${repoRoot}\`）\n` +
        `- 浏览器: Playwright Chromium 1.56.1, 1440×900 桌面浅色/深色 + 390×844 手机浅色/深色\n` +
        `- 数据: 隔离 PostgreSQL 数据库，固定账号、6 个仓库、2 个组织夹具；未使用 mock 页面\n` +
        `- 运行来源: 本目录由同一次 \`node scripts/e2e-issue-132.mjs\` 运行生成，所有截图均在该次运行内截取。Git 对若干浅色 PNG 的 rename 识别来自同场景/同 viewport 的确定性渲染（字节相同），不是沿用旧目录。\n\n` +
        `断言结果见 \`checks.json\`；其中只含本次隔离数据库的夹具 UUID 与本地端口，不含凭据。\n`,
    );
    assert(checks.accepted, `acceptance checks failed: ${JSON.stringify(checks, null, 2)}`);
  } finally {
    await browser?.close().catch(() => undefined);
    await stopApi(beforeApi);
    await stopApi(afterApi);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
