import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { sseStream } from './e2e-b-lib';
import { journeyHost, WS } from './journey-fixtures';

/** Studio redesign slice 12: Home's digest (`GET /api/home/digest`, one call for every live agent) and the weekly card in Talk (the
 * strip's own `numbers?period=last_week`). The host is answered at the network edge. The rules the page keeps: a gap is "Not measured"
 * and never 0, a percentage shows only when the host gave one (from 20 conversations), the digest is one request, a refusal shows
 * nothing, and neither the digest nor the card posts anything. SHOT_DIR receives pictures in both themes, on a phone and in Persian. */
const numbersOf = (over: Record<string, unknown> = {}) => ({ first_day: '2026-11-23', last_day: '2026-11-29', feedback: true, signals: true,
  conversations: 25, answered: 22, handed_off: 1, not_picked_up: 0, failed: 0, unfinished: 0, asked: 10, resolved: 5, said_no: 1, unconfirmed: 4,
  thumbs_up: 4, thumbs_down: 1, unsure: 3, people: 18, solved: 15, unhappy: 3, negative: 2, replies: 40, reply_p50_ms: 1800,
  cost_micro: 2_500_000, currency: 'USD', first_word_calls: 0, first_word_p50_ms: null, ...over });
const ok = { state: 'ok', reason: null, message: null };
const digest = {
  period: 'this_week', first_day: '2026-11-23', last_day: '2026-11-29', pays_in: 'currency', left_out: 1,
  agents: [
    { workspace_id: 'ws_aaaaaaaaaaaa', name: 'Returns helper', state: 'measured', live: ok, numbers: numbersOf(), credits: null, solved_percent: 60 },
    { workspace_id: 'ws_bbbbbbbbbbbb', name: 'Bakery orders', state: 'measured', live: ok, credits: null, solved_percent: null,
      numbers: numbersOf({ conversations: 7, solved: 6, unhappy: 0, unsure: null, reply_p50_ms: null, cost_micro: null, currency: null, replies: 0 }) },
    { workspace_id: 'ws_cccccccccccc', name: 'Slow desk', state: 'not_measured', live: { state: 'unavailable', reason: 'timeout', message: 'x' }, numbers: null },
    { workspace_id: 'ws_dddddddddddd', name: 'Seventh agent', state: 'on_open', live: null, numbers: null },
  ],
};

async function home(page: Page, answer: { status?: number; json: unknown }) {
  const state = await journeyHost(page, 'live');
  const reads = { digest: 0, numbers: 0, agents: 0 };
  await page.route(url => url.pathname === '/api/home', route => { reads.agents++; return route.fallback(); });
  await page.route(url => url.pathname === '/api/home/digest', route => { reads.digest++; return route.fulfill(answer); });
  await page.route(url => url.pathname.endsWith('/conversations/numbers'), route => { reads.numbers++; return route.fulfill({ status: 404, json: { detail: 'none' } }); });
  return { state, reads };
}

test('Home shows every live agent in one call: gaps are Not measured, a share only from the host, the rest open on their own page', async ({ page }) => {
  const { state, reads } = await home(page, { json: digest });
  await page.goto('/');
  const section = page.getByRole('region', { name: 'This week across your live agents' });
  await expect(section).toBeVisible();
  const first = section.getByRole('listitem').nth(0);
  await expect(first).toContainText('Returns helper');
  await expect(first).toContainText('60%');
  await expect(first.getByRole('link', { name: '25' })).toHaveAttribute('href', /\/workspaces\/ws_123456789abc|\/workspaces\/ws_aaaaaaaaaaaa\/agent\/conversations\?outcome=all&from=2026-11-23&to=2026-11-29/);
  await expect(first.getByRole('link', { name: '3' }).first()).toBeVisible();
  const second = section.getByRole('listitem').nth(1);
  await expect(second).not.toContainText('%');                                   // 7 conversations: a count, no share
  await expect(second.getByText('Not measured')).toHaveCount(2);                 // reply time and cost: gaps, never 0
  await expect(second).not.toContainText('0 s');
  await expect(section.getByRole('listitem').nth(2)).toContainText('Not measured right now');
  await expect(section.getByRole('listitem').nth(3)).toContainText('Open this agent to see its numbers');
  await expect(section).toContainText('1 more live agents show their numbers when you open them.');
  // one call for all agents, never one per agent (four agents here); the page may read once more when it settles, and the agent list
  // is read once now that no page mounts before the session answer is in
  expect(reads.numbers).toBe(0);
  expect(reads.agents).toBe(1);
  expect(reads.digest).toBeLessThanOrEqual(2);
  expect(state.posts).toEqual([]);
});

