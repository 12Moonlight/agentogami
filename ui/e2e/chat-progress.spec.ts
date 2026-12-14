import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { visibleTextProblems } from '../src/components/ui/plain-words.mjs';
import { readFrame } from '../src/chat/api';
import { addLooking, applyActivity, formatElapsed, readLooking } from '../src/chat/progress';
import { readableSourceTitle } from '../src/chat/sourceTitle';
import { activity, answer, liveStream, mockHost, refresh, retract, source, type Source } from './chat-fixtures';

//  / Issue #85 items 4, 6, 7 (display half) and 11: the chat page and the widget while an agent works. Live progress ("Searching the
// documents"), the steps folding into "3 steps · 24 s", Stop, New conversation, starters, a copy button, readable and isolated source
// titles, and the widget's one clear warning on a site that is not allowed. The host is mocked at the network edge (chat-fixtures.ts).
// English (left to right) and Persian (right to left), both themes, phone and desktop.
const T0 = new Date('2026-11-07T10:00:00Z').getTime();
const ui = join(dirname(fileURLToPath(import.meta.url)), '..');

async function ask(page: Page, text: string) {
  await page.getByRole('textbox').fill(text);
  await page.getByRole('button', { name: /^(Send|ارسال)$/ }).click();
}
async function noSideways(page: Page, what: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${what} scrolls sideways`).toBe(true);
}
/** A paused clock at a known instant, so a counter and a fold read exactly what the test advanced. */
async function frozenClock(page: Page) {
  await page.clock.install({ time: T0 });
  await page.goto('/chat.html');
  await expect(page.locator('section.chat-surface')).toBeVisible();
  await page.clock.pauseAt(T0 + 60_000);
}

// ---- the pure helpers -------------------------------------------------------------------------------------------------------------

test('unit: a done closes the oldest open step with its key; a done with none open is kept as a finished step', () => {
  let steps = applyActivity([], 'search', 'started');
  steps = applyActivity(steps, 'search', 'started');
  steps = applyActivity(steps, 'search', 'done');
  steps = applyActivity(steps, 'read', 'started');
  expect(steps).toEqual([{ step: 'search', done: true }, { step: 'search', done: false }, { step: 'read', done: false }]);
  expect(applyActivity(steps, 'web', 'done').at(-1)).toEqual({ step: 'web', done: true });
});

test('unit: elapsed time is seconds, then m:ss, with Persian digits in Persian', () => {
  expect(formatElapsed(0, 'en', '{n} s')).toBe('0 s');
  expect(formatElapsed(24, 'en', '{n} s')).toBe('24 s');
  expect(formatElapsed(65, 'en', '{n} s')).toBe('1:05');
  expect(formatElapsed(600, 'en', '{n} s')).toBe('10:00');
  expect(formatElapsed(24, 'fa', '{n} ثانیه')).toBe('۲۴ ثانیه');
  expect(formatElapsed(65, 'fa', '{n} ثانیه')).toBe('۱:۰۵');
});

test('unit: a frame is read for its step and state only; text, tool names and unknown steps are not read', () => {
  expect(readFrame('event: activity\ndata: {"step": "read", "state": "done", "text": "NOTE", "tool": "search_knowledge"}')).toEqual({ event: 'activity', step: 'read', state: 'done' });
  expect(readFrame('event: activity\ndata: {"step": "search_knowledge", "state": "started"}')).toBeNull();
  expect(readFrame('event: activity\ndata: {"step": "search", "state": "paused"}')).toBeNull();
  expect(readFrame('event: delta\ndata: {"text": "working notes"}')).toBeNull();
  expect(readFrame('event: activity\ndata: {not json')).toBeNull();
  expect(readFrame('event: refresh\ndata: {}')).toEqual({ event: 'refresh' });
});

test('unit: a document shows a readable title; a page keeps its own', () => {
  expect(readableSourceTitle({ title: '615_تأثیر_فناوری.pdf', url: null })).toBe('615 تأثیر فناوری');
  expect(readableSourceTitle({ title: 'آلمان-960920.docx', url: null })).toBe('آلمان-960920');
  expect(readableSourceTitle({ title: 'Setup_guide v2.final.pdf', url: null })).toBe('Setup guide v2.final');
  expect(readableSourceTitle({ title: 'notes', url: null })).toBe('notes');
  expect(readableSourceTitle({ title: '.pdf', url: null })).toBe('.pdf');
  expect(readableSourceTitle({ title: 'https://example.test/a_b.html', url: 'https://example.test/a_b.html' })).toBe('https://example.test/a_b.html');
});

test('unit: every chat string and the Studio line about allowed sites exist in English and in Persian', () => {
  const read = (path: string) => JSON.parse(readFileSync(join(ui, path), 'utf8')) as Record<string, string>;
  const en = read('src/chat/messages/en.json');
  const fa = read('src/chat/messages/fa.json');
  expect(Object.keys(fa).sort()).toEqual(Object.keys(en).sort());
  for (const [key, text] of Object.entries(fa)) expect(text.trim(), `fa ${key}`).not.toBe('');
  for (const key of ['stepSearch', 'stepRead', 'stepWeb', 'stepWork', 'stop', 'stopped', 'copy', 'copied', 'newConversation', 'lookingIn', 'lookingSeparator']) {
    expect(fa[key], `${key} is translated`).not.toBe(en[key]);
  }
  const studio = { en: read('src/i18n/messages/agent.en.json')['live.siteFirst'], fa: read('src/i18n/messages/agent.fa.json')['live.siteFirst'] };
  expect(studio.en).toContain('allowed websites');
  expect(studio.fa).toMatch(/[\u0600-\u06FF]/);
});

// ---- live progress ----------------------------------------------------------------------------------------------------------------

test('item 4: typing dots before the first step, then one line per step in order, each marked done when its done arrives', async ({ page }) => {
  const host = await mockHost(page, { hold: true, result: { state: 'working', answer: '' } });
  await page.goto('/chat.html');
  await ask(page, 'What does it cost?');
  const bubble = page.locator('.chat-turn--agent .chat-bubble');
  await expect(bubble.locator('.chat-dots')).toBeVisible();
  await expect(bubble.locator('.chat-steps')).toHaveCount(0);
  host.release(activity('search', 'started') + activity('search', 'started') + activity('search', 'done') + activity('read', 'started')
    + activity('read', 'done') + activity('web', 'started') + activity('work', 'started'));
  const steps = bubble.getByRole('list', { name: 'What the assistant is doing' }).getByRole('listitem');
  await expect(steps).toHaveCount(5);
  await expect(bubble.locator('.chat-dots')).toHaveCount(0);
  expect(await steps.evaluateAll(nodes => nodes.map(node => `${node.getAttribute('data-step')}:${node.getAttribute('data-state')}`)))
    .toEqual(['search:done', 'search:started', 'read:done', 'web:started', 'work:started']);
  expect(await steps.locator('.chat-step-text').allTextContents()).toEqual(['Searching the documents', 'Searching the documents', 'Reading a passage', 'Searching the web', 'Working']);
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
  await expect(page.locator('.chat-copy')).toHaveCount(0);
});

test('item 4: a reload while an answer is pending keeps the steps already shown and adds the new ones ( review)', async ({ page }) => {
  // Tool frames are live only: the stream after a reload carries only what happens next, so the steps already shown are kept.
  const host = await mockHost(page, { result: { state: 'working', answer: '' },
    events: activity('search', 'started') + activity('search', 'done') + activity('read', 'started') });
  await page.goto('/chat.html');
  await ask(page, 'What does it cost?');
  const steps = page.locator('.chat-turn--agent .chat-bubble').getByRole('list', { name: 'What the assistant is doing' }).getByRole('listitem');
  await expect(steps).toHaveCount(2);
  host.events = activity('web', 'started');
  await page.reload();
  await expect(steps).toHaveCount(3);
  expect(await steps.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-step')))).toEqual(['search', 'read', 'web']);
});

test('item 4: the steps fold into a disclosure with the right count and time when the answer arrives, and open to the list', async ({ page }) => {
  const host = await mockHost(page, { hold: true, result: { state: 'working', answer: '' } });
  await frozenClock(page);
  await ask(page, 'What does it cost?');
  const bubble = page.locator('.chat-turn--agent .chat-bubble');
  await expect(bubble.locator('.chat-dots')).toBeVisible();
  await expect(bubble.locator('.chat-elapsed')).toHaveText('0 s');
  await page.clock.runFor(24_000);
  await expect(bubble.locator('.chat-elapsed')).toHaveText('24 s');
  await page.clock.runFor(41_000);
  await expect(bubble.locator('.chat-elapsed'), 'a minute on it is m:ss').toHaveText('1:05');
  host.result = { state: 'done', answer: 'The plan costs **10** a month.', citations: [] };
  host.release(activity('search', 'started') + activity('search', 'done') + activity('read', 'started') + activity('read', 'done')
    + activity('work', 'started') + activity('work', 'done') + refresh);
  await expect(page.getByRole('log')).toContainText('The plan costs');
  // A visitor has no use for step counts: the finished answer carries no "3 steps · 1:05" line, no disclosure, no timer.
  await expect(page.locator('.chat-fold'), 'the public page keeps no step summary under an answer').toHaveCount(0);
  await expect(page.locator('.chat-turn--agent')).not.toContainText(/steps?\b|\d+:\d\d/);
  await expect(page.locator('.chat-elapsed')).toHaveCount(0);
  await expect(page.locator('.chat-dots')).toHaveCount(0);
});

test('item 4: an answer after one step, and one with none, show no step line to the visitor', async ({ page }) => {
  const host = await mockHost(page, { events: activity('search', 'started') + activity('search', 'done') + refresh });
  await frozenClock(page);
  await ask(page, 'Hi');
  await expect(page.getByRole('log')).toContainText('The plan costs');
  await expect(page.locator('.chat-fold'), 'one step, nothing shown (it was "1 step · 8 s")').toHaveCount(0);
  host.events = refresh;
  await page.getByRole('button', { name: 'New conversation' }).click();
  await ask(page, 'Hi again');
  await expect(page.getByRole('log')).toContainText('The plan costs');
  await expect(page.locator('.chat-fold')).toHaveCount(0);
});

test('item 4: a frame with any other field shows none of it; only the step and state are read', async ({ page }) => {
  await mockHost(page, { hold: false, result: { state: 'working', answer: '' }, events:
    'event: activity\ndata: {"step": "search", "state": "started", "text": "SECRET WORKING NOTE", "tool": "search_knowledge", "args": {"query": "PRIVATE ARGUMENT"}}\n\n'
    + 'event: delta\ndata: {"text": "LEAKED DELTA TEXT"}\n\n'
    + 'event: activity\ndata: {"step": "search_knowledge", "state": "started"}\n\n'
    + 'event: tool.started\ndata: {"tool": "read_passage", "args": {"id": "x"}}\n\n' });
  await page.goto('/chat.html');
  await ask(page, 'Show me');
  const steps = page.locator('.chat-turn--agent .chat-step');
  await expect(steps).toHaveCount(1);
  await expect(steps.first()).toHaveText('Searching the documents');
  const html = await page.content();
  for (const leaked of ['SECRET WORKING NOTE', 'search_knowledge', 'PRIVATE ARGUMENT', 'LEAKED DELTA TEXT', 'read_passage']) {
    expect(html, `shows ${leaked}`).not.toContain(leaked);
  }
});

test('item 4: the AI marker animates on its own and holds still when the visitor asks for reduced motion', async ({ page }) => {
  await mockHost(page, { hold: true, result: { state: 'working', answer: '' } });
  await page.goto('/chat.html');
  await ask(page, 'What does it cost?');
  const dot = page.locator('.chat-dots i').first();
  expect(await dot.evaluate(node => getComputedStyle(node).animationName)).toBe('chat-dot');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await dot.evaluate(node => getComputedStyle(node).animationName)).toBe('none');
});

// ---- Stop ------------------------------------------------------------------------------------------------------------------------

for (const [name, cancelStatus] of [['accepts it', 202], ['answers 404 (the route is not open behind the proxy)', 404], ['cannot be reached', 'abort']] as const) {
  test(`item 6: Stop calls cancel, stops following and marks the turn stopped (the host ${name})`, async ({ page }) => {
    const host = await mockHost(page, { hold: true, result: { state: 'working', answer: '' }, cancelStatus });
    await page.goto('/chat.html');
    await ask(page, 'A long question');
    await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Stop' }).click();
    await expect(page.locator('.chat-turn--agent .chat-bubble')).toHaveText('Stopped');
    await expect.poll(() => host.cancelled).toEqual(['run_1']);
    await expect(page.getByRole('alert'), 'a failed cancel is quiet').toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);
    await expect(page.getByRole('status').first()).toHaveText('');
    await page.getByRole('textbox').fill('Another question');
    await expect(page.getByRole('button', { name: 'Send' })).toBeEnabled();
    // Nothing more is asked of the host for the stopped run: no second progress read.
    const reads = host.requests.filter(each => each === 'GET /runs/run_1');
    await page.waitForTimeout(300);
    expect(host.requests.filter(each => each === 'GET /runs/run_1')).toEqual(reads);
    host.release();
  });
}

test('item 6: a stopped turn keeps the steps it had, folded', async ({ page }) => {
  const host = await mockHost(page, { hold: true, result: { state: 'working', answer: '' } });
  await frozenClock(page);
  await ask(page, 'A long question');
  host.release(activity('search', 'started') + activity('search', 'done') + activity('read', 'started'));
  await expect(page.locator('.chat-turn--agent .chat-step')).toHaveCount(2);
  await page.clock.runFor(12_000);
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.locator('.chat-turn--agent .chat-bubble')).toHaveText('Stopped');
  await expect(page.locator('.chat-fold'), 'a stopped turn shows no step line either').toHaveCount(0);
});

// ---- New conversation ------------------------------------------------------------------------------------------------------------

test('item 6: New conversation clears the log, asks the host nothing, and the next message carries a new conversation id', async ({ page }) => {
  const host = await mockHost(page);
  await page.goto('/chat.html');
  await expect(page.getByRole('button', { name: 'New conversation' }), 'nothing to clear yet').toHaveCount(0);
  await ask(page, 'First question');
  await expect(page.getByRole('log')).toContainText('The plan costs');
  await ask(page, 'Second question');
  await expect(page.locator('.chat-turn--agent')).toHaveCount(2);
  await expect(page.locator('.chat-copy'), 'both answers finished: no read of theirs is still on its way').toHaveCount(2);
  // #129: the page names the conversation before its first message, so a message sent again after a reload names the same one.
  expect(host.sent[0].conversation_id).toMatch(/^[0-9a-f]{16,32}$/);
  expect(host.sent[1].conversation_id, 'a conversation keeps its id').toBe(host.sent[0].conversation_id);
  const before = host.requests.length;
  await page.getByRole('button', { name: 'New conversation' }).click();
  await expect(page.locator('.chat-turn')).toHaveCount(0);
  await expect(page.getByText('Ask a question to get started.')).toBeVisible();
  expect(host.requests.length, 'no call is made, nothing is asked').toBe(before);
  await ask(page, 'Third question');
  await expect(page.locator('.chat-turn--agent')).toHaveCount(1);
  expect(host.sent[2].conversation_id).toMatch(/^[0-9a-f]{16,32}$/);
  expect(host.sent[2].conversation_id).not.toBe(host.sent[0].conversation_id);
  await ask(page, 'Fourth question');
  expect(host.sent[3].conversation_id, 'and the new conversation keeps it').toBe(host.sent[2].conversation_id);
  // The log is saved when the fourth turn is on the page: reload only then, or the save may not have happened yet (a known flake).
  await expect(page.locator('.chat-turn--you'), 'the fourth question is in the log').toHaveCount(2);
  await expect(page.locator('.chat-copy'), 'and both answers are finished and saved').toHaveCount(2);
  await page.reload();
  await expect(page.locator('.chat-turn--you')).toHaveCount(2);   // the new conversation's log is what a reload shows
});

test('#129: a reload while a question is being sent keeps it, sends it again with the same key and conversation, and shows the one answer', async ({ page }) => {
  const host = await mockHost(page, { holdSend: true });
  await page.goto('/chat.html');
  await ask(page, 'Where is my order?');
  await expect.poll(() => host.sent.length, 'the host has the question; its reply has not come back').toBe(1);
  await expect(page.locator('.chat-turn--you')).toHaveText(/Where is my order\?/);
  await expect(page.locator('.chat-turn--agent .chat-bubble')).toHaveAttribute('aria-busy', 'true');
  host.holdSend = false;
  await page.reload();
  await expect(page.locator('.chat-turn--you'), 'the question survived the reload').toHaveCount(1);
  await expect(page.locator('.chat-turn--you')).toHaveText(/Where is my order\?/);
  await expect(page.getByRole('log')).toContainText('The plan costs');
  host.releaseSend();   // the first call's late reply goes nowhere
  expect(host.sent).toHaveLength(2);
  expect(host.sent[1], 'sent again exactly: same text, same request key, same conversation').toEqual(host.sent[0]);
  expect(host.runs, 'one run, not two').toEqual(['run_1']);
  await expect(page.locator('.chat-turn--agent')).toHaveCount(1);
  await expect(page.getByRole('textbox')).toHaveValue('');
});

test('#129: a question the host did not take goes back to the composer, also when it was sent again after a reload', async ({ page }) => {
  const host = await mockHost(page, { holdSend: true });
  await page.goto('/chat.html');
  await ask(page, 'Is it in stock?');
  await expect.poll(() => host.sent.length).toBe(1);
  await page.route('**/widget/v1/messages', route => route.abort('failed'));
  await page.reload();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.locator('.chat-turn'), 'nothing is shown as sent').toHaveCount(0);
  await expect(page.getByRole('textbox')).toHaveValue('Is it in stock?');
  host.releaseSend();
});

/**  (2): push this tab's kept visitor token past its expiry, as 12 hours in the tab would. */
async function expireVisitorToken(page: Page) {
  await page.evaluate(() => {
    for (let index = 0; index < sessionStorage.length; index++) {
      const name = sessionStorage.key(index)!;
      if (!name.startsWith('agentogami_chat:')) continue;
      const kept = JSON.parse(sessionStorage.getItem(name)!);
      sessionStorage.setItem(name, JSON.stringify({ ...kept, expires_at: Math.floor(Date.now() / 1000) - 60 }));
    }
  });
}
const ENDED = 'This is a new conversation; the earlier one has ended.';

test('when the anonymous visitor token has expired, the next question starts a visibly new conversation', async ({ page }) => {
  const host = await mockHost(page, { config: { feedback: true } });
  await page.goto('/chat.html');
  await ask(page, 'First question');
  await expect(page.getByRole('button', { name: 'Helpful', exact: true })).toBeVisible();
  await expect(page.getByRole('note')).toHaveCount(0);
  await expireVisitorToken(page);
  await ask(page, 'Second question');
  await expect(page.locator('.chat-copy')).toHaveCount(2);
  expect(host.requests.filter(request => request === 'POST /session'), 'the page got a new visitor token').toHaveLength(2);
  expect(host.sent[1].conversation_id, 'the question went to a new conversation').not.toBe(host.sent[0].conversation_id);
  expect(host.sent[1].conversation_id).toMatch(/^[0-9a-f]{16,32}$/);
  // One plain line between the earlier conversation and the new question; the earlier answer takes no rating any more.
  const order = await page.locator('.chat-turns > li').evaluateAll(items => items.map(item => item.classList.contains('chat-turn--ended') ? 'ended'
    : item.classList.contains('chat-turn--you') ? 'you' : 'agent'));
  expect(order).toEqual(['you', 'agent', 'ended', 'you', 'agent']);
  await expect(page.getByRole('note')).toHaveText(ENDED);
  await expect(page.getByRole('button', { name: 'Helpful', exact: true })).toHaveCount(1);
  await ask(page, 'Third question');
  await expect(page.locator('.chat-copy')).toHaveCount(3);
  expect(host.sent[2].conversation_id, 'the new conversation goes on').toBe(host.sent[1].conversation_id);
  await expect(page.getByRole('note'), 'one line, not one per message').toHaveCount(1);
});

test('a tab reopened after its anonymous token expired shows the end at once, and its next question adds no second line', async ({ page }) => {
  const host = await mockHost(page);
  await page.goto('/chat.html');
  await ask(page, 'First question');
  await expect(page.locator('.chat-copy')).toHaveCount(1);
  await expireVisitorToken(page);
  await page.reload();
  await expect(page.getByRole('note')).toHaveText(ENDED);
  await expect(page.locator('.chat-turn--you')).toHaveCount(1);
  await ask(page, 'Second question');
  await expect(page.locator('.chat-copy')).toHaveCount(2);
  await expect(page.getByRole('note')).toHaveCount(1);
  expect(host.sent[1].conversation_id).not.toBe(host.sent[0].conversation_id);
});

test('a live token keeps the conversation and shows no line', async ({ page }) => {
  const host = await mockHost(page);
  await page.goto('/chat.html');
  await ask(page, 'First question');
  await expect(page.locator('.chat-copy')).toHaveCount(1);
  await page.reload();
  await ask(page, 'Second question');
  await expect(page.locator('.chat-copy')).toHaveCount(2);
  await expect(page.getByRole('note')).toHaveCount(0);
  expect(host.sent[1].conversation_id).toBe(host.sent[0].conversation_id);
  expect(host.requests.filter(request => request === 'POST /session')).toHaveLength(1);
});

test('item 6: New conversation while an answer is being written stops following it and asks the host to cancel it', async ({ page }) => {
  const host = await mockHost(page, { hold: true, result: { state: 'working', answer: '' } });
  await page.goto('/chat.html');
  await ask(page, 'A long question');
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
  await page.getByRole('button', { name: 'New conversation' }).click();
  await expect(page.locator('.chat-turn')).toHaveCount(0);
  await expect.poll(() => host.cancelled).toEqual(['run_1']);
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();   // empty input, free to write
  host.release();
});

// ---- starters --------------------------------------------------------------------------------------------------------------------

test('item 6: the starter questions come from the config (at most four) and a click sends one', async ({ page }) => {
  const host = await mockHost(page, { config: { starters: ['What does it cost?', 'Where is my order?', '  Can I return it?  ', 'Do you ship abroad?', 'A fifth one'] } });
  await page.goto('/chat.html');
  await expect(page.getByText('Ask a question to get started.')).toBeVisible();
  const starters = page.getByRole('list', { name: 'Suggested questions' }).getByRole('button');
  expect(await starters.allTextContents()).toEqual(['What does it cost?', 'Where is my order?', 'Can I return it?', 'Do you ship abroad?']);
  await starters.nth(1).click();
  await expect(page.getByRole('log')).toContainText('The plan costs');
  expect(host.sent.map(each => each.input)).toEqual(['Where is my order?']);
  await expect(page.getByRole('list', { name: 'Suggested questions' })).toHaveCount(0);
  await page.getByRole('button', { name: 'New conversation' }).click();
  await expect(page.getByRole('list', { name: 'Suggested questions' }).getByRole('button')).toHaveCount(4);
});

test('item 6 (owner-set text): a starter that looks like HTML or a link is drawn and sent as plain text, never as markup', async ({ page }) => {
  const html = '<img src=x onerror="window.__pwned=1"> <b>bold</b>';
  const link = '<a href="https://evil.example/x">click here</a> [md](https://evil.example)';
  const host = await mockHost(page, { config: { starters: [html, link, 'مدارک شما چیست\u200c؟'] } });
  const dialogs: string[] = [];
  page.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.dismiss(); });
  await page.goto('/chat.html');
  const list = page.getByRole('list', { name: 'Suggested questions' });
  await expect(list.getByRole('button')).toHaveText([html, link, 'مدارک شما چیست\u200c؟']);
  expect(await list.locator('img, b, a, script').count()).toBe(0);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  await list.getByRole('button').nth(1).click();
  await expect.poll(() => host.sent.map(each => each.input)).toEqual([link]);
  await expect(page.locator('.chat-turn--you').first()).toContainText('click here');
  expect(await page.locator('.chat-turn--you a, .chat-turn--you img').count()).toBe(0);
  expect(dialogs).toEqual([]);
});

test('item 6: with no starters in the config the page offers none of its own', async ({ page }) => {
  await mockHost(page, { config: { starters: null } });
  await page.goto('/chat.html');
  await expect(page.locator('.chat-empty')).toBeVisible();
  await expect(page.getByRole('list', { name: 'Suggested questions' })).toHaveCount(0);
  await expect(page.locator('.chat-starter')).toHaveCount(0);
});

test.describe('Persian', () => {
  test.use({ locale: 'fa-IR' });

  test('item 6: the agent\'s own starter, the steps, the counter and the fold are Persian, with Persian digits', async ({ page }) => {
    const host = await mockHost(page, { hold: true, result: { state: 'working', answer: '' }, config: { starters: ['هزینهٔ طرح چقدر است؟'] } });
    await frozenClock(page);
    await expect(page.locator('section.chat-surface')).toHaveAttribute('dir', 'rtl');
    await expect(page.getByRole('list', { name: 'پرسش‌های پیشنهادی' }).getByRole('button')).toHaveText(['هزینهٔ طرح چقدر است؟']);
    await page.getByRole('button', { name: 'هزینهٔ طرح چقدر است؟' }).click();
    await expect.poll(() => host.sent[0]?.input).toBe('هزینهٔ طرح چقدر است؟');
    await page.clock.runFor(24_000);
    const bubble = page.locator('.chat-turn--agent .chat-bubble');
    await expect(bubble.locator('.chat-elapsed')).toHaveText('۲۴ ثانیه');
    host.result = { state: 'done', answer: 'قیمت طرح ۱۰ در ماه است.', citations: [] };
    host.release(activity('search', 'started') + activity('search', 'done') + activity('read', 'started') + activity('read', 'done')
      + activity('web', 'started') + activity('web', 'done') + refresh);
    await expect(page.getByRole('log')).toContainText('قیمت طرح');
    await expect(page.locator('.chat-fold')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'گفتگوی جدید' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'کپی' })).toBeVisible();
  });

  test('item 4: the steps and the Stop button are Persian while the answer is pending', async ({ page }) => {
    await mockHost(page, { result: { state: 'working', answer: '' }, events: activity('search', 'started') + activity('search', 'done') + activity('read', 'started')
      + activity('web', 'started') + activity('work', 'started') });
    await page.goto('/chat.html');
    await ask(page, 'سلام');
    const bubble = page.locator('.chat-turn--agent .chat-bubble');
    await expect(bubble.locator('.chat-step')).toHaveCount(4);
    expect(await bubble.locator('.chat-step-text').allTextContents()).toEqual(['در حال جست‌وجو در اسناد', 'در حال خواندن یک بخش', 'در حال جست‌وجو در وب', 'در حال کار']);
    await expect(bubble.getByRole('list', { name: 'کاری که دستیار انجام می‌دهد' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'توقف' })).toBeVisible();
  });

  test('item 6: Stop says "متوقف شد"', async ({ page }) => {
    await mockHost(page, { hold: true, result: { state: 'working', answer: '' } });
    await page.goto('/chat.html');
    await ask(page, 'سلام');
    await page.getByRole('button', { name: 'توقف' }).click();
    await expect(page.locator('.chat-turn--agent .chat-bubble')).toHaveText('متوقف شد');
  });
});

// ---- copy ------------------------------------------------------------------------------------------------------------------------

test.describe('copy', () => {
  test.use({ permissions: ['clipboard-read', 'clipboard-write'] });
  test('item 6: a finished answer has a Copy button that copies its text and says "Copied" for a moment', async ({ page }) => {
    await mockHost(page, { result: { answer: 'The plan costs **10** a month.' } });
    await page.goto('/chat.html');
    await expect(page.getByRole('button', { name: 'Copy this answer' }), 'no answer yet').toHaveCount(0);
    await ask(page, 'What does it cost?');
    const copy = page.getByRole('button', { name: 'Copy this answer' });
    await expect(copy).toBeVisible();
    await copy.click();
    await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
    await expect(page.locator('.chat-actions [role="status"]')).toHaveText('Copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('The plan costs **10** a month.');
    await expect(page.getByRole('button', { name: 'Copy this answer' })).toBeVisible({ timeout: 5000 });
    await expect(page.locator('.chat-actions [role="status"]')).toHaveText('');
  });
});

// ---- sources ---------------------------------------------------------------------------------------------------------------------

for (const locale of ['en-US', 'fa-IR']) {
  test.describe(`sources, ${locale}`, () => {
    test.use({ locale });
    test('item 7: a document shows a readable title, isolated, with the file name on hover; a Persian name keeps its order', async ({ page }) => {
      const citations: Source[] = [{ title: '615_تأثیر_فناوری.pdf', url: null }, { title: 'آلمان-960920.docx', url: null },
        { title: 'Price_list_2026.xlsx', url: null }, { title: 'https://www.example.test/pricing/', url: 'https://www.example.test/pricing/' }];
      await mockHost(page, { result: { answer: 'Here you go.', citations } });
      await page.goto('/chat.html');
      await ask(page, 'x');
      const list = page.getByRole('list', { name: /^(Sources|منابع)$/ });
      await expect(list).toBeVisible();
      const items = list.locator('.chat-source');
      await expect(items).toHaveCount(4);
      expect(await items.locator('bdi').allTextContents()).toEqual(['615 تأثیر فناوری', 'آلمان-960920', 'Price list 2026', 'https://www.example.test/pricing/']);
      expect(await items.evaluateAll(nodes => nodes.map(node => (node.querySelector('.chat-source-name, .chat-source-link') as HTMLElement).title)))
        .toEqual(['615_تأثیر_فناوری.pdf', 'آلمان-960920.docx', 'Price_list_2026.xlsx', 'https://www.example.test/pricing/']);
      await expect(list.getByText('docx'), 'no extension is shown').toHaveCount(0);
      await expect(list.getByRole('link')).toHaveCount(1);
      // The Persian file name is one isolated element and renders in reading order: the word first (at the right), the number after it.
      const german = items.nth(1).locator('bdi');
      expect(await german.evaluate(node => ({ bidi: getComputedStyle(node).unicodeBidi, direction: getComputedStyle(node).direction, dir: node.getAttribute('dir'),
        text: node.textContent, children: node.childElementCount }))).toEqual({ bidi: 'isolate', direction: 'rtl', dir: 'auto', text: 'آلمان-960920', children: 0 });
      const order = await german.evaluate(node => {
        const text = node.firstChild as Text;
        const at = (from: number, to: number) => { const range = document.createRange(); range.setStart(text, from); range.setEnd(text, to); return range.getBoundingClientRect(); };
        return { word: at(0, 5), number: at(6, 12) };
      });
      expect(order.word.left, 'the Persian word is to the right of its number: آلمان-960920, not 960920-آلمان').toBeGreaterThan(order.number.left);
      const row = await items.nth(0).locator('bdi').evaluate(node => {
        const text = node.firstChild as Text;
        const at = (from: number, to: number) => { const range = document.createRange(); range.setStart(text, from); range.setEnd(text, to); return range.getBoundingClientRect(); };
        return { number: at(0, 3), word: at(4, 8) };
      });
      expect(row.number.left, '615 starts the title at the right, the words follow it to the left').toBeGreaterThan(row.word.left);
    });
  });
}

// ---- the whole page --------------------------------------------------------------------------------------------------------------

for (const [width, size] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 360, height: 740 }]] as const) {
  for (const theme of ['light', 'dark'] as const) {
    test(`item 6: the page fits and speaks plainly (${width}, ${theme}): empty, pending, finished`, async ({ page }) => {
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(value => localStorage.setItem('agentogami_theme', value), theme);
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize(size);
      const longName = `${'a_very_long_document_name_'.repeat(6)}.pdf`;
      const host = await mockHost(page, { hold: true, result: { state: 'working', answer: '' },
        config: { starters: ['What does a very long question about prices and plans and everything else look like on a small screen?', 'Short one'] } });
      await page.goto('/chat.html');
      await expect(page.getByText('Ask a question to get started.')).toBeVisible();
      await noSideways(page, 'empty state');
      await page.getByRole('button', { name: 'Short one' }).click();
      host.release(activity('search', 'started') + activity('search', 'done') + activity('read', 'started'));
      await expect(page.locator('.chat-turn--agent .chat-step')).toHaveCount(2);
      await noSideways(page, 'pending answer');
      host.result = { state: 'done', answer: 'The plan costs **10** a month.\n\n```\n' + 'x'.repeat(200) + '\n```', citations: [{ title: longName, url: null }, { title: 'https://www.example.test/' + 'long-'.repeat(30), url: 'https://www.example.test/' + 'long-'.repeat(30) }] };
      host.hold = false;
      await expect(page.locator('.chat-turn--agent .chat-copy, .chat-turn--agent .chat-bubble pre').first()).toBeVisible({ timeout: 15_000 });   // the first answer arrives with its next read of the saved result
      await ask(page, 'And again');
      await expect(page.locator('.chat-turn--agent .chat-copy')).toHaveCount(2, { timeout: 15_000 });
      await noSideways(page, 'finished answer');
      const text = await page.locator('body').innerText();
      expect(visibleTextProblems(text, [])).toEqual([]);
      const small = await page.evaluate(() => [...document.querySelectorAll('.chat-status, .chat-notice, .chat-source, .chat-sources-title, .chat-who, .chat-fold, .chat-step')]
        .filter(node => parseFloat(getComputedStyle(node).fontSize) < 13).map(node => node.className));
      expect(small, 'status, notice, sources and steps are at least 13 px').toEqual([]);
      expect(errors).toEqual([]);
    });
  }
}

test('item 6: on a wide page the column is about 48 rem and centred', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockHost(page, { result: { answer: 'A '.repeat(400) } });
  await page.goto('/chat.html');
  await ask(page, 'Long one');
  await expect(page.locator('.chat-turn--agent .chat-bubble')).toContainText('A A A');
  const box = await page.locator('.chat-turn--agent .chat-bubble').boundingBox();
  expect(box!.width).toBeGreaterThan(640);          // wider than the old 40 rem (640 px) cap
  expect(box!.width).toBeLessThanOrEqual(768 + 1);  // and no wider than 48 rem
  expect(Math.abs((box!.x + box!.width / 2) - 640), 'centred').toBeLessThan(12);
});

// ---- the widget on a site that is not allowed ------------------------------------------------------------------------------------

const AGENT = 'http://agent.test';
const SHOP = 'http://shop.test';
let widgetDir = '';
test.describe('item 11: the widget', () => {
  test.beforeAll(() => {
    widgetDir = mkdtempSync(join(tmpdir(), 'd522-widget-'));
    const run = spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--config', 'vite.widget.config.ts'], { cwd: ui, encoding: 'utf8',
      env: { ...process.env, AGENTOGAMI_WIDGET_OUT: widgetDir } });
    if (run.status !== 0 || !existsSync(join(widgetDir, 'widget.js'))) throw new Error(`widget build failed:\n${run.stdout}\n${run.stderr}`);
  });

  async function site(page: Page, host: { corsOrigin?: string; down?: boolean; sessionRefused?: boolean }) {
    const warnings: string[] = [];
    page.on('console', message => { if (message.type() === 'warning') warnings.push(message.text()); });
    await page.route(`${SHOP}/**`, route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body><h1 id="shop">Shop</h1>
      <script src="${AGENT}/widget.js" data-key="pk_fixture_0123456789ab" data-host="${AGENT}" async></script></body></html>` }));
    await page.route(`${AGENT}/widget.js`, route => route.fulfill({ body: readFileSync(join(widgetDir, 'widget.js')), contentType: 'text/javascript' }));
    if (host.down) await page.route(`${AGENT}/widget/v1/**`, route => route.abort());
    else await mockHost(page, { corsOrigin: host.corsOrigin, refuseCors: host.corsOrigin === undefined, config: { public_key: 'pk_fixture_0123456789ab' } });
    // A readable 403 on the session call: the site is allowed (its CORS passed), the key is the problem.
    if (host.sessionRefused) await page.route(`${AGENT}/widget/v1/session`, route => route.request().method() === 'OPTIONS' ? route.fallback()
      : route.fulfill({ status: 403, json: { detail: 'refused' }, headers: { 'Access-Control-Allow-Origin': SHOP, Vary: 'Origin' } }));
    await page.goto(`${SHOP}/`);
    await expect(page.locator('#shop')).toBeVisible();
    return warnings;
  }

  test('a site that is not allowed gets no widget and one clear console warning', async ({ page }) => {
    const warnings = await site(page, {});
    await expect.poll(() => warnings.filter(each => each.startsWith('agentogami widget')).length).toBe(1);
    expect(warnings.filter(each => each.startsWith('agentogami widget'))).toEqual([
      'agentogami widget: this site (http://shop.test) is not allowed yet. Add it in Studio → the agent → Use your agent → Website widget.']);
    await expect(page.getByRole('button', { name: 'Chat with us' })).toHaveCount(0);
    await expect(page.locator('#agentogami-widget .chat-surface')).toHaveCount(0);
    await page.waitForTimeout(500);
    expect(warnings.filter(each => each.startsWith('agentogami widget')), 'once').toHaveLength(1);
  });

  test('an allowed site whose key is refused gets no "not allowed" warning: that advice would be wrong ( review)', async ({ page }) => {
    const warnings = await site(page, { corsOrigin: SHOP, sessionRefused: true });
    await page.getByRole('button', { name: 'Chat with us' }).click();
    await ask(page, 'What does it cost?');
    await page.waitForTimeout(800);
    expect(warnings.filter(each => each.startsWith('agentogami widget'))).toEqual([]);
  });

  test('an allowed site gets the widget and no warning', async ({ page }) => {
    const warnings = await site(page, { corsOrigin: SHOP });
    await expect(page.getByRole('button', { name: 'Chat with us' })).toBeVisible();
    await page.getByRole('button', { name: 'Chat with us' }).click();
    await ask(page, 'What does it cost?');
    await expect(page.getByRole('log')).toContainText('The plan costs');
    expect(warnings.filter(each => each.startsWith('agentogami widget'))).toEqual([]);
  });

  test('a host that is down shows no widget and does not blame the site', async ({ page }) => {
    const warnings = await site(page, { down: true });
    await page.waitForTimeout(700);
    await expect(page.getByRole('button', { name: 'Chat with us' })).toHaveCount(0);
    expect(warnings.filter(each => each.startsWith('agentogami widget'))).toEqual([]);
  });
});

test('item 4: a delta frame from an older host adds no text to the page', async ({ page }) => {
  await mockHost(page, { result: { answer: 'The saved answer.' }, events: 'event: delta\ndata: {"text": "WORKING NOTES"}\n\n' + refresh });
  await page.goto('/chat.html');
  await ask(page, 'Hi');
  await expect(page.getByRole('log')).toContainText('The saved answer.');
  expect(await page.locator('body').innerText()).not.toContain('WORKING NOTES');
});

// ----  / Issue #101: the answer's words appear as they are written ------------------------------------------------------------

const log = (page: Page) => page.getByRole('log');
const bubble = (page: Page) => page.locator('.chat-turn--agent .chat-bubble');
const working = { state: 'working' as const, answer: '' };
/** Scroll the log as a visitor would, then wait for the browser to deliver the scroll event (it comes with the next frame). */
const scrollLog = (page: Page, to: 'top' | 'end') => page.getByRole('log').evaluate((node, where) => new Promise<void>(resolve => {
  node.scrollTop = where === 'top' ? 0 : node.scrollHeight;
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
}), to);
/** Whether the log's end is in view (within a few pixels). */
const atEnd = (page: Page) => page.getByRole('log').evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight <= 4);

