import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { sseStream } from './e2e-b-lib';
import { HASH, journeyHost, liveView, moveTo, runResult, WS, type JourneyState, type Step } from './journey-fixtures';
import { nextOf } from './next-fixture';

/** The UI re-score of 2026-12-02 (score 7/10) and proof round 2 (bugs 4, 6, 7, 10): what still cost points, each fixed and pinned here. The
 * host is answered at the network edge (journey-fixtures). The attack rule holds throughout: no card or strip posts a decision without the
 * person's click. SHOT_DIR receives the changed screens in both themes, on a phone and in Persian. */
const design = `/workspaces/${WS}/agent/design`;
const quietText = 'Help my customers with return questions from my shop website.';
const strip = (page: Page) => page.getByRole('region', { name: 'Where things stand' });
const speak = (page: Page, language: 'en' | 'fa') => page.addInitScript(lang => { try { localStorage.setItem('agentogami_studio_language', lang); } catch { /* optional */ } }, language);

async function open(page: Page, state: JourneyState, step: Step, live?: Record<string, unknown>) {
  moveTo(state, step);
  if (live) state.live = live;
  await page.goto(design);
  await expect(page.getByText(quietText).first()).toBeVisible({ timeout: 15_000 });
}

/** On screen, and nothing (the docked message box) is drawn over its middle. */
async function uncovered(locator: Locator): Promise<boolean> {
  return locator.evaluate(element => {
    const box = element.getBoundingClientRect();
    if (box.bottom <= 0 || box.top >= innerHeight || box.width === 0) return false;
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return hit !== null && (hit === element || element.contains(hit));
  });
}

const numbersOf = (over: Record<string, unknown> = {}) => ({ period: 'this_week', first_day: '2026-11-30', last_day: '2026-12-06', feedback: true, signals: true,
  conversations: 4, answered: 3, handed_off: 0, not_picked_up: 0, failed: 0, unfinished: 1, asked: 3, resolved: 1, said_no: 1, unconfirmed: 1,
  thumbs_up: 1, thumbs_down: 1, unsure: 0, people: 4, solved: 1, unhappy: 3, negative: 1, replies: 6, reply_p50_ms: 1800,
  cost_micro: 250_000, currency: 'USD', first_word_calls: 0, first_word_p50_ms: null, ...over });
const ok = { state: 'ok', reason: null, message: null };
const serving = (over: Record<string, unknown> = {}) => liveView({ status: 'live', version: { name: 'Returns helper', version: 'v1', spec_hash: HASH },
  can_stop: true, ...over });
const team = serving({ audience: 'internal', public_chat: 'internal', team_chat: 'ready', public_key: 'gl0123456789abcdef012345' });
const stamp = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
const row = (id: string, preview: string, over: Record<string, unknown> = {}) => ({ session_id: id, started: stamp(30), last_active: stamp(2),
  channel: 'widget', language: 'en', turns: 4, up: 1, down: 0, flag: 0, visitor: { kind: 'signed', id: '319ef51c' }, preview, source: 'live', outcome: 'answered',
  unhappy: false, sentiment: 'neutral', reply_ms: 2400, cost_micro: 41_000, tags: [], ...over });

async function withNumbers(page: Page, numbers: Record<string, unknown>, rows: unknown[] = []) {
  await page.route(url => url.pathname.startsWith(`/api/workspaces/${WS}/conversations`), route => {
    const path = new URL(route.request().url()).pathname.slice(`/api/workspaces/${WS}/conversations`.length);
    if (path === '/numbers') return route.fulfill({ json: { period: 'this_week', first_day: numbers.first_day, last_day: numbers.last_day, live: ok, numbers, credits: null, pays_in: 'currency', raised_waiting: 0 } });
    if (path === '' || path === '/') return route.fulfill({ json: { items: rows, next_cursor: null, live: ok, test: ok } });
    const found = rows.find(item => `/live/${(item as { session_id: string }).session_id}` === path) as Record<string, unknown> | undefined;
    if (found) return route.fulfill({ json: { source: 'live', state: ok, conversation: { ...found, total_turns: 1, truncated: false,
      turns: [{ run_id: 'run-c1', at: found.started, state: 'done', question: found.preview, answer: 'You can return them within 30 days.', sources: [], ratings: [], review_state: null }] } } });
    if (path.includes('/turns/')) return route.fulfill({ json: { calls: [] } });
    return route.fulfill({ status: 404, json: { detail: 'none' } });
  });
}

