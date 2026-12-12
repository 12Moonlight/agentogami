import { expect, test, type Page } from '@playwright/test';

//  (CAPS-UI): an operator changes the money caps in the admin area. The host is mocked at the network, with the contract the
// backend builder works to: integer micro-units (1 USD = 1,000,000), GET/PUT /api/admin/budget-caps.
const unavailable = { state: 'unavailable', data: null, reason: 'not projected' };
const tenants = { tenants: [{ tenant_id: 'tenant-private-id', runs: [], operations: [], approvals: [], pending_approvals: 0,
  expired_pending_approvals: 0, budget_scopes: [], ledger: unavailable, residency: unavailable, admission: unavailable, workspaces: unavailable }] };

type Caps = {
  currency: string; platform_day: number | null; trial_day: number | null; paid_day: number | null; paid_accounts: string[];
  revision: number; source: 'files' | 'admin'; updated_by: string | null; updated_at: string | null;
  today: { period: string; platform_spent: number; platform_held: number };
  // the brain's per-run limit and the background-task limit: in force, the settings' value, whether saved, and the host's bounds.
  per_run: number | null; per_run_file: number | null; per_run_saved: boolean; per_run_min: number | null;
  task_runs_max: number | null; task_runs_max_file: number | null; task_runs_max_saved: boolean; task_runs_max_upper: number | null;
};
const starting = (): Caps => ({ currency: 'USD', platform_day: 5_000_000_000, trial_day: 2_000_000, paid_day: 50_000_000, paid_accounts: ['acme'],
  revision: 0, source: 'files', updated_by: null, updated_at: null, today: { period: '2026-10-27', platform_spent: 12_500_000, platform_held: 1_000_000 },
  per_run: 5_000_000, per_run_file: 5_000_000, per_run_saved: false, per_run_min: 1_000_000,
  task_runs_max: 5, task_runs_max_file: 5, task_runs_max_saved: false, task_runs_max_upper: 7 });

type Host = { caps: Caps; puts: Record<string, unknown>[]; putStatus: number; putDetail: string };
async function host(page: Page, overrides: Partial<Caps> = {}): Promise<Host> {
  const state: Host = { caps: { ...starting(), ...overrides }, puts: [], putStatus: 200, putDetail: '' };
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [], agents: [], workspaces: [], choices: [], tools: [], secrets: [], diffs: [] } }));
  await page.route(/\/api\//, route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (!path.startsWith('/api/')) return route.continue();   // the regex also matches /src/api/*.ts
    if (path === '/api/admin/tenants') return route.fulfill({ json: tenants });
    if (path === '/api/home') return route.fulfill({ json: { agents: [] } });
    if (path === '/api/inbox') return route.fulfill({ json: { approvals: [], questions: [], count: 0 } });
    if (path === '/api/admin/budget-caps' && request.method() === 'GET') return route.fulfill({ json: state.caps });
    if (path === '/api/admin/budget-caps' && request.method() === 'PUT') {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.puts.push(body);
      if (state.putStatus !== 200) return route.fulfill({ status: state.putStatus, json: { detail: state.putDetail } });
      const run = body.per_run as number | null, tasks = body.task_runs_max as number | null;
      state.caps = { ...state.caps, platform_day: body.platform_day as number | null, trial_day: body.trial_day as number | null,
        paid_day: body.paid_day as number | null, paid_accounts: body.paid_accounts as string[], revision: state.caps.revision + 1,
        per_run: run ?? state.caps.per_run_file, per_run_saved: run !== null, task_runs_max: tasks ?? state.caps.task_runs_max_file, task_runs_max_saved: tasks !== null,
        source: 'admin', updated_by: 'ops-user', updated_at: '2026-10-27T14:05:00Z' };
      return route.fulfill({ json: state.caps });
    }
    return route.fulfill({ status: 404, json: { detail: 'Not Found' } });
  });
  return state;
}

