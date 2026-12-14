import { expect, test, type Page } from '@playwright/test';

const wid = 'ws_123456789abc';
const answer = { run_id: 'home-first-turn', status: 'completed', output: 'Your native design conversation is open.',
  partial: null, limit_reason: null, verification_status: 'not_requested', pending_approvals: [], unresolved_operations: [],
  usage: { settled: { amount: 80, currency: 'USD' }, held: { amount: 0, currency: 'USD' } } };

async function chrome(page: Page) {
  await page.route('**/v1/**', route => route.fulfill({ json: {
    workspace_id: wid, pending: [], agents: [], workspaces: [], choices: [], messages: [],
  } }));
  await page.route('**/api/inbox', route => route.fulfill({ json: { count: 0, approvals: [], questions: [] } }));
  await page.route('**/api/home/transcript', route => route.fulfill({ json: { session_id: 'home:fixture', latest_run_id: null, messages: [] } }));
  await page.route('**/api/workspaces/*/**', route => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill(path.endsWith('/files/design/proposed-spec.json') ? { status: 404, json: { error: 'No proposal' } }
      : { json: path.endsWith('/brain/transcript') ? { session_id: `brain:${wid}`, latest_run_id: 'home-first-turn', messages: [] }
        : path.endsWith('/mode') ? { session_id: `brain:${wid}`, selected_mode: 'chat', updated_at: null }
        : path.includes('/brain/runs/') ? answer
        : path.endsWith('/composition') ? { report: { ok: false, refusals: [], composition: null, validation: null } }
        : { workspace_id: wid } });
  });
}

test('T05.24 typed HTML-like design titles render as escaped plain text', async ({ page }) => {
  await chrome(page);
  const title = '<img src=x onerror="window.titleExecuted=true"> راهنمای پشتیبانی';
  await page.route('**/api/home', route => route.fulfill({ json: { agents: [
    { workspace_id: wid, name: title, status: 'draft', version: null, spend: null },
  ] } }));
  await page.goto('/');
  const name = page.getByRole('link', { name: title, exact: true });
  await expect(name).toBeVisible();
  await expect(name).toHaveText(title);
  expect(await name.evaluate(element => element.childElementCount)).toBe(0);
  expect(await page.evaluate(() => Object.hasOwn(window, 'titleExecuted'))).toBe(false);
});

/** Slice 7: the Home transcript with the brain's start_build card; the card's click is the one creator of an agent. */
const handOff = { session_id: 'home:fixture', latest_run_id: 'home-run', messages: [
  { role: 'user', parts: [{ kind: 'text', id: 'home-run:0:0', text: 'I want an FAQ assistant' }] },
  { role: 'assistant', parts: [{ kind: 'actions', id: 'home-run:1:0:actions', cards: [{ kind: 'start_build', label: 'Build my FAQ assistant',
    brief: 'An FAQ assistant that explains returns in plain English.' }] }] }] };

