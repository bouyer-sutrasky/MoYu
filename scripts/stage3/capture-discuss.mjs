import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const base = process.argv[2];
const outDir = process.argv[3];
const repositoryId = process.argv[4];
const conversationId = process.argv[5];
mkdirSync(outDir, { recursive: true });
const countFile = '/tmp/moyu-app-demo/state.json';
const readCount = () => {
  try {
    return String(JSON.parse(readFileSync(countFile, 'utf8')).issues.length);
  } catch {
    return '0';
  }
};
const issueCountBefore = readCount();

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  colorScheme: 'light',
  locale: 'zh-CN',
});
const page = await context.newPage();
page.setDefaultTimeout(15000);
await page.goto(base, { waitUntil: 'domcontentloaded' });
await page.fill('#login-name', 'Xero-Blip');
await page.click('button[type="submit"]');
await page.waitForSelector('#main-content');
await page.goto(`${base}/?repo=${repositoryId}&conversation=${conversationId}`, {
  waitUntil: 'domcontentloaded',
});
await page.waitForTimeout(2000);
const publishButton = page.getByRole('button', { name: '发布到 GitHub 并开始', exact: true });
console.log('publish button visible', await publishButton.isVisible());
console.log('issue count unchanged', issueCountBefore === readCount());
await page.screenshot({ path: path.join(outDir, 'after-discuss-private-task-light.png') });
await publishButton.click();
await page.waitForTimeout(2000);
console.log(
  'dialog text',
  (await page.locator('[data-testid=publication-dialog]').innerText())
    .slice(0, 500)
    .replace(/\n/g, ' | '),
);
await page.screenshot({ path: path.join(outDir, 'after-discuss-publish-preview-light.png') });
console.log('issue count after opening preview', readCount());
await browser.close();
