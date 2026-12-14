import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { viewStorageKey } from '../src/store/viewKey';
import { csvHeader } from '../src/components/csvHeader';

// P69 / P70 (client side): the upload card's internal-column picker and its replace choice, the removal of a source the agent
// has read, and the skipped reasons in plain words. The host is mocked at the network edge (the cards' own fixture page);
// each test pins what the host is asked, in English and Persian, at desktop and phone width.
const viewAs = (page: Page, mode: 'simple' | 'advanced') => page.addInitScript(([key, value]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); }, [viewStorageKey(''), mode]);
const PHONE = { width: 375, height: 812 };

const source = (id: string, name: string, kind = 'document') => ({ source_id: id.repeat(64).slice(0, 64), kind, source: name });
const job = (over: Record<string, unknown> = {}) => ({ job_id: 'a'.repeat(32), index_name: 'client-knowledge', run_id: 'run-2', state: 'complete',
  pages_read: 2, pages_skipped: [], chunks: 5, cost: { amount: 2, currency: 'USD', usage_complete: true }, ...over });

async function knowledgeHost(page: Page, sources: unknown[] = [], jobs: unknown[] = []) {
  const state = { sources, jobs, selections: [] as Record<string, unknown>[], uploads: 0, refuse: 0 };
  await page.route('**/api/workspaces/ws1/events**', route => route.abort());
  await page.route('**/api/workspaces/ws1/designer/knowledge', route => route.fulfill({ json: { workspace_id: 'ws1', index: 'client-knowledge', available: true, jobs: state.jobs, sources: state.sources } }));
  await page.route('**/api/knowledge/selections/**', route => {
    state.selections.push({ path: new URL(route.request().url()).pathname, ...route.request().postDataJSON() });
    return state.refuse ? route.fulfill({ status: state.refuse, json: { detail: 'Knowledge selection is unavailable' } }) : route.fulfill({ json: { job_id: 'b'.repeat(32) } });
  });
  await page.route('**/api/sessions/brain%3Aws1/attachments', route => { state.uploads += 1; return route.fulfill({ json: [{ artifact_ref: 'c'.repeat(32), name: 'x', tokens: 10 }] }); });
  return state;
}
const handOffs = (page: Page) => page.evaluate(() => (window as unknown as { handOffs?: string[] }).handOffs ?? []);
const noSidewaysScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const csv = (name: string, text: string) => ({ name, mimeType: 'text/csv', buffer: Buffer.from(text) });
const CATALOG = 'sku,name,cost_price,supplier\nA1,Tea,2.10,Acme\nA2,Cup,1.00,Acme\n';

test('P69 csvHeader reads the same columns the host will cut: quotes, separators, a BOM, Persian, blank lines first', () => {
  expect(csvHeader(CATALOG)).toEqual(['sku', 'name', 'cost_price', 'supplier']);
  expect(csvHeader('﻿"a,b",c\n1,2\n')).toEqual(['a,b', 'c']);                     // a quoted name holds the separator; the BOM is dropped
  expect(csvHeader('name;price;cost\n1;2;3')).toEqual(['name', 'price', 'cost']);       // the semicolon of a locale's export
  expect(csvHeader('name\tprice\n1\t2')).toEqual(['name', 'price']);
  expect(csvHeader('\n\nنام,قیمت,قیمت خرید\nچای,۱,۲')).toEqual(['نام', 'قیمت', 'قیمت خرید']);
  expect(csvHeader('"say ""hi""",b\r\n1,2')).toEqual(['say "hi"', 'b']);
  expect(csvHeader('')).toEqual([]);
});

for (const [lang, query] of [['English', ''], ['Persian', '&lang=fa']] as const) {
  const fa = query !== '';
  const word = { addDocument: fa ? 'یک سند اضافه کنید' : 'Add a document', legend: fa ? 'از دانش دستیار بیرون بماند (داخلی)' : 'Keep out of the agent (internal)',
    note: fa ? 'ستون‌های تیک‌خورده هرگز در دانش دستیار خوانده نمی‌شوند.' : 'Ticked columns are never read into the agent’s knowledge.',
    add: fa ? 'افزودن به دستیار' : 'Add to the agent' };

  test(`P69 a CSV upload shows its columns; the ticked ones go into internal_columns and nothing is sent before the button (${lang}, phone width)`, async ({ page }, info) => {
    await page.setViewportSize(PHONE);
    await viewAs(page, 'simple');
    const state = await knowledgeHost(page);
    await page.goto(`/e2e/designer-cards.html?card=knowledge${query}`);
    await page.getByLabel(word.addDocument).setInputFiles(csv('catalog.csv', CATALOG));
    const panel = page.getByRole('group', { name: 'Add this document' });
    const columns = panel.getByRole('group', { name: word.legend });
    await expect(columns.getByRole('checkbox')).toHaveCount(4);
    await expect(columns.getByRole('checkbox', { checked: true })).toHaveCount(0);
    await expect(panel.getByText(word.note, { exact: true })).toBeVisible();
    expect(state.uploads, 'the file is not uploaded before the person chooses').toBe(0);
    expect(state.selections).toEqual([]);
    await columns.getByRole('checkbox', { name: 'cost_price' }).check();
    await columns.getByRole('checkbox', { name: 'supplier' }).check();
    await columns.getByRole('checkbox', { name: 'supplier' }).uncheck();
    await columns.getByRole('checkbox', { name: 'supplier' }).check();
    expect(await noSidewaysScroll(page), 'sideways scroll at phone width').toBe(true);
    await page.screenshot({ path: info.outputPath(`columns-${fa ? 'fa' : 'en'}.png`), fullPage: true });
    if (fa) {
      expect(await page.evaluate(() => document.documentElement.dir)).toBe('rtl');
      const legend = await panel.locator('legend').boundingBox(), card = await page.getByRole('region', { name: 'Documents for your agent' }).boundingBox();
      expect(card!.x + card!.width - (legend!.x + legend!.width), 'the legend starts at the right edge').toBeLessThan(legend!.x - card!.x);
    }
    await panel.getByRole('button', { name: word.add }).click();
    await expect.poll(() => state.selections.length).toBe(1);
    expect(state.selections[0]).toEqual({ path: '/api/knowledge/selections/documents', index: 'client-knowledge', run_id: 'run-2',
      artifact_id: 'c'.repeat(32), internal_columns: ['cost_price', 'supplier'] });
    expect(state.uploads).toBe(1);
    await expect(panel).toHaveCount(0);
    expect(await handOffs(page)).toHaveLength(1);
  });
}

