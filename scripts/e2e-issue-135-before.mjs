#!/usr/bin/env node
/**
 * Baseline captures for issue #135. Boot the main-branch platform and runtime
 * (before this branch's owner-review change), then run this against that stack:
 *
 *   node scripts/e2e-issue-135-before.mjs
 *
 * It only reads the real API and captures the real browser page; the task is
 * created through the same owner API a person uses. The resulting files go into
 * M5B_EVIDENCE_DIR so they sit beside the After captures.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';
import pg from 'pg';

const { Client } = pg;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const stateFile = process.env.M5B_MATRIX_STATE ?? '/tmp/m5bmatrix/protected/state.env';
const state = (() => {
  const values = {};
  for (const line of readFileSync(stateFile, 'utf8').split('\n')) {
    const match = /^export ([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) values[match[1]] = match[2];
  }
  return { ...values, ...process.env };
})();
const API = `http://127.0.0.1:${process.env.M5B_MATRIX_API_PORT ?? 4510}`;
const RUN =
  process.env.M5B_EVIDENCE_DIR ?? join(ROOT, 'docs/evidence/issue-135', `before-${stamp()}`);
const DB =
  process.env.M5B_MATRIX_PG_URL ??
  `postgres://moyu@127.0.0.1:${process.env.M5B_MATRIX_PG_PORT ?? 55435}/${process.env.M5B_MATRIX_DB ?? 'm5b_matrix'}`;

function stamp() {
  return new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function api(method, path, body) {
  const headers = { cookie: `moyu_session=${state.M5B_SESSION_TOKEN}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${API}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}
async function query(sql, params = []) {
  const client = new Client({ connectionString: DB });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows;
  } finally {
    await client.end();
  }
}
async function waitFor(description, fn, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${description}`);
}
async function screenshot(page, name) {
  mkdirSync(RUN, { recursive: true });
  const path = join(RUN, name);
  await page.screenshot({ path });
  chmodSync(path, 0o644);
  return path.slice(ROOT.length).replace(/^\//, '');
}

async function main() {
  // The baseline stack wipes its control directory on up; the provider needs the
  // same ready-report fixture the After run used to reach its terminal state.
  mkdirSync('/tmp/m5bmatrix/control', { recursive: true });
  const reportPath = '/tmp/m5bmatrix/control/worker-report.json';
  writeFileSync(
    reportPath,
    JSON.stringify({ state: 'ready', summary: 'Issue 135 baseline ready for review.' }),
  );
  chmodSync(reportPath, 0o644);
  const created = await api('POST', '/api/v1/conversations', {
    repositoryId: state.M5B_REPOSITORY_ID,
    mode: 'work',
    executionMode: 'execute',
    baseBranch: 'main',
    clientRequestId: `issue-135-before-${randomUUID()}`,
    model: { provider: 'local-test', model: 'local-test' },
  });
  if (created.status !== 201) throw new Error(`create conversation answered ${created.status}`);
  const conversation = created.body.data.conversation;
  await api('POST', `/api/v1/conversations/${conversation.id}/messages`, {
    clientMessageId: `message-${randomUUID()}`,
    text: 'Issue 135 baseline: the executor round ends before owner confirmation.',
  });
  const completed = await waitFor('the baseline task to end completed', async () => {
    const rows = await query('select state from task_links where conversation_id = $1', [
      conversation.id,
    ]);
    return rows[0]?.state === 'completed' ? rows[0] : false;
  });
  const shots = [];
  for (const scheme of ['light', 'dark']) {
    for (const viewport of [
      { name: 'desktop', width: 1440, height: 900 },
      { name: 'mobile', width: 390, height: 844 },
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
        await page.goto(`${API}/?repo=${state.M5B_REPOSITORY_ID}&conversation=${conversation.id}`);
        await page.getByRole('heading').first().waitFor({ timeout: 30_000 });
        // The baseline has no task-actions menu; prove it in the capture name and checks.
        const menuCount = await page.getByTestId('task-actions-menu').count();
        shots.push(
          await screenshot(page, `before-conversation-completed-${viewport.name}-${scheme}.png`),
        );
        writeFileSync(
          join(RUN, 'before-checks.json'),
          JSON.stringify(
            {
              generatedAt: new Date().toISOString(),
              api: API,
              conversationId: conversation.id,
              taskState: completed.state,
              taskActionsMenuCount: menuCount,
              screenshots: shots,
            },
            null,
            2,
          ),
        );
      } finally {
        await browser.close();
      }
    }
  }
  console.log(`baseline screenshots: ${shots.length}`);
}

main().catch((error) => {
  console.error(`FAIL: ${error.message}`);
  process.exitCode = 1;
});
