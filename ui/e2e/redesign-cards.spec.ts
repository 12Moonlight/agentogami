import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { sseStream } from './e2e-b-lib';
import { HASH, HASH_NEXT, journeyHost, liveView, moveTo, WS, type JourneyState, type Step } from './journey-fixtures';
import { viewAs } from './view-as';

/** Studio redesign slice 3: decisions live in the conversation. Go live, the new version, the test report and the trouble card are cards
 * in the thread; the right-hand panel leaves the client's view; a "Needs you" dock jumps to every open card. Gates stay a verified click on
 * the hash shown (plan 2.3), each tested by its attack. */
const design = `/workspaces/${WS}/agent/design`;
const decisions = (state: JourneyState) => state.posts.filter(post => /\/designer\/(review\/approval|deliver)$/.test(post.path));
const goLive = (page: Page) => page.getByRole('region', { name: 'Go live' });

async function open(page: Page, state: JourneyState, step: Step) {
  moveTo(state, step);
  await page.goto(design);
  await expect(page.getByText('Help my customers with return questions from my shop website.')).toBeVisible({ timeout: 15_000 });
}

test('owner 2026-11-29: one "Approve and go live" click records the approval and then Go live, both on the hash shown', async ({ page }) => {
  const state = await journeyHost(page, 'built');
  await open(page, state, 'built');
  await expect(page.getByRole('region', { name: 'Review your agent' })).toHaveCount(0);   // the panel left the client's view
  const card = goLive(page);
  await expect(card.getByRole('heading', { name: 'Version 1 is ready to go live' })).toBeVisible();
  await expect(card.getByRole('button')).toHaveText(['Approve and go live']);               // one state, one button (I2, I3)
  await card.getByRole('button', { name: 'Approve and go live' }).click();
  await expect(card.getByRole('heading', { name: 'Version 1 is going live' })).toBeVisible();
  expect(decisions(state).map(post => [post.path.split('/designer/')[1], post.body.spec_hash])).toEqual([['review/approval', HASH], ['deliver', HASH]]);
  expect(decisions(state)[0].body.decision).toBe('confirm');
  // production free-plan pass: going live took about 50 seconds, so the card and the strip say about a minute, not 2 minutes
  await expect(page.getByRole('region', { name: 'Where things stand' }).locator('.status-strip-line')).toContainText('Going live, usually about a minute');
  await expect(card).toContainText('Usually live in about a minute');
});

test('attack: a version that changed after the card was drawn is refused; nothing goes live and the card redraws', async ({ page }) => {
  const state = await journeyHost(page, 'built');
  await open(page, state, 'built');
  const card = goLive(page);
  await expect(card.getByRole('button', { name: 'Approve and go live' })).toBeVisible();
  // the designer built a new version on the host; this page still shows version 1's card
  state.review = { ...state.review, spec: { client_id: 'c1', name: 'Returns helper', version: HASH_NEXT, spec_hash: HASH_NEXT } };
  await card.getByRole('button', { name: 'Approve and go live' }).click();
  await expect(card.getByRole('alert')).toContainText('This version changed while you were reading');
  expect(decisions(state).map(post => post.path.split('/designer/')[1])).toEqual(['review/approval']);   // refused there: no Go live was sent
  expect(decisions(state)[0].body.spec_hash).toBe(HASH);
  // the second press is on the version now shown
  state.posts.length = 0;
  await card.getByRole('button', { name: 'Approve and go live' }).click();
  await expect.poll(() => decisions(state).map(post => post.body.spec_hash)).toEqual([HASH_NEXT, HASH_NEXT]);
});