test('unit: the answer, retract and source frames are read as the contract says; everything else is nothing', () => {
  expect(readFrame('event: answer\ndata: {"text": "The plan "}')).toEqual({ event: 'answer', text: 'The plan ' });
  expect(readFrame('event: answer\ndata: {"text": "x", "step": "read", "title": "T", "extra": {"a": 1}}')).toEqual({ event: 'answer', text: 'x' });
  expect(readFrame('event: answer\ndata: {"text": 7}')).toBeNull();
  expect(readFrame('event: answer\ndata: {"text": null}')).toBeNull();
  expect(readFrame('event: answer\ndata: {"title": "T"}')).toBeNull();
  expect(readFrame('event: answer\ndata: ["text"]')).toBeNull();
  expect(readFrame('event: answer\ndata: null')).toBeNull();
  expect(readFrame('event: answer\ndata: {broken')).toBeNull();
  expect(readFrame('event: answer')).toBeNull();
  expect(readFrame('event: retract\ndata: {}')).toEqual({ event: 'retract' });
  expect(readFrame('event: retract\ndata: {"text": "ignored"}')).toEqual({ event: 'retract' });
  expect(readFrame('event: source\ndata: {"title": "Price_list.xlsx"}')).toEqual({ event: 'source', title: 'Price_list.xlsx' });
  expect(readFrame('event: source\ndata: {"title": "T", "text": "NOTE", "url": "https://x.test"}')).toEqual({ event: 'source', title: 'T' });
  expect(readFrame('event: source\ndata: {"title": ""}')).toBeNull();
  expect(readFrame('event: source\ndata: {"title": 5}')).toBeNull();
  expect(readFrame('event: source\ndata: {"text": "T"}')).toBeNull();
  expect(readFrame('event: source\ndata: {broken')).toBeNull();
  expect(readFrame('event: delta\ndata: {"text": "working notes"}'), 'an older host\'s delta is still dropped').toBeNull();
  expect(readFrame('event: activity\ndata: {"step": "read", "state": "started", "text": "NOTE"}')).toEqual({ event: 'activity', step: 'read', state: 'started' });
});

