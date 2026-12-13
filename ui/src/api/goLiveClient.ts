/**  (1): Go live serves the agent on this server (host `golive.py`). The host reads what the server's deployer did and
 * read back; the page only shows it. A Start or Stop click keeps its request identity until an answer returns, so a lost
 * answer or a reload retries the SAME click. The export download stays (05.44). */
import { ApiFixError, getApiAuthRevision, requestJson, requestWithAuth } from './client';
import { notifyBlueprintChanged } from './blueprintClient';

export type PublicChat = 'ready' | 'off' | 'restart_needed' | 'internal';
export type LiveStatus = 'off' | 'not_live' | 'waiting' | 'starting' | 'live' | 'failed' | 'stopping' | 'stopped';
/**  (section 5 of the model-route spec): where the serving version's model calls go. `gateway`: the platform's own test service (no
 * region, no name); `direct`: a named provider account in a region. `models` are named in words. `exception` is sent only to the
 * operator. `refused`: nothing serves yet and a Go live would be refused for want of a route. */
export type RouteScope = 'region' | 'geo' | 'stated';
export type RouteView = {
  kind: 'gateway' | 'direct';
  provider: string | null;
  region: string | null;
  scope: RouteScope | null;
  models: Record<string, string>;
  exception: { label: string; reason: string; card: string } | null;
  refused: boolean;
  /** the gateway route is this server's own managed model services (no region, no name): what serves runs there, or, before anything
   * serves, a Go live of this customer agent would. Absent: false (a host that predates it). */
  managed?: boolean;
};
export type Uploads = 'off' | 'signed_in' | 'anyone';
const UPLOADS: ReadonlyArray<string> = ['off', 'signed_in', 'anyone'];
export type LiveView = {
  configured: boolean;
  status: LiveStatus;
  step: string | null;
  reason: string | null;
  deployer_running: boolean;
  version: { name: string; version: string; spec_hash: string } | null;
  current: boolean;
  audience: 'customer' | 'internal' | null;
  chat_url: string | null;
  /** the agent's public chat page on this platform (`chat_url` and `snippet` are then the public ones), or why there is none:
   * `off` (the server publishes none), `restart_needed` (a Stop and a Start publishes it), `internal`. Absent or null: not live. */
  public_chat?: PublicChat | null;
  /** whether the client turned the public chat page and widget on (anyone with the link can use the agent without signing in).
   * `off` (the default for an agent that went live after ): no `chat_url`, no `snippet`. Absent or null: not a published customer agent. */
  public_link?: 'on' | 'off' | null;
  /** before the Go live click of a customer agent whose link the person has not switched yet: the digest of the host's public link
   * notice (shown as `card.golive.givesPublic`). Sent back with the click, it is the person's consent: Go live then turns the link on. */
  public_link_notice?: string | null;
  /** a team agent's team chat at `/workspaces/<id>/chat`, for signed-in people of the agent's account. `ready`: it answers there;
   * `off`: this server publishes none; `restart_needed`: a Start gives it one. Absent or null: not a live team agent. */
  team_chat?: 'ready' | 'off' | 'restart_needed' | null;
  api_url: string | null;
  public_key: string | null;
  snippet: string | null;
  allowed_origins: string[];
  /** the chat page's starter questions as the deployer wrote them; empty: the page offers its own one. */
  starters?: string[];
  /** who may attach documents in the public chat (hosts/widget_uploads.py): `off` unless the person chose otherwise. Absent: a host
   * that predates it (off). `uploads_words`: the same in one plain sentence, for a customer agent. */
  uploads?: Uploads;
  uploads_words?: string | null;
  /** a customer agent whose approved build says its visitors attach documents, while the person has not chosen who may attach:
   * Go live lets anyone who uses the chat attach them, and the Go live card says so. Absent: a host that predates it (false). */
  uploads_by_design?: boolean;
  signed_identity: boolean;
  identity_secret_file: string | null;
  staff_token_file: string | null;
  local: boolean;
  knowledge_chunks: number | null;
  can_stop: boolean;
  can_start: boolean;
  /** Gap 3: refreshing the knowledge of an agent that is live on the current build is a Start of that same build (the host keeps
   * the previous version serving and brings it back on a failure). `can_refresh`: valid now. `refresh`: one in flight (`running`) or one
   * that failed and the previous version serves again with its own knowledge (`reverted`), or serves again but its knowledge could not be
   * reloaded so it may hold some refreshed and some earlier documents (`mixed`). Absent from a host that predates them: no refresh is offered. */
  can_refresh?: boolean;
  refresh?: 'running' | 'reverted' | 'mixed' | null;
  /** The model chosen in Models & Providers is not the one the live version runs: it applies at the next Refresh. Absent: not said. */
  model_change_pending?: boolean;
  /**  review F2: an earlier version the person put live that the server still serves while `version` is not live yet. */
  still_serving?: { name: string; version: string; spec_hash: string } | null;
  /** the model route (absent or null: nothing is claimed, as from a host or deployer that predates it). */
  route?: RouteView | null;
  /**  (B): why the newest Go live's first chat failed, when its run named a fixed reason (`provider_auth`: the AI provider refused
   * the account or key the agent uses; `byok_key_unavailable`: its own provider key is missing; `model_settings_refused`: its model
   * settings cannot run there). Absent or null: no reason was read (an older host or deployer, or another failure). */
  failure_reason?: 'provider_auth' | 'byok_key_unavailable' | 'model_settings_refused' | null;
  /** a neutral code for the refusal `reason` reports (`plan_required` and `insufficient_credits`: the plan refused this Go live;
   * `capacity`: the server has no room right now). Studio words it by code; a code it does not know is read as none. */
  refusal_code?: string | null;
  /** which part of the agent a packaging refusal is about (`model`, `connection`, `knowledge`, `skill`, `tool`, or `package` for any
   * other part): Studio says it in plain words and keeps `reason` as a detail. A cause it does not know is read as none. */
  refusal_cause?: string | null;
};

