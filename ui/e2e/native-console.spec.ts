import { expect, test, type Page } from '@playwright/test';
import { switchView } from './view-as';
import { createServer, type ServerResponse } from 'node:http';

const workspace = 'ws_123456789abc';
const target = { workspace_id: workspace, client_agent_id: 'legacy-agent', name: 'Support assistant' };
const result = { run_id: 'native-run', status: 'completed', output: 'Your saved answer.', partial: null,
  limit_reason: null, verification_status: 'not_requested', pending_approvals: [], unresolved_operations: [],
  usage: { settled: { amount: 80, currency: 'USD' }, held: { amount: 0, currency: 'USD' } } };

async function shell(page: Page) {
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [], agents: [], workspaces: [], messages: [], choices: [], cost_usd: 0, turns: 0 } }));
  await page.route('**/api/workspaces/**/status', route => route.fulfill({ json: target }));
  // 05.55/05.27: the per-agent feedback switch is on the Try & runs pane in both views; its read is answered like the rest.
  await page.route(url => url.pathname === '/api/feedback/settings', route => route.fulfill({ json: { deployment: true, effective: true } }));
}

/** Real browser EventSource and real SSE bytes; JSON host responses are the
 * deterministic transport seam. No stubbed EventSource or custom SSE codec. */
async function stream(page: Page) {
  const connections: { url: URL; response: ServerResponse }[] = [];
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache',
      'access-control-allow-origin': 'http://127.0.0.1:5186' });
    response.write(': open\n\n');
    connections.push({ url: new URL(request.url!, 'http://fixture'), response });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  await page.route('**/api/runs/*/events?*', route => {
    const original = new URL(route.request().url());
    return route.continue({ url: `http://127.0.0.1:${address.port}${original.pathname}${original.search}` });
  });
  return {
    connections,
    async connected(count: number) { await expect.poll(() => connections.length).toBe(count); },
    emit(type: string, data: unknown, seq?: number) {
      const body = seq === undefined ? data : { schema_version: 1, event_id: `event-${seq}`, seq,
        type, run_id: 'native-run', payload: data };
      connections.at(-1)!.response.write(`${seq === undefined ? '' : `id: ${seq}\n`}event: ${type}\ndata: ${JSON.stringify(body)}\n\n`);
    },
    drop() { connections.at(-1)!.response.end(); },
    async close() { for (const item of connections) item.response.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}

test('the console mounts scoped native approvals and retains one acknowledged decision line', async ({ page }) => {
  await shell(page);
  let decided = false;
  const decisions: unknown[] = [];
  await page.route('**/api/workspaces/*/agent/runs/native-run', route => route.fulfill({ json: {
    ...result, status: 'waiting_approval', output: null, pending_approvals: decided ? [] : ['approval-a'],
  } }));
  const approval = { approval_id: 'approval-a', op_id: 'private-operation', digest: 'digest', tool_version: 'v1',
    requested_by: 'owner', reviewers: { roles: [], count: 1 }, decided_by: null, policy_revision: 1,
    expires_at: new Date(Date.now() + 60000).toISOString(), revision: 1, status: 'pending',
    run_id: 'native-run', tool: 'write_file', description: 'Update your help file', args: {},
    resource_key: 'private-resource', allow_for_session: false };
  await page.route('**/api/approvals?*', route => route.fulfill({ json: decided ? [] : [
    { ...approval, approval_id: 'other-approval', run_id: 'other-run', description: 'Other private action' },
    { ...approval, approval_id: 'unlisted-approval', description: 'Unlisted action from this run' }, approval,
  ] }));
  await page.route('**/api/approvals/approval-a', route => {
    decisions.push(route.request().postDataJSON()); decided = true;
    return route.fulfill({ json: { ...approval, status: 'approved', revision: 2, decided_by: 'owner' } });
  });
  const events = await stream(page);
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    await expect(page.getByRole('button', { name: 'Allow once', exact: true })).toBeVisible();
    await expect(page.getByText('Other private action', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Unlisted action from this run', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Allow for this session', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Allow once', exact: true }).dblclick();
    await expect(page.getByText('You allowed Update your help file once.', { exact: true })).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Allow once', exact: true })).toHaveCount(0);
    expect(decisions).toEqual([{ decision: 'approve', revision: 1 }]);
  } finally { await events.close(); }
});

test('request changes prefills the console draft only after acknowledgement and never starts work', async ({ page }) => {
  await shell(page);
  const approval = { approval_id: 'approval-changes', op_id: 'operation', digest: 'digest', tool_version: 'v1',
    requested_by: 'owner', reviewers: { roles: [], count: 1 }, decided_by: null, policy_revision: 1,
    expires_at: new Date(Date.now() + 60000).toISOString(), revision: 1, status: 'pending',
    run_id: 'native-run', tool: 'write_file', description: 'Update the policy', args: {},
    resource_key: 'resource', allow_for_session: false };
  await page.route('**/api/workspaces/*/agent/runs/native-run', route => route.fulfill({ json: {
    ...result, status: 'waiting_approval', output: null, pending_approvals: [approval.approval_id],
  } }));
  await page.route('**/api/approvals?*', route => route.fulfill({ json: [approval] }));
  let acknowledge: (() => void) | undefined;
  const writes: { path: string; body: unknown }[] = [];
  page.on('request', request => { if (request.method() === 'POST') writes.push({
    path: new URL(request.url()).pathname, body: request.postDataJSON(),
  }); });
  await page.route('**/api/approvals/approval-changes', async route => {
    await new Promise<void>(resolve => { acknowledge = resolve; });
    await route.fulfill({ json: { ...approval, revision: 2, status: 'superseded', decided_by: 'owner' } });
  });
  const events = await stream(page);
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    const composer = page.getByRole('textbox', { name: 'Message your agent', exact: true });
    await composer.fill('Existing draft');
    await page.getByRole('button', { name: 'Request changes', exact: true }).click();
    await page.getByRole('textbox', { name: 'Requested changes', exact: true }).fill('Use the approved policy');
    await page.getByRole('button', { name: 'Send change request', exact: true }).click();
    await expect.poll(() => typeof acknowledge).toBe('function');
    await expect(composer).toHaveValue('Existing draft');
    await expect(page.getByText('You requested changes to Update the policy.', { exact: true })).toHaveCount(0);
    acknowledge!();
    await expect(composer).toHaveValue('Use the approved policy');
    await expect(composer).toBeFocused();
    await expect(page.getByText('You requested changes to Update the policy.', { exact: true })).toHaveCount(1);
    expect(writes).toEqual([{ path: '/api/approvals/approval-changes', body: {
      decision: 'request_changes', revision: 1, note: 'Use the approved policy',
    } }]);
  } finally { acknowledge?.(); await events.close(); }
});

test('embedded questions preserve activity and answer through the trusted Chat continuation', async ({ page }) => {
  await shell(page);
  let terminal = false;
  const questionOutput = { questions: [{ question: 'Which format?', choices: ['A short report', 'A detailed report'], multi_select: false }] };
  const questionResult = () => ({ ...result, status: terminal ? 'completed' : 'running', output: terminal ? questionOutput : null });
  await page.route('**/api/workspaces/*/agent/runs/native-run', route => route.fulfill({ json: questionResult() }));
  await page.route('**/api/runs/native-run', route => route.fulfill({ json: questionResult() }));
  await page.route('**/api/runs/native-run/question-context', route => route.fulfill({ json: {
    run_id: 'native-run', session_id: `agent:${workspace}`, mode: 'chat', output: questionOutput, answerable: true,
  } }));
  const replies: { path: string; body: unknown }[] = [];
  await page.route('**/api/sessions/*/runs', route => {
    replies.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
    return route.fulfill({ status: 202, json: { run_id: 'question-next' } });
  });
  await page.route('**/api/workspaces/*/agent/runs/question-next', route => route.fulfill({ json: {
    ...result, run_id: 'question-next', output: 'Here is your short report.',
  } }));
  const events = await stream(page);
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    events.emit('tool.started', { tool_call_id: 'question-tool', tool: 'read_file', preview: 'A file' });
    // Owner request 2026-10-21: while the run works its steps are on show, present tense, no click needed.
    await expect(page.getByLabel('Tool activity').getByText('Reading help files', { exact: true })).toBeVisible();
    terminal = true;
    events.emit('run.completed', {}, 4);
    await expect(page.getByRole('button', { name: 'A short report (Recommended)', exact: true })).toBeVisible();
    await expect(page.getByText('Saved', { exact: true })).toHaveCount(1);
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    // The run is over, so the steps fold to "How it answered" under the answer; the closed step waits behind it until it is opened.
    // The turn completed, so the step whose end the page never saw says its outcome was not shown (never a done tick).
    await expect(page.getByLabel('Tool activity')).toHaveCount(0);
    await expect(page.getByLabel('Steps of this answer')).toHaveCount(0);
    await page.getByRole('button', { name: /^How it answered 1 step/ }).click();
    await expect(page.getByLabel('Steps of this answer')).toContainText('Outcome not shown');
    await page.getByRole('button', { name: 'A short report (Recommended)', exact: true }).dblclick();
    await expect(page).toHaveURL(new RegExp(`/workspaces/${workspace}/agent/try\\?try_run=question-next`));
    await expect(page.getByText('Here is your short report.', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Your message')).toContainText('A short report');
    expect(replies).toEqual([{ path: `/api/sessions/agent%3A${workspace}/runs`, body: {
      input: 'A short report', request_key: 'question:native-run', mode: 'chat',
    } }]);
  } finally { await events.close(); }
});

for (const scenario of ['approve', 'request_changes', 'auth_change', 'leave_run'] as const) test(
  scenario === 'auth_change' ? 'a retained approval ACK is discarded after principal changes'
    : scenario === 'leave_run' ? 'a retained approval ACK is discarded after leaving its run'
      : `a removed canonical approval retains its ${scenario} ACK owner`, async ({ page }) => {
  const decision = scenario === 'approve' ? 'approve' : 'request_changes';
  await shell(page);
  await page.addInitScript(() => localStorage.setItem('agentogami_token', 'owner-a'));
  const approval = { approval_id: 'approval-held', op_id: 'operation', digest: 'digest', tool_version: 'v1',
    requested_by: 'owner', reviewers: { roles: [], count: 1 }, decided_by: null, policy_revision: 1,
    expires_at: new Date(Date.now() + 60000).toISOString(), revision: 1, status: 'pending',
    run_id: 'native-run', tool: 'write_file', description: 'Update your policy', args: {},
    resource_key: 'resource', allow_for_session: false };
  let pending = true;
  let removedReads = 0;
  let releaseAck: (() => void) | undefined;
  const writes: { path: string; body: unknown }[] = [];
  page.on('request', request => { if (request.method() === 'POST') writes.push({
    path: new URL(request.url()).pathname, body: request.postDataJSON(),
  }); });
  await page.route('**/api/workspaces/*/agent/runs/native-run', route => {
    if (!pending) removedReads++;
    return route.fulfill({ json: { ...result, status: pending ? 'waiting_approval' : 'running',
      output: null, pending_approvals: pending ? [approval.approval_id] : [] } });
  });
  await page.route('**/api/approvals?*', route => route.fulfill({ json: pending ? [approval] : [] }));
  await page.route('**/api/approvals/approval-held', async route => {
    await new Promise<void>(resolve => { releaseAck = resolve; });
    await route.fulfill({ json: { ...approval, revision: 2, status: decision === 'approve' ? 'approved' : 'superseded' } });
  });
  const events = await stream(page);
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    const composer = page.getByRole('textbox', { name: 'Message your agent', exact: true });
    await composer.fill('My existing draft');
    await page.getByRole('button', { name: decision === 'approve' ? 'Allow once' : 'Request changes', exact: true }).click();
    if (decision === 'request_changes') {
      await page.getByRole('textbox', { name: 'Requested changes', exact: true }).fill('Use the current policy');
      await page.getByRole('button', { name: 'Send change request', exact: true }).click();
    }
    await expect.poll(() => typeof releaseAck).toBe('function');
    pending = false;
    events.emit('approval.decided', {}, 7);
    await expect.poll(() => removedReads).toBe(1);
    await expect(page.getByLabel('Run activity')).toContainText('Working'); // Canonical [] has rendered before ACK.
    await expect(page.getByRole('button', { name: 'Allow once', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Request changes', exact: true })).toHaveCount(0);
    const message = decision === 'approve' ? 'You allowed Update your policy once.' : 'You requested changes to Update your policy.';
    await expect(page.getByText(message, { exact: true })).toHaveCount(0);
    await expect(composer).toHaveValue('My existing draft');
    if (scenario === 'auth_change' || scenario === 'leave_run') {
      if (scenario === 'auth_change') {
        await page.getByRole('button', { name: 'User menu', exact: true }).click();
        await page.getByRole('button', { name: 'Sign in', exact: true }).click();
        await page.getByLabel('Token', { exact: true }).fill('owner-b');
        await page.getByRole('button', { name: 'Save token', exact: true }).click();
      } else {
        // Leaving the Agent page disposes this run context. Switching an agent
        // tab now deliberately preserves it (05.25).
        await page.getByRole('link', { name: 'Ask Brain', exact: true }).first().click();
        await expect(page).toHaveURL('/');
        await page.goBack();
      }
      await events.connected(2);
      await composer.fill('Draft in the current context');
      const oldResponse = page.waitForResponse('**/api/approvals/approval-held');
      releaseAck!();
      await (await oldResponse).finished();
      events.emit('delta', { kind: 'text', index: 0, text: 'Current context live update' });
      await expect(page.getByText('Current context live update', { exact: true })).toBeVisible();
      await expect(composer).toHaveValue('Draft in the current context');
      await expect(page.getByText(message, { exact: true })).toHaveCount(0);
      expect(writes).toHaveLength(1);
      return;
    }
    releaseAck!();
    await expect(page.getByText(message, { exact: true })).toHaveCount(1);
    await expect(composer).toHaveValue(decision === 'approve' ? 'My existing draft' : 'Use the current policy');
    if (decision === 'request_changes') await expect(composer).toBeFocused();
    expect(writes).toEqual([{ path: '/api/approvals/approval-held', body: {
      decision, revision: 1, ...(decision === 'request_changes' ? { note: 'Use the current policy' } : {}),
    } }]);
  } finally { releaseAck?.(); await events.close(); }
});

test('a double click on Send starts one run', async ({ page }) => {
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  const legacyPosts: string[] = [];
  await page.route('**/v1/**', route => {
    if (route.request().method() === 'POST') legacyPosts.push(route.request().url());
    return route.fulfill({ json: { pending: [], agents: [], workspaces: [], messages: [], choices: [], cost_usd: 0, turns: 0 } });
  });
  await page.route(/\/api\/(workspaces|runs)(?:\/|\?|$)/, route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST') {
      posts.push({ path, body: request.postDataJSON() });
      return route.fulfill({ status: 202, json: { run_id: 'native-run' } });
    }
    return route.fulfill({ json: path === '/api/workspaces' ? { workspaces: [target] }
      : path.endsWith('/status') ? target : result });
  });
  await page.goto('/agents/legacy-agent');
  await page.getByRole('textbox', { name: 'Message your agent', exact: true }).fill('When does my order ship?');
  await page.getByRole('button', { name: 'Send', exact: true }).dblclick();
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0].path).toBe(`/api/workspaces/${workspace}/agent/runs`);
  expect(posts[0].body.input).toBe('When does my order ship?');
  expect(posts[0].body.request_key).toEqual(expect.any(String));
  expect(legacyPosts).toEqual([]);
  await expect(page).toHaveURL(new RegExp(`/workspaces/${workspace}/agent/try\\?try_run=native-run`));
  await expect(page.getByText('Your saved answer.', { exact: true })).toBeVisible();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
});

