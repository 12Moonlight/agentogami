import { viewAs } from './view-as';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openAgentTab } from './agent-tabs';
import { PHONE, persian, shot } from './e2e-b-lib';
import { NOW, host, token, wid } from './e2e-b-agent-host';
import { liveNow } from './agent-page-fixtures';
import { viewStorageKey } from '../src/store/viewKey';

// M6 part B (05.57): the Agent page in Persian. Studio's own words (tabs, headings, cards, the blueprint's fixed host sentences)
// are Persian and right to left; the client's and the host's words are shown exactly as written; Advanced stays English and left
// to right; English is exactly what it was. The host is answered at the network edge (e2e-b-agent-host.ts).
const rawHash = /[0-9a-f]{24,}/i;

const tabsRow = (page: Page) => page.getByRole('navigation', { name: 'Agent tabs', exact: true }).getByRole('link');
const pageRoot = (page: Page) => page.getByRole('region', { name: 'Agent page', exact: true });
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth
  && (document.querySelector('.agent-page-content')?.scrollWidth ?? 0) <= (document.querySelector('.agent-page-content')?.clientWidth ?? 0) + 1);
/** A locator's text without the invisible direction marks that set a host-written name apart in a Persian sentence. */
const plain = async (locator: Locator) => (await locator.innerText()).replace(/[\u2066-\u2069]/g, '');
// Slice 5: three tabs, Talk, Conversations and Settings; everything technical is an Advanced section.
const faTabs = ['گفتگو با طراح', 'استفاده از دستیار', 'گفتگوهای کاربران', 'تنظیمات'];

test('M6b Persian Agent page: root direction, tabs, header, breadcrumb, blueprint host phrases (desktop)', async ({ page }) => {
  await viewAs(page, 'advanced');   // the right-hand panel and the blueprint are Advanced's since slice 3
  await persian(page);
  const errors = await host(page);
  await page.goto(`/workspaces/${wid}/agent/design`);
  await expect(page.getByRole('region', { name: 'نقشهٔ زندهٔ دستیار' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'نقشهٔ زندهٔ دستیار' }).locator('.blueprint-stages')).toContainText('۸ از ۹');
  await shot(page, 'm6-design-fa-desktop');
  const root = pageRoot(page);
  await expect(root).toHaveAttribute('dir', 'rtl');
  await expect(root).toHaveAttribute('lang', 'fa');
  await expect(tabsRow(page)).toHaveText(faTabs);
  // the header and the breadcrumb: the agent's name is the client's word, shown as it was written
  await expect(root.getByRole('heading', { level: 1 })).toHaveText('Returns helper');
  await expect(root.getByRole('heading', { level: 1 })).toHaveAttribute('dir', 'auto');
  const crumb = page.getByRole('navigation', { name: 'Breadcrumb', exact: true });
  await expect(crumb).toContainText('دستیارها');
  await expect(crumb.getByRole('link', { name: 'Returns helper', exact: true })).toBeVisible();
  await expect(crumb.locator('[aria-current="page"]')).toHaveText('گفتگو با طراح');
  expect(await root.evaluate(node => getComputedStyle(node).direction)).toBe('rtl');
  // the blueprint's fixed host sentences are Persian
  const stages = page.locator('.blueprint-stages');
  await expect(stages.locator('li').nth(0)).toContainText('هدف شما تأیید شده است.');
  await expect(stages.locator('li').nth(1)).toContainText('ترکیب فعلی بررسی شد.');
  await expect(stages.locator('li').nth(2)).toContainText('ساخت تأییدشدهٔ فعلی.');
  await expect(stages.locator('li').nth(3)).toContainText('۸ از ۹ پرسش آزمایشی قبول شد. برای دیدن موارد ناموفق، تب «کیفیت» را باز کنید.');
  await expect(stages.locator('li').nth(4)).toContainText('هنوز فعال نشده است.');
  const knowledge = page.getByLabel('کاشی دانش');
  await expect(knowledge).toContainText('می‌خواند');
  await expect(knowledge).toContainText('Return policy page');                          // the source's name is the client's word, verbatim
  expect(await plain(knowledge.locator('> p'))).toBe('از Return policy page می‌خواند');
  await expect(page.getByLabel('کاشی اتصال‌ها')).toContainText('نیاز به کلید دارد');
  await expect(page.getByLabel('کاشی اتصال‌ها')).toContainText('Orders database');
  await expect(page.getByLabel('کاشی کارها')).toContainText('۲ ابزار بررسی‌شده · ۱ ابزار خواندنی');
  // U4 / slice 3: the blueprint is an Advanced surface now, so it carries Advanced's exact limits (Simple view shows no blueprint)
  await expect(page.getByLabel('کاشی محدودیت‌های ایمنی')).toContainText('خواندن و پیشنهاد · ۱۲ درخواست مدل در هر اجرا');
  await knowledge.locator('summary').click();
  await expect(knowledge).toContainText('این دستیار فقط از منبع‌هایی می‌خواند');
  await expect(knowledge).toContainText('منبع‌های دانش همین فضای کار');
  // host text this build does not know stays exactly as written
  const model = page.getByLabel('کاشی مدل');
  await expect(model.locator('> p')).toHaveText('A new host sentence nobody translated yet');
  await model.locator('summary').click();
  await expect(model).toContainText('Another unknown explanation.');
  await expect(model).toContainText('Some new origin');
  const missing = page.getByLabel('چه چیزی کم است').locator('li');
  await expect(missing).toHaveCount(2);
  expect(await plain(missing.nth(0))).toBe('اتصال‌ها: Orders database · نیاز به کلید دارد');
  await expect(missing.nth(1)).toContainText('مدل: A new host sentence nobody translated yet');
  // the review card that follows the self-test: Persian chrome, the host's own lines as written
  const card = page.getByRole('region', { name: 'Review your agent', exact: true });
  await expect(card.getByRole('heading', { name: 'دستیار خود را بازبینی کنید' })).toBeVisible();
  await expect(card).toContainText('Two questions still fail');
  await expect(card).toContainText('Quality gate: regressions');
  await expect(card).toContainText('Keep it short please');
  await expect(card).toContainText('شما گفتید:');
  await expect(card).toContainText('Return policy page');
  await expect(card.getByRole('button', { name: 'فعال‌سازی', exact: true })).toHaveCount(0);   // slice 3: the panel informs; Go live is the conversation's card
  await expect(page.getByRole('region', { name: 'Go live', exact: true }).getByRole('button')).toHaveCount(0);   // not ready: the card says why, with no button
  expect(await card.innerText()).not.toContain(wid);                                  // no raw workspace id in Simple view
  expect(errors).toEqual([]);
});