test('P69 a CSV with no column ticked sends no internal_columns, and Cancel leaves nothing behind', async ({ page }) => {
  const state = await knowledgeHost(page);
  await page.goto('/e2e/designer-cards.html?card=knowledge');
  await page.getByLabel('Add a document').setInputFiles(csv('catalog.csv', CATALOG));
  const panel = page.getByRole('group', { name: 'Add this document' });
  await panel.getByRole('button', { name: 'Cancel' }).click();
  await expect(panel).toHaveCount(0);
  expect(state.uploads).toBe(0);
  expect(await handOffs(page)).toEqual([]);
  await page.getByLabel('Add a document').setInputFiles(csv('catalog.csv', CATALOG));
  await panel.getByRole('button', { name: 'Add to the agent' }).click();
  await expect.poll(() => state.selections.length).toBe(1);
  expect(state.selections[0]).toEqual({ path: '/api/knowledge/selections/documents', index: 'client-knowledge', run_id: 'run-2', artifact_id: 'c'.repeat(32) });
});

for (const [lang, query] of [['English', ''], ['Persian', '&lang=fa']] as const) {
  const fa = query !== '';
  const word = { addDocument: fa ? 'یک سند اضافه کنید' : 'Add a document', replace: fa ? 'جایگزین نسخهٔ قبلی شود' : 'Replace the old version',
    both: fa ? 'هر دو بمانند' : 'Keep both', exists: fa ? 'فایلی به نام Menu.pdf از قبل در دانش دستیار هست.' : 'A file called Menu.pdf is already in the agent’s knowledge.' };
  const pdf = { name: 'Menu.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') };

  test(`P70 an upload with the name of a source the agent has offers Replace or Keep both; Replace sets replaces to that source (${lang}, phone width)`, async ({ page }, info) => {
    await page.setViewportSize(PHONE);
    const old = source('1', 'menu.pdf');
    const state = await knowledgeHost(page, [old, source('2', 'other.pdf'), source('3', 'menu.pdf', 'page')]);   // a page of that name is not a file
    await page.goto(`/e2e/designer-cards.html?card=knowledge${query}`);
    await page.getByLabel(word.addDocument).setInputFiles(pdf);
    const panel = page.getByRole('group', { name: 'Add this document' });
    await expect(panel.getByText(word.exists, { exact: true })).toBeVisible();
    await expect(panel.getByRole('button', { name: word.replace, exact: true })).toBeVisible();
    await expect(panel.getByRole('button', { name: word.both, exact: true })).toBeVisible();
    await expect(panel.getByRole('group', { name: fa ? 'از دانش دستیار بیرون بماند (داخلی)' : 'Keep out of the agent (internal)' })).toHaveCount(0);   // not a CSV
    expect(state.uploads).toBe(0);
    expect(await noSidewaysScroll(page), 'sideways scroll at phone width').toBe(true);
    await page.screenshot({ path: info.outputPath(`replace-${fa ? 'fa' : 'en'}.png`), fullPage: true });
    if (fa) {
      const [first, second] = await Promise.all([panel.getByRole('button', { name: word.replace }).boundingBox(), panel.getByRole('button', { name: word.both }).boundingBox()]);
      // by the right edges: the two choices share a row or, with the longer Persian words, wrap into two rows that both start at the right
      expect(first!.x + first!.width, 'the first choice sits at the right in a right-to-left page').toBeGreaterThanOrEqual(second!.x + second!.width - 1);
    }
    await panel.getByRole('button', { name: word.replace, exact: true }).click();
    await expect.poll(() => state.selections.length).toBe(1);
    expect(state.selections[0]).toEqual({ path: '/api/knowledge/selections/documents', index: 'client-knowledge', run_id: 'run-2',
      artifact_id: 'c'.repeat(32), replaces: old.source_id });
  });
}

test('P70 Keep both sends no replaces; two files of the same name offer no Replace; a CSV can both tick columns and replace', async ({ page }) => {
  const one = source('1', 'catalog.csv');
  const state = await knowledgeHost(page, [one]);
  await page.goto('/e2e/designer-cards.html?card=knowledge');
  await page.getByLabel('Add a document').setInputFiles(csv('Catalog.csv', CATALOG));                   // the same name in another case
  const panel = page.getByRole('group', { name: 'Add this document' });
  await panel.getByRole('checkbox', { name: 'cost_price' }).check();
  await panel.getByRole('button', { name: 'Keep both' }).click();
  await expect.poll(() => state.selections.length).toBe(1);
  expect(state.selections[0]).toEqual({ path: '/api/knowledge/selections/documents', index: 'client-knowledge', run_id: 'run-2',
    artifact_id: 'c'.repeat(32), internal_columns: ['cost_price'] });
  await page.getByLabel('Add a document').setInputFiles(csv('catalog.csv', CATALOG));
  await panel.getByRole('checkbox', { name: 'supplier' }).check();
  await panel.getByRole('button', { name: 'Replace the old version' }).click();
  await expect.poll(() => state.selections.length).toBe(2);
  expect(state.selections[1]).toEqual({ path: '/api/knowledge/selections/documents', index: 'client-knowledge', run_id: 'run-2',
    artifact_id: 'c'.repeat(32), internal_columns: ['supplier'], replaces: one.source_id });
  // two sources of one name: the host could not tell which to replace, so only "Add to the agent" is offered
  state.sources = [one, source('2', 'catalog.csv')];
  await page.reload();
  await page.getByLabel('Add a document').setInputFiles(csv('catalog.csv', CATALOG));
  await expect(panel.getByText('2 files called catalog.csv are already in the agent’s knowledge, so it cannot tell which one to replace.', { exact: false })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Replace the old version' })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Add to the agent' }).click();
  await expect.poll(() => state.selections.length).toBe(3);
  expect(state.selections[2]).not.toHaveProperty('replaces');
});

// Issue #80 gap 2: "Keep both" makes a new source id, which a customer agent's committed (live) build does not list, and a knowledge
// load never adds a source the build does not list. On a live customer agent the choice says so instead of promising a refresh, on
// the cards that offer it, and the card says the same for a file that needs no choice.
const KEY = 'gl0123456789abcdef012345';
const liveView = (over: Record<string, unknown> = {}) => ({ configured: true, status: 'live', step: null, reason: null, deployer_running: true,
  version: { name: 'orders', version: 'v1', spec_hash: 'a'.repeat(64) }, current: true, audience: 'customer', chat_url: 'http://127.0.0.1:18470/chat',
  api_url: null, public_key: KEY, snippet: null, allowed_origins: [], signed_identity: false, local: false, knowledge_chunks: 3,
  can_stop: true, can_start: false, can_refresh: true, refresh: null, ...over });
const serveLive = (page: Page, view: Record<string, unknown>) => page.route('**/api/workspaces/ws1/designer/live**', route => route.fulfill({ json: view }));

