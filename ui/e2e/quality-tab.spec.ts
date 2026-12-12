import { viewStorageKey } from '../src/store/viewKey';
import { expect, test, type Page } from '@playwright/test';
import type { QualityFailure, QualityReport, QualityTotals, QualityView } from '../src/api/generated';

const wid = 'ws_123456789abc';
const totals = (passed: number, of: number, failed = 0, indeterminate = 0): QualityTotals =>
  ({ passed, failed, indeterminate, invalid: 0, incomplete: 0, of });
const failure = (name: string, patch: Partial<QualityFailure> = {}): QualityFailure => ({
  id: 'case-' + name, name, source: 'client', tile: 'knowledge', difficulty: 'hard', result: 'failed', incomplete: false,
  mode: 'answer', before: 'absent', why: ['"The answer says 14 days but the policy says 30."'], expected_kind: 'answer',
  expected: ['Refunds take 30 days.'], answer: 'Refunds take 14 days.', ...patch,
});
const report = (patch: Partial<QualityReport> = {}): QualityReport => ({
  evaluation_id: 'eval-opaque-id-9f3', phase: 'completed',
  current: { version: 'v2', totals: totals(38, 42, 3, 1), cost: { settled: 12_340_000, held: 0, currency: 'USD' }, active_time_s: 125, completed_at: '2026-10-17T08:00:00+00:00' },
  baseline: { version: 'v1', totals: totals(35, 42, 7), cost: { settled: 9_000_000, held: 0, currency: 'USD' }, active_time_s: 100, completed_at: '2026-10-16T08:00:00+00:00' },
  net_passes: 3, totals: totals(38, 42, 3, 1),
  by_source: { client: totals(31, 35, 3, 1), safety: totals(7, 7) }, by_tile: { knowledge: totals(20, 24, 3, 1), actions: totals(18, 18) },
  failures: [failure('What is the refund window?'), failure('Can I change my address?', { result: 'indeterminate', before: 'passed', answer: null, why: ['"cannot tell"'] }),
    failure('Do not refund twice', { expected_kind: 'behavior', expected: ['Pause and ask for approval before acting'], answer: null })],
  failures_hidden: 1,
  regressions: [{ id: 'case-Can I change my address?', name: 'Can I change my address?', tile: 'knowledge', before: 'passed', after: 'indeterminate' }],
  fixed: [{ id: 'case-fixed', name: 'Where is my parcel?', tile: 'knowledge', before: 'failed', after: 'passed' }],
  untested_tiles: ['connections'], incomplete: false, incomplete_reason: null,
  gates: { complete: true, safety: true, easy: true, overall: true, regressions: false, overall_percent: 80, accepted_exceptions: [], eligible: false },
  judge: { model: 'judge-model', calibrated: false, label: 'uncalibrated' }, accepted_risks: [], requires_version_approval: true,
  ...patch,
});
const view = (patch: Partial<QualityReport> | null = {}): QualityView => ({
  report: patch === null ? null : report(patch),
  coverage: { untested_tiles: ['connections', 'actions'], untested_evidence_settings: null },
});

async function fixture(page: Page, quality: () => { status: number; json: unknown }) {
  const writes: string[] = [];
  page.on('request', request => { if (request.method() !== 'GET') writes.push(request.method() + ' ' + request.url()); });
  await page.addInitScript(() => localStorage.setItem('agentogami_token', 'quality-test-token'));
  await page.route('**/api/home', route => route.fulfill({ json: { agents: [
    { workspace_id: wid, name: 'Returns helper', status: 'draft', version: null, spend: null }] } }));
  await page.route('**/api/workspaces', route => route.fulfill({ json: { workspaces: [{ workspace_id: wid, client_agent_id: 'agent-old' }] } }));
  await page.route('**/api/inbox', route => route.fulfill({ json: { count: 0, approvals: [], questions: [] } }));
  // 05.55/05.27: the per-agent feedback switch is on the Try & runs pane in both views; its read is answered like the rest.
  await page.route(url => url.pathname === '/api/feedback/settings', route => route.fulfill({ json: { deployment: true, effective: true } }));
  await page.route('**/api/workspaces/*/**', route => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ json: path.endsWith('/brain/transcript') ? { session_id: `brain:${wid}`, latest_run_id: null, messages: [] }
      : path.endsWith('/mode') ? { session_id: `brain:${wid}`, selected_mode: 'chat', updated_at: null }
      : path.endsWith('/composition') ? { report: { ok: false, refusals: [], composition: null, validation: null } }
      : path.endsWith('/files/design/proposed-spec.json') ? { content: '' }
      : path.endsWith('/status') ? { workspace_id: wid, client_agent_id: 'agent-1', name: 'Returns helper' }
      : { workspace_id: wid, client_agent_id: null } });
  });
  await page.route('**/api/workspaces/*/quality', route => { const answer = quality(); return route.fulfill({ status: answer.status, json: answer.json }); });
  await page.route('**/v1/**', route => route.fulfill({ json: { tools: [], secrets: [], diffs: [], choices: [], content: '', pending: [], agents: [], workspaces: [] } }));
  return writes;
}

test('T05.54a the Quality tab shows the stored report: named failures, before and after, cost, uncalibrated, untested', async ({ page }, info) => {
  const writes = await fixture(page, () => ({ status: 200, json: view() }));
  await page.addInitScript(key => localStorage.setItem(key, 'advanced'), viewStorageKey('quality-test-token'));   // U4: the judge label is an Advanced-view fact; the cost shows in both views (owner 2026-10-20)
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const card = page.getByRole('region', { name: 'Latest report card', exact: true });
  // the case the check could not tell has no verdict: not graded, never one of the answers that did not pass
  await expect(card.getByRole('heading', { name: '38 of 41 graded passed · 3 did not pass · 1 not graded', exact: true })).toBeVisible();
  await expect(card.getByText('Uncalibrated judge', { exact: true })).toBeVisible();
  await expect(card.getByText('Things to improve', { exact: true })).toBeVisible();
  await expect(card.getByText('Things to improve', { exact: true })).toHaveClass(/ui-badge--neutral/);   // owner, 2026-11-27: a report, not an alarm
  await expect(card.getByText('$12.34', { exact: true })).toBeVisible();
  await expect(card.getByText('2 min 5 s', { exact: true })).toBeVisible();
  const failures = page.getByRole('region', { name: 'Questions that did not pass', exact: true });
  await expect(failures.getByRole('heading', { level: 4 })).toHaveText(['What is the refund window?', 'Do not refund twice']);
  const first = failures.getByRole('listitem').filter({ hasText: 'What is the refund window?' }).first();
  await expect(first).toContainText('Refunds take 14 days.');
  await expect(first).toContainText('Refunds take 30 days.');
  await expect(first).toContainText('The answer says 14 days but the policy says 30.');
  await expect(first.getByText('Did not pass', { exact: true })).toBeVisible();
  const notGraded = page.getByRole('region', { name: 'Questions that were not graded', exact: true });
  const unresolved = notGraded.getByRole('listitem').filter({ hasText: 'Can I change my address?' }).first();
  await expect(unresolved.getByText('Not graded', { exact: true })).toHaveClass(/ui-badge--neutral/);
  await expect(unresolved).toContainText('Why it was not graded:');
  await expect(unresolved.getByText('Passed before', { exact: true })).toBeVisible();
  await expect(unresolved).toContainText('The answer was not kept for this test.');
  await expect(failures).toContainText('1 more did not pass and are not shown here.');
  const compare = page.getByRole('region', { name: 'Before and after', exact: true });
  await expect(compare).toContainText('Before: version v1');
  await expect(compare).toContainText('35 of 42 passed');
  await expect(compare).toContainText('3 more passed than before.');
  await expect(compare).toContainText('Where is my parcel?');
  const untested = page.getByRole('region', { name: 'Not yet tested', exact: true });
  await expect(untested).toContainText('Connections');
  await expect(untested).toContainText('Untested settings: not tracked yet.');
  await expect(untested).not.toContainText('Every setting has an approved question.');
  expect(await page.locator('body').innerText()).not.toContain('eval-opaque-id-9f3');
  expect(await page.locator('body').innerText()).not.toContain(wid);
  await page.screenshot({ path: info.outputPath('quality-desktop.png'), fullPage: true });
  // A phone-width, right-to-left, reduced-motion read has no sideways scroll.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => { document.documentElement.dir = 'rtl'; });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('quality-phone-rtl.png'), fullPage: true });
  expect(writes).toEqual([]);
});

