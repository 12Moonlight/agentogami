import { expect, test, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { WS, mockHost, persian, runResult, shot, shotOf, sseStream } from './e2e-b-lib';

// Owner bugs from production testing, 2026-11-04 (Studio's brain chat):
//  - nothing happened after eight documents were uploaded: a turn that did not read them leaves ONE button, "Read these 8 documents now";
//  - the step line said "Reading your document" with no count: it now says "Reading 3 of 8" and, once done, "Read 8 documents (N pieces)";
//  - every turn ended with a "Finished" card of its own beside the reply: a completed turn is now one small folded line under the reply
//    ("2 steps · 3s · Saved") that opens to its steps. Failed, stopped, interrupted, waiting and needs-review turns stay in plain sight.
// The host is mocked at the network edge; the stream is real SSE bytes (e2e-b-lib).
test.use({ viewport: { width: 1280, height: 1000 } });
const design = () => `/workspaces/${WS}/agent/design`;
const TICK = "Add to my agent's knowledge";
const files = (count: number, prefix = 'doc') => Array.from({ length: count }, (_, i) => ({
  name: `${prefix}-${i}.txt`, mimeType: 'text/plain', buffer: Buffer.from(`Document ${i}.`) }));
const catalogsOf = (route: { request(): { postDataBuffer(): Buffer | null } }) =>
  [...(route.request().postDataBuffer()?.toString('latin1') || '').matchAll(/filename="([^"]+)"/g)].map(match => match[1])
    .map(name => ({ artifact_ref: Buffer.from(name).toString('hex').padStart(32, '0').slice(-32), name, tokens: 5 }));

const refOf = (name: string) => Buffer.from(name).toString('hex').padStart(32, '0').slice(-32);
/** The host's source id of a document: sha256(workspace + "\n" + "document:" + ref) (capabilities/knowledge/store.py selected_source_id). */
const sourceIdOf = (ref: string) => createHash('sha256').update(`${WS}\ndocument:${ref}`).digest('hex');
type Start = { input: string; request_key: string; attachment_refs?: string[]; platform_text?: string };
type Selection = { run_id: string; artifact_id: string; index: string };

/** The brain chat with eight-document uploads possible: starts and selections are logged, and each start is run-1, run-2 and so on. */
async function docsChat(page: Page) {
  const host = await mockHost(page);
  const events = await sseStream(page);
  const log = { starts: [] as Start[], selections: [] as Selection[] };
  // What the knowledge index holds (GET /designer/knowledge): the documents the designer read are its sources. The page decides what is unread from THIS.
  const known = { sources: [] as { source_id: string; kind: 'document'; source: string }[] };
  await page.route('**/api/attachments/limits', route => route.fulfill({ json: { max_files: 8, max_file_bytes: 25 * 1024 * 1024 } }));
  await page.route('**/api/workspaces/*/designer/knowledge', route => route.fulfill({ json: { workspace_id: WS, index: 'client-knowledge', available: true, jobs: [], sources: known.sources } }));
  await page.route('**/api/sessions/*/attachments', route => route.fulfill({ status: 201, json: catalogsOf(route) }));
  await page.route('**/api/sessions/*/runs', route => {
    log.starts.push(route.request().postDataJSON());
    const id = `run-${log.starts.length}`;
    host.run = runResult({ run_id: id, status: 'running' });
    return route.fulfill({ status: 202, json: { run_id: id } });
  });
  await page.route('**/api/knowledge/selections/documents', route => { log.selections.push(route.request().postDataJSON()); return route.fulfill({ json: { job_id: 'b'.repeat(32) } }); });
  return { host, events, log, known };
}
/** The designer read these documents: they are in the index now (the stream may or may not have shown it). The source name is the host's own; the id is what matches. */
const readSome = (chat: { known: { sources: { source_id: string; kind: 'document'; source: string }[] } }, names: string[]) => {
  chat.known.sources = names.map(name => ({ source_id: sourceIdOf(refOf(name)), kind: 'document' as const, source: name }));
};
type Chat = Awaited<ReturnType<typeof docsChat>>;

/** Attach `count` documents (the tick is on by default) and send a message: run-1 starts and its selections are posted. */
async function sendDocuments(page: Page, chat: Chat, count: number, list: ReturnType<typeof files> = files(count)) {
  await page.goto(design());
  await expect(page.locator('.attach-icon-button')).toBeEnabled();
  await page.getByLabel('Choose attachment files').setInputFiles(list);
  await expect(page.locator('.attach-knowledge input')).toBeChecked();
  await page.getByRole('textbox', { name: 'Message your designer' }).fill('Use these.');
  await page.locator('.studio-composer button[type="submit"]').click();
  await chat.events.connected(1);
  await expect.poll(() => chat.log.selections.length).toBe(count);
}
/** The saved conversation holds a turn's reply once the turn is over; until it does the card still shows the reply itself. */
const said = (host: { transcript: unknown }, run: string, text: string) => {
  host.transcript = { session_id: `brain:${WS}`, latest_run_id: run, messages: [{ role: 'assistant', parts: [{ kind: 'text', id: `${run}:a:1`, text }] }] };
};
const finish = (chat: Chat, run: string, status = 'completed', seq = 1) => {
  chat.host.run = runResult({ run_id: run, status, output: status === 'completed' ? 'Thanks.' : null });
  if (status === 'completed') said(chat.host, run, 'Thanks.');
  chat.events.emit(`run.${status}`, status === 'failed' ? { error: 'ModelError' } : {}, seq);
};
const ingest = (chat: Chat, id: string, chunks?: number) => {
  chat.events.emit('tool.started', { tool_call_id: id, tool: 'ingest_document', preview: '{"index": "client-knowledge", "artifa' });
  if (chunks !== undefined) chat.events.emit('tool.completed', { tool_call_id: id, tool: 'ingest_document', duration: 2, error: false,
    preview: `{"job_id": "${'c'.repeat(32)}", "index_name": "client-knowledge", "state": "complete", "pages_read": 1, "pages_skipped": [], "chunks": ${chunks}, "tokens": 90}` });
};

test('B documents sent with a message that the turn did not read: ONE button reads them, once, with a fresh request and the same documents', async ({ page }) => {
  const chat = await docsChat(page);
  try {
    await sendDocuments(page, chat, 3);
    const button = page.getByRole('button', { name: 'Read these 3 documents now' });
    await expect(button).toHaveCount(0);   // the turn is still working: nothing to offer yet
    finish(chat, 'run-1');
    await expect(button).toBeVisible();
    await expect(page.getByText('3 documents are saved but not read yet.')).toBeVisible();
    await shotOf(page.locator('.designer-conversation-scroll'), 'docs-read-button');
    await button.dblclick();   // two taps: one message
    await expect.poll(() => chat.log.starts.length).toBe(2);
    expect(chat.log.starts[1].input).toBe('I uploaded 3 documents for my agent. Please read them.');
    expect(chat.log.starts[1].request_key).not.toBe(chat.log.starts[0].request_key);
    expect(chat.log.starts[1].attachment_refs).toBeUndefined();
    await expect.poll(() => chat.log.selections.length).toBe(6);
    expect(chat.log.selections.slice(3).map(item => [item.run_id, item.artifact_id, item.index]))
      .toEqual(chat.log.selections.slice(0, 3).map(item => ['run-2', item.artifact_id, 'client-knowledge']));
    await expect(button).toHaveCount(0);   // used: gone
    await page.waitForTimeout(400);
    expect(chat.log.starts).toHaveLength(2);
  } finally { await chat.events.close(); }
});

test('B a turn that read all the documents (they are in the index) offers no button', async ({ page }) => {
  const chat = await docsChat(page);
  try {
    await sendDocuments(page, chat, 3);
    for (const [index, chunks] of [[1, 4], [2, 5], [3, 6]]) ingest(chat, `i${index}`, chunks);
    readSome(chat, files(3).map(file => file.name));
    finish(chat, 'run-1');
    await expect(page.getByText('Saved', { exact: true })).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.getByRole('button', { name: /Read (these|this) .* now/ })).toHaveCount(0);
    await expect(page.getByText(/saved but not read yet/)).toHaveCount(0);
  } finally { await chat.events.close(); }
});