for (const [lang, query] of [['English', ''], ['Persian', '&lang=fa']] as const) {
  const fa = query !== '';
  for (const theme of ['light', 'dark'] as const) {
    test(`gap 2: on a live customer agent Keep both says it waits for the next version and Replace points to Refresh knowledge (${lang}, ${theme}, phone width)`, async ({ page }, info) => {
      await page.setViewportSize(PHONE);
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
      const old = source('1', 'menu.pdf');
      const state = await knowledgeHost(page, [old]);
      await serveLive(page, liveView());
      await page.goto(`/e2e/designer-cards.html?card=knowledge${query}`);
      await page.locator('html').evaluate((element, value) => element.setAttribute('data-theme', value), theme);
      await expect(page.getByText(fa ? 'فایلی که اکنون اضافه می‌کنید' : 'a file you add now is read after you build a new version', { exact: false })).toBeVisible();   // the card's own note
      await page.getByLabel(fa ? 'یک سند اضافه کنید' : 'Add a document').setInputFiles({ name: 'Menu.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') });
      const panel = page.getByRole('group', { name: 'Add this document' });
      const both = panel.getByRole('button', { name: fa ? 'هر دو بمانند (برای نسخهٔ بعدی)' : 'Keep both, for the next version', exact: true });
      await expect(both).toBeVisible();
      await expect(panel.getByRole('button', { name: fa ? 'هر دو بمانند' : 'Keep both', exact: true })).toHaveCount(0);
      await expect(panel.getByText(fa ? 'دکمهٔ «تازه‌سازی دانش»' : 'press Refresh knowledge', { exact: false })).toBeVisible();
      await expect(panel.getByText(fa ? 'خوانده‌شده نشان داده شود' : 'wait until the document shows as read', { exact: false })).toBeVisible();
      await expect(panel.getByText(fa ? 'تا زمانی که نسخهٔ تازه‌ای بسازید و زنده کنید' : 'until you build a new version and put it live', { exact: false })).toBeVisible();
      await expect(both).toHaveAccessibleDescription(/./);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'sideways scroll at phone width').toBe(true);
      await page.screenshot({ path: info.outputPath(`live-keep-both-${fa ? 'fa' : 'en'}-${theme}.png`), fullPage: true });
      await both.click();                                    // the choice itself is unchanged: a new source, no replaces
      await expect.poll(() => state.selections.length).toBe(1);
      expect(state.selections[0]).toEqual({ path: '/api/knowledge/selections/documents', index: 'client-knowledge', run_id: 'run-2', artifact_id: 'c'.repeat(32) });
    });
  }
}

test('gap 2: the note matches the card: no Refresh sentence when a newer build is the target; a CSV, two same-named files and a new PDF are not told about Keep both', async ({ page }) => {
  const pdf = (name: string) => ({ name, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') });
  const state = await knowledgeHost(page, [source('1', 'menu.pdf')]);
  await serveLive(page, liveView({ can_refresh: false }));          // the live version is not the committed build: no Refresh button exists
  await page.goto('/e2e/designer-cards.html?card=knowledge');
  const panel = page.getByRole('group', { name: 'Add this document' });
  await expect(page.getByText('a file you add now is read after you build a new version', { exact: false })).toBeVisible();
  await expect(page.getByText('press Refresh knowledge', { exact: false })).toHaveCount(0);
  await page.getByLabel('Add a document').setInputFiles(pdf('menu.pdf'));
  await expect(panel.getByText('Replace the old version updates that document; the live agent reads the new text when you put the next version live.')).toBeVisible();
  await expect(panel.getByText('press Refresh knowledge', { exact: false })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Cancel' }).click();
  // a CSV whose name matches nothing, and two sources of one name: only "Add to the agent" is offered, so no Keep both text
  state.sources = [source('1', 'catalog.csv'), source('2', 'catalog.csv')];
  await page.reload();
  await page.getByLabel('Add a document').setInputFiles(csv('catalog.csv', CATALOG));
  await expect(panel.getByRole('button', { name: 'Add to the agent' })).toBeVisible();
  await expect(panel.getByText('This file is added to the agent’s knowledge, but the live agent does not read it until you build a new version and put it live.', { exact: false })).toBeVisible();
  await expect(panel.getByText('Keep both adds', { exact: false })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: /Keep both/ })).toHaveCount(0);
  // a brand-new PDF needs no choice: the card itself carries the note above the file picker
  state.sources = [];
  await page.reload();
  await expect(page.getByText('a file you add now is read after you build a new version and put it live', { exact: false })).toBeVisible();
  await page.getByLabel('Add a document').setInputFiles(pdf('new.pdf'));
  await expect.poll(() => state.selections.length).toBe(1);
});

test('gap 2: while a refresh is in flight or failed the Replace sentence still points to Refresh knowledge (the live version is the current build)', async ({ page }) => {
  await knowledgeHost(page, [source('1', 'menu.pdf')]);
  await serveLive(page, liveView({ can_refresh: false, refresh: 'running', status: 'starting' }));
  await page.goto('/e2e/designer-cards.html?card=knowledge');
  await page.getByLabel('Add a document').setInputFiles({ name: 'menu.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') });
  const panel = page.getByRole('group', { name: 'Add this document' });
  await expect(panel.getByText('press Refresh knowledge', { exact: false })).toBeVisible();
  await expect(panel.getByText('when you put the next version live', { exact: false })).toHaveCount(0);
});

test('N6: removing a source on a live customer agent says the live agent keeps reading it until a new version is live; otherwise the plain text', async ({ page }) => {
  await knowledgeHost(page, [source('1', 'menu.pdf')]);
  await serveLive(page, liveView());
  await page.goto('/e2e/designer-cards.html?card=knowledge');
  await page.getByRole('button', { name: 'Remove from the agent' }).click();
  const confirm = page.getByRole('group', { name: 'Confirm removal' });
  await expect(confirm).toContainText('it keeps reading it until you put a new version live');
  await expect(confirm).not.toContainText('deleted from what the agent knows');
  await page.unroute('**/api/workspaces/ws1/designer/live**');
  await serveLive(page, liveView({ status: 'stopped', can_stop: false, can_start: true, can_refresh: false }));
  await page.reload();
  await page.getByRole('button', { name: 'Remove from the agent' }).click();
  await expect(page.getByRole('group', { name: 'Confirm removal' })).toContainText('Its text is deleted from what the agent knows.');
});

test('gap 2: an agent that is not live, an internal one and a host with no live view keep the plain Keep both with no note', async ({ page }) => {
  const state = await knowledgeHost(page, [source('1', 'menu.pdf')]);
  const pdf = { name: 'menu.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') };
  for (const view of [liveView({ status: 'stopped', can_stop: false, can_start: true, can_refresh: false }), liveView({ audience: 'internal' }), liveView({ configured: false, status: 'off' })]) {
    await page.unroute('**/api/workspaces/ws1/designer/live**').catch(() => undefined);
    await serveLive(page, view);
    await page.goto('/e2e/designer-cards.html?card=knowledge');
    await page.getByLabel('Add a document').setInputFiles(pdf);
    const panel = page.getByRole('group', { name: 'Add this document' });
    await expect(panel.getByRole('button', { name: 'Keep both', exact: true })).toBeVisible();
    await expect(page.getByText('Refresh knowledge', { exact: false })).toHaveCount(0);
    await expect(page.getByText('next version', { exact: false })).toHaveCount(0);
  }
  await page.unroute('**/api/workspaces/ws1/designer/live**');
  await page.route('**/api/workspaces/ws1/designer/live**', route => route.fulfill({ status: 404, json: { detail: 'x' } }));
  await page.goto('/e2e/designer-cards.html?card=knowledge');
  await page.getByLabel('Add a document').setInputFiles(pdf);
  await expect(page.getByRole('group', { name: 'Add this document' }).getByRole('button', { name: 'Keep both', exact: true })).toBeVisible();
  expect(state.selections).toEqual([]);
});

