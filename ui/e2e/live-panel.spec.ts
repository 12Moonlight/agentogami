import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { viewStorageKey } from '../src/store/viewKey';

const viewAs = (page: Page, mode: 'simple' | 'advanced') => page.addInitScript(([key, value]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); }, [viewStorageKey(''), mode]);

/**  (1): after Go live, "Where it works" shows the live panel (the channel cards; the review card keeps a one-line summary): what the server's deployer read back, never a secret. */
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
  chat_url: 'http://127.0.0.1:18470/chat', api_url: 'http://127.0.0.1:18470', public_key: KEY,
  snippet: `<script src="http://127.0.0.1:18470/widget.js" data-key="${KEY}" async></script>`,
  allowed_origins: ['http://127.0.0.1:18470'], signed_identity: true,
  identity_secret_file: '/srv/golive/home/ws1/secrets/identity_secret', staff_token_file: '/srv/golive/home/ws1/secrets/staff_token',
  local: false, knowledge_chunks: 3, can_stop: true, can_start: false, ...over });

async function host(page: Page, first: Record<string, unknown>, reviewDoc: Record<string, unknown> = review) {
  let current = first;
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  await page.route('**/api/workspaces/ws1/events**', route => route.abort());
  await page.route('**/api/workspaces/ws1/designer/**', route => route.fulfill({ json: reviewDoc }));
  await page.route('**/api/workspaces/ws1/designer/live**', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/api/workspaces/ws1/designer/live', '');
    if (request.method() === 'POST') {
      const body = request.postDataJSON();
      posts.push({ path, body });
      current = path === '/stop' ? live({ status: 'stopped', can_stop: false, can_start: true })
        : live({ status: 'starting', step: 'loading knowledge', allowed_origins: body.origins });
    }
    return route.fulfill({ json: current });
  });
  return { posts, set: (value: Record<string, unknown>) => { current = value; } };
}

test(' the live panel shows the chat page, the snippet and (Advanced) where the secrets are kept, never a secret', async ({ page }) => {
  await viewAs(page, 'advanced');
  const server = await host(page, live());
  await page.goto('/e2e/designer-cards.html?card=live');
  const panel = page.getByRole('region', { name: 'Your live agent' });
  await expect(panel.getByRole('status')).toContainText('Live');
  await expect(panel.getByRole('link', { name: 'http://127.0.0.1:18470/chat' })).toHaveAttribute('href', 'http://127.0.0.1:18470/chat');
  await expect(panel.getByRole('group', { name: 'Embed snippet' })).toContainText(`data-key="${KEY}"`);
  await expect(panel).toContainText('/srv/golive/home/ws1/secrets/identity_secret');
  await expect(panel).toContainText('3 knowledge passages loaded.');
  await expect(page.getByText('Packaging your agent and recording its receipt')).toHaveCount(0);   // the old note is replaced
  // the Stop says what it stops and asks first (QA walk 2026-12-14): cancelling sends nothing
  await panel.getByRole('button', { name: 'Stop the agent', exact: true }).click();
  await page.getByRole('dialog', { name: 'Stop the agent?' }).getByRole('button', { name: 'Cancel' }).click();
  expect(server.posts).toHaveLength(0);
  await panel.getByRole('button', { name: 'Stop the agent', exact: true }).click();
  await page.getByRole('dialog', { name: 'Stop the agent?' }).getByRole('button', { name: 'Stop the agent', exact: true }).click();
  await expect(panel.getByRole('status')).toContainText('Stopped');
  expect(server.posts).toHaveLength(1);
  expect(server.posts[0].path).toBe('/stop');
  expect(typeof server.posts[0].body.request_id).toBe('string');
  await panel.getByRole('button', { name: 'Start again' }).click();
  await expect(panel.getByRole('status')).toContainText('Starting');
  await expect(panel.getByRole('status')).toContainText('loading knowledge');
  expect(server.posts.map(post => post.path)).toEqual(['/stop', '/start']);
});

test(' a first chat the AI provider refused says so in the person\'s words, beside the host\'s line', async ({ page }) => {
  await host(page, live({ status: 'failed', failure_reason: 'provider_auth', can_start: true, snippet: null,
    reason: 'the first chat failed: run run_07c5deebb2714c4498af9ef2fda47dc7 ended failed: the AI provider did not accept the account or key the agent uses (provider_auth)' }));
  await page.goto('/e2e/designer-cards.html?card=live');
  const panel = page.getByRole('region', { name: 'Your live agent' });
  await expect(panel.getByRole('alert').first()).toContainText('The AI provider did not accept the account or key your agent uses');
  await expect(panel).toContainText('Trying again will not help until that key is checked.');
});

test(' a failed Go live says why;  a server that does not serve agents makes no packaging promise on the review card', async ({ page }) => {
  const server = await host(page, live({ status: 'failed', reason: 'the knowledge could not be loaded: embedding route refused. The previous version keeps serving.',
    can_start: true, snippet: null }));
  await page.goto('/e2e/designer-cards.html?card=live');
  const panel = page.getByRole('region', { name: 'Your live agent' });
  await expect(panel.getByRole('alert')).toContainText('The previous version keeps serving.');
  await expect(panel.getByRole('group', { name: 'Embed snippet' })).toHaveCount(0);
  await expect(panel.getByRole('article', { name: 'Website widget' })).toContainText('Not set up yet');
  server.set({ ...live(), configured: false, status: 'off' });
  await page.reload();
  await expect(panel.getByRole('article', { name: 'Chat page' })).toContainText('Not served here');   // the channel cards say so; there is nothing to start
  await page.goto('/e2e/designer-cards.html?card=review');
  await expect(page.getByText('Go live confirmed')).toBeVisible();   // the host's Go live phase passed (its live fact: a real receipt)
  await expect(page.getByRole('region', { name: 'Your live agent' })).toHaveCount(0);   // the review card holds a summary, not the panel
  await expect(page.getByText('Packaging your agent and recording its receipt')).toHaveCount(0);   // no step the person cannot take
});

