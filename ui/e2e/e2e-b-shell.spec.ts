import { expect, test, type Page, type Route } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { PHONE, persian, shot } from './e2e-b-lib';

// M6a (e2e lane B, spec 05.57): the app shell, Home and Inbox in Persian (right to left) and, unchanged, in English.
// UI-only fixtures: the host is answered at the network edge. Host words (agent names, an approval's description, a
// question, a failed-question name) come through exactly as written, with their own direction.
const wid = 'ws_123456789abc';
const other = 'ws_aaaaaaaaaaaa';
const DESKTOP = { width: 1280, height: 900 };
const money = (amount: number) => ({ amount, currency: 'USD' });

const agents = () => [
  { workspace_id: wid, name: 'Support helper', status: 'live', version: 3, spend: { settled: money(12_340_000), held: money(500_000) } },
  { workspace_id: other, name: 'دستیار فروشگاه', status: 'draft', version: null, spend: null },
  { workspace_id: 'ws_bbbbbbbbbbbb', name: 'Shop helper', status: 'needs_you', version: null, spend: null },
  { workspace_id: 'ws_cccccccccccc', name: 'New helper', status: 'building', version: null, spend: null },
];
const approval = (id: string, description: string, tool = 'approve_quality_set', agent = 'Returns helper') => ({ agent_name: agent, workspace_id: wid, approval: {
  approval_id: id, op_id: `op-${id}`, digest: 'd'.repeat(64), tool_version: '1', requested_by: 'brain', reviewers: { roles: ['client'], count: 1 },
  decided_by: null, policy_revision: 1, expires_at: new Date(Date.now() + 10 * 60_000).toISOString(), revision: 1, status: 'pending',
  run_id: `run-${id}`, tool, description, args: {}, resource_key: null, allow_for_session: false } });
const inbox = () => ({ count: 3,
  approvals: [approval('a1', 'Publish the new test set'), approval('a2', '')],
  questions: [{ agent_name: 'Shop helper', workspace_id: other, context: { run_id: 'run-q1', session_id: `brain:${other}`, mode: 'chat',
    output: { questions: [{ question: 'Which report do you want?' }, { question: 'کدام گزارش را می‌خواهید؟' }] }, answerable: true } }],
  weekly_alerts: [{ agent_name: 'Returns helper', workspace_id: wid,
    failed_questions: ['Where is my order?', 'سیاست بازگشت کالا چیست؟', 'Q3', 'Q4', 'Q5', 'Q6', 'Q7'] }],
  comments_to_review: [{ agent_name: 'Returns helper', workspace_id: wid, comments_to_review: 3 },
    { agent_name: 'Shop helper', workspace_id: other, comments_to_review: 1 }] });
const emptyInbox = { count: 0, approvals: [], questions: [] };

type Host = { home?: () => { status?: number; json: unknown }; inbox?: () => { status?: number; json: unknown } };
/** The shell's own reads plus the two screens' data. Anything else the page asks for is a 404, never a real host. */
async function host(page: Page, answers: Host = {}) {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ status: 404, json: { error: 'not in this fixture' } }));
  await page.route(url => url.pathname === '/api/admin/tenants', route => route.fulfill({ status: 403, json: { detail: 'operator only' } }));
  await page.route(url => url.pathname === '/api/home', route => route.fulfill(answers.home?.() ?? { json: { agents: agents() } }));
  await page.route(url => url.pathname === '/api/inbox', route => route.fulfill(answers.inbox?.() ?? { json: inbox() }));
  return errors;
}
/** Slice 7: the Home transcript with the brain's start_build card, whose click is the one creator of an agent. */
async function cardAtHome(page: Page, label: string, brief: string) {
  await page.route(url => url.pathname === '/api/home/transcript', route => route.fulfill({ json: { session_id: 'home:fixture', latest_run_id: 'home-run', messages: [
    { role: 'user', parts: [{ kind: 'text', id: 'home-run:0:0', text: brief }] },
    { role: 'assistant', parts: [{ kind: 'actions', id: 'home-run:1:0:actions', cards: [{ kind: 'start_build', label, brief }] }] }] } }));
  await page.route(url => url.pathname === '/api/runs/home-run', route => route.fulfill({ json: { run_id: 'home-run', status: 'completed', output: 'Done.', partial: null,
    limit_reason: null, verification_status: 'not_requested', pending_approvals: [], unresolved_operations: [], usage: { settled: money(1), held: money(0) } } }));
}
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
/** Visible things that reach past the left or right edge of the window (a cut or sideways-scrolling control). */
const outside = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('main *, header *, nav *, dialog *, .ui-toast *')]
  .filter(node => node.getClientRects().length > 0 && !node.closest('.shell-skip'))
  // a card in a row that scrolls sideways on its own (Home's agents on a phone) is reached by swiping that row, not cut
  .filter(node => { for (let up = node.parentElement; up && up !== document.body; up = up.parentElement) if (/(auto|scroll)/.test(getComputedStyle(up).overflowX)) return false; return true; })
  .filter(node => { const box = node.getBoundingClientRect(); return box.width > 0 && (box.left < -1 || box.right > innerWidth + 1); })
  .map(node => `${node.tagName.toLowerCase()}.${node.className} "${(node.textContent ?? '').slice(0, 30)}"`));
/** The Inbox desk (brain-first design D): a view, then a row in the list, then its detail. On a phone the picked request fills the
 * screen, so the helpers first go Back to the list. */
const DESK = { en: { list: 'Requests', detail: 'Request details', back: 'Back to the list', views: 'Inbox views' },
  fa: { list: 'درخواست‌ها', detail: 'جزئیات درخواست', back: 'بازگشت به فهرست', views: 'نمای صندوق ورودی' } };
async function toList(page: Page, language: 'en' | 'fa') {
  const back = page.getByRole('button', { name: DESK[language].back, exact: true });
  if (await back.isVisible()) await back.click();
}
async function pickView(page: Page, language: 'en' | 'fa', name: string) {
  await toList(page, language);
  await page.getByRole('navigation', { name: DESK[language].views }).getByRole('button', { name }).click();
}
async function pickRow(page: Page, language: 'en' | 'fa', text: string | RegExp) {
  await toList(page, language);
  const row = page.getByRole('list', { name: DESK[language].list }).getByRole('listitem').filter({ hasText: text });
  await row.getByRole('button').click();
  return page.getByRole('region', { name: DESK[language].detail });
}
const direction = (page: Page, selector: string) => page.locator(selector).first().evaluate(node => getComputedStyle(node).direction);

