import { expect, test, type Page } from '@playwright/test';

// M6 part B: the blueprint's fixed host sentences map to Persian by exact match; anything else comes back as the host wrote it.
// Unit test of the pure mapping (src/components/hostPhrases.ts). The modules run in the page, served by Vite (the language files
// are JSON modules, which Node cannot import without attributes); the assertions run here. The English message of every entry must
// equal the host's sentence, so the table cannot drift from agentogami/hosts/blueprint.py without this test saying so.
const clean = (text: string) => text.replace(/[⁦-⁩]/g, '');

/** Runs `body` in the page with `phrases` (hostPhrases.ts), `i18n` (i18n/index.tsx) and `fa`/`en` (message functions). */
async function inPage<T>(page: Page, body: string): Promise<T> {
  await page.route('**/api/**', route => route.fulfill({ status: 404, json: { detail: 'none' } }));
  await page.goto('/');
  return page.evaluate(`(async () => {
    const phrases = await import('/src/components/hostPhrases.ts');
    const i18n = await import('/src/i18n/index.tsx');
    const fa = (key, vars) => i18n.translate('fa', key, vars);
    const en = (key, vars) => i18n.translate('en', key, vars);
    ${body}
  })()`) as Promise<T>;
}

test('every fixed host sentence has a Persian message and its English message is the host sentence', async ({ page }) => {
  const rows = await inPage<Array<{ english: string; key: string; en: string; fa: string; mapped: string; mappedEn: string }>>(page, `
    return phrases.fixedSentences.map(([english, key]) => ({ english, key, en: i18n.messageSets.en[key], fa: i18n.messageSets.fa[key],
      mapped: phrases.hostPhrase(english, fa), mappedEn: phrases.hostPhrase(english, en) }));`);
  expect(rows.length).toBeGreaterThanOrEqual(38);
  for (const row of rows) {
    expect(row.en, row.key).toBe(row.english);
    expect(row.fa, row.key).toBeTruthy();
    expect(row.fa, row.key).not.toBe(row.english);
    expect(row.mapped, row.english).toBe(row.fa);
    expect(row.mappedEn, row.english).toBe(row.english);
  }
});

test('the stopped Live step sentence reads in Persian', async ({ page }) => {
  const mapped = await inPage<string>(page, `return phrases.hostPhrase('Stopped. Start it again from the review.', fa);`);
  expect(mapped).not.toBe('Stopped. Start it again from the review.');
  expect(mapped).toMatch(/[\u0600-\u06FF]/);
});

test('one money formatter: two decimals, and "<$0.01" for a sum under a cent', async ({ page }) => {
  const read = await inPage<string[]>(page, `
    const m = await import('/src/components/money.ts');
    return [m.money(0, 'USD'), m.money(93_100, 'USD'), m.money(221_179, 'USD'), m.money(1, 'USD'), m.money(9_999, 'USD'), m.money(1_500_000, 'USD'), m.money(10_000, 'USD')];`);
  expect(read).toEqual(['$0.00', '$0.09', '$0.22', '<$0.01', '<$0.01', '$1.50', '$0.01']);
});