test('Where it works: the channel cards. Chat page and Website widget carry the live state; dead Instagram placeholder is gone (the API is the Connect panel)', async ({ page }) => {
  await host(page, live({ snippet: null }));
  await page.goto('/e2e/designer-cards.html?card=live');
  const panel = page.getByRole('region', { name: 'Your live agent' });
  await expect(panel.getByRole('article', { name: 'Chat page' })).toContainText('Live');
  await expect(panel.getByRole('article', { name: 'Chat page' }).getByRole('button', { name: 'Copy link' })).toBeVisible();
  await expect(panel.getByRole('article', { name: 'API' })).toHaveCount(0);   // the API is the Connect panel under these cards, not a "Coming soon" card
  await expect(panel.getByRole('article', { name: 'Instagram' })).toHaveCount(0);
  await expect(panel.getByRole('article', { name: 'Website widget' })).toContainText('Not set up yet');
  await panel.getByRole('button', { name: 'Ask the brain to set it up' }).click();
  expect(await page.evaluate(() => (window as unknown as { asked?: string }).asked)).toContain('website widget');
});

const PATHS = ['/srv/golive/home/ws1/secrets/identity_secret', '/srv/golive/home/ws1/secrets/staff_token'];

test('bakery-r2 item 3: Simple view never shows the server secret-file paths and points to the administrator; Advanced shows them', async ({ page }) => {
  await host(page, live());
  await viewAs(page, 'simple');
  await page.goto('/e2e/designer-cards.html?card=live');
  const panel = page.getByRole('region', { name: 'Your live agent' });
  await expect(panel.getByRole('status')).toContainText('Live');
  await expect(panel).toContainText('Advanced settings are available to your administrator.');
  for (const path of PATHS) await expect(panel).not.toContainText(path);
  await expect(panel).not.toContainText('secrets/');
  await expect(panel).not.toContainText('identity secret');
  await expect(panel).not.toContainText('staff token');
  await expect(panel.getByRole('group', { name: 'Embed snippet' })).toContainText(`data-key="${KEY}"`);   // the client still gets the snippet and the chat link

  await page.evaluate(([key]) => localStorage.setItem(key, 'advanced'), [viewStorageKey('')]);
  await page.reload();
  const advanced = page.getByRole('region', { name: 'Your live agent' });
  for (const path of PATHS) await expect(advanced).toContainText(path);
  await expect(advanced).not.toContainText('Advanced settings are available to your administrator.');

  // round-3 review: the host omits the paths for anyone but the operator; Advanced then still says who to ask
  await host(page, live({ identity_secret_file: null, staff_token_file: null }));
  await page.reload();
  const client = page.getByRole('region', { name: 'Your live agent' });
  await expect(client.getByRole('status')).toContainText('Live');
  await expect(client).toContainText('Advanced settings are available to your administrator.');
  await expect(client).not.toContainText('secrets/');
});

// The real snippet is one 100-character line; the Agent pane next to the chat is about 480 px wide at a 1280 viewport.
const LONG = `<script src="http://127.0.0.1:18400/widget.js" data-key="gl4e130b0015095736926522b3" async></script>`;
const LONG_PATH = '/home/user/agentogami-temp/live-e2e/golive/home/ws_0f797a5c46a6/secrets/identity_secret';
for (const [name, width, pane] of [['1280 (a 480 px pane)', 1280, 480], ['390 phone', 390, 0]] as const) {
  for (const mode of ['simple', 'advanced'] as const) {
    test(`bakery-r2 item 2: the live panel fits at ${name}, ${mode} view: the snippet wraps in a box with a Copy button, no sideways scroll`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await host(page, live({ snippet: LONG, chat_url: 'http://127.0.0.1:18400/chat', identity_secret_file: LONG_PATH, staff_token_file: LONG_PATH.replace('identity_secret', 'staff_token') }));
      await viewAs(page, mode);
      await page.goto('/e2e/designer-cards.html?card=live');
      if (pane) await page.addStyleTag({ content: `main { width: ${pane}px; margin-inline-start: ${width - pane - 20}px; }` });
      const panel = page.getByRole('region', { name: 'Your live agent' });
      await expect(panel.getByRole('status')).toContainText('Live');
      const box = panel.getByRole('group', { name: 'Embed snippet' }).locator('pre');
      await expect(box).toContainText('widget.js');
      const m = await page.evaluate(() => {
        const rect = (selector: string) => { const r = document.querySelector(selector)!.getBoundingClientRect(); return { left: r.left, right: r.right, height: r.height }; };
        return { view: window.innerWidth, doc: document.documentElement.scrollWidth, panel: rect('.live-panel'), pre: rect('.live-panel pre'),
          code: (() => { const el = document.querySelector('.live-panel pre')!; return { scroll: el.scrollWidth, client: el.clientWidth }; })() };
      });
      expect(m.doc).toBeLessThanOrEqual(m.view);                                   // no horizontal page scroll
      expect(m.panel.left).toBeGreaterThanOrEqual(0);
      expect(m.panel.right).toBeLessThanOrEqual(m.view);                           // the panel is not clipped at either edge
      expect(m.pre.right).toBeLessThanOrEqual(m.view);                             // the snippet box ends inside the screen
      expect(m.code.scroll).toBeLessThanOrEqual(m.code.client + 1);                // and wraps instead of running on
      const copy = panel.getByRole('button', { name: 'Copy', exact: true });
      await expect(copy).toBeVisible();
      const place = (await copy.boundingBox())!;
      expect(place.x).toBeGreaterThanOrEqual(0);
      expect(place.x + place.width).toBeLessThanOrEqual(m.view);
      for (const link of await panel.locator('a, code').all()) {
        const r = (await link.boundingBox())!;
        expect(r.x + r.width).toBeLessThanOrEqual(m.view + 1);                     // the chat link and the paths wrap too
      }
    });
  }
}

