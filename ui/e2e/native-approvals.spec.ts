import { test, expect, type Page } from '@playwright/test';

const approval = () => ({
  approval_id: 'approval-private-id', op_id: 'operation-private-id', digest: '1'.repeat(64),
  tool_version: '1', requested_by: 'requester-private-id', reviewers: { roles: ['staff'], count: 1 },
  decided_by: null, policy_revision: 2, expires_at: new Date(Date.now() + 60_000).toISOString(),
  revision: 3, status: 'pending', run_id: 'run-private-id', tool: 'orders.refund', description: 'Refund order',
  args: { secret_canary: 'fake-secret-never-render' }, resource_key: 'resource-private-id', allow_for_session: true,
});

test('T05.14 Allow once sends only the native decision and revision; double click commits one line', async ({ page }) => {
  const pending = approval();
  const writes: unknown[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/approvals**', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: [pending] });
    writes.push(route.request().postDataJSON());
    await gate;
    return route.fulfill({ json: { ...pending, status: 'approved', revision: 4, decided_by: 'reviewer-private-id' } });
  });
  await page.goto('/e2e/native-approvals.html');
  await expect(page.getByRole('heading', { name: 'Refund order' })).toBeVisible();
  await page.getByRole('button', { name: 'Allow once', exact: true }).dblclick();
  await expect.poll(() => writes.length).toBe(1);
  await expect(page.getByText('You allowed Refund order once.', { exact: true })).toHaveCount(0);
  expect(writes).toEqual([{ decision: 'approve', revision: 3 }]);
  release();
  await expect(page.getByText('You allowed Refund order once.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Allow once', exact: true })).toHaveCount(0);
  await expect(page.getByText(/fake-secret-never-render|private-id|11111111111111111111/)).toHaveCount(0);
});

test('T05.14 eligible session grant uses the native decision and confirms its scope', async ({ page }, info) => {
  const pending = approval();
  const writes: unknown[] = [];
  await page.route('**/api/approvals**', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: [pending] });
    writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { ...pending, status: 'approved', revision: 4 } });
  });
  await page.goto('/e2e/native-approvals.html');
  await expect(page.getByRole('button', { name: 'Allow for this session', exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('native-approval-card.png'), fullPage: true });
  await page.getByRole('button', { name: 'Allow for this session', exact: true }).click();
  await expect(page.getByText('You allowed Refund order for this session.', { exact: true })).toBeVisible();
  expect(writes).toEqual([{ decision: 'approve_for_session', revision: 3 }]);
});