const STATUSES: ReadonlyArray<LiveStatus> = ['off', 'not_live', 'waiting', 'starting', 'live', 'failed', 'stopping', 'stopped'];
const PUBLIC_CHAT: ReadonlyArray<PublicChat> = ['ready', 'off', 'restart_needed', 'internal'];
const FAILURE_REASONS: ReadonlyArray<string> = ['provider_auth', 'byok_key_unavailable', 'model_settings_refused'];
const text = (value: unknown) => value === null || typeof value === 'string';
const SCOPES: ReadonlyArray<RouteScope> = ['region', 'geo', 'stated'];
function validRoute(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  const models = r.models as Record<string, unknown> | undefined;
  const exception = r.exception as Record<string, unknown> | null | undefined;
  return (r.kind === 'gateway' || r.kind === 'direct') && text(r.provider ?? null) && text(r.region ?? null)
    && (r.scope === undefined || r.scope === null || SCOPES.includes(r.scope as RouteScope))
    && (models === undefined || (typeof models === 'object' && models !== null && Object.values(models).every(item => typeof item === 'string')))
    && (exception === undefined || exception === null || (typeof exception === 'object' && typeof exception.label === 'string'
      && typeof exception.reason === 'string' && typeof exception.card === 'string'))
    && (r.refused === undefined || typeof r.refused === 'boolean')
    && (r.managed === undefined || typeof r.managed === 'boolean');
}
export function validLive(value: unknown): value is LiveView {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const version = v.version as Record<string, unknown> | null;
  return typeof v.configured === 'boolean' && STATUSES.includes(v.status as LiveStatus)
    && text(v.step ?? null) && text(v.reason ?? null) && typeof v.deployer_running === 'boolean'
    && (version === null || version === undefined || (typeof version === 'object' && typeof version.spec_hash === 'string'))
    && typeof v.current === 'boolean' && text(v.chat_url ?? null) && text(v.api_url ?? null) && text(v.public_key ?? null)
    && text(v.snippet ?? null) && Array.isArray(v.allowed_origins) && v.allowed_origins.every(item => typeof item === 'string')
    && typeof v.signed_identity === 'boolean' && typeof v.local === 'boolean'
    && typeof v.can_stop === 'boolean' && typeof v.can_start === 'boolean'
    && (v.starters === undefined || (Array.isArray(v.starters) && v.starters.every(item => typeof item === 'string')))
    && (v.uploads === undefined || UPLOADS.includes(v.uploads as string))
    && (v.uploads_words === undefined || v.uploads_words === null || typeof v.uploads_words === 'string')
    && (v.uploads_by_design === undefined || typeof v.uploads_by_design === 'boolean')
    && (v.can_refresh === undefined || typeof v.can_refresh === 'boolean')
    && (v.model_change_pending === undefined || typeof v.model_change_pending === 'boolean')
    && (v.refresh === undefined || v.refresh === null || v.refresh === 'running' || v.refresh === 'reverted' || v.refresh === 'mixed')
    && (v.public_chat === null || v.public_chat === undefined || PUBLIC_CHAT.includes(v.public_chat as PublicChat))
    && (v.public_link === null || v.public_link === undefined || v.public_link === 'on' || v.public_link === 'off')
    && (v.public_link_notice === null || v.public_link_notice === undefined || typeof v.public_link_notice === 'string')
    && (v.team_chat === null || v.team_chat === undefined || v.team_chat === 'ready' || v.team_chat === 'off' || v.team_chat === 'restart_needed')
    && validRoute(v.route)
    && (v.failure_reason === undefined || v.failure_reason === null || FAILURE_REASONS.includes(v.failure_reason as string))
    && text(v.refusal_code ?? null)
    && text(v.refusal_cause ?? null)
    && (v.still_serving === null || v.still_serving === undefined
      || (typeof v.still_serving === 'object' && typeof (v.still_serving as Record<string, unknown>).version === 'string'));
}

