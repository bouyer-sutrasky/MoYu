import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const base = process.argv[2];
const outDir = process.argv[3];
const repositoryId = process.argv[4];
const conversationId = process.argv[5];
mkdirSync(outDir, { recursive: true });

const stateFile = '/tmp/moyu-app-demo/state.json';
const issueState = () => {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return { issues: [] };
  }
};

async function login(page, name) {
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.fill('#login-name', name);
  await page.click('button[type="submit"]');
  await page.waitForSelector('#main-content');
  await page.waitForTimeout(1200);
  await page.locator('button[role=tab]', { hasText: 'Work' }).first().click();
  await page.waitForTimeout(1800);
}

async function openPreview(page, title, body) {
  const entry = page.locator('button', { hasText: '提 Issue 并开始' }).first();
  await entry.waitFor({ state: 'visible' });
  await entry.click();
  await page.waitForTimeout(500);
  await page.fill('input[placeholder="将作为 Issue 标题"]', title);
  await page.fill('textarea[placeholder="将作为 Issue 正文；确认预览时可逐字修改"]', body);
  await page.getByRole('button', { name: '预览并发布', exact: true }).click();
  await page.waitForTimeout(700);
}

async function waitPublished(page) {
  await page
    .locator('[data-testid=publication-dialog]')
    .getByText(/已创建/)
    .waitFor({
      state: 'visible',
      timeout: 20000,
    });
}

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  colorScheme: 'light',
  locale: 'zh-CN',
});
const page = await context.newPage();
page.setDefaultTimeout(20000);
await login(page, 'Rikkanary');

const baseline = issueState().issues.length;
// A: the server accepts the request but the browser never sees the response.
await page.route('**/api/v1/organizations/*/publications', async (route) => {
  if (route.request().method() !== 'POST') {
    await route.continue();
    return;
  }
  await route.fetch();
  await route.abort();
});
await openPreview(page, '返修二-A 丢回包需求', '第一项：丢回包后仍只应产生一个 Issue。');
await page.getByRole('button', { name: '发布到 GitHub 并开始', exact: true }).click();
await page.waitForTimeout(1500);
await page.unroute('**/api/v1/organizations/*/publications');

// Refresh and reopen: the persisted request id must find the same Issue.
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForTimeout(1500);
await page.locator('button[role=tab]', { hasText: 'Work' }).first().click();
await page.waitForTimeout(1500);
await openPreview(page, '返修二-A 丢回包需求', '第一项：丢回包后仍只应产生一个 Issue。');
await waitPublished(page);
const afterLost = issueState().issues.length;
console.log('lost-response issues delta', afterLost - baseline);
await page.screenshot({ path: path.join(outDir, 'review2-lost-response-recovered-light.png') });

// B: a second, different direct requirement gets a new id and a new Issue.
await page.getByRole('button', { name: '发布另一条需求', exact: true }).click();
await page.waitForTimeout(700);
await page.fill('input[placeholder="Issue 标题"]', '返修二-B 第二条需求');
await page.fill(
  'textarea[placeholder="确认后将作为 Issue 正文发布"]',
  '第二项：同一账号连续发布应得到第二个独立 Issue。',
);
await page.getByRole('button', { name: '发布到 GitHub 并开始', exact: true }).click();
await waitPublished(page);
const afterSecond = issueState().issues.length;
console.log('second publish issues delta', afterSecond - afterLost);
await page.screenshot({ path: path.join(outDir, 'review2-second-publish-light.png') });

// C: a multi-round discussion preview starts from the compiled draft, then a
// manual edit survives close/reopen.
const discussionContext = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  colorScheme: 'light',
  locale: 'zh-CN',
});
const discussionPage = await discussionContext.newPage();
discussionPage.setDefaultTimeout(20000);
await login(discussionPage, 'Xero-Blip');
await discussionPage.goto(`${base}/?repo=${repositoryId}&conversation=${conversationId}`, {
  waitUntil: 'domcontentloaded',
});
await discussionPage.waitForTimeout(2000);
await discussionPage.getByRole('button', { name: '发布到 GitHub 并开始', exact: true }).click();
await discussionPage.waitForTimeout(1800);
const draftTitle = await discussionPage.locator('input[placeholder="Issue 标题"]').inputValue();
const draftBody = await discussionPage
  .locator('textarea[placeholder="确认后将作为 Issue 正文发布"]')
  .inputValue();
console.log('discussion draft has second round', draftBody.includes('第二轮补充'));
console.log('discussion draft has result', draftBody.includes('Superagent 讨论结论'));
console.log('discussion title', draftTitle.slice(0, 60));
await discussionPage.screenshot({
  path: path.join(outDir, 'review2-discussion-first-preview-light.png'),
});
await discussionPage.fill('input[placeholder="Issue 标题"]', '返修二-手工改过的标题');
await discussionPage.getByRole('button', { name: '返回讨论', exact: true }).click();
await discussionPage.waitForTimeout(500);
await discussionPage.getByRole('button', { name: '发布到 GitHub 并开始', exact: true }).click();
await discussionPage.waitForTimeout(800);
const reopenedTitle = await discussionPage.locator('input[placeholder="Issue 标题"]').inputValue();
console.log('reopened manual title preserved', reopenedTitle === '返修二-手工改过的标题');
await discussionPage.screenshot({
  path: path.join(outDir, 'review2-discussion-manual-reopen-light.png'),
});

console.log(
  'titles',
  issueState().issues.map((issue) => issue.title),
);
console.log('total issues', issueState().issues.length);
await browser.close();
