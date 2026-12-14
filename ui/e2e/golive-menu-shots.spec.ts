import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { journeyHost, moveTo, WS, type Step } from './journey-fixtures';

/** The header's Go live and its menu, the side sheet without its old Use your agent tab, the tabs in an agent's life order and the calm
 * empty states: 1440 and 390, light and dark, English and Persian. Evidence only, never in the fixture run:
 * REDESIGN_MATCH=golive-menu-shots.spec.ts with the redesign config. SHOT_DIR says where the pictures go. Nothing here writes. */
const dir = process.env.SHOT_DIR ?? join(process.cwd(), '../build/golive-menu-shots');
const agent = `/workspaces/${WS}/agent`;
const heading = async (page: Page) => { await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 15_000 }); };
const openMenu = async (page: Page) => {
  await heading(page);
  await page.locator('header.agent-page-heading .golive-trigger').click();
  await expect(page.getByRole('dialog').first()).toBeVisible();
};

type Scene = { name: string; path: string; step: Step; fa?: boolean; phoneFull?: boolean; ready: (page: Page) => Promise<void>; setup?: (page: Page) => Promise<void> };
const SCENES: Scene[] = [
  { name: 'header-nothing-built', path: 'settings', step: 'quiet', ready: heading },
  { name: 'header-built', path: 'settings', step: 'built', fa: true, ready: heading },
  { name: 'menu-before-live', path: 'settings', step: 'built', fa: true, ready: openMenu },
  { name: 'menu-live', path: 'use', step: 'live', fa: true, ready: openMenu },
  { name: 'menu-newer-waiting', path: 'conversations', step: 'new-version', ready: openMenu },
  { name: 'talk-sheet', path: 'design', step: 'built', fa: true, ready: async page => {
    await expect(page.getByText('Help my customers with return questions from my shop website.')).toBeVisible({ timeout: 15_000 });
  } },
  { name: 'empty-user-chats', path: 'conversations', step: 'live', fa: true, phoneFull: true, ready: async page => {
    await expect(page.locator('.ui-empty').first()).toBeVisible({ timeout: 15_000 });
  }, setup: async page => {
    await page.route(url => url.pathname.startsWith(`/api/workspaces/${WS}/conversations`), route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/numbers')) return route.fulfill({ status: 404, json: { detail: 'none' } });
      return route.fulfill({ json: { items: [], next_cursor: null, live: { state: 'ok' }, test: { state: 'ok' } } });
    });
  } },
];

for (const scene of SCENES) for (const language of scene.fa ? ['en', 'fa'] as const : ['en'] as const) {
  test(`${scene.name} ${language}`, async ({ page }) => {
    test.setTimeout(120_000);
    mkdirSync(dir, { recursive: true });
    const state = await journeyHost(page, scene.step);
    await scene.setup?.(page);
    await page.addInitScript(lang => localStorage.setItem('agentogami_studio_language', lang), language);
    for (const width of [1440, 390] as const) for (const theme of ['light', 'dark'] as const) {
      moveTo(state, scene.step);
      await page.addInitScript(value => localStorage.setItem('agentogami_theme', value), theme);
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.goto(`${agent}/${scene.path}`);
      await scene.ready(page);
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(dir, `${scene.name}-${language}-${width}-${theme}.png`), fullPage: width === 390 && scene.phoneFull === true });
    }
    expect(state.posts).toEqual([]);
  });
}

/** The Inbox and the agents list with nothing in them: one calm action each. */
for (const [name, path, setup] of [
  ['empty-inbox', '/inbox', async (_page: Page) => undefined],
  ['empty-agents', '/agents', async (page: Page) => { await page.route(url => url.pathname === '/api/home', route => route.fulfill({ json: { agents: [] } })); }],
] as const) for (const language of ['en', 'fa'] as const) test(`${name} ${language}`, async ({ page }) => {
  test.setTimeout(120_000);
  mkdirSync(dir, { recursive: true });
  const state = await journeyHost(page, 'quiet');
  await setup(page);
  await page.addInitScript(lang => localStorage.setItem('agentogami_studio_language', lang), language);
  for (const width of [1440, 390] as const) for (const theme of ['light', 'dark'] as const) {
    await page.addInitScript(value => localStorage.setItem('agentogami_theme', value), theme);
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto(path);
    await expect(page.locator('.ui-empty').first()).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(dir, `${name}-${language}-${width}-${theme}.png`) });
  }
  expect(state.posts).toEqual([]);
});
