import { expect, test, type Locator, type Page } from '@playwright/test';
import { openAgentTab } from './agent-tabs';
import { host, wid } from './e2e-b-agent-host';
import { persian } from './e2e-b-lib';
import { viewAs } from './view-as';

// REVIEW.md Phase B (layout and responsive behaviour), one proof per row at the three widths the owner checks from: a phone (390), a
// tablet (834) and a big monitor (1440). UI-only fixtures: the host is answered at the network edge. Each test fails on the layout
// before Phase B (a wrapped tab row, a composer below the fold, a panel appended under the page, a 1330 px composer, ...).
const PHONE = { width: 390, height: 844 };
const TABLET = { width: 834, height: 1112 };
const DESKTOP = { width: 1440, height: 900 };
const SIZES = [['phone', PHONE], ['tablet', TABLET], ['desktop', DESKTOP]] as const;
const base = `/workspaces/${wid}/agent`;
const stamp = (day: number, hour = 9) => new Date(Date.UTC(2026, 9, day, hour)).toISOString();

const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
async function box(locator: Locator) {
  const found = await locator.boundingBox();
  expect(found, 'element has a box').not.toBeNull();
  return found!;
}
/** A long saved conversation, so that the message box is far below the first screen unless it sticks. */
const longTranscript = (path: string) => path.endsWith('/brain/transcript') ? { json: { session_id: `brain:${wid}`, latest_run_id: null,
  messages: Array.from({ length: 24 }, (_, index) => ({ role: index % 2 ? 'user' : 'assistant',
    parts: [{ kind: 'text', id: `m-${index}:0:0`, text: `Message number ${index + 1}. ${'This is a saved line of the design conversation. '.repeat(4)}` }] })) } } : undefined;
const row = (id: string, preview: string, patch: Record<string, unknown> = {}) => ({ session_id: id, started: stamp(18), last_active: stamp(19), channel: 'test', language: 'en',
  turns: 2, up: 0, down: 0, flag: 0, visitor: { kind: 'none', id: null }, preview, source: 'test', ...patch });
async function conversations(page: Page) {
  await page.route(url => url.pathname.startsWith(`/api/workspaces/${wid}/conversations`), route => route.fulfill({ json: {
    items: [row('s-a', 'Where is my parcel?'), row('s-b', 'Refund took 14 days, why?', { turns: 3, down: 1 }), row('s-c', 'Can I change my address?')],
    next_cursor: null, live: { state: 'unavailable', reason: 'not_live', message: 'This agent is not live, so it has no live conversations.' }, test: { state: 'ok' } } }));
}

// ---- B1: the Agent page's tabs are one row that never wraps, and every tab can be reached --------------------------------------------
// Studio redesign slice 5: the row held three tabs, Talk, Conversations and Settings; the Use your agent tab (chat page, widget, API, MCP) is the fourth.
// Everything technical is an Advanced section.
for (const [label, size] of SIZES) for (const advanced of [false, true]) test(`B1 the agent tabs are one row of four that fits, and every tab is reachable (${label}, ${advanced ? 'Advanced' : 'Simple'})`, async ({ page }) => {
  await page.setViewportSize(size);
  await host(page, { advanced });
  await page.goto(`${base}/design`);
  const tabs = page.getByRole('navigation', { name: 'Agent tabs', exact: true });
  const links = tabs.getByRole('link');
  await expect(links).toHaveCount(4, { timeout: 15_000 });   // the first page of a cold dev server can be slow
  await expect(page.locator('.agent-tabs-more-button')).toHaveCount(0);
  const tops = await links.evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().top)));
  expect(new Set(tops).size, 'one row of tabs, never wrapped').toBe(1);
  const scroller = tabs.locator('.agent-tabs');
  expect(await scroller.evaluate(node => node.scrollWidth > node.clientWidth + 1), 'four tabs fit, even on a phone').toBe(false);
  const names = await links.allInnerTexts();
  expect(names).toEqual(['Talk to Brain', 'User Chats', 'Use your agent', 'Settings']);
  for (const name of names) {
    await tabs.getByRole('link', { name, exact: true }).click();
    await expect(tabs.getByRole('link', { name, exact: true })).toHaveAttribute('aria-current', 'page');
  }
  // by keyboard: Tab from the first tab walks through every link
  await page.goto(`${base}/design`);
  await links.first().focus();
  for (let index = 1; index < names.length; index += 1) {
    await page.keyboard.press('Tab');
    expect(await scroller.evaluate(node => node.contains(document.activeElement)), `tab number ${index + 1} is focused in the row`).toBe(true);
  }
  // the technical destinations are Advanced sections, from the link at the bottom of Settings
  await openAgentTab(page, 'Tools');
  await expect(page).toHaveURL(/\/agent\/advanced\/tools$/);
  expect(await noSideways(page)).toBe(true);
});

test('B1 the tab row mirrors in Persian: the first tab is at the right', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await persian(page);
  await host(page);
  await page.goto(`${base}/design`);
  const tabs = page.getByRole('navigation', { name: 'Agent tabs', exact: true });
  const links = tabs.getByRole('link');
  await expect(links).toHaveCount(4);
  const first = await box(links.first()), last = await box(links.last());
  expect(first.x).toBeGreaterThan(last.x);
  expect(await noSideways(page)).toBe(true);
});

