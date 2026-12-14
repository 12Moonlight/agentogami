import { expect, test } from '@playwright/test';
import { journeyHost, moveTo, runResult, WS } from './journey-fixtures';
import { switchView } from './view-as';

const design = `/workspaces/${WS}/agent/design`;

test('Adaptive Live Artifact Canvas: starts centered when quiet, unfolds 45/55 with Live Preview · Tests · Knowledge, supports Flag & Teach Brain, and folds cleanly on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await journeyHost(page, 'quiet');
  await page.goto(design);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.getByText('Help my customers with return questions from my shop website.')).toBeVisible();

  // 1. Quiet arrival: pure single column, no empty right sheet, quiet inspector button available on demand.
  await expect(page.locator('#origami-sheet')).toHaveCount(0);
  const inspectorBtn = page.getByRole('button', { name: 'Code & MCP', exact: true });
  await expect(inspectorBtn).toBeVisible();
  await inspectorBtn.click();
  await expect(page.locator('#origami-sheet')).toBeVisible();
  await page.getByRole('button', { name: 'Fold sheet', exact: true }).click();
  await expect(page.locator('#origami-sheet')).toHaveCount(0);

  // 2. Built agent with 18/20 self-test report: Right Origami Sheet unfolds automatically (45% chat left, 55% sheet right) with 3 tabs
  //    (Use your agent is the agent page's own tab, and Go live the page header's).
  moveTo(state, 'built');
  await page.goto(design);
  const chatPane = page.locator('#designer-chat-pane');
  const sheet = page.locator('#origami-sheet');
  await expect(sheet).toBeVisible();
  const chatBox = await chatPane.boundingBox();
  const sheetBox = await sheet.boundingBox();
  expect(chatBox!.x).toBeLessThan(sheetBox!.x);
  await expect(sheet.getByRole('tab', { name: /Live preview/ })).toBeVisible();
  await expect(sheet.getByRole('tab', { name: /Tests.*18\/20/ })).toBeVisible();
  await expect(sheet.getByRole('tab', { name: 'Knowledge', exact: true })).toBeVisible();
  await expect(sheet.getByRole('tab')).toHaveCount(3);

  // Left chat has ONLY the Designer's composer (never two stacked chat boxes inside #designer-chat-pane).
  await expect(chatPane.locator('textarea')).toHaveCount(1);
  await expect(chatPane.getByRole('textbox', { name: 'Message your designer' })).toBeVisible();

  // 3. Tests tab offers 1-click "Ask designer to fix", drafting into the left Designer box without sending.
  const report = sheet.getByRole('region', { name: 'Test report' });
  await expect(report).toContainText('18');
  await report.getByRole('button', { name: 'Ask designer to fix' }).click();
  await expect(chatPane.getByRole('textbox', { name: 'Message your designer' })).toHaveValue(
    'Please review the missed self-test questions and update the agent to handle them.'
  );
  expect(state.posts).toEqual([]);

  // 4. Side-by-side Live Preview: multi-turn conversation + 1-click "Flag & Teach Brain" + "Reset chat".
  await sheet.getByRole('tab', { name: /Live preview/ }).click();
  const tryRegion = sheet.getByRole('region', { name: 'Try it' });
  const agentBox = tryRegion.getByRole('textbox', { name: 'Message your agent' });
  await agentBox.fill('Can I return worn shoes?');
  await agentBox.press('Enter');
  await expect(tryRegion).toContainText('You can return shoes within 30 days.');

  await tryRegion.getByRole('button', { name: 'Flag & Teach Brain', exact: true }).click();
  await expect(chatPane.getByRole('textbox', { name: 'Message your designer' })).toHaveValue(
    'Please review the latest preview answer and refine how my agent handles that case.'
  );

  await expect(tryRegion.getByRole('button', { name: 'Reset chat' })).toBeVisible();
  await tryRegion.getByRole('button', { name: 'Reset chat' }).click();
  await expect(tryRegion.locator('[aria-label="Starter questions"]')).toBeVisible();

  // 5. From any sheet tab, the header's Go live opens its menu with the hash-bound click (the Go live card's own), and opening it posts nothing;
  //    the card itself is on Tests.
  await sheet.getByRole('tab', { name: 'Knowledge', exact: true }).click();
  state.posts.length = 0;
  await page.locator('header.agent-page-heading .golive-trigger').click();
  await expect(page.getByRole('dialog', { name: 'Go live' }).getByRole('button', { name: 'Approve and go live' })).toBeFocused();
  expect(state.posts).toEqual([]);
  await page.keyboard.press('Escape');
  await sheet.getByRole('tab', { name: /^Tests/ }).click();
  await expect(sheet.getByRole('region', { name: 'Go live' }).getByRole('button', { name: 'Approve and go live' })).toBeVisible();

  // 6. Deep-linking ?sheet=try opens that exact sheet tab directly; the old ?sheet=connect opens the Use your agent tab.
  moveTo(state, 'live');
  await page.goto(`${design}?sheet=try`);
  await expect(sheet.getByRole('tab', { name: /Live preview/ })).toHaveAttribute('aria-selected', 'true');
  await page.goto(`${design}?sheet=connect`);
  await expect(page).toHaveURL(/\/agent\/use$/);
  await page.goto(design);

  // 7. Phone 390x844: folds cleanly into a single column with zero sideways scroll.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('#origami-sheet')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Go live' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
});