const platform = (page: Page) => page.getByLabel('Platform daily limit (all clients together)');
const trial = (page: Page) => page.getByLabel('Trial plan: daily limit per client');
const paid = (page: Page) => page.getByLabel('Paid plan: daily limit per client');
const perRun = (page: Page) => page.getByLabel('Per-run limit (one brain run)');
const taskRuns = (page: Page) => page.getByLabel('Background tasks running at once');
const save = (page: Page) => page.getByRole('button', { name: 'Save limits', exact: true });

test('CAPS-UI the section sits in the operator sidebar and shows the limits in dollars with today’s spend and where they come from', async ({ page }) => {
  await host(page);
  await page.goto('/admin/overview');
  await page.getByRole('navigation', { name: 'Operator sections' }).getByRole('link', { name: 'Spending limits', exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/budgets$/);
  await expect(page.getByRole('heading', { name: 'Spending limits', level: 1 })).toBeVisible();
  await expect(platform(page)).toHaveValue('5000');
  await expect(trial(page)).toHaveValue('2');
  await expect(paid(page)).toHaveValue('50');
  await expect(page.getByRole('list', { name: 'Clients on the paid plan' }).getByText('acme', { exact: true })).toBeVisible();
  await expect(page.getByText('Starting values from the deployment files.', { exact: false })).toBeVisible();
  await expect(page.getByLabel('Today’s spending')).toContainText('$12.50 spent of the $5,000.00 platform limit, with $1.00 set aside for work in progress');
  await expect(save(page)).toBeDisabled();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Spending limits', level: 1 })).toBeVisible();
});

test('CAPS-UI an edit is confirmed old to new, then sent as exact integers with the revision it read, and the saved values show', async ({ page }) => {
  const state = await host(page);
  await page.goto('/admin/budgets');
  await platform(page).fill('4999.5');
  await trial(page).fill('2.3');            // a float multiply gives 2299999.9999999995
  await page.getByLabel('Add a client to the paid plan').fill('beta');
  await page.getByRole('button', { name: 'Add client', exact: true }).click();
  await page.getByRole('button', { name: 'Remove acme from the paid plan', exact: true }).click();
  await expect(save(page)).toBeEnabled();
  await save(page).click();
  const dialog = page.getByRole('dialog', { name: 'Save these spending limits?' });
  await expect(dialog).toContainText('$5,000.00 → $4,999.50');
  await expect(dialog).toContainText('$2.00 → $2.30');
  await expect(dialog).toContainText('Added: beta');
  await expect(dialog).toContainText('Removed: acme');
  await expect(dialog).not.toContainText('Paid plan: daily limit per client');   // unchanged limits are not listed
  expect(state.puts).toEqual([]);
  await dialog.getByRole('button', { name: 'Save limits', exact: true }).click();
  const notice = page.getByRole('status').filter({ hasText: 'Spending limits saved.' });
  await expect(notice).toBeVisible();
  await expect(notice).toBeFocused();            // the form restarted from the saved values; focus did not fall to the page
  expect(state.puts).toEqual([{ platform_day: 4_999_500_000, trial_day: 2_300_000, paid_day: 50_000_000, paid_accounts: ['beta'], per_run: null, task_runs_max: null, revision: 0 }]);
  await expect(platform(page)).toHaveValue('4999.5');
  await expect(trial(page)).toHaveValue('2.3');
  await expect(page.getByText('Last changed by an operator on 27 Oct 2026, 14:05 UTC.', { exact: true })).toBeVisible();
  await expect(save(page)).toBeDisabled();
  // A second save carries the new revision.
  await paid(page).fill('60');
  await save(page).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Save limits', exact: true }).click();
  await expect.poll(() => state.puts.length).toBe(2);
  expect(state.puts[1]).toMatchObject({ paid_day: 60_000_000, revision: 1 });
});

test('CAPS-UI an amount that is zero, negative, empty or not a number is refused on the page before anything is sent', async ({ page }) => {
  const state = await host(page);
  await page.goto('/admin/budgets');
  for (const [value, message] of [['0', 'must be above zero'], ['0.000000', 'must be above zero'], ['-5', 'cannot be negative'], ['', 'Enter an amount'],
    ['abc', 'digits and one decimal point'], ['1e3', 'digits and one decimal point'], ['1.1234567', 'at most 6 digits'], ['1,000', 'digits and one decimal point']]) {
    await platform(page).fill(value);
    await expect(page.getByText(message, { exact: false })).toBeVisible();
    await expect(platform(page)).toHaveAttribute('aria-invalid', 'true');
    await expect(save(page)).toBeDisabled();
  }
  await platform(page).fill('0.000001');         // the smallest amount that is allowed
  await expect(save(page)).toBeEnabled();
  await page.getByLabel('Add a client to the paid plan').fill('acme');
  await page.getByRole('button', { name: 'Add client', exact: true }).click();
  await expect(page.getByText('acme is already on the paid plan.', { exact: true })).toBeVisible();
  expect(state.puts).toEqual([]);
});

test('CAPS-UI when someone else saved first the page says so, keeps the edits and offers Reload', async ({ page }) => {
  const state = await host(page);
  await page.goto('/admin/budgets');
  await platform(page).fill('4000');
  state.putStatus = 409; state.putDetail = 'budget caps were changed by another operator (revision 3)';
  await save(page).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Save limits', exact: true }).click();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('Someone else changed the spending limits');
  await expect(platform(page)).toHaveValue('4000');          // the edit is kept until the person reloads
  state.caps = { ...state.caps, platform_day: 3_000_000_000, revision: 3, source: 'admin', updated_by: 'other-op', updated_at: '2026-10-27T13:00:00Z' };
  await alert.getByRole('button', { name: 'Reload the current limits', exact: true }).click();
  await expect(platform(page)).toHaveValue('3000');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(save(page)).toBeDisabled();
  expect(state.puts).toHaveLength(1);
});

// The host's own refusals (agentogami/kernel/budget/caps.py CapsInvalid) name its fields; the page shows one plain sentence instead.
for (const detail of ['trial_day must be a whole number of micro-units above zero (every cap stays finite).',
  'paid_accounts needs a paid_day: an account on the paid plan needs its cap.', "paid_accounts cannot hold '*', the client-wide tenant."]) {
  test(`CAPS-UI a value the host refuses shows one plain sentence, never the host's text, and keeps the edits (${detail.slice(0, 30)})`, async ({ page }) => {
    const state = await host(page);
    await page.goto('/admin/budgets');
    await trial(page).fill('9000');
    state.putStatus = 422; state.putDetail = detail;
    await save(page).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Save limits', exact: true }).click();
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('The host did not accept these limits.');
    expect(await page.locator('.operator-content').innerText()).not.toMatch(/trial_day|paid_accounts|paid_day|micro|tenant|client-wide/i);
    await expect(trial(page)).toHaveValue('9000');
    await expect(save(page)).toBeEnabled();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });
}

test('CAPS-UI a save the host answers with 404 says only the platform’s operator can change the limits and keeps the edits', async ({ page }) => {
  const state = await host(page);
  await page.goto('/admin/budgets');
  await trial(page).fill('3');
  state.putStatus = 404; state.putDetail = 'Not Found';
  await save(page).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Save limits', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Only the platform’s own operator can see and change the spending limits.');
  await expect(trial(page)).toHaveValue('3');
});

