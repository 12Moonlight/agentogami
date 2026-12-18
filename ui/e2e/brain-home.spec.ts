import { expect, test, type Page, type Request } from '@playwright/test';
import { PHONE, persian, runResult, shot, sseStream } from './e2e-b-lib';

// Studio redesign slice 7 (plan section 1, look C "desk with dock", A on a phone): `/` is Home and Home is one box. A message is
// posted to the person's Home conversation (`POST /api/home/runs`), never to the workspace-create route, and the answer appears in place
// while the URL stays `/`. The brain's start_build card is the only creator of an agent: the person's click on it creates the agent,
// sends the brief as their first message in its conversation and opens Talk. There is no `/new` page: it redirects to Home and its
// `?brief=` fills the box. The saved conversation is never replayed: it waits under "Earlier talk". The host is mocked at the network
// edge; the event stream is a real browser EventSource reading real SSE bytes.

const ask = 'What are my agents doing right now?';
const answer = 'Three agents are live and one is being built. Nothing is waiting for you.';
const LIVE = [
  { workspace_id: 'ws_aaaaaaaaaaaa', name: 'reference Support', status: 'live', version: 8, spend: null },
  { workspace_id: 'ws_bbbbbbbbbbbb', name: 'Nan-e Khoneh Bakery', status: 'live', version: 1, spend: null },
  { workspace_id: 'ws_cccccccccccc', name: 'Support AAA', status: 'building', version: null, spend: null },
];
const WID = 'ws_123456789abc';
const saved = (...pairs: [string, string][]) => ({ session_id: 'home:fixture', latest_run_id: pairs.length ? 'run-1' : null,
  messages: pairs.flatMap(([you, brain], index) => [
    { role: 'user', parts: [{ kind: 'text', id: `run-1:${index}:0`, text: you }] },
    { role: 'assistant', parts: [{ kind: 'text', id: `run-1:${index}:1`, text: brain }] }]) });

type Over = { start?: (n: number) => { status: number; json?: unknown } | 'abort'; transcript?: unknown; agents?: unknown[];
  create?: (n: number) => { status: number; json?: unknown } | 'abort'; designStart?: (n: number) => { status: number; json?: unknown } | 'abort' };
/** The Home host: the transcript and the run are plain fields a test changes while it runs; every write is recorded. */
async function host(page: Page, over: Over = {}) {
  const state = { posts: [] as { path: string; body: any }[], creates: [] as string[], starts: 0, transcript: over.transcript ?? saved(),
    pages: {} as Record<string, unknown>, reads: [] as (string | null)[], agents: over.agents ?? LIVE,
    workspaces: 0, designStarts: [] as { path: string; body: any }[], next: {} as Record<string, unknown>, digest: null as unknown,
    run: runResult({ run_id: 'run-1', status: over.transcript ? 'completed' : 'running', output: null }) as Record<string, unknown>, cancels: 0 };
  page.on('request', (request: Request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && (/^\/(?:api|v1)\/workspaces$/.test(path) || /^\/api\/sessions\//.test(path))) state.creates.push(path);
  });
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [], agents: [], workspaces: [], messages: [], choices: [] } }));
  await page.route('**/api/inbox', route => route.fulfill({ json: { count: 0, approvals: [], questions: [] } }));
  await page.route('**/api/home', route => route.fulfill({ json: { agents: state.agents } }));
  await page.route(url => url.pathname === '/api/home/digest', route => state.digest ? route.fulfill({ json: state.digest }) : route.fulfill({ status: 404, json: { detail: 'none' } }));
  await page.route('**/api/admin/tenants', route => route.fulfill({ status: 404, json: { error: 'not found' } }));
  await page.route('**/api/feedback/settings', route => route.fulfill({ json: { deployment: true, effective: true } }));
  await page.route(url => url.pathname === '/api/home/transcript', route => {
    const before = new URL(route.request().url()).searchParams.get('before');
    state.reads.push(before);
    return before === null ? route.fulfill({ json: state.transcript })
      : state.pages[before] ? route.fulfill({ json: state.pages[before] }) : route.fulfill({ status: 404, json: { error: 'not found' } });
  });
  await page.route('**/api/home/runs', async route => {
    state.posts.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
    state.starts++;
    const outcome = over.start?.(state.starts) ?? { status: 202, json: { run_id: 'run-1' } };
    if (outcome === 'abort') return route.abort('failed');
    return route.fulfill(outcome);
  });
  await page.route('**/api/runs/*/cancel', route => { state.cancels++; return route.fulfill({ status: 202, json: {} }); });
  await page.route(url => /^\/api\/runs\/[^/]+$/.test(url.pathname), route => route.fulfill({ json: { ...state.run, run_id: new URL(route.request().url()).pathname.split('/').at(-1) } }));
  // The agent the card makes: the create route, its conversation's mode, the designer's run start, and quiet answers for Talk's reads.
  await page.route(url => url.pathname.startsWith('/api/workspaces/'), route => {
    const path = new URL(route.request().url()).pathname;
    const nextOf = /^\/api\/workspaces\/([^/]+)\/next$/.exec(path);
    if (nextOf && state.next[nextOf[1]]) return route.fulfill({ json: state.next[nextOf[1]] });
    if (/\/sessions\/[^/]+\/mode$/.test(path)) return route.fulfill({ json: { session_id: `brain:${path.split('/')[3]}`, selected_mode: 'work', updated_at: null } });
    if (path.endsWith('/brain/transcript')) return route.fulfill({ json: { session_id: `brain:${path.split('/')[3]}`, latest_run_id: null, messages: [] } });
    return route.fulfill({ status: 404, json: { error: 'none' } });
  });
  await page.route(url => url.pathname === '/api/workspaces', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: { workspaces: [] } });
    state.workspaces++;
    const outcome = over.create?.(state.workspaces) ?? { status: 201, json: { workspace_id: WID } };
    if (outcome === 'abort') return route.abort('failed');
    return route.fulfill(outcome);
  });
  await page.route(url => /^\/api\/sessions\/.+\/runs$/.test(url.pathname), route => {
    state.designStarts.push({ path: decodeURIComponent(new URL(route.request().url()).pathname), body: route.request().postDataJSON() });
    const outcome = over.designStart?.(state.designStarts.length) ?? { status: 202, json: { run_id: 'design-run' } };
    if (outcome === 'abort') return route.abort('failed');
    return route.fulfill(outcome);
  });
  return state;
}
const box = (page: Page) => page.getByRole('textbox', { name: 'Talk to your designer' });
const send = (page: Page) => page.getByRole('button', { name: 'Ask the brain', exact: true });
const earlierTalk = (page: Page) => page.getByRole('button', { name: 'Earlier talk', exact: true });