test('Pre-auth typed Home draft survives full-page Google OAuth redirect via sessionStorage, and Persian preserves English "Reads..." agent names', async ({ page }) => {
  let signedIn = false;
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [], agents: [], workspaces: [] } }));
  await page.route('**/api/auth/session', route => route.fulfill({
    json: signedIn
      ? { google: true, signed_in: true, email: 'alex@example.com', name: 'Alex' }
      : { google: true, signed_in: false, email: null, name: null },
  }));
  await page.route('**/api/auth/google/start*', route =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Google OAuth</title><p>OAuth screen</p>' })
  );
  await page.route('**/api/home', route =>
    signedIn
      ? route.fulfill({ json: { agents: [{ workspace_id: WS, name: 'Reads order invoices', status: 'live', version: 1, spend: null }] } })
      : route.fulfill({ status: 401, json: { error: 'unauthorized' } })
  );
  await page.route('**/api/home/transcript', route =>
    signedIn
      ? route.fulfill({ json: { session_id: 'home:1', latest_run_id: null, messages: [] } })
      : route.fulfill({ status: 401, json: { error: 'unauthorized' } })
  );
  await page.route('**/api/home/digest*', route => route.fulfill({ json: { period: 'this_week', agents: [], left_out: 0 } }));
  await page.route(url => url.pathname === '/api/inbox', route =>
    signedIn ? route.fulfill({ json: { count: 0, approvals: [], questions: [] } }) : route.fulfill({ status: 401, json: { error: 'unauthorized' } })
  );
  await page.route('**/api/workspaces/**', route => route.fulfill({ json: { open_cards: [] } }));

  await page.goto('/');
  const box = page.getByRole('textbox', { name: 'Talk to your designer' });
  await box.fill('Build me an order refund assistant with human approval');
  await page.getByRole('region', { name: 'Sign in', exact: true }).getByRole('button', { name: 'Continue with Google', exact: true }).click();
  await expect(page.getByText('OAuth screen')).toBeVisible();

  // Full-page return from Google OAuth to `/` (without ?brief= in URL): draft is restored from sessionStorage!
  signedIn = true;
  await page.goto('/');
  await expect(box).toHaveValue('Build me an order refund assistant with human approval');

  // Left Rail stays clean (no Recent agents clutter) and Persian does not mangle an English name starting with "Reads..."
  await page.goto('/inbox');
  await expect(page.getByRole('region', { name: 'Recent agents' })).toHaveCount(0);

  await page.evaluate(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  await page.goto(`/workspaces/${WS}/agent/design`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Reads order invoices');
});

