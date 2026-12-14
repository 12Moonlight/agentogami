import { expect, test, type Page } from '@playwright/test';
import { gates, HASH, host, KEY, live, liveNow, phase, review, wid } from './agent-page-fixtures';
import { openAgentTab } from './agent-tabs';
import { viewAs } from './view-as';

/** Agent page track (brief 2026-10-23, designs C and C2): five tabs with a More menu, "Where it works", the plain right-hand cards with
 * Technical details, the brain's header, the paperclip and the Chat | Work switch (both views). The mock host answers each read the
 * page makes; nothing here starts a run or writes. */

const row = (page: Page) => page.getByRole('navigation', { name: 'Agent tabs', exact: true });
const more = (page: Page) => page.locator('.agent-tabs-more-button');
/** Studio redesign slice 2: the status strip in place of the header's version badges. */
const strip = (page: Page) => page.getByRole('region', { name: 'Where things stand' });
/** Slice 3: decisions are cards in the conversation; the review panel is Advanced's, as information. */
const goLiveCard = (page: Page) => page.getByRole('region', { name: 'Go live', exact: true });

test('slice 5: the row has Talk, Use your agent, Conversations and Settings; every older address opens where its content went (Numbers opens Conversations)', async ({ page }) => {
  await host(page);
  await page.goto(`/workspaces/${wid}/agent/design`);
  await expect(row(page).getByRole('link')).toHaveText(['Talk to Brain', 'Use your agent', 'User Chats', 'Settings']);
  await expect(more(page)).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Message your designer' })).toBeVisible();            // /agent/design is Talk to Brain
  for (const [key, heading, now] of [['conversations', 'User Chats', 'conversations'], ['quality', 'Tests', 'advanced/tests'], ['live', 'Use your agent', 'use'],
    ['knowledge', 'Settings', 'settings'], ['tools', 'Tools', 'advanced/tools'], ['versions', 'Settings', 'settings']] as const) {
    await page.goto(`/workspaces/${wid}/agent/${key}`);
    await expect(page.getByRole('heading', { name: heading, level: 2 }).first(), `/agent/${key} opens ${heading}`).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/agent/${now}$`));
  }
  await page.goto(`/workspaces/${wid}/agent/try`);                                                   // the try console keeps its own page, opened from the try card; not a tab
  await expect(page.getByRole('heading', { name: 'Try & runs', level: 2 }).first()).toBeVisible();
  await expect(page).toHaveURL(/\/agent\/try$/);
  // the numbers are the Conversations inbox's strip; the old address opens it and keeps its query.
  await page.goto(`/workspaces/${wid}/agent/numbers?outcome=all&from=2026-11-23&to=2026-11-24`);
  await expect(page).toHaveURL(/\/agent\/conversations\?outcome=all&from=2026-11-23&to=2026-11-24$/);
  await expect(page.getByRole('heading', { name: 'User Chats', level: 2 }).first()).toBeVisible();
});

test('slice 5: the Advanced sections are a menu of links, reached from the keyboard, the open one marked', async ({ page }) => {
  await host(page);
  await page.goto(`/workspaces/${wid}/agent/settings`);
  await page.getByRole('link', { name: 'Advanced', exact: true }).click();
  const menu = page.getByRole('navigation', { name: 'Advanced sections' });
  await expect(menu.getByRole('link', { name: 'Build record' })).toHaveAttribute('aria-current', 'page');
  await menu.getByRole('link', { name: 'Build record' }).focus();
  await page.keyboard.press('Tab');
  await expect(menu.getByRole('link', { name: 'Tests' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/agent\/advanced\/tests$/);
  await expect(menu.getByRole('link', { name: 'Tests' })).toHaveAttribute('aria-current', 'page');
});

test('slice 5: Files, Checks and Activity are Advanced sections for everyone, in either view; each is its own address', async ({ page }) => {
  await host(page);
  await page.route(url => url.pathname.endsWith('/project'), route => route.fulfill({ status: 404, json: { error: 'No project files yet' } }));   // Files reads it
  for (const [section, heading] of [['files', 'Files'], ['checks', 'Checks'], ['activity', 'Activity']] as const) {
    await page.goto(`/workspaces/${wid}/agent/advanced/${section}`);
    await expect(page.locator('.agent-advanced-body > h2')).toHaveText(heading);   // the section's own title (its screen may repeat it)
    await expect(page).toHaveURL(new RegExp(`/agent/advanced/${section}$`));
  }
});

test('Use your agent: the live state is here as four cards; an agent not live yet links to the review, where Go live stays the one confirmation', async ({ page }) => {
  const posts = await host(page, { review: review({ approval: { approved: true, rejected: false, event_id: 'ev' },
    deliver: { clicked: false, event_id: null, available: true, reasons: [] } }), live: live(), current: { resolved: null, version: 3 } });
  const bodies: Array<Record<string, unknown>> = [];
  await page.route('**/api/workspaces/*/designer/deliver', route => { bodies.push(route.request().postDataJSON()); return route.fulfill({ json: review({ approval: { approved: true, rejected: false, event_id: 'ev' },
    deliver: { clicked: true, event_id: 'ed', available: false, reasons: [] } }) }); });
  await page.goto(`/workspaces/${wid}/agent/live`);                                       // the old address opens the tab
  await expect(page).toHaveURL(/\/agent\/use$/);
  const cards = page.getByRole('group', { name: 'Ways to use this agent' });
  const chat = cards.getByRole('article', { name: 'Chat page', exact: true });
  await expect(chat).toContainText('Not live yet');
  await expect(chat).toContainText('Version 3');
  await expect(cards.getByRole('article', { name: 'Website widget', exact: true })).toContainText('Not set up yet');
  await expect(cards.getByRole('article')).toHaveCount(4);                                // the chat page, the widget, the API and MCP; no Instagram
  await expect(cards.getByRole('article', { name: 'Instagram' })).toHaveCount(0);
  // Ratchet (Opus review of ui/agent-page, important 1): no second Go live button in the tab; the confirmation is bound to the exact version on
  // the review card, and the page header's one Go live (a menu) is that card's own action.
  await expect(page.locator('.agent-tab-content').getByRole('button', { name: 'Go live', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Go live', exact: true })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Go live', exact: true })).toHaveAttribute('aria-haspopup', 'dialog');
  await expect(chat.getByRole('link', { name: 'Review and go live' })).toHaveAttribute('href', `/workspaces/${wid}/agent/design`);
  await chat.getByRole('link', { name: 'Review and go live' }).click();
  await expect(page).toHaveURL(/\/agent\/design$/);
  expect(posts.filter(path => path.endsWith('/deliver'))).toHaveLength(0);
  await goLiveCard(page).getByRole('button', { name: 'Go live', exact: true }).click();
  await expect.poll(() => bodies.length).toBe(1);
  expect(bodies[0].spec_hash).toBe(HASH);
  // "Ask the brain to set it up" (in the widget tab) fills the brain's composer; nothing is sent.
  await page.goto(`/workspaces/${wid}/agent/use`);
  await page.getByRole('tab', { name: 'Website widget', exact: true }).click();
  await page.getByRole('button', { name: 'Ask the brain to set it up' }).click();
  await expect(page.getByRole('textbox', { name: 'Message your designer' })).toHaveValue(/website widget/);
  expect(posts.filter(path => path.endsWith('/runs'))).toEqual([]);
});

test('Use your agent for a live agent: the chat link with Copy link, the website snippet, Stop; and the Agent tab keeps a summary that links here', async ({ page }) => {
  await viewAs(page, 'advanced');   // the review panel is Advanced's since slice 3
  await host(page, { review: review({ approval: { approved: true, rejected: false, event_id: 'ev' }, deliver: { clicked: true, event_id: 'ed', available: false, reasons: [] } }),
    live: liveNow({ snippet: `<script src="http://127.0.0.1:18470/widget.js" data-key="${KEY}" async></script>`, allowed_origins: ['http://127.0.0.1:18470'] }),
    current: { resolved: null, version: 2 } });
  await page.goto(`/workspaces/${wid}/agent/use`);
  const chat = page.getByRole('group', { name: 'Ways to use this agent' }).getByRole('article', { name: 'Chat page', exact: true });
  await expect(chat.getByRole('link', { name: 'Open chat page' })).toHaveAttribute('href', 'http://127.0.0.1:18470/chat');
  await expect(chat.getByRole('button', { name: 'Copy link' })).toBeVisible();
  await expect(chat.getByRole('button', { name: 'Stop' })).toBeVisible();
  await page.getByRole('tab', { name: 'Website widget', exact: true }).click();
  await expect(page.getByRole('group', { name: 'Embed snippet' })).toContainText(`data-key="${KEY}"`);
  await page.goto(`/workspaces/${wid}/agent/design`);
  const summary = page.getByRole('region', { name: 'Review your agent' }).getByRole('region', { name: 'Where it works' });
  await expect(summary).toContainText('Chat page (version 2)');
  await expect(summary).toContainText('Website: set up');
  await summary.getByRole('link', { name: 'Manage' }).click();
  await expect(page).toHaveURL(/\/agent\/use$/);   // the chat page, the widget, the API and MCP are the Use your agent tab
});

test('the strip says which version is live and that a newer one is ready (owner, 2026-11-27; plan 2.2 row 11)', async ({ page }) => {
  await host(page, { review: review(), live: liveNow({ current: false }), current: { resolved: null, version: 3 } });
  await page.goto(`/workspaces/${wid}/agent/design`);
  await expect(strip(page)).toContainText('Live');
  await expect(strip(page).locator('.status-strip-line')).toContainText(/Version 3 is ready.*version 2 is live.*version 3 is built/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Returns helper');
  await page.goto(`/workspaces/${wid}/agent/quality`);       // the strip is on every tab
  await expect(strip(page).locator('.status-strip-line')).toContainText('version 2 is live');
});

//  (owner, 2026-11-27): the designer goes on improving a built agent by itself; a newer built version while an earlier one is live is
// "An improved version is ready", and the one click that switches is Go live on that exact version.
const approvedAndOpen = (over: Record<string, unknown> = {}) => review({ approval: { approved: true, rejected: false, event_id: 'ev' }, current_phase: 'deliver',
  phases: [phase('understand', 'Understand', 'passed'), phase('learn', 'Learn', 'passed'), phase('design', 'Design', 'passed'), phase('build', 'Build', 'passed'),
    phase('self_test', 'Self-test', 'passed'), phase('review', 'Review', 'passed'), phase('deliver', 'Go live', 'open')],
  deliver: { clicked: false, event_id: null, available: true, reasons: [] }, ...over });

test('a newer built version while version 2 is live says an improved version is ready, and its one click switches', async ({ page }) => {
  const posts = await host(page, { review: approvedAndOpen(), live: liveNow({ current: false }), current: { resolved: null, version: 3 } });
  await page.route('**/api/workspaces/*/designer/deliver', route => route.fulfill({ json: approvedAndOpen({ deliver: { clicked: true, event_id: 'go', available: false, reasons: [] } }) }));
  await page.goto(`/workspaces/${wid}/agent/design`);
  const card = page.getByRole('region', { name: 'New version' });
  await expect(card.getByRole('heading', { name: 'Version 3 is ready' })).toBeVisible();
  await expect(card.getByText('Your live agent keeps answering with version 2 until you switch.')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Go live', exact: true })).toHaveCount(0);
  await page.screenshot({ path: '../build/d781-evidence/improved-version-ready.png', fullPage: true });
  expect(posts.filter(path => path.endsWith('/deliver'))).toEqual([]);   // nothing switches before the click
  await card.getByRole('button', { name: 'Switch to version 3', exact: true }).click();
  await expect.poll(() => posts.filter(path => path.endsWith('/designer/deliver')).length).toBe(1);
});

test('the first version going live, or no earlier live version, keeps the plain Go live', async ({ page }) => {
  await host(page, { review: approvedAndOpen(), live: live(), current: { resolved: null, version: 1 } });
  await page.goto(`/workspaces/${wid}/agent/design`);
  await expect(goLiveCard(page).getByRole('button', { name: 'Go live', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'New version' })).toHaveCount(0);
});

test('while the designer works on the built version by itself, the badge reads "Built · improving"', async ({ page }) => {
  await host(page, { review: approvedAndOpen({ improving: true }), live: live(), current: { resolved: null, version: 1 } });
  await page.goto(`/workspaces/${wid}/agent/design`);
  await expect(strip(page).locator('.status-strip-line')).toContainText('your designer is improving it');
  const card = goLiveCard(page);
  await expect(card.getByText('An improved version is being prepared. You can go live with this one now or wait for the new one.')).toBeVisible();
  await page.screenshot({ path: '../build/d781-evidence/built-improving.png', fullPage: true });
});

// Final pass follow-up: "being tested" was said of a built agent with no test for 25 minutes, the designer having stopped to ask a question
// or waiting for an approval. It is said only while the designer is working (it is writing the tests); otherwise it says what is true.
for (const [who, run, tested] of [
  ['the designer is still writing the tests', { run_id: 'run-1', status: 'running', output: null }, true],
  ['the designer stopped to ask a question', { run_id: 'run-1', status: 'completed', output: { questions: [{ id: 'q1' }] } }, false],
  ['the designer waits for an approval', { run_id: 'run-1', status: 'running', output: null, pending_approvals: ['ap-1'] }, false],
  ['the designer has finished and no test was made', { run_id: 'run-1', status: 'completed', output: null }, false],
] as const) {
  test(`a built agent with no test set: ${who}`, async ({ page }) => {
    await host(page, { review: review(), live: live(), run: run as Record<string, unknown> });
    await page.goto(`/workspaces/${wid}/agent/design`);
    const line = strip(page).locator('.status-strip-line');
    await expect(line).toContainText('a version is built');
    if (tested) { await expect(line).not.toContainText('not tested yet'); await expect(line).not.toContainText('being tested'); }
    else { await expect(line).toContainText('not tested yet'); await expect(line).not.toContainText('being tested'); }
    const card = page.getByRole('region', { name: 'Go live' });
    if (tested) {
      // the designer is at work but no test was started: the card says only what is known, and offers no test that would queue behind the turn
      await expect(card).toContainText('Your designer is finishing its turn. You can go live now.');
      await expect(card).not.toContainText('being tested');
      await expect(card.getByRole('button', { name: 'Test my agent first' })).toHaveCount(0);
      await expect(line).not.toContainText('being tested');
    }
    if (!tested) {
      await expect(card).toContainText('It has not been tested yet.');
      await expect(card).not.toContainText('or run the self-test');   // a first self-test needs the designer's test questions
      await expect(card).not.toContainText('being tested');
    }
  });
}

test('in Persian a built agent with no test set and a finished designer says it was not tested, never "being tested"', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  await host(page, { review: review(), live: live(), run: { run_id: 'run-1', status: 'completed', output: null } });
  await page.goto(`/workspaces/${wid}/agent/design`);
  const line = strip(page).locator('.status-strip-line');
  await expect(line).toContainText('هنوز آزمایش نشده');
  await expect(line).not.toContainText('در حال آزمایش');
});

test('a new agent is not live yet; the steps read Listen, Design, Test, Check results, Go live', async ({ page }) => {
  await viewAs(page, 'advanced');   // the review panel is Advanced's since slice 3
  await host(page, { review: review(), live: live() });
  await page.goto(`/workspaces/${wid}/agent/design`);
  await expect(strip(page)).toContainText('Built');
  await expect(strip(page).locator('.status-strip-line')).toContainText('not tested yet');   // built, the designer is done and no test exists: not "being tested"
  const steps = page.getByRole('list', { name: 'Where this agent is' });
  await expect(steps.getByRole('listitem')).toHaveText([/Listen/, /Design/, /Test/, /Check results/, /Go live/]);
  await expect(steps.getByRole('listitem').nth(3)).toHaveAttribute('aria-current', 'step');
  await expect(page.getByRole('region', { name: 'Quality' })).toContainText('18 of 20 test questions passed');
  await expect(page.getByRole('region', { name: 'Quality' }).getByRole('link', { name: 'See every test question and answer' })).toHaveAttribute('href', `/workspaces/${wid}/agent/quality`);
});

test('once Go live was clicked, or while the server is starting it, the strip says it is going live', async ({ page }) => {
  const clicked = review({ approval: { approved: true, rejected: false, event_id: 'ev' }, deliver: { clicked: true, event_id: 'ed', available: false, reasons: [] } });
  await host(page, { review: clicked, live: live(), current: { resolved: null, version: 3 } });
  await page.goto(`/workspaces/${wid}/agent/design`);
  await expect(strip(page)).toContainText('Going live');
  await expect(strip(page)).not.toContainText(/^Built/);
  await page.unroute('**/api/workspaces/*/**');
  await host(page, { review: clicked, live: live({ status: 'starting', step: 'Building the image' }), current: { resolved: null, version: 3 } });
  await page.reload();
  await expect(strip(page).locator('.status-strip-line')).toContainText('Going live, usually about a minute');
});

test('an agent that is live is improved in four steps; a failed review the host still holds Go live on is "Your decision" with its reason', async ({ page }) => {
  await viewAs(page, 'advanced');   // the review panel is Advanced's since slice 3
  const reason = 'The tests do not pass; fix them or accept the risk';
  await host(page, { live: liveNow(), current: { resolved: null, version: 3 },
    review: review({ phases: [phase('understand', 'Understand', 'passed'), phase('learn', 'Learn', 'passed'), phase('design', 'Design', 'passed'), phase('build', 'Build', 'passed'),
      phase('self_test', 'Self-test', 'passed'), phase('review', 'Review', 'failed', [reason]), phase('deliver', 'Go live', 'blocked')],
    gates: gates({ eligible: false, passed: 9, of: 20, failing: ['too few passed'] }), can_approve: false, can_accept_risk: ['overall'], blockers: ['Not ready: too few questions passed'] }) });
  await page.goto(`/workspaces/${wid}/agent/design`);
  const steps = page.getByRole('list', { name: 'Where this agent is' });
  await expect(steps.getByRole('listitem')).toHaveText([/Change/, /Test/, /Your decision/, /Go live/]);
  await expect(steps.getByRole('listitem').nth(2)).toHaveAttribute('data-state', 'attention');
  const card = page.getByRole('region', { name: 'Review your agent' });
  await expect(card.getByRole('list', { name: 'Your decision' })).toContainText(reason);
  await expect(card.getByRole('button', { name: /^Accept/ })).toHaveCount(0);   // owner, 2026-11-27: accepting a risk is needed for nothing
  await expect(card.getByRole('button', { name: 'Approve this version' })).toHaveCount(0);   // decisions are the conversation's cards
  // the Go live card says why it cannot go live, with no button
  await expect(goLiveCard(page).getByRole('list', { name: 'Why it cannot go live yet' })).toContainText('Not ready: too few questions passed');
  await expect(goLiveCard(page).getByRole('button')).toHaveCount(0);
});

test('owner 2026-11-27: with Go live open, a test that did not pass is a step to read ("see the report"), never "needs you" with a warning', async ({ page }) => {
  await viewAs(page, 'advanced');   // the review panel is Advanced's since slice 3
  const reason = 'The tests do not pass; fix them or accept the risk';
  await host(page, { live: live(), review: review({ phases: [phase('understand', 'Understand', 'passed'), phase('learn', 'Learn', 'passed'), phase('design', 'Design', 'passed'),
    phase('build', 'Build', 'passed'), phase('self_test', 'Self-test', 'failed', [reason]), phase('review', 'Review', 'passed'), phase('deliver', 'Go live', 'open')],
    approval: { approved: true, rejected: false, event_id: 'ev' }, deliver: { clicked: false, event_id: null, available: true, reasons: [] },
    gates: gates({ eligible: false, passed: 9, of: 20 }), test: { state: 'issues', passed: 9, of: 20 } }) });
  await page.goto(`/workspaces/${wid}/agent/design`);
  const steps = page.getByRole('list', { name: 'Where this agent is' });
  await expect(steps.getByRole('listitem').nth(2)).toHaveAttribute('data-state', 'report');
  await expect(steps.getByRole('listitem').nth(2)).toContainText('see the report');
  await expect(steps).not.toContainText('needs you');
  const card = page.getByRole('region', { name: 'Review your agent' });
  await expect(card.getByRole('list', { name: 'Test', exact: true })).toHaveCount(0);   // no warning box with the step's reason (the raw record under Technical details keeps the host's words)
  await expect(goLiveCard(page).getByRole('button', { name: 'Go live', exact: true })).toBeEnabled();
  await expect(strip(page)).toContainText('Built');
});

test('an out-of-date step is neutral, not "needs you"; only the first step not done is "current"; the reasons are named for that step', async ({ page }) => {
  await viewAs(page, 'advanced');   // the review panel is Advanced's since slice 3
  const stale = 'The purpose changed after this design was made';
  await host(page, { live: live(), review: review({ approval: { approved: false, rejected: false, event_id: null },
    phases: [phase('understand', 'Understand', 'passed'), phase('learn', 'Learn', 'passed'), phase('design', 'Design', 'out_of_date', [stale]), phase('build', 'Build', 'out_of_date'),
      phase('self_test', 'Self-test', 'failed', ['Two test questions failed']), phase('review', 'Review', 'out_of_date'), phase('deliver', 'Go live', 'blocked')] }) });
  await page.goto(`/workspaces/${wid}/agent/design`);
  const steps = page.getByRole('list', { name: 'Where this agent is' });
  const items = steps.getByRole('listitem');
  await expect(items).toHaveText([/Listen/, /Design/, /Test/, /Check results/, /Go live/]);
  await expect(items.nth(1)).toHaveAttribute('data-state', 'stale');
  await expect(items.nth(1)).not.toContainText('needs you');
  await expect(items.nth(2)).toHaveAttribute('data-state', 'report');              // a failed test is a report to read, never "needs you"
  await expect(steps.locator('[aria-current="step"]')).toHaveCount(1);
  await expect(items.nth(1)).toHaveAttribute('aria-current', 'step');
  // The reasons list carries the name of the step they belong to (not "Your decision" for a new agent).
  await expect(page.getByRole('region', { name: 'Review your agent' }).getByRole('list', { name: 'Design', exact: true })).toContainText(stale);
  await expect(page.getByRole('list', { name: 'Your decision' })).toHaveCount(0);
});

test('"What changed" lists the brain\'s changes since the live version, and is left out when there are none', async ({ page }) => {
  const history = { versions: [{ version: null, changes: [{ part: 'prompt', what: 'Replies in Persian when the customer writes in Persian', why: 'You asked', basis: 'client', evidence: 'Reply in Persian' }, { part: 'dial', what: 'main model: anthropic:claude-opus-4-6 -> anthropic:claude-sonnet-4-6', why: 'Larger files', basis: 'client', evidence: 'Whole files'}] }] };
  await host(page, { review: review(), live: liveNow({ current: false }), current: { resolved: null, version: 3 }, history });
  await page.goto(`/workspaces/${wid}/agent/design`);
  const changed = page.getByRole('region', { name: 'What changed' });
  await expect(changed).toContainText('What changed from version 2');
  await expect(changed).toContainText('main model: Claude Opus 4.6 -> Claude Sonnet 4.6');   // a row saved before  too
  await expect(changed).not.toContainText('anthropic');
  await expect(changed).toContainText('Replies in Persian when the customer writes in Persian');
  await page.unroute('**/api/workspaces/*/**');
  await host(page, { review: review(), live: liveNow({ current: false }), current: { resolved: null, version: 3 }, history: { versions: [] } });
  await page.reload();
  await expect(page.getByRole('region', { name: 'New version' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'What changed' })).toHaveCount(0);
});

test('What it knows names the sources on one line and links to Knowledge & connections', async ({ page }) => {
  await viewAs(page, 'advanced');   // the review panel is Advanced's since slice 3
  const knowledge = { workspace_id: wid, index: 'client-knowledge', available: false, jobs: [], sources: [
    { source_id: 's1', source: 'Help pages', kind: 'page' }, { source_id: 's2', source: 'Returns policy.pdf', kind: 'document' }] };
  await host(page, { review: review(), live: live(), knowledge });
  await page.goto(`/workspaces/${wid}/agent/design`);
  const knows = page.getByRole('region', { name: 'What it knows' });
  await expect(knows).toContainText('Help pages · Returns policy.pdf');
  await knows.getByRole('link', { name: 'Add or remove' }).click();
  await expect(page).toHaveURL(/\/agent\/settings$/);   // slice 5: Knowledge & connections is Settings › What it knows and can reach
});

test('slice 3: Simple view has no review panel and no raw build record; Advanced shows it open and closes it on a click', async ({ page }) => {
  await host(page, { review: review(), live: live() });
  await page.goto(`/workspaces/${wid}/agent/design`);
  await expect(page.getByRole('region', { name: 'Review your agent' })).toHaveCount(0);
  await expect(page.getByText('Technical details', { exact: true })).toHaveCount(0);
  await viewAs(page, 'advanced');
  await page.reload();
  const card = page.getByRole('region', { name: 'Review your agent' });
  const table = card.getByRole('table', { name: 'Why each setting is what it is' });
  await expect(table).toBeVisible();
  await expect(card.getByRole('list', { name: 'Design phases' })).toContainText('Go live');
  await card.getByText('Technical details', { exact: true }).click();
  await expect(table).toBeHidden();
});

test('the designer has a face and one name; the paperclip sits in the message row; the Chat | Work switch is not in Simple view', async ({ page }) => {
  await host(page, { review: review(), live: live() });
  await page.goto(`/workspaces/${wid}/agent/design`);
  const chat = page.getByRole('complementary', { name: 'Design conversation' });
  // re-score 2026-12-02, item 8: "Your designer", as its bubbles say; the page title already names the agent, so no focus chip here
  await expect(chat.getByText('Your designer', { exact: true })).toBeVisible();
  await expect(chat.getByText('Brain', { exact: true })).toHaveCount(0);
  await expect(chat.getByText('Focused on Returns helper', { exact: true })).toHaveCount(0);
  const clip = chat.getByRole('button', { name: 'Attach files', exact: true });
  await expect(clip).toBeVisible();
  await expect(clip).toHaveAccessibleDescription(/Up to 4 files/);
  // Ratchet (Opus review, minor 11): the limits are also visible text, because a touch screen has no tooltip.
  await expect(chat.getByText('Up to 4 files · 25 MiB each', { exact: true })).toBeVisible();
  const inRow = await clip.evaluate(el => el.closest('form') !== null && el.closest('form')!.querySelector('textarea') !== null);
  expect(inRow, 'the paperclip is inside the composer form').toBe(true);
  await expect(chat.getByLabel('Choose attachment files')).toHaveCount(1);
  // UI review 2026-11-29, quick win 4: "Mode for the next run" is an Advanced control. A view changes what is shown, never what the person
  // may do: Simple has no switch, the brain's own "switch to Work" card is the way there, and Advanced draws the switch again.
  const modes = chat.getByRole('group', { name: 'Mode for the next run' });
  await expect(modes).toHaveCount(0);
  await expect(chat.getByText('Mode for the next run')).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Agent tabs' }).getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Enable Inspector', exact: true }).click();
  await page.getByRole('navigation', { name: 'Agent tabs' }).getByRole('link', { name: 'Talk to Brain', exact: true }).click();
  await expect(modes.getByRole('button', { name: 'Chat', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(modes.getByRole('button', { name: 'Work', exact: true })).toBeEnabled();
});

test('Advanced view shows the Chat | Work switch too, with its default (Chat), and the technical details open', async ({ page }) => {
  await viewAs(page, 'advanced');
  await host(page, { review: review(), live: live() });
  await page.goto(`/workspaces/${wid}/agent/design`);
  const modes = page.getByRole('group', { name: 'Mode for the next run' });
  await expect(modes.getByRole('button', { name: 'Chat', exact: true })).toHaveAttribute('aria-pressed', 'true');
  // Advanced shows the technical details open, with the hash.
  await expect(page.getByRole('table', { name: 'Why each setting is what it is' })).toBeVisible();
});

test('the Agent page fits a phone: no sideways scroll on Talk, Settings and Advanced, and the three tabs are inside the screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await host(page, { review: review(), live: liveNow({ snippet: `<script src="http://127.0.0.1:18470/widget.js" data-key="${KEY}" async></script>` }) });
  for (const tab of ['design', 'settings', 'advanced/build']) {
    await page.goto(`/workspaces/${wid}/agent/${tab}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Returns helper');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${tab}: no sideways page scroll`).toBe(true);
  }
  for (const link of await row(page).getByRole('link').all()) {
    const box = (await link.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  }
});

/**  (production 2026-11-05): a server that does not start agents (the live view's `configured: false`) answered Go live with
 * "Go live confirmed", ticked every step and promised a packaging receipt the person could not give; Home said "Live v1". */
const offServer = live({ configured: false, status: 'off', deployer_running: false, current: false, audience: null });
const requested = (over: Record<string, unknown> = {}) => review({ approval: { approved: true, rejected: false, event_id: 'ev' }, current_phase: 'deliver',
  phases: [phase('understand', 'Understand', 'passed'), phase('learn', 'Learn', 'passed'), phase('design', 'Design', 'passed'), phase('build', 'Build', 'passed'),
    phase('self_test', 'Self-test', 'passed'), phase('review', 'Review', 'passed'),
    phase('deliver', 'Go live', 'open', ['Go live requested; this server does not start agents yet'])],
  deliver: { clicked: true, event_id: 'ed', available: false, reasons: [] }, ...over });

test(' on a server that does not start agents, Go live is a saved request: no "Go live confirmed", no receipt, an honest note and a Try link', async ({ page }) => {
  const posts = await host(page, { review: review({ approval: { approved: true, rejected: false, event_id: 'ev' }, current_phase: 'deliver',
    phases: [phase('understand', 'Understand', 'passed'), phase('learn', 'Learn', 'passed'), phase('design', 'Design', 'passed'), phase('build', 'Build', 'passed'),
      phase('self_test', 'Self-test', 'passed'), phase('review', 'Review', 'passed'), phase('deliver', 'Go live', 'open', ['Your click puts it live; the designer never does'])],
    deliver: { clicked: false, event_id: null, available: true, reasons: [] } }), live: offServer, current: { resolved: null, version: 1 } });
  await page.route('**/api/workspaces/*/designer/deliver', route => route.fulfill({ json: requested() }));
  await page.goto(`/workspaces/${wid}/agent/design`);
  const card = goLiveCard(page);
  await expect(card.getByText("This server doesn't start agents yet. Go live saves your request", { exact: false })).toBeVisible();   // said before the click
  await card.getByRole('button', { name: 'Go live', exact: true }).click();
  await expect(card.getByText('Go live requested — this server does not start agents yet')).toBeVisible();
  await expect(card.getByText('Your request is saved and the agent starts when serving is switched on. Meanwhile, try it on the "Try it here" card in Talk.')).toBeVisible();
  await expect(page.getByText('Go live confirmed')).toHaveCount(0);
  await expect(page.getByRole('form', { name: 'Delivery receipt' })).toHaveCount(0);
  await expect(card.getByText(/receipt|Packaging your agent/i)).toHaveCount(0);
  await expect(strip(page)).not.toContainText(/is live|^Live/);   // the strip does not call it live either
  expect(posts.filter(path => path.endsWith('/deliver'))).toHaveLength(1);
  expect(posts.filter(path => path.endsWith('/designer/live/start'))).toEqual([]);
});

test(' the Home card and the strip agree: a built agent that is not live is "Ready to go live" on Home and a saved request on its page', async ({ page }) => {
  await host(page, { review: requested(), live: offServer, current: { resolved: null, version: 1 } });
  await page.route('**/api/home', route => route.fulfill({ json: { agents: [{ workspace_id: wid, name: 'Returns helper', status: 'ready', version: 1, spend: null }] } }));
  await page.goto('/');
  const home = page.getByLabel('Returns helper', { exact: true });
  await expect(home).toContainText('Ready to go live');
  await expect(home).not.toContainText(/\bLive\b/);
  await page.goto(`/workspaces/${wid}/agent/design`);
  await expect(strip(page).locator('.status-strip-line')).toContainText('Go live is saved; this server does not start agents yet');
  await expect(strip(page)).not.toContainText(/is live|^Live/);
});

test(' a saved request offers no second Go live and no start, on Talk or in Settings, and moving between them starts nothing', async ({ page }) => {
  const posts = await host(page, { review: requested(), live: offServer, current: { resolved: null, version: 1 } });
  await page.goto(`/workspaces/${wid}/agent/design`);
  await expect(goLiveCard(page).getByText('Go live requested — this server does not start agents yet')).toBeVisible();
  await expect(goLiveCard(page).getByRole('button')).toHaveCount(0);   // no second Go live and no start on a saved request
  await openAgentTab(page, 'Settings');
  await expect(page).toHaveURL(new RegExp(`/workspaces/${wid}/agent/settings$`));
  await expect(page.getByRole('button', { name: /^(Go live|Start again)$/ })).toHaveCount(0);
  expect(posts.filter(path => path.endsWith('/deliver') || path.endsWith('/designer/live/start') || path.endsWith('/runs'))).toEqual([]);
});

test(' review F2: while version 1 still serves and version 2 waits for its own Go live, Home and the header both say version 1 is live', async ({ page }) => {
  await viewAs(page, 'advanced');
  const waiting = live({ status: 'waiting', reason: "The server's deployer is not running; your agent starts when it is.", deployer_running: false,
    version: { name: 'orders', version: 'v2', spec_hash: HASH }, current: true, still_serving: { name: 'orders', version: 'v1', spec_hash: 'f'.repeat(64) } });
  await host(page, { review: requested({ phases: [phase('understand', 'Understand', 'passed'), phase('learn', 'Learn', 'passed'), phase('design', 'Design', 'passed'),
    phase('build', 'Build', 'passed'), phase('self_test', 'Self-test', 'passed'), phase('review', 'Review', 'passed'),
    phase('deliver', 'Go live', 'open', ['Go live requested; the agent is not serving yet'])] }), live: waiting, current: { resolved: null, version: 2 } });
  await page.route('**/api/home', route => route.fulfill({ json: { agents: [{ workspace_id: wid, name: 'Returns helper', status: 'live', version: 2, live_version: 1, spend: null }] } }));
  await page.goto('/');
  const home = page.getByLabel('Returns helper', { exact: true });
  await expect(home).toContainText('Live v1');
  await expect(home).toContainText('Newer version ready to go live');
  await page.goto(`/workspaces/${wid}/agent/design`);
  await expect(strip(page)).toContainText('Live');
  await expect(strip(page).locator('.status-strip-line')).toContainText('version 1 is live');
  await expect(page.getByText('Go live confirmed')).toHaveCount(0);   // version 2's own Go live is still a request
});

/** The first real Go live (production, 2026-11-06): the click was recorded, the deployer failed, and the review card (where the
 * designer's chat sends people) said only "Go live requested", with no button; the failure and "Start again" were on Where it works. */
const served = { name: 'orders', version: 'v1', spec_hash: HASH };
const failedLive = live({ status: 'failed', reason: 'the knowledge could not be loaded: embedding route refused.', version: served, current: true, can_start: true, can_stop: true });

test('Go live failed: the Go live card shows why the agent did not start and a Start again that retries it; the click starts it, a refused click says so', async ({ page }) => {
  const posts = await host(page, { review: requested(), live: failedLive, current: { resolved: null, version: 1 } });
  const bodies: Array<Record<string, unknown>> = [];
  await page.route('**/api/workspaces/*/designer/live/start', route => { bodies.push(route.request().postDataJSON());
    return bodies.length === 1 ? route.fulfill({ status: 409, json: { detail: 'The plan has no free slot for another live agent.' } })
      : route.fulfill({ json: live({ status: 'starting', step: 'loading knowledge', version: served, current: true, can_stop: true }) }); });
  await page.goto(`/workspaces/${wid}/agent/design`);
  const card = goLiveCard(page);
  await expect(card.getByRole('alert')).toContainText('the knowledge could not be loaded: embedding route refused.');
  await expect(card.getByText('Going live failed', { exact: true })).toBeVisible();
  await expect(card.getByText('Go live requested', { exact: true })).toHaveCount(0);
  await expect(card.getByText('Go live confirmed')).toHaveCount(0);
  await card.getByRole('button', { name: 'Start again' }).click();                    // refused: the person is told, the button stays
  await expect(card.getByRole('alert').filter({ hasText: 'The plan has no free slot for another live agent.' })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Start again' })).toBeEnabled();
  await card.getByRole('button', { name: 'Start again' }).click();                    // the same click, retried
  await expect(card.getByRole('status').filter({ hasText: 'Starting' })).toContainText('loading knowledge');
  await expect(card.getByRole('button', { name: 'Start again' })).toHaveCount(0);
  await expect(card.getByRole('alert')).toHaveCount(0);
  expect(posts.filter(path => path.endsWith('/designer/live/start'))).toHaveLength(2);
  expect(posts.filter(path => path.endsWith('/deliver'))).toEqual([]);               // the retry is Start, never a second Go live
  expect(bodies.every(body => typeof body.request_id === 'string')).toBe(true);
});

test('Go live in progress: the review card names the state and offers no second start', async ({ page }) => {
  await host(page, { review: requested(), live: live({ status: 'starting', step: 'loading knowledge', version: served, current: true, can_stop: true }), current: { resolved: null, version: 1 } });
  await page.goto(`/workspaces/${wid}/agent/design`);
  const card = goLiveCard(page);
  await expect(card.getByRole('status').filter({ hasText: 'Starting' })).toContainText('loading knowledge');
  await expect(card.getByRole('button', { name: 'Start again' })).toHaveCount(0);
  await expect(card.getByRole('alert')).toHaveCount(0);
});

test('Go live stopped: the review card says the agent answers no one and offers Start again', async ({ page }) => {
  await host(page, { review: requested(), live: live({ status: 'stopped', version: served, current: true, can_start: true }), current: { resolved: null, version: 1 } });
  await page.goto(`/workspaces/${wid}/agent/design`);
  const card = goLiveCard(page);
  await expect(card.getByRole('heading', { name: /answers no one$/ })).toBeVisible();   // the header says "Stopped"; the card what it means
  await expect(card.getByRole('button', { name: 'Start again' })).toBeVisible();
});

test('/agents/<workspace id> opens that agent, as /agents/<client agent id> does; an id nobody has still says Agent unavailable', async ({ page }) => {
  await host(page);
  await page.goto(`/agents/${wid}`);
  await expect(page).toHaveURL(new RegExp(`/workspaces/${wid}/agent/design$`));
  await page.goto('/agents/ws_nobody000000');
  await expect(page.getByText('Agent unavailable')).toBeVisible();
});

// UI review 2026-11-29, quick win 7: an agent whose design waits for the person is not "Being built". The host's own record of a build
// that is running (Home's "Building") is the only thing that says "Being built".
test('quick win 7 (slice 2): before a first version exists the strip says Draft and leaves the next word to the person, never "Being built"', async ({ page }) => {
  await host(page, { review: review({ spec: null, gates: null, approval: { approved: false, rejected: false, event_id: null } }), live: live() });
  await page.goto(`/workspaces/${wid}/agent/design`);
  await expect(strip(page)).toContainText('Draft');
  await expect(strip(page).locator('.status-strip-line')).toContainText('nothing is built yet');
  await expect(strip(page)).not.toContainText('Being built');
  // proof round 2, bug 7a: the strip suggests no words (the designer may be asking for files); the next word is the person's, in the box
  await expect(strip(page).getByRole('button', { name: 'Go ahead with what you have' })).toHaveCount(0);
});

// UI review 2026-11-29, quick win 7: the Try page of an agent that is not built yet is an invitation, not a red error.
test('quick win 7: Try & runs before a build says "You can try it once the brain has built it", with no error', async ({ page }) => {
  await host(page, { review: review({ spec: null, gates: null }), live: live() });
  await page.goto(`/workspaces/${wid}/agent/try`);
  await expect(page.getByText('You can try it once the brain has built it.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Not built yet' })).toBeVisible();
  await expect(page.getByText('Agent unavailable')).toHaveCount(0);
  await expect(page.getByText('Save a built agent in this workspace')).toHaveCount(0);
  await expect(page.locator('.ui-error')).toHaveCount(0);
});
