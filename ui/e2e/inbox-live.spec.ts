import { expect, test, type Page } from '@playwright/test';
import type { DeskApproval, LiveInbox, StudioDetail } from '../src/api/generated';

// RF-53: a live agent's card in the Inbox. The host is answered at the network edge; the real routes are covered by
// tests/hosts/test_live_inbox.py and test_staff_desk_served.py.
const wid = 'ws_0123456789ab';
const handle = 'cv_' + 'a'.repeat(32);
const card: DeskApproval = {
  kind: 'write', approval_id: '0123456789abcdef0123456789abcdef', run_id: 'run-live-9', conversation: handle, channel: 'widget',
  question: 'Please cancel order 1007, it was a mistake.', tool: 'cancel_order',
  description: 'Cancel one order in the shop, with order = 1007. This changes data in your system.',
  args: { order: 1007, reason: 'customer asked' }, resource_key: 'custom:cancel_order', digest: 'ab'.repeat(32), revision: 2,
  expires_at: new Date(Date.now() + 20 * 60_000).toISOString(),
};
const inboxOf = (approvals: DeskApproval[]): LiveInbox => ({ staff: true, count: approvals.length, agents: [
  { workspace_id: wid, agent_name: 'Shop helper', state: { state: 'ok' }, approvals },
  { workspace_id: 'ws_ba9876543210', agent_name: 'Booking desk', approvals: [],
    state: { state: 'unavailable', reason: 'deployer_down', message: 'The server that runs live agents is not running.' } }] });
const transcript: StudioDetail = { source: 'live', state: { state: 'ok' }, conversation: {
  session_id: handle, started: card.expires_at, last_active: card.expires_at, channel: 'widget', language: 'en',
  visitor: { kind: 'not_signed', id: '1a2b3c4d' }, total_turns: 2, truncated: false, source: 'live', turns: [
    { run_id: 'run-live-8', at: card.expires_at, state: 'done', question: 'Hi, I ordered the wrong cake.', answer: 'I can help with that.', sources: [], ratings: [] },
    { run_id: 'run-live-9', at: card.expires_at, state: 'waiting', question: card.question, answer: '', sources: [], ratings: [] }] } };

async function host(page: Page, decision: { status: number; json: unknown }, first: DeskApproval = card) {
  const seen = { decisions: [] as unknown[], errors: [] as string[] };
  let pending = [first];
  page.on('pageerror', error => seen.errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem('agentogami_token', 'inbox-live-test-token'));
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ status: 404, json: { detail: 'not here' } }));
  await page.route('**/api/home', route => route.fulfill({ json: { agents: [] } }));
  await page.route('**/api/workspaces', route => route.fulfill({ json: { workspaces: [] } }));
  await page.route(url => url.pathname === '/api/inbox', route => route.fulfill({ json: {
    count: 0, approvals: [], questions: [], weekly_alerts: [], comments_to_review: [] } }));
  await page.route('**/api/live-inbox', route => route.fulfill({ json: inboxOf(pending) }));
  await page.route(`**/api/workspaces/${wid}/conversations/live/${handle}`, route => route.fulfill({ json: transcript }));
  await page.route(`**/api/workspaces/${wid}/live-approvals/*`, route => {
    seen.decisions.push(route.request().postDataJSON());
    if (decision.status === 200) pending = [];
    return route.fulfill(decision);
  });
  return seen;
}

