# How an agent works here

Who this is for: developers who know agent loops in another framework · 16 minutes

This guide follows one conversation turn through the engine. It then answers the questions a developer asks next: what the model sees, what a helper is, what happens while a run waits, and who may approve a write.

It is written for a reader who already knows how an agent loop works in another framework. Paths are from the repository root. Each statement names the file that implements it, and section 6 names the test that proves each guarantee.

## The agent in this guide

An agent is a folder with two kinds of file. `agent.yaml` says what the agent is. Python tools are what it can do. The smallest example is `examples/assist_minimal/`:

```yaml
spec_version: 1
name: assist-minimal
version: "0.1.0"
profile: assist
models:
  main: { model: "anthropic:claude-sonnet-4-6", max_output_tokens: 1000 }
instructions: "You are a helpful assistant. When asked how long a text is, call the text.word_count tool and report the number it returns."
tools:
  modules: [tools]
limits:
  per_run: { model_requests: 10, tool_calls: 10, active_time_s: 120.0 }
budget: { mode: brake, currency: USD, per_run: 0.50 }
```

Where the agent runs, which providers it uses and where its keys live are in `examples/assist_minimal/deploy/dev.yaml`, never in `agent.yaml`. The tool is one async function marked `@tool(ToolSpec(...))` (`examples/assist_minimal/tools.py`). To check the folder:

```bash
cd examples/assist_minimal
../../.venv/bin/agentogami check --env dev
```

You never build the PydanticAI agent yourself. `agentogami/kernel/compose/composer.py` builds it from the spec. `agentogami/kernel/compose/engine.py` fixes its parts: dispatch's capability outermost, a model guard innermost, and a governed model from the gateway. When a run starts, the runtime checks that the agent in hand is the one compose built, and refuses any other (`agentogami/kernel/runtime/lifecycle.py`).

A client starts a run over HTTP. `POST /api/sessions/{session_id}/runs` with `input` and `request_key` returns a run id. `GET /api/runs/{run_id}` returns its status and result (`agentogami/hosts/api.py`).

## 1. One turn, step by step

```text
message
  |
  v
start: dedupe, one live run per session, run row written
  |
  v
+-> build the request: layers 1 to 8                    (section 2)
|     |
|     v
|   gateway: fit, admit and commit, send, settle        every model call
|     |
|     v
|   store the response and its tool calls               before any tool runs
|     |
|     v
|   each tool call: dispatch                            every tool call
|     validate, prepare, policy, token, run, record
|     |
|     v
|   store the results and the next request
+---+  the model called tools: go round again
    |
    v
  no tool call: the answer ends the turn
  (or a limit, a cancel, an error, or a wait: section 4)
```

**1. The run starts.** `Runtime.start` (`agentogami/kernel/runtime/lifecycle.py`) writes the run in one unit of work. The same request key with the same body is the same run, so a client that lost the reply gets its run back. A session has at most one live run. The run row holds its scope: the tools it may call, its limits and its deadline. A worker (`agentogami/hosts/worker.py`) claims the run with a lease and drives it. It renews the lease every 10 seconds, and the lease lasts 30 (`agentogami/hosts/settings.py`).

**2. The request is built** from the spec and the stored history, in eight layers (section 2).

**3. The gateway admits and records the request.** `GovernedModel.request` (`agentogami/kernel/gateway/model.py`) does these steps in order:

- It finds the run. A request with no run is refused and never sent.
- It fits the request in the model's window. A request that cannot fit ends the run `limit_reached(context)` before anything is reserved.
- It admits the request. `Budget.admit` (`agentogami/kernel/budget/brake.py`) holds the worst-case cost against the run's budget rows, counts the model request, and checks the deadline and active time. This commits in its own transaction before the send. A refusal raises the kernel's stop, never a provider error the SDK could retry.
- It sends the request with the attempt id in a header. No transaction is open during the call.
- It settles from the usage the response reports, in a new transaction. When the outcome is unknown, such as a timeout or a cut stream, the whole hold stays.

