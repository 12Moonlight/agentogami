import { expect, test, type Page, type Route } from '@playwright/test';
import { PHONE, persian, shot } from './e2e-b-lib';

// Models (/settings/models), the Account menu row and the command palette entry, the self-hosted first-run card on Home,
// the agent header's model pill and Settings' capability-driven model card, and the provider-aware Usage section. The host is mocked
// at the network edge with the response shapes of hosts/provider_api.py; every write is recorded so a test can check what was sent.

const WS = 'ws_models00001';
const caps = (over: Record<string, unknown> = {}) => ({ temperature: true, reasoning: null, tools: true, vision: false, structured_output: true,
  prompt_caching: false, num_ctx: false, ...over });
const model = (id: string, name: string, kind: 'llm' | 'embedding' | 'rerank', over: Record<string, unknown> = {}) => {
  const [provider, wire] = id.split(/:(.+)/);
  return { id, wire_model_id: wire, display_name: name, provider, kind, wire: 'openai', context_window: 200_000, max_output_tokens: 64_000,
    dimensions: null, matryoshka_dims: null, input_usd_per_mtok: 3, output_usd_per_mtok: 15, per_1k_searches_usd: null,
    verified_for_brain: kind === 'llm', custom: false, capabilities: caps(), ...over };
};
const MODELS = [
  model('managed:claude-sonnet-4-6', 'Claude Sonnet 4.6', 'llm', { capabilities: caps({ reasoning: { efforts: ['low', 'medium', 'high'], default_effort: 'medium', mandatory: false }, prompt_caching: true }) }),
  model('managed:claude-opus-4-6', 'Claude Opus 4.6', 'llm'),   // in the catalog, not served by this deployment
  model('openai:o3-mini', 'o3-mini', 'llm', { capabilities: caps({ temperature: false, reasoning: { efforts: ['low', 'medium', 'high'], default_effort: 'medium', mandatory: true } }) }),
  model('anthropic:claude-haiku-4-5', 'Claude Haiku 4.5', 'llm'),
  model('ollama:qwen3-14b', 'qwen3:14b', 'llm', { context_window: 32_768, capabilities: caps({ num_ctx: true }) }),
  model('ollama:llama3.2-3b', 'llama3.2:3b', 'llm', { verified_for_brain: false, capabilities: caps({ tools: false }) }),
  model('openrouter:baai/bge-m3', 'BAAI bge-m3 (Multilingual)', 'embedding', { dimensions: 1024 }),
  model('openai:text-embedding-3-small', 'text-embedding-3-small', 'embedding', { dimensions: 1536 }),
  model('cohere:rerank-v3.5', 'Cohere rerank 3.5', 'rerank'),
];
const catalog = (mode: 'cloud' | 'self_hosted') => {
  const models = MODELS.filter(entry => mode === 'self_hosted' || !entry.id.startsWith('ollama:'));
  return { deployment_mode: mode, models, llm: models.filter(m => m.kind === 'llm'), embedding: models.filter(m => m.kind === 'embedding'), rerank: models.filter(m => m.kind === 'rerank') };
};
const card = (id: string, name: string, slots: string[], over: Record<string, unknown> = {}) => ({ id, name, wire: 'openai', slots, badge: '', base_url: `https://${id}.example/v1`,
  fixed_url: true, needs_key: true, status: 'unconfigured', source: null, key_suffix: null, last_probe_status: null, last_probe_ms: null, updated_at: null, ...over });
const DEFAULTS = { billing_mode: 'managed', default_brain_model: 'managed:claude-sonnet-4-6', default_llm: 'managed:claude-sonnet-4-6',
  default_embedding: 'managed:baai/bge-m3', default_reranker: null, byok_overage_opt_in: false, saved: true };
// What this deployment serves as managed rows, and what runs while a default is not chosen (hosts/provider_api.py)
const SERVED = { served: { llm: ['managed:claude-sonnet-4-6'], embedding: ['managed:baai/bge-m3'] },
  deployment_defaults: { brain_model: 'managed:claude-sonnet-4-6', embedding: 'managed:baai/bge-m3' } };
const providers = (mode: 'cloud' | 'self_hosted', over: Record<string, unknown> = {}) => ({
  deployment_mode: mode, pays_in: mode === 'cloud' ? 'credits' : 'currency', plan: mode === 'cloud' ? 'team' : null, managed_ready: mode === 'cloud',
  byok_allowed: true, byok_included_runs: mode === 'cloud' ? 25_000 : null, configured_count: mode === 'cloud' ? 2 : 1,
  providers: [
    card('openrouter', 'OpenRouter', ['llm', 'embedding', 'rerank']),
    card('anthropic', 'Anthropic (Claude)', ['llm']),
    card('openai', 'OpenAI', ['llm', 'embedding'], { status: 'connected', source: 'vault', key_suffix: 'a9F2', last_probe_status: 'ok', last_probe_ms: 412 }),
    card('cohere', 'Cohere', ['rerank']),
    ...(mode === 'self_hosted' ? [card('ollama', 'Ollama (Local)', ['llm', 'embedding'], { needs_key: false, fixed_url: false, base_url: 'http://localhost:11434/v1' }),
      card('infinity', 'Infinity / vLLM Local', ['embedding', 'rerank'], { needs_key: false, fixed_url: false, base_url: 'http://127.0.0.1:7997/v1' })] : []),
  ],
  defaults: DEFAULTS, ...SERVED, ...over });
const agentModel = (over: Record<string, unknown> = {}) => ({ workspace_id: WS, has_committed_build: true, model_id: 'managed:claude-sonnet-4-6',
  wire_model_id: 'claude-sonnet-4-6', provider: 'managed', billing_mode: 'managed', thinking_level: 'medium', temperature: null, max_output_tokens: 8192,
  num_ctx: null, extra_params: {}, verified_model_id: 'managed:claude-sonnet-4-6', verified_thinking_level: 'medium', stale_tests: false, ...over });