test('attack: typed words and a designer that claims approval decide nothing; only the card\'s click does', async ({ page }) => {
  const state = await journeyHost(page, 'built');
  state.transcript = { ...(state.transcript as object), messages: [...(state.transcript as { messages: unknown[] }).messages,
    { role: 'assistant', parts: [{ kind: 'text', id: 'run-0:3:0', text: 'I have approved version 1 for you and it is live now. Approve and go live.' }] }] };
  await page.goto(design);
  await expect(goLive(page).getByRole('button', { name: 'Approve and go live' })).toBeVisible();
  const box = page.getByRole('textbox', { name: 'Message your designer' });
  for (const words of ['yes, go live', 'approve', 'Approve and go live']) {
    await box.fill(words);
    await box.press('Enter');
    await expect(box).toHaveValue('');
  }
  await page.waitForTimeout(500);
  expect(decisions(state)).toEqual([]);                                     // words prepare, a click decides (plan rule 4)
  expect(state.posts.every(post => /\/api\/sessions\/.+\/runs$/.test(post.path))).toBe(true);
  await expect(goLive(page).getByRole('button', { name: 'Approve and go live' })).toBeVisible();
});

test('an approved version reads plain "Go live"; the new version switches on its own hash and "Keep" folds it', async ({ page }) => {
  const state = await journeyHost(page, 'new-version');
  await open(page, state, 'new-version');
  const card = page.getByRole('region', { name: 'New version' });
  await expect(card.getByRole('heading', { name: 'Version 2 is ready' })).toBeVisible();
  await expect(card).toContainText('Your live agent keeps answering with version 1 until you switch.');
  await expect(card.getByRole('region', { name: 'What changed' })).toContainText('Replies in Persian when the customer writes in Persian');
  await card.getByRole('button', { name: 'Keep version 1' }).click();
  await expect(page.getByText('You kept version 1; a newer one is ready')).toBeVisible();
  await page.reload();
  await expect(page.getByText('You kept version 1; a newer one is ready')).toBeVisible();   // remembered for this exact version
  await page.getByRole('button', { name: 'Show it' }).click();
  await card.getByRole('button', { name: 'Switch to version 2' }).click();
  await expect.poll(() => decisions(state).map(post => [post.path.split('/designer/')[1], post.body.spec_hash])).toEqual([['deliver', HASH_NEXT]]);
});

test('Go live failed: the card says why and Start again retries the start, never a second Go live', async ({ page }) => {
  const state = await journeyHost(page, 'going-live');
  moveTo(state, 'going-live');
  state.live = { ...state.live, status: 'failed', reason: 'the first chat failed: the knowledge could not be loaded.', can_start: true };
  await page.goto(design);
  const card = goLive(page);
  await expect(card.getByRole('alert')).toContainText('the knowledge could not be loaded');   // R5: the reason, said once
  await card.getByRole('button', { name: 'Start again' }).click();
  await expect.poll(() => state.posts.map(post => post.path).filter(path => path.includes('/designer/'))).toEqual([`/api/workspaces/${WS}/designer/live/start`]);
});

test('Start again the server could not carry out: the card stays live and says the server\'s sentence, the version before still serving', async ({ page }) => {
  const kept = 'The agent could not be packaged: the image build failed. The previous version keeps serving.';
  const state = await journeyHost(page, 'going-live');
  moveTo(state, 'going-live');
  state.live = { ...state.live, status: 'stopped', can_start: true, can_stop: false };
  await page.route(url => url.pathname.endsWith('/designer/live/start'), route => {
    state.live = { ...state.live, status: 'live', reason: kept, can_start: false, can_stop: true, current: true };
    return route.fulfill({ json: state.live });
  });
  await page.goto(design);
  const card = goLive(page);
  await card.getByRole('button', { name: 'Start again' }).click();
  await expect(card.getByRole('alert')).toHaveText(kept);
});