test('M6b Persian Design tab at phone width: right to left, nothing scrolls sideways', async ({ page }) => {
  await viewAs(page, 'advanced');   // the right-hand panel and the blueprint are Advanced's since slice 3
  await page.setViewportSize(PHONE);
  await persian(page);
  const errors = await host(page);
  await page.goto(`/workspaces/${wid}/agent/design`);
  await page.locator('[role="tab"][aria-controls="designer-agent-pane"]').click();   // on a phone the blueprint is the second pane
  await expect(page.getByRole('region', { name: 'نقشهٔ زندهٔ دستیار' })).toBeVisible();
  await shot(page, 'm6-design-fa-phone');
  await expect(pageRoot(page)).toHaveAttribute('dir', 'rtl');
  await expect(tabsRow(page)).toHaveText(faTabs);
  expect(await noSideways(page)).toBe(true);
  // the tab row is one row inside the screen that scrolls sideways; the current tab is in view
  const row = await page.getByRole('navigation', { name: 'Agent tabs', exact: true }).locator('.agent-tabs').evaluate(node => {
    const box = node.getBoundingClientRect(), current = node.querySelector('[aria-current="page"]')!.getBoundingClientRect();
    return { left: box.left, right: box.right, currentIn: current.left >= box.left - 1 && current.right <= box.right + 1 };
  });
  expect(row.left).toBeGreaterThanOrEqual(0); expect(row.right).toBeLessThanOrEqual(390.5); expect(row.currentIn).toBe(true);
  // the stages start at the right edge in a right-to-left page
  const first = await page.locator('.blueprint-stages li').nth(0).boundingBox();
  expect(first!.x + first!.width).toBeGreaterThan(390 / 2);
  expect(errors).toEqual([]);
});

