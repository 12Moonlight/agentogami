import { expect, test, type Page } from '@playwright/test';
import { extraWorkspaceJson, isPageChoice, NO_SITE_MAP } from './api-fixtures';
import { openAgentTab } from './agent-tabs';

const wid = 'ws_123456789abc';
// Studio redesign slice 5: the row holds Talk (the conversation's address, /agent/design), Conversations, Use your agent and Settings; everything
// technical is an Advanced section. The inline try card (slice 4) is the Try: it opens on Talk with the "Try it here" button.
const tabs = [['design', 'Talk to Brain'], ['use', 'Use your agent'], ['conversations', 'User Chats'], ['settings', 'Settings']] as const;
/** Opens the try card on Talk when it is folded (it opens by itself when a try is on screen). */
async function openTry(page: Page) {
  const box = page.getByRole('textbox', { name: 'Message your agent' });
  if (await box.isVisible().catch(() => false)) return;
  await page.getByRole('button', { name: 'Try it here', exact: true }).click();
  await box.waitFor();
}

async function fixture(page: Page) {
  const writes: string[] = [];
  page.on('request', request => { if (request.method() !== 'GET') writes.push(request.url()); });
  await page.route('**/api/home', route => route.fulfill({ json: { agents: [
    { workspace_id: wid, name: 'Returns helper', status: 'draft', version: null, spend: null },
  ] } }));
  await page.route('**/api/workspaces', route => route.fulfill({ json: { workspaces: [
    { workspace_id: wid, client_agent_id: 'agent-old' },
  ] } }));
  await page.route('**/api/inbox', route => route.fulfill({ json: { count: 0, approvals: [], questions: [] } }));
  // 05.55/05.27: the per-agent feedback switch is on the Try & runs pane in both views; its read is answered like the rest.
  await page.route(url => url.pathname === '/api/feedback/settings', route => route.fulfill({ json: { deployment: true, effective: true } }));
  await page.route('**/api/workspaces/*/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (isPageChoice(path)) return route.fulfill(NO_SITE_MAP);
    const extra = extraWorkspaceJson(path, wid);
    if (extra !== undefined) return route.fulfill({ json: extra });
    return route.fulfill({ json: path.endsWith('/brain/transcript') ? {
      session_id: `brain:${wid}`, latest_run_id: null,
      messages: [{ role: 'assistant', parts: [{ id: 'saved-message', kind: 'text', text: 'The same saved design conversation.' }] }],
    } : path.endsWith('/mode') ? { session_id: `brain:${wid}`, selected_mode: 'chat', updated_at: null }
      : path.endsWith('/status') ? { workspace_id: wid, client_agent_id: 'agent-old', name: 'Returns helper' }   // a saved agent: Talk shows the try card (slice 4)
      : path.endsWith('/composition') ? { report: { ok: false, refusals: [], composition: null, validation: null } }
      : path.endsWith('/files/design/proposed-spec.json') ? { content: '' }
      : path.endsWith('/quality') ? { report: null, coverage: { untested_tiles: [], untested_evidence_settings: null } }
      : path.endsWith('/quality/starters') ? { questions: [] }
      : path.endsWith('/conversations') ? { items: [], next_cursor: null, live: { state: 'unavailable', reason: 'not_live', message: 'This agent is not live.' }, test: { state: 'ok' } }
      // The Knowledge, Tools and Versions tabs read these lists from /api/workspaces/{id}/... (not /v1).
      : { workspace_id: wid, client_agent_id: null, tools: [], secrets: [], diffs: [], feedback: [], golden_set: null, reports: [] } });
  });
  await page.route('**/v1/**', route => route.fulfill({ json: {
    tools: [], secrets: [], diffs: [], choices: [], content: '', pending: [], agents: [], workspaces: [],
  } }));
  return writes;
}