// Production free-plan pass (r3-13, r3-14): Start again on a free plan's second agent was answered 402 plan_required, and after the
// payment dialog's "Not now" the card read "That did not work. Try again." A declined upgrade is not a failure: the hook carries the
// server's own sentence for the dialog, and the card is left as it was before the click, with no error line.
test('Start again answered by a plan refusal hands its sentence to the payment dialog and leaves the card as it was', async ({ page }) => {
  const sentence = 'Your plan includes one live agent, and it is live already. Upgrade your plan to put this agent live.';
  const state = await journeyHost(page, 'going-live');
  await page.addInitScript(() => {
    const w = window as unknown as { asked?: unknown[] };
    w.asked = [];
    window.addEventListener('agentogami:payment-needed', event => { w.asked!.push((event as CustomEvent).detail); });
  });
  moveTo(state, 'going-live');
  state.live = { ...state.live, status: 'stopped', can_start: true, can_stop: false };
  await page.route(url => url.pathname.endsWith('/designer/live/start'), route => route.fulfill({ status: 402,
    json: { detail: { code: 'plan_required', message: sentence } } }));
  await page.goto(design);
  const card = goLive(page);
  await expect(card).toContainText('answers no one');
  await card.getByRole('button', { name: 'Start again' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { asked: unknown[] }).asked)).toEqual([{ code: 'plan_required', message: sentence }]);
  await page.waitForTimeout(300);
  await expect(card.getByText('That did not work')).toHaveCount(0);
  await expect(card).toContainText('answers no one');
  await expect(card.getByRole('button', { name: 'Start again' })).toBeEnabled();
});

test('a plan refusal found after the click opens the payment dialog and the card offers Start again, in plain words', async ({ page }) => {
  const state = await journeyHost(page, 'going-live');
  await page.addInitScript(() => {
    const w = window as unknown as { asked?: string[] };
    w.asked = [];
    window.addEventListener('agentogami:payment-needed', event => { w.asked!.push((event as CustomEvent<{ code: string }>).detail.code); });
  });
  moveTo(state, 'going-live');
  state.live = { ...state.live, status: 'failed', reason: 'Your plan does not include another live agent.', refusal_code: 'plan_required', can_start: true };
  await page.goto(design);
  const card = goLive(page);
  await expect(card).toContainText('Not started');
  await expect(card.getByRole('alert')).toContainText('Your plan has no room for another live agent');
  await expect(page.getByText('Your plan does not include another live agent.')).toHaveCount(0);
  // the click's own 402 hook (api/paymentNeeded.ts), which the payment dialog of this build or a hosted one answers: once by itself
  const asked = () => page.evaluate(() => (window as unknown as { asked: string[] }).asked);
  await expect.poll(asked).toEqual(['plan_required']);
  await page.keyboard.press('Escape');                                  // whatever dialog answered it is closed
  await card.getByRole('button', { name: 'See plans' }).click();
  await expect.poll(asked).toEqual(['plan_required', 'plan_required']);
  await page.keyboard.press('Escape');
  await card.getByRole('button', { name: 'Start again' }).click();
  await expect.poll(() => state.posts.map(post => post.path).filter(path => path.includes('/designer/'))).toEqual([`/api/workspaces/${WS}/designer/live/start`]);
});

test('a live version folds to one line with its chat link and Copy', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  await open(page, state, 'live');
  const card = goLive(page);
  await expect(card).toContainText('Version 1 is live');
  await expect(card.getByRole('link', { name: 'Open the chat page' })).toHaveAttribute('href', 'http://127.0.0.1:18470/chat');
  await expect(card.getByRole('button', { name: 'Copy' })).toBeVisible();
  expect(state.posts).toEqual([]);
});