test('a dropped stream reconnects once from its cursor, then Retry recovers the saved result', async ({ page }) => {
  await shell(page);
  let terminal = false;
  let release: (() => void) | undefined;
  let terminalReads = 0;
  await page.route('**/api/workspaces/*/agent/runs/native-run', async route => {
    if (terminal) { terminalReads++; await new Promise<void>(resolve => { release = resolve; }); }
    await route.fulfill({ json: terminal ? result : { ...result, status: 'running', output: null } });
  });
  const events = await stream(page);
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    events.emit('run.claimed', {}, 9);
    events.emit('delta', { kind: 'text', index: 0, text: 'An unfinished preview' });
    events.emit('tool.started', { tool_call_id: 'call-secret', tool: 'read_file', preview: 'private preview' });
    await expect(page.getByText('An unfinished preview', { exact: true })).toBeVisible();
    await expect(page.getByText('Saved', { exact: true })).toHaveCount(0);
    events.drop();
    await events.connected(2);
    expect(events.connections[1].url.searchParams.get('after_seq')).toBe('9');
    events.emit('run.claimed', {}, 9); // replay must not create duplicate activity
    events.drop();
    await expect(page.getByRole('heading', { name: 'Connection lost', exact: true })).toBeVisible();
    expect(events.connections).toHaveLength(2);
    await page.getByRole('button', { name: 'Retry connection', exact: true }).click();
    await events.connected(3);
    expect(events.connections[2].url.searchParams.get('after_seq')).toBe('9');
    terminal = true;
    events.emit('run.completed', {}, 12);
    await expect.poll(() => terminalReads).toBe(1);
    await expect(page.getByText('Saved', { exact: true })).toHaveCount(0);
    release!();
    await expect(page.getByText('Your saved answer.', { exact: true })).toBeVisible();
    await expect(page.getByText('An unfinished preview', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Saved', { exact: true })).toBeVisible();
    terminal = false; // reload's canonical response is immediately terminal
    await page.unroute('**/api/workspaces/*/agent/runs/native-run');
    await page.route('**/api/workspaces/*/agent/runs/native-run', route => route.fulfill({ json: result }));
    await page.reload();
    await expect(page.getByText('Saved', { exact: true })).toBeVisible();
    expect(events.connections).toHaveLength(3);
  } finally { await events.close(); }
});

test('live tool cards collapse, use friendly verbs, pause for approvals and close on gaps and terminal events', async ({ page }, info) => {
  await shell(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  let status = 'waiting_approval';
  await page.route('**/api/workspaces/*/agent/runs/native-run', route => route.fulfill({ json: { ...result, status, output: null } }));
  const events = await stream(page);
  try {
    await page.clock.install({ time: new Date('2026-10-15T00:00:00Z') });
    await page.addInitScript(() => {
      const interval = window.setInterval.bind(window);
      const observed = { starts: 0 };
      Object.assign(window, { __testActivityClock: observed });
      window.setInterval = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
        const id = interval(handler, delay, ...args);
        if (delay === 250) observed.starts++;
        return id;
      }) as typeof window.setInterval;
    });
    const activity = page.getByLabel('Run activity');
    const settle = async (expected: string) => expect.poll(async () => {
      await page.clock.runFor(1); // Flush the canonical query/render while time is paused.
      return activity.textContent();
    }).toContain(expected);
    const timerStarted = async (count: number) => expect.poll(async () => {
      await page.clock.runFor(1);
      return page.evaluate(() => (window as unknown as { __testActivityClock: { starts: number } }).__testActivityClock.starts);
    }).toBe(count);
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    events.emit('tool.started', { tool_call_id: 'call-private-id', tool: 'read_file', preview: 'Refund-policy.md, part 3 of 5' });
    events.emit('tool.started', { tool_call_id: 'call-private-id', tool: 'read_file', preview: 'Duplicate frame' });
    events.emit('tool.started', { tool_call_id: 'mcp-private-id', tool: 'mcp__secret_server__transfer', preview: 'private connection' });
    await expect(page.getByText('Reading help files · Working', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Tool activity')).toBeHidden();
    await expect(page.getByText('mcp__secret_server__transfer', { exact: true })).toHaveCount(0);
    await expect(page.getByText('private connection', { exact: true })).toHaveCount(0);
    await expect(page.getByText('call-private-id', { exact: true })).toHaveCount(0);
    await page.getByText('Reading help files · Working', { exact: true }).click();
    await expect(page.getByText('Reading help files', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Tool activity')).toBeVisible();
    await expect(page.getByLabel('Tool activity').getByText('Working', { exact: true })).toBeVisible();
    // Load naturally with no active interval, then establish its actual start
    // while the clock is paused. Tool DOM/server connection alone is too early.
    await page.clock.pauseAt(new Date('2026-10-15T00:01:00Z'));
    status = 'running';
    events.emit('run.claimed', {}, 1);
    await timerStarted(1);
    await page.clock.runFor(3000);
    await expect(page.getByLabel('Run activity')).toContainText('3s');
    status = 'waiting_approval';
    events.emit('approval.requested', {}, 2);
    await settle('Waiting for approval');
    const paused = await page.getByLabel('Run activity').textContent();
    await page.clock.fastForward(5000);
    await expect(page.getByLabel('Run activity')).toHaveText(paused!);
    // 05.27: technical activity follows Developer Inspector Mode (Advanced view).
    await switchView(page, 'advanced');
    await expect(page.getByText('mcp__secret_server__transfer', { exact: true })).toBeVisible();
    await expect(page.getByText('private connection', { exact: true })).toBeVisible();
    events.emit('delta', { kind: 'tool_args', tool_call_id: 'mcp-private-id', text: 'never-render-raw-arguments' });
    await expect(page.getByText('never-render-raw-arguments', { exact: true })).toHaveCount(0);
    for (const theme of ['light', 'dark']) {
      await page.locator('html').evaluate((element, value) => element.setAttribute('data-theme', value), theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath('native-console-phone-' + theme + '.png'), fullPage: true });
    }
    events.emit('tool.completed', { tool_call_id: 'call-private-id', tool: 'read_file', duration: 1.5, error: true, preview: 'Read failed' });
    await expect(page.getByLabel('Tool activity')).toContainText('Failed · 1s');
    events.emit('delta.gap', { dropped: 3 });
    await expect(page.getByLabel('Tool activity')).toContainText('Live update missed');
    status = 'running';
    events.emit('approval.decided', {}, 3);
    await timerStarted(2);
    await expect(page.getByLabel('Run activity')).toContainText('Working');
    await page.clock.runFor(2000);
    await expect(page.getByLabel('Run activity')).toContainText('5s');
    events.emit('tool.started', { tool_call_id: 'last', tool: 'read_file', preview: 'Next page' });
    status = 'cancelled';
    events.emit('run.cancelled', {}, 4);
    await expect.poll(async () => {
      await page.clock.runFor(1);
      return page.getByText('Stopped by you', { exact: true }).count();
    }).toBe(1);
    await expect(page.getByText('Stopped by you', { exact: true })).toBeVisible();
    // A turn with a failed or cut-off step keeps its steps in plain sight: "How it answered" starts open.
    await expect(page.getByLabel('Steps of this answer')).toBeVisible();
    await expect(page.getByLabel('Steps of this answer')).toContainText('Failed');
    await expect(page.getByLabel('Steps of this answer')).toContainText('Run ended');
    await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  } finally { await events.close(); }
});

test('an uncertain start retry reuses its exact message and key', async ({ page }) => {
  await shell(page);
  const posts: unknown[] = [];
  await page.route('**/api/workspaces/*/agent/runs', route => {
    posts.push(route.request().postDataJSON());
    return posts.length === 1 ? route.abort('failed') : route.fulfill({ status: 202, json: { run_id: 'native-run' } });
  });
  await page.route('**/api/workspaces/*/agent/runs/native-run', route => route.fulfill({ json: result }));
  await page.goto(`/workspaces/${workspace}/try`);
  await page.getByRole('textbox', { name: 'Message your agent', exact: true }).fill('Original exact message\nsecond line');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your message was not confirmed' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Message your agent', exact: true }).fill('A changed draft');
  await page.getByRole('button', { name: 'Retry sending', exact: true }).click();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
  expect(posts[0]).toMatchObject({ input: 'Original exact message\nsecond line' });
});

test('approval decision stays paused until authoritative resumed lifecycle reads running', async ({ page }) => {
  await shell(page);
  let status = 'running';
  const reads: string[] = [];
  await page.route('**/api/workspaces/*/agent/runs/native-run', route => {
    reads.push(status);
    return route.fulfill({ json: { ...result, status, output: null } });
  });
  const events = await stream(page);
  try {
    await page.clock.install();
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    const initialReads = reads.length;
    const activity = page.getByLabel('Run activity');
    await expect(activity).toContainText('Working');
    await page.clock.fastForward(2000);
    await expect(activity).toContainText('2s');
    status = 'waiting_approval';
    events.emit('approval.requested', {}, 1);
    await expect(activity).toContainText('Waiting for approval');
    events.emit('approval.decided', {}, 2);
    await expect.poll(() => reads.length).toBe(initialReads + 2);
    await page.clock.fastForward(5000);
    await expect(activity).toContainText('Waiting for approval');
    await expect(activity).toContainText('2s');
    events.emit('run.resume_requested', {}, 3);
    await expect.poll(() => reads.length).toBe(initialReads + 3);
    await expect(activity).toContainText('Waiting for approval');
    status = 'running';
    events.emit('run.claimed', {}, 4);
    await expect(activity).toContainText('Working');
    await page.clock.fastForward(1000);
    await expect(activity).toContainText('3s');
    events.emit('segment.started', {}, 5);
    await expect.poll(() => reads.length).toBe(initialReads + 5);
    expect(reads.slice(initialReads)).toEqual(['waiting_approval', 'waiting_approval', 'waiting_approval', 'running', 'running']);
  } finally { await events.close(); }
});

test('a deferred old reconnect read cannot mark an explicitly reopened stream lost', async ({ page }) => {
  await shell(page);
  let deferNext = false;
  let releaseOld: (() => void) | undefined;
  await page.route('**/api/workspaces/*/agent/runs/native-run', async route => {
    if (deferNext) {
      deferNext = false;
      await new Promise<void>(resolve => { releaseOld = resolve; });
    }
    await route.fulfill({ json: { ...result, status: 'running', output: null } }).catch(() => {});
  });
  const events = await stream(page);
  try {
    await page.clock.install();
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    events.drop();
    await events.connected(2);
    deferNext = true;
    events.drop();
    await expect.poll(() => typeof releaseOld).toBe('function');
    await expect(page.getByRole('heading', { name: 'Connection lost', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Retry connection', exact: true }).click();
    await events.connected(3);
    const activity = page.getByLabel('Run activity');
    await expect(activity).toContainText('Working'); // The new native onopen has run.
    const oldResponse = page.waitForResponse('**/api/workspaces/*/agent/runs/native-run');
    releaseOld!();
    await (await oldResponse).finished();
    // A subsequent real frame and rendered elapsed tick prove the new stream
    // remains usable after the old response completes, without a timer sleep.
    events.emit('delta', { kind: 'text', index: 0, text: 'Still receiving live updates' });
    await expect(page.getByText('Still receiving live updates', { exact: true })).toBeVisible();
    await page.clock.fastForward(1000);
    await expect(activity).toContainText('Working');
    await expect(activity).toContainText('1s');
    await expect(page.getByRole('heading', { name: 'Connection lost', exact: true })).toHaveCount(0);
    expect(events.connections).toHaveLength(3);
  } finally { releaseOld?.(); await events.close(); }
});

for (const gesture of ['Send', 'Enter'] as const) test(`an uncertain committed start stays authoritative through ${gesture}`, async ({ page }) => {
  await shell(page);
  const posts: Record<string, unknown>[] = [];
  const committed = new Set<unknown>();
  await page.route('**/api/workspaces/*/agent/runs', route => {
    const body = route.request().postDataJSON();
    posts.push(body);
    committed.add(body.request_key); // Work completed before the first response was lost.
    return posts.length === 1 ? route.abort('failed') : route.fulfill({ status: 202, json: { run_id: 'native-run' } });
  });
  await page.route('**/api/workspaces/*/agent/runs/native-run', route => route.fulfill({ json: result }));
  await page.goto(`/workspaces/${workspace}/try`);
  const composer = page.getByRole('textbox', { name: 'Message your agent', exact: true });
  await composer.fill('Original committed message');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your message was not confirmed' })).toBeVisible();
  await composer.fill('A separate edited draft');
  if (gesture === 'Send') await page.getByRole('button', { name: 'Send', exact: true }).click();
  else await composer.press('Enter');
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
  expect(committed.size).toBe(1);
  await expect(composer).toHaveValue('A separate edited draft');
  await expect(page.getByLabel('Your message')).toHaveText('Original committed message');
});

test('an unbound agent link and a refused workspace cannot start through legacy routes', async ({ page }) => {
  await shell(page);
  const writes: string[] = [];
  page.on('request', request => { if (request.method() === 'POST') writes.push(request.url()); });
  await page.route('**/api/workspaces', route => route.fulfill({ json: { workspaces: [] } }));
  await page.goto('/agents/unbound');
  await expect(page.getByRole('heading', { name: 'Agent unavailable', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toHaveCount(0);
  await page.route('**/api/workspaces/**/status', route => route.fulfill({ status: 404, json: { error: 'Not found' } }));
  await page.goto(`/workspaces/${workspace}/try`);
  await expect(page.getByRole('heading', { name: 'Agent unavailable', exact: true })).toBeVisible();
  expect(writes).toEqual([]);
  await page.route('**/api/workspaces/**/status', route => route.fulfill({ json: { name: 'Unbuilt agent' } }));
  await page.goto(`/workspaces/${workspace}/try`);
  await expect(page.getByRole('heading', { name: 'Agent unavailable', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toHaveCount(0);
});

test('a foreign-workspace run is refused before any generic result or stream subscription', async ({ page }) => {
  await shell(page);
  const genericReads: string[] = [];
  await page.route('**/api/workspaces/*/agent/runs/foreign-run', route => route.fulfill({ status: 404, json: { error: 'Not found' } }));
  await page.route('**/api/runs/**', route => { genericReads.push(route.request().url()); return route.abort(); });
  await page.goto(`/workspaces/${workspace}/try?run=foreign-run`);
  await expect(page.getByRole('heading', { name: 'Turn is unavailable', exact: true })).toBeVisible();
  expect(genericReads).toEqual([]);
  await expect(page.getByText('Saved', { exact: true })).toHaveCount(0);
});

test('reload mid-run shows the final answer and Stop closes the active tool without retrying work', async ({ page }) => {
  await shell(page);
  let stopped = false;
  let cancelPosts = 0;
  const writes: string[] = [];
  page.on('request', request => { if (request.method() === 'POST') writes.push(new URL(request.url()).pathname); });
  await page.route('**/api/workspaces/*/agent/runs/native-run', route => route.fulfill({ json: stopped
    ? { ...result, status: 'cancelled', output: null, partial: '**Work before Stop**' }
    : { ...result, status: 'running', output: null } }));
  await page.route('**/api/runs/native-run/cancel', route => {
    cancelPosts++; stopped = true;
    return route.fulfill({ status: 202, json: { run_id: 'native-run' } });
  });
  const events = await stream(page);
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    events.emit('delta', { kind: 'text', index: 0, text: 'Ephemeral first viewer' });
    await expect(page.getByText('Ephemeral first viewer', { exact: true })).toBeVisible();
    await page.reload();
    await events.connected(2);
    events.emit('tool.started', { tool_call_id: 'active', tool: 'read_file', preview: 'A help file' });
    // Owner request 2026-10-21: while the run works its steps are on show, present tense, no click needed.
    await expect(page.getByLabel('Tool activity').getByText('Reading help files', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Tool activity')).toContainText('In progress');
    await page.getByRole('button', { name: 'Stop', exact: true }).dblclick();
    await expect(page.getByText('Stopped by you', { exact: true })).toBeVisible();
    // The run was stopped with a step cut off, so "How it answered" starts open with that step in plain sight.
    await expect(page.getByLabel('Tool activity')).toHaveCount(0);
    await expect(page.getByLabel('Steps of this answer')).toContainText('Run ended');
    await expect(page.getByText('Work before Stop', { exact: true })).toBeVisible();
    await expect(page.getByText('Saved', { exact: true })).toBeVisible();
    await expect(page.getByText('Ephemeral first viewer', { exact: true })).toHaveCount(0);
    expect(cancelPosts).toBe(1);
    expect(writes).toEqual(['/api/runs/native-run/cancel']);
  } finally { await events.close(); }
});

test('a terminal stream cannot claim Saved when the canonical result read fails', async ({ page }) => {
  await shell(page);
  let failed = false;
  let recovered = false;
  await page.route('**/api/workspaces/*/agent/runs/native-run', route => failed && !recovered
    ? route.fulfill({ status: 503, json: { error: 'Saved turn temporarily unavailable' } })
    : route.fulfill({ json: recovered ? result : { ...result, status: 'running', output: null } }));
  const events = await stream(page);
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    events.emit('delta', { kind: 'text', index: 0, text: '**Unsaved preview**' });
    failed = true;
    events.emit('run.completed', { output: 'A forged streamed final answer' }, 5);
    await expect(page.getByRole('heading', { name: 'Saved result unavailable', exact: true })).toBeVisible();
    await expect(page.getByText('Saved', { exact: true })).toHaveCount(0);
    await expect(page.getByText('A forged streamed final answer', { exact: true })).toHaveCount(0);
    await expect(page.locator('strong').filter({ hasText: 'Unsaved preview' })).toBeVisible();
    recovered = true;
    await page.getByRole('button', { name: 'Retry loading', exact: true }).click();
    await expect(page.getByText('Saved', { exact: true })).toBeVisible();
    await expect(page.getByText('Your saved answer.', { exact: true })).toBeVisible();
  } finally { await events.close(); }
});

test('changing principal closes the old stream and discards cached and late private run data', async ({ page }) => {
  await shell(page);
  await page.addInitScript(() => localStorage.setItem('agentogami_token', 'owner-a'));
  let releaseOld: (() => void) | undefined;
  let blockOld = false;
  let oldReadWaiting = false;
  await page.route('**/api/workspaces/**/status', route => route.request().headers().authorization === 'Bearer owner-a'
    ? route.fulfill({ json: target }) : route.fulfill({ status: 404, json: { error: 'Not found' } }));
  await page.route('**/api/workspaces/*/agent/runs/native-run', async route => {
    if (blockOld) { oldReadWaiting = true; await new Promise<void>(resolve => { releaseOld = resolve; }); }
    await route.fulfill({ json: blockOld ? { ...result, output: 'Late private A answer' }
      : { ...result, status: 'running', output: null } }).catch(() => {});
  });
  const events = await stream(page);
  try {
    await page.goto(`/workspaces/${workspace}/try?run=native-run`);
    await events.connected(1);
    expect(events.connections[0].url.searchParams.get('access_token')).toBe('owner-a');
    events.emit('delta', { kind: 'text', index: 0, text: 'Private A preview' });
    await expect(page.getByText('Private A preview', { exact: true })).toBeVisible();
    blockOld = true;
    events.emit('approval.requested', {}, 3);
    await expect.poll(() => oldReadWaiting).toBe(true);
    await page.getByRole('button', { name: 'User menu', exact: true }).click();
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByLabel('Token', { exact: true }).fill('owner-b');
    await page.getByRole('button', { name: 'Save token', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Agent unavailable', exact: true })).toBeVisible();
    await expect(page.getByText('Private A preview', { exact: true })).toHaveCount(0);
    await expect.poll(() => events.connections[0].response.destroyed).toBe(true);
    releaseOld!();
    await expect(page.getByText('Late private A answer', { exact: true })).toHaveCount(0);
    expect(events.connections).toHaveLength(1);
  } finally { releaseOld?.(); await events.close(); }
});

// P60 (P39): a finished answer in Try & runs lists its sources the way the served chat does. The run result's own
// `citations` feed it: a page is a link, a document is a name, and an answer that cited nothing shows no list.
test('P60 a finished Try answer lists its sources: a page is a link, a document is a name', async ({ page }) => {
  await shell(page);
  const citations = [{ title: 'https://example.test/pricing/', url: 'https://example.test/pricing/' }, { title: 'support-faq.md', url: null }];
  await page.route('**/api/workspaces/*/agent/runs/native-run', route => route.fulfill({ json: { ...result, citations } }));
  await page.goto(`/workspaces/${workspace}/try?run=native-run`);
  await expect(page).toHaveURL(/\/agent\/try\?/);   // the Try & runs pane of the agent page, which embeds the console
  await expect(page.getByText('Your saved answer.', { exact: true })).toBeVisible();
  const list = page.getByRole('list', { name: 'Sources', exact: true });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  const link = list.getByRole('link', { name: 'https://example.test/pricing/', exact: true });
  await expect(link).toHaveAttribute('href', 'https://example.test/pricing/');
  await expect(link).toHaveAttribute('target', '_blank');
  // a document reads by its title (the chat page's readable name), the full file name in its title attribute
  await expect(list.getByText('support-faq', { exact: true })).toBeVisible();
  await expect(list.getByText('support-faq', { exact: true })).toHaveAttribute('title', 'support-faq.md');
  await expect(list.getByRole('link', { name: 'support-faq', exact: true }), 'a document is not a link').toHaveCount(0);
});

test('P60 a finished Try answer that cited nothing shows no sources list', async ({ page }) => {
  await shell(page);
  await page.route('**/api/workspaces/*/agent/runs/native-run', route => route.fulfill({ json: { ...result, citations: [] } }));
  await page.goto(`/workspaces/${workspace}/try?run=native-run`);
  await expect(page.getByText('Your saved answer.', { exact: true })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Sources', exact: true })).toHaveCount(0);
  await expect(page.getByText('Sources', { exact: true })).toHaveCount(0);
});

// QA walk 2026-12-14, bug 1: an answer that used no tools showed only "Done · Saved", in Live preview and on Try & runs, while User chats
// showed "How it answered" for the same kind of answer. The page watched the run end and saw no tool record in its events, so it can say so.
test('a watched Try answer that used no tools shows "How it answered", and keeps it when the next question is asked', async ({ page }) => {
  await shell(page);
  let status = 'running';
  await page.route('**/api/workspaces/*/agent/runs/native-run', route => route.fulfill({ json: status === 'completed' ? result : { ...result, status, output: null } }));
  await page.route('**/api/workspaces/*/agent/runs/second-run', route => route.fulfill({ json: { ...result, run_id: 'second-run', output: 'We deliver on Saturdays.' } }));
  const started = ['native-run', 'second-run'];
  await page.route('**/api/workspaces/*/agent/runs', route => route.request().method() === 'POST'
    ? route.fulfill({ status: 202, json: { run_id: started.shift() } }) : route.fallback());
  const events = await stream(page);
  try {
    await page.goto(`/workspaces/${workspace}/try`);
    await page.getByRole('textbox', { name: 'Message your agent', exact: true }).fill('Are you open on Monday?');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await events.connected(1);
    events.emit('run.claimed', {}, 1);
    await expect(page.getByLabel('Run activity')).toBeVisible();
    status = 'completed';
    events.emit('run.completed', {}, 2);
    await expect(page.getByText('Your saved answer.', { exact: true })).toBeVisible();
    const trace = page.getByRole('button', { name: /^How it answered/ });
    await expect(trace).toHaveCount(1);
    await trace.click();
    await expect(page.getByText('The agent used no tools for this answer.', { exact: true })).toBeVisible();
    // The next question: the answer above it keeps its trace. The new one was opened after it ended (no events seen): nothing is made up.
    await page.getByRole('textbox', { name: 'Message your agent', exact: true }).fill('Do you deliver on Saturdays?');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByText('We deliver on Saturdays.', { exact: true })).toBeVisible();
    const earlier = page.locator('.native-prior-turn');
    await expect(earlier.getByText('Your saved answer.', { exact: true })).toBeVisible();
    await expect(earlier.getByRole('button', { name: /^How it answered/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /^How it answered/ })).toHaveCount(1);
  } finally { await events.close(); }
});

test('a Try answer opened after it ended does not claim it used no tools', async ({ page }) => {
  await shell(page);
  await page.route('**/api/workspaces/*/agent/runs/native-run', route => route.fulfill({ json: result }));
  await page.goto(`/workspaces/${workspace}/try?run=native-run`);
  await expect(page.getByText('Your saved answer.', { exact: true })).toBeVisible();
  await expect(page.getByText('The agent used no tools for this answer.', { exact: true })).toHaveCount(0);
});

test('pictures: a watched answer with its trace, Reset chat in view, and Talk to Brain › Try & runs', async ({ page }) => {
  const dir = process.env.SHOT_DIR;
  test.skip(!dir, 'pictures only when SHOT_DIR is set');
  for (const [width, height, theme] of [[1440, 900, 'light'], [390, 844, 'light'], [1440, 900, 'dark']] as const) {
    await page.setViewportSize({ width, height });
    await page.addInitScript(value => { localStorage.setItem('agentogami_theme', value); }, theme);
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });   // the panel's fade-in is not caught half way
    await shell(page);
    let status = 'running';
    await page.unroute('**/api/workspaces/*/agent/runs/native-run');
    await page.route('**/api/workspaces/*/agent/runs/native-run', route => route.fulfill({ json: status === 'completed'
      ? { ...result, output: 'We are closed on Mondays. We are open Tuesday to Sunday, 7:00 to 15:00.' } : { ...result, status, output: null } }));
    await page.unroute('**/api/workspaces/*/agent/runs');
    await page.route('**/api/workspaces/*/agent/runs', route => route.request().method() === 'POST'
      ? route.fulfill({ status: 202, json: { run_id: 'native-run' } }) : route.fallback());
    const events = await stream(page);
    try {
      await page.goto(`/workspaces/${workspace}/try`);
      await page.getByRole('textbox', { name: 'Message your agent', exact: true }).fill('Are you open on Monday morning?');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await events.connected(1);
      events.emit('run.claimed', {}, 1);
      await expect(page.getByLabel('Run activity')).toBeVisible();
      await page.waitForTimeout(1300);   // a picture only: a working time worth showing on the trace line
      status = 'completed';
      events.emit('run.completed', {}, 2);
      await page.getByRole('button', { name: /^How it answered/ }).click();
      await expect(page.getByText('The agent used no tools for this answer.', { exact: true })).toBeVisible();
      await page.screenshot({ path: `${dir}/try-page-trace-${width}-${theme}.png` });
    } finally { await events.close(); }
  }
});

// QA walk 2026-12-14, bug 2: "Reset chat" sat under the message box after an answer: the conversation did not follow its end.
test('the Try conversation follows its end, so the newest answer and Reset chat are in view above the message box', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 640 });
  await shell(page);
  const long = Array.from({ length: 12 }, (_, at) => `Paragraph ${at + 1} of a long answer about delivery days and fees.`).join('\n\n');
  await page.route('**/api/workspaces/*/agent/runs/native-run', route => route.fulfill({ json: { ...result, output: long } }));
  await page.goto(`/workspaces/${workspace}/try?run=native-run`);
  await expect(page.getByText('Paragraph 12 of a long answer about delivery days and fees.', { exact: true })).toBeAttached();
  const reset = page.getByRole('button', { name: 'Reset chat', exact: true });
  await expect.poll(() => reset.evaluate(element => {
    const scroller = element.closest('.native-console-scroll')!.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return box.top >= scroller.top && box.bottom <= scroller.bottom;
  }), { message: 'Reset chat is whole inside the conversation, not under the message box' }).toBe(true);
});

// Design review v3: the Try message box (inside the aura) has no resize handle and grows with its text, up to its limit.
test('the Try message box has no resize handle and grows with its text, up to a limit', async ({ page }) => {
  await shell(page);
  await page.route('**/api/workspaces', route => route.fulfill({ json: { workspaces: [target] } }));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/agents/legacy-agent');
  const box = page.getByRole('textbox', { name: 'Message your agent', exact: true });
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
