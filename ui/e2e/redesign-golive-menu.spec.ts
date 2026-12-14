import { expect, test, type Page } from '@playwright/test';
import { sseStream } from './e2e-b-lib';
import { journeyHost, moveTo, WS, type JourneyState, type Step } from './journey-fixtures';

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
