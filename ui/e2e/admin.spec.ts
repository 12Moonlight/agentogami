import { expect, test, type Page } from '@playwright/test';
import { overviewFixture, spendToday } from './admin-overview-fixtures';

const unavailable = { state: 'unavailable', data: null, reason: 'not projected' };
const tenants = { tenants: [{ tenant_id: 'tenant-private-id', runs: [{ status: 'completed', count: 2 }],
  operations: [], approvals: [], pending_approvals: 0, expired_pending_approvals: 0, budget_scopes: [],
  ledger: unavailable, residency: unavailable, admission: unavailable, workspaces: unavailable }] };

async function transport(page: Page) {
  // Agent links mount legacy read-only chrome; never proxy it to an unowned server.
  await page.route('**/v1/**', route => route.fulfill({ json: {
    pending: [], agents: [], workspaces: [], choices: [], tools: [], secrets: [], diffs: [],
  } }));
  await page.route(/\/api\//, route => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith('/api/')) return route.continue();
    if (path === '/api/admin/tenants') return route.fulfill({ json: tenants });
    if (path === '/api/admin/spend-today') return route.fulfill({ json: spendToday('normal') });
    if (path === '/api/admin/overview') return route.fulfill({ json: overviewFixture(new URL(route.request().url()).searchParams.get('days') === '30' ? 30 : 7) });
    if (path === '/api/home') return route.fulfill({ json: { agents: [{ workspace_id: 'ws_operator_private', name: 'Shop helper', status: 'draft', version: null, spend: null }] } });
    if (path === '/api/inbox') return route.fulfill({ json: { approvals: [], questions: [], count: 0 } });
    return route.fulfill({ status: 404, json: { detail: 'Not Found' } });
  });
}

