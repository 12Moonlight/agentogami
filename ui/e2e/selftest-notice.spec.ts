import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { extraWorkspaceJson, isPageChoice, NO_SITE_MAP } from './api-fixtures';
import type { QualityView } from '../src/api/generated';
import { review as builtReview } from './agent-page-fixtures';

// The design page's notice when the self-test has finished and the designer has not spoken since: one line and one button, whose press is an
// ordinary message. The ordering is read from the run ids remembered in this browser (SelfTestNotice.tsx), so each case seeds that record.
const wid = 'ws_123456789abc';
const MARK = `agentogami_selftest_notice:${wid}`;
const DONE = 'The self-test has finished: 38 of 42 passed.';
const HANDOFF = 'The self-test has finished. Please continue.';
const totals = (passed: number, of: number) => ({ passed, failed: of - passed, indeterminate: 0, invalid: 0, incomplete: 0, of });
const quality = (completedAt = new Date().toISOString(), evaluation = 'eval-1'): QualityView => ({
  report: { evaluation_id: evaluation, phase: 'completed', current: { version: 'v2', totals: totals(38, 42), cost: { settled: 1, held: 0, currency: 'USD' }, active_time_s: 5, completed_at: completedAt },
    baseline: null, net_passes: null, totals: totals(38, 42), by_source: {}, by_tile: {}, failures: [], failures_hidden: 0, regressions: [], fixed: [], untested_tiles: [],
    incomplete: false, incomplete_reason: null,
    gates: { complete: true, safety: true, easy: true, overall: true, regressions: true, overall_percent: 90, accepted_exceptions: [], eligible: true },
    judge: { model: 'judge', calibrated: false, label: 'uncalibrated' }, accepted_risks: [], requires_version_approval: false },
  coverage: { untested_tiles: [], untested_evidence_settings: null } } as unknown as QualityView);
const finishedRun = { run_id: 'run-a', status: 'completed', output: 'I will report when it finishes.', partial: null, limit_reason: null, verification_status: 'not_requested',
  pending_approvals: [], unresolved_operations: [], usage: { settled: { amount: 80, currency: 'USD' }, held: { amount: 0, currency: 'USD' } } };

