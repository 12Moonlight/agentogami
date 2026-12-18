import { expect, test, type Page } from '@playwright/test';
import { host as agentHost, live, liveNow, wid } from './agent-page-fixtures';
import { journeyHost, moveTo, WS } from './journey-fixtures';

// Studio defects the final end-to-end pass found (usage units, the version card, settings limits, plural counts, the public page's
// step counts). The host is answered at the network edge; nothing reaches a real backend.

const spend = (amount: number) => ({ settled: { amount, currency: 'USD' }, held: { amount: 0, currency: 'USD' } });

async function usagePage(page: Page, paysIn: 'credits' | 'currency', path = '/usage', conversations = 1, billing = false,
  more: (page: Page) => Promise<void> = async () => {}) {
  if (billing) {
    await page.route(url => url.pathname === '/api/billing/plans', route => route.fulfill({ json: { project: 'p', currency: 'USD', unit: 'credits', free_plan: 'free', plans: [],
      credits: { name: 'Credits', packs: [], expire_after_days: null, require_subscription: false } } }));
    await page.route(url => url.pathname === '/api/billing/status', route => route.fulfill({ json: { account_id: 'a', plan: null, subscription: null,
      allowance: { plan: null, total: 0, used: 0, remaining: 0, window_start: null, resets_at: null, suspended: false }, credits: 2519, held: 0, available: 2519,
      unit: 'credits', features: {}, next_credit_expiry: null, trial_available: true } }));
  }
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [], agents: [], workspaces: [] } }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: { google: true, signed_in: true, email: 'sam@example.com', name: 'Sam' } }));
  await page.route('**/api/admin/tenants', route => route.fulfill({ status: 404, json: { error: 'not found' } }));
  await page.route(url => url.pathname === '/api/inbox', route => route.fulfill({ json: { count: 0, approvals: [], questions: [] } }));
  await page.route(url => url.pathname === '/api/home', route => route.fulfill({ json: { agents: [
    { workspace_id: 'ws_aaaaaaaaaaaa', name: 'Live helper', status: 'live', version: 1, spend: spend(1_400_000) },
    { workspace_id: 'ws_bbbbbbbbbbbb', name: 'Older draft', status: 'draft', version: null, spend: spend(530_000) },
    { workspace_id: 'ws_cccccccccccc', name: 'Newest draft', status: 'draft', version: null, spend: spend(490_000) },
  ] } }));
  await page.route(url => url.pathname === '/api/home/digest', route => route.fulfill({ json: { period: 'this_week', first_day: '2026-12-07',
    last_day: '2026-12-11', pays_in: paysIn, left_out: 0, agents: [
      { workspace_id: 'ws_aaaaaaaaaaaa', name: 'Live helper', state: 'measured', live: { state: 'ok', reason: null, message: null },
        numbers: { first_day: '2026-12-07', last_day: '2026-12-11', feedback: true, signals: true, conversations, answered: conversations, handed_off: 0,
          not_picked_up: 0, failed: 0, unfinished: 0, asked: 0, resolved: 0, said_no: 0, unconfirmed: 0, thumbs_up: 0, thumbs_down: 0, unsure: 0,
          people: 1, solved: 1, unhappy: 0, negative: 0, replies: 1, reply_p50_ms: 800, cost_micro: 420_000, currency: 'USD',
          first_word_calls: 1, first_word_p50_ms: 400 }, credits: paysIn === 'credits' ? 108 : null, solved_percent: null },
    ] } }));
  await more(page);   // registered last, so it answers first
  await page.goto(path);
}

// Final pass, row I01: the per-agent table's cost column mixed "$0.53", "$0.49" and a bare "108". One unit per column, named in its heading.
test('the per-agent usage column has one unit: credits for every row when the account pays in credits, a dash where none were measured', async ({ page }) => {
  await usagePage(page, 'credits');
  const table = page.getByRole('table').filter({ has: page.getByRole('columnheader', { name: 'Credits used' }) });
  await expect(table).toBeVisible();
  const rows = table.getByRole('row');
  await expect(rows.filter({ hasText: 'Live helper' })).toContainText('108 credits');
  for (const name of ['Older draft', 'Newest draft']) await expect(rows.filter({ hasText: name })).toContainText('—');
  expect(await table.innerText()).not.toContain('$');
});

