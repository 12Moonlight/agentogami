import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { sseStream } from './e2e-b-lib';
import { nextOf } from './next-fixture';
import { journeyHost, moveTo, WS, type JourneyState, type Step } from './journey-fixtures';

/** Studio redesign slice 2: the status strip says the true state and the one thing the person can do, at every step of the journey, and
 * never decides anything itself (plan 2.2 and 2.3): each of its actions jumps to the card, links to a page or fills the message box,
 * and no click on it posts. SHOT_DIR receives one picture per step, light and dark, 1440 and 390, and a Persian one. */
const design = `/workspaces/${WS}/agent/design`;
const strip = (page: Page) => page.getByRole('region', { name: 'Where things stand' });

const EXPECT: [Step, RegExp, string | null, string | null][] = [
  // step, the line, the action's label, the card the jump lands in
  ['working', /^Working/, null, null],
  // proof round 2, bug 7a: no suggested words while the designer may be asking for files; the box is right there
  ['quiet', /Your designer finished its turn.*nothing is built yet/, null, null],
  ['pages', /\d+ of \d+ pages are ticked, nothing read yet/, 'Choose the pages', 'pages'],
  ['key', /It needs the key for Shop/, 'Add the key', 'key'],
  ['build', /Your designer is ready to build/, 'Review the build', 'build'],
  ['testing', /You can go live now; the test goes on beside it.*testing 12 of 40/, 'Go live', 'golive'],
  ['built', /Ready to go live.*18 of 20 tests passed/, 'Approve and go live', 'golive'],
  ['going-live', /Going live, usually about a minute/, null, null],
  ['live', /Nothing needs you/, null, null],
  ['new-version', /Version 2 is ready/, 'See what changed', 'version'],
  ['trouble', /The last step did not finish: it failed/, 'Try again', 'trouble'],
];

async function open(page: Page, state: JourneyState, step: Step) {
  moveTo(state, step);
  await page.goto(design);
  await expect(page.getByText('Help my customers with return questions from my shop website.')).toBeVisible({ timeout: 15_000 });
}

test('the strip shows the true state and one next step at every step, and its click only jumps to the card', async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await journeyHost(page, 'working');
  const events = await sseStream(page);
  try {
    for (const [step, line, label, card] of EXPECT) {
      await open(page, state, step);
      await expect(strip(page).locator('.status-strip-line')).toHaveText(line);
      const actions = strip(page).getByRole('button').or(strip(page).getByRole('link'));
      if (label === null) { await expect(actions).toHaveCount(0); continue; }
      await expect(actions).toHaveCount(1);
      await expect(actions).toHaveText(label);
      state.posts.length = 0;
      await actions.click();
      if (card) await expect.poll(() => page.evaluate(target => !!document.activeElement?.closest(`[data-card="${target}"]`), card),
        { message: `the jump puts the focus in the ${card} card` }).toBe(true);
      else await expect(page.getByRole('textbox', { name: 'Message your designer' })).toHaveValue('Go ahead with what you have.');
      // 2.3, the attack: the strip decides nothing; a click on it never posts.
      await page.waitForTimeout(300);
      expect(state.posts, `${step}: the strip's click posted`).toEqual([]);
    }
    // The working line carries a clock that moves.
    await open(page, state, 'working');
    await expect(strip(page)).toContainText(/\d+s|\d+:\d\d/);
  } finally { await events.close(); }
});

test('built, with the Go live card on screen: the card holds the one primary "Approve and go live"; the strip only points to it', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await journeyHost(page, 'working');
  await open(page, state, 'built');
  const sheet = page.locator('#origami-sheet');
  const pointer = strip(page).getByRole('link', { name: 'Approve and go live', exact: true });
  const deciding = sheet.getByRole('region', { name: 'Go live' }).getByRole('button', { name: 'Approve and go live', exact: true });
  // The card is on another sheet tab: the strip's pointer is the page's one way there, so it is the primary.
  await sheet.getByRole('tab', { name: 'Knowledge', exact: true }).click();
  await expect(deciding).toHaveCount(0);
  await expect(pointer).toHaveClass(/ui-button--primary/);
  // The card is on screen: its button is the one primary, and the strip's pointer steps back to a secondary link that still jumps.
  await sheet.getByRole('tab', { name: /^Tests/ }).click();
  await expect(deciding).toBeVisible();
  await expect(pointer).toHaveClass(/ui-button--secondary/);
  await expect(pointer).not.toHaveClass(/ui-button--primary/);
  await expect(page.locator('.ui-button--primary', { hasText: 'Approve and go live' })).toHaveCount(1);
  state.posts.length = 0;
  await pointer.click();
  await expect(deciding).toBeFocused();
  await page.waitForTimeout(300);
  expect(state.posts, 'the pointer decides nothing').toEqual([]);
});