// Item 1: on a phone the docked message box covered the one action.
test('item 1: on a phone, the strip\'s jump lands on the page card with its Read button above the message box', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await journeyHost(page, 'pages');
  await open(page, state, 'pages');
  await strip(page).getByRole('link', { name: 'Choose the pages' }).click();
  const read = page.getByRole('button', { name: /^Read \d+ pages?$/ });
  await expect.poll(() => uncovered(read), { message: 'the Read button is on screen and not under the message box' }).toBe(true);
  expect(state.posts).toEqual([]);
});

test('item 1: on a phone, Home\'s "Build my returns helper" card button is above the docked box once the brain answers', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await journeyHost(page, 'working');
  await page.route(url => url.pathname === '/api/home/digest', route => route.fulfill({ json: { period: 'this_week', first_day: '2026-11-30', last_day: '2026-12-06',
    pays_in: 'currency', left_out: 0, agents: [{ workspace_id: WS, name: 'Returns helper', state: 'measured', live: ok, numbers: numbersOf({ conversations: 25 }), credits: null, solved_percent: 60 }] } }));
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Talk to your designer', exact: true }).fill(quietText);
  await page.getByRole('button', { name: 'Ask the brain' }).click();
  const card = page.getByRole('button', { name: 'Build my returns helper' });
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => uncovered(card), { message: 'the card\'s button is not under the box' }).toBe(true);
  expect(state.home.created).toBe(0);
});

// Item 2: one count of unhappy, the host's.
test('item 2: the strip says the host\'s unhappy count, the same number the Conversations numbers show', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  await withNumbers(page, numbersOf({ thumbs_down: 1, said_no: 1, unhappy: 3 }));
  await open(page, state, 'live');
  await expect(strip(page).locator('.status-strip-line')).toContainText('3 unhappy conversations this week');
  await strip(page).getByRole('link', { name: 'See them' }).click();
  await expect(page).toHaveURL(/\/agent\/conversations\?outcome=unhappy/);
  await page.getByRole('button', { name: 'All numbers' }).or(page.getByText('All numbers')).first().click();
  await expect(page.getByRole('link', { name: /^Open 3 Unhappy|3/ }).first()).toBeVisible();
  expect(state.posts).toEqual([]);
});

// QA walk 2026-12-14, bug 3: the header said "0 conversations this week" while User Chats listed the visitor's new one, until a reload.
test('the header\'s count of this week\'s conversations follows User Chats: a new conversation there is counted at once', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  let count = 0;
  await page.route(url => url.pathname.startsWith(`/api/workspaces/${WS}/conversations`), route => {
    const path = new URL(route.request().url()).pathname.slice(`/api/workspaces/${WS}/conversations`.length);
    const numbers = numbersOf({ conversations: count, answered: count, unhappy: 0, negative: 0, thumbs_down: 0, said_no: 0 });
    if (path === '/numbers') return route.fulfill({ json: { period: 'this_week', first_day: numbers.first_day, last_day: numbers.last_day, live: ok, numbers, credits: null, pays_in: 'currency', raised_waiting: 0 } });
    if (path === '' || path === '/') return route.fulfill({ json: { items: count ? [row('visitor-1', 'Do you deliver on Sundays?')] : [], next_cursor: null, live: ok, test: ok } });
    return route.fulfill({ status: 404, json: { detail: 'none' } });
  });
  await open(page, state, 'live');
  const line = strip(page).locator('.status-strip-line');
  await expect(line).toContainText('0 conversations this week');
  count = 1;   // a visitor chats on the public page meanwhile
  await page.getByRole('navigation', { name: 'Agent tabs', exact: true }).getByRole('link', { name: 'User Chats' }).click();
  await expect(page.getByText('Do you deliver on Sundays?').first()).toBeVisible();
  await expect(line).toContainText('1 conversation this week');
  if (process.env.SHOT_DIR) {
    mkdirSync(process.env.SHOT_DIR, { recursive: true });
    await page.screenshot({ path: join(process.env.SHOT_DIR, 'user-chats-header-count-1440-light.png') });
  }
  expect(state.posts).toEqual([]);
});

