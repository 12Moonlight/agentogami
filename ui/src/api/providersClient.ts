import { ApiFixError, requestJson, requestWithAuth } from './client';
import { friendlyModel } from '../components/modelName';

// Models & Providers, the per-agent model and the usage summary. The host answers these routes with plain JSON (hosts/provider_api.py,
// hosts/knowledge_reindex.py); there is no Pydantic response model to generate, so the shapes below mirror that file and are read as
// they come. A 404 means a host without these routes (an older install): the reads return `null` and every surface hides itself.

export type DeploymentMode = 'cloud' | 'self_hosted';
export type BillingMode = 'managed' | 'byok' | 'local';
export type ProviderSlot = 'llm' | 'embedding' | 'rerank';

export type ProviderCard = {
  id: string; name: string; wire: string; slots: ProviderSlot[]; badge: string; base_url: string; fixed_url: boolean; needs_key: boolean;
  status: 'connected' | 'unconfigured'; key_unreadable?: boolean; source: 'vault' | 'env' | null; key_suffix: string | null;
  last_probe_status: string | null; last_probe_ms: number | null; updated_at: string | null;
};
export type ProviderDefaults = {
  billing_mode: BillingMode; default_brain_model: string; default_llm: string; default_embedding: string;
  default_reranker: string | null; byok_overage_opt_in: boolean;
};
/** The managed rows this deployment serves (`managed:<model>`, the only ids a default or a managed agent model may name), and what runs
 * while a default is not chosen (an empty id): the deployment's brain model and the model new knowledge indexes are made with. */
export type ServedModels = { llm: string[]; embedding: string[] };
export type DeploymentDefaults = { brain_model: string; embedding: string };
export type ProvidersView = {
  deployment_mode: DeploymentMode; pays_in: 'credits' | 'currency'; plan: string | null; managed_ready: boolean;
  byok_allowed: boolean; byok_included_runs: number | null; configured_count: number; providers: ProviderCard[]; defaults: ProviderDefaults;
  served?: ServedModels; deployment_defaults?: DeploymentDefaults;
};

export type ReasoningCapability = { efforts: string[]; default_effort: string | null; mandatory: boolean };
export type ModelCapabilities = {
  temperature: boolean; reasoning: ReasoningCapability | null; tools: boolean; vision: boolean;
  structured_output: boolean; prompt_caching: boolean; num_ctx: boolean;
};
export type CatalogModel = {
  id: string; wire_model_id: string; display_name: string; provider: string; kind: ProviderSlot; wire: string;
  context_window: number | null; max_output_tokens: number | null; dimensions: number | null; matryoshka_dims: number[] | null;
  input_usd_per_mtok: number | null; output_usd_per_mtok: number | null; per_1k_searches_usd: number | null;
  verified_for_brain: boolean; custom: boolean; capabilities: ModelCapabilities;
};
export type ModelCatalog = { deployment_mode: DeploymentMode; models: CatalogModel[]; llm: CatalogModel[]; embedding: CatalogModel[]; rerank: CatalogModel[] };

export type ProbeStep = {
  step: string; ok: boolean; outcome: string; status?: number | null;
  first_word_ms?: number; total_ms?: number; delivery?: string; thinking?: string; thinking_outcome?: string;
  /** The context step of an Ollama model: what the server gives it and what the agent needs, in tokens. */
  context_tokens?: number; required_tokens?: number;
};
export type ProbeResult = { ok: boolean; provider: string; wire: string; steps: ProbeStep[] };
export type SavedKey = { provider_id: string; wire: string; base_url: string; key_suffix: string; updated_at: string };

export type LockedIndex = { index_name: string; model_id: string; dimensions: number };
export type DefaultsView = { defaults: ProviderDefaults; locked_indexes: LockedIndex[]; embedding_applies_to?: string;
  served?: ServedModels; deployment_defaults?: DeploymentDefaults };
export type DefaultsSaved = { defaults: ProviderDefaults; existing_indexes_affected: number };
export type DiscoveredModels = { provider_id: string; count: number; models: CatalogModel[] };

