import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { shot } from './e2e-b-lib';

// a live customer agent's own chat page and widget, served by the platform under /agents/<slug>/ (hosts/agent_gateway.py,
// the visitor's door): /agents/<slug>/<file> is the agent's own /<file>, /agents/<slug>/widget/v1/... its public channel. The spec
// builds the REAL page and widget (vite.config.ts, vite.widget.config.ts) into a temporary folder (never the watched dist/) and plays
// the gateway with page.route. The page and the widget must ask for nothing outside the agent's path: the platform's own /assets/
// and /widget/ are Studio's, not the agent's. The same build still works at the agent's own address (/chat), as before.
const ui = join(dirname(fileURLToPath(import.meta.url)), '..');
const SLUG = 'nan-e-khoneh-abc234';
const PLATFORM = 'http://platform.test';
const AGENT = 'http://agent.test';
const SHOP = 'http://shop.test';
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml', '.png': 'image/png' };
const config = { public_key: 'gl0123456789abcdef012345', title: 'Nan e khoneh', language: 'auto', direction: 'auto',
  signed_identity: false, max_input_chars: 4000, feedback: false };
// The policy the platform's gateway sends with the page and its files (hosts/agent_gateway.py CHAT_PAGE_CSP; a Python test checks this
// line holds it exactly). The page must work under it: any violation fails the test.
const CHAT_PAGE_CSP = "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
let dist = '';

test.beforeAll(() => {
  dist = mkdtempSync(join(tmpdir(), 'd509-public-chat-'));
  for (const args of [['build', '--outDir', dist, '--emptyOutDir'], ['build', '--config', 'vite.widget.config.ts']]) {
    const run = spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', ...args], { cwd: ui, encoding: 'utf8',
      env: { ...process.env, AGENTOGAMI_WIDGET_OUT: dist } });
    if (run.status !== 0) throw new Error(`vite ${args.join(' ')} failed:\n${run.stdout}\n${run.stderr}`);
  }
});

/** The gateway (and, at `AGENT`, the agent's own address): the built files and the public channel, under `prefix`. Every request
 * to `origin` outside `prefix` is recorded and refused. */
async function serve(page: Page, origin: string, prefix: string, run: Record<string, unknown> = { state: 'done',
  answer: 'Fresh bread every morning.', citations: [] }, title = config.title) {
  const outside: string[] = [];
  const asked: string[] = [];
  const cors = { 'Access-Control-Allow-Origin': SHOP, Vary: 'Origin' };
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === SHOP) {
      return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body><h1>Shop</h1>
        <script src="${PLATFORM}/agents/${SLUG}/widget.js" data-key="${config.public_key}" data-host="${PLATFORM}/agents/${SLUG}" async></script>
        </body></html>` });
    }
    if (url.origin !== origin) return route.abort();
    asked.push(url.pathname);
    if (!url.pathname.startsWith(prefix)) {
      outside.push(url.pathname);
      return route.fulfill({ status: 404, body: 'Not found' });
    }
    const rest = url.pathname.slice(prefix.length);
    if (rest === 'widget/v1/config') return route.fulfill({ json: { ...config, title }, headers: cors });
    if (rest === 'widget/v1/session') return route.fulfill({ status: 201, json: { token: 'wst1.fixture.token',
      expires_at: Math.floor(Date.now() / 1000) + 3600, identified: false } });
    if (rest === 'widget/v1/messages') return route.fulfill({ status: 202, json: { run_id: 'run_fixture', conversation_id: 'c'.repeat(24) } });
    if (rest === 'widget/v1/runs/run_fixture/events') return route.fulfill({ contentType: 'text/event-stream',
      body: 'event: activity\ndata: {"step": "search", "state": "started"}\n\nevent: refresh\ndata: {}\n\n' });
    if (rest === 'widget/v1/runs/run_fixture') return route.fulfill({ json: { run_id: 'run_fixture', ...run } });
    const file = join(dist, rest === 'chat' ? 'chat.html' : rest);
    if (rest.includes('..') || !existsSync(file)) return route.fulfill({ status: 404, body: 'Not found' });
    return route.fulfill({ body: readFileSync(file), contentType: TYPES[extname(file)] ?? 'application/octet-stream',
      headers: { 'Content-Security-Policy': CHAT_PAGE_CSP, 'X-Content-Type-Options': 'nosniff' } });
  });
  return { outside, asked };
}

for (const [where, origin, prefix] of [['the platform, under the agent\'s path', PLATFORM, `/agents/${SLUG}/`],
  ['the agent\'s own address', AGENT, '/']] as const) {
  test(` the chat page loads its own files and talks to its own agent from ${where}`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (/Content Security Policy|Refused to/i.test(message.text())) errors.push(message.text()); });
    await page.addInitScript(() => document.addEventListener('securitypolicyviolation',
      event => console.error(`Refused to load: ${event.violatedDirective} ${event.blockedURI}`)));
    const seen = await serve(page, origin, prefix);
    await page.goto(`${origin}${prefix}chat`);
    await expect(page).toHaveTitle('Nan e khoneh');
    await page.getByRole('textbox').fill('Do you bake on Sundays?');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByRole('log')).toContainText('Fresh bread every morning.', { timeout: 15_000 });
    expect(seen.outside, 'nothing outside the agent\'s path').toEqual([]);
    expect(seen.asked.filter(path => path.startsWith(`${prefix}assets/`) && path.endsWith('.js')).length).toBeGreaterThan(0);
    expect(seen.asked).toContain(`${prefix}theme-init.js`);
    expect(seen.asked).toContain(`${prefix}widget/v1/session`);
    expect(errors).toEqual([]);
  });
}

for (const [where, origin, prefix] of [['the platform, under the agent\'s path', PLATFORM, `/agents/${SLUG}/`],
  ['the agent\'s own address', AGENT, '/']] as const) for (const width of [390, 1280]) {
  test(`the browser tab of the chat page at ${width} px carries the agent's name, from ${where}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    await serve(page, origin, prefix);
    await page.goto(`${origin}${prefix}chat`);
    await expect(page).toHaveTitle('Nan e khoneh');
    await expect(page.getByRole('heading', { level: 1, name: 'Nan e khoneh' })).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page).toHaveTitle('Nan e khoneh');             // and it stays: nothing puts the plain "Chat" back
  });
}

