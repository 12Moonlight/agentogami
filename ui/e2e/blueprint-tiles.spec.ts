import { expect, test, type Page } from '@playwright/test';
import { createServer, type ServerResponse } from 'node:http';
import type { Blueprint, BlueprintTile } from '../src/api/generated';
import { viewAs } from './view-as';

const wid = 'ws_123456789abc';
const tile = (key: BlueprintTile['key'], patch: Partial<BlueprintTile> = {}): BlueprintTile => ({
  key, state: 'drafted', summary: `${key} summary`, explanation: `${key} explanation`, origin: 'Saved design', evidence: null, action: null, ...patch });
const blueprint = (tiles: BlueprintTile[], steps: Blueprint['steps'] = [
  { key: 'describe', state: 'verified', summary: 'Your purpose is confirmed.' }, { key: 'design', state: 'drafted', summary: 'Design your agent.' },
  { key: 'build', state: 'not_started', summary: 'An approved current build is required.' },
  { key: 'test', state: 'unavailable', summary: 'A current passing agent test report is not available.' },
  { key: 'live', state: 'unavailable', summary: 'Not live yet.' }]): Blueprint => ({
  source_hash: null, spec_hash: null, build_identity: null, changed_since_build: false, tiles, steps,
  ready_count: tiles.filter(item => item.state === 'verified').length,
  missing: tiles.filter(item => item.state !== 'verified').map(item => `${item.key}: ${item.summary}`), attention_count: 0, fingerprint: 'sha256:' + 'a'.repeat(64) });
const six = () => [tile('purpose', { state: 'verified' }), tile('knowledge'),
  tile('connections', { state: 'needs_you', summary: 'Orders API · needs a key', action: 'add_key' }),
  tile('actions'), tile('guardrails'), tile('model')];

async function shell(page: Page, current: () => Blueprint) {
  const writes: string[] = [];
  page.on('request', request => { if (request.method() !== 'GET') writes.push(request.method() + ' ' + request.url()); });
  await page.addInitScript(() => localStorage.setItem('agentogami_token', 'tiles-test-token'));
  await viewAs(page, 'advanced');   // Studio redesign slice 3: the blueprint is on the right-hand panel, Advanced's
  await page.route('**/api/home', route => route.fulfill({ json: { agents: [{ workspace_id: wid, name: 'Orders helper', status: 'draft', version: null, spend: null }] } }));
  await page.route('**/api/workspaces', route => route.fulfill({ json: { workspaces: [] } }));
  await page.route('**/api/inbox', route => route.fulfill({ json: { count: 0, approvals: [], questions: [] } }));
  await page.route('**/api/credentials', route => route.fulfill({ json: { credentials: [] } }));
  await page.route('**/api/workspaces/*/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/files/design/proposed-spec.json')) return route.fulfill({ status: 404, json: { error: 'No saved proposal' } });
    return route.fulfill({ json: path.endsWith('/brain/transcript') ? { session_id: `brain:${wid}`, latest_run_id: null, messages: [
      { role: 'assistant', parts: [{ id: 'need-1', kind: 'credential_request', need: { service: 'Orders API', ref: 'orders-key', kind: 'http', scope: 'Read orders' } }] }] }
      : path.endsWith('/blueprint') ? current()
      : path.endsWith('/mode') ? { session_id: `brain:${wid}`, selected_mode: 'chat', updated_at: null }
      : path.endsWith('/composition') ? { report: { ok: false, refusals: [], composition: null, validation: null } }
      : path.includes('/brain/runs/') ? { run_id: 'turn-1', status: 'running', output: null, partial: null, limit_reason: null, verification_status: 'not_requested',
        pending_approvals: [], unresolved_operations: [], usage: { settled: { amount: 0, currency: 'USD' }, held: { amount: 0, currency: 'USD' } } }
      : { workspace_id: wid } });
  });
  return writes;
}

// The repo's real-bytes SSE seam (native-studio.spec.ts): a loopback server answers the run's events route.
async function stream(page: Page) {
  const connections: { url: URL; response: ServerResponse }[] = [];
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'access-control-allow-origin': 'http://127.0.0.1:5355' });
    response.write(': open\n\n');
    connections.push({ url: new URL(request.url!, 'http://fixture'), response });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  await page.route('**/api/runs/*/events?*', route => {
    const original = new URL(route.request().url());
    return route.continue({ url: `http://127.0.0.1:${address.port}${original.pathname}${original.search}` });
  });
  return { connections,
    // One stream per run: the designer turn follows it and the blueprint tiles read the same frames.
    async connected(count = 1) { await expect.poll(() => connections.length).toBeGreaterThanOrEqual(count); },
    live(type: string, data: unknown) { for (const item of connections) item.response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); },
    async close() { for (const item of connections) item.response.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}

const started = (id: string, tool: string) => ({ tool_call_id: id, tool, preview: 'raw technical preview text' });