test('every sentence template reads its numbers and names back from the host sentence', async ({ page }) => {
  const sample: Array<[string, string]> = [
    ['8 of 9 test questions passed.', '۸ از ۹ پرسش آزمایشی قبول شد.'],
    ['8 of 9 test questions passed. Open Quality to see what did not pass.', '۸ از ۹ پرسش آزمایشی قبول شد. برای دیدن موارد ناموفق، تب «کیفیت» را باز کنید.'],
    ['8 of 9 graded test questions passed; 2 were not graded. Open Quality to see why.',
      '۸ از ۹ پرسش آزمایشی ارزیابی‌شده قبول شد؛ ۲ پرسش ارزیابی نشد. برای دیدن علت، تب «کیفیت» را باز کنید.'],
    ['Delivered — tested locally (not yet deployed): Blue Door FAQ · Version 3.', 'تحویل داده شد — به‌صورت محلی آزمایش شد (هنوز مستقر نشده): Blue Door FAQ · نسخهٔ ۳.'],
    ['Delivered — tested locally (not yet deployed): Blue Door FAQ.', 'تحویل داده شد — به‌صورت محلی آزمایش شد (هنوز مستقر نشده): Blue Door FAQ.'],
    ['Your agent is live: Blue Door FAQ · Version 3.', 'دستیار شما فعال است: Blue Door FAQ · نسخهٔ ۳.'],
    ['Your agent is live: Blue Door FAQ.', 'دستیار شما فعال است: Blue Door FAQ.'],
    ['Your agent is live: A. B · Version 12.', 'دستیار شما فعال است: A. B · نسخهٔ ۱۲.'],
    ['Your knowledge · 12 pages read', 'دانش شما · ۱۲ صفحه خوانده شد'],
    ['Reading faq-site did not finish. Try it again.', 'خواندن faq-site تمام نشد. دوباره تلاش کنید.'],
    ['Reads 3 sources: a, b, c', 'از ۳ منبع می‌خواند: a, b, c'],
    ['Reads Return policy page', 'از Return policy page می‌خواند'],
    ['Not ready yet: 2 sources: a, b', 'هنوز آماده نیست: ۲ منبع: a, b'],
    ['Not ready yet: Return policy page', 'هنوز آماده نیست: Return policy page'],
    ['Orders database · needs a test', 'Orders database · نیاز به آزمایش دارد'],
    ['Orders database · needs a key', 'Orders database · نیاز به کلید دارد'],
    ['Orders database · connected', 'Orders database · متصل است'],
    ['2 connection tests passed.', '۲ آزمایش اتصال موفق بود.'],
    ['0 checked tools · 0 read tools', '۰ ابزار بررسی‌شده · ۰ ابزار خواندنی'],
    ['Read and suggest · 12 model requests per run', 'خواندن و پیشنهاد · ۱۲ درخواست مدل در هر اجرا'],
    ['Act with approvals · 30 model requests per run · 5.00 USD per run', 'اقدام با تأیید · ۳۰ درخواست مدل در هر اجرا · 5.00 USD در هر اجرا'],
    ['1 model roles · gpt-test · other-model', '۱ نقش مدل · gpt-test · other-model'],
    ['The per-answer cap USD 0.05 is below the minimum USD 0.35 for this model; raise it on the next build.', 'سقف هزینهٔ هر پاسخ 0.05 USD از کمینهٔ 0.35 USD برای این مدل کمتر است؛ در ساخت بعدی آن را بالا ببرید.'],   // 
    ['Add or skip the source: Return policy page', 'منبع Return policy page را اضافه یا رد کنید'],
    ['Enter the key on the card for hubspot_token, or ask the designer to remove that connection', 'کلید hubspot_token را روی کارتش وارد کنید، یا از طراح بخواهید آن اتصال را حذف کند'],
    ['Not finished: 3 cases could not be graded. Run the self-test again.', 'تمام نشد: ۳ مورد ارزیابی نشد. خودآزمایی را دوباره اجرا کنید.'],
    ['Skip the source, it cannot be tested here: shop_key', 'منبع shop_key را رد کنید؛ اینجا قابل آزمایش نیست'],
    ['The test of Orders database failed: check the key on its card and test again, or skip the source.', 'آزمایش Orders database ناموفق بود: کلید را روی کارتش بررسی کنید و دوباره آزمایش کنید، یا منبع را رد کنید.'],
    ['HTTP 502', 'پاسخ ناموفق از سرور (HTTP ۵۰۲)'],
    ['HTTP 500: the reply was not JSON', 'پاسخ سرور خوانا نبود (HTTP ۵۰۰)'],
    ['Choose one to 8 files.', 'یک تا ۸ فایل انتخاب کنید.'],                 // the attachment count is the caller's own: 4, or 8 for an admin or a paid account
    ['Attach at most 4 files per message.', 'در هر پیام حداکثر ۴ فایل پیوست کنید.'],
    // the review card's blocker lines (a gate's reason after "Not ready: ") and the retire card's description
    ['Not ready: something that passed before now fails', 'آماده نیست: چیزی که پیش‌تر قبول بود اکنون ناموفق است'],
    ["Not ready: a request in your own words is not shown to work: we read your request 'Three emails' as the test question 'What follows?', and the agent's answer did not pass it",
      'آماده نیست: درخواستی به زبان خودتان هنوز کارکردنش نشان داده نشده است'],
    ['Retire the test question "Can you send it?" (now approved, then retired). We wrote it from your words: "I would love it to send". Go live will no longer wait for this request.',
      'پرسش آزمایشی «Can you send it?» را از رده خارج کنید (اکنون تأییدشده، سپس از رده خارج‌شده). آن را از گفته‌های شما نوشتیم: «I would love it to send». راه‌اندازی دیگر منتظر این درخواست نمی‌ماند.'],
    ['instructions edited: "Say hello first" -> "Keep it short please"', 'دستورالعمل‌ها ویرایش شد: از «Say hello first» به «Keep it short please»'],
    ['main model: Claude Opus 5.5 -> none', 'مدل پاسخ‌ها: از Claude Opus 5.5 به هیچ'],
    ['budget_per_run: unset -> 0.05', 'سقف هزینه در هر اجرا: از تنظیم‌نشده به 0.05'],
    ['Set aside the test question "Can you send it?" (now approved, then quarantined).',
      'پرسش آزمایشی «Can you send it?» را کنار بگذارید (اکنون تأییدشده، سپس کنار گذاشته‌شده).'],
  ];
  const out = await inPage<{ templates: number; got: string[]; en: string[] }>(page, `
    const samples = ${JSON.stringify(sample.map(([english]) => english))};
    return { templates: phrases.sentenceTemplates.length, got: samples.map(text => phrases.hostPhrase(text, fa)),
      en: [en('host.test.passed', { passed: '8', of: '9' }),
        en('host.guardrails.summarySpend', { profile: 'Read and suggest', count: '12', spend: '5.00 USD' }),
        en('host.live.liveVersion', { name: 'orders', n: '2' })] };`);
  expect(sample.length).toBe(out.templates + 1);       // every template once; the set-aside form of the card twice
  sample.forEach(([english, persian], index) => expect(clean(out.got[index]), english).toBe(persian));
  // the English message of a template, filled in, is the host sentence again
  expect(out.en).toEqual(['8 of 9 test questions passed.', 'Read and suggest · 12 model requests per run · 5.00 USD per run', 'Your agent is live: orders · Version 2.']);
});