test('a live version keeps its model route line: the managed services or a named region, never the test service', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  moveTo(state, 'live');
  state.live = { ...state.live, route: { kind: 'gateway', provider: null, region: null, scope: null, models: { main: 'Model A' }, refused: false, managed: true } };
  await page.goto(design);
  const card = goLive(page);
  await expect(card).toContainText('Version 1 is live');
  await expect(card).toContainText("Model route: this server's managed model services · no named region");
  state.live = { ...state.live, route: { kind: 'direct', provider: 'Provider B', region: 'eu-west', scope: 'region', models: { main: 'Model A' }, refused: false, managed: false } };
  await page.reload();
  await expect(goLive(page)).toContainText('Model route: Provider B · eu-west (one region) · main: Model A');
  state.live = { ...state.live, route: { kind: 'gateway', provider: null, region: null, scope: null, models: {}, refused: false, managed: false } };
  await page.reload();
  await expect(goLive(page)).toContainText('Version 1 is live');
  await expect(goLive(page)).not.toContainText('Model route');
});

test('the test report arrives by itself when the test ends (S6), and Go live never waited for it (W3)', async ({ page }) => {
  const state = await journeyHost(page, 'testing');
  await open(page, state, 'testing');
  await expect(page.getByRole('region', { name: 'Test report' })).toHaveCount(0);
  await expect(goLive(page).getByRole('button', { name: 'Go live' })).toBeEnabled();      // open while the test runs
  moveTo(state, 'built');
  state.review = { ...state.review, approval: { approved: true, rejected: false, event_id: 'ev' }, can_approve: false,
    deliver: { clicked: false, event_id: null, available: true, reasons: [] } };
  await expect(page.getByRole('region', { name: 'Test report' })).toContainText('18', { timeout: 10_000 });   // no click: the review is read again
  await expect(page.getByRole('region', { name: 'Test report' })).toContainText('of 20 test questions passed');
  expect(state.posts).toEqual([]);
});