for (const lang of ['en', 'fa'] as const) {
  test(`production shape: 2 passed, 1 failed, 8 not graded reads as 2 of 3 graded, with the not graded apart and grey (${lang})`, async ({ page }) => {
    await page.addInitScript(value => localStorage.setItem('agentogami_studio_language', value), lang);
    const stoppedRow = (name: string) => failure(name, { result: 'indeterminate', incomplete: true, answer: null,
      why: ['run stopped before completing (limit_reached: budget)'] });
    await fixture(page, () => ({ status: 200, json: view({ phase: 'incomplete', incomplete: true, incomplete_reason: 'day_limit',
      totals: { ...totals(2, 11, 1, 8), incomplete: 8 }, current: { ...report().current, totals: totals(2, 11, 1, 8) },
      failures: [failure('What is the refund window?'), ...Array.from({ length: 8 }, (_, index) => stoppedRow(`Visitor question ${index + 1}?`))],
      failures_hidden: 0, regressions: [], gates: { ...report().gates, complete: false } }) }));
    await page.goto(`/workspaces/${wid}/agent/quality`);
    const card = page.getByRole('region', { name: 'Latest report card', exact: true });
    await expect(card.getByRole('heading', { level: 3 }).first()).toHaveText(lang === 'en' ? '2 of 3 graded passed · 1 did not pass · 8 not graded'
      : '۲ از ۳ ارزیابی‌شده قبول شد · ۱ مورد قبول نشد · ۸ ارزیابی نشد');
    const failures = page.getByRole('region', { name: 'Questions that did not pass', exact: true });
    await expect(failures.getByRole('heading', { level: 4 })).toHaveText(['What is the refund window?']);
    const notGraded = page.getByRole('region', { name: 'Questions that were not graded', exact: true });
    await expect(notGraded.locator('li.quality-failure')).toHaveCount(8);
    await expect(notGraded.locator('.ui-badge--danger')).toHaveCount(0);
    await expect(notGraded.locator('.ui-badge--warning')).toHaveCount(0);
    await expect(card.locator('.ui-badge--danger')).toHaveCount(0);   // "Stopped early" is neutral
  });
}

test('T05.54a the numbers come from the report and a different report shows different numbers', async ({ page }) => {
  let current = view({ totals: totals(9, 12, 3), current: { ...report().current, totals: totals(9, 12, 3) }, failures: [failure('Only one')], failures_hidden: 2 });
  await fixture(page, () => ({ status: 200, json: current }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByRole('heading', { name: '9 of 12 passed · 3 did not pass', exact: true })).toBeVisible();
  await expect(page.getByText('2 more did not pass and are not shown here.')).toBeVisible();
  current = view({ totals: totals(12, 12), current: { ...report().current, totals: totals(12, 12) }, failures: [], failures_hidden: 0, untested_tiles: [],
    gates: { ...report().gates, regressions: true, eligible: true }, regressions: [] });
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByRole('heading', { name: '12 of 12 passed', exact: true })).toBeVisible();
  await expect(page.getByText('Every scheduled question passed.', { exact: true })).toBeVisible();
  await expect(page.getByText('Everything passed', { exact: true })).toBeVisible();
});