test('REVIEW.md Phase A review 6: "Allow and restart" keeps its own height and sits level with the address field, on a phone and a desktop', async ({ page }) => {
  await host(page, live());
  for (const [width, height] of [[1280, 900], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.goto('/e2e/designer-cards.html?card=live');
    const form = page.getByRole('form', { name: 'Allow a website' });
    await expect(form).toBeVisible();
    const button = await form.getByRole('button', { name: 'Allow and restart' }).boundingBox();
    const input = await form.getByLabel('Allow another website').boundingBox();
    expect(button!.height, `${width}px: the button is not stretched to the field and its hint`).toBeLessThan(56);
    if (width > 600) expect(Math.abs(button!.y - input!.y), 'level with the input').toBeLessThan(4);
  }
});

// a live customer agent on the platform: its PUBLIC chat page and widget (hosts/agent_gateway.py, the visitor's door), never
// a loopback address; and the honest states when there is none (`public_chat`, hosts/golive.py).
const PUBLIC_BASE = 'https://app.example.test/agents/nan-e-khoneh-abc234';
const PUBLIC_SNIPPET = `<script src="${PUBLIC_BASE}/widget.js" data-key="${KEY}" data-host="${PUBLIC_BASE}" async></script>`;
const onPlatform = (over: Record<string, unknown> = {}) => live({ public_chat: 'ready', chat_url: `${PUBLIC_BASE}/chat`, snippet: PUBLIC_SNIPPET,
  api_url: null, allowed_origins: ['https://shop.example'], identity_secret_file: null, staff_token_file: null, ...over });

for (const theme of ['light', 'dark'] as const) {
  for (const [width, height] of [[1280, 900], [390, 844]] as const) {
    test(` a live agent shows its public chat link (Open, Copy) and widget snippet (Copy), never a loopback (${theme}, ${width})`, async ({ page, context }, info) => {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height });
      await host(page, onPlatform());
      await page.goto('/e2e/designer-cards.html?card=live');
      // (the fixture page loads no theme-init.js: the theme is set as public/theme-init.js sets it)
      await page.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const chat = page.getByRole('article', { name: 'Chat page' });
      await expect(chat.getByRole('status')).toContainText('Live');
      const open = chat.getByRole('link', { name: 'Open chat page' });
      await expect(open).toHaveAttribute('href', `${PUBLIC_BASE}/chat`);
      await expect(open).toHaveAttribute('target', '_blank');
      await expect(open).toHaveAttribute('rel', /noopener/);
      await chat.getByRole('button', { name: 'Copy link' }).click();
      await expect(chat.getByRole('button', { name: 'Link copied' })).toBeVisible();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${PUBLIC_BASE}/chat`);
      const widget = page.getByRole('article', { name: 'Website widget' });
      await expect(widget.getByRole('group', { name: 'Embed snippet' })).toContainText(`data-host="${PUBLIC_BASE}"`);
      //  item 11: a site that is not listed shows no widget, so the panel says to add the site first.
      await expect(widget).toContainText('Add the website to the allowed websites first');
      await widget.getByRole('button', { name: 'Copy', exact: true }).click();
      await expect(widget.getByRole('button', { name: 'Copied' })).toBeVisible();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(PUBLIC_SNIPPET);
      const panel = page.getByRole('region', { name: 'Your live agent' });
      await expect(panel).not.toContainText('127.0.0.1');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll').toBe(true);
      await page.screenshot({ path: info.outputPath(`public-chat-${theme}-${width}.png`), fullPage: true });
    });
  }
}

const STATES = [
  ['restart_needed', 'Stop and start this agent once to publish its public chat page and website widget.',
    'یک بار این دستیار را متوقف و دوباره راه‌اندازی کنید تا صفحهٔ گفتگوی عمومی و ابزارک وب‌سایت آن منتشر شود.'],
  ['off', 'This server does not publish public chat pages or website widgets yet. Ask your administrator.',
    'این سرور هنوز صفحهٔ گفتگوی عمومی یا ابزارک وب‌سایت منتشر نمی‌کند. از مدیر خود بپرسید.'],
  // a team agent has no public link; its people talk to it on its team chat in Studio
  ['internal', 'This agent is for your team, so it has no public link or website widget. You talk to it on its team chat in Studio, while signed in.',
    'این دستیار برای تیم شماست، پس پیوند عمومی یا ابزارک وب‌سایت ندارد. شما در گفتگوی تیمی‌اش در استودیو، وقتی وارد شده‌اید، با آن صحبت می‌کنید.'],
] as const;

for (const [state, english, farsi] of STATES) {
  for (const language of ['en', 'fa'] as const) {
    test(` a live agent without a public chat says why (${state}, ${language}) and offers no link, snippet or brain request`, async ({ page }, info) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await host(page, live({ public_chat: state, chat_url: null, snippet: null, api_url: null, allowed_origins: [],
        audience: state === 'internal' ? 'internal' : 'customer', identity_secret_file: null, staff_token_file: null }));
      await page.goto(`/e2e/designer-cards.html?card=live${language === 'fa' ? '&lang=fa' : ''}`);   // (the fixture's language switch)
      const panel = page.getByRole('region', { name: 'Your live agent' });
      const words = language === 'fa' ? farsi : english;
      await expect(panel.locator('.live-channel').nth(0)).toContainText(words);
      await expect(panel.locator('.live-channel').nth(1)).toContainText(words);
      await expect(panel.getByRole('group', { name: 'Embed snippet' })).toHaveCount(0);
      await expect(panel.locator('.live-channel').nth(1).getByRole('button')).toHaveCount(0);
      await expect(panel.locator('a[target="_blank"]')).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll').toBe(true);
      await page.screenshot({ path: info.outputPath(`public-chat-${state}-${language}.png`), fullPage: true });
    });
  }
}

// Issue #80 gap 3: "Refresh knowledge" on an agent that is live on the current build (the host's `can_refresh`): a confirmation that
// says the link is briefly unavailable, then the same Start request the panel already sends; honest running, done and reverted states.
const FRESH = { can_refresh: true, refresh: null, can_start: false };
for (const language of ['en', 'fa'] as const) {
  for (const theme of ['light', 'dark'] as const) {
    test(`gap 3: Refresh knowledge asks first, sends one Start, shows running, done and then a reverted failure (${language}, ${theme})`, async ({ page }, info) => {
      const fa = language === 'fa';
      const word = fa ? { open: 'تازه‌سازی دانش', title: 'دانش دستیار تازه‌سازی شود؟', sure: 'حدود ۲۰ ثانیه', confirm: 'همین حالا تازه‌سازی شود', cancel: 'انصراف',
        running: 'دانش در حال تازه‌سازی است.', done: 'دانش تازه‌سازی شد.', reverted: 'تازه‌سازی انجام نشد. دستیار شما نسخه‌ای را ارائه می‌دهد',
        mixed: 'بعضی سندهایش تازه‌سازی‌شده و بعضی قبلی باشند', again: 'تازه‌سازی را دوباره امتحان کنید', removed: 'سندی که حذف کرده‌اید', minutes: 'چند دقیقه' }
        : { open: 'Refresh knowledge', title: 'Refresh the agent’s knowledge?', sure: 'about 20 seconds', confirm: 'Refresh now', cancel: 'Cancel',
        running: 'Refreshing knowledge.', done: 'Knowledge refreshed.', reverted: 'The refresh did not work. Your agent is serving the version it served before, with its earlier knowledge',
        mixed: 'some of its documents may be the refreshed ones and some the earlier ones', again: 'Try the refresh again', removed: 'A document you removed stays in the agent', minutes: 'several minutes' };
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
      const server = await host(page, live(FRESH));
      await page.goto(`/e2e/designer-cards.html?card=live${fa ? '&lang=fa' : ''}`);
      const setTheme = () => page.locator('html').evaluate((element, value) => element.setAttribute('data-theme', value), theme);
      const reload = async () => { await page.reload(); await setTheme(); };      // a reload drops the attribute: the dark shots must be dark
      await setTheme();
      const panel = page.getByRole('region', { name: 'Your live agent' });
      await expect(panel.getByRole('button', { name: fa ? 'توقف دستیار' : 'Stop the agent', exact: true })).toBeVisible();
      await expect(panel.getByRole('button', { name: fa ? 'راه‌اندازی دوباره' : 'Start again', exact: true })).toHaveCount(0);
      // Cancel sends nothing
      await panel.getByRole('button', { name: word.open, exact: true }).click();
      const dialog = page.getByRole('dialog', { name: word.title });
      await expect(dialog).toContainText(word.sure);
      await expect(dialog).toContainText(word.removed);       // a removed document stays until a new version goes live
      await expect(dialog).toContainText(word.minutes);       // and the whole refresh is minutes, not 20 seconds
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll').toBe(true);
      await page.screenshot({ path: info.outputPath(`refresh-confirm-${language}-${theme}.png`), fullPage: true });
      await dialog.getByRole('button', { name: word.cancel }).click();
      expect(server.posts).toEqual([]);
      // Confirm sends the panel's one Start request, keeping the websites
      await panel.getByRole('button', { name: word.open, exact: true }).click();
      await page.getByRole('dialog', { name: word.title }).getByRole('button', { name: word.confirm }).click();
      await expect.poll(() => server.posts.length).toBe(1);
      expect(server.posts[0].path).toBe('/start');
      expect(server.posts[0].body.origins).toEqual(['http://127.0.0.1:18470']);
      expect(server.posts[0].body.refresh, 'the Refresh click marks its own Start').toBe(true);
      expect(typeof server.posts[0].body.request_id).toBe('string');
      // running: the host says a refresh is in flight; the button is gone and the link warning is shown
      server.set(live({ status: 'starting', step: 'loading knowledge', can_refresh: false, refresh: 'running', can_start: false }));
      await reload();
      await expect(panel.getByText(word.running, { exact: false })).toBeVisible();
      await expect(panel.getByRole('status').first()).toContainText(fa ? 'در حال تازه‌سازی…' : 'Refreshing…');
      await expect(panel.getByRole('button', { name: word.open, exact: true })).toHaveCount(0);
      // the agent still answers while it restarts: the link and the widget stay (the public gateway keeps forwarding)
      await expect(panel.getByRole('link', { name: 'http://127.0.0.1:18470/chat' }).first()).toBeVisible();
      await expect(panel.getByRole('group', { name: 'Embed snippet' })).toContainText(`data-key="${KEY}"`);
      await expect(panel.getByRole('article', { name: fa ? 'ابزارک وب‌سایت' : 'Website widget' })).not.toContainText(fa ? 'هنوز راه‌اندازی نشده' : 'Not set up yet');
      await page.screenshot({ path: info.outputPath(`refresh-running-${language}-${theme}.png`), fullPage: true });
      // reverted: the previous version serves again with its own knowledge; the same action is offered again (no plain Start)
      server.set(live({ status: 'failed', reason: 'the knowledge could not be loaded: embedding route refused. The previous version keeps serving.',
        can_refresh: false, refresh: 'reverted', can_start: true }));
      await reload();
      await expect(panel.getByRole('alert').filter({ hasText: word.reverted })).toBeVisible();
      await expect(panel.getByRole('status').first()).toContainText(fa ? 'تازه‌سازی ناموفق بود' : 'Refresh failed');
      await expect(panel.getByRole('button', { name: fa ? 'راه‌اندازی دوباره' : 'Start again', exact: true })).toHaveCount(0);
      await expect(panel.getByRole('link', { name: 'http://127.0.0.1:18470/chat' }).first()).toBeVisible();
      await page.screenshot({ path: info.outputPath(`refresh-reverted-${language}-${theme}.png`), fullPage: true });
      // mixed: back up, but the knowledge reload failed too: it never claims the earlier knowledge
      server.set(live({ status: 'failed', reason: 'the knowledge could not be loaded: x. The previous version is serving again, but its knowledge could not be reloaded.',
        can_refresh: false, refresh: 'mixed', can_start: true }));
      await reload();
      await expect(panel.getByRole('alert').filter({ hasText: word.mixed })).toBeVisible();
      await expect(panel.getByRole('alert').filter({ hasText: word.reverted })).toHaveCount(0);
      await page.screenshot({ path: info.outputPath(`refresh-mixed-${language}-${theme}.png`), fullPage: true });
      server.set(live({ status: 'failed', reason: 'x. The previous version keeps serving.', can_refresh: false, refresh: 'reverted', can_start: true }));
      await reload();
      await panel.getByRole('button', { name: word.again, exact: true }).click();
      await page.getByRole('dialog', { name: word.title }).getByRole('button', { name: word.confirm }).click();
      await expect.poll(() => server.posts.length).toBe(2);
      expect(server.posts[1].body.refresh, '"Try the refresh again" sends the mark too').toBe(true);
      expect(server.posts[1].body.request_id).not.toBe(server.posts[0].body.request_id);
      // done: the person's own refresh finishes and the panel says so (the host's next read: live, nothing in flight)
      server.set(live(FRESH));
      await expect(panel.getByText(word.done, { exact: true })).toBeVisible({ timeout: 10_000 });
      await expect(panel.getByRole('button', { name: word.open, exact: true })).toBeVisible();
    });
  }
}

test('gap 3: no Refresh knowledge unless the host says it is valid (stopped, a newer build, a failure that is not a refresh, a host that predates it)', async ({ page }) => {
  const server = await host(page, live({ can_refresh: false }));
  await page.goto('/e2e/designer-cards.html?card=live');
  const panel = page.getByRole('region', { name: 'Your live agent' });
  await expect(panel.getByRole('status').first()).toContainText('Live');
  for (const view of [live({ can_refresh: false }), live({ can_refresh: undefined }), live({ status: 'stopped', can_stop: false, can_start: true, can_refresh: false }),
    live({ status: 'failed', can_start: true, can_refresh: false, refresh: null, snippet: null, reason: 'x. The previous version keeps serving.' })]) {
    server.set(view);
    await page.reload();
    await expect(panel.getByRole('status').first()).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Refresh knowledge' })).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Try the refresh again' })).toHaveCount(0);
  }
  await expect(panel.getByRole('button', { name: 'Start again' })).toBeVisible();   // the plain Start is as before for a plain failure
  expect(server.posts).toEqual([]);
});

test('gap 3: while a document is still being read the panel and the confirmation say to wait for it, and the button stays', async ({ page }) => {
  await host(page, live(FRESH));
  await page.route('**/api/workspaces/ws1/designer/knowledge', route => route.fulfill({ json: { workspace_id: 'ws1', index: 'client-knowledge', available: true,
    sources: [], jobs: [{ job_id: 'a'.repeat(32), index_name: 'client-knowledge', run_id: 'run-2', state: 'running', pages_read: 0, pages_skipped: [], chunks: 0,
      cost: { amount: 0, currency: 'USD', usage_complete: false } }] } }));
  await page.goto('/e2e/designer-cards.html?card=live');
  const panel = page.getByRole('region', { name: 'Your live agent' });
  await expect(panel.getByRole('status').filter({ hasText: 'A document is still being read' })).toBeVisible();
  await panel.getByRole('button', { name: 'Refresh knowledge', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Refresh the agent’s knowledge?' })).toContainText('A document is still being read');
});

test('gap 3: the wait warning follows the read while the panel is open, still shows on "Try the refresh again", and never disables the button', async ({ page }) => {
  const job = (state: string) => ({ job_id: 'a'.repeat(32), index_name: 'client-knowledge', run_id: 'run-2', state, pages_read: 0, pages_skipped: [], chunks: 0,
    cost: { amount: 0, currency: 'USD', usage_complete: false } });
  let jobs = [job('selected')];         // a selection nobody has consumed yet ( records six that never were)
  let reads = 0;
  await host(page, live({ status: 'failed', reason: 'x. The previous version keeps serving.', can_refresh: false, refresh: 'reverted', can_start: true }));
  await page.route('**/api/workspaces/ws1/designer/knowledge', route => { reads += 1; return route.fulfill({ json: { workspace_id: 'ws1', index: 'client-knowledge', available: true, sources: [], jobs } }); });
  await page.goto('/e2e/designer-cards.html?card=live');
  const panel = page.getByRole('region', { name: 'Your live agent' });
  const warning = panel.getByRole('status').filter({ hasText: 'A document is still being read' });
  await expect(warning).toBeVisible();                                    // asked although can_refresh is false: the button after a failure is offered
  await expect(warning).toContainText('chosen and never read');
  await expect(warning).toContainText('A refresh now does not include it, and a document being replaced keeps its earlier text.');
  const button = panel.getByRole('button', { name: 'Try the refresh again', exact: true });
  await expect(button).toBeEnabled();
  await button.click();
  const dialog = page.getByRole('dialog', { name: 'Refresh the agent’s knowledge?' });
  await expect(dialog).toContainText('A document is still being read');
  await expect(dialog.getByRole('button', { name: 'Refresh now' })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  const before = reads;
  jobs = [job('complete')];                                                // the read finishes while the panel stays open
  await expect(warning).toHaveCount(0, { timeout: 8000 });
  expect(reads, 'the panel asked again by itself').toBeGreaterThan(before);
});

test('gap 3: while a refresh runs the panel offers no second restart (Allow and restart) and no Stop-Start button pair beyond Stop', async ({ page }) => {
  await host(page, live({ status: 'starting', step: 'loading knowledge', can_refresh: false, refresh: 'running', can_start: false }));
  await page.goto('/e2e/designer-cards.html?card=live');
  const panel = page.getByRole('region', { name: 'Your live agent' });
  await expect(panel.getByText('Refreshing knowledge.', { exact: false })).toBeVisible();
  await expect(panel.getByRole('form', { name: 'Allow a website' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Start again' })).toHaveCount(0);
});

test('gap 3: a Start that is not the Refresh click (Allow and restart, Start again) sends no refresh mark and never shows refresh wording', async ({ page }) => {
  const server = await host(page, live({ can_refresh: true, refresh: null, can_start: false }));
  await page.goto('/e2e/designer-cards.html?card=live');
  const panel = page.getByRole('region', { name: 'Your live agent' });
  await panel.getByLabel('Allow another website').fill('https://shop.example');
  await panel.getByRole('button', { name: 'Allow and restart' }).click();
  await expect.poll(() => server.posts.length).toBe(1);
  expect(server.posts[0].path).toBe('/start');
  expect(Object.keys(server.posts[0].body).sort(), 'no refresh key at all: an older host forbids unknown fields').toEqual(['origins', 'request_id']);
  await expect(panel.getByRole('status').first()).toContainText('Starting');          // the host says refresh: null for a plain restart
  await expect(panel.getByText('Refreshing', { exact: false })).toHaveCount(0);
  server.set(live({ status: 'stopped', can_stop: false, can_start: true, can_refresh: false }));
  await page.reload();
  await panel.getByRole('button', { name: 'Start again' }).click();
  await expect.poll(() => server.posts.length).toBe(2);
  expect(Object.keys(server.posts[1].body).sort()).toEqual(['origins', 'request_id']);
});


//  / Issue #134 (docs/refactor/specs/model-route.md §5, phase 1): the Go live line names where the agent's model calls go. A customer
// reads it neutrally (no service, label, reason or card); an exception's detail is operator scope (the host sends it only to the
// operator, and the panel shows it in Advanced, as it does the staff token's path); a refusal of a Start keeps a live agent live, and
// before Go live a customer agent with no route shows the refusal instead of a button that would fail.
const GATEWAY_LINE = 'agentogami test service · no region';
const REFUSAL = 'This agent serves customers, so it needs a model route in a named region, and none is set for it on this server. Ask the operator.';
const EXCEPTION = { label: 'agent-aqt4aa', reason: 'live client agent until its switch card', card: 'model-gateway-route' };
const route = (over: Record<string, unknown> = {}) => ({ kind: 'gateway', provider: null, region: null, scope: null,
  models: { main: 'Claude Sonnet 5.5' }, exception: null, refused: false, ...over });
const DIRECT = route({ kind: 'direct', provider: 'Amazon Bedrock', region: 'eu-central-1', scope: 'region' });

test(' the live panel names the model route: the test service reads neutrally and shows no label, reason or card to a customer', async ({ page }) => {
  await viewAs(page, 'simple');
  await host(page, live({ route: route() }));
  await page.goto('/e2e/designer-cards.html?card=live');
  const panel = page.getByRole('region', { name: 'Your live agent' });
  await expect(panel.getByRole('article', { name: 'Chat page' })).toBeVisible();
  //  (re-score item 9): the test service's line says nothing to a client, so the Simple view leaves it out; Advanced shows it
  await expect(panel).not.toContainText('Model route');
  await page.evaluate(([key]) => localStorage.setItem(key, 'advanced'), [viewStorageKey('')]);
  await page.reload();
  await expect(page.getByRole('region', { name: 'Your live agent' }).getByRole('article', { name: 'Chat page' })).toContainText(`Model route: ${GATEWAY_LINE}`);
  for (const word of ['agent-aqt4aa', 'switch card', 'model-gateway-route', 'anthropic']) await expect(panel).not.toContainText(word);
});

test(' a direct route reads provider, region, scope and the main model in words', async ({ page }) => {
  await viewAs(page, 'simple');
  await host(page, live({ route: DIRECT }));
  await page.goto('/e2e/designer-cards.html?card=live');
  await expect(page.getByRole('region', { name: 'Your live agent' })).toContainText('Model route: Amazon Bedrock · eu-central-1 (one region) · main: Claude Sonnet 5.5');
});

test(' an exception is shown with its label, reason and card to the operator in Advanced only', async ({ page }) => {
  await host(page, live({ route: route({ exception: EXCEPTION }) }));
  await viewAs(page, 'simple');
  await page.goto('/e2e/designer-cards.html?card=live');
  const panel = page.getByRole('region', { name: 'Your live agent' });
  await expect(panel.getByRole('article', { name: 'Chat page' })).toBeVisible();
  await expect(panel).not.toContainText(GATEWAY_LINE);   // the test service's line is for Advanced
  await expect(panel).not.toContainText('agent-aqt4aa');
  await page.evaluate(([key]) => localStorage.setItem(key, 'advanced'), [viewStorageKey('')]);
  await page.reload();
  const advanced = page.getByRole('region', { name: 'Your live agent' });
  await expect(advanced).toContainText('On the test service by exception: agent-aqt4aa, card model-gateway-route. live client agent until its switch card');
  await expect(advanced.getByRole('article', { name: 'Chat page' })).toContainText(GATEWAY_LINE);
});

test(' a refused Start leaves the live agent live: the refusal is a note beside the link, with Stop and Refresh still offered', async ({ page }) => {
  await viewAs(page, 'simple');
  await host(page, live({ route: route(), can_refresh: true, reason: `${REFUSAL} The previous version keeps serving.` }));
  await page.goto('/e2e/designer-cards.html?card=live');
  const chat = page.getByRole('article', { name: 'Chat page' });
  await expect(chat.getByRole('status').first()).toContainText('Live');
  await expect(chat).toContainText('The previous version keeps serving.');
  await expect(chat).toContainText('needs a model route in a named region');
  await expect(chat.getByRole('alert')).toHaveCount(0);      // a note, not the "Going live failed" alert
  await expect(chat.getByRole('button', { name: 'Refresh knowledge' })).toBeVisible();
  await expect(chat.getByRole('button', { name: 'Stop' })).toBeVisible();
  await expect(chat.getByRole('link', { name: 'http://127.0.0.1:18470/chat' }).first()).toBeVisible();
});

test(' before Go live a customer agent with no route shows the refusal instead of a Go live button that would fail', async ({ page }) => {
  await viewAs(page, 'simple');
  const unclicked = { ...review, deliver: { clicked: false, event_id: null, available: true, reasons: [] },
    phases: [phase('understand', 'Understand', 'passed'), phase('review', 'Review', 'passed'), phase('deliver', 'Go live', 'open')] };
  const asked = (over: Record<string, unknown>) => live({ status: 'not_live', chat_url: null, api_url: null, public_key: null, snippet: null,
    allowed_origins: [], can_stop: false, can_start: false, knowledge_chunks: null, identity_secret_file: null, staff_token_file: null, ...over });
  const server = await host(page, asked({ route: route({ refused: true }) }), unclicked);
  await page.goto('/e2e/designer-cards.html?card=review');
  await expect(page.getByText(REFUSAL)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Go live' })).toHaveCount(0);
  await page.goto('/e2e/designer-cards.html?card=live');
  await expect(page.getByRole('article', { name: 'Chat page' })).toContainText(REFUSAL);
  server.set(asked({ route: null }));                          // no refusal known (a test server, an exception, an older deployer): the button stays
  await page.goto('/e2e/designer-cards.html?card=review');
  await expect(page.getByRole('button', { name: 'Go live' })).toBeVisible();
  await expect(page.getByText(REFUSAL)).toHaveCount(0);
});

// The server's managed model services (no routes file, or `policy: managed`): before Go live the sheet says, in one sentence, where the
// model calls will go and keeps the Go live button; once live the route line names the managed services in both views, never a region.
const MANAGED_NOTE = { en: "This agent runs on this server's managed model services, with no named region.",
  fa: 'این دستیار روی سرویس‌های مدل مدیریت‌شدهٔ همین سرور اجرا می‌شود و منطقهٔ مشخصی ندارد.' } as const;
for (const language of ['en', 'fa'] as const) {
  test(`before Go live on the managed route the sheet says where the model calls go and offers Go live: ${language}`, async ({ page }) => {
    await viewAs(page, 'simple');
    const unclicked = { ...review, deliver: { clicked: false, event_id: null, available: true, reasons: [] },
      phases: [phase('understand', 'Understand', 'passed'), phase('review', 'Review', 'passed'), phase('deliver', 'Go live', 'open')] };
    await host(page, live({ status: 'not_live', chat_url: null, api_url: null, public_key: null, snippet: null, allowed_origins: [],
      can_stop: false, can_start: false, knowledge_chunks: null, identity_secret_file: null, staff_token_file: null,
      route: route({ managed: true, models: {} }) }), unclicked);
    await page.goto(`/e2e/designer-cards.html?card=review${language === 'fa' ? '&lang=fa' : ''}`);
    await expect(page.getByText(MANAGED_NOTE[language])).toHaveCount(1);
    await expect(page.getByText(language === 'fa' ? 'از اپراتور بپرسید' : REFUSAL)).toHaveCount(0);
    await expect(page.locator('.spec-review-built .spec-review-actions button.ui-button--primary')).toBeVisible();
  });
}

test('a live agent on the managed route names the managed services in the Simple view, with no region', async ({ page }) => {
  await viewAs(page, 'simple');
  await host(page, live({ route: route({ managed: true }) }));
  await page.goto('/e2e/designer-cards.html?card=live');
  const chat = page.getByRole('region', { name: 'Your live agent' }).getByRole('article', { name: 'Chat page' });
  await expect(chat).toContainText("Model route: this server's managed model services · no named region");
  await expect(chat).not.toContainText(GATEWAY_LINE);
});

// Issue #134 (worktree route-wording): a refusal before the serve is not a failed serve. The host writes the refusal as the serve's `reason`
// (status `failed`, `route.refused`); both cards show it once, in the person's language, and the badge says "Not started", not "Going live failed".
const NOT_STARTED = { en: 'Not started', fa: 'شروع نشد' } as const;
const FA_REFUSAL = 'این دستیار به مشتریان خدمت می‌دهد';
const refusedStart = () => live({ status: 'failed', reason: REFUSAL, can_start: true, can_stop: false, can_refresh: false, chat_url: null, api_url: null,
  public_key: null, snippet: null, allowed_origins: [], knowledge_chunks: null, identity_secret_file: null, staff_token_file: null, route: route({ refused: true }) });
for (const language of ['en', 'fa'] as const) for (const theme of ['light', 'dark'] as const) {
  test(`Issue #134 a refused Go live shows the sentence once and reads Not started: ${language}, ${theme}`, async ({ page }) => {
    mkdirSync(SHOTS, { recursive: true });
    await viewAs(page, 'simple');
    const asked = { ...review, phases: [phase('understand', 'Understand', 'passed'), phase('review', 'Review', 'passed'), phase('deliver', 'Go live', 'open')] };
    await host(page, refusedStart(), asked);       // clicked, and not live: the review card shows the serve's state
    await page.addInitScript(value => localStorage.setItem('agentogami_theme', value), theme);
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    const suffix = language === 'fa' ? '&lang=fa' : '';
    const sentence = language === 'fa' ? FA_REFUSAL : 'needs a model route in a named region';
    for (const card of ['live', 'review']) {
      await page.goto(`/e2e/designer-cards.html?card=${card}${suffix}`);
      await page.locator('html').evaluate((element, value) => element.setAttribute('data-theme', value), theme);
      const scope = card === 'live' ? page.getByRole('article').first() : page.locator('.spec-review-requested');
      await expect(scope).toContainText(NOT_STARTED[language]);
      await expect(scope).not.toContainText(language === 'fa' ? 'فعال‌سازی ناموفق بود' : 'Going live failed');
      await expect(page.getByText(sentence)).toHaveCount(1);
      await expect(page.getByRole('alert')).toHaveCount(0);
      await page.screenshot({ path: join(SHOTS, `refused-${card}-${language}-${theme}.png`), fullPage: true });
    }
  });
}