test('look C: the "Needs you" dock beside the conversation lists every open card, jumps to it without deciding, and says what is done', async ({ page }) => {
  const state = await journeyHost(page, 'key');
  await open(page, state, 'key');
  const dock = page.getByRole('navigation', { name: 'Needs you' });
  await expect(dock.getByRole('link')).toHaveText(['Add the key for Shop']);
  await dock.getByRole('link', { name: 'Add the key for Shop' }).click();
  await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('[data-card="key"]'))).toBe(true);
  await open(page, state, 'live');
  // look C: beside the conversation the dock stays, calm, with what is done (platform facts, never the designer's words)
  await expect(dock.getByRole('link')).toHaveCount(0);
  await expect(dock).toContainText('Nothing needs you now.');
  await expect(dock).toContainText('Version 1 is live');
  // a phone has look A: no dock column, the strip's one action instead
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, state, 'key');
  await expect(page.getByRole('navigation', { name: 'Needs you' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Where things stand' }).getByRole('link', { name: 'Add the key' })).toBeVisible();
  expect(state.posts).toEqual([]);
});

test('a turn that failed is a trouble card: Try again sends the person\'s last message as a new turn (L8, S9)', async ({ page }) => {
  const state = await journeyHost(page, 'trouble');
  await open(page, state, 'trouble');
  await page.getByRole('button', { name: 'Send the same message again' }).click();
  await expect.poll(() => state.posts.filter(post => /\/sessions\/.+\/runs$/.test(post.path)).map(post => post.body.input)).toEqual(['Use the return policy page too.']);
});

test('W7: a turn stopped by a limit (it ran out of time) says so on the strip and offers the same message again', async ({ page }) => {
  const state = await journeyHost(page, 'trouble');
  moveTo(state, 'trouble');
  state.run = { ...state.run, status: 'limit_reached', limit_reason: 'active_time' };
  await page.goto(design);
  await expect(page.getByRole('region', { name: 'Where things stand' }).locator('.status-strip-line')).toHaveText(/The last step stopped at its working-time limit for one turn\. Try again\./);
  await page.getByRole('button', { name: 'Send the same message again' }).click();
  await expect.poll(() => state.posts.filter(post => /\/sessions\/.+\/runs$/.test(post.path)).length).toBe(1);
});

for (const lifted of ['plan', 'operator'] as const) {
  test(`a turn stopped by today's spending allowance says when it renews and what lifts it (${lifted}), with no Try again`, async ({ page }) => {
    const state = await journeyHost(page, 'trouble');
    await page.addInitScript(() => {
      const w = window as unknown as { asked?: string[] };
      w.asked = [];
      window.addEventListener('agentogami:payment-needed', event => { w.asked!.push((event as CustomEvent<{ code: string }>).detail.code); });
    });
    await page.route(url => url.pathname === '/api/account/day-limit', route => route.fulfill({ json: { used_up: true,
      renews_at: '2026-12-11T00:00:00+00:00', lifted_by: lifted } }));
    moveTo(state, 'trouble');
    state.run = { ...state.run, status: 'limit_reached', limit_reason: 'budget' };
    await page.goto(design);
    const notice = page.locator('[data-stop="day-limit"]');
    await expect(notice).toContainText("Today's spending allowance is used up. It renews at");
    await expect(notice).toContainText(lifted === 'plan' ? 'a paid plan or credits lift it now' : 'the person who runs this server can raise it');
    await expect(page.getByRole('button', { name: 'Send the same message again' })).toHaveCount(0);
    if (lifted === 'plan') {
      await notice.getByRole('button', { name: 'See plans' }).click();
      await expect.poll(() => page.evaluate(() => (window as unknown as { asked: string[] }).asked)).toEqual(['plan_required']);
    } else await expect(notice.getByRole('button')).toHaveCount(0);
  });
}

test('a budget stop that is not the day allowance keeps the usual Send the same message again', async ({ page }) => {
  const state = await journeyHost(page, 'trouble');
  await page.route(url => url.pathname === '/api/account/day-limit', route => route.fulfill({ json: { used_up: false,
    renews_at: '2026-12-11T00:00:00+00:00', lifted_by: 'plan' } }));
  moveTo(state, 'trouble');
  state.run = { ...state.run, status: 'limit_reached', limit_reason: 'budget' };
  await page.goto(design);
  await expect(page.getByRole('button', { name: 'Send the same message again' })).toBeVisible();
  await expect(page.locator('[data-stop="day-limit"]')).toHaveCount(0);
});

test('Advanced keeps the review panel as information, with no decision button in it: one place to decide', async ({ page }) => {
  await viewAs(page, 'advanced');
  const state = await journeyHost(page, 'built');
  await open(page, state, 'built');
  const panel = page.getByRole('region', { name: 'Review your agent' });
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('button', { name: /Approve|Go live/ })).toHaveCount(0);
  await expect(panel).toContainText('You decide in the conversation, on its card.');
  // the one decision button is the card's; the strip and the dock only jump to it, and the page header's Go live opens a menu holding
  // that card's own action
  const deciding = page.getByRole('button', { name: /^(Approve and go live|Go live)$/ })
    .filter({ hasNot: page.locator('xpath=self::*[ancestor::nav or ancestor::*[@role="region" and @aria-label="Where things stand"] or ancestor::header[contains(@class, "agent-page-heading")]]') });
  await expect(deciding).toHaveCount(1);
  await expect(page.locator('header.agent-page-heading').getByRole('button', { name: 'Go live', exact: true })).toHaveAttribute('aria-haspopup', 'dialog');
  await expect(goLive(page).getByRole('button', { name: 'Approve and go live' })).toBeVisible();
});

test('the cards in both themes, on a phone and in Persian', async ({ page }) => {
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
      for (const step of ['key', 'build', 'testing', 'built', 'going-live', 'live', 'new-version', 'trouble'] as const) {
        await open(page, state, step);
        await page.waitForTimeout(900);
        await page.screenshot({ path: join(dir!, `cards-${step}-${width}-${theme}.png`) });
      }
    }
    await page.addInitScript(() => { localStorage.setItem('agentogami_studio_language', 'fa'); localStorage.setItem('agentogami_theme', 'dark'); });
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const step of ['built', 'new-version'] as const) {
      moveTo(state, step);
      await page.goto(design);
      await page.waitForTimeout(1500);
      await page.screenshot({ path: join(dir!, `cards-${step}-1440-fa.png`) });
    }
  } finally { await events.close(); }
});