// Item 3: a name is never translated.
test('item 3: in Persian an agent named "Reads …" keeps its name and its letter; only the unnamed placeholder is translated', async ({ page }) => {
  const name = 'Reads incoming support requests and drafts one reply for each';
  await speak(page, 'fa');
  await journeyHost(page, 'live');
  await page.route(url => url.pathname === '/api/home', route => route.fulfill({ json: { agents: [
    { workspace_id: WS, name, status: 'draft', version: null, spend: null },
    { workspace_id: 'ws_bbbbbbbbbbbb', name: 'New agent', status: 'draft', version: null, spend: null }] } }));
  await page.goto('/');
  const card = page.getByRole('region', { name, exact: true });
  await expect(card.getByRole('heading', { level: 3 })).toHaveText(name);
  await expect(card.locator('.home-agent-initial')).toHaveText('R');
  await expect(page.getByRole('heading', { level: 3, name: 'New agent' })).toHaveCount(0);   // the placeholder is in Persian
});

// Item 4: Home on a phone leads with the box.
test('item 4: Home on a phone puts the box first, folds agents with no conversations to one line, and has one way to start', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await journeyHost(page, 'live');
  const quiet = numbersOf({ conversations: 0, people: 0, solved: 0, unhappy: null, unsure: null, reply_p50_ms: null, cost_micro: null, currency: null, replies: 0 });
  await page.route(url => url.pathname === '/api/home/digest', route => route.fulfill({ json: { period: 'this_week', first_day: '2026-11-30', last_day: '2026-12-06',
    pays_in: 'currency', left_out: 0, agents: [
      { workspace_id: WS, name: 'Client Call Notes', state: 'measured', live: ok, numbers: quiet, credits: null, solved_percent: null },
      { workspace_id: 'ws_bbbbbbbbbbbb', name: 'Weekly sales', state: 'measured', live: ok, numbers: quiet, credits: null, solved_percent: null }] } }));
  await page.goto('/');
  const box = page.getByRole('textbox', { name: 'Talk to your designer', exact: true });
  await expect(box).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => uncovered(box), { message: 'the box is on the first screen' }).toBe(true);
  const digest = page.getByRole('region', { name: 'This week across your live agents' });
  await expect(digest).toContainText('Client Call Notes');
  await expect(digest).toContainText('No conversations yet');
  await expect(digest.getByText('Not measured')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'New agent', exact: true })).toHaveCount(0);
  expect(state.posts).toEqual([]);
});

