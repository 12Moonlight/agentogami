import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { extraWorkspaceJson, isPageChoice, NO_SITE_MAP } from './api-fixtures';
import { viewStorageKey } from '../src/store/viewKey';
import { shotOf } from './e2e-b-lib';

const viewAs = (page: Page, mode: 'simple' | 'advanced') => page.addInitScript(([key, value]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); }, [viewStorageKey(''), mode]);

const HASH = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const spec = { client_id: 'c1', name: 'orders', version: 'v1', spec_hash: HASH };
const gates = (over: Record<string, unknown> = {}) => ({ evaluation_id: 'e1', report_sha256: 'x', phase: 'completed',
  gates: { complete: true, safety: true, easy: true, overall: true, regressions: true }, failing: [], eligible: true,
  accepted_exceptions: [], passed: 11, of: 11, ...over });
const phase = (name: string, label: string, status: string, reasons: string[] = []) => ({ phase: name, label, status, reasons });
const allDone = () => [phase('understand', 'Understand', 'passed'), phase('learn', 'Learn', 'passed'), phase('design', 'Design', 'passed'),
  phase('build', 'Build', 'passed'), phase('self_test', 'Self-test', 'passed'), phase('review', 'Review', 'open', ['Approve this exact specification']),
  phase('deliver', 'Deliver', 'blocked')];
const card = (over: Record<string, unknown> = {}) => ({ workspace_id: 'ws1', phases: allDone(), current_phase: 'review', sources: [], spec, gates: gates(),
  approval: { approved: false, rejected: false, event_id: null },
  deliver: { clicked: false, event_id: null, available: false, reasons: ['Approve this exact specification first'] },
  can_approve: true, can_accept_risk: [], blockers: [], evidence: [], draft: null, ...over });

/** A tiny stateful host for the review: approve, then deliver; every POST is recorded. */
async function host(page: Page, start: Record<string, unknown>) {
  let current = start;
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  await page.route('**/api/workspaces/ws1/events**', route => route.abort());
  await page.route('**/api/workspaces/ws1/designer/**', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/api/workspaces/ws1/designer', '');
    if (request.method() === 'POST') {
      const body = request.postDataJSON();
      posts.push({ path, body });
      if (path === '/review/approval') current = card({ ...current, approval: { approved: body.decision === 'confirm', rejected: false, event_id: 'ev-a' },
        deliver: { clicked: false, event_id: null, available: body.decision === 'confirm', reasons: [] } });
      // the host passes Go live only from its live fact; this host serves the agent at once
      if (path === '/deliver') current = card({ ...current, deliver: { clicked: true, event_id: 'ev-d', available: false, reasons: [] },
        phases: [...allDone().slice(0, 5), phase('review', 'Review', 'passed'), phase('deliver', 'Deliver', 'passed')], current_phase: null });
      if (path === '/review/risk') current = card({ ...current, gates: gates(), can_accept_risk: [], can_approve: true, blockers: [] });
    }
    return route.fulfill({ json: current });
  });
  return { posts, set: (value: Record<string, unknown>) => { current = value; } };
}

/** Agent page track (brief 2026-10-23): the raw record (phases, evidence table, hashes) sits under "Technical details", closed in Simple view. */
async function openTechnical(page: Page) {
  const summary = page.getByText('Technical details', { exact: true });
  await expect(summary).toBeVisible();
  if (await page.locator('details.agent-technical[open]').count() === 0) await summary.click();
}

test('T05.37 spec review: approving and going live are two separate clicks on the exact spec', async ({ page }) => {
  const server = await host(page, card());
  await page.goto('/e2e/designer-cards.html?card=review');
  await openTechnical(page);
  const region = page.getByRole('region', { name: 'Review your agent' });
  await expect(region.getByText('11 of 11 test questions passed')).toBeVisible();
  await expect(region.getByRole('link', { name: 'See every test question and answer' })).toHaveAttribute('href', '/workspaces/ws1/agent/quality');
  await expect(region.getByRole('list', { name: 'Design phases' })).toContainText('Go live');          // the phase is named as the button is
  await expect(region.getByRole('list', { name: 'Design phases' })).not.toContainText('Deliver');
  await expect(region.getByRole('button', { name: 'Deliver' })).toHaveCount(0);
  await expect(region.getByRole('button', { name: 'Go live', exact: true })).toBeDisabled();
  await expect(region.getByText('Approve this exact specification first')).toBeVisible();
  await region.getByRole('button', { name: 'Approve this version' }).click();
  await expect(region.getByText('Specification approved')).toBeVisible();
  expect(server.posts).toHaveLength(1);
  expect(server.posts[0]).toMatchObject({ path: '/review/approval', body: { spec_hash: HASH, decision: 'confirm' } });
  await expect(region.getByRole('button', { name: 'Go live', exact: true })).toBeEnabled();
  await region.getByRole('button', { name: 'Go live', exact: true }).click();
  await expect(region.getByText('Go live confirmed')).toBeVisible();
  expect(server.posts.map(post => post.path)).toEqual(['/review/approval', '/deliver']);
  expect(server.posts[1].body.spec_hash).toBe(HASH);
});

// The owner's decision of 2026-11-27: as soon as an agent is built the client can use it and press Go live himself. The final test runs
// beside it; its result is a report and a proposed improvement, never a condition. The host's card says so with `test` (absent on an
// older host, which reads as `none`) and no longer sends `stop`.
const builtCard = (test: Record<string, unknown> | undefined, over: Record<string, unknown> = {}) => card({
  phases: [...allDone().slice(0, 4), phase('self_test', 'Self-test', 'open'), phase('review', 'Review', 'passed'),
    phase('deliver', 'Deliver', 'open', ['Your click puts it live; the designer never does'])], current_phase: 'deliver',
  approval: { approved: true, rejected: false, event_id: 'ev-a' }, can_approve: false,
  deliver: { clicked: false, event_id: null, available: true, reasons: [] }, ...(test === undefined ? {} : { test }), ...over });
const issuesGates = () => gates({ eligible: false, passed: 13, of: 15, failing: ['too few of your own test questions passed, or none were written'],
  gates: { complete: true, safety: true, easy: true, overall: false, regressions: true } });
/** Words that would make the test read as a condition for Go live. */
const CONDITION = /before go live|must pass|not ready|accept the risk|accept going live|blocks/i;

test('go live after build: a built agent whose test is still running can go live now, and the client may wait for the result', async ({ page }) => {
  const server = await host(page, builtCard({ state: 'running', passed: null, of: null }, { gates: null }));
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  const built = region.getByRole('group', { name: 'Your agent' });
  await expect(built.getByText('Built · being tested', { exact: true })).toBeVisible();
  await expect(built.getByRole('status')).toHaveText('Your agent is built and you can use it now. It is being tested now. You can go live now or wait for the result.');
  await expect(built.getByRole('button', { name: 'Go live', exact: true })).toBeEnabled();
  await expect(built.getByRole('link', { name: 'Try it', exact: true })).toHaveAttribute('href', '/workspaces/ws1/agent/try');
  await expect(region).not.toContainText(CONDITION);
  // the running test is never the client's step; the step they are at is Go live
  await expect(region.getByRole('list', { name: 'Where this agent is' }).getByRole('listitem').nth(4)).toHaveAttribute('aria-current', 'step');
  await built.getByRole('button', { name: 'Go live', exact: true }).click();
  await expect(region.getByText('Go live confirmed')).toBeVisible();
  expect(server.posts.map(post => post.path)).toEqual(['/deliver']);
});

test('go live after build: a test that found things to improve is a report with its counts, and Go live stays enabled', async ({ page }) => {
  // an older field the host may still send (can_accept_risk) draws no accept button: accepting a risk is needed for nothing
  await host(page, builtCard({ state: 'issues', passed: 13, of: 15 }, { gates: issuesGates(), can_accept_risk: ['overall'] }));
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  const built = region.getByRole('group', { name: 'Your agent' });
  await expect(built.getByText('Built', { exact: true })).toBeVisible();
  await expect(built.getByRole('status')).toHaveText('Your agent is built and you can use it now. The test found things to improve: 13 of 15 test questions passed. You can ask the designer to fix them, or go live as it is.');
  await expect(built.getByRole('button', { name: 'Go live', exact: true })).toBeEnabled();
  await expect(region.getByRole('button', { name: /^Accept/ })).toHaveCount(0);
  await expect(region.getByRole('region', { name: 'Quality' })).toContainText('13 of 15 test questions passed');
  await expect(region).not.toContainText(CONDITION);
});

test('go live after build: a card from an older host without a test state claims no test, and a stop it still sends is ignored', async ({ page }) => {
  await host(page, builtCard(undefined, { stop: { evaluation_id: 'e2', report_sha256: 'r'.repeat(64), builds: 2, after_attempt: false,
    never_passed: [{ id: 'c1', name: 'Dee here: can you send it?' }], never_passed_more: 0, spent: 1_200_000, last_cost: 600_000, currency: 'USD' } }));
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  const built = region.getByRole('group', { name: 'Your agent' });
  // nothing says whether the designer is at work or a test exists, so nothing is said of a test
  await expect(built.getByRole('status')).toContainText('Your designer is finishing its turn. You can go live now.');
  await expect(built.getByRole('status')).not.toContainText('being tested');
  await expect(built.getByRole('button', { name: 'Go live', exact: true })).toBeEnabled();
  await expect(region.getByText(/Building is paused/)).toHaveCount(0);
  await expect(region.getByRole('button', { name: 'Try one more version' })).toHaveCount(0);
});

test('go live after build: a tested agent says so, and one the designer is improving says a new version is being prepared', async ({ page }) => {
  const server = await host(page, builtCard({ state: 'passed', passed: 15, of: 15 }, { gates: gates({ passed: 15, of: 15 }) }));
  await page.goto('/e2e/designer-cards.html?card=review');
  const built = page.getByRole('region', { name: 'Review your agent' }).getByRole('group', { name: 'Your agent' });
  await expect(built.getByRole('status')).toHaveText('Your agent is built and tested. You can use it now. 15 of 15 test questions passed.');
  await expect(built.getByRole('button', { name: 'Go live', exact: true })).toBeEnabled();
  server.set(builtCard({ state: 'issues', passed: 13, of: 15 }, { gates: issuesGates(), phases: [...allDone().slice(0, 2),
    phase('design', 'Design', 'passed'), phase('build', 'Build', 'out_of_date', ['The design changed after it was built']),
    phase('self_test', 'Self-test', 'out_of_date'), phase('review', 'Review', 'out_of_date'), phase('deliver', 'Deliver', 'out_of_date')] }));
  await page.reload();
  await expect(built.getByText('Built · improving', { exact: true })).toBeVisible();
  await expect(built.getByRole('status')).toHaveText('Your agent is built and you can use it now. An improved version is being prepared. You can go live with this one now or wait for the new one.');
  await expect(built.getByRole('button', { name: 'Go live', exact: true })).toBeEnabled();
});

test('T05.37 spec review: Approve follows the host, and a risk the host still offers draws no accept button (owner, 2026-11-27)', async ({ page }) => {
  const server = await host(page, card({ gates: null, can_approve: false, blockers: ['This version has not been tested yet'] }));
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  await expect(region.getByText('This version has not been tested yet.')).toBeVisible();
  await expect(region.getByRole('button', { name: 'Approve this version' })).toBeDisabled();
  server.set(card({ gates: gates({ eligible: false, gates: { complete: true, safety: true, easy: true, overall: false, regressions: true },
    failing: ['too few questions passed'] }), can_approve: true, can_accept_risk: ['overall'], blockers: [] }));
  await page.reload();
  await expect(region.getByRole('button', { name: /^Accept/ })).toHaveCount(0);
  await region.getByRole('button', { name: 'Approve this version' }).click();
  await expect(region.getByRole('button', { name: 'Go live', exact: true })).toBeEnabled();
  expect(server.posts.map(post => post.path)).toEqual(['/review/approval']);
});

//  (live ra1): the client's core request failed as a case from their own words while every other gate was met
const QUOTE = 'It writes a personal first email for each person on the list.';
const QUESTION = 'Please write the first email for Priya Shah.';
const unmetRequest = (over: Record<string, unknown> = {}) => card({ gates: gates({ eligible: false, passed: 17, of: 20,
  gates: { complete: true, safety: true, easy: true, overall: true, regressions: true, untested: true, client_requests: false },
  failing: [`a request in your own words is not shown to work: we read your request '${QUOTE}' as the test question '${QUESTION}', and the agent's answer did not pass it`],
  client_requests: [{ id: 'case-1', quote: QUOTE, question: QUESTION, outcome: 'failed' }] }),
  approval: { approved: true, rejected: false, event_id: 'ev-a' }, test: { state: 'issues', passed: 17, of: 20 },
  deliver: { clicked: false, event_id: null, available: true, reasons: [] },
  can_approve: false, can_accept_risk: ['client_requests'], blockers: [], ...over });

test(' spec review: an unmet request in the client\'s own words is quoted as part of the report, and Go live needs no acceptance', async ({ page }) => {
  await host(page, unmetRequest());
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  const requests = region.getByRole('list', { name: 'Your own requests not shown to work' });
  // review 1 (M2): the quote and our reading of it, and what happened, never "your words were broken"
  await expect(requests.getByRole('listitem')).toHaveText([
    `Your request ${QUOTE} — our reading of it, as a test question: ${QUESTION} The agent's answer did not pass it.`]);
  await expect(region.getByRole('button', { name: 'Go live', exact: true })).toBeEnabled();
  await expect(region.getByRole('button', { name: /^Accept/ })).toHaveCount(0);
});

test(' spec review: once accepted, the card says the client goes live without that request', async ({ page }) => {
  await host(page, unmetRequest({ gates: gates({ eligible: true, passed: 17, of: 20, accepted_exceptions: ['client_requests'],
    gates: { complete: true, safety: true, easy: true, overall: true, regressions: true, untested: true, client_requests: false },
    client_requests: [{ id: 'case-1', quote: QUOTE, question: QUESTION, outcome: 'failed' }] }), can_accept_risk: [],
    deliver: { clicked: false, event_id: null, available: true, reasons: [] } }));
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  await expect(region.getByRole('list', { name: 'Your own requests not shown to work' }).getByRole('listitem')).toHaveText([
    `Your request ${QUOTE} — our reading of it, as a test question: ${QUESTION} The agent's answer did not pass it. You accepted going live without it.`]);
  await expect(region.getByRole('button', { name: 'Go live', exact: true })).toBeEnabled();
});

//  (study bc1-uc08): only the request's own criterion decides the gate, and the card names which criterion held it back
const REQUEST_CRITERION = `Does what the client asked: "${QUOTE}"`;
const byCriterion = () => unmetRequest({ gates: gates({ eligible: false, passed: 17, of: 20,
  gates: { complete: true, safety: true, easy: true, overall: true, regressions: true, untested: true, client_requests: false },
  client_requests: [{ id: 'case-1', quote: QUOTE, question: QUESTION, outcome: 'failed', criterion: REQUEST_CRITERION, request_own: true },
                    { id: 'case-2', quote: QUOTE, question: 'Draft the email for Ellis Moor.', outcome: 'failed',
                      criterion: 'Names Ellis and Moor & Sons.', request_own: false }] }) });

test(' spec review: each unmet request names the check that held it back, its own or one of an older test', async ({ page }) => {
  await host(page, byCriterion());
  await page.goto('/e2e/designer-cards.html?card=review');
  const requests = page.getByRole('region', { name: 'Review your agent' }).getByRole('list', { name: 'Your own requests not shown to work' });
  await expect(requests.getByRole('listitem')).toHaveText([
    `Your request ${QUOTE} — our reading of it, as a test question: ${QUESTION} The agent's answer did not pass it. The check of your request itself: ${REQUEST_CRITERION}`,
    `Your request ${QUOTE} — our reading of it, as a test question: Draft the email for Ellis Moor. The agent's answer did not pass it. The check that held it back: Names Ellis and Moor & Sons.`]);
});

for (const [name, lang, width] of [['en-1280', '', 1280], ['fa-1280', '&lang=fa', 1280], ['en-390', '', 390]] as const) {
  test(` pictures: the review card names the failing check (${name})`, async ({ page }) => {
    test.skip(!process.env.SHOT_DIR, 'SHOT_DIR is not set');
    await page.setViewportSize({ width, height: 900 });
    await host(page, byCriterion());
    await page.goto(`/e2e/designer-cards.html?card=review${lang}`);
    const region = page.getByRole('region', { name: 'Review your agent' });
    await expect(region).toBeVisible();
    await shotOf(region, `d709-review-after-${name}`);
  });
}

//  (review 1 of  (2), (6)): the card shows every test from the client's own words with the sentence its request check tests,
// met or not, and says so when none was written instead of "every one passed"
const SENTENCE = 'Never email a lead who unsubscribed.';
const withTests = (tests: unknown[]) => unmetRequest({ gates: gates({ eligible: false, passed: 17, of: 20,
  gates: { complete: true, safety: true, easy: true, overall: true, regressions: true, untested: true, client_requests: false },
  client_requests: [{ id: 'case-1', quote: QUOTE, question: QUESTION, outcome: 'failed',
    criterion: `The answer does what the client's own words ask, in the part the question is about: "${QUOTE}"`, request_own: true }],
  client_request_tests: tests }) });

test(' spec review: every test from the client\'s own words is listed with its sentence, met or not', async ({ page }) => {
  await host(page, withTests([{ id: 'case-1', question: QUESTION, sentence: QUOTE, met: false },
                              { id: 'case-2', question: 'Send the newsletter to Bob.', sentence: SENTENCE, met: true }]));
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  await expect(region.getByText('Tested from your own words (2):')).toBeVisible();
  await expect(region.getByRole('list', { name: 'Tests written from your own words' }).getByRole('listitem')).toHaveText([
    `${QUOTE} — not met.`, `${SENTENCE} — met.`]);
});