test('a live agent card shows the visitor, the action and the conversation, and Approve sends only what was shown', async ({ page }, info) => {
  const seen = await host(page, { status: 200, json: { outcome: 'decided', status: 'approved', state: { state: 'ok' } } });
  await page.goto('/inbox');
  const views = page.getByRole('navigation', { name: 'Inbox views' });
  await views.getByRole('button', { name: /^Live agents/ }).click();
  await expect(page.getByText('Booking desk: The server that runs live agents is not running.')).toBeVisible();
  await page.getByRole('list', { name: 'Requests' }).getByRole('button', { name: /Cancel one order/ }).click();
  const detail = page.getByRole('region', { name: 'Request details' });
  await expect(detail.getByRole('heading', { name: 'Shop helper' })).toBeVisible();
  await expect(detail.getByText(card.question, { exact: true })).toBeVisible();
  await expect(detail.getByText('customer asked', { exact: true })).toBeVisible();
  await expect(detail.getByText(/^Expires in /)).toBeVisible();
  await detail.getByRole('button', { name: 'Show the conversation' }).click();
  await expect(detail.getByText('Hi, I ordered the wrong cake.', { exact: true })).toBeVisible();
  for (const [size, theme] of [[{ width: 390, height: 844 }, 'dark'], [{ width: 1440, height: 900 }, 'light'],
    [{ width: 1440, height: 900 }, 'dark'], [{ width: 390, height: 844 }, 'light']] as const) {
    await page.setViewportSize(size);
    await themed(page, theme);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `sideways scroll at ${size.width}`).toBe(true);
    await page.screenshot({ path: info.outputPath(`inbox-live-${size.width}-${theme}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await detail.getByRole('button', { name: 'Approve', exact: true }).click();   // exact: beside it, "Always approve actions like this…"
  // The confirmation lives above the list: the decided card leaves the list when it reloads (the manager's decision on RF-53).
  const notice = page.getByRole('status').filter({ hasText: `Approved: Shop helper — ${card.description}` });
  await expect(notice).toBeVisible();
  await expect(page.getByRole('list', { name: 'Requests' }).getByRole('button', { name: /Cancel one order/ })).toHaveCount(0);
  await expect(notice).toBeVisible();     // still readable after the reload took the card away
  for (const theme of ['light', 'dark'] as const) {
    await themed(page, theme);
    await page.screenshot({ path: info.outputPath(`inbox-live-decided-1440-${theme}.png`), fullPage: true });
  }
  expect(seen.decisions).toEqual([{ decision: 'approve', revision: 2, digest: card.digest }]);
  expect(seen.errors).toEqual([]);
});

test('a card decided elsewhere says so and is not decided twice', async ({ page }) => {
  const seen = await host(page, { status: 409, json: { outcome: 'conflict', status: null, state: { state: 'ok' } } });
  await page.goto('/inbox');
  await page.getByRole('navigation', { name: 'Inbox views' }).getByRole('button', { name: /^Live agents/ }).click();
  await page.getByRole('list', { name: 'Requests' }).getByRole('button', { name: /Cancel one order/ }).click();
  const detail = page.getByRole('region', { name: 'Request details' });
  await detail.getByRole('button', { name: 'Reject' }).click();
  await expect(page.getByRole('status').filter({ hasText: `Already decided or expired: Shop helper — ${card.description}` })).toBeVisible();
  await expect(detail.getByText(/already decided, changed or expired/)).toBeVisible();
  await expect(detail.getByRole('button', { name: 'Reject' })).toHaveCount(0);
  expect(seen.decisions).toEqual([{ decision: 'deny', revision: 2, digest: card.digest }]);
});

// a hand-off is the same kind of card: the agent's summary and why, the conversation at once, Take it or Close.
test('a hand-off shows why and the conversation, and Take it sends only what was shown', async ({ page }) => {
  const handoff: DeskApproval = { ...card, kind: 'handoff', tool: 'hand_off_to_person', description: '', approval_id: 'f'.repeat(32),
    args: { reason: 'visitor_asked', summary: 'Wants a person to sort out the wrong cake order.' }, resource_key: null };
  const seen = await host(page, { status: 200, json: { outcome: 'decided', status: 'approved', state: { state: 'ok' } } }, handoff);
  await page.goto('/inbox');
  await page.getByRole('navigation', { name: 'Inbox views' }).getByRole('button', { name: /^Live agents/ }).click();
  await page.getByRole('list', { name: 'Requests' }).getByRole('button', { name: /wrong cake order/ }).click();
  const detail = page.getByRole('region', { name: 'Request details' });
  await expect(detail.getByText('Hand-off to a person', { exact: true })).toBeVisible();
  await expect(detail.getByText('The visitor asked for a person.', { exact: true })).toBeVisible();
  await expect(detail.getByText('Hi, I ordered the wrong cake.', { exact: true })).toBeVisible();
  await detail.getByRole('button', { name: 'Take it' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Taken: Shop helper — Wants a person to sort out the wrong cake order.' })).toBeVisible();
  expect(seen.decisions).toEqual([{ decision: 'approve', revision: 2, digest: card.digest }]);
});

/** The Studio's own theme switch (stored; the app defaults to dark whatever the system says). */
async function themed(page: Page, theme: 'light' | 'dark') {
  await page.evaluate(value => {
    localStorage.setItem('agentogami_theme', value);
    window.dispatchEvent(new StorageEvent('storage', { key: 'agentogami_theme' }));
  }, theme);
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

// approval by rule. "Always approve actions like this…" opens the rule form from the card; the staff member chooses the
// conditions and the limits themselves, and the rule is listed with its use, its last automatic approvals and Switch off.
test('a rule is made from a card with the limits the staff choose, and the agent rules list their use and switch off', async ({ page }, info) => {
  const rule = { rule_id: 'c'.repeat(32), tool: 'cancel_order', tool_version: '1', max_per_day: 3, amount_arg: null,
    max_amount_per_day: null, expires_at: null, set_by: 'staff1', state: 'on', revision: 0, created_at: card.expires_at,
    updated_at: card.expires_at, used_today: 1, amount_today: null, expired: false,
    conditions: [{ arg: 'reason', op: 'equals', value: 'customer asked' }],
    recent: [{ approval_id: 'd'.repeat(32), decided_at: card.expires_at, args: { order: 1006, reason: 'customer asked' }, status: 'succeeded' }] };
  const seen = await host(page, { status: 200, json: { outcome: 'decided', status: 'approved', state: { state: 'ok' } } });
  const sent = { added: [] as unknown[], changed: [] as unknown[] };
  await page.route(`**/api/workspaces/${wid}/approval-rules`, route => {
    if (route.request().method() === 'POST') {
      sent.added.push(route.request().postDataJSON());
      return route.fulfill({ json: { outcome: 'set', rule, state: { state: 'ok' } } });
    }
    return route.fulfill({ json: { state: { state: 'ok' }, rules: [rule] } });
  });
  await page.route(`**/api/workspaces/${wid}/approval-rules/*`, route => {
    sent.changed.push(route.request().postDataJSON());
    return route.fulfill({ json: { outcome: 'changed', state: { state: 'ok' } } });
  });
  await page.goto('/inbox');
  await page.getByRole('navigation', { name: 'Inbox views' }).getByRole('button', { name: /^Live agents/ }).click();
  await page.getByRole('list', { name: 'Requests' }).getByRole('button', { name: /Cancel one order/ }).click();
  const detail = page.getByRole('region', { name: 'Request details' });
  await detail.getByRole('button', { name: 'Always approve actions like this…' }).click();
  const form = page.getByRole('dialog', { name: 'Approve actions like this automatically' });
  await expect(form.getByText(/Exact values and an amount limit are what make a rule safe/)).toBeVisible();
  const confirm = form.getByRole('button', { name: 'Set the rule' });
  await expect(confirm).toBeDisabled();                       // no count limit chosen yet: every rule needs one
  await form.getByLabel('reason', { exact: true }).selectOption('equals');
  await form.getByLabel('order', { exact: true }).selectOption('at_most');
  await form.getByLabel('Value for order').fill('2000');
  await form.getByLabel('Actions a day, at most').fill('3');
  for (const theme of ['light', 'dark'] as const) {
    await themed(page, theme);
    await page.screenshot({ path: info.outputPath(`rule-form-1440-${theme}.png`), fullPage: true });
  }
  await confirm.click();
  await expect(detail.getByText(/Rule set\. Matching actions now run without a card/)).toBeVisible();
  expect(sent.added).toEqual([{ from_approval: card.approval_id, max_per_day: 3, amount_arg: null, max_amount_per_day: null,
    expires_at: null, conditions: [{ arg: 'order', op: 'at_most', value: 2000 }, { arg: 'reason', op: 'equals', value: 'customer asked' }] }]);
  await page.getByRole('list', { name: 'Requests' }).getByRole('button', { name: /Approval rules/ }).click();
  await expect(detail.getByText('reason is exactly customer asked')).toBeVisible();
  await expect(detail.getByText('1 of 3 used in the last 24 hours')).toBeVisible();
  await detail.getByText('Last automatic approvals (1)').click();
  await expect(detail.getByText('order = 1006, reason = customer asked')).toBeVisible();
  for (const [size, theme] of [[{ width: 1440, height: 900 }, 'light'], [{ width: 1440, height: 900 }, 'dark'],
    [{ width: 390, height: 844 }, 'dark'], [{ width: 390, height: 844 }, 'light']] as const) {
    await page.setViewportSize(size);
    await themed(page, theme);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `sideways scroll at ${size.width}`).toBe(true);
    await page.screenshot({ path: info.outputPath(`rules-${size.width}-${theme}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await detail.getByRole('button', { name: 'Switch off' }).click();
  await expect.poll(() => sent.changed).toEqual([{ state: 'off', revision: 0 }]);
  expect(seen.decisions).toEqual([]);
  expect(seen.errors).toEqual([]);
});

// a live agent's email is a card like any other (the platform sends it once it is approved): the recipient, the subject
// and the whole message; Approve sends only the revision and digest, and a rule made from it matches the recipient exactly.
test('a live email card shows the recipient, the subject and the whole message, and its rule matches the recipient', async ({ page }, info) => {
  const body = 'Hello Ana,\n\nYour cake is ready for pickup at 4.\nSee you soon.';
  const email: DeskApproval = { ...card, tool: 'send_email', approval_id: 'e'.repeat(32), resource_key: 'email:recipient:ana@client.example',
    description: `Send an email to ana@client.example from your mail account.\nSubject: Your order\n\n${body}\n\nOnce sent, an email cannot be taken back.`,
    args: { to: 'ana@client.example', subject: 'Your order', body } };
  const seen = await host(page, { status: 200, json: { outcome: 'decided', status: 'approved', state: { state: 'ok' } } }, email);
  const added: unknown[] = [];
  await page.route(`**/api/workspaces/${wid}/approval-rules`, route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: { state: { state: 'ok' }, rules: [] } });
    added.push(route.request().postDataJSON());
    return route.fulfill({ json: { outcome: 'set', rule: null, state: { state: 'ok' } } });
  });
  await page.goto('/inbox');
  await page.getByRole('navigation', { name: 'Inbox views' }).getByRole('button', { name: /^Live agents/ }).click();
  await page.getByRole('list', { name: 'Requests' }).getByRole('button', { name: /Send an email to ana@client\.example/ }).click();
  const detail = page.getByRole('region', { name: 'Request details' });
  await expect(detail.getByRole('term')).toHaveText(['To', 'Subject', 'Message']);
  await expect(detail.getByRole('definition')).toHaveText(['ana@client.example', 'Your order', body], { useInnerText: true });
  await expect(detail.getByText('It goes from your mail account exactly as shown. Once sent, an email cannot be taken back.')).toBeVisible();
  for (const [size, theme] of [[{ width: 1440, height: 900 }, 'light'], [{ width: 1440, height: 900 }, 'dark'],
    [{ width: 390, height: 844 }, 'dark'], [{ width: 390, height: 844 }, 'light']] as const) {
    await page.setViewportSize(size);
    await themed(page, theme);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `sideways scroll at ${size.width}`).toBe(true);
    await page.screenshot({ path: info.outputPath(`inbox-live-email-${size.width}-${theme}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await detail.getByRole('button', { name: 'Always approve actions like this…' }).click();
  const form = page.getByRole('dialog', { name: 'Approve actions like this automatically' });
  await expect(form.getByText(/A rule for an email matches its recipient exactly/)).toBeVisible();
  await expect(form.getByLabel('to', { exact: true })).toHaveValue('equals');
  await expect(form.getByLabel('subject', { exact: true })).toHaveCount(0);
  await expect(form.getByLabel('body', { exact: true })).toHaveCount(0);
  await form.getByLabel('Actions a day, at most').fill('5');
  for (const theme of ['light', 'dark'] as const) {
    await themed(page, theme);
    await page.screenshot({ path: info.outputPath(`rule-form-email-1440-${theme}.png`), fullPage: true });
  }
  await form.getByRole('button', { name: 'Set the rule' }).click();
  await expect.poll(() => added).toEqual([{ from_approval: email.approval_id, max_per_day: 5, amount_arg: null,
    max_amount_per_day: null, expires_at: null, conditions: [{ arg: 'to', op: 'equals', value: 'ana@client.example' }] }]);
  await detail.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: /^Approved: Shop helper/ })).toBeVisible();
  expect(seen.decisions).toEqual([{ decision: 'approve', revision: 2, digest: email.digest }]);
  expect(seen.errors).toEqual([]);
});