// Item 5: the key card speaks plainly, and one key is one card.
test('item 5: the key card says Save the key and Check it works, no "ref", and one key is one card with its own Skip', async ({ page }) => {
  const state = await journeyHost(page, 'key');
  let waived: unknown = null;
  await page.route(url => url.pathname.endsWith('/designer/sources/waive'), route => {
    waived = route.request().postDataJSON();
    state.review = { ...state.review, sources: [{ key: 'shop-key', kind: 'connection', state: 'waived', service: 'Shop' }] };
    return route.fulfill({ json: state.review });
  });
  await open(page, state, 'key');
  const card = page.locator('[data-card="key"]');
  await expect(card).toHaveCount(1);
  await expect(card.getByRole('button', { name: 'Save the key' })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Check it works' })).toBeVisible();
  await expect(card).toContainText('Not saved yet');
  await expect(card).not.toContainText(/ref\b|credential/i);
  await expect(page.getByRole('region', { name: 'Sources you named' })).toHaveCount(0);
  expect(state.posts).toEqual([]);
  await card.getByRole('button', { name: 'Skip Shop' }).click();
  await expect.poll(() => waived).not.toBeNull();
});

test('item 5: in Persian the key card\'s buttons are Persian', async ({ page }) => {
  await speak(page, 'fa');
  const state = await journeyHost(page, 'key');
  await open(page, state, 'key');
  const card = page.locator('[data-card="key"]');
  await expect(card.getByRole('button').first()).toBeVisible();
  await expect(card).not.toContainText(/Save the key|Check it works|Not saved yet|Store credential/);
});

// Item 6: the numbers block never pushes the inbox off a phone's screen.
test('item 6: with few conversations the numbers are one line; the list starts on the first screen; the detail says when in words', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await journeyHost(page, 'live');
  const rows = [row('s1', 'Can I return shoes I bought 40 days ago without the receipt?')];
  await withNumbers(page, numbersOf({ conversations: 1, people: 1, solved: 1, unhappy: 0 }), rows);
  moveTo(state, 'live');
  await page.goto(`/workspaces/${WS}/agent/conversations`);
  const first = page.getByText(rows[0].preview).first();
  await expect(first).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => uncovered(first), { message: 'the first conversation is on the first screen' }).toBe(true);
  await expect(page.getByText('Counted from what happened on these days', { exact: false })).toBeHidden();
  await first.click();
  const started = page.locator('time').filter({ hasText: /^Started / }).first();
  await expect(started).toHaveText(/ago|yesterday/);
  await expect(started).not.toHaveText(/\d{1,2}:\d\d/);
  expect(state.posts).toEqual([]);
});

// Item 7: proof round 2.
test('item 7: after a reload a live agent\'s card is the live card even when the first live read fails, never "Go live requested"', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  let fails = 1;
  await page.route(url => url.pathname.endsWith('/designer/live'), route => fails-- > 0 ? route.fulfill({ status: 502, json: { detail: 'bad gateway' } }) : route.fallback());
  await open(page, state, 'live', team);
  const card = page.getByRole('region', { name: 'Go live' });
  await expect(card).not.toContainText('Go live requested');
  await expect(card).not.toContainText('is going live');
  await card.getByRole('button', { name: 'Try again' }).click();
  await expect(card).toContainText('Version 1 is live');
});

test('item 7: a live team agent that needs a restart for its team chat says so in the strip and on the card; the strip only jumps', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  await open(page, state, 'live', { ...team, team_chat: 'restart_needed' });
  await expect(strip(page).locator('.status-strip-line')).toContainText('Restart once to open its team chat');
  await strip(page).getByRole('link', { name: 'Restart it' }).click();
  await expect.poll(() => page.evaluate(() => document.activeElement?.textContent ?? '')).toContain('Restart it now');
  await page.waitForTimeout(300);
  expect(state.posts, 'the strip\'s jump posts nothing').toEqual([]);
});

test('item 7: once the Go live click is recorded the strip stops offering Go live at once, even while its own read is stale', async ({ page }) => {
  const state = await journeyHost(page, 'built');
  await open(page, state, 'built');
  // the host's `/next` as it was before the click, answered until the test ends (a read that has not caught up)
  const stale = nextOf(WS, { review: structuredClone(state.review), live: structuredClone(state.live), read: 0, version: 1, run: { ...state.run, run_id: state.runId }, approvals: [] });
  await page.route(url => url.pathname.endsWith(`/${WS}/next`), route => route.fulfill({ json: stale }));
  await page.getByRole('region', { name: 'Go live' }).getByRole('button', { name: 'Approve and go live' }).click();
  await expect.poll(() => state.posts.map(post => post.path.split('/').slice(-2).join('/'))).toEqual(['review/approval', 'designer/deliver']);
  await expect(strip(page).getByRole('link', { name: /go live/i })).toHaveCount(0, { timeout: 2000 });
  await expect(strip(page).locator('.status-strip-line')).toContainText('Going live');
});