test('B every read refused or failed: the documents are not in the index, so the button is still there (an ingest step in the stream is not a read)', async ({ page }) => {
  const chat = await docsChat(page);
  try {
    await sendDocuments(page, chat, 3);
    for (const id of ['i1', 'i2', 'i3']) {
      chat.events.emit('tool.started', { tool_call_id: id, tool: 'ingest_document', preview: '{"index": "client-knowledge", "artifa' });
      chat.events.emit('tool.completed', { tool_call_id: id, tool: 'ingest_document', duration: 1, error: true, preview: 'Knowledge ingest differs from the authenticated client selection' });
    }
    finish(chat, 'run-1');
    await expect(page.getByRole('button', { name: 'Read these 3 documents now' })).toBeVisible();
  } finally { await chat.events.close(); }
});

test('B only 3 of 8 documents were read: the button offers the other 5, and only those are selected again', async ({ page }) => {
  const chat = await docsChat(page);
  try {
    await sendDocuments(page, chat, 8);
    for (const [index, chunks] of [[1, 4], [2, 5], [3, 6]]) ingest(chat, `i${index}`, chunks);
    readSome(chat, files(8).slice(0, 3).map(file => file.name));
    finish(chat, 'run-1');
    const button = page.getByRole('button', { name: 'Read these 5 documents now' });
    await expect(button).toBeVisible();
    await button.click();
    await expect.poll(() => chat.log.starts.length).toBe(2);
    expect(chat.log.starts[1].input).toBe('I uploaded 5 documents for my agent. Please read them.');
    await expect.poll(() => chat.log.selections.length).toBe(13);
    const again = chat.log.selections.slice(8);
    expect(again.map(item => item.run_id)).toEqual(Array(5).fill('run-2'));
    expect(again.map(item => item.artifact_id)).toEqual(chat.log.selections.slice(3, 8).map(item => item.artifact_id));
  } finally { await chat.events.close(); }
});

