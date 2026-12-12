import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';

// Issue #111 /  phase 2: two people signed in with Google on the real page with the scripted model: the owner sends a copy, the recipient accepts and owns it.
// What this offline harness does not reach: the real Google servers (the sign-up route is real, the Google exchange is the test's stand-in), real embeddings or documents (the journey's
// agent has no documents; the document names and passage carry are covered by tests/hosts/test_agent_copy_offers.py), an agent actually served by the deployer (no Docker here), and Stack 1.
const base = process.env.INVITED_BASE!;
const workspace = process.env.INVITED_WORKSPACE!;
const senderCookies = JSON.parse(process.env.INVITED_COOKIES!) as { name: string; value: string }[];
const recipientCookies = JSON.parse(process.env.RECIPIENT_COOKIES!) as { name: string; value: string }[];
const shots = process.env.INVITED_SHOTS!;
const RECIPIENT = 'recipient@example.org';
const SENDER = 'newcomer@example.com';

async function context(browser: Browser, cookies: typeof senderCookies, theme: 'dark' | 'light', language: 'en' | 'fa'): Promise<BrowserContext> {
  const made = await browser.newContext({ baseURL: 'http://127.0.0.1:5193', colorScheme: theme === 'light' ? 'light' : 'dark', viewport: { width: 1440, height: 900 } });
  await made.addCookies(cookies.map(cookie => ({ ...cookie, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Strict' as const })));
  await made.addInitScript(([t, l]) => { localStorage.setItem('agentogami_theme', t === 'light' ? 'light' : 'dark'); localStorage.setItem('agentogami_studio_language', l); }, [theme, language]);
  return made;
}
const shot = (page: Page, name: string) => page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });

async function say(page: Page, words: string, reply: string) {
  await page.getByRole('textbox', { name: 'Message your designer' }).fill(words);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText(reply, { exact: false }).last()).toBeVisible({ timeout: 60_000 });
}

async function homeCopyDialog(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: /^(Copy|کپی)$/ }).first().click();
  return page.getByRole('dialog');
}