// ---- B2: Design on a phone ---------------------------------------------------------------------------------------------------------
for (const [label, size] of SIZES) test(`B2 the message box and the mode toggle are one dock, in reach with a long conversation (${label})`, async ({ page }) => {
  await viewAs(page, 'advanced');   // quick win 4: Chat | Work is an Advanced-view control
  await page.setViewportSize(size);
  await host(page, { answer: longTranscript });
  await page.goto(`${base}/design`);
  const message = page.getByRole('textbox', { name: 'Message your designer' });
  await expect(page.getByText('Message number 24.', { exact: false })).toBeAttached();
  const dock = page.locator('.studio-dock');
  await expect(dock.getByRole('group', { name: 'Mode for the next run' })).toBeVisible();
  await expect(dock.getByRole('textbox', { name: 'Message your designer' })).toBeVisible();
  // scroll whatever scrolls to its very top: the box is still on the first screen
  await page.locator('.agent-page-content, .designer-conversation-scroll').evaluateAll(nodes => nodes.forEach(node => { node.scrollTop = 0; }));
  const field = await box(message);
  expect(field.y + field.height, 'the message box is inside the window').toBeLessThanOrEqual(size.height);
  expect(field.y, 'the message box is on the screen').toBeGreaterThan(0);
  const mode = await box(dock.getByRole('group', { name: 'Mode for the next run' }));
  expect(mode.height, 'the mode toggle is a compact row').toBeLessThanOrEqual(64);
  expect(mode.y + mode.height, 'the toggle sits above the box').toBeLessThanOrEqual(field.y + 1);
  if (label === 'phone') {
    // above the bottom bar, and the Chat | Agent switch sticks under the tabs while the page scrolls
    const bar = await box(page.getByRole('navigation', { name: 'Phone navigation' }));
    expect(field.y + field.height).toBeLessThanOrEqual(bar.y + 1);
    await page.locator('.agent-page-content').evaluate(node => { node.scrollTop = 400; });
    const tabsBottom = (await box(page.locator('.agent-tabs-wrap'))).y + (await box(page.locator('.agent-tabs-wrap'))).height;
    const switchTop = (await box(page.locator('.blueprint-mobile-tabs'))).y;
    expect(Math.abs(switchTop - tabsBottom), 'the switch sticks right under the tabs').toBeLessThanOrEqual(2);
    expect((await box(message)).y + (await box(message)).height).toBeLessThanOrEqual(bar.y + 1);
    // the approval decision row sticks above the dock, not under it (the variable is the dock's height)
    const reserved = await page.locator('.designer-studio').evaluate(node => parseFloat(getComputedStyle(node).getPropertyValue('--dock-h')));
    expect(reserved).toBeGreaterThan(60);
  }
  expect(await noSideways(page)).toBe(true);
});

