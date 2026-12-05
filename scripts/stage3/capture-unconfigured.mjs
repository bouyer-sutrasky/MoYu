import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const base = process.argv[2];
const outDir = process.argv[3];
mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  colorScheme: 'light',
  locale: 'zh-CN',
});
const page = await context.newPage();
page.setDefaultTimeout(20000);
await page.goto(base, { waitUntil: 'domcontentloaded' });
await page.fill('#login-name', 'Xero-Blip');
await page.click('button[type="submit"]');
await page.waitForSelector('#main-content');
await page.waitForTimeout(1200);
await page.locator('button[role=tab]', { hasText: 'Work' }).first().click();
await page.waitForTimeout(2500);
await page.screenshot({ path: path.join(outDir, 'after-publisher-unconfigured-home-light.png') });
const visibleBanner = page.locator('body').getByText('发布身份待配置');
console.log('banner count', await visibleBanner.count());
console.log(
  'publish disabled',
  await page.locator('button', { hasText: '提 Issue 并开始' }).first().isDisabled(),
);
await page.locator('button', { hasText: '新建会话' }).first().click();
await page.waitForTimeout(900);
await page.screenshot({ path: path.join(outDir, 'after-publisher-unconfigured-panel-light.png') });
console.log(
  'hint count',
  await page.locator('body').getByText('等待管理员配置机器人安装身份后才能发布。').count(),
);
await browser.close();