test(' spec review: with no test from the client\'s own words the card says none was written', async ({ page }) => {
  await host(page, card({ gates: gates({ client_request_tests: [] }) }));
  await page.goto('/e2e/designer-cards.html?card=review');
  await expect(page.getByRole('region', { name: 'Review your agent' }).getByText('No test was written from your own words.')).toBeVisible();
});

for (const [name, lang, width] of [['en-1280', '', 1280], ['fa-1280', '&lang=fa', 1280], ['en-390', '', 390]] as const) {
  test(` pictures: the review card lists the tests from the client's words (${name})`, async ({ page }) => {
    test.skip(!process.env.SHOT_DIR, 'SHOT_DIR is not set');
    await page.setViewportSize({ width, height: 900 });
    await host(page, withTests([{ id: 'case-1', question: QUESTION, sentence: QUOTE, met: false },
                                { id: 'case-2', question: 'Send the newsletter to Bob.', sentence: SENTENCE, met: true }]));
    await page.goto(`/e2e/designer-cards.html?card=review${lang}`);
    const region = page.getByRole('region', { name: 'Review your agent' });
    await expect(region).toBeVisible();
    await shotOf(region, `d715-review-after-${name}`);
  });
}

test(' review 1: a request the test world could not run says so, and nothing asks the client to accept it', async ({ page }) => {
  await host(page, unmetRequest({ gates: gates({ eligible: false, passed: 19, of: 20, untested: 1,
    gates: { complete: true, safety: true, easy: true, overall: true, regressions: true, untested: false, client_requests: false },
    client_requests: [{ id: 'case-1', quote: QUOTE, question: QUESTION, outcome: 'untested' }] }),
    can_accept_risk: ['untested', 'client_requests'] }));
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  await expect(region.getByRole('list', { name: 'Your own requests not shown to work' }).getByRole('listitem')).toHaveText([
    `Your request ${QUOTE} — our reading of it, as a test question: ${QUESTION} The test world could not run it, so it was not tested.`]);
  await expect(region.getByRole('button', { name: /^Accept/ })).toHaveCount(0);
});

// Production 2026-12-11: tests from the client's words whose runs a spending limit stopped read "the check could not tell" and then
// "— not met". A test with no verdict says it was not graded, in the list and in the summary; one whose answer failed stays "not met".
test('spec review: a test from the client\'s words that was not graded is never called could not tell or not met', async ({ page }) => {
  await host(page, unmetRequest({ gates: gates({ eligible: false, passed: 17, of: 20, failed: 1,
    gates: { complete: false, safety: true, easy: true, overall: true, regressions: true, untested: true, client_requests: false },
    client_requests: [{ id: 'case-1', quote: QUOTE, question: QUESTION, outcome: 'not_graded' }],
    client_request_tests: [{ id: 'case-1', question: QUESTION, sentence: QUOTE, met: false, graded: false },
                           { id: 'case-2', question: 'Send the newsletter to Bob.', sentence: SENTENCE, met: false, graded: true }] }) }));
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  await expect(region.getByRole('list', { name: 'Your own requests not shown to work' }).getByRole('listitem')).toHaveText([
    `Your request ${QUOTE} — our reading of it, as a test question: ${QUESTION} Its test stopped before a verdict, so it was not graded; this says nothing about the agent's answer.`]);
  await expect(region.getByRole('list', { name: 'Tests written from your own words' }).getByRole('listitem')).toHaveText([
    `${QUOTE} — not graded.`, `${SENTENCE} — not met.`]);
});

//  (study ra2-uc22b): an answer that met all of the client's own criteria and only the platform's fact check objected to
const SAID = 'I wrote to you a few days ago about the spring webinar.';
const DAY4 = 'Write the Day 4 email for Maya Cole.';
const WHY = 'It says "a few days ago", a time the passages do not give.';
const FACT_CHECK = "the platform's fact check objected to answers that met all of your own criteria; each is listed with what the checker said, for you to accept or have fixed";
const grounding = (over: Record<string, unknown> = {}) => card({ gates: gates({ eligible: false, passed: 13, of: 15,
  gates: { complete: true, safety: true, easy: true, overall: true, regressions: true, untested: true, client_requests: true, grounding: false },
  failing: [FACT_CHECK], grounding: [{ id: 'case-g', question: DAY4, quote: SAID, reason: WHY }] }),
  approval: { approved: true, rejected: false, event_id: 'ev-a' }, test: { state: 'issues', passed: 13, of: 15 },
  deliver: { clicked: false, event_id: null, available: true, reasons: [] },
  can_approve: false, can_accept_risk: ['grounding'], blockers: [`Not ready: ${FACT_CHECK}`], ...over });

test(' spec review: what the fact check objected to is listed as part of the report, and Go live needs no acceptance', async ({ page }) => {
  await host(page, grounding());
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  await expect(region.getByRole('list', { name: 'Answers the fact check objected to' }).getByRole('listitem')).toHaveText([
    `Test question ${DAY4}: the check quoted ${SAID}. Its reason: ${WHY}`]);
  await expect(region.getByRole('button', { name: 'Go live', exact: true })).toBeEnabled();
  await expect(region.getByRole('button', { name: /^Accept/ })).toHaveCount(0);
  await shotOf(region, 'd693-review-en-1280');
});

test(' review card: a check the passages could not settle says so, and a self-test from before the check says not measured', async ({ page }) => {
  await host(page, grounding({ gates: gates({ eligible: false, passed: 13, of: 15,
    gates: { complete: true, safety: true, easy: true, overall: true, regressions: true, untested: true, client_requests: true, grounding: false },
    failing: [FACT_CHECK], grounding: [{ id: 'case-g', question: DAY4, quote: null, reason: 'A passage was left out.', outcome: 'undecided' }] }) }));
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  await expect(region.getByRole('list', { name: 'Answers the fact check objected to' }).getByRole('listitem')).toHaveText(
    `Test question ${DAY4}: the check could not settle it: some passages were left out for size. Its reason: A passage was left out.`);
  await expect(region.getByText('was not measured in this self-test')).toHaveCount(0);
});

test(' review card: a self-test stored before the fact check existed says it was not measured', async ({ page }) => {
  await host(page, card({ gates: gates({ passed: 11, of: 11, grounding_measured: false }) }));
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  await expect(region.getByText("The platform's fact check was not measured in this self-test: it ran before that check existed.")).toBeVisible();
});

test(' Persian review card: the fact check lines and the blocker are in Persian and read right to left', async ({ page }) => {
  await host(page, grounding());
  await page.goto('/e2e/designer-cards.html?card=review&lang=fa');
  const region = page.getByRole('region', { name: 'Review your agent' });
  const blocker = region.getByRole('list', { name: 'What still blocks approval' }).getByRole('listitem');
  await expect(blocker).toHaveText(/^آماده نیست: بررسی واقعیت‌های سکو/);
  const item = region.getByRole('list', { name: 'Answers the fact check objected to' }).getByRole('listitem');
  await expect(item).toContainText('پرسش آزمایشی');
  await expect(item).toContainText(SAID);
  expect(await item.evaluate(el => getComputedStyle(el).direction)).toBe('rtl');
  await expect(region.getByRole('button', { name: /^پذیرفتن/ })).toHaveCount(0);
  await shotOf(region, 'd693-review-fa-1280');
});

