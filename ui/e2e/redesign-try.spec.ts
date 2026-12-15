import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type ServerResponse } from 'node:http';
import { journeyHost, moveTo, runResult, WS, type JourneyState, type Step } from './journey-fixtures';

/** Studio redesign slice 4: the inline try card. The built version is tried in the conversation, on the same page (W1, UXR "Trying the
 * agent"); a question on its way survives a reload and is sent again with the same request key, so it never becomes a second run (L1, L2,
 * Issue #129's fix for Studio's Try); before a build the Try tab is a neutral empty state, not a red error (I4); the designer's and the
 * agent's run cursors stay apart. */
const design = `/workspaces/${WS}/agent/design`;
const tryCard = (page: Page) => page.getByRole('region', { name: 'Try it' });

async function open(page: Page, state: JourneyState, step: Step) {
  moveTo(state, step);
  await page.goto(design);
  await expect(page.getByText('Help my customers with return questions from my shop website.')).toBeVisible({ timeout: 15_000 });
}

test('the built version is tried inside the conversation: one screen, one run, its answer in the card', async ({ page }) => {
  const state = await journeyHost(page, 'try');
  await open(page, state, 'try');
  await tryCard(page).getByRole('button', { name: 'Try it here' }).click();
  const box = tryCard(page).getByRole('textbox', { name: 'Message your agent' });
  await box.fill('Can I return worn shoes?');
  await box.press('Enter');
  await expect(tryCard(page)).toContainText('You can return shoes within 30 days.');
  expect(new URL(page.url()).pathname).toBe(design);                              // no second screen
  expect(new URL(page.url()).searchParams.get('try_run')).toBe('try-1');          // the agent's own cursor, apart from the designer's
  expect(new URL(page.url()).searchParams.get('brain_run')).toBeNull();
  expect(state.agentStarts.map(body => body.input)).toEqual(['Can I return worn shoes?']);
  expect(state.posts.filter(post => /\/designer\//.test(post.path))).toEqual([]);  // trying decides nothing
});

test('L1 and L2: a reload while the question is on its way shows the question, not the starters, and sends it again as the same run', async ({ page }) => {
  const state = await journeyHost(page, 'try');
  let release!: () => void;
  state.holdAgentStart = new Promise<void>(resolve => { release = resolve; });
  await open(page, state, 'try');
  await tryCard(page).getByRole('button', { name: 'Try it here' }).click();
  const box = tryCard(page).getByRole('textbox', { name: 'Message your agent' });
  await box.fill('Do sale items get a refund?');
  await box.press('Enter');
  await expect.poll(() => state.agentStarts.length).toBe(1);
  await page.reload();
  // the card opens by itself with the question shown as on its way; no starter questions stand in for it
  await expect(tryCard(page).getByRole('region', { name: 'Your message' })).toContainText('Do sale items get a refund?');
  await expect(tryCard(page).locator('[aria-label="Starter questions"]')).toHaveCount(0);
  await expect(tryCard(page).getByRole('textbox', { name: 'Message your agent' })).toHaveValue('');
  await expect.poll(() => state.agentStarts.length).toBe(2);
  release();
  await expect(tryCard(page)).toContainText('You can return shoes within 30 days.');
  const keys = new Set(state.agentStarts.map(body => body.request_key));
  expect(keys.size, 'the same request key: the host answers it with the same run').toBe(1);
});

test('I4 (done by the quick wins, pinned here): before a build there is no try card, and the Try tab is a calm empty state, never an error', async ({ page }) => {
  const state = await journeyHost(page, 'quiet');
  await open(page, state, 'quiet');
  await expect(tryCard(page)).toHaveCount(0);
  await page.goto(`/workspaces/${WS}/agent/try`);
  await expect(page.getByText('You can try it once the brain has built it.')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByText('Agent unavailable')).toHaveCount(0);
});

test('the try card in both themes and on a phone', async ({ page }) => {
  const dir = process.env.SHOT_DIR;
  if (!dir) test.skip();
  mkdirSync(dir!, { recursive: true });
  const state = await journeyHost(page, 'try');
  for (const theme of ['dark', 'light'] as const) for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await page.addInitScript(value => { localStorage.setItem('agentogami_theme', value); }, theme);
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width, height });
    await open(page, state, 'try');
    await tryCard(page).getByRole('button', { name: 'Try it here' }).click();
    const box = tryCard(page).getByRole('textbox', { name: 'Message your agent' });
    await box.fill('Can I return worn shoes?');
    await box.press('Enter');
    await expect(tryCard(page)).toContainText('You can return shoes within 30 days.');
    await tryCard(page).scrollIntoViewIfNeeded();
    await page.waitForTimeout(600);
    await page.screenshot({ path: join(dir!, `try-${width}-${theme}.png`) });
  }
});

