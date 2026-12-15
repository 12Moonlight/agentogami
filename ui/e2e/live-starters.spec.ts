import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { viewStorageKey } from '../src/store/viewKey';

/**  / Issue #85 items 6 and 9: the owner sets up to four starter questions in the live panel, next to the website settings; the Save
 * is a Start (the agent starts again with them), and Studio says so. The panel also says, once, what a request that carries only its newest
 * message does. The host is mocked at the network edge. Screenshots: LIVE_STARTERS_DIR (default: build/live-starters-shots). */
const HASH = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const spec = { client_id: 'c1', name: 'orders', version: 'v1', spec_hash: HASH };
const phase = (name: string, label: string, status: string) => ({ phase: name, label, status, reasons: [] });
const review = { workspace_id: 'ws1', current_phase: null, sources: [], spec, evidence: [], draft: null,
  phases: [phase('understand', 'Understand', 'passed'), phase('review', 'Review', 'passed'), phase('deliver', 'Go live', 'passed')],
  gates: { evaluation_id: 'e1', report_sha256: 'x', phase: 'completed', gates: { complete: true, safety: true, easy: true, overall: true,
    regressions: true }, failing: [], eligible: true, accepted_exceptions: [], passed: 11, of: 11 },
  approval: { approved: true, rejected: false, event_id: 'ev-a' }, deliver: { clicked: true, event_id: 'ev-d', available: false, reasons: [] },
  can_approve: true, can_accept_risk: [], blockers: [] };
const KEY = 'gl0123456789abcdef012345';
const live = (over: Record<string, unknown> = {}) => ({ configured: true, status: 'live', step: null, reason: null, deployer_running: true,
  version: { name: 'orders', version: 'v1', spec_hash: HASH }, current: true, audience: 'customer',
  chat_url: 'https://platform.test/agents/orders-abc234/chat', api_url: 'https://platform.test/agents/orders-abc234/v1', public_key: KEY,
  snippet: `<script src="https://platform.test/agents/orders-abc234/widget.js" data-key="${KEY}" async></script>`,
  allowed_origins: ['https://shop.example'], starters: [], signed_identity: true, identity_secret_file: null, staff_token_file: null,
  local: false, knowledge_chunks: 3, can_stop: true, can_start: false, ...over });

async function host(page: Page, first: Record<string, unknown>, refuse = false) {
  let current = first;
  const posts: { path: string; body: Record<string, any> }[] = [];
  await page.route('**/api/workspaces/ws1/events**', route => route.abort());
  await page.route('**/api/workspaces/ws1/designer/**', route => route.fulfill({ json: review }));
  await page.route('**/api/workspaces/ws1/designer/live**', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/api/workspaces/ws1/designer/live', '');
    if (request.method() === 'POST') {
      const body = request.postDataJSON();
      posts.push({ path, body });
      if (refuse) return route.fulfill({ status: 422, json: { detail: 'refused' } });
      current = path === '/stop' ? live({ status: 'stopped', can_stop: false, can_start: true })
        : live({ status: 'starting', step: 'loading knowledge', allowed_origins: body.origins, starters: body.starters ?? (current.starters as string[]) });
    }
    return route.fulfill({ json: current });
  });
  return { posts, settle: (over: Record<string, unknown>) => { current = live(over); } };
}
const open = async (page: Page, language?: 'en' | 'fa', mode: 'simple' | 'advanced' = 'simple') => {
  await page.addInitScript(([key, value]) => { localStorage.setItem(key, value); }, [viewStorageKey(''), mode]);
  await page.goto(`/e2e/designer-cards.html?card=live${language ? `&lang=${language}` : ''}`);
  return page.getByRole('region', { name: 'Your live agent' });
};
const questions = (panel: ReturnType<Page['getByRole']>) => panel.getByRole('textbox', { name: /^Question \d$/ });

