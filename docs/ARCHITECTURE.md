# Architecture and governance invariants

Who this is for: contributors and reviewers who need the map of the system · 7 minutes

Agentogami separates **conversational agent engineering** (handled by the resident Brain in [`clients/brain/`](../clients/brain)) from **deterministic runtime governance** (enforced by [`agentogami/kernel/`](../agentogami/kernel) and [`agentogami/hosts/`](../agentogami/hosts)).

```mermaid
flowchart TB
    subgraph Surface["User & Developer Surfaces"]
        UI["Studio Web UI (ui/)"]
        API["OpenAI-Compatible /v1 API"]
        MCP["Streamable HTTP /mcp (Claude, Cursor, VS Code)"]
        SDK["TypeScript SDK (sdk/typescript/)"]
    end

    subgraph Host["Host Layer (agentogami/hosts/)"]
        HTTP["FastAPI HTTP / SSE Host & Auth"]
        EVAL["Self-Test Runner & Calibrated Judge"]
        APP["Appliance & Go-Live Deployer"]
    end

    subgraph Clients["Agents on One Engine (Never Forked)"]
        BRAIN["The Brain (clients/brain/ — Operator Profile)"]
        AGENT["Delivered Business Agents (agent.yaml + tools/)"]
    end

    subgraph Kernel["Governed Kernel (agentogami/kernel/ on PydanticAI)"]
        COMP["Compose & Context Fitting"]
        GW["Model Gateway (Budget Hold, max_retries=0, Fallback, Cache)"]
        DISP["Tool Dispatch (Scopes, Hash-Bound Human Approvals, Durable Intents)"]
        STATE["Single-Writer State & Outbox Events"]
    end

    subgraph Infra["Backing Services & Capabilities"]
        PG[("PostgreSQL 16 + pgvector")]
        SBX["Isolated Sibling Sandbox (--network none)"]
        EXT["Providers (Anthropic, OpenAI, OpenRouter, Local, Bedrock, Foundry)"]
    end

    Surface --> Host
    Host --> Clients
    Clients --> COMP
    COMP --> GW
    COMP --> DISP
    GW --> EXT
    DISP --> SBX
    GW --> STATE
    DISP --> STATE
    STATE --> PG
```

---

## Write approval and idempotent execution lifecycle

```mermaid
sequenceDiagram
    participant U as Human Reviewer (Studio)
    participant H as HTTP Host
    participant D as Kernel Dispatch
    participant DB as PostgreSQL (Single-Writer)
    participant T as External Destination Tool

    Note over D,DB: 1. Model proposes WRITE_RECONCILABLE tool call
    D->>DB: Persist pending approval row + SHA-256 hash of exact shown args
    D-->>H: Run pauses (status = waiting_approval)
    U->>H: Clicks Approve (authenticated HTTP POST with content hash)
    H->>DB: Record verified user_confirmed event (never callable by LLM/MCP)
    D->>DB: Re-verify current auth + exact arg hash + budget hold + durable intent
    D->>T: Execute write with deterministic idempotency_key
    alt Uncertain network timeout / crash
        D->>T: Reconcile via lookup_outcome(idempotency_key) — never blind replay
    end
    D->>DB: Commit receipt & settle budget
```

---

## Helpers (delegation)

A helper is a child run that the parent starts with the `delegate` tool. [How an Agent Works Here](HOW-AN-AGENT-WORKS.md) shows where this sits in a turn. This section gives the rules.

**Declaring helpers.** An agent lists its helpers in `agent.yaml` under `capabilities.delegation.helpers` (a name, a description and instructions for each) and sets `limits.max_depth: 1`. It does not write the child specs or the limits. The engine derives each child spec from the parent and pins it by hash (`agentogami/hosts/designed_delegation.py`). The compose rule `designed-helpers` refuses a spec that sets `allowed_specs`, `max_concurrent`, `sublimit` or `timeout_s` by hand (`agentogami/kernel/compose/validation.py`).

**What a helper receives.**

- One text, the `input` argument of the call, in a new session with no history (`agentogami/kernel/runtime/children.py`).
- The parent's models, policy and budget currency, and the instruction to reply with a short report.
- Only the knowledge search, web and shop capabilities, and only their read tools. A helper has no skills, MCP servers, memory, tasks or code execution, and no helpers of its own (`limits.max_depth: 0`). `create_schedule`, `set_auto_resume`, `memory_write` and `memory_edit` are blocked in every child (`agentogami/capabilities/delegation/scope.py`).
- The same person as the parent, and the same gateway and dispatch. A helper's model calls are admitted and recorded, and its tool calls are authorised, like any other run's.

**What comes back.** The parent's `delegate` call waits for the helper and gets a receipt: the helper's run id, its status, its output, any partial output, the limit it reached and its unresolved operations (`child_outcome` in `agentogami/kernel/runtime/children.py`). The reply is cut at 2,000 tokens. The receipt is untrusted text. It reaches the parent's next request in an `<untrusted_tool_result>` block, like a web page does (`agentogami/kernel/dispatch/children.py`, `agentogami/kernel/context/tail.py`). A helper only reads, so any change it suggests is a new call by the parent, and that call goes through dispatch and policy like any other.