const base = (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/designer/live`;

async function checked(revision: number, call: Promise<unknown>): Promise<LiveView> {
  const result = await call;
  if (revision !== getApiAuthRevision()) throw new DOMException('Obsolete live view', 'AbortError');
  if (!validLive(result)) throw new Error('Live state unavailable');
  return result;
}

export function readLive(workspaceId: string, signal?: AbortSignal): Promise<LiveView> {
  return checked(getApiAuthRevision(), requestJson<unknown>(base(workspaceId), { signal, cache: 'no-store' }));
}

const kept = new Map<string, string>();
async function click(kind: 'start' | 'stop' | 'public-link', workspaceId: string, path: string, body: Record<string, unknown>, tag = ''): Promise<LiveView> {
  const key = `${kind}${tag}:${workspaceId}`;      // a Refresh click keeps its own request identity, apart from a plain Start's
  const request_id = kept.get(key) ?? `${kind}-${crypto.randomUUID()}`;
  kept.set(key, request_id);
  const revision = getApiAuthRevision();
  try {
    const result = await checked(revision, requestJson<unknown>(path,
      { method: 'POST', body: JSON.stringify({ request_id, ...body }), cache: 'no-store' }));
    kept.delete(key);
    return result;
  } catch (reason) {
    if (reason instanceof ApiFixError && [403, 404, 409, 422].includes(reason.status)) kept.delete(key);
    throw reason;
  } finally { notifyBlueprintChanged(); }
}

/** `options.starters` left out keeps the ones the last Start set; `[]` clears them (the page offers its own one); both apply at this Start.
 * `options.refresh` marks the Start as the person's own "Refresh knowledge" click (the host words only that one as a refresh). Each is sent
 * only when given, so a host that predates a field (it forbids unknown ones) is never sent it by any other Start, and a Refresh never
 * carries a list of starters. */
export const startLive = (workspaceId: string, origins: ReadonlyArray<string> = [],
  options: { starters?: ReadonlyArray<string>; refresh?: boolean; uploads?: Uploads } = {}) =>
  click('start', workspaceId, `/api/workspaces/${encodeURIComponent(workspaceId)}/designer/live/start`,
    { origins, ...(options.starters === undefined ? {} : { starters: options.starters }), ...(options.refresh ? { refresh: true } : {}),
      ...(options.uploads === undefined ? {} : { uploads: options.uploads }) },
    options.refresh ? '-refresh' : '');
export const stopLive = (workspaceId: string) =>
  click('stop', workspaceId, `/api/workspaces/${encodeURIComponent(workspaceId)}/designer/live/stop`, {});
/** the client's own switch of the public link (the chat page and the website chat box). On means anyone with the link can use the
 * agent without signing in, on the client's budget. */
export const setPublicLink = (workspaceId: string, on: boolean) =>
  click('public-link', workspaceId, `/api/workspaces/${encodeURIComponent(workspaceId)}/designer/live/public-link`, { on }, on ? '-on' : '-off');
/** where a live team agent's team chat opens in Studio (signed-in people of the agent's account only). */
export const teamChatPath = (workspaceId: string) => `/workspaces/${encodeURIComponent(workspaceId)}/chat`;

/** 05.44: the export package of the current build, as a download (the host packages exactly the committed build). */
export async function downloadPackage(workspaceId: string, audience: 'customer' | 'internal'): Promise<void> {
  const channels = audience === 'customer' ? ['authenticated_api', 'public_widget'] : ['authenticated_api'];
  const response = await requestWithAuth(`/api/workspaces/${encodeURIComponent(workspaceId)}/export`,
    { method: 'POST', body: JSON.stringify({ client: 'agent', audience, channels }), cache: 'no-store' });
  if (!response.ok) {
    const body = await response.json().catch(() => undefined);
    throw new ApiFixError(typeof body?.detail === 'string' ? body.detail : `HTTP ${response.status}`, response.status);
  }
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = 'agent.zip';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
