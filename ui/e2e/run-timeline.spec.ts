import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { switchView } from './view-as';
import { createServer, type ServerResponse } from 'node:http';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { approvalRow, mockHost, persian, PHONE, runResult, sseStream, WS } from './e2e-b-lib';

// The live work timeline (owner request 2026-10-21; docs/refactor/archive/2026-10/handoff/briefs/ui-streaming-design-20261021.md).
// product-ux.md §5 05.13 ( live activity,  plain words) and 05.27 (previews only in Advanced).
// The host is mocked at the network edge; the event stream is a real browser EventSource reading real SSE bytes.

const workspace = 'ws_123456789abc';
const target = { workspace_id: workspace, client_agent_id: 'legacy-agent', name: 'Support assistant' };
const result = { run_id: 'native-run', status: 'running', output: null, partial: null,
  limit_reason: null, verification_status: 'not_requested', pending_approvals: [], unresolved_operations: [],
  usage: { settled: { amount: 80, currency: 'USD' }, held: { amount: 0, currency: 'USD' } } };

async function host(page: Page) {
  const state = { status: 'running', output: null as string | null };
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [], agents: [], workspaces: [], messages: [], choices: [], cost_usd: 0, turns: 0 } }));
  await page.route('**/api/workspaces/**/status', route => route.fulfill({ json: target }));
  await page.route(url => url.pathname === '/api/feedback/settings', route => route.fulfill({ json: { deployment: true, effective: true } }));
  await page.route('**/api/workspaces/*/agent/runs/native-run', route => route.fulfill({ json: { ...result, status: state.status, output: state.output } }));
  return state;
}