test('a refused or missing digest shows nothing and never blocks the box', async ({ page }) => {
  for (const status of [403, 404, 500]) {
    await home(page, { status, json: { detail: 'no' } });
    await page.goto('/');
    await expect(page.getByRole('textbox', { name: 'Talk to your designer' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'This week across your live agents' })).toHaveCount(0);
  }
  await home(page, { json: { ...digest, agents: [], left_out: 0 } });
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'This week across your live agents' })).toHaveCount(0);
});

const talk = `/workspaces/${WS}/agent/design`;
async function weekly(page: Page, numbers: unknown) {
  const state = await journeyHost(page, 'live');
  await page.route(url => url.pathname.endsWith('/conversations/numbers'), route => {
    const period = new URL(route.request().url()).searchParams.get('period');
    return period === 'last_week' && numbers ? route.fulfill({ json: { period, first_day: '2026-11-16', last_day: '2026-11-22', live: ok,
      numbers, raised_waiting: 0, credits: null, pays_in: 'currency' } }) : route.fulfill({ status: 404, json: { detail: 'none' } });
  });
  return state;
}

test('Talk shows last week as a card for a live agent, from the same numbers; it hides for the week and decides nothing', async ({ page }) => {
  const state = await weekly(page, numbersOf({ first_day: '2026-11-16', last_day: '2026-11-22' }));
  const events = await sseStream(page);
  try {
    await page.goto(talk);
    const card = page.getByRole('region', { name: "Last week's numbers" });
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card).toContainText('Your agent had 25 conversations last week.');
    await expect(card).toContainText('60%');
    await expect(card).toContainText('1.8 s');
    state.posts.length = 0;
    await card.getByRole('button', { name: 'Hide for this week' }).click();
    await expect(card).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('textbox', { name: 'Message your designer' })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('region', { name: "Last week's numbers" })).toHaveCount(0);   // hidden for the week, in this browser
    expect(state.posts).toEqual([]);
  } finally { await events.close(); }
});

test('no weekly card for a week with no conversations, a gap shows Not measured and a small week shows no percentage', async ({ page }) => {
  const events = await sseStream(page);
  try {
    await weekly(page, numbersOf({ conversations: 0, answered: null, people: null, solved: null, unhappy: null, reply_p50_ms: null, cost_micro: null }));
    await page.goto(talk);
    await expect(page.getByRole('textbox', { name: 'Message your designer' })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('region', { name: "Last week's numbers" })).toHaveCount(0);
    await weekly(page, numbersOf({ conversations: 7, solved: 6, reply_p50_ms: null, cost_micro: null, currency: null }));
    await page.goto(talk);
    const card = page.getByRole('region', { name: "Last week's numbers" });
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card).not.toContainText('%');
    await expect(card.getByText('Not measured')).toHaveCount(2);
  } finally { await events.close(); }
});

test('the digest and the weekly card in both themes, on a phone and in Persian', async ({ page }) => {
  test.setTimeout(180_000);
  const dir = process.env.SHOT_DIR;
  if (!dir) test.skip();
  mkdirSync(dir!, { recursive: true });
  await home(page, { json: digest });
  await page.route(url => url.pathname.endsWith('/conversations/numbers'), route => route.fulfill({ json: { period: 'last_week', first_day: '2026-11-16',
    last_day: '2026-11-22', live: ok, numbers: numbersOf({ first_day: '2026-11-16', last_day: '2026-11-22' }), raised_waiting: 0, credits: null, pays_in: 'currency' } }));
  const events = await sseStream(page);
  try {
    for (const theme of ['dark', 'light'] as const) for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.addInitScript(value => { localStorage.setItem('agentogami_theme', value); }, theme);
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height });
      await page.goto('/');
      await expect(page.getByRole('region', { name: 'This week across your live agents' })).toBeVisible();
      await page.screenshot({ path: join(dir!, `digest-home-${width}-${theme}.png`), fullPage: true });
      await page.goto(talk);
      const card = page.getByRole('region', { name: "Last week's numbers" });
      await expect(card).toBeVisible({ timeout: 15_000 });
      await card.screenshot({ path: join(dir!, `digest-weekly-${width}-${theme}.png`) });
    }
    await page.addInitScript(() => { localStorage.setItem('agentogami_studio_language', 'fa'); localStorage.setItem('agentogami_theme', 'dark'); });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await expect(page.getByRole('region', { name: 'این هفته در میان دستیارهای فعال شما' })).toBeVisible();
    await page.screenshot({ path: join(dir!, 'digest-home-1440-fa.png'), fullPage: true });
    await page.goto(talk);
    await expect(page.getByRole('region', { name: 'آمار هفتهٔ گذشته' })).toBeVisible({ timeout: 15_000 });
    await page.getByRole('region', { name: 'آمار هفتهٔ گذشته' }).screenshot({ path: join(dir!, 'digest-weekly-1440-fa.png') });
  } finally { await events.close(); }
});