async function host(page: Page, opts: { autopilot?: unknown; woken?: boolean; latest?: string; latestFn?: () => string; runs?: (body: { input: string }) => { status: 202; json: unknown } | 'lose'; run?: unknown; view?: () => QualityView; review?: () => unknown; seed?: unknown; language?: 'fa'; starts?: { request_id: string }[] } = {}) {
  const sent: { input: string }[] = [];
  if (opts.seed !== undefined) await page.addInitScript(([key, value]) => localStorage.setItem(key, JSON.stringify(value)), [MARK, opts.seed] as const);
  if (opts.language) await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [], agents: [], workspaces: [], choices: [], messages: [] } }));
  await page.route('**/api/inbox', route => route.fulfill({ json: { count: 0, approvals: [], questions: [] } }));
  await page.route('**/api/workspaces/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (isPageChoice(path)) return route.fulfill(NO_SITE_MAP);
    if (path.endsWith('/quality')) return route.fulfill({ json: (opts.view ?? (() => quality()))() });
    if (path.endsWith('/quality/evaluations') && route.request().method() === 'POST') {   // the client's own "Run the self-test again"
      opts.starts?.push(route.request().postDataJSON());
      return route.fulfill({ status: 202, json: { evaluation_id: 'eval-2' } });
    }
    if (path.endsWith('/designer/review') && opts.review) return route.fulfill({ json: opts.review() });
    if (path.endsWith('/designer/autopilot') && opts.autopilot) return route.fulfill({ json: opts.autopilot });
    const extra = extraWorkspaceJson(path, wid);
    if (extra !== undefined) return route.fulfill({ json: extra });
    if (path.endsWith('/files/design/proposed-spec.json')) return route.fulfill({ status: 404, json: { error: 'No proposal' } });
    const latest = opts.latestFn ? opts.latestFn() : opts.latest ?? 'run-a';   // the host's truth at the time of the read
    if (path.endsWith('/brain/transcript')) return route.fulfill({ json: { session_id: `brain:${wid}`, latest_run_id: latest,
      messages: [{ role: 'assistant', parts: [{ kind: 'text', text: 'I will report when it finishes.', id: `run-a:0:0` }] },
        ...(latest === 'run-a' ? [] : opts.woken
          // RF-21: the host's own turn: its input is a platform event part, never the client's words
          ? [{ role: 'user', parts: [{ kind: 'event', event: 'autopilot_wake', id: `${latest}:1:0` }] },
             { role: 'assistant', parts: [{ kind: 'text', text: 'Round 1: I tightened the instructions and started the retest.', id: `${latest}:2:0` }] }]
          : [{ role: 'user', parts: [{ kind: 'text', text: 'A hand-off from another tab.', id: `${latest}:1:0` }] }])] } });
    if (path.includes('/brain/runs/')) return route.fulfill({ json: opts.run ?? (path.endsWith('/run-w')   // RF-21: the host's own turn
      ? { ...finishedRun, run_id: 'run-w', output: 'Round 1: I tightened the instructions and started the retest.' } : finishedRun) });
    return route.fulfill({ json: path.endsWith('/mode') ? { session_id: `brain:${wid}`, selected_mode: 'chat', updated_at: null }
      : path.endsWith('/composition') ? { report: { ok: false, refusals: [], composition: null, validation: null } }
      : { workspace_id: wid, client_agent_id: 'saved-agent' } });
  });
  await page.route('**/api/runs/*/events?*', route => route.abort('failed'));
  await page.route('**/api/sessions/*/runs', route => {
    const body = route.request().postDataJSON();
    sent.push(body);
    const answer = opts.runs ? opts.runs(body) : { status: 202 as const, json: { run_id: 'run-b' } };
    return answer === 'lose' ? route.abort('failed') : route.fulfill(answer);
  });
  return sent;
}
const open = async (page: Page) => { await page.goto(`/workspaces/${wid}/studio`); await expect(page.getByText('I will report when it finishes.', { exact: true }).first()).toBeVisible(); };
const seeded = { evaluation: 'eval-1', run: 'run-a', done: false };