/** Copied from native-console.spec.ts:stream: real SSE bytes from a local server the run's events URL is routed to. */
async function stream(page: Page, origin: string) {
  const connections: { response: ServerResponse }[] = [];
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'access-control-allow-origin': origin });
    response.write(': open\n\n');
    connections.push({ response });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  await page.route('**/api/runs/*/events?*', route => {
    const original = new URL(route.request().url());
    return route.continue({ url: `http://127.0.0.1:${address.port}${original.pathname}${original.search}` });
  });
  return {
    async connected(count: number) { await expect.poll(() => connections.length).toBe(count); },
    emit(type: string, data: unknown, seq?: number, ts?: string) {
      const body = seq === undefined ? data : { schema_version: 1, event_id: `event-${seq}`, seq, ts, type, run_id: 'native-run', payload: data };
      connections.at(-1)!.response.write(`${seq === undefined ? '' : `id: ${seq}\n`}event: ${type}\ndata: ${JSON.stringify(body)}\n\n`);
    },
    start(id: string, tool: string, preview = '') { this.emit('tool.started', { tool_call_id: id, tool, preview }); },
    done(id: string, tool: string, duration: number, preview = 'ok', error = false) {
      this.emit('tool.completed', { tool_call_id: id, tool, duration, error, preview });
    },
    async close() { for (const item of connections) item.response.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}

const origin = 'http://127.0.0.1:5233';
const line = (page: Page) => page.getByLabel('Run activity');
const timeline = (page: Page) => page.getByLabel('Tool activity');
const row = (page: Page, text: string) => timeline(page).getByRole('listitem').filter({ hasText: text }).first();
/** A finished run's "How it answered" line under the answer (AnswerTrace), and its open list of steps. */
const trace = (page: Page) => page.getByRole('button', { name: /^(How it answered|چطور پاسخ داد)/ });
const traceSteps = (page: Page) => page.getByRole('list', { name: /^(Steps of this answer|گام‌های این پاسخ)$/ });
/** True when `target` comes after the text `text` in the page (the trace under the answer, not above it). */
async function below(page: Page, text: string, target: Locator) {
  const handle = await target.elementHandle();
  return page.getByText(text, { exact: true }).evaluate((answer, element) =>
    Boolean(answer.compareDocumentPosition(element!) & Node.DOCUMENT_POSITION_FOLLOWING), handle);
}

/** Screenshots for the owner go to TIMELINE_SHOTS when it is set, else to the test's own output folder. */
async function shot(page: Page, info: TestInfo, name: string, target?: Locator) {
  const folder = process.env.TIMELINE_SHOTS;
  if (folder) mkdirSync(folder, { recursive: true });
  const path = folder ? join(folder, `${name}.png`) : info.outputPath(`${name}.png`);
  // The page scrolls inside its own pane, under the message dock: the run's card is the picture.
  const card = target ?? page.getByLabel('Agent response');
  await card.scrollIntoViewIfNeeded();
  await card.screenshot({ path, animations: 'disabled' });
}

/** The whole window, for the owner's look at "How it answered" in place (TIMELINE_SHOTS, else the test's own output folder). */
async function pageShot(page: Page, info: TestInfo, name: string) {
  const folder = process.env.TIMELINE_SHOTS;
  if (folder) mkdirSync(folder, { recursive: true });
  await page.screenshot({ path: folder ? join(folder, `${name}.png`) : info.outputPath(`${name}.png`), animations: 'disabled' });
}

async function advanced(page: Page) {
  await switchView(page, 'advanced');
}

test('a run streams in as a live timeline: the current step spins, finished steps get a check, the gap shows as thinking, and it folds when the run ends', async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await host(page);
  const events = await stream(page, origin);
  try {
    await page.clock.install({ time: new Date('2026-10-21T09:00:00Z') });
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    await page.clock.pauseAt(new Date('2026-10-21T09:00:05Z'));
    events.start('t1', 'web_extract', 'https://bakery.example');
    await expect(line(page)).toContainText('Reading your website');
    // While the run works the steps are on show, not behind a click.
    await expect(timeline(page)).toBeVisible();
    await expect(row(page, 'Reading your website')).toHaveAttribute('data-state', 'running');
    // While the list is open the summary repeats nothing: only the count and the chevron (review: the step was named three times).
    await expect(page.locator('.run-activity-summary')).toHaveCount(0);
    await expect(page.locator('.run-activity-details summary')).toHaveText('1 step');
    events.done('t1', 'web_extract', 3);
    await expect(row(page, 'Read your website')).toHaveAttribute('data-state', 'done');
    await expect(row(page, 'Read your website')).toContainText('Done · 3s');
    // Between steps the brain is working out its next one: a live "Thinking" row, then "Thought for 8s" once the next step starts.
    await expect(row(page, 'Thinking')).toBeVisible();
    await page.clock.runFor(8000);
    events.start('t2', 'run_code', 'import csv');
    await expect(line(page)).toContainText('Running a script in the sandbox');
    await expect(row(page, 'Thought for')).toContainText(/Thought for [78]s/);
    await expect(row(page, 'Thinking')).toHaveCount(0);
    events.done('t2', 'run_code', 2);
    state.status = 'completed'; state.output = 'Your agent is ready.';
    events.emit('run.completed', {}, 1);
    // A finished run is "How it answered" under the answer: one folded line, the steps a click away.
    const summary = trace(page);
    await expect(summary).toHaveText(/^How it answered · 2 steps · \d+(\.\d)? s$/);
    await expect(summary).toHaveAttribute('aria-expanded', 'false');
    await expect(line(page)).toHaveCount(0);      // the live line has gone; the card's own status says the turn finished
    await expect(timeline(page)).toHaveCount(0);
    await expect(traceSteps(page)).toHaveCount(0);
    expect(await below(page, 'Your agent is ready.', summary), 'the trace sits under the answer').toBe(true);
    await pageShot(page, info, 'trace-try-folded-1440');
    await summary.click();
    await expect(summary).toHaveAttribute('aria-expanded', 'true');
    // Opened: the steps in order, in the past tense ("Read", never "Reading" once it is over), the pause between them as a thought.
    const steps = traceSteps(page).getByRole('listitem');
    await expect(steps).toHaveCount(3);
    await expect(steps.nth(0)).toContainText('Read your website');
    await expect(steps.nth(0)).toContainText('Done');
    await expect(steps.nth(0)).toContainText('3 s');
    await expect(steps.nth(1)).toContainText(/Thought for [78] s/);
    await expect(steps.nth(2)).toContainText('Ran a script in the sandbox');
    await expect(steps.nth(2)).toHaveAttribute('data-state', 'done');
    await expect(traceSteps(page)).not.toContainText('Thinking');
    // A step opens to what it sent and what came back, as text.
    const read = steps.nth(0).getByRole('button');
    await expect(read).toHaveAttribute('aria-expanded', 'false');
    await read.click();
    await expect(read).toHaveAttribute('aria-expanded', 'true');
    await expect(steps.nth(0).getByLabel('Sent')).toHaveText('https://bakery.example');
    await expect(steps.nth(0).getByLabel('Came back')).toHaveText('ok');
    await pageShot(page, info, 'trace-try-open-1440');
  } finally { await events.close(); }
});