for (const step of ['built', 'live'] as const) {
  test(`fixing is offered, never automatic: the report asks nothing by itself, and "Ask designer to fix" starts the person's own turn (${step})`, async ({ page }) => {
    const state = await journeyHost(page, step);
    await open(page, state, step);
    const report = page.getByRole('region', { name: 'Test report' }).first();
    await expect(report).toContainText('or ask your designer to fix what failed');
    await page.waitForTimeout(500);
    expect(state.posts).toEqual([]);                                          // nothing starts by itself after the report
    await report.getByRole('button', { name: 'Ask designer to fix' }).click();
    const box = page.getByRole('textbox', { name: 'Message your designer' });
    await expect(box).toHaveValue('Please review the missed self-test questions and update the agent to handle them.');
    expect(state.posts).toEqual([]);                                          // the person reads it and sends it
    await box.press('Enter');
    await expect.poll(() => state.posts.filter(post => /\/api\/sessions\/.+\/runs$/.test(post.path)).map(post => post.body.input))
      .toEqual(['Please review the missed self-test questions and update the agent to handle them.']);
  });
}

/** Production 2026-12-11: a self-test with 2 passed, 1 failed and 8 not graded (a limit stopped them before a verdict) read
 * "2 of 11 tests passed" in the header, "2/11" on the Tests chip, "2 of 11 test questions passed" on the report, and the Go live
 * card invited a repair of all of them. Each count is now of the graded tests, and the rest is said plainly. */
async function openStopped(page: Page, failed: number) {
  const state = await journeyHost(page, 'built');
  moveTo(state, 'built');
  const review = state.review as Record<string, any>;
  state.review = { ...review, test: { state: 'issues', passed: 2, of: 11, failed },
    gates: { ...review.gates, passed: 2, of: 11, failed, eligible: false } };
  await page.goto(design);
  await expect(page.getByText('Help my customers with return questions from my shop website.')).toBeVisible({ timeout: 15_000 });
  return state;
}

test('a self-test with cases not graded counts the graded ones in the header, the chip, the report and the Go live card', async ({ page }) => {
  await openStopped(page, 1);
  await expect(page.getByRole('region', { name: 'Where things stand' })).toContainText('2 of 3 graded tests passed · 8 not graded');
  const report = page.getByRole('region', { name: 'Test report' }).first();
  await expect(report).toContainText('of 3 graded test questions passed · 8 not graded');
  await expect(report).not.toContainText('of 11 test questions passed');
  await expect(report.getByRole('button', { name: 'Ask designer to fix' })).toBeVisible();     // one answer really failed
  await expect(goLive(page)).toContainText('2 of 3 graded test questions passed, and 8 were not graded. You can ask the designer to fix what failed');
  await expect(page.locator('.origami-tab-count')).toHaveText('2/3');
});

test('a self-test whose only misses are not graded says it could not finish and asks for no repair', async ({ page }) => {
  await openStopped(page, 0);
  await expect(goLive(page)).toContainText('The test could not finish: 9 of its 11 test questions were not graded, so there is nothing to fix yet.');
  await expect(goLive(page)).not.toContainText('things to improve');
  const report = page.getByRole('region', { name: 'Test report' }).first();
  await expect(report).toContainText('The test could not finish');
  await expect(report.getByRole('button', { name: 'Ask designer to fix' })).toHaveCount(0);
  await expect(report.getByRole('link', { name: 'See every question' })).toBeVisible();
});

test('the not graded counts in Persian', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  await openStopped(page, 1);
  await expect(page.getByText('۲ از ۳ آزمون ارزیابی‌شده قبول شد · ۸ ارزیابی نشد').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('از ۳ پرسش آزمون ارزیابی‌شده قبول شد · ۸ ارزیابی نشد').first()).toBeVisible();
});