for (const [label, size] of [['desktop', DESKTOP], ['phone', PHONE]] as const) {
  test(`M6a Home in Persian is right to left and keeps the host's words as written (${label})`, async ({ page }) => {
    const errors = await host(page);
    await page.addInitScript(() => localStorage.setItem('agentogami:view:local', 'advanced'));   // U4: version and spend are Advanced-view facts (no token: the key is `local`)
    await persian(page);
    await page.setViewportSize(size);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'امروز چه کاری انجام دهیم؟', level: 1 })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Support helper', exact: true })).toBeVisible();
    await shot(page, `m6-home-fa-${label}`);
    // The shell root carries the language and the direction.
    const shell = page.locator('.app-shell');
    await expect(shell).toHaveAttribute('dir', 'rtl');
    await expect(shell).toHaveAttribute('lang', 'fa');
    expect(await direction(page, 'main')).toBe('rtl');
    // The page (slice 7, Home is one box): the designer's box with three examples inside, one line for what waits, the agents beside.
    await expect(page.getByText('یک دستیار تازه را شرح دهید یا دربارهٔ دستیارهایتان بپرسید.', { exact: false })).toBeVisible();
    const box = page.getByRole('textbox', { name: 'گفتگو با طراح' });
    await expect(box).toHaveAttribute('placeholder', 'چه کاری انجام دهیم؟ یک دستیار تازه را شرح دهید یا دربارهٔ دستیارهایتان بپرسید…');
    await expect(page.getByRole('button', { name: 'از مغز بپرسید', exact: true })).toBeVisible();
    await expect(page.getByText('۳ درخواست منتظر پاسخ شماست')).toBeVisible();
    await expect(page.locator('.home-waiting').getByRole('link', { name: 'باز کردن' })).toHaveAttribute('href', '/inbox');
    await expect(page.locator('a[href^="/new"]')).toHaveCount(0);   // there is no build page
    await expect(page.getByText(/درباره:\s*کل فضای کار/)).toHaveCount(0);   // the old scope chip is gone
    const examples = page.getByRole('group', { name: 'نمونه‌ها' });
    for (const name of ['دستیار پرسش‌های متداول', 'دستیار دانش وب‌سایت', 'دستیار پشتیبانی ووکامرس']) await expect(examples.getByRole('button', { name })).toBeVisible();
    // An example fills the box with a Persian draft, to edit first.
    await examples.getByRole('button', { name: 'دستیار پرسش‌های متداول' }).click();
    await expect(box).toHaveValue('یک دستیار پرسش‌های متداول می‌خواهم که از روی مطالب راهنمایی که خودم می‌دهم پاسخ بدهد.');
    // Agent cards: Persian status, spend and actions around the host's names, which are shown as they were written.
    const live = page.getByRole('region', { name: 'Support helper', exact: true });
    await expect(live.getByText('فعال، نسخهٔ ۳', { exact: true })).toBeVisible();
    await expect(live.getByText('هزینه‌شده: $12.34', { exact: true })).toBeVisible();
    await expect(live.getByText('رزروشده: $0.50', { exact: true })).toBeVisible();
    await expect(live.getByRole('heading', { name: 'Support helper', exact: true })).toHaveAttribute('dir', 'auto');
    await expect(live.getByRole('button', { name: 'Rename Support helper' })).toHaveText('تغییر نام');
    const persianName = page.getByRole('region', { name: 'دستیار فروشگاه', exact: true });
    await expect(persianName.getByRole('heading', { name: 'دستیار فروشگاه' })).toHaveText('دستیار فروشگاه');
    await expect(persianName.getByText('پیش‌نویس', { exact: true })).toBeVisible();
    await expect(page.getByText('هزینه در دسترس نیست', { exact: true })).toHaveCount(3);
    await expect(page.getByText('نیاز به شما', { exact: true })).toBeVisible();
    await expect(page.getByText('در حال ساخت', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'بررسی درخواست‌ها' })).toHaveAttribute('href', '/inbox');
    // The status dot sits at the start (right) of its line.
    const status = live.locator('.home-agent-status');
    const dot = await live.locator('.home-agent-dot').boundingBox();
    const line = await status.boundingBox();
    expect(dot!.x).toBeGreaterThan(line!.x + line!.width / 2);
    expect(dot!.x + dot!.width).toBeGreaterThan(line!.x + line!.width - 16);
    // Rename form.
    await live.getByRole('button', { name: 'Rename Support helper' }).click();
    await expect(live.getByLabel('نام دستیار')).toHaveValue('Support helper');
    await expect(live.getByLabel('نام دستیار')).toHaveAttribute('dir', 'auto');
    await expect(live.getByRole('button', { name: 'ذخیرهٔ نام' })).toBeVisible();
    await expect(live.getByRole('button', { name: 'انصراف' })).toBeVisible();
    // Shell chrome.
    const nav = page.getByRole('navigation', { name: label === 'phone' ? 'Phone navigation' : 'Main navigation' });
    await expect(nav.getByRole('link', { name: 'دستیارها', exact: true })).toBeVisible();
    await expect(nav.getByRole('link', { name: /صندوق ورودی/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'User menu' })).toHaveText('حساب کاربری');
    // A6 / brand.md 15.2: the lowercase name stays untranslated in Persian; "Studio" comes from shell.brand.product.
    await expect(page.locator('.shell-brand')).toContainText('agentogami');
    await expect(page.locator('.shell-brand')).toContainText('استودیو');
    // The brand is at the start (right) and the account button at the end (left).
    const brand = await page.locator('.shell-brand').boundingBox();
    const account = await page.getByRole('button', { name: 'User menu' }).boundingBox();
    expect(brand!.x).toBeGreaterThan(account!.x);
    expect(await sideways(page), 'sideways scroll').toBe(true);
    expect(await outside(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test('M6a Home in Persian: empty, creation errors from the card, recovery and the sign-in prompt', async ({ page }) => {
  let owned: unknown[] = [];
  let creating: 'abort' | 'refuse' = 'refuse';
  const errors = await host(page, { home: () => ({ json: { agents: owned } }) });
  await cardAtHome(page, 'ساخت دستیار پشتیبانی', 'یک دستیار پشتیبانی');
  await page.route(url => url.pathname === '/api/workspaces', route => {
    if (creating === 'abort') { owned = [{ workspace_id: wid, name: 'New agent', status: 'draft', version: null, spend: null }]; return route.abort('failed'); }
    return route.fulfill({ status: 403, json: { error: 'no access' } });
  });
  await persian(page);
  await page.setViewportSize(PHONE);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'هنوز دستیاری نیست' })).toBeVisible();
  await expect(page.getByText('کار را در همین کادر شرح دهید. طراح یک کارت پیشنهاد می‌کند و با کلیک شما روی آن، دستیار ساخته می‌شود.')).toBeVisible();
  await page.getByRole('button', { name: 'گفتگوهای قبلی', exact: true }).click();
  const card = page.getByRole('button', { name: 'ساخت دستیار پشتیبانی', exact: true });
  await card.click();
  await expect(page.getByRole('heading', { name: 'این دستیار ساخته نشد' })).toBeVisible();
  await expect(page.getByText('دسترسی خود را بررسی کنید و دوباره تلاش کنید. پیش‌نویس شما همین‌جا نگه داشته شده است.')).toBeVisible();
  // A lost answer to the creation: nothing is created twice, and the person picks the agent that was.
  creating = 'abort';
  await card.click();
  await expect(page.getByRole('heading', { name: 'ساخت دستیار تأیید نشد' })).toBeVisible();
  await expect(page.getByText('شاید دستیار ساخته شده باشد. آن را در «دستیارهای شما» با «ارسال این پیام به» انتخاب کنید؛ با تلاش دوباره، دستیار دومی ساخته نمی‌شود.')).toBeVisible();
  await expect(card).toBeDisabled();
  // The host's name sits inside a Persian sentence in its own direction; the button's name reads in order.
  await expect(page.getByRole('button', { name: 'ارسال این پیام به New agent' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'ارسال این پیام به New agent' }).locator('bdi')).toHaveText('New agent');
  expect(await sideways(page), 'sideways scroll').toBe(true);
  expect(await outside(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test('M6a Home in Persian: a failed read, and a missing sign-in with its Sign in button', async ({ page }) => {
  let answer = { status: 500, json: { error: 'down' } };
  const errors = await host(page, { home: () => answer });
  await persian(page);
  await page.setViewportSize(PHONE);
  await page.goto('/');
  const alert = page.getByRole('alert');
  await expect(alert.getByRole('heading', { name: 'دستیارها در دسترس نیستند' })).toBeVisible();
  await expect(alert.getByText('دوباره بارگیری دستیارهایتان را امتحان کنید.')).toBeVisible();
  await page.evaluate(() => localStorage.setItem('agentogami_token', 'expired-token'));   // a sign-in that stopped working (a first visit is welcomed: signed-out-welcome.spec.ts)
  answer = { status: 401, json: { error: 'unauthorized' } };
  await alert.getByRole('button', { name: 'بارگیری دوبارهٔ دستیارها' }).click();
  await expect(alert.getByText('ورود شما وجود ندارد یا منقضی شده است. برای دیدن این بخش دوباره وارد شوید.')).toBeVisible();
  await alert.getByRole('button', { name: 'ورود', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'ورود', exact: true });
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate(node => getComputedStyle(node).direction)).toBe('rtl');
  expect(await dialog.evaluate(node => node.closest('[lang]')?.getAttribute('lang'))).toBe('fa');
  expect(await outside(page)).toEqual([]);
  expect(errors).toEqual([]);
});

for (const [label, size] of [['desktop', DESKTOP], ['phone', PHONE]] as const) {
  test(`M6a Inbox in Persian: every kind of row, the host's words as written (${label})`, async ({ page }) => {
    const errors = await host(page);
    await persian(page);
    await page.setViewportSize(size);
    await page.goto('/inbox');
    await expect(page.getByRole('heading', { name: 'صندوق ورودی', level: 1 })).toBeVisible();
    await expect(page.getByRole('list', { name: DESK.fa.list })).toBeVisible();
    await shot(page, `m6-inbox-fa-${label}`);
    await expect(page.locator('.app-shell')).toHaveAttribute('dir', 'rtl');
    await expect(page.getByText('تصمیم‌ها و بررسی‌هایی که به شما نیاز دارند.')).toBeVisible();
    const nav = page.getByRole('navigation', { name: label === 'phone' ? 'Phone navigation' : 'Main navigation' });
    const link = nav.getByRole('link', { name: 'صندوق ورودی، ۳ تأیید و پرسش در انتظار' });
    await expect(link).toBeVisible();
    await expect(link).toContainText('ورودی');   // the phone bar's short label; the accessible name above is the whole one
    await expect(link.locator('.ui-badge')).toHaveText('۳');
    if (label === 'desktop') {
      await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('دستیارها');
      await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('صندوق ورودی');
    }
    // An approval: Persian chrome, the agent's and the host's words untouched.
    const list = page.getByRole('list', { name: DESK.fa.list });
    const row = list.getByRole('listitem').filter({ has: page.getByText('Publish the new test set', { exact: true }) });
    await expect(row.getByText('Returns helper', { exact: true })).toHaveAttribute('dir', 'auto');
    await expect(row.getByText('نیاز به تأیید', { exact: true })).toBeVisible();
    await expect(row.getByText('Publish the new test set', { exact: true })).toHaveAttribute('dir', 'auto');
    await expect(row.getByText(/تا انقضا/)).toBeVisible();
    await expect(list.getByText('در حال ذخیرهٔ مجموعهٔ آزمایش', { exact: true })).toBeVisible(); // no description: the tool's own words
    const approvalDetail = await pickRow(page, 'fa', 'Publish the new test set');
    await expect(approvalDetail.getByRole('heading', { name: 'Returns helper', exact: true })).toHaveAttribute('dir', 'auto');
    await expect(approvalDetail.getByText('Publish the new test set', { exact: true })).toHaveAttribute('dir', 'auto');
    await expect(approvalDetail.getByRole('link', { name: 'باز کردن اجرا' })).toHaveAttribute('href', '/agents/conversation?run=run-a1');
    await expect(approvalDetail.getByRole('button', { name: 'یک‌بار اجازه بده' })).toBeVisible();
    // A question.
    await toList(page, 'fa');
    const question = list.getByRole('listitem').filter({ has: page.getByText('Which report do you want?', { exact: true }) });
    await expect(question.getByText('پرسش برای شما', { exact: true })).toBeVisible();
    await expect(question.getByText('Which report do you want?', { exact: true })).toHaveAttribute('dir', 'auto');
    const questionDetail = await pickRow(page, 'fa', 'Which report do you want?');
    await expect(questionDetail.getByText('Which report do you want?', { exact: true })).toHaveAttribute('dir', 'auto');
    await expect(questionDetail.getByText('کدام گزارش را می‌خواهید؟', { exact: true })).toHaveAttribute('dir', 'auto');
    await expect(questionDetail.getByRole('link', { name: 'پاسخ به پرسش' })).toBeVisible();
    // The weekly check and the comments (their own view).
    await pickView(page, 'fa', 'بررسی‌ها و نظرها');
    const weekly = await pickRow(page, 'fa', '۷ پرسش این هفته ناموفق بود');
    await expect(weekly.getByText('بررسی هفتگی', { exact: true })).toBeVisible();
    await expect(weekly.getByText('بررسی این هفته در ۷ پرسش ناموفق بود:', { exact: true })).toBeVisible();
    await expect(weekly.getByText('Where is my order?', { exact: true })).toHaveAttribute('dir', 'auto');
    await expect(weekly.getByText('سیاست بازگشت کالا چیست؟', { exact: true })).toBeVisible();
    await expect(weekly.getByText('و ۲ مورد دیگر', { exact: true })).toBeVisible();
    await expect(weekly.getByRole('link', { name: 'دیدن نتیجه‌های کیفیت' })).toHaveAttribute('href', `/workspaces/${wid}/agent/quality`);
    for (const text of ['۳ نظر منتظر بازبینی شماست.', 'یک نظر منتظر بازبینی شماست.']) {
      const comments = await pickRow(page, 'fa', text);
      await expect(comments.getByText(text, { exact: true })).toBeVisible();
      await expect(comments.getByRole('link', { name: 'بازبینی نظرها' })).toBeVisible();
    }
    // Inline approval review in the 3rd detail column (no extra modal).
    await pickView(page, 'fa', 'نیاز به شما');
    const inlineReview = await pickRow(page, 'fa', 'Publish the new test set');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await shot(page, `m6-review-fa-${label}`);
    await expect(inlineReview.getByRole('heading', { name: 'Returns helper', exact: true })).toHaveAttribute('dir', 'auto');
    await expect(inlineReview.getByRole('link', { name: 'باز کردن اجرا' })).toBeVisible();
    await expect(inlineReview.getByRole('button', { name: 'یک‌بار اجازه بده' })).toBeVisible();
    expect(await inlineReview.evaluate(node => getComputedStyle(node).direction)).toBe('rtl');
    expect(await sideways(page), 'sideways scroll').toBe(true);
    expect(await outside(page)).toEqual([]);
    expect(await page.locator('section.inbox-desk').evaluate(node => node.scrollWidth <= node.clientWidth), 'Inbox scrolls sideways in its own box').toBe(true);
    expect(errors).toEqual([]);
  });
}

test('M6a Inbox in Persian: empty, a failed read, and a missing sign-in', async ({ page }) => {
  let answer: { status?: number; json: unknown } = { json: emptyInbox };
  const errors = await host(page, { inbox: () => answer });
  await persian(page);
  await page.setViewportSize(PHONE);
  await page.goto('/inbox');
  await expect(page.getByRole('heading', { name: 'تأیید یا پرسشی در انتظار نیست' })).toBeVisible();
  await expect(page.getByText('درخواست‌های تازه اینجا نشان داده می‌شوند.')).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Phone navigation' }).getByRole('link', { name: 'صندوق ورودی، ۰ تأیید و پرسش در انتظار' })).toBeVisible();
  answer = { status: 500, json: { error: 'down' } };
  await page.reload();
  const alert = page.getByRole('alert');
  await expect(alert.getByRole('heading', { name: 'صندوق ورودی در دسترس نیست' })).toBeVisible();
  await expect(alert.getByText('دوباره بارگیری تأییدها و پرسش‌هایتان را امتحان کنید.')).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Phone navigation' }).getByRole('link', { name: 'صندوق ورودی، در دسترس نیست' })).toBeVisible();
  await page.evaluate(() => localStorage.setItem('agentogami_token', 'expired-token'));
  answer = { status: 401, json: { error: 'unauthorized' } };
  await alert.getByRole('button', { name: 'تلاش دوباره برای بارگیری صندوق ورودی' }).click();
  await expect(page.getByRole('alert').getByText('ورود شما وجود ندارد یا منقضی شده است. برای دیدن این بخش دوباره وارد شوید.')).toBeVisible();
  await page.reload(); // the shell's own count is a separate, polled read
  await expect(page.getByRole('navigation', { name: 'Phone navigation' }).getByRole('link', { name: 'صندوق ورودی، نیاز به ورود' })).toBeVisible();
  await page.getByRole('alert').getByRole('button', { name: 'ورود', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'ورود', exact: true })).toBeVisible();
  expect(await outside(page)).toEqual([]);
  expect(errors).toEqual([]);
});

// D7: a build approval's description is the build's own JSON (ids, a hash, the model). The Inbox never shows it.
const buildJson = (card: object | null) => JSON.stringify({ workspace_id: wid, spec_ref: `sha256:${'a'.repeat(64)}`, source_hash: `sha256:${'b'.repeat(64)}`,
  metadata: { model: 'openai:gpt-test', audience: 'customer', profile: 'assist' }, ...(card ? { card } : {}) });
for (const language of ['fa', 'en'] as const) {
  test(`M6a Inbox shows a build approval in plain words, never its JSON (${language})`, async ({ page }) => {
    const rows = { count: 4, questions: [], approvals: [
      approval('b1', buildJson({ purpose: 'Answer refund questions', knowledge_sources: [], connections: [] }), 'brain.build_agent', 'Build A'),
      approval('b2', buildJson(null), 'brain.build_agent', 'Build B'),
      approval('b3', '{"note":"x","workspace_id":"ws_123456789abc","digest":"sha256:cc"}', 'some_other_tool', 'Odd tool'),
      approval('b4', 'Publish the new test set', 'approve_quality_set', 'Plain action')] };
    const errors = await host(page, { inbox: () => ({ json: rows }) });
    if (language === 'fa') await persian(page);
    await page.setViewportSize(language === 'fa' ? PHONE : DESKTOP);
    await page.goto('/inbox');
    // The list row (its title) and the detail (the same words) both say it in plain words, never the JSON.
    const row = (name: string) => page.getByRole('list', { name: DESK[language].list }).getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) });
    await expect(row('Build A')).toBeVisible();
    await shot(page, `m6-inbox-build-${language}`);
    const words = language === 'fa'
      ? { build: 'ساخت دستیار شما', odd: 'کاری که به تأیید شما نیاز دارد' } : { build: 'Build your agent', odd: 'An action that needs your approval' };
    await expect(row('Build A').getByText(words.build, { exact: true })).toBeVisible();
    await expect(row('Build B').getByText(words.build, { exact: true })).toBeVisible();
    await expect(row('Odd tool').getByText(words.odd, { exact: true })).toBeVisible();
    await expect(row('Plain action').getByText('Publish the new test set', { exact: true })).toBeVisible();
    for (const name of ['Build A', 'Build B', 'Odd tool']) {
      await toList(page, language);
      const text = await row(name).innerText();
      expect(text, `${name} row`).not.toMatch(/[{}"]|ws_|sha256|spec_ref|openai|digest/);
      const detail = await pickRow(page, language, name);
      expect(await detail.innerText(), `${name} detail`).not.toMatch(/[{}"]|ws_|sha256|spec_ref|openai|digest/);
    }
    // The purpose line (the client's own words) is in the detail of the build that has one.
    const buildA = await pickRow(page, language, 'Build A');
    await expect(buildA.getByText('Answer refund questions', { exact: true })).toHaveAttribute('dir', 'auto');
    expect(await sideways(page), 'sideways scroll').toBe(true);
    expect(errors).toEqual([]);
  });
}

// D20: the first message needs no list of agents. Enter creates the agent and starts the run while the list is still loading.
test('M6a the card makes the agent and sends its brief before the list of agents has loaded', async ({ page }) => {
  const errors = await host(page);
  let held: Route | undefined;
  await page.route(url => url.pathname === '/api/home', route => { held = route; }); // never answered until the end
  await cardAtHome(page, 'Build my shop agent', 'A support agent for my shop');
  const calls: string[] = [];
  await page.route(url => url.pathname === '/api/workspaces', route => { calls.push('create'); return route.fulfill({ json: { workspace_id: wid } }); });
  await page.route(url => url.pathname === `/api/workspaces/${wid}/sessions/${encodeURIComponent(`brain:${wid}`)}/mode`,
    route => { calls.push('mode'); return route.fulfill({ json: { session_id: `brain:${wid}`, selected_mode: 'chat', updated_at: null } }); });
  await page.route(url => decodeURIComponent(url.pathname) === `/api/sessions/brain:${wid}/runs`, route => {
    calls.push('run'); expect(route.request().postDataJSON().input).toBe('A support agent for my shop');
    return route.fulfill({ status: 202, json: { run_id: 'run-first' } });
  });
  try {
    await page.setViewportSize(DESKTOP);
    await page.goto('/');
    await expect(page.getByRole('status', { name: 'Getting your agents' })).toBeVisible(); // the list is still loading
    await page.getByRole('button', { name: 'Earlier talk', exact: true }).click();
    await page.getByRole('button', { name: 'Build my shop agent', exact: true }).click();
    await expect(page).toHaveURL(/\/workspaces\/ws_123456789abc\/agent\/design\?brain_run=run-first$/);
    expect(calls.slice(0, 3)).toEqual(['create', 'mode', 'run']); // the agent page then reads the mode itself
    expect(held, 'the list was still unanswered').toBeDefined();
    expect(errors).toEqual([]);
  } finally { await held?.abort().catch(() => undefined); }
});

// Walk of the live product: the phone bar's Inbox tab showed only its count ("8"); the word was squeezed to nothing. Now the word shows
// and the count is a badge on the icon, so the bar keeps its height.
for (const width of [390, 360]) test(`the phone bar's Inbox tab shows its label with the count as a badge at ${width} px`, async ({ page }) => {
  await host(page);
  await page.setViewportSize({ width, height: 800 });
  await page.goto('/');
  const bar = page.getByRole('navigation', { name: 'Phone navigation' });
  const tab = bar.locator('a[href="/inbox"]');
  const word = tab.locator('.shell-link-label');
  await expect(word).toHaveText('Inbox');
  const wordBox = (await word.boundingBox())!;
  expect(wordBox.height, 'the label has room (it was squeezed to no height)').toBeGreaterThanOrEqual(10);
  const badge = tab.locator('.ui-badge');
  await expect(badge).toHaveText('3');
  const badgeBox = (await badge.boundingBox())!;
  const tabBox = (await tab.boundingBox())!;
  expect(badgeBox.y + badgeBox.height <= wordBox.y + 1 || badgeBox.x >= wordBox.x + wordBox.width || badgeBox.x + badgeBox.width <= wordBox.x, 'the badge does not sit on the word').toBe(true);
  expect(badgeBox.x >= tabBox.x && badgeBox.x + badgeBox.width <= tabBox.x + tabBox.width, 'the badge stays inside its tab').toBe(true);
  expect((await bar.boundingBox())!.height).toBeLessThanOrEqual(56);
});

// D21: on a phone the header, the breadcrumb and the bottom bar took a third of the screen.
test('M6a on a phone the shell gives the screen back to the page', async ({ page }) => {
  const errors = await host(page);
  await page.setViewportSize(PHONE);
  // Home now opens with the brain (88 px) above its question, so its title sits lower than the Inbox's.
  for (const [path, title, titleTop] of [['/', 'What should we do today?', 230], ['/inbox', 'Inbox', 120]] as const) {
    await page.goto(path);
    await expect(page.getByRole('heading', { name: title, level: 1 })).toBeVisible();
    await shot(page, `m6-shell-phone-${path === '/' ? 'home' : 'inbox'}`);
    expect(await page.getByRole('heading', { name: title, level: 1 }).evaluate(node => node.getBoundingClientRect().top), `${path} title`).toBeLessThan(titleTop);
    // The breadcrumb stays, as one thin line (Home has none: the active "Agents" tab says where you are).
    const crumb = page.getByRole('navigation', { name: 'Breadcrumb' });
    if (path === '/') await expect(crumb).toHaveCount(0);
    else {
      await expect(crumb).toBeVisible();
      expect((await crumb.boundingBox())!.height, `${path} breadcrumb`).toBeLessThanOrEqual(30);
    }
    expect(await page.locator('main').evaluate(node => node.getBoundingClientRect().top), `${path} main`).toBeLessThan(90);
    const account = await page.getByRole('button', { name: 'User menu' }).boundingBox();
    expect(account!.height).toBeGreaterThanOrEqual(44);
    expect((await page.locator('header.shell-topbar').boundingBox())!.height).toBeLessThanOrEqual(56);
    expect((await page.getByRole('navigation', { name: 'Phone navigation' }).boundingBox())!.height).toBeLessThanOrEqual(56);
  }
  // A desktop window keeps its breadcrumb.
  await page.setViewportSize(DESKTOP);
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('M6a the Account menu, the Sign in dialog and the toast in Persian, on a phone and on a desktop', async ({ page }) => {
  const errors = await host(page);
  await persian(page);
  await page.setViewportSize(PHONE);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'امروز چه کاری انجام دهیم؟', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'User menu' }).click();
  const panel = page.locator('#user-settings');
  await expect(panel).toBeVisible();
  await shot(page, 'm6-menu-fa-phone');
  expect(await panel.evaluate(node => getComputedStyle(node).direction)).toBe('rtl');
  await expect(panel.getByRole('group', { name: 'پوسته' })).toBeVisible();
  await expect(panel.getByLabel('View')).toHaveCount(0);   // Developer Inspector Mode moved to per-agent Settings
  await expect(panel.getByRole('link', { name: 'مصرف، آمار و صورت‌حساب', exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'ورود', exact: true })).toBeVisible();
  const where = await panel.boundingBox();
  expect(where!.x).toBeGreaterThanOrEqual(0);
  expect(where!.x + where!.width).toBeLessThanOrEqual(PHONE.width);
  expect(await outside(page)).toEqual([]);
  // Sign in: the dialog, then the toast.
  await panel.getByRole('button', { name: 'ورود', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'ورود', exact: true });
  await expect(dialog).toBeVisible();
  await shot(page, 'm6-signin-fa-phone');
  await expect(dialog.getByLabel('توکن')).toHaveAttribute('dir', 'ltr');
  await expect(dialog.getByText('از توکنی استفاده کنید که مدیر سیستم شما داده است.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'ذخیرهٔ توکن' })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'انصراف' })).toBeVisible();
  expect(await dialog.evaluate(node => getComputedStyle(node).direction)).toBe('rtl');
  expect(await dialog.evaluate(node => node.closest('[lang]')?.getAttribute('lang'))).toBe('fa');
  expect(await outside(page)).toEqual([]);
  await dialog.getByLabel('توکن').fill('fixture-token');
  await dialog.getByRole('button', { name: 'ذخیرهٔ توکن' }).click();
  const toast = page.locator('.ui-toast');
  await expect(toast.getByRole('status')).toBeVisible();
  await shot(page, 'm6-toast-fa-phone');
  await expect(toast.getByRole('status')).toHaveText('توکن ورود ذخیره شد');
  await expect(toast.getByRole('button', { name: 'بستن' })).toBeVisible();
  await expect(toast).toHaveAttribute('dir', 'rtl');
  await expect(toast).toHaveAttribute('lang', 'fa');
  // In a right-to-left page the toast sits at the start side (right) as it sits at the end side (right) in English: it mirrors.
  const toastBox = await toast.boundingBox();
  expect(toastBox!.x).toBeLessThan(PHONE.width / 2);
  expect(toastBox!.x).toBeGreaterThanOrEqual(0);
  expect(toastBox!.x + toastBox!.width).toBeLessThanOrEqual(PHONE.width);
  await toast.getByRole('button', { name: 'بستن' }).click();
  await expect(toast).toHaveCount(0);
  // Sign out (shown once a token is saved), on a desktop window.
  await page.setViewportSize(DESKTOP);
  await page.getByRole('button', { name: 'User menu' }).click();
  await page.locator('#user-settings').getByRole('button', { name: 'خروج', exact: true }).click();
  await expect(page.locator('.ui-toast').getByRole('status')).toHaveText('از حساب خارج شدید');
  expect(await outside(page)).toEqual([]);
  expect(await sideways(page), 'sideways scroll').toBe(true);
  // Switching the language in the menu turns the whole shell, its words and its direction.
  await page.getByRole('button', { name: 'User menu' }).click();
  await page.getByLabel('Language').selectOption('en');
  await expect(page.locator('.app-shell')).toHaveAttribute('dir', 'ltr');
  await expect(page.getByRole('heading', { name: 'What should we do today?', level: 1 })).toBeVisible();
  await expect(page.getByRole('button', { name: 'User menu' })).toHaveText('Account');
  await expect(page.locator('.ui-toast')).toHaveAttribute('dir', 'ltr');
  expect(errors).toEqual([]);
});

for (const [language, words] of [
  ['fa', { loading: 'در حال آماده‌سازی', confirm: 'تأیید', cancel: 'انصراف', working: 'در حال انجام', failed: 'انجام نشد', retry: 'انجام نشد. دوباره تلاش کنید.', dismiss: 'بستن' }],
  ['en', { loading: 'Getting things ready', confirm: 'Confirm', cancel: 'Cancel', working: 'Working', failed: 'Could not finish', retry: 'Could not finish. Please try again.', dismiss: 'Dismiss' }],
] as const) {
  test(`M6a the shared defaults (loading label, Confirm, Cancel, Working, Could not finish, Dismiss) follow the language (${language})`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(value => localStorage.setItem('agentogami_studio_language', value), language);
    await page.goto('/e2e/e2e-b-primitives.html');
    await expect(page.getByRole('status', { name: words.loading })).toBeVisible();
    await expect(page.locator('.ui-toast').getByRole('button', { name: words.dismiss })).toBeVisible();
    await expect(page.locator('.ui-toast')).toHaveAttribute('dir', language === 'fa' ? 'rtl' : 'ltr');
    await page.getByRole('button', { name: 'open' }).click();
    const dialog = page.getByRole('dialog', { name: 'Title from the caller' });
    await expect(dialog.getByRole('button', { name: words.cancel })).toBeVisible();
    await dialog.getByRole('button', { name: words.confirm }).click();
    await expect(dialog.getByRole('button', { name: words.working })).toBeVisible();
    await expect(dialog.getByRole('heading', { name: words.failed, exact: true })).toBeVisible();
    await expect(dialog.getByText(words.retry, { exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test('M6a Home in English is exactly what it was', async ({ page }) => {
  let answer: { status?: number; json: unknown } = { json: { agents: agents() } };
  const errors = await host(page, { home: () => answer });
  await page.addInitScript(() => localStorage.setItem('agentogami:view:local', 'advanced'));   // U4: version and spend are Advanced-view facts (no token: the key is `local`)
  await page.setViewportSize(DESKTOP);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'What should we do today?', level: 1 })).toBeVisible();
  await expect(page.locator('.app-shell')).toHaveAttribute('dir', 'ltr');
  // Slice 7: Home is one box to the designer, three examples inside it, one line for what waits, the agents beside it.
  await expect(page.getByText('Describe a new agent, or ask about yours. I build, test, deploy and watch them for you.', { exact: true })).toBeVisible();
  const ask = page.getByRole('textbox', { name: 'Talk to your designer', exact: true });
  await expect(ask).toHaveAttribute('placeholder', 'What should we do? Describe a new agent or ask about yours…');
  await expect(page.getByRole('button', { name: 'Ask the brain', exact: true })).toBeVisible();
  await expect(page.getByText('3 requests need your answer', { exact: true })).toBeVisible();
  await expect(page.locator('.home-waiting').getByRole('link', { name: 'Open', exact: true })).toHaveAttribute('href', '/inbox');
  await expect(page.getByText(/Talking about|Whole workspace/)).toHaveCount(0);   // the old scope chip is gone
  await expect(page.locator('a[href^="/new"]')).toHaveCount(0);                  // there is no build page
  const examples = page.getByRole('group', { name: 'Examples' });
  for (const [name, text] of [
    ['FAQ assistant', 'I need an FAQ assistant that answers from the help material I provide.'],
    ['Website knowledge assistant', 'I need a knowledge assistant for my website. Help me choose and verify the pages it should use.'],
    ['WooCommerce support assistant', 'I need a WooCommerce support assistant. First understand my store and support tasks; ask before connecting or changing anything.']]) {
    await ask.fill('');
    await page.getByRole('group', { name: 'Examples' }).getByRole('button', { name, exact: true }).click();
    await expect(ask).toHaveValue(text);
  }
  await expect(examples).toHaveCount(0);   // the box holds words: the examples step aside
  await expect(page.getByRole('heading', { name: 'Your agents', level: 2 })).toBeVisible();
  const live = page.getByRole('region', { name: 'Support helper', exact: true });
  await expect(live.getByText('Live v3', { exact: true })).toBeVisible();
  await expect(live.getByText('$12.34 spent', { exact: true })).toBeVisible();
  await expect(live.getByText('$0.50 held', { exact: true })).toBeVisible();
  await expect(page.getByText('Spend unavailable', { exact: true })).toHaveCount(3);
  await expect(page.getByText('Draft', { exact: true })).toBeVisible();
  await expect(page.getByText('Needs you', { exact: true })).toBeVisible();
  await expect(page.getByText('Building', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Review requests', exact: true })).toBeVisible();
  await live.getByRole('button', { name: 'Rename Support helper', exact: true }).click();
  await expect(live.getByLabel('Agent name', { exact: true })).toHaveValue('Support helper');
  await expect(live.getByRole('button', { name: 'Save name', exact: true })).toBeVisible();
  await expect(live.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  await live.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(live.getByRole('button', { name: 'Rename Support helper', exact: true })).toHaveText('Rename');
  // The shell.
  await expect(page.getByRole('link', { name: 'Skip to content', exact: true })).toHaveAttribute('href', '#main-content');
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(nav.getByRole('link', { name: 'Agents', exact: true })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Inbox, 3 approvals and questions pending', exact: true })).toHaveText('Inbox 3');
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toHaveCount(0);   // Home has no trail: the active "Agents" tab says it
  await expect(page.getByRole('button', { name: 'User menu' })).toHaveText('Account');
  // A6 (REVIEW.md Phase A): one brand name from one message, in the header and in the page title; never the placeholder "Fable".
  // brand.md 15.2: the header shows the lockup "agentogami" then "Studio"; the page title says "agentogami Studio".
  await expect(page.locator('.shell-brand')).toContainText('agentogami');
  await expect(page.locator('.shell-brand')).toContainText('Studio');
  await expect(page.locator('.shell-brand')).toHaveAttribute('aria-label', 'agentogami Studio');
  await expect(page).toHaveTitle('agentogami Studio');
  expect(await page.locator('body').innerText()).not.toMatch(/fable/i);
  const brand = await page.locator('.shell-brand').boundingBox();
  const account = await page.getByRole('button', { name: 'User menu' }).boundingBox();
  expect(brand!.x).toBeLessThan(account!.x);
  // Failures.
  answer = { status: 500, json: { error: 'down' } };
  await page.reload();
  await expect(page.getByRole('alert').getByRole('heading', { name: 'Agents unavailable', exact: true })).toBeVisible();
  await expect(page.getByRole('alert').getByText('Try loading your agents again.', { exact: true })).toBeVisible();
  await page.evaluate(() => localStorage.setItem('agentogami_token', 'expired-token'));   // a sign-in that stopped working; a visitor who never signed in is welcomed (signed-out-welcome.spec.ts)
  answer = { status: 401, json: { error: 'unauthorized' } };
  await page.getByRole('button', { name: 'Try loading agents again', exact: true }).click();
  await expect(page.getByRole('alert').getByText('Your sign-in is missing or has expired. Sign in again to see this.', { exact: true })).toBeVisible();
  await page.getByRole('alert').getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Sign in', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  answer = { json: { agents: [] } };
  await page.reload();
  await expect(page.getByRole('heading', { name: 'No agents yet', exact: true })).toBeVisible();
  await expect(page.getByText('Describe the job in the box. Your designer offers a card, and your click on it makes the agent.', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('M6a Inbox in English: the same requests and actions, as a desk of views, a list and a detail', async ({ page }) => {
  let answer: { status?: number; json: unknown } = { json: inbox() };
  const errors = await host(page, { inbox: () => answer });
  await page.setViewportSize(DESKTOP);
  await page.goto('/inbox');
  await expect(page.getByRole('heading', { name: 'Inbox', exact: true, level: 1 })).toBeVisible();
  await expect(page.getByText('Decisions and checks that need you.', { exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toHaveText('AgentsInbox');
  const views = page.getByRole('navigation', { name: 'Inbox views' });
  await expect(views.getByRole('button', { name: /^Needs you\s*3$/ })).toBeVisible();
  await expect(views.getByRole('button', { name: /^Checks and comments\s*3$/ })).toBeVisible();   // one weekly alert and two review sets
  const list = page.getByRole('list', { name: 'Requests' });
  const row = list.getByRole('listitem').filter({ has: page.getByText('Publish the new test set', { exact: true }) });
  await expect(row.getByText('Approval needed', { exact: true })).toBeVisible();
  await expect(row.getByText(/^Expires in \d+:\d\d$/)).toBeVisible();
  await expect(list.getByText('Saving a test set', { exact: true })).toBeVisible(); // no description: the tool's own words
  const detail = await pickRow(page, 'en', 'Publish the new test set');
  await expect(detail.getByRole('heading', { name: 'Returns helper', exact: true })).toBeVisible();
  await expect(detail.getByRole('link', { name: 'Open run', exact: true })).toBeVisible();
  const question = list.getByRole('listitem').filter({ has: page.getByText('Which report do you want?', { exact: true }) });
  await expect(question.getByText('Question for you', { exact: true })).toBeVisible();
  const questionDetail = await pickRow(page, 'en', 'Which report do you want?');
  await expect(questionDetail.getByRole('link', { name: 'Answer question', exact: true })).toBeVisible();
  await pickView(page, 'en', 'Checks and comments');
  const weekly = await pickRow(page, 'en', '7 questions failed this week');
  await expect(weekly.getByText('Weekly check', { exact: true })).toBeVisible();
  await expect(weekly.getByText('This week’s check failed 7 questions:', { exact: true })).toBeVisible();
  await expect(weekly.getByText('and 2 more', { exact: true })).toBeVisible();
  await expect(weekly.getByRole('link', { name: 'See the quality results', exact: true })).toBeVisible();
  for (const text of ['3 comments are waiting for your review.', '1 comment is waiting for your review.']) {
    const comments = await pickRow(page, 'en', text);
    await expect(comments.getByText(text, { exact: true })).toBeVisible();
    await expect(comments.getByRole('link', { name: 'Review comments', exact: true })).toBeVisible();
  }
  // "Filter by agent": one agent's requests, whatever their kind (2-Zone Inbox top filter).
  await page.getByLabel('Filter by agent').selectOption({ label: 'Shop helper (2)' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await expect(list.getByText('Which report do you want?', { exact: true })).toBeVisible();
  await expect(list.getByText('1 comment is waiting for your review.', { exact: true })).toBeVisible();
  await expect(list.getByText('Publish the new test set', { exact: true })).toHaveCount(0);
  await page.getByLabel('Filter by agent').selectOption('all');
  await pickView(page, 'en', 'Needs you');
  const reviewDetail = await pickRow(page, 'en', 'Publish the new test set');
  await expect(reviewDetail.getByRole('link', { name: 'Open run', exact: true })).toBeVisible();
  await expect(reviewDetail.getByRole('button', { name: 'Allow once', exact: true })).toBeVisible();
  answer = { json: emptyInbox };
  await page.reload();
  await expect(page.getByRole('heading', { name: 'No approvals or questions pending', exact: true })).toBeVisible();
  await expect(page.getByText('New requests will appear here.', { exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Inbox, 0 approvals and questions pending', exact: true })).toHaveText('Inbox');
  answer = { status: 500, json: { error: 'down' } };
  await page.reload();
  await expect(page.getByRole('alert').getByRole('heading', { name: 'Inbox is unavailable', exact: true })).toBeVisible();
  await expect(page.getByRole('alert').getByText('Try loading your approvals and questions again.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry loading inbox', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Inbox, unavailable', exact: true })).toBeVisible();
  await page.evaluate(() => localStorage.setItem('agentogami_token', 'expired-token'));
  answer = { status: 401, json: { error: 'unauthorized' } };
  await page.getByRole('button', { name: 'Retry loading inbox', exact: true }).click();
  await expect(page.getByRole('alert').getByText('Your sign-in is missing or has expired. Sign in again to see this.', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('link', { name: 'Inbox, sign in needed', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('M6a the Account menu, the Sign in dialog and the toast in English are exactly what they were', async ({ page }) => {
  const errors = await host(page);
  await page.setViewportSize(PHONE);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'What should we do today?', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'User menu' }).click();
  const panel = page.locator('#user-settings');
  await expect(panel.getByRole('group', { name: 'Theme' })).toBeVisible();
  await expect(panel.getByLabel('View')).toHaveCount(0);   // Developer Inspector Mode moved to per-agent Settings
  await expect(panel.getByRole('link', { name: 'Usage, Analytics & Billing', exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Sign in', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Sign in', exact: true });
  await expect(dialog.getByLabel('Token', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Use the token provided by your administrator.', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  await dialog.getByLabel('Token', { exact: true }).fill('fixture-token');
  await dialog.getByRole('button', { name: 'Save token', exact: true }).click();
  const toast = page.locator('.ui-toast');
  await expect(toast.getByRole('status')).toHaveText('Sign-in token saved');
  await expect(toast.getByRole('button', { name: 'Dismiss', exact: true })).toBeVisible();
  const toastBox = await toast.boundingBox();
  expect(toastBox!.x).toBeGreaterThan(PHONE.width / 2 - 100); // English keeps the toast on the right
  await toast.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await page.getByRole('button', { name: 'User menu' }).click();
  await page.locator('#user-settings').getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.locator('.ui-toast').getByRole('status')).toHaveText('Signed out');
  expect(errors).toEqual([]);
});

// P78: the sign-in notice goes away by itself after about five seconds, stays for a while first, and sits in the bottom-end corner
// with a margin (it must not cover the page's content the way it covered the review card's Evidence column).
test('P78 the sign-in notice leaves by itself after about five seconds, and sits in the bottom-end corner with a margin', async ({ page }) => {
  const errors = await host(page);
  await page.setViewportSize(DESKTOP);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'What should we do today?', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'User menu' }).click();
  await page.locator('#user-settings').getByRole('button', { name: 'Sign in', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Sign in', exact: true });
  await dialog.getByLabel('Token', { exact: true }).fill('fixture-token');
  await dialog.getByRole('button', { name: 'Save token', exact: true }).click();
  const toast = page.locator('.ui-toast');
  await expect(toast.getByRole('status')).toHaveText('Sign-in token saved');
  await shot(page, 'ui78_toast-desktop');
  const box = await toast.boundingBox();
  expect(DESKTOP.width - (box!.x + box!.width), 'a margin from the right edge').toBeGreaterThanOrEqual(8);
  expect(DESKTOP.width - (box!.x + box!.width), 'in the bottom-end corner').toBeLessThanOrEqual(32);
  expect(DESKTOP.height - (box!.y + box!.height), 'a margin from the bottom edge').toBeGreaterThanOrEqual(8);
  expect(DESKTOP.height - (box!.y + box!.height), 'in the bottom-end corner, not above the page').toBeLessThanOrEqual(32);
  const shownAt = Date.now();
  await expect(toast, 'gone after its timeout, without a click').toHaveCount(0, { timeout: 10000 });
  expect(Date.now() - shownAt, 'it stays for about five seconds first').toBeGreaterThanOrEqual(4000);
  expect(errors).toEqual([]);
});

test('M6a every English key of the shell file has a Persian one with the same {variables}', () => {
  const read = (name: string): Record<string, string> => JSON.parse(readFileSync(`src/i18n/messages/${name}`, 'utf8'));
  const en = read('shell.en.json');
  const fa = read('shell.fa.json');
  const vars = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
  const missing = Object.keys(en).filter(key => !fa[key]);
  const extra = Object.keys(fa).filter(key => !(key in en));
  const changed = Object.keys(en).filter(key => fa[key] && JSON.stringify(vars(en[key])) !== JSON.stringify(vars(fa[key])));
  // The brand name is written the same in both languages (like a language's own name), so it carries no Persian letters.
  const unwritten = Object.keys(en).filter(key => fa[key] && key !== 'ui.number' && key !== 'shell.brand' && !/[؀-ۿ]/.test(fa[key]));
  expect({ missing, extra, changed, unwritten }).toEqual({ missing: [], extra: [], changed: [], unwritten: [] });
});

// Slice 7: there is no build page. Its old address lands on Home, which has no trail (the active "Agents" tab says where you are).
test('slice 7: an old /new address lands on Home, with no breadcrumb, in English and in Persian', async ({ page }) => {
  const errors = await host(page);
  await page.goto('/new');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { name: 'What should we do today?', level: 1 })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Breadcrumb', exact: true })).toHaveCount(0);
  await persian(page);
  await page.goto('/new');
  await expect(page.getByRole('heading', { name: 'امروز چه کاری انجام دهیم؟', level: 1 })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Breadcrumb', exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

// The top bar of a phone holds the logo (with "Studio" while there is room), the light/dark switch and the Account menu. They never overlap,
// and the switch keeps its 44 px hit area.
for (const language of ['en', 'fa'] as const) for (const width of [360, 375, 390]) {
  test(`the top bar and bottom bar on a ${width} px phone: logo, light/dark switch and Account menu do not overlap, nothing is cut (${language})`, async ({ page }) => {
    await host(page);
    if (language === 'fa') await persian(page);
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/');
    const bar = page.locator('.shell-topbar');
    await expect(bar).toBeVisible();
    const boxes = await bar.evaluate(node => [...node.querySelectorAll<HTMLElement>('.shell-brand, .shell-brand-product, .shell-icon-button, .shell-user-trigger')]
      .filter(element => element.getBoundingClientRect().width > 0)
      .map(element => { const r = element.getBoundingClientRect(); return { name: element.className || element.tagName, left: r.left, right: r.right, width: r.width, height: r.height }; }));
    const names = boxes.map(box => box.name);
    expect(names, JSON.stringify(boxes)).toContain('shell-icon-button');
    // "Studio" sits inside the brand link: the brand's box and the word are each checked against the switch and the Account menu, not against each other
    const others = boxes.filter(box => box.name !== 'shell-brand' && box.name !== 'shell-brand-product');
    for (const name of ['shell-brand', 'shell-brand-product']) {
      const mine = boxes.find(box => box.name === name);   // the word "Studio" may be left out of a narrow bar, never overlapped
      if (!mine) continue;
      for (const other of others) expect(mine.right <= other.left + 0.5 || mine.left >= other.right - 0.5, `${name} overlaps ${other.name}: ${JSON.stringify(boxes)}`).toBe(true);
    }
    const [first, second] = [...others].sort((x, y) => x.left - y.left);
    expect(second.left, `the switch and the Account menu overlap: ${JSON.stringify(boxes)}`).toBeGreaterThanOrEqual(first.right - 0.5);
    const toggle = boxes.find(box => box.name === 'shell-icon-button')!;
    expect(toggle.width).toBeGreaterThanOrEqual(43.5); expect(toggle.height).toBeGreaterThanOrEqual(43.5);
    // the bottom bar's labels and icons stay inside the screen too (the longest Persian label is the tight one)
    const cut = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.shell-phone-nav *')].filter(node => { const r = node.getBoundingClientRect(); return r.width > 0 && (r.left < -0.5 || r.right > innerWidth + 0.5); })
      .map(node => `${node.tagName.toLowerCase()} ${Math.round(node.getBoundingClientRect().left)}-${Math.round(node.getBoundingClientRect().right)}`));
    expect(cut, 'the bottom bar is inside the screen').toEqual([]);
    expect(await sideways(page), 'sideways scroll').toBe(true);
  });
}