test('the working timer counts from the run\'s own start (its first event), not from page load', async ({ page }) => {
  await host(page);
  const events = await stream(page, origin);
  try {
    await page.clock.install({ time: new Date('2026-10-21T09:03:00Z') });
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    // The run was admitted three minutes before this page loaded; the stream replays that event.
    events.emit('run.admitted', {}, 1, '2026-10-21T09:00:00Z');
    events.start('t1', 'web_extract', 'https://bakery.example');
    await expect(line(page)).toContainText('Reading your website');
    await expect(page.locator('.run-now-time')).toHaveText(/ 3m 0\ds$/);
  } finally { await events.close(); }
});

// A page opened in the middle of a turn takes the run's age from the replayed events. The time the designer waited for the person to
// decide an approval is not work, so the replayed `approval.requested` and `approval.decided` events take it out of that age.
test('the working timer does not count the time the run waited for an approval that was decided before the page opened', async ({ page }) => {
  await host(page);
  const events = await stream(page, origin);
  try {
    await page.clock.install({ time: new Date('2026-10-21T09:08:00Z') });
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    events.emit('run.admitted', {}, 1, '2026-10-21T09:00:00Z');
    events.emit('approval.requested', {}, 2, '2026-10-21T09:01:00Z');
    events.emit('approval.decided', {}, 3, '2026-10-21T09:07:00Z');
    events.start('t1', 'web_extract', 'https://bakery.example');
    await expect(line(page)).toContainText('Reading your website');
    // 8 minutes old, 6 of them waiting for the person
    await expect(page.locator('.run-now-time')).toHaveText(/ 2m 0\ds$/);
  } finally { await events.close(); }
});

test('the working timer does not count the time since an approval that was still open when the page opened', async ({ page }) => {
  await host(page);
  const events = await stream(page, origin);
  try {
    await page.clock.install({ time: new Date('2026-10-21T09:08:00Z') });
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    events.emit('run.admitted', {}, 1, '2026-10-21T09:00:00Z');
    events.emit('approval.requested', {}, 2, '2026-10-21T09:01:00Z');
    events.start('t1', 'web_extract', 'https://bakery.example');
    await expect(line(page)).toContainText('Reading your website');
    // 8 minutes old, the last 7 of them waiting for the person
    await expect(page.locator('.run-now-time')).toHaveText(/ 1m 0\ds$/);
    // the person decides now: the wait that went on after the page opened was never counted either
    events.emit('approval.decided', {}, 3, '2026-10-21T09:08:00Z');
    await expect(page.locator('.run-now-time')).toHaveText(/ 1m 0\ds$/);
  } finally { await events.close(); }
});

test('repeated steps fold into one counted group that opens on click, and a long run shows only its latest steps until asked', async ({ page }) => {
  await host(page);
  const events = await stream(page, origin);
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    for (const id of ['s1', 's2', 's3']) { events.start(id, 'search_files', 'refunds'); events.done(id, 'search_files', 1); }
    const group = row(page, 'Searched help files (3 times)');
    await expect(group).toBeVisible();
    await expect(timeline(page).getByText('Searched help files', { exact: true })).toHaveCount(0);
    await group.getByRole('button', { name: /Searched help files \(3 times\)/ }).click();
    await expect(group.getByText('Searched help files', { exact: true })).toHaveCount(3);
    // Five more single steps and one running: eight rows, the latest five on show while the run works.
    for (const [index, tool] of ['read_file', 'web_search', 'read_file', 'web_search', 'read_file'].entries()) {
      events.start(`m${index}`, tool); events.done(`m${index}`, tool, 1);
    }
    events.start('now', 'run_code');
    await expect(line(page)).toContainText('Running a script in the sandbox');
    const earlier = page.getByRole('button', { name: 'Show 2 earlier steps' });
    await expect(earlier).toBeVisible();
    await expect(group).toBeHidden();
    await earlier.click();
    await expect(group).toBeVisible();
  } finally { await events.close(); }
});