test('2-Zone Inbox: collapses 41 legacy unreachable warnings into 1 dismissible line, filters by agent dropdown, and commits hash-bound approval inline', async ({ page }) => {
  const decisions: unknown[] = [];
  await page.addInitScript(() => localStorage.setItem('agentogami_token', 'tok-1'));
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [], agents: [], workspaces: [] } }));
  await page.route('**/api/admin/tenants', route => route.fulfill({ status: 403, json: { detail: 'no' } }));
  await page.route('**/api/home', route => route.fulfill({ json: { agents: [] } }));
  const unreachable = Array.from({ length: 41 }, (_, i) => ({
    workspace_id: `ws_legacy_${String(i + 1).padStart(6, '0')}`,
    agent_name: `Legacy Agent ${i + 1}`,
    state: 'unreachable',
    reason: 'before_conversations',
    message: 'This agent was served before conversations were available.',
    waiting: [],
    unhappy: [],
    weekly_alert: null,
    feedback_count: 0,
  }));
  await page.route('**/api/live-inbox', route => route.fulfill({ json: { staff: true, agents: unreachable, left_out: 0 } }));
  await page.route(url => url.pathname === '/api/inbox', route => route.fulfill({
    json: {
      count: 1,
      questions: [],
      approvals: [{
        agent_name: 'Order Refund Desk',
        workspace_id: WS,
        approval: {
          approval_id: 'appr-refund-1',
          op_id: 'op-1',
          digest: 'a'.repeat(64),
          tool_version: '1',
          requested_by: 'agent',
          reviewers: { roles: ['client'], count: 1 },
          decided_by: null,
          policy_revision: 1,
          expires_at: '2099-01-01T00:00:00Z',
          revision: 3,
          status: 'pending',
          run_id: 'run-refund-1',
          tool: 'issue_order_refund',
          description: 'Issue refund for damaged parcel',
          args: { order_id: 'ORD-4417', amount_usd: 48.5, reason: 'Damaged item' },
          resource_key: null,
          allow_for_session: false,
        },
      }],
    },
  }));
  await page.route('**/api/approvals/appr-refund-1', route => {
    decisions.push(route.request().postDataJSON());
    return route.fulfill({ json: { approval_id: 'appr-refund-1', revision: 4, status: 'approved' } });
  });

  await page.goto('/inbox');
  // 41 legacy warnings collapse into 1 dismissible summary banner instead of pushing requests off screen
  await expect(page.locator('.inbox-legacy-banner')).toContainText('41 older live agents');
  await page.locator('.inbox-legacy-banner').getByRole('button', { name: 'Dismiss' }).click();
  await expect(page.locator('.inbox-legacy-banner')).toHaveCount(0);

  const detail = page.getByRole('region', { name: 'Request details' });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(detail.getByLabel('Action parameters')).toHaveCount(0);
  await switchView(page, 'advanced');
  const argsList = detail.getByLabel('Action parameters');
  await expect(argsList).toContainText('order_id');
  await expect(argsList).toContainText('ORD-4417');
  await expect(argsList).toContainText('amount_usd');
  await expect(argsList).toContainText('48.5');
  await expect(argsList).toContainText('Damaged item');

  await detail.getByRole('button', { name: 'Allow once', exact: true }).click();
  await expect.poll(() => decisions).toEqual([{ decision: 'approve', revision: 3 }]);
});