// Joint pass: the host wrote "1 checked tools · 1 read tools"; one tool is now singular in its words, and the Persian reading still finds it.
test('the actions line with one tool reads in Persian', async ({ page }) => {
  const mapped = await inPage<string>(page, `return phrases.hostPhrase('1 checked tool · 1 read tool', fa);`);
  expect(clean(mapped)).toBe('۱ ابزار بررسی‌شده · ۱ ابزار خواندنی');
});

test('a name inside a known sentence is kept character for character and set apart; unknown text is returned as written', async ({ page }) => {
  const unknown = ['Answer order questions for ORD-123', 'پاسخ به پرسش‌های سفارش', 'A new host sentence nobody translated yet', '',
    'describe what you need.', ' Describe what you need.', 'Describe what you need. ', 'Your purpose is confirmed', '5 of 9 test questions passed',
    'Reads', 'model summary'];
  const out = await inPage<{ named: string; unicode: string; unknown: string[]; missing: string[] }>(page, `
    const unknown = ${JSON.stringify(unknown)};
    return { named: phrases.hostPhrase('Orders database · needs a key', fa), unicode: phrases.hostPhrase('Reads Zażółć gęślą jaźń 日本語', fa),
      unknown: unknown.map(text => phrases.hostPhrase(text, fa)),
      missing: ['Connections: Orders database · needs a key', 'Purpose: Describe what you need.', 'knowledge: knowledge summary',
        'Model: A new host sentence nobody translated yet', 'Something: else', 'No colon at all'].map(text => phrases.hostMissing(text, fa)) };`);
  expect(out.named).toContain('⁨Orders database⁩');
  expect(clean(out.named)).toBe('Orders database · نیاز به کلید دارد');
  expect(clean(out.unicode)).toBe('از Zażółć gęślą jaźń 日本語 می‌خواند');
  expect(out.unknown).toEqual(unknown);
  expect(out.missing.map(clean)).toEqual(['اتصال‌ها: Orders database · نیاز به کلید دارد', 'هدف: آنچه نیاز دارید را توصیف کنید.',
    'دانش: knowledge summary', 'مدل: A new host sentence nobody translated yet', 'Something: else', 'No colon at all']);
});