test('details stay closed until asked: Advanced shows the tool and its input on the line, the result only on click', async ({ page }) => {
  await host(page);
  const events = await stream(page, origin);
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    events.start('a1', 'search_files', 'refund policy');
    events.done('a1', 'search_files', 2, '{"hits": 3, "first": "Refunds within 30 days"}');
    await expect(row(page, 'Searched help files')).toHaveAttribute('data-state', 'done');
    // Simple view: plain words only, no tool name, no preview, nothing to open.
    await expect(timeline(page)).not.toContainText(/search_files|refund policy|Refunds within/);
    await advanced(page);
    const step = row(page, 'search_files');
    await expect(step.getByText('refund policy', { exact: true })).toBeVisible();
    await expect(page.getByText('Refunds within 30 days', { exact: false })).toHaveCount(0);
    const details = step.getByRole('button', { name: 'Details', exact: true });
    await expect(details).toHaveAttribute('aria-expanded', 'false');
    await details.click();
    await expect(details).toHaveAttribute('aria-expanded', 'true');
    await expect(step.getByLabel('Result preview')).toContainText('Refunds within 30 days');
    await expect(step.getByLabel('Input preview')).toContainText('refund policy');
    await details.click();
    await expect(step.getByLabel('Result preview')).toHaveCount(0);
  } finally { await events.close(); }
});

test('a refused call shows a calm "Did not run" step from the host event, without the tool name or the policy reason in Simple view', async ({ page }) => {
  await host(page);
  const events = await stream(page, origin);
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    events.emit('tool.denied', { run_id: 'native-run', tool_call_id: 'd1', tool: 'write_file', reason: 'denied by rule files-readonly' }, 1);
    const refused = row(page, 'Did not run');
    await expect(refused).toHaveAttribute('data-state', 'refused');
    await expect(refused).toContainText('Updating a file');
    // The host denies for several reasons (a rule, an unavailable backend, a tool outside run_code): the words claim none of them.
    await expect(refused).toContainText('Blocked, so it did not run. Nothing was changed.');
    await expect(refused).not.toContainText('not allowed');
    await expect(timeline(page)).not.toContainText(/write_file|files-readonly/);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await advanced(page);
    await expect(row(page, 'write_file')).toContainText('denied by rule files-readonly');
  } finally { await events.close(); }
});

test('the working line counts the elapsed time, and its ticking timer is hidden from screen readers', async ({ page }) => {
  await host(page);
  const events = await stream(page, origin);
  try {
    await page.clock.install({ time: new Date('2026-10-21T09:00:00Z') });
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    await page.clock.pauseAt(new Date('2026-10-21T09:00:02Z'));
    events.start('t1', 'run_code');
    await expect(line(page)).toContainText('Running a script in the sandbox');
    const before = await line(page).textContent();
    await page.clock.runFor(65_000);
    await expect(line(page)).not.toHaveText(before!);
    await expect(line(page)).toContainText(/1m 0[5-7]s/);
    await expect(line(page).locator('[aria-hidden="true"]').filter({ hasText: /1m 0[5-7]s/ })).toHaveCount(1);
    await expect(row(page, 'Running a script in the sandbox')).toContainText(/In progress · 1m 0[5-7]s/);
  } finally { await events.close(); }
});