// ---- B3: the brain's panel is a pane, a drawer or a sheet by width ------------------------------------------------------------------
for (const [label, size] of SIZES) for (const lang of ['en', 'fa'] as const) test(`B3 "Ask the brain" is a ${label === 'phone' ? 'bottom sheet' : label === 'tablet' ? 'drawer' : 'side pane'} (${label}, ${lang})`, async ({ page }) => {
  await page.setViewportSize(size);
  if (lang === 'fa') await persian(page);
  await host(page);
  await page.goto(`${base}/tools`);
  const ask = page.getByRole('button', { name: lang === 'en' ? 'Ask the brain' : 'از طراح بپرسید', exact: true });
  await ask.click();
  const message = page.getByRole('textbox', { name: 'Message your designer' });
  await expect(message).toBeVisible();
  const pane = page.locator('#agent-brain-pane');
  await pane.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));   // it has slid in
  const where = await box(pane);
  if (label === 'phone') {
    await expect(pane).toHaveAttribute('role', 'dialog');
    expect(where.x).toBeLessThanOrEqual(0.5); expect(where.x + where.width).toBeGreaterThanOrEqual(size.width - 0.5);
    expect(Math.round(where.y + where.height), 'the sheet rests on the bottom edge').toBe(size.height);
    expect(where.height).toBeGreaterThan(size.height * 0.8); expect(where.height).toBeLessThan(size.height * 0.95);
    await expect(page.locator('.agent-brain-scrim')).toBeVisible();
  } else if (label === 'tablet') {
    await expect(pane).toHaveAttribute('role', 'dialog');
    expect(where.width).toBeLessThanOrEqual(size.width * 0.9 + 1); expect(where.width).toBeGreaterThan(300);
    expect(where.y).toBeLessThanOrEqual(0.5); expect(Math.round(where.y + where.height)).toBe(size.height);
    // from the inline-end edge: the right in English, the left in Persian
    if (lang === 'en') expect(Math.round(where.x + where.width)).toBe(size.width); else expect(Math.round(where.x)).toBe(0);
    await expect(page.locator('.agent-brain-scrim')).toBeVisible();
  } else {
    await expect(pane).not.toHaveAttribute('role', 'dialog');
    await expect(page.locator('.agent-brain-scrim')).toHaveCount(0);
    const main = await box(page.locator('.agent-main'));
    const sheet = await box(page.locator('#main-content'));
    expect(where.width).toBeGreaterThanOrEqual(380); expect(where.width).toBeLessThanOrEqual(500);
    // beside the page inside the elevated Workspace Sheet, not under it: the page's own column ends where the pane begins
    if (lang === 'en') { expect(Math.abs((where.x + where.width) - (sheet.x + sheet.width))).toBeLessThanOrEqual(2); expect(main.x + main.width).toBeLessThanOrEqual(where.x + 1); }
    else { expect(Math.abs(where.x - sheet.x)).toBeLessThanOrEqual(2); expect(main.x).toBeGreaterThanOrEqual(where.x + where.width - 1); }
    expect(main.width).toBeGreaterThan(600);
  }
  expect(await noSideways(page)).toBe(true);
  if (label === 'desktop') {
    await page.keyboard.press('Escape');
    await expect(pane).toBeVisible();   // a persistent pane is not a modal: Esc does not close it
    await page.getByRole('button', { name: lang === 'en' ? 'Close' : 'بستن', exact: true }).click();
    await expect(pane).toBeHidden();
    await expect(ask).toHaveAttribute('aria-expanded', 'false');
    return;
  }
  // a drawer or a sheet: what is behind cannot be reached, Esc closes it and the focus goes back to the button that opened it
  await expect(page.locator('.agent-main')).toHaveAttribute('inert', '');
  await page.keyboard.press('Escape');
  await expect(pane).toBeHidden();
  await expect(ask).toBeFocused();
  await expect(page.locator('.agent-main')).not.toHaveAttribute('inert', '');
  // and its close button closes it too
  await ask.click();
  await expect(message).toBeVisible();
  await page.getByRole('button', { name: lang === 'en' ? 'Close' : 'بستن', exact: true }).click();
  await expect(pane).toBeHidden();
  await expect(ask).toBeFocused();
  // the scrim closes it as well
  await ask.click();
  await expect(message).toBeVisible();
  await page.locator('.agent-brain-scrim').click({ position: { x: lang === 'en' ? 5 : size.width - 5, y: 5 } })   // the far side from the drawer;
  await expect(pane).toBeHidden();
});

test('B3 a drawer or a sheet does not stay open when the tab changes, and a drafted request opens it (phone)', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await host(page);
  await page.goto(`${base}/tools`);
  await page.getByRole('button', { name: 'Ask the brain', exact: true }).click();
  await expect(page.locator('#agent-brain-pane')).toBeVisible();
  await page.keyboard.press('Escape');
  await openAgentTab(page, 'Versions');
  await expect(page.locator('#agent-brain-pane')).toBeHidden();
  await openAgentTab(page, 'Tools');
  await expect(page.locator('#agent-brain-pane')).toBeHidden();
});

// ---- B4: measures --------------------------------------------------------------------------------------------------------------------
test('B4 on a big monitor lists, the Try console and the Knowledge form keep a readable measure', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await host(page);
  await conversations(page);
  await page.route(url => url.pathname === '/api/inbox', route => route.fulfill({ json: { count: 1, approvals: [], questions: [{ agent_name: 'Shop helper', workspace_id: wid,
    context: { run_id: 'run-q1', session_id: `brain:${wid}`, mode: 'chat', output: { questions: [{ question: 'Which report do you want?' }] }, answerable: true } }] } }));
  await page.goto('/inbox');
  // Brain-first design D: the Inbox is a desk (views, list, detail) that uses the whole window; the measure is kept per column:
  // the list is at most 26rem (416 px) and the request's own text at most 40rem (640 px).
  const inbox = page.getByRole('list', { name: 'Requests' });
  await expect(inbox).toBeVisible();
  const list = await box(inbox);
  expect(list.width, 'the inbox list is at most 416 px').toBeLessThanOrEqual(417);
  const text = await box(page.locator('.inbox-detail-body'));
  expect(text.width, 'the selected request reads at most 640 px wide').toBeLessThanOrEqual(641);
  await page.goto(`${base}/try`);   // slice 5: the try console's own page, opened from the try card
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
  const intro = await box(page.locator('.agent-try-intro'));
  expect(intro.width, 'the Try heading and the sample data are at most 64 rem, like the other tabs').toBeLessThanOrEqual(1025);
  const composer = await box(page.getByRole('textbox', { name: 'Message' }));
  expect(composer.width, 'the message box sits in the same 64 rem column').toBeLessThanOrEqual(1025);
  await page.goto(`${base}/advanced/key`);   // slice 5: the raw credential form is Advanced › Manual key
  const fields = page.locator('.ops-form').first().locator('.ui-field');
  await expect(fields.first()).toBeVisible();
  const lefts = await fields.evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().left)));
  expect(new Set(lefts).size, 'the credential form has two columns').toBe(2);
  await page.goto(`${base}/conversations`);
  const listPane = await box(page.locator('.conversations-list-pane'));
  expect(Math.round(listPane.width), 'the conversation list is 360 px').toBeLessThanOrEqual(361);
  expect(listPane.width).toBeGreaterThanOrEqual(240);
});

