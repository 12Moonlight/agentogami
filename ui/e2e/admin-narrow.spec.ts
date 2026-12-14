import { expect, test, type Page } from '@playwright/test';
import { overviewFixture, spendToday } from './admin-overview-fixtures';
import { routingFixture } from './admin-routing-fixtures';
import { catalog } from './studio-host';

// The Operator area on a width that is wide for a phone but narrow for two columns (a folded phone, a small tablet): Studio's own
// sidebar is open, so the content column is far narrower than the window. Every table must switch to its cards by the width it has,
// and a header, a pill, a button, a hash or a model name must never break letter by letter. Mocked at the network like the other admin specs.
const unavailable = { state: 'unavailable', data: null, reason: 'not projected' };
const tenants = { tenants: [{ tenant_id: 'tenant-private-id', runs: [], operations: [], approvals: [], pending_approvals: 0,
  expired_pending_approvals: 0, budget_scopes: [], ledger: unavailable, residency: unavailable, admission: unavailable, workspaces: unavailable }] };
const PIN = 'sha256:' + 'a'.repeat(64);
const row = (email: string, over: Record<string, unknown> = {}) => ({ email, id: `id-${email.split('@')[0]}`, shadowed: false, name: null, account: `acct-${email.split('@')[0]}`,
  plan: 'trial', admin: false, source: 'panel', invited_by: 'owner@example.com', invited_at: '2026-10-28T09:00:00Z', today_spent_usd: 0.42, day_cap_usd: 2,
  billing_plan: 'free', billing_comped: false, ...over });
const people = [
  row('owner.with.a.long.address@example.com', { name: 'Owner Person', plan: 'paid', admin: true, source: 'deployment', billing_plan: 'free', today_spent_usd: 12.5, day_cap_usd: 50 }),
  row('comped.guest@example.com', { name: 'Guest Person', billing_comped: true }),
  row('tester@example.com', { source: 'deployment', today_spent_usd: null, day_cap_usd: null }),
];
const models = { source: 'deploy file', models: [
  { role: 'brain', provider: 'anthropic', model: 'claude-opus-fixture-with-a-long-name', input_usd_per_mtok: 3, output_usd_per_mtok: 15, cache_read_usd_per_mtok: 0.3, cache_write_usd_per_mtok: 3.75, window: 1000000, max_output: 128000 },
  { role: 'brain', fallback: 1, provider: 'openai', model: 'gpt-6.2-sol-fixture', input_usd_per_mtok: 2, output_usd_per_mtok: 12, cache_read_usd_per_mtok: 0.2, cache_write_usd_per_mtok: 2.5, window: 922000, max_output: 128000 },
  { role: 'judge', provider: 'openrouter', model: 'cheap-fixture', input_usd_per_mtok: 0.075, output_usd_per_mtok: 0.3, cache_read_usd_per_mtok: null, cache_write_usd_per_mtok: null, window: 128000, max_output: null },
] };
const copies = { copies: [
  { copy_id: 'cp-1', state: 'published', source_workspace_id: 'ws-' + 'a1b2c3d4'.repeat(2), target_workspace_id: 'ws-' + 'e5f6a7b8'.repeat(2), refusal_code: null,
    counts: { documents: 3, passages: 120 }, created_at: '2026-11-02T09:00:00Z', published_at: '2026-11-02T09:05:00Z' },
  { copy_id: 'cp-2', state: 'refused', source_workspace_id: 'ws-' + 'c9d0e1f2'.repeat(2), target_workspace_id: 'ws-' + '03142536'.repeat(2), refusal_code: 'source_changed',
    counts: {}, created_at: '2026-11-03T09:00:00Z', published_at: null }] };
const caps = { currency: 'USD', platform_day: 5_000_000_000, trial_day: 2_000_000, paid_day: 50_000_000, paid_accounts: ['acme-with-a-long-account-name'],
  revision: 0, source: 'files', updated_by: null, updated_at: null, today: { period: '2026-10-27', platform_spent: 12_500_000, platform_held: 1_000_000 },
  per_run: 5_000_000, per_run_file: 5_000_000, per_run_saved: false, per_run_min: 1_000_000,
  task_runs_max: 5, task_runs_max_file: 5, task_runs_max_saved: false, task_runs_max_upper: 7 };