test(' the owner sets starter questions: four boxes, trimmed and blanks dropped, sent with the websites, and Studio says it is a restart', async ({ page }) => {
  const server = await host(page, live());
  const panel = await open(page);
  const form = panel.getByRole('form', { name: 'Starter questions' });
  await expect(form).toBeVisible();
  await expect(form).toContainText('Up to four questions');
  await expect(form).toContainText('starts again');
  await expect(form).toContainText('Save starts it again now, and the chat is briefly unavailable');
  await expect(questions(form)).toHaveCount(4);
  for (const box of await questions(form).all()) await expect(box).toHaveAttribute('maxlength', '120');
  const save = form.getByRole('button', { name: 'Save and restart' });
  await expect(save).toBeDisabled();                                   // nothing changed yet
  await questions(form).nth(0).fill('  What do you sell?  ');
  await questions(form).nth(1).fill('   ');                           // blank: dropped
  await questions(form).nth(2).fill('<b>x</b> [click](https://evil.example)');
  await questions(form).nth(3).fill('What do you sell?');              // a repeat: sent once
  await expect(save).toBeEnabled();
  await save.click();
  await expect(panel.getByRole('status').first()).toContainText('Starting');
  expect(server.posts).toHaveLength(1);
  expect(server.posts[0].path).toBe('/start');
  expect(server.posts[0].body.starters).toEqual(['What do you sell?', '<b>x</b> [click](https://evil.example)']);
  expect(server.posts[0].body.origins).toEqual(['https://shop.example']);
  await expect(form).toHaveCount(0);                                   // while it starts again the panel shows the start, as for a new website
  server.settle({ starters: server.posts[0].body.starters });          // the deployer has read the page back: live with them
  await page.reload();
  await expect(questions(panel.getByRole('form', { name: 'Starter questions' })).nth(1)).toHaveValue('<b>x</b> [click](https://evil.example)');
});

test(' saved starters are shown, clearing all of them sends an empty list, and a Start that names none sends no starters key', async ({ page }) => {
  const server = await host(page, live({ starters: ['One?', 'Two?'] }));
  const panel = await open(page);
  const form = panel.getByRole('form', { name: 'Starter questions' });
  await expect(questions(form).nth(0)).toHaveValue('One?');
  await expect(questions(form).nth(1)).toHaveValue('Two?');
  await expect(questions(form).nth(2)).toHaveValue('');
  await questions(form).nth(0).fill('');
  await questions(form).nth(1).fill('');
  await form.getByRole('button', { name: 'Save and restart' }).click();
  await expect.poll(() => server.posts.length).toBe(1);
  expect(server.posts[0].body.starters).toEqual([]);
  await panel.getByRole('button', { name: 'Stop the agent', exact: true }).click();
  await page.getByRole('dialog', { name: 'Stop the agent?' }).getByRole('button', { name: 'Stop the agent', exact: true }).click();
  await panel.getByRole('button', { name: 'Start again' }).click();
  expect(server.posts.map(post => post.path)).toEqual(['/start', '/stop', '/start']);
  expect('starters' in server.posts[2].body).toBe(false);
});

test(' a refused save says so and keeps what was typed', async ({ page }) => {
  await host(page, live(), true);
  const panel = await open(page);
  const form = panel.getByRole('form', { name: 'Starter questions' });
  await questions(form).nth(0).fill('Will this stay?');
  await form.getByRole('button', { name: 'Save and restart' }).click();
  await expect(panel.getByRole('alert')).toContainText('That did not work');
  await expect(questions(form).nth(0)).toHaveValue('Will this stay?');
  await expect(form.getByRole('button', { name: 'Save and restart' })).toBeEnabled();
});

test(' after a failed Start the form is still there, shows the list that failed, and clearing it sends an empty list', async ({ page }) => {
  const server = await host(page, live({ status: 'failed', reason: 'the chat widget does not offer the starter questions that were set. The previous version keeps serving.',
    can_stop: true, can_start: true, starters: ['Bad one?'] }));
  const panel = await open(page);
  await expect(panel.getByRole('alert')).toContainText('starter questions that were set');
  const form = panel.getByRole('form', { name: 'Starter questions' });
  await expect(questions(form).nth(0)).toHaveValue('Bad one?');
  await questions(form).nth(0).fill('');
  await form.getByRole('button', { name: 'Save and restart' }).click();
  await expect.poll(() => server.posts.length).toBe(1);
  expect(server.posts[0].body.starters).toEqual([]);
});