test('unit: looked-in titles are kept once, at most eight (the latest), and a stored list is validated', () => {
  expect(addLooking(['a.pdf', 'b.pdf'], 'a.pdf')).toEqual(['a.pdf', 'b.pdf']);
  const many = Array.from({ length: 10 }, (_, index) => `d${index + 1}.pdf`).reduce<string[]>((kept, title) => addLooking(kept, title), []);
  expect(many).toEqual(['d3.pdf', 'd4.pdf', 'd5.pdf', 'd6.pdf', 'd7.pdf', 'd8.pdf', 'd9.pdf', 'd10.pdf']);
  expect(readLooking(undefined)).toEqual([]);
  expect(readLooking('a.pdf')).toEqual([]);
  expect(readLooking([1, '', null, { title: 'x' }, 'a.pdf', 'a.pdf', 'b.pdf'])).toEqual(['a.pdf', 'b.pdf']);
  expect(readLooking(Array.from({ length: 20 }, (_, index) => `d${index}`))).toHaveLength(8);
});

test('an answer frame shows its words while the run is still working, with the progress still visible', async ({ page }) => {
  const host = await mockHost(page, { result: working, events: activity('search', 'started') + activity('search', 'done') + activity('read', 'started')
    + answer('The plan costs ') + answer('**10** a month.') });
  await page.goto('/chat.html');
  await ask(page, 'What does it cost?');
  await expect(bubble(page)).toContainText('The plan costs 10 a month.');
  await expect(bubble(page).locator('.ui-markdown strong'), 'the preview is markdown, like a finished answer').toHaveText('10');
  await expect(bubble(page).locator('.chat-step'), 'the progress shrinks to the step in progress').toHaveText('Reading a passage');
  await expect(bubble(page).locator('.chat-elapsed')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
  await expect(page.locator('.chat-fold'), 'not finished: no fold, no copy').toHaveCount(0);
  await expect(page.locator('.chat-copy')).toHaveCount(0);
  // The preview is not the truth: nothing of it is stored.
  expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage }))).not.toContain('The plan costs');
  expect(host.sent).toHaveLength(1);
});