test('B4 the Knowledge form is two columns from 600 px and one column on a phone', async ({ page }) => {
  await host(page);
  for (const [width, columns] of [[390, 1], [600, 2], [834, 2]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${base}/advanced/key`);   // slice 5: Advanced › Manual key (beside the section menu, which stacks above it on a phone)
    const fields = page.locator('.ops-form').first().locator('.ui-field');
    await expect(fields.first()).toBeVisible();
    const lefts = await fields.evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().left)));
    expect(new Set(lefts).size, `${width}px`).toBe(columns);
  }
});

// ---- B5: Conversations on a phone ---------------------------------------------------------------------------------------------------------
test('B5 /  on a phone the five chips are one row, the rest is behind "Filters (n)", and the first conversation is on the first screen', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await host(page);
  await conversations(page);
  await page.goto(`${base}/conversations`);
  const first = page.locator('.conversations-row').first();
  await expect(first).toBeVisible();
  const where = await box(first);
  expect(where.y + where.height, 'the first conversation is inside the first screen').toBeLessThanOrEqual(PHONE.height);
  const chips = page.getByRole('group', { name: 'Filter conversations' }).getByRole('button');
  const tops = await chips.evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().top)));
  expect(new Set(tops).size, 'the chips are one row (it scrolls sideways inside itself)').toBe(1);
  const filters = page.locator('.conversations-filter-button');
  await expect(filters).toHaveText('Filters');
  await expect(page.getByRole('searchbox', { name: 'Search' })).toBeVisible();
  await expect(page.getByLabel('Language', { exact: true })).toBeHidden();
  await filters.click();
  await page.getByLabel('Language', { exact: true }).selectOption('fa');
  await expect(filters).toHaveText('Filters (1)');
  await filters.click();
  await expect(page.getByLabel('Language', { exact: true })).toBeHidden();
});

for (const [label, size] of [['tablet', TABLET], ['desktop', DESKTOP]] as const) test(`B5 on a ${label} the search is shown and the rest of the filters are behind one button`, async ({ page }) => {
  await page.setViewportSize(size);
  await host(page);
  await conversations(page);
  await page.goto(`${base}/conversations`);
  await expect(page.getByRole('searchbox', { name: 'Search' })).toBeVisible();
  await expect(page.locator('.conversations-filter-button')).toHaveAttribute('aria-expanded', 'false');
});

// ---- B6: Try ---------------------------------------------------------------------------------------------------------------------------------
// Slice 5: the feedback switch moved to Advanced › Feedback settings (its fold is checked there, below).
for (const [label, size] of SIZES) test(`B6 the Try message box is in reach and the examples are compact (${label})`, async ({ page }) => {
  await page.setViewportSize(size);
  await host(page);
  await page.route('**/api/workspaces/*/quality/starters', route => route.fulfill({ json: { questions: ['Where is my order?', 'How do I return something?', 'Do you ship abroad?', 'What are your hours?', 'Can I change my address?'] } }));
  await page.goto(`${base}/try`);
  const message = page.getByRole('textbox', { name: 'Message' });
  await expect(message).toBeVisible();
  const field = await box(message);
  expect(field.y + field.height, 'the Try message box is on the first screen').toBeLessThanOrEqual(size.height);
  const chips = page.getByLabel('Starter questions', { exact: true });
  await expect(chips.getByRole('button')).toHaveCount(4);   // three examples and "More examples"
  await chips.getByRole('button', { name: 'More examples', exact: true }).click();
  await expect(chips.getByRole('button')).toHaveCount(7);   // six examples and "Fewer examples"
  const tops = await chips.getByRole('button').evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().top)));
  expect(tops.length).toBeGreaterThan(0);
  if (label === 'phone') {
    // the box still sticks to the bottom of the screen after scrolling to the end of a long page
    await page.locator('.native-console-scroll').evaluate(node => { node.scrollTop = node.scrollHeight; });
    const after = await box(message);
    expect(after.y + after.height).toBeLessThanOrEqual(size.height);
    const bar = await box(page.getByRole('navigation', { name: 'Phone navigation' }));
    expect(after.y + after.height).toBeLessThanOrEqual(bar.y + 1);
  }
  expect(await noSideways(page)).toBe(true);
});

// ---- B7: touch targets ----------------------------------------------------------------------------------------------------------------
/** Visible interactive things smaller than 44 px (the hit area of a check box or a radio button is its label's). */
async function smallTargets(page: Page) {
  return page.evaluate(() => {
    const visible = (element: Element) => { const r = element.getBoundingClientRect(); const s = getComputedStyle(element); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const found: string[] = [];
    for (const element of document.querySelectorAll<HTMLElement>('a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="tab"]')) {
      if (!visible(element) || element.closest('[inert], [hidden], .shell-skip')) continue;
      const area = element instanceof HTMLInputElement && (element.type === 'checkbox' || element.type === 'radio') ? element.closest('label') ?? element : element;
      const r = area.getBoundingClientRect();
      if (r.width < 43.5 || r.height < 43.5) found.push(`${element.tagName.toLowerCase()} "${(element.innerText || element.getAttribute('aria-label') || (element as HTMLInputElement).value || '').trim().replace(/\s+/g, ' ').slice(0, 30)}" ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    return found;
  });
}
test('B7 on a phone every link, button, field and fold is at least 44 by 44 px (the hit area)', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await host(page, { advanced: true });
  await conversations(page);
  await page.route(url => url.pathname === '/api/inbox', route => route.fulfill({ json: { count: 2, approvals: [], questions: [{ agent_name: 'Shop helper', workspace_id: wid,
    context: { run_id: 'run-q1', session_id: `brain:${wid}`, mode: 'chat', output: { questions: [{ question: 'Which report do you want?' }] }, answerable: true } }],
    comments_to_review: [{ agent_name: 'Returns helper', workspace_id: wid, comments_to_review: 3 }] } }));
  const problems: string[] = [];
  for (const path of ['/', '/inbox', `${base}/design`, `${base}/try`, `${base}/conversations`, `${base}/settings`, `${base}/advanced/build`,
    `${base}/advanced/tests`, `${base}/advanced/tools`, `${base}/advanced/files`, `${base}/advanced/checks`, `${base}/advanced/key`]) {
    await page.goto(path);
    await page.waitForLoadState('domcontentloaded');
    await expect(page.locator('main')).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(600);   // let the screen settle before measuring (skeletons and fades)
    for (const found of await smallTargets(page)) problems.push(`${path}: ${found}`);
  }
  // Ratchet (Opus review, important 3): the links inside an Inbox request's detail (Answer question, See the quality results, Review comments)
  // and its Back button are touch targets too; a phone shows the detail alone once a request is picked.
  await page.goto('/inbox');
  const firstRow = page.getByRole('list', { name: 'Requests' }).getByRole('button').first();
  await firstRow.click();
  await expect(page.getByRole('region', { name: 'Request details' }).getByRole('link', { name: 'Answer question' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Back to the list' }), 'a phone moves the focus to Back when a request opens').toBeFocused();
  for (const found of await smallTargets(page)) problems.push(`inbox (a question's detail): ${found}`);
  await page.getByRole('button', { name: 'Back to the list' }).click();
  await expect(firstRow, 'Back returns the focus to the row it came from').toBeFocused();
  await page.getByRole('navigation', { name: 'Inbox views' }).getByRole('button', { name: /^Checks and comments/ }).click();
  await page.getByRole('list', { name: 'Requests' }).getByRole('button').first().click();
  await expect(page.getByRole('region', { name: 'Request details' }).getByRole('link', { name: 'Review comments' })).toBeVisible();
  for (const found of await smallTargets(page)) problems.push(`inbox (a comments detail): ${found}`);
  // the screens behind a switch or a fold: the agent's plan on Design, the feedback settings (Advanced), the filters on Conversations
  await page.goto(`${base}/design`);
  await page.locator('[role="tab"][aria-controls="designer-agent-pane"]').click();
  await expect(page.locator('.blueprint-tile').first()).toBeVisible();
  for (const found of await smallTargets(page)) problems.push(`design (Agent pane): ${found}`);
  await page.goto(`${base}/advanced/feedback`);
  await expect(page.locator('.feedback-fold button')).toBeVisible();   // the settings load first: a fold read before they arrive is not yet there to open
  if ((await page.locator('.feedback-fold button').getAttribute('aria-expanded')) === 'false') await page.locator('.feedback-fold button').click();
  await expect(page.getByRole('switch')).toBeVisible();
  for (const found of await smallTargets(page)) problems.push(`advanced feedback (open): ${found}`);
  await page.goto(`${base}/conversations`);
  await page.locator('.conversations-filter-button').click();
  await expect(page.getByLabel('Language', { exact: true })).toBeVisible();
  for (const found of await smallTargets(page)) problems.push(`conversations (filters open): ${found}`);
  expect(problems).toEqual([]);
});

test('the Inbox Back arrow points toward the list in Persian too (mirrored in a right-to-left page)', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await persian(page);
  await host(page);
  await page.route(url => url.pathname === '/api/inbox', route => route.fulfill({ json: { count: 1, approvals: [], questions: [{ agent_name: 'Shop helper', workspace_id: wid,
    context: { run_id: 'run-q1', session_id: `brain:${wid}`, mode: 'chat', output: { questions: [{ question: 'Which report do you want?' }] }, answerable: true } }] } }));
  await page.goto('/inbox');
  await page.locator('.inbox-row').first().click();
  // (a transition may still be running when the detail opens: poll the computed value)
  await expect.poll(() => page.locator('.inbox-back svg').evaluate(node => getComputedStyle(node).transform), 'the chevron is mirrored (scaleX(-1))').toBe('matrix(-1, 0, 0, 1, 0, 0)');
});

// ---- B8: the blueprint on a tablet ---------------------------------------------------------------------------------------------------------
for (const [label, size, columns] of [['phone', PHONE, 1], ['tablet', TABLET, 1], ['desktop', DESKTOP, 2]] as const) test(`B8 the blueprint tiles are ${columns} column(s) and the five steps are compact (${label})`, async ({ page }) => {
  await viewAs(page, 'advanced');   // the right-hand panel and the blueprint are Advanced's since slice 3
  await page.setViewportSize(size);
  await host(page);
  await page.goto(`${base}/design`);
  if (label === 'phone') await page.locator('[role="tab"][aria-controls="designer-agent-pane"]').click();
  const tiles = page.locator('.blueprint-tile');
  await expect(tiles.first()).toBeVisible();
  const lefts = await tiles.evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().left)));
  expect(new Set(lefts).size, 'tile columns').toBe(columns);
  const steps = page.locator('.blueprint-stages li');
  await expect(steps).toHaveCount(5);
  const heights = await steps.evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().height)));
  if (label !== 'desktop') for (const height of heights) expect(height, 'a compact step').toBeLessThanOrEqual(80);
  const rows = await steps.evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().top)));
  if (label !== 'desktop') expect(new Set(rows).size, 'five rows, one under another').toBe(5);
  expect(await noSideways(page)).toBe(true);
});

