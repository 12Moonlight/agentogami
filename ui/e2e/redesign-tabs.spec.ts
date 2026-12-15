import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { journeyHost, moveTo, WS } from './journey-fixtures';

/** Studio redesign slice 5: three destinations, Talk, Conversations and Settings; everything technical behind the one Advanced link
 * at the bottom of Settings, for everyone; every older address opens where its content went, with its query kept. */
const root = `/workspaces/${WS}/agent/`;
const row = (page: Page) => page.getByRole('navigation', { name: 'Agent tabs', exact: true });
const ready = (page: Page) => expect(page.getByRole('heading', { level: 1 })).toHaveText('Returns helper', { timeout: 15_000 });

test('four tabs in the order of an agent\'s life: Talk to Brain, Use your agent, User Chats, Settings, and no More menu', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  await page.goto(`${root}design`);
  await ready(page);
  await expect(row(page).getByRole('link')).toHaveText(['Talk to Brain', 'Use your agent', 'User Chats', 'Settings']);
  await expect(page.locator('.agent-tabs-more-button')).toHaveCount(0);
  await expect(row(page).getByRole('link', { name: 'Talk to Brain' })).toHaveAttribute('aria-current', 'page');
  expect(state.posts).toEqual([]);
});

test('every older address opens where its content went, and keeps its query', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  const cases: [string, RegExp][] = [
    ['talk', /\/agent\/design$/], ['try?run=r9', /\/agent\/try\?run=r9$/], ['numbers?outcome=answered', /\/agent\/conversations\?outcome=answered$/],
    ['live', /\/agent\/use$/], ['knowledge', /\/agent\/settings$/], ['versions', /\/agent\/settings$/],
    ['quality', /\/agent\/advanced\/tests$/], ['tools', /\/agent\/advanced\/tools$/], ['files', /\/agent\/advanced\/files$/],
    ['checks', /\/agent\/advanced\/checks$/], ['activity', /\/agent\/advanced\/activity$/], ['advanced', /\/agent\/advanced\/build$/],
    ['nothing-here', /\/agent\/design$/],
  ];
  for (const [old, now] of cases) {
    await page.goto(`${root}${old}`);
    await expect(page, old).toHaveURL(now);
  }
  for (const [old, now] of [[`/workspaces/${WS}/studio`, /\/agent\/design$/], [`/workspaces/${WS}/operate/evaluation`, /\/agent\/advanced\/tests$/],
    [`/workspaces/${WS}/operate/changes`, /\/agent\/settings$/], [`/workspaces/${WS}`, /\/agent\/design$/]] as const) {
    await page.goto(old);
    await expect(page, old).toHaveURL(now);
  }
  expect(state.posts).toEqual([]);
});