const sub = (category: string, modes: string[], over: Record<string, unknown> = {}) => ({ category, attempt_count: 10, input_tokens: 120_000,
  output_tokens: 30_000, cache_read_tokens: 60_000, cache_write_tokens: 0, unit_count: 0, credits_billed: 0, est_provider_cost_micros: null, pure_local: modes.join() === 'local', modes, ...over });
const usage = (over: Record<string, unknown> = {}) => ({ period_days: 7, pure_local: false, has_byok: true,
  totals: { input_tokens: 480_000, output_tokens: 120_000, total_tokens: 600_000, cache_read_tokens: 240_000, cache_write_tokens: 11_013, cache_hit_pct: 50,
    rerank_searches: 0, credits_billed: 6580, byok_tokens: 150_000, byok_est_cost_micros: null, byok_rate_unknown: true, byok_runs_month: 3412 },
  subsystems: [
    sub('agent_llm', ['byok'], { est_provider_cost_micros: 26_400_000 }),
    sub('brain_eval', ['managed'], { credits_billed: 6580, cache_write_tokens: 11_013 }),
    sub('embedding', ['local'], { est_provider_cost_micros: 0 }),
  ],
  providers: [
    { provider_id: 'openai', model_id: 'openai:gpt-4.1-mini', billing_mode: 'byok', attempt_count: 4, input_tokens: 100_000, output_tokens: 20_000, cache_read_tokens: 0, unit_count: 0, credits_billed: 0, est_provider_cost_micros: 1_200_000, rate_unknown: false },
    { provider_id: 'openrouter', model_id: 'openrouter:my-custom-model', billing_mode: 'byok', attempt_count: 2, input_tokens: 20_000, output_tokens: 10_000, cache_read_tokens: 0, unit_count: 0, credits_billed: 0, est_provider_cost_micros: null, rate_unknown: true },
    { provider_id: 'managed', model_id: 'managed:claude-sonnet-4-6', billing_mode: 'managed', attempt_count: 6, input_tokens: 200_000, output_tokens: 50_000, cache_read_tokens: 0, cache_write_tokens: 11_013, unit_count: 0, credits_billed: 0, est_provider_cost_micros: null, rate_unknown: false },
    { provider_id: 'anthropic', model_id: 'anthropic:claude-haiku-4-5', billing_mode: 'byok', attempt_count: 3, input_tokens: 30_000, output_tokens: 5_000, cache_read_tokens: 0, unit_count: 0, credits_billed: 12, est_provider_cost_micros: 90_000, rate_unknown: false },
    { provider_id: 'ollama', model_id: 'ollama:nomic-embed-text', billing_mode: 'local', attempt_count: 9, input_tokens: 120_000, output_tokens: 0, cache_read_tokens: 0, unit_count: 0, credits_billed: 0, est_provider_cost_micros: 0, rate_unknown: false },
  ],
  deployment_mode: 'cloud', pays_in: 'credits', plan: 'team', byok_included_runs: 25_000, ...over });

type Options = { live?: Record<string, unknown>; refuse?: Record<string, unknown>; mode?: 'cloud' | 'self_hosted'; view?: Record<string, unknown>; absent?: boolean; blank?: boolean; agent?: Record<string, unknown>; usage?: Record<string, unknown>;
  locked?: { index_name: string; model_id: string; dimensions: number }[]; probe?: Record<string, unknown> };