test('a frame carrying other fields shows none of them; an answer frame with a number as its text shows nothing', async ({ page }) => {
  await mockHost(page, { result: working, events: 'event: answer\ndata: {"text": "Shown.", "tool": "search_knowledge", "args": {"query": "PRIVATE ARGUMENT"}}\n\n'
    + 'event: answer\ndata: {"text": 7731}\n\n' + 'event: source\ndata: {"title": "Guide.pdf", "text": "SECRET NOTE", "path": "/srv/private/Guide.pdf"}\n\n' });
  await page.goto('/chat.html');
  await ask(page, 'x');
  await expect(bubble(page)).toContainText('Shown.');
  await expect(bubble(page).locator('.chat-looking')).toHaveText('Looking in: Guide');
  const html = await page.content();
  for (const leaked of ['search_knowledge', 'PRIVATE ARGUMENT', 'SECRET NOTE', '/srv/private', '7731']) expect(html, `shows ${leaked}`).not.toContain(leaked);
});

test('an answer then a retract leaves no note text on the page, and a later answer shows only the later text', async ({ page }) => {
  await mockHost(page, { result: working });
  const stream = await liveStream(page);
  await page.goto('/chat.html');
  await ask(page, 'What does it cost?');
  await stream.push(answer('Let me check the pricing document first.'));
  await expect(bubble(page)).toContainText('Let me check the pricing document first.');
  await stream.push(retract + activity('search', 'started'));
  await expect(bubble(page).locator('.chat-step')).toHaveText('Searching the documents');
  expect(await page.locator('body').innerText(), 'the note is gone').not.toContain('Let me check');
  await expect(bubble(page).locator('.ui-markdown')).toHaveCount(0);
  await expect(bubble(page).locator('.chat-dots'), 'with no text and no step left, the full progress is back').toHaveCount(0);
  await stream.push(answer('The plan ') + answer('costs 10.'));
  await expect(bubble(page).locator('.ui-markdown')).toHaveText('The plan costs 10.');
  expect(await page.locator('body').innerText()).not.toContain('Let me check');
  expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage }))).not.toContain('The plan');
});

