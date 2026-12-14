import { viewAs } from './view-as';
import { expect, test, type Page } from '@playwright/test';
import { createServer, type ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { WS, mockHost, persian, runResult, shot, shotOf, sseStream } from './e2e-b-lib';
import { blueprint, review } from './e2e-b-agent-host';

// The lane A re-test findings N1, N2, N4, N5, N6, D11 and E02 (docs: product-ux 05.13, 05.16, 05.23-05.29, 05.57).
// UI-only fixtures: the host is answered at the network edge. The workspace's event stream and the run stream are real SSE bytes
// from loopback servers, so a test can send the event a host sends, and can take a stream down and bring it back.
test.use({ viewport: { width: 1280, height: 1000 } });
// The dev server compiles a page's modules the first time it is asked for; on a busy machine that takes longer than any single
// wait below. One visit to each page before the tests makes them measure the page and not the compiler.
test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  const page = await browser.newPage();
  await mockHost(page, { review });
  for (const path of ['/', design(), `/workspaces/${WS}/agent/try`]) { await page.goto(path); await page.waitForLoadState('networkidle'); }
  await page.close();
});
const design = (run = '') => `/workspaces/${WS}/agent/design${run ? `?brain_run=${run}` : ''}`;
/** The run stream is connected (the first page of a cold dev server is slow; a loaded machine too). */
const runConnected = (stream: Awaited<ReturnType<typeof sseStream>>) => expect.poll(() => stream.connections.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** The workspace's event stream (`/api/workspaces/<id>/events`): the page's EventSources connect here; `emit` sends one event. */
async function workspaceStream(page: Page) {
  const connections: ServerResponse[] = [];
  let seq = 0;
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'access-control-allow-origin': '*' });
    response.write(': open\n\n');
    connections.push(response);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await page.route(url => /^\/api\/workspaces\/[^/]+\/events$/.test(url.pathname), route => {
    const original = new URL(route.request().url());
    return route.continue({ url: `http://127.0.0.1:${port}${original.pathname}${original.search}` });
  });
  return {
    connections,
    async connected() { await expect.poll(() => connections.length, { timeout: 15_000 }).toBeGreaterThan(0); },   // the first page of a cold dev server is slow
    emit(event: string, data: Record<string, unknown> = {}) {
      seq += 1;
      const body = JSON.stringify({ v: 1, event, workspace_id: WS, seq, data });
      for (const response of connections) response.write(`event: ${event}\ndata: ${body}\n\n`);
    },
    async close() { for (const response of connections) response.destroy(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}

const testStep = (state: string, summary: string) => ({ ...blueprint, steps: blueprint.steps.map(step => step.key === 'test' ? { ...step, state, summary } : step) });
const stages = (page: Page) => page.locator('.blueprint-stages li');

// ---- N1: the blueprint's Test stage follows the self-test ---------------------------------------------------------------------
function blueprintHost(page: Page, options: { delay?: number } = {}) {
  const state = { json: testStep('unavailable', 'A current passing agent test report is not available.') as unknown, reads: 0, aborted: 0 };
  page.on('requestfailed', request => { if (request.url().endsWith('/blueprint')) state.aborted++; });
  return page.route(url => url.pathname === `/api/workspaces/${WS}/blueprint`, async route => {
    state.reads++;
    const json = state.json;
    if (options.delay) await sleep(options.delay);
    try { await route.fulfill({ json }); } catch { /* the page cancelled this read */ }
  }).then(() => state);
}
const doneReview = { ...review, current_phase: 'review', sources: [], phases: [{ phase: 'self_test', label: 'Self-test', status: 'passed', reasons: [] }],
  gates: { ...review.gates, evaluation_id: 'e-10', passed: 10, of: 10, eligible: true }, blockers: [] };

test('N1 the self-test report arrives (event): the Test stage says "10 of 10" without a reload, as the review card does', async ({ page }) => {
  await viewAs(page, 'advanced');   // the right-hand panel and the blueprint are Advanced's since slice 3
  await mockHost(page, { blueprint: blueprint, review: doneReview });
  const events = await workspaceStream(page);
  const host = await blueprintHost(page);
  try {
    await page.goto(design());
    await events.connected();
    await expect(stages(page).nth(3)).toContainText('A current passing agent test report is not available.');
    host.json = testStep('verified', '10 of 10 test questions passed.');       // the host has saved the passing report ...
    events.emit('eval_report', { evaluation_id: 'e-10' });                      // ... and says so
    await page.waitForTimeout(1500);                                            // less than the 3 s of the polling: this is the event's doing
    await shot(page, 'n1-test-stage-after-event');
    expect(await stages(page).nth(3).innerText()).toContain('10 of 10 test questions passed.');
    await expect(stages(page).nth(3)).toHaveAttribute('data-state', 'verified');
  } finally { await events.close(); }
});

test('N1 status_changed moves the stage too; and with no event at all the stage still follows within seconds (polling while a self-test is due)', async ({ page }) => {
  await viewAs(page, 'advanced');   // the right-hand panel and the blueprint are Advanced's since slice 3
  await mockHost(page, { blueprint: blueprint, review: doneReview });
  const events = await workspaceStream(page);
  const host = await blueprintHost(page);
  try {
    await page.goto(design());
    await events.connected();
    await expect(stages(page).nth(3)).toContainText('not available');
    host.json = testStep('needs_you', '8 of 10 test questions passed. Open Quality to see what did not pass.');
    events.emit('status_changed', {});
    await page.waitForTimeout(1200);
    expect(await stages(page).nth(3).innerText()).toContain('8 of 10');
    // no event now: the host saves the passing report and says nothing
    host.json = testStep('verified', '10 of 10 test questions passed.');
    await page.waitForTimeout(3500);
    await shot(page, 'n1-test-stage-after-poll');
    await expect(stages(page).nth(3)).toContainText('10 of 10 test questions passed.', { timeout: 2500 });
    // once the stage is verified nothing polls any more
    const reads = host.reads;
    await page.waitForTimeout(4000);
    expect(host.reads).toBe(reads);
  } finally { await shot(page, 'n1-test-stage-end'); await events.close(); }
});

test('N1 a burst of events is one read, and a read on its way is not cancelled and started again', async ({ page }) => {
  await viewAs(page, 'advanced');   // the right-hand panel and the blueprint are Advanced's since slice 3
  await mockHost(page, { blueprint: blueprint, review: doneReview });
  const events = await workspaceStream(page);
  const host = await blueprintHost(page, { delay: 400 });
  host.json = testStep('verified', '10 of 10 test questions passed.');
  try {
    await page.goto(design());
    await events.connected();
    await expect(stages(page).nth(3)).toContainText('10 of 10');
    await page.waitForTimeout(700);
    const reads = host.reads, aborted = host.aborted;
    for (let burst = 0; burst < 12; burst++) { events.emit(burst % 2 ? 'file_changed' : 'gate_update', { path: `files/${burst}.md` }); await sleep(30); }
    await page.waitForTimeout(2000);
    expect(host.reads - reads, 'twelve events, one read').toBe(1);
    expect(host.aborted - aborted, 'no read was cancelled').toBe(0);
  } finally { await events.close(); }
});

// ---- N2: the Agent page names the agent -------------------------------------------------------------------------------------
async function homeHost(page: Page, state: { name: string; delay: number; reads: number }) {
  await page.route(url => url.pathname === '/api/home', async route => {
    state.reads++;
    const name = state.name;
    if (state.delay) await sleep(state.delay);
    try { await route.fulfill({ json: { agents: [{ workspace_id: WS, name, status: 'draft', version: null, spend: null }] } }); } catch { /* cancelled */ }
  });
}
const heading = (page: Page) => page.getByRole('region', { name: 'Agent page', exact: true }).getByRole('heading', { level: 1 });
const crumb = (page: Page) => page.getByRole('navigation', { name: 'Breadcrumb', exact: true });

test('N2 a fresh load shows no guessed name while the Agents list is read', async ({ page }) => {
  await mockHost(page);
  const home = { name: 'Answer help-page questions', delay: 1500, reads: 0 };
  await homeHost(page, home);
  await page.goto(design());
  await expect(page.getByRole('region', { name: 'Agent page', exact: true })).toBeVisible();
  await page.waitForTimeout(500);
  await shot(page, 'n2-fresh-load-pending');
  // what is on screen NOW (an eventually-true `not.toHaveText` would pass once the list has answered)
  expect(await heading(page).innerText()).not.toMatch(/Your agent|New agent/);
  expect(await crumb(page).innerText()).not.toMatch(/Your agent|New agent/);
  await expect(heading(page)).toHaveText('Answer help-page questions', { timeout: 4000 });
  await expect(crumb(page).getByRole('link', { name: 'Answer help-page questions' })).toBeVisible();
});

test('N2 the heading and the breadcrumb take the purpose-derived name after the first designer turn, with no reload', async ({ page }) => {
  await mockHost(page);
  const events = await workspaceStream(page);
  const home = { name: 'New agent', delay: 0, reads: 0 };
  await homeHost(page, home);
  try {
    await page.goto(design());
    await events.connected();
    await expect(heading(page)).toHaveText('New agent');
    await shot(page, 'n2-before-first-turn');
    home.name = 'Answer help-page questions';       // the designer recorded the purpose; the list now names the agent by it
    events.emit('file_changed', { path: 'needs.md', authority: 'brain' });
    await page.waitForTimeout(1500);
    await shot(page, 'n2-after-first-turn');
    await expect(heading(page)).toHaveText('Answer help-page questions', { timeout: 2000 });
    await expect(crumb(page).getByRole('link', { name: 'Answer help-page questions' })).toBeVisible();
    // a named agent is not asked about again, whatever happens in the workspace
    const reads = home.reads;
    events.emit('file_changed', { path: 'needs.md', authority: 'brain' });
    events.emit('gate_update', {});
    await page.waitForTimeout(1200);
    expect(home.reads).toBe(reads);
  } finally { await events.close(); }
});

test('N2 in Persian the placeholder "New agent" is shown in Persian, in the heading, the breadcrumb and on Home', async ({ page }) => {
  await persian(page);
  await mockHost(page);
  const home = { name: 'New agent', delay: 0, reads: 0 };
  await homeHost(page, home);
  await page.goto(design());
  await expect(page.getByRole('region', { name: 'Agent page', exact: true })).toBeVisible();
  await page.waitForTimeout(800);
  await shot(page, 'n2-new-agent-fa');
  await expect(heading(page)).toHaveText('دستیار جدید');
  await expect(crumb(page).getByRole('link', { name: 'دستیار جدید' })).toBeVisible();
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'دستیار جدید' })).toBeVisible();
  await expect(page.getByText('New agent', { exact: true })).toHaveCount(0);
  // the client's own name is shown as written
  home.name = 'New agent for Blue Door';
  await page.reload();
  await expect(page.getByRole('heading', { name: 'New agent for Blue Door' })).toBeVisible();
});