test('a self-test that finished after the designer\'s last message shows one notice with one button', async ({ page }) => {
  await host(page, { seed: seeded });
  await open(page);
  await expect(page.getByText(DONE, { exact: true })).toBeVisible();
  const next = page.getByRole('button', { name: 'Continue with the designer', exact: true });
  await expect(next).toBeVisible();
  // never a second strong button: the page's one primary is Go live (or the brain's own button)
  await expect(next).toHaveClass(/ui-button--secondary/);
  await expect(next).not.toHaveClass(/ui-button--primary/);
  if (process.env.KSHOTS_DIR) {
    mkdirSync(process.env.KSHOTS_DIR, { recursive: true });
    for (const width of [1440, 390] as const) for (const theme of ['light', 'dark'] as const) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 720 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
      await page.locator('html').evaluate((element, value) => element.setAttribute('data-theme', value), theme);
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${process.env.KSHOTS_DIR}/selftest-notice-${width}-${theme}.png` });
    }
  }
});

test('pressing it sends exactly the hand-off text as an ordinary message, once, and the notice is gone for good', async ({ page }) => {
  const sent = await host(page, { seed: seeded });
  await open(page);
  await page.getByRole('button', { name: 'Continue with the designer', exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ input: HANDOFF });
  // no attachments, no mode: the composer's own plain message, marked as Studio's text (never the client's request)
  expect(Object.keys(sent[0]).sort()).toEqual(['input', 'platform_text', 'request_key']);
  expect(sent[0]).toMatchObject({ platform_text: HANDOFF });
  await expect(page.getByText(DONE, { exact: true })).toHaveCount(0);
  const record = async () => JSON.parse(await page.evaluate(key => localStorage.getItem(key) ?? 'null', MARK));
  await expect.poll(async () => (await record()).done).toBe(true);   // written once the host admitted the run
  expect((await record()).sending).toBeUndefined();
  await page.reload();
  await expect(page.getByText(DONE, { exact: true })).toHaveCount(0);
});

test('it is hidden while a designer run is working', async ({ page }) => {
  await host(page, { seed: seeded, run: { ...finishedRun, status: 'running', output: null } });
  await page.goto(`/workspaces/${wid}/studio`);
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
  await page.waitForTimeout(800);
  await expect(page.getByText(DONE, { exact: true })).toHaveCount(0);
});

test('it is hidden when the designer has spoken after the test (a newer run than the one noted)', async ({ page }) => {
  await host(page, { seed: { evaluation: 'eval-1', run: 'run-old', done: false } });
  await open(page);
  await page.waitForTimeout(500);
  await expect(page.getByText(DONE, { exact: true })).toHaveCount(0);
});

test('seen running, then finished with no designer turn between: the notice appears by itself (no reload)', async ({ page }) => {
  let running = true;
  await host(page, { review: () => ({ workspace_id: wid, phases: [], current_phase: null, sources: [], spec: null, gates: null,
    approval: { approved: false, rejected: false, event_id: null }, deliver: { clicked: false, event_id: null, available: false, reasons: [] },
    can_approve: false, can_accept_risk: [], blockers: [], evidence: [], draft: null, self_test: running ? { done: 3, total: 42 } : null }),
    view: () => running ? { report: null, coverage: { untested_tiles: [], untested_evidence_settings: null } } : quality(new Date(Date.now() - 20 * 60 * 60 * 1000).toISOString()) });
  await open(page);
  await expect(page.getByText(DONE, { exact: true })).toHaveCount(0);
  running = false;
  await expect(page.getByText(DONE, { exact: true })).toBeVisible({ timeout: 15_000 });   // old stamp, but it was seen running here: it counts
});

test('with no record, only a test that finished in the last 12 hours counts', async ({ page }) => {
  await host(page, { view: () => quality(new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString()) });
  await open(page);
  await page.waitForTimeout(500);
  await expect(page.getByText(DONE, { exact: true })).toHaveCount(0);
  const fresh = await page.context().newPage();
  await host(fresh, { view: () => quality(new Date(Date.now() - 60 * 60 * 1000).toISOString()) });
  await open(fresh);
  await expect(fresh.getByText(DONE, { exact: true })).toBeVisible();
});

test('in Persian the notice, the button and the hand-off are the exact Persian strings', async ({ page }) => {
  const sent = await host(page, { seed: seeded, language: 'fa' });
  await page.goto(`/workspaces/${wid}/studio`);
  await expect(page.getByText('خودآزمایی تمام شد: ۳۸ از ۴۲ قبول شد.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'ادامه با طراح', exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].input).toBe('خودآزمایی تمام شد. لطفاً ادامه دهید.');
});

test('a failed send that is kept as an attempt hides the notice and a press can never mark it done without sending', async ({ page }) => {
  const sent = await host(page, { seed: seeded });
  await page.unroute('**/api/sessions/*/runs');
  let refuse = true;
  await page.route('**/api/sessions/*/runs', route => {
    sent.push(route.request().postDataJSON());
    return refuse ? route.abort('failed') : route.fulfill({ status: 202, json: { run_id: 'run-b' } });
  });
  await open(page);
  await expect(page.getByText(DONE, { exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: 'Message your designer' }).fill('Something else first.');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Retry sending', exact: true })).toBeVisible();   // the attempt is kept
  await expect(page.getByText(DONE, { exact: true })).toHaveCount(0);
  expect(sent.map(row => row.input)).toEqual(['Something else first.']);   // no hand-off went
  expect(JSON.parse(await page.evaluate(key => localStorage.getItem(key) ?? 'null', MARK)).done, 'not marked done').toBe(false);
  refuse = false;
});

test('two tabs of one browser: a press in one hides the notice in the other, and the other sends nothing', async ({ context }) => {
  const first = await context.newPage(), second = await context.newPage();
  const sentFirst = await host(first, { seed: seeded });
  const sentSecond = await host(second);
  await open(first);
  await second.goto(`/workspaces/${wid}/studio`);
  await expect(second.getByText('I will report when it finishes.', { exact: true }).first()).toBeVisible();
  await expect(first.getByText(DONE, { exact: true })).toBeVisible();
  await expect(second.getByText(DONE, { exact: true })).toBeVisible();
  await first.getByRole('button', { name: 'Continue with the designer', exact: true }).click();
  await expect.poll(() => sentFirst.length).toBe(1);
  await expect(second.getByText(DONE, { exact: true })).toHaveCount(0);   // followed through the storage event
  expect(sentSecond).toEqual([]);
});

test('a press whose hand-off POST fails leaves done false, and after a reload the notice is back', async ({ page }) => {
  const sent = await host(page, { seed: seeded });
  await page.unroute('**/api/sessions/*/runs');
  let refuse = true;
  await page.route('**/api/sessions/*/runs', route => {
    sent.push(route.request().postDataJSON());
    return refuse ? route.abort('failed') : route.fulfill({ status: 202, json: { run_id: 'run-b' } });
  });
  const record = async () => JSON.parse(await page.evaluate(key => localStorage.getItem(key) ?? 'null', MARK));
  await open(page);
  await page.getByRole('button', { name: 'Continue with the designer', exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].input).toBe(HANDOFF);
  await expect(page.getByRole('button', { name: 'Retry sending', exact: true })).toBeVisible();   // the failed attempt is kept in this page
  await expect.poll(async () => (await record()).sending).toBeUndefined();   // the "on the way" note is taken away again
  expect((await record()).done, 'the press left done false').toBe(false);
  refuse = false;
  await page.reload();
  await expect(page.getByText(DONE, { exact: true })).toBeVisible();   // nothing was sent, so the notice is back
  await expect(page.getByRole('button', { name: 'Continue with the designer', exact: true })).toBeVisible();
});

test('while a press is on the way another tab hides the notice, and if the send fails it comes back there', async ({ context }) => {
  const first = await context.newPage(), second = await context.newPage();
  const sentFirst = await host(first, { seed: seeded });
  await host(second);
  await first.unroute('**/api/sessions/*/runs');
  let release: (() => void) | undefined;
  await first.route('**/api/sessions/*/runs', async route => {
    sentFirst.push(route.request().postDataJSON());
    await new Promise<void>(resolve => { release = resolve; });
    return route.abort('failed');
  });
  await open(first);
  await second.goto(`/workspaces/${wid}/studio`);
  await expect(second.getByText(DONE, { exact: true })).toBeVisible();
  await first.getByRole('button', { name: 'Continue with the designer', exact: true }).click();
  await expect.poll(() => sentFirst.length).toBe(1);
  await expect(second.getByText(DONE, { exact: true })).toHaveCount(0);   // on the way: hidden at once
  release!();
  await expect(second.getByText(DONE, { exact: true })).toBeVisible();     // failed: the note is gone and it is back
});

test('an admitted hand-off whose answer was lost: a second tab\'s press reads the conversation first and sends nothing (the reviewer\'s probe)', async ({ context }) => {
  const admitted: string[] = [];
  const latest = () => admitted.at(-1) ?? 'run-a';
  const first = await context.newPage(), second = await context.newPage();
  await host(first, { seed: seeded, latestFn: latest, runs: body => { admitted.push(`run-1-${admitted.length}`); void body; return 'lose'; } });
  await host(second, { latestFn: latest, runs: body => { admitted.push(`run-2-${admitted.length}`); void body; return { status: 202, json: { run_id: admitted.at(-1) } }; } });
  await open(first);
  await second.goto(`/workspaces/${wid}/studio`);
  await expect(second.getByText(DONE, { exact: true })).toBeVisible();
  await first.getByRole('button', { name: 'Continue with the designer', exact: true }).click();
  await expect.poll(() => admitted.length).toBe(1);   // the host took it, the answer never arrived
  await expect(first.getByRole('button', { name: 'Retry sending', exact: true })).toBeVisible();
  await expect(second.getByText(DONE, { exact: true })).toBeVisible({ timeout: 5000 });   // its history is stale, so it is offered again
  await second.getByRole('button', { name: 'Continue with the designer', exact: true }).click();
  await expect(second.getByText(DONE, { exact: true })).toHaveCount(0);
  await expect(second.getByText('A hand-off from another tab.', { exact: true })).toBeVisible();   // the stale conversation was read again: no reload needed
  await second.waitForTimeout(1200);
  expect(admitted, 'two hand-offs reached the host').toHaveLength(1);
  expect(JSON.parse(await second.evaluate(key => localStorage.getItem(key) ?? 'null', MARK)).done).toBe(true);
});

test('a note that expires brings the notice back by itself, with no event', async ({ page }) => {
  await host(page, { seed: { evaluation: 'eval-1', run: 'run-a', done: false, sending: Date.now() - 28_500 } });
  await page.goto(`/workspaces/${wid}/studio`);
  await expect(page.getByText('I will report when it finishes.', { exact: true }).first()).toBeVisible();
  await expect(page.getByText(DONE, { exact: true })).toHaveCount(0);   // still on the way, as far as it knows
  await expect(page.getByText(DONE, { exact: true })).toBeVisible({ timeout: 6000 });
});

test('a late failure never overwrites another tab\'s done', async ({ page }) => {
  let release: (() => void) | undefined;
  const sent = await host(page, { seed: seeded, runs: () => 'lose' });
  await page.unroute('**/api/sessions/*/runs');
  await page.route('**/api/sessions/*/runs', async route => {
    sent.push(route.request().postDataJSON());
    await new Promise<void>(resolve => { release = resolve; });
    return route.abort('failed');
  });
  await open(page);
  await page.getByRole('button', { name: 'Continue with the designer', exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  // another tab answers: done, with its own stamp
  await page.evaluate(key => localStorage.setItem(key, JSON.stringify({ evaluation: 'eval-1', run: 'run-a', done: true })), MARK);
  release!();
  await page.waitForTimeout(800);
  expect(JSON.parse(await page.evaluate(key => localStorage.getItem(key) ?? 'null', MARK)).done, 'the late failure left the other tab\'s done alone').toBe(true);
});

//  (3): a self-test that finished with cases the checker could not grade is a finished self-test too (owner, production 2026-11-05:
// 13 passed and 1 with no result showed no notice, so the owner typed "any update?" and the designer started a new paid self-test).
const GAPS = 'The self-test has finished: 13 of 13 graded tests passed, 1 not graded.';
const gapTotals = { passed: 13, failed: 0, indeterminate: 1, invalid: 0, incomplete: 1, of: 14 };
const withGaps = (completedAt = new Date().toISOString()): QualityView => {
  const view = quality(completedAt) as unknown as { report: Record<string, unknown> & { current: Record<string, unknown>; gates: Record<string, unknown> } };
  return { ...view, report: { ...view.report, phase: 'incomplete', incomplete: true, totals: gapTotals, current: { ...view.report.current, totals: gapTotals },
    gates: { ...view.report.gates, complete: false, eligible: false } } } as unknown as QualityView;
};

test('the notice counts what was not graded as the header does: 4 of 4 graded passed, 13 not graded, never "9 could not be graded"', async ({ page }) => {
  // production at 0 credits: 4 passed, 9 stopped by the payment stop and 4 more with no verdict, of 17
  const totals = { passed: 4, failed: 0, indeterminate: 13, invalid: 0, incomplete: 9, of: 17 };
  const view = withGaps() as unknown as { report: Record<string, unknown> & { current: Record<string, unknown> } };
  await host(page, { seed: seeded, view: () => ({ ...view, report: { ...view.report, totals, current: { ...view.report.current, totals } } }) as unknown as QualityView });
  await open(page);
  await expect(page.getByText('The self-test has finished: 4 of 4 graded tests passed, 13 not graded.', { exact: true })).toBeVisible();
  await expect(page.locator('.selftest-notice')).not.toContainText('9');
});

test('a self-test the checker\'s model provider stopped says why in the notice, with the Quality tab\'s sentence', async ({ page }) => {
  const view = withGaps() as unknown as { report: Record<string, unknown> };
  await host(page, { seed: seeded, view: () => ({ ...view, report: { ...view.report, incomplete_reason: 'judge_refused' } }) as unknown as QualityView });
  await open(page);
  await expect(page.getByText(GAPS, { exact: true })).toBeVisible();
  await expect(page.locator('.selftest-notice').getByText("The checker's model provider declined a request, so the remaining answers were not checked.", { exact: true })).toBeVisible();
});

test('an incomplete self-test shows the notice with Continue and Run the self-test again, and Continue sends one hand-off', async ({ page }) => {
  const sent = await host(page, { seed: seeded, view: () => withGaps() });
  await open(page);
  await expect(page.getByText(GAPS, { exact: true })).toBeVisible();
  const notice = page.locator('.selftest-notice');
  await expect(notice.getByRole('button', { name: 'Continue with the designer', exact: true })).toBeVisible();
  await expect(notice.getByRole('button', { name: 'Run the self-test again', exact: true })).toBeVisible();
  if (process.env.KSHOTS_DIR) {
    mkdirSync(process.env.KSHOTS_DIR, { recursive: true });
    for (const width of [1440, 390] as const) for (const theme of ['light', 'dark'] as const) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 720 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
      await page.locator('html').evaluate((element, value) => element.setAttribute('data-theme', value), theme);
      await page.waitForTimeout(300);
      await notice.screenshot({ path: `${process.env.KSHOTS_DIR}/selftest-notice-gaps-${width}-${theme}.png` });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no horizontal scroll at ${width}`).toBe(true);
    }
  }
  await notice.getByRole('button', { name: 'Continue with the designer', exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ input: HANDOFF });
  await expect(page.getByText(GAPS, { exact: true })).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(sent).toHaveLength(1);
});

