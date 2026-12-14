import { expect, test, type Page } from '@playwright/test';
import { visibleTextProblems } from '../src/components/ui/plain-words.mjs';

// P39 ( rung 2): a finished answer shows where it came from. The public channel is mocked at the network edge
// with the shape hosts/delivery_widget.py gives (`GET /widget/v1/runs/{id}` -> {run_id, state, answer, citations}): a page
// is a link, a document is a name, and an answer that cited nothing shows no list at all. English and Persian (right to
// left), desktop and phone width, both themes.
type Source = { title: string; url: string | null };
const config = { public_key: 'pk_fixture_0123456789ab', title: 'Shop helper', language: 'auto', direction: 'auto',
  signed_identity: false, max_input_chars: 4000, feedback: false };
const pricing: Source = { title: 'https://www.acme-demo.test/pricing/', url: 'https://www.acme-demo.test/pricing/' };
const guide: Source = { title: 'Setup guide.pdf', url: null };
const persianGuide: Source = { title: 'راهنمای قیمت.pdf', url: null };
const veryLong: Source = { title: `https://www.acme-demo.test/${'a-very-long-page-name-'.repeat(8)}`, url: `https://www.acme-demo.test/${'a-very-long-page-name-'.repeat(8)}` };
const idShapes = [/\bws_[0-9a-f]{8,}\b/i, /\brun_[0-9a-f]{16,}\b/i, /\bwst1\./];

async function host(page: Page, answer: string, citations: Source[]) {
  await page.route('**/widget/v1/config', route => route.fulfill({ json: config }));
  await page.route('**/widget/v1/session', route => route.fulfill({ status: 201, json: {
    token: 'wst1.fixture.token', expires_at: Math.floor(Date.now() / 1000) + 3600, identified: false } }));
  await page.route('**/widget/v1/messages', route => route.fulfill({ status: 202, json: { run_id: 'run_fixture', conversation_id: 'conversation-1' } }));
  await page.route('**/widget/v1/runs/run_fixture/events', route => route.fulfill({
    contentType: 'text/event-stream', body: 'event: activity\ndata: {"step": "search", "state": "started"}\n\nevent: refresh\ndata: {}\n\n' }));
  await page.route('**/widget/v1/runs/run_fixture', route => route.fulfill({ json: { run_id: 'run_fixture', state: 'done', answer, citations } }));
}

async function ask(page: Page, text: string) {
  await page.getByRole('textbox').fill(text);
  await page.getByRole('button', { name: /^(Send|ارسال)$/ }).click();
}

async function noSideways(page: Page, what: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${what} scrolls sideways`).toBe(true);
}

for (const [width, size] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  for (const theme of ['light', 'dark'] as const) {
    test(`P39 an answer shows its sources: a page is a link, a document is a name (${width}, ${theme})`, async ({ page }, info) => {
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(value => localStorage.setItem('agentogami_theme', value), theme);
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize(size);
      await host(page, 'The plan costs **10** a month.', [pricing, guide, veryLong]);
      await page.goto('/chat.html');
      await ask(page, 'What does it cost?');
      const log = page.getByRole('log');
      await expect(log).toContainText('The plan costs', { timeout: 15_000 });
      const list = log.getByRole('list', { name: 'Sources' });
      await expect(list).toBeVisible();
      await expect(log.getByText('Sources', { exact: true }).first()).toBeVisible();
      await expect(list.getByRole('listitem')).toHaveCount(3);
      const link = list.getByRole('link', { name: pricing.title });
      await expect(link).toHaveAttribute('href', pricing.url!);
      await expect(link).toHaveAttribute('target', '_blank');
      await expect(link).toHaveAttribute('rel', /noopener/);
      await expect(list.getByText('Setup guide', { exact: true }), 'a document shows a readable title, without its extension').toBeVisible();
      await expect(list.getByText(guide.title, { exact: true })).toHaveCount(0);
      await expect(list.getByRole('link', { name: 'Setup guide' }), 'a document is not a link').toHaveCount(0);
      await expect(list.getByRole('link')).toHaveCount(2);
      const text = await page.locator('body').innerText();
      expect(visibleTextProblems(text, [])).toEqual([]);
      for (const shape of idShapes) expect(text, 'shows an identifier').not.toMatch(shape);
      if (width === 'phone') {
        await noSideways(page, 'chat page');
        const box = await list.boundingBox();
        expect(box!.x + box!.width, 'the list stays inside the phone').toBeLessThanOrEqual(390);
      }
      await page.screenshot({ path: info.outputPath(`sources-${width}-${theme}.png`), fullPage: true });
      expect(errors).toEqual([]);
    });
  }
}

// Design review v3: a person who never chose a theme gets their system's, on the served chat page (not the Studio's dark default).
for (const scheme of ['light', 'dark'] as const) {
  test(`the chat page with no stored theme follows the system (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await host(page, 'Hello.', []);
    await page.goto('/chat.html');
    await expect(page.locator('section.chat-surface')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
  });
}

