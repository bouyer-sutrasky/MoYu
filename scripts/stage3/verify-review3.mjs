import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const base = process.argv[2];
const outDir = process.argv[3];
const repositoryId = process.argv[4];
const conversationId = process.argv[5];
const ownerId = process.argv[6];
mkdirSync(outDir, { recursive: true });

const stateFile = '/tmp/moyu-app-demo/state.json';
const issues = () => {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8')).issues;
  } catch {
    return [];
  }
};

async function login(page, name) {
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.fill('#login-name', name);
  await page.click('button[type="submit"]');
  await page.waitForSelector('#main-content');
  await page.waitForTimeout(1200);
  await enterWork(page);
}

async function enterWork(page) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await page.locator('button[role=tab]', { hasText: 'Work' }).first().click();
    await page.waitForTimeout(800);
    if (await page.locator('[data-testid=new-published-task]').isVisible()) return;
  }
  throw new Error('Work entry never became visible');
}

async function openPreview(page, title, body) {
  await enterWork(page);
  const entry = page.locator('button', { hasText: '提 Issue 并开始' }).first();
  await entry.click();
  await page.waitForTimeout(500);
  await page.fill('input[placeholder="将作为 Issue 标题"]', title);
  await page.fill('textarea[placeholder="将作为 Issue 正文；确认预览时可逐字修改"]', body);
  await page.getByRole('button', { name: '预览并发布', exact: true }).click();
  await page.waitForTimeout(700);
}

async function publishAndWait(page, expectedIssues) {
  await page.getByRole('button', { name: '发布到 GitHub 并开始', exact: true }).click();
  // A successful live publish navigates to the new task; assert the remote row
  // instead of relying on the transient success panel.
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (issues().length >= expectedIssues) break;
    await page.waitForTimeout(250);
  }
  assert.ok(issues().length >= expectedIssues, 'the second Issue was created');
}

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  colorScheme: 'light',
  locale: 'zh-CN',
});
const page = await context.newPage();
page.setDefaultTimeout(20000);
await login(page, 'IceLindesy666');
const baseline = issues().length;

// 1. Lost response -> refresh -> reconcile -> Close -> a normal new direct publish.
await page.route('**/api/v1/organizations/*/publications*', async (route) => {
  if (route.request().method() === 'POST') {
    await route.fetch();
    await route.abort();
    return;
  }
  await route.continue();
});
// Keep the in-page "did the server accept it?" poll from reconciling before the
// reload; the refresh branch is what this scenario exercises.
await page.route('**/api/v1/publications*', async (route) => {
  if (new URL(route.request().url()).searchParams.has('clientRequestId')) {
    await route.abort();
    return;
  }
  await route.continue();
});
await openPreview(page, '第三轮-A 丢回包需求', '第一项：丢回包查回后关闭，不应阻塞下一条。');
await page.getByRole('button', { name: '发布到 GitHub 并开始', exact: true }).click();
// Reload before the dialog's own unknown-outcome poll can reconcile, so this
// exercises the refresh/reopen branch rather than the in-page poll.
await page.waitForTimeout(100);
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForTimeout(1200);
await page.unroute('**/api/v1/organizations/*/publications*');
await page.unroute('**/api/v1/publications*');
await enterWork(page);
await openPreview(page, '第三轮-A 丢回包需求', '第一项：丢回包查回后关闭，不应阻塞下一条。');
const dialog = page.locator('[data-testid=publication-dialog]');
await dialog.getByText(/已创建/).waitFor({ state: 'visible', timeout: 20000 });
assert.equal(issues().length, baseline + 1, 'reconcile must not create a second Issue');
await page.screenshot({ path: path.join(outDir, 'review3-lost-reconcile-light.png') });

// Close (not "publish another") and open the next direct publish from Workbench.
await page.getByRole('button', { name: '关闭', exact: true }).last().click();
await page.waitForTimeout(500);
await page.getByRole('button', { name: '取消', exact: true }).last().click();
await page.waitForTimeout(500);
await openPreview(page, '第三轮-B 正常第二条', '第二项：从工作台正常打开应得到新请求和新 Issue。');
await publishAndWait(page, baseline + 2);
const dates = issues();
assert.equal(dates.length, baseline + 2, 'two requirements must yield exactly two Issues');
for (const title of ['第三轮-A 丢回包需求', '第三轮-B 正常第二条']) {
  assert.equal(dates.filter((issue) => issue.title === title).length, 1, `${title} is unique`);
}
assert.notEqual(
  dates.find((issue) => issue.title === '第三轮-A 丢回包需求').number,
  dates.find((issue) => issue.title === '第三轮-B 正常第二条').number,
);
await page.screenshot({ path: path.join(outDir, 'review3-second-publish-light.png') });

