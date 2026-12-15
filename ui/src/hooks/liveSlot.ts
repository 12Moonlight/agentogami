// The plan's live slots, as a pure rule (no imports, so scripts/live-slot.test.mjs compiles it alone).

export type LiveSlot = {
  /** True only when the host said how many agents may be live (`allowed`, an integer) and the account's other live agents already use
   * every one of them: a Go live (or a Start) of this agent would be refused. Unknown is never full. */
  full: boolean;
  /** The number of live agents the host allows, when it limits them. */
  limit: number | null;
  /** The account's other live agents (the ones holding the slots), by the Agents list's own read. */
  holders: { workspace_id: string; name: string }[];
};

const NONE: LiveSlot = { full: false, limit: null, holders: [] };

/** The host's `GET /api/billing/live-slots` answer, `{"allowed": <int> | null}`: the same check the host makes at Go live. An integer
 * is a limit; `null` (never limited, e.g. an account the plan does not gate), anything missing or malformed is no limit known. */
export function allowedOf(body: unknown): number | null {
  const allowed = body && typeof body === 'object' ? (body as { allowed?: unknown }).allowed : undefined;
  return typeof allowed === 'number' && Number.isInteger(allowed) && allowed >= 0 ? allowed : null;
}

/** Whether `workspaceId` would find a free live slot: full only with a known limit and the Agents list read. */
export function slotOf(workspaceId: string, allowed: number | null,
  agents: ReadonlyArray<{ workspace_id: string; name: string; status: string }> | undefined): LiveSlot {
  if (allowed === null || !agents) return NONE;
  const holders = agents.filter(agent => agent.status === 'live' && agent.workspace_id !== workspaceId)
    .map(agent => ({ workspace_id: agent.workspace_id, name: agent.name }));
  return { full: holders.length >= allowed, limit: allowed, holders };
}