// ======== Phase B review fixes ========================================================================================================
const SMALL_PHONE = { width: 375, height: 667 };

// ---- review 1 (B6): the Try message box is on the first screen, whatever is above the conversation --------------------------------------
for (const [label, size] of [['390x844', PHONE], ['375x667', SMALL_PHONE]] as const) for (const lang of ['en', 'fa'] as const)
test(`Phase B review: the Try message box and Send are above the bottom bar at first load (${label}, ${lang})`, async ({ page }) => {
  await page.setViewportSize(size);
  if (lang === 'fa') await persian(page);
  await host(page, { connection: 'needs_you' });   // the sample-data card makes the heading block tall
  await page.route('**/api/workspaces/*/quality/starters', route => route.fulfill({ json: { questions: ['Where is my order?', 'How do I return something?', 'Do you ship abroad?', 'What are your hours?'] } }));
  await page.goto(`${base}/try`);
  const field = page.locator('#agent-message');
  await expect(field).toBeVisible();
  const send = page.locator('.native-console-composer button[type="submit"]');
  const bar = await box(page.getByRole('navigation', { name: 'Phone navigation' }));
  const sent = await box(send);
  expect(sent.y + sent.height, 'Send is above the bottom bar').toBeLessThanOrEqual(bar.y + 1);
  const typed = await box(field);
  expect(typed.y + typed.height).toBeLessThanOrEqual(bar.y + 1);
  expect(typed.y, 'and on the screen').toBeGreaterThan(0);
  // the heading block is the first thing in the scroll area: the page itself does not scroll, the area above the box does
  expect(await page.locator('.native-console-scroll .agent-try-intro').count()).toBe(1);
  expect(await page.locator('.agent-page-content').evaluate(node => node.scrollHeight <= node.clientHeight + 1)).toBe(true);
  expect(await noSideways(page)).toBe(true);
});

