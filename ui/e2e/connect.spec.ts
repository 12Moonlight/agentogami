import { expect, test, type Locator, type Page, type Request, type Route } from '@playwright/test';
import { host as agentHost, liveNow, wid } from './agent-page-fixtures';
import { PHONE, persian, shot } from './e2e-b-lib';

//  phase 1 (docs/refactor/specs/developer-platform-mcp.md, "API contract between the server and Studio builders"). The server builds the
// routes in parallel; this spec is the Studio side against a mock that follows the contract exactly:
//   GET    /api/workspaces/{ws}/connect              -> {state, agent, base_url, mcp_url, limits}
//   GET    /api/workspaces/{ws}/developer-keys       -> {keys: [Key]}
//   POST   /api/workspaces/{ws}/developer-keys {name} -> 201 {key, secret}   (the secret is returned once)
//   DELETE /api/workspaces/{ws}/developer-keys/{id}  -> 204, idempotent
//   errors: 401, 403, 404, 409 {detail: {code, message}}, 422.   "Test connection" is a same-origin GET {base_url}/models with the key.

type Key = { id: string; name: string; hint: string; prefix: string; created_at: string; last_used_at: string | null;
  requests_total: number; requests_30d: number; rate_limited_30d: number; revoked_at: string | null };
const SLUG = 'orders-helper-ab3k7q';
const BASE = `https://app.agentogami.com/agents/${SLUG}/v1`;
const MODEL = 'orders-helper';
const LIMITS = { runs_per_minute: 30, requests_per_minute: 120, concurrent_runs: 4, max_keys: 50 };
const MCP_URL = `https://app.agentogami.com/agents/${SLUG}/mcp`;
const READY = { state: 'ready', agent: { name: 'Orders helper', model: MODEL, slug: SLUG }, base_url: BASE, mcp_url: null, limits: LIMITS };
const READY_MCP = { ...READY, mcp_url: MCP_URL };
const OTHER = (state: string) => ({ state, agent: null, base_url: null, mcp_url: null, limits: LIMITS });
const ORIGINS = ['https://shop.example', 'http://localhost:3000', 'http://127.0.0.1:5173'];
const SECRET = 'alk_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0u1V2w3';
const key = (over: Partial<Key> = {}): Key => ({ id: 'k1', name: 'Order system', hint: 'x7Qa', prefix: 'alk_', created_at: '2026-10-20T09:00:00Z',
  last_used_at: '2026-10-28T10:30:00Z', requests_total: 340, requests_30d: 212, rate_limited_30d: 3, revoked_at: null, ...over });
const KEYS = [key(), key({ id: 'k2', name: 'Old script', hint: 'p9Zc', last_used_at: null, requests_30d: 0, rate_limited_30d: 0 }),
  key({ id: 'k3', name: 'Retired job', hint: 'm2Nd', revoked_at: '2026-10-25T12:00:00Z' })];

type Mock = { view: Record<string, unknown> | { status: number }; keys: Key[]; creates: Record<string, unknown>[]; revokes: string[];
  connectReads: number; keyReads: number; create: { status: number; body?: unknown } | null; models: { url: URL; authorization: string | undefined; cookie: string | undefined }[];
  modelsAnswer: (authorization: string | undefined) => { status: number; json?: unknown; headers?: Record<string, string> };
  starts: Record<string, unknown>[]; startMakesReady: boolean; leaked: string[]; origins: string[];
  mcp: { url: URL; authorization: string | undefined; cookie: string | undefined; accept: string | undefined; contentType: string | undefined; body: unknown }[];
  mcpAnswer: (authorization: string | undefined) => { status: number /* 0 = network cut */; body: string; contentType?: string; headers?: Record<string, string> } };
/** The server's answer to `initialize`: one server-sent event, as Streamable HTTP sends it. */
const sse = (result: unknown) => `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result })}\n\n`;
const INIT_OK = sse({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'Orders helper', version: '1.0' } });

/** The routes of the contract, answered from `mock`. Registered after the page host, so they win over its catch-alls. */
async function connectRoutes(page: Page, init: Partial<Mock> = {}): Promise<Mock> {
  const mock: Mock = { view: READY, keys: KEYS.map(item => ({ ...item })), creates: [], revokes: [], connectReads: 0, keyReads: 0, create: null, models: [],
    modelsAnswer: authorization => authorization === `Bearer ${SECRET}` || ['Bearer alk_good', 'Bearer alk_mcpdown', 'Bearer alk_notmcp'].includes(authorization ?? '')
      ? { status: 200, json: { object: 'list', data: [{ id: MODEL, object: 'model', created: 0, owned_by: 'agentogami' }] } }
      : authorization === 'Bearer alk_down' ? { status: 503, json: { error: { code: 'agent_unavailable' } }, headers: { 'Retry-After': '30' } }
      : { status: 401, json: { error: { message: 'Invalid API key', type: 'invalid_request_error', code: 'invalid_api_key' } } },
    starts: [], startMakesReady: false, leaked: [], origins: ['https://shop.example'], mcp: [],
    mcpAnswer: authorization => authorization === `Bearer ${SECRET}` || authorization === 'Bearer alk_good'
      ? { status: 200, body: INIT_OK, contentType: 'text/event-stream' }
      : authorization === 'Bearer alk_mcpdown' ? { status: 503, body: JSON.stringify({ error: { code: 'agent_unavailable' } }), contentType: 'application/json', headers: { 'Retry-After': '30' } }
      : authorization === 'Bearer alk_notmcp' ? { status: 200, body: '<!doctype html><title>Studio</title>', contentType: 'text/html' }
      : { status: 401, body: JSON.stringify({ error: { message: 'Invalid API key', code: 'invalid_api_key' } }), contentType: 'application/json',
        headers: { 'WWW-Authenticate': 'Bearer realm="agentogami", error="invalid_token"' } },
    ...init };
  const own = (suffix: string) => (url: URL) => url.pathname === `/api/workspaces/${wid}/${suffix}`;
  await page.route(own('connect'), route => {
    mock.connectReads += 1;
    return 'status' in mock.view ? route.fulfill({ status: mock.view.status as number, json: { detail: 'refused' } }) : route.fulfill({ json: mock.view });
  });
  await page.route(own('developer-keys'), async (route: Route) => {
    const request = route.request();
    if (request.method() === 'GET') { mock.keyReads += 1; return route.fulfill({ json: { keys: mock.keys } }); }
    mock.creates.push(request.postDataJSON());
    if (mock.create) return route.fulfill({ status: mock.create.status, json: mock.create.body });
    const made = key({ id: `k${mock.keys.length + 1}`, name: String((request.postDataJSON() as { name: string }).name), hint: 'T0u1', created_at: '2026-10-29T08:00:00Z',
      last_used_at: null, requests_total: 0, requests_30d: 0, rate_limited_30d: 0 });
    mock.keys = [made, ...mock.keys];
    return route.fulfill({ status: 201, json: { key: made, secret: SECRET } });
  });
  await page.route(url => url.pathname.startsWith(`/api/workspaces/${wid}/developer-keys/`), route => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1)!);
    mock.revokes.push(`${route.request().method()} ${id}`);
    mock.keys = mock.keys.map(item => item.id === id && !item.revoked_at ? { ...item, revoked_at: '2026-10-29T09:00:00Z' } : item);
    return route.fulfill({ status: 204, body: '' });
  });
  await page.route(url => url.pathname === `/api/workspaces/${wid}/designer/live/start`, route => {
    mock.starts.push(route.request().postDataJSON());
    if (mock.startMakesReady) mock.view = READY;
    return route.fulfill({ json: liveNow({ allowed_origins: mock.origins }) });
  });
  // "Test connection" calls the agent's own address on THIS site. The mock sees exactly what the browser sent.
  await page.route(url => /^\/agents\/[a-z0-9-]+\/v1\/models$/.test(url.pathname), route => {
    const request: Request = route.request();
    mock.models.push({ url: new URL(request.url()), authorization: request.headers()['authorization'], cookie: request.headers()['cookie'] });
    const answer = mock.modelsAnswer(request.headers()['authorization']);
    return route.fulfill({ status: answer.status, json: answer.json ?? {}, headers: answer.headers });
  });
  await page.route(url => /^\/agents\/[a-z0-9-]+\/mcp$/.test(url.pathname), route => {
    const request: Request = route.request();
    mock.mcp.push({ url: new URL(request.url()), authorization: request.headers()['authorization'], cookie: request.headers()['cookie'], accept: request.headers()['accept'],
      contentType: request.headers()['content-type'], body: request.postDataJSON() });
    const answer = mock.mcpAnswer(request.headers()['authorization']);
    if (answer.status === 0) return route.abort('connectionrefused');   // 0: the network is cut
    return route.fulfill({ status: answer.status, body: answer.body, contentType: answer.contentType, headers: answer.headers });
  });
  // Nothing a person types or is shown as a secret may be sent anywhere but the key routes and the agent's own address.
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.includes('/developer-keys') || /^\/agents\//.test(path)) return;
    if ((request.postData() ?? '').includes(SECRET) || request.url().includes(SECRET) || JSON.stringify(request.headers()).includes(SECRET)) mock.leaked.push(`${request.method()} ${path}`);
  });
  return mock;
}