test('Persian mirrors the timeline and a phone shows it without sideways scrolling', async ({ page }, info) => {
  await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await host(page);
  const events = await stream(page, origin);
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    events.start('f1', 'web_extract'); events.done('f1', 'web_extract', 3);
    events.emit('tool.denied', { run_id: 'native-run', tool_call_id: 'd1', tool: 'write_file', reason: 'denied' }, 1);
    events.start('f2', 'run_code');
    await expect(line(page)).toContainText('در حال اجرای یک اسکریپت در محیط امن');
    const running = timeline(page).locator('li[data-state="running"]');
    const mark = await running.locator('.run-step-mark').boundingBox();
    const title = await running.locator('.run-step-title').boundingBox();
    expect(mark!.x, 'the step mark sits at the right edge in Persian').toBeGreaterThan(title!.x);
    await expect(timeline(page)).not.toContainText(/Did not run|Done|In progress/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll').toBe(true);
    await shot(page, info, 'timeline-phone-fa');
    // "·" reads as the digit zero between Persian digits ("انجام شد · ۳ ثانیه" looked like "۳۰ ثانیه"): the message files own the separator.
    await expect(row(page, 'انجام شد')).toContainText('انجام شد – ۳ ثانیه');
    await expect(page.locator('.run-activity')).not.toContainText('·');
    state.status = 'completed'; state.output = 'تمام شد.';
    events.emit('run.completed', {}, 2);
    // finished: "How it answered" in Persian, its parts joined by the message files' separator, never "·"
    await expect(trace(page)).toContainText('چطور پاسخ داد');
    await expect(trace(page)).toContainText('۳ گام');
    await expect(trace(page)).not.toContainText('·');
    await expect(trace(page)).toHaveAttribute('aria-expanded', 'true');   // a refused or cut-off step is never folded away
    await expect(traceSteps(page).getByRole('listitem').nth(1)).toContainText('اجرا نشد');
    await expect(traceSteps(page)).not.toContainText(/Did not run|Done|In progress/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll').toBe(true);
  } finally { await events.close(); }
});

test('the timeline reads well in light and dark on a desktop and on a phone (owner screenshots)', async ({ page }, info) => {
  await host(page);
  const events = await stream(page, origin);
  try {
    await page.clock.install({ time: new Date('2026-10-21T09:00:00Z') });
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    await page.clock.pauseAt(new Date('2026-10-21T09:00:02Z'));
    events.start('w1', 'web_extract', 'https://bakery.example'); events.done('w1', 'web_extract', 3);
    await page.clock.runFor(8000);
    for (const id of ['s1', 's2', 's3']) { events.start(id, 'search_files', 'refunds'); events.done(id, 'search_files', 2); }
    events.emit('tool.denied', { run_id: 'native-run', tool_call_id: 'd1', tool: 'write_file', reason: 'denied' }, 1);
    events.start('r1', 'run_code', 'import csv');
    await expect(line(page)).toContainText('Running a script in the sandbox');
    await page.clock.runFor(41_000);
    for (const theme of ['light', 'dark']) {
      await page.locator('html').evaluate((element, value) => element.setAttribute('data-theme', value), theme);
      await shot(page, info, `timeline-desktop-${theme}`);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll').toBe(true);
    await shot(page, info, 'timeline-phone-dark');
    await page.locator('html').evaluate(element => element.setAttribute('data-theme', 'light'));
    await shot(page, info, 'timeline-phone-light');
  } finally { await events.close(); }
});

test('opening a group in Advanced opens none of its steps\' Details (a group has its own key)', async ({ page }) => {
  await host(page);
  const events = await stream(page, origin);
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    for (const id of ['g1', 'g2', 'g3']) { events.start(id, 'search_files', 'refunds'); events.done(id, 'search_files', 1, `result ${id}`); }
    await advanced(page);
    const group = row(page, 'Searched help files (3 times)');
    await group.getByRole('button', { name: /Searched help files \(3 times\)/ }).click();
    const more = group.getByRole('button', { name: 'Details', exact: true });
    await expect(more).toHaveCount(3);
    for (const button of await more.all()) await expect(button).toHaveAttribute('aria-expanded', 'false');
    await expect(group.getByLabel('Result preview')).toHaveCount(0);
  } finally { await events.close(); }
});

test('a reload in the middle of a run rebuilds a refused step from the replayed tool.denied event', async ({ page }) => {
  await host(page);
  const events = await stream(page, origin);
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    events.emit('tool.denied', { run_id: 'native-run', tool_call_id: 'd1', tool: 'write_file', reason: 'denied by rule files-readonly' }, 1);
    await expect(row(page, 'Did not run')).toBeVisible();
    await page.reload();
    await events.connected(2);
    await expect(row(page, 'Did not run')).toHaveCount(0);        // a fresh page knows nothing until the host replays from cursor 0
    events.emit('tool.denied', { run_id: 'native-run', tool_call_id: 'd1', tool: 'write_file', reason: 'denied by rule files-readonly' }, 1);
    const refused = row(page, 'Did not run');
    await expect(refused).toHaveAttribute('data-state', 'refused');
    await expect(refused).toContainText('Updating a file');
    await expect(timeline(page).locator('li[data-state="refused"]')).toHaveCount(1);   // the replay did not double it
  } finally { await events.close(); }
});

test('a long run says "Show 1 earlier step" in the singular', async ({ page }) => {
  await host(page);
  const events = await stream(page, origin);
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    // Five finished steps of different kinds and a running one: six rows, one hidden.
    for (const [index, tool] of ['read_file', 'web_search', 'read_file', 'web_search', 'read_file'].entries()) {
      events.start(`k${index}`, tool); events.done(`k${index}`, tool, 1);
    }
    events.start('now', 'run_code');
    await expect(page.getByRole('button', { name: 'Show 1 earlier step', exact: true })).toBeVisible();
  } finally { await events.close(); }
});