Retries and fallbacks belong to the gateway as well. There are at most 3 attempts per model, and each retry or fallback is a new attempt, admitted again (`agentogami/kernel/gateway/retry.py`). Provider clients are built with `max_retries=0` (`agentogami/kernel/gateway/build.py`). No other module imports a provider SDK (`.importlinter`).

**4. The model answers, and the answer is stored first.** Text streams to viewers as it arrives (`agentogami/kernel/runtime/execution.py`). Before any tool runs, runtime stores the response and one row per tool call, counts the calls against the run's limit and runs the no-progress check, all in one commit (`_frontier` in `agentogami/kernel/runtime/lifecycle.py`). If the process dies after this point, the stored response is what happened.

**5. Each tool call passes dispatch.** `KernelToolCapability` (`agentogami/kernel/dispatch/capability.py`) wraps every tool call. For each call it does this:

1. If the run has stopped, the call is skipped with a notice.
2. The tool must be in the registry (`agentogami/kernel/dispatch/registry.py`). A tool with no declaration is denied, and the model gets an error.
3. The arguments are validated against the tool's input model. A failure is a counted retry for the model.
4. The call is looked up by its run and call id, so a replayed call finds its stored operation.
5. The call is prepared: canonical arguments, a digest and an operation id (`agentogami/kernel/dispatch/prepare.py`).
6. Policy decides Allow, Ask or Deny. The strictest rule wins, and an error is a Deny (`agentogami/kernel/policy/evaluation.py`). A denial is the call's result and counts toward the run's denial limit.
7. A read is bounded by the lesser of the tool's timeout and the run's time left. A single-use token is minted for exactly this call and these arguments (`agentogami/kernel/dispatch/ledger.py`). The tool body runs only if it holds the token (`agentogami/kernel/dispatch/guard.py`).
8. A write goes through one admission transaction first (`agentogami/kernel/dispatch/admission.py`). Sections 4 to 6 describe it.
9. The outcome is recorded before the result is shown to the model.

**6. The result returns.** A result over the tool's size limit is stored, and the model gets a `<persisted-output>` block that names it (`agentogami/kernel/dispatch/spill.py`). Before the next request, runtime commits a checkpoint: the tool results, the next request, the time used and the denial counts (`_checkpoint` in `agentogami/kernel/runtime/lifecycle.py`). Then the loop goes round again from step 2.

**7. The loop ends.** The run is `completed` when the model answers without a tool call. It also ends when it reaches a limit (`LimitReason` in `agentogami/contracts.py`: `budget`, `model_requests`, `tool_calls`, `active_time`, `deadline`, `context`, `denials`, `no_progress`), when it is cancelled, when an error fails it, or when it waits (section 4). At the model-request and tool-call limits the engine sends one last request with no tools, so the model can write a summary (`agentogami/kernel/budget/summary.py`). The other stops (money, time, denials and no progress) give no such request.

## 2. The context layers, and what is cached

Every request is assembled in this order, stable part first (`agentogami/kernel/context/layers.py`):

| Layer | What it holds | Where |
|---|---|---|
| 1 | Platform instructions: who the agent is, tool-use rules, the untrusted-content rule, honesty about limits. A constant of the release. | `agentogami/kernel/context/layers.py` |
| 2 | Profile instructions: one text per profile. | `agentogami/kernel/context/layers.py` |
| 3 | The `instructions` of `agent.yaml`, as given. After them, a guidance block for each enabled capability and the MCP block when the spec lists a server. | `agentogami/capabilities/guidance.py`, `agentogami/kernel/compose/mcp.py` |
| 4 | Skill names and descriptions. | `agentogami/capabilities/skills/loader.py` |
| 5 | Tool definitions: the tools the run's scope allows, sorted by name. | `agentogami/kernel/context/tools.py` |
| 6 | History, owned by the server. | `agentogami/kernel/context/pairs.py` |
| 7 | Results of tools marked untrusted, wrapped as data, and the client's own volatile state. | `agentogami/kernel/context/tail.py`, `agentogami/kernel/context/volatile.py` |
| 8 | The no-progress notice while a streak lasts, and a status block with what is left of the run's limits where it is enabled. | `agentogami/kernel/context/tail.py` |

