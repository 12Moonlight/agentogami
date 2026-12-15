import { expect, test, type Page } from '@playwright/test';
import { sseStream } from './e2e-b-lib';
import { journeyHost, liveView, moveTo, WS, type JourneyState, type Step } from './journey-fixtures';

/** The agent page header's one Go live, on every tab: its label follows the true state, its menu says what is live, what is built and
 * the one next click, then what going live gives. Opening it posts nothing; its click is the Go live card's own action (the same requests,
 * bound to the same version), and the page never shows two primary go-live buttons. The side sheet keeps Live preview, Tests and Knowledge. */
const agent = `/workspaces/${WS}/agent`;
const trigger = (page: Page) => page.locator('header.agent-page-heading .golive-trigger');
const menu = (page: Page) => page.getByRole('dialog', { name: 'Go live' });
const strip = (page: Page) => page.getByRole('region', { name: 'Where things stand' });
const decisions = (state: JourneyState) => state.posts.filter(post => /\/designer\/(review\/approval|deliver)$/.test(post.path))
  // the request's own identity is new in each browser session; what it asks for is the path, the version hash and the consent it carries
  .map(post => ({ path: post.path, body: Object.fromEntries(Object.entries(post.body).filter(([key]) => key !== 'request_id')) }));

async function open(page: Page, state: JourneyState, step: Step, tab = 'design') {
  moveTo(state, step);
  await page.goto(`${agent}/${tab}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Returns helper', { timeout: 15_000 });
}

test('the header says Go live, Go live with version N or Live, on every tab, and has none while nothing is built', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await journeyHost(page, 'quiet');
  const events = await sseStream(page);
  try {
    const cases: [Step, string, 'primary' | 'live' | 'quiet' | 'none'][] = [
      ['quiet', '', 'none'], ['built', 'Go live', 'primary'], ['testing', 'Go live', 'primary'],
      ['going-live', 'Going live', 'quiet'], ['live', 'Live', 'live'], ['new-version', 'Go live with version 2', 'primary']];
    for (const [step, label, tone] of cases) for (const tab of ['design', 'use', 'conversations', 'settings']) {
      await open(page, state, step, tab);
      if (tone === 'none') {
        // nothing is built: no go-live control, and the strip under the name says why
        await expect(strip(page).locator('.status-strip-line')).toContainText('nothing is built yet');
        await expect(trigger(page)).toHaveCount(0);
      } else {
        await expect(trigger(page), `${step} on ${tab}`).toHaveAccessibleName(label);
        await expect(trigger(page)).toHaveAttribute('aria-expanded', 'false');
        if (tone === 'primary') await expect(trigger(page)).toHaveClass(/ui-button--primary/);
        else await expect(trigger(page)).not.toHaveClass(/ui-button--primary/);
        if (tone === 'live') await expect(trigger(page)).toHaveClass(/golive-trigger--live/);
      }
    }
    expect(state.posts).toEqual([]);
  } finally { await events.close(); }
});

test('opening the menu posts nothing; it says what is live, what is built and the next click; Esc closes it and the focus comes back', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await journeyHost(page, 'built');
  await open(page, state, 'built', 'settings');
  state.posts.length = 0;
  await trigger(page).click();
  await expect(trigger(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(menu(page)).toBeVisible();
  const steps = menu(page).locator('.golive-step');
  await expect(steps.nth(0)).toContainText('Nothing is live yet');
  await expect(steps.nth(1)).toContainText('Version 1 · 18 of 20 tests passed');
  await expect(menu(page).getByRole('button', { name: 'Approve and go live', exact: true })).toBeFocused();
  // what going live gives: greyed, with the reason, until a version is live
  for (const name of ['Open chat page', 'Website widget', 'API', 'MCP']) await expect(menu(page).getByRole('link', { name, exact: true })).toHaveAttribute('aria-disabled', 'true');
  await expect(menu(page).getByText('Ready once a version is live.')).toBeVisible();
  await page.waitForTimeout(300);
  expect(state.posts, 'opening the menu posted').toEqual([]);
  await page.keyboard.press('Escape');
  await expect(menu(page)).toHaveCount(0);
  await expect(trigger(page)).toBeFocused();
  await expect(trigger(page)).toHaveAttribute('aria-expanded', 'false');
  expect(state.posts).toEqual([]);
});

test('after a Stop the menu says nothing is live now, not "yet": the agent was live before', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await journeyHost(page, 'built');
  state.live = liveView({ status: 'stopped', can_start: true, version: { name: 'Returns helper', version: 'v1', spec_hash: 'sha256:x' } });
  await page.goto(`${agent}/settings`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Returns helper', { timeout: 15_000 });
  await trigger(page).click();
  const first = menu(page).locator('.golive-step').nth(0);
  await expect(first).toContainText('Nothing is live now');
  await expect(first).not.toContainText('yet');
});

for (const notice of [null, 'sha256:public-link-notice-1'] as const) test(`the menu's click sends exactly the requests the Go live card sends (public link notice: ${notice ?? 'none'})`, async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await journeyHost(page, 'built');
  const withNotice = () => { if (notice) state.live = { ...(state.live as object), public_link_notice: notice }; };
  // the card, on the side sheet's Tests tab
  moveTo(state, 'built'); withNotice();
  await page.goto(`${agent}/design?sheet=tests`);
  const card = page.locator('#origami-sheet').getByRole('region', { name: 'Go live' });
  await card.getByRole('button', { name: 'Approve and go live', exact: true }).click();
  await expect.poll(() => decisions(state).length).toBe(2);
  const byCard = decisions(state);
  // the header's menu, on another tab, from the same state
  moveTo(state, 'built'); withNotice(); state.posts.length = 0;
  await page.goto(`${agent}/conversations`);
  await trigger(page).click();
  if (notice) await expect(menu(page).locator('[data-notice="public-link"]')).toBeVisible();   // the consent the click carries is shown before it
  await menu(page).getByRole('button', { name: 'Approve and go live', exact: true }).click();
  await expect.poll(() => decisions(state).length).toBe(2);
  expect(decisions(state)).toEqual(byCard);
  expect(byCard.map(post => post.path.split('/designer/')[1])).toEqual(['review/approval', 'deliver']);
  expect(byCard[1].body).toEqual(notice ? { spec_hash: expect.any(String), public_link_notice: notice } : { spec_hash: expect.any(String) });
  expect(state.posts.map(post => post.path)).toEqual(byCard.map(post => post.path));   // nothing else was posted
  await expect(trigger(page)).toHaveText(/Going live|Live/);
});