export const THINKING_LEVELS = ['off', 'low', 'medium', 'high'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export type AgentModel = {
  workspace_id: string; has_committed_build: boolean; model_id: string; wire_model_id: string; provider: string; billing_mode: BillingMode;
  thinking_level: ThinkingLevel | null; temperature: number | null; max_output_tokens: number; num_ctx: number | null;
  extra_params: Record<string, unknown>; verified_model_id: string; verified_thinking_level: ThinkingLevel | null;
  /** The checks last passed on another model or thinking level than the one now chosen. */
  stale_tests: boolean;
  /** The model the agent's latest build names (none before its first build); choosing it clears the agent's own choice. */
  built_model_id?: string | null;
  /** where `model_id` comes from: the agent's own choice, its latest build, or `none` (no build and no choice yet: a placeholder). */
  model_source?: 'agent' | 'build' | 'none';
};
export type AgentModelUpdate = {
  model_id: string; wire_model_id?: string | null; provider: string; billing_mode: BillingMode; thinking_level: ThinkingLevel | null;
  temperature: number | null; max_output_tokens: number; num_ctx: number | null; extra_params?: Record<string, unknown> | null;
};

export type UsageCategory = 'agent_llm' | 'brain_eval' | 'embedding' | 'rerank';
export type UsageSubsystem = {
  category: UsageCategory; attempt_count: number; input_tokens: number; output_tokens: number; cache_read_tokens: number;
  /** Input written to the provider's cache (billed above plain input); absent from an older host. */
  cache_write_tokens?: number;
  unit_count: number; credits_billed: number; est_provider_cost_micros: number | null; pure_local: boolean; modes: BillingMode[];
};
export type UsageProviderRow = {
  provider_id: string; model_id: string; billing_mode: BillingMode; attempt_count: number; input_tokens: number; output_tokens: number;
  cache_read_tokens: number; cache_write_tokens?: number; unit_count: number; credits_billed: number; est_provider_cost_micros: number | null;
  rate_unknown: boolean;
};
export type UsageSummary = {
  period_days: number; pure_local: boolean; has_byok: boolean;
  totals: {
    input_tokens: number; output_tokens: number; total_tokens: number; cache_read_tokens: number; cache_write_tokens: number;
    cache_hit_pct: number; rerank_searches: number; credits_billed: number; byok_tokens: number;
    byok_est_cost_micros: number | null; byok_rate_unknown: boolean; byok_runs_month: number;
  };
  subsystems: UsageSubsystem[]; providers: UsageProviderRow[];
  deployment_mode: DeploymentMode; pays_in: 'credits' | 'currency'; plan: string | null; byok_included_runs: number | null;
};
export type UsagePeriod = '7d' | '30d';

export type ReindexJob = {
  job_id: string; workspace_id: string; index_name: string; target_embedding_model: string; target_dimensions: number;
  status: 'queued' | 'running' | 'swapping' | 'completed' | 'failed'; processed_chunks: number; total_chunks: number;
  estimated_cost_usd: number | null; error: string | null;
};

const LOCAL_PROVIDERS = new Set(['ollama', 'vllm', 'infinity', 'local']);
/** Which way a model is paid for, from its provider id alone: the managed models, a local server, or one of the person's own keys. */
export function billingModeOf(provider: string): BillingMode {
  const id = provider.trim().toLowerCase();
  return id === 'managed' ? 'managed' : LOCAL_PROVIDERS.has(id) ? 'local' : 'byok';
}
/** The provider part of a `provider:model` id (`managed` when there is none). */
export function providerOf(modelId: string): string {
  const at = modelId.indexOf(':');
  return at > 0 ? modelId.slice(0, at) : 'managed';
}

/** A read that is `null` on a host without the route (404), or when the answer is not the shape the feature needs (a host or proxy
 * that answers every path with something else): the feature is then hidden rather than drawn from missing fields. Any other failure
 * is thrown, so a screen can tell "absent" from "down". */
async function optional<T>(path: string, signal: AbortSignal | undefined, looksRight: (body: Record<string, unknown>) => boolean): Promise<T | null> {
  let body: unknown;
  try { body = await requestJson<unknown>(path, { signal }); }
  catch (error) { if (error instanceof ApiFixError && error.status === 404) return null; throw error; }
  return body !== null && typeof body === 'object' && !Array.isArray(body) && looksRight(body as Record<string, unknown>) ? body as T : null;
}
const isList = (value: unknown) => Array.isArray(value);
const isText = (value: unknown) => typeof value === 'string' && value !== '';
const isRecord = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value);
const send = <T>(path: string, method: string, body?: unknown) =>
  requestJson<T>(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const part = encodeURIComponent;

export const providersClient = {
  read: (signal?: AbortSignal) => optional<ProvidersView>('/api/providers', signal, body => isText(body.deployment_mode) && isList(body.providers)),
  catalog: (signal?: AbortSignal, refresh = false) => optional<ModelCatalog>(`/api/providers/catalog${refresh ? '?refresh=true' : ''}`, signal, body => isList(body.models)),
  /** Write-only: the key goes to the host and is never kept or shown here; the answer carries its last four characters. */
  saveKey: (providerId: string, key: string, baseUrl?: string | null) =>
    send<SavedKey>(`/api/providers/${part(providerId)}/key`, 'PUT', { key, ...(baseUrl ? { base_url: baseUrl } : {}) }),
  removeKey: (providerId: string, force = false) =>
    send<{ removed: boolean; provider_id: string }>(`/api/providers/${part(providerId)}/key${force ? '?force=true' : ''}`, 'DELETE'),
  test: (body: { provider: string; key?: string; base_url?: string | null; model?: string; live?: boolean; thinking?: ThinkingLevel }) =>
    send<ProbeResult>('/api/providers/test', 'POST', Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined && value !== null && value !== ''))),
  defaults: (signal?: AbortSignal) => optional<DefaultsView>('/api/providers/defaults', signal, body => isRecord(body.defaults)),
  /** Sends only the fields that changed: the host keeps every other one as stored. */
  saveDefaults: (changes: Partial<ProviderDefaults>) => send<DefaultsSaved>('/api/providers/defaults', 'PUT', changes),
  discover: (providerId: 'ollama' | 'vllm' | 'infinity', baseUrl: string) =>
    send<DiscoveredModels>('/api/providers/ollama/discover', 'POST', { provider_id: providerId, base_url: baseUrl }),
  agentModel: (workspaceId: string, signal?: AbortSignal) => optional<AgentModel>(`/api/agents/${part(workspaceId)}/model`, signal, body => isText(body.model_id)),
  saveAgentModel: (workspaceId: string, body: AgentModelUpdate) => send<AgentModel>(`/api/agents/${part(workspaceId)}/model`, 'PUT', body),
  /** Back to the model the agent was built with: its own model choice is cleared. */
  clearAgentModel: (workspaceId: string) => send<AgentModel>(`/api/agents/${part(workspaceId)}/model`, 'DELETE'),
  usage: (period: UsagePeriod, signal?: AbortSignal) => optional<UsageSummary>(`/api/usage/summary?period=${period}`, signal, body => isRecord(body.totals) && isList(body.subsystems) && isList(body.providers)),
  /** The usage CSV as a file the browser saves. The request carries the person's sign-in, so a plain link would not do. */
  async downloadUsageCsv(period: UsagePeriod): Promise<void> {
    const response = await requestWithAuth(`/api/usage/export.csv?period=${period}`);
    if (!response.ok) throw new ApiFixError(`HTTP ${response.status}`, response.status);
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url; link.download = `usage-${period}.csv`;
    document.body.append(link); link.click(); link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  reindex: (workspaceId: string, body: { index_name: string; target_embedding_model: string; target_dimensions: number }) =>
    send<ReindexJob>(`/api/knowledge/${part(workspaceId)}/reindex`, 'POST', body),
  reindexJob: (workspaceId: string, jobId: string, signal?: AbortSignal) =>
    requestJson<ReindexJob>(`/api/knowledge/${part(workspaceId)}/reindex-jobs/${part(jobId)}`, { signal }),
};