Layer 5 only hides tools from the model. A call to a hidden tool still reaches dispatch, which denies it and counts it.

In layer 6, tool calls and their results are kept in whole pairs: no request leaves with a call whose result is missing (`agentogami/kernel/context/pairs.py`). Old tool results are shortened, and the stored originals stay intact (`agentogami/kernel/context/shortening.py`). An agent that declares a `summarizer` model role also has its older turns summarized when a request crosses 75 percent of the model's window, or 50 percent for windows of 512,000 tokens or more (`agentogami/kernel/context/planning.py`, `agentogami/kernel/compose/compaction.py`).

Layer 7 wraps each result of an untrusted tool in an `<untrusted_tool_result>` block that tells the model it is data, not instructions. The label goes on the request copy. The stored result is unchanged.

What is cached:

- Layers 1 to 5 hold no time, id or per-step state. One spec gives the same bytes on every request (`agentogami/kernel/context/layers.py`).
- On the Anthropic wire, the gateway puts a cache marker on the system prompt, which also covers the tool definitions, and on the three newest user messages. Four is the provider's limit (`agentogami/kernel/gateway/cache.py`). Each model's `cache` setting in the deploy file is `auto`, `on` or `off`. `auto` marks only requests to the vendor's own API. The OpenAI wire has no markers, so the gateway sends a per-conversation `prompt_cache_key` instead.
- A deployment has one marker lifetime, `5m` by default or `1h`. A run that no person is waiting on, such as a helper, a trigger or a task, always uses `5m`. A one-shot role such as the judge or the summarizer sends no markers (`agentogami/kernel/gateway/cache.py`).
- Text that layers 7 and 8 state is stored with the request that stated it, and every later request sends it again in the same place. It is stated again only when it changes (`agentogami/kernel/context/tail.py`, `agentogami/kernel/events/stated.py`). So the history's bytes do not change from step to step.
- Some prefix changes are on purpose: a summary, a shortened old result, a new tool list. The gateway never sends a thinking block that was written under another prefix (`agentogami/kernel/gateway/thinking.py`).

## 3. A helper

A helper is a second run, started by a tool call of the first. The tool is `delegate` (`agentogami/kernel/dispatch/children.py`). The agent lists its helpers in `agent.yaml` under `capabilities.delegation.helpers`, each with a name, a description and instructions, and sets `limits.max_depth: 1`. The parent calls `delegate` with the name of one helper and one text, `input`.

**What it receives.** Only that text. The helper starts in a new session with no history (`agentogami/kernel/runtime/children.py`). The engine derives its spec from the parent's: the same models, policy and budget currency, only the knowledge search, web reading and shop capabilities, and an instruction to reply with a short report (`agentogami/hosts/designed_delegation.py`). It runs as the same person, with a narrower scope: read tools only, a slice of the parent's limits, and a deadline no later than the parent's. Its model calls and tool calls go through the same gateway and dispatch. The limits are in `docs/ARCHITECTURE.md`.

**What comes back.** The helper's final text, in a receipt with its run id, its status, its output, any partial output and the limit it reached, if any (`child_outcome` in `agentogami/kernel/runtime/children.py`). The parent's tool call waits for it.

**Why the report is untrusted text.** A helper reads material the parent never sees, such as web pages and documents. That material can contain text that tries to give orders. The report is data. Both child tools, `delegate` and `deep_search`, declare their result `untrusted` (`agentogami/kernel/dispatch/children.py`). The parent's next request wraps the report in the same `<untrusted_tool_result>` block as any retrieved text (`agentogami/kernel/context/tail.py`). The `delegate` tool's own description tells the parent that the report is the helper's account, to be checked before it is passed on (`agentogami/hosts/designed_delegation.py`). The test is `tests/kernel/runtime/test_child_tool.py`.

Deep search is a development-only path today. It is one fixed helper with web tools only, on the `research` profile in a `dev` deployment. Its report is accepted only if its sources are ones the helper's run actually cited (`agentogami/hosts/deep_search.py`).

## 4. What happens while a run waits