test('T05.24a visits and examples create nothing; the card\'s click recovers without duplicate creation and retains exact native retry', async ({ page }) => {
  await chrome(page);
  const creates: string[] = [];
  let owned: object[] = [];
  const admissions: { input: string; request_key: string }[] = [];
  let releaseAck: (() => void) | undefined;
  page.on('request', request => { if (request.method() === 'POST' && /\/(?:api|v1)\/workspaces$/.test(new URL(request.url()).pathname)) creates.push(request.url()); });
  await page.route('**/api/home', route => route.fulfill({ json: { agents: owned } }));
  await page.route('**/api/home/transcript', route => route.fulfill({ json: handOff }));
  await page.route('**/api/runs/home-run', route => route.fulfill({ json: { ...answer, run_id: 'home-run', output: 'Done.' } }));
  await page.route('**/api/workspaces', route => {
    owned = [{ workspace_id: wid, name: 'New agent', status: 'draft', version: null, spend: null }];
    return route.abort('failed'); // the response may be lost after creation
  });
  await page.route('**/api/sessions/**/runs', async route => {
    expect(decodeURIComponent(new URL(route.request().url()).pathname)).toBe(`/api/sessions/brain:${wid}/runs`);
    admissions.push(route.request().postDataJSON());
    if (admissions.length === 1) return route.abort('failed');
    await new Promise<void>(resolve => { releaseAck = resolve; });
    return route.fulfill({ status: 202, json: { run_id: answer.run_id } });
  });
  try {
    await page.goto('/');
    for (let count = 0; count < 3; count++) {
      await expect(page.getByRole('textbox', { name: 'Talk to your designer' })).toBeVisible();
      await expect(page.getByText('Your designer', { exact: true })).toHaveCount(0);
      await page.reload();
    }
    await page.goto('/new?template=faq');   // the old build address lands on Home with the template in the box
    expect(creates).toEqual([]);
    const box = page.getByRole('textbox', { name: 'Talk to your designer' });
    await expect(box).toHaveValue(/FAQ assistant/);
    await page.getByRole('button', { name: 'Earlier talk', exact: true }).click();
    await page.getByRole('button', { name: 'Build my FAQ assistant', exact: true }).dblclick();
    await expect(page.getByText('Creation was not confirmed', { exact: true })).toBeVisible();
    expect(creates).toHaveLength(1);
    await expect(page.getByRole('button', { name: 'Build my FAQ assistant', exact: true })).toBeDisabled();
    expect(creates).toHaveLength(1); expect(admissions).toEqual([]);
    await page.getByRole('button', { name: 'Send this message to New agent', exact: true }).click();
    await expect(page.getByText('Your message was not confirmed', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Retry sending', exact: true }).click();
    await expect.poll(() => Boolean(releaseAck)).toBe(true);
    expect(creates).toHaveLength(1);
    expect(admissions).toHaveLength(2);
    expect(admissions[0]).toEqual({ input: 'An FAQ assistant that explains returns in plain English.', request_key: expect.any(String) });
    expect(admissions[1]).toEqual(admissions[0]);
    await expect(box, 'the box keeps its own draft; the card sent the brief').toHaveValue(/FAQ assistant/);
    releaseAck!();
    await expect(page).toHaveURL(/\/workspaces\/ws_123456789abc\/agent\/design\?brain_run=home-first-turn$/);
    await expect(page.getByText(answer.output, { exact: true })).toBeVisible();
  } finally { releaseAck?.(); }
});

// Final pass: the build card's first message refused with 402 (out of credits, a plan limit) hands the server's sentence to the payment
// dialog and says nothing of its own: not "Your message was not confirmed", which is the wording for a lost answer.
test('a build card whose first message is answered 402 leaves no "not confirmed" line and can be pressed again', async ({ page }) => {
  await chrome(page);
  await page.addInitScript(() => {
    const w = window as unknown as { asked?: unknown[] };
    w.asked = [];
    window.addEventListener('agentogami:payment-needed', event => { w.asked!.push((event as CustomEvent).detail); });
  });
  const sentence = 'You are out of credits. Upgrade your plan or buy more credits to keep going.';
  await page.route('**/api/home/transcript', route => route.fulfill({ json: handOff }));
  await page.route('**/api/runs/home-run', route => route.fulfill({ json: { ...answer, run_id: 'home-run', output: 'Done.' } }));
  await page.route('**/api/workspaces', route => route.fulfill({ status: 201, json: { workspace_id: wid } }));
  let starts = 0;
  await page.route('**/api/sessions/**/runs', route => { starts += 1; return route.fulfill({ status: 402, json: { detail: { code: 'insufficient_credits', message: sentence } } }); });
  await page.goto('/');
  await page.getByRole('button', { name: 'Earlier talk', exact: true }).click();
  await page.getByRole('button', { name: 'Build my FAQ assistant', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { asked: unknown[] }).asked)).toEqual([{ code: 'insufficient_credits', message: sentence }]);
  await expect(page.getByText('Your message was not confirmed')).toHaveCount(0);
  await expect(page.getByText('Creation was not confirmed')).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/);
  expect(starts).toBe(1);
});