test('Centered Vibe Canvas Home at scale (144 agents): centered composer, 50ms Quick-Peek cards, compact 4-card strip below, and sending keeps chat at the top', async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => localStorage.setItem('agentogami_token', 'tok-scale'));
  const many = Array.from({ length: 144 }, (_, i) => ({
    workspace_id: `ws_${String(i + 1).padStart(12, '0')}`,
    name: i === 0 ? 'Tallowmere Staff Assistant' : i === 1 ? 'Nan-e Khoneh Bakery' : `Workspace Agent ${i + 1}`,
    status: i === 1 ? 'live' : 'ready',
    version: 1,
    spend: { settled: { amount: 420_000, currency: 'USD' }, held: { amount: 0, currency: 'USD' } },
  }));
  let started = false;
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [], agents: [], workspaces: [] } }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: { google: false, signed_in: false, email: null, name: null } }));
  await page.route('**/api/admin/tenants', route => route.fulfill({ status: 403, json: { detail: 'no' } }));
  await page.route(url => url.pathname === '/api/inbox', route => route.fulfill({ json: { count: 169, approvals: [], questions: [] } }));
  await page.route('**/api/home', route => route.fulfill({ json: { agents: many } }));
  await page.route('**/api/home/digest*', route => route.fulfill({
    json: { period: 'this_week', first_day: '2026-12-07', last_day: '2026-12-09', pays_in: 'currency', left_out: 0, agents: [
      { workspace_id: 'ws_000000000002', name: 'Nan-e Khoneh Bakery', state: 'measured', live: { state: 'ok', reason: null, message: null },
        numbers: { first_day: '2026-12-07', last_day: '2026-12-09', feedback: true, signals: true, conversations: 28, answered: 26,
          handed_off: 2, not_picked_up: 0, failed: 0, unfinished: 0, asked: 0, resolved: 0, said_no: 0, unconfirmed: 0, thumbs_up: 5,
          thumbs_down: 0, unsure: 0, people: 22, solved: 26, unhappy: 0, negative: 0, replies: 28, reply_p50_ms: 800, cost_micro: 420_000,
          currency: 'USD', first_word_calls: 28, first_word_p50_ms: 400 }, credits: null, solved_percent: 93 },
    ] },
  }));
  await page.route('**/api/home/transcript*', route => route.fulfill({
    json: started
      ? { session_id: 'home:scale', latest_run_id: 'run-scale-1', messages: [
        { role: 'user', parts: [{ kind: 'text', id: 'run-scale-1:u', text: 'hi' }] },
        { role: 'assistant', parts: [{ kind: 'text', id: 'run-scale-1:a', text: 'Hello! How can I help with your agents today?' }] },
      ] }
      : { session_id: 'home:scale', latest_run_id: null, messages: [] },
  }));
  await page.route('**/api/home/runs', route => { started = true; return route.fulfill({ status: 202, json: { run_id: 'run-scale-1' } }); });
  await page.route('**/api/runs/run-scale-1*', route => route.fulfill({
    json: { run_id: 'run-scale-1', status: 'completed', output: 'Hello! How can I help with your agents today?', partial: false, limit_reason: null, unresolved_operations: [] },
  }));
  await page.route('**/api/workspaces/**', route => route.fulfill({ json: { open_cards: ['golive'] } }));
  await page.route('**/api/workspaces/*/connect', route => route.fulfill({
    json: {
      state: 'ready',
      agent: { name: 'Nan-e Khoneh Bakery', model: 'bakery-helper', slug: 'bakery-helper-ab3k7q' },
      base_url: 'https://app.agentogami.com/agents/bakery-helper-ab3k7q/v1',
      mcp_url: 'https://app.agentogami.com/agents/bakery-helper-ab3k7q/mcp',
      limits: { runs_per_minute: 30, requests_per_minute: 120, concurrent_runs: 4, max_keys: 50 },
    },
  }));
  await page.route('**/api/workspaces/*/developer-keys', route => route.fulfill({ json: { keys: [] } }));

  await page.goto('/');
  const box = page.getByRole('textbox', { name: 'Talk to your designer' });
  const list = page.getByRole('complementary', { name: 'Your agents' });
  await expect(box).toBeVisible();
  await expect(list).toBeVisible();

  // 1. Centered composer sits at top of screen, with compact 4-card strip below (no right-hand 144-agent wall).
  const boxRect = (await box.boundingBox())!;
  const listRect = (await list.boundingBox())!;
  expect(boxRect.y).toBeLessThan(340);
  expect(listRect.y).toBeGreaterThanOrEqual(boxRect.y + boxRect.height - 1);
  await expect(page.locator('.home-agent-card')).toHaveCount(4);

  // 2. 50ms $0 Quick-Peek cards unfold inline on Home without starting an LLM turn.
  await page.getByRole('button', { name: '7-day fleet snapshot', exact: true }).click();
  const statsPeek = page.getByRole('region', { name: '7-day fleet snapshot' });
  await expect(statsPeek).toContainText('28');
  await page.getByRole('button', { name: 'Quick Connect / MCP', exact: true }).click();
  const mcpPeek = page.getByRole('region', { name: 'Quick Connect / MCP' });
  await expect(mcpPeek).toContainText('claude mcp add');
  await mcpPeek.getByRole('button', { name: 'Close' }).click();
  await expect(mcpPeek).toHaveCount(0);

  // 3. Expanding "See all 144" reveals the filter input and searches all 144 agents instantaneously.
  await list.getByRole('button', { name: 'See all 144' }).click();
  const filter = page.getByRole('searchbox', { name: 'Filter agents…' });
  await filter.fill('Nan-e Khoneh');
  await expect(page.locator('.home-agent-card')).toHaveCount(1);
  await expect(page.locator('.home-agent-card').first()).toContainText('Nan-e Khoneh Bakery');
  await filter.fill('');
  await list.getByRole('button', { name: 'Show fewer' }).click();
  await expect(page.locator('.home-agent-card')).toHaveCount(4);
  await page.screenshot({ path: info.outputPath('home-144-landing.png') });

  // 4. Sending "hi" keeps the conversation right at the top of the first screen.
  await box.fill('hi');
  await page.getByRole('button', { name: 'Ask the brain', exact: true }).click();
  const youMsg = page.getByLabel('Your message').filter({ hasText: 'hi' });
  await expect(youMsg).toBeVisible();
  await expect.poll(async () => (await youMsg.boundingBox())?.y ?? 999).toBeLessThan(340);
  await page.screenshot({ path: info.outputPath('home-144-chatting.png') });
});