test('the count of earlier steps does not include the "Thought for" rows between them', async ({ page }) => {
  await host(page);
  const events = await stream(page, origin);
  try {
    await page.clock.install({ time: new Date('2026-10-21T09:00:00Z') });
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    await page.clock.pauseAt(new Date('2026-10-21T09:00:02Z'));
    // Five steps and a running one, 8 s apart: eleven rows (six steps, five "Thought for"), the latest five on show.
    for (const [index, tool] of ['read_file', 'web_search', 'read_file', 'web_search', 'read_file'].entries()) {
      events.start(`k${index}`, tool); events.done(`k${index}`, tool, 1);
      await page.clock.runFor(8000);
    }
    events.start('now', 'run_code');
    await expect(row(page, 'Thought for').first()).toBeVisible();
    // Hidden: three steps and three thoughts. Counting rows would say six.
    await expect(page.getByRole('button', { name: 'Show 3 earlier steps', exact: true })).toBeVisible();
  } finally { await events.close(); }
});

test('a run where every step was refused still has a summary line', async ({ page }) => {
  const state = await host(page);
  const events = await stream(page, origin);
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    events.emit('tool.denied', { run_id: 'native-run', tool_call_id: 'd1', tool: 'write_file', reason: 'denied' }, 1);
    state.status = 'completed'; state.output = 'Done without it.';
    events.emit('run.completed', {}, 2);
    await expect(trace(page)).toHaveText(/^How it answered · 1 step/);
    await expect(trace(page)).toHaveAttribute('aria-expanded', 'true');   // a refused step is never folded away: it starts open
    const refused = traceSteps(page).getByRole('listitem');
    await expect(refused).toHaveCount(1);
    await expect(refused).toHaveAttribute('data-state', 'skipped');
    await expect(refused).toContainText('Updating a file');
    await expect(refused).toContainText('Did not run');
    await refused.getByRole('button').click();
    await expect(refused).toContainText('Blocked, so it did not run. Nothing was changed.');
    await expect(refused).not.toContainText(/write_file|denied/);   // Simple view: no tool name, no policy reason
  } finally { await events.close(); }
});