**For an approval.** When policy says Ask, dispatch commits an operation row and an approval row, then raises the SDK's `ApprovalRequired` (`agentogami/kernel/dispatch/capability.py`, `agentogami/kernel/policy/requests.py`). The run ends its segment as `waiting_approval` and gives up its worker (`agentogami/kernel/runtime/lifecycle.py`). Nothing waits in memory. A person lists the cards with `GET /api/approvals` and decides one with `POST /api/approvals/{approval_id}` (`agentogami/hosts/approval_routes.py`). When the last pending approval of the run is decided, the run is marked for resume and a worker claims it (`approvals_decided` in `agentogami/kernel/runtime/lifecycle.py`). The decisions come back from stored rows, never from model text (`agentogami/kernel/runtime/approval_resume.py`). Each approved call then goes through admission. An approval nobody decides expires, and a run past its deadline ends `limit_reached(deadline)` (`sweep_approvals` and `sweep_deadlines` in the same file).

**For a person.** An agent that needs an answer ends its turn with a question as its output: up to five questions, up to four choices each (`agentogami/kernel/compose/questions.py`). The turn completes. The person's reply starts a new run in the same session. A hand-off to staff (`agentogami/capabilities/handoff/descriptor.py`) works like an approval: the run waits until staff take the case or close it.

**After a crash.** A worker keeps its lease alive while it runs. When the process dies, the lease runs out and the scanner takes the run back: the generation goes up by one, so the old worker's later writes are refused, and the status becomes `interrupted` (`recover` in `agentogami/kernel/runtime/lifecycle.py`, `agentogami/kernel/runtime/lease.py`).

Then the scanner looks at every write that was admitted but has no recorded outcome (`agentogami/kernel/dispatch/reconciliation.py`). It never sends such a write again blindly. What it does depends on the tool's effect class (`EffectClass` in `agentogami/contracts.py`, `agentogami/kernel/dispatch/followup.py`):

| Effect class | A write whose outcome is unknown |
|---|---|
| `WRITE_IDEMPOTENT` | The same call is sent again with the same idempotency key, only inside the tool's declared window. |
| `WRITE_RECONCILABLE` | The tool's `lookup_outcome` runs first. A send follows only if the lookup shows the write did not happen. |
| `WRITE_UNSAFE` | The operation becomes `unknown`. Nothing is sent again. |

A write that stays unknown puts the run in `needs_reconciliation`, and it does not go on by itself. A person who may act on the run's workspace records `applied` or `not_applied` (`POST /api/operations/{op_id}/resolve`, `agentogami/hosts/unknown_routes.py`). An operator can do the same with `agentogami reconcile`. The record is evidence only: nothing is sent.

Resuming is an explicit request, `POST /api/runs/{run_id}/resume` (`agentogami/hosts/api.py`). The next claim loads the run's stored messages and goes on. A call the model made and dispatch never answered goes through dispatch again as a new call. A read runs again. A write is evaluated as a new call. An operation that already committed returns its stored result. No result is ever invented.

## 5. Approvals: where they sit, what they bind to, who gives them

**Where they sit.** An approval is not a flag on the model loop and not code inside a tool. It sits in dispatch and policy, between the model's call and the tool's body. The tool body never sees a call that was not admitted. The engine does not use the SDK's own approval switches, because they would defer a call before dispatch could look at it (`AGENTS.md`). There are three parts:

1. The decision. `evaluate` returns Ask when the tool's `approval` rule asks (`ApprovalAlways`, or `ApprovalWhen` with a predicate over the arguments), or when the tool's effect class is unknown (`agentogami/kernel/policy/evaluation.py`).
2. The card. The operation row (written only by dispatch) and the approval row (written only by policy) commit before the run pauses.
3. The use. The approval is consumed inside the admission transaction, together with the budget hold and the committed intent (`agentogami/kernel/dispatch/admission.py`, `agentogami/kernel/policy/consume.py`).