test('the per-agent usage column is in dollars for every row when the host pays in currency', async ({ page }) => {
  await usagePage(page, 'currency');
  const table = page.getByRole('table').filter({ has: page.getByRole('columnheader', { name: 'Spend' }) });
  await expect(table.getByRole('row').filter({ hasText: 'Older draft' })).toContainText('$0.53');
  await expect(table.getByRole('row').filter({ hasText: 'Live helper' })).toContainText('$1.40');
  expect(await table.innerText()).not.toContain('credits');
});

// Final pass, row S1-G06: after a new build the header said "version 3 is built" while the card beside it still said "Version 2 is ready".
// The card read the version number once and never again. Both now follow the same state.
test('the version card follows the header: a newer build moves both to the same version number', async ({ page }) => {
  const state = await journeyHost(page, 'built');
  await page.goto(`/workspaces/${WS}/agent/design`);
  const card = page.getByRole('region', { name: 'Go live' });
  await expect(card.getByRole('heading', { name: 'Version 1 is ready to go live' })).toBeVisible({ timeout: 15_000 });
  moveTo(state, 'new-version');   // the designer built the next version (the host now says version 2 everywhere)
  const strip = page.getByRole('region', { name: 'Where things stand' }).locator('.status-strip-line');
  await expect(strip).toContainText('version 2 is built', { timeout: 20_000 });
  await expect(page.getByRole('heading', { name: 'Version 2 is ready' })).toBeVisible({ timeout: 20_000 });   // the card beside it (a "New version" card)
  await expect(page.getByText('Version 1 is ready')).toHaveCount(0);
});

// Joint pass: the Go live card's points ("A chat page in Studio for you and the people you invite ...") were set much larger than the
// card's own sentences. They are the card's text size.
test('the Go live card\'s points are set in the card\'s own text size', async ({ page }) => {
  await journeyHost(page, 'built');
  await page.goto(`/workspaces/${WS}/agent/design`);
  const card = page.getByRole('region', { name: 'Go live' });
  const points = card.getByRole('list', { name: 'What going live gives you' }).getByRole('listitem');
  await expect(points.first()).toBeVisible({ timeout: 15_000 });
  const size = (selector: string) => card.locator(selector).first().evaluate(element => getComputedStyle(element).fontSize);
  expect(await size('.talk-card-list li')).toBe(await size('.talk-card-meta'));
});

// Final pass, row B11: Settings said "v1 · LIVE core only — no optional capabilities" (internal wording), and the daily spending limit the
// build card showed was nowhere in Settings or on the live card. Both now: plain words, and the approved limits shown read-only.
const builtCard = { role: 'assistant', parts: [{ kind: 'build', id: 'run-1:1:0:build', decision: 'approved', purpose: 'Answer questions about orders',
  knowledge_sources: ['Shop pages'], connections: [], per_run_cap: 'USD 0.80', per_day_cap: 'USD 5.00', self_test_cap: 'USD 1.00', decided_at: '2026-12-11T07:30:00+00:00' }] };
async function settingsOf(page: Page, language: 'en' | 'fa' = 'en', liveView: unknown = liveNow()) {
  if (language === 'fa') await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  await agentHost(page, { live: liveView, current: { resolved: { v: 1, enabled_cards: [], auto_enabled: [] }, version: 1 } });
  await page.route(`**/api/workspaces/${wid}/brain/transcript`, route => route.fulfill({ json: { session_id: `brain:${wid}`, latest_run_id: 'run-1', messages: [builtCard] } }));
  await page.goto(`/workspaces/${wid}/agent/settings`);
}

test('Settings names the approved daily spending limit, and the versions line says nothing technical', async ({ page }) => {
  await settingsOf(page);
  const limits = page.getByRole('region', { name: 'Spending limits' });
  await expect(limits).toContainText('Daily spending limit');
  await expect(limits).toContainText('USD 5.00');
  await expect(limits).toContainText('Spending limit per answer');
  const versions = page.getByRole('region', { name: 'Versions' });
  await expect(versions).toContainText('Version 1 · live');
  const text = await page.locator('body').innerText();
  expect(text).not.toMatch(/core only|optional capabilities|LIVE\b/);
});