test('M6b Persian Try & runs at phone width: Persian words, a 16px gutter for every child, no sideways scroll', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await persian(page);
  const errors = await host(page, { connection: 'needs_you' });
  await page.goto(`/workspaces/${wid}/agent/try`);
  const pane = page.locator('.agent-try-pane');
  await expect(pane.getByRole('heading', { name: 'امتحان و اجراها' })).toBeVisible();
  const sample = page.getByRole('region', { name: 'Try on sample data', exact: true });
  await expect(sample.getByRole('heading', { name: 'امتحان با دادهٔ نمونه' })).toBeVisible();
  await expect(sample).toContainText('ساختگی');
  await expect(sample.getByRole('table', { name: 'Sample orders' })).toContainText('pending');       // the data is the host's, as it is
  await expect(pane).toContainText('همان چیزی را بپرسید که مشتریانتان می‌پرسند. هیچ‌چیز از اینجا به آن‌ها نمی‌رسد.');
  await expect(page.getByRole('region', { name: 'Customer feedback' })).toHaveCount(0);   // slice 5: the switch is Advanced › Feedback settings
  await shot(page, 'm6-try-fa-phone');
  expect(await noSideways(page)).toBe(true);
  const gutters = await page.locator('.agent-try-intro > *').evaluateAll(nodes => nodes.map(node => {
    const box = node.getBoundingClientRect();
    return { name: node.tagName + '.' + node.className, left: box.left, right: innerWidth - box.right };
  }));
  expect(gutters.length).toBeGreaterThanOrEqual(3);
  for (const item of gutters) { expect(item.left, item.name).toBeGreaterThanOrEqual(15.5); expect(item.right, item.name).toBeGreaterThanOrEqual(15.5); }
  expect(errors).toEqual([]);
});

test('M6b Persian Quality tab: Persian words, host lines as written, a raw hash version never shows', async ({ page }) => {
  await persian(page);
  const errors = await host(page);
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const card = page.getByRole('region', { name: 'Latest report card', exact: true });
  await expect(card.getByRole('heading', { name: '۳۸ از ۴۲ قبول شد · ۴ مورد قبول نشد' })).toBeVisible();
  await shot(page, 'm6-quality-fa-desktop');
  // U4: the judge label is for the Advanced view; the run's cost shows in both views (owner 2026-10-20), in Persian digits
  await expect(card.getByText('داور کالیبره‌نشده', { exact: true })).toHaveCount(0);
  await expect(card.getByText('هزینهٔ این اجرا', { exact: true })).toBeVisible();
  await expect(card).toContainText('$۱۲٫۳۴');
  await expect(card.getByText('چیزهایی برای بهتر شدن', { exact: true })).toBeVisible();
  await expect(card).toContainText('۲ دقیقه و ۵ ثانیه');
  // the version tested is the current build, in words: "Version 2" (the page knows its number), never the hash
  await expect(card.locator('dl')).toContainText('نسخهٔ ۲');
  const compare = page.getByRole('region', { name: 'Before and after', exact: true });
  await expect(compare).toContainText('قبل: نسخه‌ای قدیمی‌تر');
  await expect(compare).toContainText('اکنون: نسخهٔ ۲');
  await expect(compare).toContainText('۳۵ از ۴۲ قبول شد');
  await expect(compare).toContainText('۳ مورد بیشتر از قبل قبول شد.');
  await expect(compare).toContainText('Where is my parcel?');                            // a test question's name, as written
  const failures = page.getByRole('region', { name: 'Questions that did not pass', exact: true });
  await expect(failures.getByRole('heading', { level: 4 })).toHaveText(['What is the refund window?']);
  await expect(failures).toContainText('Refunds take 14 days.');
  await expect(failures).toContainText('The answer says 14 days but the policy says 30.');
  await expect(failures).toContainText('دستیار پاسخ داد:');
  await expect(failures).toContainText('چرا قبول نشد:');
  await expect(failures).toContainText('قبلاً قبول بود');
  await expect(failures).toContainText('۱ مورد دیگر هم قبول نشد و اینجا نشان داده نمی‌شود.');
  const untested = page.getByRole('region', { name: 'Not yet tested', exact: true });
  await expect(untested).toContainText('اتصال‌ها');
  await expect(page.getByRole('group', { name: 'Quality actions' }).getByRole('button')).toHaveText(['بهتر کردن', 'بازبینی موردهای تازه', 'افزودن پرسش‌های من', 'تازه‌سازی']);
  await expect(page.getByRole('region', { name: 'Improve your agent', exact: true }).getByRole('heading')).toHaveText('دستیار خود را بهتر کنید');
  // the host's fixed reason in Persian (live ra1: it stayed English), and never a request the client did not make
  await expect(page.getByText('آخرین خودآزمایی روی مجموعهٔ آزمایشی فعلی اجرا شد، پس اکنون می‌توان این دستیار را بهتر کرد.')).toBeVisible();
  await expect(page.getByText('The latest self-test ran on the current test set', { exact: false })).toHaveCount(0);
  const text = await page.locator('.agent-page').innerText();
  expect(text).not.toMatch(rawHash);
  expect(text).not.toContain('sha256');
  expect(text).not.toContain(wid);
  // the drafted request the Improve button hands the designer is Persian too
  await page.getByRole('group', { name: 'Quality actions' }).getByRole('button', { name: 'بهتر کردن' }).click();
  await expect(page.getByRole('textbox', { name: 'Message your designer' })).toHaveValue(/دستیار من را با توجه به آخرین نتیجه/);
  expect(errors).toEqual([]);
});