test('item 7: the quiet designer: the strip offers no "Go ahead with what you have" (the designer may be asking for files)', async ({ page }) => {
  const state = await journeyHost(page, 'quiet');
  await open(page, state, 'quiet');
  await expect(strip(page).locator('.status-strip-line')).toContainText('Your designer finished its turn');
  await expect(strip(page).getByRole('button').or(strip(page).getByRole('link'))).toHaveCount(0);
});

test('item 7: "Ask the designer to build this draft" sends that request on the person\'s click, and nothing before it', async ({ page }) => {
  const state = await journeyHost(page, 'quiet');
  moveTo(state, 'quiet');
  state.review = { ...state.review, draft: { ready: true, purpose: 'Answer return questions', report: ['Answers from the return policy page'], untested: [], sources: [] } };
  await page.goto(design);
  const ask = page.getByRole('button', { name: 'Ask the designer to build this draft' });
  await expect(ask).toBeEnabled({ timeout: 15_000 });
  await page.waitForTimeout(300);
  expect(state.posts).toEqual([]);
  await ask.click();
  await expect.poll(() => state.posts.filter(post => /\/sessions\/.+\/runs$/.test(post.path)).map(post => post.body.input))
    .toEqual(['Please build the first draft from what you have learned so I can try it.']);
});

test('item 7: a data task in the inline try runs in Work mode by itself, once; the person never picks a mode', async ({ page }) => {
  const state = await journeyHost(page, 'try');
  const starts: Record<string, unknown>[] = [];
  const modes: unknown[] = [];
  await page.route(url => /\/agent\/runs$/.test(url.pathname), route => {
    starts.push(route.request().postDataJSON());
    return route.fulfill({ status: 202, json: { run_id: `try-${starts.length}` } });
  });
  await page.route(url => /\/agent\/runs\/try-\d$/.test(url.pathname), route => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1)!;
    return route.fulfill({ json: id === 'try-1'
      ? runResult({ run_id: id, output: { required_capability: 'exec' }, original_request: { run_id: id, session_id: `agent:${WS}`, mode: 'chat',
        input: 'week,sales\n1,100', attachment_refs: [] } })
      : runResult({ run_id: id, output: 'Week 1 sold 100.' }) });
  });
  await page.route(url => url.pathname.endsWith(`/sessions/${encodeURIComponent(`agent:${WS}`)}/mode`) || url.pathname.endsWith(`/sessions/agent:${WS}/mode`), route => {
    if (route.request().method() === 'PUT') { modes.push(route.request().postDataJSON()); return route.fulfill({ json: { session_id: `agent:${WS}`, selected_mode: 'work', updated_at: null } }); }
    return route.fulfill({ json: { session_id: `agent:${WS}`, selected_mode: modes.length ? 'work' : 'chat', updated_at: null } });
  });
  await open(page, state, 'try');
  const card = page.getByRole('region', { name: 'Try it' });
  await card.getByRole('button', { name: 'Try it here' }).click();
  const box = card.getByRole('textbox', { name: 'Message your agent' });
  await box.fill('week,sales\n1,100');
  await box.press('Enter');
  await expect(card).toContainText('Week 1 sold 100.', { timeout: 10_000 });
  await expect(card.getByRole('button', { name: 'Switch to Work and run' })).toHaveCount(0);
  expect(modes).toEqual([{ selected_mode: 'work' }]);
  expect(starts.map(body => [body.input, body.mode ?? 'chat'])).toEqual([['week,sales\n1,100', 'chat'], ['week,sales\n1,100', 'work']]);
  expect(state.posts.filter(post => /\/designer\//.test(post.path))).toEqual([]);
});

// Item 8: smaller things.
test('item 8: one name for the designer; counters say one source; a step never repeats "Working"', async ({ page }) => {
  const state = await journeyHost(page, 'quiet');
  await page.route(url => url.pathname.endsWith(`/${WS}/next`), route => route.fulfill({ json: nextOf(WS, { review: state.review, live: state.live, read: 1,
    pageChoice: state.pageChoice, version: null, run: { ...state.run, run_id: state.runId }, approvals: state.approvals }) }));
  await open(page, state, 'quiet');
  const pane = page.getByRole('complementary', { name: 'Design conversation' });
  await expect(pane.locator('.studio-pane-title')).toHaveText('Your designer');
  await expect(pane.locator('.studio-focus')).toHaveCount(0);
  await expect(strip(page).locator('.status-strip-line')).toContainText('1 source read');
  await expect(strip(page).locator('.status-strip-line')).not.toContainText('1 sources');
});