test('CAPS-UI an amount too large to send exactly is refused on the page, and the largest exact one is allowed', async ({ page }) => {
  const state = await host(page);
  await page.goto('/admin/budgets');
  await platform(page).fill('9007199255');           // 9,007,199,255,000,000 micro-units is above Number.MAX_SAFE_INTEGER
  await expect(page.getByText('That amount is too large.', { exact: true })).toBeVisible();
  await expect(save(page)).toBeDisabled();
  await platform(page).fill('9007199254.740991');    // exactly Number.MAX_SAFE_INTEGER micro-units
  await expect(save(page)).toBeEnabled();
  expect(state.puts).toEqual([]);
});

test('CAPS-UI a client name that is blank, "*", too long or already there is refused beside the field', async ({ page }) => {
  const state = await host(page);
  await page.goto('/admin/budgets');
  const name = page.getByLabel('Add a client to the paid plan');
  const add = page.getByRole('button', { name: 'Add client', exact: true });
  for (const [value, message] of [['   ', 'Type the client’s account name first.'], ['*', 'That name is not a client.'],
    ['x'.repeat(129), 'at most 128 characters'], [' acme ', 'acme is already on the paid plan.']]) {
    await name.fill(value);
    await add.click();
    await expect(page.getByText(message, { exact: false })).toBeVisible();
    await expect(name).toHaveAttribute('aria-invalid', 'true');
  }
  await name.fill('x'.repeat(128));
  await add.click();
  await expect(page.getByRole('list', { name: 'Clients on the paid plan' }).getByText('x'.repeat(128), { exact: true })).toBeVisible();
  expect(state.puts).toEqual([]);
});