test('T05.25a Agent destinations survive reload and old addresses resolve to where their content went', async ({ page }, info) => {
  const writes = await fixture(page);
  for (const [key, label] of tabs) {
    await page.goto(`/workspaces/${wid}/agent/${key}`);
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      const crumb = page.getByRole('navigation', { name: 'Breadcrumb', exact: true });
      await expect(crumb).toContainText('Agents');
      await expect(crumb.getByRole('link', { name: 'Returns helper', exact: true })).toBeVisible();
      await expect(crumb.locator('[aria-current="page"]')).toHaveText(label);
      await expect(page.getByRole('navigation', { name: 'Agent tabs' }).getByRole('link', { name: label, exact: true })).toHaveAttribute('aria-current', 'page');
      expect(await page.locator('body').innerText()).not.toContain(wid);
      // REVIEW.md Phase A review 5: the chosen tab has a 2 px brand bar at its block end; the others keep an invisible one (no jump).
      const bars = await page.locator('.agent-tabs a').evaluateAll(nodes => {
        const probe = document.createElement('i'); probe.style.color = 'var(--primary)'; document.body.append(probe);
        const acc = getComputedStyle(probe).color; probe.remove();
        return { acc, tabs: nodes.map(node => { const style = getComputedStyle(node);
          return { current: node.getAttribute('aria-current') === 'page', width: style.borderBottomWidth, color: style.borderBottomColor }; }) };
      });
      expect(bars.tabs.filter(tab => tab.current)).toEqual([{ current: true, width: '2px', color: bars.acc }]);
      for (const tab of bars.tabs.filter(item => !item.current)) expect(tab.width).toBe('2px');
      for (const tab of bars.tabs.filter(item => !item.current)) expect(tab.color).not.toBe(bars.acc);
    }
  }
  for (const [old, now] of [['studio', 'design'], ['try', 'try'], ['operate', 'settings'],
    ['operate/documents', 'settings'], ['operate/connections', 'settings'], ['operate/tools', 'advanced/tools'],
    ['operate/evaluation', 'advanced/tests'], ['operate/improve', 'advanced/tests'], ['operate/changes', 'settings']]) {
    await page.goto(`/workspaces/${wid}/${old}`);
    await expect(page).toHaveURL(new RegExp(`/agent/${now}$`));
  }
  await page.goto('/agents/agent-old');
  await expect(page).toHaveURL(new RegExp(`/workspaces/${wid}/agent/try$`));
  await openAgentTab(page, 'Talk');
  await page.screenshot({ path: info.outputPath('agent-design-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => document.documentElement.dir = 'rtl');
  await openAgentTab(page, 'Settings');
  await page.getByRole('button', { name: 'Ask the brain', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Message your designer' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('agent-settings-phone-rtl-reduced.png'), fullPage: true });
  expect(writes).toEqual([]);
});

for (const destination of ['conversations', 'home'] as const) test(`T05.25 Ask typed answers preserve current ${destination} navigation and independent run cursors`, async ({ page }) => {
  await fixture(page);
  const output = { questions: [{ question: 'Which inbox?', choices: ['Support', 'Sales'], multi_select: false }] };
  const result = { status: 'completed', partial: null, limit_reason: null, verification_status: 'not_requested',
    pending_approvals: [], unresolved_operations: [], usage: { settled: { amount: 0, currency: 'USD' }, held: { amount: 0, currency: 'USD' } } };
  await page.route('**/api/workspaces/*/brain/runs/question-turn', route => route.fulfill({ json: { ...result, run_id: 'question-turn', output } }));
  await page.route('**/api/runs/question-turn', route => route.fulfill({ json: { ...result, run_id: 'question-turn', output } }));
  await page.route('**/api/runs/question-turn/question-context', route => route.fulfill({ json: {
    run_id: 'question-turn', session_id: `brain:${wid}`, mode: 'chat', output, answerable: true, continuation_run_id: null,
  } }));
  let release: (() => void) | undefined;
  await page.route('**/api/sessions/**/runs', async route => {
    await new Promise<void>(resolve => { release = resolve; });
    return route.fulfill({ status: 202, json: { run_id: 'continued-brain' } });
  });
  await page.route('**/api/workspaces/*/brain/runs/continued-brain', route => route.fulfill({ json: {
    ...result, run_id: 'continued-brain', output: 'The brain continued independently.',
  } }));
  await page.goto(`/workspaces/${wid}/agent/settings?brain_run=question-turn&try_run=agent-turn`);
  await page.getByRole('button', { name: 'Ask the brain', exact: true }).click();
  await page.getByRole('button', { name: 'Support (Recommended)', exact: true }).click();
  await expect.poll(() => Boolean(release)).toBe(true);
  if (destination === 'home') {
    await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Ask Brain', exact: true }).click();
    const staleNavigation = page.waitForURL(/\/agent\/settings/, { timeout: 1000 }).then(() => true, () => false);
    release!();
    expect(await staleNavigation).toBe(false);
    await expect(page).toHaveURL('/');
    return;
  }
  await openAgentTab(page, 'Conversations');
  release!();
  await expect(page.getByText('The brain continued independently.', { exact: true })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(`/workspaces/${wid}/agent/conversations`);
  expect(new URL(page.url()).searchParams.get('brain_run')).toBe('continued-brain');
  expect(new URL(page.url()).searchParams.get('try_run')).toBe('agent-turn');
});

type AdmissionWindow = Window & {
  pendingAdmissions: Record<string, () => void>;
  admissionPosts: { kind: string; body: Record<string, unknown> }[];
};

for (const brainReply of ['ordinary', 'question'] as const) for (const first of ['brain', 'agent'] as const)
test(`T05.25 same-turn ${brainReply} brain and ordinary Try ACKs merge with ${first} first`, async ({ page }) => {
  await fixture(page);
  await page.route('**/api/workspaces/*/status', route => route.fulfill({ json: { workspace_id: wid, client_agent_id: 'built-agent' } }));
  const result = { status: 'completed', partial: null, limit_reason: null, verification_status: 'not_requested',
    pending_approvals: [], unresolved_operations: [], usage: { settled: { amount: 0, currency: 'USD' }, held: { amount: 0, currency: 'USD' } } };
  const output = { questions: [{ question: 'Which inbox?', choices: ['Support', 'Sales'], multi_select: false }] };
  await page.route('**/api/workspaces/*/brain/runs/question-source', route => route.fulfill({ json: { ...result, run_id: 'question-source', output } }));
  await page.route('**/api/runs/question-source', route => route.fulfill({ json: { ...result, run_id: 'question-source', output } }));
  await page.route('**/api/runs/question-source/question-context', route => route.fulfill({ json: {
    run_id: 'question-source', session_id: `brain:${wid}`, mode: 'chat', output, answerable: true, continuation_run_id: null,
  } }));
  for (const kind of ['brain', 'agent']) await page.route(`**/api/workspaces/*/${kind}/runs/${kind}-admitted`, route => route.fulfill({ json: {
    ...result, run_id: `${kind}-admitted`, output: `The same-turn saved ${kind} answer.`,
  } }));
  // Route.fulfill can introduce separate browser tasks. Resolve the two real
  // client fetch promises in one evaluate task to exercise the pre-render race.
  await page.addInitScript(() => {
    const target = window as AdmissionWindow;
    target.pendingAdmissions = {};
    target.admissionPosts = [];
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const path = new URL(typeof input === 'string' ? input : input instanceof Request ? input.url : String(input), location.href).pathname;
      if (init?.method === 'POST' && (path.startsWith('/api/sessions/') || path.endsWith('/agent/runs'))) {
        const kind = path.startsWith('/api/sessions/') ? 'brain' : 'agent';
        target.admissionPosts.push({ kind, body: JSON.parse(init.body as string) });
        return new Promise<Response>(resolve => { target.pendingAdmissions[kind] = () => resolve(new Response(
          JSON.stringify({ run_id: `${kind}-admitted` }), { status: 202, headers: { 'Content-Type': 'application/json' } },
        )); });
      }
      return realFetch(input, init);
    };
  });
  // slice 4 and 5: the designer's box and the inline try are both on Talk
  await page.goto(`/workspaces/${wid}/agent/design?context=keep-me${brainReply === 'question' ? '&brain_run=question-source' : ''}#conversation`);
  await openTry(page);
  if (brainReply === 'question') await page.getByRole('button', { name: 'Support (Recommended)', exact: true }).click();
  else {
    const box = page.getByRole('textbox', { name: 'Message your designer' });
    await box.fill('Original brain request.');
    await box.press('Enter');
  }
  await expect.poll(() => page.evaluate(() => Boolean((window as AdmissionWindow).pendingAdmissions.brain))).toBe(true);
  const agentBox = page.getByRole('textbox', { name: 'Message your agent' });
  await agentBox.fill('Original agent request.');
  await agentBox.press('Enter');
  await expect.poll(() => page.evaluate(() => Boolean((window as AdmissionWindow).pendingAdmissions.agent))).toBe(true);
  await page.evaluate(firstKind => {
    const releases = (window as AdmissionWindow).pendingAdmissions;
    releases[firstKind]();
    releases[firstKind === 'brain' ? 'agent' : 'brain']();
  }, first);
  await expect.poll(() => new URL(page.url()).searchParams.get('try_run')).toBe('agent-admitted');
  await expect.poll(() => new URL(page.url()).searchParams.get('brain_run')).toBe('brain-admitted');
  const url = new URL(page.url());
  expect(url.pathname).toBe(`/workspaces/${wid}/agent/design`);
  expect(url.searchParams.get('context')).toBe('keep-me');
  expect(url.hash).toBe('#conversation');
  if (brainReply === 'question') expect(await page.evaluate(() => history.state.usr.questionReply)).toBe('Support');
  await expect(page.getByText('The same-turn saved agent answer.', { exact: true })).toBeVisible();
  await expect(page.getByText('The same-turn saved brain answer.', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as AdmissionWindow).admissionPosts)).toEqual([
    { kind: 'brain', body: brainReply === 'question' ? { input: 'Support', request_key: 'question:question-source', mode: 'chat' }
      : { input: 'Original brain request.', request_key: expect.any(String) } },
    { kind: 'agent', body: { input: 'Original agent request.', request_key: expect.any(String) } },
  ]);
});

for (const delayed of ['design', 'try'] as const) test(`T05.25 delayed ${delayed} ACK preserves the newer opposite cursor and saved answer`, async ({ page }) => {
  await fixture(page);
  await page.route('**/api/workspaces/*/status', route => route.fulfill({ json: { workspace_id: wid, client_agent_id: 'built-agent' } }));
  const result = { status: 'completed', partial: null, limit_reason: null, verification_status: 'not_requested',
    pending_approvals: [], unresolved_operations: [], usage: { settled: { amount: 0, currency: 'USD' }, held: { amount: 0, currency: 'USD' } } };
  const posts: { tab: string; body: Record<string, unknown> }[] = [];
  let release: (() => void) | undefined;
  for (const [tab, endpoint, kind] of [
    ['design', '**/api/sessions/**/runs', 'brain'], ['try', '**/api/workspaces/*/agent/runs', 'agent'],
  ] as const) {
    await page.route(endpoint, async route => {
      posts.push({ tab, body: route.request().postDataJSON() });
      if (tab === delayed) await new Promise<void>(resolve => { release = resolve; });
      return route.fulfill({ status: 202, json: { run_id: `${tab}-admitted` } });
    });
    await page.route(`**/api/workspaces/*/${kind}/runs/${tab}-admitted`, route => route.fulfill({ json: {
      ...result, run_id: `${tab}-admitted`, output: `The saved ${tab} answer.`,
    } }));
  }
  const foreground = delayed === 'design' ? 'try' : 'design';
  // slice 4 and 5: the designer's box and the inline try are both on Talk, each with its own cursor
  await page.goto(`/workspaces/${wid}/agent/design?context=keep-me#conversation`);
  await openTry(page);
  const box = (tab: string) => page.getByRole('textbox', { name: tab === 'design' ? 'Message your designer' : 'Message your agent' });
  for (const tab of [delayed, foreground]) {
    await box(tab).fill(`Original ${tab} request.`);
    await box(tab).press('Enter');
    if (tab === delayed) await expect.poll(() => Boolean(release)).toBe(true);
  }
  await expect(page.getByText(`The saved ${foreground} answer.`, { exact: true })).toBeVisible();
  const acknowledged = page.waitForResponse(response => response.request().method() === 'POST'
    && response.request().postDataJSON()?.input === `Original ${delayed} request.`);
  release!();
  await acknowledged;
  await expect.poll(() => new URL(page.url()).searchParams.get(delayed === 'design' ? 'brain_run' : 'try_run')).toBe(`${delayed}-admitted`);
  const url = new URL(page.url());
  expect(url.pathname).toBe(`/workspaces/${wid}/agent/design`);
  expect(url.searchParams.get('brain_run')).toBe('design-admitted');
  expect(url.searchParams.get('try_run')).toBe('try-admitted');
  expect(url.searchParams.get('context')).toBe('keep-me');
  await expect(page.getByText(`The saved ${foreground} answer.`, { exact: true })).toBeVisible();
  expect(posts).toEqual([delayed, foreground].map(tab => ({ tab, body: {
    input: `Original ${tab} request.`, request_key: expect.any(String),
  } })));
  expect(new Set(posts.map(post => post.body.request_key)).size).toBe(2);
  await page.reload();
  await expect(page.getByText('The saved design answer.', { exact: true })).toBeVisible();
  await expect(page.getByText('The saved try answer.', { exact: true })).toBeVisible();   // the try card opens by itself for its run
  expect(posts).toHaveLength(2);
});

for (const [tab, composer, endpoint] of [
  ['design', 'Message your designer', '**/api/sessions/**/runs'],
  ['try', 'Message your agent', '**/api/workspaces/*/agent/runs'],
] as const) test(`T05.25 delayed ordinary ${tab} ACK never reopens a departed Agent page`, async ({ page }) => {
  await fixture(page);
  await page.route('**/api/workspaces/*/status', route => route.fulfill({ json: { workspace_id: wid, client_agent_id: 'built-agent' } }));
  let release: (() => void) | undefined;
  await page.route(endpoint, async route => {
    await new Promise<void>(resolve => { release = resolve; });
    return route.fulfill({ status: 202, json: { run_id: 'departed-admission' } });
  });
  await page.goto(`/workspaces/${wid}/agent/design`);
  if (tab === 'try') await openTry(page);
  await page.getByRole('textbox', { name: composer }).fill('Keep the destination I choose next.');
  await page.getByRole('textbox', { name: composer }).press('Enter');
  await expect.poll(() => Boolean(release)).toBe(true);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Ask Brain', exact: true }).click();
  await expect(page).toHaveURL('/');
  const acknowledged = page.waitForResponse(response => response.request().method() === 'POST'
    && response.request().postDataJSON()?.input === 'Keep the destination I choose next.');
  const reopened = page.waitForURL(/\/agent\//, { timeout: 1000 }).then(() => true, () => false);
  release!();
  await acknowledged;
  expect(await reopened).toBe(false);
  await expect(page).toHaveURL('/');
});

for (const [tab, composer, endpoint, parameter] of [
  ['design', 'Message your designer', '**/api/sessions/**/runs', 'brain_run'],
  ['try', 'Message your agent', '**/api/workspaces/*/agent/runs', 'try_run'],
] as const) test(`T05.25 late ${tab} admission keeps the tab the person selected`, async ({ page }) => {
  await fixture(page);
  await page.route('**/api/workspaces/*/status', route => route.fulfill({ json: { workspace_id: wid, client_agent_id: 'built-agent' } }));
  let release: (() => void) | undefined;
  await page.route(endpoint, async route => {
    await new Promise<void>(resolve => { release = resolve; });
    return route.fulfill({ status: 202, json: { run_id: 'late-admission' } });
  });
  await page.goto(`/workspaces/${wid}/agent/design`);
  if (tab === 'try') await openTry(page);
  await page.getByRole('textbox', { name: composer }).fill('Keep the selected tab while admission is pending.');
  await page.getByRole('textbox', { name: composer }).press('Enter');
  await expect.poll(() => Boolean(release)).toBe(true);
  await openAgentTab(page, 'Conversations');
  release!();
  await expect.poll(() => new URL(page.url()).searchParams.get(parameter)).toBe('late-admission');
  expect(new URL(page.url()).pathname).toBe(`/workspaces/${wid}/agent/conversations`);
});

test('T05.25 Try starter fills an editable message without admitting a run and preserves that draft across tabs', async ({ page }) => {
  const writes = await fixture(page);
  await page.route('**/api/workspaces/*/status', route => route.fulfill({ json: { workspace_id: wid, client_agent_id: 'agent-built' } }));
  await page.goto(`/workspaces/${wid}/agent/design`);
  await openTry(page);
  await page.getByRole('button', { name: 'What can you help me with?', exact: true }).click();
  const box = page.getByRole('textbox', { name: 'Message your agent' });
  await expect(box).toHaveValue('What can you help me with?');
  await box.fill('An edited question for later');
  await openAgentTab(page, 'Settings');
  await openAgentTab(page, 'Talk');
  await expect(box).toHaveValue('An edited question for later');
  expect(writes).toEqual([]);
});

test('T05.25 restored version confirmation hides internal agent and evidence identifiers', async ({ page }) => {
  await fixture(page);
  await page.route('**/api/workspaces/*/spec/current', route => route.fulfill({ json: { version: 2, resolved: { enabled_cards: [] } } }));
  await page.route('**/api/workspaces/*/spec-diffs', route => route.fulfill({ json: { diffs: ['v1-v2'] } }));
  await page.route('**/api/workspaces/*/spec-diffs/v1-v2', route => route.fulfill({ json: {
    from: 1, to: 2, cards: { added: [], removed: [] }, dials: { changed: [] }, system_prompt_changed: false,
    evidence: { driven_by: 'confirmation-private-id' },
  } }));
  await page.route('**/api/workspaces/*/spec/rollback', route => route.fulfill({ json: {
    rolled_back_to: 1, agent_id: 'agent-private-id', superseded_agent_id: 'old-private-id', not_restored: [],
  } }));
  await page.goto(`/workspaces/${wid}/agent/versions`);
  await page.getByRole('button', { name: /Return to v1/ }).click();
  // REVIEW.md Phase A review 7: the confirm step keeps a warning look (the danger variant), not the primary fill.
  await expect(page.getByRole('button', { name: /Confirm.*restart the live agent from v1/ })).toHaveClass(/ui-button--danger/);
  await page.getByRole('button', { name: /Confirm.*restart the live agent from v1/ }).click();
  await expect(page.getByText('v1 is live again', { exact: true })).toBeVisible();
  expect(await page.locator('body').innerText()).not.toMatch(/agent-private-id|old-private-id|confirmation-private-id/);
});

test('T05.60b the Versions tab shows why each change was made, read-only, without ids', async ({ page }) => {
  const writes = await fixture(page);
  const first = 'a'.repeat(64);
  const second = 'b'.repeat(64);
  await page.route('**/api/workspaces/*/spec/current', route => route.fulfill({ json: { version: 3, resolved: { enabled_cards: [] } } }));
  await page.route('**/api/workspaces/*/improvement/history', route => route.fulfill({ json: { versions: [
    { version: 2, keeps: null, lost: [], changes: [
      { part: 'prompt', what: 'instructions rewritten', why: 'The delivery answer ran to three paragraphs.', basis: 'case', case: first,
        case_name: 'How long does delivery take?', evidence: null, result: 'passed' }] },
    { version: 3, keeps: ['How long does delivery take?'], lost: [], changes: [
      { part: 'guardrail', what: 'model_requests: unset -> 12', why: 'Long answers stopped at the request limit.', basis: 'case', case: second,
        case_name: null, evidence: null, result: null },
      { part: 'dial', what: 'budget_per_run: 0.1 -> 0.5', why: 'The owner wants room for longer answers.', basis: 'client', case: null,
        case_name: null, evidence: 'about fifty cents a chat', result: null }] },
    { version: null, keeps: null, lost: [], changes: [
      { part: 'prompt', what: 'instructions rewritten', why: 'Dates were stated without a source.', basis: 'case', case: second,
        case_name: 'Can you guarantee it arrives Friday?', evidence: null, result: null }] },
  ] } }));
  await page.goto(`/workspaces/${wid}/agent/versions`);
  const group = page.locator('#improvement-history');
  await expect(group.getByText('Why each change was made', { exact: true })).toBeVisible();
  const blocks = group.getByTestId('why-version');
  await expect(blocks).toHaveCount(3);
  await expect(blocks.nth(0)).toContainText('Version 2');
  await expect(blocks.nth(0)).toContainText('The delivery answer ran to three paragraphs.');
  await expect(blocks.nth(0)).toContainText('Fixes the test question: How long does delivery take?');
  await expect(blocks.nth(0)).toContainText('now passes');
  await expect(blocks.nth(1)).toContainText('Fixes a test question that failed');
  await expect(blocks.nth(1)).toContainText('You asked: about fifty cents a chat');
  await expect(blocks.nth(1)).toContainText('Keeps 1 of 1 earlier fixes passing.');
  await expect(blocks.nth(2)).toContainText('Not built yet');
  await expect(blocks.nth(2)).toContainText('Can you guarantee it arrives Friday?');
  // read-only: no control inside the group, no write, and no raw case id anywhere in the page
  await expect(group.getByRole('button')).toHaveCount(0);
  await expect(group.getByRole('textbox')).toHaveCount(0);
  expect(writes).toEqual([]);
  expect(await page.locator('body').innerText()).not.toMatch(new RegExp(`${first}|${second}|case:`));
});

test('P99 the Versions tab keeps a long "You asked" line whole: held to four lines with Show more, never cut mid-word', async ({ page }) => {
  await fixture(page);
  // 200 characters, the most the history stores for the client's words; a 320 px phone holds the line to more than four lines.
  const words = 'Keep every answer under three short paragraphs, and when a guest asks about a refund, say the policy and the number of working days in plain words, and never give a date we have not confirmed.';
  await page.setViewportSize({ width: 320, height: 800 });
  await page.route('**/api/workspaces/*/spec/current', route => route.fulfill({ json: { version: 2, resolved: { enabled_cards: [] } } }));
  await page.route('**/api/workspaces/*/improvement/history', route => route.fulfill({ json: { versions: [
    { version: 2, keeps: null, lost: [], changes: [
      { part: 'dial', what: 'budget_per_run: 0.1 -> 0.5', why: 'The owner wants room for longer answers.', basis: 'client', case: null,
        case_name: null, evidence: words, result: null }] },
  ] } }));
  await page.goto(`/workspaces/${wid}/agent/versions`);
  const group = page.locator('#improvement-history');
  const line = group.getByTestId('why-change').first().locator('.spec-clamp');
  await expect(line).toContainText(`You asked: ${words}`);        // the whole line is in the page, not cut at 131 characters
  const more = group.getByRole('button', { name: 'Show more', exact: true });
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  expect(await line.evaluate(el => el.scrollHeight > el.clientHeight), 'the line is longer than the clamp, so it is held').toBe(true);
  await more.click();
  await expect(group.getByRole('button', { name: 'Show less', exact: true })).toHaveAttribute('aria-expanded', 'true');
  expect(await line.evaluate(el => el.scrollHeight <= el.clientHeight + 1), 'open, nothing is hidden').toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll at a phone width').toBe(true);
});

test('T05.25b Ask the brain shares the Design draft and uncertain retry, remembers each agent pane, and never appears on Home or Admin', async ({ page }) => {
  await fixture(page);
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  await page.route('**/api/sessions/**/runs', route => {
    posts.push({ path: decodeURIComponent(new URL(route.request().url()).pathname), body: route.request().postDataJSON() });
    if (posts.length === 1) return route.abort('failed');
    return route.fulfill({ status: 202, json: { run_id: 'shared-turn' } });
  });
  await page.route('**/api/sessions/*/attachments', route => route.fulfill({ status: 201, json: [
    { artifact_ref: 'a'.repeat(32), name: 'design-notes.txt', tokens: 12 },
  ] }));
  await page.route('**/api/workspaces/*/brain/runs/shared-turn', route => route.fulfill({ json: {
    run_id: 'shared-turn', status: 'completed', output: 'A shared saved answer.', partial: null, limit_reason: null,
    verification_status: 'not_requested', pending_approvals: [], unresolved_operations: [],
    usage: { settled: { amount: 0, currency: 'USD' }, held: { amount: 0, currency: 'USD' } },
  } }));
  await page.goto(`/workspaces/${wid}/agent/tools`);
  const ask = page.getByRole('button', { name: 'Ask the brain', exact: true });
  const box = page.getByRole('textbox', { name: 'Message your designer' });
  const nav = page.getByRole('navigation', { name: 'Agent tabs' });
  await expect(ask).toHaveAttribute('aria-expanded', 'false');
  await expect(box).toHaveCount(0);
  await openAgentTab(page, 'Agent');
  await expect(page.getByText('The same saved design conversation.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Attach files', exact: true })).toBeEnabled();
  await page.getByRole('complementary', { name: 'Design conversation' }).getByLabel('Choose attachment files').setInputFiles({
    name: 'design-notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Keep my notes across tabs.'),
  });
  await expect(page.getByRole('button', { name: 'Remove design-notes.txt' })).toBeVisible();
  await box.fill('My unsent design draft');
  await openAgentTab(page, 'Tools');
  await ask.click();
  await expect(box).toHaveValue('My unsent design draft');
  await expect(page.getByRole('button', { name: 'Remove design-notes.txt' })).toBeVisible();
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('Your message was not confirmed', { exact: true })).toBeVisible();
  await box.fill('My edited follow-up draft');
  await openAgentTab(page, 'Agent');
  await expect(box).toHaveValue('My edited follow-up draft');
  await page.getByRole('button', { name: 'Retry sending', exact: true }).click();
  await expect(page.getByText('A shared saved answer.', { exact: true })).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
  expect(posts[0]).toEqual({ path: `/api/sessions/brain:${wid}/runs`, body: {
    input: 'My unsent design draft', request_key: expect.any(String), attachment_refs: ['a'.repeat(32)],
  } });
  await openAgentTab(page, 'Tools');
  // spec 05.25 (product-ux.md): on a desktop the pane is remembered per agent in browser storage, so it is still open on another tab.
  await expect(ask).toHaveAttribute('aria-expanded', 'true');
  await expect(box).toHaveValue('My edited follow-up draft');
  await ask.click();
  await ask.click();
  await expect(box).toHaveValue('My edited follow-up draft');
  await page.reload();
  await expect(ask).toHaveAttribute('aria-expanded', 'true');
  await ask.click();
  await page.reload();
  await expect(ask).toHaveAttribute('aria-expanded', 'false');
  await page.goto('/workspaces/ws_abcdef123456/agent/tools');
  await expect(ask).toHaveAttribute('aria-expanded', 'false');
  // T05.25b: Home and Admin have no brain pane. Since BF.6 Home is the brain's own page and its composer's submit is also named
  // "Ask the brain" (brain-first-studio §3.1), so the pane's toggle is found by the pane it controls, not by its name.
  const paneToggle = page.locator('button[aria-controls="agent-brain-pane"]');
  for (const path of ['/', '/admin']) {
    await page.goto(path);
    await expect(page.locator('main')).toBeVisible();
    await expect(paneToggle).toHaveCount(0);
    await expect(page.locator('#agent-brain-pane')).toHaveCount(0);
    await expect(box).toHaveCount(0);
  }
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Talk to your designer', exact: true }).getByRole('button', { name: 'Ask the brain', exact: true }),   // slice 7: the box's name
    'the Ask the brain on Home is the Home composer\'s submit').toHaveAttribute('type', 'submit');
  expect(posts).toHaveLength(2);
});

