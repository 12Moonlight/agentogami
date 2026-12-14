import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { activity, mockHost, refresh, type Source } from './chat-fixtures';

// the screenshot tour of the delivered chat page and widget, for the owner's review (evidence, not a gate): the empty state with its
// starters, a pending answer with its steps, a finished answer with folded steps and sources, each in English (left to right) and Persian (right to
// left), light and dark, desktop and phone width; then the widget open. The folder is CHAT_SHOTS_DIR (outside the repo).
const out = process.env.CHAT_SHOTS_DIR ?? join(tmpdir(), 'public-chat-shots');
const ui = join(dirname(fileURLToPath(import.meta.url)), '..');
const T0 = new Date('2026-11-07T10:00:00Z').getTime();
mkdirSync(out, { recursive: true });

const copy = {
  en: { question: 'What does the plan cost, and where do I read about it?', locale: 'en-US', send: /^Send$/,
    answer: 'The **Team plan** costs 10 a month, billed yearly.\n\n- Up to 5 people\n- Email support in one working day\n\nThe setup guide has the steps to get started.',
    sources: [{ title: 'Setup_guide.pdf', url: null }, { title: 'Price_list_2026.xlsx', url: null }, { title: 'https://www.example.test/pricing/', url: 'https://www.example.test/pricing/' }] as Source[],
    starters: ['What does the plan cost?', 'How do I get started?', 'Can I cancel any time?'] },
  fa: { question: 'هزینهٔ طرح تیمی چقدر است و کجا می‌توانم دربارهٔ آن بخوانم؟', locale: 'fa-IR', send: /^ارسال$/,
    answer: 'هزینهٔ **طرح تیمی** ماهی ۱۰ دلار است و سالانه صورت‌حساب می‌شود.\n\n- حداکثر ۵ نفر\n- پشتیبانی ایمیلی در یک روز کاری\n\nراهنمای راه‌اندازی مراحل شروع را دارد (Setup guide).',
    sources: [{ title: '615_تأثیر_فناوری.pdf', url: null }, { title: 'آلمان-960920.docx', url: null }, { title: 'https://www.example.test/pricing/', url: 'https://www.example.test/pricing/' }] as Source[],
    starters: ['هزینهٔ طرح چقدر است؟', 'چطور شروع کنم؟', 'آیا هر زمان می‌توانم لغو کنم؟'] },
};
const viewports = [['1440', { width: 1440, height: 800 }], ['390', { width: 390, height: 844 }]] as const;