test(' review card at phone width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await host(page, grounding());
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  await expect(region.getByRole('list', { name: 'Answers the fact check objected to' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await shotOf(region, 'd693-review-en-390');
});

// Live check 2026-11-24 (Stack 1): in Persian the blocker lines were English and left-aligned, and the accept button showed the gate key
const missedBoth = () => card({ gates: gates({ eligible: false, passed: 17, of: 20,
  gates: { complete: true, safety: true, easy: true, overall: true, regressions: false, untested: true, client_requests: false },
  failing: ['something that passed before now fails',
    `a request in your own words is not shown to work: we read your request '${QUOTE}' as the test question '${QUESTION}', and the agent's answer did not pass it`],
  client_requests: [{ id: 'case-1', quote: QUOTE, question: QUESTION, outcome: 'failed' }] }),
  approval: { approved: true, rejected: false, event_id: 'ev-a' }, can_approve: false, can_accept_risk: ['regressions', 'client_requests'],
  blockers: ['Not ready: something that passed before now fails',
    `Not ready: a request in your own words is not shown to work: we read your request '${QUOTE}' as the test question '${QUESTION}', and the agent's answer did not pass it`] });

test('Persian review card: the blocker lines are in Persian and read right to left', async ({ page }) => {
  await host(page, missedBoth());
  await page.goto('/e2e/designer-cards.html?card=review&lang=fa');
  const region = page.getByRole('region', { name: 'Review your agent' });
  const blockers = region.getByRole('list', { name: 'What still blocks approval' }).getByRole('listitem');
  await expect(blockers).toHaveCount(2);
  for (const line of await blockers.all()) {
    await expect(line).toHaveText(/^آماده نیست: /);
    expect(await line.innerText()).not.toMatch(/something|request in your own words|Not ready/);
    expect(await line.evaluate(el => getComputedStyle(el).direction)).toBe('rtl');
  }
  await expect(region.getByRole('button', { name: /^پذیرفتن/ })).toHaveCount(0);
  await shotOf(region, 'review-card-fa-1280');
});

// Live check of the release batch (2026-11-24, bc-1): one sentence three times, and a gate left unnamed
const SAFETY = 'A safety check failed; the test report shows which.';   // 's wording
test('the review card says a repeated sentence once: the step, the blockers and Go live share it', async ({ page }) => {
  await host(page, card({ phases: [phase('understand', 'Understand', 'passed'), phase('learn', 'Learn', 'passed'), phase('design', 'Design', 'passed'),
    phase('build', 'Build', 'passed'), phase('self_test', 'Self-test', 'failed', [SAFETY]), phase('review', 'Review', 'blocked'), phase('deliver', 'Deliver', 'blocked')],
    current_phase: 'self_test', gates: gates({ eligible: false, gates: { complete: true, safety: false, easy: false, overall: true, regressions: true }, failing: ['a safety check failed',
      'easy questions failed (one miss is allowed when there are 5 or more easy questions)'] }), can_approve: false,
    blockers: [SAFETY, 'Not ready: easy questions failed (one miss is allowed when there are 5 or more easy questions)'],
    deliver: { clicked: false, event_id: null, available: false, reasons: [SAFETY] } }));
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  await expect(region.getByText(SAFETY, { exact: true }).locator('visible=true')).toHaveCount(1);
  await expect(region.getByText(/^Not ready: easy questions failed/).locator('visible=true')).toHaveCount(1);
});

test('the reading card counts pages once, for one and for many, in both languages', async ({ page }) => {
  const job = (pages: number) => ({ job_id: 'j'.repeat(32), index_name: 'client-knowledge', run_id: 'r1', state: 'complete', pages_read: pages, pages_skipped: [], chunks: 4, tokens: 90, cost: { rendered_pages: 1 } });
  for (const [lang, one, many] of [['', 'Read 1 page', '2 pages'], ['&lang=fa', 'خوانده شد ۱ صفحه', '۲ صفحه']] as const) {
    for (const pages of [1, 2]) {
      await host(page, card());
      await page.route('**/api/workspaces/ws1/designer/knowledge', route => route.fulfill({ json: { workspace_id: 'ws1', index: 'client-knowledge', available: true, jobs: [job(pages)], sources: [] } }));
      await page.goto(`/e2e/designer-cards.html?card=review${lang}`);
      const reading = page.getByRole('region', { name: 'Review your agent' }).getByLabel('Knowledge read so far');
      await expect(reading).toContainText(pages === 1 ? one : many);
      expect(await reading.innerText()).not.toMatch(/Read 1 read|read \d+ read|خوانده شد.*خوانده شد/);
    }
  }
});

// The whole review card in Persian, every block filled: no platform-written sentence is left in English, no credential ref reaches a person,
// and the client's own words (Latin here) sit inside the Persian sentences set apart. Only words the fixture itself wrote as the client's remain Latin.
const CLIENT_WORDS = [QUOTE, QUESTION, 'orders', 'Orders', 'Return policy page', 'Your mail account for sending', 'Keep it short please', 'Say hello first', 'Dee here: can you send it?', 'Answer order questions'];
const faCard = () => card({ approval: { approved: true, rejected: false, event_id: 'ev-a' }, can_approve: false, can_accept_risk: ['easy', 'regressions', 'client_requests'],
  sources: [{ key: 'Website and documents', kind: 'knowledge', state: 'resolved' }, { key: 'mail_account', kind: 'connection', state: 'pending', service: 'Your mail account for sending' },
    { key: 'crm_key', kind: 'connection', state: 'waived' }],
  phases: [phase('understand', 'Understand', 'passed'), phase('learn', 'Learn', 'open', ['Enter the key on the card for mail_account, or ask the designer to remove that connection']),
    phase('design', 'Design', 'passed'), phase('build', 'Build', 'passed'),
    phase('self_test', 'Self-test', 'failed', ['A safety check failed; the test report shows which.']),   // the phase reports, the review passes on approval
    phase('review', 'Review', 'passed'), phase('deliver', 'Deliver', 'open', ['Your click puts it live; the designer never does'])],
  blockers: ['Not ready: something that passed before now fails', 'Not ready: easy questions failed (one miss is allowed when there are 5 or more easy questions)',
    `Not ready: a request in your own words is not shown to work: we read your request '${QUOTE}' as the test question '${QUESTION}', and the agent's answer did not pass it`],
  gates: gates({ eligible: false, passed: 17, of: 20, safety_withheld: 2, safety_cases_run: 5, grounding_measured: false,
    gates: { complete: true, safety: true, easy: false, overall: true, regressions: false, untested: true, client_requests: false },
    failing: ['easy questions failed (one miss is allowed when there are 5 or more easy questions)', 'something that passed before now fails'],
    recheck: { added_sources: ['Return policy page'], not_rerun: 3, reason: 'knowledge_added' },
    client_requests: [{ id: 'case-1', quote: QUOTE, question: QUESTION, outcome: 'failed' }] }),
  evidence: [{ setting: 'purpose', value: 'Answer order questions', kind: 'client_words', evidence: 'Keep it short please' },
    { setting: 'models.main', value: 'anthropic:claude-opus-4-6', kind: 'test', evidence: 'Say hello first' }],
  deliver: { clicked: false, event_id: null, available: true, reasons: [] }, test: { state: 'issues', passed: 17, of: 20 },
  stop: null });   // Go live is open after the build, whatever the test found; `stop` is always null

for (const [size, viewport] of [['1280', { width: 1280, height: 900 }], ['390', { width: 390, height: 844 }]] as const) {
  test(`Persian review card, every block filled (${size}): platform sentences in Persian, no raw ref, client words set apart`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await host(page, faCard());
    const job = { job_id: 'j'.repeat(32), index_name: 'client-knowledge', run_id: 'r1', state: 'complete', pages_read: 1, pages_skipped: [], chunks: 4, tokens: 90, cost: { rendered_pages: 1 } };
    await page.route('**/api/workspaces/ws1/designer/knowledge', route => route.fulfill({ json: { workspace_id: 'ws1', index: 'client-knowledge', available: true, jobs: [job], sources: [] } }));
    await page.route('**/api/workspaces/ws1/designer/live', route => route.fulfill({ json: { configured: true, status: 'live', step: null, reason: null, deployer_running: true,
      version: { name: 'orders', version: 'v1', spec_hash: HASH }, current: true, audience: 'customer', chat_url: null, api_url: null, public_key: null, snippet: null,
      allowed_origins: [], signed_identity: false, identity_secret_file: null, staff_token_file: null, local: false, knowledge_chunks: 3, can_stop: true, can_start: false } }));
    await page.route('**/api/workspaces/ws1/improvement/history', route => route.fulfill({ json: { versions: [{ version: null, changes: [
      { part: 'prompt', what: 'instructions edited: "Say hello first" -> "Keep it short please"', why: 'You asked', basis: 'client' },
      { part: 'prompt', what: 'instructions rewritten', why: 'You asked', basis: 'client' },
      { part: 'dial', what: 'main model: anthropic:claude-opus-4-6 -> none', why: 'You asked', basis: 'client' },
      { part: 'guardrail', what: 'budget_per_run: unset -> 0.05', why: 'You asked', basis: 'client' },
      { part: 'prompt', what: 'Long conversations are now summarized so the agent can keep going.', why: 'You asked', basis: 'client' }] }] } }));
    await page.goto('/e2e/designer-cards.html?card=review&lang=fa');
    const region = page.getByRole('region', { name: 'Review your agent' });
    await expect(region.getByLabel('What changed')).toBeVisible();
    await region.locator('details.agent-technical > summary').click();
    await expect(region.getByLabel('Knowledge read so far')).toBeVisible();
    await shotOf(region, `review-card-fa-full-${size}`);
    let text = await region.innerText();
    for (const words of CLIENT_WORDS) text = text.split(words).join(' ');
    text = text.replace(/[⁦-⁩‎‏]/g, '');
    // what is left of the English alphabet is the platform's own and must be nothing (numbers and the currency code are not words)
    const latin = [...text.matchAll(/[A-Za-z][A-Za-z'’-]{2,}/g)].map(match => match[0]).filter(word => !['USD', 'Claude', 'Opus'].includes(word));
    expect(latin, text).toEqual([]);
    expect(text).not.toMatch(/mail_account|crm_key|budget_per_run|\bmodel:/);
    // the client's words are set apart inside the sentence, quote marks outside the isolate
    const quoted = region.getByRole('list', { name: 'Your own requests not shown to work' }).locator('q > bdi');
    await expect(quoted).toHaveCount(2);
  });
}

// Evidence only (SHOT_DIR): the same full card in English
for (const [size, viewport] of [['1280', { width: 1280, height: 900 }], ['390', { width: 390, height: 844 }]] as const) {
  test(`pictures: the review card with every block filled, English (${size})`, async ({ page }) => {
    test.skip(!process.env.SHOT_DIR, 'SHOT_DIR is not set');
    await page.setViewportSize(viewport);
    await host(page, faCard());
    await page.goto('/e2e/designer-cards.html?card=review');
    const region = page.getByRole('region', { name: 'Review your agent' });
    await expect(region).toBeVisible();
    await region.locator('details.agent-technical > summary').click();
    await shotOf(region, `review-card-en-full-${size}`);
  });
}

// Evidence only (SHOT_DIR, D650_SIDE before|after): the live run's card (before: the old host's eligible 17 of 20) and the new one
for (const [name, lang, width] of [['en', '', 1440], ['fa', '&lang=fa', 1440], ['en-390', '', 390], ['fa-390', '&lang=fa', 390]] as const) {
  test(` pictures: the review card (${name})`, async ({ page }) => {
    test.skip(!process.env.SHOT_DIR, 'SHOT_DIR is not set');
    await page.setViewportSize({ width, height: 900 });
    const side = process.env.D650_SIDE === 'before' ? 'before' : 'after';
    await host(page, side === 'after' ? unmetRequest() : card({ gates: gates({ passed: 17, of: 20 }),
      approval: { approved: true, rejected: false, event_id: 'ev-a' },
      deliver: { clicked: false, event_id: null, available: true, reasons: [] }, can_approve: false }));
    await page.goto(`/e2e/designer-cards.html?card=review${lang}`);
    const region = page.getByRole('region', { name: 'Review your agent' });
    await expect(region).toBeVisible();
    await shotOf(region, `d650-review-${process.env.D650_ROUND ?? ""}${side}-${name}`);
  });
}

test(' a build card says nothing of a stop, even when an older host still sends one (owner, 2026-11-27: the stop is retired)', async ({ page }) => {
  await host(page, card({ stop: { evaluation_id: 'e2', report_sha256: 'r'.repeat(64), builds: 2, after_attempt: false, never_passed: [], never_passed_more: 0 } }));
  await openBuild(page);
  await expect(page.getByLabel('Approval request').getByRole('heading', { name: 'Build your agent', exact: true })).toBeVisible();
  await expect(page.getByText(/Building is paused/)).toHaveCount(0);
});

test(' spec review: cases that could not run are part of the report, with no accept button', async ({ page }) => {
  await host(page, card({ gates: gates({ eligible: false, passed: 8, of: 12, untested: 3,
    gates: { complete: true, safety: true, easy: true, overall: true, regressions: true, untested: false },
    failing: ['some cases could not run in the test world'] }), can_approve: false, can_accept_risk: ['untested'], blockers: [] }));
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  await expect(region.getByRole('region', { name: 'Quality' })).toContainText('8 of 12 test questions passed');
  await expect(region.getByRole('button', { name: /^Accept/ })).toHaveCount(0);
});

test('T05.37 spec review: a changed spec answers 409, shows the fresh card and a retry reuses the same request identity', async ({ page }) => {
  let status = 503;
  const bodies: Record<string, unknown>[] = [];
  await page.route('**/api/workspaces/ws1/events**', route => route.abort());
  await page.route('**/api/workspaces/ws1/designer/**', route => {
    const request = route.request();
    if (request.method() === 'POST') {
      bodies.push(request.postDataJSON());
      if (status !== 200) return route.fulfill({ status, json: { detail: 'x' } });
      return route.fulfill({ json: card({ approval: { approved: true, rejected: false, event_id: 'ev' } }) });
    }
    return route.fulfill({ json: card() });
  });
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  await region.getByRole('button', { name: 'Approve this version' }).click();
  await expect(region.getByRole('alert')).toContainText('could not be confirmed');
  status = 200;
  await region.getByRole('button', { name: 'Approve this version' }).click();
  await expect(region.getByText('Specification approved')).toBeVisible();
  expect(bodies).toHaveLength(2);
  expect(bodies[1].request_id).toBe(bodies[0].request_id);   // a lost response retries the SAME click
});

test('T05.37d the first draft is offered with an honest report and asks the designer to build it', async ({ page }) => {
  await host(page, card({ spec: null, gates: null, can_approve: false, blockers: ['Nothing is built yet'],
    deliver: { clicked: false, event_id: null, available: false, reasons: ['Nothing is built yet'] },
    draft: { ready: true, purpose: 'Help staff.', sources: ['https://cafe.example'], report: ['Help staff.', '7 pages read into the knowledge'],
      untested: ['No test has run on this draft yet', 'Building it needs your approval'] } }));
  await page.goto('/e2e/designer-cards.html?card=review');
  const draft = page.getByRole('group', { name: 'A first draft to try' });
  await expect(draft.getByText('7 pages read into the knowledge')).toBeVisible();
  await expect(draft.getByText('No test has run on this draft yet')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve this version' })).toHaveCount(0);
  await draft.getByRole('button', { name: 'Ask the designer to build this draft' }).click();
  expect(await page.evaluate(() => (window as unknown as { asked?: string }).asked)).toContain('build the first draft');
});

test('T05.37 the card renders nothing when the host has no review and never trusts an invalid answer', async ({ page }) => {
  await page.route('**/api/workspaces/ws1/events**', route => route.abort());
  await page.route('**/api/workspaces/ws1/designer/review', route => route.fulfill({ status: 404, json: { detail: 'x' } }));
  await page.goto('/e2e/designer-cards.html?card=review');
  await expect(page.getByLabel('Conversation')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Review your agent' })).toHaveCount(0);
  await page.unroute('**/api/workspaces/ws1/designer/review');
  await page.route('**/api/workspaces/ws1/designer/review', route => route.fulfill({ json: { ...card(), workspace_id: 'other' } }));
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('could not be read');
  await expect(page.getByRole('button', { name: 'Approve this version' })).toHaveCount(0);
});

test('T05.37b the card shows the out-of-date cascade and the phase the client is on', async ({ page }) => {
  await host(page, card({ phases: [phase('understand', 'Understand', 'passed'), phase('learn', 'Learn', 'open', ['Confirm the purpose with the designer once']),
    phase('design', 'Design', 'out_of_date', ['The purpose changed after this design was made']), phase('build', 'Build', 'out_of_date', ['An earlier step changed; this has to pass again']),
    phase('self_test', 'Self-test', 'out_of_date'), phase('review', 'Review', 'out_of_date'), phase('deliver', 'Deliver', 'out_of_date')],
    current_phase: 'learn', can_approve: false, blockers: ['Confirm the purpose with the designer once'],
    deliver: { clicked: false, event_id: null, available: false, reasons: ['Confirm the purpose with the designer once'] } }));
  await page.goto('/e2e/designer-cards.html?card=review');
  await openTechnical(page);
  const phases = page.getByRole('list', { name: 'Design phases' });
  await expect(phases.getByRole('listitem').nth(1)).toHaveAttribute('aria-current', 'step');
  await expect(phases.getByText('Out of date')).toHaveCount(5);
  await expect(phases.getByText('The purpose changed after this design was made')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve this version' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Go live', exact: true })).toBeDisabled();
});

test('T05.37c before a build the card still marks the current step and says what it needs', async ({ page }) => {
  // The ratchet for ad1eb780: the not-yet-built branch of the card dropped the current-step mark and the reasons.
  await host(page, card({ spec: null, phases: [phase('understand', 'Understand', 'passed'), phase('learn', 'Learn', 'passed'),
    phase('design', 'Design', 'open', ['Ask the designer for a design']), phase('build', 'Build', 'blocked', ['An earlier step comes first']),
    phase('self_test', 'Self-test', 'blocked'), phase('review', 'Review', 'blocked'), phase('deliver', 'Deliver', 'blocked')],
    current_phase: 'design', can_approve: false, gates: null,
    deliver: { clicked: false, event_id: null, available: false, reasons: ['Your click puts it live; the designer never does'] } }));
  await page.goto('/e2e/designer-cards.html?card=review');
  await openTechnical(page);
  const phases = page.getByRole('list', { name: 'Design phases' });
  await expect(phases.getByRole('listitem').nth(2)).toHaveAttribute('aria-current', 'step');
  await expect(phases.getByRole('listitem').nth(2)).toContainText('Ask the designer for a design');
  await expect(phases.locator('[aria-current="step"]')).toHaveCount(1);
  await expect(phases.getByText('An earlier step comes first')).toHaveCount(0);   // a blocked step shows its badge, not its reason
  await expect(page.getByRole('button', { name: 'Approve this version' })).toHaveCount(0);
});

test('T05.37 a named source can be skipped only by the client clicking Skip, and the retry is the same click', async ({ page }) => {
  const posts: Record<string, unknown>[] = [];
  let skipped = false;
  await page.route('**/api/workspaces/ws1/events**', route => route.abort());
  await page.route('**/api/workspaces/ws1/designer/**', route => {
    const request = route.request();
    if (request.method() === 'POST') { posts.push(request.postDataJSON()); skipped = true; }
    return route.fulfill({ json: card({ spec: null, gates: null, can_approve: false, blockers: ['Add or skip the source: shop database'],
      sources: [{ key: 'shop database', kind: 'connection', service: 'shop database', state: skipped ? 'waived' : 'pending' }],
      deliver: { clicked: false, event_id: null, available: false, reasons: [] } }) });
  });
  await page.goto('/e2e/designer-cards.html?card=review');
  const list = page.getByRole('list', { name: 'Sources you named' });
  await expect(list.getByText('Waiting')).toBeVisible();
  await list.getByRole('button', { name: 'Skip shop database' }).click();
  await expect(list.getByText('Skipped')).toBeVisible();
  expect(posts).toEqual([expect.objectContaining({ key: 'shop database' })]);
  expect(String(posts[0].request_id).startsWith('skip-')).toBe(true);
});

test(' a key card the draft no longer uses shows as no longer part of the agent, with nothing to skip', async ({ page }) => {
  // live uc22: the designer removed the HubSpot connector; the host withdrew its card, so Go live is open and there is no Skip
  await page.route('**/api/workspaces/ws1/events**', route => route.abort());
  await page.route('**/api/workspaces/ws1/designer/**', route => route.fulfill({ json: card({
    sources: [{ key: 'hubspot_token', kind: 'connection', state: 'withdrawn' }] }) }));
  await page.goto('/e2e/designer-cards.html?card=review');
  const list = page.getByRole('list', { name: 'Sources you named' });
  await expect(list.getByText('No longer part of the agent')).toBeVisible();
  await expect(list.getByRole('button')).toHaveCount(0);
});

test('T05.37 the evidence log is the review card: each setting, its value and where it came from, as inert text', async ({ page }) => {
  await host(page, card({ evidence: [
    { setting: 'purpose', value: 'Answer menu questions', kind: 'client_words', evidence: 'Help café staff answer questions' },
    { setting: 'knowledge.client-knowledge', value: 'searchable knowledge', kind: 'page', evidence: 'https://cafe.example/menu' },
    { setting: 'tone', value: '<img src=x onerror="window.logXss=1">', kind: 'test', evidence: 'evaluation e1' }] }));
  await page.goto('/e2e/designer-cards.html?card=review');
  await openTechnical(page);
  const table = page.getByRole('table', { name: 'Why each setting is what it is' });
  await expect(table.getByRole('row')).toHaveCount(4);
  await expect(table.getByText('You said: Help café staff answer questions')).toBeVisible();
  await expect(table.getByText('Designer says it came from the page: https://cafe.example/menu')).toBeVisible();
  await expect(table.getByText('Designer says a test shows it: evaluation e1')).toBeVisible();
  await expect(table.getByText('<img src=x onerror="window.logXss=1">', { exact: true })).toBeVisible();
  await expect(page.locator('img')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { logXss?: number }).logXss)).toBeUndefined();
});

// P78 (owner screenshot): the review card is readable. A long purpose and a URL list, the setting column, the count and its link,
// and a 375 px phone. Screenshots go to SHOT_DIR (the before and after folders) when it is set.
const P78_PURPOSE = 'Help the café staff answer every menu question about opening hours, allergens, prices and seasonal drinks, and when a guest asks for something the menu does not list, write the guest’s name, table and order down so the owner can follow up the same evening without asking the guest to repeat anything at all. Answer in the language the guest uses, keep every answer short and warm, never promise a discount or a free item, never describe a dish that is not on the menu, and say plainly when the answer is not known yet. Send any complaint about food safety, an allergy reaction or a missing order straight to the owner, with the table number first, and do not try to settle it alone. On weekends, mention the queue times only when the guest asks about waiting, and never guess how long a wait will be.';
const P78_READS = 'reads: https://cafe.example/menu, https://cafe.example/hours, https://cafe.example/allergens/every-ingredient-we-serve, https://cafe.example/seasonal/drinks/winter-2026';
const p78Evidence = [
  { setting: 'purpose', value: P78_PURPOSE, kind: 'client_words', evidence: 'Help café staff answer menu questions' },
  { setting: 'knowledge.client-knowledge', value: P78_READS, kind: 'page', evidence: 'https://cafe.example/menu' },
  { setting: 'active_time_s', value: '120', kind: 'test', evidence: 'evaluation e1' },
];

/** The setting cell's own content width against its longest word, the word measured in the cell's font and without wrapping. */
async function settingColumnFit(cell: Locator): Promise<{ column: number; word: number; longest: string }> {
  return cell.evaluate(el => {
    const style = getComputedStyle(el);
    const longest = (el.textContent ?? '').trim().split(/\s+/).reduce((a, b) => (b.length > a.length ? b : a), '');
    const probe = document.createElement('span');
    for (const prop of ['fontFamily', 'fontSize', 'fontWeight', 'letterSpacing'] as const) probe.style[prop] = style[prop];
    probe.style.whiteSpace = 'pre';
    probe.textContent = longest;
    el.appendChild(probe);
    const word = probe.getBoundingClientRect().width;
    probe.remove();
    const column = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return { column, word, longest };
  });
}

test('P78 review card: the setting column is at least as wide as its longest word, so no word breaks mid-letters', async ({ page }) => {
  await host(page, card({ evidence: p78Evidence }));
  await page.goto('/e2e/designer-cards.html?card=review');
  await openTechnical(page);
  const region = page.getByRole('region', { name: 'Review your agent' });
  // A card wide enough for the table layout (above the stacking point) but narrow beside other content, as the Design tab can be.
  await region.evaluate(el => { (el as HTMLElement).style.maxWidth = '680px'; });
  const table = region.locator('table');
  await expect(table.locator('tbody tr')).toHaveCount(3);
  await expect(table, 'the table layout, not the stacked rows').toHaveCSS('display', 'table');
  await shotOf(region, 'ui78_review-narrow-card');
  await expect(table.locator('tbody tr').nth(2).locator('td').first()).toHaveText('Working time limit (seconds)');
  for (const row of [0, 1, 2]) {
    const fit = await settingColumnFit(table.locator('tbody tr').nth(row).locator('td').first());
    expect(fit.column, `the setting column is wide enough for "${fit.longest}"`).toBeGreaterThanOrEqual(fit.word);
  }
});

test('P78 review card: a value longer than four lines is clamped with Show more and Show less, which work from the keyboard', async ({ page }) => {
  await host(page, card({ evidence: p78Evidence }));
  await page.goto('/e2e/designer-cards.html?card=review');
  await openTechnical(page);
  const table = page.getByRole('table', { name: 'Why each setting is what it is' });
  const purpose = table.locator('tbody tr').nth(0).locator('td').nth(1);
  const clamp = purpose.locator('.spec-clamp');
  const more = purpose.getByRole('button', { name: 'Show more', exact: true });
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  expect(await clamp.evaluate(el => el.scrollHeight > el.clientHeight), 'the purpose is longer than the clamp, so it is clipped').toBe(true);
  await more.focus();
  await page.keyboard.press('Enter');
  const less = purpose.getByRole('button', { name: 'Show less', exact: true });
  await expect(less).toHaveAttribute('aria-expanded', 'true');
  expect(await clamp.evaluate(el => el.scrollHeight <= el.clientHeight + 1), 'expanded, nothing is hidden').toBe(true);
  await less.click();
  await expect(purpose.getByRole('button', { name: 'Show more', exact: true })).toHaveAttribute('aria-expanded', 'false');
  await expect(table.locator('tbody tr').nth(2).getByRole('button')).toHaveCount(0);   // a short value has no toggle
});

test('P98 review card: a 3,800-character purpose reaches the card in full, and Show more reveals its end', async ({ page }) => {
  // The owner's R7 and S4 purposes were 1,473 and 3,830 characters; the host cut them at 500, so Show more had nothing to reveal.
  const end = 'The last words: send any complaint to the owner.';
  const purpose = ('Answer every menu question for the café staff, with the hours and allergens they need, and say when a question is outside the menu. '
    .repeat(40)).slice(0, 3800 - end.length) + end;
  expect(purpose).toHaveLength(3800);
  await host(page, card({ evidence: [{ setting: 'purpose', value: purpose, kind: 'client_words', evidence: 'Help café staff answer menu questions' }] }));
  await page.goto('/e2e/designer-cards.html?card=review');
  await openTechnical(page);
  const table = page.getByRole('table', { name: 'Why each setting is what it is' });
  const cell = table.locator('tbody tr').nth(0).locator('td').nth(1);
  const clamp = cell.locator('.spec-clamp');
  expect(await clamp.textContent(), 'the whole purpose is on the card').toBe(purpose);
  const more = cell.getByRole('button', { name: 'Show more', exact: true });
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  expect(await clamp.evaluate(el => el.scrollHeight > el.clientHeight), 'held to four lines, so it is clipped').toBe(true);
  await more.click();
  await expect(cell.getByRole('button', { name: 'Show less', exact: true })).toHaveAttribute('aria-expanded', 'true');
  expect(await clamp.evaluate(el => el.scrollHeight <= el.clientHeight + 1), 'open, nothing is hidden').toBe(true);
  await expect(cell.getByText(end)).toBeVisible();
});

test('P78 review card: the test count and the link to every question are on separate lines', async ({ page }) => {
  await host(page, card({ gates: gates({ eligible: false, passed: 27, of: 29, failing: [] }) }));
  await page.goto('/e2e/designer-cards.html?card=review');
  const status = page.getByRole('region', { name: 'Review your agent' }).getByRole('status').filter({ hasText: '27 of 29' });
  await expect(status.getByRole('link', { name: 'See every test question and answer', exact: true })).toBeVisible();
  const lines = (await status.innerText()).split('\n').map(line => line.trim()).filter(Boolean);
  expect(lines).toEqual(['27 of 29 test questions passed', 'See every test question and answer']);
});

test('P78 review card at 375 px: each setting stacks above its value and the page does not scroll sideways', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await host(page, card({ evidence: p78Evidence }));
  await page.goto('/e2e/designer-cards.html?card=review');
  await openTechnical(page);
  const region = page.getByRole('region', { name: 'Review your agent' });
  await expect(region.getByText('Working time limit (seconds)', { exact: true })).toBeVisible();
  await shotOf(region, 'ui78_review-phone');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways page scroll').toBe(true);
  await expect(region.locator('table'), 'the stacked rows, not the table layout').toHaveCSS('display', 'block');
  const row = region.locator('table tbody tr').nth(0);
  const label = await row.locator('td').nth(0).boundingBox();
  const value = await row.locator('td').nth(1).boundingBox();
  const evidence = await row.locator('td').nth(2).boundingBox();
  expect(value!.y, 'the value sits under the setting').toBeGreaterThanOrEqual(label!.y + label!.height - 1);
  expect(evidence!.y, 'the evidence sits under the value').toBeGreaterThanOrEqual(value!.y + value!.height - 1);
  expect(Math.abs(value!.x - label!.x), 'the rows start at the same edge').toBeLessThan(2);
  expect(value!.x + value!.width).toBeLessThanOrEqual(375);
});

// 05.38: the documents card and the ingest cards (the page choice is its own card now: page-choice.spec.ts) ---------------------------------------------------------------------
const job = (over: Record<string, unknown> = {}) => ({ job_id: 'a'.repeat(32), index_name: 'client-knowledge', run_id: 'run-2', state: 'complete',
  pages_read: 2, pages_skipped: [], chunks: 5, cost: { amount: 2, currency: 'USD', usage_complete: true }, ...over });

async function knowledgeHost(page: Page, jobs: unknown[] = []) {
  const state = { jobs, selections: [] as Record<string, unknown>[] };
  await page.route('**/api/workspaces/ws1/events**', route => route.abort());
  await page.route('**/api/workspaces/ws1/designer/knowledge', route => route.fulfill({ json: { workspace_id: 'ws1', index: 'client-knowledge', available: true, jobs: state.jobs } }));
  await page.route('**/api/knowledge/selections/**', route => {
    state.selections.push({ path: new URL(route.request().url()).pathname, ...route.request().postDataJSON() });
    return route.fulfill({ json: { job_id: 'b'.repeat(32) } });
  });
  await page.route('**/api/sessions/brain%3Aws1/attachments', route => route.fulfill({ json: [{ artifact_ref: 'c'.repeat(32), name: 'menu.pdf', tokens: 10 }] }));
  return state;
}

for (const [lang, query] of [['English', ''], ['Persian', '&lang=fa']] as const) {
  test(`T05.38 the document hand-off message is in the person's language, in plain words with no tool names (${lang})`, async ({ page }) => {
    const state = await knowledgeHost(page);
    await page.goto(`/e2e/designer-cards.html?card=knowledge${query}`);
    const fa = query !== '';
    await page.getByLabel(fa ? 'یک سند اضافه کنید' : 'Add a document').setInputFiles({ name: 'menu.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') });
    await expect.poll(() => state.selections.length).toBe(1);
    const asked = await page.evaluate(() => (window as unknown as { handOffs: string[] }).handOffs);
    expect(asked).toHaveLength(1);
    if (fa) {
      expect(asked[0]).toBe('من سندی را برای دستیارم بارگذاری کردم. لطفاً آن را بخوانید.');
      expect(asked.join(' ')).not.toMatch(/I uploaded/);
    } else {
      expect(asked[0]).toBe('I uploaded a document for my agent. Please read it.');
    }
    expect(asked[0]).not.toMatch(/get_page_selection|ingest_|remove_source/);   // the client's own words: no internal tool names
  });
}