test('M6b Persian Versions tab: the live design, the version history and the way back, in Persian', async ({ page }) => {
  await persian(page);
  const errors = await host(page);
  await page.route(url => url.pathname === `/api/workspaces/${wid}/designer/live`, route => route.fulfill({ json: liveNow() }));   // "live" is said only while the agent is live
  await page.goto(`/workspaces/${wid}/agent/versions`);
  await expect(page.getByText('طراحی فعال', { exact: true })).toBeVisible();
  await expect(page.getByText('نسخهٔ ۲ · فعال')).toBeVisible();
  await expect(page.getByText('تغییر از نسخهٔ ۱ به نسخهٔ ۲')).toBeVisible();
  await expect(page.getByText('یک تغییر')).toHaveCount(0);                            // three changes: a card, a dial and the instructions
  await expect(page.getByText('۳ تغییر', { exact: true })).toBeVisible();
  await expect(page.getByText('دستورهای دستیار تغییر کرد')).toBeVisible();
  await shot(page, 'm6-versions-fa-desktop');
  await expect(page.getByText('temperature: 0.2 → 0.5')).toHaveAttribute('dir', 'ltr');
  await page.getByRole('button', { name: 'بازگشت به نسخهٔ ۱…' }).click();
  await expect(page.getByRole('button', { name: 'تأیید — دستیار فعال را از نسخهٔ ۱ دوباره راه بیندازید' })).toBeVisible();
  await expect(page.getByText('این کار دستیار فعال را از نسخهٔ ۱ دوباره راه می‌اندازد.')).toBeVisible();
  await expect(page.getByRole('heading', { level: 3, name: 'نسخه‌ها' })).toBeVisible();   // slice 5: Versions is a block of Settings
  expect(errors).toEqual([]);
});