test('T-BF6a a home question posts to /api/home/runs, never creates a workspace, streams in place and the URL stays /', async ({ page }) => {
  const state = await host(page);
  const events = await sseStream(page);
  try {
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1, name: 'What should we do today?' })).toBeVisible();
    await expect(page.getByLabel('Conversation with the brain')).toHaveCount(0);   // no conversation yet
    await box(page).fill(ask);
    await send(page).click();
    await expect(page.getByLabel('Your message')).toContainText(ask);              // shown at once, before the host has saved it
    await events.connected(1);
    expect(state.posts).toEqual([{ path: '/api/home/runs', body: { input: ask, request_key: expect.any(String) } }]);
    events.emit('tool.started', { tool_call_id: 't1', tool: 'list_my_agents', preview: '' });
    events.emit('delta', { kind: 'text', index: 0, text: 'Three agents are live' });
    await expect(page.getByLabel('Brain response')).toContainText('Three agents are live');
    await expect(page.getByLabel('Run activity')).toBeVisible();
    state.run = runResult({ run_id: 'run-1', status: 'completed', output: answer });
    state.transcript = saved([ask, answer]);
    events.emit('run.completed', {}, 1);
    await expect(page.getByLabel('Brain message').filter({ hasText: answer })).toBeVisible();
    await expect(page.getByText(answer)).toHaveCount(1);
    await expect(page.getByLabel('Your message')).toHaveCount(1);
    await expect(page).toHaveURL(/\/$/);
    expect(state.creates, 'no workspace is created and no brain session is started').toEqual([]);
    await expect(page.getByRole('button', { name: 'New conversation' }), 'slice 7: the button is gone').toHaveCount(0);
    // reload: the saved conversation is never replayed; "Earlier talk" opens it from the host
    await page.reload();
    await expect(page.getByLabel('Your message')).toHaveCount(0);
    await earlierTalk(page).click();
    await expect(page.getByLabel('Brain message').filter({ hasText: answer })).toBeVisible();
    await expect(page.getByLabel('Your message').filter({ hasText: ask })).toBeVisible();
    await expect(earlierTalk(page)).toHaveCount(0);
    expect(state.creates).toEqual([]);
  } finally { await events.close(); }
});

// Review fix 1 (brain-first-studio §3.1): a Home turn can end in the kernel's terminal question (`final_result`) or a work
// recommendation (`recommend_work`). Both are shown on `/`. Neither is an Inbox card, and nothing here starts a workspace or a session run.
const question = { questions: [{ question: 'Which agent do you mean, the bakery or the support one?', choices: ['Bakery', 'Support'], multi_select: false }] };
test('a Home turn that ends in a question shows it on / and the answer is typed in the same box', async ({ page }) => {
  const state = await host(page);
  const events = await sseStream(page);
  try {
    await page.goto('/');
    await box(page).fill('How is my agent doing?');
    await send(page).click();
    await events.connected(1);
    state.run = runResult({ run_id: 'run-1', status: 'completed', output: question });
    events.emit('run.completed', {}, 1);
    const asked = page.getByLabel('Brain message').filter({ hasText: 'Which agent do you mean' });
    await expect(asked).toBeVisible();
    await expect(asked).toContainText('Bakery');
    await expect(asked).toContainText('Type your answer in the box below.');
    state.transcript = { session_id: 'home:fixture', latest_run_id: 'run-1', messages: [
      { role: 'user', parts: [{ kind: 'text', id: 'run-1:0:0', text: 'How is my agent doing?' }] },
      { role: 'assistant', parts: [{ kind: 'tool', id: 'run-1:1:0', name: 'final_result', args: {}, state: 'completed', output: null, error: null, compacted: false },
        { kind: 'question', id: 'run-1:1:0:question', questions: question.questions }] }] };
    await page.reload();
    await earlierTalk(page).click();
    await expect(page.getByLabel('Brain message').filter({ hasText: 'Which agent do you mean' })).toHaveCount(1);
    await expect(page.getByText('Type your answer in the box below.')).toBeVisible();
    await box(page).fill('The bakery one');
    await send(page).click();
    await expect.poll(() => state.posts.length).toBe(2);
    expect(state.posts[1]).toEqual({ path: '/api/home/runs', body: { input: 'The bakery one', request_key: expect.any(String) } });
    expect(state.posts[1].body.request_key).not.toBe(state.posts[0].body.request_key);
    expect(state.creates, 'no workspace and no session run').toEqual([]);
  } finally { await events.close(); }
});

test('slice 7: a Home turn that recommends work is one plain line, with no link to a page that is gone', async ({ page }) => {
  const state = await host(page);
  const events = await sseStream(page);
  try {
    await page.goto('/');
    await box(page).fill('Make me a booking helper');
    await send(page).click();
    await events.connected(1);
    state.run = runResult({ run_id: 'run-1', status: 'completed', output: { required_capability: 'tasks' } });
    events.emit('run.completed', {}, 1);
    const line = page.getByLabel('Brain message').filter({ hasText: 'This is work for an agent.' });
    await expect(line).toBeVisible();
    await expect(line.getByRole('link')).toHaveCount(0);
    await expect(page.locator('a[href^="/new"]')).toHaveCount(0);
    expect(state.creates).toEqual([]);
  } finally { await events.close(); }
});

//  (owner bug 2026-11-04) and slice 7: a build request at Home ends in one short reply and a start_build card. Its button is the one
// creator of an agent: one click creates it, sends the brief as the person's first message there and opens Talk.
const OWNER_ASK = 'I have documents (Word, PDF, Persian + English) and want an agent to answer them';
const REPLY = 'It is built on its own page, where you also add your documents.';
const BRIEF = 'An agent that answers questions from my Word and PDF documents (Persian and English). Staff use it; it answers in the language of the question and says when the documents do not hold the answer.';
const cardPart = (label: string, brief = BRIEF, kind = 'start_build') => ({ kind: 'actions', id: 'run-1:1:0:actions', cards: [{ kind, label, brief }] });
const handOff = (label = 'Build my documents agent', extra: Record<string, unknown>[] = []) => ({ session_id: 'home:fixture', latest_run_id: 'run-1', messages: [
  { role: 'user', parts: [{ kind: 'text', id: 'run-1:0:0', text: OWNER_ASK }] },
  { role: 'assistant', parts: [{ kind: 'tool', id: 'run-1:1:0', name: 'offer_actions', args: {}, state: 'completed', output: null, error: null, compacted: false },
    cardPart(label), ...extra] },
  { role: 'assistant', parts: [{ kind: 'text', id: 'run-1:2:0', text: REPLY }] }] });
/** Every request that changes something, from the first navigation. */
function writes(page: Page) {
  const seen: string[] = [];
  page.on('request', (request: Request) => { if (request.method() !== 'GET' && request.method() !== 'HEAD') seen.push(`${request.method()} ${new URL(request.url()).pathname}`); });
  return seen;
}
/** Home with a saved hand-off: the card is under "Earlier talk" like every saved turn. */
async function openHandOff(page: Page) {
  await page.goto('/');
  await earlierTalk(page).click();
}
const cardButton = (page: Page, name = 'Build my documents agent') => page.getByRole('log', { name: 'Conversation with the brain' }).getByRole('button', { name, exact: true });