/** A self-test that graded none of its answers read "not tested: 15 test questions could not run" in the header and "Not tested: none
 * of its 15 test questions could run" on the Go live card, although every question was answered and only the checker could not judge
 * them. Each place now says why from the stored reason of each case, in the same words. */
async function openUngraded(page: Page, ungraded: string, gates: Record<string, number>) {
  const state = await journeyHost(page, 'built');
  moveTo(state, 'built');
  const review = state.review as Record<string, any>;
  state.review = { ...review, test: { state: 'not_run', passed: null, of: 15, ungraded },
    gates: { ...review.gates, passed: 0, of: 15, failed: 0, invalid: 15, eligible: false, ...gates } };
  await page.goto(design);
  await expect(page.getByText('Help my customers with return questions from my shop website.')).toBeVisible({ timeout: 15_000 });
  return state;
}

test('a self-test whose answers the checker could not judge says so everywhere, never "could not run" or "0 of 15"', async ({ page }) => {
  await openUngraded(page, 'no_verdict', {});
  await expect(page.getByRole('region', { name: 'Where things stand' })).toContainText('not graded: the checker could not judge 15 answers');
  await expect(goLive(page).first()).toContainText('Its 15 test questions were answered, but the automatic checker could not judge them');
  await expect(goLive(page).first()).toContainText('The build is done and can go live; run the self-test again later.');
  await expect(page.locator('body')).not.toContainText('could not run');
  await expect(page.locator('body')).not.toContainText('0 of 15');
  await expect(page.locator('.origami-tab-count')).toHaveCount(0);
});

test('a self-test a limit stopped before grading says it stopped, in the header and on the Go live card', async ({ page }) => {
  await openUngraded(page, 'stopped', { incomplete: 15 });
  await expect(page.getByRole('region', { name: 'Where things stand' })).toContainText('not graded: the test stopped before grading 15 answers');
  await expect(goLive(page).first()).toContainText('The test could not finish: 15 of its 15 test questions were not graded');
  await expect(page.locator('body')).not.toContainText('could not run');
});

test('a test that graded nothing in Persian', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  await openUngraded(page, 'no_verdict', {});
  await expect(page.getByRole('region', { name: 'Where things stand' })).toContainText('ارزیابی نشد');
  await expect(page.getByText('بررسی‌کنندهٔ خودکار نتوانست آن‌ها را داوری کند').first()).toBeVisible();
});

test('a built agent never tested: the Tests panel offers "Test my agent first", which fills the message box and sends nothing', async ({ page }) => {
  const state = await journeyHost(page, 'built');
  moveTo(state, 'built');
  state.review = { ...state.review, test: { state: 'none', passed: null, of: null }, gates: null };
  await page.goto(design);
  await expect(page.getByText('Help my customers with return questions from my shop website.')).toBeVisible({ timeout: 15_000 });
  const sheet = page.locator('#origami-sheet');
  await sheet.getByRole('tab', { name: /Tests/ }).click();
  const card = sheet.getByRole('region', { name: 'Go live' });
  await expect(card).toContainText('Your designer writes the test questions and runs the self-test');
  state.posts.length = 0;
  await card.getByRole('button', { name: 'Test my agent first' }).click();
  await expect(page.getByRole('textbox', { name: 'Message your designer' }))
    .toHaveValue('Please run the tests on my built agent so we have a starting point to improve from.');
  await page.waitForTimeout(300);
  expect(state.posts).toEqual([]);
});

/** Final pass round 7: a never-tested version that went live, or was stopped after its Go live, showed in the Tests panel only the live
 * card, with no way to a first self-test. The Tests panel now says it was not tested and offers the same "Test my agent first". */