/** The agent page's Use your agent tab for a live agent, opened on one way of the how-to panel (`how`: the API by default), plus the Connect routes. */
async function liveTab(page: Page, init: Partial<Mock> = {}, over: Record<string, unknown> = {}, how: 'chat' | 'widget' | 'api' | 'mcp' = 'api') {
  await agentHost(page, { live: liveNow({ allowed_origins: init.origins ?? ['https://shop.example'], ...over }), current: { resolved: null, version: 2 } });
  const mock = await connectRoutes(page, init);
  await page.goto(`/workspaces/${wid}/agent/use?how=${how}`);
  return mock;
}
/** The whole Use your agent tab: the cards, the how-to panel and the side column (limits, guides). */
const panel = (page: Page) => page.locator('.use-agent');
const pageErrors = (page: Page) => { const errors: string[] = []; page.on('pageerror', error => errors.push(error.message)); return errors; };
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
/** Every visible part of the panel stays inside the panel's own box (a line that does not wrap would stick out of it and be cut off or scroll the page),
 * except what sits inside a block that scrolls on purpose (the code examples). Returns the offenders. */
const sticksOut = (panel: Locator) => panel.evaluate(root => {
  const box = root.getBoundingClientRect();
  const out: string[] = [];
  for (const node of root.querySelectorAll<HTMLElement>('*')) {
    const rect = node.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    let scrolls = false;
    for (let up: HTMLElement | null = node.parentElement; up && up !== root; up = up.parentElement) {
      const overflow = getComputedStyle(up).overflowX; if (overflow === 'auto' || overflow === 'scroll') scrolls = true;
    }
    if (!scrolls && (rect.right > box.right + 1 || rect.left < box.left - 1)) out.push(`${node.tagName.toLowerCase()}.${node.className}`);
  }
  return out;
});
async function storageHolds(page: Page, text: string) {
  return page.evaluate(needle => [localStorage, sessionStorage].some(store => Object.keys(store).some(name => (store.getItem(name) ?? '').includes(needle) || name.includes(needle))), text);
}

test.beforeEach(async ({ page }) => { await page.context().grantPermissions(['clipboard-read', 'clipboard-write']); });

// ---- the five states --------------------------------------------------------------------------------------------------------------------