test('item 8: a team agent\'s conversations are labelled team chat, with no raw visitor id', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  const rows = [row('s1', 'What are the action items from today\'s call?')];
  await withNumbers(page, numbersOf({ conversations: 1 }), rows);
  moveTo(state, 'live');
  state.live = team;
  await page.goto(`/workspaces/${WS}/agent/conversations`);
  await expect(page.getByText(rows[0].preview).first()).toBeVisible({ timeout: 15_000 });
  const list = page.locator('.conversations-list');
  await expect(list.getByText('Chat page / widget')).toHaveCount(0);
  await expect(list.getByText('319ef51c')).toHaveCount(0);
  await expect(list.getByText('Team chat').first()).toBeVisible();
  await expect(list.getByText('Your team').first()).toBeVisible();
});

test('item 8: Settings shows no model route in the Simple view, and a public agent whose link is off is not called "Live" on the Use your agent tab', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  moveTo(state, 'live');
  state.live = serving({ audience: 'customer', public_chat: 'ready', public_link: 'off', route: { kind: 'gateway', provider: null, region: null, scope: null, models: {}, exception: null, refused: false } });
  await page.goto(`/workspaces/${WS}/agent/settings`);
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Model route', { exact: false })).toHaveCount(0);
  // The chat page and its link moved from Settings to the Use your agent tab: a link that is off is said there, and the page is not called "Live".
  await page.goto(`/workspaces/${WS}/agent/use`);
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Your public link is off', { exact: false }).first()).toBeVisible();
  await expect(page.getByText(/Chat page · Live/)).toHaveCount(0);
  await expect(page.getByText('Model route', { exact: false })).toHaveCount(0);
});

test('the re-score fixes in both themes, on a phone and in Persian', async ({ page }) => {
  const dir = process.env.SHOT_DIR;
  test.skip(!dir, 'pictures only when SHOT_DIR is set');
  test.setTimeout(240_000);
  mkdirSync(dir!, { recursive: true });
  for (const [language, theme, width] of [['en', 'dark', 390], ['en', 'light', 390], ['fa', 'dark', 390], ['en', 'dark', 1440], ['fa', 'light', 1440]] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript(([value, lang]) => { localStorage.setItem('agentogami_theme', value); localStorage.setItem('agentogami_studio_language', lang); }, [theme, language]);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const state = await journeyHost(page, 'pages');
    const events = await sseStream(page);
    try {
      const look = `${width}-${language}-${theme}`;
      await open(page, state, 'pages');
      await strip(page).getByRole('link').first().click();
      await page.waitForTimeout(800);
      await page.screenshot({ path: join(dir!, `rescore-pages-jump-${look}.png`) });
      await open(page, state, 'key');
      await page.locator('[data-card="key"]').scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(dir!, `rescore-key-${look}.png`) });
      await open(page, state, 'quiet');
      await page.screenshot({ path: join(dir!, `rescore-quiet-${look}.png`) });
      await open(page, state, 'live', { ...team, team_chat: 'restart_needed' });
      await page.screenshot({ path: join(dir!, `rescore-live-restart-${look}.png`) });
      await page.goto('/');
      await expect(page.getByRole('textbox').first()).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(dir!, `rescore-home-${look}.png`) });
      await page.goto(`/workspaces/${WS}/agent/conversations`);
      await page.waitForTimeout(1200);
      await page.screenshot({ path: join(dir!, `rescore-conversations-${look}.png`) });
    } finally { await events.close(); await page.unrouteAll({ behavior: 'ignoreErrors' }); }
  }
  void runResult;
});