test('Issue #134 a real failed serve keeps "Going live failed" and its own reason', async ({ page }) => {
  await viewAs(page, 'simple');
  await host(page, live({ status: 'failed', reason: 'the image could not be built', can_start: true, route: route() }));
  await page.goto('/e2e/designer-cards.html?card=live');
  const chat = page.getByRole('article', { name: 'Chat page' });
  await expect(chat).toContainText('Going live failed');
  await expect(chat.getByRole('alert')).toContainText('the image could not be built');
});

// Evidence: both themes, both languages: the line, a long one on a phone, no sideways scroll. Screenshots: LIVE_ROUTE_DIR.
const SHOTS = process.env.LIVE_ROUTE_DIR ?? join(process.cwd(), '../build/live-route-shots');
const WORDS = { en: { gateway: GATEWAY_LINE, direct: 'Amazon Bedrock · eu-central-1 (one region) · main: Claude Sonnet 5.5', label: 'Model route:' },
  fa: { gateway: 'سرویس آزمایشی agentogami · بدون منطقه', direct: 'Amazon Bedrock · eu-central-1 (یک منطقه) · اصلی: Claude Sonnet 5.5', label: 'مسیر مدل:' } } as const;
for (const language of ['en', 'fa'] as const) for (const width of [1280, 390] as const) for (const theme of ['light', 'dark'] as const) {
  test(` the model route line: ${language}, ${width}px, ${theme}`, async ({ page }) => {
    mkdirSync(SHOTS, { recursive: true });
    await viewAs(page, 'advanced');   // the test service's line shows in Advanced (a named route shows in both)
    const server = await host(page, live({ route: route() }));
    await page.addInitScript(value => localStorage.setItem('agentogami_theme', value), theme);
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto(`/e2e/designer-cards.html?card=live${language === 'fa' ? '&lang=fa' : ''}`);
    await page.locator('html').evaluate((element, value) => element.setAttribute('data-theme', value), theme);
    const chat = page.getByRole('article', { name: language === 'fa' ? /.+/ : 'Chat page' }).first();
    await expect(chat).toContainText(`${WORDS[language].label} ${WORDS[language].gateway}`);
    expect((await page.locator('html').getAttribute('dir')) ?? 'ltr').toBe(language === 'fa' ? 'rtl' : 'ltr');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll').toBe(true);
    await page.screenshot({ path: join(SHOTS, `route-gateway-${language}-${width}-${theme}.png`), fullPage: true });
    server.set(live({ route: DIRECT }));
    await page.reload();
    await expect(page.getByRole('region').first()).toContainText(WORDS[language].direct);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll').toBe(true);
    await page.screenshot({ path: join(SHOTS, `route-direct-${language}-${width}-${theme}.png`), fullPage: true });
  });
}