// Unfold plays only when the person opens "How it answered": a trace that starts open (a refused step is never folded away) shows its
// steps at once, and the person's own close and open unfolds them.
test('Unfold: a trace that starts open shows its steps at once; opening it again by hand unfolds them', async ({ page }) => {
  const state = await host(page);
  const events = await stream(page, origin);
  const motion = () => traceSteps(page).evaluate(list => ({
    panel: getComputedStyle(list.parentElement!).animationName,
    rows: [...list.querySelectorAll(':scope > .answer-trace-step > .answer-trace-row')].map(each => getComputedStyle(each).animationName) }));
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    events.emit('tool.denied', { run_id: 'native-run', tool_call_id: 'd1', tool: 'write_file', reason: 'denied' }, 1);
    state.status = 'completed'; state.output = 'Done without it.';
    events.emit('run.completed', {}, 2);
    await expect(trace(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(traceSteps(page).getByRole('listitem')).toHaveCount(1);
    expect(await motion()).toEqual({ panel: 'none', rows: ['none'] });
    await trace(page).click();
    await expect(trace(page)).toHaveAttribute('aria-expanded', 'false');
    await trace(page).click();
    await expect(traceSteps(page).getByRole('listitem')).toHaveCount(1);
    expect(await motion()).toEqual({ panel: 'none', rows: ['answer-trace-unfold'] });
  } finally { await events.close(); }
});

// Unfold leaves no blank room: while the rows unfold, the panel is only as tall as the rows that have opened so far, so a row waiting for
// its turn does not hold an empty gap (the panel took its full height at once, and the folded rows left blank space for about 0.3 s).
test('Unfold: the panel grows with its rows, so a row that has not opened yet leaves no blank space', async ({ page }) => {
  const state = await host(page);
  const events = await stream(page, origin);
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    for (const [seq, tool] of [[1, 'write_file'], [2, 'send_email'], [3, 'delete_file']] as const)
      events.emit('tool.denied', { run_id: 'native-run', tool_call_id: `d${seq}`, tool, reason: 'denied' }, seq);
    state.status = 'completed'; state.output = 'Done without it.';
    events.emit('run.completed', {}, 4);
    await expect(trace(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(traceSteps(page).getByRole('listitem')).toHaveCount(3);
    await trace(page).click();
    await expect(trace(page)).toHaveAttribute('aria-expanded', 'false');
    // freeze the motion at its first frame right as the person opens it, then at its end
    await page.evaluate(() => {
      new MutationObserver((_, watch) => {
        const rows = document.querySelectorAll('.answer-trace-panel[data-unfold] .answer-trace-step');
        if (!rows.length) return;
        watch.disconnect();
        document.getAnimations().forEach(each => { each.pause(); each.currentTime = 0; });
      }).observe(document.body, { childList: true, subtree: true });
    });
    await trace(page).click();
    await expect(traceSteps(page).getByRole('listitem')).toHaveCount(3);
    const height = () => traceSteps(page).evaluate(list => list.parentElement!.getBoundingClientRect().height);
    const first = await height();
    // SHOT_DIR: the owner's look, a third of the way through the unfold, at 1440 and 390 wide
    if (process.env.SHOT_DIR) {
      mkdirSync(process.env.SHOT_DIR, { recursive: true });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 800 });
        await page.evaluate(() => document.getAnimations().forEach(each => { each.pause(); each.currentTime = 90; }));
        await page.screenshot({ path: join(process.env.SHOT_DIR, `unfold-90ms-${width}.png`) });
      }
      await page.evaluate(() => document.getAnimations().forEach(each => { each.pause(); each.currentTime = 0; }));
    }
    await page.evaluate(() => document.getAnimations().forEach(each => each.finish()));
    const last = await height();
    expect(first, `three rows: the panel is ${first} px at the first frame and ${last} px at rest`).toBeLessThan(last - 20);
  } finally { await events.close(); }
});

// The designer chat (Studio.tsx:DesignerTurn) uses the same view as the Try console (05.16): one timeline test here, with the
// steps open while the brain works, folded when it asks for an approval, and the approval card the action (05.13 behaviour change).
test('the designer chat shows the live timeline: open while the brain works, folded while it waits for an approval', async ({ page }) => {
  const host = await mockHost(page);
  host.run = runResult({ status: 'running' });
  const events = await sseStream(page);
  try {
    await page.goto(`/workspaces/${WS}/agent/design?brain_run=run-1`);
    await events.connected(1);
    events.emit('tool.started', { tool_call_id: 'd-1', tool: 'web_extract', preview: 'https://bakery.example' });
    await expect(line(page)).toContainText('Reading your website');
    await expect(row(page, 'Reading your website')).toHaveAttribute('data-state', 'running');
    await expect(timeline(page)).toBeVisible();                                    // running: the list is open
    events.emit('tool.completed', { tool_call_id: 'd-1', tool: 'web_extract', error: false, duration: 3, preview: 'ok' });
    await expect(row(page, 'Read your website')).toContainText('Done · 3s');
    host.approvals = [approvalRow({ args: { prompt: 'run the experiment' } })];
    host.run = runResult({ status: 'waiting_approval', pending_approvals: ['ap-1'] });
    events.emit('approval.requested', {}, 1);
    events.emit('segment.ended', {}, 2);
    await expect(line(page)).toContainText('Waiting for approval');
    await expect(timeline(page)).toBeHidden();                                     // waiting: folded, the approval card is the action
    await expect(page.locator('.run-activity-summary')).toHaveText('Read your website');
  } finally { await events.close(); }
});

// The self-test runs after the brain's turn has completed (hosts/quality_starter.py require_source_completed), so its count is not a
// step of that turn: it is its own row at the end of the design conversation, read from the review card's `self_test` (journal facts,
// hosts/quality_progress.py), never from the designer's words. "Testing your agent: 12 of 40".
const HASH = 'a'.repeat(64);
const reviewWith = (selfTest: unknown, gates: unknown = null) => ({ workspace_id: WS, phases: [{ phase: 'review', label: 'Review', status: 'open', reasons: [] }],
  current_phase: 'review', sources: [], spec: { client_id: 'c1', name: 'Blue Door FAQ', version: HASH, spec_hash: HASH }, gates,
  approval: { approved: false, rejected: false, event_id: null }, deliver: { clicked: false, event_id: null, available: false, reasons: [] },
  can_approve: false, can_accept_risk: [], blockers: [], evidence: [], draft: null, self_test: selfTest });