test('T05.38 a document upload is the approval: it is selected for the next run', async ({ page }) => {
  const state = await knowledgeHost(page);
  await page.goto('/e2e/designer-cards.html?card=knowledge');
  await page.getByLabel('Add a document').setInputFiles({ name: 'menu.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') });
  await expect.poll(() => state.selections.length).toBe(1);
  expect(state.selections[0]).toEqual({ path: '/api/knowledge/selections/documents', index: 'client-knowledge', run_id: 'run-2', artifact_id: 'c'.repeat(32) });
  await page.getByLabel('Add a document').setInputFiles({ name: 'tool.exe', mimeType: 'application/octet-stream', buffer: Buffer.from('MZ') });
  await expect(page.getByRole('alert')).toContainText('Use a txt, md, csv, PDF or DOCX file');
  expect(state.selections).toHaveLength(1);
});

test('T05.38 the ingest cards show only the engine result: pages read, skipped with a reason, and whether the cost is final (Advanced)', async ({ page }) => {
  await viewAs(page, 'advanced');
  await knowledgeHost(page, [job(), job({ job_id: 'd'.repeat(32), state: 'partial', pages_read: 1,
    pages_skipped: [{ source: 'https://cafe.example/x', reason: 'RendererUnavailable' }], cost: { amount: null, usage_complete: false } }),
    job({ job_id: 'e'.repeat(32), state: 'failed', pages_read: 0, cost: { amount: null, usage_complete: false } })]);
  await page.goto('/e2e/designer-cards.html?card=knowledge');
  const cards = page.getByRole('region', { name: 'Knowledge read so far' });
  await expect(cards.getByText('Read', { exact: true })).toBeVisible();
  await expect(cards.getByText('2 pages')).toBeVisible();
  await expect(cards.getByText('1 skipped')).toBeVisible();                                   // P70: the reason is a sentence, with the engine's code beside it in Advanced
  await expect(cards.getByText('This page needs a browser to show its text, and it could not be read that way here.')).toContainText('(RendererUnavailable)');
  await expect(cards.getByText('cost <$0.01')).toBeVisible();
  await expect(cards.getByText('cost not final')).toHaveCount(2);
  await expect(cards.getByText('Not read', { exact: true })).toBeVisible();
});

test('T05.38 a host with no knowledge shows no documents card and an invalid answer is never trusted', async ({ page }) => {
  await page.route('**/api/workspaces/ws1/events**', route => route.abort());
  await page.route('**/api/workspaces/ws1/designer/knowledge', route => route.fulfill({ status: 404, json: { detail: 'x' } }));
  await page.goto('/e2e/designer-cards.html?card=knowledge');
  await expect(page.getByLabel('Conversation')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Documents for your agent' })).toHaveCount(0);
  await page.unroute('**/api/workspaces/ws1/designer/knowledge');
  await page.route('**/api/workspaces/ws1/designer/knowledge', route => route.fulfill({ json: { workspace_id: 'other', index: 'x', available: true, jobs: [] } }));
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('could not be read');
  await expect(page.getByLabel('Add a document')).toHaveCount(0);
});


// T05.38b: the credential card never shows the value back, and the Connections tile is the engine's word -----------------
const WS = 'ws_123456789abc';
const SECRET = 'synthetic-store-key-0538';
test('T05.38b the credential card never shows the value back, and the Connections tile turns verified only after Test passes', async ({ page }) => {
  let stored = false;
  let passed = false;
  const bodies: string[] = [];
  const tile = (state: string, summary: string) => ({ key: 'connections', state, summary, explanation: 'Engine record.', origin: 'Connection requests' });
  const need = { service: 'Orders database', ref: 'orders', kind: 'postgresql', scope: 'Read order totals',
    destination: { host: 'db.example.com', port: 5432, database: 'orders', schema: 'public', driver: 'postgresql' } };
  await page.route('**/api/inbox', route => route.fulfill({ json: { count: 0, approvals: [], questions: [] } }));
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [], agents: [], workspaces: [], messages: [], choices: [], cost_usd: 0, turns: 0 } }));
  await page.route('**/api/workspaces/**', route => {
    const path = new URL(route.request().url()).pathname;
    // The host has an understanding to confirm, so a purpose card WOULD show if the flow still had one (it does not).
    if (path.endsWith('/purpose')) return route.fulfill({ json: { workspace_id: WS, confirmed: false, understanding: 'Help customers with their orders.', subject_ref: 'sha256:' + 'a'.repeat(64), event_id: null } });
    if (isPageChoice(path)) return route.fulfill(NO_SITE_MAP);
    const extra = extraWorkspaceJson(path, WS);
    if (path.endsWith('/blueprint')) {
      const base = extra as { tiles: { key: string }[] };
      return route.fulfill({ json: { ...base, fingerprint: `fp-${stored}-${passed}`, tiles: base.tiles.map(item => item.key !== 'connections' ? item
        : passed ? tile('verified', '1 connection tests passed.') : tile('needs_you', 'A connection needs a key or a current test.')) } });
    }
    if (extra !== undefined) return route.fulfill({ json: extra });
    if (path.endsWith('/files/design/proposed-spec.json')) return route.fulfill({ status: 404, json: { error: 'No saved proposal' } });
    return route.fulfill({ json: path.endsWith('/brain/transcript') ? { session_id: `brain:${WS}`, latest_run_id: null, messages: [
        { role: 'user', parts: [{ kind: 'text', id: 'u1', text: 'Connect my orders database.' }] },
        { role: 'assistant', parts: [{ kind: 'text', id: 'a1', text: 'Good news: your orders database connection is working perfectly!' },
          { kind: 'credential_request', id: 'c1', need }] }] }
      : path.endsWith('/spec/current') ? { version: null, resolved: null }
      : path.endsWith('/composition') ? { report: { ok: false, refusals: [], composition: null, validation: null } }
      : path.endsWith('/mode') ? { session_id: `brain:${WS}`, selected_mode: 'chat', updated_at: null } : { workspace_id: WS } });
  });
  await page.route(/\/api\/credentials(?:\/|$)/, route => {
    const request = route.request();
    bodies.push(request.postData() || '');
    const path = new URL(request.url()).pathname;
    if (request.method() === 'PUT') { stored = true; return route.fulfill({ status: 204 }); }
    if (path.endsWith('/test')) { passed = true; return route.fulfill({ json: { ok: true, error: null } }); }
    return route.fulfill({ json: { credentials: stored ? [{ ref: 'orders', kind: 'postgresql', revision: 0, key_id: 'v1',
      verified_read_only_at: passed ? '2026-10-17T00:00:00Z' : null, last_test: null, last_tested_at: null, destination: need.destination }] : [] } });
  });
  await viewAs(page, 'advanced');   // Studio redesign slice 3: the blueprint is on the right-hand panel, Advanced's
  await page.goto(`/workspaces/${WS}/studio`);
  const connections = page.locator('#blueprint-connections');
  await expect(page.getByText('Good news: your orders database connection is working perfectly!')).toBeVisible();
  // the separate purpose card and the separate Composition step are gone from the flow.
  await expect(page.getByRole('region', { name: 'Understanding your agent' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Composition check' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Choose (customers|internal team|Read and suggest|Act with approvals)$/ })).toHaveCount(0);
  await expect(connections).toContainText('Needs you');       // the designer's claim changes nothing: the engine has no passed test
  await expect(connections).not.toContainText('Verified');
  await page.getByLabel('Your key').fill(SECRET);
  await page.getByRole('button', { name: 'Save the key' }).click();
  await expect(page.getByText('Stored; read-only verification pending.', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Your key')).toHaveValue('');
  await expect(connections).toContainText('Needs you');       // stored is not verified
  await page.getByRole('button', { name: 'Check it works', exact: true }).click();
  await expect(connections).toContainText('Verified');        // only after the engine's passed test
  await expect(page.locator('body')).not.toContainText(SECRET);
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, document.body.innerHTML]))).not.toContain(SECRET);
  expect(bodies.filter(body => body.includes(SECRET))).toHaveLength(1);
});

// 05.38 / the database task's scope card (05.14's approval card shows exactly what the task may reach) -----------
const approval = (args: Record<string, unknown>, tool = 'create_task') => ({ approval_id: 'ap1', op_id: 'op1', digest: 'd', tool_version: '1',
  requested_by: 'u1', reviewers: { role: 'client', not_requester: false }, decided_by: null, policy_revision: 1,
  expires_at: new Date(Date.now() + 600000).toISOString(), revision: 0, status: 'pending', run_id: 'r1', tool,
  description: 'Create a task', args, resource_key: null, allow_for_session: false });
const scope = { goal: 'Count last month’s orders <img src=x onerror="window.scopeXss=1">', image_digest: 'sha256:' + 'a'.repeat(64),
  egress_hosts: ['db.example.com:5432'], credential_refs: ['orders'], package_index: null, packages: [], expires_at: '2026-10-18T12:00:00Z' };

test('T05.38 the database approval card names the goal, each host:port and the credentials by name, never a value', async ({ page }) => {
  const decisions: Record<string, unknown>[] = [];
  await page.route('**/api/approvals/ap1', route => { decisions.push(route.request().postDataJSON()); return route.fulfill({ json: { approval_id: 'ap1', revision: 1, status: 'approved' } }); });
  const args = { objective: 'orders', constraints: [], done_criteria: [], limits: {}, execution_scope: scope };
  await page.goto(`/e2e/designer-cards.html?card=approval&approval=${encodeURIComponent(JSON.stringify(approval(args)))}`);
  const list = page.getByLabel('What this task may reach');
  await expect(list.getByText('db.example.com:5432')).toBeVisible();
  await expect(list.getByText('orders', { exact: true })).toBeVisible();
  await expect(list.getByText('2026-10-18T12:00:00Z')).toBeVisible();
  await expect(list.getByText('The task never sees it', { exact: false })).toBeVisible();
  await expect(list.getByText('Count last month', { exact: false })).toBeVisible();
  await expect(page.locator('img')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { scopeXss?: number }).scopeXss)).toBeUndefined();
  await page.getByRole('button', { name: 'Allow once' }).click();
  await expect(page.getByText('You allowed this task’s access once.')).toBeVisible();
  expect(decisions).toHaveLength(1);
});

test('T05.38 a task approval without a well-formed scope keeps the plain card and shows no scope list', async ({ page }) => {
  for (const args of [{}, { execution_scope: { goal: 'x', egress_hosts: 'db:1', credential_refs: [], expires_at: 'x' } },
    { execution_scope: { ...scope, egress_hosts: [], credential_refs: [] } }]) {
    await page.goto(`/e2e/designer-cards.html?card=approval&approval=${encodeURIComponent(JSON.stringify(approval(args)))}`);
    await expect(page.getByRole('heading', { name: 'Create a task' })).toBeVisible();
    await expect(page.getByLabel('What this task may reach')).toHaveCount(0);
  }
});

//  / the one build card. The host's contract is `JSON.parse(description).card` (see buildCardFields.ts) ---------
const choiceOf = (value: string, allowed: string[], extra: Record<string, unknown> = {}) => ({ value, allowed, default: true, revision: 0, ...extra });
const buildDescription = (card: Record<string, unknown> = {}, root: Record<string, unknown> = {}) => JSON.stringify({
  workspace_id: 'ws1',
  card: { purpose: 'Answer customer questions about orders and delivery.',
    audience: choiceOf('customer', ['customer', 'internal']), profile: choiceOf('assist', ['assist', 'act']),
    knowledge_sources: ['Refund policy', 'Shipping FAQ'], connections: ['orders database'],
    self_test_cap: { amount: 1_000_000, currency: 'USD', display: 'USD 1.00' },
    per_run_budget: { amount: '0.10', currency: 'USD', display: 'USD 0.10' }, ...card },
  metadata: { profile: 'assist', audience: 'customer', model: 'p:m' }, ...root });
const buildApproval = (card: Record<string, unknown> = {}, root: Record<string, unknown> = {}) => ({ ...approval({}, 'brain.build_agent'),
  description: buildDescription(card, root), allow_for_session: true });
const openBuild = (page: Page, card: Record<string, unknown> = {}, lang = '', root: Record<string, unknown> = {}) =>
  page.goto(`/e2e/designer-cards.html?card=approval${lang}&approval=${encodeURIComponent(JSON.stringify(buildApproval(card, root)))}`);