// The designer-cards page renders in English only (it reads no Studio language); the Persian line is checked for its key in the message files.
for (const language of ['en'] as const) {
  test(` a live agent whose staff notices are off says so in one line and where to switch them on, and nothing when on (${language})`, async ({ page }, info) => {
    await viewAs(page, 'simple');
    let on = false;
    await host(page, live());
    await page.route('**/api/workspaces/ws1/live-notices', route => route.fulfill({ json: { on, account: null, address: null, accounts: [] } }));
    await page.goto('/e2e/designer-cards.html?card=live');
    const line = page.getByRole('note').filter({ has: page.getByRole('link', { name: /^Switch notices on/ }) });
    await expect(line).toContainText('Your team is not emailed when this agent waits for them');
    await expect(line.getByRole('link')).toHaveAttribute('href', '/inbox');
    const shots = process.env.HANDOFF_SHOTS;
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `sideways scroll at ${width}`).toBe(true);
      const path = shots ? join(shots, `live-panel-notices-off-${language}-${width}.png`) : info.outputPath(`notices-off-${language}-${width}.png`);
      if (shots) mkdirSync(shots, { recursive: true });
      await page.screenshot({ path, fullPage: true });
    }
    on = true;
    await page.reload();
    await expect(page.getByRole('region', { name: 'Your live agent' }).getByRole('status').first()).toBeVisible();
    await expect(page.locator('.live-notices-off')).toHaveCount(0);
  });
}