test('P70 a refused replacement says so in plain words and keeps the choice on screen', async ({ page }) => {
  const state = await knowledgeHost(page, [source('1', 'menu.pdf')]);
  state.refuse = 403;
  await page.goto('/e2e/designer-cards.html?card=knowledge');
  await page.getByLabel('Add a document').setInputFiles({ name: 'menu.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') });
  const panel = page.getByRole('group', { name: 'Add this document' });
  await panel.getByRole('button', { name: 'Replace the old version' }).click();
  await expect(page.getByRole('alert')).toContainText('That choice was refused. The file may have changed or already be gone');
  await expect(panel).toBeVisible();
});

for (const [lang, query] of [['English', ''], ['Persian', '&lang=fa']] as const) {
  const fa = query !== '';
  const word = { remove: fa ? 'حذف از دستیار' : 'Remove from the agent', yes: fa ? 'بله، حذف شود' : 'Yes, remove it', keep: fa ? 'بماند' : 'Keep it',
    confirm: fa ? 'Menu.pdf از دستیار حذف شود؟ متن آن از دانش دستیار پاک می‌شود. بعداً می‌توانید دوباره آن را اضافه کنید.'
      : 'Remove Menu.pdf from the agent? Its text is deleted from what the agent knows. You can add it again later.',
    asked: fa ? 'از طراح شما خواسته شد آن را حذف کند. پس از انجام، از این فهرست بیرون می‌رود.' : 'Asked your designer to remove it. It leaves this list when that is done.' };

  test(`P70 Remove from the agent confirms first, then asks the host for the removal of exactly that source (${lang}, phone width)`, async ({ page }, info) => {
    await page.setViewportSize(PHONE);
    const menu = source('1', 'Menu.pdf'), hours = source('2', 'https://cafe.example/hours', 'page');
    const state = await knowledgeHost(page, [menu, hours]);
    await page.goto(`/e2e/designer-cards.html?card=knowledge${query}`);
    const list = page.getByRole('region', { name: 'What your agent has read' });
    await expect(list.getByRole('listitem')).toHaveCount(2);
    await expect(list.getByRole('button', { name: word.remove })).toHaveCount(2);
    expect(await noSidewaysScroll(page), 'sideways scroll at phone width').toBe(true);
    // Pressing it only asks: nothing is sent, nothing is handed to the designer.
    const row = list.getByRole('listitem').filter({ hasText: 'Menu.pdf' });
    await row.getByRole('button', { name: word.remove }).click();
    await expect(row.getByText(word.confirm, { exact: true })).toBeVisible();
    expect(state.selections).toEqual([]);
    expect(await handOffs(page)).toEqual([]);
    expect(await noSidewaysScroll(page)).toBe(true);
    await page.screenshot({ path: info.outputPath(`remove-${fa ? 'fa' : 'en'}.png`), fullPage: true });
    if (fa) {
      const [yes, keep] = await Promise.all([row.getByRole('button', { name: word.yes }).boundingBox(), row.getByRole('button', { name: word.keep }).boundingBox()]);
      expect(yes!.x, 'the first choice sits at the right in a right-to-left page').toBeGreaterThan(keep!.x);
    }
    await row.getByRole('button', { name: word.keep }).click();                                  // keeping it sends nothing either
    await expect(row.getByRole('button', { name: word.remove })).toBeVisible();
    expect(state.selections).toEqual([]);
    await row.getByRole('button', { name: word.remove }).click();
    await row.getByRole('button', { name: word.yes }).click();
    await expect.poll(() => state.selections.length).toBe(1);
    expect(state.selections[0]).toEqual({ path: '/api/knowledge/selections/removals', index: 'client-knowledge', run_id: 'run-2', source: menu.source_id });
    const asked = await handOffs(page);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('Menu.pdf');
    expect(asked[0]).not.toMatch(/get_page_selection|ingest_|remove_source/);   // the client's own words: no internal tool names
    if (fa) expect(asked[0]).toBe('من حذف Menu.pdf از دانش دستیارم را تأیید کردم. لطفاً آن را حذف کنید.');
    else expect(asked[0]).toBe('I confirmed removing Menu.pdf from my agent’s knowledge. Please remove it.');
    await expect(row.getByText(word.asked, { exact: true })).toBeVisible();
    await expect(row.getByRole('button')).toHaveCount(0);                                         // no second request while it is waiting
    // The designer finishes: the list refreshes by itself and the line is gone; the other one stays.
    state.sources = [hours];
    await expect(list.getByRole('listitem')).toHaveCount(1, { timeout: 8000 });
    await expect(list.getByRole('listitem')).toContainText('https://cafe.example/hours');
    expect(state.selections).toHaveLength(1);
  });
}

test('P70 a refused removal says so, the line stays, and a busy designer refuses the hand-off before anything is selected', async ({ page }) => {
  const state = await knowledgeHost(page, [source('1', 'Menu.pdf')]);
  state.refuse = 403;
  await page.goto('/e2e/designer-cards.html?card=knowledge');
  const list = page.getByRole('region', { name: 'What your agent has read' });
  await list.getByRole('button', { name: 'Remove from the agent' }).click();
  await list.getByRole('button', { name: 'Yes, remove it' }).click();
  await expect(page.getByRole('alert')).toContainText('That choice was refused. The file may have changed or already be gone');
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list.getByRole('button', { name: 'Remove from the agent' })).toBeVisible();      // it may be asked again
  state.refuse = 0;
  state.selections.length = 0;
  await page.evaluate(() => { (window as unknown as { refuseHandOff: boolean }).refuseHandOff = true; });
  await list.getByRole('button', { name: 'Remove from the agent' }).click();
  await list.getByRole('button', { name: 'Yes, remove it' }).click();
  await expect(page.getByRole('alert')).toContainText('Your designer is busy');
  expect(state.selections).toEqual([]);
});

test('P70 an agent that has read nothing lists nothing to remove', async ({ page }) => {
  await knowledgeHost(page, []);
  await page.goto('/e2e/designer-cards.html?card=knowledge');
  await expect(page.getByRole('region', { name: 'Documents for your agent' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'What your agent has read' })).toHaveCount(0);
});