test('Run the self-test again in the notice posts the client route once with one request id, and sends no hand-off', async ({ page }) => {
  const starts: { request_id: string }[] = [];
  const sent = await host(page, { seed: seeded, view: () => withGaps(), starts });
  await open(page);
  const notice = page.locator('.selftest-notice');
  await notice.getByRole('button', { name: 'Run the self-test again', exact: true }).dblclick();
  await expect.poll(() => starts.length).toBe(1);
  expect(typeof starts[0].request_id).toBe('string');
  expect(sent, 'the rerun is the client route, not a message to the designer').toEqual([]);
});

test('in Persian the incomplete notice and both buttons are the exact Persian strings', async ({ page }) => {
  await host(page, { seed: seeded, view: () => withGaps(), language: 'fa' });
  await page.goto(`/workspaces/${wid}/studio`);
  await expect(page.getByText('خودآزمایی تمام شد: ۱۳ از ۱۳ آزمون ارزیابی‌شده قبول شد، ۱ ارزیابی نشد.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'ادامه با طراح', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'اجرای دوبارهٔ خودآزمایی', exact: true })).toBeVisible();
});

test('a fully passed self-test offers Continue only', async ({ page }) => {
  await host(page, { seed: seeded });
  await open(page);
  await expect(page.getByText(DONE, { exact: true })).toBeVisible();
  await expect(page.locator('.selftest-notice').getByRole('button', { name: 'Run the self-test again', exact: true })).toHaveCount(0);
});

test('seen running, then a newer designer reply before the report was keyed: the notice still shows (no turn was offered the report)', async ({ page }) => {
  await host(page, { seed: { evaluation: null, run: 'run-old', done: false }, view: () => withGaps() });
  await open(page);
  await expect(page.getByText(GAPS, { exact: true })).toBeVisible();
});


/** With KSHOTS_DIR set: the screen at 1440 and 390 px, light and dark (the agentogami-ui definition of done). */
async function shots(page: Page, name: string) {
  if (!process.env.KSHOTS_DIR) return;
  mkdirSync(process.env.KSHOTS_DIR, { recursive: true });
  for (const width of [1440, 390] as const) for (const theme of ['light', 'dark'] as const) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.locator('html').evaluate((element, value) => element.setAttribute('data-theme', value), theme);
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: `${process.env.KSHOTS_DIR}/${name}-${width}-${theme}.png` });
  }
}