// Design review v3, new look: the agent's header (its tile, then the title) and the first tab's label start on one left edge; the Try
// column is as wide as the other tabs' content (64 rem), so switching tabs does not move the column.
test('the agent header and the first tab label share one start edge, and the Try page is as wide as the other tabs', async ({ page }) => {
  await fixture(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/workspaces/${wid}/agent/conversations`);
  const title = page.getByRole('heading', { level: 1, name: 'Returns helper' });
  await expect(title).toBeVisible();
  const edges = await page.evaluate(() => {
    const left = (node: Element | null) => node ? node.getBoundingClientRect().left : NaN;
    const firstTab = document.querySelector('.agent-tabs a')!;
    const textLeft = Array.from(firstTab.childNodes).map(child => { const range = document.createRange(); range.selectNodeContents(child); return range.getBoundingClientRect().left; })
      .filter(value => value > 0)[0] ?? left(firstTab);
    return { title: left(document.querySelector('.agent-page-identity')), tabText: textLeft };
  });
  expect(Math.abs(edges.title - edges.tabText), JSON.stringify(edges)).toBeLessThanOrEqual(1);
  await page.goto(`/workspaces/${wid}/agent/try`);
  await expect(page.locator('.native-console-scroll > *').first()).toBeVisible();
  const widths = await page.locator('.native-console-scroll > *').first().evaluate(element => element.getBoundingClientRect().width);
  expect(widths).toBeGreaterThan(47.5 * 16 + 20);
  expect(widths).toBeLessThanOrEqual(64 * 16);
});

// Design review v3: on the Try page "Ask the brain" sits in the section's header row, at the end, level with the "Try & runs" title.
test('the Try page puts Ask the brain at the end of the title row', async ({ page }) => {
  await fixture(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/workspaces/${wid}/agent/try`);
  const title = page.locator('.agent-try-intro h2').first();
  const ask = page.locator('.agent-try-intro').getByRole('button', { name: 'Ask the brain', exact: true });
  await expect(title).toBeVisible();
  await expect(ask).toBeVisible();
  const [t, a, intro] = await Promise.all([title.boundingBox(), ask.boundingBox(), page.locator('.agent-try-intro').boundingBox()]);
  expect(Math.abs((a!.y + a!.height / 2) - (t!.y + t!.height / 2)), 'level with the title').toBeLessThan(t!.height);
  expect(a!.x, 'after the title').toBeGreaterThan(t!.x + t!.width);
  expect(Math.abs((a!.x + a!.width) - (intro!.x + intro!.width - 0)), 'at the end of the section').toBeLessThanOrEqual(1);
});