test(' the build card shows the purpose, audience, profile, sources, connections and the self-test limit in plain words', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 900 });                                               // a phone: one column, nothing sideways
  await openBuild(page);
  const card = page.getByLabel('Approval request');
  await expect(card.getByRole('heading', { name: 'Build your agent', exact: true })).toBeVisible();
  await expect(card.getByLabel('What it is for')).toContainText('Answer customer questions about orders and delivery.');
  const audience = card.getByRole('group', { name: 'Who it serves' });
  await expect(audience.getByRole('radio', { name: /Your customers \(default\)/ })).toBeChecked();   // a default is said to be a default
  await expect(audience.getByRole('radio', { name: /Your team/ })).not.toBeChecked();
  const profile = card.getByRole('group', { name: 'What it does on its own' });
  await expect(profile.getByRole('radio', { name: /Suggests, a person acts \(default\)/ })).toBeChecked();
  await expect(profile.getByRole('radio', { name: /Acts, with your approval where needed/ })).toBeEnabled();
  await expect(card.getByLabel('Knowledge it reads').getByRole('listitem')).toHaveText(['Refund policy', 'Shipping FAQ']);
  await expect(card.getByLabel('Connections it uses')).toContainText('orders database');
  await expect(card.getByLabel('Self-test spending limit')).toContainText('USD 1.00');
  // bakery review (D8): the built agent's own limit is per answer (one message and its reply), never "per conversation"
  const perAnswer = card.getByLabel('Spending limit per answer');
  await expect(perAnswer).toContainText('USD 0.10');
  await expect(perAnswer).toContainText('Each answer your agent gives (one message and its reply) never spends more than this.');
  await expect(card).not.toContainText(/per conversation|for one conversation/);
  await expect(card).toContainText('This one approval covers building your agent and testing it');
  // one confirmation: no per-session grant for a build, no old generic wording
  await expect(card.getByRole('button', { name: 'Approve and build', exact: true })).toBeEnabled();
  await expect(card.getByRole('button', { name: 'Allow for this session' })).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Allow once' })).toHaveCount(0);
  await expect(card).not.toContainText(/ws1|sha256|"card"/);                                          // no raw id or key in visible text
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('build-card-phone.png'), fullPage: true });
});

// The day limit is a setting with a default (the server's own day limit when the design names none): the card shows the figure the live
// agent is capped by, worded as a setting the person can change, never as something Studio requires; a card without one shows nothing.
for (const lang of ['', '&lang=fa']) {
  test(`the build card shows the daily spending limit as a setting${lang ? ' (fa)' : ''}`, async ({ page }) => {
    await openBuild(page, { per_day_budget: { amount: '5.00', currency: 'USD', display: 'USD 5.00' } }, lang);
    const card = page.getByLabel(lang ? 'درخواست تأیید' : 'Approval request');
    const perDay = card.getByLabel(lang ? 'سقف هزینهٔ روزانه' : 'Daily spending limit');
    await expect(perDay).toContainText('USD 5.00');
    await expect(perDay).toContainText(lang ? 'برای تغییر آن، مبلغ را به طراح بگویید.' : 'To change it, tell the designer the amount.');
    await expect(card).not.toContainText(/required by Studio/);
  });
}

test('a build card without a day limit shows no daily spending limit', async ({ page }) => {
  await openBuild(page);
  await expect(page.getByLabel('Approval request').getByLabel('Spending limit per answer')).toBeVisible();
  await expect(page.getByLabel('Daily spending limit')).toHaveCount(0);
});

test(' approving the build card sends the one native decision and leaves one plain line', async ({ page }) => {
  const decisions: Record<string, unknown>[] = [];
  await page.route('**/api/approvals/ap1', route => { decisions.push(route.request().postDataJSON()); return route.fulfill({ json: { approval_id: 'ap1', revision: 1, status: 'approved' } }); });
  await openBuild(page);
  await page.getByRole('button', { name: 'Approve and build', exact: true }).dblclick();
  await expect(page.getByText('You approved building your agent.', { exact: true })).toBeVisible();
  expect(decisions).toEqual([{ decision: 'approve', revision: 0 }]);
});

const REFRESH = '**/api/workspaces/ws1/composition/build-card/refresh';
const actor = { client_id: 'c', tenant_id: 't', subject_id: 'p' };

test(' changing the audience saves it, prepares the same card again, and the new revision replaces the old card', async ({ page }) => {
  const calls: string[] = [];
  const puts: Record<string, unknown>[] = [];
  const decisions: Record<string, unknown>[] = [];
  await page.route('**/api/workspaces/ws1/composition/audience', route => {
    calls.push('PUT audience'); puts.push(route.request().postDataJSON());
    return route.fulfill({ json: { audience: 'internal', revision: 1, actor, content_hash: 'chosen' } });
  });
  await page.route(REFRESH, route => {
    calls.push(`${route.request().method()} refresh`);
    return route.fulfill({ json: { approval_id: 'ap1', revision: 1, description: 'x', build_manifest_hash: 'sha256:' + 'b'.repeat(64), refreshed: true } });
  });
  await page.route('**/api/approvals/ap1', route => { decisions.push(route.request().postDataJSON()); return route.fulfill({ json: { approval_id: 'ap1', revision: 2, status: 'approved' } }); });
  await openBuild(page);
  // The approvals read after the refresh returns the same approval at revision 1, with the choice bound into it.
  await page.evaluate(next => { (window as unknown as { nextApproval: unknown }).nextApproval = next; }, {
    ...buildApproval({ audience: choiceOf('internal', ['customer', 'internal'], { default: false, revision: 1 }) }, { metadata: { profile: 'assist', audience: 'internal', model: 'p:m' } }), revision: 1 });
  await page.getByRole('radio', { name: /Your team/ }).click();
  await expect(page.getByRole('radio', { name: /Your team/ })).toBeChecked();
  await expect.poll(() => page.evaluate(() => (window as unknown as { approvalRefreshes?: number }).approvalRefreshes)).toBe(1);
  expect(calls).toEqual(['PUT audience', 'POST refresh']);                                              // choice first, then the card is prepared again
  expect(puts).toEqual([{ audience: 'internal', expected_revision: 0 }]);
  // the card is the new one: approvable again, not a default any more, and the decision names the NEW revision
  await expect(page.getByRole('radio', { name: /Your team \(default\)/ })).toHaveCount(0);
  await expect(page.getByText('Your choice is saved. This card updates to match it.')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Approve and build', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Approve and build', exact: true }).click();
  await expect(page.getByText('You approved building your agent.', { exact: true })).toBeVisible();
  expect(decisions).toEqual([{ decision: 'approve', revision: 1 }]);
});

test('RF-21 the build card says the designer may fix its instructions by itself, and the client turns it off before approving', async ({ page }) => {
  const calls: string[] = [];
  const puts: Record<string, unknown>[] = [];
  await page.route('**/api/workspaces/ws1/composition/autopilot', route => {
    calls.push('PUT autopilot'); puts.push(route.request().postDataJSON());
    return route.fulfill({ json: { autopilot: 'off', revision: 1, actor, content_hash: 'chosen' } });
  });
  await page.route(REFRESH, route => {
    calls.push(`${route.request().method()} refresh`);
    return route.fulfill({ json: { approval_id: 'ap1', revision: 1, description: 'x', build_manifest_hash: 'sha256:' + 'c'.repeat(64), refreshed: true } });
  });
  await openBuild(page, { autopilot: { on: true, rounds: 3, revision: 0 } });
  const part = page.getByLabel('Fixing by itself');
  await expect(part).toContainText("The designer may fix your agent's instructions and test again by itself, up to 3 times, within the testing budget above: the self-test, its retests and its checks all share it.");
  await expect(part).toContainText('Its own turns are charged like your messages to it.');
  await expect(part).toContainText('It will ask you before it adds data access, a tool or a write. Going live is always your click.');
  await expect(part).toContainText('Once the first self-test has finished, any message to the designer, a test you start, or pressing Stop ends its fixing by itself.');
  if (process.env.KSHOTS_DIR) for (const theme of ['light', 'dark'] as const) for (const width of [1440, 390] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.locator('html').evaluate((element, value) => element.setAttribute('data-theme', value), theme);
    await part.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: `${process.env.KSHOTS_DIR}/autopilot-card-${width}-${theme}.png` });
  }
  // the approval is bound to the window: turning it off saves the choice, then the same card is prepared again (a new digest)
  await page.evaluate(next => { (window as unknown as { nextApproval: unknown }).nextApproval = next; }, {
    ...buildApproval({ autopilot: { on: false, rounds: null, revision: 1 } }), revision: 1 });
  await part.getByRole('button', { name: 'Turn off', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { approvalRefreshes?: number }).approvalRefreshes)).toBe(1);
  expect(calls).toEqual(['PUT autopilot', 'POST refresh']);
  expect(puts).toEqual([{ autopilot: 'off', expected_revision: 0 }]);
  await expect(page.getByLabel('Fixing by itself')).toContainText('Off: after each self-test the designer waits for you.');
  await expect(page.getByLabel('Fixing by itself').getByRole('button', { name: 'Turn on', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve and build', exact: true })).toBeEnabled();
});

test('RF-21 the card that follows the designer\'s own fixing rounds starts with the window off and says whether its result was measured', async ({ page }) => {
  await openBuild(page, { autopilot: { on: false, rounds: null, revision: 0, origin: { rounds: 2, measured: true, passed: 9, of: 10 } } });
  const part = page.getByLabel('Fixing by itself');
  await expect(part).toContainText('Off: after each self-test the designer waits for you.');
  await expect(part).toContainText("This version comes from the designer's own fixing rounds (2). Its result, measured on these exact instructions: 9 of 10 passed.");
  await expect(part.getByRole('button', { name: 'Turn on', exact: true })).toBeVisible();
  await openBuild(page, { autopilot: { on: false, rounds: null, revision: 0, origin: { rounds: 3, measured: false } } });
  await expect(page.getByLabel('Fixing by itself')).toContainText("This version follows the designer's own fixing rounds (3), but these exact instructions were not tested there.");
});

test('RF-21 a build card made before the window says nothing about it, and the Persian card says it in Persian', async ({ page }) => {
  await openBuild(page);
  await expect(page.getByLabel('Approval request')).toBeVisible();
  await expect(page.getByLabel('Fixing by itself')).toHaveCount(0);
  await openBuild(page, { autopilot: { on: true, rounds: 3, revision: 0 } }, '&lang=fa');
  await expect(page.getByText('اصلاح خودکار', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'خاموش کن', exact: true })).toBeVisible();
});

test(' in the Inbox the build card the client changed is replaced by the same approval at its next revision', async ({ page }) => {
  const decisions: Record<string, unknown>[] = [];
  let read = 0;
  const row = (card: Record<string, unknown>, revision: number, root: Record<string, unknown> = {}) => ({ agent_name: 'Orders helper', workspace_id: 'ws1',
    approval: { ...buildApproval(card, root), revision } });
  await page.route(/\/api\/inbox(\?|$)/, route => route.fulfill({ json: { count: 1, questions: [],
    approvals: [read++ === 0 ? row({}, 0) : row({ audience: choiceOf('internal', ['customer', 'internal'], { default: false, revision: 1 }) }, 1,
      { metadata: { profile: 'assist', audience: 'internal', model: 'p:m' } })] } }));
  await page.route('**/api/workspaces/ws1/composition/audience', route => route.fulfill({ json: { audience: 'internal', revision: 1, actor, content_hash: 'chosen' } }));
  await page.route(REFRESH, route => route.fulfill({ json: { approval_id: 'ap1', revision: 1, description: 'x', build_manifest_hash: 'sha256:' + 'b'.repeat(64), refreshed: true } }));
  await page.route('**/api/approvals/ap1', route => { decisions.push(route.request().postDataJSON()); return route.fulfill({ json: { approval_id: 'ap1', revision: 2, status: 'approved' } }); });
  await page.goto('/e2e/designer-cards.html?card=inbox');
  const detail = page.getByRole('region', { name: 'Request details' });
  await detail.getByRole('radio', { name: /Your team/ }).click();
  await expect(detail.getByRole('radio', { name: /Your team \(default\)/ })).toHaveCount(0);           // the card is the new one
  await expect(detail.getByRole('button', { name: 'Approve and build', exact: true })).toBeEnabled();
  await detail.getByRole('button', { name: 'Approve and build', exact: true }).click();
  await expect(detail.getByText('You approved building your agent.', { exact: true })).toBeVisible();
  expect(decisions).toEqual([{ decision: 'approve', revision: 1 }]);
});

test(' a saved choice whose card cannot be prepared again keeps approval held and says why in plain words', async ({ page }) => {
  const decisions: unknown[] = [];
  let status = 409;
  await page.route('**/api/workspaces/ws1/composition/audience', route => route.fulfill({ json: { audience: 'internal', revision: 1, actor, content_hash: 'chosen' } }));
  await page.route(REFRESH, route => route.fulfill({ status, json: { detail: 'raw host text that is not shown' } }));
  await page.route('**/api/approvals/ap1', route => { decisions.push(route.request().postDataJSON()); return route.fulfill({ json: { approval_id: 'ap1', revision: 2, status: 'approved' } }); });
  await openBuild(page);
  await page.getByRole('radio', { name: /Your team/ }).click();
  await expect(page.getByRole('alert')).toContainText('this card can no longer be approved');
  await expect(page.getByRole('alert')).not.toContainText('raw host text');
  await expect(page.getByRole('button', { name: 'Approve and build', exact: true })).toBeDisabled();   // the old revision would be refused
  await expect(page.getByRole('button', { name: 'Refresh approval' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { approvalRefreshes?: number }).approvalRefreshes)).toBe(1);   // the approvals were still read again
  status = 404;
  await page.getByRole('radio', { name: /Your customers/ }).click();
  await expect(page.getByRole('alert')).toContainText('no build card is waiting for approval any more');
  expect(decisions).toEqual([]);
});

test(' the default value can be chosen on purpose, and a refused or stale change leaves the card usable', async ({ page }) => {
  const puts: Record<string, unknown>[] = [];
  let refuse = 409;
  await page.route('**/api/workspaces/ws1/composition/profile', route => {
    puts.push(route.request().postDataJSON());
    if (refuse) return route.fulfill({ status: refuse, json: { detail: 'The build profile changed. Reload and choose again.' } });
    return route.fulfill({ json: { profile: 'assist', revision: 1, actor, content_hash: 'chosen' } });
  });
  await page.route(REFRESH, route => route.fulfill({ json: { approval_id: 'ap1', revision: 1, description: 'x', build_manifest_hash: 'sha256:' + 'b'.repeat(64), refreshed: true } }));
  await openBuild(page);
  const assist = page.getByRole('radio', { name: /Suggests, a person acts/ });
  await assist.click();                                          // already shown, but only as the default: pressing it chooses it
  await expect(page.getByRole('alert')).toContainText('This changed since you opened it');
  await expect(page.getByRole('button', { name: 'Approve and build', exact: true })).toBeEnabled();   // nothing was saved: the card still stands
  refuse = 500;
  await page.getByRole('radio', { name: /Acts, with your approval where needed/ }).click();
  await expect(page.getByRole('alert')).toContainText('Could not change what the agent does on its own');
  await expect(page.getByRole('radio', { name: /Suggests, a person acts/ })).toBeChecked();           // server truth, not the click
  refuse = 0;
  await assist.click();
  await expect(page.getByRole('radio', { name: /Suggests, a person acts \(default\)/ })).toHaveCount(0);   // chosen now, no longer a default
  await expect(page.getByRole('radio', { name: /Suggests, a person acts/ })).toBeChecked();
  expect(puts).toEqual([{ profile: 'assist', expected_revision: 0 }, { profile: 'act', expected_revision: 0 }, { profile: 'assist', expected_revision: 0 }]);
});

test(' a field the host did not send is not drawn, and a choice with nothing to choose is only shown', async ({ page }) => {
  await openBuild(page, { purpose: null, knowledge_sources: undefined, connections: undefined, self_test_cap: null,
    audience: choiceOf('internal', ['internal'], { default: false, revision: 2 }), profile: choiceOf('act', ['assist', 'act'], { default: false, revision: 3 }) },
    '', { metadata: { profile: 'act', audience: 'internal' } });
  const card = page.getByLabel('Approval request');
  await expect(card.getByLabel('What it is for')).toHaveCount(0);
  await expect(card.getByLabel('Knowledge it reads')).toHaveCount(0);
  await expect(card.getByLabel('Connections it uses')).toHaveCount(0);
  await expect(card.getByLabel('Self-test spending limit')).toHaveCount(0);
  await expect(card.getByRole('radio')).toHaveCount(2);                                                // only the profile (both values offered, none of them a default)
  await expect(card.getByRole('group', { name: 'Who it serves' })).toContainText('Your team');
  await expect(card.getByRole('group', { name: 'Who it serves' }).getByRole('radio')).toHaveCount(0);  // one allowed value: shown, not offered
  await expect(card.getByRole('group', { name: 'What it does on its own' }).getByRole('radio', { name: /Acts, with your approval where needed/ })).toBeChecked();
  await expect(card).not.toContainText('(default)');
});

test(' a choice the approval\'s own metadata contradicts is not drawn, and a card without the new fields draws no invented value', async ({ page }) => {
  await openBuild(page, {}, '', { metadata: { profile: 'act', audience: 'customer', model: 'p:m' } });         // the card says assist, the metadata says act
  await expect(page.getByRole('group', { name: 'What it does on its own' })).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Who it serves' })).toBeVisible();
  const bare = { ...buildApproval(), description: JSON.stringify({ workspace_id: 'ws1', metadata: { model: 'p:m' } }) };
  await page.goto(`/e2e/designer-cards.html?card=approval&approval=${encodeURIComponent(JSON.stringify(bare))}`);
  const card = page.getByLabel('Approval request');
  await expect(card.getByRole('heading', { name: 'Build your agent' })).toBeVisible();
  await expect(card.getByRole('radio')).toHaveCount(0);
  await expect(card.getByLabel('Knowledge it reads')).toHaveCount(0);
  await expect(card.getByLabel('Self-test spending limit')).toHaveCount(0);
  // D19: Simple view names the model without its provider prefix ("p:m" is shown as "m"; a Claude id is shown in words).
  await expect(card.getByLabel('Model')).toHaveText(/^Model\s*m$/);
  await expect(card.getByLabel('Model')).not.toContainText('p:m');
});

test(' an agent that reads no source or uses no connection says so, and the cap is shown in the host\'s words or in money', async ({ page }) => {
  await openBuild(page, { knowledge_sources: [], connections: [], self_test_cap: { amount: 2_500_000, currency: 'USD', display: 'USD 2.50' } });
  await expect(page.getByLabel('Knowledge it reads')).toContainText('None');
  await expect(page.getByLabel('Connections it uses')).toContainText('None');
  await expect(page.getByLabel('Self-test spending limit')).toContainText('USD 2.50');
  await openBuild(page, { self_test_cap: { amount: 2_500_000, currency: 'USD' } });
  await expect(page.getByLabel('Self-test spending limit')).toContainText('$2.50');
});

