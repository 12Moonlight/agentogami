import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { journeyHost, moveTo, WS, type JourneyState, type Step } from './journey-fixtures';

/** Evidence only, never in the fixture run (REDESIGN_MATCH=golive-slot-shots.spec.ts with the redesign config; SHOT_DIR says where the
 * pictures go): the Go live menu and card when the plan's live agent is used by another agent, the agent page header on a phone with a long
 * name, the Go live bottom sheet's tiles, and the Stop confirmation on Use your agent. 1440 and 390, light and dark. Nothing here writes. */
const dir = process.env.SHOT_DIR ?? join(process.cwd(), '../build/golive-slot-shots');
const agent = `/workspaces/${WS}/agent`;
const NAME = 'Bakery Customer Assistant';
const trigger = (page: Page) => page.locator('header.agent-page-heading .golive-trigger');
const heading = async (page: Page) => { await expect(page.getByRole('heading', { level: 1 }).first()).toHaveText(NAME, { timeout: 15_000 }); };

async function account(page: Page, state: JourneyState, full: boolean) {
  const features = { live_agents: 1 };
  const catalog = { project: 'agentogami', currency: 'usd', unit: 'credits', free_plan: 'free', credits: { name: 'Credits', packs: [], expire_after_days: null, require_subscription: false },
    plans: [{ key: 'free', name: 'Free', rank: 0, allowance: 1000, features, prices: {}, trial_days: null, description: null }] };
  await page.route('**/api/billing/plans', route => route.fulfill({ json: catalog }));
  await page.route('**/api/billing/status', route => route.fulfill({ json: { account_id: 'acct-1', plan: catalog.plans[0], subscription: null,
    allowance: { plan: 'free', total: 1000, used: 0, remaining: 1000, window_start: null, resets_at: null, suspended: false }, credits: 0, held: 0, available: 1000,
    unit: 'credits', features, next_credit_expiry: null, trial_available: false } }));
  await page.route('**/api/billing/live-slots', route => route.fulfill({ json: { allowed: 1 } }));   // the host's own Go live check
  await page.route('**/api/home', route => route.fulfill({ json: { agents: [
    { workspace_id: WS, name: NAME, status: state.step === 'live' ? 'live' : 'ready', version: 1, spend: null },
    ...(full ? [{ workspace_id: 'ws_0ffice0000001', name: 'Office assistant', status: 'live', version: 1, spend: null }] : [])] } }));
  await page.route(url => url.pathname.endsWith(`/${WS}/status`), route => route.fulfill({ json: { workspace_id: WS, client_agent_id: 'agent-1', name: NAME } }));
  await page.route(url => url.pathname.endsWith('/conversations/numbers'), route => route.fulfill({ json: { period: 'this_week', first_day: '2026-12-08',
    last_day: '2026-12-14', live: { state: 'ok' }, raised_waiting: 0, numbers: { first_day: '2026-12-08', last_day: '2026-12-14', feedback: true, signals: true,
      conversations: 1, unhappy: 0, first_word_calls: 1, first_word_p50_ms: 1800 } } }));
}

type Scene = { name: string; step: Step; path: string; full: boolean; widths?: (1440 | 390)[]; ready: (page: Page) => Promise<void>; linkOn?: boolean };
const SCENES: Scene[] = [
  { name: 'menu-slot-full', step: 'built', path: 'settings', full: true, ready: async page => {
    await heading(page); await trigger(page).click();
    await expect(page.getByRole('dialog', { name: 'Go live' })).toContainText('Office assistant is using it');
  } },
  { name: 'card-slot-full', step: 'built', path: 'design?sheet=tests', full: true, widths: [1440], ready: async page => {
    const card = page.locator('#origami-sheet').getByRole('region', { name: 'Go live' });
    await expect(card).toContainText('Office assistant is using it', { timeout: 15_000 });
    await card.scrollIntoViewIfNeeded();
  } },
  { name: 'menu-slot-free', step: 'built', path: 'settings', full: false, ready: async page => {
    await heading(page); await trigger(page).click();
    await expect(page.getByRole('dialog', { name: 'Go live' }).getByRole('button', { name: 'Approve and go live' })).toBeVisible();
  } },
  { name: 'header-live', step: 'live', path: 'use', full: false, widths: [390], linkOn: true, ready: async page => {
    await heading(page); await expect(page.getByRole('link', { name: 'Talk to your agent' })).toBeVisible();
  } },
  { name: 'menu-live', step: 'live', path: 'use', full: false, widths: [390], ready: async page => {
    await heading(page); await trigger(page).click();
    await expect(page.getByRole('dialog', { name: 'Go live' }).getByRole('link', { name: 'MCP' })).toBeVisible();
  } },
  { name: 'use-stop-confirm', step: 'live', path: 'use', full: false, ready: async page => {
    await heading(page);
    await page.getByRole('button', { name: 'Stop the agent', exact: true }).first().click();
    await expect(page.getByRole('dialog', { name: 'Stop the agent?' })).toBeVisible();
  } },
];

for (const scene of SCENES) test(scene.name, async ({ page }) => {
  test.setTimeout(120_000);
  mkdirSync(dir, { recursive: true });
  const state = await journeyHost(page, scene.step);
  await account(page, state, scene.full);
  for (const width of scene.widths ?? [1440, 390] as const) for (const theme of ['light', 'dark'] as const) {
    moveTo(state, scene.step);
    if (scene.linkOn) state.live = { ...state.live, public_link: 'on' };
    await page.addInitScript(value => localStorage.setItem('agentogami_theme', value), theme);
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto(`${agent}/${scene.path}`);
    await scene.ready(page);
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(dir, `${scene.name}-${width}-${theme}.png`) });
  }
  expect(state.posts).toEqual([]);
});