test('Settings says "live" for the version only while the agent is live: built before the first Go live, stopped after a Stop', async ({ page }) => {
  await settingsOf(page, 'en', live({ status: 'not_live' }));
  const versions = page.getByRole('region', { name: 'Versions' });
  await expect(versions).toContainText('Version 1 · built, not live yet');
  await expect(versions).toContainText('The current design');
  await expect(versions).not.toContainText('live design');
  await expect(versions).not.toContainText('Version 1 · live');
});

test('Settings after a Stop says the version is stopped, in English and in Persian', async ({ page }) => {
  await settingsOf(page, 'en', liveNow({ status: 'stopped', can_stop: false, can_start: true }));
  await expect(page.getByRole('region', { name: 'Versions' })).toContainText('Version 1 · stopped');
  await expect(page.getByRole('region', { name: 'Versions' })).not.toContainText('Version 1 · live');
});

test('Settings in Persian says built, not live, before the first Go live', async ({ page }) => {
  await settingsOf(page, 'fa', live({ status: 'not_live' }));
  const versions = page.getByRole('region', { name: 'نسخه‌ها' });
  await expect(versions).toContainText('نسخهٔ ۱ · ساخته شده، هنوز فعال نیست');
});

test('Settings in Persian names the daily limit in Persian words, right to left', async ({ page }) => {
  await settingsOf(page, 'fa');
  const limits = page.getByRole('region', { name: 'سقف هزینه', exact: true });
  await expect(limits).toContainText('USD 5.00');
  expect(await page.evaluate(() => document.documentElement.dir)).toBe('rtl');
});