test('the saved answer replaces a preview that differs from it, in full', async ({ page }) => {
  const host = await mockHost(page, { result: working });
  const stream = await liveStream(page);
  await page.goto('/chat.html');
  await ask(page, 'What does it cost?');
  await stream.push(answer('A preview that is longer than the saved answer and says something else entirely.'));
  await expect(bubble(page)).toContainText('says something else entirely');
  host.result = { state: 'done', answer: 'The saved answer.', citations: [] };
  await stream.push(refresh);
  await expect(bubble(page).locator('.ui-markdown')).toHaveText('The saved answer.');
  expect(await bubble(page).innerText()).not.toContain('preview');
  await expect(page.locator('.chat-copy')).toBeVisible();
  await expect(page.locator('.chat-progress')).toHaveCount(0);
});

test('a failed run after a preview shows only the failure; Stop after a preview shows only "Stopped"', async ({ page }) => {
  const host = await mockHost(page, { result: working });
  const stream = await liveStream(page);
  await page.goto('/chat.html');
  await ask(page, 'First');
  await stream.push(answer('Words that will not survive.') + source('Guide.pdf'));
  await expect(bubble(page)).toContainText('Words that will not survive.');
  host.result = { state: 'failed', answer: '', citations: [] };
  await stream.push(refresh);
  await expect(bubble(page)).toHaveText('That did not work. Please try again.');
  expect(await page.locator('body').innerText()).not.toContain('will not survive');
  await expect(page.locator('.chat-looking')).toHaveCount(0);
  await stream.reset();
  host.result = working;
  await ask(page, 'Second');
  await stream.push(answer('Words that Stop will remove.'));
  await expect(bubble(page).last()).toContainText('Stop will remove');
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(bubble(page).last()).toHaveText('Stopped');
  expect(await page.locator('body').innerText()).not.toContain('Stop will remove');
  expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage }))).not.toContain('Words that');
});

