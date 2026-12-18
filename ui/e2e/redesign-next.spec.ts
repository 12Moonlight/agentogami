import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { journeyHost, WS } from './journey-fixtures';
import { nextOf } from './next-fixture';

/** Studio redesign slice 6: the strip reads where things stand in one read (`GET …/next`), and the conversation keeps a record line
 * for each thing the platform recorded, from the host's records and never from anyone's words. */
const design = `/workspaces/${WS}/agent/design`;
const strip = (page: Page) => page.getByRole('region', { name: 'Where things stand' });
const AT = '2026-11-29T09:05:00+00:00';
const line = (id: string, record: string, over: Record<string, unknown> = {}) =>
  ({ role: 'assistant', parts: [{ kind: 'record', id, record, at: AT, version: null, count: null, ...over }] });

test('the strip says what the one read says, and asks it again when the person sends a message', async ({ page }) => {
  const state = await journeyHost(page, 'quiet');
  const reads: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === `/api/workspaces/${WS}/next`) reads.push(request.url()); });
  // the other reads say "quiet"; only `/next` says a key waits: the strip follows `/next`
  await page.route(url => url.pathname === `/api/workspaces/${WS}/next`, route => route.fulfill({ json: nextOf(WS, {
    review: { ...(state.review as Record<string, unknown>), sources: [{ key: 'shop-key', kind: 'connection', state: 'pending', service: 'Shop' }] },
    run: { ...state.run, run_id: state.runId } }) }));
  await page.goto(design);
  await expect(strip(page).locator('.status-strip-line')).toHaveText(/It needs the key for Shop/);
  const before = reads.length;
  const box = page.getByRole('textbox', { name: 'Message your designer' });
  await box.fill('Use the return policy page too.');
  await box.press('Enter');
  await expect.poll(() => reads.length, { message: 'a new turn asks where things stand again' }).toBeGreaterThan(before);
});

test('record lines sit in the thread where they happened, and a line of an unknown kind is not shown', async ({ page }) => {
  const state = await journeyHost(page, 'live');
  const transcript = state.transcript as { messages: unknown[] };
  state.transcript = { ...transcript, messages: [...transcript.messages.slice(0, 1), line('record:read:j1', 'pages_read', { count: 18 }),
    ...transcript.messages.slice(1), line('record:ev_1', 'go_live', { version: 1 }), line('record:ev_x', 'approved_by_designer', { version: 1 }),
    line('record:read:j0', 'pages_read')] };
  await page.goto(design);
  const notes = page.locator('.studio-record');
  await expect(notes).toHaveCount(2);
  await expect(notes.nth(0)).toContainText('18 pages read');
  await expect(notes.nth(1)).toContainText('You put version 1 live');
  await expect(notes.nth(1)).toHaveAttribute('aria-label', 'Recorded by the platform: You put version 1 live');
  const order = await page.locator('.studio-msg, .studio-record').evaluateAll(items => items.map(item => item.textContent ?? ''));
  expect(order.findIndex(text => text.includes('18 pages read'))).toBeGreaterThan(order.findIndex(text => text.includes('Help my customers')));
  expect(order.findIndex(text => text.includes('18 pages read'))).toBeLessThan(order.findIndex(text => text.includes('I will look at your site')));
  await expect(page.getByText('approved_by_designer')).toHaveCount(0);
});

test('record lines in both themes, on a phone and in Persian', async ({ page }) => {
  const dir = process.env.SHOT_DIR;
  if (!dir) test.skip();
  mkdirSync(dir!, { recursive: true });
  const state = await journeyHost(page, 'live');
  const transcript = state.transcript as { messages: unknown[] };
  state.transcript = { ...transcript, messages: [...transcript.messages, line('record:read:j1', 'pages_read', { count: 18 }),
    line('record:ev_1', 'go_live', { version: 1 }), line('record:ev_2', 'stop', { version: 1 })] };
  for (const theme of ['dark', 'light'] as const) for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await page.addInitScript(value => { localStorage.setItem('agentogami_theme', value); }, theme);
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width, height });
    await page.goto(design);
    await expect(page.locator('.studio-record')).toHaveCount(3);
    await page.waitForTimeout(600);
    await page.screenshot({ path: join(dir!, `record-lines-${width}-${theme}.png`) });
  }
  await page.addInitScript(() => { localStorage.setItem('agentogami_studio_language', 'fa'); });
  await page.goto(design);
  await expect(page.locator('.studio-record').nth(1)).toContainText('نسخهٔ ۱ را فعال کردید');
  await page.screenshot({ path: join(dir!, 'record-lines-1440-fa.png') });
});