test(' the widget snippet the live view gives loads the script from the platform and talks to the agent under its path', async ({ page }) => {
  const seen = await serve(page, PLATFORM, `/agents/${SLUG}/`);
  await page.goto(`${SHOP}/`);
  await expect(page.getByRole('button', { name: 'Chat with us' })).toBeVisible();
  expect(seen.asked).toEqual([`/agents/${SLUG}/widget.js`, `/agents/${SLUG}/widget/v1/config`]);
  expect(seen.outside).toEqual([]);
});

for (const [language, sentence] of [['en', 'This assistant has reached its limit for today. Please come back tomorrow, or contact the business directly.'],
  ['fa', 'این دستیار به سقف امروزش رسیده است. لطفاً فردا دوباره سر بزنید یا مستقیماً با کسب‌وکار تماس بگیرید.']] as const) {
  test.describe(`a page in ${language}`, () => {
    test.use({ locale: language === 'fa' ? 'fa-IR' : 'en-US' });
    test(`a visitor whose message the agent's day limit stopped reads that it is done for today (${language}), with no amount`, async ({ page }) => {
      await serve(page, PLATFORM, `/agents/${SLUG}/`, { state: 'failed', answer: '', citations: [], failure: 'day_limit' });
      await page.goto(`${PLATFORM}/agents/${SLUG}/chat`);
      await page.getByRole('textbox').fill(language === 'fa' ? 'یکشنبه‌ها باز هستید؟' : 'Do you bake on Sundays?');
      await page.getByRole('button', { name: language === 'fa' ? 'ارسال' : 'Send' }).click();
      const log = page.getByRole('log');
      await expect(log).toContainText(sentence, { timeout: 15_000 });
      for (const word of ['budget', 'key', 'owner', 'USD', 'Please try again', 'دوباره تلاش']) await expect(log).not.toContainText(word);
    });
  });
}

for (const [failure, sentence] of [['unavailable', 'This assistant cannot answer right now. Please try again later.'],
  ['byok_key_unavailable', 'That did not work. Please try again.']] as const) {
  test(`a public visitor whose message failed (${failure}) reads a neutral sentence, never that the owner's key is missing`, async ({ page }) => {
    await serve(page, PLATFORM, `/agents/${SLUG}/`, { state: 'failed', answer: '', citations: [], failure });
    await page.goto(`${PLATFORM}/agents/${SLUG}/chat`);
    await page.getByRole('textbox').fill('Do you bake on Sundays?');
    await page.getByRole('button', { name: 'Send' }).click();
    const log = page.getByRole('log');
    await expect(log).toContainText(sentence, { timeout: 15_000 });
    for (const word of ['key', 'Models', 'provider', 'owner']) await expect(log).not.toContainText(word);
    await expect(log.getByRole('link')).toHaveCount(0);
  });
}

for (const title of ['Bakery Customer Assistant', 'Bakery Customer Assistant for the Old Town and the Riverside Market Stalls on Weekends']) {
  test(`on a phone the chat page's header keeps the agent's name to one or two lines once a conversation started (${title.length} letters)`, async ({ page }) => {
    // QA walk 2026-12-14: beside "New conversation" the name wrapped to three lines at 390 px
    await page.setViewportSize({ width: 390, height: 844 });
    await serve(page, PLATFORM, `/agents/${SLUG}/`, undefined, title);
    await page.goto(`${PLATFORM}/agents/${SLUG}/chat`);
    await page.getByRole('textbox').fill('Do you deliver on Sundays?');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByRole('log')).toContainText('Fresh bread every morning.', { timeout: 15_000 });
    const restart = page.getByRole('button', { name: 'New conversation' });
    await expect(restart).toBeVisible();
    const heading = page.getByRole('heading', { level: 1, name: title });
    const box = await heading.evaluate(node => ({ height: node.getBoundingClientRect().height, line: parseFloat(getComputedStyle(node).lineHeight),
      cut: node.scrollHeight > node.clientHeight + 1 }));
    const lines = Math.round(box.height / box.line);
    expect(lines, 'the name takes one or two lines').toBeLessThanOrEqual(2);
    if (title.length < 30) expect(lines, 'a usual name fits on one line').toBe(1);
    else expect(box.cut, 'a very long name ends in an ellipsis').toBe(true);
    // the header row stays one row: the button sits beside the name, inside the page
    const [name, button] = await Promise.all([heading.boundingBox(), restart.boundingBox()]);
    expect(button!.x + button!.width).toBeLessThanOrEqual(390);
    expect(Math.abs((button!.y + button!.height / 2) - (name!.y + name!.height / 2))).toBeLessThan(12);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await shot(page, `public-chat-header-390-${title.length}`);
  });
}