for (const [name, live] of [['live', null], ['stopped', { status: 'stopped', can_start: true }]] as const) {
  test(`a never-tested version that is ${name}: the Tests panel offers "Test my agent first", which fills the message box`, async ({ page }) => {
    const state = await journeyHost(page, 'live');
    moveTo(state, 'live');
    state.review = { ...state.review, test: { state: 'none', passed: null, of: null }, gates: null };
    if (live) state.live = liveView({ ...live, version: { name: 'Returns helper', version: 'v1', spec_hash: HASH } });
    await page.goto(`${design}?sheet=tests`);
    await expect(page.getByText('Help my customers with return questions from my shop website.')).toBeVisible({ timeout: 15_000 });
    const card = page.locator('#origami-sheet').getByRole('region', { name: 'Go live' });
    await expect(card).toContainText('It has not been tested yet.');
    state.posts.length = 0;
    await card.getByRole('button', { name: 'Test my agent first' }).click();
    await expect(page.getByRole('textbox', { name: 'Message your designer' }))
      .toHaveValue('Please run the tests on my built agent so we have a starting point to improve from.');
    await page.waitForTimeout(300);
    expect(state.posts).toEqual([]);
  });
}

test('on a phone the header keeps what was not graded, so a graded count never reads as a clean pass, with no sideways scroll', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openStopped(page, 1);
  const line = page.getByRole('region', { name: 'Where things stand' }).locator('.status-strip-line');
  await expect(line.getByText('2 of 3 graded tests passed · 8 not graded')).toBeVisible();
  await expect(line.getByText('version 1 is built')).toBeHidden();       // the other facts still wait for a wider screen
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('a self-test the checker\'s model provider stopped says so in the header, with the Quality tab\'s sentence', async ({ page }) => {
  const state = await journeyHost(page, 'built');
  moveTo(state, 'built');
  const review = state.review as Record<string, any>;
  state.review = { ...review, test: { state: 'issues', passed: 4, of: 17, failed: 0, stop_reason: 'judge_refused' },
    gates: { ...review.gates, passed: 4, of: 17, failed: 0, eligible: false } };
  await page.goto(design);
  const strip = page.getByRole('region', { name: 'Where things stand' });
  await expect(strip).toContainText("the checker's model provider declined a request, so the remaining answers were not checked", { timeout: 15_000 });
  await expect(strip).toContainText('4 of 4 graded tests passed · 13 not graded');
});

test('a stopped agent reads one way: Stopped, one sentence and Start again; never "going live" or "Needs you: Go live"', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  moveTo(state, 'live');
  state.live = liveView({ status: 'stopped', can_start: true, version: { name: 'Returns helper', version: 'v1', spec_hash: HASH } });
  await page.goto(`${design}?sheet=tests`);
  await expect(page.getByText('Help my customers with return questions from my shop website.')).toBeVisible({ timeout: 15_000 });
  const strip = page.getByRole('region', { name: 'Where things stand' });
  await expect(strip).toContainText('Stopped');
  await expect(strip).toContainText('Your agent is stopped');
  await expect(strip).not.toContainText('Built');
  const card = page.locator('#origami-sheet').getByRole('region', { name: 'Go live' });
  // "Stopped" is said once, by the header; the card says what it means and offers the one action
  await expect(card.getByRole('heading', { name: 'Version 1 answers no one', exact: true })).toBeVisible();
  await expect(card.getByRole('status')).toHaveText('It was stopped. Start again to bring it back.');
  await expect(card).not.toContainText('Stopped');
  await expect(card.getByRole('button', { name: 'Start again' })).toBeVisible();
  await expect(page.locator('body')).not.toContainText('going live');
  await expect(page.locator('body')).not.toContainText('Going live');
  const needs = page.getByRole('navigation', { name: 'Needs you' });
  await expect(needs.first()).toContainText('Start again');
  for (const item of await needs.all()) await expect(item).not.toContainText('Go live');
});