// Walk of 2026-12-14: "The self-test is queued… Results aren't available yet" stayed the last word on the page after the test had
// passed. The host's line for the finished test sits after that message, and the page reads the conversation again when the test
// step moves, without a reload.
test('a finished self-test gets its own line after the message that said it was queued, without a reload', async ({ page }) => {
  const state = await journeyHost(page, 'built');
  const queued = { role: 'assistant', parts: [{ kind: 'text', id: 'run-0:3:0', text: "The self-test is queued. Results aren't available yet." }] };
  const transcript = state.transcript as { messages: unknown[] };
  state.transcript = { ...transcript, messages: [...transcript.messages, queued] };
  let tested = false;
  const steps = () => (['describe', 'design', 'build', 'test', 'live'] as const).map(key => ({ key, summary: key,
    state: key === 'build' || (key === 'test' && tested) ? 'verified' : key === 'live' ? 'drafted' : key === 'test' ? 'unavailable' : 'verified' }));
  const tiles = (['purpose', 'knowledge', 'connections', 'actions', 'guardrails', 'model'] as const).map(key => ({ key, state: 'verified',
    summary: key, explanation: key, origin: 'fixture' }));
  await page.route(url => url.pathname === `/api/workspaces/${WS}/blueprint`, route => route.fulfill({ json: { source_hash: null,
    spec_hash: null, build_identity: 'b1', changed_since_build: false, tiles, steps: steps(), ready_count: 6, missing: [],
    attention_count: 0, fingerprint: tested ? 'tested' : 'testing' } }));
  let loads = 0;
  page.on('load', () => { loads++; });
  await page.goto(design);
  await expect(page.getByText("The self-test is queued. Results aren't available yet.")).toBeVisible();
  await expect(page.locator('.studio-record')).toHaveCount(0);
  // the engine stores its report: the host's transcript now carries the line, and the blueprint's test step is verified
  state.transcript = { ...transcript, messages: [...transcript.messages, queued, line('record:eval:e1', 'self_test', { count: 8, of: 8 })] };
  tested = true;
  const note = page.locator('.studio-record');
  await expect(note).toHaveCount(1, { timeout: 15_000 });
  await expect(note).toContainText('Self-test finished: 8 of 8 test questions passed');
  await expect(note).toHaveAttribute('aria-label', 'Recorded by the platform: Self-test finished: 8 of 8 test questions passed');
  const order = await page.locator('.studio-msg, .studio-record').evaluateAll(items => items.map(item => item.textContent ?? ''));
  expect(order.findIndex(text => text.includes('Self-test finished'))).toBeGreaterThan(order.findIndex(text => text.includes('queued')));
  expect(loads).toBe(1);
  // a report in which no question was graded has no counts: the line says only that the test finished
  state.transcript = { ...transcript, messages: [...transcript.messages, queued, line('record:eval:e2', 'self_test')] };
  await page.reload();
  await expect(page.locator('.studio-record')).toHaveText(/^Self-test finished/);
  await expect(page.locator('.studio-record')).not.toContainText('of');
});

test('after the Go live click the conversation shows the host\'s line for it at once, after the message that said the agent is not live', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await journeyHost(page, 'built');
  const notLive = { role: 'assistant', parts: [{ kind: 'text', id: 'run-0:3:0', text: 'The assistant is not live yet.' }] };
  const transcript = state.transcript as { messages: unknown[] };
  state.transcript = { ...transcript, messages: [...transcript.messages, notLive] };
  let loads = 0;
  page.on('load', () => { loads++; });
  await page.goto(design);
  await expect(page.getByText('The assistant is not live yet.')).toBeVisible();
  await expect(page.locator('.studio-record')).toHaveCount(0);
  // the host records the click: from now on its transcript carries the line
  state.transcript = { ...transcript, messages: [...transcript.messages, notLive, line('record:ev_1', 'go_live', { version: 1 })] };
  await page.locator('header.agent-page-heading .golive-trigger').click();
  await page.getByRole('dialog', { name: 'Go live' }).getByRole('button', { name: 'Approve and go live', exact: true }).click();
  await expect(page.locator('.studio-record')).toContainText('You put version 1 live', { timeout: 10_000 });
  expect(loads).toBe(1);
});
