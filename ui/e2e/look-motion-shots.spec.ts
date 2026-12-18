import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { BUILD_ROW, journeyHost, moveTo, WS, type JourneyState } from './journey-fixtures';

/** Evidence only, never in the fixture run: before and after pictures of the look and motion corrections, 1440 and 390 wide.
 * REDESIGN_MATCH=look-motion-shots.spec.ts SHOT_DIR=<folder> with the redesign config. Nothing here asserts the corrections. */
const dir = process.env.SHOT_DIR;
test.skip(!dir, 'SHOT_DIR says where the pictures go');
const agent = `/workspaces/${WS}/agent`;
const stamp = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
const SIZES = [[1440, 900], [390, 844]] as const;
const ok = { state: 'ok' };

function tallBuild() {
  const row = structuredClone(BUILD_ROW);
  const body = JSON.parse(row.description);
  body.card.purpose = 'Answer return questions from the shop website and the return policy. '.repeat(6);
  body.card.assumed = Array.from({ length: 6 }, (_, index) => `The designer assumed rule number ${index + 1} of the shop. `.repeat(3));
  row.description = JSON.stringify(body);
  return row;
}
const shot = (page: Page, name: string, width: number) => page.screenshot({ path: join(dir!, `${name}-${width}.png`) });

test('build card: where the page lands when it opens, and the envelope once scrolled into view', async ({ page }) => {
  mkdirSync(dir!, { recursive: true });
  for (const [width, height] of SIZES) {
    await page.setViewportSize({ width, height });
    const state = await journeyHost(page, 'build');
    state.approvals = [tallBuild()];
    await page.goto(`${agent}/design`);
    await expect(page.getByRole('button', { name: 'Approve and build' })).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(700);
    await shot(page, 'build-card-opened', width);
    // the pictures of the envelope itself: the flap half way, then sealed
    await page.locator('.approval-seal').evaluate(node => node.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(140);
    await shot(page, 'build-card-envelope-folding', width);
    await page.waitForTimeout(700);
    await shot(page, 'build-card-envelope-sealed', width);
    await page.evaluate(() => sessionStorage.clear());
  }
});

test('Talk to Brain of a live agent, a moment after the page opens', async ({ page }) => {
  mkdirSync(dir!, { recursive: true });
  for (const [width, height] of SIZES) {
    await page.setViewportSize({ width, height });
    const state = await journeyHost(page, 'live');
    moveTo(state, 'live');
    await page.goto(`${agent}/design`);
    await expect(page.getByRole('region', { name: 'Go live' })).toHaveAttribute('data-state', 'live', { timeout: 15_000 });
    await page.waitForTimeout(250);
    await shot(page, 'golive-live-250ms-after-open', width);
  }
});

const row = (id: string, preview: string) => ({ session_id: id, started: stamp(30), last_active: stamp(2), channel: 'widget', language: 'en', turns: 2, up: 0, down: 1, flag: 0,
  visitor: { kind: 'not_signed', id: 'v-3f9a' }, preview, source: 'live', outcome: 'answered', unhappy: false, sentiment: 'neutral', reply_ms: 2400, cost_micro: 41_000, tags: [] });
const turn = (n: number, question: string, answer: string, over: Record<string, unknown> = {}) => ({ run_id: `run-${n}`, at: stamp(3), state: 'done', question, answer, sources: [], ratings: [], review_state: null, ...over });
const detail = { source: 'live', state: ok, conversation: { session_id: 's1', started: stamp(3), last_active: stamp(2), channel: 'widget', language: 'en',
  visitor: { kind: 'not_signed', id: 'v-3f9a' }, total_turns: 2, truncated: false, source: 'live', turns: [
    turn(1, 'Can I return shoes I bought 40 days ago?', 'Returns are accepted within 30 days of delivery.', { ratings: [{ rating: 'down', giver: 'customer', at: stamp(2), untrusted_comment: null }] }),
    turn(2, 'Ok, how do I ask for a repair?', 'Write to support with your order number and a photo.')] } };

test('User Chats: an open conversation with its Teach the agent button, next to Ask the brain and Live', async ({ page }) => {
  mkdirSync(dir!, { recursive: true });
  for (const [width, height] of SIZES) {
    await page.setViewportSize({ width, height });
    const state = await journeyHost(page, 'live');
    moveTo(state, 'live');
    await page.route(url => url.pathname.startsWith(`/api/workspaces/${WS}/conversations`), route => {
      const path = new URL(route.request().url()).pathname.slice(`/api/workspaces/${WS}/conversations`.length);
      if (path === '/numbers') return route.fulfill({ status: 404, json: { detail: 'none' } });
      if (path === '' || path === '/') return route.fulfill({ json: { items: [row('s1', 'Can I return shoes I bought 40 days ago?')], next_cursor: null, live: ok, test: ok } });
      if (path === '/live/s1') return route.fulfill({ json: detail });
      return route.fulfill({ status: 404, json: { detail: 'none' } });
    });
    await page.goto(`${agent}/conversations`);
    await page.getByText('Can I return shoes I bought 40 days ago?').first().click();
    await expect(page.getByRole('button', { name: 'Teach the agent', exact: true })).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(500);
    await shot(page, 'user-chats-teach', width);
  }
});

test('Inbox: the list, and the opened build request (phone: the row replaces the list)', async ({ page }) => {
  mkdirSync(dir!, { recursive: true });
  for (const [width, height] of SIZES) {
    await page.setViewportSize({ width, height });
    const state: JourneyState = await journeyHost(page, 'quiet');
    const approval = tallBuild();
    await page.route(url => url.pathname === '/api/inbox', route => route.fulfill({ json: { count: 1, approvals: [
      { agent_name: 'Returns helper', workspace_id: WS, approval }], questions: [], weekly_alerts: [], comments_to_review: [] } }));
    state.approvals = [approval];
    await page.goto('/inbox');
    const list = page.getByRole('list', { name: 'Requests' });
    await expect(list.getByRole('button').first()).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(400);
    await shot(page, 'inbox-list', width);
    await page.reload();                       // a reload before the row is opened (what the person did on a phone)
    await expect(list.getByRole('button').first()).toBeVisible({ timeout: 15_000 });
    await list.getByRole('button').first().click();
    await expect(page.getByRole('button', { name: 'Approve and build' })).toBeVisible();
    await page.locator('.approval-seal').evaluate(node => node.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(200);
    await shot(page, 'inbox-row-opened-envelope', width);
    await page.evaluate(() => sessionStorage.clear());
  }
});