test('4-Item Left Rail (+ Usage & Billing), 3-Theme Account Popover (Porcelain | Warm | Dark), Carried Home Attachment, and Developer Inspector Mode in Settings', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await journeyHost(page, 'live');
  const createdId = 'ws_998877665544';
  const fleet = [
    { workspace_id: WS, name: 'Returns helper', status: 'live', version: 1, spend: { settled: { amount: 1_250_000, currency: 'USD' }, held: { amount: 0, currency: 'USD' } } },
    { workspace_id: 'ws_222222222222', name: 'Billing Triage Bot', status: 'needs_you', version: 1, spend: null },
    { workspace_id: 'ws_333333333333', name: 'Draft Onboarding Helper', status: 'draft', version: null, spend: null },
  ];
  await page.route('**/api/home', route => route.fulfill({ json: { agents: fleet } }));
  await page.route('**/api/attachments/limits', route => route.fulfill({ json: { max_files: 8 } }));
  await page.route('**/api/sessions/*/attachments', route =>
    route.fulfill({
      status: 201,
      json: [{ artifact_ref: 'b'.repeat(32), name: 'bakery-menu.md', tokens: 24 }],
    }),
  );
  await page.route('**/api/workspaces', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    fleet.unshift({ workspace_id: createdId, name: 'New agent', status: 'draft', version: null, spend: null });
    return route.fulfill({ status: 201, json: { workspace_id: createdId } });
  });

  await page.goto('/');
  const rail = page.locator('aside.shell-rail');
  await expect(rail).toHaveAttribute('data-collapsed', 'false');
  const nav = rail.getByRole('navigation', { name: 'Main navigation' });
  await expect(nav.getByRole('button', { name: 'New agent', exact: true })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Ask Brain', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(nav.getByRole('link', { name: 'Agents' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Usage & Billing', exact: true })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'API & MCP' })).toHaveCount(0);

  // Switch themes in Account popover: Porcelain -> Warm -> Dark -> Porcelain
  await page.getByRole('button', { name: 'User menu', exact: true }).click();
  const menu = page.locator('#user-settings');
  await menu.getByRole('button', { name: 'Warm', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'warm');
  await menu.getByRole('button', { name: 'Dark', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await menu.getByRole('button', { name: 'Porcelain', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.keyboard.press('Escape');

  // Visit Usage, Analytics & Billing (/usage)
  await nav.getByRole('link', { name: 'Usage & Billing', exact: true }).click();
  await expect(page).toHaveURL('/usage');
  await expect(page.getByRole('heading', { name: 'Usage, Analytics & Billing', level: 1 })).toBeVisible();
  await expect(page.getByText('$1.25').first()).toBeVisible();

  // Attach file on Ask Brain Home -> click + New agent -> file automatically carries over and uploads into Talk to Brain!
  await nav.getByRole('link', { name: 'Ask Brain', exact: true }).click();
  await page.locator('input[type="file"]').first().setInputFiles({
    name: 'bakery-menu.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# Bakery Menu\nSourdough $8'),
  });
  await expect(page.getByText('Carried for your new agent: bakery-menu.md')).toBeVisible();
  await nav.getByRole('button', { name: 'New agent', exact: true }).click();
  await expect(page).toHaveURL(`/workspaces/${createdId}/agent/design`);
  await expect(rail).toHaveAttribute('data-collapsed', 'true');
  await expect(page.locator('#designer-chat-pane').getByRole('list', { name: 'Attached files' })).toContainText('bakery-menu.md');
});

test('Unified Upload-to-Brain: uploading from Right Knowledge Tab stages into Left Talk to Brain composer and queues cleanly even while Brain is busy', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await journeyHost(page, 'built');
  state.runId = 'run-1';
  state.run = runResult({ status: 'running', output: null });
  state.transcript = {
    session_id: `brain:${WS}`,
    latest_run_id: 'run-1',
    messages: [
      { role: 'user', parts: [{ kind: 'text', id: 'run-1:0:0', text: 'Update my shipping timeframes.' }] },
    ],
  };

  await page.route('**/api/attachments/limits', route => route.fulfill({ json: { max_files: 8 } }));
  await page.route('**/api/sessions/*/attachments', route =>
    route.fulfill({
      status: 201,
      json: [{ artifact_ref: 'a'.repeat(32), name: 'return-policy.md', tokens: 32 }],
    }),
  );
  await page.route('**/api/workspaces/*/designer/knowledge', route =>
    route.fulfill({
      json: { workspace_id: WS, available: true, index: 'client-knowledge', sources: [], jobs: [] },
    }),
  );

  await page.goto(design);
  const sheet = page.locator('#origami-sheet');
  const chatPane = page.locator('#designer-chat-pane');
  await expect(sheet).toBeVisible();
  await expect(chatPane.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();

  // Switch Right Artifact Sheet to Knowledge tab and upload while Brain is actively working
  await sheet.getByRole('tab', { name: 'Knowledge', exact: true }).click();
  const docsCard = sheet.getByRole('region', { name: 'Documents for your agent' });
  await expect(docsCard).toBeVisible();
  await docsCard.locator('input[type="file"]').setInputFiles({
    name: 'return-policy.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# Return Policy\nReturns accepted within 30 days.'),
  });

  // Never fails with "The designer is busy": stages directly into Left Talk to Brain attachment tray!
  await expect(docsCard.locator('[role="alert"]')).toHaveCount(0);
  await expect(docsCard).toContainText('File staged in Talk to Brain');
  await expect(chatPane.getByRole('list', { name: 'Attached files' })).toContainText('return-policy.md');
  await expect(chatPane.getByRole('textbox', { name: 'Message your designer' })).toHaveValue(
    'Please read the attached file and update my agent.',
  );

  // Sending while Brain is still working queues the file + prompt into Queued messages cleanly
  await chatPane.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(chatPane.getByRole('list', { name: 'Queued messages' })).toContainText(
    'Please read the attached file and update my agent.',
  );
});