// Journey stops 2 and 5: a refusal the host finds after the click (the plan's, on a later request; the server's capacity) is worded by its
// neutral code in the person's language, never the server's English sentence. A plan refusal opens the payment dialog the click's own
// 402 opens (once by itself, again from its button); capacity says the operator has been told and to try again shortly, and opens nothing.
const REFUSED_WORDS = {
  plan_required: { en: 'Your plan has no room for another live agent', fa: 'طرح شما جای دستیار فعال دیگری ندارد' },
  capacity: { en: 'This service is at capacity right now. Its operator has been told; please try again shortly.', fa: 'این سرویس اکنون به ظرفیت کامل رسیده است' },
} as const;
const SERVER_ENGLISH = 'Server sentence that must not be shown.';
for (const code of ['plan_required', 'capacity'] as const) for (const language of ['en', 'fa'] as const) {
  test(`a Go live refused later (${code}) is worded by its code with its next step: ${language}`, async ({ page }) => {
    await viewAs(page, 'simple');
    await page.addInitScript(() => {
      const w = window as unknown as { asked?: string[] };
      w.asked = [];
      window.addEventListener('agentogami:payment-needed', event => { w.asked!.push((event as CustomEvent<{ code: string }>).detail.code); });
    });
    await host(page, live({ status: 'failed', reason: SERVER_ENGLISH, refusal_code: code, can_start: true, can_stop: false, chat_url: null,
      api_url: null, public_key: null, snippet: null, allowed_origins: [], knowledge_chunks: null }));
    await page.goto(`/e2e/designer-cards.html?card=live${language === 'fa' ? '&lang=fa' : ''}`);
    const chat = page.getByRole('article').first();
    await expect(chat.getByRole('alert')).toContainText(REFUSED_WORDS[code][language]);
    await expect(page.getByText(SERVER_ENGLISH)).toHaveCount(0);
    await expect(chat).toContainText(language === 'fa' ? 'شروع نشد' : 'Not started');
    const asked = () => page.evaluate(() => (window as unknown as { asked: string[] }).asked);
    if (code === 'plan_required') {
      await expect.poll(asked).toEqual(['plan_required']);       // by itself, once
      await chat.getByRole('button', { name: language === 'fa' ? 'دیدن طرح‌ها' : 'See plans' }).click();
      await expect.poll(asked).toEqual(['plan_required', 'plan_required']);
    } else {
      await expect(chat.getByRole('button', { name: /See plans|دیدن طرح‌ها/ })).toHaveCount(0);
      expect(await asked()).toEqual([]);
    }
  });
}