// ---- N4: the host's sentence on a Persian page; the document's language and direction -------------------------------------------
const goLive = 'Your click puts it live; the designer never does';
const reviewWith = { ...review, current_phase: 'deliver', blockers: [], sources: [{ key: 'Return policy page', kind: 'knowledge', state: 'pending' }],
  phases: [{ phase: 'review', label: 'Review', status: 'passed', reasons: [] }, { phase: 'deliver', label: 'Go live', status: 'open', reasons: [goLive] }],
  deliver: { clicked: false, event_id: null, available: false, reasons: [goLive, 'Add or skip the source: Return policy page'] } };

for (const language of ['en', 'fa'] as const) {
  test(`N4 the go-live reason and the source reason are in the page language, and <html> has its lang and dir (${language})`, async ({ page }) => {
    if (language === 'fa') await persian(page);
    await mockHost(page, { review: reviewWith });
    await page.goto(design());
    const card = page.getByRole('region', { name: 'Go live', exact: true });   // slice 3: the reasons are said on the Go live card
    await expect(card).toBeVisible();
    await shotOf(card, `n4-review-reasons-${language}`);
    const html = page.locator('html');
    await expect(html).toHaveAttribute('lang', language);
    await expect(html).toHaveAttribute('dir', language === 'fa' ? 'rtl' : 'ltr');
    if (language === 'fa') {
      await expect(card).toContainText('فعال‌سازی با کلیک شماست؛ طراح هرگز آن را فعال نمی‌کند');
      await expect(card).toContainText('منبع');
      await expect(card.getByText(goLive)).toHaveCount(0);
      await expect(card.getByText(/Add or skip/)).toHaveCount(0);
    } else {
      await expect(card).toContainText(goLive);
      await expect(card).toContainText('Add or skip the source: Return policy page');
    }
  });
}