test('a newer version beside the live one: "Go live with version 2" switches with the card\'s own click on that version', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await journeyHost(page, 'new-version');
  await open(page, state, 'new-version', 'use');
  state.posts.length = 0;
  await trigger(page).click();
  const steps = menu(page).locator('.golive-step');
  await expect(steps.nth(0)).toContainText('Version 1 is live');
  await expect(steps.nth(1)).toContainText('Version 2');
  await menu(page).getByRole('button', { name: 'Switch to version 2', exact: true }).click();
  await expect.poll(() => decisions(state).length).toBe(1);
  const [deliver] = decisions(state);
  expect(deliver.path).toMatch(/\/designer\/deliver$/);
  expect(Object.keys(deliver.body)).toEqual(['spec_hash']);   // a version switch carries no public link consent
});

test('live: a quiet Live, and the menu links to each way of using the agent', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await journeyHost(page, 'live');
  await open(page, state, 'live', 'settings');
  await trigger(page).click();
  await expect(menu(page).locator('.golive-step').nth(0)).toContainText('Version 1 is live');
  await expect(menu(page).locator('.golive-step').nth(1)).toContainText('Nothing newer is built');
  await expect(menu(page).getByText('Ready once a version is live.')).toHaveCount(0);
  for (const [name, how] of [['Open chat page', 'chat'], ['Website widget', 'widget'], ['API', 'api'], ['MCP', 'mcp']]) {
    await expect(menu(page).getByRole('link', { name, exact: true })).toHaveAttribute('href', `${agent}/use?how=${how}`);
  }
  await menu(page).getByRole('link', { name: 'Website widget', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${agent}/use\\?how=widget$`));
  await expect(menu(page)).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Website widget', exact: true })).toHaveAttribute('aria-selected', 'true');
  expect(state.posts).toEqual([]);
});

test('one primary go-live at a time: the header holds it, the card\'s button is the same action as a secondary, the strip says the state only', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await journeyHost(page, 'built');
  for (const step of ['built', 'testing', 'new-version'] as const) {
    await open(page, state, step);
    await page.locator('#origami-sheet').getByRole('tab', { name: /^Tests/ }).click();
    const card = page.locator('#origami-sheet').getByRole('region', { name: /^(Go live|New version)$/ });
    await expect(card.getByRole('button', { name: /go live|switch to/i }).first()).toBeVisible();
    await expect(card.locator('.ui-button--primary')).toHaveCount(0);
    await expect(strip(page).getByRole('link').or(strip(page).getByRole('button'))).toHaveCount(0);
    await expect(page.locator('.ui-button--primary:visible').filter({ hasText: /go live|switch to/i })).toHaveCount(1);
    await expect(trigger(page)).toHaveClass(/ui-button--primary/);
  }
});

test('the side sheet holds Live preview, Tests and Knowledge; its old Use your agent address opens the Use your agent tab', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await journeyHost(page, 'built');
  await open(page, state, 'built');
  const sheet = page.locator('#origami-sheet');
  await expect(sheet.getByRole('tab')).toHaveText(['Live preview', /^Tests/, 'Knowledge']);
  await expect(sheet.getByRole('link', { name: 'Open Use your agent' })).toHaveAttribute('href', `${agent}/use`);
  await page.goto(`${agent}/design?sheet=connect`);
  await expect(page).toHaveURL(new RegExp(`${agent}/use$`));
  await expect(page.getByRole('navigation', { name: 'Agent tabs', exact: true }).getByRole('link', { name: 'Use your agent' })).toHaveAttribute('aria-current', 'page');
});

test('the tabs follow an agent\'s life, in English and in Persian', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  const row = page.getByRole('navigation', { name: 'Agent tabs', exact: true }).getByRole('link');
  await open(page, state, 'live');
  await expect(row).toHaveText(['Talk to Brain', 'Use your agent', 'User Chats', 'Settings']);
  await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  await page.goto(`${agent}/design`);
  await expect(row).toHaveText(['گفتگو با طراح', 'استفاده از دستیار', 'گفتگوهای کاربران', 'تنظیمات']);
  await expect(trigger(page)).toHaveText('فعال');
});

test('on a phone the menu is a bottom sheet over the page, and nothing scrolls sideways', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });   // the sheet's place, without its opening motion
  const state = await journeyHost(page, 'built');
  for (const step of ['built', 'live'] as const) for (const tab of ['design', 'use', 'conversations', 'settings']) {
    await open(page, state, step, tab);
    await expect(trigger(page)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth), `${step} ${tab}`).toBeLessThanOrEqual(390);
  }
  await open(page, state, 'built', 'settings');
  await trigger(page).click();
  const box = await menu(page).boundingBox();
  expect(box).not.toBeNull();
  expect(Math.round(box!.width)).toBe(390);
  expect(Math.round(box!.y + box!.height)).toBe(844);
  await page.keyboard.press('Escape');
  await expect(menu(page)).toHaveCount(0);
});

/** The plan's live slots and the account's other agents. `slots` is what `GET /api/billing/live-slots` answers (the host's own Go live check:
 * an integer, `null` for an account the plan never limits, or 404 for a host without the route). The billing status always says the Free
 * plan's `live_agents: 1`, as it does for an account the host never gates: Studio must not read it. Registered after the journey host. */
const OTHER = 'ws_0ffice0000001';
async function plan(page: Page, state: JourneyState, slots: number | null | 404, others: { workspace_id: string; name: string; status: string }[]) {
  const catalog = { project: 'agentogami', currency: 'usd', unit: 'credits', free_plan: 'free', credits: { name: 'Credits', packs: [], expire_after_days: null, require_subscription: false },
    plans: [{ key: 'free', name: 'Free', rank: 0, allowance: 1000, features: { live_agents: 1 }, prices: {}, trial_days: null, description: null }] };
  const status = { account_id: 'acct-1', plan: catalog.plans[0], subscription: null, allowance: { plan: 'free', total: 1000, used: 0, remaining: 1000, window_start: null,
    resets_at: null, suspended: false }, credits: 0, held: 0, available: 1000, unit: 'credits', features: { live_agents: 1 }, next_credit_expiry: null, trial_available: false };
  await page.route('**/api/billing/plans', route => route.fulfill({ json: catalog }));
  await page.route('**/api/billing/status', route => route.fulfill({ json: status }));
  await page.route('**/api/billing/live-slots', route => slots === 404 ? route.fulfill({ status: 404, json: { detail: 'Not Found' } })
    : route.fulfill({ json: { allowed: slots } }));
  await page.route('**/api/home', route => route.fulfill({ json: { agents: [
    { workspace_id: WS, name: 'Returns helper', status: state.step === 'live' ? 'live' : 'ready', version: 1, spend: null },
    ...others.map(other => ({ ...other, version: 1, spend: null }))] } }));
}

test('the plan\'s live slot is used by another agent: the menu and the card say so before any click, name it, and offer no Go live', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await journeyHost(page, 'built');
  await plan(page, state, 1, [{ workspace_id: OTHER, name: 'Office assistant', status: 'live' }]);
  await open(page, state, 'built');
  state.posts.length = 0;
  // no primary Go live anywhere on the page: the header's control is quiet
  await expect(trigger(page)).toHaveAccessibleName('Go live');
  await expect(trigger(page)).not.toHaveClass(/ui-button--primary/);
  await trigger(page).click();
  const next = menu(page).locator('.golive-step').nth(2);
  await expect(next).toContainText('Your plan includes 1 live agent, and Office assistant is using it.');
  await expect(menu(page).getByRole('button', { name: /go live/i })).toHaveCount(0);
  // the two honest ways forward: the other agent's page (its Stop is there, with its own confirmation) and the plans
  await expect(next.getByRole('link', { name: 'Stop Office assistant' })).toHaveAttribute('href', `/workspaces/${OTHER}/agent/use?stop=1`);
  await expect(next.getByRole('link', { name: 'See plans' })).toHaveAttribute('href', '/settings/billing');
  await page.keyboard.press('Escape');
  // the Go live card says the same, in place of its button
  await page.goto(`${agent}/design?sheet=tests`);
  const card = page.locator('#origami-sheet').getByRole('region', { name: 'Go live' });
  await expect(card).toContainText('Your plan includes 1 live agent, and Office assistant is using it.');
  await expect(card.getByRole('button', { name: /go live/i })).toHaveCount(0);
  await expect(card.getByRole('link', { name: 'Stop Office assistant' })).toBeVisible();
  await expect(page.locator('.ui-button--primary:visible').filter({ hasText: /go live/i })).toHaveCount(0);
  // the strip and its Needs you say it too
  await expect(strip(page)).toContainText('your plan\'s live agents are in use');
  await page.waitForTimeout(300);
  expect(state.posts, 'nothing was posted: nothing is stopped or started for the person').toEqual([]);
});

for (const [why, slots] of [['an account the plan never limits (null)', null], ['a host without the live-slots route (404)', 404]] as const) {
  test(`${why}, with another agent live: no warning, and the menu offers Go live as before`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const state = await journeyHost(page, 'built');
    await plan(page, state, slots, [{ workspace_id: OTHER, name: 'Office assistant', status: 'live' }]);
    await open(page, state, 'built');
    await expect(strip(page)).toContainText('Ready to go live');
    await expect(trigger(page)).toHaveClass(/ui-button--primary/);
    await trigger(page).click();
    await expect(menu(page).getByRole('button', { name: 'Approve and go live', exact: true })).toBeVisible();
    await expect(menu(page)).not.toContainText('Office assistant');
  });
}

test('with a live slot free (or no plan read) the menu offers Go live as before', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await journeyHost(page, 'built');
  await plan(page, state, 2, [{ workspace_id: OTHER, name: 'Office assistant', status: 'live' }, { workspace_id: 'ws_0ther0000002', name: 'Draft one', status: 'ready' }]);
  await open(page, state, 'built');
  await expect(trigger(page)).toHaveClass(/ui-button--primary/);
  await trigger(page).click();
  await expect(menu(page).getByRole('button', { name: 'Approve and go live', exact: true })).toBeVisible();
  await expect(menu(page)).not.toContainText('live agent, and');
});

test('on a phone the header keeps a long name to two lines beside its Go live, and the bottom sheet\'s ways are an even two-column grid', async ({ page }) => {
  // QA walk 2026-12-14 at 390 px: the header was crowded (the name, the model pill, the state and "Talk to your agent" squeezed) and the
  // "What you get" tiles took their words' widths
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const name = 'Bakery Customer Assistant for the Old Town Market';
  const state = await journeyHost(page, 'live');
  await page.route('**/api/home', route => route.fulfill({ json: { agents: [{ workspace_id: WS, name, status: 'live', version: 1, spend: null }] } }));
  await page.route(url => url.pathname.endsWith(`/${WS}/status`), route => route.fulfill({ json: { workspace_id: WS, client_agent_id: 'agent-1', name } }));
  // the walk's state line: one conversation this week, and "Talk to your agent" (the public link is on)
  await page.route(url => url.pathname.endsWith('/conversations/numbers'), route => route.fulfill({ json: { period: 'this_week', first_day: '2026-12-08',
    last_day: '2026-12-14', live: { state: 'ok' }, raised_waiting: 0, numbers: { first_day: '2026-12-08', last_day: '2026-12-14', feedback: true, signals: true,
      conversations: 1, unhappy: 0, first_word_calls: 1, first_word_p50_ms: 1800 } } }));
  moveTo(state, 'live');
  state.live = { ...state.live, public_link: 'on' };
  await page.goto(`${agent}/use`);
  const title = page.getByRole('heading', { level: 1 });
  await expect(title).toHaveText(name, { timeout: 15_000 });
  const lines = await title.evaluate(node => Math.round(node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight)));
  expect(lines, 'the name takes one or two lines').toBeLessThanOrEqual(2);
  const [named, go] = await Promise.all([title.boundingBox(), trigger(page).boundingBox()]);
  expect(go!.y, 'Go live sits on the name\'s row').toBeLessThan(named!.y + named!.height);
  // the identity row holds only the tile, the name and the actions: the model pill waits for Settings on a phone
  await expect(page.locator('header.agent-page-heading .agent-model-pill')).toBeHidden();
  // the state line keeps its words to two lines at most; its action takes the next row when they do not fit beside it
  const talk = strip(page).getByRole('link', { name: 'Talk to your agent' });
  await expect(talk).toBeVisible();
  const happening = strip(page).locator('.status-strip-happening');
  await expect(happening).toContainText('1 conversation this week');
  expect(await happening.evaluate(node => Math.round(node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight)))).toBeLessThanOrEqual(2);
  expect((await talk.boundingBox())!.x + (await talk.boundingBox())!.width).toBeLessThanOrEqual(390);
  const [badge, words] = await Promise.all([strip(page).locator('.ui-badge').first().boundingBox(), happening.boundingBox()]);
  const middle = badge!.y + badge!.height / 2;
  expect(middle > words!.y && middle < words!.y + words!.height, 'the state and its words share a row').toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await trigger(page).click();
  const ways = menu(page).locator('.golive-way');
  await expect(ways).toHaveCount(4);
  const boxes = await ways.evaluateAll(nodes => nodes.map(node => { const box = node.getBoundingClientRect(); return { x: box.x, w: box.width }; }));
  for (const box of boxes) expect(Math.abs(box.w - boxes[0].w), 'every tile is as wide as the others').toBeLessThanOrEqual(1);
  expect(new Set(boxes.map(box => Math.round(box.x))).size, 'two columns').toBe(2);
  expect(boxes[0].w * 2).toBeGreaterThan(300);
});