test('the try card opens the try console on its own page, which is not a tab', async ({ page }) => {
  const state = await journeyHost(page, 'built');
  await page.goto(`${root}design`);
  const card = page.getByRole('region', { name: 'Try it', exact: true });
  await card.getByRole('link', { name: 'Open on its own page', exact: true }).click();
  await expect(page).toHaveURL(/\/agent\/try$/);
  await expect(page.getByRole('heading', { name: 'Try & runs', level: 2 })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message your agent' })).toHaveCount(1);
  await expect(row(page).getByRole('link')).toHaveText(['Talk to Brain', 'Use your agent', 'User Chats', 'Settings']);
  // The try belongs to Talk to Brain: that tab stays marked as the section (aria-current="true"), never as this page, and the breadcrumb says
  // where the person is, Talk to Brain › Try & runs, with a way back (QA walk 2026-12-14: "Talk to Brain" looked like the open page).
  await expect(row(page).getByRole('link', { name: 'Talk to Brain' })).toHaveAttribute('aria-current', 'true');
  await expect(row(page).locator('[aria-current="page"]')).toHaveCount(0);
  const crumbs = page.getByRole('navigation', { name: 'Breadcrumb', exact: true });
  await expect(crumbs.getByRole('listitem')).toHaveText(['Agents', 'Returns helper', 'Talk to Brain', 'Try & runs']);
  await expect(crumbs.getByRole('link', { name: 'Talk to Brain', exact: true })).toHaveAttribute('href', `${root}design`);
  await expect(crumbs.locator('[aria-current="page"]')).toHaveText('Try & runs');
  expect(state.posts).toEqual([]);
});

test('Settings in plain words: three blocks and a line to Use your agent, Delete, and the one Advanced link at the bottom', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  await page.goto(`${root}settings`);
  await ready(page);
  await expect(page.getByRole('heading', { name: 'Settings', level: 2 })).toBeVisible();
  for (const block of ['What it knows and can reach', 'Versions', 'Run it yourself'])
    await expect(page.getByRole('region', { name: block, exact: true }), block).toBeVisible();
  // the ways to reach the agent are the Use your agent tab: Settings keeps one line that links to it
  await expect(page.getByRole('region', { name: 'Where people reach it' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Open Use your agent' })).toHaveAttribute('href', `${root}use`);
  const advanced = page.getByRole('link', { name: 'Advanced', exact: true });
  await expect(advanced).toBeVisible();
  // nothing technical before the Advanced link: no webhooks, no API keys, no manual key form, no ID
  for (const word of ['Webhooks', 'OpenAI', 'Credential kind', 'Copy ID']) await expect(page.locator('.agent-settings').getByText(word, { exact: false })).toHaveCount(0);
  await advanced.click();
  await expect(page).toHaveURL(/\/agent\/advanced\/build$/);
  expect(state.posts).toEqual([]);
});

test('Advanced: every section opens from its menu; inside a Persian page a section keeps its screen\'s language', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  const state = await journeyHost(page, 'built');
  await page.route(url => url.pathname.endsWith('/project'), route => route.fulfill({ status: 404, json: { error: 'No project files yet' } }));   // Files reads it
  await page.goto(`${root}advanced/files`);
  const nav = page.getByRole('navigation', { name: 'Advanced sections' });
  await expect(nav.getByRole('link')).toHaveText(['سابقهٔ ساخت', 'آزمون‌ها', 'ابزارها', 'فایل‌ها', 'بررسی‌ها', 'فعالیت', 'برای توسعه‌دهندگان', 'وب‌هوک‌ها', 'تنظیمات بازخورد', 'کلید دستی']);
  // the menu and the section titles are Persian; the bodies of Files and Activity stay English and left to right (05.57)
  await expect(page.locator('.agent-advanced-tab')).toHaveAttribute('dir', 'ltr');
  await expect(nav.getByRole('link', { name: 'فایل‌ها', exact: true })).not.toHaveAttribute('lang', 'en');
  await expect(page.locator('.agent-advanced-tab').getByRole('heading', { level: 2 }).first()).toHaveText('فایل‌ها');
  await expect(page.locator('.agent-advanced-tab').getByRole('heading', { level: 2 }).first()).toHaveAttribute('dir', 'rtl');
  for (const name of ['آزمون‌ها', 'ابزارها', 'بررسی‌ها', 'وب‌هوک‌ها', 'کلید دستی', 'سابقهٔ ساخت']) {
    await nav.getByRole('link', { name, exact: true }).click();
    await expect(page.getByRole('heading', { name, level: 2, exact: true })).toBeVisible();
    await expect(nav.getByRole('link', { name, exact: true })).toHaveAttribute('aria-current', 'page');
  }
  await expect(page.locator('.agent-advanced-tab')).toHaveCount(0);   // a translated section reads right to left with the page
  // the build record informs: no decision button on it
  await expect(page.getByRole('region', { name: 'Review your agent' }).getByRole('button', { name: /Approve|Go live/ })).toHaveCount(0);
  expect(state.posts).toEqual([]);
});

test('the four tabs fit a phone, and Settings and Advanced in both themes', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  await page.setViewportSize({ width: 390, height: 844 });
  for (const path of ['design', 'conversations', 'use', 'settings', 'advanced/build']) {
    await page.goto(`${root}${path}`);
    await ready(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${path}: no sideways scroll`).toBe(true);
  }
  await expect(row(page).getByRole('link')).toHaveCount(4);
  for (const link of await row(page).getByRole('link').all()) {
    const box = (await link.boundingBox())!;
    expect(box.x >= 0 && box.x + box.width <= 390, 'each tab is on the screen').toBe(true);
  }
  const dir = process.env.SHOT_DIR;
  if (!dir) return;
  test.setTimeout(180_000);   // twenty screenshots
  mkdirSync(dir, { recursive: true });
  for (const theme of ['dark', 'light'] as const) for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await page.addInitScript(value => { localStorage.setItem('agentogami_theme', value); }, theme);
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width, height });
    for (const path of ['design', 'try', 'settings', 'advanced/build', 'advanced/tests']) {
      moveTo(state, 'live');
      await page.goto(`${root}${path}`);
      await ready(page);
      await page.waitForTimeout(800);
      await page.screenshot({ path: join(dir, `tabs-${path.replace('/', '-')}-${width}-${theme}.png`), fullPage: width === 390 });
    }
  }
});