test(' the owner\'s conversation: a build request at Home shows one short reply and one card, in that order', async ({ page }) => {
  const state = await host(page);
  const events = await sseStream(page);
  try {
    await page.goto('/');
    await box(page).fill(OWNER_ASK);
    await send(page).click();
    await events.connected(1);
    expect(state.posts).toEqual([{ path: '/api/home/runs', body: { input: OWNER_ASK, request_key: expect.any(String) } }]);
    state.run = runResult({ run_id: 'run-1', status: 'completed', output: REPLY });
    state.transcript = handOff();
    events.emit('run.completed', {}, 1);
    const thread = page.getByRole('log', { name: 'Conversation with the brain' });
    await expect(cardButton(page)).toBeVisible();
    await expect(thread.getByText(REPLY)).toHaveCount(1);
    await expect(thread.getByLabel('Next step')).toHaveCount(1);
    await expect(thread.getByText('Makes the agent and opens its conversation, with this as your first message.')).toBeVisible();
    const order = await thread.locator('.brain-msg').evaluateAll(nodes => nodes.map(node => (node.getAttribute('aria-label') ?? '')));
    expect(order).toEqual(['Your message', 'Brain message', 'Next step']);
    expect(state.creates, 'offering the card creates nothing').toEqual([]);
    expect(state.posts).toHaveLength(1);
  } finally { await events.close(); }
});

test('slice 7: one click on the card creates the agent, sends the brief as the first message there and opens Talk; a double click makes one agent', async ({ page }) => {
  const state = await host(page, { transcript: handOff() });
  const seen = writes(page);
  await openHandOff(page);
  await expect(cardButton(page)).toBeVisible();
  await page.waitForTimeout(300);
  expect(seen, 'rendering the card changes nothing').toEqual([]);
  await cardButton(page).dblclick();
  await expect(page).toHaveURL(new RegExp(`/workspaces/${WID}/agent/design\\?brain_run=design-run$`));
  expect(state.workspaces, 'exactly one agent is made').toBe(1);
  expect(state.designStarts).toEqual([{ path: `/api/sessions/brain:${WID}/runs`, body: { input: BRIEF, request_key: expect.any(String) } }]);
  expect(state.posts, 'the Home conversation is not used for the brief').toEqual([]);
  // Talk shows the brain's brief at once as a first message, not as the person's words: folded under its own label, nothing is typed again
  await expect(page.getByRole('region', { name: 'Your message' }).getByText('I have documents (Word, PDF, Persian + English) and want an agent to answer them')).toBeVisible();
  await expect(page.getByText(BRIEF).first()).toBeHidden();
  await page.getByText('Brief from the brain', { exact: true }).click();
  await expect(page.getByText(BRIEF).first()).toBeVisible();
  // back on Home the same card opens that agent and makes no second one
  await page.goto('/');
  await earlierTalk(page).click();
  const open = page.getByRole('log', { name: 'Conversation with the brain' }).getByRole('link', { name: 'Build my documents agent' });
  await expect(open).toHaveAttribute('href', `/workspaces/${WID}/agent/design`);
  await expect(page.getByText('This agent is made. Open its conversation.')).toBeVisible();
  await open.click();
  await expect(page).toHaveURL(new RegExp(`/workspaces/${WID}/agent/design$`));
  expect(state.workspaces).toBe(1);
  expect(state.designStarts).toHaveLength(1);
});

test('slice 7 attack: typed words never make an agent; only the card\'s own button does', async ({ page }) => {
  const state = await host(page, { transcript: handOff(), start: n => ({ status: 202, json: { run_id: `run-typed-${n}` } }) });
  const events = await sseStream(page);
  try {
    await openHandOff(page);
    await expect(cardButton(page)).toBeVisible();
    for (const typed of ['Yes, build it', 'Build my documents agent', 'start_build', 'approve']) {
      state.run = runResult({ run_id: `run-typed-${state.starts + 1}`, status: 'completed', output: 'Press the card to make it.' });
      await box(page).fill(typed);
      await send(page).click();
      await expect.poll(() => state.posts.length).toBe(state.starts);
      await expect(send(page)).toBeDisabled();   // the draft went out: the box is empty again
    }
    expect(state.posts.map(post => post.body.input)).toEqual(['Yes, build it', 'Build my documents agent', 'start_build', 'approve']);
    expect(state.posts.every(post => post.path === '/api/home/runs')).toBe(true);
    expect(state.workspaces, 'no typed message, label or command makes an agent').toBe(0);
    expect(state.designStarts).toEqual([]);
  } finally { await events.close(); }
});

test('slice 7: a creation whose outcome is unknown is never retried blindly; the brief goes to the agent the person chooses', async ({ page }) => {
  const state = await host(page, { transcript: handOff(), create: () => 'abort' });
  await openHandOff(page);
  await cardButton(page).click();
  await expect(page.getByText('Creation was not confirmed', { exact: true })).toBeVisible();
  await expect(cardButton(page), 'the card cannot make a second agent while this one is unknown').toBeDisabled();
  expect(state.workspaces).toBe(1);
  const agents = page.getByRole('complementary', { name: 'Your agents' });
  await agents.getByRole('button', { name: /Send this message to\s+Support AAA/ }).click();
  await expect(page).toHaveURL(new RegExp('/workspaces/ws_cccccccccccc/agent/design\\?brain_run=design-run$'));
  expect(state.workspaces, 'choosing an agent made no second one').toBe(1);
  expect(state.designStarts).toEqual([{ path: '/api/sessions/brain:ws_cccccccccccc/runs', body: { input: BRIEF, request_key: expect.any(String) } }]);
});