// Every code the host writes into a skipped source, with its plain sentence in both languages.
const skips: ReadonlyArray<readonly [string, Record<string, unknown>, string, string]> = [
  ['unchanged', {}, 'Nothing new: this is already in the agent’s knowledge.', 'چیز تازه‌ای نبود: این مورد از قبل در دانش دستیار هست.'],
  ['too-long-for-embedding-window', {}, 'A part of it is too long for the agent to read in. Split it into smaller pieces and add them again.',
    'بخشی از آن برای خواندن توسط دستیار بیش از حد طولانی است. آن را به قطعه‌های کوچک‌تر تقسیم کنید و دوباره اضافه کنید.'],
  ['embedding-count-mismatch', {}, 'The agent could not finish reading it. Try adding it again.', 'دستیار نتوانست خواندن آن را تمام کند. دوباره آن را اضافه کنید.'],
  ['renderer-unavailable', {}, 'This page needs a browser to show its text, and it could not be read that way here.',
    'برای نمایش متن این صفحه به مرورگر نیاز است و اینجا نشد آن را این‌گونه خواند.'],
  ['RendererUnavailable', {}, 'This page needs a browser to show its text, and it could not be read that way here.',
    'برای نمایش متن این صفحه به مرورگر نیاز است و اینجا نشد آن را این‌گونه خواند.'],
  ['internal-column-not-found', { columns: ['cost_price', 'قیمت خرید'] }, 'A column you marked internal is not in the file: cost_price, قیمت خرید. Nothing was read in. Check the names and add the file again.',
    'ستونی که آن را داخلی علامت زده‌اید در فایل نیست: cost_price, قیمت خرید. چیزی خوانده نشد. نام‌ها را بررسی کنید و فایل را دوباره اضافه کنید.'],
  ['internal-columns-need-csv', {}, 'Columns can only be kept out of a CSV file, so this file was not read in. Add it again without ticking any columns.',
    'ستون‌ها را فقط از فایل CSV می‌توان بیرون نگه داشت، پس این فایل خوانده نشد. آن را بدون تیک زدن ستونی دوباره اضافه کنید.'],
  ['internal-columns-misaligned', {}, 'Some rows of this CSV have more cells than its header row, so the columns could not be told apart and nothing was read in. Fix the file and add it again.',
    'در این فایل CSV بعضی ردیف‌ها خانه‌های بیشتری از ردیف سرستون‌ها دارند، پس ستون‌ها قابل تشخیص نبودند و چیزی خوانده نشد. فایل را اصلاح کنید و دوباره اضافه کنید.'],
  ['WebRequestRefused', {}, 'This page could not be opened, or it is not one the agent is allowed to read.',
    'این صفحه باز نشد، یا صفحه‌ای نیست که دستیار اجازهٔ خواندن آن را داشته باشد.'],
  ['AttachmentConversionError', {}, 'This file could not be turned into text. It may be empty, protected by a password or damaged.',
    'این فایل را نمی‌شد به متن تبدیل کرد. شاید خالی باشد، رمز داشته باشد یا آسیب دیده باشد.'],
  ['GuardViolation', {}, 'The reading was stopped before it got to this one. Try again.', 'خواندن پیش از رسیدن به این مورد متوقف شد. دوباره تلاش کنید.'],
  ['SomeFutureError', {}, 'This could not be read. Try again.', 'خواندن این مورد ممکن نشد. دوباره تلاش کنید.'],
  // the fixed codes of what the engine saw
  ["robots", {}, "The site asks programs like ours not to read this page, so it was left out.",
    "این سایت از برنامه‌هایی مثل ما خواسته این صفحه را نخوانند، پس کنار گذاشته شد."],
  ["blocked", {}, "The site refused to show this page to the agent’s reader.",
    "سایت اجازه نداد خوانندهٔ دستیار این صفحه را ببیند."],
  ["not-found", {}, "This page is no longer on the site: its address answers “not found”.",
    "این صفحه دیگر در سایت نیست: نشانی آن پاسخ «پیدا نشد» می‌دهد."],
  ["unavailable", {}, "The site did not send this page back. Try again later.",
    "سایت این صفحه را برنگرداند. بعداً دوباره تلاش کنید."],
  ["redirected", {}, "This address sends readers on to a page you did not choose, so it was left out.",
    "این نشانی خواننده را به صفحهٔ دیگری می‌فرستد که شما انتخاب نکرده‌اید، پس کنار گذاشته شد."],
  ["binary", {}, "This is not text (for example a picture or a download), so it could not be read.",
    "این مورد متن نیست (مثلاً تصویر یا فایل دانلودی)، پس خوانده نشد."],
  ["blank", {}, "There is no text in it to read, so nothing was added.",
    "متنی برای خواندن در آن نیست، پس چیزی اضافه نشد."],
  ["scanned-no-text", {}, "This file is a scan: its pages are pictures with no text in them, so nothing could be read from it yet.",
    "این فایل اسکن است: صفحه‌هایش تصویرند و متنی در آن‌ها نیست، پس هنوز چیزی از آن خوانده نشده."],
  ["unsupported-format", {}, "This kind of file cannot be read. Use PDF, Word (.docx), CSV, Markdown or plain text.",
    "این نوع فایل خوانده نمی‌شود. از PDF، Word (.docx)، CSV، Markdown یا متن ساده استفاده کنید."],  // the reading's cap of pages sent to the browser service
  ["render-limit", {}, "This page needs a browser to show its text, and this reading already sent as many pages as it may to the browser service. Choose it again in a new reading.",
    "برای نمایش متن این صفحه به مرورگر نیاز است و این خواندن به سقف صفحه‌هایی رسیده که می‌تواند به سرویس مرورگر بفرستد. آن را در خواندن تازه‌ای دوباره انتخاب کنید."],
];

// a reading that sent pages to the browser service (WaterCrawl, a paid call each) says how many, in Simple view too; one that
// sent none says nothing about it.
for (const [lang, query] of [['English', ''], ['Persian', '&lang=fa']] as const) {
  const fa = query !== '';
  test(` a reading says how many pages went to the paid browser service (${lang}, phone width)`, async ({ page }, info) => {
    await page.setViewportSize(PHONE);
    await viewAs(page, 'simple');
    await knowledgeHost(page, [], [job({ job_id: 'j-rendered', pages_read: 3, cost: { amount: 2, currency: 'USD', usage_complete: true, rendered_pages: 3 } }),
      job({ job_id: 'j-plain', pages_read: 2 })]);
    await page.goto(`/e2e/designer-cards.html?card=knowledge${query}`);
    const cards = page.getByRole('region', { name: 'Knowledge read so far' });
    const line = fa ? '۳ به سرویس مرورگر فرستاده شد (هر کدام یک درخواست پولی)' : '3 sent to a browser service (a paid call each)';
    await expect(cards.getByText(line)).toHaveCount(1);
    expect(await cards.innerText()).not.toContain('rendered_pages');
    expect(await noSidewaysScroll(page), 'sideways scroll at phone width').toBe(true);
    await page.screenshot({ path: info.outputPath(`rendered-${fa ? 'fa' : 'en'}.png`), fullPage: true });
  });
}