**Depth and limits.**

- Depth is 1. A parent at depth 0 may start a helper. A helper may not start one (`agentogami/kernel/dispatch/children.py`, `agentogami/capabilities/delegation/scope.py`).
- At most 3 helper allocations are open for one parent (`allocate_child` in `agentogami/kernel/budget/children.py`). The `delegate` tool is sequential, so in practice the parent has one helper at a time.
- Each helper gets at most 30 percent of the parent run's limits: model requests, tool calls, active time, denials and spend. The floors are 3 model requests and 1 tool call. These are capped at what the run tree still has left, and one model request is kept for the parent's own answer. A helper never takes more than its own spec allows.
- The parent keeps a reserve of 10 percent of its budget. A helper's spend is held from the parent's allowance when the helper starts. If the hold would break the reserve, the call stops with `limit_reached(budget)` (`agentogami/kernel/budget/children.py`).
- A helper's deadline is never later than the parent's.
- Cancelling a run cancels its whole tree, helpers included (`cancel` in `agentogami/kernel/runtime/lifecycle.py`).
- The numbers are rows in [REFERENCE-PARAMETERS.md](REFERENCE-PARAMETERS.md).

**Deep search.** The `deep_search` tool is a fixed helper with web tools only. It is available only on the `research` profile in a `dev` deployment (`agentogami/hosts/deep_search.py`). It returns a sourced report, and the engine accepts the report only if its sources are ones the helper's run actually cited. Its result is untrusted text as well.

---

## Enforced package boundaries (`.importlinter`)

[`.importlinter`](../.importlinter) checks 22 architectural contracts on every CI run:

1. **`agentogami.contracts` & `agentogami.api`:** Versioned leaf contracts (goldens + semver checks in `tests/contracts/`). Imports zero runtime internals, zero web frameworks, and zero provider SDKs.
2. **`agentogami.kernel`:** Composes `AgentSpec` + `DeploySpec` on PydanticAI (`compose`), fits context (`context`), admits and routes model requests (`gateway`), classifies and authorizes tools (`dispatch`, `policy`, `budget`), and persists state (`state`, `events`). **Only `agentogami.kernel.gateway` may import provider SDKs (`anthropic`, `openai`, `google`).**
3. **`agentogami.capabilities` & `agentogami.adapters`:** Hybrid pgvector + BM25 lexical retrieval (with Persian/Arabic normalization and optional Tesseract/PDFium OCR), isolated Docker code sandbox, guarded egress HTTP/SQL/MCP adapters, and vault secret resolvers.
4. **`agentogami.hosts`:** One ASGI host, background worker, quality self-test runner, single-container appliance supervisor, and `/v1` + `/mcp` + widget delivery channels.
5. **`clients/brain`:** Resident AI engineer package built strictly on top of `agentogami.api`. **The root `agentogami` package never imports `brain`.**

---

## The 12 core engineering invariants

1. **Gates are set only by verified human HTTP events:** Neither a model, a tool, an MCP client, nor a helper can mark its own work confirmed or approved.
2. **The Brain never writes machine truth:** Build status, self-test pass rates, live status, and token spend are recorded by the engine from what actually ran.
3. **Confirmations bind to a SHA-256 content hash:** If a proposal or tool argument changes by a single byte, prior approval is void.
4. **Secrets are vault references:** Prompts, specs, logs, events, and exports carry `{secret: name}`, never raw credentials.
5. **Single chokepoints:** Every model call traverses the **Gateway**; every tool call traverses **Dispatch**.
6. **Atomic write admission & zero blind replay:** A write executes only with current authorization, an unexpired exact-argument approval, a budget hold, and a committed durable intent. An unknown outcome halts the run rather than replaying blindly.
7. **One table, one writer:** Every database table has a single owning writer module, enforced by AST digest pins in `tests/kernel/state/`.
8. **Provider quirks stay inside the Gateway:** Errors are classified structurally, never by fragile substring matching outside the gateway.
9. **Agents are configuration + domain tools:** Never fork the engine for a use case; presets and `agent.yaml` define behavior.
10. **Versioned public contracts:** Additive fields carry defaults; breaking wire/contract changes fail `tests/test_contract_semver.py`.
11. **Every default traces to [REFERENCE-PARAMETERS.md](REFERENCE-PARAMETERS.md):** Labeled `OBSERVED`, `PROPOSED`, or `NET-NEW` and verified by `tests/test_config_conformance.py`.
12. **Forward-only migrations:** A single linear Alembic head (check with `alembic heads`), no `downgrade` scripts, backward-compatible additive DDL for zero-downtime rollbacks.

## Next

- [How an agent works here](HOW-AN-AGENT-WORKS.md): one turn, step by step.
- [Reference parameters](REFERENCE-PARAMETERS.md): every default and limit.
- [CONTRIBUTING.md](../CONTRIBUTING.md): how to change the code under these rules.