test('CAPS-UI someone who is not an operator gets the access message and no form', async ({ page }) => {
  await host(page);
  await page.route('**/api/admin/budget-caps', route => route.fulfill({ status: 404, json: { detail: 'Not Found' } }));
  await page.goto('/admin/budgets');
  await expect(page.getByRole('heading', { name: 'Platform operators only' })).toBeVisible();
  await expect(page.getByText('Only the platform’s own operator can see and change the spending limits.')).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Operator sections' })).toBeVisible();   // the section stays; only its content is refused
  await expect(page.getByRole('textbox')).toHaveCount(0);
  await page.unroute('**/api/admin/budget-caps');
  await page.route('**/api/admin/tenants', route => route.fulfill({ status: 404, json: { detail: 'Not Found' } }));
  await page.goto('/admin/budgets');
  await expect(page.getByRole('heading', { name: 'Operator access required' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Operator sections' })).toHaveCount(0);
});

test('CAPS-UI a limit this deployment does not use is shown as not used and sent back as null', async ({ page }) => {
  const state = await host(page, { paid_day: null, paid_accounts: [] });
  await page.goto('/admin/budgets');
  await expect(paid(page)).toHaveCount(0);
  await expect(page.getByText('Not used in this deployment. This limit cannot be changed here.')).toBeVisible();
  await expect(page.getByText('This deployment has no paid plan, so no client can be added to it.')).toBeVisible();
  await expect(page.getByLabel('Add a client to the paid plan')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Add client', exact: true })).toHaveCount(0);
  await platform(page).fill('4000');
  await save(page).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).not.toContainText('Paid plan');
  await dialog.getByRole('button', { name: 'Save limits', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Spending limits saved.' })).toBeVisible();
  expect(state.puts).toEqual([{ platform_day: 4_000_000_000, trial_day: 2_000_000, paid_day: null, paid_accounts: [], per_run: null, task_runs_max: null, revision: 0 }]);
});

// the brain's per-run limit and the background-task limit, on the same page, in the same save.
test('CAPS-UI  the two run limits show the settings’ values as the default, with no "Use default" button until one is changed', async ({ page }) => {
  await host(page);
  await page.goto('/admin/budgets');
  await expect(perRun(page)).toHaveValue('5');
  await expect(taskRuns(page)).toHaveValue('5');
  await expect(page.getByText('Default from settings: $5.00 (in use)', { exact: true })).toBeVisible();
  await expect(page.getByText('Default from settings: 5 (in use)', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Use default/ })).toHaveCount(0);
  await expect(save(page)).toBeDisabled();
});

test('CAPS-UI  both run limits are changed, listed in the confirm step, sent in the same save, then "Use default" sends null for each', async ({ page }) => {
  const state = await host(page);
  await page.goto('/admin/budgets');
  await perRun(page).fill('2.5');
  await taskRuns(page).fill('2');
  await expect(page.getByRole('button', { name: 'Use default per-run limit', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Use default background-task limit', exact: true })).toBeVisible();
  await save(page).click();
  const dialog = page.getByRole('dialog', { name: 'Save these spending limits?' });
  await expect(dialog).toContainText('Per-run limit (one brain run)');
  await expect(dialog).toContainText('$5.00 → $2.50');
  await expect(dialog).toContainText('Background tasks running at once');
  await expect(dialog).toContainText('5 → 2');
  await expect(dialog).not.toContainText('Platform daily limit');   // unchanged limits are not listed
  expect(state.puts).toEqual([]);
  await dialog.getByRole('button', { name: 'Save limits', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Spending limits saved.' })).toBeVisible();
  expect(state.puts).toEqual([{ platform_day: 5_000_000_000, trial_day: 2_000_000, paid_day: 50_000_000, paid_accounts: ['acme'], per_run: 2_500_000, task_runs_max: 2, revision: 0 }]);
  await expect(perRun(page)).toHaveValue('2.5');
  await expect(taskRuns(page)).toHaveValue('2');
  await expect(page.getByText('Default from settings: $5.00')).not.toContainText('(in use)');   // saved: the settings' value is no longer the one in use
  await expect(page.getByText('Default from settings: 5').first()).not.toContainText('(in use)');
  await expect(save(page)).toBeDisabled();
  // Use default: both go back to the settings' values and are sent as null.
  await page.getByRole('button', { name: 'Use default per-run limit', exact: true }).click();
  await page.getByRole('button', { name: 'Use default background-task limit', exact: true }).click();
  await expect(perRun(page)).toHaveValue('5');
  await expect(taskRuns(page)).toHaveValue('5');
  await save(page).click();
  const second = page.getByRole('dialog', { name: 'Save these spending limits?' });
  await expect(second).toContainText('$2.50 → $5.00 (default from settings)');
  await expect(second).toContainText('2 → 5 (default from settings)');
  await second.getByRole('button', { name: 'Save limits', exact: true }).click();
  await expect.poll(() => state.puts.length).toBe(2);
  expect(state.puts[1]).toMatchObject({ per_run: null, task_runs_max: null, revision: 1 });
  await expect(page.getByText('Default from settings: $5.00 (in use)', { exact: true })).toBeVisible();
});

test('CAPS-UI  typing the value already in force is not a change and never saves the settings’ value as an override', async ({ page }) => {
  const state = await host(page);
  await page.goto('/admin/budgets');
  await perRun(page).fill('6');
  await taskRuns(page).fill('6');
  await expect(save(page)).toBeEnabled();
  await perRun(page).fill('5');                    // typed over, then back to the value in force
  await taskRuns(page).fill('5');
  await expect(save(page)).toBeDisabled();
  await expect(page.getByText('No changes yet.')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Use default/ })).toHaveCount(2);   // typed over, so each offers the way back
  // Another field changes: the confirm step lists only that one, and both run limits are still sent as null (they follow the settings).
  await platform(page).fill('4000');
  await save(page).click();
  const dialog = page.getByRole('dialog', { name: 'Save these spending limits?' });
  await expect(dialog).toContainText('$5,000.00 → $4,000.00');
  await expect(dialog).not.toContainText('Per-run limit');
  await expect(dialog).not.toContainText('Background tasks');
  await dialog.getByRole('button', { name: 'Save limits', exact: true }).click();
  await expect.poll(() => state.puts.length).toBe(1);
  expect(state.puts[0]).toMatchObject({ per_run: null, task_runs_max: null });
});

test('CAPS-UI  a saved override that is typed back to the settings’ value is a change, listed as such', async ({ page }) => {
  const state = await host(page, { per_run: 2_000_000, per_run_saved: true, task_runs_max: 2, task_runs_max_saved: true });
  await page.goto('/admin/budgets');
  await perRun(page).fill('5');
  await save(page).click();
  const dialog = page.getByRole('dialog', { name: 'Save these spending limits?' });
  await expect(dialog).toContainText('$2.00 → $5.00');
  await dialog.getByRole('button', { name: 'Save limits', exact: true }).click();
  await expect.poll(() => state.puts.length).toBe(1);
  expect(state.puts[0]).toMatchObject({ per_run: 5_000_000, task_runs_max: 2 });
});

test('CAPS-UI  a run limit the page can see is wrong is refused before anything is sent', async ({ page }) => {
  const state = await host(page);
  await page.goto('/admin/budgets');
  for (const [value, message] of [['0', 'must be above zero'], ['-1', 'cannot be negative'], ['abc', 'digits and one decimal point'],
    ['0.5', 'must be at least $1.00'], ['5001', 'cannot be above the platform daily limit ($5,000.00)']]) {
    await perRun(page).fill(value);
    await expect(page.getByText(message, { exact: false })).toBeVisible();
    await expect(perRun(page)).toHaveAttribute('aria-invalid', 'true');
    await expect(save(page)).toBeDisabled();
  }
  await perRun(page).fill('1');                    // the Home turn's own spend: the least allowed
  await expect(save(page)).toBeEnabled();
  await platform(page).fill('0.5');                // the platform limit is lowered under the run limit in the same form
  await expect(page.getByText('cannot be above the platform daily limit ($0.50)', { exact: false })).toBeVisible();
  await expect(save(page)).toBeDisabled();
  await platform(page).fill('5000');
  for (const value of ['0', '8', '2.5', 'x', '']) {
    await taskRuns(page).fill(value);
    await expect(page.getByText('Enter a whole number from 1 to 7.', { exact: true })).toBeVisible();
    await expect(taskRuns(page)).toHaveAttribute('aria-invalid', 'true');
    await expect(save(page)).toBeDisabled();
  }
  await taskRuns(page).fill('7');                  // the largest the host allows
  await expect(save(page)).toBeEnabled();
  expect(state.puts).toEqual([]);
});

for (const [field, detail, expected] of [
  ['per_run', 'per_run must be at most 5000000000 micro-units.', 'The host did not accept the per-run limit. It must be at least $1.00 and no more than the platform daily limit.'],
  ['task_runs_max', 'task_runs_max must be at most 7 background tasks at once.', 'The host did not accept the background-task limit. It must be a whole number from 1 to 7.']] as const) {
  test(`CAPS-UI  a ${field} the host refuses (422) shows one plain sentence, never the host's text, and keeps the edits`, async ({ page }) => {
    const state = await host(page);
    await page.goto('/admin/budgets');
    const input = field === 'per_run' ? perRun(page) : taskRuns(page);
    await input.fill(field === 'per_run' ? '3' : '4');
    state.putStatus = 422; state.putDetail = detail;
    await save(page).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Save limits', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText(expected);
    expect(await page.locator('.operator-content').innerText()).not.toMatch(/per_run|task_runs_max|micro/i);
    await expect(input).toHaveValue(field === 'per_run' ? '3' : '4');
    await expect(save(page)).toBeEnabled();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });
}

test('CAPS-UI  a stale save of the run limits is the same conflict notice, and Reload shows the other person’s values', async ({ page }) => {
  const state = await host(page);
  await page.goto('/admin/budgets');
  await perRun(page).fill('2');
  state.putStatus = 409; state.putDetail = 'the budget caps were changed by someone else since they were read';
  await save(page).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Save limits', exact: true }).click();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('Someone else changed the spending limits');
  await expect(perRun(page)).toHaveValue('2');
  state.caps = { ...state.caps, per_run: 3_000_000, per_run_saved: true, task_runs_max: 3, task_runs_max_saved: true, revision: 4, source: 'admin',
    updated_by: 'other-op', updated_at: '2026-10-27T13:00:00Z' };
  await alert.getByRole('button', { name: 'Reload the current limits', exact: true }).click();
  await expect(perRun(page)).toHaveValue('3');
  await expect(taskRuns(page)).toHaveValue('3');
  await expect(page.getByRole('button', { name: 'Use default per-run limit', exact: true })).toBeVisible();
});

test('CAPS-UI  a run limit this deployment does not use is shown as not used and sent back as null', async ({ page }) => {
  const state = await host(page, { per_run: null, per_run_file: null, task_runs_max: null, task_runs_max_file: null });
  await page.goto('/admin/budgets');
  await expect(perRun(page)).toHaveCount(0);
  await expect(taskRuns(page)).toHaveCount(0);
  await expect(page.getByText('Not used in this deployment. This limit cannot be changed here.')).toHaveCount(2);
  await platform(page).fill('4000');
  await save(page).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Save limits', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Spending limits saved.' })).toBeVisible();
  expect(state.puts).toEqual([{ platform_day: 4_000_000_000, trial_day: 2_000_000, paid_day: 50_000_000, paid_accounts: ['acme'], per_run: null, task_runs_max: null, revision: 0 }]);
});

const shots = process.env.CAPS_UI_SHOTS;
for (const theme of ['light', 'dark'] as const) {
  test(`CAPS-UI ${theme}: desktop and phone have no sideways scroll, plain words, tokens only, and the form works from the keyboard`, async ({ page }, info) => {
    await host(page, { source: 'admin', updated_by: 'ops-user', updated_at: '2026-10-27T14:05:00Z' });
    await page.addInitScript(() => localStorage.setItem('agentogami_theme', 'system'));   // follow the emulated scheme (dark is the default)
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme });
    for (const [name, width] of [['desktop', 1440], ['phone', 390]] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/admin/budgets');
      await expect(platform(page)).toHaveValue('5000');
      const content = await page.locator('.operator-content').innerText();
      expect(content).not.toMatch(/micro|principal|tenant|scope|revision|\bUSD\b|ws_|BUILD DIRTY|LEDGER UNAVAILABLE|§/i);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      if (shots) await page.screenshot({ path: `${shots}/${theme}-${name}-form.png`, fullPage: true });
      // Keyboard: type a change, tab to Save, open the confirm dialog, check it, and cancel with Escape.
      await platform(page).fill('4000');
      await save(page).focus(); await page.keyboard.press('Enter');
      await expect(page.getByRole('dialog', { name: 'Save these spending limits?' })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      if (shots) await page.screenshot({ path: `${shots}/${theme}-${name}-confirm.png` });
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await platform(page).fill('abc');
      if (shots) await page.screenshot({ path: `${shots}/${theme}-${name}-error.png`, fullPage: true });
    }
    info.annotations.push({ type: 'theme', description: theme });
  });
}

// Joint pass: "Today $2.942301 spent of the $275.00 platform limit, with $0.088847 set aside". Money an operator reads has two decimals;
// only an amount under one cent keeps its digits, so it never reads as nothing. The limits themselves keep their exact values.
test('CAPS-UI today\'s spend reads as money: two decimals, the exact digits only under one cent', async ({ page }) => {
  await host(page, { platform_day: 275_000_000, today: { period: '2026-12-12', platform_spent: 2_942_301, platform_held: 88_847 } });
  await page.goto('/admin/budgets');
  await expect(page.getByLabel('Today’s spending')).toContainText('$2.94 spent of the $275.00 platform limit, with $0.09 set aside for work in progress');
  await host(page, { platform_day: 275_000_000, today: { period: '2026-12-12', platform_spent: 8_373, platform_held: 0 } });
  await page.reload();
  await expect(page.getByLabel('Today’s spending')).toContainText('$0.008373 spent of the $275.00 platform limit.');
});