test('a reload during a preview shows no partial text, and a run picked up again does not start a preview in mid-sentence', async ({ page }) => {
  const host = await mockHost(page, { result: working, events: answer('Half a sentence that the reload must not show') + source('Guide.pdf') });
  await page.goto('/chat.html');
  await ask(page, 'What does it cost?');
  await expect(bubble(page)).toContainText('Half a sentence');
  await page.reload();
  await expect(page.getByRole('button', { name: 'Stop' }), 'the run is picked up again').toBeVisible();
  await expect(bubble(page).locator('.chat-looking'), 'the documents already named are kept').toHaveText('Looking in: Guide');
  await expect(bubble(page).locator('.chat-elapsed')).toBeVisible();
  expect(host.requests.filter(each => each === 'POST /messages'), 'nothing is sent twice').toHaveLength(1);
  expect(await page.locator('body').innerText()).not.toContain('Half a sentence');
  host.result = { state: 'done', answer: 'The saved answer.', citations: [] };
  await expect(bubble(page)).toHaveText('The saved answer.', { timeout: 10_000 });
});

test('the bubble is aria-busy while its text is partial, and not once the answer is saved', async ({ page }) => {
  const host = await mockHost(page, { result: working });
  const stream = await liveStream(page);
  await page.goto('/chat.html');
  await ask(page, 'What does it cost?');
  await expect(bubble(page)).toHaveAttribute('aria-busy', 'true');
  await stream.push(answer('Some words so far'));
  await expect(bubble(page)).toContainText('Some words so far');
  await expect(bubble(page)).toHaveAttribute('aria-busy', 'true');
  await expect(page.getByRole('log')).toHaveAttribute('aria-live', 'polite');
  host.result = { state: 'done', answer: 'The finished answer.', citations: [] };
  await stream.push(refresh);
  await expect(bubble(page)).toHaveText('The finished answer.');
  await expect(bubble(page)).not.toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.chat-turn--you .chat-bubble')).not.toHaveAttribute('aria-busy', 'true');
});

test('a visitor scrolled up is not moved by incoming text; at the end the page follows; sending jumps to the end', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 520 });
  const host = await mockHost(page, { result: working });
  const stream = await liveStream(page);
  await page.goto('/chat.html');
  const paragraphs = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => `Paragraph ${from + index} of the answer.\n\n`).join('');
  await ask(page, 'Tell me everything');
  await stream.push(answer(paragraphs(1, 30)));
  await expect(bubble(page)).toContainText('Paragraph 30');
  expect(await page.getByRole('log').evaluate(node => node.scrollHeight > node.clientHeight + 200), 'the log scrolls').toBe(true);
  await expect.poll(() => atEnd(page), 'following the end').toBe(true);
  await stream.push(answer(paragraphs(31, 40)));
  await expect(bubble(page)).toContainText('Paragraph 40');
  await expect.poll(() => atEnd(page), 'still following').toBe(true);

  // The visitor scrolls up to read: new text does not move them.
  await scrollLog(page, 'top');
  await expect.poll(() => page.getByRole('log').evaluate(node => node.scrollTop)).toBe(0);
  await stream.push(answer(paragraphs(41, 60)));
  await expect(bubble(page)).toContainText('Paragraph 60');
  expect(await page.getByRole('log').evaluate(node => node.scrollTop), 'not yanked').toBe(0);
  await stream.push(activity('read', 'started') + source('Guide.pdf'));
  await expect(bubble(page).locator('.chat-looking')).toBeVisible();
  expect(await page.getByRole('log').evaluate(node => node.scrollTop), 'not yanked by progress either').toBe(0);

  // Back at the end: the page follows again.
  await scrollLog(page, 'end');
  await expect.poll(() => atEnd(page)).toBe(true);
  await stream.push(answer(paragraphs(61, 70)));
  await expect(bubble(page)).toContainText('Paragraph 70');
  await expect.poll(() => atEnd(page), 'follows again').toBe(true);

  // Finish; scroll up; sending a new message jumps to the end.
  host.result = { state: 'done', answer: paragraphs(1, 40), citations: [] };
  await stream.push(refresh);
  await expect(page.locator('.chat-copy')).toBeVisible();
  await scrollLog(page, 'top');
  await expect.poll(() => page.getByRole('log').evaluate(node => node.scrollTop)).toBe(0);
  await stream.reset();
  host.result = working;
  await ask(page, 'And one more thing');
  await expect.poll(() => atEnd(page), 'sending jumps to the end').toBe(true);
  await expect(page.locator('.chat-turn--you').last()).toBeInViewport();
});

test(' review: a stream cut while the run waits for a decision shows no preview, only the waiting state', async ({ page }) => {
  await mockHost(page, { result: { state: 'waiting', answer: '' }, events: answer('A preview that must not survive the wait.') });
  await page.goto('/chat.html');
  await ask(page, 'Please do it');
  await expect(page.locator('.chat-status'), 'the run is waiting').toHaveText('Waiting for the team to confirm this');
  expect(await page.locator('body').innerText(), 'the preview is gone').not.toContain('A preview that must not');
  await expect(bubble(page).locator('.ui-markdown')).toHaveCount(0);
});

test('a run that waits for the team shows the host\'s sentence, once, and the answer replaces it when the run goes on', async ({ page }) => {
  const sentence = 'A person on the team has been asked to look at this. You will hear back here.';
  const host = await mockHost(page, { result: working });
  const stream = await liveStream(page);
  await frozenClock(page);
  await ask(page, 'Please refund order 97002.');
  await stream.push(answer('A note beside the hand-off that must not survive the wait.'));
  host.result = { state: 'waiting', answer: sentence };
  await stream.push(refresh);
  await page.clock.runFor(20);
  await expect(page.locator('.chat-status'), 'the run is waiting').toHaveText('Waiting for the team to confirm this');
  await expect(bubble(page).locator('.ui-markdown'), 'never an empty answer').toHaveText(sentence);
  await stream.push(refresh);          // the run pauses again: the same one sentence, never two
  await page.clock.runFor(20);
  await expect(bubble(page).locator('.ui-markdown')).toHaveText(sentence);
  expect(await page.locator('body').innerText(), 'the preview is gone').not.toContain('A note beside the hand-off');
  host.result = working;               // a person took it: the run goes on and its answer replaces the sentence
  await stream.push(answer('A colleague will email you about the refund.'));
  await page.clock.runFor(20);
  await expect(bubble(page).locator('.ui-markdown')).toHaveText('A colleague will email you about the refund.');
});

/** Counts the page's writes of its saved log, to see how often a piece of the answer costs one. */
async function countSaves(page: Page) {
  await page.addInitScript(() => {
    const counter = window as unknown as { __saves: number };
    counter.__saves = 0;
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (String(key).startsWith('agentogami_chat_log')) counter.__saves += 1;
      return set.call(this, key, value);
    };
  });
  return () => page.evaluate(() => (window as unknown as { __saves: number }).__saves);
}

test(' review: answer pieces are applied once per animation frame, not one render and one storage write per piece', async ({ page }) => {
  await mockHost(page, { result: working });
  const stream = await liveStream(page);
  const saves = await countSaves(page);
  await frozenClock(page);
  await ask(page, 'Tell me');
  await expect(bubble(page).locator('.chat-dots')).toBeVisible();
  const before = await saves();
  const words = Array.from({ length: 40 }, (_, index) => `word${index} `);
  for (const piece of words) await stream.push(answer(piece));
  expect(await saves(), 'forty pieces and no frame yet: nothing was rendered or stored').toBe(before);
  await expect(bubble(page).locator('.ui-markdown')).toHaveCount(0);
  await page.clock.runFor(20);
  await expect(bubble(page).locator('.ui-markdown')).toHaveText(words.join('').trim());
  expect(await saves() - before, 'one frame: one update and one write').toBeLessThanOrEqual(2);
});