/** Query keys shared by every surface, so a save on one screen refreshes the others. */
export const providerKeys = {
  view: (revision: number) => ['providers', revision] as const,
  catalog: (revision: number) => ['providers-catalog', revision] as const,
  defaults: (revision: number) => ['providers-defaults', revision] as const,
  agentModel: (revision: number, workspaceId: string) => ['agent-model', revision, workspaceId] as const,
  usage: (revision: number, period: UsagePeriod) => ['usage-summary', revision, period] as const,
};

/** The thinking levels a model offers, read only from its catalog capabilities: none when it has no reasoning control, and no "off"
 * when its reasoning cannot be turned off. */
export function thinkingLevelsOf(capabilities: ModelCapabilities | undefined): ThinkingLevel[] {
  const reasoning = capabilities?.reasoning;
  if (!reasoning) return [];
  const offered = THINKING_LEVELS.filter(level => level !== 'off' && reasoning.efforts.includes(level));
  return [...(reasoning.mandatory ? [] : ['off' as const]), ...(offered.length ? offered : THINKING_LEVELS.filter(level => level !== 'off'))];
}

/** A name for a model id the catalog does not know, in words by Studio's one model-name rule (`friendlyModel`): "Claude Sonnet 5.5" for
 * `gateway:code/claude-sonnet-5-5`; any other id keeps its own name, without the provider and route in front. */
export function shortModelName(modelId: string): string {
  return friendlyModel(modelId);
}