async function acceptNewestOffer(browser: Browser, theme: 'dark' | 'light', language: 'en' | 'fa', shotPrefix: string) {
  const made = await context(browser, recipientCookies, theme, language);
  const page = await made.newPage();
  await page.goto('/');
  await expect(page.getByRole('region', { name: language === 'fa' ? 'پیشنهادهای کپی' : 'Offers of a copy' })).toBeVisible({ timeout: 20_000 });
  await shot(page, `${shotPrefix}-recipient-home-${theme}-${language}`);
  await page.getByRole('button', { name: language === 'fa' ? 'بررسی و تصمیم' : 'Review and decide', exact: true }).click();
  const screen = page.getByRole('dialog');
  await expect(screen.getByText(SENDER, { exact: false }).first()).toBeVisible({ timeout: 20_000 });
  await shot(page, `${shotPrefix}-recipient-consent-${theme}-${language}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await shot(page, `${shotPrefix}-recipient-consent-${theme}-${language}-390`);
  await page.setViewportSize({ width: 1440, height: 900 });
  await screen.getByRole('button', { name: language === 'fa' ? 'پذیرش این نسخه' : 'Accept this copy', exact: true }).click();
  await expect(screen.getByRole('link', { name: language === 'fa' ? 'باز کردن کپی' : 'Open the copy', exact: true })).toBeVisible({ timeout: 90_000 });
  await shot(page, `${shotPrefix}-recipient-accepted-${theme}-${language}`);
  await screen.getByRole('link', { name: language === 'fa' ? 'باز کردن کپی' : 'Open the copy', exact: true }).click();
  await expect(page).toHaveURL(/\/workspaces\/ws_[0-9a-f]{12}\/agent\/design/, { timeout: 20_000 });
  expect(page.url()).not.toContain(workspace);
  return page;
}

test('an owner sends a copy by email; the recipient accepts, owns a separate copy, and a copy with no results is tested with their own click', async ({ browser }) => {
  expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  const senderContext = await context(browser, senderCookies, 'dark', 'en');
  const senderPage = await senderContext.newPage();
  await senderPage.goto(`/workspaces/${workspace}/studio`);
  await expect(senderPage.getByRole('textbox', { name: 'Message your designer' })).toBeVisible();
  await say(senderPage, 'Tell me what it should do', 'Recorded your purpose.');
  await say(senderPage, 'Please make a first draft', 'Your first draft is ready.');
  await senderPage.getByRole('textbox', { name: 'Message your designer' }).fill('Build it');
  await senderPage.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(senderPage.getByRole('button', { name: 'Approve and build', exact: true })).toBeVisible({ timeout: 60_000 });
  await senderPage.getByRole('button', { name: 'Approve and build', exact: true }).click();
  await expect(senderPage.getByText('Your agent is built.', { exact: false }).last()).toBeVisible({ timeout: 90_000 });
  await say(senderPage, 'Draft the tests', 'Test questions drafted.');
  await say(senderPage, 'Publish the tests', 'Test questions published.');
  await say(senderPage, 'Draft the world', 'Test world drafted.');
  await say(senderPage, 'Publish the world', 'Test world published.');

  // --- 1. a copy with no test results yet: the recipient runs its self-test with their own click, on their credits ---
  let dialog = await homeCopyDialog(senderPage);
  await dialog.getByRole('button', { name: 'Send to someone', exact: true }).click();
  await dialog.getByLabel('Their sign-in email').fill(RECIPIENT);
  await dialog.getByRole('button', { name: 'Check what will be sent', exact: true }).click();
  await expect(dialog.getByText('its test questions and expected answers and its test world', { exact: false })).toBeVisible({ timeout: 20_000 });
  await expect(dialog.getByRole('button', { name: 'Send this copy', exact: true })).toBeDisabled();
  await shot(senderPage, '01-send-consent-no-results-dark-en');
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Send this copy', exact: true }).click();
  await expect(dialog.getByText('Offer sent.', { exact: false })).toBeVisible({ timeout: 20_000 });
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(senderPage.getByText('Copies you sent')).toBeVisible({ timeout: 20_000 });
  await shot(senderPage, '02-sent-list-dark-en');

  const untested = await acceptNewestOffer(browser, 'dark', 'en', '03');
  // Studio redesign slice 3: the copy's test offer and its report are the test report card in the conversation
  const untestedCard = untested.getByRole('region', { name: 'Test report', exact: true });
  await expect(untestedCard.getByText('This is a copy that came with no test results.', { exact: false })).toBeVisible({ timeout: 30_000 });
  await expect(untestedCard.getByText(/up to \$\d/)).toBeVisible();
  await shot(untested, '04-untested-copy-dark-en');
  await untestedCard.getByRole('button', { name: 'Test this copy', exact: true }).click();
  await expect(untestedCard.getByText('of 3 test questions passed', { exact: false })).toBeVisible({ timeout: 180_000 });
  await shot(untested, '05-untested-copy-tested-dark-en');
  await untested.context().close();

  // --- 2. the sender self-tests, then sends a copy WITH results, in Persian and light; the recipient accepts the carried results with their own click ---
  await senderPage.goto(`/workspaces/${workspace}/studio`);
  await say(senderPage, 'Run the self-test', 'Self-test admitted.');
  await senderPage.goto(`/workspaces/${workspace}/agent/design`);
  await expect(senderPage.getByText('The self-test has finished: 3 of 3 passed.', { exact: false })).toBeVisible({ timeout: 120_000 });
  const faContext = await context(browser, senderCookies, 'light', 'fa');
  const faPage = await faContext.newPage();
  dialog = await homeCopyDialog(faPage);
  await dialog.getByRole('button', { name: 'ارسال برای شخص دیگر', exact: true }).click();
  await dialog.getByLabel('ایمیل ورود آن شخص').fill(RECIPIENT);
  await dialog.getByRole('button', { name: 'بررسی آنچه ارسال می‌شود', exact: true }).click();
  await expect(dialog.getByText('دنیای آزمون، نتیجه آزمون‌ها', { exact: false })).toBeVisible({ timeout: 20_000 });
  await shot(faPage, '06-send-consent-with-results-light-fa');
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'ارسال این نسخه', exact: true }).click();
  await expect(dialog.getByText('پیشنهاد ارسال شد.', { exact: false })).toBeVisible({ timeout: 20_000 });
  await shot(faPage, '07-offer-sent-light-fa');
  await faContext.close();

  const carried = await acceptNewestOffer(browser, 'light', 'fa', '08');
  await expect(carried.getByText('این نتایج آزمون از دستیار اصلی آورده شده‌اند', { exact: false })).toBeVisible({ timeout: 30_000 });
  await shot(carried, '09-carried-copy-light-fa');
  await carried.getByRole('button', { name: 'پذیرش نتایج آزمون منتقل‌شده', exact: true }).click();
  await expect(carried.getByRole('button', { name: 'پذیرش نتایج آزمون منتقل‌شده', exact: true })).toHaveCount(0, { timeout: 20_000 });
  await shot(carried, '10-carried-accepted-light-fa');
  await carried.context().close();

  // --- both offers are accepted on the sender's list, and neither names the recipient in full ---
  await senderPage.goto('/');
  await expect(senderPage.getByText('Accepted', { exact: true }).first()).toBeVisible({ timeout: 20_000 });
  await expect(senderPage.getByText(RECIPIENT, { exact: true })).toHaveCount(0);
  await shot(senderPage, '11-sent-accepted-dark-en');
  await senderContext.close();
});
