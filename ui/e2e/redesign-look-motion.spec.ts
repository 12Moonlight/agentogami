import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { BUILD_ROW, journeyHost, moveTo, WS, type JourneyState } from './journey-fixtures';

/** Look and motion corrections (2026-12): the seal plays where the person can see it, the phone's decision row leaves room for the
 * card, the Go live glow answers only a Go live that happens while the page is open, and the inbox marks a seal as seen when its row is
 * opened. Fixtures only: the host is answered at the network edge. SHOT_DIR says where the evidence pictures go. */
const design = `/workspaces/${WS}/agent/design`;
const shots = process.env.SHOT_DIR;
const picture = async (page: Page, name: string) => {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`) });
};

/** The journey's build approval with a long card, as a real one is (the plan, the assumptions, the limits). */
function tallBuild() {
  const row = structuredClone(BUILD_ROW);
  const body = JSON.parse(row.description);
  body.card.purpose = 'Answer return questions from the shop website and the return policy. '.repeat(6);
  body.card.assumed = Array.from({ length: 6 }, (_, index) => `The designer assumed rule number ${index + 1} of the shop. `.repeat(3));
  row.description = JSON.stringify(body);
  return row;
}
const seal = (page: Page) => page.locator('.approval-seal');
const sealRuns = (page: Page) => page.evaluate(() => document.getAnimations().map(each => (each as CSSAnimation).animationName)
  .filter(name => name.startsWith('approval-seal')).sort());
const sealFlag = (page: Page, id: string) => page.evaluate(key => sessionStorage.getItem(key), `bm-reveal:seal:${id}`);

async function buildCard(page: Page, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport);
  const state = await journeyHost(page, 'build');
  state.approvals = [tallBuild()];
  await page.goto(design);
  await expect(page.getByRole('button', { name: 'Approve and build' })).toBeVisible({ timeout: 15_000 });
  return state;
}

for (const [width, height] of [[1440, 900], [390, 844]] as const) {
  test(`seal: the build card's envelope plays when it scrolls into view, not while it is far above the screen (${width} wide)`, async ({ page }) => {
    await buildCard(page, { width, height });
    await page.waitForTimeout(600);
    // the card brought its decision row into view, so the envelope at the card's top is above the screen
    const where = await seal(page).evaluate(node => node.getBoundingClientRect().bottom);
    expect(where, 'the envelope is above the screen').toBeLessThan(0);
    expect(await sealRuns(page), 'nothing plays where nobody sees it').toEqual([]);
    expect(await sealFlag(page, 'ap-1'), 'it is not marked as seen').toBeNull();
    await picture(page, `seal-offscreen-${width}`);
    // the person scrolls up to read the card: now it folds and seals, once
    await seal(page).evaluate(node => node.scrollIntoView({ block: 'center' }));
    await expect.poll(() => sealRuns(page)).toEqual(['approval-seal-flap', 'approval-seal-land']);
    expect(await sealFlag(page, 'ap-1')).toBe('1');
    await picture(page, `seal-in-view-${width}`);
  });
}

test('seal: under reduced motion the envelope is shown closed, whether or not it was ever in view', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await buildCard(page, { width: 390, height: 844 });
  expect(await sealRuns(page)).toEqual([]);
  const closed = await page.evaluate(() => {
    const flap = getComputedStyle(document.querySelector('.approval-seal-flap')!), diamond = getComputedStyle(document.querySelector('.approval-seal-diamond')!);
    return { flap: flap.transform, diamond: diamond.opacity };
  });
  expect(closed).toEqual({ flap: 'none', diamond: '1' });
});