// Design review v3: the served chat page sets Persian in Vazirmatn's Arabic-script subset only; English stays in the system font.
test.describe('Persian font', () => {
  test.use({ locale: 'fa-IR' });
  test('the chat page loads Vazirmatn for Persian letters and for nothing else', async ({ page }) => {
    await host(page, 'سلام.', []);
    await page.goto('/chat.html');
    await expect(page.locator('section.chat-surface')).toBeVisible();
    const faces = await page.evaluate(async () => ({
      persian: (await document.fonts.load('16px "Vazirmatn Variable"', 'سلام')).map(face => face.status),
      latin: (await document.fonts.load('16px "Vazirmatn Variable"', 'Hello')).length }));
    expect(faces).toEqual({ persian: ['loaded'], latin: 0 });
  });
});

test('P39 an answer that cited nothing shows no sources', async ({ page }) => {
  await host(page, 'Hello! How can I help?', []);
  await page.goto('/chat.html');
  await ask(page, 'Hi');
  const log = page.getByRole('log');
  await expect(log).toContainText('Hello! How can I help?', { timeout: 15_000 });
  await expect(log.getByText('Sources')).toHaveCount(0);
  await expect(page.getByRole('list', { name: 'Sources' })).toHaveCount(0);
  await expect(page.locator('.chat-sources')).toHaveCount(0);
});

test('P39 an answer from a host that sends no list shows no sources', async ({ page }) => {
  await host(page, 'Hello again.', undefined as unknown as Source[]);
  await page.goto('/chat.html');
  await ask(page, 'Hi');
  await expect(page.getByRole('log')).toContainText('Hello again.', { timeout: 15_000 });
  await expect(page.locator('.chat-sources')).toHaveCount(0);
});

test.describe('P39 Persian', () => {
  test.use({ locale: 'fa-IR' });

  test('the sources are in Persian, lay out right to left, and each name takes its own direction', async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await host(page, 'قیمت طرح ۱۰ در ماه است.', [pricing, persianGuide]);
    await page.goto('/chat.html');
    await expect(page.locator('section.chat-surface')).toHaveAttribute('dir', 'rtl');
    await ask(page, 'قیمت چقدر است؟');
    const log = page.getByRole('log');
    await expect(log).toContainText('قیمت طرح', { timeout: 15_000 });
    const list = log.getByRole('list', { name: 'منابع' });
    await expect(list).toBeVisible();
    await expect(log.getByText('منابع', { exact: true }).first()).toBeVisible();
    await expect(list.getByRole('link', { name: pricing.title })).toHaveAttribute('href', pricing.url!);
    await expect(list.getByText('راهنمای قیمت', { exact: true })).toBeVisible();
    // The page is mirrored: the agent's side is the right edge, and the sources start there too.
    const answer = await page.locator('.chat-turn--agent .chat-bubble').boundingBox();
    const sources = await page.locator('.chat-sources').boundingBox();
    // the sources are chips that wrap over the whole column, so the first one (the list's start) is what sits on the right
    const first = await list.locator('.chat-source').first().boundingBox();
    expect(first!.x + first!.width / 2).toBeGreaterThan(390 / 2);
    expect(Math.abs((sources!.x + sources!.width) - (answer!.x + answer!.width)) < 120, 'the list sits under the answer').toBe(true);
    const directions = await list.locator('.chat-source bdi').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).direction));
    expect(directions).toEqual(['ltr', 'rtl']);
    await noSideways(page, 'Persian chat page');
    await page.screenshot({ path: info.outputPath('sources-persian-phone.png'), fullPage: true });
  });

  test('a Persian answer that cited nothing shows no sources', async ({ page }) => {
    await host(page, 'سلام! چطور می‌توانم کمک کنم؟', []);
    await page.goto('/chat.html');
    await ask(page, 'سلام');
    await expect(page.getByRole('log')).toContainText('چطور می‌توانم کمک کنم', { timeout: 15_000 });
    await expect(page.getByText('منابع')).toHaveCount(0);
    await expect(page.locator('.chat-sources')).toHaveCount(0);
  });
});

test('REVIEW.md Phase A review 7: the served chat input is 16 px (a smaller one makes a phone zoom the page on focus)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await host(page, 'Hello! How can I help?', []);
  await page.goto('/chat.html');
  expect(await page.locator('.chat-input').first().evaluate(node => parseFloat(getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(16);
});