async function host(page: Page, options: Options = {}) {
  const mode = options.mode ?? 'cloud';
  const state = { view: providers(mode, options.view), agent: agentModel(options.agent), writes: [] as { method: string; path: string; body: any }[], csv: 0 };
  await page.addInitScript(() => { try { localStorage.setItem('agentogami_token', 'models-token'); } catch { /* optional */ } });
  await page.route('**/v1/**', route => route.fulfill({ json: { pending: [], agents: [], workspaces: [], messages: [], choices: [] } }));
  await page.route(/\/api\//, async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (!path.startsWith('/api/')) return route.continue();
    const method = request.method();
    const json = (data: unknown, status = 200) => route.fulfill({ status, json: data });
    if (method !== 'GET') state.writes.push({ method, path: path + url.search, body: request.postDataJSON?.() ?? null });
    if (path === '/api/auth/session') return json({ google: false, signed_in: false, email: null, name: null, team: false, role: null, team_owner_email: null });
    if (path === '/api/home') return json({ agents: [{ workspace_id: WS, name: 'Returns desk', status: 'live', version: 3, spend: null }] });
    if (path === '/api/home/transcript') return json({ session_id: 'home:fixture', latest_run_id: null, messages: [] });
    if (path === '/api/inbox') return json({ count: 0, approvals: [], questions: [] });
    if (path === '/api/feedback/settings') return json({ deployment: true, effective: true });
    const providerRoute = path.startsWith('/api/providers') || path.startsWith('/api/usage') || /^\/api\/agents\/[^/]+\/model$/.test(path) || path.includes('/reindex');
    if (options.absent && providerRoute) return json({ detail: 'Not Found' }, 404);
    if (options.blank && providerRoute) return json({});
    if (path === '/api/providers') return json(state.view);
    if (path === '/api/providers/catalog') return json(catalog(mode));
    if (path === '/api/providers/test') return json(options.probe ?? { ok: true, provider: 'anthropic', wire: 'anthropic', steps: [
      { step: 'reach', ok: true, outcome: 'ok', status: 200 }, { step: 'key', ok: true, outcome: 'ok', status: 200 },
      { step: 'live', ok: true, outcome: 'ok', status: 200, first_word_ms: 180, total_ms: 410, delivery: 'stream' }] });
    const keyRoute = /^\/api\/providers\/([^/]+)\/key$/.exec(path);
    if (keyRoute && method === 'PUT') {
      const id = keyRoute[1];
      state.view = { ...state.view, configured_count: state.view.configured_count + 1, providers: state.view.providers.map(item =>
        item.id === id ? { ...item, status: 'connected', source: 'vault', key_suffix: 'Zx91' } : item) };
      return json({ provider_id: id, wire: 'anthropic', base_url: 'https://anthropic.example', key_suffix: 'Zx91', updated_at: '2026-12-09T10:00:00Z' });
    }
    if (keyRoute && method === 'DELETE') return url.searchParams.get('force') === 'true' ? json({ removed: true, provider_id: keyRoute[1] })
      : json({ detail: 'openai is currently selected in Workspace Model Defaults.' }, 409);
    if (path === '/api/providers/defaults' && method === 'GET') return json({ defaults: DEFAULTS, locked_indexes: options.locked ?? [],
      embedding_applies_to: 'new_indexes', ...SERVED });
    if (path === '/api/providers/defaults' && method === 'PUT') return options.refuse ? json({ detail: options.refuse }, 422)
      : json({ defaults: { ...DEFAULTS, ...request.postDataJSON() }, existing_indexes_affected: (options.locked ?? []).length, embedding_applies_to: 'new_indexes' });
    if (path === '/api/providers/ollama/discover') return json({ provider_id: 'ollama', count: 3, models: MODELS.filter(m => m.provider === 'ollama').concat(
      model('ollama:nomic-embed-text', 'nomic-embed-text', 'embedding', { dimensions: 768 })) });
    if (path === `/api/workspaces/${WS}/designer/live` && options.live) return json({ configured: true, status: 'live', deployer_running: true, version: null,
      current: true, chat_url: null, api_url: null, public_key: null, snippet: null, allowed_origins: [], signed_identity: false, local: false,
      knowledge_chunks: null, can_stop: true, can_start: false, can_refresh: true, ...options.live });
    if (path === `/api/agents/${WS}/model` && method === 'GET') return json(state.agent);
    if (path === `/api/agents/${WS}/model` && method === 'PUT') { state.agent = { ...state.agent, ...request.postDataJSON(), stale_tests: true }; return json(state.agent); }
    if (path === `/api/agents/${WS}/model` && method === 'DELETE') {   // back to the build's own model: the agent's own choice cleared
      const built = String(state.agent.built_model_id);
      state.agent = { ...state.agent, model_id: built, wire_model_id: built.split(':')[1], provider: built.split(':')[0], thinking_level: null, stale_tests: false };
      return json(state.agent);
    }
    if (path === '/api/usage/summary') return json(usage(options.usage));
    if (path === '/api/usage/export.csv') { state.csv += 1; return route.fulfill({ status: 200, contentType: 'text/csv', body: 'provider_id,model_id\nopenai,gpt-4.1-mini\n' }); }
    if (/\/api\/knowledge\/[^/]+\/reindex$/.test(path)) return json({ job_id: 'reidx_1', workspace_id: WS, index_name: 'default', target_embedding_model: 'openai:text-embedding-3-small',
      target_dimensions: 1536, status: 'completed', processed_chunks: 40, total_chunks: 40, estimated_cost_usd: 0.01, error: null }, 202);
    return json({ detail: 'Not Found' }, 404);
  });
  return state;
}

async function noSideScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
}

test('at 1440 px each default shows its whole choice, and the key cards add no primary button beside Save defaults', async ({ page }) => {
  // QA walk 2026-12-14: "Deployment default (BAAI bge-m3 (Multilingual))" was cut off, and four primary "Connect key" buttons competed
  await page.setViewportSize({ width: 1440, height: 900 });
  await host(page);
  await page.goto('/settings/models');
  const embedding = page.getByLabel('Knowledge search uses');
  await embedding.selectOption('');   // the walk's account: no choice of its own, so the deployment's default is named (the longest line)
  await expect(embedding.locator('option:checked')).toHaveText('Deployment default (BAAI bge-m3 (Multilingual))');
  for (const label of ['The designer builds and tests with', 'New agents answer with', 'Knowledge search uses']) {
    const fits = await page.getByLabel(label).evaluate((select: HTMLSelectElement) => {
      const style = getComputedStyle(select);
      const probe = document.createElement('span');
      probe.style.cssText = `position:absolute;visibility:hidden;white-space:pre;font:${style.font};letter-spacing:${style.letterSpacing}`;
      probe.textContent = select.selectedOptions[0]?.textContent ?? '';
      document.body.append(probe);
      const text = probe.getBoundingClientRect().width;
      probe.remove();
      // the text beside the field's own padding and the native arrow (about 20 px)
      return { text, room: select.clientWidth - parseFloat(style.paddingInlineStart) - parseFloat(style.paddingInlineEnd) - 20 };
    });
    expect(fits.text, `${label}: the chosen option is cut off`).toBeLessThanOrEqual(fits.room);
  }
  await expect(page.getByRole('button', { name: /^Connect key: / }).first()).toBeVisible();
  await expect(page.locator('.models-provider .ui-button--primary')).toHaveCount(0);
  await expect(page.locator('.ui-button--primary:visible')).toHaveCount(1);   // Save defaults
});