// Production free-plan pass: Go live answered 402 plan_required at the click. The payment hook carries the server's own sentence for whatever
// dialog answers it, and the panel is not "That did not work": declining the upgrade leaves it as it was before the click, with no error line.
const PLAN_SENTENCE = 'Your plan includes one live agent, and it is live already. Upgrade your plan to put this agent live.';
for (const [what, open] of [['Start again', 'button'], ['Refresh', 'refresh']] as const) {
  test(`a Go live click answered by a plan refusal (${what}) hands the server's sentence to the payment dialog and leaves no error line`, async ({ page }) => {
    await viewAs(page, 'simple');
    await page.addInitScript(() => {
      const w = window as unknown as { asked?: { code: string; message?: string }[] };
      w.asked = [];
      window.addEventListener('agentogami:payment-needed', event => { w.asked!.push((event as CustomEvent<{ code: string; message?: string }>).detail); });
    });
    const first = open === 'button' ? live({ status: 'stopped', can_stop: false, can_start: true }) : live(FRESH);
    await host(page, first);
    await page.route('**/api/workspaces/ws1/designer/live/start', route => route.fulfill({ status: 402,
      json: { detail: { code: 'plan_required', message: PLAN_SENTENCE } } }));
    await page.goto('/e2e/designer-cards.html?card=live');
    const panel = page.getByRole('region', { name: 'Your live agent' });
    const before = await panel.getByRole('status').first().innerText();
    if (open === 'button') await panel.getByRole('button', { name: 'Start again' }).click();
    else {
      await panel.getByRole('button', { name: 'Refresh knowledge' }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Refresh now' }).click();
    }
    await expect.poll(() => page.evaluate(() => (window as unknown as { asked: unknown[] }).asked)).toEqual([{ code: 'plan_required', message: PLAN_SENTENCE }]);
    await expect(page.getByText('That did not work')).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);   // the refresh confirm closes; the payment dialog is the hook's listener's (none here)
    await expect(panel.getByRole('status').first()).toHaveText(before);
  });
}

test('a refusal code Studio does not know is read as none: the host sentence shows as before', async ({ page }) => {
  await viewAs(page, 'simple');
  await host(page, live({ status: 'failed', reason: 'The agent could not be packaged: x.', refusal_code: 'a_future_code', can_start: true }));
  await page.goto('/e2e/designer-cards.html?card=live');
  await expect(page.getByText('The agent could not be packaged: x.')).toBeVisible();
});