test('the quiet designer (S1): the strip leaves the next word to the person, suggests none and sends nothing', async ({ page }) => {
  const state = await journeyHost(page, 'quiet');
  await page.goto(design);
  await expect(strip(page).locator('.status-strip-line')).toContainText('Your designer finished its turn');
  await expect(strip(page).getByRole('button', { name: 'Go ahead with what you have' })).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(state.posts).toEqual([]);
});

test('a message sent while the designer works is said to wait (L4); one that does not arrive is said, with Try again (R1)', async ({ page }) => {
  const state = await journeyHost(page, 'working');
  const events = await sseStream(page);
  try {
    await page.goto(design);
    const box = page.getByRole('textbox', { name: 'Message your designer' });
    await box.fill('Also read the FAQ page.');
    await box.press('Enter');
    await expect(strip(page).locator('.status-strip-line')).toContainText('your message is queued and goes when your designer is free');
    moveTo(state, 'quiet');
    state.startReply = { status: 500, json: { detail: 'internal error' } };
    await page.goto(design);
    await box.fill('Go on please.');
    await box.press('Enter');
    await expect(strip(page).locator('.status-strip-line')).toHaveText(/Your message did not reach your designer/);
    await strip(page).getByRole('link', { name: 'Try again' }).click();
    await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('[data-card="trouble"]'))).toBe(true);
  } finally { await events.close(); }
});

test('out of credits (R2): a 402 is said in plain words with the way to add credits', async ({ page }) => {
  const state = await journeyHost(page, 'quiet');
  state.startReply = { status: 402, json: { detail: { code: 'insufficient_credits', message: 'Out of credits.', upgrade_url: '/pricing' } } };
  await page.goto(design);
  const box = page.getByRole('textbox', { name: 'Message your designer' });
  await box.fill('Go on please.');
  await box.press('Enter');
  await expect(strip(page).locator('.status-strip-line')).toHaveText(/You are out of credits/);
  await expect(strip(page).getByRole('link', { name: 'Add credits' })).toHaveAttribute('href', '/settings/billing');
});

// Only the out-of-credits code says "You are out of credits": a plan refusal (the dialog says what the plan lacks) leaves the header alone.
for (const code of ['plan_required', 'agent_paused'] as const) {
  test(`a ${code} refusal does not make the header say "out of credits"`, async ({ page }) => {
    const state = await journeyHost(page, 'quiet');
    state.startReply = { status: 402, json: { detail: { code, message: 'Your plan does not include this.' } } };
    await page.goto(design);
    const box = page.getByRole('textbox', { name: 'Message your designer' });
    await box.fill('Go on please.');
    const refused = page.waitForResponse(response => response.status() === 402);
    await box.press('Enter');
    await refused;
    await page.waitForTimeout(500);   // the event is dispatched after the answer is read
    await expect(strip(page).locator('.status-strip-line')).not.toHaveText(/out of credits/i);
    await expect(strip(page).getByRole('link', { name: 'Add credits' })).toHaveCount(0);
  });
}

// S1-G17: signed out with Google sign-in on (a first visit, or a builder whose access ended), an agent's address shows the sign-in
// welcome, not the designer's page with its strip, error boxes and message box (before, the strip said "Sign in to continue" over them).
test('signed out: an agent\'s page is the sign-in welcome, not the designer page', async ({ page }) => {
  await journeyHost(page, 'quiet');
  await page.addInitScript(() => { localStorage.removeItem('agentogami_token'); });
  await page.route(url => url.pathname === '/api/auth/session', route => route.fulfill({ json: { signed_in: false, google: true, email: null, name: null } }));
  const asked: string[] = [];
  page.on('request', request => { const path = new URL(request.url()).pathname; if (path.startsWith(`/api/workspaces/${WS}`)) asked.push(path); });
  await page.goto(design);
  await expect(page.getByText('Your agents will appear here after you sign in.')).toBeVisible();
  await expect(page.getByText('Continue with Google').first()).toBeVisible();
  await expect(strip(page)).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Message your designer' })).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(asked, 'nothing of the agent is asked of the host').toEqual([]);
});

