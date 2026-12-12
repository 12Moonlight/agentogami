"""T02.53: fit and bound, step 1 of every model attempt (gateway-budget.md section 5 row 02.53 and section 6
T02.53; design section 7.2 step 1 L594, section 9.2 "Bound per attempt" and checklist item 2).

Every provider request goes to the census transport (`agentogami.testing.census.models`) through the SDK
clients `build_model` made, on both anthropic wires, with 02.60's real brake on a migrated schema
(`postgres`). A model's window is the deploy file's (the admin registers it), given to the
harness's `ProviderModel` as compose gives it.

- `test_unfittable_request_stops_with_context_limit`: a request whose input, counted by Hermes's rough estimate, plus
  the output limit it sends cannot fit its model's window stops with `LimitReached(context)` before
  admission, on both paths: no reservation, nothing on the transport, the budget untouched.
- `test_fitting_request_is_admitted_with_estimated_bound`: the bound held is the estimate at the prices
  (brake: "an estimate, used for holds and alerts"), and CJK text counts denser than ASCII (Hermes).
- `test_fallback_with_smaller_window_stops_with_context_limit`: a switch is a new attempt from step 1, so
  a fallback whose window cannot fit the request stops the run the same way.
- `test_fallback_is_fitted_on_the_messages_it_is_sent` (the 02.53 review's F5): each attempt is fitted on the
  messages its own model is sent, not the main model's: an Anthropic fallback wraps a mid-history system prompt
  an OpenAI main model sends as it is, so the two lists count differently.
- `test_request_estimate_counts_what_the_wire_sends`: the request estimate counts the instructions once, an
  image flat, an opaque replay blob not at all, and the tool definitions.
- `test_estimator_shared_by_dispatch_and_gateway`: one token estimate, Hermes's, for the gateway's fit and
  dispatch's spill, whose thresholds are unchanged.
"""

from __future__ import annotations

from typing import Any

import pytest
from gateway_harness import BASE_URLS, FAKE_KEY, WIRES, BudgetDb, Gateway, gateway, run_deps
from pydantic_ai.messages import (
    BinaryContent,
    ModelMessage,
    ModelRequest,
    ModelResponse,
    PartDeltaEvent,
    PartStartEvent,
    SystemPromptPart,
    TextPart,
    TextPartDelta,
    ThinkingPart,
    UserPromptPart,
)
from pydantic_ai.models import ModelRequestParameters
from pydantic_ai.models.anthropic import AnthropicModel
from pydantic_ai.providers.anthropic import AnthropicProvider
from pydantic_ai.tools import ToolDefinition
from sqlalchemy.ext.asyncio import AsyncEngine

from agentogami.contracts import LimitReached, LimitReason, RunDeps
from agentogami.kernel.events.estimate import IMAGE_TOKENS, estimate_request_tokens
from agentogami.kernel.gateway import Transient, Wire
from agentogami.kernel.gateway.pricing import FRAMING_TOKENS, Prices, request_bound
from agentogami.kernel.state import SqlUnitOfWorkFactory
from agentogami.testing.census import Error, Text

MAIN = "census-model"
FALLBACK = "census-fallback"
WINDOW = 20_000
"""A window the long prompt below fits without its output limit, and does not fit with it."""
LONG = "x" * 60_000
"""About 15,000 tokens at Hermes's four ASCII characters a token: with the framing allowance (1,000) it
fits `WINDOW`, and with the harness's output limit (8,192) it does not."""
OUTPUT_LIMIT = 8_192
"""The harness's `max_output_tokens`, which its models send as `max_tokens`."""
PRICES = Prices("USD", input=1_000_000, output=3_000_000, cache_read=100_000, cache_write=2_000_000)
"""Per million tokens, in micro-units of the budget harness's currency: the dearest input price is the cache
write's, 2 micro-units a token; output is 3 micro-units a token."""
AROUND_A_PROMPT = len('{"parts":[{"content":"","part_kind":"user-prompt"}],"kind":"request"}')
"""69: the characters Hermes's estimate counts around a run's first prompt (the request as the SDK stores it,
less what no wire sends: its timestamps, run ID and empty fields)."""