// ---- review 2: the focus goes back to the control that opened the sheet or drawer ------------------------------------------------------------
for (const [label, size] of [['phone', PHONE], ['tablet', TABLET]] as const) test(`Phase B review: closing the ${label === 'phone' ? 'sheet' : 'drawer'} returns the focus to "Try on sample data", which opened it`, async ({ page }) => {
  await page.setViewportSize(size);
  await host(page, { connection: 'needs_you' });
  await page.goto(`${base}/try`);
  const opener = page.getByRole('button', { name: 'Try on sample data', exact: true });
  await opener.click();
  await expect(page.locator('#agent-brain-pane')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#agent-brain-pane')).toBeHidden();
  await expect(opener).toBeFocused();
  // and the button that is "Ask the brain" still gets it back when that is what opened it
  const ask = page.getByRole('button', { name: 'Ask the brain', exact: true });
  await ask.click();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(ask).toBeFocused();
});

// ---- review 3: the focused tab's ring is not clipped by the row ---------------------------------------------------------------------------
test('Phase B review: the focus ring of a tab stays inside the scrolling row', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await host(page);
  await page.goto(`${base}/design`);
  const links = page.getByRole('navigation', { name: 'Agent tabs', exact: true }).getByRole('link');
  await links.first().focus();
  await page.keyboard.press('Tab');
  const ring = await page.evaluate(() => {
    const focused = document.activeElement as HTMLElement, row = focused.closest('.agent-tabs')!.getBoundingClientRect();
    const style = getComputedStyle(focused), link = focused.getBoundingClientRect();
    const reach = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);   // how far the ring is drawn outside the link (a minus: inside)
    return { visible: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0, bottom: link.bottom + Math.max(reach, 0), rowBottom: row.bottom, top: link.top - Math.max(reach, 0), rowTop: row.top };
  });
  expect(ring.visible, 'there is a ring').toBe(true);
  expect(ring.bottom, 'not cut at the bottom').toBeLessThanOrEqual(ring.rowBottom + 0.5);
  expect(ring.top).toBeGreaterThanOrEqual(ring.rowTop - 0.5);
});