for (const [lang, query] of [['English', ''], ['Persian', '&lang=fa']] as const) {
  const fa = query !== '';
  test(`P70 skipped sources read as plain sentences and Simple view never shows a raw code (${lang}, phone width)`, async ({ page }, info) => {
    await page.setViewportSize(PHONE);
    await viewAs(page, 'simple');
    await knowledgeHost(page, [], [job({ state: 'partial', pages_skipped: skips.map(([code, extra], at) => ({ source: `src-${at}`, reason: code, ...extra })) })]);
    await page.goto(`/e2e/designer-cards.html?card=knowledge${query}`);
    const cards = page.getByRole('region', { name: 'Knowledge read so far' });
    const why = cards.getByRole('list', { name: 'Why some were skipped' });
    // the two renderer codes share one sentence: one line, not two
    await expect(why.getByRole('listitem')).toHaveCount(skips.length - 1);
    for (const [, , english, persian] of skips) await expect(why.getByText(fa ? persian : english, { exact: true }).first()).toBeVisible();
    const text = (await cards.innerText());
    for (const [code] of skips) expect(text, `the raw code ${code} is not shown in Simple view`).not.toContain(code);
    expect(text).not.toMatch(/embedding-window|GuardViolation|WebRequestRefused|scanned-no-text|not-found/);
    if (fa) expect(text).not.toContain('could not be read');
    expect(await noSidewaysScroll(page), 'sideways scroll at phone width').toBe(true);
    const box = await cards.boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(PHONE.width + 0.5);
    await page.screenshot({ path: info.outputPath(`skips-${fa ? 'fa' : 'en'}.png`), fullPage: true });
  });
}

// a source the engine found no text in is never shown as read, and its OCR state is said in plain words.
for (const [lang, query] of [['English', ''], ['Persian', '&lang=fa']] as const) {
  const fa = query !== '';
  test(` a scanned file with no text says so in the list, with its OCR state (${lang}, phone width)`, async ({ page }, info) => {
    await page.setViewportSize(PHONE);
    await viewAs(page, 'simple');
    await knowledgeHost(page, [{ ...source('d', 'scan.pdf'), ready: false, ocr: 'off' }, { ...source('e', 'report.pdf'), ready: true, ocr: 'waiting' },
      source('f', 'menu.pdf')], [job({ state: 'failed', pages_read: 0, pages_skipped: [{ source: 'scan.pdf', reason: 'scanned-no-text' }] })]);
    await page.goto(`/e2e/designer-cards.html?card=knowledge${query}`);
    const list = page.getByRole('region', { name: 'What your agent has read' });
    const scan = list.getByRole('listitem').filter({ hasText: 'scan.pdf' });
    await expect(scan.getByText(fa ? "هنوز متنی از این فایل خوانده نشده، پس دستیار شما نمی‌تواند از آن استفاده کند." : "No text has been read from this file yet, so your agent cannot use it.")).toBeVisible();
    await expect(scan.getByText(fa ? "خواندن صفحه‌های اسکن‌شده اینجا روشن نیست، پس صفحه‌های اسکن‌شدهٔ آن خوانده نمی‌شوند." : "Reading scanned pages is not turned on here, so its scanned pages are not read.")).toBeVisible();
    const report = list.getByRole('listitem').filter({ hasText: 'report.pdf' });
    await expect(report.getByRole('status')).toHaveText(fa ? "صفحه‌های اسکن‌شدهٔ آن دارند به‌صورت تصویر خوانده می‌شوند. چند دقیقه طول می‌کشد." : "Its scanned pages are being read as pictures. This can take a few minutes.");
    await expect(report.getByText(fa ? "هنوز متنی از این فایل خوانده نشده، پس دستیار شما نمی‌تواند از آن استفاده کند." : "No text has been read from this file yet, so your agent cannot use it.")).toHaveCount(0);
    const menu = list.getByRole('listitem').filter({ hasText: 'menu.pdf' });
    await expect(menu.locator('.knowledge-source-summary-note')).toHaveCount(0);
    expect(await noSidewaysScroll(page), 'sideways scroll at phone width').toBe(true);
    await page.screenshot({ path: info.outputPath(`no-text-${fa ? 'fa' : 'en'}.png`), fullPage: true });
  });
}

test('P70 Advanced view shows the engine’s code beside its sentence; the sentence is still there', async ({ page }) => {
  await viewAs(page, 'advanced');
  await knowledgeHost(page, [], [job({ state: 'partial', pages_skipped: [{ source: 'x', reason: 'too-long-for-embedding-window' }, { source: 'y', reason: 'embedding-count-mismatch' }] })]);
  await page.goto('/e2e/designer-cards.html?card=knowledge');
  const why = page.getByRole('region', { name: 'Knowledge read so far' }).getByRole('list', { name: 'Why some were skipped' });
  await expect(why.getByRole('listitem').first()).toContainText('A part of it is too long for the agent to read in.');
  await expect(why.getByRole('listitem').first()).toContainText('(too-long-for-embedding-window)');
  await expect(why.getByRole('listitem').nth(1)).toContainText('(embedding-count-mismatch)');
});

// --- several documents at once (owner 2026-11-03: eight PDF and DOCX files, easily) --------------------------------------------------

/** The host with an attachment limit and per-file artifacts (the name's hex is the ref), optionally holding the n-th upload until released. */
async function manyHost(page: Page, limit = 8, hold?: { at: number }) {
  const state = await knowledgeHost(page);
  // Every selection waits until `wanted` of them have arrived: sent one after the other, they would never all arrive and the run would stall.
  const together = { wanted: 0, seen: 0, open: undefined as undefined | (() => void), done: undefined as undefined | Promise<void> };
  await page.route('**/api/knowledge/selections/documents', async route => {
    together.seen += 1;
    if (together.wanted > 0) { if (together.seen >= together.wanted) together.open?.(); await together.done; }
    return route.fallback();
  });
  const uploads: string[] = [];
  let release: (() => void) | undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/attachments/limits', route => route.fulfill({ json: { max_files: limit, max_file_bytes: 25 * 1024 * 1024 } }));
  await page.route('**/api/sessions/brain%3Aws1/attachments', async route => {
    const names = [...(route.request().postDataBuffer()?.toString('latin1') || '').matchAll(/filename="([^"]+)"/g)].map(match => match[1]);
    uploads.push(...names);
    if (hold && uploads.length === hold.at) await gate;
    return route.fulfill({ status: 201, json: names.map(name => ({ artifact_ref: Buffer.from(name).toString('hex').padStart(32, '0').slice(-32), name, tokens: 10 })) });
  });
  return { ...state, uploads, release: () => release?.(),
    parallel: (wanted: number) => { together.wanted = wanted; together.done = new Promise<void>(resolve => { together.open = resolve; }); } };
}
/** The card with the caller's limit already read (the page asks for it when the card mounts). */
async function openCard(page: Page) {
  const limits = page.waitForResponse('**/api/attachments/limits');
  await page.goto('/e2e/designer-cards.html?card=knowledge');
  await limits;
  await expect(page.getByLabel('Add a document')).toBeVisible();
}
const doc = (name: string, type = 'application/pdf') => ({ name, mimeType: type, buffer: Buffer.from(`Document ${name}`) });
const eight = Array.from({ length: 8 }, (_, i) => doc(`contract-${i + 1}.pdf`));
const refOf = (name: string) => Buffer.from(name).toString('hex').padStart(32, '0').slice(-32);