async def _streamed(
    gw: Gateway, prompt: str, deps: RunDeps, message_history: list[ModelMessage] | None = None
) -> str:
    """The run streamed through `run_stream_events`, read to its end: the text it streamed."""
    texts: list[str] = []
    async with gw.agent.run_stream_events(prompt, deps=deps, message_history=message_history) as events:
        async for event in events:
            if isinstance(event, PartStartEvent) and isinstance(event.part, TextPart):
                texts.append(event.part.content)
            elif isinstance(event, PartDeltaEvent) and isinstance(event.delta, TextPartDelta):
                texts.append(event.delta.content_delta)
    return "".join(texts)


async def _ask(
    gw: Gateway, prompt: str, deps: RunDeps, *, stream: bool, message_history: list[ModelMessage] | None = None
) -> str:
    """The run on the request path (`agent.run`) or the stream path (`run_stream_events`)."""
    if stream:
        return await _streamed(gw, prompt, deps, message_history)
    return (await gw.agent.run(prompt, deps=deps, message_history=message_history)).output


@pytest.mark.postgres
@pytest.mark.parametrize("stream", [False, True], ids=["request", "stream"])
@pytest.mark.parametrize("wire", WIRES)
def test_unfittable_request_stops_with_context_limit(gateway_db: BudgetDb, wire: Wire, stream: bool) -> None:
    """Design section 7.2 step 1 (L594): the input counted (Hermes's rough estimate) plus the output limit the request
    sends (the harness's model sends 8,192) cannot fit the model's window, so the run stops with
    `limit_reached(context)` BEFORE admission (step 2): no reservation, no request on the transport, no
    event, and the run's budget row exactly as it was. The input alone (with the framing allowance) fits:
    leaving the output limit out of the check would let it through."""
    run = gateway_db.seed_run()
    before = gateway_db.root_row(run)

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Text("never sent")], SqlUnitOfWorkFactory(engine),
                     provider_changes={MAIN: {"window": WINDOW}})
        with pytest.raises(LimitReached) as caught:
            await _ask(gw, LONG, run_deps(run), stream=stream)
        return gw, caught.value

    gw, stop = gateway_db.run(go)
    assert stop.reason is LimitReason.CONTEXT
    assert gw.transport.requests == []
    assert gateway_db.reservations(run) == []
    assert gateway_db.events(run) == []
    assert gateway_db.root_row(run) == before


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_fitting_request_is_admitted_with_estimated_bound(gateway_db: BudgetDb, wire: Wire) -> None:
    """Design section 9.2 "Bound per attempt": the bound held is (the input estimate + the framing allowance),
    padded by a quarter (`pricing.INPUT_PAD`, review M2), at the dearest input price, plus the output limit at the
    output price, rounded up to the micro-unit
    (Hermes's `estimate_usage_cost`, adapted). The input estimate is Hermes's: an ASCII byte is a quarter of
    a token, a CJK character a whole one, so the same number of CJK characters holds a larger bound (the
    skeleton's one token per byte held the opposite: a CJK character is three bytes, yet one token)."""
    ascii_run, cjk_run = gateway_db.seed_run(), gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Text("ok"), Text("ok")], SqlUnitOfWorkFactory(engine),
                     bound_fn=request_bound(PRICES, OUTPUT_LIMIT), provider_changes={MAIN: {"window": 64_000}})
        await gw.agent.run("a" * 4_000, deps=run_deps(ascii_run))
        await gw.agent.run("你" * 4_000, deps=run_deps(cjk_run))
        return gw

    gw = gateway_db.run(go)
    ascii_tokens = (4_000 + AROUND_A_PROMPT + 3) // 4  # 1,018: ceil(bytes / 4)
    cjk_tokens = 4_000 + (AROUND_A_PROMPT + 3) // 4  # 4,018: one token an ideograph, then the ASCII around it
    [ascii_hold] = gateway_db.reservations(ascii_run)
    [cjk_hold] = gateway_db.reservations(cjk_run)
    assert ascii_hold["bound"] == -(-((ascii_tokens + 1_000) * 2 * 5 + OUTPUT_LIMIT * 3 * 4) // 4) == 29_621
    assert cjk_hold["bound"] == -(-((cjk_tokens + 1_000) * 2 * 5 + OUTPUT_LIMIT * 3 * 4) // 4) == 37_121
    assert [request.model for request in gw.transport.requests] == [MAIN, MAIN]


@pytest.mark.postgres
@pytest.mark.parametrize("stream", [False, True], ids=["request", "stream"])
@pytest.mark.parametrize("wire", WIRES)
def test_fallback_with_smaller_window_stops_with_context_limit(gateway_db: BudgetDb, wire: Wire, stream: bool) -> None:
    """Design section 7.2 L600: a switch is a new attempt from step 1, so the fallback is fitted in its own
    window. The request fits the main model's window (200K); its 429 switches to the fallback at once
    (02.52), whose window (12K) cannot hold the input plus the output limit: the run stops with
    `limit_reached(context)` before the fallback's admission. One request was sent, to the main model, and
    the only reservation is its own."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Error(429, "rate limit exceeded"), Text("never sent")], SqlUnitOfWorkFactory(engine),
                     fallbacks=[FALLBACK], provider_changes={MAIN: {"window": 200_000}, FALLBACK: {"window": 12_000}})
        with pytest.raises(LimitReached) as caught:
            await _ask(gw, "a" * 20_000, run_deps(run), stream=stream)
        return gw, caught.value

    gw, stop = gateway_db.run(go)
    assert stop.reason is LimitReason.CONTEXT
    assert [request.model for request in gw.transport.requests] == [MAIN]
    [reservation] = gateway_db.reservations(run)
    assert (reservation["purpose"], reservation["model"]) == ("main", MAIN)


@pytest.mark.postgres
@pytest.mark.parametrize("stream", [False, True], ids=["request", "stream"])
def test_fallback_is_fitted_on_the_messages_it_is_sent(gateway_db: BudgetDb, stream: bool) -> None:
    """The 02.53 review's F5: the fit counts the messages the attempt's own model is sent. The SDK prepares the
    history for the main model (an OpenAI one sends a system prompt in the middle of the history as it is); a
    fallback on the Anthropic wire prepares it again (`GovernedModel._messages_for`), wrapping each such part as
    a `<system>` user prompt, which counts fewer tokens. The history has 19 such parts, and the fallback's window
    holds the request prepared for it, with five tokens to spare, and does not hold the main model's list. The
    main model's 429 switches to the fallback, which is admitted and sent the request (and answers 401, so the request
    ends with the 429 that caused the switch): counting the main model's list instead would refuse a request that fits with
    `limit_reached(context)`, before the fallback's admission."""
    run = gateway_db.seed_run()
    history: list[ModelMessage] = [
        ModelRequest(parts=[UserPromptPart("opening")]), ModelResponse(parts=[TextPart("ok")]),
    ]
    for number in range(20):
        history.append(ModelRequest(parts=[SystemPromptPart(f"note {number}"), UserPromptPart(f"question {number}")]))
        history.append(ModelResponse(parts=[TextPart(f"answer {number}")]))
    prompt = "and now?"
    sent = [*history, ModelRequest(parts=[UserPromptPart(prompt)])]
    prepared = AnthropicModel(FALLBACK, provider=AnthropicProvider(api_key=FAKE_KEY)).prepare_messages(sent)
    nothing = ModelRequestParameters()
    main_tokens, fallback_tokens = estimate_request_tokens(sent, nothing), estimate_request_tokens(prepared, nothing)
    assert fallback_tokens + 10 < main_tokens  # the two lists count differently: the premise of the test
    window = fallback_tokens + FRAMING_TOKENS + OUTPUT_LIMIT + 5

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(
            "openai", [Error(429, "rate limit exceeded"), Error(401, "authentication_error: invalid x-api-key")],
            SqlUnitOfWorkFactory(engine), fallbacks=[FALLBACK],
            provider_changes={
                MAIN: {"window": 200_000},
                FALLBACK: {"wire": "anthropic", "base_url": BASE_URLS["anthropic"], "window": window},
            },
        )
        with pytest.raises(Transient) as caught:
            await _ask(gw, prompt, run_deps(run), stream=stream, message_history=history)
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert (error.kind, error.status, error.model_name) == ("rate_limit", 429, MAIN)
    assert [request.model for request in gw.transport.requests] == [MAIN, FALLBACK]
    held = [(row["purpose"], row["model"]) for row in gateway_db.reservations(run)]
    assert held == [("main", MAIN), ("fallback", FALLBACK)]


def test_request_estimate_counts_what_the_wire_sends() -> None:
    """Hermes's request estimate (`estimate_request_tokens_rough`), ported to the SDK's messages: the
    instructions once, however many stored requests carry them; an image at Hermes's flat 1,500 tokens
    whatever its bytes (counted by its base64, a 300 KB image alone would take 100K tokens and stop the run
    at the fit); another binary part by its base64, as the wire carries it; an opaque replay blob (a
    thinking part's signature) not at all; and each tool definition by its name, description and schema."""
    nothing = ModelRequestParameters()

    def tokens(*messages: ModelMessage, parameters: ModelRequestParameters = nothing) -> int:
        return estimate_request_tokens(list(messages), parameters)

    plain = ModelRequest(parts=[UserPromptPart("hi")])
    told = ModelRequest(parts=[UserPromptPart("hi")], instructions="i" * 4_000)
    reply = ModelResponse(parts=[TextPart("ok")])
    assert tokens(told) - tokens(plain) == 1_000
    assert tokens(told, reply, told) - tokens(plain, reply, plain) == 1_000

    def shown(data: bytes, media_type: str) -> ModelRequest:
        return ModelRequest(parts=[UserPromptPart(["look", BinaryContent(data=data, media_type=media_type)])])

    looked = tokens(ModelRequest(parts=[UserPromptPart(["look"])]))
    small_image = tokens(shown(b"\x00" * 3_000, "image/png"))
    large_image = tokens(shown(b"\x00" * 300_000, "image/png"))
    assert small_image == large_image and IMAGE_TOKENS <= large_image - looked < IMAGE_TOKENS + 20
    # 3,000 bytes are 4,000 base64 characters: at least a thousand tokens.
    assert tokens(shown(b"\x00" * 3_000, "application/pdf")) - looked >= 4_000 // 4

    thought = ModelResponse(parts=[ThinkingPart("weighing it", signature="s" * 40_000)])
    assert tokens(plain, thought) == tokens(plain, ModelResponse(parts=[ThinkingPart("weighing it")]))

    tool = ToolDefinition(name="search", description="d" * 4_000, parameters_json_schema={"type": "object"})
    with_tool = tokens(plain, parameters=ModelRequestParameters(function_tools=[tool]))
    assert with_tool - tokens(plain) == (len("search") + 4_000 + len('{"type":"object"}') + 3) // 4


def test_estimator_shared_by_dispatch_and_gateway() -> None:
    """Shared pure sizing stays below dispatch and gateway; separates result bounds
    from the unchanged request estimate. The numeric budget thresholds stay unchanged."""
    from agentogami.kernel.dispatch import capability, spill
    from agentogami.kernel.events import estimate
    from agentogami.kernel.gateway import model

    assert spill.estimate_tokens_rough is estimate.estimate_tokens_rough
    assert spill.result_text_bound is estimate.result_text_bound
    assert capability.result_tokens is spill.result_tokens
    assert model.estimate_request_tokens is estimate.estimate_request_tokens
    # Result bytes use the request estimator still returns the inherited rough values.
    shown = spill.presented("a" * 40_000)
    assert shown is not None and shown.tokens == 40_000
    over = spill.presented("a" * 40_001)
    assert over is not None and over.tokens == 40_001
    assert estimate.estimate_tokens_rough("你好世界") == 4
    assert [spill.step_budget(window) for window in (None, 10_000, 100_000, 200_000)] == [50_000, 4_000, 30_000, 50_000]