test(' an internal agent has no chat page, so it shows no starter form', async ({ page }) => {
  await host(page, live({ audience: 'internal', snippet: null, chat_url: null }));
  const panel = await open(page);
  await expect(panel.getByRole('article', { name: 'Chat page' })).toBeVisible();
  await expect(panel.getByRole('form', { name: 'Starter questions' })).toHaveCount(0);
  await expect(panel.locator('form.live-starters')).toHaveCount(0);
});

test(' with the knowledge refresh: a Save of starters sends no refresh mark, and a Refresh click re-sends no list of starters', async ({ page }) => {
  const server = await host(page, live({ can_refresh: true, refresh: null, starters: ['Maybe a failed one?'] }));
  const panel = await open(page);
  const form = panel.getByRole('form', { name: 'Starter questions' });
  await questions(form).nth(1).fill('A new one?');
  await form.getByRole('button', { name: 'Save and restart' }).click();
  await expect.poll(() => server.posts.length).toBe(1);
  expect('refresh' in server.posts[0].body, 'a Save is not a refresh').toBe(false);
  expect(server.posts[0].body.starters).toEqual(['Maybe a failed one?', 'A new one?']);
  await expect(panel).not.toContainText('Refreshing knowledge');
  await expect(panel).not.toContainText('The refresh did not work');
  server.settle({ can_refresh: true, refresh: null, starters: ['Maybe a failed one?'] });
  await page.reload();
  await panel.getByRole('button', { name: 'Refresh knowledge', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Refresh now' }).click();
  await expect.poll(() => server.posts.length).toBe(2);
  expect(server.posts[1].body.refresh).toBe(true);
  expect('starters' in server.posts[1].body, 'a Refresh never carries a list of starters').toBe(false);
});

test('Issue #85 item 9 the live panel hides internal header jargon in Simple view and shows it in Advanced', async ({ page }) => {
  await host(page, live());
  const simplePanel = await open(page, undefined, 'simple');
  await expect(simplePanel.locator('.live-session-note')).toHaveCount(0);
  const panel = await open(page, undefined, 'advanced');
  const note = panel.locator('.live-session-note');
  await expect(note).toContainText('send the same X-Agentogami-Session header with every message of one conversation');
  await expect(note).toContainText('each different message starts a new conversation');
  await expect(note.locator('bdi[dir="ltr"]')).toHaveText('X-Agentogami-Session');
});

// Evidence: both themes, both directions, phone and desktop. Not a gate beyond "no sideways scroll" and the labels existing.
const dir = process.env.LIVE_STARTERS_DIR ?? join(process.cwd(), '../build/live-starters-shots');
for (const language of ['en', 'fa'] as const) for (const width of [1440, 390] as const) for (const theme of ['light', 'dark'] as const) {
  test(` the live panel with the starter form: ${language}, ${width}px, ${theme}`, async ({ page }) => {
    mkdirSync(dir, { recursive: true });
    await host(page, live({ starters: language === 'en' ? ['What do you sell?', 'Where is my order?'] : ['چه چیزی می‌فروشید؟', 'سفارش من کجاست؟'] }));
    await page.addInitScript(value => localStorage.setItem('agentogami_theme', value), theme);
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const panel = await open(page, language, 'advanced');
    await page.locator('html').evaluate((element, value) => element.setAttribute('data-theme', value), theme);
    const form = panel.locator('form.live-starters');
    await expect(form).toBeVisible();
    await expect(form.locator('input').first()).toHaveAttribute('dir', 'auto');
    expect(await page.locator('html').getAttribute('dir')).toBe(language === 'fa' ? 'rtl' : 'ltr');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(panel.locator('.live-session-note')).toBeVisible();
    expect(await panel.locator('.live-session-note bdi').evaluate(element => element.getClientRects().length)).toBe(1);   // the header name stays on one line
    await form.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(dir, `live-starters-${language}-${width}-${theme}.png`), fullPage: true });
  });
}