test('RF-21 inside an autopilot window the notice says the designer continues by itself, and its own turn replaces the notice', async ({ page }) => {
  let woke = false;   // the host starts its turn only after the notice is on screen, so the notice's own reads must find it
  const sent = await host(page, { seed: seeded, woken: true, autopilot: { bound: true, open: true, used: 0, allowed: 3, reason: null, wake: 'pending' },
    latestFn: () => (woke ? 'run-w' : 'run-a') });
  await open(page);
  await expect(page.getByText('The self-test has finished: 38 of 42 passed. The designer continues by itself.', { exact: true })).toBeVisible();
  await shots(page, 'autopilot-notice');
  woke = true;
  // the conversation is read again by itself until the host's turn appears; then it is shown as an event and the notice is gone
  await expect(page.getByText('The self-test finished. The designer continues by itself.', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('The self-test has finished: 38 of 42 passed. The designer continues by itself.', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Your message')).toHaveCount(0);   // the event is never shown as the client's words
  await shots(page, 'autopilot-event');
  expect(sent).toEqual([]);                                       // nothing was sent on the client's behalf
});

test('RF-21 a window that was stopped, or a wake the host gave up, never says the designer continues by itself', async ({ page }) => {
  await host(page, { seed: seeded, autopilot: { bound: true, open: false, used: 1, allowed: 3, reason: 'wake_failed', wake: 'given_up' } });
  await open(page);
  await expect(page.getByText(DONE, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue with the designer', exact: true })).toBeVisible();
});

test('RF-21 an open window whose newest self-test has no wake pending says nothing about the designer continuing', async ({ page }) => {
  await host(page, { seed: seeded, autopilot: { bound: true, open: true, used: 0, allowed: 3, reason: null, wake: null } });
  await open(page);
  await expect(page.getByText(DONE, { exact: true })).toBeVisible();
  await expect(page.getByText(/continues by itself/)).toHaveCount(0);
});

// Joint pass ("CSV Analysis Assistant"): the Tests panel showed "Run the self-test again" twice, once on the test report and once in this
// notice under it. One action once per panel: beside the report's own button, the notice offers Continue only.
test('beside the test report, the incomplete notice does not repeat "Run the self-test again"', async ({ page }) => {
  await host(page, { seed: seeded, view: () => withGaps(), review: () => builtReview({ gates: { evaluation_id: 'eval-1', report_sha256: 'x', phase: 'incomplete',
    gates: { complete: false, safety: true, easy: true, overall: true, regressions: true }, failing: [], eligible: false, accepted_exceptions: [], passed: 13, of: 14, failed: 0 } }) });
  await open(page);
  await expect(page.getByText(GAPS, { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Test report' })).toBeVisible();
  await expect(page.locator('.selftest-notice').getByRole('button', { name: 'Continue with the designer', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Run the self-test again', exact: true })).toHaveCount(1);
});