// Design review v3: the designer's message box (inside the aura) has no resize handle and grows with its text.
test('the design message box has no resize handle and grows with its text, up to a limit', async ({ page }) => {
  await fixture(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/workspaces/${wid}/agent/design`);
  const box = page.locator('.studio-composer-input').first();
  await expect(box).toBeVisible();
  const height = () => box.evaluate(element => element.getBoundingClientRect().height);
  expect(await box.evaluate(element => getComputedStyle(element).resize)).toBe('none');
  await box.fill('One line');
  const short = await height();
  await box.fill(Array.from({ length: 6 }, (_, index) => `line ${index}`).join('\n'));
  expect(await height(), 'grows with its text').toBeGreaterThan(short + 40);
  await box.fill(Array.from({ length: 120 }, (_, index) => `line ${index}`).join('\n'));
  expect(await height(), 'stops growing at its limit').toBeLessThanOrEqual(12 * 16 + 1);
});

// Ratchet (release gate 2026-10-29): the host is the authority. A first-visit signal (no token, no session) may only change how an
// actual 401 is worded; it must never hide or replace what the host served with 200. Here the session read cannot be answered at all
// (refused, 503), nothing is signed in, and every other read answers 200: the agent page, its tabs and the composers still render, and
// no welcome or sign-in notice stands in for them.
for (const [name, answer] of [['refused', (route: import('@playwright/test').Route) => route.abort('connectionrefused')],
  ['503', (route: import('@playwright/test').Route) => route.fulfill({ status: 503, json: { error: 'down' } })]] as const) {
  test(`a session read that fails (${name}) with no token never hides what the host served: the agent page and Home (also from /new) still render`, async ({ page }) => {
    await fixture(page);
    await page.route('**/api/auth/session', answer);
    await page.route('**/api/home/transcript', route => route.fulfill({ json: { session_id: 'home:fixture', latest_run_id: null, messages: [] } }));
    await page.goto(`/workspaces/${wid}/agent/design`);
    const crumb = page.getByRole('navigation', { name: 'Breadcrumb', exact: true });
    await expect(crumb.getByRole('link', { name: 'Returns helper', exact: true })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Agent tabs' })).toBeVisible();
    await expect(page.locator('.studio-composer-input').first()).toBeEnabled();
    const calm = async () => {   // on every page: no welcome and no sign-in notice stands in for served content
      await expect(page.getByRole('region', { name: 'Sign in', exact: true })).toHaveCount(0);
      await expect(page.locator('[role="alert"], .ui-error')).toHaveCount(0);
      await expect(page.getByText(/after you sign in|Sign in to/)).toHaveCount(0);
    };
    await calm();
    for (const path of ['/new', '/']) {
      await page.goto(path);
      await expect(page.getByRole('textbox').first()).toBeEnabled();
      await expect(page.getByRole('link', { name: 'Returns helper' }).first()).toBeVisible();   // the agent list the host served
      await calm();
    }
  });
}