// P66: a key the platform has no test for (probe_unsupported) is named as one only the client's skip can end, in both languages,
// and the same card offers that skip. Since fix/review-card-fa-round2 a connection is named by its card's name (`service`), and the
// credential ref inside the host's sentence is replaced by that name: the ref is never shown.
const untestableReason = 'Skip the source, it cannot be tested here: demo_shop_key';
const reviewUntestable = { ...review, current_phase: 'learn', blockers: [untestableReason],
  sources: [{ key: 'demo_shop_key', kind: 'connection', state: 'pending', service: 'Shop orders API' }],
  phases: [{ phase: 'learn', label: 'Learn', status: 'open', reasons: [untestableReason] }] };

for (const language of ['en', 'fa'] as const) {
  test(`P66 a source the platform cannot test is named as such and can be skipped on the review card (${language})`, async ({ page }) => {
    if (language === 'fa') await persian(page);
    await mockHost(page, { review: reviewUntestable });
    await page.goto(design());
    const card = page.getByRole('region', { name: 'Sources you named' });   // slice 3: the sources card in the conversation
    await expect(card).toBeVisible();
    await expect(card.getByRole('button')).toHaveCount(1);
    if (language === 'fa') {
      await expect(card).toContainText('را رد کنید؛ اینجا قابل آزمایش نیست');            // the name inside is set apart, so match around it
      await expect(card).toContainText('Shop orders API');
      await expect(card).not.toContainText('cannot be tested here');
    } else {
      await expect(card).toContainText('Skip the source, it cannot be tested here: \u201CShop orders API\u201D');
      await expect(card.getByRole('button', { name: 'Skip Shop orders API' })).toBeVisible();
    }
    await expect(card).not.toContainText('demo_shop_key');                                     // the credential ref is never shown
  });
}