// QA walk 2026-12-14: on a phone, "Reset chat" on the Try page sat under the message box after an answer, behind the bottom bar.
test('on a phone the Try page follows its end: after an answer, Reset chat is in view above the message box', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await journeyHost(page, 'try');
  const answer = Array.from({ length: 12 }, (_, at) => `Line ${at + 1}: you can return shoes within 30 days.`).join('\n\n');
  await page.route(url => /\/agent\/runs\/[^/]+$/.test(url.pathname), route => route.fulfill({ json: { ...runResult({ run_id: 'try-1', status: 'completed', output: answer }) } }));
  await page.goto(`/workspaces/${WS}/agent/try`);
  const box = page.getByRole('textbox', { name: 'Message your agent', exact: true });
  await box.fill('Can I return worn shoes?');
  await box.press('Enter');
  await expect(page.getByText('Line 12: you can return shoes within 30 days.', { exact: true })).toBeVisible();
  const reset = page.getByRole('button', { name: 'Reset chat', exact: true });
  await expect(reset).toBeVisible();
  const inView = () => reset.evaluate(element => {
    const scroller = element.closest('.native-console-scroll')!.getBoundingClientRect();
    const composer = document.querySelector('.native-console-composer')!.getBoundingClientRect();
    const own = element.getBoundingClientRect();
    return own.top >= scroller.top && own.bottom <= scroller.bottom && own.bottom <= composer.top;
  });
  await expect.poll(inView, { message: 'Reset chat is whole inside the conversation, above the message box' }).toBe(true);
  // The conversation gets shorter with no new content in it (the keyboard opens, the bottom bar or the page header grows after the answer):
  // its end must stay in view for a person who was at the end.
  await page.setViewportSize({ width: 390, height: 640 });
  await expect.poll(inView, { message: 'Reset chat stays in view when the conversation gets shorter' }).toBe(true);
  // A person who scrolled up to read is left where they are when it gets shorter again.
  await page.locator('.native-console-scroll').evaluate(element => { element.scrollTop = 0; });
  await expect.poll(() => page.locator('.native-console-scroll').evaluate(element => element.scrollTop)).toBe(0);
  await page.setViewportSize({ width: 390, height: 600 });
  await page.waitForTimeout(300);
  expect(await page.locator('.native-console-scroll').evaluate(element => element.scrollTop)).toBe(0);
  expect(state.agentStarts).toHaveLength(1);
});

/** Real browser EventSource and real SSE bytes for the agent's runs (the host's event route is answered by a small local server). */
async function stream(page: Page) {
  const connections: ServerResponse[] = [];
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'access-control-allow-origin': '*' });
    response.write(': open\n\n');
    connections.push(response);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await page.route('**/api/runs/*/events?*', route => {
    const original = new URL(route.request().url());
    return route.continue({ url: `http://127.0.0.1:${port}${original.pathname}${original.search}` });
  });
  return {
    async connected(count: number) { await expect.poll(() => connections.length).toBe(count); },
    emit(type: string, seq: number) {
      connections.at(-1)!.write(`id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ schema_version: 1, event_id: `event-${seq}`, seq, type, run_id: 'try-1', payload: {} })}\n\n`);
    },
    async close() { for (const item of connections) item.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}

// QA walk 2026-12-14: an answer watched in Live preview showed "How it answered", but on the Try page, opened from it, the same answer did not.
test('an answer watched in the conversation keeps its "How it answered" on the Try page opened from it', async ({ page }) => {
  const state = await journeyHost(page, 'try');
  let status = 'running';
  await page.route(url => /\/agent\/runs\/[^/]+$/.test(url.pathname), route => route.fulfill({ json: runResult({ run_id: 'try-1', status,
    output: status === 'completed' ? 'You can return shoes within 30 days.' : null }) }));
  const events = await stream(page);
  try {
    await open(page, state, 'try');
    await tryCard(page).getByRole('button', { name: 'Try it here' }).click();
    const box = tryCard(page).getByRole('textbox', { name: 'Message your agent' });
    await box.fill('Can I return worn shoes?');
    await box.press('Enter');
    await events.connected(1);
    events.emit('run.claimed', 1);
    await expect(tryCard(page).getByLabel('Run activity')).toBeVisible();
    status = 'completed';
    events.emit('run.completed', 2);
    await expect(tryCard(page)).toContainText('You can return shoes within 30 days.');
    await expect(tryCard(page).getByRole('button', { name: /^How it answered/ })).toBeVisible();
    // the same tab goes to the page of its own: a new console, which knows the run only by its address
    await tryCard(page).getByRole('link', { name: 'Open on its own page' }).click();
    await expect(page).toHaveURL(/\/agent\/try\?try_run=try-1$/);
    await expect(page.getByText('You can return shoes within 30 days.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /^How it answered/ })).toHaveCount(1);
  } finally { await events.close(); }
});