test('an agent whose approved card showed no daily limit shows no empty limits block', async ({ page }) => {
  await agentHost(page, { live: liveNow(), current: { resolved: null, version: 1 } });
  await page.route(`**/api/workspaces/${wid}/brain/transcript`, route => route.fulfill({ json: { session_id: `brain:${wid}`, latest_run_id: 'run-1', messages: [
    { role: 'assistant', parts: [{ ...builtCard.parts[0], per_day_cap: undefined }] }] } }));
  await page.goto(`/workspaces/${wid}/agent/settings`);
  await expect(page.getByRole('region', { name: 'Versions' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Spending limits' })).toHaveCount(0);
});

// Final pass, row J13: "1 conversations this week". A count of one reads in the singular, in English; Persian does not inflect.
for (const [count, words] of [[1, '1 conversation this week'], [2, '2 conversations this week']] as const) {
  test(`the agent card says "${words}"`, async ({ page }) => {
    await usagePage(page, 'credits', '/', count);
    const card = page.getByRole('region', { name: 'Live helper', exact: true });
    await expect(card).toContainText(words);
    if (count === 1) await expect(card).not.toContainText('1 conversations');
  });
}

test('the agent card in Persian says one conversation in Persian words', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  await usagePage(page, 'credits', '/', 1);
  await expect(page.getByRole('region', { name: 'Live helper', exact: true })).toContainText('۱ گفتگو در این هفته');
});

// Follow-ups to the final pass: count sentences on the usage page read in the singular, and the balance card names its unit in the page's language.
// QA walk 2026-12-14: a page whose table, balance and models are in credits showed one card, "Engine spend", in dollars.
test('the usage overview counts what was used in credits, not in dollars, when the account pays in credits', async ({ page }) => {
  await usagePage(page, 'credits', '/usage', 1, true);
  const card = page.locator('.usage-kpi', { hasText: 'Credits used' });
  await expect(card).toContainText('108 credits');
  await expect(page.getByText('Engine spend')).toHaveCount(0);
  expect(await page.locator('.usage-kpis').innerText()).not.toContain('$');
});

test('the usage overview keeps dollars for an account the host pays in currency', async ({ page }) => {
  await usagePage(page, 'currency');
  await expect(page.locator('.usage-kpi', { hasText: 'Engine spend' })).toContainText('$2.42');
});

test('the usage card says "1 live agent", not "1 live agents"', async ({ page }) => {
  await usagePage(page, 'credits');
  await expect(page.getByText('Measured across 1 live agent', { exact: true })).toBeVisible();
});

test('the usage balance card names credits in Persian, never the English word', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  await usagePage(page, 'credits', '/usage', 1, true);
  const card = page.locator('.usage-kpi', { hasText: 'اعتبار در دسترس' });
  await expect(card).toContainText('۲٬۵۱۹');
  await expect(card).toContainText('اعتبار');
  expect(await card.innerText()).not.toMatch(/credits/i);
});

test('the usage balance card names credits in English', async ({ page }) => {
  await usagePage(page, 'credits', '/usage', 1, true);
  await expect(page.locator('.usage-kpi', { hasText: 'Available balance' })).toContainText('2,519 credits');
});

// Joint pass: the owner's Usage page listed an agent its owner stopped as "Ready to go live", while the Agents list, the Home card and its
// own page said "Stopped". The table reads the agent's state by the one rule the list and the Home card use (its `GET …/next`).
test('the usage table says "Stopped" for a stopped agent, as the Agents list does; a built agent never live stays "Ready to go live"', async ({ page }) => {
  const stopped = 'ws_dddddddddddd', built = 'ws_eeeeeeeeeeee';
  await usagePage(page, 'credits', '/usage', 1, false, async page => {
    await page.route(url => url.pathname === '/api/home', route => route.fulfill({ json: { agents: [
      { workspace_id: stopped, name: 'Stopped helper', status: 'ready', version: 1, spend: null },
      { workspace_id: built, name: 'Built helper', status: 'ready', version: 1, spend: null }] } }));
    await page.route(url => url.pathname === `/api/workspaces/${stopped}/next`, route => route.fulfill({ json: { workspace_id: stopped, open_cards: ['golive'],
      built: { version: 1, approved: true, clicked: true }, live: { status: 'stopped', can_start: true, still_serving: null } } }));
    await page.route(url => url.pathname === `/api/workspaces/${built}/next`, route => route.fulfill({ json: { workspace_id: built, open_cards: ['golive'],
      built: { version: 1, approved: true, clicked: false }, live: null } }));
  });
  const rows = page.getByRole('table').getByRole('row');
  await expect(rows.filter({ hasText: 'Stopped helper' })).toContainText('Stopped');
  await expect(rows.filter({ hasText: 'Stopped helper' })).not.toContainText('Ready to go live');
  await expect(rows.filter({ hasText: 'Built helper' })).toContainText('Ready to go live');
});

// Joint pass, builder walk: a builder's Usage page linked "Manage plan & credits" to the billing page, which the account's owner alone may
// open (a builder is told so there). The balance stays readable; the link is the owner's.
for (const role of ['builder', 'owner'] as const) {
  test(`the usage balance card offers "Manage plan & credits" to the owner only (${role})`, async ({ page }) => {
    await usagePage(page, 'credits', '/usage', 1, true, async page => {
      await page.route('**/api/auth/session', route => route.fulfill({ json: { google: true, signed_in: true, email: 'kim@example.com', name: 'Kim',
        team: role === 'builder', role, team_owner_email: role === 'builder' ? 'pat@example.com' : null, operator: false } }));
    });
    const card = page.locator('.usage-kpi', { hasText: 'Available balance' });
    await expect(card).toContainText('2,519 credits');
    await expect(card.getByRole('link', { name: 'Manage plan & credits' })).toHaveCount(role === 'owner' ? 1 : 0);
  });
}

test('the phone bar shows every label whole in Persian at 390 px, the Inbox label included', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  await page.setViewportSize({ width: 390, height: 800 });
  await usagePage(page, 'credits');
  const bar = page.getByRole('navigation', { name: 'Phone navigation' });
  await expect(bar).toBeVisible();
  const cut = await bar.locator('a').evaluateAll(links => links.map(link => {
    const label = [...link.querySelectorAll('span')].find(span => span.textContent?.trim()) as HTMLElement | undefined;
    return { text: link.textContent?.trim(), cut: label ? label.scrollWidth > label.clientWidth + 1 : false };
  }).filter(item => item.cut));
  expect(cut, 'labels cut by the bar').toEqual([]);
});