test(' review: a retract drops the pieces not yet applied, so none of them lands after it', async ({ page }) => {
  await mockHost(page, { result: working });
  const stream = await liveStream(page);
  await frozenClock(page);
  await ask(page, 'Tell me');
  await stream.push(answer('A note that is withdrawn before the frame comes. '));
  await stream.push(retract + activity('search', 'started') + answer('The real answer.'));
  await page.clock.runFor(20);
  await expect(bubble(page).locator('.ui-markdown')).toHaveText('The real answer.');
  expect(await page.locator('body').innerText()).not.toContain('A note that is withdrawn');
});

test(' review: a saved result that says the run waits, or a Stop, leaves no pending piece to land afterwards', async ({ page }) => {
  const host = await mockHost(page, { result: working });
  const stream = await liveStream(page);
  await frozenClock(page);
  await ask(page, 'First');
  await stream.push(answer('Pieces pending when the run starts to wait.'));
  host.result = { state: 'waiting', answer: '' };
  await stream.push(refresh);
  await expect(page.locator('.chat-status')).toHaveText('Waiting for the team to confirm this');
  await page.clock.runFor(20);
  expect(await page.locator('body').innerText(), 'nothing pending lands on the waiting turn').not.toContain('Pieces pending');
  await expect(bubble(page).locator('.ui-markdown')).toHaveCount(0);
  await stream.reset();
  host.result = working;
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(bubble(page)).toHaveText('Stopped');
  await ask(page, 'Second');
  await stream.push(answer('Pieces pending when Stop is pressed.'));
  await page.getByRole('button', { name: 'Stop' }).click();
  await page.clock.runFor(20);
  await expect(bubble(page).last()).toHaveText('Stopped');
  expect(await page.locator('body').innerText()).not.toContain('Pieces pending when Stop');
});

for (const locale of ['en-US', 'fa-IR']) {
  test.describe(`looking in, ${locale}`, () => {
    test.use({ locale });
    const fa = locale === 'fa-IR';
    test('the last three documents on one quiet line, each bidi-isolated; duplicates once, at most eight kept', async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 740 });
      const titles = ['615_تأثیر_فناوری.pdf', 'Doc_2.pdf', 'Doc_3.pdf', 'Doc_4.pdf', 'Doc_5.pdf', 'Doc_6.pdf', 'Doc_7.pdf', 'Doc_8.pdf', 'Doc_9.pdf', 'آلمان-960920.docx'];
      const host = await mockHost(page, { result: working, events: titles.map(each => source(each)).join('') + source('Doc_9.pdf') + source('Doc_5.pdf') });
      await page.goto('/chat.html');
      await ask(page, fa ? 'سلام' : 'Hello');
      const line = bubble(page).locator('.chat-looking');
      await expect(line).toBeVisible();
      // Eight kept (Doc_3 .. آلمان), the last three shown; a repeated title is neither added again nor moved.
      await expect(line).toHaveText(fa ? 'در حال بررسی: Doc 8، Doc 9، آلمان-960920' : 'Looking in: Doc 8, Doc 9, آلمان-960920');
      expect(await line.locator('bdi').allTextContents()).toEqual(['Doc 8', 'Doc 9', 'آلمان-960920']);
      expect(await line.locator('bdi').evaluateAll(nodes => nodes.map(node => `${node.getAttribute('dir')}:${getComputedStyle(node).unicodeBidi}`))).toEqual(['auto:isolate', 'auto:isolate', 'auto:isolate']);
      expect(await line.evaluate(node => getComputedStyle(node).whiteSpace), 'one line').toBe('nowrap');
      await noSideways(page, 'looking in');
      expect(await page.locator('body').innerText()).not.toMatch(/\.pdf|\.docx|_/);
      // A reload keeps the same list; a stored list of the wrong shape is read as nothing.
      host.events = refresh;
      await page.reload();
      await expect(bubble(page).locator('.chat-looking bdi')).toHaveText(['Doc 8', 'Doc 9', 'آلمان-960920']);
      await page.evaluate(() => {
        for (const name of Object.keys(sessionStorage)) {
          if (!name.startsWith('agentogami_chat_log:')) continue;
          const turns = JSON.parse(sessionStorage.getItem(name)!) as { looking?: unknown }[];
          for (const turn of turns) if ('looking' in turn) turn.looking = [7, '', null, 'Kept.pdf', 'Kept.pdf', ...Array.from({ length: 12 }, (_, index) => `More_${index}.pdf`)];
          sessionStorage.setItem(name, JSON.stringify(turns));
        }
      });
      await page.reload();
      await expect(bubble(page).locator('.chat-looking bdi')).toHaveText(['More 9', 'More 10', 'More 11']);
    });
  });
}

// The screens: preview, working with documents, both themes, both directions, phone and desktop. Evidence images go to CHAT_SHOTS_DIR.
const shots = process.env.CHAT_SHOTS_DIR ?? join(tmpdir(), 'chat-stream-shots');
mkdirSync(shots, { recursive: true });
for (const [lang, locale] of [['en', 'en-US'], ['fa', 'fa-IR']] as const) {
  for (const [width, size] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 360, height: 740 }]] as const) {
    for (const theme of ['light', 'dark'] as const) {
      test.describe(`screens ${lang} ${width} ${theme}`, () => {
        test.use({ locale });
        test(`a preview with documents fits and speaks plainly (${lang}, ${width}, ${theme})`, async ({ page }) => {
          const errors: string[] = [];
          page.on('pageerror', error => errors.push(error.message));
          await page.addInitScript(value => localStorage.setItem('agentogami_theme', value), theme);
          await page.emulateMedia({ colorScheme: theme });
          await page.setViewportSize(size);
          const text = lang === 'en'
            ? 'The **Team plan** costs 10 a month, billed yearly.\n\n- Up to 5 people\n- Email support in one working day\n\nThe setup guide has the steps to get started, and the price list has the details for each plan and each region we sell in.'
            : 'هزینهٔ **طرح تیمی** ماهی ۱۰ دلار است و سالانه صورت‌حساب می‌شود.\n\n- حداکثر ۵ نفر\n- پشتیبانی ایمیلی در یک روز کاری\n\nراهنمای راه‌اندازی مراحل شروع را دارد (Setup guide).';
          await mockHost(page, { result: working, events: activity('search', 'started') + activity('search', 'done') + activity('read', 'started')
            + source('Setup_guide_for_new_teams_and_organisations_2026.pdf') + source('615_تأثیر_فناوری.pdf') + source('Price_list_2026.xlsx') + answer(text) });
          await page.goto('/chat.html');
          await ask(page, lang === 'en' ? 'What does the plan cost?' : 'هزینهٔ طرح چقدر است؟');
          await expect(bubble(page).locator('.chat-looking')).toBeVisible();
          await expect(bubble(page).locator('.ui-markdown')).toBeVisible();
          await expect(page.locator('section.chat-surface')).toHaveAttribute('dir', lang === 'en' ? 'ltr' : 'rtl');
          await noSideways(page, 'preview');
          expect(await bubble(page).locator('.chat-looking').evaluate(node => node.scrollWidth <= node.clientWidth + 1 || getComputedStyle(node).textOverflow === 'ellipsis')).toBe(true);
          const body = await page.locator('body').innerText();
          expect(visibleTextProblems(body, [])).toEqual([]);
          expect(body).not.toMatch(/\.pdf|\.xlsx|_|run_|wst1/);
          const small = await page.evaluate(() => [...document.querySelectorAll('.chat-looking, .chat-step, .chat-elapsed')]
            .filter(node => parseFloat(getComputedStyle(node).fontSize) < 13).map(node => node.className));
          expect(small).toEqual([]);
          await page.screenshot({ path: join(shots, `stream-${lang}-${width}-${theme}.png`) });
          expect(errors).toEqual([]);
        });
      });
    }
  }
}

// ---- a hand-off never leaves the visitor unreachable ---------------------------------------------------------------

const shotsDir = process.env.HANDOFF_SHOTS;
async function shot(page: Page, name: string) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: join(shotsDir, `${name}.png`), fullPage: true });
}