test('T05.14 EXECUTE never offers a session grant', async ({ page }) => {
  const pending = { ...approval(), tool: 'run_code', allow_for_session: false };
  await page.route('**/api/approvals**', route => route.fulfill({ json: [pending] }));
  await page.goto('/e2e/native-approvals.html');
  await expect(page.getByRole('button', { name: 'Allow once', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Allow for this session', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Always/ })).toHaveCount(0);
});

test('T05.14c Esc closes an approval card and leaves it pending', async ({ page }) => {
  const pending = approval();
  const writes: string[] = [];
  await page.route('**/api/approvals**', route => {
    if (route.request().method() !== 'GET') writes.push(route.request().postData() || '');
    return route.fulfill({ json: [pending] });
  });
  await page.goto('/e2e/native-approvals.html');
  const allow = page.getByRole('button', { name: 'Allow once', exact: true });
  await allow.focus();
  await allow.press('Escape');
  await expect(page.getByRole('button', { name: 'Review requested action' })).toBeFocused();
  await expect(allow).toHaveCount(0);
  expect(writes).toEqual([]);
  await page.getByRole('button', { name: 'Review requested action' }).click();
  await expect(allow).toBeEnabled();
  await expect(page.getByText(/You allowed|You denied/)).toHaveCount(0);
});

test('T05.14b a stale approval shows a conflict and changes nothing', async ({ page }) => {
  const pending = approval();
  const writes: unknown[] = [];
  await page.route('**/api/approvals**', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: [pending] });
    writes.push(route.request().postDataJSON());
    return route.fulfill({ status: 409, json: { detail: 'server-private-conflict-detail' } });
  });
  await page.goto('/e2e/native-approvals.html');
  const allow = page.getByRole('button', { name: 'Allow once', exact: true });
  await allow.click();
  await expect(page.getByRole('alert')).toContainText('This approval changed.');
  await expect(allow).toBeDisabled();
  await expect(page.getByText('Refreshes: 1', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refresh approval' })).toBeVisible();
  await expect(page.getByText(/You allowed|server-private-conflict-detail/)).toHaveCount(0);
  expect(writes).toEqual([{ decision: 'approve', revision: 3 }]);
});

test('T05.14 expiry counts down, refreshes and blocks every stale action without posting', async ({ page }) => {
  await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
  const pending = { ...approval(), expires_at: '2030-01-01T00:00:02Z' };
  const writes: string[] = [];
  await page.route('**/api/approvals**', route => {
    if (route.request().method() !== 'GET') writes.push(route.request().postData() || '');
    return route.fulfill({ json: [pending] });
  });
  await page.goto('/e2e/native-approvals.html');
  await expect(page.getByRole('timer')).toContainText('Expires in');
  await page.clock.fastForward(3000);
  await expect(page.getByRole('timer')).toHaveText('Expired');
  await expect(page.getByRole('button', { name: 'Allow once', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Allow for this session', exact: true })).toBeDisabled();
  await expect(page.getByText('Refreshes: 1', { exact: true })).toBeVisible();
  expect(writes).toEqual([]);
});

for (const decision of ['deny', 'request_changes'] as const) {
  test(`T05.14 ${decision} uses native status and optional note without editing arguments`, async ({ page }) => {
    const pending = approval();
    const writes: unknown[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/approvals**', async route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: [pending] });
      writes.push(route.request().postDataJSON());
      await gate;
      return route.fulfill({ json: { ...pending, status: decision === 'deny' ? 'denied' : 'superseded', revision: 4 } });
    });
    await page.goto('/e2e/native-approvals.html');
    const note = 'Use the original amount.';
    await page.getByRole('button', { name: decision === 'deny' ? 'Deny' : 'Request changes', exact: true }).click();
    if (decision === 'request_changes') {
      await page.getByRole('textbox', { name: 'Requested changes' }).fill(note);
      await page.getByRole('button', { name: 'Send change request' }).click();
    }
    await expect.poll(() => writes.length).toBe(1);
    await expect(page.getByRole('textbox', { name: 'Message your agent' })).toHaveValue('');
    release();
    await expect(page.getByText(decision === 'deny' ? 'You denied Refund order.' : 'You requested changes to Refund order.', { exact: true })).toBeVisible();
    expect(writes).toEqual([{ decision, revision: 3, ...(decision === 'request_changes' ? { note } : {}) }]);
    await expect(page.getByRole('textbox', { name: 'Message your agent' })).toHaveValue(decision === 'request_changes' ? note : '');
  });
}

test('T05.14 run-scoped pending cards follow the bounded native pages', async ({ page }) => {
  const pending = approval();
  const offsets: string[] = [];
  await page.route('**/api/approvals**', route => {
    const query = new URL(route.request().url()).searchParams;
    offsets.push(query.get('offset') || '');
    expect(query.get('limit')).toBe('100');
    expect(query.get('status')).toBe('pending');
    return route.fulfill({ json: query.get('offset') === '0' ? Array.from({ length: 100 }, (_, index) => ({
      ...pending, approval_id: `other-${index}`, run_id: 'other-run', description: 'Unrelated action',
    })) : [pending] });
  });
  await page.goto('/e2e/native-approvals.html');
  await expect(page.getByRole('heading', { name: 'Refund order' })).toBeVisible();
  await expect(page.getByText('Unrelated action', { exact: true })).toHaveCount(0);
  expect(offsets).toEqual(['0', '100']);
});

test('T05.14 an incomplete acknowledgment never becomes a committed decision line', async ({ page }) => {
  const pending = approval();
  await page.route('**/api/approvals**', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: [pending] });
    return route.fulfill({ json: { ...pending, revision: undefined, status: 'approved' } });
  });
  await page.goto('/e2e/native-approvals.html');
  await page.getByRole('button', { name: 'Allow once', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Could not confirm this decision.');
  await expect(page.getByText('You allowed Refund order once.', { exact: true })).toHaveCount(0);
});

test(' an email card shows the exact recipient, subject and message, its lines kept', async ({ page }) => {
  const body = 'Hello Ana,\nyour cake is ready for pickup at 4.\n\nThe bakery';
  const pending = { ...approval(), tool: 'send_email', allow_for_session: false, resource_key: 'email:recipient:ana@client.example',
    description: `Send an email to ana@client.example from your mail account.\nSubject: Your order\n\n${body}\n\nOnce sent, an email cannot be taken back.`,
    args: { to: 'ana@client.example', subject: 'Your order', body } };
  const writes: unknown[] = [];
  await page.route('**/api/approvals**', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: [pending] });
    writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { ...pending, status: 'approved', revision: 4 } });
  });
  await page.goto('/e2e/native-approvals.html');
  await expect(page.getByRole('heading', { name: 'Send this email?' })).toBeVisible();
  const email = page.getByRole('definition');
  await expect(email.nth(0)).toHaveText('ana@client.example');
  await expect(email.nth(1)).toHaveText('Your order');
  expect(await email.nth(2).innerText()).toBe(body);
  await expect(page.getByRole('button', { name: 'Allow for this session', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Allow once', exact: true }).click();
  await expect(page.getByText('You allowed this email once.', { exact: true })).toBeVisible();
  expect(writes).toEqual([{ decision: 'approve', revision: 3 }]);
});

// Seal (origami motion): a small envelope beside the title; its flap folds shut and a seal lands, once for each approval id.
const sealMotion = (page: Page) => page.evaluate(() => {
  const part = (name: string) => document.querySelector(`.approval-seal-${name}`);
  const motion = (node: Element | null) => node ? getComputedStyle(node).animationName : 'missing';
  return { envelope: document.querySelectorAll('.approval-seal').length, flap: motion(part('flap')), seal: motion(part('diamond')),
    running: document.getAnimations().map(each => (each as CSSAnimation).animationName).sort() };
});

test('Seal: the envelope sits beside the title, plays once for an approval id, and not again for the same id', async ({ page }) => {
  const pending = approval();
  await page.route('**/api/approvals**', route => route.fulfill({ json: [pending] }));
  await page.goto('/e2e/native-approvals.html');
  await expect(page.getByRole('heading', { name: 'Refund order' })).toBeVisible();
  // the first view of this approval: the flap folds and the seal lands
  expect(await sealMotion(page)).toEqual({ envelope: 1, flap: 'approval-seal-flap', seal: 'approval-seal-land',
    running: ['approval-seal-flap', 'approval-seal-land'] });
  // the envelope is decoration: not read out, not a tab stop, and the buttons and the title are where they were
  const card = page.getByRole('region', { name: 'Approval' });
  await expect(card.locator('.approval-seal')).toHaveAttribute('aria-hidden', 'true');
  await expect(page.getByRole('button', { name: 'Allow once', exact: true })).toBeEnabled();
  // the title and the envelope do not overlap
  const [title, seal] = await Promise.all([card.getByRole('heading').evaluate(node => {
    const range = document.createRange(); range.selectNodeContents(node); return range.getBoundingClientRect().toJSON(); }),
    card.locator('.approval-seal').boundingBox()]);
  expect(seal && (title.right <= seal.x + 0.5 || title.left >= seal.x + seal.width - 0.5), 'the title text does not run under the envelope').toBe(true);
  // the card closed and opened again (a new element for the same approval): the envelope is there, sealed, and does not move
  const allow = page.getByRole('button', { name: 'Allow once', exact: true });
  await allow.focus();
  await allow.press('Escape');
  await page.getByRole('button', { name: 'Review requested action' }).click();
  expect(await sealMotion(page)).toEqual({ envelope: 1, flap: 'none', seal: 'none', running: [] });
  // a reload of the same approval in the same visit: still no replay
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Refund order' })).toBeVisible();
  expect(await sealMotion(page)).toEqual({ envelope: 1, flap: 'none', seal: 'none', running: [] });
  // another approval is a new envelope to seal
  const second = { ...pending, approval_id: 'approval-second-id' };
  await page.unroute('**/api/approvals**');
  await page.route('**/api/approvals**', route => route.fulfill({ json: [second] }));
  await page.goto('/e2e/native-approvals.html?approval=approval-second-id');
  await expect(page.getByRole('heading', { name: 'Refund order' })).toBeVisible();
  expect(await sealMotion(page)).toEqual({ envelope: 1, flap: 'approval-seal-flap', seal: 'approval-seal-land',
    running: ['approval-seal-flap', 'approval-seal-land'] });
  // SHOTS_DIR: the owner's look at the card, folding (paused part way), then sealed, in both themes at 1440 and 390 px wide
  const shots = process.env.SHOTS_DIR;
  if (shots) {
    const card = page.getByRole('region', { name: 'Approval' });
    for (const [at, name] of [[140, 'folding'], [330, 'landing']] as const) {
      await page.evaluate(time => document.getAnimations().forEach(each => { each.pause(); each.currentTime = time; }), at);
      await card.screenshot({ path: `${shots}/approval-seal-${name}.png` });
    }
    await page.evaluate(() => document.getAnimations().forEach(each => each.finish()));
    for (const width of [1440, 390]) for (const theme of ['light', 'dark'] as const) {
      await page.setViewportSize({ width, height: 700 });
      await page.evaluate(mode => { document.documentElement.dataset.theme = mode; }, theme);   // the fixture has no theme script
      await page.waitForTimeout(500);   // colours settle after the switch
      await page.screenshot({ path: `${shots}/approval-card-${width}-${theme}.png` });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'no sideways scroll').toBe(true);
    }
  }
});

test('Seal: under reduced motion nothing moves and the envelope is shown closed', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const pending = approval();
  await page.route('**/api/approvals**', route => route.fulfill({ json: [pending] }));
  await page.goto('/e2e/native-approvals.html');
  await expect(page.getByRole('heading', { name: 'Refund order' })).toBeVisible();
  expect(await sealMotion(page)).toEqual({ envelope: 1, flap: 'none', seal: 'none', running: [] });
  // the end state: the flap is not turned over and the seal diamond is drawn
  const state = await page.evaluate(() => {
    const flap = getComputedStyle(document.querySelector('.approval-seal-flap')!), seal = getComputedStyle(document.querySelector('.approval-seal-diamond')!);
    return { flap: flap.transform, flapFill: flap.fill, sealOpacity: seal.opacity, sealTransform: seal.transform };
  });
  expect(state.flap).toBe('none');
  expect(state.sealOpacity).toBe('1');
  expect(state.sealTransform).toBe('none');
  expect(state.flapFill).not.toBe('none');
});