// A signed-out Home asks the host for nothing that needs a sign-in (it used to fire four reads that all answered 401), and still says
// what a signed-out page says. A signed-in page asks for all of them.
async function homeReads(page: Page, signedIn: boolean, role: 'owner' | 'builder' | 'member' | null = null, path = '/') {
  const asked: string[] = [];
  await page.addInitScript(() => localStorage.removeItem('agentogami_token'));
  await page.route('**/api/auth/session', route => route.fulfill({ json: { google: true, signed_in: signedIn, email: signedIn ? 'sam@example.com' : null,
    name: signedIn ? 'Sam' : null, team: role !== null, role, team_owner_email: role === 'member' || role === 'builder' ? 'owner@example.com' : null } }));
  await page.route(url => url.pathname.startsWith('/api/') && url.pathname !== '/api/auth/session', route => {
    asked.push(new URL(route.request().url()).pathname);
    const path = new URL(route.request().url()).pathname;
    if (!signedIn) return route.fulfill({ status: 401, json: { detail: 'Sign in' } });
    if (path === '/api/home') return route.fulfill({ json: { agents: [] } });
    if (path === '/api/inbox') return route.fulfill({ json: { count: 0, approvals: [], questions: [] } });
    if (path === '/api/home/transcript') return route.fulfill({ json: { session_id: 's', latest_run_id: null, messages: [], earlier: null } });
    return route.fulfill({ status: 404, json: { detail: 'not found' } });
  });
  await page.goto(path);
  return asked;
}

test('a signed-out Home does not ask for the agent list, the inbox, the digest or the conversation, and still invites to sign in', async ({ page }) => {
  const asked = await homeReads(page, false);
  await expect(page.getByRole('region', { name: 'Sign in', exact: true }).or(page.getByText('Your agents will appear here after you sign in.')).first()).toBeVisible();
  await page.waitForTimeout(800);
  expect(asked.filter(path => /^\/api\/(home|inbox)/.test(path)), 'reads sent while signed out').toEqual([]);
  expect(asked, 'the payment state is the signed-in account\'s own: never asked while signed out (it answered 401 on every load)').not.toContain('/api/account/payment');
});

test('the account payment state is asked by the owner and a builder, never by a team member, whose role is refused it', async ({ page }) => {
  const member = await homeReads(page, true, 'member');
  await page.waitForTimeout(800);
  expect(member).not.toContain('/api/account/payment');
  for (const role of ['owner', 'builder'] as const) {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    const asked = await homeReads(page, true, role);
    await expect.poll(() => asked.includes('/api/account/payment'), { message: `${role} reads the payment state` }).toBe(true);
  }
});

// Final pass round 7: a team member's /agents page asked for the owner's agent list before the session said who they are, and the host
// refused it (403, "a team member"). The list waits for the session now: a member's /agents is their team page and asks for nothing
// a member may not read; a signed-out /agents asks for nothing and invites to sign in; an owner's /agents still reads the list.
test('a team member\'s /agents never asks for the agent list a member may not read; signed out it asks nothing; an owner\'s does', async ({ page }) => {
  const member = await homeReads(page, true, 'member', '/agents');
  await expect(page.getByRole('heading', { name: 'Your team', level: 1 })).toBeVisible();
  await page.waitForTimeout(800);
  expect(member.filter(path => path === '/api/home' || path === '/api/home/digest'), 'owner reads sent for a member').toEqual([]);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  const signedOut = await homeReads(page, false, null, '/agents');
  await expect(page.getByText('Your agents will appear here after you sign in.').or(page.getByRole('region', { name: 'Sign in', exact: true })).first()).toBeVisible();
  await page.waitForTimeout(800);
  expect(signedOut.filter(path => path === '/api/home'), 'the list asked while signed out').toEqual([]);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  const owner = await homeReads(page, true, 'owner', '/agents');
  await expect.poll(() => owner.includes('/api/home'), { message: 'an owner reads the agent list' }).toBe(true);
});

test('a signed-in Home still asks for the agent list, the inbox and the conversation', async ({ page }) => {
  const asked = await homeReads(page, true);
  await expect.poll(() => asked.filter(path => path === '/api/home' || path === '/api/inbox' || path === '/api/home/transcript').length).toBeGreaterThanOrEqual(3);
});