test('N4 switching the language in the Account menu moves <html lang dir> with it', async ({ page }) => {
  await mockHost(page);
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  await page.getByRole('button', { name: 'User menu' }).click();
  await page.getByLabel('Language', { exact: true }).selectOption('fa');
  await expect(page.locator('html')).toHaveAttribute('lang', 'fa');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await page.getByLabel('Language', { exact: true }).selectOption('en');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
});

test('N4 every reason the phase report can give the client has a Persian sentence (the table cannot drift from phases.py)', async ({ page }) => {
  // the brain's phase report (it moved from agentogami/ext/brain to clients/brain/src/brain; the first path that exists is read)
  const home = ['../../clients/brain/src/brain/phases.py', '../../agentogami/ext/brain/phases.py'].map(path => new URL(path, import.meta.url)).find(url => existsSync(url));
  expect(home, 'the brain phase report is where the spec looks for it').toBeTruthy();
  const source = readFileSync(home!, 'utf8');
  const facts = source.slice(source.indexOf('_FACTS = {'), source.indexOf('_SOURCE_REASON'));
  const reasons = [...facts.matchAll(/^\s*'((?:[^'\\]|\\.)*)':/gm)].map(match => match[1].replace(/\\'/g, "'"))
    // the older "confirm the purpose once" reason and the blocked-phase filler are never shown (phases.py: , `status != 'blocked'`)
    .filter(reason => reason !== 'Confirm the purpose with the designer once' && reason !== 'An earlier step comes first');
  expect(reasons.length).toBeGreaterThanOrEqual(12);
  await page.route('**/api/**', route => route.fulfill({ status: 404, json: { detail: 'none' } }));
  await page.goto('/');
  const unmapped = await page.evaluate(`(async () => {
    const phrases = await import('/src/components/hostPhrases.ts');
    const i18n = await import('/src/i18n/index.tsx');
    const fa = (key, vars) => i18n.translate('fa', key, vars);
    return ${JSON.stringify(reasons)}.filter(reason => phrases.hostPhrase(reason, fa) === reason);
  })()`);
  expect(unmapped).toEqual([]);
});

// ---- N5: plain labels for the settings; a finished turn is finished ---------------------------------------------------------
const evidence = [
  { setting: 'purpose', value: 'Answer help-page questions', kind: 'client_words', evidence: 'Help my team answer questions' },
  { setting: 'budget_per_run', value: '0.5', kind: 'client_words', evidence: 'not more than fifty cents' },
  { setting: 'model_requests', value: '12', kind: 'test', evidence: 'case 3' },
  { setting: 'active_time_s', value: '90', kind: 'client_words', evidence: 'quick' },
  { setting: 'knowledge.client-knowledge', value: 'reads: Return policy page, Shipping page', kind: 'page', evidence: 'https://shop.example/returns' },
  { setting: 'models.chat', value: 'openrouter:anthropic/claude-sonnet-5-5', kind: 'client_words', evidence: 'good enough' },
  { setting: 'capabilities.retrieval', value: '{"index":"client-knowledge"}', kind: 'page', evidence: 'the page' },
  { setting: 'tools.orders_lookup', value: 'enabled', kind: 'client_words', evidence: 'orders' },
  { setting: 'mcp.shop-db', value: 'query', kind: 'client_words', evidence: 'the shop database' },
  { setting: 'tone_to_keep', value: 'Short and warm', kind: 'client_words', evidence: 'warm' },
];