test('M6b Persian Tools, what it knows (Settings) and the manual key (Advanced)', async ({ page }) => {
  await persian(page);
  const errors = await host(page);
  await page.goto(`/workspaces/${wid}/agent/tools`);
  await expect(page.getByText('ابزار پیشنهادی: refund_lookup')).toBeVisible();
  await expect(page.getByText('آزمایش‌شده — دستیار شما نمی‌تواند از آن استفاده کند')).toBeVisible();
  await expect(page.getByText('بررسی‌های ایستا موفق بودند')).toBeVisible();   // REVIEW.md Phase A review 4: the chip says the status in words
  await expect(page.getByText('چیزی را تغییر می‌دهد — دستیار شما هنوز نمی‌تواند از آن استفاده کند')).toBeVisible();
  await expect(page.getByText('Look up a refund by order number')).toBeVisible();      // the tool's own purpose, as written
  await expect(page.getByText('شبکه: api.shop.example')).toBeVisible();
  await expect(page.getByText('ردگیری تا refund policy')).toBeVisible();
  await expect(page.getByRole('button', { name: 'بازبینی کد و آزمایش‌ها' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'صندوق ورودی را باز کنید' })).toBeVisible();
  await shot(page, 'm6-tools-fa-desktop');
  await page.getByRole('button', { name: 'بازبینی کد و آزمایش‌ها' }).click();
  expect(await page.locator('pre').first().getAttribute('dir')).toBe('ltr');            // code stays left to right
  // slice 5: what it knows and can reach is a block of Settings, in plain words; the credential form is Advanced › Manual key
  await openAgentTab(page, 'دانش و اتصال‌ها');
  const knows = page.getByRole('region', { name: 'آنچه می‌داند و به آن دسترسی دارد', exact: true });
  await expect(knows.getByRole('button', { name: 'از طراح بخواهید این را تغییر دهد', exact: true })).toBeVisible();   // a change is asked of the designer
  await page.goto(`/workspaces/${wid}/agent/advanced/key`);
  await expect(page.getByText('اتصال‌ها و اعتبارنامه‌ها', { exact: true })).toBeVisible();
  await expect(page.getByText('اتصال آزمایش شد')).toBeVisible();
  await expect(page.getByRole('button', { name: 'آزمایش اتصال', exact: true })).toBeVisible();
  // A7: the field says what it is with a visible label and a hint below it (no placeholder-only field)
  await expect(page.getByLabel('نام اعتبارنامه', { exact: true })).toBeVisible();
  await expect(page.getByText('نامی کوتاه، مثلاً shop-db.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'ذخیره در صندوق' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('M6b Persian Settings and Advanced at phone width', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await persian(page);
  const errors = await host(page);
  await page.goto(`/workspaces/${wid}/agent/advanced/key`);
  await expect(page.getByText('اتصال‌ها و اعتبارنامه‌ها', { exact: true })).toBeVisible();
  await shot(page, 'm6-knowledge-fa-phone');
  expect(await noSideways(page)).toBe(true);
  // Settings, Advanced › Tests and Advanced › Manual key keep a 16px gutter as well
  for (const tab of ['settings', 'advanced/tests', 'advanced/key']) {
    await page.goto(`/workspaces/${wid}/agent/${tab}`);
    await expect(page.locator('.agent-tab-content > *').first()).toBeVisible();
    const gutters = await page.locator('.agent-tab-content > *').evaluateAll(nodes => nodes.map(node => {
      const box = node.getBoundingClientRect();
      return { left: box.left, right: innerWidth - box.right };
    }));
    for (const item of gutters) { expect(item.left, tab).toBeGreaterThanOrEqual(15.5); expect(item.right, tab).toBeGreaterThanOrEqual(15.5); }
    expect(await noSideways(page), tab).toBe(true);
  }
  expect(errors).toEqual([]);
});

test('M6b Advanced\'s menu and titles are Persian; the bodies of Files and Activity stay English and left to right inside the Persian page', async ({ page }) => {
  await persian(page);
  const errors = await host(page, { advanced: true });
  // slice 5: one Advanced link at the bottom of Settings; a section keeps the language its screen has, and the two English
  // screens (Files, Activity) stay English and left to right; Checks reads in Persian like the rest (final pass round 7)
  await page.goto(`/workspaces/${wid}/agent/settings`);
  await page.getByRole('link', { name: 'پیشرفته', exact: true }).click();
  const sections = page.getByRole('navigation', { name: 'Advanced sections' }).getByRole('link');
  // every menu entry reads in Persian (final pass round 7: Files and Activity were the two English words left in the menu)
  await expect(sections).toHaveText(['سابقهٔ ساخت', 'آزمون‌ها', 'ابزارها', 'فایل‌ها', 'بررسی‌ها', 'فعالیت', 'برای توسعه‌دهندگان', 'وب‌هوک‌ها', 'تنظیمات بازخورد', 'کلید دستی']);
  for (const name of ['فایل‌ها', 'فعالیت']) await expect(sections.filter({ hasText: name })).not.toHaveAttribute('lang', 'en');
  const copy = page.getByRole('button', { name: 'Copy ID of this agent' });
  await expect(copy).toHaveText('Copy ID');
  expect(await copy.evaluate(node => node.closest('[dir]')!.getAttribute('dir'))).toBe('ltr');
  expect(await copy.evaluate(node => node.closest('[lang]')!.getAttribute('lang'))).toBe('en');
  for (const [tab, title] of [['files', 'فایل‌ها'], ['activity', 'فعالیت']] as const) {
    await page.goto(`/workspaces/${wid}/agent/${tab}`);
    const body = page.locator('.agent-advanced-tab');
    await expect(body).toBeVisible();
    await expect(body).toHaveAttribute('dir', 'ltr');
    await expect(body).toHaveAttribute('lang', 'en');
    await expect(body.getByRole('heading', { level: 2 }).first()).toHaveText(title);   // the title in Persian, the body in English
    await expect(body.getByRole('heading', { level: 2 }).first()).toHaveAttribute('lang', 'fa');
    expect(await body.evaluate(node => getComputedStyle(node).direction)).toBe('ltr');
  }
  // Checks: right to left, in Persian, with its menu entry; the checks' own words are Persian, never "Readiness checks" or "Not yet"
  await page.goto(`/workspaces/${wid}/agent/checks`);
  const checks = page.locator('.agent-advanced-body');
  await expect(checks.getByRole('heading', { level: 2 }).first()).toHaveText('بررسی‌ها');
  await expect(checks).toContainText('بررسی‌های آمادگی');
  await expect(checks).not.toContainText('Readiness checks');
  await expect(checks).not.toContainText('Not yet');
  expect(await checks.evaluate(node => getComputedStyle(node).direction)).toBe('rtl');
  // the Tests section's Advanced half (the old Quality tab)
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const advancedHalf = page.getByRole('region', { name: 'All test questions', exact: true });
  await expect(advancedHalf).toBeVisible();
  expect(await advancedHalf.evaluate(node => node.closest('[dir]')!.getAttribute('dir'))).toBe('ltr');
  expect(await advancedHalf.evaluate(node => node.closest('[lang]')!.getAttribute('lang'))).toBe('en');
  // in Advanced a version is a short hash, never the whole 64
  const text = await page.locator('.agent-page').innerText();
  expect(text).toContain(NOW.slice(0, 12));
  expect(text).not.toContain(NOW);
  // the Advanced view of the same page is still Persian: the judge label and the cost come back
  await page.evaluate(key => localStorage.setItem(key, 'advanced'), viewStorageKey(token));
  await page.reload();
  await expect(page.getByRole('region', { name: 'Latest report card', exact: true }).getByText('داور کالیبره‌نشده', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Latest report card', exact: true })).toContainText('هزینهٔ این اجرا');
  expect(errors).toEqual([]);
});

test('M6b English is exactly what it was: tabs, headings, blueprint words, report card', async ({ page }) => {
  const errors = await host(page, { connection: 'needs_you' });
  await page.route(url => url.pathname === `/api/workspaces/${wid}/designer/live`, route => route.fulfill({ json: liveNow() }));   // "live" is said only while the agent is live
  await page.goto(`/workspaces/${wid}/agent/design`);
  // slice 3: the blueprint and the review panel are Advanced's; this part reads them there, the Quality tab below in Simple view
  await page.evaluate(key => localStorage.setItem(key, 'advanced'), viewStorageKey(token));
  await page.reload();
  await expect(tabsRow(page)).toHaveText(['Talk to Brain', 'Use your agent', 'User Chats', 'Settings']);
  const root = pageRoot(page);
  await expect(root).toHaveAttribute('dir', 'ltr');
  await expect(root).toHaveAttribute('lang', 'en');
  const crumb = page.getByRole('navigation', { name: 'Breadcrumb', exact: true });
  await expect(crumb).toContainText('Agents');
  await expect(crumb.locator('[aria-current="page"]')).toHaveText('Talk to Brain');
  // the host's sentences are untouched
  const stages = page.locator('.blueprint-stages');
  await expect(stages.locator('li').nth(3)).toContainText('8 of 9 test questions passed. Open Quality to see what did not pass.');
  await expect(stages.locator('li').nth(4)).toContainText('Not live yet.');   // quick win 7: the host's sentence for a missing delivery receipt is now "Not live yet."
  await expect(page.getByLabel('Knowledge tile')).toContainText('Reads Return policy page');
  await expect(page.getByLabel('Connections tile')).toContainText('Orders database · needs a key');
  expect(await page.getByLabel('Connections tile').innerText()).not.toMatch(/[⁦-⁩]/);   // no direction marks in English
  await expect(page.getByLabel('Guardrails tile')).toContainText('Read and suggest · 12 model requests per run · 5.00 USD per run');   // U4 / slice 3: the blueprint is Advanced's, with its exact limits
  await expect(page.getByLabel("What's missing").locator('li').nth(0)).toHaveText('Connections: Orders database · needs a key');
  const card = page.getByRole('region', { name: 'Review your agent', exact: true });
  await expect(card.getByRole('heading', { name: 'Review your agent' })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Go live', exact: true })).toHaveCount(0);   // slice 3: the panel informs; Go live is the conversation's card
  await expect(page.getByRole('region', { name: 'Go live', exact: true }).getByRole('button')).toHaveCount(0);   // not ready: the card says why, with no button
  await expect(card).toContainText('Self-test');
  await expect(card).toContainText('You said: Keep it short please');
  await page.goto(`/workspaces/${wid}/agent/try`);
  await expect(page.locator('.agent-try-pane').getByRole('heading', { name: 'Try & runs' })).toBeVisible();
  await expect(page.getByText('Ask what your customers would ask. Nothing you say here reaches them.')).toBeVisible();   // the Try page opens with this line since the chat-like Try (#195)
  await expect(page.getByRole('region', { name: 'Try on sample data' }).getByRole('button', { name: 'Try on sample data', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Ask the brain', exact: true })).toBeVisible();
  await page.goto(`/workspaces/${wid}/agent/advanced/feedback`);   // slice 5: the feedback switch is Advanced › Feedback settings
  await expect(page.getByRole('region', { name: 'Customer feedback' }).getByRole('heading', { name: 'Customer feedback' })).toBeVisible();
  await expect(page.getByText('Ask customers to rate answers')).toBeVisible();
  await page.evaluate(key => localStorage.setItem(key, 'simple'), viewStorageKey(token));
  await page.goto(`/workspaces/${wid}/agent/quality`);
  const report = page.getByRole('region', { name: 'Latest report card', exact: true });
  await expect(report.getByRole('heading', { name: '38 of 42 passed · 4 did not pass', exact: true })).toBeVisible();
  await expect(report.getByText('Uncalibrated judge', { exact: true })).toHaveCount(0);   // U4: the judge label is an Advanced-view fact; the cost shows in both views (owner 2026-10-20)
  await expect(report.getByText('$12.34', { exact: true })).toBeVisible();
  await expect(report.getByText('2 min 5 s', { exact: true })).toBeVisible();
  await expect(report).toContainText('Version 2');
  const compare = page.getByRole('region', { name: 'Before and after', exact: true });
  await expect(compare).toContainText('Before: an earlier version');
  await expect(compare).toContainText('Now: Version 2');
  await expect(compare).toContainText('3 more passed than before.');
  const failures = page.getByRole('region', { name: 'Questions that did not pass', exact: true });
  await expect(failures).toContainText('The agent answered: Refunds take 14 days.');
  await expect(failures).toContainText('1 more did not pass and are not shown here.');
  await page.evaluate(key => localStorage.setItem(key, 'advanced'), viewStorageKey(token));
  await page.reload();
  await expect(page.getByRole('region', { name: 'Latest report card', exact: true }).getByText('Uncalibrated judge', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Latest report card', exact: true }).getByText('$12.34', { exact: true })).toBeVisible();
  await page.evaluate(key => localStorage.removeItem(key), viewStorageKey(token));
  await page.reload();
  await page.getByRole('group', { name: 'Quality actions' }).getByRole('button', { name: 'Improve', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Message your designer' })).toHaveValue(/^Improve my agent using the latest test results\. Show me what you would change before applying anything\.$/);
  await page.goto(`/workspaces/${wid}/agent/versions`);
  await expect(page.getByText('The live design', { exact: true })).toBeVisible();
  await expect(page.getByText('Version 2 · live')).toBeVisible();
  await expect(page.getByText('Change v1 → v2')).toBeVisible();
  await expect(page.getByText('3 changes', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Return to v1…' })).toBeVisible();
  await page.goto(`/workspaces/${wid}/agent/tools`);
  await expect(page.getByText('Proposed tool: refund_lookup')).toBeVisible();
  await expect(page.getByText('tested — your agent cannot use it')).toBeVisible();
  await expect(page.getByText('changes things — your agent cannot use it yet')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Review the code & tests' })).toBeVisible();
  await page.goto(`/workspaces/${wid}/agent/advanced/key`);
  await expect(page.getByText('Connections & credentials', { exact: true })).toBeVisible();
  await expect(page.getByText('connection tested')).toBeVisible();
  expect(errors).toEqual([]);
});