const skills = { takes_effect: 'next_start', live: { revision: 0, pins: [], disabled: [], skipped: [] },
  saved: { pins: [], disabled: [], revision: 0, updated_by: null, updated_at: null }, waiting: false, history: [],
  built_ins: ['connections', 'designing-agents', 'testing-and-quality'].map(name => ({ name, description: `Use when the client needs help with ${name}.`, pin: PIN, on: true, live: true })),
  skills: [{ name: 'refund-policy', versions: [{ pin: PIN, name: 'refund-policy', description: 'Use when the client asks how their agent should handle refunds.', files: ['SKILL.md'],
    cautions: [], created_by: 'owner', created_at: '2026-11-14T09:00:00Z', live: false, on: false }] }],
  preview: { lines: [], chars: 0, budget: 8000, count: 3, max: 20 } };

async function host(page: Page) {
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [], agents: [], workspaces: [], choices: [], tools: [], secrets: [], diffs: [] } }));
  await page.route(/\/api\//, route => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith('/api/')) return route.continue();
    if (path === '/api/auth/session') return route.fulfill({ json: { google: true, signed_in: true, email: 'owner.with.a.long.address@example.com', name: 'Owner Person' } });
    if (path === '/api/admin/tenants') return route.fulfill({ json: tenants });
    if (path === '/api/admin/spend-today') return route.fulfill({ json: spendToday('normal') });
    if (path === '/api/admin/overview') return route.fulfill({ json: overviewFixture(new URL(route.request().url()).searchParams.get('days') === '30' ? 30 : 7) });
    if (path === '/api/home') return route.fulfill({ json: { agents: [] } });
    if (path === '/api/inbox') return route.fulfill({ json: { approvals: [], questions: [], count: 0 } });
    if (path === '/api/billing/plans') return route.fulfill({ json: catalog });
    if (path === '/api/admin/agent-copies') return route.fulfill({ json: copies });
    if (path === '/api/admin/budget-caps') return route.fulfill({ json: caps });
    if (path === '/api/admin/routing') return route.fulfill({ json: routingFixture() });
    if (path === '/api/admin/models') return route.fulfill({ json: models });
    if (path === '/api/admin/keys') return route.fulfill({ json: { store: 'on', store_setting: 'AGENTOGAMI_PROVIDER_KEYS', first_run: false,
      tenants_own_keys: { accounts: 1, by_provider: { openai: 1 } }, changes: [], keys: [
        { ref: 'assist-minimal/dev/openrouter', providers: ['openai', 'openrouter'], roles: ['main', 'summarizer', 'client.fallback.1'],
          address: 'https://api.openai.com', settable: true, source: 'set_here', hint: 'k9Qz', set_at: '2026-12-02T10:14:00Z', set_by: 'owner',
          previous: { hint: 'a1B2', set_at: '2026-11-20T09:00:00Z' }, last_used_day: '2026-12-09', live_agents: { count: 2, source: 'server_file' } }] } });
    if (path === '/api/admin/people') return route.fulfill({ json: { invites_enabled: true, people } });
    if (path === '/api/admin/brain-skills') return route.fulfill({ json: skills });
    if (path === '/api/admin/system') return route.fulfill({ json: { version: '1.4.2', contracts_version: '7.0.0', healthy: true, google_signin: true,
      web_search: false, knowledge_embeddings: true, brain_skills: true } });
    return route.fulfill({ status: 404, json: { detail: 'Not Found' } });
  });
}

// the text of each of these is at most a few lines tall; a word cut letter by letter is many lines tall
const brokenText = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>(
  '.operator-content th, .operator-content .ui-badge, .operator-content .ui-button, .operator-content code, .operator-content .admin-model, .operator-content .people-email, .operator-content .people-spend .nums, .operator-sidebar a')]
  .filter(element => element.getBoundingClientRect().width > 1 && !(element.closest('thead') && element.closest('thead')!.getBoundingClientRect().width <= 1))
  .map(element => { const range = document.createRange(); range.selectNodeContents(element);
    return { element, lines: range.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight || '20') }; })
  .filter(item => item.lines > 3.2)
  .map(item => `${item.element.tagName}.${item.element.className} "${item.element.textContent?.trim().slice(0, 30)}" ${item.lines.toFixed(1)} lines`));