test('T05.26 a tile shows what the brain is working on, from live tool frames, and its state never moves from it', async ({ page }) => {
  await shell(page, () => blueprint(six()));
  const events = await stream(page);
  try {
    await page.goto(`/workspaces/${wid}/agent/design?brain_run=turn-1`);
    const map = page.getByRole('region', { name: 'Live blueprint', exact: true });
    const knowledge = map.getByRole('region', { name: 'Knowledge tile', exact: true });
    await expect(knowledge).toHaveAttribute('data-state', 'drafted');
    await events.connected();
    expect(events.connections).toHaveLength(1);
    events.live('tool.started', started('call-1', 'ingest_pages'));
    await expect(knowledge.getByRole('status')).toHaveText('Reading your pages');
    await expect(knowledge).toHaveAttribute('aria-busy', 'true');
    await expect(knowledge).toHaveAttribute('data-state', 'drafted');
    await expect(map.getByRole('region', { name: 'Connections tile', exact: true }).getByRole('status')).toHaveCount(0);
    expect(await map.innerText()).not.toContain('raw technical preview text');
    events.live('tool.completed', { tool_call_id: 'call-1', error: false, duration: 1.2, preview: 'done' });
    await expect(knowledge.getByRole('status')).toHaveCount(0);
    // The composition tools label all three composition tiles.
    events.live('tool.started', started('call-2', 'check_spec'));
    for (const name of ['Actions', 'Guardrails', 'Model']) {
      await expect(map.getByRole('region', { name: `${name} tile`, exact: true }).getByRole('status')).toHaveText('Checking the design');
    }
    // A tool with no tile (unknown, or an MCP tool) labels nothing and fabricates nothing.
    events.live('tool.completed', { tool_call_id: 'call-2', error: false, duration: 0.4, preview: '' });
    events.live('tool.started', started('call-3', 'mystery_tool'));
    await expect(map.getByRole('status')).toHaveCount(1);   // only the page-level "Working on your agent"
    expect(events.connections).toHaveLength(1);
  } finally { await events.close(); }
});

// Design review v3: an idle pipeline must not glow iris as if the brain were working. The first step not yet done is only "next"
// (name in the foreground colour, a neutral strong bar, no glow); it is "current" (iris) only while the brain works on the blueprint.
async function bar(page: Page, key: 'data-next' | 'data-current') {
  return page.evaluate(attribute => {
    const probe = document.createElement('i'); document.body.append(probe);
    const resolve = (property: 'backgroundColor' | 'color', token: string) => { probe.style[property] = `var(${token})`; return getComputedStyle(probe)[property]; };
    const step = document.querySelector(`.blueprint-stages li[${attribute}]`);
    const before = step && getComputedStyle(step, '::before');
    const name = step?.querySelector('.blueprint-stage-name');
    const result = step && before && name ? { text: step.textContent, barIs: (token: string) => before.backgroundColor === resolve('backgroundColor', token) } : null;
    const out = result && { text: result.text, border: result.barIs('--border-strong'), ai: result.barIs('--ai'), glow: before!.boxShadow,
      nameForeground: getComputedStyle(name!).color === resolve('color', '--foreground') };
    probe.remove();
    return out;
  }, key);
}

test('an idle pipeline marks the next step without the iris glow', async ({ page }) => {
  await shell(page, () => blueprint(six()));
  await page.goto(`/workspaces/${wid}/agent/design`);
  const map = page.getByRole('region', { name: 'Live blueprint', exact: true });
  await expect(map.getByRole('region', { name: 'Knowledge tile', exact: true })).toBeVisible();
  await expect(map.locator('.blueprint-stages li[data-current]')).toHaveCount(0);
  await expect(map.locator('.blueprint-stages li[data-next]')).toHaveCount(1);
  const next = await bar(page, 'data-next');
  expect(next!.text).toContain('Design your agent.');
  expect(next).toMatchObject({ border: true, ai: false, glow: 'none', nameForeground: true });
});

test('a pipeline the brain is working on marks the current step in iris, still without a glow', async ({ page }) => {
  await shell(page, () => blueprint(six()));
  const events = await stream(page);
  try {
    await page.goto(`/workspaces/${wid}/agent/design?brain_run=turn-1`);
    const map = page.getByRole('region', { name: 'Live blueprint', exact: true });
    await expect(map.getByRole('status').first()).toBeVisible();
    await expect(map.locator('.blueprint-stages li[data-next]')).toHaveCount(0);
    await expect(map.locator('.blueprint-stages li[data-current]')).toHaveCount(1);
    const current = await bar(page, 'data-current');
    expect(current!.text).toContain('Design your agent.');
    expect(current).toMatchObject({ ai: true, glow: 'none' });
  } finally { await events.close(); }
});

