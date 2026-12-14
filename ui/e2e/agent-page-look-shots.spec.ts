import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { journeyHost, moveTo, WS, type Step } from './journey-fixtures';

/** The agent page's look, tab by tab: 1440 and 390, light and dark (Persian for the main tabs). Evidence only, never in the fixture run:
 * REDESIGN_MATCH=agent-page-look-shots.spec.ts with the redesign config. SHOT_DIR says where the pictures go. Nothing here writes. */
const dir = process.env.SHOT_DIR ?? join(process.cwd(), '../build/agent-page-look');
const agent = `/workspaces/${WS}/agent`;
const ok = { state: 'ok' };
const stamp = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
const row = (id: string, preview: string, over: Record<string, unknown> = {}) => ({ session_id: id, started: stamp(30), last_active: stamp(2),
  channel: 'widget', language: 'en', turns: 4, up: 1, down: 0, flag: 0, visitor: { kind: 'not_signed', id: 'v-3f9a' }, preview, source: 'live', outcome: 'answered',
  unhappy: false, sentiment: 'neutral', reply_ms: 2400, cost_micro: 41_000, tags: [], ...over });
const ROWS = [row('s1', 'Can I return shoes I bought 40 days ago without the receipt?'),
  row('s2', 'My order arrived late, can I send it back?', { outcome: 'handed_off', unhappy: true, down: 1, sentiment: 'negative', last_active: stamp(5) }),
  row('s3', 'Where is my refund for order 18273?', { outcome: 'unfinished', reply_ms: null, cost_micro: null, last_active: stamp(26) }),
  row('t1', 'Do you ship to Canada?', { source: 'test', channel: 'test', visitor: { kind: 'none', id: null }, last_active: stamp(50) })];
const numbers = { period: 'this_week', first_day: '2026-11-23', last_day: '2026-11-29', feedback: true, signals: true, conversations: 25, answered: 22,
  handed_off: 1, not_picked_up: 0, failed: 0, unfinished: 2, asked: 10, resolved: 5, said_no: 1, unconfirmed: 4, thumbs_up: 4, thumbs_down: 1, unsure: 3,
  people: 18, solved: 15, unhappy: 3, negative: 2, replies: 40, reply_p50_ms: 1800, cost_micro: 2_500_000, currency: 'USD', first_word_calls: 0, first_word_p50_ms: null };
const turn = (n: number, question: string, answer: string, over: Record<string, unknown> = {}) => ({ run_id: `run-${n}`, at: stamp(3), state: 'done', question, answer,
  sources: [{ title: 'Return policy', url: 'https://shop.example.com/returns' }], ratings: [], review_state: null, ...over });
const detail = { source: 'live', state: ok, conversation: { session_id: 's1', started: stamp(3), last_active: stamp(2), channel: 'widget', language: 'en',
  visitor: { kind: 'not_signed', id: 'v-3f9a' }, total_turns: 2, truncated: false, source: 'live', turns: [
    turn(1, 'Can I return shoes I bought 40 days ago without the receipt?', 'Returns are accepted within **30 days** of delivery. After 40 days the shop cannot take the shoes back, but you can still ask for a repair.'),
    turn(2, 'Ok, how do I ask for a repair?', 'Write to support with your order number and a photo. A repair takes about a week.', { ratings: [{ rating: 'up', giver: 'customer', at: stamp(2), untrusted_comment: null }] })] } };

async function host(page: Page, step: Step) {
  const state = await journeyHost(page, step);
  await page.route(url => url.pathname === `/api/workspaces/${WS}/purpose`, route => route.fulfill({ json: { workspace_id: WS, confirmed: true,
    understanding: 'Answers return and refund questions for the shop, from its return policy and help pages.', subject_ref: `sha256:${'a'.repeat(64)}`, event_id: 'ev-1' } }));
  await page.route(url => url.pathname.startsWith(`/api/workspaces/${WS}/conversations`), route => {
    const path = new URL(route.request().url()).pathname.slice(`/api/workspaces/${WS}/conversations`.length);
    if (path === '/numbers') return route.fulfill({ json: numbers });
    if (path === '' || path === '/') return route.fulfill({ json: { items: ROWS, next_cursor: null, live: ok, test: ok } });
    if (path === '/live/s1') return route.fulfill({ json: detail });
    return route.fulfill({ status: 404, json: { detail: 'none' } });
  });
  return state;
}

type Scene = { name: string; path: string; step: Step; fa?: boolean; writes?: boolean; ready: (page: Page, phone: boolean) => Promise<void> };
const heading = async (page: Page) => { await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 15_000 }); };
const SCENES: Scene[] = [
  { name: 'talk', path: 'design', step: 'live', fa: true, ready: heading },
  { name: 'try-empty', path: 'try', step: 'built', ready: async page => { await expect(page.getByRole('textbox').first()).toBeVisible({ timeout: 15_000 }); } },
  { name: 'try-answer', path: 'try?try_run=try-1', step: 'built', fa: true, ready: async page => { await expect(page.getByText('You can return shoes within 30 days.').first()).toBeVisible({ timeout: 15_000 }); } },
  { name: 'try-chat', path: 'try', step: 'built', fa: true, writes: true, ready: async page => {
    await page.getByRole('group', { name: 'Starter questions' }).or(page.getByLabel('Starter questions')).getByRole('button').first().click();
    await page.getByRole('button', { name: /^(Send|ارسال)$/ }).click();
    await expect(page.getByText('You can return shoes within 30 days.').first()).toBeVisible({ timeout: 15_000 });
  } },
  { name: 'conversations', path: 'conversations', step: 'live', fa: true, ready: async page => { await expect(page.getByText(ROWS[0].preview).first()).toBeVisible({ timeout: 15_000 }); } },
  { name: 'conversation-open', path: 'conversations', step: 'live', ready: async page => {
    await page.getByText(ROWS[0].preview).first().click();
    await expect(page.getByText('Ok, how do I ask for a repair?')).toBeVisible({ timeout: 15_000 });
  } },
  { name: 'use', path: 'use', step: 'live', ready: heading },
  { name: 'settings', path: 'settings', step: 'live', ready: heading },
  { name: 'advanced-build', path: 'advanced/build', step: 'live', ready: heading },
  { name: 'advanced-activity', path: 'advanced/activity', step: 'live', ready: heading },
];

for (const scene of SCENES) for (const language of scene.fa ? ['en', 'fa'] as const : ['en'] as const) {
  test(`${scene.name} ${language}`, async ({ page }) => {
    test.setTimeout(120_000);
    mkdirSync(dir, { recursive: true });
    const state = await host(page, scene.step);
    await page.addInitScript(lang => localStorage.setItem('agentogami_studio_language', lang), language);
    for (const width of [1440, 390] as const) for (const theme of ['light', 'dark'] as const) {
      moveTo(state, scene.step);
      await page.addInitScript(value => localStorage.setItem('agentogami_theme', value), theme);
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.goto(`${agent}/${scene.path}`);
      await scene.ready(page, width === 390);
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(dir, `${scene.name}-${language}-${width}-${theme}.png`), fullPage: width === 390 });
    }
    if (!scene.writes) expect(state.posts).toEqual([]);
  });
}
