# Governed tools and MCP

Who this is for: developers who write tools for an agent, or connect an agent to Claude, Cursor or VS Code · 5 minutes

Agentogami treats **tools** and **delivery channels** as governed contracts:

1. **Inside an agent:** Domain tools are typed Python functions decorated with `@tool(ToolSpec(...))` from `agentogami.api`. Every call passes through **Dispatch** for permission checks, budget admission, timeouts, and (for writes) hash-bound human approvals.
2. **Outside an agent:** Every live agent can serve three channels simultaneously from one runtime — **Streamable HTTP MCP (`POST /mcp`)**, an **OpenAI-compatible API (`/v1/chat/completions`)**, and an **embeddable Web Chat / Widget**.

---

## Part 1: Write governed tools (`agentogami.api`)

Tools never receive raw unvalidated LLM JSON. Dispatch validates inputs against your Pydantic `input_model`, checks `scopes` and `approval` policy, and passes an `AuthorizedAction` to your function.

### A read-only tool (`EffectClass.READ`, `approval=NEVER`)

```python
from pydantic import BaseModel
from agentogami.api import AuthorizedAction, EffectClass, NEVER, ToolContext, ToolOutcome, ToolSpec, tool


class OrderLookup(BaseModel):
    order_id: str


@tool(ToolSpec(
    name="orders.lookup",
    version="1",
    input_model=OrderLookup,
    effect=EffectClass.READ,
    scopes=frozenset({"orders.read"}),
    approval=NEVER,
))
async def lookup_order(action: AuthorizedAction, ctx: ToolContext) -> ToolOutcome:
    args = OrderLookup.model_validate(action.prepared.args)
    order = await ctx.deps.orders.get(args.order_id)
    return ToolOutcome.success(
        receipt=None,
        model_result=f"Order {args.order_id}: status={order.status}, total=${order.total_usd:.2f}",
    )
```

### An approval-gated reconcilable write tool (`EffectClass.WRITE_RECONCILABLE`, `approval=ALWAYS`)

Write tools declare:
- **`resolve_resource`**: canonical target identifier for audit & locking.
- **`describe`**: plain-language action summary shown to the human reviewer (whose SHA-256 content hash binds the approval!).
- **`lookup_outcome`**: idempotency check using `action.idempotency_key` so uncertain network drops never double-execute a write.

```python
from pydantic import BaseModel, Field
from agentogami.api import (
    ALWAYS, AuthorizedAction, EffectClass, Lookup, LookupAbsent, LookupFound,
    ToolContext, ToolOutcome, ToolSpec, tool,
)


class IssueRefund(BaseModel):
    order_id: str
    amount_usd: float = Field(gt=0, le=500)
    reason: str


async def find_refund_by_key(ref: str, ctx: ToolContext) -> Lookup:
    existing = await ctx.deps.orders.find_refund(idempotency_key=ref)
    return LookupFound(receipt={"refund_id": existing.id}) if existing else LookupAbsent()


@tool(ToolSpec(
    name="orders.issue_refund",
    version="1",
    input_model=IssueRefund,
    effect=EffectClass.WRITE_RECONCILABLE,
    scopes=frozenset({"orders.refund"}),
    approval=ALWAYS,
    resolve_resource=lambda a, ctx: f"order:{a.order_id}",
    describe=lambda a: f"Refund ${a.amount_usd:.2f} for order {a.order_id} ({a.reason})",
    lookup_outcome=find_refund_by_key,
))
async def issue_refund(action: AuthorizedAction, ctx: ToolContext) -> ToolOutcome:
    args = IssueRefund.model_validate(action.prepared.args)
    refund = await ctx.deps.orders.create_refund(
        order_id=args.order_id,
        amount_usd=args.amount_usd,
        reason=args.reason,
        idempotency_key=action.idempotency_key,
    )
    return ToolOutcome.success(
        receipt={"refund_id": refund.id},
        model_result=f"Issued refund {refund.id} (${args.amount_usd:.2f}) for order {args.order_id}.",
    )
```

Pair it with an approval policy in `agent.yaml`:

```yaml
policy:
  roles:
    support_agent: [orders.read]
    support_lead: [orders.read, orders.refund]
  approvals:
    orders.issue_refund:
      reviewers: { role: support_lead, not_requester: true }
      expires_after: 24h
```

See runnable examples in [`examples/`](../examples).

---

## Part 2: Connect a live agent to Claude, Cursor and VS Code (MCP)

When an agent is delivered with `mcp: true` ([`agentogami/hosts/delivery_mcp.py`](../agentogami/hosts/delivery_mcp.py)), the host mounts a stateless **Streamable HTTP MCP server** at `POST /mcp` alongside `/v1`:

- **Tools exposed:**
  - `ask(message, conversation_id?)` — sends a turn to the governed agent, streams progress notifications, and returns answers with source citations.
  - `get_run(run_id, wait_s?)` — polls or waits on a long-running or approval-paused run.
- **Resource exposed:** `agent://card` — describes the agent's purpose and capabilities.
- **Governance preserved:** Bearer token authentication is required (`Authorization: Bearer <AGENT_API_KEY>`), cross-origin browser requests are refused (`403`), raw knowledge chunks are never dumped around Dispatch, and **an MCP client can never self-approve a write action** (a write returns `waiting_approval` until a human approves it in Studio Inbox).

### Claude Code CLI

```bash
claude mcp add --transport http my-support-agent https://your-agent.example.com/mcp \
  --header "Authorization: Bearer ${AGENT_API_KEY}"
```

### Cursor (`.cursor/mcp.json`) / VS Code (`.vscode/mcp.json`)

```json
{
  "mcpServers": {
    "my-support-agent": {
      "url": "https://your-agent.example.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_AGENT_API_KEY"
      }
    }
  }
}
```

### OpenAI Python and TypeScript SDKs (`/v1/chat/completions`)

Every delivered customer agent also speaks the standard OpenAI Chat Completions wire:

```python
import os
from openai import OpenAI

client = OpenAI(
    base_url="https://your-agent.example.com/v1",
    api_key=os.environ["AGENT_API_KEY"],
)

resp = client.chat.completions.create(
    model="refund-approval-desk",
    messages=[{"role": "user", "content": "What is the status of order ORD-4417?"}],
)
print(resp.choices[0].message.content)
```

## Next

- [Use your agent](USE-YOUR-AGENT.md): keys, limits and errors for the API and MCP, and the chat page and widget.
- [Adding a connection](ADDING-A-CONNECTION.md): teach the designer a new outside system.
- [How an agent works here](HOW-AN-AGENT-WORKS.md): where dispatch and approvals sit in a turn.