test('the strip in both themes, on a phone and in Persian', async ({ page }) => {
  test.setTimeout(180_000);
  const dir = process.env.SHOT_DIR;
  if (!dir) test.skip();
  mkdirSync(dir!, { recursive: true });
  const state = await journeyHost(page, 'built');
  const events = await sseStream(page);
  try {
    for (const theme of ['dark', 'light'] as const) for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.addInitScript(value => { localStorage.setItem('agentogami_theme', value); }, theme);
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height });
      for (const step of ['working', 'quiet', 'built', 'live', 'trouble'] as const) {
        await open(page, state, step);
        await page.waitForTimeout(900);   // the buttons' entrance has settled
        await page.screenshot({ path: join(dir!, `strip-${step}-${width}-${theme}.png`) });
      }
    }
    await page.addInitScript(() => { localStorage.setItem('agentogami_studio_language', 'fa'); localStorage.setItem('agentogami_theme', 'dark'); });
    await page.setViewportSize({ width: 1440, height: 900 });
    moveTo(state, 'built');
    await page.goto(design);
    await expect(strip(page).locator('.status-strip-line')).toContainText('آمادهٔ فعال شدن');
    await page.screenshot({ path: join(dir!, 'strip-built-1440-fa.png') });
  } finally { await events.close(); }
});

test(' (proof round 2): a test none of whose questions ran reads "not tested" in the strip and the Go live card, never "0 of 17"', async ({ page }) => {
  const state = await journeyHost(page, 'built');
  moveTo(state, 'built');
  const gates = state.review.gates as Record<string, unknown>;
  state.review = { ...state.review, test: { state: 'not_run', passed: null, of: 17 }, gates: { ...gates, passed: 0, of: 17, invalid: 17 } };
  await page.goto(design);
  await expect(page.getByText('Help my customers with return questions from my shop website.')).toBeVisible({ timeout: 15_000 });
  await expect(strip(page).locator('.status-strip-line')).toContainText('not tested: 17 test questions could not run');
  const card = page.getByRole('region', { name: 'Go live' });
  await expect(card).toContainText('Not tested: none of its 17 test questions could run');
  await expect(page.locator('body')).not.toContainText('0 of 17');
  await expect(page.locator('body')).not.toContainText('found things to improve');
});

test('before its first read answers, the strip of a built agent says nothing, never "Draft · nothing is built yet"', async ({ page }) => {
  const state = await journeyHost(page, 'built');
  moveTo(state, 'testing');
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  // registered after the journey host, so it answers first: the agent's read is held, as a slow answer during a self-test is
  await page.route(url => url.pathname.endsWith(`/${WS}/next`), async route => { await held; await route.fallback(); });
  await page.goto(design);
  await expect(page.getByText('Help my customers with return questions from my shop website.')).toBeVisible({ timeout: 15_000 });
  await expect(strip(page)).toHaveAttribute('aria-busy', 'true');
  await expect(strip(page)).not.toContainText('nothing is built yet');
  await expect(strip(page)).not.toContainText('Draft');
  release();
  await expect(strip(page).locator('.status-strip-line')).toContainText('testing 12 of 40');
});

test('a live agent stopped at its day limit: the strip says so with the amount and the time, offers words for the designer only, and clears once it answers again', async ({ page }) => {
  await page.clock.install();
  const state = await journeyHost(page, 'live');
  let stopped = true;
  // Registered after the journey host, so it answers first: the served agent's desk said it stopped at its day limit today
  await page.route('**/api/live-inbox', route => route.fulfill({ json: { staff: true, count: 0, agents: [
    { workspace_id: WS, agent_name: 'Returns helper', state: { state: 'ok' }, approvals: [], missed: [], day_limit: stopped ? {
      amount: '5.00', currency: 'USD', display: 'USD 5.00', stopped_at: '2026-12-10T14:05:09+00:00', until: '2026-12-11T00:00:00+00:00' } : null }] } }));
  await page.goto(design);
  await expect(strip(page).locator('.status-strip-line')).toContainText(
    'Your agent reached its daily spending limit of USD 5.00 at 14:05 UTC and has stopped answering until 00:00 UTC. To raise the limit, '
    + 'tell the designer the amount; the new limit applies as soon as the new version is live.', { timeout: 15_000 });
  state.posts.length = 0;
  await strip(page).getByRole('button', { name: 'Raise the limit' }).click();
  await expect(page.getByRole('textbox', { name: 'Message your designer' })).toHaveValue("Please raise my agent's daily spending limit to ");
  expect(state.posts, "the strip's click posted").toEqual([]);
  // A version with a higher limit went live: the desk no longer says it is stopped, and the strip's next read clears the line
  stopped = false;
  await page.clock.runFor(31_000);
  await expect(strip(page).locator('.status-strip-line')).not.toContainText('daily spending limit');
});