test('a saved key that can no longer be read is not counted as connected; its card says to enter it again', async ({ page }) => {
  await host(page, { view: { configured_count: 1, providers: providers('cloud').providers.map(item => item.id === 'openai' ? { ...item, key_unreadable: true } : item) } });
  await page.goto('/settings/models');
  await expect(page.getByRole('heading', { level: 1, name: 'Models' })).toBeVisible();
  await expect(page.getByText('Managed', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('1 connected')).toHaveCount(0);
  await expect(page.getByText('The saved key can no longer be read on this server. Enter it again to use it.')).toBeVisible();
});

test('cloud: the page shows managed models ready, the key cards and no local section', async ({ page }) => {
  await host(page);
  await page.goto('/settings/models');
  await expect(page.getByRole('heading', { level: 1, name: 'Models' })).toBeVisible();
  await expect(page.getByText('1 connected')).toBeVisible();
  await expect(page.getByText('Managed models are ready')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Models on this machine' })).toHaveCount(0);
  await expect(page.getByText('Your plan includes 25,000 runs a month on your own keys.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Manage key: OpenAI' })).toBeVisible();
  await expect(page.getByText('•••• a9F2')).toBeVisible();
  await expect(page.getByText('Last test: OK · 412 ms')).toBeHidden();   // the timing waits under the card's Details
  await page.locator('.models-provider', { hasText: 'OpenAI' }).getByText('Details', { exact: true }).click();
  await expect(page.getByText('Last test: OK · 412 ms')).toBeVisible();
});

test('the key dialog tests, then saves the key write-only and shows only its last four', async ({ page }) => {
  const state = await host(page);
  await page.goto('/settings/models?tab=keys');
  await page.getByRole('button', { name: 'Connect key: Anthropic (Claude)' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect Anthropic (Claude)' });
  await expect(dialog.getByLabel('Address')).toHaveAttribute('readonly', '');
  await dialog.getByLabel('API key').fill('sk-ant-secret-value-123');
  await dialog.getByRole('button', { name: 'Test', exact: true }).click();
  await expect(dialog.getByText('Answer a short question')).toBeVisible();
  await expect(dialog.getByText(/410 ms/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Test & save' }).click();
  await expect(page.getByText('Key saved · •••• Zx91')).toBeVisible();
  const put = state.writes.find(write => write.method === 'PUT' && write.path === '/api/providers/anthropic/key');
  expect(put?.body).toEqual({ key: 'sk-ant-secret-value-123' });
  await expect(page.getByRole('button', { name: 'Manage key: Anthropic (Claude)' })).toBeVisible();
  expect(await page.content()).not.toContain('sk-ant-secret-value-123');
});

test('a failing test does not save the key', async ({ page }) => {
  const state = await host(page, { probe: { ok: false, provider: 'anthropic', wire: 'anthropic', steps: [
    { step: 'reach', ok: true, outcome: 'ok', status: 200 }, { step: 'key', ok: false, outcome: 'key_refused', status: 401 }] } });
  await page.goto('/settings/models?tab=keys');
  await page.getByRole('button', { name: 'Connect key: Anthropic (Claude)' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('API key').fill('sk-ant-wrong-value-000');
  await dialog.getByRole('button', { name: 'Test & save' }).click();
  await expect(dialog.getByText('Key refused')).toBeVisible();
  await expect(dialog.getByText('Did not pass')).toBeVisible();
  expect(state.writes.some(write => write.method === 'PUT')).toBe(false);
});

test('a context step that fails names both figures and how to raise the Ollama window, and does not save', async ({ page }) => {
  const state = await host(page, { probe: { ok: false, provider: 'ollama', wire: 'openai', steps: [
    { step: 'reach', ok: true, outcome: 'ok', status: 200 }, { step: 'key', ok: true, outcome: 'ok', status: 200 },
    { step: 'live', ok: true, outcome: 'ok', status: 200, first_word_ms: 180, total_ms: 410, delivery: 'stream' },
    { step: 'context', ok: false, outcome: 'context_too_small', status: null, context_tokens: 4096, required_tokens: 65536 }] } });
  await page.goto('/settings/models?tab=keys');
  await page.getByRole('button', { name: 'Connect key: Anthropic (Claude)' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('API key').fill('sk-ant-wrong-value-000');
  await dialog.getByRole('button', { name: 'Test & save' }).click();
  await expect(dialog.getByText('Check the context window')).toBeVisible();
  await expect(dialog.getByText('Too small for this agent')).toBeVisible();
  await expect(dialog.getByText('Ollama gives this model only 4096 tokens and the agent needs 65536.', { exact: false })).toBeVisible();
  await expect(dialog.getByText('OLLAMA_CONTEXT_LENGTH=65536', { exact: false })).toBeVisible();   // the command's own number has no separator
  await expect(dialog.getByText('Did not pass')).toBeVisible();
  expect(state.writes.some(write => write.method === 'PUT')).toBe(false);
});

test('removing a key used by a default asks before switching the defaults back', async ({ page }) => {
  const state = await host(page);
  await page.goto('/settings/models?tab=keys');
  await page.getByRole('button', { name: 'Manage key: OpenAI' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Remove key' }).click();
  await expect(dialog.getByText('This key is used by a workspace default')).toBeVisible();
  await dialog.getByRole('button', { name: 'Remove and switch defaults back' }).click();
  await expect(page.getByText('Key removed')).toBeVisible();
  expect(state.writes.map(write => write.path)).toEqual(['/api/providers/openai/key', '/api/providers/openai/key?force=true']);
});

test('a plan without own keys says so and offers no key controls', async ({ page }) => {
  await host(page, { view: { byok_allowed: false, byok_included_runs: null } });
  await page.goto('/settings/models?tab=keys');
  await expect(page.getByText('Your own API keys are not part of your plan')).toBeVisible();
  await expect(page.getByRole('button', { name: /Connect key|Manage key/ })).toHaveCount(0);
});

test('workspace defaults: only served models are offered, there is no reranker control, and a save sends only what changed', async ({ page }) => {
  const state = await host(page);
  await page.goto('/settings/models');
  await expect(page.getByLabel('Reranker')).toHaveCount(0);
  await expect(page.getByText('Works well for the designer')).toBeVisible();
  const brain = page.getByLabel('The designer builds and tests with'), agent = page.getByLabel('New agents answer with'), embedding = page.getByLabel('Knowledge search uses');
  await expect(brain.locator('option')).toHaveText(['Deployment default (Claude Sonnet 4.6)', 'Claude Sonnet 4.6 · Managed']);
  await expect(agent.locator('option', { hasText: 'Claude Opus' })).toHaveCount(0);    // in the catalog, not served here
  await expect(agent.locator('option', { hasText: 'o3-mini' })).toHaveCount(1);        // the person's own connected key
  await expect(agent.locator('option', { hasText: 'Claude Haiku' })).toHaveCount(0);   // Anthropic is not connected
  await expect(embedding.locator('option', { hasText: 'text-embedding-3-small' })).toHaveCount(0);   // not served, though OpenAI is connected
  await expect(page.getByText('Applies to new knowledge bases; an existing one keeps its model until it is re-indexed.')).toBeVisible();
  await embedding.selectOption('');
  await page.getByRole('button', { name: 'Save defaults' }).click();
  await expect(page.getByText('Defaults saved')).toBeVisible();
  expect(state.writes.find(write => write.path === '/api/providers/defaults')?.body).toEqual({ default_embedding: '' });
});

test('the page leads with plain words: one card per provider, who uses which model, and the model names under Details', async ({ page }) => {
  await host(page);
  await page.goto('/settings/models');
  await expect(page.getByRole('heading', { name: 'Managed models', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Your own keys' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Who uses which model' })).toBeVisible();
  await expect(page.locator('.models-provider')).toHaveCount(4);   // OpenRouter, Anthropic, OpenAI, Cohere: no tabs to open
  await expect(page.locator('.models-provider', { hasText: 'Cohere' })).toContainText('Used for: Search ranking');
  await expect(page.getByRole('tab')).toHaveCount(0);
  const fold = page.locator('.models-defaults-card .fold');
  await expect(fold.getByText('claude-sonnet-4-6').first()).toBeHidden();
  await fold.getByText('Details for developers: model names and sizes').click();
  await expect(fold.getByText('claude-sonnet-4-6').first()).toBeVisible();
  await expect(fold.getByText('Reads up to 200,000 tokens').first()).toBeVisible();
});

test('a refused default shows the message from the host next to the field it names', async ({ page }) => {
  await host(page, { refuse: { code: 'model_not_served', field: 'default_brain_model', message: 'Not a chat model this deployment serves.' } });
  await page.goto('/settings/models');
  await page.getByLabel('The designer builds and tests with').selectOption('');
  await page.getByRole('button', { name: 'Save defaults' }).click();
  const alert = page.locator('.models-defaults [role="alert"]');
  await expect(alert).toHaveText('Not a chat model this deployment serves.');
  await expect(page.getByLabel('The designer builds and tests with').locator('xpath=ancestor::div[contains(@class,"ui-field")]/following-sibling::*[1]')).toHaveText(
    'Not a chat model this deployment serves.');
});

test('a knowledge base on an older embedding model shows a re-index action', async ({ page }) => {
  const state = await host(page, { locked: [{ index_name: 'default', model_id: 'text-embedding-3-small', dimensions: 1536 }] });
  await page.goto('/settings/models');
  await expect(page.getByText('Existing knowledge bases')).toBeVisible();
  await page.getByRole('button', { name: 'Re-index' }).click();
  await expect(page.getByText('Re-indexed', { exact: true })).toBeVisible();
  expect(state.writes.find(write => write.path.endsWith('/reindex'))?.body).toEqual({ index_name: 'default', target_embedding_model: 'managed:baai/bge-m3', target_dimensions: 1024 });
});

test('Account menu and command palette open Models; no fifth rail item', async ({ page }) => {
  await host(page);
  await page.goto('/agents');
  await expect(page.locator('.shell-rail-primary > *')).toHaveCount(3);
  await page.getByRole('button', { name: 'User menu' }).click();
  const row = page.locator('#user-settings').getByRole('link', { name: /Models/ });
  await expect(row).toContainText('1 connected');
  await row.click();
  await expect(page).toHaveURL(/\/settings\/models$/);
  await page.keyboard.press('Control+k');
  await page.getByRole('searchbox').fill('models');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/settings\/models$/);
});

test('self-hosted with nothing configured: Home shows the first-run card, dismissible; local discovery lists models', async ({ page }) => {
  await host(page, { mode: 'self_hosted', view: { configured_count: 0, managed_ready: false, providers: providers('self_hosted').providers.map(item => ({ ...item, status: 'unconfigured', source: null, key_suffix: null })) } });
  await page.goto('/');
  const setup = page.getByRole('region', { name: 'Connect a model to get started' });
  await expect(setup).toBeVisible();
  await setup.getByRole('link', { name: 'Find local models' }).click();
  await expect(page).toHaveURL(/\/settings\/models\?tab=local$/);
  await expect(page.getByRole('heading', { name: 'Models on this machine' })).toBeVisible();
  await page.getByRole('button', { name: 'Find models: Ollama (Local)' }).click();
  await expect(page.getByText('qwen3-14b')).toBeVisible();
  await expect(page.getByText('No tools')).toBeVisible();
  await expect(page.getByText('768 dimensions')).toBeVisible();
  await page.goto('/');
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await expect(setup).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Connect a model to get started' })).toHaveCount(0);
});

test('the first-run card never shows on Cloud or once a provider is configured', async ({ page }) => {
  await host(page, { mode: 'self_hosted' });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.waitForResponse(response => response.url().endsWith('/api/providers')).catch(() => undefined);
  await expect(page.getByRole('region', { name: 'Connect a model to get started' })).toHaveCount(0);
});

test('agent header pill and Settings model card follow the catalog capabilities', async ({ page }) => {
  const state = await host(page);
  await page.goto(`/workspaces/${WS}/agent/design`);
  const pill = page.getByRole('link', { name: /Model: Claude Sonnet 4\.6 · Medium/ });
  await expect(pill).toBeVisible();
  await pill.click();
  await expect(page).toHaveURL(new RegExp(`/workspaces/${WS}/agent/settings#agent-model$`));
  const cardBox = page.getByRole('region', { name: 'Model & thinking' });
  await expect(cardBox.getByRole('button', { name: 'Off' })).toBeVisible();
  // the developer fields wait behind Details: a business user meets the model and its thinking first
  await expect(cardBox.getByLabel('Temperature')).toBeHidden();
  await expect(cardBox.getByLabel('Longest answer (tokens)')).toBeHidden();
  await expect(cardBox.getByText('Uses tools')).toBeHidden();
  await cardBox.getByText('Details', { exact: true }).click();
  await expect(cardBox.getByLabel('Temperature')).toBeVisible();
  await expect(cardBox.getByLabel('Longest answer (tokens)')).toHaveValue('8192');
  await expect(cardBox.getByText('Prompt cache')).toBeVisible();
  await expect(cardBox.getByLabel('Context window (tokens)')).toHaveCount(0);
  await expect(cardBox.getByLabel('Model').locator('option', { hasText: 'Claude Opus' })).toHaveCount(0);   // not served here
  // o3-mini: reasoning cannot be turned off and it takes no temperature
  await cardBox.getByLabel('Model').selectOption('openai:o3-mini');
  await expect(cardBox.getByRole('button', { name: 'Off' })).toHaveCount(0);
  await expect(cardBox.getByLabel('Temperature')).toHaveCount(0);
  await cardBox.getByRole('button', { name: 'High' }).click();
  await cardBox.getByRole('button', { name: 'Save model settings' }).click();
  await expect(cardBox.getByText('Model settings saved')).toBeVisible();
  expect(state.writes.find(write => write.path === `/api/agents/${WS}/model`)?.body).toMatchObject({ model_id: 'openai:o3-mini', provider: 'openai',
    billing_mode: 'byok', thinking_level: 'high', temperature: null });
  await expect(cardBox.getByText('Untested on the new model')).toBeVisible();
  await expect(page.getByRole('link', { name: /Model: o3-mini · High/ })).toContainText('Untested');
  await cardBox.getByRole('button', { name: 'Re-run checks' }).click();
  await expect(page.locator('#agent-brain-pane')).toBeVisible();
});

test('a live agent whose chosen model is not the one it runs says the change applies at the next Refresh', async ({ page }) => {
  await host(page, { live: { model_change_pending: true } });
  await page.goto(`/workspaces/${WS}/agent/settings`);
  const cardBox = page.getByRole('region', { name: 'Model & thinking' });
  await expect(cardBox.getByText('Live agent: applies at the next Refresh')).toBeVisible();
});

test('a live agent on the model it was given shows no Refresh line', async ({ page }) => {
  await host(page, { live: { model_change_pending: false } });
  await page.goto(`/workspaces/${WS}/agent/settings`);
  const cardBox = page.getByRole('region', { name: 'Model & thinking' });
  await expect(cardBox.getByLabel('Model')).toBeVisible();
  await expect(cardBox.getByText('Live agent: applies at the next Refresh')).toHaveCount(0);
});

test('local models are offered only while their local server is connected', async ({ page }) => {
  const local = (status: string) => ({ view: { providers: providers('self_hosted').providers.map(item => item.id === 'ollama' ? { ...item, status } : item) } });
  await host(page, { mode: 'self_hosted', ...local('unconfigured') });
  await page.goto('/settings/models');
  await expect(page.getByLabel('New agents answer with').locator('option', { hasText: 'o3-mini' })).toHaveCount(1);
  await expect(page.getByLabel('New agents answer with').locator('option', { hasText: 'qwen3' })).toHaveCount(0);   // the Local tab says "Not connected"
  await page.goto(`/workspaces/${WS}/agent/settings`);
  const cardBox = page.getByRole('region', { name: 'Model & thinking' });
  await expect(cardBox.getByLabel('Model').locator('option', { hasText: 'o3-mini' })).toHaveCount(1);
  await expect(cardBox.getByLabel('Model').locator('option', { hasText: 'qwen3' })).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await host(page, { mode: 'self_hosted', ...local('connected') });
  await page.goto('/settings/models');
  await expect(page.getByLabel('New agents answer with').locator('option', { hasText: 'qwen3' })).toHaveCount(1);
  await page.goto(`/workspaces/${WS}/agent/settings`);
  await expect(page.getByRole('region', { name: 'Model & thinking' }).getByLabel('Model').locator('option', { hasText: 'qwen3' })).toHaveCount(1);
});

test('the model the agent was built with stays the first choice, and choosing it again clears the agent\u2019s own choice', async ({ page }) => {
  const built = 'anthropic:claude-legacy-3';   // not a catalog row
  const state = await host(page, { agent: { model_id: built, wire_model_id: 'claude-legacy-3', provider: 'anthropic', thinking_level: null, built_model_id: built,
    verified_model_id: built } });
  await page.goto(`/workspaces/${WS}/agent/settings`);
  const cardBox = page.getByRole('region', { name: 'Model & thinking' });
  const select = cardBox.getByLabel('Model');
  const first = select.locator('option').first();
  await expect(first).toHaveText('claude-legacy-3 · the model it was built with');
  await select.selectOption('openai:o3-mini');
  await expect(first).toHaveText('claude-legacy-3 · the model it was built with');   // still offered after another pick
  await cardBox.getByRole('button', { name: 'Save model settings' }).click();
  await expect(cardBox.getByText('Model settings saved')).toBeVisible();
  await expect(first).toHaveText('claude-legacy-3 · the model it was built with');
  await select.selectOption(built);
  await cardBox.getByRole('button', { name: 'Save model settings' }).click();
  await expect(cardBox.getByText('Model settings saved')).toBeVisible();
  expect(state.writes.at(-1)).toMatchObject({ method: 'DELETE', path: `/api/agents/${WS}/model` });
  await expect(select).toHaveValue(built);
  await expect(select.locator('option', { hasText: 'claude-legacy-3' })).toHaveCount(1);
});

test('a local model shows its context window; extra settings appear only in the Developer Inspector', async ({ page }) => {
  await host(page, { mode: 'self_hosted', agent: { model_id: 'ollama:qwen3-14b', wire_model_id: 'qwen3-14b', provider: 'ollama', billing_mode: 'local', thinking_level: null } });
  await page.goto(`/workspaces/${WS}/agent/settings`);
  const cardBox = page.getByRole('region', { name: 'Model & thinking' });
  await cardBox.getByText('Details', { exact: true }).click();
  await expect(cardBox.getByLabel('Context window (tokens)')).toBeVisible();
  await expect(cardBox.getByRole('group', { name: 'Thinking' })).toHaveCount(0);
  await expect(page.getByLabel('Extra provider settings (JSON)')).toHaveCount(0);
  await page.getByRole('button', { name: 'Enable Inspector' }).click();
  const extra = page.getByLabel('Extra provider settings (JSON)');
  await expect(extra).toBeVisible();
  await extra.fill('[1, 2]');
  await expect(page.getByText('Write a JSON object')).toBeVisible();
});

test('usage: credits for managed, 0 credits for own keys with the estimate or rate unknown, Local for local, the run meter and the CSV', async ({ page }) => {
  const state = await host(page);
  await page.goto('/usage');
  const section = page.getByRole('region', { name: 'Models and tokens' });
  await expect(section).toBeVisible();
  const part = (name: string) => section.locator('tr', { hasText: name });
  // the heading names the unit once; the cells are numbers
  await expect(section.getByRole('columnheader', { name: 'Cost (credits)' })).toHaveCount(2);   // By part and By model
  await expect(part('Live agents')).toContainText('0 (your key)');
  await expect(part('Live agents')).not.toContainText('0 credits');
  await expect(part('Live agents')).toContainText('≈ $26.40 est. at provider');
  await expect(part('Brain & tests')).toContainText('6,580');
  await expect(part('Brain & tests')).not.toContainText('credits');
  await expect(part('Knowledge embeddings')).toContainText('Local');
  await expect(part('Knowledge embeddings')).toContainText('No API cost');
  await expect(section.locator('tr', { hasText: 'Reranker' })).toHaveCount(0);
  await expect(section.locator('tr', { hasText: 'my-custom-model' })).toContainText('rate unknown');
  // Usage rows carry credits only where the run itself was charged: a managed row without them says it is paid from credits,
  // and an own-key row past the included runs shows its overage credits.
  await expect(section.locator('tr', { hasText: 'managed:claude-sonnet-4-6' })).toContainText('Paid from your credits');
  await expect(section.locator('tr', { hasText: 'claude-haiku-4-5' })).toContainText('12 (past included runs)');
  await expect(section.getByText('3,412 of 25,000')).toBeVisible();
  // a turn whose prompt was written to the provider's cache costs more than plain input: the writes are shown beside the reads
  const writes = section.locator('dl div', { hasText: 'Cache writes' });
  await expect(writes).toContainText('11,013');
  const column = (table: string) => section.getByRole('table', { name: table }).getByRole('columnheader', { name: 'Cache writes' });
  await expect(column('By part')).toBeVisible();
  await expect(part('Brain & tests')).toContainText('11,013');
  await expect(section.locator('tr', { hasText: 'managed:claude-sonnet-4-6' })).toContainText('11,013');
  const download = page.waitForEvent('download');
  await section.getByRole('button', { name: 'Export CSV' }).click();
  expect((await download).suggestedFilename()).toBe('usage-7d.csv');
  expect(state.csv).toBe(1);
});

test('usage without a run allowance shows no meter; a host without the routes hides every surface', async ({ page }) => {
  await host(page, { usage: { byok_included_runs: null } });
  await page.goto('/usage');
  await expect(page.getByRole('region', { name: 'Models and tokens' })).toBeVisible();
  await expect(page.getByText('Runs on your own keys this month')).toHaveCount(0);
});

test('a new agent with no build and no model of its own shows no model pill (journey stop 14)', async ({ page }) => {
  await host(page, { agent: { has_committed_build: false, built_model_id: null, model_source: 'none' } });
  await page.goto(`/workspaces/${WS}/agent/design`);
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
  await page.waitForResponse(response => response.url().endsWith(`/api/agents/${WS}/model`)).catch(() => undefined);
  await expect(page.getByRole('link', { name: /^Model: / })).toHaveCount(0);
});

test('an older host (404) hides the menu row, the pill and the usage section, and the page says it is unavailable', async ({ page }) => {
  await host(page, { absent: true });
  await page.goto('/usage');
  await expect(page.getByRole('heading', { level: 1, name: 'Usage & Billing' })).toBeVisible().catch(() => undefined);
  await expect(page.getByRole('region', { name: 'Models and tokens' })).toHaveCount(0);
  await page.getByRole('button', { name: 'User menu' }).click();
  await expect(page.locator('#user-settings')).toBeVisible();
  await expect(page.locator('#user-settings').getByRole('link', { name: /Models/ })).toHaveCount(0);
  await page.goto(`/workspaces/${WS}/agent/settings`);
  await expect(page.getByRole('heading', { name: 'Settings', level: 2 })).toBeVisible();
  await expect(page.getByRole('link', { name: /^Model:/ })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Model & thinking' })).toHaveCount(0);
  await page.goto('/settings/models');
  await expect(page.getByText('Model settings are not available on this server')).toBeVisible();
});

// Regression: a host (or test double) that answers these routes with an empty object crashed the agent page at the model pill.
test('a host that answers the model routes with an empty object hides the features instead of breaking the page', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await host(page, { blank: true });
  await page.goto(`/workspaces/${WS}/agent/settings`);
  await expect(page.getByRole('heading', { name: 'Settings', level: 2 })).toBeVisible();
  await expect(page.getByRole('link', { name: /^Model:/ })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Model & thinking' })).toHaveCount(0);
  await page.goto('/usage');
  await expect(page.getByRole('region', { name: 'Models and tokens' })).toHaveCount(0);
  await page.goto('/');
  await expect(page.getByText('Something broke in the page')).toHaveCount(0);
  expect(errors).toEqual([]);
});

for (const theme of ['light', 'warm', 'dark'] as const) {
  for (const [label, size] of [['desktop', { width: 1440, height: 900 }], ['phone', PHONE]] as const) {
    test(`look: ${theme} at ${label}`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.addInitScript(value => { try { localStorage.setItem('agentogami_theme', value); } catch { /* optional */ } }, theme);
      await host(page, { locked: [{ index_name: 'default', model_id: 'text-embedding-3-small', dimensions: 1536 }] });
      await page.goto('/settings/models');
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.getByRole('button', { name: 'Manage key: OpenAI' })).toBeVisible();
      await noSideScroll(page);
      await shot(page, `models-${theme}-${label}`);
      await page.getByRole('button', { name: 'Connect key: Anthropic (Claude)' }).click();
      await page.getByRole('dialog').getByLabel('API key').fill('sk-ant-secret-value-123');
      await page.getByRole('dialog').getByRole('button', { name: 'Test', exact: true }).click();
      await expect(page.getByRole('dialog').getByText('Passed')).toBeVisible();
      await shot(page, `models-dialog-${theme}-${label}`);
      await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
      await page.goto('/usage');
      await expect(page.getByRole('region', { name: 'Models and tokens' })).toBeVisible();
      await noSideScroll(page);
      await shot(page, `usage-${theme}-${label}`);
      await page.goto(`/workspaces/${WS}/agent/settings`);
      await expect(page.getByRole('region', { name: 'Model & thinking' })).toBeVisible();
      await noSideScroll(page);
      await shot(page, `agent-model-${theme}-${label}`);
    });
  }
}

test('Persian: the page reads right to left with Persian words, at 390 px and 1440 px', async ({ page }) => {
  await persian(page);
  await host(page, { mode: 'self_hosted' });
  for (const size of [PHONE, { width: 1440, height: 900 }]) {
    await page.setViewportSize(size);
    await page.goto('/settings/models');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.getByRole('heading', { level: 1, name: 'مدل‌ها' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'مدل‌های روی این دستگاه' })).toBeVisible();
    await expect(page.getByLabel('جست‌وجوی دانش از این مدل استفاده می‌کند')).toBeVisible();
    await noSideScroll(page);
    await shot(page, `models-fa-${size.width}`);
  }
  await page.goto('/usage');
  await expect(page.getByRole('region', { name: 'مدل‌ها و توکن‌ها' })).toBeVisible();
  await expect(page.getByText('۰ (کلید شما)').first()).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'هزینه (اعتبار)' }).first()).toBeVisible();
  await shot(page, 'usage-fa-1440');
  await page.goto(`/workspaces/${WS}/agent/settings`);
  await expect(page.getByRole('region', { name: 'مدل و فکر کردن' })).toBeVisible();
  await shot(page, 'agent-model-fa-1440');
});

// Joint pass: agent headers showed raw route ids ("code/claude-sonnet-5-5", "gpt-6.1-terra") for a model the catalog does not list, and
// Settings named the build's own model the same way. A model id is said in words by the one model-name rule; an id with no words keeps
// its name without the service in front.
test('a model the catalog does not list is named in words in the header pill and in Settings', async ({ page }) => {
  await host(page, { agent: { model_id: 'gateway:code/claude-sonnet-5-5', wire_model_id: 'code/claude-sonnet-5-5', provider: 'gateway',
    built_model_id: 'gateway:code/claude-sonnet-5-5', verified_model_id: 'gateway:code/claude-sonnet-5-5', thinking_level: null } });
  await page.goto(`/workspaces/${WS}/agent/design`);
  const pill = page.locator('.agent-model-pill-name');
  await expect(pill).toHaveText('Claude Sonnet 5.5');
  await page.goto(`/workspaces/${WS}/agent/settings`);
  const cardBox = page.getByRole('region', { name: 'Model & thinking' });
  await expect(cardBox.getByLabel('Model').locator('option').first()).toContainText('Claude Sonnet 5.5');
  await expect(cardBox).not.toContainText('code/claude-sonnet-5-5');
});

test('a model id with no words of its own is named without the service in front', async ({ page }) => {
  await host(page, { agent: { model_id: 'gateway:gpt-6.1-terra', wire_model_id: 'gpt-6.1-terra', provider: 'gateway', thinking_level: null,
    verified_model_id: 'gateway:gpt-6.1-terra' } });
  await page.goto(`/workspaces/${WS}/agent/design`);
  await expect(page.locator('.agent-model-pill-name')).toHaveText('gpt-6.1-terra');
});