test('phone: the sticky decision row leaves most of the screen to the card, and the three decisions stay reachable', async ({ page }) => {
  await buildCard(page, { width: 390, height: 844 });
  await page.waitForTimeout(600);
  const row = await page.locator('.approval-decision').evaluate(node => {
    const box = node.getBoundingClientRect();
    const buttons = [...node.querySelectorAll('button')].map(each => { const r = each.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; });
    return { height: box.height, buttons, vh: innerHeight, vw: innerWidth };
  });
  expect(row.buttons).toHaveLength(3);
  for (const button of row.buttons) {
    expect(button.top).toBeGreaterThanOrEqual(0);
    expect(button.bottom).toBeLessThanOrEqual(row.vh);
    expect(button.left).toBeGreaterThanOrEqual(0);
    expect(button.right).toBeLessThanOrEqual(row.vw);
  }
  expect(row.height, `the row is ${Math.round(row.height)} px of ${row.vh}`).toBeLessThanOrEqual(row.vh * 0.14);
  await picture(page, 'build-card-390');
});

test('desktop: the build card keeps its one primary action', async ({ page }) => {
  await buildCard(page, { width: 1440, height: 900 });
  await page.waitForTimeout(600);
  await expect(page.locator('.approval-decision .ui-button--primary')).toHaveCount(1);
  await picture(page, 'build-card-1440');
});

test('glow: opening a live agent does not play the Go live glow, even when its live read arrives late', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await journeyHost(page, 'live');
  moveTo(state, 'live');
  await page.route(url => url.pathname.endsWith('/designer/live'), async route => { await new Promise(done => setTimeout(done, 700)); await route.fallback(); });
  await page.goto(design);
  const card = page.getByRole('region', { name: 'Go live' });
  await expect(card).toHaveAttribute('data-state', 'live', { timeout: 15_000 });
  await page.waitForTimeout(500);
  await expect(card).not.toHaveAttribute('data-reveal');
  expect(await page.evaluate(() => document.getAnimations().map(each => (each as CSSAnimation).animationName)), 'no glow animation runs').not.toContain('talk-card-reveal');
  await picture(page, 'golive-card-live-1440');
});

test('glow: an agent that goes live while the page is open plays it once', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await journeyHost(page, 'going-live');
  moveTo(state, 'going-live');
  await page.goto(design);
  const card = page.getByRole('region', { name: 'Go live' });
  await expect(card.getByRole('heading', { name: 'Version 1 is going live' })).toBeVisible({ timeout: 15_000 });
  await expect(card).not.toHaveAttribute('data-reveal');
  moveTo(state, 'live');
  await expect(card).toHaveAttribute('data-state', 'live', { timeout: 15_000 });
  await expect(card).toHaveAttribute('data-reveal', 'true');
});

/** The inbox with one build approval waiting (the journey host answers the inbox empty; this one row is added). */
async function inboxWith(page: Page, state: JourneyState) {
  const row = tallBuild();
  await page.route(url => url.pathname === '/api/inbox', route => route.fulfill({ json: { count: 1, approvals: [
    { agent_name: 'Returns helper', workspace_id: WS, approval: row }], questions: [], weekly_alerts: [], comments_to_review: [] } }));
  state.approvals = [row];
}

test('inbox on a phone: the seal is marked as seen when the row is opened, not while the list is showing', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await journeyHost(page, 'quiet');
  await inboxWith(page, state);
  await page.goto('/inbox');
  const row = page.getByRole('list', { name: 'Requests' }).getByRole('button').first();
  await expect(row).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(500);
  expect(await sealFlag(page, 'ap-1'), 'the card is not on screen yet').toBeNull();
  await picture(page, 'inbox-list-390');
  // a reload before opening changes nothing
  await page.reload();
  await expect(row).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(300);
  expect(await sealFlag(page, 'ap-1')).toBeNull();
  await row.click();
  await expect(page.getByRole('button', { name: 'Approve and build' })).toBeVisible();
  await seal(page).evaluate(node => node.scrollIntoView({ block: 'center' }));
  await expect.poll(() => sealRuns(page)).toEqual(['approval-seal-flap', 'approval-seal-land']);
  expect(await sealFlag(page, 'ap-1')).toBe('1');
  await picture(page, 'inbox-row-open-390');
});