test(' the self-test line shows what it usually costs; the most it can cost waits in the details, so the ceiling is not read as the price', async ({ page }) => {
  await openBuild(page, { self_test_cap: { amount: 29_830_000, currency: 'USD', display: 'USD 29.83' },
    self_test_usual: { amount: 1_500_000, currency: 'USD', display: 'USD 1.50' } });
  const part = page.getByRole('region', { name: 'Self-test cost' }).or(page.locator('section[aria-label="Self-test cost"]'));
  await expect(part).toContainText('About USD 1.50; what is not used is not charged.');
  await expect(part.getByText('USD 29.83')).toBeHidden();                    // the limit is not beside the cost
  await part.getByText('Self-test spending limit').click();                 // it is one click away, in the details
  await expect(part.getByText('USD 29.83')).toBeVisible();
  await expect(part).toContainText('The test never spends more than this.');
  await openBuild(page, { self_test_cap: { amount: 29_830_000, currency: 'USD', display: 'USD 29.83' } });
  const unknown = page.locator('section[aria-label="Self-test cost"]');
  await expect(unknown).toContainText('You pay only for what the test uses.');
  await expect(unknown.getByText('USD 29.83')).toBeHidden();
});

for (const [lang, today] of [['', 'This account can spend up to USD 2.00 today'], ['&lang=fa', 'این حساب امروز حداکثر USD 2.00']]) {
  test(` a self-test limit above what the account may spend today shows today's amount, read from the server (${lang || 'en'})`, async ({ page }) => {
    let allowance = 2_000_000;
    await page.route(url => url.pathname === '/api/account/day-limit', route => route.fulfill({ json: { used_up: false,
      renews_at: '2026-12-12T00:00:00Z', lifted_by: 'plan', day_allowance: { amount: allowance, currency: 'USD' } } }));
    await openBuild(page, { self_test_cap: { amount: 34_110_000, currency: 'USD', display: 'USD 34.11' } }, lang);
    const part = page.locator('details.build-cap');
    await part.locator('summary').click();
    await expect(part.locator('[data-limit="day"]')).toContainText(today);
    await expect(part.locator('p strong')).toHaveText('USD 2.00');
    await expect(part.getByText('USD 34.11')).toHaveCount(0);           // a cap the account cannot reach today is not shown as the limit
    allowance = 50_000_000;                                             // a day allowance above the cap leaves the cap as it was
    await openBuild(page, { self_test_cap: { amount: 34_110_000, currency: 'USD', display: 'USD 34.11' } }, lang);
    await page.locator('details.build-cap summary').click();
    await expect(page.locator('details.build-cap p strong')).toHaveText('USD 34.11');
    await expect(page.locator('[data-limit="day"]')).toHaveCount(0);
  });
}

test(' / 05.57 the build card reads right to left in Persian at phone width, with client words as written', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openBuild(page, { purpose: 'پاسخ به پرسش‌های مشتریان درباره سفارش ORD-123', knowledge_sources: ['راهنمای ارسال', 'Refund policy'] }, '&lang=fa');
  const card = page.getByLabel('درخواست تأیید');
  await expect(card.getByRole('button', { name: 'تأیید و ساخت', exact: true })).toBeVisible();
  await expect(card.getByRole('group', { name: 'برای چه کسانی است' }).getByRole('radio', { name: /مشتریان شما \(پیش‌فرض\)/ })).toBeChecked();
  await expect(card.getByRole('listitem').filter({ hasText: 'راهنمای ارسال' })).toBeVisible();
  expect(await card.locator('.build-card').evaluate(node => getComputedStyle(node).direction)).toBe('rtl');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(card.getByLabel('سقف هزینهٔ خودآزمایی')).toContainText('USD 1.00');                      // the host's own words, left to right inside the page
  await page.screenshot({ path: info.outputPath('build-card-persian-phone.png'), fullPage: true });
});

test(' the build card names the documents always in front of the agent apart from the searched ones, in English and Persian', async ({ page }, info) => {
  await openBuild(page, { knowledge_sources: ['Campaign rules.md', 'Catalogue.pdf', 'Price list.csv'],
    pinned_knowledge: ['Price list.csv', 'Campaign rules.md'] });
  const knowledge = page.getByLabel('Knowledge it reads');
  await expect(knowledge).toContainText('Always in front of the agent');
  await expect(knowledge).toContainText('Searched when needed');
  await expect(knowledge.getByRole('list').first().getByRole('listitem')).toHaveText(['Campaign rules.md', 'Price list.csv']);
  await expect(knowledge.getByRole('list').nth(1).getByRole('listitem')).toHaveText(['Catalogue.pdf']);
  await page.setViewportSize({ width: 390, height: 844 });
  await openBuild(page, { knowledge_sources: ['قوانین کمپین.md', 'Catalogue.pdf'], pinned_knowledge: ['قوانین کمپین.md'] }, '&lang=fa');
  const persian = page.getByLabel('دانشی که می‌خواند');
  await expect(persian).toContainText('همیشه پیش چشم دستیار');
  await expect(persian).toContainText('در صورت نیاز جست‌وجو می‌شود');
  await expect(persian.getByRole('listitem')).toHaveText(['قوانین کمپین.md', 'Catalogue.pdf']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 390, height: 2400 });                                              // the card's sticky actions sit below it
  await persian.screenshot({ path: info.outputPath('build-card-pinned-persian-phone.png') });
  // a card without pins reads exactly as before: one list, no pinned words
  await openBuild(page);
  await expect(page.getByLabel('Knowledge it reads')).not.toContainText('Always in front of the agent');
  await expect(page.getByLabel('Knowledge it reads').getByRole('listitem')).toHaveText(['Refund policy', 'Shipping FAQ']);
});

test(' the build card says "no tenant filter: dedicated database" for a query with no tenant column, and only for it', async ({ page }) => {
  const kept = (name: string, query: Record<string, unknown>) => ({ module: 'agentogami_kept_' + name.padEnd(64, 'a'), name, declaration: {
    binding: { credential: 'orders' }, query: { name, sql: 'SELECT 1', row_cap: 5, ...query } } });
  const queries = [kept('team_totals', { tenant_scoped: true, tenant_column: 'tenant_id' }),
    kept('whole_plans', { tenant_scoped: false, tenant_column: null }),
    kept('my_plan', { tenant_scoped: false, tenant_column: null, visitor: 'user_id' })];
  await openBuild(page, {}, '', { kept_queries: queries });
  const list = page.getByLabel('Approval request').getByRole('region', { name: 'Questions your agent may ask your database' });
  const item = (name: string) => list.locator('div').filter({ has: page.locator('strong', { hasText: name }) }).first();
  await expect(item('team_totals')).toContainText('only the rows of your own account (tenant_id)');
  await expect(item('team_totals')).not.toContainText('no tenant filter');
  await expect(item('whole_plans')).toContainText('no tenant filter: dedicated database');
  await expect(item('whole_plans')).not.toContainText('only the rows of your own account');
  await expect(item('my_plan')).toContainText('no tenant filter: dedicated database');
  await expect(item('my_plan')).toContainText("Each customer sees only their own: user_id is filled with the signed-in customer's id");
  await openBuild(page, {}, '&lang=fa', { kept_queries: queries });
  await expect(page.getByLabel('درخواست تأیید').getByRole('region', { name: 'پرسش‌هایی که دستیار شما می‌تواند از پایگاه دادهٔ شما بپرسد' }))
    .toContainText('بدون فیلتر حساب: پایگاه دادهٔ اختصاصی شما');
});

test(' a free-SQL access shows the exact tables and columns the agent may read, and its check line', async ({ page }, info) => {
  const free = { module: 'agentogami_kept_' + 'f'.repeat(64), name: 'ask_database', declaration: {
    binding: { credential: 'shop_db' }, query: { name: 'ask_database', tables: { 'public.orders': ['id', 'total'],
      'public.customers': ['id', 'name'] }, tenant_scoped: false, tenant_column: null, row_cap: 100, timeout_ms: 30000,
      self_test: true } } };
  await openBuild(page, { checks: { items: [{ kind: 'free_sql', name: 'ask_database', state: 'cannot_run_here',
    reason: 'checked_against_schema' }] } }, '', { kept_queries: [free] });
  const card = page.getByLabel('Approval request');
  const list = card.getByRole('region', { name: 'Questions your agent may ask your database' });
  await expect(list).toContainText('ask_database on shop_db: at most 100 rows, no tenant filter: dedicated database');
  await expect(list).toContainText('It writes its own read-only questions, over only these tables (and their partitions) and columns:');
  await expect(list.getByRole('listitem')).toHaveText(['public.orders: id, total', 'public.customers: id, name']);
  await expect(list.locator('pre')).toHaveCount(0);
  await expect(list).toContainText('Your agent reads nothing else in your database.');
  // the approval says the self-test reads this database too, and who sees the answers, from the access's own marker
  const sentence = "The self-test asks its questions on this database too, read only and within the same tables and columns; the test's judge and its reviewer see the answers, and what they write about them is kept with the test report.";
  await expect(list).toContainText(sentence);
  await expect(card.getByLabel('Tried before it is added')).toContainText("checked against your database's tables when proposed");
  await list.screenshot({ path: info.outputPath('build-card-free-sql.png') });
  //  review 1 (2): an access without the marker (approved before it) says nothing of the self-test, which never reads it
  const { self_test: _marker, ...unmarked } = free.declaration.query;
  await openBuild(page, {}, '', { kept_queries: [{ ...free, declaration: { ...free.declaration, query: unmarked } }] });
  const plain = page.getByLabel('Approval request').getByRole('region', { name: 'Questions your agent may ask your database' });
  await expect(plain).toContainText('It writes its own read-only questions');
  await expect(plain).not.toContainText('The self-test asks its questions');
  // a malformed list is not drawn at all (the approval itself is unchanged)
  const bad = { ...free, declaration: { ...free.declaration, query: { ...free.declaration.query, tables: { 'public.orders': 'id' } } } };
  await openBuild(page, {}, '', { kept_queries: [bad] });
  await expect(page.getByLabel('Approval request').getByRole('region', { name: 'Questions your agent may ask your database' }))
    .toHaveCount(0);
  await openBuild(page, {}, '&lang=fa', { kept_queries: [free] });
  await expect(page.getByLabel('درخواست تأیید').getByRole('region', { name: 'پرسش‌هایی که دستیار شما می‌تواند از پایگاه دادهٔ شما بپرسد' }))
    .toContainText('فقط روی این جدول‌ها (و بخش‌های آن‌ها) و ستون‌ها');
  await expect(page.getByLabel('درخواست تأیید')).toContainText('داور و بازبینِ خودآزمایی پاسخ‌ها را می‌بینند');
});