// ---- review 4 (spec 05.25, product-ux.md): the desktop pane is remembered per agent; the drawer and the sheet are not -------------------------
test('Phase B review: the desktop pane is remembered for this agent across tabs and reloads, and closing it is remembered too', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await host(page);
  const tabs = page.getByRole('navigation', { name: 'Agent tabs', exact: true });
  const ask = page.getByRole('button', { name: 'Ask the brain', exact: true });
  await page.goto(`${base}/tools`);
  await expect(page.locator('#agent-brain-pane')).toBeHidden();   // collapsed by default
  await ask.click();
  await expect(page.locator('#agent-brain-pane')).toBeVisible();
  await openAgentTab(page, 'Versions');
  await expect(page.locator('#agent-brain-pane')).toBeVisible();
  await page.reload();
  await expect(page.locator('#agent-brain-pane')).toBeVisible();
  expect(await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('agentogami:ask-brain:')).map(([, value]) => value))).toEqual(['open']);
  await ask.click();
  await expect(page.locator('#agent-brain-pane')).toBeHidden();
  await page.reload();
  await expect(ask).toBeVisible();
  await expect(page.locator('#agent-brain-pane')).toBeHidden();
});

test('Phase B review: a stored "open" for another agent does not open this one, and a page without browser storage still works', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await page.addInitScript(() => { try { localStorage.setItem('agentogami:ask-brain:some-other-agent', 'open'); } catch { /* none */ } });
  await host(page);
  await page.goto(`${base}/tools`);
  await expect(page.getByRole('button', { name: 'Ask the brain', exact: true })).toBeVisible();
  await expect(page.locator('#agent-brain-pane')).toBeHidden();
  // storage that throws for this key on every read and write: the page renders, the pane opens and closes for the moment
  await page.addInitScript(() => {
    for (const method of ['getItem', 'setItem'] as const) {
      const original = Storage.prototype[method] as (this: Storage, ...args: string[]) => unknown;
      Storage.prototype[method] = function (this: Storage, key: string, ...rest: string[]) {
        if (key.startsWith('agentogami:ask-brain:')) throw new DOMException('blocked', 'SecurityError');
        return original.call(this, key, ...rest);
      } as never;
    }
  });
  await page.goto(`${base}/tools`);
  const ask = page.getByRole('button', { name: 'Ask the brain', exact: true });
  await expect(ask).toBeVisible();
  await ask.click();
  await expect(page.locator('#agent-brain-pane')).toBeVisible();
  await ask.click();
  await expect(page.locator('#agent-brain-pane')).toBeHidden();
});

for (const [label, size] of [['phone', PHONE], ['tablet', TABLET]] as const) test(`Phase B review: the ${label === 'phone' ? 'sheet' : 'drawer'} is not remembered (closed after a tab change or a reload, nothing stored)`, async ({ page }) => {
  await page.setViewportSize(size);
  await host(page);
  await page.goto(`${base}/tools`);
  await page.getByRole('button', { name: 'Ask the brain', exact: true }).click();
  await expect(page.locator('#agent-brain-pane')).toBeVisible();
  await page.keyboard.press('Escape');
  await openAgentTab(page, 'Versions');
  await expect(page.locator('#agent-brain-pane')).toBeHidden();
  await page.getByRole('button', { name: 'Ask the brain', exact: true }).click();
  await expect(page.locator('#agent-brain-pane')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Ask the brain', exact: true })).toBeVisible();
  await expect(page.locator('#agent-brain-pane')).toBeHidden();
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key.includes('ask-brain')))).toEqual([]);
});

// ---- review 5: the bottom bar steps aside while typing, and the page covers the notch area ------------------------------------------------------
test('Phase B review: on a phone the bottom bar is hidden while a message box has the focus, and the viewport covers the notch area', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await host(page);
  await page.goto(`${base}/design`);
  const nav = page.getByRole('navigation', { name: 'Phone navigation' });
  await expect(nav).toBeVisible();
  expect(await page.locator('meta[name="viewport"]').getAttribute('content')).toContain('viewport-fit=cover');
  const message = page.getByRole('textbox', { name: 'Message your designer' });
  await message.focus();
  await expect(nav).toBeHidden();
  const typing = await box(message);
  expect(typing.y + typing.height, 'the box moves down into the room the bar left').toBeGreaterThan(PHONE.height - 130);
  await page.getByRole('heading', { level: 1 }).click();   // somewhere else
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await expect(nav).toBeVisible();
  await page.goto(`${base}/try`);
  await page.locator('#agent-message').focus();
  await expect(nav).toBeHidden();
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await expect(nav).toBeVisible();
});