test('T05.29 operator sections have durable addresses, honest health and named agent links', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await transport(page);
  for (const address of ['/admin', '/Admin', '/ad%6Din']) {
    await page.goto(address);
    await expect(page).toHaveURL(/\/admin\/overview$/);
  }
  for (const [path, name] of [['overview', 'Overview'], ['people', 'People'], ['tenants', 'Your account'], ['usage', 'Usage & spend'], ['models', 'Models and keys']]) {
    await page.getByRole('navigation', { name: 'Operator sections' }).getByRole('link', { name, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/admin/${path}$`));
    await page.reload();
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  }
  await page.goto('/admin/overview');
  await expect(page.getByRole('region', { name: 'Now', exact: true })).toBeVisible();
  // Owner, production 2026-11-04: no unfinished placeholder anywhere in the area, and no Audit section with nothing behind it.
  for (const path of ['overview', 'tenants', 'usage', 'models']) {
    await page.goto(`/admin/${path}`);
    await expect(page.getByRole('navigation', { name: 'Operator sections' })).toBeVisible();
    await expect(page.getByText(/not available yet/i)).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Operator sections' }).getByRole('link', { name: 'Audit', exact: true })).toHaveCount(0);
  }
  await page.goto('/admin/audit');
  await expect(page.getByRole('link', { name: 'Open overview', exact: true })).toBeVisible();
  await page.goto('/admin/overview');
  await expect(page.getByText('tenant-private-id', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('textbox')).toHaveCount(0);
  await page.getByRole('link', { name: 'Shop helper', exact: true }).click();
  await expect(page).toHaveURL(/\/workspaces\/ws_operator_private\/agent\/design$/);
  await expect(page.getByRole('heading', { name: 'Shop helper', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('T05.29 nonoperators and unauthenticated visitors have no operator link and every direct section refuses', async ({ page }) => {
  await transport(page);
  for (const status of [401, 403, 404]) {
    await page.route('**/api/admin/tenants', route => route.fulfill({ status, json: { detail: 'Not Found' } }));
    for (const path of ['overview', 'tenants', 'usage', 'models']) {
      await page.goto(`/admin/${path}`);
      await expect(page.getByRole('heading', { name: 'Operator access required' })).toBeVisible();
      await expect(page.getByRole('navigation', { name: 'Operator sections' })).toHaveCount(0);
      await page.getByRole('button', { name: 'User menu', exact: true }).click();
      await expect(page.getByRole('link', { name: 'Operator area', exact: true })).toHaveCount(0);
      await expect(page.getByText('Shop helper', { exact: true })).toHaveCount(0);
    }
  }
});

test('T05.29 auth change discards operator records and a late agent response from the previous identity', async ({ page }) => {
  await transport(page);
  let resolveHome!: () => void;
  const homeWait = new Promise<void>(resolve => { resolveHome = resolve; });
  let started!: () => void;
  const homeStarted = new Promise<void>(resolve => { started = resolve; });
  let delivered!: () => void;
  const homeDelivered = new Promise<void>(resolve => { delivered = resolve; });
  await page.route('**/api/home', async route => {
    started(); await homeWait;
    await route.fulfill({ json: { agents: [{ workspace_id: 'ws_previous_identity', name: 'Previous account private agent', status: 'draft', version: null, spend: null }] } }).catch(() => {});
    delivered();
  });
  await page.route('**/api/admin/tenants', route => route.request().headers().authorization === 'Bearer ordinary-reader'
    ? route.fulfill({ status: 404, json: { detail: 'Not Found' } }) : route.fulfill({ json: tenants }));
  await page.goto('/admin/overview');
  await homeStarted;
  await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'User menu', exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByLabel('Token', { exact: true }).fill('ordinary-reader');
  await page.getByRole('button', { name: 'Save token', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Operator access required' })).toBeVisible();
  resolveHome();
  await homeDelivered;
  await expect(page.getByText('Previous account private agent', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Operator sections' })).toHaveCount(0);
  await page.getByRole('button', { name: 'User menu', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Operator area', exact: true })).toHaveCount(0);
});

test('T05.29 operator read failure stays unavailable until an authenticated retry succeeds', async ({ page }) => {
  await transport(page);
  let unavailable = true;
  await page.route('**/api/admin/tenants', route => unavailable
    ? route.fulfill({ status: 503, json: { detail: 'State unavailable' } }) : route.fulfill({ json: tenants }));
  await page.goto('/admin/overview');
  await expect(page.getByRole('heading', { name: 'Operator area is unavailable', exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Operator sections' })).toHaveCount(0);
  unavailable = false;
  await page.getByRole('button', { name: 'Check access again', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
});

test('T05.29 stored budgets preserve micro amounts and scope separation', async ({ page }) => {
  await transport(page);
  await page.route('**/api/admin/tenants', route => route.fulfill({ json: { tenants: [{ ...tenants.tenants[0], budget_scopes: [
    { kind: 'principal', key: 'private-account-key', period: '2026-10-15', currency: 'USD', allowance: 3000000, settled: 1001, held: 1 },
    { kind: 'tenant', key: 'private-tenant-key', period: '2026-10-15', currency: 'USD', allowance: 4000000, settled: 1001, held: 1 },
  ] }] } }));
  await page.goto('/admin/usage');
  // amounts under one cent keep their exact digits (money elsewhere reads with two decimals); the scopes are never added together
  await expect(page.getByText('$0.001001', { exact: true })).toHaveCount(2);
  await expect(page.getByText('$0.000001', { exact: true })).toHaveCount(2);
  await expect(page.getByText('$0.002002', { exact: true })).toHaveCount(0);
  await expect(page.getByText('$3.00', { exact: true })).toHaveCount(1);
  await expect(page.getByText('$4.00', { exact: true })).toHaveCount(1);
  expect(await page.locator('body').innerText()).not.toMatch(/private-account-key|private-tenant-key|tenant-private-id/);
});

// Joint pass: Usage & spend read "Allowance 275.000000 USD Spent 0.050324 USD". Money an operator reads has two decimals.
test('stored budgets read as money with two decimals', async ({ page }) => {
  await transport(page);
  await page.route('**/api/admin/tenants', route => route.fulfill({ json: { tenants: [{ ...tenants.tenants[0], budget_scopes: [
    { kind: 'principal', key: 'private-account-key', period: '2026-12-11', currency: 'USD', allowance: 275_000_000, settled: 50_324, held: 0 },
  ] }] } }));
  await page.goto('/admin/usage');
  const budget = page.locator('.operator-budget-list li');
  await expect(budget).toContainText('Allowance$275.00');
  await expect(budget).toContainText('Spent$0.05');
  await expect(budget).toContainText('Reserved$0.00');
  await expect(budget).not.toContainText('000000');
  await expect(budget).not.toContainText('USD');
});

for (const theme of ['light', 'dark']) {
  test(`T05.29 ${theme} operator navigation and details work on desktop and phone with reduced motion`, async ({ page }, info) => {
    await transport(page);
    await page.addInitScript(() => localStorage.setItem('agentogami_theme', 'system'));   // follow the emulated scheme (dark is the default)
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme as 'light' | 'dark' });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      for (const section of ['overview', 'tenants', 'usage', 'models']) {
        await page.goto(`/admin/${section}`);
        await expect(page.getByRole('navigation', { name: 'Operator sections' })).toBeVisible();
        if (section === 'overview') {
          const details = page.getByText('Details', { exact: true });
          await details.focus(); await page.keyboard.press('Enter');
          await expect(page.getByText('Records of your own account', { exact: true })).toBeVisible();
          await page.keyboard.press('Enter');
          await expect(page.getByText('Records of your own account', { exact: true })).not.toBeVisible();
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        expect(await page.locator('body').innerText()).not.toMatch(/ws_operator_private|tenant-private-id|LEDGER UNAVAILABLE|BUILD DIRTY/);
        await page.screenshot({ path: info.outputPath(`${theme}-${width}-${section}.png`), fullPage: true });
      }
    }
  });
}

// Owner report 2026-10-27 (the review of the home fix found the same box here): on a wide screen whose browser shows its scrollbar,
// the operator area drew it in the middle of the screen. What scrolls spans the whole page area; the content stays a centred column.
test('on a wide screen the operator area scrolls at the edge of the page area, not in a column in the middle', async ({ page }) => {
  await transport(page);
  await page.setViewportSize({ width: 1872, height: 320 });
  await page.goto('/admin/overview');
  await expect(page.getByRole('region', { name: 'Now', exact: true })).toBeVisible();
  const layout = await page.evaluate(() => {
    // the page area is the shell card's inside: the card has a 1px border since the Porcelain shell, which a scroller does not cover
    const card = document.querySelector('main#main-content')!;
    const outer = card.getBoundingClientRect();
    const main = { left: outer.left + card.clientLeft, right: outer.right - card.clientLeft, width: card.clientWidth };
    const area = document.querySelector('.operator-area')!;
    const style = getComputedStyle(area);
    const content = { left: area.getBoundingClientRect().left + parseFloat(style.paddingLeft), right: area.getBoundingClientRect().right - parseFloat(style.paddingRight) };
    const boxes = [...document.querySelectorAll('main, main *')].filter(element =>
      /(auto|scroll)/.test(getComputedStyle(element).overflowY) && element.scrollHeight > element.clientHeight + 1)
      .map(element => { const box = element.getBoundingClientRect();
        return { name: element.className, left: Math.round(box.left - main.left), right: Math.round(main.right - box.right) }; });
    return { boxes, off: Math.round(Math.abs((content.left + content.right) / 2 - (main.left + main.width / 2))) };
  });
  expect(layout.boxes.length, 'the operator area scrolls at this height').toBeGreaterThan(0);
  for (const box of layout.boxes) expect(box, 'what scrolls spans the page area').toEqual({ name: box.name, left: 0, right: 0 });
  expect(layout.off, 'the content stays a centred column').toBeLessThanOrEqual(1);
});