test('B all 8 are in the index but the stream missed every frame: no button (the saved index decides, not the live steps)', async ({ page }) => {
  const chat = await docsChat(page);
  try {
    await sendDocuments(page, chat, 8);
    readSome(chat, files(8).map(file => file.name));
    finish(chat, 'run-1');   // no tool frames at all
    await expect(page.getByText('Saved', { exact: true })).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.getByRole('button', { name: /Read (these|this) .* now/ })).toHaveCount(0);
  } finally { await chat.events.close(); }
});

test('B after a reload the offer comes back from saved state: this tab remembers what was sent, the index says what was read', async ({ page }) => {
  const chat = await docsChat(page);
  try {
    await sendDocuments(page, chat, 3);
    finish(chat, 'run-1');
    await expect(page.getByRole('button', { name: 'Read these 3 documents now' })).toBeVisible();
    await page.goto(`${design()}?brain_run=run-1`);
    await expect(page.getByRole('button', { name: 'Read these 3 documents now' })).toBeVisible();
    // Read since (the index now holds them): after another reload there is nothing to offer.
    readSome(chat, files(3).map(file => file.name));
    await page.goto(`${design()}?brain_run=run-1`);
    await expect(page.getByText('Saved', { exact: true })).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.getByRole('button', { name: /Read (these|this) .* now/ })).toHaveCount(0);
  } finally { await chat.events.close(); }
});

test('B a name over 120 characters: the host stores it shortened, and a document that WAS read is not offered again (matched by source id, not name)', async ({ page }) => {
  const chat = await docsChat(page);
  const long = `${'سند-بلند-'.repeat(20)}.txt`;
  const stored = `${long.slice(0, 100)}.txt`;   // what the host's display_name leaves: the stem cut, the suffix kept
  await page.route('**/api/sessions/*/attachments', route => route.fulfill({ status: 201, json: [{ artifact_ref: 'c'.repeat(32), name: stored, tokens: 5 }] }));
  try {
    await sendDocuments(page, chat, 1, [{ name: long, mimeType: 'text/plain', buffer: Buffer.from('Persian text.') }]);
    expect(chat.log.selections[0].artifact_id).toBe('c'.repeat(32));
    chat.known.sources = [{ source_id: sourceIdOf('c'.repeat(32)), kind: 'document', source: stored }];
    finish(chat, 'run-1');
    await expect(page.getByText('Saved', { exact: true })).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.getByRole('button', { name: /Read (these|this) .* now/ })).toHaveCount(0);
  } finally { await chat.events.close(); }
});