test('C1 off: the panel says this server does not serve agents to other software, and offers no key form', async ({ page }) => {
  const errors = pageErrors(page);
  await liveTab(page, { view: OTHER('off') });
  await expect(panel(page)).toContainText('Not switched on here');
  await expect(panel(page)).toContainText('not serving agents on a public address');
  await expect(panel(page).getByRole('button', { name: 'Create key' })).toHaveCount(0);
  await expect(panel(page).getByText(BASE)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('C2 not live: it says to go live first and links to the review, where Go live stays the one confirmation', async ({ page }) => {
  await liveTab(page, { view: OTHER('not_live') });
  await expect(panel(page)).toContainText('Not live yet');
  await expect(panel(page).getByRole('link', { name: 'Review and go live' })).toHaveAttribute('href', `/workspaces/${wid}/agent/design`);
  await expect(panel(page).getByRole('button', { name: /Go live|Create key/ })).toHaveCount(0);
});

test('C3 restart needed: Start again reuses the live start with the SAME allowed websites (the localhost ones included), and the keys appear once the agent is back', async ({ page }) => {
  const mock = await liveTab(page, { view: OTHER('restart_needed'), startMakesReady: true, origins: ORIGINS });
  await expect(panel(page)).toContainText('Start it again to give it an address');
  await expect(panel(page).getByRole('button', { name: 'Create key' })).toHaveCount(0);
  await panel(page).getByRole('button', { name: 'Start again' }).click();
  await expect(panel(page).getByRole('button', { name: 'Create key' })).toBeVisible();
  expect(mock.starts).toHaveLength(1);
  expect(mock.starts[0].origins).toEqual(ORIGINS);   // the full list, never an empty one or one without the localhost sites: that would drop the agent's websites
  expect(typeof mock.starts[0].request_id).toBe('string');
  await expect(panel(page)).toContainText(BASE);
});

test('C3c Start again that the server could not carry out says so where the click was made: its sentence as it is, the old version still serving', async ({ page }) => {
  const kept = 'The agent could not be packaged: the image build failed. The previous version keeps serving.';
  const mock = await liveTab(page, { view: OTHER('restart_needed'), origins: ORIGINS });
  // the host's answer to the start, and every read after it: still live (the version before keeps serving), with the refusal as its reason
  await page.route(url => url.pathname === `/api/workspaces/${wid}/designer/live`,
    route => route.fulfill({ json: liveNow({ allowed_origins: ORIGINS, reason: mock.starts.length > 0 ? kept : null }) }));
  await page.route(url => url.pathname === `/api/workspaces/${wid}/designer/live/start`, route => {
    mock.starts.push(route.request().postDataJSON());
    return route.fulfill({ json: liveNow({ allowed_origins: ORIGINS, reason: kept }) });
  });
  await expect(panel(page)).toContainText('Start it again to give it an address');
  await expect(panel(page)).not.toContainText('could not be packaged');
  await panel(page).getByRole('button', { name: 'Start again' }).click();
  await expect.poll(() => mock.starts.length).toBe(1);
  await expect(panel(page).getByRole('alert')).toHaveText(kept);
  await expect(panel(page).getByRole('button', { name: 'Start again' })).toBeEnabled();   // it can be tried again
});

test('C3d a start the server could not package for a named cause says it in plain words, with the server\'s diagnostic under Details', async ({ page }) => {
  const kept = 'The agent could not be packaged: models: required provider/model binding is unavailable for export The previous version keeps serving.';
  const mock = await liveTab(page, { view: OTHER('restart_needed'), origins: ORIGINS });
  const answer = () => liveNow({ allowed_origins: ORIGINS, reason: mock.starts.length > 0 ? kept : null, refusal_cause: mock.starts.length > 0 ? 'model' : null });
  await page.route(url => url.pathname === `/api/workspaces/${wid}/designer/live`, route => route.fulfill({ json: answer() }));
  await page.route(url => url.pathname === `/api/workspaces/${wid}/designer/live/start`, route => {
    mock.starts.push(route.request().postDataJSON());
    return route.fulfill({ json: answer() });
  });
  await panel(page).getByRole('button', { name: 'Start again' }).click();
  const note = panel(page).getByRole('alert');
  await expect(note.locator('p').first()).toHaveText('This version of the agent could not be started: its model setting is not available on this server. '
    + 'The previous version keeps serving. Ask the designer to rebuild it.');
  await expect(note.getByText(kept)).toBeHidden();                       // the diagnostic is a detail, closed until asked for
  await note.getByText('Details').click();
  await expect(note.getByText(kept)).toBeVisible();
  // the same answer in Persian
  await persian(page);
  await page.reload();
  await expect(page.locator('.live-reason[data-cause="model"] p').first()).toContainText('تنظیم مدل آن روی این سرور در دسترس نیست');
});

test('C3b adding a website re-sends the whole list, the localhost sites too, plus the new one', async ({ page }) => {
  const mock = await liveTab(page, { origins: ORIGINS }, { snippet: '<script src="https://app.agentogami.com/widget.js" data-key="gl0123456789abcdef012345" async></script>' }, 'widget');   // the website list is the widget tab's
  const form = page.getByRole('form', { name: 'Allow a website' });
  await form.getByLabel('Allow another website').fill('https://blog.example');
  await form.getByRole('button').click();
  await expect.poll(() => mock.starts.length).toBe(1);
  expect(mock.starts[0].origins).toEqual([...ORIGINS, 'https://blog.example']);
});

test('C4 internal agent: it explains that internal agents are for staff only and offers no key', async ({ page }) => {
  await liveTab(page, { view: OTHER('internal_agent') });
  await expect(panel(page)).toContainText('Internal agent');
  await expect(panel(page)).toContainText('Internal agents are for your own staff only');
  await expect(panel(page).getByRole('button', { name: 'Create key' })).toHaveCount(0);
});

test('C5 the panel cannot be read: a plain message with Try again, and Try again reads it again', async ({ page }) => {
  const errors = pageErrors(page);
  const mock = await liveTab(page, { view: { status: 500 } });
  await expect(panel(page).getByRole('alert')).toContainText('Could not read the connection details');
  await expect(panel(page).getByRole('button', { name: 'Create key' })).toHaveCount(0);
  const before = mock.connectReads;
  mock.view = READY;                                                   // the host answers on the second ask
  await panel(page).getByRole('button', { name: 'Try again' }).click();
  await expect(panel(page).getByRole('button', { name: 'Create key' })).toBeVisible();
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
  expect(mock.connectReads).toBe(before + 1);
  expect(errors).toEqual([]);
});

test('C5b a reply that is not the contract (a ready state with no address, agent or limits) is not trusted: the same plain message, no crash', async ({ page }) => {
  const errors = pageErrors(page);
  await liveTab(page, { view: { state: 'ready', agent: null, base_url: null, limits: null } });
  await expect(panel(page).getByRole('alert')).toContainText('Could not read the connection details');
  await expect(panel(page).getByRole('button', { name: 'Create key' })).toHaveCount(0);
  await expect(page.getByText(BASE)).toHaveCount(0);
  expect(errors).toEqual([]);
});

// ---- ready: address, snippets, limits, list ---------------------------------------------------------------------------------------------

test('C6 ready: base URL and model with copy buttons, limits in plain words, snippets with the real address, model and user', async ({ page }) => {
  const errors = pageErrors(page);
  await liveTab(page);
  await expect(panel(page).getByRole('button', { name: 'Create key' })).toBeVisible();
  const address = panel(page).getByRole('group', { name: 'Address' });
  await expect(address).toContainText(BASE);
  await expect(address).toContainText(MODEL);
  await address.getByRole('button', { name: 'Copy the base URL' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(BASE);
  await expect(address.getByRole('button', { name: 'Copy the base URL' })).toContainText('Copied');
  await address.getByRole('button', { name: 'Copy the model name' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(MODEL);
  const limits = panel(page).getByRole('group', { name: 'Limits' });
  await expect(limits).toContainText('30 questions a minute for each key');
  await expect(limits).toContainText('120 requests a minute for each key');
  await expect(limits).toContainText('4 answers being written at the same time for each key');
  await expect(limits).toContainText('Up to 50 keys for each agent');
  await expect(limits).toContainText('429');
  const code = panel(page).getByRole('group', { name: 'Call it' });
  await expect(code.getByRole('tab')).toHaveText(['curl', 'Python', 'JavaScript']);
  for (const [tab, needles] of [['curl', [`${BASE}/chat/completions`, `"model":"${MODEL}"`, '"user":"customer-1042"', '$AGENTOGAMI_API_KEY']],
    ['Python', [`base_url="${BASE}"`, `model="${MODEL}"`, 'user="customer-1042"', 'os.environ["AGENTOGAMI_API_KEY"]']],
    ['JavaScript', [`baseURL: "${BASE}"`, `model: "${MODEL}"`, 'user: "customer-1042"', 'process.env.AGENTOGAMI_API_KEY']]] as const) {
    await code.getByRole('tab', { name: tab }).click();
    const visible = code.getByRole('tabpanel').filter({ visible: true });
    for (const needle of needles) await expect(visible, `${tab}: ${needle}`).toContainText(needle);
  }
  await code.getByRole('button', { name: 'Copy the example' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(`baseURL: "${BASE}"`);
  await expect(code).toContainText('Send user with a stable id for each of your customers');
  expect(errors).toEqual([]);
});

test('C7 the key list: hint, created, last used, 30-day requests and rate-limited counts; a revoked key is greyed with no Revoke', async ({ page }) => {
  await liveTab(page);
  const list = panel(page).getByRole('list', { name: 'Keys for this agent' });
  const first = list.getByRole('listitem', { name: 'Order system' });
  await expect(first).toContainText('alk_…x7Qa');
  await expect(first.locator('dt:has-text("Requests, last 30 days") + dd')).toHaveText('212');
  await expect(first.locator('dt:has-text("Rate limited, last 30 days") + dd')).toHaveText('3');
  await expect(first.locator('dt:has-text("Created") + dd')).not.toBeEmpty();
  await expect(first).toContainText('Last used');
  await expect(first.getByRole('button', { name: 'Revoke Order system' })).toBeVisible();
  await expect(list.getByRole('listitem', { name: 'Old script' })).toContainText('Never used');
  const revoked = list.getByRole('listitem', { name: 'Retired job' });
  await expect(revoked).toHaveAttribute('data-revoked', 'true');
  await expect(revoked).toContainText('Revoked');
  await expect(revoked.getByRole('button')).toHaveCount(0);
  expect(await revoked.evaluate(node => Number(getComputedStyle(node).opacity))).toBeLessThan(1);
  await expect(list.getByRole('listitem')).toHaveText([/Order system/, /Old script/, /Retired job/]);   // live keys first, revoked last
});

// ---- create: the secret is shown once ---------------------------------------------------------------------------------------------------

test('C8 create: the secret is shown once with Keep it on your server, copies, is never stored, and is gone after a reload', async ({ page }) => {
  const errors = pageErrors(page);
  const mock = await liveTab(page);
  const create = panel(page).getByRole('button', { name: 'Create key' });
  await expect(create).toBeDisabled();
  await panel(page).getByLabel('Key name').fill('  Billing job  ');
  await create.click();
  const made = panel(page).getByRole('status', { name: 'Your new key' });
  await expect(made).toContainText(SECRET);
  await expect(made).toContainText('Keep it on your server, never in a browser or an app');
  await expect(made).toContainText('This is the only time it is shown');
  expect(mock.creates).toEqual([{ name: 'Billing job' }]);
  await made.scrollIntoViewIfNeeded();
  await shot(page, 'c8-secret-desktop');
  await made.getByRole('button', { name: 'Copy the key' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(SECRET);
  // The new key is in the list by hint; the secret is in no example, in no storage, and was sent nowhere else.
  await expect(panel(page).getByRole('listitem', { name: 'Billing job' })).toContainText('alk_…T0u1');
  for (const tab of ['curl', 'Python', 'JavaScript']) {
    await panel(page).getByRole('tab', { name: tab }).click();
    await expect(panel(page).getByRole('group', { name: 'Call it' }).getByRole('tabpanel').filter({ visible: true })).not.toContainText(SECRET);
  }
  expect(await storageHolds(page, SECRET)).toBe(false);
  expect(mock.leaked).toEqual([]);
  await page.reload();
  await expect(panel(page).getByRole('button', { name: 'Create key' })).toBeVisible();
  await expect(page.getByText(SECRET)).toHaveCount(0);
  await expect(panel(page).getByRole('status', { name: 'Your new key' })).toHaveCount(0);
  await expect(panel(page).getByRole('listitem', { name: 'Billing job' })).toBeVisible();   // the key is listed by its hint only
  expect(await page.locator('body').innerText()).not.toContain(SECRET);
  expect(errors).toEqual([]);
});

test('C9 "I have saved it" removes the secret; a second key replaces the first one on screen', async ({ page }) => {
  await liveTab(page);
  await panel(page).getByLabel('Key name').fill('One');
  await panel(page).getByRole('button', { name: 'Create key' }).click();
  await expect(page.getByText(SECRET)).toBeVisible();
  await panel(page).getByRole('button', { name: 'I have saved it' }).click();
  await expect(page.getByText(SECRET)).toHaveCount(0);
  await expect(panel(page).getByLabel('API key', { exact: true })).toHaveValue('');   // the test box does not keep it either
});

for (const [name, status, body, message] of [
  ['the agent already has 50 keys', 409, { detail: { code: 'key_limit', message: 'Too many keys' } }, 'This agent already has 50 keys. Revoke one you no longer use, then make a new one.'],
  ['the agent is no longer live', 409, { detail: { code: 'not_live', message: 'x' } }, 'This agent is not live. Put it live first, then make a key.'],
  ['it is an internal agent', 409, { detail: { code: 'internal_agent', message: 'x' } }, 'Internal agents are for your staff only, so they have no developer keys.'],
  ['the person is not the owner', 403, { detail: 'forbidden' }, 'Only the person who owns this agent can make keys.'],
  ['the name is refused', 422, { detail: [{ loc: ['body', 'name'], msg: 'too short' }] }, 'Give the key a name of one to 60 characters.'],
  ['the host fails', 500, { detail: 'boom' }, 'Could not make the key. Try again.'],
] as const) {
  test(`C10 create refused because ${name}: a plain message, no secret, nothing half-made`, async ({ page }) => {
    await liveTab(page, { create: { status, body } });
    await panel(page).getByLabel('Key name').fill('Another');
    await panel(page).getByRole('button', { name: 'Create key' }).click();
    await expect(panel(page).getByRole('alert')).toContainText(message);
    await expect(panel(page).getByRole('status', { name: 'Your new key' })).toHaveCount(0);
    await expect(panel(page).getByLabel('Key name')).toHaveValue('Another');   // the name stays so a retry is one click
    expect(await page.locator('body').innerText()).not.toContain('alk_a1B2');
  });
}

// Final pass, row H02: a plan without the developer API answers 402 plan_required with its own sentence. The payment hook hands that sentence
// to the payment dialog (the same path as Go live); the panel adds no generic line of its own, and the name stays for a retry.
test('C10b create refused by the plan (402): the server sentence goes to the payment dialog, and the panel shows no "Could not make the key"', async ({ page }) => {
  const SENTENCE = 'Your plan does not include the developer API. Upgrade your plan to make keys.';
  await page.addInitScript(() => {
    const w = window as unknown as { asked?: { code: string; message?: string }[] };
    w.asked = [];
    window.addEventListener('agentogami:payment-needed', event => { w.asked!.push((event as CustomEvent<{ code: string; message?: string }>).detail); });
  });
  await liveTab(page, { create: { status: 402, body: { detail: { code: 'plan_required', message: SENTENCE, upgrade_url: '/pricing' } } } });
  await panel(page).getByLabel('Key name').fill('Another');
  await panel(page).getByRole('button', { name: 'Create key' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { asked: unknown[] }).asked)).toEqual([{ code: 'plan_required', message: SENTENCE }]);
  await expect(panel(page).getByRole('button', { name: 'Create key' })).toBeEnabled();
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
  await expect(page.getByText('Could not make the key')).toHaveCount(0);
  await expect(panel(page).getByLabel('Key name')).toHaveValue('Another');
});

test('C9b the key name stops at 60 characters, as the server does, and the test box is not offered to the browser password manager', async ({ page }) => {
  const mock = await liveTab(page);
  const name = panel(page).getByLabel('Key name');
  await expect(name).toHaveAttribute('maxlength', '60');
  await name.pressSequentially('N'.repeat(70));
  expect((await name.inputValue()).length).toBe(60);
  await panel(page).getByRole('button', { name: 'Create key' }).click();
  await expect(panel(page).getByRole('status', { name: 'Your new key' })).toBeVisible();
  expect((mock.creates[0].name as string).length).toBe(60);
  // The key box is a password field that browsers must not offer to save: `new-password`, not `off` (which some ignore) and not the default.
  const box = panel(page).getByLabel('API key', { exact: true });
  await expect(box).toHaveAttribute('autocomplete', 'new-password');
  expect(await box.getAttribute('type')).toBe('password');
  await expect(name).toHaveAttribute('autocomplete', 'off');
});

// ---- revoke -----------------------------------------------------------------------------------------------------------------------------

test('C11 revoke asks in the page first; Keep it changes nothing; Revoke key sends one DELETE for that key and greys the row', async ({ page }) => {
  const mock = await liveTab(page);
  const row = panel(page).getByRole('listitem', { name: 'Order system' });
  await row.getByRole('button', { name: 'Revoke Order system' }).click();
  await expect(row.getByRole('group', { name: 'Revoke Order system' })).toContainText('Software using it stops working at once');
  expect(mock.revokes).toEqual([]);                                    // asking is not revoking
  await row.getByRole('button', { name: 'Keep it' }).click();
  await expect(row.getByRole('group', { name: 'Revoke Order system' })).toHaveCount(0);
  expect(mock.revokes).toEqual([]);
  await row.getByRole('button', { name: 'Revoke Order system' }).click();
  await row.scrollIntoViewIfNeeded();
  await shot(page, 'c11-confirm-desktop');
  await row.getByRole('button', { name: 'Revoke key' }).click();
  await expect(row).toHaveAttribute('data-revoked', 'true');
  await expect(row.getByRole('button')).toHaveCount(0);
  expect(mock.revokes).toEqual(['DELETE k1']);
  // The other live key is untouched.
  await expect(panel(page).getByRole('listitem', { name: 'Old script' }).getByRole('button', { name: 'Revoke Old script' })).toBeVisible();
});

// ---- test connection --------------------------------------------------------------------------------------------------------------------

test('C12 test connection: OK with the key just made; the call is same-origin, carries only that key, and no cookie or Studio token', async ({ page, baseURL }) => {
  await page.addInitScript(() => localStorage.setItem('agentogami_token', 'studio-token-not-for-the-agent'));
  await page.context().addCookies([{ name: 'agentogami_session', value: 'studio-session', url: baseURL! }]);   // a cookie of this site: a fetch that kept credentials would send it
  const mock = await liveTab(page);
  await panel(page).getByLabel('Key name').fill('Probe');
  await panel(page).getByRole('button', { name: 'Create key' }).click();
  const box = panel(page).getByLabel('API key', { exact: true });
  await expect(box).toHaveValue(SECRET);                               // the key just made is offered to the test
  expect(await box.getAttribute('type')).toBe('password');
  await panel(page).getByRole('button', { name: 'Test connection' }).click();
  await expect(panel(page).getByRole('status').filter({ hasText: 'Connected' })).toContainText(`The agent answered as “${MODEL}”.`);
  expect(mock.models).toHaveLength(1);
  expect(mock.models[0].url.origin).toBe(new URL(page.url()).origin);   // this site, though base_url names another host
  expect(mock.models[0].url.pathname).toBe(`/agents/${SLUG}/v1/models`);
  expect(mock.models[0].authorization).toBe(`Bearer ${SECRET}`);       // not the Studio token
  expect(mock.models[0].cookie).toBeUndefined();
  expect(mock.leaked).toEqual([]);
});

test('C13 test connection with a pasted key: a wrong key says so plainly, an unavailable agent says so, a good key is OK again', async ({ page }) => {
  const mock = await liveTab(page);
  const box = panel(page).getByLabel('API key', { exact: true });
  const run = panel(page).getByRole('button', { name: 'Test connection' });
  await expect(run).toBeDisabled();                                    // nothing to test yet
  await box.fill('alk_wrong');
  await run.click();
  await expect(panel(page).getByRole('alert')).toContainText('The agent did not accept this key');
  await box.fill('alk_down');
  await run.click();
  await expect(panel(page).getByRole('alert')).toContainText('The agent is not available right now');
  await expect(panel(page).getByRole('alert')).not.toContainText('did not accept');
  await box.fill('alk_good');
  await run.click();
  await expect(panel(page).getByRole('status').filter({ hasText: 'Connected' })).toBeVisible();
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
  expect(mock.models.map(call => call.authorization)).toEqual(['Bearer alk_wrong', 'Bearer alk_down', 'Bearer alk_good']);
  await box.fill('alk_wrong');                                         // typing clears the last verdict
  await expect(panel(page).getByRole('status').filter({ hasText: 'Connected' })).toHaveCount(0);
});

test('C14 test connection when the network is cut: a plain message, no crash', async ({ page }) => {
  const errors = pageErrors(page);
  await liveTab(page);
  await page.route(url => /^\/agents\/.+\/v1\/models$/.test(url.pathname), route => route.abort());
  await panel(page).getByLabel('API key', { exact: true }).fill('alk_good');
  await panel(page).getByRole('button', { name: 'Test connection' }).click();
  await expect(panel(page).getByRole('alert')).toContainText('Could not reach the agent');
  expect(errors).toEqual([]);
});

// ---- the /connect route -----------------------------------------------------------------------------------------------------------------

type Session = { google: boolean; signed_in: boolean; email: string | null; name: string | null };
async function connectPage(page: Page, session: Session, agents: { workspace_id: string; name: string; status: string }[], init: Partial<Mock> = {}) {
  const state = { starts: [] as URL[], homeReads: 0 };
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [], agents: [], workspaces: [], messages: [], choices: [] } }));
  await page.route('**/api/auth/session', route => route.fulfill({ json: session }));
  await page.route('**/api/auth/google/start*', route => {
    state.starts.push(new URL(route.request().url()));
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Google</title><p>Google would ask you to choose an account.</p>' });
  });
  await page.route(url => url.pathname === '/api/home', route => {
    state.homeReads += 1;
    return session.signed_in ? route.fulfill({ json: { agents: agents.map(agent => ({ version: 1, spend: null, ...agent })) } })
      : route.fulfill({ status: 401, json: { error: 'unauthorized' } });
  });
  await page.route(url => url.pathname === '/api/inbox', route => route.fulfill({ json: { count: 0, approvals: [], questions: [] } }));
  await page.route('**/api/admin/tenants', route => route.fulfill({ status: 404, json: { error: 'not found' } }));
  await page.route('**/api/feedback/settings', route => route.fulfill({ json: { deployment: true, effective: true } }));
  await page.route(url => url.pathname.startsWith('/api/workspaces/') && url.pathname.endsWith('/designer/live'), route => route.fulfill({ json: {
    configured: true, status: 'live', step: null, reason: null, deployer_running: true, version: null, current: true, audience: 'customer', chat_url: null,
    api_url: null, public_key: null, snippet: null, allowed_origins: [], signed_identity: false, identity_secret_file: null, staff_token_file: null,
    local: false, knowledge_chunks: null, can_stop: true, can_start: false } }));
  const mock = await connectRoutes(page, init);
  return { state, mock };
}
const IN: Session = { google: true, signed_in: true, email: 'sam@example.com', name: 'Sam Rivers' };
const OUT: Session = { google: true, signed_in: false, email: null, name: null };
const LIVE_AGENT = { workspace_id: wid, name: 'Orders helper', status: 'live' };

test('R1 /connect signed out: the calm sign-in welcome, no error, and Google returns to /connect', async ({ page }) => {
  const errors = pageErrors(page);
  const { state } = await connectPage(page, OUT, []);
  await page.goto('/connect');
  const welcome = page.getByRole('region', { name: 'Sign in', exact: true });
  await expect(welcome).toContainText('Sign in to make a key for your agent.');
  await expect(page.locator('[role="alert"], .ui-error')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Use your agent', level: 1 })).toBeVisible();
  await welcome.getByRole('button', { name: 'Continue with Google', exact: true }).click();
  await expect(page.getByText('Google would ask you to choose an account.')).toBeVisible();
  expect(state.starts).toHaveLength(1);
  expect(state.starts[0].searchParams.get('return_to')).toBe('/connect');
  expect(errors).toEqual([]);
});

test('R1b /connect?agent=... signed out opens the agent\'s tab, whose sign-in welcome returns to that tab', async ({ page }) => {
  const { state } = await connectPage(page, OUT, []);
  await page.goto(`/connect?agent=${wid}`);
  await page.getByRole('region', { name: 'Sign in', exact: true }).getByRole('button', { name: 'Continue with Google', exact: true }).click();
  await expect.poll(() => state.starts.length).toBe(1);
  expect(state.starts[0].searchParams.get('return_to')).toBe(`/workspaces/${wid}/agent/use`);   // the old address opens the tab at once, and the way back is the tab
});

test('R2 /connect with no live agent: a short explanation and Design my agent; a draft agent does not count', async ({ page }) => {
  await connectPage(page, IN, [{ workspace_id: 'ws_draft00000001', name: 'Draft', status: 'draft' }]);
  await page.goto('/connect');
  await expect(page.getByRole('heading', { name: 'No live agent yet' })).toBeVisible();
  await expect(page.getByText('A key belongs to an agent that is live.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Design my agent' })).toHaveAttribute('href', '/');   // slice 7: Home's box designs it
  await expect(page.getByRole('button', { name: 'Create key' })).toHaveCount(0);
  await expect(page.locator('[role="alert"], .ui-error')).toHaveCount(0);
});

test('R3 /connect with one live agent opens its Use your agent tab straight away, keeping the Connect panel\'s whole content', async ({ page }) => {
  const errors = pageErrors(page);
  const { mock } = await connectPage(page, IN, [LIVE_AGENT, { workspace_id: 'ws_draft00000001', name: 'Draft', status: 'draft' }]);
  await page.goto('/connect');
  await expect(page).toHaveURL(new RegExp(`/workspaces/${wid}/agent/use$`));
  await expect(page.getByRole('navigation', { name: 'Choose an agent' })).toHaveCount(0);
  await page.getByRole('tab', { name: 'API', exact: true }).click();
  await expect(panel(page).getByRole('button', { name: 'Create key' })).toBeVisible();
  await expect(panel(page)).toContainText(BASE);
  expect(mock.connectReads).toBeGreaterThan(0);
  expect(errors).toEqual([]);
});

test('R4 /connect with several live agents is a simple picker; a choice opens that agent\'s tab; an address that names an agent opens its tab at once', async ({ page }) => {
  const second = 'ws_second0000002';
  const { mock } = await connectPage(page, IN, [LIVE_AGENT, { workspace_id: second, name: 'Refunds helper', status: 'live' }]);
  await page.goto('/connect');
  const picker = page.getByRole('navigation', { name: 'Choose an agent' });
  await expect(picker.getByRole('link')).toHaveText(['Orders helper', 'Refunds helper']);
  await expect(panel(page)).toHaveCount(0);
  expect(mock.connectReads).toBe(0);
  await expect(picker.getByRole('link', { name: 'Orders helper' })).toHaveAttribute('href', `/workspaces/${wid}/agent/use`);
  await picker.getByRole('link', { name: 'Orders helper' }).click();
  await expect(page).toHaveURL(new RegExp(`/workspaces/${wid}/agent/use$`));
  await page.getByRole('tab', { name: 'API', exact: true }).click();
  await expect(panel(page).getByRole('button', { name: 'Create key' })).toBeVisible();
  await page.goto(`/connect?agent=${wid}`);                            // an old link keeps the choice
  await expect(page).toHaveURL(new RegExp(`/workspaces/${wid}/agent/use$`));
});

// ---- Studio's other routes are untouched ------------------------------------------------------------------------------------------------

test('D1 the existing /agents/conversation and /agents/:id deep links still render, and /connect does not shadow them', async ({ page }) => {
  await agentHost(page, { live: liveNow() });
  await connectRoutes(page);
  await page.route('**/api/runs/run-a1**', route => route.fulfill({ status: 404, json: { error: 'not found' } }));
  await page.goto('/agents/conversation');
  await expect(page.getByRole('heading', { name: 'Turn is unavailable' })).toBeVisible();
  await expect(page.getByText('Open a saved turn from Inbox.')).toBeVisible();
  await page.goto('/agents/agent-old');                                // a client agent id: redirected to its workspace's Try page
  await expect(page).toHaveURL(new RegExp(`/workspaces/${wid}/agent/try$`));
  await page.goto('/agents/conversation?run=run-a1');                  // with a run it is the conversation route, not the unavailable page
  await expect(page.getByRole('heading', { name: 'Turn is unavailable' })).toHaveCount(0);
  await page.goto('/connect');
  await expect(page.getByRole('heading', { name: 'Use your agent', level: 1 })).toBeVisible();
});

test('D2 Use your agent has the four ways as cards; Settings keeps one line that links to the tab, and no copy of the channels', async ({ page }) => {
  await liveTab(page);
  await expect(panel(page)).toBeVisible();
  const cards = panel(page).getByRole('group', { name: 'Ways to use this agent' });
  await expect(cards.getByRole('article')).toHaveCount(4);
  for (const name of ['Chat page', 'Website widget', 'API', 'MCP']) await expect(cards.getByRole('article', { name, exact: true })).toBeVisible();
  await expect(cards.getByRole('article', { name: 'Instagram' })).toHaveCount(0);
  await page.goto(`/workspaces/${wid}/agent/settings`);
  await expect(page.getByRole('region', { name: 'Your live agent' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Open Use your agent' }).click();
  await expect(page).toHaveURL(new RegExp(`/workspaces/${wid}/agent/use$`));
  await page.goto(`/workspaces/${wid}/agent/live`);                    // the old address of the live panel
  await expect(page).toHaveURL(new RegExp(`/workspaces/${wid}/agent/use$`));
  await page.goto(`/workspaces/${wid}/agent/advanced/developers`);     // Advanced › For developers points to the tab
  await page.getByRole('link', { name: 'Open Use your agent' }).click();
  await expect(page).toHaveURL(new RegExp(`/workspaces/${wid}/agent/use$`));
});

// ---- looks: light and dark, 390 px, Persian ---------------------------------------------------------------------------------------------

for (const scheme of ['light', 'dark'] as const) for (const [size, label] of [[{ width: 1280, height: 900 }, 'desktop'], [PHONE, 'phone']] as const) {
  test(`L1 ${scheme} ${label}: every part of the ready panel fits, with a secret and an open confirm on screen`, async ({ page }) => {
    await page.addInitScript(value => localStorage.setItem('agentogami_theme', value), scheme);
    await page.setViewportSize(size);
    await liveTab(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
    await panel(page).getByLabel('Key name').fill('Order system for the very long named billing integration');
    await panel(page).getByRole('button', { name: 'Create key' }).click();
    await expect(page.getByText(SECRET)).toBeVisible();
    await panel(page).getByRole('listitem', { name: 'Old script' }).getByRole('button', { name: 'Revoke Old script' }).click();
    await panel(page).getByLabel('API key', { exact: true }).fill('alk_wrong');
    await panel(page).getByRole('button', { name: 'Test connection' }).click();
    await expect(panel(page).getByRole('alert')).toBeVisible();
    expect(await noSideways(page)).toBe(true);
    const box = await panel(page).boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(size.width + 1);
    expect(await sticksOut(panel(page))).toEqual([]);
    // No raw colour: the panel's text and surfaces are the tokens (a hex in the stylesheet is refused by the design check as well).
    await panel(page).scrollIntoViewIfNeeded();
    await shot(page, `l1-${scheme}-${label}`);
    await panel(page).getByRole('button', { name: 'Test connection' }).scrollIntoViewIfNeeded();
    await shot(page, `l1-${scheme}-${label}-bottom`);
  });
}

test('L2 Persian on a phone: the panel is in Persian, right to left, the addresses and code stay left to right, nothing overflows', async ({ page }) => {
  await persian(page);
  await page.setViewportSize(PHONE);
  await liveTab(page);
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  const fa = panel(page);
  await expect(fa).toBeVisible();
  await expect(fa.getByText('نشانی پایه', { exact: true })).toBeVisible();   // the label itself, not the hint that repeats the words
  await expect(fa).toContainText('محدودیت‌ها');
  await expect(fa.getByRole('button', { name: 'ساخت کلید' })).toBeVisible();
  await expect(fa.getByRole('button', { name: 'آزمایش اتصال' })).toBeVisible();
  const base = fa.locator('.connect-value', { hasText: BASE }).first();
  expect(await base.getAttribute('dir')).toBe('ltr');
  await fa.getByLabel('نام کلید').fill('سیستم سفارش');
  await fa.getByRole('button', { name: 'ساخت کلید' }).click();
  await expect(fa).toContainText('فقط همین یک بار نشان داده می‌شود');
  await expect(fa).toContainText('آن را روی سرور خودتان نگه دارید');
  await fa.getByRole('listitem', { name: 'Old script' }).getByRole('button', { name: 'باطل کردن Old script' }).click();
  await expect(fa).toContainText('این کار برگشت‌پذیر نیست');
  expect(await noSideways(page)).toBe(true);
  expect(await sticksOut(fa)).toEqual([]);
  await shot(page, 'l2-fa-phone');
});

test('L3 the Use your agent tab, opened from the old Connect address, fits a phone in light and dark and in Persian', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await connectPage(page, IN, [LIVE_AGENT]);
  for (const scheme of ['light', 'dark']) {
    await page.addInitScript(value => localStorage.setItem('agentogami_theme', value), scheme);
    await page.goto('/connect');
    await expect(page).toHaveURL(new RegExp(`/workspaces/${wid}/agent/use$`));
    await expect(panel(page).getByRole('group', { name: 'Ways to use this agent' })).toBeVisible();
    expect(await noSideways(page)).toBe(true);
    await shot(page, `l3-connect-${scheme}-phone`);
  }
  await persian(page);
  await page.goto('/connect');
  await expect(page.getByRole('heading', { name: 'استفاده از دستیار', level: 2 })).toBeVisible();
  expect(await noSideways(page)).toBe(true);
});

// ---- MCP ( phase 2: docs/refactor/specs/developer-platform-mcp.md, decisions 7 and 8) ---------------------------------------------------
// `GET .../connect` now carries `mcp_url` (https://app.agentogami.com/agents/<slug>/mcp) when the agent serves MCP. "Test connection" also POSTs the
// protocol's `initialize` to the PATH of that URL on this site; the answer is one server-sent event holding result.serverInfo.

const MCP_TABS: [string, string][] = [['Claude Code', 'claude-code'], ['Claude Desktop', 'claude-desktop'], ['Cursor', 'cursor'], ['VS Code', 'vscode'],
  ['Windsurf', 'windsurf'], ['Python (fastmcp)', 'python'], ['Other app', 'generic']];
const mcpGroup = (page: Page) => panel(page).getByRole('group', { name: 'Use it from an AI app (MCP)', exact: true });
const visibleExample = (group: Locator) => group.getByRole('tabpanel').filter({ visible: true }).locator('.connect-value');

test('M1 the MCP URL is shown with a copy button next to the base URL and the model name', async ({ page }) => {
  const errors = pageErrors(page);
  await liveTab(page, { view: READY_MCP });
  await expect(panel(page).getByRole('group', { name: 'Address' })).toContainText(BASE);
  // the MCP URL is on its card and again in the MCP tab of the how-to panel, each with a copy button
  const card = panel(page).getByRole('article', { name: 'MCP', exact: true });
  await expect(card).toContainText(MCP_URL);
  await card.getByRole('button', { name: 'Copy the MCP URL' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(MCP_URL);
  await expect(card.getByRole('button', { name: 'Copy the MCP URL' })).toContainText('Copied');
  await panel(page).getByRole('tab', { name: 'MCP', exact: true }).click();
  await expect(mcpGroup(page)).toHaveAttribute('data-mcp', 'on');
  await expect(mcpGroup(page).getByRole('tab')).toHaveText(MCP_TABS.map(([label]) => label));
  await expect(mcpGroup(page)).toContainText('ask sends one message');
  await expect(mcpGroup(page)).toContainText('get_run');
  await expect(mcpGroup(page)).toContainText('a person on the team has been asked');   // the served agent's own words while an approval waits
  expect(errors).toEqual([]);
});

test('M2 every MCP example carries the real URL and no literal key: the key comes from an environment variable or the app\'s own prompt', async ({ page }) => {
  await liveTab(page, { view: READY_MCP });
  // A key made a moment ago must not slip into any example either.
  await panel(page).getByLabel('Key name').fill('Assistant');
  await panel(page).getByRole('button', { name: 'Create key' }).click();
  await expect(panel(page).getByText(SECRET)).toBeVisible();
  await panel(page).getByRole('tab', { name: 'MCP', exact: true }).click();
  const group = mcpGroup(page);
  for (const [tab, id] of MCP_TABS) {
    await group.getByRole('tab', { name: tab, exact: true }).click();
    const code = visibleExample(group);
    const text = (await code.textContent()) ?? '';
    expect(text, `${tab}: the real MCP URL`).toContain(MCP_URL);
    expect(text, `${tab}: no literal key`).not.toMatch(/alk_[A-Za-z0-9]/);
    expect(text, `${tab}: not the key just made`).not.toContain(SECRET);
    if (id.startsWith('claude-desktop')) {
      expect(text).toMatch(/mcp-remote@\d+\.\d+\.\d+"/);              // pinned to an exact version, never @latest or none
      expect(text).not.toContain('@latest');
      expect(text).toContain('"Authorization:${AGENTOGAMI_AUTH}"');   // no space after the colon: Claude Desktop on Windows mangles a space in args
      expect(text).toContain('PASTE_YOUR_KEY_HERE');
    }
    if (['cursor', 'vscode', 'windsurf', 'claude-desktop'].includes(id)) JSON.parse(text);   // pasted as a file: it must be valid JSON
    if (id === 'claude-code') {
      expect(text).toContain(`claude mcp add --transport http --scope project ${SLUG}`);
      // Single quotes keep the variable unexpanded, so Claude Code stores the NAME in .mcp.json and not the key; double quotes would let the shell expand it.
      expect(text).toContain("--header 'Authorization: Bearer ${AGENTOGAMI_API_KEY}'");
      expect(text).not.toMatch(/"Authorization: Bearer \$/);
    }
    if (id === 'cursor') expect(text).toContain('Bearer ${env:AGENTOGAMI_API_KEY}');
    if (id === 'windsurf') { expect(text).toContain('"serverUrl"'); expect(text).toContain('Bearer ${env:AGENTOGAMI_API_KEY}'); }
    if (id === 'vscode') {
      const file = JSON.parse(text);
      expect(file.servers[SLUG]).toMatchObject({ type: 'http', url: MCP_URL });
      expect(file.inputs).toEqual([{ type: 'promptString', id: 'agentogami-api-key', description: 'agentogami API key', password: true }]);
      expect(file.servers[SLUG].headers.Authorization).toBe('Bearer ${input:agentogami-api-key}');
    }
    if (id === 'python') { expect(text).toContain('os.environ["AGENTOGAMI_API_KEY"]'); expect(text).toContain('BearerAuth'); }
    if (id === 'generic') { expect(text).toContain('Streamable HTTP'); expect(text).toContain('Authorization: Bearer $AGENTOGAMI_API_KEY'); }
  }
  await group.getByRole('button', { name: 'Copy the example' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(MCP_URL);
  await expect(group).toContainText('Claude Desktop cannot read variables');
});

test('M3 test connection with MCP on: both checks pass, the MCP call is the protocol\'s initialize, same-origin, only that key, no cookie or Studio token', async ({ page, baseURL }) => {
  await page.addInitScript(() => localStorage.setItem('agentogami_token', 'studio-token-not-for-the-agent'));
  await page.context().addCookies([{ name: 'agentogami_session', value: 'studio-session', url: baseURL! }]);
  const mock = await liveTab(page, { view: READY_MCP });
  await panel(page).getByLabel('API key', { exact: true }).fill('alk_good');
  await panel(page).getByRole('button', { name: 'Test connection' }).click();
  const api = panel(page).locator('[data-check="api"]');
  const mcp = panel(page).locator('[data-check="mcp"]');
  await expect(api).toContainText(`Connected. The agent answered as “${MODEL}”.`);
  await expect(mcp).toContainText('Connected. The MCP server answered as “Orders helper”.');
  await expect(api).toContainText('API');
  await expect(mcp).toContainText('MCP');
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
  expect(mock.mcp).toHaveLength(1);
  const call = mock.mcp[0];
  expect(call.url.origin).toBe(new URL(baseURL!).origin);                       // this site, whatever host the address names
  expect(call.url.pathname).toBe(`/agents/${SLUG}/mcp`);
  expect(call.authorization).toBe('Bearer alk_good');
  expect(call.accept).toBe('application/json, text/event-stream');
  expect(call.contentType).toContain('application/json');
  expect(call.cookie).toBeUndefined();
  expect(call.body).toEqual({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'agentogami-studio-test', version: '1' } } });
  expect(JSON.stringify(call)).not.toContain('studio-token-not-for-the-agent');
});

test('M4 a wrong key (401) on both checks: each says so on its own line', async ({ page }) => {
  const mock = await liveTab(page, { view: READY_MCP });
  await panel(page).getByLabel('API key', { exact: true }).fill('alk_wrong');
  await panel(page).getByRole('button', { name: 'Test connection' }).click();
  await expect(panel(page).locator('[data-check="api"]')).toContainText('The agent did not accept this key');
  await expect(panel(page).locator('[data-check="mcp"]')).toContainText('The agent did not accept this key');
  await expect(panel(page).getByRole('status').filter({ hasText: 'Connected' })).toHaveCount(0);
  expect(mock.mcp.map(call => call.authorization)).toEqual(['Bearer alk_wrong']);
});

test('M5 MCP unavailable (503) while the API is fine: the API line is OK and the MCP line says the agent is not available', async ({ page }) => {
  await liveTab(page, { view: READY_MCP });
  await panel(page).getByLabel('API key', { exact: true }).fill('alk_mcpdown');
  await panel(page).getByRole('button', { name: 'Test connection' }).click();
  await expect(panel(page).locator('[data-check="api"]')).toContainText('Connected');
  await expect(panel(page).locator('[data-check="mcp"]')).toContainText('The agent is not available right now');
  await expect(panel(page).getByRole('alert')).toHaveCount(1);
});

test('M6 a 200 that is not an MCP answer (no serverInfo) is not called connected', async ({ page }) => {
  await liveTab(page, { view: READY_MCP });
  await panel(page).getByLabel('API key', { exact: true }).fill('alk_notmcp');
  await panel(page).getByRole('button', { name: 'Test connection' }).click();
  await expect(panel(page).locator('[data-check="mcp"]')).toContainText('The agent is not available right now');
  await expect(panel(page).locator('[data-check="mcp"]')).not.toContainText('Connected');
});

test('M7 MCP rate limited (429), refused (403), not served (404), a wrong method (405) and a cut network each get their own plain sentence on the MCP line', async ({ page }) => {
  const mock = await liveTab(page, { view: READY_MCP });
  mock.mcpAnswer = () => ({ status: 429, body: '{}', contentType: 'application/json', headers: { 'Retry-After': '5' } });
  await panel(page).getByLabel('API key', { exact: true }).fill('alk_good');
  const run = panel(page).getByRole('button', { name: 'Test connection' });
  await run.click();
  await expect(panel(page).locator('[data-check="mcp"]')).toContainText('Too many requests right now');
  mock.mcpAnswer = () => ({ status: 403, body: JSON.stringify({ error: { code: 'internal_agent' } }), contentType: 'application/json' });
  await run.click();
  await expect(panel(page).locator('[data-check="mcp"]')).toContainText('Internal agents do not take developer keys');
  mock.mcpAnswer = () => ({ status: 404, body: '{}', contentType: 'application/json' });   // an agent started before this release: no MCP until Stop and Start
  await run.click();
  await expect(panel(page).locator('[data-check="mcp"]')).toContainText('Stop and start the agent to turn on MCP');
  await expect(panel(page).locator('[data-check="api"]')).toContainText('Connected');
  mock.mcpAnswer = () => ({ status: 405, body: '{}', contentType: 'application/json', headers: { Allow: 'POST' } });
  await run.click();
  await expect(panel(page).locator('[data-check="mcp"]')).toContainText('The agent is not available right now');
  mock.mcpAnswer = () => ({ status: 0, body: '' });
  await run.click();
  await expect(panel(page).locator('[data-check="mcp"]')).toContainText('Could not reach the agent');
});

test('M8 no mcp_url: the MCP section says it is not on yet, shows no MCP address or example, and Test connection makes no MCP call', async ({ page }) => {
  const mock = await liveTab(page, { view: READY }, {}, 'mcp');
  await expect(mcpGroup(page)).toHaveAttribute('data-mcp', 'off');
  await expect(mcpGroup(page)).toContainText('MCP is not on for this agent yet');
  await expect(mcpGroup(page)).toContainText('The API works now');
  await expect(mcpGroup(page)).toContainText('Stop and start the agent to turn on MCP');
  await expect(mcpGroup(page).getByRole('tab')).toHaveCount(0);
  await expect(panel(page).getByRole('button', { name: 'Copy the MCP URL' })).toHaveCount(0);
  await expect(panel(page)).not.toContainText('/mcp');
  await panel(page).getByRole('tab', { name: 'API', exact: true }).click();
  await panel(page).getByLabel('API key', { exact: true }).fill('alk_good');
  await panel(page).getByRole('button', { name: 'Test connection' }).click();
  await expect(panel(page).getByRole('status').filter({ hasText: 'Connected' })).toContainText(`The agent answered as “${MODEL}”.`);
  await expect(panel(page).locator('[data-check="mcp"]')).toHaveCount(0);
  await expect(panel(page).locator('.connect-check-label')).toHaveCount(0);   // one check: no label needed
  expect(mock.mcp).toEqual([]);
});

for (const scheme of ['light', 'dark'] as const) for (const [size, label] of [[{ width: 1280, height: 900 }, 'desktop'], [PHONE, 'phone']] as const) {
  test(`M9 ${scheme} ${label}: the MCP block, every app's example and both test lines fit`, async ({ page }) => {
    await page.addInitScript(value => localStorage.setItem('agentogami_theme', value), scheme);
    await page.setViewportSize(size);
    await liveTab(page, { view: READY_MCP }, {}, 'mcp');
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
    const group = mcpGroup(page);
    await group.scrollIntoViewIfNeeded();
    for (const [tab] of MCP_TABS) {
      await group.getByRole('tab', { name: tab, exact: true }).click();
      expect(await noSideways(page), tab).toBe(true);
      expect(await sticksOut(panel(page)), tab).toEqual([]);
    }
    await group.getByRole('tab', { name: 'Claude Desktop', exact: true }).click();
    await page.waitForTimeout(450);                                    // the tab indicator finishes sliding before the picture is taken
    await shot(page, `m9-${scheme}-${label}`);
    await panel(page).getByRole('tab', { name: 'API', exact: true }).click();
    await panel(page).getByLabel('API key', { exact: true }).fill('alk_mcpdown');
    await panel(page).getByRole('button', { name: 'Test connection' }).click();
    await expect(panel(page).locator('[data-check="mcp"]')).toBeVisible();
    expect(await noSideways(page)).toBe(true);
    expect(await sticksOut(panel(page))).toEqual([]);
    await panel(page).getByRole('button', { name: 'Test connection' }).scrollIntoViewIfNeeded();
    await shot(page, `m9-${scheme}-${label}-test`);
  });
}

test('M10 Persian on a phone: the MCP block is in Persian, right to left, the URL and code stay left to right, nothing overflows', async ({ page }) => {
  await persian(page);
  await page.setViewportSize(PHONE);
  await liveTab(page, { view: READY_MCP }, {}, 'mcp');
  const fa = panel(page);
  const group = fa.getByRole('group', { name: 'استفاده از یک برنامهٔ هوش مصنوعی (MCP)', exact: true });
  await expect(group).toBeVisible();
  await expect(group).toContainText('MCP به برنامه‌ای مثل Claude');
  await expect(fa.getByText('نشانی MCP', { exact: true }).first()).toBeVisible();
  expect(await fa.locator('.connect-value', { hasText: MCP_URL }).first().getAttribute('dir')).toBe('ltr');
  await group.getByRole('tab', { name: 'برنامهٔ دیگر', exact: true }).click();
  await expect(group).toContainText('برای هر برنامه‌ای که بتواند');
  await group.getByRole('tab', { name: 'Claude Desktop', exact: true }).click();
  await expect(group).toContainText('به Node.js نیاز دارد');
  await fa.getByRole('tab', { name: 'API', exact: true }).click();
  await fa.getByLabel('کلید API', { exact: true }).fill('alk_wrong');
  await fa.getByRole('button', { name: 'آزمایش اتصال' }).click();
  await expect(fa.locator('[data-check="mcp"]')).toContainText('دستیار این کلید را نپذیرفت');
  expect(await noSideways(page)).toBe(true);
  expect(await sticksOut(fa)).toEqual([]);
  await shot(page, 'm10-fa-phone');
});

test('M11 mcp_url that is not text is not trusted: the panel reads as unavailable instead of drawing it', async ({ page }) => {
  await liveTab(page, { view: { ...READY, mcp_url: 42 } });
  await expect(panel(page).getByRole('alert')).toContainText('Could not read the connection details');
});

// ---- Use your agent: the four cards, the how-to panel and the side column -------------------------------------------------------------------

const CHAT = 'https://app.agentogami.com/chat/orders-helper-ab3k7q';
const SNIPPET = '<script src="https://app.agentogami.com/widget.js" data-key="gl0123456789abcdef012345" async></script>';
const publicLive = (over: Record<string, unknown> = {}) => ({ public_chat: 'ready', public_link: 'on', chat_url: CHAT, snippet: SNIPPET, can_stop: true, ...over });
const card = (page: Page, name: string) => panel(page).getByRole('article', { name, exact: true });

test('U1 four cards say what is on and give each address to copy: the chat page, the website widget, the API and MCP', async ({ page }) => {
  const errors = pageErrors(page);
  await liveTab(page, { view: READY_MCP }, publicLive());
  await expect(panel(page).getByRole('heading', { name: 'Use your agent', level: 2 })).toBeVisible();
  await expect(panel(page).getByRole('group', { name: 'Ways to use this agent' }).getByRole('article')).toHaveCount(4);
  for (const name of ['Chat page', 'Website widget', 'API', 'MCP']) await expect(card(page, name)).toContainText('On · answering');
  await expect(card(page, 'Chat page')).toContainText(CHAT);
  await card(page, 'Chat page').getByRole('button', { name: 'Copy link' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(CHAT);
  await expect(card(page, 'Chat page').getByRole('link', { name: 'Open chat page' })).toHaveAttribute('href', CHAT);
  await expect(card(page, 'Website widget')).toContainText('data-key="gl0123456789abcdef012345"');
  await card(page, 'Website widget').getByRole('button', { name: 'Copy' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(SNIPPET);
  await expect(card(page, 'API')).toContainText(BASE);
  await card(page, 'API').getByRole('button', { name: 'Copy the base URL' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(BASE);
  await expect(card(page, 'MCP')).toContainText(MCP_URL);
  expect(await noSideways(page)).toBe(true);
  expect(errors).toEqual([]);
});

test('U2 a card whose way is not on says Off and shows no address: the public link off, no MCP, a server that does not serve agents', async ({ page }) => {
  await liveTab(page, { view: READY }, publicLive({ public_link: 'off', chat_url: null, snippet: null }));
  await expect(card(page, 'Chat page')).toContainText('Off');
  await expect(card(page, 'Chat page')).not.toContainText('On · answering');
  await expect(card(page, 'Chat page')).not.toContainText(CHAT);
  await expect(card(page, 'Chat page').getByRole('button', { name: 'Turn on the public link' })).toBeVisible();   // the switch is the card's own
  await expect(card(page, 'Website widget')).toContainText('Off');
  await expect(card(page, 'Website widget')).toContainText('Turn the public link on in the Chat page card first');
  await expect(card(page, 'API')).toContainText('On · answering');
  await expect(card(page, 'MCP')).toContainText('Off');
  await expect(card(page, 'MCP')).toContainText('MCP is not on for this agent yet');
  await expect(card(page, 'MCP')).not.toContainText('/mcp');
});

test('U2b before the agent is live the API and MCP cards say why, with the host\'s own title, and offer no address', async ({ page }) => {
  await liveTab(page, { view: OTHER('not_live') }, { status: 'not_live' });
  await expect(card(page, 'API')).toContainText('Off');
  await expect(card(page, 'API')).toContainText('Not live yet');
  await expect(card(page, 'MCP')).toContainText('Not live yet');
  await expect(card(page, 'Chat page')).toContainText('Off');
  await expect(panel(page).getByRole('button', { name: 'Create key' })).toHaveCount(0);
});

test('U3 Stop and the public-link switch are on the Chat page card: the host receives each, and the Stop says what it stops and asks first', async ({ page }) => {
  await liveTab(page, { view: READY }, publicLive());
  const posts: string[] = [];
  await page.route(url => /\/designer\/live\/(stop|public-link)$/.test(url.pathname), route => {
    const request = route.request();
    posts.push(`${new URL(request.url()).pathname.split('/').at(-1)} ${JSON.stringify(request.postDataJSON()).includes('"on":false') ? 'off' : ''}`.trim());
    return route.fulfill({ json: liveNow(publicLive(request.url().endsWith('/stop') ? { status: 'stopped', can_stop: false, can_start: true } : { public_link: 'off', chat_url: null, snippet: null })) });
  });
  await card(page, 'Chat page').getByRole('button', { name: 'Turn off the public link' }).click();
  await expect.poll(() => posts).toEqual(['public-link off']);
  await expect(card(page, 'Chat page').getByRole('button', { name: 'Turn on the public link' })).toBeVisible();
  // the Stop names what it stops, and asks before the request: cancelling sends nothing
  await card(page, 'Chat page').getByRole('button', { name: 'Stop the agent', exact: true }).click();
  const ask = page.getByRole('dialog', { name: 'Stop the agent?' });
  await expect(ask).toContainText('Visitors will see the agent as unavailable until you start it again.');
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(ask).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(posts, 'cancelling the Stop sent nothing').toEqual(['public-link off']);
  await card(page, 'Chat page').getByRole('button', { name: 'Stop the agent', exact: true }).click();
  await ask.getByRole('button', { name: 'Stop the agent', exact: true }).click();
  await expect.poll(() => posts).toEqual(['public-link off', 'stop']);
  await expect(card(page, 'Chat page').getByRole('button', { name: 'Start again' })).toBeVisible();
});

test('U3c once the Stop is confirmed, the API and MCP cards turn Off and drop their addresses at once, as the Chat page card does', async ({ page }) => {
  const mock = await liveTab(page, { view: READY_MCP }, publicLive());
  await page.route(url => url.pathname.endsWith('/designer/live/stop'), route => {
    mock.view = OTHER('off');   // the host answers the connect read as stopped from now on
    return route.fulfill({ json: liveNow(publicLive({ status: 'stopped', can_stop: false, can_start: true })) });
  });
  for (const name of ['API', 'MCP']) await expect(card(page, name)).toContainText('On · answering');
  await card(page, 'Chat page').getByRole('button', { name: 'Stop the agent', exact: true }).click();
  await page.getByRole('dialog', { name: 'Stop the agent?' }).getByRole('button', { name: 'Stop the agent', exact: true }).click();
  await expect(card(page, 'Chat page').getByRole('button', { name: 'Start again' })).toBeVisible();
  for (const name of ['API', 'MCP']) {
    await expect(card(page, name)).not.toContainText('On · answering');
    await expect(card(page, name)).toContainText('Off');
    await expect(card(page, name)).not.toContainText(SLUG);
  }
});

test('U3d the API and MCP cards follow the agent when its live state settles after the click, as the real host answers: stop then start', async ({ page }) => {
  // The real host answers the click with "stopping" or "starting" while its connect read still says the old state; the new state comes
  // only when the live view settles (walk 2026-12-15: the cards kept "On · answering" after a Stop until a reload).
  const host = { live: liveNow(publicLive()) as unknown, current: { resolved: null, version: 2 } };
  await agentHost(page, host);
  const mock = await connectRoutes(page, { view: READY_MCP });
  await page.route(url => /\/designer\/live\/(stop|start)$/.test(url.pathname), route => {
    const stop = route.request().url().endsWith('/stop');
    host.live = liveNow(publicLive(stop ? { status: 'stopping', can_stop: false, can_start: false } : { status: 'starting', can_stop: false, can_start: false }));
    return route.fulfill({ json: host.live });
  });
  await page.goto(`/workspaces/${wid}/agent/use?how=api`);
  for (const name of ['API', 'MCP']) await expect(card(page, name)).toContainText('On · answering');
  await card(page, 'Chat page').getByRole('button', { name: 'Stop the agent', exact: true }).click();
  await page.getByRole('dialog', { name: 'Stop the agent?' }).getByRole('button', { name: 'Stop the agent', exact: true }).click();
  await page.waitForTimeout(500);
  for (const name of ['API', 'MCP']) await expect(card(page, name), 'still stopping: the host has not changed its answer yet').toContainText('On · answering');
  // the host settles: the live view says stopped and the connect read says Off
  mock.view = OTHER('off');
  host.live = liveNow(publicLive({ status: 'stopped', can_stop: false, can_start: true }));
  for (const name of ['API', 'MCP']) {
    await expect(card(page, name)).not.toContainText('On · answering', { timeout: 10_000 });
    await expect(card(page, name)).toContainText('Off');
  }
  // a stopped agent's widget is not "Not set up yet": it says the chat box comes back with a start
  await expect(card(page, 'Website widget')).toContainText('The agent is stopped.');
  await expect(card(page, 'Website widget')).not.toContainText('Not set up yet');
  await card(page, 'Chat page').getByRole('button', { name: 'Start again' }).click();
  await page.waitForTimeout(500);
  for (const name of ['API', 'MCP']) await expect(card(page, name), 'still starting').toContainText('Off');
  mock.view = READY_MCP;
  host.live = liveNow(publicLive());
  for (const name of ['API', 'MCP']) await expect(card(page, name)).toContainText('On · answering', { timeout: 10_000 });
});

test('U3b reached from "Stop <name>" (the plan\'s live agents are in use), the page asks the Stop confirmation once, and stops nothing by itself', async ({ page }) => {
  await agentHost(page, { live: liveNow(publicLive()), current: { resolved: null, version: 2 } });
  await connectRoutes(page, { view: READY });
  const posts: string[] = [];
  await page.route(url => /\/designer\/live\/stop$/.test(url.pathname), route => { posts.push('stop'); return route.fulfill({ json: liveNow(publicLive({ status: 'stopped', can_stop: false, can_start: true })) }); });
  await page.goto(`/workspaces/${wid}/agent/use?stop=1`);
  const ask = page.getByRole('dialog', { name: 'Stop the agent?' });
  await expect(ask).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/workspaces/${wid}/agent/use$`));   // asked once: a reload does not ask again
  await page.waitForTimeout(300);
  expect(posts).toEqual([]);
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(ask).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(posts, 'cancelling sent nothing').toEqual([]);
});

test('U4 the side column keeps the limits (the daily spending limit too) and links the guides on GitHub, and says what a self-hosted install changes', async ({ page }) => {
  await agentHost(page, { live: liveNow(publicLive()), current: { resolved: null, version: 1 } });
  await page.route(`**/api/workspaces/${wid}/brain/transcript`, route => route.fulfill({ json: { session_id: `brain:${wid}`, latest_run_id: 'run-1', messages: [
    { role: 'assistant', parts: [{ kind: 'build', id: 'run-1:1:0:build', decision: 'approved', purpose: 'Answer questions about orders', knowledge_sources: [],
      connections: [], per_run_cap: 'USD 0.80', per_day_cap: 'USD 5.00', self_test_cap: 'USD 1.00', decided_at: '2026-12-11T07:30:00+00:00' }] }] } }));
  await connectRoutes(page, { view: READY_MCP });
  await page.goto(`/workspaces/${wid}/agent/use`);
  const side = panel(page).getByRole('complementary');
  const limits = side.getByRole('group', { name: 'Limits' });
  await expect(limits).toContainText('30 questions a minute for each key');
  await expect(limits).toContainText('Daily spending limit: USD 5.00');
  await expect(limits).toContainText('Spending limit per answer: USD 0.80');
  const guides = side.getByRole('region', { name: 'Guides' });
  const base = 'https://github.com/agentogami/agentogami/blob/main/docs';
  await expect(guides.getByRole('link')).toHaveText([/Use your agent/, /MCP and tools/, /Self-hosting/]);
  for (const file of ['USE-YOUR-AGENT.md', 'MCP-AND-TOOLS.md', 'SELF-HOSTING.md']) await expect(guides.locator(`a[href="${base}/${file}"]`)).toHaveAttribute('rel', /noopener/);
  await expect(side.getByRole('region', { name: 'Self-hosted?' })).toContainText('every address here starts with your own domain');
});

test('U5 the how-to panel: the widget tab has its three steps, the snippet and the allowed websites; ?how= opens a tab; a card\'s How to use it opens its own', async ({ page }) => {
  await liveTab(page, { view: READY_MCP }, publicLive({ allowed_origins: ['https://shop.example'] }), 'widget');
  const how = panel(page).getByRole('region', { name: 'How to use it' });
  await expect(how.getByRole('tab')).toHaveText(['Chat page', 'Website widget', 'API', 'MCP']);
  await expect(how.getByRole('tab', { name: 'Website widget', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(how.getByRole('list', { name: 'Three steps' }).filter({ visible: true }).getByRole('listitem')).toHaveCount(3);
  await expect(how.getByRole('group', { name: 'Embed snippet' })).toContainText('data-key="gl0123456789abcdef012345"');
  await expect(how.getByRole('form', { name: 'Allow a website' })).toBeVisible();
  await expect(how).toContainText('https://shop.example');
  await card(page, 'MCP').getByRole('button', { name: 'How to use it' }).click();
  await expect(how.getByRole('tab', { name: 'MCP', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(how.getByRole('tabpanel').filter({ visible: true }).getByRole('group', { name: 'Use it from an AI app (MCP)' })).toBeVisible();
  // the widget has no looks to choose from: nothing here offers a bubble, a side panel or an inline box
  await expect(panel(page)).not.toContainText(/bubble|inline box|side panel/i);
});

test('U6 an agent that is not live yet: the Chat page tab says to review and go live, and no switch does nothing', async ({ page }) => {
  await liveTab(page, { view: OTHER('not_live') }, { status: 'not_live', can_stop: false }, 'chat');
  await expect(card(page, 'Chat page').getByRole('link', { name: 'Review and go live' })).toHaveAttribute('href', `/workspaces/${wid}/agent/design`);
  await expect(card(page, 'Chat page').getByRole('button')).toHaveCount(1);   // only "How to use it"
  await expect(card(page, 'Website widget').getByRole('button')).toHaveCount(1);
});

// Evidence pictures of the tab: each way of the how-to panel at a desktop and a phone width (only when SHOT_DIR is set).
for (const [size, label] of [[{ width: 1440, height: 2400 }, '1440'], [{ width: 390, height: 2900 }, '390']] as const) for (const how of ['chat', 'widget', 'api', 'mcp'] as const) {
  test(`U7 pictures: the Use your agent tab on the ${how} way at ${label} px`, async ({ page }) => {
    test.skip(!process.env.SHOT_DIR, 'pictures are taken only when SHOT_DIR is set');
    await page.setViewportSize(size);
    await agentHost(page, { live: liveNow(publicLive({ allowed_origins: ['https://shop.example'], knowledge_chunks: 128 })), current: { resolved: null, version: 2 } });
    await page.route(`**/api/workspaces/${wid}/brain/transcript`, route => route.fulfill({ json: { session_id: `brain:${wid}`, latest_run_id: 'run-1', messages: [
      { role: 'assistant', parts: [{ kind: 'build', id: 'run-1:1:0:build', decision: 'approved', purpose: 'Answer questions about orders', knowledge_sources: [],
        connections: [], per_run_cap: 'USD 0.80', per_day_cap: 'USD 5.00', self_test_cap: 'USD 1.00', decided_at: '2026-12-11T07:30:00+00:00' }] }] } }));
    await connectRoutes(page, { view: READY_MCP });
    await page.goto(`/workspaces/${wid}/agent/use?how=${how}`);
    await expect(card(page, 'MCP')).toContainText(MCP_URL);
    await expect(panel(page).getByRole('group', { name: 'Limits' })).toContainText('Daily spending limit: USD 5.00');
    await page.waitForTimeout(600);
    await shot(page, `use-your-agent-${how}-${label}`);
  });
}