// "Email my team when this agent waits", off by default; staff pick the mail account and the team's address, and a refusal
// (the address is not on the card's list) is said plainly. The real route and the notice itself: tests/hosts/test_live_notices.py.
test('staff switch on the email notice of a live agent, and an address off the card is refused plainly', async ({ page }, info) => {
  await host(page, { status: 200, json: { outcome: 'decided', status: 'approved', state: { state: 'ok' } } });
  await page.route(`**/api/workspaces/${wid}/approval-rules`, route => route.fulfill({ json: { state: { state: 'ok' }, rules: [] } }));
  const saved: unknown[] = [];
  let view = { on: false, account: null as string | null, address: null as string | null,
    accounts: [{ ref: 'bakery_mail', allowed_recipients: ['team@client.example'] }] };
  await page.route(`**/api/workspaces/${wid}/live-notices`, route => {
    if (route.request().method() !== 'PUT') return route.fulfill({ json: view });
    const body = route.request().postDataJSON();
    saved.push(body);
    if (body.address === 'boss@elsewhere.example') return route.fulfill({ status: 422, json: { detail: 'x', code: 'not_allowed' } });
    view = { ...view, ...body };
    return route.fulfill({ json: view });
  });
  await page.goto('/inbox');
  await page.getByRole('navigation', { name: 'Inbox views' }).getByRole('button', { name: /^Live agents/ }).click();
  await page.getByRole('list', { name: 'Requests' }).getByRole('button', { name: /Approval rules/ }).click();
  const notices = page.getByRole('region', { name: 'Email my team when this agent waits' });
  await expect(notices.getByText(/never includes the conversation/)).toBeVisible();
  const toggle = notices.getByRole('checkbox', { name: 'Send notices' });
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await expect(notices.getByLabel('Send from')).toHaveValue('bakery_mail');
  await notices.getByLabel("Your team's address").fill('boss@elsewhere.example');
  await notices.getByRole('button', { name: 'Save' }).click();
  await expect(notices.getByRole('alert')).toHaveText(/not on this mail account's list of allowed recipients/);
  await notices.getByLabel("Your team's address").fill('team@client.example');
  await notices.getByRole('button', { name: 'Save' }).click();
  await expect(notices.getByRole('status')).toHaveText('Saved. Your team gets an email when this agent waits.');
  expect(saved).toEqual([{ on: true, account: 'bakery_mail', address: 'boss@elsewhere.example' },
    { on: true, account: 'bakery_mail', address: 'team@client.example' }]);
  for (const [size, theme] of [[{ width: 1440, height: 900 }, 'light'], [{ width: 1440, height: 900 }, 'dark'],
    [{ width: 390, height: 844 }, 'dark'], [{ width: 390, height: 844 }, 'light']] as const) {
    await page.setViewportSize(size);
    await themed(page, theme);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `sideways scroll at ${size.width}`).toBe(true);
    await page.screenshot({ path: info.outputPath(`notices-${size.width}-${theme}.png`), fullPage: true });
  }
  await page.evaluate(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  await page.reload();
  await page.getByRole('navigation').getByRole('button', { name: /^دستیارهای فعال/ }).click();
  await page.getByRole('list').getByRole('button', { name: /Shop helper/ }).last().click();
  await expect(page.getByRole('region', { name: 'وقتی این دستیار منتظر است به تیمم ایمیل بزن' })).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: info.outputPath('notices-1440-fa.png'), fullPage: true });
});