test('eight documents at once: uploaded in turn with progress, ONE hand-off with the plural sentence, one selection each for that run', async ({ page }, info) => {
  const host = await manyHost(page, 8, { at: 3 });
  host.parallel(8);   // the eight selections must be in flight together
  await openCard(page);
  await page.getByLabel('Add a document').setInputFiles(eight);
  await expect(page.getByRole('status').filter({ hasText: 'Uploading 3 of 8' })).toBeVisible();
  expect(host.selections, 'nothing is selected before every file is up').toEqual([]);
  expect(await handOffs(page)).toEqual([]);
  if (process.env.KSHOTS_DIR) for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.locator('html').evaluate((element, value) => element.setAttribute('data-theme', value), theme);
    await page.screenshot({ path: `${process.env.KSHOTS_DIR}/documents-8-uploading-${theme}.png`, fullPage: true });
  }
  host.release();
  await expect.poll(() => host.selections.length).toBe(8);
  expect(host.uploads).toEqual(eight.map(file => file.name));
  expect(await handOffs(page)).toEqual(['I uploaded 8 documents for my agent. Please read them.']);
  expect(host.selections.map(row => [row.path, row.run_id, row.artifact_id])).toEqual(
    eight.map(file => ['/api/knowledge/selections/documents', 'run-2', refOf(file.name)]));
  await expect(page.getByRole('status')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  void info;
});

test('one document keeps the singular hand-off sentence', async ({ page }) => {
  const host = await manyHost(page);
  await openCard(page);
  await page.getByLabel('Add a document').setInputFiles(doc('menu.pdf'));
  await expect.poll(() => host.selections.length).toBe(1);
  expect(await handOffs(page)).toEqual(['I uploaded a document for my agent. Please read it.']);
});

test('more files than the caller\'s limit are refused with that number and nothing is uploaded', async ({ page }) => {
  const host = await manyHost(page, 4);
  await openCard(page);
  await page.getByLabel('Add a document').setInputFiles(eight.slice(0, 5));
  await expect(page.getByRole('alert')).toHaveText('Attach at most 4 files per message.');
  expect(host.uploads).toEqual([]); expect(host.selections).toEqual([]); expect(await handOffs(page)).toEqual([]);
});

test('files that cannot be added are each named and the others still go together', async ({ page }) => {
  const host = await manyHost(page);
  await openCard(page);
  await page.getByLabel('Add a document').setInputFiles([doc('a.pdf'), doc('photo.png', 'image/png'), doc('b.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'), doc('setup.exe', 'application/octet-stream')]);
  await expect.poll(() => host.selections.length).toBe(2);
  expect(host.uploads).toEqual(['a.pdf', 'b.docx']);
  expect(await handOffs(page)).toEqual(['I uploaded 2 documents for my agent. Please read them.']);
  const failed = page.getByRole('list', { name: 'Files not added' });
  await expect(failed.getByRole('listitem')).toHaveCount(2);
  await expect(failed).toContainText('photo.png: Use a txt, md, csv, PDF or DOCX file of at most 25 MiB.');
  await expect(failed).toContainText('setup.exe: Use a txt, md, csv, PDF or DOCX file of at most 25 MiB.');
});

test('a file the host refuses is named while the others are still selected, and the hand-off is made once', async ({ page }) => {
  const host = await manyHost(page);
  await page.route('**/api/sessions/brain%3Aws1/attachments', route => {
    const body = route.request().postDataBuffer()?.toString('latin1') || '';
    return body.includes('scan.pdf') ? route.fulfill({ status: 422, json: { detail: "PDF contains no extractable text and is probably scanned. This version can't read it." } })
      : route.fallback();
  });
  await openCard(page);
  await page.getByLabel('Add a document').setInputFiles([doc('a.pdf'), doc('scan.pdf'), doc('c.pdf')]);
  await expect.poll(() => host.selections.length).toBe(2);
  expect((await handOffs(page)).length).toBe(1);
  await expect(page.getByRole('list', { name: 'Files not added' })).toContainText("scan.pdf: PDF contains no extractable text and is probably scanned. This version can't read it.");
});

test('a CSV with columns waits for its own choice while the plain files go together first', async ({ page }) => {
  const host = await manyHost(page);
  await openCard(page);
  await page.getByLabel('Add a document').setInputFiles([doc('a.pdf'), csv('catalog.csv', CATALOG), doc('b.pdf')]);
  await expect.poll(() => host.selections.length).toBe(2);
  expect(await handOffs(page)).toEqual(['I uploaded 2 documents for my agent. Please read them.']);
  const panel = page.getByRole('group', { name: 'Add this document' });
  await expect(panel.getByRole('checkbox')).toHaveCount(4);
  await panel.getByRole('checkbox', { name: 'cost_price' }).check();
  await panel.getByRole('button', { name: 'Add to the agent' }).click();
  await expect.poll(() => host.selections.length).toBe(3);
  expect(host.selections[2]).toMatchObject({ artifact_id: refOf('catalog.csv'), internal_columns: ['cost_price'] });
  expect((await handOffs(page)).length).toBe(2);
});

test('a designer that is still working: nothing is uploaded, and the person is told to add the documents when it has finished', async ({ page }) => {
  const host = await manyHost(page);
  await openCard(page);
  await page.evaluate(() => { (window as unknown as { designerBusy: boolean }).designerBusy = true; });
  await page.getByLabel('Add a document').setInputFiles(eight);
  await expect(page.getByRole('alert')).toHaveText('The designer is still working; add the documents when it has finished.');
  await page.waitForTimeout(400);
  expect(host.uploads, 'no upload for a hand-off that would be refused').toEqual([]);
  expect(host.selections).toEqual([]); expect(await handOffs(page)).toEqual([]);
  await page.evaluate(() => { (window as unknown as { designerBusy: boolean }).designerBusy = false; });
  await page.getByLabel('Add a document').setInputFiles(eight.slice(0, 2));
  await expect.poll(() => host.selections.length).toBe(2);
});