for (const language of ['en', 'fa'] as const) {
  test(`N5 (slice 3) in Simple view no setting reaches the person by its key: the settings table is Advanced's raw record (${language})`, async ({ page }) => {
    if (language === 'fa') await persian(page);
    await mockHost(page, { review: { ...review, evidence } });
    await page.goto(design());
    await expect(page.getByRole('textbox', { name: 'Message your designer' })).toBeVisible();
    await expect(page.getByRole('table', { name: 'Why each setting is what it is' })).toHaveCount(0);
    const text = await page.locator('body').innerText();
    for (const row of evidence.filter(item => /[._]/.test(item.setting))) expect(text, row.setting).not.toContain(row.setting);
  });
}

test('N5 Advanced keeps the key itself', async ({ page }) => {
  await mockHost(page, { review: { ...review, evidence } });
  await page.goto(`/workspaces/${WS}/agent/advanced/build`);
  const table = page.getByRole('table', { name: 'Why each setting is what it is' });
  await expect(table).toBeVisible();
  const first = await table.locator('tbody tr td:first-child').allInnerTexts();
  expect(first).toContain('budget_per_run');
  expect(first).toContain('knowledge.client-knowledge');
});

for (const status of ['completed', 'failed', 'cancelled'] as const) {
  test(`N5/D11 a ${status} turn says so: no "Activity paused" under it${status === 'failed' ? ', and no "Saved" beside "Failed"' : ''}`, async ({ page }) => {
    const host = await mockHost(page);
    host.run = runResult({ status: 'running' });
    const events = await sseStream(page);
    try {
      await page.goto(design('run-1'));
      await runConnected(events);
      events.emit('tool.started', { tool_call_id: 'call-1', tool: 'read_file', preview: 'help.md' });
      events.emit('tool.completed', { tool_call_id: 'call-1', error: false, duration: 1.2, preview: 'done' });
      await expect(page.locator('p[aria-label="Run activity"]')).toContainText('Working');
      host.run = runResult({ status, output: status === 'completed' ? 'Here is your plan.' : null });
      // Owner request 2026-11-04: a completed brain turn folds to one line under the saved reply (no "Done", no "Finished" bubble).
      if (status === 'completed') host.transcript = { session_id: `brain:${WS}`, latest_run_id: 'run-1', messages: [
        { role: 'assistant', parts: [{ kind: 'text', id: 'run-1:a:1', text: 'Here is your plan.' }] }] };
      events.emit(`run.${status}`, status === 'failed' ? { error: 'ModelError' } : {}, 1);
      await expect(status === 'completed' ? page.locator('.run-activity--folded') : page.getByText(status === 'failed' ? 'Failed' : 'Stopped by you', { exact: true }).first()).toBeVisible();
      await page.waitForTimeout(800);
      await shot(page, `n5-d11-${status}`);
      if (status === 'completed') {
        await expect(page.getByText(/Finished/)).toHaveCount(0);   // case-sensitive: the strip's "Your designer finished its turn" is no bubble
        await expect(page.locator('p[aria-label="Run activity"]')).toHaveCount(0);
      } else await expect(page.getByRole('button', { name: /^How it answered 1 step/ })).toBeVisible();   // the ended turn's trace, not a live line
      await expect(page.getByText(/Activity paused/)).toHaveCount(0);
      if (status === 'failed') await expect(page.getByText('Saved', { exact: true })).toHaveCount(0);
      else {
        const badge = page.getByText('Saved', { exact: true });
        await expect(badge).toBeVisible();
        // green only for a finished answer
        await expect(badge).toHaveClass(status === 'completed' ? /ui-badge--success/ : /ui-badge--neutral/);
      }
    } finally { await events.close(); }
  });
}