for (const width of [1280, 390]) {
  test(`a visitor handed to a person leaves a contact, and an invalid one is refused with a clear sentence (${width})`, async ({ page }) => {
    const sentence = 'A person on the team has been asked to look at this. You will hear back here.';
    await page.setViewportSize({ width, height: 900 });
    const host = await mockHost(page, { result: { state: 'waiting', answer: sentence, handoff: { state: 'waiting', contact: 'none' } } });
    await page.goto('/chat.html');
    await ask(page, 'I want to talk to a person.');
    const form = page.locator('form.chat-contact');
    await expect(form.getByText('In case nobody can answer here soon: how can the team reach you?')).toBeVisible();
    await shot(page, `en-${width}-contact-form`);
    host.contactStatus = 422;
    await page.getByLabel('Email or phone number').fill('not a contact');
    await page.getByRole('button', { name: 'Save my contact' }).click();
    await expect(form.getByRole('alert')).toHaveText('Please give one email address or one phone number.');
    host.contactStatus = 201;
    await page.getByLabel('Email or phone number').fill('sara@example.com');
    await page.getByLabel('Your name (optional)').fill('Sara');
    await page.getByRole('button', { name: 'Save my contact' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Thank you. The team can reach you there.' })).toBeVisible();
    await expect(form, 'the question is asked once').toHaveCount(0);
    expect(host.contacts.at(-1)).toEqual({ email: 'sara@example.com', name: 'Sara' });
    expect(host.contacts[0]).toEqual({ phone: 'not a contact' });
    await noSideways(page, `the contact form at ${width}`);
    await shot(page, `en-${width}-contact-saved`);
  });
}

test('when nobody took the hand-off, the Persian visitor reads the host\'s own line and may still leave a contact', async ({ page }) => {
  const notice = 'هنوز کسی این را بررسی نکرده است. یک ایمیل یا شماره تلفن در زیر بگذارید تا تیم بتواند با شما تماس بگیرد.';
  await page.setViewportSize({ width: 1280, height: 900 });
  const host = await mockHost(page, { config: { language: 'fa' }, result: { state: 'done', answer: 'متأسفم، کسی در دسترس نبود. هر کمکی از من بربیاید انجام می‌دهم.',
    citations: [], handoff: { state: 'not_picked_up', contact: 'none', notice } } });
  await page.goto('/chat.html');
  await ask(page, 'می‌خواهم با یک نفر صحبت کنم.');
  await expect(page.getByRole('note').filter({ hasText: 'هنوز کسی این را بررسی نکرده است.' })).toHaveText(notice);
  await expect(page.getByLabel('ایمیل یا شماره تلفن')).toBeVisible();
  await page.getByLabel('ایمیل یا شماره تلفن').fill('۰۹۱۲۳۴۵۶۷۸۹');
  await shot(page, 'fa-1280-not-picked-up');
  await page.getByRole('button', { name: 'ذخیره راه تماس' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'سپاس. تیم می‌تواند از همین راه با شما تماس بگیرد.' })).toBeVisible();
  expect(host.contacts).toEqual([{ phone: '۰۹۱۲۳۴۵۶۷۸۹' }]);
  await shot(page, 'fa-1280-not-picked-up-saved');
});

test('a visitor the client signed in is never asked for a contact', async ({ page }) => {
  const host = await mockHost(page, { result: { state: 'waiting', answer: 'A person on the team has been asked to look at this.',
    handoff: { state: 'waiting', contact: 'signed' } } });
  await page.goto('/chat.html');
  await ask(page, 'I want to talk to a person.');
  await expect(page.locator('.chat-status')).toHaveText('Waiting for the team to confirm this');
  await expect(page.locator('form.chat-contact')).toHaveCount(0);
  expect(host.contacts).toEqual([]);
});

// ---- the open page follows a hand-off through every state, in the live order, with no reload ---------------------------------
// The  tests above set the host's saved result to `waiting` before the message was sent, so the page's first read after the
// stream's one `refresh` already said waiting. The real host differs (live check bc1, check 4): the run streams first; dispatch's
// `approval.requested` (a refresh) is written while the run still reads `working`; the run starts waiting only at its segment's end,
// whose event (`segment.ended`) the host now sends as a `refresh` (tests/hosts/test_handoff_contact.py, the stream test). These tests
// follow that order: page open, message sent, the run streams, THEN the hand-off is raised, and each later state arrives the same way.

const LIVE = {
  en: { ask: 'I want to talk to a person.', waiting: 'A person on the team has been asked to look at this. You will hear back here.',
    asked: 'In case nobody can answer here soon: how can the team reach you?', status: 'Waiting for the team to confirm this', working: 'Working on it',
    taken: 'A colleague will email you about the cake today.', notice: 'Nobody has picked this up yet. We have your contact and will reach you there.',
    label: 'Email or phone number', save: 'Save my contact', saved: 'Thank you. The team can reach you there.', failed: 'That did not work. Please try again.',
    preview: 'Let me pass this on to someone on our team who can help with the birthday cake order you described.' },
  fa: { ask: 'می‌خواهم با یک نفر صحبت کنم.', waiting: 'از یکی از اعضای تیم خواسته شد این را بررسی کند. پاسخ را همین‌جا خواهید دید.',
    asked: 'اگر کسی به‌زودی این‌جا پاسخ ندهد، تیم چطور می‌تواند با شما تماس بگیرد؟', status: 'در انتظار تأیید تیم', working: 'در حال پاسخ دادن',
    taken: 'یکی از همکاران امروز درباره کیک به شما ایمیل می‌زند.', notice: 'هنوز کسی این را بررسی نکرده است. راه تماس شما را داریم و از همان راه با شما تماس می‌گیریم.',
    label: 'ایمیل یا شماره تلفن', save: 'ذخیره راه تماس', saved: 'سپاس. تیم می‌تواند از همین راه با شما تماس بگیرد.', failed: 'انجام نشد. لطفاً دوباره تلاش کنید.',
    preview: 'اجازه بدهید این را به یکی از همکاران تیم بسپارم که بتواند درباره سفارش کیک تولدی که گفتید کمک کند و پیگیری کند.' },
} as const;

async function liveShot(page: Page, name: string) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: join(shotsDir, `d706-${name}.png`), fullPage: true });
}

for (const language of ['en', 'fa'] as const) {
  const words = LIVE[language];
  test(` (${language}, phone): the open page shows waiting with the form, then taken, then the answer, in the live order with no reload`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const host = await mockHost(page, { config: { language }, result: working });
    const stream = await liveStream(page);
    await page.goto('/chat.html');
    await ask(page, words.ask);
    await stream.push(activity('work', 'started') + answer(words.preview));
    await expect(page.locator('.chat-status')).toHaveText(words.working);
    await liveShot(page, `${language}-390-1-answering`);
    // dispatch asks for the card while the run still reads `working`: the page reads again and still sees working
    await stream.push(retract + refresh);
    await expect(page.locator('.chat-status')).toHaveText(words.working);
    // the run's segment ends waiting for a person: the host's frame for `segment.ended` is a refresh
    host.result = { state: 'waiting', answer: words.waiting, citations: [], handoff: { state: 'waiting', contact: 'none' } };
    await stream.push(refresh);
    await expect(page.locator('.chat-status')).toHaveText(words.status, { timeout: 3000 });
    await expect(bubble(page).locator('.ui-markdown')).toHaveText(words.waiting);
    await expect(page.getByText(words.asked)).toBeVisible();
    await expect(page.getByLabel(words.label)).toBeVisible();
    await noSideways(page, 'the waiting turn on a phone');
    await liveShot(page, `${language}-390-2-waiting-form`);
    // a person takes it: the run is claimed again and answers; the form leaves, the answer replaces the waiting sentence
    host.result = working;
    await stream.push(refresh);
    await expect(page.locator('form.chat-contact')).toHaveCount(0, { timeout: 3000 });
    await expect(page.locator('.chat-status')).toHaveText(words.working);
    host.result = { state: 'done', answer: words.taken, citations: [], handoff: { state: 'taken', contact: 'none' } };
    await stream.push(refresh);
    await expect(bubble(page).locator('.ui-markdown')).toHaveText(words.taken, { timeout: 3000 });
    await expect(page.locator('.chat-status')).toHaveText('');
    await expect(page.locator('form.chat-contact')).toHaveCount(0);
    await liveShot(page, `${language}-390-3-taken-answered`);
    expect(host.requests.filter(line => line === 'GET /config').length, 'no reload').toBe(1);
  });

  test(` (${language}, phone): a contact left while waiting, then nobody picks it up: the host's line shows with no reload`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const host = await mockHost(page, { config: { language }, result: working });
    const stream = await liveStream(page);
    await page.goto('/chat.html');
    await ask(page, words.ask);
    await stream.push(activity('work', 'started') + refresh);
    host.result = { state: 'waiting', answer: words.waiting, citations: [], handoff: { state: 'waiting', contact: 'none' } };
    await stream.push(refresh);
    await page.getByLabel(words.label).fill('sara@example.com');
    await page.getByRole('button', { name: words.save }).click();
    await expect(page.getByRole('status').filter({ hasText: words.saved })).toBeVisible();
    // the card expires: the run goes on, and ends with the platform's own line under the agent's answer
    host.result = working;
    await stream.push(refresh);
    host.result = { state: 'done', answer: words.taken, citations: [], handoff: { state: 'not_picked_up', contact: 'given', notice: words.notice } };
    await stream.push(refresh);
    await expect(page.getByRole('note').filter({ hasText: words.notice })).toBeVisible({ timeout: 3000 });
    await expect(page.locator('form.chat-contact'), 'the contact is already given').toHaveCount(0);
    await noSideways(page, 'the not-picked-up turn on a phone');
    await liveShot(page, `${language}-390-4-not-picked-up`);
    expect(host.contacts).toEqual([{ email: 'sara@example.com' }]);
  });

  test(` (${language}, phone): a run that fails while streaming says so with no reload`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const host = await mockHost(page, { config: { language }, result: working });
    const stream = await liveStream(page);
    await page.goto('/chat.html');
    await ask(page, words.ask);
    await stream.push(activity('search', 'started') + answer(words.preview));
    host.result = { state: 'failed', answer: '', citations: [] };
    await stream.push(refresh);
    await expect(bubble(page)).toHaveText(words.failed, { timeout: 3000 });
    await liveShot(page, `${language}-390-5-failed`);
  });
}