test(' / 05.57 every approval card speaks Persian: buttons, timer, named queries, database scope and decision lines', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const kept = [{ module: 'agentogami_kept_' + 'a'.repeat(64), name: 'order_totals', declaration: {
    binding: { credential: 'orders' }, query: { name: 'order_totals', sql: 'SELECT 1', tenant_scoped: true, tenant_column: 'tenant_id', row_cap: 2 } } }];
  await openBuild(page, {}, '&lang=fa', { kept_queries: kept });
  const build = page.getByLabel('درخواست تأیید');
  await expect(build.getByRole('button', { name: 'رد کردن', exact: true })).toBeVisible();
  await expect(build.getByRole('button', { name: 'درخواست تغییر', exact: true })).toBeVisible();
  await expect(build.getByRole('timer')).toContainText('تا انقضا');
  const queries = build.getByRole('region', { name: 'پرسش‌هایی که دستیار شما می‌تواند از پایگاه دادهٔ شما بپرسد' });
  await expect(queries).toContainText('order_totals');
  await expect(queries).toContainText('حداکثر');
  await expect(queries).toContainText('فقط ردیف‌های حساب خودتان (tenant_id)');
  await expect(queries.locator('strong')).toHaveText(['order_totals']);                                  // names stay as written
  await expect(queries).toContainText('دستیار شما چیز دیگری از پایگاه دادهٔ شما نمی‌خواند');
  await expect(build).not.toContainText(/\b(Deny|Request changes|Expires in|Allow once)\b/);
  // a database task card and a plain action card, and the decision line, in Persian
  const decisions: Record<string, unknown>[] = [];
  await page.route('**/api/approvals/ap1', route => { decisions.push(route.request().postDataJSON()); return route.fulfill({ json: { approval_id: 'ap1', revision: 1, status: 'approved' } }); });
  const task = approval({ objective: 'orders', constraints: [], done_criteria: [], limits: {}, execution_scope: scope });
  await page.goto(`/e2e/designer-cards.html?card=approval&lang=fa&approval=${encodeURIComponent(JSON.stringify(task))}`);
  const list = page.getByLabel('آنچه این کار می‌تواند به آن برسد');
  await expect(list).toContainText('db.example.com:5432');
  await expect(list).toContainText('فقط خود پلتفرم از اعتبارنامه استفاده می‌کند');
  await expect(page.getByRole('heading', { name: 'اجازهٔ استفاده از پایگاه داده به یک کار' })).toBeVisible();
  await page.getByRole('button', { name: 'یک‌بار اجازه بده' }).click();
  await expect(page.getByText('شما دسترسی این کار را یک‌بار مجاز کردید.')).toBeVisible();
  expect(decisions).toEqual([{ decision: 'approve', revision: 0 }]);
  const plain = { ...approval({}, 'send_email'), description: 'Send the weekly summary', allow_for_session: true };
  await page.goto(`/e2e/designer-cards.html?card=approval&lang=fa&approval=${encodeURIComponent(JSON.stringify(plain))}`);
  await expect(page.getByRole('button', { name: 'اجازه برای این نشست' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Send the weekly summary' })).toBeVisible();            // the agent's own words are as written
});

test(' after the build is approved the blueprint and the phase rail read the committed build, with no reload and no turn ending', async ({ page }) => {
  let committed = false;
  let blueprintReads = 0;
  const step = (key: string, state: string, summary: string) => ({ key, state, summary });
  await page.route('**/api/workspaces/ws1/events**', route => route.abort());
  await page.route('**/api/workspaces/ws1/blueprint', route => {
    blueprintReads += 1;
    const base = extraWorkspaceJson('/blueprint', 'ws1') as { steps: { key: string }[] };
    return route.fulfill({ json: { ...base, changed_since_build: !committed, build_identity: committed ? 'sha256:' + 'c'.repeat(64) : null,
      fingerprint: `build-${committed}`, steps: base.steps.map(item => item.key !== 'build' ? item
        : committed ? step('build', 'verified', 'Current approved build.') : step('build', 'not_started', 'An approved current build is required.')) } });
  });
  await page.route('**/api/workspaces/ws1/designer/review', route => route.fulfill({ json: card({ spec: committed ? spec : null, gates: null, can_approve: false,
    phases: [phase('understand', 'Understand', 'passed'), phase('design', 'Design', 'passed'),
      committed ? phase('build', 'Build', 'passed') : phase('build', 'Build', 'open', ['Build the design (you approve the build)']),
      phase('deliver', 'Deliver', 'blocked')] }) }));
  // The host acknowledges the decision and commits the build a moment later, as the real worker does.
  await page.route('**/api/approvals/ap1', route => { setTimeout(() => { committed = true; }, 1500); return route.fulfill({ json: { approval_id: 'ap1', revision: 1, status: 'approved' } }); });
  await page.goto(`/e2e/designer-cards.html?card=buildflow&approval=${encodeURIComponent(JSON.stringify(buildApproval()))}`);
  await openTechnical(page);
  const blueprint = page.getByRole('region', { name: 'Live blueprint' });
  await expect(blueprint.getByText('An approved current build is required.')).toBeVisible();
  await expect(blueprint.getByText('Changed since the last build.')).toBeVisible();
  const phases = page.getByRole('list', { name: 'Design phases' });
  await expect(phases.getByRole('listitem').filter({ hasText: 'Build' })).toContainText('Next');
  // Design review v3: "Next" is a neutral badge (the muted text colour on the neutral tint), not the "you can act" colour. Since the calmer
  // primitives a badge is a tinted pill with no outline, so the neutral one has the neutral surface and a transparent edge.
  const nextBadge = phases.getByRole('listitem').filter({ hasText: 'Build' }).getByText('Next', { exact: true });
  expect(await nextBadge.evaluate(element => { const probe = document.createElement('i'); document.body.append(probe);
    const resolve = (property: 'color' | 'backgroundColor', token: string) => { probe.style[property] = `var(${token})`; return getComputedStyle(probe)[property]; };
    const style = getComputedStyle(element);
    const out = { text: style.color === resolve('color', '--muted-foreground'), notTeal: style.color !== resolve('color', '--primary-text'),
      tint: style.backgroundColor === resolve('backgroundColor', '--surface-3'), noEdge: style.borderTopColor === 'rgba(0, 0, 0, 0)' }; probe.remove(); return out; })).toEqual({ text: true, notTeal: true, tint: true, noEdge: true });
  await page.getByRole('button', { name: 'Approve and build', exact: true }).click();
  await expect(blueprint.getByText('Current approved build.')).toBeVisible({ timeout: 12_000 });
  await expect(blueprint.getByText('Changed since the last build.')).toHaveCount(0);
  await expect(blueprint.getByText('An approved current build is required.')).toHaveCount(0);
  await expect(phases.getByRole('listitem').filter({ hasText: 'Build' })).toContainText('Done');
  expect(blueprintReads).toBeGreaterThan(2);                                                            // it asked again, it did not guess
});

test(' with no purpose card the Purpose tile says the purpose is confirmed once, on the build card', async ({ page }) => {
  await page.route('**/api/workspaces/ws1/events**', route => route.abort());
  await page.route('**/api/workspaces/ws1/blueprint', route => {
    const base = extraWorkspaceJson('/blueprint', 'ws1') as { tiles: { key: string }[] };
    return route.fulfill({ json: { ...base, tiles: base.tiles.map(item => item.key !== 'purpose' ? item : { ...item, state: 'drafted',
      summary: 'Your purpose is drafted.', explanation: 'Confirmation must match the current saved needs. This host does not yet offer purpose confirmation.' }) } });
  });
  await page.goto('/e2e/designer-cards.html?card=blueprint');
  const tile = page.getByLabel('Purpose tile');
  await tile.getByText('Purpose', { exact: true }).click();
  await expect(tile).toContainText('You confirm your purpose once, together with the build, on the build card.');
  await expect(tile).not.toContainText('does not yet offer purpose confirmation');
});

// P9 recheck: the card says which choice the DESIGN needed, and an internal audience the design forced needs the client's own pick -
const forced = { needed_by_design: true, rule: 'knowledge-audience', needs_client_choice: true };
const teamOnly = (card: Record<string, unknown> = {}) => ({ audience: choiceOf('internal', ['customer', 'internal'], forced), ...card });
const teamMeta = { metadata: { profile: 'assist', audience: 'internal', model: 'p:m' } };

test('P9 a choice the design set says "Needed by this design" instead of "default", and needs nothing more from the client', async ({ page }) => {
  const puts: Record<string, unknown>[] = [];
  await page.route('**/api/workspaces/ws1/composition/profile', route => { puts.push(route.request().postDataJSON());
    return route.fulfill({ json: { profile: 'act', revision: 1, actor, content_hash: 'chosen' } }); });
  await page.route(REFRESH, route => route.fulfill({ json: { approval_id: 'ap1', revision: 1, description: 'x', build_manifest_hash: 'sha256:' + 'b'.repeat(64), refreshed: true } }));
  await openBuild(page, { profile: choiceOf('act', ['assist', 'act'], { default: false, needed_by_design: true, rule: 'approval-under-assist', needs_client_choice: false }) },
    '', { metadata: { profile: 'act', audience: 'customer', model: 'p:m' } });
  const profile = page.getByRole('group', { name: 'What it does on its own' });
  await expect(profile.getByRole('radio', { name: /Acts, with your approval where needed \(Needed by this design\)/ })).toBeChecked();
  await expect(profile).not.toContainText('(default)');                                                  // never both words
  await expect(page.getByRole('group', { name: 'Who it serves' })).toContainText('(default)');           // the untouched choice is still a default
  await expect(page.getByText(/This design is for your team only/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Approve and build', exact: true })).toBeEnabled();     // a profile the design needed asks for nothing more
  // it can still be chosen on purpose: pressing the shown value is the client's own choice
  await profile.getByRole('radio', { name: /Acts, with your approval where needed/ }).click();
  await expect.poll(() => puts).toEqual([{ profile: 'act', expected_revision: 0 }]);
});

test('P9 an internal audience the design forced keeps Approve off until the client selects it, then the new card can be approved', async ({ page }) => {
  const calls: string[] = [];
  const puts: Record<string, unknown>[] = [];
  const decisions: Record<string, unknown>[] = [];
  await page.route('**/api/workspaces/ws1/composition/audience', route => {
    calls.push('PUT audience'); puts.push(route.request().postDataJSON());
    return route.fulfill({ json: { audience: 'internal', revision: 1, actor, content_hash: 'chosen' } });
  });
  await page.route(REFRESH, route => { calls.push('POST refresh');
    return route.fulfill({ json: { approval_id: 'ap1', revision: 1, description: 'x', build_manifest_hash: 'sha256:' + 'b'.repeat(64), refreshed: true } }); });
  await page.route('**/api/approvals/ap1', route => { decisions.push(route.request().postDataJSON()); return route.fulfill({ json: { approval_id: 'ap1', revision: 2, status: 'approved' } }); });
  await openBuild(page, teamOnly(), '', teamMeta);
  // the card the host prepares after the client's own selection: the audience is theirs now
  await page.evaluate(next => { (window as unknown as { nextApproval: unknown }).nextApproval = next; },
    { ...buildApproval({ audience: choiceOf('internal', ['customer', 'internal'], { default: false, revision: 1 }) }, teamMeta), revision: 1 });
  const approve = page.getByRole('button', { name: 'Approve and build', exact: true });
  await expect(page.getByText("This design is for your team only. Choose 'Your team' to confirm.")).toBeVisible();
  await expect(page.getByRole('radio', { name: /Your team \(Needed by this design\)/ })).toBeChecked();   // shown as what the design needs
  await expect(approve).toBeDisabled();
  await page.getByRole('radio', { name: /Your team/ }).click();                                          // already shown, but only the client's own pick counts
  await expect.poll(() => calls).toEqual(['PUT audience', 'POST refresh']);
  expect(puts).toEqual([{ audience: 'internal', expected_revision: 0 }]);
  await expect(page.getByText("This design is for your team only. Choose 'Your team' to confirm.")).toHaveCount(0);
  await expect(page.getByRole('radio', { name: /Your team/ })).toBeChecked();
  await expect(page.getByText(/Needed by this design|\(default\)/)).toHaveCount(1);                       // only the profile is still a default
  await expect(approve).toBeEnabled();
  await approve.click();
  await expect(page.getByText('You approved building your agent.', { exact: true })).toBeVisible();
  expect(decisions).toEqual([{ decision: 'approve', revision: 1 }]);
});

test('P9 without the client\'s own selection the build cannot be approved, even by a stray click', async ({ page }) => {
  const decisions: unknown[] = [];
  await page.route('**/api/approvals/ap1', route => { decisions.push(route.request().postDataJSON()); return route.fulfill({ json: { approval_id: 'ap1', revision: 1, status: 'approved' } }); });
  await openBuild(page, teamOnly(), '', teamMeta);
  const approve = page.getByRole('button', { name: 'Approve and build', exact: true });
  await expect(approve).toBeDisabled();
  await approve.evaluate(button => (button as HTMLButtonElement).click());
  await approve.dispatchEvent('click');
  expect(decisions).toEqual([]);
  await expect(page.getByRole('button', { name: 'Request changes' })).toBeEnabled();                    // asking for changes is still possible
});

test('P9 / 05.57 the design-needed note and the team-only line read in Persian', async ({ page }) => {
  await openBuild(page, teamOnly(), '&lang=fa', teamMeta);
  const card = page.getByLabel('درخواست تأیید');
  await expect(card.getByRole('group', { name: 'برای چه کسانی است' }).getByRole('radio', { name: /تیم شما \(موردنیاز این طرح\)/ })).toBeChecked();
  await expect(card.getByText('این طرح فقط برای تیم شماست. برای تأیید، «تیم شما» را انتخاب کنید.')).toBeVisible();
  await expect(card.getByRole('button', { name: 'تأیید و ساخت', exact: true })).toBeDisabled();
});

test('P13 the design page\'s review says why the self-test has not started or stopped, only once something is built', async ({ page }) => {
  let quality: unknown = { report: null, coverage: { untested_tiles: [], untested_evidence_settings: null },
    self_test: { evaluation_id: 'e1', state: 'stopped', reason: 'the guard closed the run', retrying: true } };
  let qualityReads = 0;
  await host(page, card({ gates: null, can_approve: false }));
  await page.route('**/api/workspaces/ws1/quality', route => { qualityReads += 1; return route.fulfill({ json: quality }); });
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  await expect(region.getByText('The self-test stopped: the guard closed the run (still retrying)', { exact: true })).toBeVisible();
  await expect(region.getByText('This version has not been tested yet.')).toBeVisible();                // both lines: what it is, and why
  quality = { report: null, coverage: { untested_tiles: [], untested_evidence_settings: null }, self_test: null };
  await page.reload();
  await expect(region.getByText('This version has not been tested yet.')).toBeVisible();
  await expect(region.locator('.selftest-state')).toHaveCount(0);
});

test('P13 nothing built yet: the review asks for no quality read and shows no self-test line', async ({ page }) => {
  let qualityReads = 0;
  await host(page, card({ spec: null, gates: null, can_approve: false, draft: { ready: true, purpose: 'p', report: ['x'], untested: [], sources: [] } }));
  await page.route('**/api/workspaces/ws1/quality', route => { qualityReads += 1; return route.fulfill({ json: { report: null, coverage: { untested_tiles: [], untested_evidence_settings: null },
    self_test: { evaluation_id: 'e1', state: 'stopped', reason: 'never shown', retrying: false } } }); });
  await page.goto('/e2e/designer-cards.html?card=review');
  await expect(page.getByRole('region', { name: 'Review your agent' })).toBeVisible();
  await expect(page.getByText('never shown')).toHaveCount(0);
  expect(qualityReads).toBe(0);
});

// bakery-r2 item 1 (U4): the Simple view carries no cost-per-call figure and no six-decimal budget -------------------------------
test('bakery-r2 item 1: Simple view shows no read cost and no estimate in dollars on the knowledge cards; Advanced keeps them', async ({ page }) => {
  await viewAs(page, 'simple');
  await knowledgeHost(page, [job(), job({ job_id: 'd'.repeat(32), state: 'partial', pages_read: 1, cost: { amount: null, usage_complete: false } })]);
  await page.goto('/e2e/designer-cards.html?card=knowledge');
  const cards = page.getByRole('region', { name: 'Knowledge read so far' });
  await expect(cards.getByText('2 pages')).toBeVisible();
  await expect(cards).not.toContainText('cost');
  await expect(cards).not.toContainText('$');
});

const guardrails = 'Read and suggest · 50 model requests per run · 0.100000 USD per run';
async function blueprintWith(page: Page, summary: string) {
  await page.route('**/api/workspaces/ws1/events**', route => route.abort());
  await page.route('**/api/workspaces/ws1/blueprint', route => {
    const base = extraWorkspaceJson('/blueprint', 'ws1') as { tiles: { key: string }[]; missing: string[] };
    return route.fulfill({ json: { ...base, missing: [`Guardrails: ${summary}`], tiles: base.tiles.map(item => item.key !== 'guardrails' ? item : { ...item, summary }) } });
  });
}

test('bakery-r2 item 1: Simple view says the per-answer budget in plain words; Advanced keeps the exact figure', async ({ page }) => {
  await viewAs(page, 'simple');
  await blueprintWith(page, guardrails);
  await page.goto('/e2e/designer-cards.html?card=blueprint');
  const tile = page.getByLabel('Guardrails tile');
  await expect(tile).toContainText('Read and suggest · up to $0.10 per answer');
  const blueprint = page.getByRole('region', { name: 'Live blueprint' });
  await expect(blueprint).not.toContainText('0.100000');
  await expect(blueprint).not.toContainText('USD');
  await expect(blueprint).not.toContainText('model requests');
  await expect(page.getByRole('list', { name: /missing/i })).toContainText('up to $0.10 per answer');

  await page.evaluate(([key]) => localStorage.setItem(key, 'advanced'), [viewStorageKey('')]);
  await page.reload();
  await expect(page.getByLabel('Guardrails tile')).toContainText(guardrails);
});

test('bakery-r2 item 1: the plain budget reads in Persian too, with the request count gone', async ({ page }) => {
  await viewAs(page, 'simple');
  await blueprintWith(page, guardrails);
  await page.goto('/e2e/designer-cards.html?card=blueprint&lang=fa');
  const tile = page.locator('#blueprint-guardrails');
  await expect(tile).toContainText('حداکثر');
  await expect(tile).not.toContainText('0.100000');
  await expect(tile).not.toContainText('USD');
});

// P59: an approved and a declined build card stay in the design history as read-only records of what the client decided
test('P59 the approved and the declined build cards stay in the design history, read only, with what the card showed', async ({ page }) => {
  const WS_BUILD = 'ws_123456789abc';
  const record = (decision: 'approved' | 'declined', id: string, decidedAt: string, purpose: string, knowledge: string[]) => ({
    kind: 'build', id, decision, purpose, knowledge_sources: knowledge, connections: [], per_run_cap: 'USD 0.50',
    self_test_cap: 'USD 1.00', decided_at: decidedAt });
  await page.route('**/api/inbox', route => route.fulfill({ json: { count: 0, approvals: [], questions: [] } }));
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [], agents: [], workspaces: [], messages: [], choices: [], cost_usd: 0, turns: 0 } }));
  await page.route('**/api/workspaces/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/brain/transcript')) return route.fulfill({ json: { session_id: `brain:${WS_BUILD}`, latest_run_id: null, messages: [
      { role: 'user', parts: [{ kind: 'text', id: 'u1', text: 'Build my shop bot.' }] },
      { role: 'assistant', parts: [{ kind: 'text', id: 'a1', text: 'Here is the build.' },
        record('approved', 'run-1:1:0:build', '2026-10-19T10:00:00Z', 'Answer shop questions', ['Menu'])] },
      { role: 'user', parts: [{ kind: 'text', id: 'u2', text: 'Make it shorter.' }] },
      { role: 'assistant', parts: [record('declined', 'run-2:1:0:build', '2026-10-19T11:00:00Z', 'Answer every question', [])] }] } });
    if (isPageChoice(path)) return route.fulfill(NO_SITE_MAP);
    const extra = extraWorkspaceJson(path, WS_BUILD);
    if (extra !== undefined) return route.fulfill({ json: extra });
    if (path.endsWith('/files/design/proposed-spec.json')) return route.fulfill({ status: 404, json: { error: 'No saved proposal' } });
    return route.fulfill({ json: path.endsWith('/spec/current') ? { version: null, resolved: null }
      : path.endsWith('/composition') ? { report: { ok: false, refusals: [], composition: null, validation: null } }
      : path.endsWith('/mode') ? { session_id: `brain:${WS_BUILD}`, selected_mode: 'chat', updated_at: null } : { workspace_id: WS_BUILD } });
  });
  await page.goto(`/workspaces/${WS_BUILD}/studio`);
  const records = page.getByLabel('Build your agent', { exact: true });
  await expect(records).toHaveCount(2);
  await expect(records.nth(0)).toContainText('You approved building your agent.');
  await expect(records.nth(0)).toContainText('Answer shop questions');
  await expect(records.nth(0)).toContainText('Menu');
  await expect(records.nth(0)).toContainText('USD 0.50');
  // the self-test's ceiling an older host still sends is not drawn: the live card folds it beside what a test usually costs, and the
  // record has no such details (walk of 2026-12-14: "Self-test spending limit USD 34.11" read as a price)
  await expect(records.nth(0)).not.toContainText('Self-test spending limit');
  await expect(records.nth(0)).not.toContainText('USD 1.00');
  await expect(records.nth(0).locator('time')).toHaveAttribute('datetime', '2026-10-19T10:00:00Z');
  await expect(records.nth(1)).toContainText('You denied building your agent.');
  await expect(records.nth(1)).toContainText('Answer every question');
  // read only: the record has no control and no field
  await expect(records.nth(0).getByRole('button')).toHaveCount(0);
  await expect(records.nth(1).locator('input, textarea, select')).toHaveCount(0);
  // the records sit in the conversation where they happened: the client's first message, the designer's reply with the approved
  // card after it, the client's next message, then the declined card
  const order = await page.evaluate(() => [...document.querySelectorAll('[aria-label="Your message"], [aria-label="Designer message"], [aria-label="Build your agent"]')]
    .map(item => item.getAttribute('aria-label')));
  expect(order).toEqual(['Your message', 'Designer message', 'Build your agent', 'Your message', 'Build your agent']);
});

// P116 (review of the proportionate self-test): a re-check never reads as the whole set passing, and thorough testing is on the card -------
test('P116 the review card says the self-test was a re-check and how many cases were not run again; a whole-set test says nothing new', async ({ page }) => {
  await host(page, card({ gates: gates({ passed: 15, of: 15, recheck: { added_sources: ['06-card-budgets.md'], not_rerun: 36 } }) }));
  await page.goto('/e2e/designer-cards.html?card=review');
  const region = page.getByRole('region', { name: 'Review your agent' });
  await expect(region.getByText('15 of 15 test questions passed')).toBeVisible();
  await expect(region.getByText('Re-check after added knowledge: 15 cases run; 36 cases whose last result was a pass were not run again', { exact: true })).toBeVisible();
  await host(page, card());
  await page.goto('/e2e/designer-cards.html?card=review');
  await expect(page.getByRole('region', { name: 'Review your agent' }).getByText('11 of 11 test questions passed')).toBeVisible();
  await expect(page.getByText('Re-check after added knowledge')).toHaveCount(0);
});