test('B two documents with the same name: reading one does not count the other as read', async ({ page }) => {
  const chat = await docsChat(page);
  let uploads = 0;
  await page.route('**/api/sessions/*/attachments', route => route.fulfill({ status: 201, json: [{ artifact_ref: (uploads++ === 0 ? 'a' : 'b').repeat(32), name: 'same.txt', tokens: 5 }] }));
  try {
    await sendDocuments(page, chat, 2, [{ name: 'same.txt', mimeType: 'text/plain', buffer: Buffer.from('A') }, { name: 'same.txt', mimeType: 'text/plain', buffer: Buffer.from('BB') }]);
    chat.known.sources = [{ source_id: sourceIdOf('a'.repeat(32)), kind: 'document', source: 'same.txt' }];   // only the first was read
    finish(chat, 'run-1');
    const button = page.getByRole('button', { name: 'Read this document now' });
    await expect(button).toBeVisible();
    await button.click();
    await expect.poll(() => chat.log.selections.length).toBe(3);
    expect(chat.log.selections[2]).toMatchObject({ run_id: 'run-2', artifact_id: 'b'.repeat(32) });
  } finally { await chat.events.close(); }
});

test('B the page computes the host\'s source id for a document (golden value from selected_source_id)', async ({ page }) => {
  await mockHost(page);
  await page.goto(design());
  const id = await page.evaluate(async () => (await import(/* @vite-ignore */ '/src/api/unreadDocs.ts')).documentSourceId('ws_123456789abc', `${'0'.repeat(31)}a`));
  expect(id).toBe('35e35995be7f85008434618782bd8f9b97cce474d57052d0332c91e28cfc9e12');   // python: selected_source_id({'kind': 'document', 'workspace_id': 'ws_123456789abc'}, '0' * 31 + 'a')
});

test('B another person signing in on this tab never sees the first person\'s documents: the memory is per person and is wiped when the sign-in changes', async ({ page }) => {
  const chat = await docsChat(page);
  try {
    await sendDocuments(page, chat, 3);
    finish(chat, 'run-1');
    await expect(page.getByRole('button', { name: 'Read these 3 documents now' })).toBeVisible();
    const keys = () => page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('agentogami:unread-docs:')));
    expect(await keys()).toHaveLength(1);
    expect((await keys())[0]).toMatch(/^agentogami:unread-docs:[0-9a-f]+:ws_/);
    // The key follows who the page is for: another identity is another key.
    expect(await page.evaluate(async () => { const m = await import(/* @vite-ignore */ '/src/api/unreadDocs.ts'); return m.unreadKey('w', 'a') !== m.unreadKey('w', 'b'); })).toBe(true);
    // Someone else signs in (the token changes): the first person's memory is gone, and the button with it.
    await page.evaluate(() => { localStorage.setItem('agentogami_token', 'another-person'); window.dispatchEvent(new StorageEvent('storage', { key: 'agentogami_token', storageArea: localStorage })); });
    await expect.poll(keys).toEqual([]);
    await expect(page.getByRole('button', { name: /Read (these|this) .* now/ })).toHaveCount(0);
  } finally { await chat.events.close(); }
});

test('B a document whose selection the host refused is never held: the memory is written once, after the selections settled, with the stored ones only', async ({ page }) => {
  await page.addInitScript(() => {
    const written: string[] = [];
    (window as unknown as { __held: string[] }).__held = written;
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) { if (key.startsWith('agentogami:unread-docs:')) written.push(value); return set.call(this, key, value); };
  });
  const chat = await docsChat(page);
  await page.route('**/api/knowledge/selections/documents', route => {
    const body = route.request().postDataJSON() as Selection;
    chat.log.selections.push(body);
    return body.artifact_id === refOf('doc-1.txt') ? route.fulfill({ status: 403, json: { detail: 'Knowledge selection is unavailable' } }) : route.fulfill({ json: { job_id: 'b'.repeat(32) } });
  });
  try {
    await sendDocuments(page, chat, 3);
    await expect(page.getByRole('alert').filter({ hasText: 'doc-1.txt' })).toBeVisible();
    const written = await page.evaluate(() => (window as unknown as { __held: string[] }).__held.map(value => JSON.parse(value).documents.map((item: { name: string }) => item.name)));
    expect(written.filter(names => names.length > 0)).toEqual([['doc-0.txt', 'doc-2.txt']]);   // never a write that held all three
  } finally { await chat.events.close(); }
});