const overflowOf = (page: Page) => page.evaluate(() => ({ page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  content: (() => { const c = document.querySelector<HTMLElement>('.operator-content')!; return c.scrollWidth - c.clientWidth; })(),
  // a table that needs a sideways scroll inside its wrap has a column cut off at the edge
  tableCut: Math.max(0, ...[...document.querySelectorAll<HTMLElement>('.operator-content .ui-table-wrap')].map(wrap => wrap.scrollWidth - wrap.clientWidth)) }));

const widths = [1280, 950, 768, 390];
const sections = ['overview', 'people', 'tenants', 'usage', 'budgets', 'models', 'skills', 'copies'];
const shots = process.env.ADMIN_NARROW_SHOTS;   // a folder: when set, every case is also saved as a picture to look at

for (const language of ['en', 'fa']) {
  for (const width of widths) {
    test(`ADMIN-NARROW ${language} ${width}px: no header, pill, button, hash or model name breaks letter by letter, and nothing overflows`, async ({ page }) => {
      await page.addInitScript(value => localStorage.setItem('agentogami_studio_language', value), language);
      await page.setViewportSize({ width, height: 1000 });
      await host(page);
      for (const section of sections) {
        await page.goto(`/admin/${section}`);
        await expect(page.locator('.operator-content h1')).toBeVisible();
        await page.evaluate(() => document.fonts.ready);   // lines are counted with the real fonts: a fallback face is wider and wraps a key name that fits
        if (shots) await page.screenshot({ path: `${shots}/${process.env.ADMIN_NARROW_PREFIX ?? 'after'}-${section}-${language}-${width}.png`, fullPage: false });
        const broken = await brokenText(page);
        expect(broken, `${section} at ${width}`).toEqual([]);
        const overflow = await overflowOf(page);
        expect(overflow, `${section} at ${width}`).toEqual({ page: 0, content: 0, tableCut: 0 });
      }
    });
  }
}

/** The height of an element's own text, in lines. */
const lines = (page: Page, selector: string, text: string) => page.locator(selector, { hasText: text }).first().evaluate(element => {
  const range = document.createRange(); range.selectNodeContents(element);
  return range.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight);
});

test('ADMIN-NARROW at 950px with Studio\'s sidebar open the section links sit in a row above the content, which has the full width, and the people are cards with one-line pills', async ({ page }) => {
  await page.setViewportSize({ width: 950, height: 1000 });
  await host(page);
  await page.goto('/admin/people');
  const nav = page.getByRole('navigation', { name: 'Operator sections' });
  const navBox = (await nav.boundingBox())!;
  const contentBox = (await page.locator('.operator-content').boundingBox())!;
  expect(navBox.y + navBox.height, 'the links end above the content').toBeLessThanOrEqual(contentBox.y + 1);
  expect(contentBox.width).toBeGreaterThan(600);
  for (const pill of ['You', 'Set by the deployment', 'Comped']) {
    expect(await lines(page, '.ui-badge', pill), `${pill} is one line`).toBeLessThan(1.6);
  }
  expect(await lines(page, 'button', 'Remove'), 'Remove is one line').toBeLessThan(1.6);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
});

test('ADMIN-NARROW at 1100px the content has the full width as a real table whose headers and pills are each on one line', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 1000 });
  await host(page);
  await page.goto('/admin/people');
  const table = page.getByRole('table', { name: 'People who can sign in' });
  await expect(table.getByRole('columnheader', { name: 'Person' })).toBeVisible();
  for (const header of ['Person', 'Plan', 'Admin', 'Subscription', 'Spent today', 'Actions']) {
    expect(await lines(page, 'th', header), `${header} is one line`).toBeLessThan(1.6);
  }
  for (const pill of ['Set by the deployment', 'Comped']) expect(await lines(page, '.ui-badge', pill), `${pill} is one line`).toBeLessThan(1.6);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
});