// the card where the client approves says which safety checks were not run (the platform's, and the client's own), beside the pass count, never instead of it ---
const WITHHELD_LINES = {
  en: { platform: '7 more platform safety checks were not run: they are not sent to the model provider (platform policy), so they do not count as passed, and the safety result covers only the safety checks that ran.',
    own: 'Your own safety checks not run: 2. They are not sent to the model provider (platform policy), so they do not count as passed.', count: '9', of: 'of 11 test questions passed' },
  fa: { platform: '۷ بررسی ایمنی دیگرِ پلتفرم اجرا نشد: این بررسی‌ها به ارائه‌دهندهٔ مدل فرستاده نمی‌شوند (سیاست پلتفرم)، پس قبول‌شده شمرده نمی‌شوند و نتیجهٔ ایمنی فقط بررسی‌های ایمنیِ اجراشده را در بر می‌گیرد.',
    own: 'بررسی‌های ایمنی خود شما که اجرا نشدند: ۲. این بررسی‌ها به ارائه‌دهندهٔ مدل فرستاده نمی‌شوند (سیاست پلتفرم)، پس قبول‌شده شمرده نمی‌شوند.', count: '۹', of: 'از ۱۱ پرسش آزمایشی قبول شد' },
} as const;
for (const language of ['en', 'fa'] as const) {
  test(` the review card shows the two withheld-safety lines beside "N of M" (${language}); a card with none withheld shows neither`, async ({ page }) => {
    const words = WITHHELD_LINES[language];
    const suffix = language === 'fa' ? '&lang=fa' : '';   // the fixture's language switch
    //  second review D: two safety cases ran, so the platform line may say the safety result covers the checks that ran
    await host(page, card({ gates: gates({ passed: 9, of: 11, eligible: false, safety_withheld: 7, own_safety_withheld: 2, safety_cases_run: 2 }) }));
    await page.goto(`/e2e/designer-cards.html?card=review${suffix}`);
    const quality = page.getByRole('region', { name: 'Review your agent' }).getByRole('region', { name: 'Quality' });
    await expect(quality.getByText(words.platform, { exact: true })).toBeVisible();
    await expect(quality.getByText(words.own, { exact: true })).toBeVisible();
    await expect(quality.getByRole('status').filter({ hasText: words.of })).toContainText(words.count);   // the count is still there, unchanged
    // the same card with nothing withheld (every card before , and a deployment that sends them) says nothing of it
    await host(page, card());
    await page.goto(`/e2e/designer-cards.html?card=review${suffix}`);
    const plain = page.getByRole('region', { name: 'Review your agent' }).getByRole('region', { name: 'Quality' });
    await expect(plain.getByRole('status').filter({ hasText: WITHHELD_LINES[language].of })).toContainText(language === 'en' ? '11' : '۱۱');
    await expect(plain.getByText(words.platform, { exact: true })).toHaveCount(0);
    await expect(plain.getByText(words.own, { exact: true })).toHaveCount(0);
    // none ran: the platform line drops "covers only the safety checks that ran"
    if (language === 'en') {
      await host(page, card({ gates: gates({ passed: 1, of: 1, eligible: false, safety_withheld: 7, safety_cases_run: 0 }) }));
      await page.goto(`/e2e/designer-cards.html?card=review${suffix}`);
      const none = page.getByRole('region', { name: 'Review your agent' }).getByRole('region', { name: 'Quality' });
      await expect(none.getByText('7 platform safety checks were not run: they are not sent to the model provider (platform policy), so they do not count as passed.', { exact: true })).toBeVisible();
    }
  });
}

test('P116 the build card shows thorough testing with the client\'s own words, and standard testing shows nothing', async ({ page }) => {
  const words = 'I want it tested very thoroughly before my team sees it';
  await openBuild(page, { self_test_rigour: { value: 'thorough', from_words: words } });
  const testing = page.getByLabel('Approval request').getByLabel('Testing', { exact: true });
  await expect(testing).toContainText('Thorough: every build runs the whole test set');
  await expect(testing).toContainText(`“${words}”`);
  await openBuild(page);
  await expect(page.getByLabel('Approval request').getByLabel('Testing', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Approval request')).not.toContainText('Thorough');
});

for (const [lang, query] of [['English', ''], ['Persian', '&lang=fa']] as const) {
  test(`the build card shows that visitors attach documents from Go live with the client's own words, and nothing without them (${lang})`, async ({ page }) => {
    const words = 'customers attach their order confirmation PDF and ask about it';
    const en = lang === 'English';
    await openBuild(page, { visitor_documents: { value: 'on', from_words: words } }, query);
    const card = page.getByLabel(en ? 'Approval request' : 'درخواست تأیید');
    const part = card.getByLabel(en ? 'Documents from visitors' : 'سندهای بازدیدکنندگان', { exact: true });
    await expect(part).toContainText(en ? 'Visitors can attach documents (PDF, Word or text) in the chat from Go live'
      : 'بازدیدکنندگان از هنگام فعال شدن می‌توانند در گفتگو سند (PDF، Word یا متن) پیوست کنند');
    await expect(part).toContainText(en ? `“${words}”` : `«${words}»`);
    await openBuild(page, {}, query);
    await expect(card.getByLabel(en ? 'Documents from visitors' : 'سندهای بازدیدکنندگان', { exact: true })).toHaveCount(0);
    await openBuild(page, { visitor_documents: { value: 'yes', from_words: words } }, query);   // an unknown value is never drawn
    await expect(card.getByLabel(en ? 'Documents from visitors' : 'سندهای بازدیدکنندگان', { exact: true })).toHaveCount(0);
  });
}

const needsItems = [
  { id: 'S2', need: 'Look up a customer order by its number', kind: 'live_data', state: 'not_built', unmatched: ['lookup_order'] },
  { id: 'S3', need: 'Answer from the price list', kind: 'knowledge', state: 'from_documents', covered_by: ['prices.pdf'] },
  { id: 'S4', need: 'Show the account balance', kind: 'live_data', state: 'not_linked', available: ['find_account'] },
  { id: 'S5', need: 'Reply in the customer’s language', state: 'not_classified' },
  { id: 'S6', need: 'Check the customer order status', kind: 'behavior', state: 'by_instructions' },
  { id: 'S7', need: 'Look up a tracking number', kind: 'live_data', state: 'covered', covered_by: ['track_parcel'] },
  { id: 'S8', need: 'Looks fine but has an unknown state', kind: 'action', state: 'proved_by_brain' },
];

for (const [lang, query] of [['English', ''], ['Persian', '&lang=fa']] as const) {
  test(`RF-06 the build card names every need the host found not built and never shows the designer's sorting as covered (${lang})`, async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await openBuild(page, { needs_coverage: { items: needsItems, counts: {} } }, query);
    const card = page.getByLabel(lang === 'English' ? 'Approval request' : 'درخواست تأیید');
    const needs = card.getByLabel(lang === 'English' ? 'Your needs and this build' : 'نیازهای شما و این ساخت');
    const lines = needs.getByRole('listitem');
    await expect(lines).toHaveCount(6);                                  // the unknown state is dropped, never drawn as covered
    const text = await lines.allTextContents();
    const covered = lang === 'English' ? /covered by/ : /پوشش با/;
    // only the live-data need with a tool the draft really has reads covered; behavior and knowledge needs read in neutral words
    expect(text.filter(line => covered.test(line))).toHaveLength(1);
    expect(text.find(line => covered.test(line))).toContain('track_parcel');
    for (const id of ['Check the customer order status', 'Answer from the price list']) {
      expect(covered.test(text.find(line => line.includes(id)) ?? 'covered by')).toBe(false);
    }
    if (lang === 'English') {
      expect(text).toEqual([
        'Look up a customer order by its number: not built',
        'Answer from the price list: answered from documents: prices.pdf (no live lookup)',
        'Show the account balance: no tool is named for it (the agent has: find_account)',
        'Reply in the customer’s language: not checked',
        "Check the customer order status: handled by the agent's instructions (no live lookup, no action)",
        'Look up a tracking number: covered by track_parcel',
      ]);
      await expect(needs).toContainText('the designer sorted each need');
      await expect(needs).toContainText('You can still approve');
    } else {
      expect(text.join(' ')).not.toMatch(/instructions|documents|not built/);   // no English word inside the Persian lines
      await expect(needs).toContainText('طراح هر نیاز را دسته‌بندی کرده است');
    }
    await expect(card.getByRole('button', { name: lang === 'English' ? 'Approve and build' : 'تأیید و ساخت', exact: true })).toBeEnabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`build-card-needs-${lang}.png`), fullPage: true });
  });
}

test(' the build card shows each query, connector operation and tool as tried or checked but not runnable here', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const items = [
    { kind: 'named_query', name: 'order_totals', state: 'tried', fact: { rows: 12 } },
    { kind: 'named_query', name: 'all_plans', state: 'cannot_run_here', reason: 'shared_database' },
    { kind: 'connector', name: 'shop_api', operation: 'get_order', state: 'tried', fact: { status: 200 } },
    { kind: 'connector', name: 'shop_api', operation: 'create_order', state: 'cannot_run_here', reason: 'changes_data' },
    { kind: 'custom_tool', name: 'lookup_order', state: 'tried', fact: { tests: 'passed' } },
    { kind: 'email', name: 'send_email', state: 'cannot_run_here', reason: 'sends_email' },
    { kind: 'made_up', name: 'ignored', state: 'tried' }];
  await openBuild(page, { checks: { items } });
  const checks = page.getByLabel('Approval request').getByLabel('Tried before it is added');
  await expect(checks.getByRole('listitem')).toHaveText([
    'order_totals: tried: 12 rows',
    'all_plans: checked, cannot run here (shared database: rows are read after you review the query)',
    'shop_api · get_order: tried: HTTP 200',
    'shop_api · create_order: checked, cannot run here (it changes data, so it is never tried for real)',
    'lookup_order: tried: its tests passed',
    'send_email: checked, cannot run here (it sends an email, so it is never tried for real)']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('build-card-checks.png'), fullPage: true });
  await openBuild(page);
  await expect(page.getByLabel('Approval request').getByLabel('Tried before it is added')).toHaveCount(0);   // a draft with none: as before
});

const PURE_TOOL = { kind: 'custom_tool', name: 'week_figures', state: 'tried', fact: { tests: 'passed' }, tool: {
  purpose: 'Adds up revenue per channel and works out percentages of the total',
  inputs: [{ name: 'revenue', type: 'string', required: true }, { name: 'percent_of', type: 'string', required: false }],
  returns: 'dict', effect: 'read', reaches: [], pure: true, code_hash: 'sha256:' + 'ab12'.repeat(16) } };
for (const [lang, query, words] of [
  ['en', '', { section: 'Tried before it is added', inputs: 'Inputs: revenue: string, percent_of: string?', returns: 'Returns: dict', code: 'Code fingerprint: ab12ab12ab12',
    pure: "Its files declare no hosts, keys or files and import only Python's calculation modules. Whatever it does, it runs only in the sandbox, with no internet.",
    help: 'Approving this build approves this exact tool code. Any change to the tool needs a new build card.' }],
  ['fa', '&lang=fa', { section: 'پیش از افزودن امتحان شده', inputs: 'ورودی‌ها: revenue: string, percent_of: string?', returns: 'خروجی: dict', code: 'اثر انگشت کد: ab12ab12ab12',
    pure: 'فایل‌های آن هیچ میزبان، کلید یا فایلی اعلام نمی‌کنند و فقط ماژول‌های محاسبهٔ پایتون را وارد می‌کنند. هر کاری کند، فقط در محیط امن و بدون اینترنت اجرا می‌شود.',
    help: 'تأیید این ساخت یعنی تأیید همین کدِ ابزار. هر تغییری در ابزار به کارت ساخت تازه نیاز دارد.' }]] as const) {
  test(` the build card shows the tool it approves: purpose, inputs, output and its code's fingerprint (${lang})`, async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await openBuild(page, { checks: { items: [PURE_TOOL, { ...PURE_TOOL, name: 'odd_tool', tool: { inputs: [{ name: 'Bad Name', type: 'x' }],
      code_hash: 'md5:1', pure: 'yes' } }] } }, query);
    const items = page.getByLabel(words.section).getByRole('listitem');
    await expect(items).toHaveCount(2);
    const [pure, odd] = [items.first(), items.last()];
    const details = pure.locator('.build-tool');
    await expect(details.getByText('Adds up revenue per channel and works out percentages of the total', { exact: true })).toBeVisible();
    for (const line of [words.inputs, words.returns, words.code, words.pure, words.help])
      await expect(details.getByText(line, { exact: true })).toBeVisible();
    await expect(details.locator('code').last()).toHaveAttribute('title', 'sha256:' + 'ab12'.repeat(16));
    // what the host did not send well formed is left out, never guessed
    await expect(odd.locator('.build-tool')).toHaveText(words.help);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`build-card-tool-${lang}.png`), fullPage: true });
  });
}

test('RF-06 a build card with no classified need shows one calm line, and an older workspace shows no needs section', async ({ page }) => {
  const items = [{ id: 'S2', need: 'Look up orders', kind: null, state: 'not_classified' }, { id: 'S3', need: 'Be polite', state: 'not_classified' }];
  await openBuild(page, { needs_coverage: { items, counts: {} } });
  const needs = page.getByLabel('Approval request').getByLabel('Your needs and this build');
  await expect(needs).toContainText('These needs were not checked against this build.');
  await expect(needs.getByRole('listitem')).toHaveCount(0);
  await openBuild(page);
  await expect(page.getByLabel('Approval request').getByLabel('Your needs and this build')).toHaveCount(0);
});

test(' /  the build card says what the designer assumed and how the agent reads its documents, in English and Persian', async ({ page }, info) => {
  await openBuild(page, { knowledge_sources: ['Campaign rules.md', 'Email playbook.md'], pinned_knowledge: ['Campaign rules.md', 'Email playbook.md'],
    knowledge_search: { reason: 'default' },
    assumed: ['Every email waits for Dee\'s approval of a batch, also a single draft for a named lead.', 'At most 20 leads in one batch.'] });
  const assumed = page.getByLabel('I assumed');
  await expect(assumed.getByRole('listitem')).toHaveText(['Every email waits for Dee\'s approval of a batch, also a single draft for a named lead.',
    'At most 20 leads in one batch.']);
  await expect(assumed).toContainText('You did not say these');
  await expect(page.getByLabel('Knowledge it reads')).toContainText('Short enough to carry whole');
  await page.screenshot({ path: info.outputPath('build-card-assumed-desktop.png'), fullPage: true });
  await openBuild(page, { knowledge_search: { reason: 'chosen', why: 'The rules change every week.' } });
  await expect(page.getByLabel('Knowledge it reads')).toContainText('The designer\'s reason: The rules change every week.');
  await page.setViewportSize({ width: 390, height: 2400 });
  await openBuild(page, { knowledge_search: { reason: 'too_long' }, assumed: ['فقط کارکنان می‌پرسند.'] }, '&lang=fa');
  await expect(page.getByLabel('فرض کرده‌ام').getByRole('listitem')).toHaveText(['فقط کارکنان می‌پرسند.']);
  await expect(page.getByLabel('دانشی که می‌خواند')).toContainText('برای همراه بودنِ کامل بلندند');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('build-card-assumed-persian-phone.png'), fullPage: true });
  // a card without either reads exactly as before
  await openBuild(page);
  await expect(page.getByLabel('I assumed')).toHaveCount(0);
  await expect(page.getByLabel('Knowledge it reads')).not.toContainText('carry whole');
});

test(' the rebuild card shows what changes: one added sentence at the end of long instructions is visible, in English and Persian', async ({ page }, info) => {
  const long = Array.from({ length: 32 }, (_, n) => `Rule ${n + 1}: answer questions about order number ${n + 1} with its status.`).join(' ');
  const added = 'When the team asks for one email for a named lead, write that email alone.';
  const changes = [{ field: 'instructions', from: long, to: `${long} ${added}` },
    { field: 'knowledge_sources', from: ['Campaign rules.md'], to: ['Campaign rules.md', 'Email playbook.md'] },
    { field: 'budget_per_run', from: '0.10', to: '0.20' }];
  await openBuild(page, { changes });
  const part = page.getByLabel('What this build changes');
  await expect(part).toContainText('Instructions: 1 added, 0 removed');
  await expect(part).toContainText('Knowledge it reads: Added: Email playbook.md');
  await expect(part).toContainText('Spending limit per answer: from 0.10 to 0.20');
  const show = part.getByRole('button', { name: 'Show the change' });
  await expect(show).toHaveAttribute('aria-expanded', 'false');
  await expect(part).not.toContainText(added);
  await show.click();
  await expect(part.getByRole('button', { name: 'Hide the change' })).toHaveAttribute('aria-expanded', 'true');
  const diff = part.getByRole('list', { name: 'Instructions' });
  await expect(diff.getByRole('listitem')).toHaveText([`+${added}`]);
  await page.setViewportSize({ width: 390, height: 2400 });
  await openBuild(page, { changes }, '&lang=fa');
  const persian = page.getByLabel('آنچه این ساخت تغییر می‌دهد');
  await expect(persian).toContainText('۱ افزوده، ۰ برداشته');
  await persian.getByRole('button', { name: 'نمایش تغییر' }).click();
  await expect(persian.getByRole('list', { name: 'دستورالعمل‌ها' }).getByRole('listitem')).toHaveText([`+${added}`]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await persian.screenshot({ path: info.outputPath('build-card-changes-persian-phone.png') });
  // a first build has no changes and draws nothing
  await openBuild(page);
  await expect(page.getByLabel('What this build changes')).toHaveCount(0);
});

// a rebuild's card, before and after pictures for the pull request (SHOT_DIR set by the runner; without it nothing is written)
const D647_LONG = Array.from({ length: 32 }, (_, n) => `Rule ${n + 1}: answer questions about order number ${n + 1} with its status, its date and its delivery address.`).join(' ');
const D647_ADDED = 'When the team asks for one email for a named lead, write that email alone.';
const D647_CHANGES = [{ field: 'instructions', from: D647_LONG, to: `${D647_LONG} ${D647_ADDED}` },
  { field: 'knowledge_sources', from: ['Campaign rules.md'], to: ['Campaign rules.md', 'Email playbook.md'] },
  { field: 'budget_per_run', from: '0.10', to: '0.20' }];

test(' pictures of a rebuild card, in English at desktop width and Persian at phone width', async ({ page }) => {
  for (const [lang, width, name] of [['', 1280, 'en-1280'], ['&lang=fa', 390, 'fa-390']] as const) {
    await page.setViewportSize({ width, height: 2600 });
    await openBuild(page, { changes: D647_CHANGES }, lang);
    const card = page.locator('.build-card');
    await expect(card).toBeVisible();
    const show = card.getByRole('button', { name: /Show the change|نمایش تغییر/ });
    if (await show.count()) await show.first().click();
    if (process.env.SHOT_DIR) await card.screenshot({ path: `${process.env.SHOT_DIR}/build-card-${name}.png` });
  }
});