// A real failed row with the same client request id: the refreshed dialog must
// show the recovered failure and perform only the initial lookup, not a loop.
const failedContext = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  colorScheme: 'light',
  locale: 'zh-CN',
});
const failedPage = await failedContext.newPage();
failedPage.setDefaultTimeout(20000);
await login(failedPage, 'Rikkanary');
let reconcileQueries = 0;
await failedPage.route('**/api/v1/publications*', async (route) => {
  if (new URL(route.request().url()).searchParams.has('clientRequestId')) {
    reconcileQueries += 1;
    const response = await route.fetch();
    const payload = await response.json();
    const recovered = payload.data?.publications?.find(
      (publication) => publication.id === '00000000-0000-4000-8000-000000000010',
    );
    assert.equal(recovered?.state, 'failed', 'API returns the failed row');
    assert.equal(recovered?.error, '测试失败', 'API returns the stored failure');
    await route.fulfill({ response });
    return;
  }
  await route.continue();
});
const failedRequestId = 'review3-failed-request';
const failedKey = `moyu:publication-request:v1:${ownerId}:${repositoryId}:direct`;
await failedPage.evaluate(({ key, record }) => localStorage.setItem(key, JSON.stringify(record)), {
  key: failedKey,
  record: {
    clientRequestId: failedRequestId,
    title: '第三轮-C 失败记录',
    body: '失败记录用于断言查回频率。',
    baseBranch: 'main',
    model: null,
    sourceConversationId: null,
    publicationId: '00000000-0000-4000-8000-000000000010',
    state: 'failed',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
});
await failedPage.reload({ waitUntil: 'domcontentloaded' });
await failedPage.waitForTimeout(1000);
await enterWork(failedPage);
await openPreview(failedPage, '第三轮-C 失败记录', '失败记录用于断言查回频率。');
const failedDialog = failedPage.locator('[data-testid=publication-dialog]');
await failedDialog.getByText('测试失败').waitFor({ state: 'visible', timeout: 20000 });
assert.ok(reconcileQueries >= 1, 'the failed request is looked up once');
await failedPage.waitForTimeout(3000);
assert.ok(reconcileQueries >= 1, 'the failed request is looked up once');
assert.ok(reconcileQueries <= 2, `reconcile ran ${reconcileQueries} times, expected at most 2`);
await failedPage.screenshot({ path: path.join(outDir, 'review3-failed-reconcile-light.png') });

// 2. Slow discussion draft: controls stay disabled, the full agreed body loads,
// and a manual edit survives close/reopen.
const discussionContext = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  colorScheme: 'light',
  locale: 'zh-CN',
});
const discussionPage = await discussionContext.newPage();
discussionPage.setDefaultTimeout(20000);
await login(discussionPage, 'Xero-Blip');
await discussionPage.route('**/api/v1/conversations/*/publish-draft', async (route) => {
  await new Promise((resolve) => setTimeout(resolve, 2500));
  await route.continue();
});
await discussionPage.goto(`${base}/?repo=${repositoryId}&conversation=${conversationId}`, {
  waitUntil: 'domcontentloaded',
});
await discussionPage.waitForTimeout(1200);
await discussionPage.getByRole('button', { name: '发布到 GitHub 并开始', exact: true }).click();
const discussionDialog = discussionPage.locator('[data-testid=publication-dialog]');
const titleInput = discussionPage.locator('input[placeholder="Issue 标题"]');
await titleInput.waitFor({ state: 'visible' });
assert.equal(await titleInput.isDisabled(), true, 'draft fields are disabled while loading');
await discussionPage.screenshot({
  path: path.join(outDir, 'review3-slow-draft-loading-light.png'),
});
await discussionPage
  .locator('textarea[placeholder="确认后将作为 Issue 正文发布"]')
  .waitFor({ state: 'visible' });
await discussionPage.waitForFunction(
  () => {
    const input = document.querySelector('input[placeholder="Issue 标题"]');
    const body = document.querySelector('textarea[placeholder="确认后将作为 Issue 正文发布"]');
    return input && body && !input.disabled && body.value.includes('第二轮补充');
  },
  undefined,
  { timeout: 20000 },
);
const bodyValue = await discussionPage
  .locator('textarea[placeholder="确认后将作为 Issue 正文发布"]')
  .inputValue();
assert.match(bodyValue, /第二轮补充/);
assert.match(bodyValue, /Superagent 讨论结论/);
assert.equal(await titleInput.isDisabled(), false, 'loading must finish');
assert.equal(
  await discussionDialog
    .getByRole('button', { name: '发布到 GitHub 并开始', exact: true })
    .isDisabled(),
  false,
);
await discussionPage.fill('input[placeholder="Issue 标题"]', '第三轮-手工改过的标题');
await discussionPage.screenshot({ path: path.join(outDir, 'review3-discussion-loaded-light.png') });
await discussionDialog.getByRole('button', { name: '返回讨论', exact: true }).click();
await discussionPage.waitForTimeout(500);
await discussionPage.getByTestId('publish-discussion').click();
await discussionPage.waitForTimeout(1000);
assert.equal(
  await discussionPage.locator('input[placeholder="Issue 标题"]').inputValue(),
  '第三轮-手工改过的标题',
);
assert.equal(
  await discussionDialog
    .getByRole('button', { name: '发布到 GitHub 并开始', exact: true })
    .isDisabled(),
  false,
);

console.log(
  JSON.stringify({
    ok: true,
    baseline,
    totalIssues: dates.length,
    titles: dates.map((issue) => issue.title),
  }),
);
await browser.close();