// Final pass, row B02: the designer's first message is the brain's brief (the host saves it as the person's message). Talk shows what the
// person typed at Home as their message, and the brief folded under a neutral label; a reload keeps it.
test('after "Start building" the first message is the person\'s own words, and the brain\'s brief is folded under its own label', async ({ page }) => {
  await chrome(page);
  const brief = 'An FAQ assistant that explains returns in plain English.';   // the card's brief, as the host saved it
  const typedWords = 'I want an FAQ assistant';
  await page.route('**/api/home/transcript', route => route.fulfill({ json: handOff }));
  await page.route('**/api/runs/home-run', route => route.fulfill({ json: { ...answer, run_id: 'home-run', output: 'Done.' } }));
  await page.route('**/api/workspaces', route => route.fulfill({ status: 201, json: { workspace_id: wid } }));
  await page.route('**/api/sessions/**/runs', route => route.fulfill({ status: 202, json: { run_id: answer.run_id } }));
  // what the host saved: the brief as the person's first message, then the designer's reply
  await page.route('**/api/workspaces/*/brain/transcript', route => route.fulfill({ json: { session_id: `brain:${wid}`, latest_run_id: answer.run_id, messages: [
    { role: 'user', parts: [{ kind: 'text', id: `${answer.run_id}:0:0`, text: brief }] },
    { role: 'assistant', parts: [{ kind: 'text', id: `${answer.run_id}:1:0`, text: answer.output }] }] } }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Earlier talk', exact: true }).click();
  await page.getByRole('button', { name: 'Build my FAQ assistant', exact: true }).click();
  await expect(page).toHaveURL(/\/agent\/design\?brain_run=/);
  const mine = page.getByLabel('Your message');
  await expect(mine).toContainText(typedWords);
  await expect(mine.getByText('You', { exact: true })).toBeVisible();
  await expect(mine.getByText(brief)).toBeHidden();                       // folded
  await mine.getByText('Brief from the brain', { exact: true }).click();
  await expect(mine.getByText(brief)).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('Your message')).toContainText(typedWords);
  await expect(page.getByLabel('Your message').getByText(brief)).toBeHidden();
});

test('T05.24b named cards show recorded state and spend, persist rename, and hide internal IDs in both themes and on a phone', async ({ page }, info) => {
  await chrome(page);
  await page.addInitScript(() => localStorage.setItem('agentogami:view:local', 'advanced'));   // U4: spend and the version are Advanced-view facts
  const cards = [
    { workspace_id: wid, name: 'Support helper', status: 'live', version: 3,
      spend: { settled: { amount: 12_340_000, currency: 'USD' }, held: { amount: 500_000, currency: 'USD' } } },
    { workspace_id: 'ws_aaaaaaaaaaaa', name: 'Website helper', status: 'draft', version: null, spend: null },
    { workspace_id: 'ws_bbbbbbbbbbbb', name: 'Shop helper', status: 'needs_you', version: null, spend: null },
    { workspace_id: 'ws_cccccccccccc', name: 'New helper', status: 'building', version: null, spend: null },
  ];
  const names: unknown[] = [];
  await page.route('**/api/home', route => route.fulfill({ json: { agents: cards } }));
  await page.route('**/api/workspaces/*/name', route => {
    expect(route.request().method()).toBe('PUT');
    names.push(route.request().postDataJSON());
    cards[0].name = route.request().postDataJSON().name;
    return route.fulfill({ json: { name: cards[0].name } });
  });
  await page.goto('/');
  const support = page.getByRole('region', { name: 'Support helper', exact: true });
  await expect(support.getByText('Live v3', { exact: true })).toBeVisible();
  await expect(support.getByText('$12.34 spent', { exact: true })).toBeVisible();
  await expect(support.getByText('$0.50 held', { exact: true })).toBeVisible();
  await expect(page.getByText('Spend unavailable', { exact: true })).toHaveCount(3);
  await expect(page.getByText('Needs you', { exact: true })).toBeVisible();
  await expect(page.getByText('Building', { exact: true })).toBeVisible();
  await expect(page.getByText('Draft', { exact: true })).toBeVisible();
  await expect(page.getByRole('progressbar')).toHaveCount(0);
  expect(await page.locator('body').innerText()).not.toMatch(/ws_[0-9a-f]{12}|agent_[0-9a-f]+|spec_hash/);
  await page.getByRole('button', { name: 'Rename Support helper', exact: true }).click();
  await page.getByRole('textbox', { name: 'Agent name', exact: true }).fill('Customer care');
  await page.getByRole('textbox', { name: 'Agent name', exact: true }).press('Enter');
  await expect(page.getByRole('region', { name: 'Customer care', exact: true })).toBeVisible();
  expect(names).toEqual([{ name: 'Customer care' }]);
  await page.reload();
  await expect(page.getByRole('region', { name: 'Customer care', exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('home-light.png'), fullPage: true, animations: 'disabled' });
  await page.getByRole('region', { name: 'Customer care', exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('home-light-cards.png'), fullPage: true, animations: 'disabled' });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.getByRole('heading', { name: 'Your agents', exact: true }).first().scrollIntoViewIfNeeded();
  await expect(page.getByRole('button', { name: 'Rename Customer care', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.body.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('home-dark-phone.png'), fullPage: true, animations: 'disabled' });
  await page.getByRole('region', { name: 'New helper', exact: true }).scrollIntoViewIfNeeded();
  await expect(page.getByRole('button', { name: 'Rename New helper', exact: true })).toBeInViewport();
  await page.screenshot({ path: info.outputPath('home-dark-phone-cards.png'), fullPage: true, animations: 'disabled' });
});

// Studio new look: a card that can be opened (an agent card, a linked card) never moves on hover, with motion or without; its edge turns to the
// action colour instead, and it stays calm (no heavy shadow stack) when the pointer is elsewhere.
for (const selector of ['.home-agent-card', 'a.ui-card', '.ui-card--link']) {
  for (const reduced of [true, false]) {
    test(`${selector} keeps still and shows its edge on hover (reduced motion ${reduced ? 'on' : 'off'})`, async ({ page }) => {
      await chrome(page);
      await page.route('**/api/home', route => route.fulfill({ json: { agents: [{ workspace_id: wid, name: 'Support helper', status: 'draft', version: null, spend: null }] } }));
      await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
      await page.goto('/');
      await expect(page.getByRole('region', { name: 'Support helper', exact: true })).toBeVisible();
      // A linked card is not on this page: make one with the app's own classes, so the app's own stylesheet answers.
      await page.evaluate(selector => { if (!document.querySelector(selector)) {
        const link = document.createElement('a'); link.href = '#probe'; link.id = 'probe'; link.textContent = 'Probe card';
        link.className = selector === 'a.ui-card' ? 'ui-card' : 'ui-card ui-card--link'; document.querySelector('main')!.prepend(link); } }, selector);
      const card = page.locator(selector === '.home-agent-card' ? selector : '#probe').first();
      const edge = () => card.evaluate(element => getComputedStyle(element).borderTopColor);
      expect(await card.evaluate(element => getComputedStyle(element).boxShadow)).toBe('none');
      const resting = await edge();
      await card.hover();
      await expect.poll(edge, { timeout: 3000 }).not.toBe(resting);
      expect(await card.evaluate(element => getComputedStyle(element).transform)).toBe('none');
    });
  }
}

// Design review v3: the Inbox title is set like the Home title (size, weight and width), not the browser's default h1.
test('the Inbox page title matches the Home page title', async ({ page }) => {
  await chrome(page);
  await page.route('**/api/home', route => route.fulfill({ json: { agents: [] } }));
  const look = () => page.locator('h1').first().evaluate(element => { const style = getComputedStyle(element);
    return { size: style.fontSize, weight: style.fontWeight, stretch: style.fontStretch }; });
  await page.goto('/');
  await expect(page.locator('h1').first()).toBeVisible();
  const home = await look();
  await page.goto('/inbox');
  await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
  expect(await look()).toEqual(home);
});

// Design review v3: Home asks the question as its title and keeps "Your agents" for the list of agents below it (English and Persian).
for (const [locale, title, list] of [['en-US', 'What should we do today?', 'Your agents'], ['fa-IR', 'امروز چه کاری انجام دهیم؟', 'دستیارهای شما']] as const) {
  test(`Home title asks what the agent should do and the list is named separately (${locale})`, async ({ browser }) => {
    const context = await browser.newContext({ locale });
    const page = await context.newPage();
    await chrome(page);
    await page.route('**/api/home', route => route.fulfill({ json: { agents: [{ workspace_id: wid, name: 'Support helper', status: 'draft', version: null, spend: null }] } }));
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);
    await expect(page.getByRole('heading', { level: 2, name: list, exact: true })).toBeVisible();
    await context.close();
  });
}

// Design review v3: the box inside the aura is a field that grows with what is typed (up to a limit) and has no resize handle.
test('the Home box has no resize handle and grows with its text, up to a limit', async ({ page }) => {
  await chrome(page);
  await page.route('**/api/home', route => route.fulfill({ json: { agents: [] } }));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/');
  const box = page.getByRole('textbox', { name: 'Talk to your designer' });
  await expect(box).toBeVisible();
  const height = () => box.evaluate(element => element.getBoundingClientRect().height);
  expect(await box.evaluate(element => getComputedStyle(element).resize)).toBe('none');
  await box.fill('One line');
  const short = await height();
  await box.fill(Array.from({ length: 16 }, (_, index) => `line ${index}`).join('\n'));
  const long = await height();
  expect(long, 'grows with its text').toBeGreaterThan(short + 60);
  await box.fill(Array.from({ length: 120 }, (_, index) => `line ${index}`).join('\n'));
  expect(await height(), 'stops growing at its limit').toBeLessThanOrEqual(20 * 16 + 1);
});

// Design review v3: Persian text in Studio is set in Vazirmatn (Inter has no Arabic-script glyphs), and Latin text stays in Inter.
test('Persian text loads Vazirmatn and Latin text keeps Inter', async ({ browser }) => {
  const context = await browser.newContext({ locale: 'fa-IR' });
  const page = await context.newPage();
  await chrome(page);
  await page.route('**/api/home', route => route.fulfill({ json: { agents: [] } }));
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('امروز چه کاری انجام دهیم؟');
  const fonts = await page.evaluate(async () => {
    const family = getComputedStyle(document.body).fontFamily;
    const persian = await document.fonts.load('16px "Vazirmatn Variable"', 'دستیار');
    const latin = await document.fonts.load('16px "Inter Variable"', 'Agent');
    return { family, persian: persian.map(face => face.status), latin: latin.map(face => face.status) };
  });
  expect(fonts.family.indexOf('Inter Variable')).toBeGreaterThanOrEqual(0);
  expect(fonts.family.indexOf('Vazirmatn Variable')).toBeGreaterThan(fonts.family.indexOf('Inter Variable'));
  expect(fonts.persian).toEqual(['loaded']);
  expect(fonts.latin).toEqual(['loaded']);
  await context.close();
});

// Brain-first brief 2026-10-23, design A. Home: the inbox chip, the single suggestions row, compact cards that open in place, and a phone
// that never scrolls sideways (the owner's phone screenshot showed the page shifted sideways and the logo cut off).
const manyAgents = Array.from({ length: 11 }, (_, index) => ({ workspace_id: `ws_${String(index).padStart(12, '0')}`,
  name: index === 0 ? 'A_very_long_agent_name_without_any_spaces_to_stress_the_card_width_on_a_phone' : `Agent number ${index}`,
  status: (['draft', 'live', 'needs_you', 'building'] as const)[index % 4], version: index % 4 === 1 ? 2 : null, spend: null }));

async function offenders(page: Page) {
  return page.evaluate(() => [...document.querySelectorAll('body *')].flatMap(element => {
    const box = element.getBoundingClientRect();
    // a card inside a row that scrolls sideways on its own (Home's agents on a phone) is clipped by that row, not page width
    let inner = false;
    for (let up = element.parentElement; up && up !== document.body; up = up.parentElement) if (/(auto|scroll)/.test(getComputedStyle(up).overflowX)) { inner = true; break; }
    return box.width > 0 && !inner && (box.right > document.documentElement.clientWidth + 1 || box.left < -1)
      && getComputedStyle(element).position !== 'fixed' ? [`${element.tagName.toLowerCase()}.${String(element.className).slice(0, 40)} ${Math.round(box.left)}..${Math.round(box.right)}`] : [];
  }).slice(0, 8));
}

test('Home at 390 px does not scroll sideways (home, and the agent list opened in full)', async ({ page }) => {
  await chrome(page);
  await page.route('**/api/home', route => route.fulfill({ json: { agents: manyAgents } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'What should we do today?' })).toBeVisible();
  await expect(page.locator('.home-agent-card')).toHaveCount(4);
  for (const step of ['home', 'all agents']) {
    expect(await offenders(page), `elements outside the screen (${step})`).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `sideways scroll (${step})`).toBe(true);
    expect(await page.locator('.agent-home').evaluate(element => element.scrollWidth <= element.clientWidth), `Home scrolls inside its own box (${step})`).toBe(true);
    // The aura's blurred glow reaches past the phone gutter; a phone browser counts it as page width, so the box's dock clips it.
    expect(await page.locator('.brain-dock').evaluate(element => getComputedStyle(element).overflowX), `the glow is clipped (${step})`).toBe('clip');
    if (step === 'home') await page.getByRole('button', { name: 'See all 11', exact: true }).click();
  }
  // BF.6 review: the clip is a phone fix. On a wide screen the aura's glow is drawn whole.
  await page.setViewportSize({ width: 1280, height: 900 });
  expect(await page.locator('.brain-dock').evaluate(element => getComputedStyle(element).overflowX), 'the glow is not clipped on desktop').toBe('visible');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.home-agent-card')).toHaveCount(11);
  await page.getByRole('button', { name: 'Show fewer', exact: true }).click();
  await expect(page.locator('.home-agent-card')).toHaveCount(4);
});

test('slice 7: Home has one line for what waits (with the inbox link), three examples inside the box, and no scope label', async ({ page }) => {
  await chrome(page);
  let waiting = 3;
  await page.route(url => url.pathname === '/api/inbox', route => route.fulfill({ json: { count: waiting, approvals: [], questions: [] } }));
  await page.route('**/api/home', route => route.fulfill({ json: { agents: [] } }));
  await page.goto('/');
  const line = page.getByText('3 requests need your answer', { exact: true });
  await expect(line).toBeVisible();
  await expect(page.locator('.home-waiting').getByRole('link', { name: 'Open', exact: true })).toHaveAttribute('href', '/inbox');
  const examples = page.getByRole('group', { name: 'Examples' });
  for (const name of ['FAQ assistant', 'Website knowledge assistant', 'WooCommerce support assistant']) {
    await expect(examples.getByRole('button', { name, exact: true })).toBeVisible();
  }
  await expect(page.getByText('Try an example')).toHaveCount(0);
  await expect(page.getByText('Start with a template')).toHaveCount(0);
  await expect(page.locator('.home-scope')).toHaveCount(0);
  await expect(page.getByText(/Talking about|Whole workspace/)).toHaveCount(0);
  // An example fills the box and sends nothing.
  await examples.getByRole('button', { name: 'Website knowledge assistant', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Talk to your designer' })).toHaveValue(/knowledge assistant for my website/);
  // No line when nothing waits.
  waiting = 0;
  await page.reload();
  await expect(page.getByRole('group', { name: 'Examples' }).getByRole('button', { name: 'FAQ assistant', exact: true })).toBeVisible();
  await expect(page.locator('.home-waiting')).toHaveCount(0);
});

test('slice 7: while a card\'s brief waits for a chosen agent, every agent is shown (none hidden behind See all)', async ({ page }) => {
  await chrome(page);
  await page.route('**/api/home', route => route.fulfill({ json: { agents: manyAgents } }));
  await page.route('**/api/home/transcript', route => route.fulfill({ json: handOff }));
  await page.route('**/api/runs/home-run', route => route.fulfill({ json: { ...answer, run_id: 'home-run', output: 'Done.' } }));
  await page.route('**/api/workspaces', route => route.abort('failed'));
  await page.goto('/');
  await expect(page.locator('.home-agent-card')).toHaveCount(4);
  await page.getByRole('button', { name: 'Earlier talk', exact: true }).click();
  await page.getByRole('button', { name: 'Build my FAQ assistant', exact: true }).click();
  await expect(page.getByText('Creation was not confirmed', { exact: true })).toBeVisible();
  await expect(page.locator('.home-agent-card')).toHaveCount(11);
  await expect(page.getByRole('button', { name: /^Send this message to/ })).toHaveCount(11);
});