async function prepare(page: Page, theme: 'light' | 'dark', size: { width: number; height: number }) {
  await page.addInitScript(value => localStorage.setItem('agentogami_theme', value), theme);
  await page.emulateMedia({ colorScheme: theme });
  await page.setViewportSize(size);
}
async function openFrozen(page: Page) {
  await page.clock.install({ time: T0 });
  await page.goto('/chat.html');
  await expect(page.locator('section.chat-surface')).toBeVisible();
  await page.clock.pauseAt(T0 + 60_000);
}
async function noSideways(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

for (const lang of ['en', 'fa'] as const) {
  const words = copy[lang];
  const direction = lang === 'en' ? 'ltr' : 'rtl';
  test.describe(`chat page, ${lang}`, () => {
    test.use({ locale: words.locale });
    for (const [width, size] of viewports) {
      for (const theme of ['light', 'dark'] as const) {
        const name = (state: string) => join(out, `chat-${state}-${lang}-${direction}-${theme}-${width}.png`);

        test(`empty, pending and finished (${lang}, ${theme}, ${width})`, async ({ page }) => {
          await prepare(page, theme, size);
          const host = await mockHost(page, { hold: true, result: { state: 'working', answer: '' }, config: { starters: words.starters, feedback: true, title: lang === 'en' ? 'Shop helper' : 'دستیار فروشگاه' } });
          await openFrozen(page);
          await expect(page.getByRole('list', { name: /^(Suggested questions|پرسش‌های پیشنهادی)$/ })).toBeVisible();
          await page.screenshot({ path: name('empty') });
          await noSideways(page);

          await page.getByRole('textbox').fill(words.question);
          await page.getByRole('button', { name: words.send }).click();
          await expect(page.locator('.chat-dots')).toBeVisible();
          await page.clock.runFor(12_000);
          host.release(activity('search', 'started') + activity('search', 'done') + activity('read', 'started') + activity('read', 'done') + activity('search', 'started'));
          await expect(page.locator('.chat-turn--agent .chat-step')).toHaveCount(3);
          await page.screenshot({ path: name('pending') });
          await noSideways(page);
          await page.getByRole('button', { name: /^(Stop|توقف)$/ }).click();   // a second turn follows below on a fresh conversation

          await page.getByRole('button', { name: /^(New conversation|گفتگوی جدید)$/ }).click();
          host.hold = true;
          host.result = { state: 'working', answer: '' };
          await page.getByRole('textbox').fill(words.question);
          await page.getByRole('button', { name: words.send }).click();
          await expect(page.locator('.chat-dots')).toBeVisible();
          await page.clock.runFor(24_000);
          host.result = { state: 'done', answer: words.answer, citations: words.sources };
          host.release(activity('search', 'started') + activity('search', 'done') + activity('read', 'started') + activity('read', 'done') + activity('work', 'started') + activity('work', 'done') + refresh);
          await expect(page.locator('.chat-turn--agent .chat-copy')).toHaveCount(1);
          await expect(page.getByRole('list', { name: /^(Sources|منابع)$/ })).toBeVisible();
          await page.screenshot({ path: name('finished') });
          await noSideways(page);
        });
      }
    }
  });
}

// ---- the widget open -------------------------------------------------------------------------------------------------------------

const AGENT = 'http://agent.test';
const SHOP = 'http://shop.test';
let widgetDir = '';
test.describe('widget', () => {
  test.beforeAll(() => {
    widgetDir = mkdtempSync(join(tmpdir(), 'd522-shots-widget-'));
    const run = spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--config', 'vite.widget.config.ts'], { cwd: ui, encoding: 'utf8',
      env: { ...process.env, AGENTOGAMI_WIDGET_OUT: widgetDir } });
    if (run.status !== 0 || !existsSync(join(widgetDir, 'widget.js'))) throw new Error(`widget build failed:\n${run.stdout}\n${run.stderr}`);
  });
  for (const lang of ['en', 'fa'] as const) {
    const words = copy[lang];
    test.describe(`widget, ${lang}`, () => {
      test.use({ locale: words.locale });
      for (const [width, theme] of [['1440', 'light'], ['1440', 'dark'], ['390', 'light']] as const) {
        test(`widget open (${lang}, ${theme}, ${width})`, async ({ page }) => {
          await page.setViewportSize(width === '1440' ? { width: 1440, height: 800 } : { width: 390, height: 844 });
          await page.emulateMedia({ colorScheme: theme });
          await mockHost(page, { corsOrigin: SHOP, result: { answer: words.answer, citations: words.sources }, events: activity('search', 'started') + activity('search', 'done') + activity('read', 'started') + activity('read', 'done') + refresh,
            config: { public_key: 'pk_fixture_0123456789ab', starters: words.starters, title: lang === 'en' ? 'Shop helper' : 'دستیار فروشگاه' } });
          await page.route(`${SHOP}/**`, route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Shop</title></head>
            <body style="font-family: sans-serif; margin: 2rem"><h1 id="shop">The shop</h1><p>Welcome to the shop. Everything is made to order and ships within a week.</p>
            <script src="${AGENT}/widget.js" data-key="pk_fixture_0123456789ab" data-host="${AGENT}" data-theme="${theme}" async></script></body></html>` }));
          await page.route(`${AGENT}/widget.js`, route => route.fulfill({ body: readFileSync(join(widgetDir, 'widget.js')), contentType: 'text/javascript; charset=utf-8' }));
          await page.goto(`${SHOP}/`);
          await page.getByRole('button', { name: /^(Chat with us|گفتگو با ما)$/ }).click();
          await expect(page.getByRole('list', { name: /^(Suggested questions|پرسش‌های پیشنهادی)$/ })).toBeVisible();
          await page.screenshot({ path: join(out, `widget-empty-${lang}-${theme}-${width}.png`) });
          await page.getByRole('textbox').fill(words.question);
          await page.getByRole('button', { name: words.send }).click();
          await expect(page.locator('.chat-turn--agent .chat-copy')).toHaveCount(1);
          await page.screenshot({ path: join(out, `widget-answer-${lang}-${theme}-${width}.png`) });
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        });
      }
    });
  }
});