test('T05.26 a tile that needs you offers Add key, which only moves to the credential card', async ({ page }) => {
  const writes = await shell(page, () => blueprint(six()));
  await page.goto(`/workspaces/${wid}/agent/design`);
  const map = page.getByRole('region', { name: 'Live blueprint', exact: true });
  const connections = map.getByRole('region', { name: 'Connections tile', exact: true });
  await expect(connections.getByText('Orders API · needs a key', { exact: true })).toBeVisible();
  await expect(connections).toHaveAttribute('data-state', 'needs_you');
  await expect(map.getByRole('button', { name: 'Add key', exact: true })).toHaveCount(1);
  await connections.getByRole('button', { name: 'Add key', exact: true }).click();
  await expect(page.getByLabel('Your key', { exact: true })).toBeFocused();
  expect(writes).toEqual([]);
  // On a phone the card is in the Chat pane: the same click opens it.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('tab', { name: 'Your agent', exact: true }).click();
  await expect(page.getByLabel('Your key', { exact: true })).toBeHidden();
  await connections.getByRole('button', { name: 'Add key', exact: true }).click();
  await expect(page.getByLabel('Your key', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Your key', { exact: true })).toBeFocused();
});

test('T05.26 a test needing a connection test offers Test connection; no action shows no button; Test step follows the report', async ({ page }) => {
  let current = blueprint([...six().slice(0, 2), tile('connections', { state: 'needs_you', summary: 'Orders API · needs a test', action: 'test_connection' }), ...six().slice(3)]);
  await shell(page, () => current);
  await page.goto(`/workspaces/${wid}/agent/design`);
  const map = page.getByRole('region', { name: 'Live blueprint', exact: true });
  await expect(map.getByRole('button', { name: 'Test connection', exact: true })).toHaveCount(1);
  await expect(map.getByRole('button', { name: 'Add key', exact: true })).toHaveCount(0);
  const stages = map.getByRole('list', { name: 'Agent stages' });
  await expect(stages.getByText('A current passing agent test report is not available.')).toBeVisible();
  current = blueprint(six().map(item => ({ ...item, state: 'verified' as const, action: null })), [
    { key: 'describe', state: 'verified', summary: 'Your purpose is confirmed.' }, { key: 'design', state: 'verified', summary: 'Current composition checked.' },
    { key: 'build', state: 'verified', summary: 'Current approved build.' }, { key: 'test', state: 'verified', summary: '11 of 11 test questions passed.' },
    { key: 'live', state: 'unavailable', summary: 'Not live yet.' }]);
  await map.getByRole('button', { name: 'Refresh blueprint', exact: true }).click();
  await expect(stages.getByText('11 of 11 test questions passed.')).toBeVisible();
  await expect(stages.getByRole('listitem').nth(3)).toHaveAttribute('data-state', 'verified');
  await expect(stages.getByRole('listitem').nth(4)).toHaveAttribute('data-state', 'unavailable');
  await expect(map.getByText('Ready to build: 6 of 6', { exact: true })).toBeVisible();
  await expect(map.getByText('Your agent is live', { exact: false })).toHaveCount(0);   // Live needs a delivery receipt
});

test(' a saved design below the per-answer cap floor names the reason on the Guardrails tile and the Design step, in en and fa', async ({ page }) => {
  // Production 2026-11-23: a build approved at USD 0.05 before the floor read "The saved design needs a successful composition check."
  const reason = 'The per-answer cap USD 0.05 is below the minimum USD 0.35 for this model; raise it on the next build.';
  const approved = 'This build was approved before this minimum existed: it may go live as approved. The next build needs the higher cap.';
  const tiles = [tile('purpose', { state: 'verified' }), tile('knowledge', { state: 'verified' }), tile('connections', { state: 'verified' }),
    tile('actions', { state: 'verified' }), tile('guardrails', { summary: reason, explanation: approved }), tile('model', { state: 'verified' })];
  const steps: Blueprint['steps'] = [{ key: 'describe', state: 'verified', summary: 'Your purpose is confirmed.' },
    { key: 'design', state: 'drafted', summary: reason }, { key: 'build', state: 'verified', summary: 'Current approved build.' },
    { key: 'test', state: 'verified', summary: '9 of 9 test questions passed.' },
    { key: 'live', state: 'unavailable', summary: 'Not live yet.' }];
  await shell(page, () => blueprint(tiles, steps));
  await page.goto(`/workspaces/${wid}/agent/design`);
  const map = page.getByRole('region', { name: 'Live blueprint', exact: true });
  await expect(map.getByText(reason).first()).toBeVisible();
  await expect(page.getByText('The saved design needs a successful composition check.')).toHaveCount(0);
  await page.evaluate(() => localStorage.setItem('agentogami_studio_language', 'fa'));
  await page.reload();
  await expect(page.getByText('در ساخت بعدی آن را بالا ببرید', { exact: false }).first()).toBeVisible();
});