// Production 2026-12-11: the credits ran out while the self-test ran in the background and the live agent answered visitors; no 402 reached
// the page, so the header said nothing. The line now comes from the server's own answer (GET /api/account/payment: the host's start gate),
// read again every 30 s while it says no, so it clears soon after credits are added.
async function noCredits(page: Page, step: Step, liveAgents: number) {
  const state = await journeyHost(page, step);
  const answer = { can_pay: false, code: 'insufficient_credits' as string | null };
  await page.route('**/api/account/payment', route => route.fulfill({ json: answer }));
  await page.route('**/api/live-inbox', route => route.fulfill({ json: { staff: true, count: 0, agents: Array.from({ length: liveAgents }, (_, index) => (
    { workspace_id: `ws_live${index}`, agent_name: 'Shop helper', state: { state: 'ok' }, approvals: [], missed: [], day_limit: null })) } }));
  return { state, answer };
}

test('out of credits from the server: the header says it with the way to add credits, and that live agents stopped answering only when there is one', async ({ page }) => {
  await page.clock.install();
  const { state, answer } = await noCredits(page, 'live', 1);
  await page.goto(design);
  const line = strip(page).locator('.status-strip-line');
  await expect(line).toHaveText(/You are out of credits\. Your live agents have stopped answering visitors until credits are added\./, { timeout: 15_000 });
  await expect(strip(page).getByRole('link', { name: 'Add credits' })).toHaveAttribute('href', '/settings/billing');
  expect(state.posts, 'reading the state posted nothing').toEqual([]);
  answer.can_pay = true;   // credits bought
  answer.code = null;
  await page.clock.runFor(31_000);
  await expect(line).not.toHaveText(/out of credits/);
});

test('out of credits with no live agent: one sentence, and a plan refusal from the server says nothing of credits', async ({ page }) => {
  const { answer } = await noCredits(page, 'built', 0);
  await page.goto(design);
  const line = strip(page).locator('.status-strip-line');
  await expect(line).toHaveText(/^You are out of credits/, { timeout: 15_000 });
  await expect(line).not.toHaveText(/live agents/);
  answer.code = 'plan_required';
  await page.reload();
  await expect(page.getByText('Help my customers with return questions from my shop website.')).toBeVisible({ timeout: 15_000 });
  await expect(line).not.toHaveText(/out of credits/i);
});

test('Home says the same line while the account is out of credits, in English and Persian', async ({ page }) => {
  await noCredits(page, 'live', 2);
  await page.goto('/');
  const notice = page.locator('[data-notice="no-credits"]');
  await expect(notice).toContainText('You are out of credits. Your live agents have stopped answering visitors until credits are added.', { timeout: 15_000 });
  await expect(notice.getByRole('link', { name: 'Add credits' })).toHaveAttribute('href', '/settings/billing');
  await page.evaluate(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  await page.reload();
  await expect(notice).toContainText('اعتبار شما تمام شده است. دستیارهای فعال شما تا افزودن اعتبار به بازدیدکنندگان پاسخ نمی‌دهند.', { timeout: 15_000 });
});

test('a draft the designer has had no turn on says nothing of a finished turn; once it has had one, the strip says so', async ({ page }) => {
  const state = await journeyHost(page, 'quiet');
  // the host's read for a draft just created: no designer run yet
  let turned = false;
  await page.route(url => url.pathname === `/api/workspaces/${WS}/next`, route => route.fulfill({ json: nextOf(WS, { review: state.review, live: state.live,
    run: turned ? state.run : null }) }));
  await page.goto(design);
  await expect(strip(page).getByText('Draft', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(strip(page).locator('.status-strip-line')).toHaveText('nothing is built yet');
  await expect(strip(page)).not.toContainText('finished its turn');
  // after a real finished turn the existing sentence is back
  turned = true;
  await page.reload();
  await expect(strip(page).locator('.status-strip-line')).toContainText('Your designer finished its turn');
});