// ---- N6: the console stays quiet ------------------------------------------------------------------------------------------------
test('N6 a workspace with no saved proposal is asked once, again only when the proposal file is written', async ({ page }) => {
  let reads = 0;
  const host = await mockHost(page);
  host.run = runResult({ status: 'running' });
  await page.route(url => url.pathname.endsWith('/files/design/proposed-spec.json'), route => {
    reads++;
    return route.fulfill({ status: 404, json: { error: 'No saved proposal' } });
  });
  const events = await workspaceStream(page);
  const runEvents = await sseStream(page);
  try {
    await page.goto(design('run-1'));
    await events.connected();
    await runConnected(runEvents);
    await expect.poll(() => reads).toBeGreaterThanOrEqual(1);
    await page.waitForTimeout(1000);
    const first = reads;                       // the page's first read (the dev server's StrictMode may make it twice; a built page once)
    // two designer turns end; the page asks nothing more about a proposal that was never saved
    for (const [index, id] of ['run-1'].entries()) {
      host.run = runResult({ status: 'completed', output: `answer ${index}`, run_id: id });
      runEvents.emit('run.completed', {}, index + 1);
      await expect(page.getByText(`answer ${index}`)).toBeVisible();
    }
    await page.evaluate(() => { window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('visibilitychange')); });   // the tab comes back into view
    events.emit('file_changed', { path: 'needs.md', authority: 'brain' });                 // another file: no new read
    await page.waitForTimeout(800);
    // the person goes to Home and opens the agent again: the page is mounted anew, and the answer "none" is still known
    await page.getByRole('navigation', { name: 'Breadcrumb', exact: true }).getByRole('link', { name: 'Agents', exact: true }).click();
    await page.getByRole('link', { name: 'Blue Door FAQ' }).first().click();
    await expect(heading(page)).toHaveText('Blue Door FAQ');
    await page.waitForTimeout(800);
    expect(reads, 'nothing more was asked about a proposal that was never saved').toBe(first);
    events.emit('file_changed', { path: 'design/proposed-spec.json', authority: 'brain' }); // the proposal file: read again
    await expect.poll(() => reads).toBe(first + 1);
  } finally { await runEvents.close(); await events.close(); }
});

test('N6 a person who is not an operator is asked about it once per sign-in, not once per tab', async ({ page, context }) => {
  const asked: string[] = [];
  context.on('request', request => { if (new URL(request.url()).pathname === '/api/admin/tenants') asked.push(request.url()); });
  await mockHost(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Your agents' }).first()).toBeVisible();
  await expect.poll(() => asked.length).toBeGreaterThanOrEqual(1);
  await page.waitForTimeout(500);
  const first = asked.length;                  // one ask for this sign-in (twice under the dev server's StrictMode)
  const second = await context.newPage();
  await mockHost(second);
  await second.goto('/');
  await expect(second.getByRole('heading', { name: 'Your agents' }).first()).toBeVisible();
  await second.waitForTimeout(500);
  expect(asked.length, 'the second tab did not ask again').toBe(first);
});

// ---- E02: the live connection returns on its own -------------------------------------------------------------------------------
test('E02 after the stream is lost for good and then comes back, the page reconnects by itself (no click)', async ({ page }) => {
  const host = await mockHost(page);
  host.run = runResult({ status: 'running' });
  let down = false;
  const connections: ServerResponse[] = [];
  let attempts = 0;
  const server = createServer((_request, response) => {
    attempts++;
    if (down) { response.writeHead(503, { 'access-control-allow-origin': '*' }); response.end(); return; }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'access-control-allow-origin': '*' });
    response.write(': open\n\n');
    connections.push(response);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await page.route('**/api/runs/*/events?*', route => {
    const original = new URL(route.request().url());
    return route.continue({ url: `http://127.0.0.1:${port}${original.pathname}${original.search}` });
  });
  try {
    await page.goto(design('run-1'));
    await expect.poll(() => connections.length, { timeout: 15_000 }).toBe(1);
    await expect(page.locator('p[aria-label="Run activity"]')).toContainText('Working');
    down = true;
    for (const response of connections) response.destroy();
    await expect(page.getByText('Connection lost', { exact: true })).toBeVisible({ timeout: 8000 });
    await shot(page, 'e02-connection-lost');
    await expect(page.getByRole('button', { name: 'Retry connection' })).toBeVisible();
    const lostAttempts = attempts;
    down = false;                                                        // the host is back; nobody clicks anything
    await expect.poll(() => connections.length, { timeout: 12_000 }).toBe(2);
    await expect(page.getByText('Connection lost', { exact: true })).toHaveCount(0);
    await expect(page.locator('p[aria-label="Run activity"]')).toContainText('Working');
    await shot(page, 'e02-reconnected-by-itself');
    expect(attempts).toBeGreaterThan(lostAttempts);
  } finally {
    await shot(page, 'e02-end');
    for (const response of connections) response.destroy();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