test('the running self-test shows its own count in the design conversation and moves with the host', async ({ page }, info) => {
  const review = reviewWith({ done: 12, total: 40 });
  await mockHost(page, { review });
  await page.goto(`/workspaces/${WS}/agent/design`);
  const conversation = page.getByRole('complementary', { name: 'Design conversation' });
  const bar = conversation.getByRole('progressbar', { name: 'Testing your agent' });
  await expect(bar).toHaveAttribute('value', '12');
  await expect(bar).toHaveAttribute('max', '40');
  await expect(conversation.getByText('Testing your agent: 12 of 40 cases', { exact: true })).toBeVisible();
  await shot(page, info, 'selftest-progress-desktop-light', conversation);
  review.self_test = { done: 13, total: 40 };
  await expect(bar).toHaveAttribute('value', '13', { timeout: 15_000 });
  // The test finished: the host has a report and no open self-test, so the row goes.
  review.self_test = null;
  (review as { gates: unknown }).gates = { evaluation_id: 'e1', report_sha256: HASH, phase: 'review', gates: { complete: true }, failing: [],
    eligible: true, accepted_exceptions: [], passed: 40, of: 40 };
  await expect(bar).toHaveCount(0, { timeout: 20_000 });
});

test('on a 1440x900 desktop the design chat stays tall enough to read, and the last row scrolls fully into view above the dock', async ({ page }) => {
  const long = 'Both drafts are staged and the refreshed test world is publishing. '.repeat(6);
  const messages = Array.from({ length: 6 }, (_, i) => ({ role: i % 2 ? 'user' : 'assistant', parts: [{ kind: 'text', id: `m${i}`, text: long }] }));
  await mockHost(page, { review: reviewWith({ done: 8, total: 24 }), transcript: { session_id: `brain:${WS}`, latest_run_id: null, messages } });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/workspaces/${WS}/agent/design`);
  const scroll = page.locator('.designer-conversation-scroll');
  const rowBox = page.locator('.selftest-progress');
  await expect(rowBox).toBeAttached();
  await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
  const inside = await page.evaluate(() => {
    const area = document.querySelector('.designer-conversation-scroll')!.getBoundingClientRect();
    const row = document.querySelector('.selftest-progress')!.getBoundingClientRect();
    return { height: area.height, top: row.top - area.top, bottom: area.bottom - row.bottom };
  });
  // The message area keeps at least half the viewport; the row sits wholly inside it once scrolled to the end.
  expect(inside.height).toBeGreaterThanOrEqual(450);
  expect(inside.top).toBeGreaterThanOrEqual(0);
  expect(inside.bottom).toBeGreaterThanOrEqual(0);
});

test('the self-test count reads in Persian digits and words on a phone', async ({ page }, info) => {
  await persian(page);
  await page.setViewportSize(PHONE);
  await mockHost(page, { review: reviewWith({ done: 12, total: 40 }) });
  await page.goto(`/workspaces/${WS}/agent/design`);
  const bar = page.getByRole('progressbar');
  await expect(bar).toHaveAttribute('value', '12');
  await expect(page.getByText('۱۲ از ۴۰', { exact: false }).filter({ visible: true }).first()).toBeVisible();   // look C repeats it in the dock, hidden on a phone
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll').toBe(true);
  await shot(page, info, 'selftest-progress-phone-fa', page.locator('.designer-conversation'));
});

test('a self-test the host says has stopped shows no moving count, only the review card\'s own sentence', async ({ page }) => {
  const review = reviewWith({ done: 12, total: 40 });
  const quality = { report: null, coverage: { untested_tiles: [], untested_evidence_settings: null },
    self_test: { evaluation_id: 'e1', state: 'stopped', reason: 'the driver failed 3 times', retrying: false } };
  await mockHost(page, { review, quality });
  await page.goto(`/workspaces/${WS}/agent/design`);
  await expect(page.getByText('The self-test stopped:', { exact: false }).first()).toBeVisible();
  await expect(page.getByRole('progressbar')).toHaveCount(0);
  await expect(page.getByText('Testing your agent: 12 of 40 cases', { exact: true })).toHaveCount(0);
});
