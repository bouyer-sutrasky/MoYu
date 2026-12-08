#!/usr/bin/env node
/**
 * Issue #138 visual evidence: the Work session `⋯` menu must live at the right
 * end of its own sidebar session row, not beside the conversation title.
 *
 * Run against the isolated M5-B matrix stack with the matching revision built:
 *
 *   M5B_PHASE=before M5B_MATRIX_ROOT=/root/src/work-menu-before \
 *     node scripts/e2e-issue-138.mjs
 *   M5B_PHASE=after node scripts/e2e-issue-138.mjs
 *
 * The script reads the real API, creates two real conversations through the
 * owner API, and captures the real browser page in each viewport/theme. It never
 * writes UI state directly.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PHASE = process.env.M5B_PHASE === 'before' ? 'before' : 'after';
const stateFile = process.env.M5B_MATRIX_STATE ?? '/tmp/m5bmatrix/protected/state.env';
const state = loadState(stateFile);
const API = `http://127.0.0.1:${state.M5B_MATRIX_API_PORT ?? process.env.M5B_MATRIX_API_PORT ?? 4510}`;
const RUN =
  process.env.M5B_EVIDENCE_DIR ?? join(ROOT, 'docs/evidence/issue-138', `${PHASE}-${stamp()}`);
const screenshots = [];

function loadState(file) {
  const values = {};
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const match = /^export ([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (match) values[match[1]] = match[2];
    }
  } catch {
    // The process environment is the fallback for a manually started stack.
  }
  return { ...values, ...process.env };
}

function stamp() {
  return new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

async function api(method, path, body) {
  const headers = { cookie: `moyu_session=${state.M5B_SESSION_TOKEN}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${API}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = text;
  }
  return { status: response.status, body: payload };
}

async function createConversation(label) {
  const created = await api('POST', '/api/v1/conversations', {
    repositoryId: state.M5B_REPOSITORY_ID,
    mode: 'work',
    executionMode: 'discuss',
    baseBranch: 'main',
    clientRequestId: `issue-138-${PHASE}-${randomUUID()}`,
    model: { provider: 'local-test', model: 'local-test' },
  });
  if (created.status !== 201) {
    throw new Error(`create conversation ${label} answered ${created.status}: ${created.body}`);
  }
  const conversation = created.body.data.conversation;
  await api('POST', `/api/v1/conversations/${conversation.id}/messages`, {
    clientMessageId: `issue-138-${PHASE}-${randomUUID()}`,
    text: label,
  });
  return conversation;
}

async function screenshot(page, name) {
  mkdirSync(RUN, { recursive: true });
  const path = join(RUN, name);
  await page.screenshot({ path, animations: 'disabled' });
  chmodSync(path, 0o644);
  screenshots.push(name);
  return path;
}

function row(page, conversationId) {
  return page.locator(`[data-conversation-id="${conversationId}"]`).first();
}

async function openWork(page, conversationId) {
  await page.goto(`${API}/?repo=${state.M5B_REPOSITORY_ID}&conversation=${conversationId}`);
  await page.getByRole('heading').first().waitFor({ timeout: 30_000 });
  // The sidebar is off-canvas on mobile until the drawer is opened, so only
  // require the row to exist here; the desktop/mobile flow then asserts it.
  await page.locator(`[data-conversation-id="${conversationId}"]`).first().waitFor({
    state: 'attached',
  });
}

async function showSidebar(page, mobile) {
  if (!mobile) return;
  await page.getByRole('button', { name: '打开导航' }).click();
  await page.locator('aside[aria-label="工作台导航"]').waitFor();
  // Let the drawer finish its slide before measuring the row's right edge.
  await page.waitForTimeout(600);
}

export async function main() {
  const [selected, other] = [
    await createConversation('Issue 138 selected session'),
    await createConversation('Issue 138 other session'),
  ];

  const checks = {
    phase: PHASE,
    api: API,
    revision: process.env.M5B_REVISION ?? null,
    selectedConversationId: selected.id,
    otherConversationId: other.id,
    viewports: [],
    screenshots,
    generatedAt: new Date().toISOString(),
  };

  for (const scheme of ['light', 'dark']) {
    for (const viewport of [
      { name: 'desktop', width: 1440, height: 900, mobile: false },
      { name: 'mobile', width: 390, height: 844, mobile: true },
    ]) {
      const browser = await chromium.launch({ headless: true });
      try {
        const context = await browser.newContext({
          viewport: { width: viewport.width, height: viewport.height },
          colorScheme: scheme,
        });
        await context.addCookies([
          {
            name: 'moyu_session',
            value: state.M5B_SESSION_TOKEN,
            url: `${API}/`,
            httpOnly: true,
            sameSite: 'Lax',
          },
        ]);
        const page = await context.newPage();
        await openWork(page, selected.id);
        await showSidebar(page, viewport.mobile);
        await row(page, selected.id).waitFor();

        const selectedRow = row(page, selected.id);
        const rowMenu = selectedRow.locator('[data-testid="task-actions-menu"]');
        const headerMenu = page.locator('header [data-testid="task-actions-menu"]');
        const rowMenuCount = await rowMenu.count();
        const headerMenuCount = await headerMenu.count();

        const viewportChecks = {
          viewport: viewport.name,
          scheme,
          rowMenuCount,
          headerMenuCount,
        };

        if (PHASE === 'after') {
          if (rowMenuCount !== 1) {
            throw new Error(
              `after: expected one row menu for ${selected.id}, found ${rowMenuCount}`,
            );
          }
          if (headerMenuCount !== 0) {
            throw new Error(`after: conversation header still has ${headerMenuCount} menu(s)`);
          }
          const rowBox = await selectedRow.boundingBox();
          const triggerBox = await rowMenu.boundingBox();
          if (!rowBox || !triggerBox) throw new Error('after: row or trigger has no box');
          const distanceFromRight = rowBox.x + rowBox.width - (triggerBox.x + triggerBox.width);
          viewportChecks.triggerRightInset = Math.round(distanceFromRight);
          if (distanceFromRight < 0 || distanceFromRight > 16) {
            throw new Error(
              `after: trigger is not at the row's right end (inset ${distanceFromRight}px)`,
            );
          }
          await screenshot(page, `after-session-row-${viewport.name}-${scheme}.png`);

          await rowMenu.click();
          const menu = page.getByRole('menu', { name: '任务操作' });
          await menu.waitFor({ timeout: 10_000 });
          const menuBox = await menu.boundingBox();
          if (
            !menuBox ||
            menuBox.x < 0 ||
            menuBox.y < 0 ||
            menuBox.x + menuBox.width > viewport.width ||
            menuBox.y + menuBox.height > viewport.height
          ) {
            throw new Error(`after: menu is outside the viewport: ${JSON.stringify(menuBox)}`);
          }
          viewportChecks.menuBox = menuBox;
          const listText = await menu.innerText();
          viewportChecks.menuItems = listText
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean);

          // The menu is portaled to <body>; on mobile the sidebar drawer and
          // its scrim must still sit below it. Ask the browser which element is
          // actually at the menu's centre instead of trusting the rectangles.
          const hit = await menu.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            const target = document.elementFromPoint(
              rect.x + rect.width / 2,
              rect.y + rect.height / 2,
            );
            return {
              insideMenu: Boolean(target && element.contains(target)),
              targetTag: target?.tagName ?? null,
              targetClass: typeof target?.className === 'string' ? target.className : null,
            };
          });
          viewportChecks.menuHitTest = hit;
          if (!hit.insideMenu) {
            throw new Error(`after: the menu is covered by another layer (${JSON.stringify(hit)})`);
          }

          // Keyboard entry: opening must move focus into the menu, and Escape
          // must return it to the trigger.
          const focusedAfterOpen = await page.evaluate(() => ({
            role: document.activeElement?.getAttribute('role'),
            testId: document.activeElement?.getAttribute('data-testid'),
          }));
          viewportChecks.focusAfterOpen = focusedAfterOpen;
          if (focusedAfterOpen.role !== 'menuitem') {
            throw new Error(
              `after: focus did not move into the menu: ${JSON.stringify(focusedAfterOpen)}`,
            );
          }
          await screenshot(page, `after-row-menu-open-${viewport.name}-${scheme}.png`);
          await page.keyboard.press('Escape');
          await menu.waitFor({ state: 'detached', timeout: 5_000 });
          const focusAfterEscape = await page.evaluate(() => ({
            testId: document.activeElement?.getAttribute('data-testid'),
            expanded: document.activeElement?.getAttribute('aria-expanded'),
          }));
          viewportChecks.focusAfterEscape = focusAfterEscape;
          if (focusAfterEscape.testId !== 'task-actions-menu') {
            throw new Error(
              `after: Escape did not restore focus to the trigger: ${JSON.stringify(focusAfterEscape)}`,
            );
          }

          // Act on the row's own conversation through a real click (also on
          // mobile, where a covering drawer used to swallow it).
          await row(page, other.id).locator('[data-testid="task-actions-menu"]').click();
          const otherMenu = page.getByRole('menu', { name: '任务操作' });
          await otherMenu.waitFor({ timeout: 10_000 });
          const otherHit = await otherMenu.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            const target = document.elementFromPoint(
              rect.x + rect.width / 2,
              rect.y + rect.height / 2,
            );
            return Boolean(target && element.contains(target));
          });
          viewportChecks.otherMenuHitTest = otherHit;
          if (!otherHit) throw new Error('after: the other row menu is covered');
          await page.getByRole('menuitem', { name: '查看任务详情' }).click();
          await page.locator('aside[aria-label="会话详情"][aria-hidden="false"]').waitFor();
          await page
            .locator(`li[data-conversation-id="${other.id}"][data-active="true"]`)
            .waitFor();
          viewportChecks.detailsForOtherRow = true;
          await screenshot(page, `after-row-menu-details-${viewport.name}-${scheme}.png`);
          if (viewport.mobile) {
            // Selecting a session closes the drawer, so only close it when the
            // drawer is actually still open.
            const closeDrawer = page.getByRole('button', { name: '关闭导航' });
            if (await closeDrawer.isVisible().catch(() => false)) {
              await closeDrawer.click();
              await page.waitForTimeout(600);
            }
          }
        } else {
          if (rowMenuCount !== 0) {
            throw new Error(`before: sidebar row already has a menu (${rowMenuCount})`);
          }
          if (headerMenuCount !== 1) {
            throw new Error(
              `before: expected one conversation header menu, got ${headerMenuCount}`,
            );
          }
          await screenshot(page, `before-session-row-${viewport.name}-${scheme}.png`);

          if (viewport.mobile) {
            await page.getByRole('button', { name: '关闭导航' }).click();
            await page.waitForTimeout(600);
          }
          await headerMenu.click();
          const menu = page.getByRole('menu', { name: '任务操作' });
          await menu.waitFor({ timeout: 10_000 });
          const menuBox = await menu.boundingBox();
          if (
            !menuBox ||
            menuBox.x < 0 ||
            menuBox.y < 0 ||
            menuBox.x + menuBox.width > viewport.width ||
            menuBox.y + menuBox.height > viewport.height
          ) {
            throw new Error(`before: menu is outside the viewport: ${JSON.stringify(menuBox)}`);
          }
          viewportChecks.menuBox = menuBox;
          const headerBox = await headerMenu.boundingBox();
          viewportChecks.headerMenuBox = headerBox ? { x: headerBox.x, y: headerBox.y } : null;
          await screenshot(page, `before-header-menu-open-${viewport.name}-${scheme}.png`);
          await page.keyboard.press('Escape');
        }

        checks.viewports.push(viewportChecks);
      } finally {
        await browser.close();
      }
    }
  }

  mkdirSync(RUN, { recursive: true });
  writeFileSync(join(RUN, 'checks.json'), `${JSON.stringify(checks, null, 2)}\n`);
  chmodSync(join(RUN, 'checks.json'), 0o644);
  console.log(JSON.stringify({ run: RUN, screenshots, checks }, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