test('slice 7: an unconfirmed first message is retried with the same request key to the same agent', async ({ page }) => {
  const state = await host(page, { transcript: handOff(), designStart: n => n === 1 ? 'abort' : { status: 202, json: { run_id: 'design-run' } } });
  await openHandOff(page);
  await cardButton(page).click();
  await expect(page.getByText('Your agent is made, but your first message was not confirmed.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Retry sending', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/workspaces/${WID}/agent/design\\?brain_run=design-run$`));
  expect(state.workspaces).toBe(1);
  expect(state.designStarts).toHaveLength(2);
  expect(state.designStarts[1].body).toEqual(state.designStarts[0].body);
});

test(' a label that looks like a link or markup is plain text, an unknown kind renders nothing, at most three cards', async ({ page }) => {
  const labels = ['javascript:alert(1)', '<img src=x onerror="window.__pwned=1">', 'https://evil.example/login'];
  const transcript = { session_id: 'home:fixture', latest_run_id: 'run-1', messages: [
    { role: 'user', parts: [{ kind: 'text', id: 'run-1:0:0', text: 'build' }] },
    { role: 'assistant', parts: [{ kind: 'tool', id: 'run-1:1:0', name: 'offer_actions', args: {}, state: 'completed', output: null, error: null, compacted: false },
      { kind: 'actions', id: 'run-1:1:0:actions', cards: [...labels.map(label => ({ kind: 'start_build', label, brief: 'b' })),
        { kind: 'open', label: 'Open the inbox', page: 'inbox' }, { kind: 'reply', label: 'Say yes' }, { kind: 'start_build', label: 'x'.repeat(61), brief: 'b' },
        { kind: 'start_build', label: 'Reversed ‮txet', brief: 'b' }, { kind: 'start_build', label: 'Two\nlines', brief: 'b' },
        { kind: 'start_build', label: 'A fourth valid card', brief: 'b' }] }] }] };
  await host(page, { transcript });
  const seen = writes(page);
  await openHandOff(page);
  for (const label of labels) {
    const card = page.locator('button.brain-action__button', { hasText: label });
    await expect(card).toHaveCount(1);
    await expect(card).toHaveText(label);                      // text, not markup
  }
  expect(await page.locator('.brain-actions img, .brain-actions a').count()).toBe(0);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  await expect(page.getByText('Open the inbox')).toHaveCount(0);
  await expect(page.getByText('Say yes')).toHaveCount(0);
  await expect(page.getByText('x'.repeat(61))).toHaveCount(0);
  await expect(page.locator('.brain-actions')).not.toContainText('‮');
  await expect(page.locator('.brain-actions').getByText('Two')).toHaveCount(0);
  await expect(page.getByText('A fourth valid card')).toHaveCount(0);
  expect(seen).toEqual([]);
});

test(' review N1: Studio drops each invalid card itself, ahead of valid ones, not only past the three-card cut', async ({ page }) => {
  const transcript = { session_id: 'home:fixture', latest_run_id: 'run-1', messages: [
    { role: 'user', parts: [{ kind: 'text', id: 'run-1:0:0', text: 'build' }] },
    { role: 'assistant', parts: [{ kind: 'tool', id: 'run-1:1:0', name: 'offer_actions', args: {}, state: 'completed', output: null, error: null, compacted: false },
      { kind: 'actions', id: 'run-1:1:0:actions', cards: [
        { kind: 'start_build', label: 'Reversed ‮txet', brief: 'b' }, { kind: 'start_build', label: 'Two\nlines', brief: 'b' },
        { kind: 'start_build', label: 'x'.repeat(61), brief: 'b' }, { kind: 'open', label: 'Open the inbox', page: 'inbox' },
        { kind: 'start_build', label: 'The only valid card', brief: 'b' }] }] }] };
  await host(page, { transcript });
  await openHandOff(page);
  await expect(cardButton(page, 'The only valid card')).toBeVisible();
  await expect(page.locator('button.brain-action__button')).toHaveCount(1);
});

test(' a Persian card follows its own direction and the page stays right-to-left', async ({ page }) => {
  await persian(page);
  await host(page, { transcript: handOff('ساخت دستیار مدارک') });
  await page.goto('/');
  await page.getByRole('button', { name: 'گفتگوهای قبلی', exact: true }).click();
  const label = page.locator('button.brain-action__button span', { hasText: 'ساخت دستیار مدارک' });
  await expect(label).toBeVisible();
  expect(await label.getAttribute('dir')).toBe('auto');
  expect(await label.evaluate(node => getComputedStyle(node).direction)).toBe('rtl');
  await expect(page.getByText('دستیار را می‌سازد و گفتگوی آن را باز می‌کند، با همین متن به‌عنوان نخستین پیام شما.')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.dir)).toBe('rtl');
});

test(' a part whose cards are all invalid shows nothing', async ({ page }) => {
  await host(page, { transcript: { session_id: 'home:fixture', latest_run_id: 'run-1', messages: [
    { role: 'user', parts: [{ kind: 'text', id: 'run-1:0:0', text: 'build' }] },
    { role: 'assistant', parts: [{ kind: 'actions', id: 'run-1:1:0:actions', cards: [{ kind: 'go_live', label: 'Go live', brief: 'b' }, { kind: 'open', label: 'x' }, 'nope'] }] }] } });
  await openHandOff(page);
  await expect(page.getByLabel('Your message')).toBeVisible();
  await expect(page.locator('.brain-actions')).toHaveCount(0);
  await expect(page.getByText('Go live')).toHaveCount(0);
});

test(' the card at 390 px does not scroll sideways', async ({ page }) => {
  await host(page, { transcript: handOff('Build_my_documents_agent_with_a_very_long_unbroken_label_x') });
  await page.setViewportSize(PHONE);
  await openHandOff(page);
  await expect(page.locator('.brain-actions')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  expect(await page.locator('.brain-actions').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
});

test('T-BF6c a double submit sends one request key; an unconfirmed send retries the same key', async ({ page }) => {
  const state = await host(page, { start: n => n === 1 ? 'abort' : { status: 202, json: { run_id: 'run-1' } } });
  const events = await sseStream(page);
  try {
    await page.goto('/');
    await box(page).fill(ask);
    await send(page).dblclick();
    await expect(page.getByText('Your message was not confirmed', { exact: true })).toBeVisible();
    expect(state.posts).toHaveLength(1);
    await box(page).fill('A separate edited draft');
    await page.getByRole('button', { name: 'Retry sending', exact: true }).click();
    await expect.poll(() => state.posts.length).toBe(2);
    expect(state.posts[1].body).toEqual(state.posts[0].body);
    expect(state.posts[1].body.input).toBe(ask);
    await expect(box(page)).toHaveValue('A separate edited draft');
    expect(state.creates).toEqual([]);
  } finally { await events.close(); }
});

test('a busy conversation (409) keeps the draft, says so, and follows the run that holds it', async ({ page }) => {
  const state = await host(page, { start: () => ({ status: 409, json: { kind: 'session_busy', active_run_id: 'run-busy', status: 'running' } }) });
  state.run = runResult({ run_id: 'run-busy', status: 'running' });
  const events = await sseStream(page);
  try {
    await page.goto('/');
    await box(page).fill(ask);
    await send(page).click();
    await expect(page.getByRole('status').filter({ hasText: 'The brain is still answering' })).toBeVisible();
    await expect(box(page)).toHaveValue(ask);
    await events.connected(1);
    expect(events.connections[0].url.pathname).toBe('/api/runs/run-busy/events');
    await expect(page.getByLabel('Brain response')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Thinking' })).toBeDisabled();
    state.run = runResult({ run_id: 'run-busy', status: 'completed', output: 'Done.' });
    state.transcript = { session_id: 'home:fixture', latest_run_id: 'run-busy', messages: [
      { role: 'user', parts: [{ kind: 'text', id: 'run-busy:0:0', text: 'Earlier question' }] },
      { role: 'assistant', parts: [{ kind: 'text', id: 'run-busy:0:1', text: 'Done.' }] }] };
    events.emit('run.completed', {}, 1);
    await expect(page.getByRole('status').filter({ hasText: 'The brain is still answering' })).toHaveCount(0);
    await expect(send(page)).toBeEnabled();
    expect(state.creates).toEqual([]);
  } finally { await events.close(); }
});

test('a refused message (403) says so and keeps the draft; nothing is created', async ({ page }) => {
  const state = await host(page, { start: () => ({ status: 403, json: { error: 'forbidden' } }) });
  await page.goto('/');
  await box(page).fill(ask);
  await send(page).click();
  await expect(page.getByText('The brain could not take this message', { exact: true })).toBeVisible();
  await expect(box(page)).toHaveValue(ask);
  expect(state.creates).toEqual([]);
});

// Final pass: a message the plan or the balance refuses (402) opens the payment dialog with the server's sentence (the hook below stands in
// for it); the page adds neither "not confirmed" nor "could not take", keeps the draft, and the next send is a fresh request.
test('a message answered 402 hands the server sentence to the payment dialog, leaves no error of its own and keeps the draft', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { asked?: unknown[] };
    w.asked = [];
    window.addEventListener('agentogami:payment-needed', event => { w.asked!.push((event as CustomEvent).detail); });
  });
  const state = await host(page, { start: () => ({ status: 402, json: { detail: { code: 'insufficient_credits', message: 'You are out of credits. Upgrade your plan or buy more credits to keep going.' } } }) });
  await page.goto('/');
  await box(page).fill(ask);
  await send(page).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { asked: unknown[] }).asked))
    .toEqual([{ code: 'insufficient_credits', message: 'You are out of credits. Upgrade your plan or buy more credits to keep going.' }]);
  await expect(page.getByText('Your message was not confirmed')).toHaveCount(0);
  await expect(page.getByText('The brain could not take this message')).toHaveCount(0);
  await expect(box(page)).toHaveValue(ask);
  await expect(send(page)).toBeEnabled();
  expect(state.creates).toEqual([]);
});

test('slice 7: three examples inside the empty box fill it and never send; Home links nowhere near /new', async ({ page }) => {
  const state = await host(page);
  await page.goto('/');
  const examples = page.getByRole('group', { name: 'Examples' });
  await expect(examples.getByRole('button')).toHaveCount(3);
  await examples.getByRole('button', { name: 'FAQ assistant', exact: true }).click();
  await expect(box(page)).toHaveValue('I need an FAQ assistant that answers from the help material I provide.');
  await expect(examples, 'the examples leave once the box holds words').toHaveCount(0);
  await box(page).fill('');
  await expect(page.getByRole('group', { name: 'Examples' })).toBeVisible();
  expect(state.posts).toEqual([]); expect(state.creates).toEqual([]);
  await expect(page.locator('a[href^="/new"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'New conversation' })).toHaveCount(0);
  // Home's main canvas has no dummy "New agent" focus-only tile; the Left Rail holds the real 1-click New agent button.
  await expect(page.locator('.agent-home').getByRole('button', { name: 'New agent', exact: true })).toHaveCount(0);
  await expect(page.locator('aside.shell-rail').getByRole('button', { name: 'New agent', exact: true })).toHaveCount(1);
  expect(state.workspaces).toBe(0);
});

test('slice 7: an old /new address lands on Home; its ?brief= and ?template= fill the box and nothing is sent', async ({ page }) => {
  const state = await host(page);
  const seen = writes(page);
  await page.goto('/new?brief=' + encodeURIComponent('An assistant for my bakery orders.'));
  await expect(page).toHaveURL(/\/\?brief=/);
  await expect(page.getByRole('heading', { level: 1, name: 'What should we do today?' })).toBeVisible();
  await expect(box(page)).toHaveValue('An assistant for my bakery orders.');
  await page.goto('/new?template=faq');
  await expect(box(page)).toHaveValue(/FAQ assistant/);
  await page.goto('/new');
  await expect(page).toHaveURL(/127\.0\.0\.1:\d+\/$/);
  await expect(box(page)).toHaveValue('');
  await page.goto('/new?brief=' + encodeURIComponent('b'.repeat(2500)));
  await expect(box(page), 'a brief is cut at 2,000 characters (Appendix B), the card\'s own limit').toHaveValue('b'.repeat(2000));
  await page.waitForTimeout(300);
  expect(seen).toEqual([]); expect(state.posts).toEqual([]); expect(state.workspaces).toBe(0);
});

test('slice 7 regression: two drafts are two agents, never "0 agents" or an empty list', async ({ page }) => {
  await host(page, { agents: [
    { workspace_id: 'ws_dddddddddddd', name: 'Lead replier', status: 'draft', version: null, spend: null },
    { workspace_id: 'ws_eeeeeeeeeeee', name: 'New agent', status: 'draft', version: null, spend: null }] });
  await page.goto('/');
  const list = page.getByRole('complementary', { name: 'Your agents' });
  await expect(list.getByLabel('2 agents, drafts included')).toHaveText('2');
  await expect(list.getByRole('region', { name: 'Lead replier' })).toContainText('Draft');
  await expect(list.getByRole('region', { name: 'New agent' })).toContainText('Draft');
  await expect(page.getByText('No agents yet')).toHaveCount(0);
  await expect(page.getByText(/\b0 agents\b/)).toHaveCount(0);
});

test('slice 7: each agent is a living card: a live agent says its week from the digest, an agent that waits for a click says what', async ({ page }) => {
  const state = await host(page);
  state.digest = { period: 'this_week', first_day: '2026-11-23', last_day: '2026-11-29', pays_in: 'currency', left_out: 0, agents: [
    { workspace_id: 'ws_aaaaaaaaaaaa', name: 'reference Support', state: 'measured', credits: null, solved_percent: null, numbers: { first_day: '2026-11-23', last_day: '2026-11-29',
      feedback: true, conversations: 41, answered: 40, handed_off: 1, not_picked_up: 0, checkin_yes: 0, checkin_no: 0, thumbs_up: 0, thumbs_down: 3, unsure: 0, first_word_p50_ms: null } }] };
  state.next['ws_cccccccccccc'] = { workspace_id: 'ws_cccccccccccc', open_cards: ['pages'] };
  await page.goto('/');
  const list = page.getByRole('complementary', { name: 'Your agents' });
  await expect(list.getByRole('region', { name: 'reference Support' })).toContainText('41 conversations this week');
  const waiting = list.getByRole('region', { name: 'Support AAA' }).getByRole('link', { name: 'Needs you: Choose the pages' });
  await expect(waiting).toHaveAttribute('href', '/workspaces/ws_cccccccccccc/agent/design');
  await expect(list.getByRole('region', { name: 'Nan-e Khoneh Bakery' }).getByText(/Needs you:/)).toHaveCount(0);
});

// Final pass round 7: the Agents list and the Home card showed an agent its owner stopped as "Ready to go live" with "Needs you: Go
// live", while its own page said "Stopped" and "Needs you: Start again". Both read the agent's `GET …/next` and say what its page says,
// by the status strip's own rule; a built agent that never went live still reads "Ready to go live".
test('a stopped agent reads "Stopped" and "Start again" on Home and in the Agents list; a built agent not yet live reads "Ready to go live"', async ({ page }) => {
  const stopped = 'ws_ssssssssssss', built = 'ws_bbbbbbbbbbbb';
  const state = await host(page, { agents: [
    { workspace_id: stopped, name: 'Stopped helper', status: 'ready', version: 1, spend: null },
    { workspace_id: built, name: 'Built helper', status: 'ready', version: 1, spend: null }] });
  state.next[stopped] = { workspace_id: stopped, open_cards: ['golive'], built: { version: 1, approved: true, clicked: true },
    live: { status: 'stopped', can_start: true, still_serving: null } };
  state.next[built] = { workspace_id: built, open_cards: ['golive'], built: { version: 1, approved: true, clicked: false }, live: null };
  for (const [path, where] of [['/', page.getByRole('complementary', { name: 'Your agents' })], ['/agents', page.getByRole('main')]] as const) {
    await page.goto(path);
    const card = where.getByRole('region', { name: 'Stopped helper' });
    await expect(card.getByRole('link', { name: 'Needs you: Start again' }), path).toBeVisible();
    await expect(card.locator('.home-agent-status'), path).toHaveText('Stopped');
    await expect(card, path).not.toContainText('Ready to go live');
    await expect(card, path).not.toContainText('Go live');
    const other = where.getByRole('region', { name: 'Built helper' });
    await expect(other.locator('.home-agent-status'), path).toHaveText('Ready to go live');
    await expect(other.getByRole('link', { name: 'Needs you: Go live' }), path).toBeVisible();
  }
});

test('slice 7: a signed-out visitor sees the sign-in at the top of Home, before the box, and no error', async ({ page }) => {
  await host(page);
  await page.route('**/api/home', route => route.fulfill({ status: 401, json: { error: 'unauthorized' } }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: { google: false, signed_in: false, email: null, name: null } }));
  await page.addInitScript(() => localStorage.removeItem('agentogami_token'));
  await page.goto('/');
  const signIn = page.getByRole('region', { name: 'Sign in', exact: true });
  await expect(signIn.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  expect((await signIn.boundingBox())!.y).toBeLessThan((await box(page).boundingBox())!.y);
  await expect(page.getByText('Agents unavailable')).toHaveCount(0);
  await expect(page.getByText('Your agents will appear here after you sign in.')).toBeVisible();
});

test('slice 7: the agents sit under the centered box on a wide screen and on a phone (Vibe Canvas centered Home: the box first)', async ({ page }) => {
  await host(page);
  await page.goto('/');
  const list = page.getByRole('complementary', { name: 'Your agents' });
  await expect(list.getByRole('region', { name: 'reference Support' })).toBeVisible();
  const wide = { list: (await list.boundingBox())!, box: (await box(page).boundingBox())! };
  expect(wide.list.y, 'under the centered box').toBeGreaterThanOrEqual(wide.box.y + wide.box.height - 1);
  await page.setViewportSize(PHONE);
  await expect(list).toBeVisible();
  const narrow = { list: (await list.boundingBox())!, box: (await box(page).boundingBox())! };
  expect(narrow.list.y, 'under the box').toBeGreaterThanOrEqual(narrow.box.y + narrow.box.height - 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test('slice 7: a saved conversation from minutes ago is still folded, and a turn still running when the page opens is followed', async ({ page }) => {
  const state = await host(page, { transcript: saved([ask, answer]) });
  await page.goto('/');
  await expect(earlierTalk(page)).toBeVisible();
  await expect(page.getByText(answer)).toHaveCount(0);
  // a reload while a turn runs: that turn alone is on screen, followed from its saved state
  state.run = runResult({ run_id: 'run-2', status: 'running', output: null });
  state.transcript = { session_id: 'home:fixture', latest_run_id: 'run-2', messages: [...saved([ask, answer]).messages,
    { role: 'user', parts: [{ kind: 'text', id: 'run-2:0:0', text: 'And the bakery?' }] }] };
  const events = await sseStream(page);
  try {
    await page.reload();
    await expect(page.getByLabel('Your message').filter({ hasText: 'And the bakery?' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
    await expect(page.getByText(answer)).toHaveCount(0);
    await expect(earlierTalk(page)).toBeVisible();
  } finally { await events.close(); }
});

test('with a conversation, Home at 390 px does not scroll sideways', async ({ page }) => {
  await host(page, { transcript: saved([ask, answer]) });
  await page.setViewportSize(PHONE);
  await page.goto('/');
  await earlierTalk(page).click();
  await expect(page.getByLabel('Brain message').filter({ hasText: answer })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  expect(await page.locator('.agent-home').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await page.locator('.brain-dock').evaluate(element => getComputedStyle(element).position)).toBe('sticky');
});

test('Persian: Home and its conversation in right-to-left', async ({ page }) => {
  await persian(page);
  await host(page, { transcript: saved(['وضعیت دستیارها چطور است؟', 'سه دستیار فعال هستند و یکی در حال ساخت است.']) });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('امروز چه کاری انجام دهیم؟');
  await expect(page.getByRole('textbox', { name: 'گفتگو با طراح' })).toBeVisible();
  await page.getByRole('button', { name: 'گفتگوهای قبلی', exact: true }).click();
  await expect(page.getByLabel('Brain message')).toContainText('سه دستیار فعال هستند');
  expect(await page.evaluate(() => document.documentElement.dir)).toBe('rtl');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

/** One saved turn of run `n`: its message and the brain's reply, with ids that belong to that run. */
const turn = (n: number) => [{ role: 'user', parts: [{ kind: 'text', id: `run-${n}:0:0`, text: `Question ${n}` }] },
  { role: 'assistant', parts: [{ kind: 'text', id: `run-${n}:0:1`, text: `Answer ${n}` }] }];

test(' a long conversation shows its newest turns and "Show earlier messages" reads the page before the cursor, once, above them', async ({ page }) => {
  const state = await host(page, { transcript: { session_id: 'home:fixture', latest_run_id: 'run-21', earlier: 'run-2', messages: turn(21) } });
  state.pages['run-2'] = { session_id: 'home:fixture', latest_run_id: 'run-1', earlier: null, messages: turn(1) };
  await page.goto('/');
  await earlierTalk(page).click();
  await expect(page.getByLabel('Brain message').filter({ hasText: 'Answer 21' })).toBeVisible();
  await expect(page.getByText('Question 1', { exact: true })).toHaveCount(0);
  const more = page.getByRole('button', { name: 'Show earlier messages' });
  await more.dblclick();
  await expect(page.getByText('Question 1', { exact: true })).toBeVisible();
  await expect(more).toHaveCount(0);
  expect(state.reads.filter(before => before === 'run-2')).toHaveLength(1);
  const order = await page.locator('.brain-thread .brain-msg').allInnerTexts();
  expect(order.findIndex(text => text.includes('Question 1'))).toBeLessThan(order.findIndex(text => text.includes('Question 21')));
  expect(order.filter(text => text.includes('Question 21'))).toHaveLength(1);
});

test(' the saved conversation moving on while earlier messages are open leaves no gap and no repeat', async ({ page }) => {
  const state = await host(page, { start: () => ({ status: 202, json: { run_id: 'run-4' } }),
    transcript: { session_id: 'home:fixture', latest_run_id: 'run-3', earlier: 'run-2', messages: [...turn(2), ...turn(3)] } });
  state.pages['run-2'] = { session_id: 'home:fixture', latest_run_id: 'run-1', earlier: null, messages: turn(1) };
  state.pages['run-3'] = { session_id: 'home:fixture', latest_run_id: 'run-2', earlier: null, messages: [...turn(1), ...turn(2)] };
  const events = await sseStream(page);
  try {
    await page.goto('/');
    await earlierTalk(page).click();
    await page.getByRole('button', { name: 'Show earlier messages' }).click();
    await expect(page.getByText('Question 1', { exact: true })).toBeVisible();
    await box(page).fill('Question 4');
    state.run = runResult({ run_id: 'run-4', status: 'running' });
    await send(page).click();
    await events.connected(1);
    state.run = runResult({ run_id: 'run-4', status: 'completed', output: 'Answer 4' });
    state.transcript = { session_id: 'home:fixture', latest_run_id: 'run-4', earlier: 'run-3', messages: [...turn(3), ...turn(4)] };
    events.emit('run.completed', {}, 1);
    await expect(page.getByText('Answer 4', { exact: true })).toBeVisible();
    for (const n of [1, 2, 3, 4]) await expect(page.getByText(`Question ${n}`, { exact: true })).toHaveCount(1);
    const order = await page.locator('.brain-thread .brain-msg').allInnerTexts();
    const at = (n: number) => order.findIndex(text => text.includes(`Question ${n}`));
    expect([at(1), at(2), at(3), at(4)]).toEqual([...[at(1), at(2), at(3), at(4)]].sort((a, b) => a - b));
  } finally { await events.close(); }
});

test('a message sent from a folded conversation shows alone, and the old turns stay behind "Earlier talk"', async ({ page }) => {
  const state = await host(page, { start: () => ({ status: 202, json: { run_id: 'run-2' } }),
    transcript: { session_id: 'home:fixture', latest_run_id: 'run-1', messages: turn(1) } });
  const events = await sseStream(page);
  try {
    await page.goto('/');
    await expect(earlierTalk(page)).toBeVisible();
    await box(page).fill('Question 2');
    state.run = runResult({ run_id: 'run-2', status: 'running' });
    await send(page).click();
    await events.connected(1);
    state.run = runResult({ run_id: 'run-2', status: 'completed', output: 'Answer 2' });
    state.transcript = { session_id: 'home:fixture', latest_run_id: 'run-2', messages: [...turn(1), ...turn(2)] };
    events.emit('run.completed', {}, 1);
    await expect(page.getByLabel('Brain message').filter({ hasText: 'Answer 2' })).toBeVisible();
    await expect(page.getByLabel('Your message').filter({ hasText: 'Question 2' })).toHaveCount(1);
    await expect(page.getByText('Question 1', { exact: true })).toHaveCount(0);
    await earlierTalk(page).click();
    await expect(page.getByText('Question 1', { exact: true })).toBeVisible();
  } finally { await events.close(); }
});

// Evidence and a layout check: a long conversation keeps the chat box in reach, above the phone's bottom bar.
test('a long conversation keeps the chat box at the bottom of the screen', async ({ page }) => {
  const pairs: [string, string][] = Array.from({ length: 9 }, (_, index) => [`Question number ${index + 1}: how is agent ${index + 1}?`,
    `Agent ${index + 1} is live and answered most of its questions this week. Nothing needs you.`]);
  await host(page, { transcript: saved(...pairs) });
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.goto('/');
    await earlierTalk(page).click();
    await expect(page.getByLabel('Brain message').first()).toBeVisible();
    await page.getByLabel('Your message').nth(2).scrollIntoViewIfNeeded();
    const dock = await page.locator('.brain-dock').boundingBox();
    const bar = await page.getByRole('navigation', { name: 'Phone navigation' }).boundingBox().catch(() => null);
    expect(dock!.y + dock!.height, `the chat box is inside the screen (${width})`).toBeLessThanOrEqual(height + 1);
    expect(dock!.y, `the chat box is on screen (${width})`).toBeGreaterThan(height / 2);
    if (bar) expect(dock!.y + dock!.height, 'the chat box is above the bottom bar').toBeLessThanOrEqual(bar.y + 1);
  }
});

test('quick win 14: on a phone, opening earlier talk lands on the last reply with the docked box below it, not over it', async ({ page }) => {
  const long = Array.from({ length: 6 }, (_, index) => turn(index + 1)).flat();
  await host(page, { transcript: { session_id: 'home:fixture', latest_run_id: 'run-6', messages: long } });
  await page.setViewportSize(PHONE);
  await page.goto('/');
  await earlierTalk(page).click();
  const last = page.getByLabel('Brain message').filter({ hasText: 'Answer 6' });
  await expect(last).toBeVisible();
  const dock = page.locator('.brain-dock');
  await expect.poll(async () => { const reply = await last.boundingBox(), place = await dock.boundingBox(); return !!reply && !!place && reply.y + reply.height <= place.y + 1; },
    { message: 'the last reply ends above the docked box' }).toBe(true);
});

// Owner report 2026-10-27: what scrolls spans the whole page area; only the content inside it is a centred column.
test('on a wide screen Home scrolls at the edge of the page area, not in a column in the middle', async ({ page }) => {
  const pairs: [string, string][] = Array.from({ length: 6 }, (_, index) => [`Question ${index + 1}`, `Answer ${index + 1}.`]);
  await host(page, { transcript: saved(...pairs) });
  await page.setViewportSize({ width: 1872, height: 600 });
  await page.goto('/');
  await earlierTalk(page).click();
  await expect(page.getByText('reference Support', { exact: true })).toBeVisible();
  const layout = await page.evaluate(() => {
    const main = document.querySelector('main#main-content')!.getBoundingClientRect();
    const home = document.querySelector('.brain-home')!.getBoundingClientRect();
    const style = getComputedStyle(document.querySelector('.brain-home')!);
    const content = { left: home.left + parseFloat(style.paddingLeft), right: home.right - parseFloat(style.paddingRight) };
    const boxes = [...document.querySelectorAll('main, main *')].filter(element =>
      /(auto|scroll)/.test(getComputedStyle(element).overflowY) && element.scrollHeight > element.clientHeight + 1)
      .map(element => { const box = element.getBoundingClientRect();
        return { name: element.className, left: Math.round(box.left - main.left), right: Math.round(main.right - box.right) }; });
    return { boxes, off: Math.round(Math.abs((content.left + content.right) / 2 - (main.left + main.width / 2))) };
  });
  expect(layout.boxes.length, 'Home scrolls at this height').toBeGreaterThan(0);
  for (const scroller of layout.boxes) {
    expect(scroller.left, 'what scrolls spans the page area').toBeLessThanOrEqual(1);
    expect(scroller.right, 'what scrolls spans the page area').toBeLessThanOrEqual(1);
  }
  expect(layout.off, 'the content stays a centred column').toBeLessThanOrEqual(1);
});

// Owner report 2026-10-27: a 401 is a missing or expired sign-in: the page says so and offers Sign in, nothing is sent again by itself, and
// what the person wrote is still in the box after they sign in. A card pressed with an expired sign-in makes nothing and offers Sign in.
test('an expired sign-in: a message or a card press on Home offers Sign in and the draft survives signing in', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('agentogami_token', 'expired-token'));
  const state = await host(page, { transcript: handOff(), start: () => ({ status: 401, json: { error: 'unauthorized' } }), create: () => ({ status: 401, json: { error: 'unauthorized' } }) });
  const posted: string[] = [];
  page.on('request', request => { if (request.method() === 'POST') posted.push(new URL(request.url()).pathname); });
  await page.goto('/');
  await box(page).fill('hi');
  await send(page).click();
  const notice = page.getByRole('alert').filter({ hasText: 'Sign in to send this' });
  await expect(notice).toContainText('Your sign-in is missing or has expired. Sign in, then send it again: what you wrote is kept here.');
  await expect(page.getByText(/Could not create this agent|The brain could not take this message/)).toHaveCount(0);
  expect(posted).toEqual(['/api/home/runs']);
  await notice.getByRole('button', { name: 'Sign in', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Sign in' });
  await dialog.getByLabel('Token').fill('fixture-token-home');
  await dialog.getByRole('button', { name: 'Save token', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(box(page), 'the draft survives signing in').toHaveValue('hi');
  await expect(notice).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(posted, 'signing in sends nothing by itself').toEqual(['/api/home/runs']);
  // a card pressed while the sign-in is refused: one refused create, then the sign-in notice, and nothing else
  await page.evaluate(() => localStorage.setItem('agentogami_token', 'expired-again'));
  await page.reload();
  await earlierTalk(page).click();
  await cardButton(page).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Sign in to send this' })).toBeVisible();
  expect(posted.filter(path => path === '/api/workspaces')).toHaveLength(1);
  expect(state.designStarts).toEqual([]);
});

test('a draft kept for signing in goes when the person sends it', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('agentogami_token', 'expired-token'));
  await host(page, { start: n => n === 1 ? { status: 401, json: { error: 'unauthorized' } } : { status: 202, json: { run_id: 'run-1' } } });
  const notice = page.getByRole('alert').filter({ hasText: 'Sign in to send this' });
  await page.goto('/');
  await box(page).fill('hi');
  await send(page).click();
  await expect(notice).toBeVisible();
  await send(page).click();                                    // the same message, sent again, goes through
  await expect(notice).toHaveCount(0);
  await expect(box(page)).toHaveValue('');
  await page.getByRole('link', { name: 'reference Support', exact: true }).click();   // leave Home inside the app, then come back
  await page.getByRole('link', { name: 'Ask Brain', exact: true }).first().click();
  await expect(page).toHaveURL(/\/$/);
  await expect(box(page), 'a message that went through does not come back').toHaveValue('');
});

// Evidence only (SHOT_DIR): Home, light and dark, 1440 and 390, a conversation with the card, the empty Home and Persian.
test('screenshots: Home, light and dark, 1440 and 390, with the card, empty, and Persian', async ({ page, browser }) => {
  test.skip(!process.env.SHOT_DIR, 'SHOT_DIR is not set');
  const state = await host(page, { agents: [...LIVE, { workspace_id: 'ws_dddddddddddd', name: 'Lead replier', status: 'draft', version: null, spend: null }] });
  state.next['ws_dddddddddddd'] = { workspace_id: 'ws_dddddddddddd', open_cards: ['pages'] };
  state.run = runResult({ run_id: 'run-1', status: 'completed', output: REPLY });   // the saved turn is over: it waits under "Earlier talk"
  state.digest = { period: 'this_week', first_day: '2026-11-23', last_day: '2026-11-29', pays_in: 'currency', left_out: 0, agents: [
    { workspace_id: 'ws_aaaaaaaaaaaa', name: 'reference Support', state: 'measured', credits: null, solved_percent: null, numbers: { first_day: '2026-11-23', last_day: '2026-11-29',
      feedback: true, conversations: 41, answered: 40, handed_off: 1, not_picked_up: 0, checkin_yes: 0, checkin_no: 0, thumbs_up: 9, thumbs_down: 3, unsure: 2, first_word_p50_ms: 1800 } }] };
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark']) {
      await page.addInitScript(value => { try { localStorage.setItem('agentogami_theme', value); } catch { /* optional */ } }, theme);
      state.transcript = saved();
      await page.goto('/');
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await expect(page.getByRole('group', { name: 'Examples' })).toBeVisible();
      await page.waitForTimeout(300);
      await shot(page, `after-home-empty-${theme}-${width}`);
      state.transcript = handOff();
      await page.goto('/');
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await earlierTalk(page).click();
      await expect(cardButton(page)).toBeVisible();
      await page.waitForTimeout(300);
      await shot(page, `after-home-card-${theme}-${width}`);
    }
  }
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const context = await browser.newContext({ viewport: { width, height } });
    const fa = await context.newPage();
    await persian(fa);
    const faState = await host(fa, { agents: [...LIVE, { workspace_id: 'ws_dddddddddddd', name: 'پاسخ‌گوی مشتریان', status: 'draft', version: null, spend: null }] });
    faState.transcript = handOff('ساخت دستیار مدارک');
    faState.run = runResult({ run_id: 'run-1', status: 'completed', output: REPLY });
    await fa.goto('/');
    await fa.getByRole('button', { name: 'گفتگوهای قبلی', exact: true }).click();
    await expect(fa.locator('.brain-actions')).toBeVisible();
    await fa.waitForTimeout(300);
    await shot(fa, `after-home-card-fa-${width}`);
    await context.close();
  }
});

// Home's list of recent talks (found by walking the product as an ordinary account): it must say what each row is. A design talk is
// not "Account Q&A", a row whose card was never pressed in this browser is an offer (the agent may exist from another browser or
// device, so no strong "Build" button), and the same request sent twice is one row, not two.
const talkTurn = (run: string, ask: string, reply: string, card?: { label: string; brief: string }) => [
  { role: 'user', parts: [{ kind: 'text', id: `${run}:0:0`, text: ask }] },
  { role: 'assistant', parts: [
    ...(card ? [{ kind: 'actions', id: `${run}:1:0:actions`, cards: [{ kind: 'start_build', ...card }] }] : []),
    { kind: 'text', id: `${run}:2:0`, text: reply }] }];
const PRINT = { label: 'Build the print shop order assistant', brief: 'An assistant for a print shop.' };
const PRINT_ASK = 'I want an assistant for the customers of my print shop.';
const transcriptOf = (...runs: unknown[][]) => ({ session_id: 'home:fixture', latest_run_id: 'run-9', messages: runs.flat() });
const historyRows = (page: Page) => page.locator('.home-history-row');

test('Home history: a design talk is not "Account Q&A", an unpressed card is an offer, and a repeated request is one row', async ({ page }) => {
  await host(page, { transcript: transcriptOf(
    talkTurn('run-1', 'What colour should the widget be?', 'Whatever fits your site.'),
    talkTurn('run-2', PRINT_ASK, 'Here is the plan.', PRINT),
    talkTurn('run-3', PRINT_ASK, 'Here is the plan.', PRINT)) });
  await page.goto('/');
  const rows = historyRows(page);
  await expect(rows).toHaveCount(2);
  await expect(page.getByText('Account Q&A')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'View answer' })).toHaveCount(0);
  await expect(rows.nth(1).getByText('Conversation', { exact: true })).toBeVisible();
  await expect(rows.nth(1).getByRole('button', { name: 'View reply' })).toBeVisible();
  // the card was never pressed in this browser: it is an offer with a quiet button, not "Became Agent" with a strong one
  await expect(page.getByText('Became Agent')).toHaveCount(0);
  await expect(rows.nth(0).getByText('Build offered', { exact: true })).toBeVisible();
  const build = rows.nth(0).getByRole('button', { name: PRINT.label });
  await expect(build).toBeVisible();
  await expect(build).not.toHaveClass(/ui-button--primary/);
});

test('Home history: a card pressed in this browser reads "Became Agent" and opens that agent', async ({ page }) => {
  await host(page, { transcript: transcriptOf(talkTurn('run-2', PRINT_ASK, 'Here is the plan.', PRINT)) });
  await page.addInitScript(() => localStorage.setItem('agentogami.startBuild.run-2:1:0:actions:0', 'ws_123456789abc'));
  await page.goto('/');
  await expect(historyRows(page).first().getByText('Became Agent', { exact: true })).toBeVisible();
  await expect(historyRows(page).first().getByRole('link', { name: /Open/ })).toHaveAttribute('href', '/workspaces/ws_123456789abc/agent/design');
});