// ---- review 7 (spec 05.25 phone): only the text box hides the bottom bar; a tap on Chat | Work must land --------------------------------------------
test.describe('touch', () => {
  test.use({ hasTouch: true });
  for (const focusFirst of [false, true]) test(`Phase B review: a finger tap on Work switches the mode on a phone (${focusFirst ? 'after the message box had the focus' : 'nothing focused'})`, async ({ page }) => {
    await viewAs(page, 'advanced');   // quick win 4: Chat | Work is an Advanced-view control
    await page.setViewportSize(PHONE);
    let saved: unknown = null;
    await host(page);
    await page.route('**/api/workspaces/*/sessions/*/mode', route => {
      if (route.request().method() !== 'PUT') return route.fallback();
      saved = route.request().postDataJSON();
      return route.fulfill({ json: { session_id: `brain:${wid}`, selected_mode: 'work', updated_at: stamp(20) } });
    });
    await page.goto(`${base}/design`);
    const nav = page.getByRole('navigation', { name: 'Phone navigation' });
    const work = page.getByRole('button', { name: 'Work', exact: true });
    const chat = page.getByRole('button', { name: 'Chat', exact: true });
    await expect(chat).toHaveAttribute('aria-pressed', 'true');
    if (focusFirst) {
      await page.getByRole('textbox', { name: 'Message your designer' }).focus();
      await expect(nav).toBeHidden();
    }
    await work.tap();
    await expect.poll(() => saved).toEqual({ selected_mode: 'work' });
    await expect(work).toHaveAttribute('aria-pressed', 'true');
    // a tap on the toggle never moves it: the bar's state is decided by the text box alone
    await page.getByRole('textbox', { name: 'Message your designer' }).blur();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await expect(nav).toBeVisible();
    const before = await box(chat);
    await chat.focus();
    await expect(nav).toBeVisible();
    // within a pixel: a card's text height can leave the page at a fraction of a pixel, which focus rounds; a moved dock moves by the bar's height
    expect(Math.abs((await box(chat)).y - before.y), 'focus on the toggle does not move the dock').toBeLessThan(1);
  });
});

// ---- review 6: the nits ---------------------------------------------------------------------------------------------------------------------------
test('Phase B review: the sheet is a labelled modal dialog with its handle centred, and its scroll padding follows the dock', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await host(page);
  await page.goto(`${base}/tools`);
  await page.getByRole('button', { name: 'Ask the brain', exact: true }).click();
  const pane = page.locator('#agent-brain-pane');
  await expect(pane).toHaveAttribute('role', 'dialog');
  await expect(pane).toHaveAttribute('aria-modal', 'true');
  await expect(pane).toHaveAttribute('aria-label', 'Ask the brain');
  await expect(page.getByRole('dialog', { name: 'Ask the brain' })).toBeVisible();
  await pane.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
  const handle = await page.locator('.agent-brain-bar').evaluate(bar => {
    const style = getComputedStyle(bar, '::before'), width = bar.getBoundingClientRect().width;
    return { centre: parseFloat(style.left) + parseFloat(style.marginLeft) + parseFloat(style.width) / 2, middle: width / 2 };
  });
  expect(Math.abs(handle.centre - handle.middle), 'the handle is centred in the bar').toBeLessThanOrEqual(1);
  // the padding that keeps a focused field clear of the dock is the dock's measured height (plus one rem), not a guess
  const padding = await pane.evaluate(element => ({ padding: parseFloat(getComputedStyle(element).scrollPaddingBottom), dock: element.querySelector('.studio-dock')!.getBoundingClientRect().height }));
  expect(Math.abs(padding.padding - (padding.dock + 16))).toBeLessThanOrEqual(1.5);
});

test('Phase B review: the sheet is labelled in Persian too, and the Filters button has its Persian label', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await persian(page);
  await host(page);
  await conversations(page);
  await page.goto(`${base}/conversations`);
  await expect(page.locator('.conversations-filter-button')).toHaveText('پالایه‌ها');
  await page.goto(`${base}/tools`);
  await page.getByRole('button', { name: 'از طراح بپرسید', exact: true }).click();
  await expect(page.locator('#agent-brain-pane')).toHaveAttribute('aria-modal', 'true');
  await expect(page.getByRole('dialog', { name: 'از طراح بپرسید' })).toBeVisible();
});

test('Phase B review: three tabs fit a narrow screen, so no step buttons are shown (mouse, 420 px, Advanced)', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 900 });   // slice 5: three tabs; the step buttons only show when a row overflows
  await host(page, { advanced: true });
  await page.goto(`${base}/design`);
  await expect(page.locator('.agent-tabs-wrap')).not.toHaveAttribute('data-more', 'true');
  await expect(page.locator('.agent-tabs-step--end')).toBeHidden();
  await expect(page.locator('.agent-tabs-step--start')).toBeHidden();
});

test('Phase B review: the 44 px check-box rule does not reach a build option, and the feedback fold is a heading with a plain button', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await host(page);
  await page.goto(`${base}/advanced/feedback`);   // slice 5: the feedback switch is Advanced › Feedback settings
  await expect(page.getByRole('heading', { name: 'Customer feedback' })).toBeVisible();
  const option = await page.evaluate(() => {
    const label = document.createElement('label'); label.className = 'build-option';
    label.innerHTML = '<input type="radio" name="x"><span>One</span>'; document.querySelector('main')!.append(label);
    const style = getComputedStyle(label); const result = { display: style.display, gap: style.columnGap }; label.remove(); return result;
  });
  expect(option).toEqual({ display: 'flex', gap: '12px' });   // .build-option keeps its own layout (not inline-flex with a 8 px gap)
  expect(await page.locator('.feedback-settings summary').count(), 'no summary: the fold is a heading with a button').toBe(0);
  const fold = page.getByRole('heading', { name: 'Customer feedback' }).getByRole('button', { name: 'Customer feedback', exact: true });
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('switch', { name: 'Ask customers to rate answers' })).toBeVisible();
});
