import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const base = process.argv[2];
const outDir = process.argv[3];
const variant = process.argv[4]; // before | after
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  colorScheme: 'light',
  locale: 'zh-CN',
});
const page = await context.newPage();
page.setDefaultTimeout(15000);
const log = (step) => console.log(`[after-capture] ${step}`);
page.on('pageerror', (error) => console.error('pageerror', error.message));
log('goto');
await page.goto(base, { waitUntil: 'domcontentloaded' });
await page.fill('#login-name', 'Xero-Blip');
await page.click('button[type="submit"]');
await page.waitForSelector('#main-content', { timeout: 15000 });
await page.getByRole('tab', { name: 'Work' }).click({ timeout: 15000 });
log('work ready');
await page.waitForTimeout(1500);

const shot = async (name) => {
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(outDir, `${variant}-${name}-light.png`) });
};
await shot('workbench');
log('workbench shot');

const entry = variant === 'after' ? '提 Issue 并开始' : '新建任务';
const entryButton = page.locator('button', { hasText: entry }).first();
await entryButton.waitFor({ state: 'visible', timeout: 20000 });
await entryButton.click({ timeout: 20000 });
await page.waitForTimeout(800);
await shot('new-task');
log('new task shot');

if (variant === 'after') {
  await page.fill('input[placeholder="将作为 Issue 标题"]', '登录页在失败后丢失输入焦点');
  await page.fill(
    'textarea[placeholder="将作为 Issue 正文；确认预览时可逐字修改"]',
    '签名失败后，焦点跳到浏览器工具栏而不是账号名输入框。请让焦点留在输入框并显示可读错误。',
  );
  await page.getByRole('button', { name: '预览并发布', exact: true }).click();
  await page.waitForTimeout(900);
  log('preview filled');
  await page.screenshot({
    path: path.join(outDir, `${variant}-publish-preview-light.png`),
  });
  log('preview shot');
  await page.getByRole('button', { name: '发布到 GitHub 并开始', exact: true }).click();
  log('publish clicked');
  await page.waitForTimeout(3500);
  await page.screenshot({
    path: path.join(outDir, `${variant}-published-light.png`),
  });
}

// Mobile home
const mobile = await browser.newContext({
  viewport: { width: 390, height: 844 },
  colorScheme: 'light',
  locale: 'zh-CN',
  isMobile: true,
});
const mpage = await mobile.newPage();
mpage.setDefaultTimeout(15000);
await mpage.goto(base, { waitUntil: 'domcontentloaded' });
await mpage.fill('#login-name', 'IceLindesy666');
await mpage.click('button[type="submit"]');
await mpage.waitForSelector('#main-content', { timeout: 15000 });
const mobileMenu = mpage.getByRole('button', { name: '打开导航' });
if (await mobileMenu.count()) await mobileMenu.click();
for (let attempt = 0; attempt < 5; attempt += 1) {
  await mpage.locator('button[role=tab]', { hasText: 'Work' }).first().click({ timeout: 15000 });
  await mpage.waitForTimeout(900);
  if (await mpage.locator('[data-testid=new-published-task]').isVisible()) break;
}
await mpage.screenshot({
  path: path.join(outDir, `${variant}-workbench-mobile-light.png`),
});
const mobileEntry = mpage.locator('button', { hasText: entry }).first();
await mobileEntry.waitFor({ state: 'visible', timeout: 20000 });
await mobileEntry.click({ timeout: 20000 });
await mpage.waitForTimeout(800);
await mpage.screenshot({
  path: path.join(outDir, `${variant}-new-task-mobile-light.png`),
});

// Desktop dark preview
const dark = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  colorScheme: 'dark',
  locale: 'zh-CN',
});
const dpage = await dark.newPage();
dpage.setDefaultTimeout(15000);
await dpage.goto(base, { waitUntil: 'domcontentloaded' });
await dpage.fill('#login-name', 'Rikkanary');
await dpage.click('button[type="submit"]');
await dpage.waitForSelector('#main-content', { timeout: 15000 });
await dpage.waitForTimeout(800);
for (let attempt = 0; attempt < 5; attempt += 1) {
  await dpage.locator('button[role=tab]', { hasText: 'Work' }).first().click({ timeout: 15000 });
  await dpage.waitForTimeout(900);
  if (await dpage.locator('[data-testid=new-published-task]').isVisible()) break;
}
await dpage.screenshot({
  path: path.join(outDir, `${variant}-workbench-dark.png`),
});
if (variant === 'after') {
  await dpage.getByRole('button', { name: '提 Issue 并开始', exact: true }).first().click();
  await dpage.waitForTimeout(700);
  await dpage.fill('input[placeholder="将作为 Issue 标题"]', '设置页增加发布目标说明');
  await dpage.fill(
    'textarea[placeholder="将作为 Issue 正文；确认预览时可逐字修改"]',
    '请在发布预览中显示组织与仓库，并说明私人讨论不会进入 Issue。',
  );
  await dpage.getByRole('button', { name: '预览并发布', exact: true }).click();
  await dpage.waitForTimeout(900);
  await dpage.screenshot({
    path: path.join(outDir, `${variant}-publish-preview-dark.png`),
  });
}

await browser.close();
console.log('captured', variant, outDir);