test('B one document says "this document", sends the singular sentence, and a failed turn still says Failed beside the button', async ({ page }) => {
  const chat = await docsChat(page);
  try {
    await sendDocuments(page, chat, 1);
    finish(chat, 'run-1', 'failed');
    await expect(page.getByLabel('Designer response')).toContainText('Failed');
    const button = page.getByRole('button', { name: 'Read this document now' });
    await expect(button).toBeVisible();
    await expect(page.getByText('1 document is saved but not read yet.')).toBeVisible();
    await button.click();
    await expect.poll(() => chat.log.starts.length).toBe(2);
    expect(chat.log.starts[1].input).toBe('I uploaded a document for my agent. Please read it.');
    expect(chat.log.starts[1].platform_text, 'the whole hand-off is Studio\'s text').toBe(chat.log.starts[1].input);
  } finally { await chat.events.close(); }
});

test('B documents the person unticked, or a message with no documents, never offer the button', async ({ page }) => {
  const chat = await docsChat(page);
  try {
    await page.goto(design());
    await expect(page.locator('.attach-icon-button')).toBeEnabled();
    await page.getByLabel('Choose attachment files').setInputFiles(files(2));
    await page.getByRole('checkbox', { name: TICK }).uncheck();
    await page.getByRole('textbox', { name: 'Message your designer' }).fill('Only to look at.');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await chat.events.connected(1);
    finish(chat, 'run-1');
    await expect(page.getByText('Saved', { exact: true })).toBeVisible();
    expect(chat.log.selections).toEqual([]);
    await expect(page.getByRole('button', { name: /Read (these|this) .* now/ })).toHaveCount(0);
  } finally { await chat.events.close(); }
});

test('B in Persian the button, its line and the hand-off sentence are Persian, in Persian digits', async ({ page }) => {
  await persian(page);
  const chat = await docsChat(page);
  try {
    await sendDocuments(page, chat, 3);
    finish(chat, 'run-1');
    const button = page.getByRole('button', { name: 'همین حالا این ۳ سند را بخوان' });
    await expect(button).toBeVisible();
    await expect(page.getByText('۳ سند ذخیره شده اما هنوز خوانده نشده است.')).toBeVisible();
    await button.click();
    await expect.poll(() => chat.log.starts.length).toBe(2);
    expect(chat.log.starts[1].input).toBe('من ۳ سند را برای دستیارم بارگذاری کردم. لطفاً آن‌ها را بخوانید.');
  } finally { await chat.events.close(); }
});

test('B while the designer reads several documents the line says "Reading 2 of 3"; when it is done the summary says "Read 3 documents (15 pieces)"', async ({ page }) => {
  const chat = await docsChat(page);
  try {
    await sendDocuments(page, chat, 3);
    ingest(chat, 'i1', 4);
    ingest(chat, 'i2');
    await expect(page.locator('p[aria-label="Run activity"]')).toContainText('Reading 2 of 3');
    await shotOf(page.getByLabel('Designer response'), 'docs-reading-2-of-3');
    chat.events.emit('tool.completed', { tool_call_id: 'i2', tool: 'ingest_document', duration: 2, error: false,
      preview: '{"job_id": "x", "state": "complete", "pages_read": 1, "pages_skipped": [], "chunks": 5, "tokens": 9}' });
    ingest(chat, 'i3', 6);
    finish(chat, 'run-1');
    await page.locator('.run-activity--folded .answer-trace-summary').click();
    await expect(page.getByLabel('Steps of this answer')).toContainText('Read 3 documents (15 pieces)');
  } finally { await chat.events.close(); }
});