**What it binds to.** The approval row carries the operation id, the tool's version, the requester, the reviewer rule, an expiry no later than the run's deadline, and a digest. The digest is a SHA-256 over the client, the principal, the tool, its version, the canonical arguments, the resource and the preconditions (`action_digest` in `agentogami/kernel/dispatch/prepare.py`). At admission, `consume` compares each of these with the call about to run. A mismatch is refused. An approval is used once. The reviewer's screen sends the digest of what it showed, and a different digest is a conflict that changes nothing (`agentogami/kernel/policy/decisions.py`). A new tool version supersedes the pending approvals of the old one (`agentogami/kernel/policy/approval_lifecycle.py`).

**Who may give one.** Only a person with a user principal. A model, a tool, a helper or a service cannot, because the decision route needs a person's bearer token and no tool reaches it (`agentogami/hosts/approval_routes.py`). The deployment's current authority is read at decision time and again at admission (`agentogami/kernel/policy/decisions.py`, `agentogami/kernel/policy/consume.py`):

- The person must hold a role named by the card's reviewer rule, and may not be the requester when the rule says `not_requester`.
- A card for an execute-class tool, or a tool that needs client staff, needs a member of the client's staff.
- A card made by the no-progress stop can only be decided by the person who asked.
- For some tools only the requester or an administrator decides the card.
- One reviewer decides. A rule that needs several is refused.

Staff can also save a rule that approves matching calls by code, inside the admission transaction, up to a daily limit. It applies only to writes of built agents' connectors, custom tools and email. The approval it writes names the rule, not a person (`agentogami/kernel/policy/by_rule.py`).

## 6. What the engine guarantees, and the test for each

| Guarantee | Implemented in | Proved by |
|---|---|---|
| Every model call is admitted and recorded before it is sent. A refused admission sends nothing. Retries, fallbacks and streams each have their own attempt record. | `agentogami/kernel/gateway/model.py`, `agentogami/kernel/budget/brake.py` | `tests/kernel/gateway/test_governed_model.py` (the record exists at the send; no send when refused), `tests/conformance/test_a1_model_census.py` (each provider request matches exactly one attempt) |
| Only the gateway reaches a provider. | `agentogami/kernel/gateway/build.py` | `tests/kernel/gateway/test_gateway_choke_point.py`, `tests/test_import_contracts.py` |
| Every tool call passes dispatch and holds a token. A tool with no declaration never runs. | `agentogami/kernel/dispatch/capability.py`, `agentogami/kernel/dispatch/guard.py` | `tests/conformance/test_a2_tool_census.py` |
| Every write runs under an approval for its exact arguments, tool version and requester. A changed argument, a changed version, an expired approval or a second use is refused, and the effect happens once. | `agentogami/kernel/dispatch/admission.py`, `agentogami/kernel/policy/consume.py` | `tests/conformance/test_b2_binding.py`, `tests/conformance/test_b1_durable_approval.py` (pause, kill the process, restart, approve: one execution), `tests/kernel/runtime/test_dispatch_admission.py` |
| Only a person the deployment currently knows, with a role the card names, can approve. | `agentogami/kernel/policy/decisions.py` | `tests/kernel/runtime/test_approval_decisions.py` (`test_decision_uses_current_exact_authority`) |
| An uncertain write is never sent again blindly. After a lost reply or a crash it is resolved by the same key, a lookup or a person, depending on the effect class. | `agentogami/kernel/dispatch/followup.py`, `agentogami/kernel/dispatch/reconciliation.py` | `tests/conformance/test_b3_lost_response.py`, `tests/conformance/test_b4_crash_points.py` |
| One writer per table. Kernel code writes a table only from the package that owns it. | `agentogami/kernel/state/writers.py` | `tests/kernel/state/test_state_single_writer.py`, `tests/kernel/state/test_state_writer_map_lint.py` |

A developer's own agent can run the conformance suite that ships in the package against its own composition with `agentogami test` (`agentogami/hosts/test.py`). `CONTRIBUTING.md` says how.

## Next

- [Architecture](ARCHITECTURE.md): the packages, the chokepoints and the twelve rules.
- [Governed tools and MCP](MCP-AND-TOOLS.md): write a tool and an approval.
- [Reference parameters](REFERENCE-PARAMETERS.md): every default and limit.
