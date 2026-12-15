import { ApiFixError, requestWithAuth } from './client';

// The two billing reads Studio's own screens use, from whichever host plugin brings billing (mounted at /api/billing): the public
// catalog, which says whether billing is on, and the signed-in account's balance. Studio has no billing screens of its own; a
// build that brings them (src/extensions) has its own client. Errors answer `{"error": "<code>", "message"}` or
// `{"detail": {"code", "message", "upgrade_url"}}`.

export type Interval = 'month' | 'year';

export type PlanInfo = {
  key: string; name: string; rank: number; allowance: number;
  /** live_agents (number), developer_api, design_studio, test_runs, team_workspace (booleans) in agentogami's billing.yaml. */
  features: Record<string, number | boolean | string | null>;
  /** interval -> decimal amount as a string, e.g. {month: "49", year: "490"}; empty for the free plan. */
  prices: Partial<Record<Interval, string>>;
  trial_days: number | null; description: string | null;
};
export type CreditPack = { key: string; name: string; credits: number; price: string };
export type Catalog = {
  project: string; currency: string; unit: string; free_plan: string | null; plans: PlanInfo[];
  credits: { name: string; packs: CreditPack[]; expire_after_days: number | null; require_subscription: boolean };
};

export type PendingChange = { plan: string | null; interval: Interval | null; effective_at: string | null };
export type SubscriptionInfo = {
  id: string; status: string; plan: string | null; interval: Interval | null; current_period_end: string | null;
  cancel_at_period_end: boolean; trial_end: string | null; entitled: boolean; pending_change: PendingChange | null;
};
export type AllowanceInfo = {
  plan: string | null; total: number; used: number; remaining: number; window_start: string | null; resets_at: string | null; suspended: boolean;
};
export type AccountStatus = {
  account_id: string; plan: PlanInfo | null; subscription: SubscriptionInfo | null; allowance: AllowanceInfo;
  /** One-time credits (bought and promotional) that are left (once called Flex credits). */
  credits: number; held: number; available: number; unit: string; features: Record<string, number | boolean | string | null>;
  next_credit_expiry: string | null; trial_available: boolean;
};

/** An error from the billing routes. `code` is the billing code (`insufficient_credits`, `already_subscribed`, `not_found`, ...); `status` is HTTP. */
export class BillingError extends ApiFixError {
  constructor(message: string, status: number, code: string | undefined, readonly upgradeUrl?: string) {
    super(message, status, undefined, code);
  }
}

function refusal(status: number, body: unknown): BillingError {
  const row = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const detail = row.detail && typeof row.detail === 'object' && !Array.isArray(row.detail) ? row.detail as Record<string, unknown> : null;
  const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
  const message = text(detail?.message) ?? text(row.message) ?? text(row.detail) ?? `HTTP ${status}`;
  const code = text(detail?.code) ?? text(row.error) ?? text(row.code);
  return new BillingError(message, status, code, text(detail?.upgrade_url) ?? text(row.upgrade_url));
}

/** One call to /api/billing<path>. The platform's session or token authenticates it (api/client.ts); a failure is a BillingError. */
export async function billingRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await requestWithAuth(`/api/billing${path}`, init);
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) throw refusal(response.status, body);
  if (body === undefined) throw new BillingError(`HTTP ${response.status}: the reply was not JSON`, response.status, undefined);
  return body as T;
}
const send = (method: string, body?: unknown, signal?: AbortSignal): RequestInit =>
  ({ method, signal, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

/** True when `value` looks like the public catalog. A host with billing off answers 404; anything else that is not a catalog is treated as off. */
const isCatalog = (value: unknown): value is Catalog => Boolean(value) && typeof value === 'object' && Array.isArray((value as Catalog).plans)
  && Boolean((value as Catalog).credits) && Array.isArray((value as Catalog).credits.packs);

// A host with billing off answers 404, and the browser logs every 404 as a red console error (the operator check had the same trouble, see
// operatorClient.ts). So that answer is remembered for ten minutes for the whole browser: a page load then asks nothing. Billing turned on
// later shows within those minutes (a new sign-in or a reload after them).
const OFF_KEY = 'agentogami:billing-off';
const OFF_MS = 10 * 60_000;
function knownOff(): boolean {
  try {
    const at = Number(localStorage.getItem(OFF_KEY));
    return Number.isFinite(at) && at > 0 && Date.now() - at >= 0 && Date.now() - at < OFF_MS;
  } catch { return false; }
}
function remember(off: boolean): void {
  try { if (off) localStorage.setItem(OFF_KEY, String(Date.now())); else localStorage.removeItem(OFF_KEY); } catch { /* asked again next time */ }
}

export const billingClient = {
  /** The public plans. `null` when billing is off on this host (404): every billing screen then stays hidden. */
  catalog: async (signal?: AbortSignal): Promise<Catalog | null> => {
    if (knownOff()) return null;
    try {
      const body = await billingRequest<unknown>('/plans', send('GET', undefined, signal));
      const found = isCatalog(body) ? body : null;
      remember(found === null);
      return found;
    } catch (failure) {
      if (failure instanceof ApiFixError && failure.status === 404) { remember(true); return null; }
      throw failure;
    }
  },
  status: (signal?: AbortSignal) => billingRequest<AccountStatus>('/status', send('GET', undefined, signal)),
  /** How many agents the host lets this account have live (`null`: never limited), by the same check it makes at Go live. A host without
   * the route answers 404 (a BillingError): Studio then knows no limit. */
  liveSlots: (signal?: AbortSignal) => billingRequest<{ allowed: number | null }>('/live-slots', send('GET', undefined, signal)),
};