test('the live step shows the agent name and "Version N" in Persian and English, and a hash never reaches the page', async ({ page }) => {
  const out = await inPage<{ fa: string; en: string; none: string }>(page, `
    const text = 'Your agent is live: Blue Door FAQ · Version 3.';
    return { fa: phrases.hostPhrase(text, fa), en: phrases.hostPhrase(text, en), none: phrases.hostPhrase('Your agent is live.', fa) };`);
  expect(clean(out.fa)).toBe('دستیار شما فعال است: Blue Door FAQ · نسخهٔ ۳.');
  expect(clean(out.en)).toBe('Your agent is live: Blue Door FAQ · Version 3.');
  expect(clean(out.none)).toBe('دستیار شما فعال است.');
  expect(out.fa + out.en).not.toMatch(/[0-9a-f]{12}/);
});

// Final pass round 7: "6 of 11 graded test questions passed, and 1 were not graded." The host and Studio say one question in the
// singular in English (the host's sentence too, hosts/blueprint.py); Persian takes a singular verb after any number, so it reads the same.
test('one question not graded is singular: the host sentence, the review card and the Quality notes', async ({ page }) => {
  const out = await inPage<string[]>(page, `return [
    phrases.hostPhrase('6 of 11 graded test questions passed; 1 was not graded. Open Quality to see why.', en),
    phrases.hostPhrase('6 of 11 graded test questions passed; 1 was not graded. Open Quality to see why.', fa),
    en('review.built.issuesGraded', { passed: 6, graded: 11, n: 1 }), en('review.built.issuesGraded', { passed: 6, graded: 11, n: 2 }),
    en('review.built.passedGraded', { passed: 6, graded: 11, n: 1 }), en('quality.paymentNote', { n: 1 }), en('quality.dayLimitNote', { n: 1 }),
    fa('review.built.issuesGraded', { passed: 6, graded: 11, n: 1 })];`);
  expect(out[0]).toBe('6 of 11 graded test questions passed; 1 was not graded. Open Quality to see why.');
  expect(clean(out[1])).toBe('۶ از ۱۱ پرسش آزمایشی ارزیابی‌شده قبول شد؛ ۱ پرسش ارزیابی نشد. برای دیدن علت، تب «کیفیت» را باز کنید.');
  expect(out[2]).toContain('6 of 11 graded test questions passed, and 1 was not graded.');
  expect(out[3]).toContain('and 2 were not graded.');
  expect(out[4]).toBe('6 of 11 graded test questions passed; 1 was not graded.');
  expect(out[5]).toContain('so 1 test was not graded.');
  expect(out[6]).toContain('so 1 test was not graded.');
  expect(clean(out[7])).toContain('۱ پرسش ارزیابی نشد');
});