test('a CSV confirmed while the designer is working uploads nothing and stays waiting for the person', async ({ page }) => {
  const host = await manyHost(page);
  await openCard(page);
  await page.getByLabel('Add a document').setInputFiles([doc('a.pdf'), csv('catalog.csv', CATALOG), doc('b.pdf')]);
  await expect.poll(() => host.selections.length).toBe(2);   // the plain files went and started the designer
  const panel = page.getByRole('group', { name: 'Add this document' });
  await expect(panel).toBeVisible();
  await page.evaluate(() => { (window as unknown as { designerBusy: boolean }).designerBusy = true; });
  await panel.getByRole('button', { name: 'Add to the agent' }).click();
  await expect(page.getByRole('alert')).toHaveText('The designer is still working; add the documents when it has finished.');
  expect(host.uploads, 'the CSV was not uploaded for a hand-off that would be refused').toEqual(['a.pdf', 'b.pdf']);
  await expect(panel).toBeVisible();
  await page.evaluate(() => { (window as unknown as { designerBusy: boolean }).designerBusy = false; });
  await panel.getByRole('button', { name: 'Add to the agent' }).click();
  await expect.poll(() => host.selections.length).toBe(3);
  expect(host.uploads).toEqual(['a.pdf', 'b.pdf', 'catalog.csv']);
});

//  / a source opens to the text the agent reads, section by section; the person corrects one section and the whole text
// goes up as a text file with one selection that replaces exactly that source (correction: true). A table can be read, not corrected.
const SHOTS = `${process.env.HOME}/agentogami-temp/review-fixes/shots/feature-knowledge-text-view-correct`;
const readable = (id: string, name: string, over: Record<string, unknown> = {}) => ({ ...source(id, name), index: 'client-knowledge', ...over });
const SECTIONS = [
  { heading: 'guide.pdf › Hours · p. 1', text: '## Hours\nWe open at nine every morning.', page_from: 1, page_to: 1, ocr_quality: null },
  { heading: 'guide.pdf › Returns · p. 2', text: '## Returns\nThirty days, with the receipt.', page_from: 2, page_to: 2, ocr_quality: 0.91 },
];
async function textHost(page: Page, sections = SECTIONS, over: Record<string, unknown> = {}) {
  const asked: string[] = [];
  const bodies: string[] = [];
  await page.route('**/api/workspaces/ws1/designer/knowledge/sources/*/text?**', route => {
    const url = new URL(route.request().url());
    asked.push(url.search);
    const offset = Number(url.searchParams.get('offset')), limit = Number(url.searchParams.get('limit'));
    return route.fulfill({ json: { source_id: decodeURIComponent(url.pathname.split('/').at(-2)!), kind: 'document', source: 'guide.pdf',
      index: 'client-knowledge', ready: true, ocr: null, coverage_note: null, correctable: true, corrected_at: null, total: sections.length,
      offset, sections: sections.slice(offset, offset + limit), ...over } });
  });
  page.on('request', request => { if (request.url().includes('/attachments') && request.method() === 'POST') bodies.push(request.postData() ?? ''); });
  return { asked, bodies };
}

for (const [lang, query, width] of [['en', '', 1280], ['fa', '&lang=fa', 1280], ['en', '', 390]] as const) {
  const fa = lang === 'fa';
  const word = { show: fa ? 'ببینید دستیار چه می‌خواند' : 'See what your agent reads', correct: fa ? 'اصلاح بخش ۱' : 'Correct section 1',
    edit: fa ? 'متن اصلاح‌شده' : 'Corrected text', save: fa ? 'ذخیره اصلاح' : 'Save correction',
    ocr: fa ? 'خوانده‌شده از تصویر اسکن · بررسی واژه‌ها ۹۱٪' : 'Read from a scan · word check 91%' };
  test(` a source opens to its text by section;  a corrected section replaces the source as typed (${lang}, ${width} px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const guide = readable('1', 'guide.pdf');
    const state = await knowledgeHost(page, [guide]);
    const host = await textHost(page);
    await page.goto(`/e2e/designer-cards.html?card=knowledge${query}`);
    await page.getByRole('button', { name: word.show }).click();
    const sections = page.getByRole('list', { name: fa ? 'متنی که دستیار شما از guide.pdf می‌خواند' : 'The text your agent reads in guide.pdf' });
    await expect(sections.getByRole('listitem')).toHaveCount(2);
    await expect(sections.getByText('guide.pdf › Returns · p. 2', { exact: true })).toBeVisible();
    await expect(sections.getByText(word.ocr, { exact: true })).toBeVisible();
    await sections.getByRole('button', { name: word.correct }).click();
    const box = page.getByLabel(word.edit, { exact: true });
    await expect(box).toHaveValue('## Hours\nWe open at nine every morning.');
    await box.fill('## Hours\nWe open at ten every morning.');
    expect(await noSidewaysScroll(page), 'sideways scroll').toBe(true);
    await page.screenshot({ path: `${SHOTS}/${lang}-${width}.png`, fullPage: true });
    expect(state.uploads, 'nothing goes up before Save').toBe(0);
    await page.getByRole('button', { name: word.save }).click();
    await expect.poll(() => state.selections.length).toBe(1);
    expect(state.selections[0]).toEqual({ path: '/api/knowledge/selections/documents', index: 'client-knowledge', run_id: 'run-2',
      artifact_id: 'c'.repeat(32), replaces: guide.source_id, correction: true });
    expect(state.uploads).toBe(1);
    // the whole document with the one section changed, the others as the agent reads them, in a Markdown file
    expect(host.bodies[0]).toContain('filename="correction.md"');
    expect(host.bodies[0]).toContain('## Hours\nWe open at ten every morning.\n\n## Returns\nThirty days, with the receipt.');
    expect(await handOffs(page)).toHaveLength(1);
    await expect(page.getByRole('status').filter({ hasText: fa ? 'اصلاح شما را بخواند' : 'read your correction' })).toBeVisible();
  });
}

test(' a table is read but not corrected, and a source corrected before says so', async ({ page }) => {
  const table = readable('2', 'prices.csv', { corrected_at: null });
  const fixed = readable('3', 'guide.pdf', { corrected_at: '2026-11-24T10:00:00+00:00' });
  await knowledgeHost(page, [table, fixed]);
  await textHost(page, [{ heading: 'prices.csv › item, price', text: 'tea,2', page_from: null, page_to: null, ocr_quality: null }], { correctable: false });
  await page.goto('/e2e/designer-cards.html?card=knowledge');
  await expect(page.getByText('Corrected by you on 11/24/2026.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'See what your agent reads' }).first().click();
  await expect(page.getByText('tea,2', { exact: true })).toBeVisible();
  await expect(page.getByText('This is a table (CSV). To correct it, fix the file and upload it again.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Correct section/ })).toHaveCount(0);
});