// a hand-off shows how to reach the visitor (what they typed, or plainly none), and one nobody took in time stays
// listed as "Not picked up" with the contact and no Take or Close.
for (const language of ['en', 'fa'] as const) {
  test(`a hand-off shows how to reach the visitor, and one nobody took stays listed with its contact (${language})`, async ({ page }, info) => {
    const reached: DeskApproval = { ...card, kind: 'handoff', tool: 'hand_off_to_person', description: '', approval_id: 'e'.repeat(32),
      args: { reason: 'visitor_asked', summary: 'Wants a person about a refund of order 1137.' }, resource_key: null,
      reach: { kind: 'email', value: 'sara@example.com', name: 'Sara' } };
    const missed: DeskApproval = { ...reached, approval_id: 'd'.repeat(32), run_id: 'run-live-7', expires_at: new Date(Date.now() - 3600_000).toISOString(),
      args: { reason: 'cannot_help', summary: 'Asked about a wholesale order at night.' }, reach: { kind: 'none' } };
    await host(page, { status: 200, json: { outcome: 'decided', status: 'approved', state: { state: 'ok' } } }, reached);
    await page.route('**/api/live-inbox', route => route.fulfill({ json: { staff: true, count: 1, agents: [
      { workspace_id: wid, agent_name: 'Shop helper', state: { state: 'ok' }, approvals: [reached], missed: [missed] }] } }));
    if (language === 'fa') await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
    const words = language === 'en'
      ? { live: /^Live agents/, email: 'Email', none: 'No way to reach the visitor: they left no contact and are not signed in.', badge: 'Not picked up',
          missed: /^Nobody picked this up in time/ }
      : { live: /^دستیارهای فعال/, email: 'ایمیل', none: 'راهی برای تماس با بازدیدکننده نیست: راه تماسی نگذاشته و وارد حساب هم نشده است.', badge: 'بررسی‌نشده',
          missed: /^کسی به‌موقع این را بررسی نکرد/ };
    await page.goto('/inbox');
    const views = page.getByRole('navigation').filter({ has: page.getByRole('button', { name: words.live }) });
    await views.getByRole('button', { name: words.live }).click();
    const list = page.getByRole('list').filter({ has: page.getByRole('button', { name: /refund of order 1137/ }) });
    await list.getByRole('button', { name: /refund of order 1137/ }).click();
    const detail = page.locator('.live-desk');
    await expect(detail.getByRole('link', { name: 'sara@example.com' })).toHaveAttribute('href', 'mailto:sara@example.com');
    await expect(detail.getByText(words.email, { exact: true })).toBeVisible();
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `sideways scroll at ${width}`).toBe(true);
      await page.screenshot({ path: info.outputPath(`inbox-handoff-reach-${language}-${width}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await list.getByRole('button', { name: /wholesale order at night/ }).click();
    await expect(page.getByText(words.badge, { exact: true }).first()).toBeVisible();
    await expect(detail.getByText(words.none, { exact: true })).toBeVisible();
    await expect(detail.getByText(words.missed)).toBeVisible();
    await expect(detail.getByRole('button'), 'nothing to take or close').toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`inbox-handoff-missed-${language}-1280.png`), fullPage: true });
  });
}

test('a hand-off nobody took is listed under Live agents only, never as a decision that waits in Needs you', async ({ page }) => {
  const missed: DeskApproval = { ...card, kind: 'handoff', tool: 'hand_off_to_person', description: '', approval_id: 'c'.repeat(32),
    expires_at: new Date(Date.now() - 3600_000).toISOString(), args: { reason: 'cannot_help', summary: 'Asked about a wholesale order at night.' },
    resource_key: null, reach: { kind: 'phone', value: '+491701234567' } };
  await host(page, { status: 200, json: {} });
  await page.route('**/api/live-inbox', route => route.fulfill({ json: { staff: true, count: 0, agents: [
    { workspace_id: wid, agent_name: 'Shop helper', state: { state: 'ok' }, approvals: [], missed: [missed] }] } }));
  await page.goto('/inbox');
  await expect(page.getByText('No approvals or questions pending', { exact: true })).toBeVisible();
  // the empty state's one calm way on: the agents, where requests come from
  await expect(page.getByRole('link', { name: 'Go to your agents', exact: true })).toHaveAttribute('href', '/agents');
  await expect(page.getByRole('list', { name: 'Requests' }).getByRole('button', { name: /wholesale order/ })).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Inbox views' }).getByRole('button', { name: /^Live agents/ }).click();
  await page.getByRole('list', { name: 'Requests' }).getByRole('button', { name: /wholesale order/ }).click();
  await expect(page.getByRole('link', { name: '+491701234567' })).toHaveAttribute('href', 'tel:+491701234567');
});

// Live bc1 ( round): the host lists the live agents that need a person first and says how many it left out past its cap.
for (const language of ['en', 'fa'] as const) {
  test(`the Inbox says in one line how many live agents it left out (${language})`, async ({ page }, info) => {
    await host(page, { status: 200, json: {} });
    await page.route('**/api/live-inbox', route => route.fulfill({ json: { ...inboxOf([card]), left_out: 5 } }));
    if (language === 'fa') await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
    const line = language === 'en' ? '5 more live agents are not listed here. Agents with a request waiting are listed first.'
      : '۵ دستیار فعال دیگر اینجا فهرست نشده‌اند. دستیارهایی که درخواستی منتظر دارند اول می‌آیند.';
    await page.goto('/inbox');
    await expect(page.getByTestId('inbox-live-left-out')).toHaveText(line);
    for (const width of language === 'en' ? [1280, 390] : [1280]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `sideways scroll at ${width}`).toBe(true);
      await page.screenshot({ path: info.outputPath(`inbox-left-out-${language}-${width}.png`), fullPage: true });
    }
  });
}

// A live agent stopped at its day spending limit today (the served agent's own records, hosts/day_limit.py): one notice in the Inbox.
for (const language of ['en', 'fa'] as const) {
  test(`a live agent stopped at its day limit is told once in the Inbox, with the amount and the time (${language})`, async ({ page }) => {
    await host(page, { status: 200, json: {} });
    await page.route('**/api/live-inbox', route => route.fulfill({ json: { staff: true, count: 0, agents: [
      { workspace_id: wid, agent_name: 'Shop helper', state: { state: 'ok' }, approvals: [], missed: [], day_limit: {
        amount: '5.00', currency: 'USD', display: 'USD 5.00', stopped_at: '2026-12-10T14:05:09+00:00', until: '2026-12-11T00:00:00+00:00' } },
      { workspace_id: 'ws_ba9876543210', agent_name: 'Booking desk', state: { state: 'ok' }, approvals: [], missed: [] }] } }));
    if (language === 'fa') await page.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'fa'));
    await page.goto('/inbox');
    const notices = page.locator('.inbox-day-limit');
    await expect(notices).toHaveCount(1);
    await expect(notices).toContainText(language === 'en'
      ? 'Shop helper reached its daily spending limit of USD 5.00 at 14:05 UTC and has stopped answering until 00:00 UTC. '
        + 'To raise the limit, tell the designer the amount; the new limit applies as soon as the new version is live.'
      : 'Shop helper ساعت 14:05 به وقت UTC به سقف هزینهٔ روزانهٔ خود (USD 5.00) رسید');
    await expect(notices.getByRole('link')).toHaveAttribute('href', `/workspaces/${wid}/agent/`);
  });
}