test('C a completed turn is ONE folded line under the reply ("How it answered · 2 steps · 3 s · Saved") that opens to its steps: no "Finished" bubble, no "Done", no Stop', async ({ page }) => {
  const host = await mockHost(page);
  host.run = runResult({ status: 'running' });
  const events = await sseStream(page);
  try {
    await page.goto(`${design()}?brain_run=run-1`);
    await events.connected(1);
    events.emit('tool.started', { tool_call_id: 'a', tool: 'read_file', preview: 'help.md' });
    events.emit('tool.completed', { tool_call_id: 'a', tool: 'read_file', error: false, duration: 1.2, preview: 'ok' });
    events.emit('tool.started', { tool_call_id: 'b', tool: 'web_extract', preview: 'https://x.example' });
    // While it works: the live line and Stop, as before.
    await expect(page.locator('p[aria-label="Run activity"]')).toContainText('Reading your website');
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
    events.emit('tool.completed', { tool_call_id: 'b', tool: 'web_extract', error: false, duration: 1.8, preview: 'ok' });
    await page.waitForTimeout(1500);   // the working clock ticks while the turn is live; a turn over in under a second shows no time
    host.run = runResult({ status: 'completed', output: 'Here is your plan.' });
    said(host, 'run-1', 'Here is your plan.');
    events.emit('run.completed', {}, 1);
    const folded = page.locator('.run-activity--folded');
    await expect(folded).toBeVisible();
    const summary = folded.locator('.answer-trace-summary');
    await expect(summary).toHaveText(/^How it answered · 2 steps · \d+(\.\d)? s · Saved$/);
    await expect(summary.getByText('Saved', { exact: true })).toHaveClass(/ui-badge--success/);
    await expect(page.getByText(/Finished/)).toHaveCount(0);   // case-sensitive: the strip's "Your designer finished its turn" is no bubble
    await expect(page.getByText('Done', { exact: true })).toHaveCount(0);
    await expect(page.locator('p[aria-label="Run activity"]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
    await expect(page.getByLabel('Designer response')).toHaveCount(0);   // no card of its own
    await expect(page.getByLabel('Steps of this answer')).toHaveCount(0);
    await shotOf(page.locator('.designer-conversation-scroll'), 'summary-folded-en');
    await summary.click();
    await expect(page.getByLabel('Steps of this answer').getByRole('listitem')).toHaveCount(2);
    await shotOf(page.locator('.designer-conversation-scroll'), 'summary-open-en');
  } finally { await events.close(); }
});

test('C "Saved" comes only from the saved result: a completed event the saved record has not confirmed shows no folded line and no Saved', async ({ page }) => {
  const host = await mockHost(page);
  host.run = runResult({ status: 'running' });
  const events = await sseStream(page);
  try {
    await page.goto(`${design()}?brain_run=run-1`);
    await events.connected(1);
    events.emit('tool.started', { tool_call_id: 'a', tool: 'read_file', preview: 'help.md' });
    events.emit('run.completed', {}, 1);   // the stream says completed; GET /api/runs/{id} still says running
    await page.waitForTimeout(600);
    await expect(page.getByText('Saved', { exact: true })).toHaveCount(0);
    await expect(page.locator('.run-activity--folded')).toHaveCount(0);
  } finally { await events.close(); }
});

for (const bad of ['failed', 'refused'] as const) {
  test(`C a completed turn with a ${bad} step is not folded: the step stays in plain sight with the "Done" line`, async ({ page }) => {
    const host = await mockHost(page);
    host.run = runResult({ status: 'running' });
    const events = await sseStream(page);
    try {
      await page.goto(`${design()}?brain_run=run-1`);
      await events.connected(1);
      events.emit('tool.started', { tool_call_id: 'a', tool: 'read_file', preview: 'help.md' });
      events.emit('tool.completed', { tool_call_id: 'a', tool: 'read_file', error: false, duration: 1, preview: 'ok' });
      events.emit('tool.started', { tool_call_id: 'b', tool: 'web_extract', preview: 'https://x.example' });
      if (bad === 'failed') events.emit('tool.completed', { tool_call_id: 'b', tool: 'web_extract', error: true, duration: 1, preview: 'blocked' });
      else events.emit('tool.denied', { tool_call_id: 'b', tool: 'web_extract', reason: 'not allowed' }, 1);
      host.run = runResult({ status: 'completed', output: 'Done anyway.' });
      said(host, 'run-1', 'Done anyway.');
      events.emit('run.completed', {}, bad === 'failed' ? 1 : 2);
      await expect(page.getByLabel('Designer response')).toContainText('Done');
      await expect(page.locator('.run-activity--folded')).toHaveCount(0);
      await expect(page.getByLabel('Steps of this answer')).toContainText(bad === 'failed' ? 'Failed' : 'Did not run');   // open from the start
    } finally { await events.close(); }
  });
}

for (const [status, word] of [['failed', 'Failed'], ['cancelled', 'Stopped by you'], ['interrupted', 'Interrupted'], ['needs_reconciliation', 'Needs review'], ['waiting_approval', 'Waiting for approval']] as const) {
  test(`C a ${status} turn stays in plain sight: ${word}, in its own card, not folded`, async ({ page }) => {
    const host = await mockHost(page);
    host.run = runResult({ status });
    await page.goto(`${design()}?brain_run=run-1`);
    const card = page.getByLabel('Designer response');
    await expect(card).toContainText(word);
    await expect(page.locator('.run-activity--folded')).toHaveCount(0);
    await shotOf(card, `summary-${status}`);
  });
}

test('C Persian and a phone: the folded line reads right to left in Persian digits and fits 390 px with no sideways scroll', async ({ page }) => {
  await persian(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const host = await mockHost(page);
  host.run = runResult({ status: 'running' });
  const events = await sseStream(page);
  try {
    await page.goto(`${design()}?brain_run=run-1`);
    await events.connected(1);
    events.emit('tool.started', { tool_call_id: 'a', tool: 'read_file', preview: 'help.md' });
    events.emit('tool.completed', { tool_call_id: 'a', tool: 'read_file', error: false, duration: 1.2, preview: 'ok' });
    host.run = runResult({ status: 'completed', output: 'ok' });
    said(host, 'run-1', 'ok');
    events.emit('run.completed', {}, 1);
    const folded = page.locator('.run-activity--folded');
    await expect(folded).toBeVisible();
    await expect(folded.locator('.answer-trace-summary')).toContainText('۱ گام');
    await expect(folded.locator('.answer-trace-summary')).toContainText('ذخیره شد');
    await expect(page.getByText('پایان یافت')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await shot(page, 'summary-fa-390');
  } finally { await events.close(); }
});

//  (owner report 2026-11-05, "Designer · Done · Saved" bubbles left under finished turns): `tool.completed` is a live frame that is
// never replayed, so a stream that dropped while a step ran left that step 'closed' for good and the turn never folded. The saved
// result decides: a completed turn with no run error counts a closed step as done; a failed or refused step still blocks the fold.
const dropStream = (events: Awaited<ReturnType<typeof sseStream>>) => events.connections.at(-1)!.response.destroy();

test(' a completed turn whose stream dropped while a step ran still folds to one line, and the unseen step says its outcome was not shown (never a done tick)', async ({ page }) => {
  const host = await mockHost(page);
  host.run = runResult({ status: 'running' });
  const events = await sseStream(page);
  try {
    await page.goto(`${design()}?brain_run=run-1`);
    await events.connected(1);
    events.emit('tool.started', { tool_call_id: 'a', tool: 'read_file', preview: 'help.md' });
    events.emit('tool.completed', { tool_call_id: 'a', tool: 'read_file', error: false, duration: 1.2, preview: 'ok' });
    events.emit('tool.started', { tool_call_id: 'b', tool: 'web_extract', preview: 'https://x.example' });   // its completed frame is never seen
    await expect(page.locator('p[aria-label="Run activity"]')).toContainText('Reading your website');   // the page has both steps before the stream dies
    host.run = runResult({ status: 'completed', output: 'Here is your plan.' });
    said(host, 'run-1', 'Here is your plan.');
    dropStream(events);   // the connection dies; the page reads the saved result and finds the turn completed
    const folded = page.locator('.run-activity--folded');
    await expect(folded).toBeVisible();
    await expect(folded.locator('.answer-trace-summary')).toHaveText(/^How it answered · 2 steps( · \d+(\.\d)? s)? · Saved$/);
    await expect(page.getByLabel('Designer response')).toHaveCount(0);   // no bubble of its own
    await expect(page.locator('.studio-status')).toHaveCount(0);          // no "Done · Saved" line of its own
    await folded.locator('.answer-trace-summary').click();
    const rows = page.getByLabel('Steps of this answer').getByRole('listitem');
    await expect(rows).toHaveCount(2);
    // F4 (review): the step whose end the page never saw is NOT a done tick (it may have been denied while the stream was down):
    // the line still folds, and the expanded step says its outcome was not shown, with no check badge.
    const unseen = rows.nth(1);
    await expect(unseen).toHaveAttribute('data-state', 'unknown');
    await expect(unseen).toContainText('Outcome not shown');
    await expect(unseen).not.toContainText('Done');
    await expect(unseen.locator('.answer-trace-badge')).toHaveCount(0);
    await expect(rows.nth(0)).toHaveAttribute('data-state', 'done');
    await unseen.getByRole('button').click();   // it opens to what it sent; its end was never seen, so nothing came back
    await expect(unseen.getByLabel('Came back')).toHaveCount(0);
    await expect(page.getByLabel('Steps of this answer')).not.toContainText('Run ended');
    await expect(page.getByLabel('Steps of this answer')).not.toContainText('Connection interrupted');
  } finally { await events.close(); }
});

test(' a dropped stream does not hide a failed step: the turn stays unfolded with the step in plain sight', async ({ page }) => {
  const host = await mockHost(page);
  host.run = runResult({ status: 'running' });
  const events = await sseStream(page);
  try {
    await page.goto(`${design()}?brain_run=run-1`);
    await events.connected(1);
    events.emit('tool.started', { tool_call_id: 'a', tool: 'read_file', preview: 'help.md' });   // closed by the drop
    events.emit('tool.started', { tool_call_id: 'b', tool: 'web_extract', preview: 'https://x.example' });
    events.emit('tool.completed', { tool_call_id: 'b', tool: 'web_extract', error: true, duration: 1, preview: 'blocked' });
    await expect(page.getByLabel('Tool activity')).toContainText('Failed');   // both steps are on screen before the stream dies
    host.run = runResult({ status: 'completed', output: 'Done anyway.' });
    said(host, 'run-1', 'Done anyway.');
    dropStream(events);
    await expect(page.getByLabel('Designer response')).toContainText('Done');
    await expect(page.locator('.run-activity--folded')).toHaveCount(0);
    await expect(page.getByLabel('Steps of this answer')).toContainText('Failed');   // open from the start
  } finally { await events.close(); }
});

test(' a run the saved record does not call completed keeps its closed step visible and is not folded', async ({ page }) => {
  const host = await mockHost(page);
  host.run = runResult({ status: 'running' });
  const events = await sseStream(page);
  try {
    await page.goto(`${design()}?brain_run=run-1`);
    await events.connected(1);
    events.emit('tool.started', { tool_call_id: 'a', tool: 'read_file', preview: 'help.md' });
    host.run = runResult({ status: 'failed' });
    events.emit('run.failed', { error: 'ModelError' }, 1);
    await expect(page.getByLabel('Designer response')).toContainText('Failed');
    await expect(page.locator('.run-activity--folded')).toHaveCount(0);
  } finally { await events.close(); }
});

const ASKED = { questions: [{ question: 'Which website should I read?', choices: ['The shop', 'The blog'], multi_select: false }] };
test(' a turn that ends in a question folds its activity and shows the question: no "Designer · Done · Saved" bubble around nothing', async ({ page }) => {
  const host = await mockHost(page);
  host.run = runResult({ status: 'running' });
  await page.route('**/api/runs/run-1/question-context', route => route.fulfill({ json: { run_id: 'run-1', session_id: `brain:${WS}`, mode: 'chat',
    output: ASKED, answerable: true, continuation_run_id: null } }));
  const events = await sseStream(page);
  try {
    await page.goto(`${design()}?brain_run=run-1`);
    await events.connected(1);
    events.emit('tool.started', { tool_call_id: 'a', tool: 'read_file', preview: 'help.md' });
    events.emit('tool.completed', { tool_call_id: 'a', tool: 'read_file', error: false, duration: 1.2, preview: 'ok' });
    host.run = runResult({ status: 'completed', output: ASKED });
    events.emit('run.completed', {}, 1);
    await expect(page.getByText('Which website should I read?')).toBeVisible();
    await expect(page.locator('.run-activity--folded')).toBeVisible();
    await expect(page.locator('.run-activity--folded .answer-trace-summary')).toContainText('1 step');
    await expect(page.getByLabel('Designer response')).toHaveCount(0);   // no card with a "Designer" name and a Done line
    await expect(page.locator('.studio-who')).toHaveCount(0);
    await expect(page.locator('.studio-status')).toHaveCount(0);
    await expect(page.getByText(/Finished/)).toHaveCount(0);   // case-sensitive: the strip's "Your designer finished its turn" is no bubble
    await shotOf(page.locator('.designer-conversation-scroll'), 'question-turn-folded-en');
  } finally { await events.close(); }
});

test(' a reloaded finished turn folds to "Saved" alone: the saved result has no step count or time, so none is made up (never "0s")', async ({ page }) => {
  const host = await mockHost(page);
  host.run = runResult({ status: 'completed', output: 'Here is your plan.' });
  said(host, 'run-1', 'Here is your plan.');
  await page.goto(`${design()}?brain_run=run-1`);
  const folded = page.locator('.run-activity--folded');
  await expect(folded).toBeVisible();
  await expect(folded).toHaveText(/^Saved$/);
  await expect(folded).not.toContainText(/\b0(\.0)? ?s\b/);
  await expect(page.getByLabel('Designer response')).toHaveCount(0);
});