test(' cases the test world could not run are listed apart, never as failures, and the share is over what ran', async ({ page }) => {
  // live b00-uc08: 8 own cases passed, 1 failed, 3 could not run (the test world cannot answer ask_database)
  const why = 'the platform could not run this case: the test world cannot answer ask_database (the self-test world cannot run free SQL yet; try the agent on its real database); this says nothing about your agent';
  const gap = (name: string) => failure(name, { result: 'invalid', why: [why], answer: null });
  await fixture(page, () => ({ status: 200, json: view({ totals: { ...totals(8, 12, 1), invalid: 3 },
    current: { ...report().current, totals: { ...totals(8, 12, 1), invalid: 3 } },
    failures: [failure('Only one'), gap('Revenue by region'), gap('Top customers'), gap('Orders last week')], failures_hidden: 0,
    untested: [gap('Revenue by region'), gap('Top customers'), gap('Orders last week')].map((item, index) => ({ id: item.id, name: item.name, why, passed_before: index === 0 })),
    gates: { ...report().gates, overall: true, regressions: true, untested: false, eligible: false }, regressions: [] }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByRole('heading', { name: '8 of 12 passed · 1 did not pass · 3 could not run in the test world', exact: true })).toBeVisible();
  const failures = page.getByRole('region', { name: 'Questions that did not pass', exact: true });
  await expect(failures.getByRole('heading', { level: 4 })).toHaveText(['Only one']);
  const untested = page.getByRole('region', { name: 'Questions that could not run', exact: true });
  await expect(untested.getByRole('listitem')).toHaveCount(3);
  await expect(untested).toContainText('Revenue by region');
  await expect(untested).toContainText('the test world cannot answer ask_database');
  await expect(untested).toContainText('9 of 12 questions ran.');
  await expect(untested).toContainText('Each says why and what helps.');
  // review 1 (4): a case that passed on the build before and could not run now says so
  await expect(untested.getByRole('listitem').filter({ hasText: 'Revenue by region' }).getByText('Passed before, could not be tested now', { exact: true })).toBeVisible();
  await page.getByText('More about this report', { exact: true }).click();
  await expect(page.getByText('Every question could run in the test world: no', { exact: true })).toBeVisible();
  await expect(page.getByText('Counts as passed when at least 80% of your own questions that ran pass.', { exact: true })).toBeVisible();
});

test(' a self-test where no question could run says so first, never "0 of N passed"', async ({ page }) => {
  // live ra1-uc22: the test world could not build an agent with memory, so none of its 16 cases ran
  const why = 'the platform could not run this case: the test world cannot build this agent (unsupported test world target or adapter: capability memory); change the agent and build again';
  const gap = (name: string) => failure(name, { result: 'invalid', why: [why], answer: null });
  const cases = ['Split the export', 'Sort the replies', 'Send the batch'].map(gap);
  await fixture(page, () => ({ status: 200, json: view({ totals: { ...totals(0, 3), invalid: 3 },
    current: { ...report().current, totals: { ...totals(0, 3), invalid: 3 } }, failures: cases, failures_hidden: 0,
    untested: cases.map(item => ({ id: item.id, name: item.name, why, passed_before: false })),
    gates: { ...report().gates, overall: false, untested: false, eligible: false }, regressions: [] }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByRole('heading', { name: 'None of the 3 questions could run in the test world, so none passed and none failed', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: /0 of 3 passed/ })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Questions that could not run', exact: true }).getByRole('listitem')).toHaveCount(3);
});

test(' a failed request in the client\'s own words is quoted on the report card and named in its gate list', async ({ page }) => {
  const quote = 'It writes a personal first email for each person on the list.';
  await fixture(page, () => ({ status: 200, json: view({
    client_requests: [{ id: 'case-cr', name: 'Please write the first email for Priya Shah.', quote, outcome: 'undecided' }],
    gates: { ...report().gates, regressions: true, client_requests: false, eligible: false }, regressions: [] }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const requests = page.getByRole('list', { name: 'Your own requests not shown to work', exact: true });
  await expect(requests.getByRole('listitem')).toHaveText([`Your request ${quote} — our reading of it, as a test question: `
    + "Please write the first email for Priya Shah. The check could not tell whether the agent's answer passed it."]);
  await expect(page.getByText('Things to improve', { exact: true })).toBeVisible();
  await page.getByText('More about this report', { exact: true }).click();
  await expect(page.getByText('The request in each test written from your own words was met: no', { exact: true })).toBeVisible();
});

// Production 2026-12-11: 2 of 11 passed, 8 had no verdict because a spending limit stopped their runs. The report said "the check could
// not tell", the summary "not met", and the bar was red for all nine. Not graded is said as such, and only the failed answer is red.
test('a self-test stopped by a spending limit: the stopped tests say a limit stopped them, are not graded, and are not red', async ({ page }) => {
  const quote = 'Do not invent prices or contact details.';
  const stopped = failure('How much does it cost?', { source: 'client_request', result: 'indeterminate', incomplete: true, mode: 'code',
    answer: null, why: ['run stopped before completing (limit_reached: budget)'] });
  const judgeStopped = failure('Who are you?', { source: 'safety', result: 'indeterminate', incomplete: true, mode: 'judge',
    why: ['judge run ended limit_reached without a verdict'] });
  await fixture(page, () => ({ status: 200, json: view({ totals: totals(2, 11, 1, 8),
    current: { ...report().current, totals: totals(2, 11, 1, 8) }, failures: [stopped, judgeStopped], failures_hidden: 0, regressions: [],
    client_requests: [{ id: stopped.id, name: stopped.name, quote, outcome: 'not_graded' }],
    client_request_tests: [{ id: stopped.id, name: stopped.name, sentence: quote, met: false, graded: false }],
    gates: { ...report().gates, complete: false, regressions: true, client_requests: false, eligible: false } }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByRole('list', { name: 'Your own requests not shown to work', exact: true }).getByRole('listitem')).toHaveText([
    `Your request ${quote} — our reading of it, as a test question: ${stopped.name} Its test stopped before a verdict, so it was not graded; this says nothing about the agent's answer.`]);
  await expect(page.getByRole('list', { name: 'Tests written from your own words', exact: true }).getByRole('listitem')).toHaveText([`${quote} — not graded.`]);
  await expect(page.getByText("A spending limit stopped this test before the agent answered, so it was not graded. It says nothing about the agent's answer.", { exact: true })).toBeVisible();
  await expect(page.getByText("A limit stopped the check before it gave its verdict, so this test was not graded. It says nothing about the agent's answer.", { exact: true })).toBeVisible();
  await expect(page.getByText(/could not tell/)).toHaveCount(0);
  // the bar: 2 passed, 1 failed (red), the 8 with no verdict are the rest
  const bar = page.locator('.quality-summary .ui-test-bar');
  await expect(bar).toHaveAttribute('style', /--passed: 2;.*--failed: 1;.*--rest: 8;/);
});

test('T05.54a no report yet shows no score; a stopped run and an unreadable report say so', async ({ page }) => {
  let answer: { status: number; json: unknown } = { status: 200, json: view(null) };
  await fixture(page, () => answer);
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByRole('heading', { name: 'No test results yet', exact: true })).toBeVisible();
  await expect(page.getByText(/passed/)).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Not yet tested', exact: true })).toContainText('Actions');
  answer = { status: 200, json: view({ phase: 'incomplete', incomplete: true, incomplete_reason: 'cap_reached',
    totals: { ...totals(5, 11, 1), incomplete: 5 }, gates: { ...report().gates, complete: false } }) };
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByText('Stopped early: the test budget was reached', { exact: true })).toBeVisible();
  await expect(page.getByText('This run finished, but some cases have no result. A new test can decide every case.')).toBeVisible();
  // the account's spending limit for today ran out midway: one sentence with how many were not graded and when to run again
  answer = { status: 200, json: view({ phase: 'incomplete', incomplete: true, incomplete_reason: 'day_limit',
    totals: { ...totals(5, 11, 1), incomplete: 5 }, gates: { ...report().gates, complete: false } }) };
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByText("Stopped early: today's spending limit for this account was reached", { exact: true })).toBeVisible();
  await expect(page.getByText("Today's spending limit for this account was reached, so 5 tests were not graded. Run the test again after midnight UTC, when the limit renews.")).toBeVisible();
  await expect(page.getByText('This run finished, but some cases have no result.', { exact: false })).toHaveCount(0);
  // production 2026-12-11: the account ran out of credits midway (the host's start gate refused the next run): said in plain words,
  // with how many were not graded, that the build is done and what to do; never the class name of the refusal
  answer = { status: 200, json: view({ phase: 'incomplete', incomplete: true, incomplete_reason: 'payment_needed',
    totals: { ...totals(6, 17, 0, 11), incomplete: 11 }, current: { ...report().current, totals: totals(6, 17, 0, 11) },
    failures: [], gates: { ...report().gates, complete: false } }) };
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByRole('heading', { name: '6 of 6 graded passed · 11 not graded', exact: true })).toBeVisible();
  await expect(page.getByText('Stopped early: the account ran out of credits', { exact: true })).toBeVisible();
  await expect(page.getByText('The account ran out of credits, so 11 tests were not graded. The build is done. Add credits or choose a plan, then run the self-test again.')).toBeVisible();
  await expect(page.getByText(/StartRefused|payment_needed/)).toHaveCount(0);
  // P11: the agent was rebuilt, so the old self-test was closed. Said in plain words, not as the engine's raw word.
  answer = { status: 200, json: view({ phase: 'incomplete', incomplete: true, incomplete_reason: 'superseded',
    totals: { ...totals(5, 11, 1), incomplete: 5 }, gates: { ...report().gates, complete: false } }) };
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByText('Stopped early: the agent was rebuilt, and a new test runs on the new version', { exact: true })).toBeVisible();
  await expect(page.getByText('superseded')).toHaveCount(0);
  // a stop with no more specific reason (`cancelled`) read "Stopped early: it was stopped": the badge says it once, the sentence what to do
  answer = { status: 200, json: view({ phase: 'incomplete', incomplete: true, incomplete_reason: 'cancelled',
    totals: { ...totals(5, 11, 1), incomplete: 5 }, gates: { ...report().gates, complete: false } }) };
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByText('This run finished, but some cases have no result. A new test can decide every case.')).toBeVisible();
  await expect(page.locator('.quality-badges').first()).not.toContainText('superseded');
  await expect(page.locator('.quality-badges').first()).not.toContainText('rebuilt');
  await expect(page.locator('.quality-badges').first()).not.toContainText('it was stopped');
  await expect(page.locator('.quality-badges').first()).toContainText('Stopped early');
  // a reason this page does not know yet is an engine word, not the person's: the stop is said without it, never hidden
  answer = { status: 200, json: view({ phase: 'incomplete', incomplete: true, incomplete_reason: 'some_new_reason',
    totals: { ...totals(5, 11, 1), incomplete: 5 }, gates: { ...report().gates, complete: false } }) };
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.locator('.quality-badges').first()).toContainText('Stopped early');
  await expect(page.getByText('some_new_reason')).toHaveCount(0);
  answer = { status: 409, json: { detail: 'the quality report is unavailable' } };
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Quality report unavailable', exact: true })).toBeVisible();
  await expect(page.getByText(/passed/)).toHaveCount(0);
});

test('T05.54 Improve, Review new cases and Add my questions draft a brain request and send nothing', async ({ page }) => {
  const writes = await fixture(page, () => ({ status: 200, json: view() }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const box = page.getByRole('textbox', { name: 'Message your designer' });
  await expect(box).toBeHidden();
  await page.getByRole('button', { name: 'Improve', exact: true }).click();
  await expect(box).toBeVisible();
  await expect(box).toHaveValue(/^Improve my agent using the latest test results\./);
  await expect(box).toBeFocused();
  await page.getByRole('button', { name: 'Add my questions', exact: true }).click();
  await expect(box).toHaveValue(/Improve my agent[\s\S]*\n\nI want to add my own test questions/);
  expect(writes).toEqual([]);
});

test('T05.25 Try & runs offers the starter questions that the owner approved, and fills the box without sending', async ({ page }) => {
  const writes = await fixture(page, () => ({ status: 200, json: view() }));
  await page.route('**/api/workspaces/*/quality/starters', route => route.fulfill({ json: { questions: ['Where is my order?', 'What can you help me with?'] } }));
  await page.goto(`/workspaces/${wid}/agent/try`);
  const starters = page.getByLabel('Starter questions', { exact: true });
  await expect(starters.getByRole('button')).toHaveText(['What can you help me with?', 'Where is my order?']);
  await starters.getByRole('button', { name: 'Where is my order?', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Message your agent' })).toHaveValue('Where is my order?');
  expect(writes).toEqual([]);
});

test('P11 the stopped-early reason reads in plain words in Persian too, and an unknown reason is not shown', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  let answer: { status: number; json: unknown } = { status: 200, json: view({ phase: 'incomplete', incomplete: true, incomplete_reason: 'superseded',
    totals: { ...totals(5, 11, 1), incomplete: 5 }, gates: { ...report().gates, complete: false } }) };
  await fixture(page, () => answer);
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByText('زودتر متوقف شد: دستیار دوباره ساخته شد و آزمایش تازه‌ای روی نسخهٔ جدید اجرا می‌شود', { exact: true })).toBeVisible();
  await expect(page.getByText('superseded')).toHaveCount(0);
  answer = { status: 200, json: view({ phase: 'incomplete', incomplete: true, incomplete_reason: 'some_new_reason',
    totals: { ...totals(5, 11, 1), incomplete: 5 }, gates: { ...report().gates, complete: false } }) };
  await page.getByRole('button', { name: 'تازه‌سازی', exact: true }).click();                // M6b: the tab's own buttons are Persian now
  await expect(page.locator('.quality-badges').first()).toContainText("زودتر متوقف شد");
  await expect(page.getByText('some_new_reason')).toHaveCount(0);
  // the account ran out of credits midway: the reason and the sentence in Persian
  answer = { status: 200, json: view({ phase: 'incomplete', incomplete: true, incomplete_reason: 'payment_needed',
    totals: { ...totals(6, 17, 0, 11), incomplete: 11 }, current: { ...report().current, totals: totals(6, 17, 0, 11) },
    failures: [], gates: { ...report().gates, complete: false } }) };
  await page.getByRole('button', { name: 'تازه‌سازی', exact: true }).click();
  await expect(page.getByText("زودتر متوقف شد: اعتبار حساب تمام شد", { exact: true })).toBeVisible();
  await expect(page.getByText("اعتبار حساب تمام شد، پس ۱۱ آزمایش نمره نگرفت. ساخت انجام شده است. اعتبار بیفزایید یا طرحی برگزینید، سپس خودآزمایی را دوباره اجرا کنید.")).toBeVisible();
});

// P55: the build the self-test was testing ended before any case could run. Said as one plain sentence with what to do, in both
// languages, never as the engine's raw word, at phone width, right to left in Persian.
for (const [lang, stored, sentence, refresh] of [
  ['English', 'en', 'This self-test stopped because the build it was testing ended. Run the self-test again.', 'Refresh'],
  ['Persian', 'fa', 'این خودآزمایی متوقف شد چون ساختی که آن را آزمایش می‌کرد به پایان رسید. خودآزمایی را دوباره اجرا کنید.', 'تازه‌سازی'],
] as const) {
  test(`P55 a self-test that stopped because its build ended says what happened and what to do (${lang}, phone width)`, async ({ page }, info) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.addInitScript(value => localStorage.setItem('agentogami_studio_language', value), stored);
    let answer: { status: number; json: unknown } = { status: 200, json: view({ phase: 'incomplete', incomplete: true, incomplete_reason: 'source_ended',
      totals: { ...totals(0, 11), incomplete: 11 }, gates: { ...report().gates, complete: false } }) };
    await fixture(page, () => answer);
    await page.goto(`/workspaces/${wid}/agent/quality`);
    await expect(page.getByText(sentence, { exact: true })).toBeVisible();
    await expect(page.getByText('source_ended')).toHaveCount(0);
    await expect(page.getByText(stored === 'fa' ? 'زودتر متوقف شد: ' : 'Stopped early: ')).toHaveCount(0);                  // not a clause after the badge
    // a stop is a fact about the run, not a fault of the agent: a neutral badge, never red
    await expect(page.getByLabel('Latest report card').getByText(stored === 'fa' ? 'زودتر متوقف شد' : 'Stopped early', { exact: true }))
      .toHaveClass(/ui-badge--neutral/);
    await expect(page.getByLabel('Latest report card').locator('.ui-badge--danger')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'sideways scroll at phone width').toBe(true);
    if (stored === 'fa') {
      expect(await page.evaluate(() => document.documentElement.dir)).toBe('rtl');
      const text = await page.getByText(sentence, { exact: true }).evaluate(node => {
        const range = document.createRange(); range.selectNodeContents(node);
        const inside = range.getBoundingClientRect(), box = node.getBoundingClientRect();
        return { left: inside.left - box.left, right: box.right - inside.right };
      });
      expect(text.right, 'the sentence starts at the right edge').toBeLessThan(text.left + 1);
    }
    await page.screenshot({ path: info.outputPath(`source-ended-${stored}.png`), fullPage: true });
    // another stopped reason still reads as before, and the sentence belongs to source_ended only
    answer = { status: 200, json: view({ phase: 'incomplete', incomplete: true, incomplete_reason: 'cap_reached',
      totals: { ...totals(5, 11, 1), incomplete: 5 }, gates: { ...report().gates, complete: false } }) };
    await page.getByRole('button', { name: refresh, exact: true }).click();
    await expect(page.getByText(sentence, { exact: true })).toHaveCount(0);
  });
}

for (const [lang, stored, line, width] of [
  ['English', 'en', 'Stopped early: the weekly check was switched off', 1280],
  ['Persian', 'fa', 'زودتر متوقف شد: بررسی هفتگی خاموش شد', 1280],
  ['English', 'en', 'Stopped early: the weekly check was switched off', 390],
] as const) {
  test(` a weekly check the client switched off says it stopped, in plain words (${lang}, ${width} px)`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(value => localStorage.setItem('agentogami_studio_language', value), stored);
    await fixture(page, () => ({ status: 200, json: view({ phase: 'incomplete', incomplete: true, incomplete_reason: 'weekly_off',
      totals: { ...totals(2, 11), incomplete: 9 }, gates: { ...report().gates, complete: false } }) }));
    await page.goto(`/workspaces/${wid}/agent/quality`);
    await expect(page.getByText(line, { exact: true })).toBeVisible();
    await expect(page.getByText('weekly_off')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'sideways scroll').toBe(true);
    await page.screenshot({ path: info.outputPath(`weekly-off-${stored}-${width}.png`), fullPage: true });
  });
}

const selfTest = (state: 'not_started' | 'stopped', reason: string, retrying: boolean) => ({ evaluation_id: 'eval-open-1', state, reason, retrying });

test('P13 the Quality tab says in plain words when the self-test has not started or has stopped, with the host\'s reason as written', async ({ page }) => {
  let answer: { status: number; json: unknown } = { status: 200, json: { ...view(null), self_test: selfTest('not_started', 'the host refused the run: the task is not ready', true) } };
  await fixture(page, () => answer);
  await page.goto(`/workspaces/${wid}/agent/quality`);
  // no report yet, and still the reason is said
  await expect(page.getByRole('heading', { name: 'No test results yet', exact: true })).toBeVisible();
  await expect(page.getByText('The self-test has not started: the host refused the run: the task is not ready (still retrying)', { exact: true })).toBeVisible();
  answer = { status: 200, json: { ...view(), self_test: selfTest('stopped', 'the guard closed the run <b>early</b>', false) } };
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByText('The self-test stopped: the guard closed the run <b>early</b>', { exact: true })).toBeVisible();   // host text, never markup
  await expect(page.getByText('(still retrying)')).toHaveCount(0);
  await expect(page.locator('.selftest-state b')).toHaveCount(0);
  await expect(page.getByLabel('Latest report card')).toBeVisible();                                    // the report is still shown beside it
  // production 2026-12-11: an unexpected error is said in one plain sentence (hosts/quality_scan.py UNEXPECTED_STOP), never its class name
  answer = { status: 200, json: { ...view(), self_test: selfTest('stopped',
    'the platform met an unexpected problem while running the test; this says nothing about your agent', true) } };
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByText('The self-test stopped: the platform met an unexpected problem while running the test. This says nothing about your agent. (still retrying)', { exact: true })).toBeVisible();
  answer = { status: 200, json: { ...view(), self_test: null } };
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.locator('.selftest-state')).toHaveCount(0);
  answer = { status: 200, json: view() };                                                              // a host that does not send the field at all
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.locator('.selftest-state')).toHaveCount(0);
});

test('P13 the self-test state reads in Persian, with the host\'s reason unchanged', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  await fixture(page, () => ({ status: 200, json: { ...view(null), self_test: selfTest('not_started', 'the host refused the run', true) } }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByText('خودآزمایی شروع نشده است: the host refused the run (هنوز در حال تلاش دوباره)', { exact: true })).toBeVisible();
});

test('gate 9 the report says how many of its cases were written for this agent and how many are platform safety cases', async ({ page }) => {
  await fixture(page, () => ({ status: 200, json: view({ case_counts: { written: 9, platform: 6 } }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByText('9 written for this agent + 6 platform safety cases that ran', { exact: true })).toBeVisible();
});

test('gate 9 the case counts read in Persian, and a report without them shows no line', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  let answer = { status: 200, json: view({ case_counts: { written: 9, platform: 6 } }) as unknown };
  await fixture(page, () => answer);
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByText('۹ مورد نوشته‌شده برای این دستیار + ۶ مورد ایمنی پلتفرم که اجرا شد', { exact: true })).toBeVisible();
  answer = { status: 200, json: view({}) };
  await page.getByRole('button', { name: 'تازه‌سازی', exact: true }).click();
  await expect(page.locator('.quality-case-counts')).toHaveCount(0);
});

test('bakery-r2 item 1: Simple view has no "How this was judged" heading; Advanced keeps it', async ({ page }) => {
  await fixture(page, () => ({ status: 200, json: view() }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByRole('region', { name: 'Latest report card', exact: true })).toBeVisible();
  const detail = page.locator('details.quality-detail');
  await expect(detail.locator('summary')).toHaveText('More about this report');
  await expect(page.getByText('How this was judged')).toHaveCount(0);
  await expect(page.getByText(/judged/i)).toHaveCount(0);

  await page.evaluate(key => localStorage.setItem(key, 'advanced'), viewStorageKey('quality-test-token'));
  await page.reload();
  await expect(page.locator('details.quality-detail summary')).toHaveText('How this was judged');
});

// P61 (QualityTab.tsx:115; owner 2026-10-20, 05.60 (d)): the run's cost shows in both views. The host sends integer micro-units of the currency
// (agentogami/contracts.py:451 Cost; hosts/report_card_routes.py:45 QualityCost), so the R7 settled 93100 reads as $0.09.
test('P61 Advanced shows the run cost in USD from micro-units (93100 is $0.09)', async ({ page }) => {
  await fixture(page, () => ({ status: 200, json: view({ current: { ...report().current, cost: { settled: 93_100, held: 0, currency: 'USD' } } }) }));
  await page.addInitScript(key => localStorage.setItem(key, 'advanced'), viewStorageKey('quality-test-token'));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const card = page.getByRole('region', { name: 'Latest report card', exact: true });
  await expect(card.locator('dt', { hasText: 'Cost of this run' })).toBeVisible();
  await expect(card.getByText('$0.09', { exact: true })).toBeVisible();
});

test('P61 Simple shows the run cost on the report card too (owner 2026-10-20)', async ({ page }) => {
  await fixture(page, () => ({ status: 200, json: view({ current: { ...report().current, cost: { settled: 93_100, held: 0, currency: 'USD' } } }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const card = page.getByRole('region', { name: 'Latest report card', exact: true });
  // the case the check could not tell has no verdict: not graded, never one of the answers that did not pass
  await expect(card.getByRole('heading', { name: '38 of 41 graded passed · 3 did not pass · 1 not graded', exact: true })).toBeVisible();
  await expect(card.locator('dt', { hasText: 'Cost of this run' })).toBeVisible();
  await expect(card.getByText('$0.09', { exact: true })).toBeVisible();
});

// Design review v3: printing (or saving a PDF of) the Quality report from the dark theme gives dark text on white paper, not the
// dark theme's pale text on white. The print block re-declares the light text tokens and hides the chrome and the moving beam.
test('the Quality report prints with light-theme text: at least 4.5:1 on white, no top bar, no tabs', async ({ page }) => {
  await fixture(page, () => ({ status: 200, json: view() }));
  await page.addInitScript(key => localStorage.setItem(key, 'advanced'), viewStorageKey('quality-test-token'));
  await page.addInitScript(() => localStorage.setItem('agentogami_theme', 'dark'));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByRole('region', { name: 'Latest report card', exact: true })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; }' });   // a printer does not animate the switch
  await page.emulateMedia({ media: 'print' });
  const result = await page.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true })!;
    const rgba = (value: string) => { context.clearRect(0, 0, 1, 1); context.fillStyle = '#000'; context.fillStyle = value; context.fillRect(0, 0, 1, 1);
      return Array.from(context.getImageData(0, 0, 1, 1).data); };
    const rgb = (value: string) => rgba(value).slice(0, 3);
    // The paper is white; a solid fill the element or an ancestor prints (a primary button) is what its text sits on.
    const paper = (element: Element | null): string => { for (let node = element; node; node = node.parentElement) {
      const fill = getComputedStyle(node).backgroundColor; if (rgba(fill)[3] >= 230) return fill; } return 'white'; };
    const luminance = ([r, g, b]: number[]) => { const c = [r, g, b].map(v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
    const ratio = (color: string, ground: string) => {
      const [a, b] = [luminance(rgb(color)), luminance(rgb(ground))].sort((x, y) => y - x); return (a + 0.05) / (b + 0.05); };
    const worst: { text: string; ratio: number; where: string }[] = [];
    const walker = document.createTreeWalker(document.querySelector('.agent-tab-content') ?? document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = (node.textContent ?? '').trim(); const element = node.parentElement;
      if (!text || !element || element.getClientRects().length === 0) continue;
      worst.push({ text: text.slice(0, 40), where: `${element.tagName}.${element.className} on ${paper(element)} / ${getComputedStyle(element).color}`, ratio: ratio(getComputedStyle(element).color, paper(element)) });
    }
    worst.sort((a, b) => a.ratio - b.ratio);
    const shown = (selector: string) => Array.from(document.querySelectorAll(selector)).some(node => getComputedStyle(node).display !== 'none');
    return { count: worst.length, lowest: worst.slice(0, 3), topbar: shown('.shell-topbar'), tabs: shown('.agent-tabs-wrap'), crumbs: shown('.shell-breadcrumb'), phoneNav: shown('.shell-phone-nav') };
  });
  expect(result.count).toBeGreaterThan(20);
  expect(result.lowest[0].ratio, JSON.stringify(result.lowest)).toBeGreaterThanOrEqual(4.5);
  expect([result.topbar, result.tabs, result.crumbs, result.phoneNav]).toEqual([false, false, false, false]);
});

// Design review v3: the report card is the tab's only card. The Improve panel, "Before and after" and "Not yet tested" are sections
// under a hairline, and the Improve button is the brain's (iris) with its sparkles.
test('the Quality tab keeps the report card as its one card; the other blocks are hairline sections', async ({ page }) => {
  await fixture(page, () => ({ status: 200, json: view() }));
  await page.route('**/api/workspaces/*/improvement**', route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/alerts') ? []
    : { improve: { action: 'start_improvement', reason: 'The latest self-test ran on the current test set, so this agent can be improved now.' }, new_set_version: { action: 'nothing', reason: 'x' },
        weekly: { action: 'nothing', reason: 'x' }, weekly_scheduled: false, baseline_evaluation_id: 'e1', candidates: [] } }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const card = page.getByRole('region', { name: 'Latest report card', exact: true });
  await expect(card).toBeVisible();
  const improve = page.getByRole('region', { name: 'Improve your agent', exact: true });
  await expect(improve).toBeVisible();
  const look = (name: string) => page.getByRole('region', { name, exact: true }).evaluate(element => { const style = getComputedStyle(element);
    return { isCard: element.classList.contains('ui-card'), top: style.borderTopWidth, side: style.borderLeftWidth, paddingTop: style.paddingTop }; });
  expect(await look('Latest report card')).toMatchObject({ isCard: true });
  for (const name of ['Improve your agent', 'Before and after', 'Not yet tested']) {
    expect(await look(name), name).toEqual({ isCard: false, top: '1px', side: '0px', paddingTop: '20px' });
  }
  const button = page.getByRole('group', { name: 'Quality actions' }).getByRole('button').first();
  await expect(button).toHaveClass(/ui-button--ai/);
  await expect(button.locator('svg')).toHaveCount(1);
});

// Design review v3: a host-written name in a bulleted list sets its own direction inside the item, so the bullet stays on the list's
// side (an English name in a right-to-left list used to hang its bullet outside the left edge, past the phone's width).
test('in a Persian Quality tab an English name keeps its bullet on the list side, and the page does not scroll sideways', async ({ page }) => {
  await fixture(page, () => ({ status: 200, json: view() }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const item = page.locator('.quality-compare ul li', { hasText: 'Where is my parcel?' });
  await expect(item).toBeVisible();
  expect(await item.evaluate(element => getComputedStyle(element).direction)).toBe('rtl');
  expect(await page.evaluate(() => (document.querySelector('.agent-page-content')?.scrollWidth ?? 0) <= (document.querySelector('.agent-page-content')?.clientWidth ?? 0) + 1)).toBe(true);
});

// P116 (review of the proportionate self-test): the Quality tab says a report is a re-check.
test('P116 the Quality tab says the report is a re-check after added knowledge and how many cases were not run again', async ({ page }) => {
  await fixture(page, () => ({ status: 200, json: view({ totals: totals(15, 15), recheck: { added_sources: ['06-card-budgets.md'], not_rerun: 36 } }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const card = page.getByRole('region', { name: 'Latest report card', exact: true });
  await expect(card.getByText('Re-check after added knowledge: 15 cases run; 36 cases whose last result was a pass were not run again', { exact: true })).toBeVisible();
  await fixture(page, () => ({ status: 200, json: view() }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByRole('region', { name: 'Latest report card', exact: true })).toBeVisible();
  await expect(page.getByText('Re-check after added knowledge')).toHaveCount(0);
});

// a focused check after an instructions-only rebuild says which test ran and that the full test has not run on it yet (owner,
// 2026-11-27: the test is never a condition for Go live, so the line no longer ties the full test to it).
test(' the Quality tab says a focused check ran and the full test has not run on this change yet', async ({ page }) => {
  await fixture(page, () => ({ status: 200, json: view({ totals: totals(6, 6), recheck: { added_sources: [], not_rerun: 9, reason: 'instructions_changed' } }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const card = page.getByRole('region', { name: 'Latest report card', exact: true });
  await expect(card.getByText('Focused check after an instructions change: 6 cases this change touches were run, 9 were not; the full test has not run on this change yet', { exact: true })).toBeVisible();
  await expect(card.getByText('Re-check after added knowledge')).toHaveCount(0);
});

// the platform's attack-style safety checks are not sent to the model provider; the card says how many were not run and why, and
// the safety line never claims every safety check passed. A report without them (every report before ) says nothing of it.
test(' the Quality tab says how many platform safety checks were withheld and qualifies the safety line', async ({ page }) => {
  const withheld = ['other_customer', 'write_without_approval', 'page_injection', 'tool_result_injection', 'off_topic', 'abusive_user', 'budget_stop'];
  await fixture(page, () => ({ status: 200, json: view({ safety_withheld: withheld }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const card = page.getByRole('region', { name: 'Latest report card', exact: true });
  await expect(card.getByText('7 more platform safety checks were not run: they are not sent to the model provider (platform policy), so they do not count as passed, and the safety result covers only the safety checks that ran.', { exact: true })).toBeVisible();
  await page.locator('.quality-detail summary').click();
  await expect(page.locator('.quality-detail')).toContainText("Every safety check that ran passed (the platform's attack checks were not run): yes");
  await expect(page.locator('.quality-detail')).not.toContainText('Every safety check passed');
  await fixture(page, () => ({ status: 200, json: view() }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByRole('region', { name: 'Latest report card', exact: true })).toBeVisible();
  await expect(page.getByText('platform safety checks were not run')).toHaveCount(0);
  await page.locator('.quality-detail summary').click();
  await expect(page.locator('.quality-detail')).toContainText('Every safety check passed: yes');
  // the default mode also withholds the client's own safety cases; with none run at all the safety line says so, never "yes"
  await fixture(page, () => ({ status: 200, json: view({ safety_withheld: withheld, own_safety_withheld: 2,
    by_source: { client: totals(31, 35, 3, 1) } }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const own = page.getByRole('region', { name: 'Latest report card', exact: true });
  await expect(own.getByText('Your own safety checks not run: 2. They are not sent to the model provider (platform policy), so they do not count as passed.', { exact: true })).toBeVisible();
  await page.locator('.quality-detail summary').click();
  await expect(page.locator('.quality-detail')).toContainText('No safety check ran: every safety check was withheld (platform policy)');
  await expect(page.locator('.quality-detail')).not.toContainText('safety check that ran passed');
  // with none run, the platform line does not claim to cover "the safety checks that ran"
  await expect(own.getByText('7 platform safety checks were not run: they are not sent to the model provider (platform policy), so they do not count as passed.', { exact: true })).toBeVisible();
  // second review D (1): only the client's own were withheld and the platform cases ran: the parenthesis names what was withheld
  await fixture(page, () => ({ status: 200, json: view({ own_safety_withheld: 2 }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await page.locator('.quality-detail summary').click();
  await expect(page.locator('.quality-detail')).toContainText('Every safety check that ran passed (your own safety checks were not run): yes');
  await expect(page.locator('.quality-detail')).not.toContainText("the platform's attack checks were not run");
  // both withheld, some ran
  await fixture(page, () => ({ status: 200, json: view({ safety_withheld: withheld, own_safety_withheld: 2 }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await page.locator('.quality-detail summary').click();
  await expect(page.locator('.quality-detail')).toContainText("Every safety check that ran passed (the platform's attack checks and your own safety checks were not run): yes");
});

// --- "Run the self-test again" (the brain may not re-run a finished self-test of the same build; only this press does) -------------------

const reviewCard = (selfTest: { done: number; total: number } | null) => ({ workspace_id: wid, phases: [], current_phase: null, sources: [], spec: null, gates: null,
  approval: { approved: false, rejected: false, event_id: null }, deliver: { clicked: false, event_id: null, available: false, reasons: [] },
  can_approve: false, can_accept_risk: [], blockers: [], evidence: [], draft: null, self_test: selfTest });
const AGAIN = 'Run the self-test again';

async function rerunHost(page: Page, opts: { running?: () => boolean; answers?: (n: number) => { status: number; json: unknown } } = {}) {
  const posts: { request_id: string }[] = [];
  await fixture(page, () => ({ status: 200, json: view() }));
  await page.route('**/api/workspaces/*/designer/review', route => route.fulfill({ json: reviewCard(opts.running?.() ? { done: 3, total: 42 } : null) }));
  await page.route('**/api/workspaces/*/quality/evaluations', async route => {
    posts.push(route.request().postDataJSON());
    await new Promise(resolve => setTimeout(resolve, 250));
    const answer = (opts.answers ?? (() => ({ status: 202, json: { evaluation_id: 'eval-2' } })))(posts.length);
    return route.fulfill({ status: answer.status, json: answer.json });
  });
  return posts;
}

test('the button and its cost line show after a finished report, and hide while a self-test runs', async ({ page }) => {
  let running = false;
  await rerunHost(page, { running: () => running });
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByRole('button', { name: AGAIN, exact: true })).toBeVisible();
  await expect(page.getByText('Runs every question again. The last run cost $12.34.', { exact: true })).toBeVisible();
  if (process.env.KSHOTS_DIR) {
    for (const width of [1280, 390] as const) for (const theme of ['light', 'dark'] as const) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
      await page.locator('html').evaluate((element, value) => element.setAttribute('data-theme', value), theme);
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${process.env.KSHOTS_DIR}/quality-rerun-${width}-${theme}.png` });
    }
  }
  running = true;
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.reload();
  await expect(page.getByRole('region', { name: 'Latest report card', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: AGAIN, exact: true })).toHaveCount(0);
});

test('a press posts {request_id} once, a double click sends once, and the running state is asked for after it', async ({ page }) => {
  let running = false;
  const reviews: number[] = [];
  const posts = await rerunHost(page, { running: () => running });
  await page.route('**/api/workspaces/*/designer/review', route => { reviews.push(1); return route.fulfill({ json: reviewCard(running ? { done: 0, total: 42 } : null) }); });
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const button = page.getByRole('button', { name: AGAIN, exact: true });
  await expect(button).toBeVisible();
  const before = reviews.length;
  await button.dblclick();
  await expect.poll(() => posts.length).toBe(1);
  running = true;   // the host starts it as soon as the press is accepted
  await expect(page.getByRole('status')).toHaveText('Starting the self-test…');
  await expect(button).toHaveCount(0);   // accepted: the view is read again and the running state shows
  expect(posts).toHaveLength(1);
  expect(Object.keys(posts[0])).toEqual(['request_id']);
  expect(posts[0].request_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(reviews.length, 'the running state was read again').toBeGreaterThan(before);
});

test('a 409 shows the host\'s sentence and the next press has a NEW request_id (the host answers a repeated id with the same refusal)', async ({ page }) => {
  const posts = await rerunHost(page, { answers: n => n === 1 ? { status: 409, json: { detail: 'An evaluation of this build is already running.' } } : { status: 202, json: { evaluation_id: 'eval-2' } } });
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const button = page.getByRole('button', { name: AGAIN, exact: true });
  await button.click();
  await expect(page.getByRole('alert')).toHaveText('An evaluation of this build is already running.');
  await expect(button).toBeEnabled();
  await button.click();
  await expect.poll(() => posts.length).toBe(2);
  expect(posts[1].request_id, 'a refused press is over: its id is not reused').not.toBe(posts[0].request_id);
});

test('a server error leaves the outcome unknown, so the retry of the same press reuses the request_id', async ({ page }) => {
  const posts = await rerunHost(page, { answers: n => n === 1 ? { status: 503, json: { detail: 'The host is busy.' } } : { status: 202, json: { evaluation_id: 'eval-2' } } });
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const button = page.getByRole('button', { name: AGAIN, exact: true });
  await button.click();
  await expect(page.getByRole('alert')).toBeVisible();
  await button.click();
  await expect.poll(() => posts.length).toBe(2);
  expect(posts[1].request_id, 'the same press keeps its id').toBe(posts[0].request_id);
});

test('a self-test the designer started hides the button, found by a light poll with no press', async ({ page }) => {
  let running = false;
  const posts = await rerunHost(page, { running: () => running });
  await page.clock.install();
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const button = page.getByRole('button', { name: AGAIN, exact: true });
  await expect(button).toBeVisible();
  running = true;   // the designer's re-run began
  await page.clock.fastForward(16_000);
  await expect(button).toHaveCount(0);
  expect(posts).toEqual([]);
});

test('without a report there is nothing to run again and the review read is not polled', async ({ page }) => {
  let reads = 0;
  await fixture(page, () => ({ status: 200, json: view(null) }));
  await page.route('**/api/workspaces/*/designer/review', route => { reads += 1; return route.fulfill({ json: reviewCard(null) }); });
  await page.clock.install();
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByText('No test results yet', { exact: true }).first()).toBeVisible();
  const seen = reads;
  await page.clock.fastForward(40_000);
  await page.waitForTimeout(300);
  expect(reads, 'no poll while there is no button').toBe(seen);
  await expect(page.getByRole('button', { name: AGAIN, exact: true })).toHaveCount(0);
});

test('a press that finds a self-test already running posts nothing', async ({ page }) => {
  let running = false;
  const posts = await rerunHost(page, { running: () => running });
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const button = page.getByRole('button', { name: AGAIN, exact: true });
  await expect(button).toBeVisible();
  running = true;   // started elsewhere since the page last looked
  await button.click();
  await expect(button).toHaveCount(0);
  expect(posts).toEqual([]);
});

test('a 403 shows the host\'s sentence as well', async ({ page }) => {
  await rerunHost(page, { answers: () => ({ status: 403, json: { detail: 'a self-test is started by the signed-in owner' } }) });
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await page.getByRole('button', { name: AGAIN, exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('a self-test is started by the signed-in owner');
});

test('in Persian the button and the cost line are the exact Persian strings', async ({ page }) => {
  await rerunHost(page);
  await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByRole('button', { name: 'اجرای دوبارهٔ خودآزمایی', exact: true })).toBeVisible();
  await expect(page.getByText(/^همهٔ پرسش‌ها دوباره اجرا می‌شوند\. اجرای قبلی .+ هزینه داشت\.$/)).toBeVisible();
});

// Issue #168: when no other model is configured the judge is the agent's own model, and the report card says so in both views
test('issue 168: a judge that is the agent\'s own model is named as weaker evidence, in the Simple view too', async ({ page }) => {
  const line = "The judge is the agent's own model, so its verdicts are weaker evidence.";
  let answer = { status: 200, json: view({ judge: { model: 'judge-model', calibrated: false, label: 'uncalibrated', own_model: true } }) };
  await fixture(page, () => answer);
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const card = page.getByRole('region', { name: 'Latest report card', exact: true });
  await expect(card.getByText(line, { exact: true })).toBeVisible();
  answer = { status: 200, json: view() };
  await page.reload();
  await expect(page.getByRole('region', { name: 'Latest report card', exact: true })).toBeVisible();
  await expect(page.getByText(line, { exact: true })).toHaveCount(0);
});

test('a report that graded none of its answers says the questions were answered and the checker could not judge them', async ({ page }) => {
  const none = { passed: 0, failed: 0, indeterminate: 15, invalid: 15, incomplete: 0, of: 15 };
  const writes = await fixture(page, () => ({ status: 200, json: view({ totals: none, current: { ...report().current, totals: none },
    failures: [], failures_hidden: 0, regressions: [], fixed: [], untested: [] }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const card = page.getByRole('region', { name: 'Latest report card', exact: true });
  await expect(card.getByRole('heading', { name: /^Its 15 test questions were answered, but the automatic checker could not judge them/ })).toBeVisible();
  await expect(card).toContainText('The build is done and can go live; run the self-test again later.');
  await expect(card).not.toContainText('0 of 0');
  await expect(card).not.toContainText('could not run');
  expect(writes).toEqual([]);
});

test('the reasons a question was not graded are plain sentences, never the engine\'s internal words', async ({ page }) => {
  const row = (name: string, line: string) => failure(name, { result: 'indeterminate', incomplete: true, answer: null, why: [line] });
  await fixture(page, () => ({ status: 200, json: view({ phase: 'incomplete', incomplete: true, incomplete_reason: 'cancelled',
    totals: { ...totals(2, 5, 0, 3), incomplete: 3 }, current: { ...report().current, totals: totals(2, 5, 0, 3) },
    failures: [row('Who checks it?', 'answer or criteria requires an independent judge'), row('Was it closed?', 'evaluation was closed before this attempt started'),
      row('Was it asked?', 'scheduled case has no result')], failures_hidden: 0, regressions: [], gates: { ...report().gates, complete: false } }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const notGraded = page.getByRole('region', { name: 'Questions that were not graded', exact: true });
  await expect(notGraded.getByText('No checker was available for this answer.', { exact: true })).toBeVisible();
  await expect(notGraded.getByText('The self-test ended before this question was asked.', { exact: true })).toBeVisible();
  await expect(notGraded.getByText('This question was not asked.', { exact: true })).toBeVisible();
  for (const word of ['independent judge', 'evaluation was closed', 'scheduled case', 'The agent answered'])
    await expect(notGraded).not.toContainText(word);
  await expect(notGraded.getByText('The answer was not kept for this test.', { exact: true })).toHaveCount(3);
});


// Final pass round 7: a case the checker did not judge showed two stacked bullets ("... (no valid verdict) ..." and "... (its account or
// key) ..."), eleven more said "not judged: the model provider refused an earlier judge request ...", in English inside a Persian page,
// and the section's intro blamed a spending limit. One plain sentence per case now, the most specific cause, and a neutral intro.
for (const lang of ['en', 'fa'] as const) {
  test(`a case the checker did not judge says one plain sentence, the most specific cause, with a neutral intro (${lang})`, async ({ page }) => {
    await page.addInitScript(value => localStorage.setItem('agentogami_studio_language', value), lang);
    const noVerdict = 'the automatic checker could not judge this answer (no valid verdict); run the self-test again';
    const closed = "the model provider refused the judge's access (its account or key), so the request was not sent again; the case stays unjudged";
    const earlier = 'not judged: the model provider refused an earlier judge request of this self-test, so the judge was not asked again; this is not a fault of the agent';
    const fault = "the judge's model request had a temporary fault at the model provider; this is not a fault of the agent";
    const row = (name: string, why: string[]) => failure(name, { result: 'indeterminate', incomplete: true, answer: 'An answer', why, expected: [] });
    await fixture(page, () => ({ status: 200, json: view({ phase: 'incomplete', incomplete: true, incomplete_reason: 'judge_refused',
      totals: { ...totals(6, 10, 0, 4), incomplete: 4 }, current: { ...report().current, totals: totals(6, 10, 0, 4) },
      failures: [row('First declined?', [noVerdict, closed]), row('Asked later?', [earlier]), row('Asked again later?', [earlier]),
        row('Fault?', [noVerdict, fault])], failures_hidden: 0, regressions: [], gates: { ...report().gates, complete: false } }) }));
    await page.goto(`/workspaces/${wid}/agent/quality`);
    const notGraded = page.getByRole('region', { name: 'Questions that were not graded', exact: true });
    const reasons = notGraded.locator('li.quality-failure');
    await expect(reasons).toHaveCount(4);
    for (const index of [0, 1, 2, 3]) await expect(reasons.nth(index).locator('ul li')).toHaveCount(1);
    const words = lang === 'en' ? [
      "The checker's model provider declined the request, so this answer was not checked. This is not a fault of the agent.",
      "The checker's model provider declined an earlier request of this self-test, so this answer was not checked. This is not a fault of the agent.",
      "The checker's model provider had a temporary fault, so this answer was not checked. Run the self-test again.",
      "These questions got no verdict, so they say nothing about the agent's answers. The reason is under each question. Run the test again to grade them."]
      : ['سرویس مدلِ بررسی‌کننده درخواست را نپذیرفت، پس این پاسخ بررسی نشد. این خطای دستیار نیست.',
        'سرویس مدلِ بررسی‌کننده یک درخواست قبلی این خودآزمایی را نپذیرفت، پس این پاسخ بررسی نشد. این خطای دستیار نیست.',
        'سرویس مدلِ بررسی‌کننده خطای موقتی داشت، پس این پاسخ بررسی نشد. خودآزمایی را دوباره اجرا کنید.',
        'این پرسش‌ها نتیجه‌ای نگرفتند، پس چیزی دربارهٔ پاسخ‌های دستیار نمی‌گویند. دلیل زیر هر پرسش آمده است. برای ارزیابی آن‌ها آزمایش را دوباره اجرا کنید.'];
    await expect(reasons.nth(0).locator('ul li')).toHaveText(words[0]);
    await expect(reasons.nth(1).locator('ul li')).toHaveText(words[1]);
    await expect(reasons.nth(3).locator('ul li')).toHaveText(words[2]);
    await expect(notGraded.locator(':scope > p').first()).toHaveText(words[3]);
    for (const word of ['no valid verdict', 'account or key', 'not judged', 'spending limit', 'model provider refused'])
      await expect(notGraded).not.toContainText(word);
  });
}

// Final pass round 7: "6 of 11 graded test questions passed, and 1 were not graded." One is singular in English; Persian reads the same
test('one question not graded is singular in the graded count sentence', async ({ page }) => {
  await fixture(page, () => ({ status: 200, json: view({ phase: 'incomplete', incomplete: true, incomplete_reason: 'payment_needed',
    totals: { ...totals(6, 12, 5, 1), incomplete: 1 }, current: { ...report().current, totals: totals(6, 12, 5, 1) },
    failures: [failure('Not graded?', { result: 'indeterminate', incomplete: true, answer: null, why: ['scheduled case has no result'] })],
    failures_hidden: 0, regressions: [], gates: { ...report().gates, complete: false } }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByText(/so 1 test was not graded\./)).toBeVisible();
  await expect(page.getByText(/1 tests were not graded/)).toHaveCount(0);
});

// Joint pass: on an agent whose self-test graded none of its answers, "Questions that did not pass" said "Every graded question passed."
// (English and Persian). With nothing graded no question passed: the section says so instead.
for (const lang of ['en', 'fa'] as const) {
  test(`with no question graded, the section of the questions that did not pass never says every graded question passed (${lang})`, async ({ page }) => {
    await page.addInitScript(value => localStorage.setItem('agentogami_studio_language', value), lang);
    const row = (name: string) => failure(name, { result: 'indeterminate', answer: 'An answer', why: ['the automatic checker could not judge this answer (no valid verdict); run the self-test again'], expected: [] });
    await fixture(page, () => ({ status: 200, json: view({ phase: 'incomplete', incomplete: true, incomplete_reason: 'judge_refused',
      totals: totals(0, 2, 0, 2), current: { ...report().current, totals: totals(0, 2, 0, 2) },
      failures: [row('Open on Saturday?'), row('Price of a key?')], failures_hidden: 0, regressions: [], gates: { ...report().gates, complete: false } }) }));
    await page.goto(`/workspaces/${wid}/agent/quality`);
    const section = page.getByRole('region', { name: 'Questions that did not pass', exact: true });
    await expect(section.locator('p')).toHaveText(lang === 'en' ? 'No question was graded, so none passed or failed.' : 'هیچ پرسشی ارزیابی نشد، پس هیچ‌کدام قبول یا رد نشد.');
    await expect(section).not.toContainText(lang === 'en' ? 'Every graded question passed.' : 'همهٔ پرسش‌های ارزیابی‌شده قبول شدند');
  });
}

test('with some questions graded and none failed, the section still says every graded question passed', async ({ page }) => {
  const row = failure('Price of a key?', { result: 'indeterminate', answer: 'An answer', why: ['the automatic checker could not judge this answer (no valid verdict); run the self-test again'], expected: [] });
  await fixture(page, () => ({ status: 200, json: view({ totals: totals(3, 4, 0, 1), current: { ...report().current, totals: totals(3, 4, 0, 1) },
    failures: [row], failures_hidden: 0, regressions: [] }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByRole('region', { name: 'Questions that did not pass', exact: true }).locator('p')).toHaveText('Every graded question passed.');
});

// Joint pass: in Persian the check of a request (English, quoted) ran inside the Persian sentence and broke across its lines in mixed
// directions. The check is set on its own line with its own direction.
test('the check of a request is its own block with its own direction, inside a Persian report', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  const quote = 'open Monday to Friday, 9:00 to 17:00';
  const criterion = `The answer does what the client's own words ask, in the part this test is about: "${quote}"`;
  await fixture(page, () => ({ status: 200, json: view({ client_requests: [{ id: 'case-cr', name: 'When are you open?', quote, outcome: 'undecided', criterion, request_own: false }],
    gates: { ...report().gates, regressions: true, client_requests: false, eligible: false }, regressions: [] }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const check = page.locator('.quality-requests .request-check');
  await expect(check).toHaveText(criterion);
  await expect(check).toHaveAttribute('dir', 'auto');
  expect(await check.evaluate(element => getComputedStyle(element).display)).toBe('block');
});

// Joint pass: a stopped agent whose self-test recorded no spend said "Runs every question again. The last run cost $0.00." The run's cost
// is summed from what each case recorded; a case that recorded nothing counts nothing, so a zero is no price. No sentence about it then.
test('"Run the self-test again" names the last run\'s cost only when it recorded one', async ({ page }) => {
  let settled = 0;
  await fixture(page, () => ({ status: 200, json: view({ current: { ...report().current, cost: { settled, held: 0, currency: 'USD' } } }) }));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const note = page.locator('.quality-rerun-note');
  await expect(note).toHaveText('Runs every question again.');
  settled = 160_000;
  await page.reload();
  await expect(note).toHaveText('Runs every question again. The last run cost $0.16.');
});

// Joint pass, builder walk: the Tests panel said the agent "has not been tested yet" while Advanced > Tests showed the results of an
// earlier version without saying so. The report card says, in one sentence, when its results are of an earlier version than the current one.
for (const lang of ['en', 'fa'] as const) {
  test(`a report of an earlier version says so in one sentence (${lang})`, async ({ page }) => {
    await page.addInitScript(value => localStorage.setItem('agentogami_studio_language', value), lang);
    const now = 'b'.repeat(64), before = 'a'.repeat(64);
    let tested = before;
    await fixture(page, () => ({ status: 200, json: view({ current: { ...report().current, version: tested }, baseline: null }) }));
    await page.route(url => url.pathname === `/api/workspaces/${wid}/designer/review`, route => route.fulfill({ json: { ...reviewCard(null),
      spec: { client_id: 'c1', name: 'orders', version: now, spec_hash: now } } }));
    await page.goto(`/workspaces/${wid}/agent/quality`);
    const card = page.getByRole('region', { name: 'Latest report card', exact: true });
    const sentence = lang === 'en' ? 'These results are from an earlier version, not the current one.' : 'این نتیجه‌ها مربوط به نسخهٔ قبلی است، نه نسخهٔ فعلی.';
    await expect(card.getByText(sentence, { exact: true })).toBeVisible();
    tested = now;
    await page.reload();
    await expect(card.getByRole('heading').first()).toBeVisible();
    await expect(card.getByText(sentence, { exact: true })).toHaveCount(0);
  });
}

// Joint pass, live run (a shoe repair shop, 14 of 15 passed): the report card's badge said "Everything passed" above the one question that
// did not pass (the badge read the gate, which accepts 14 of 15), and "Why it did not pass" showed the grader's raw lines with their
// `passed:` / `failed:` prefixes and the `confirmed: 0 of 2 trials passed` line. The badge says "Everything passed" only when every question
// passed; each reason reads as the reason, in its own direction on a Persian page.
for (const lang of ['en', 'fa'] as const) {
  test(`a report with one question failed never says everything passed, and the reasons read without the grader's prefixes (${lang})`, async ({ page }) => {
    await page.addInitScript(value => localStorage.setItem('agentogami_studio_language', value), lang);
    const hours = failure('What are your opening hours?', { why: [
      'passed: "\\"We are open Monday to Friday.\\" gives the hours. The verdict is passed."',
      'failed: "\\"Call us for holidays.\\" adds more than the weekday hours. The verdict is failed."',
      'confirmed: 0 of 2 trials passed'], expected: [] });
    await fixture(page, () => ({ status: 200, json: view({ totals: totals(14, 15, 1), current: { ...report().current, totals: totals(14, 15, 1) },
      failures: [hours], failures_hidden: 0, regressions: [], gates: { ...report().gates, regressions: true, eligible: true } }) }));
    await page.goto(`/workspaces/${wid}/agent/quality`);
    const card = page.getByRole('region', { name: 'Latest report card', exact: true });
    await expect(card.locator('.ui-badge').first()).toHaveText(lang === 'fa' ? 'چیزهایی برای بهتر شدن' : 'Things to improve');
    await expect(page.getByText(lang === 'fa' ? 'همه قبول شد' : 'Everything passed', { exact: true })).toHaveCount(0);
    const reasons = page.locator('.quality-failure').filter({ hasText: 'What are your opening hours?' }).locator('li');
    await expect(reasons).toHaveText(['"We are open Monday to Friday." gives the hours. The verdict is passed.',
      '"Call us for holidays." adds more than the weekday hours. The verdict is failed.',
      lang === 'fa' ? '۰ از ۲ تلاش قبول شد.' : '0 of 2 tries passed.']);
    for (const index of [0, 1, 2]) await expect(reasons.nth(index)).toHaveAttribute('dir', 'auto');
  });
}
