"""T02.52: typed errors, retry and fallback (gateway-budget.md section 4 "Typed errors", "Retry rule" and
"Fallback", section 5 row 02.52, section 6 T02.52, section 8 `test_error_taxonomy` and
`test_he_fix_cutoff`, section 9; design section 7.2 step 6 L600; P8).

Every provider request goes to the census transport (`agentogami.testing.census.models`) through the SDK
clients `build_model` made, on both anthropic wires, with 02.60's real brake on a migrated schema
(`postgres`). A role's fallback is another model on the same wire and transport, so the census sees
which model each request asked for. The gateway's sleep is the harness's: it records each wait
(`Gateway.waits`) and returns at once; the budget's clock is stopped at `NOW`, so a run's time left is
its deadline (or its 600 s of active time) less `NOW`.

The named tests (T02.52):
- `test_transient_retry_is_new_attempt`: 529 then 200: two requests, two reservations matched 1:1, the
  second `retry`, both settled by 02.64's rule;
- `test_a_stream_cut_after_a_delta_is_retried_and_only_the_retry_is_stored` (P42, it replaces
  `test_no_retry_after_first_stream_event`): a stream the transport cuts after its first delta is retried inside the
  gateway; the caller saw the cut's delta only, and the one stored response is the retry's;
- `test_fatal_never_retried_or_failed_over`: 401, 402, 403 and a policy refusal, a fallback set: one
  request each, a typed `Fatal`;
- `test_cut_off_response_never_runs_tools`: a `max_tokens` stop inside a tool call, its arguments
  parsing or not, on a model whose limit cannot grow: no tool runs, the response is settled from its usage;
- `test_rate_limit_switches_to_fallback_at_once`: a 429 with a fallback switches with no wait; with none
  it waits the Retry-After and retries;
- `test_next_turn_starts_on_main_model`: the fallback position is the run's, never the shared model's.

And: a wait past the time left is not taken; a Retry-After past it raises at once; each attempt's
timeout is min(the provider's, the time left) with its read phase at most the stale read timeout of the request's size
, and an attempt cut by it is a `Transient(timeout)`; a
model failing with a 500, 502, 503, 529 or a timeout switches after its 2nd failed attempt, and a
`Fatal` after a `Transient` still never fails over (P8); three transient failures with no fallback raise
the last; a 413 or a context-length message stops the run `LimitReached(CONTEXT)` with no retry; a stream
that fails before its first event, as a provider error before it opened or as a raw transport error from
its body, is retried; so is a stream whose body the transport cuts after it opened (P42, a stalled read,
`test_a_stream_stalled_after_it_opened_is_retried`), and when no retry can be made (the attempts are spent, the
retry is refused by admission, or its wait would pass the time left) the cut's own error is raised
(`test_a_stream_cut_again_and_again_raises_the_cuts_own_error`,
`test_a_stream_cut_whose_retry_is_refused_raises_the_cuts_own_error`,
`test_a_stream_cut_when_the_wait_would_pass_the_time_left_raises_the_cuts_own_error`); so is a transient error event the
provider sends inside a stream that answered 200 (H1-01, `test_a_transient_error_event_inside_a_stream_is_retried_
and_only_the_retry_is_stored`, whose attempt settles at 0 when the provider's source says it bills no error event, C2-02,
`test_an_error_event_the_provider_does_not_bill_releases_its_attempts_hold`; a fatal one still fails with no retry) and a
stream that ends with no finish reason (H1-03, `test_a_stream_that_ends_with_no_finish_reason_is_a_drop_and_is_retried`);
a cut-off turn that says
something first, or calls two tools, never runs a tool; a typed error carries no body and no key; the port of the
legacy `tests/test_error_taxonomy.py` (one case per test there, through the real SDK errors); and `RunDeps` can key
the chain position.

02.52b, the cut-off retry, on both wires, requested and streamed: Hermes's boosted cap and its cases
(`test_boosted_output_cap_matches_hermes`); a cut tool call retried with a doubled limit, a new attempt
priced at it, the cut response never handed on (`test_cut_off_tool_call_is_retried_with_a_doubled_limit`); four
retries, then `IncompleteToolCall` (`test_cut_off_retries_stop_at_four_then_refuse`); the boost capped at the
model's `max_output` (`test_cut_off_retry_is_capped_at_the_model_max_output`) and clamped to the window
(`test_cut_off_retry_fits_the_window`); a retry refused by admission (`test_cut_off_retry_refused_by_admission_
stops_the_run`); the boost one-shot (`test_the_request_after_a_cut_off_retry_sends_the_normal_cap`); and a cut
answer with no tool call left as it is (`test_cut_off_text_only_is_not_retried`). The 02.52b review's fixes: on the
stream path each retry is a stream (`test_a_streamed_cut_off_is_retried_as_a_stream`, I-1), read to its end inside
the gateway, so none of its events reaches the caller (`test_a_streamed_cut_off_retry_publishes_no_delta`, I-1); and
the room counts the input the provider reported for the cut response (`test_cut_off_retry_room_counts_the_reported_
input`, M-2).
"""

from __future__ import annotations

import gc
import json
import re
import traceback
import weakref
from datetime import timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
from gateway_harness import (
    BASE_URLS,
    BOUND,
    CURRENCY,
    FAKE_KEY,
    NOW,
    WIRES,
    BudgetDb,
    Gateway,
    SeededRun,
    gateway,
    offline,
    run_deps,
)
from budget_harness import RecordingEmit, make_budget  # on the path once gateway_harness is imported
from pydantic import BaseModel
from pydantic_ai import Agent, AgentRunResultEvent, IncompleteToolCall, ModelHTTPError, ModelRetry, RunContext
from pydantic_ai.messages import (
    ModelRequest,
    ModelResponse,
    PartDeltaEvent,
    PartEndEvent,
    PartStartEvent,
    TextPart,
    TextPartDelta,
    UserPromptPart,
)
from pydantic_ai.models import ModelRequestParameters
from pydantic_ai.usage import RequestUsage
from pydantic_ai.toolsets import FunctionToolset
from sqlalchemy.ext.asyncio import AsyncEngine

from agentogami.contracts import (
    ApprovalNever,
    AuthorizedAction,
    EffectClass,
    LimitReached,
    LimitReason,
    RunDeps,
    Secret,
    ToolContext,
    ToolOutcome,
    ToolSpec,
)
from agentogami.kernel.compose import load_deploy
from agentogami.kernel.compose.engine import build_engine
from agentogami.kernel.dispatch.ledger import TokenLedger
from agentogami.kernel.dispatch import KernelToolCapability, ToolRegistry, sdk_tool, tool
from agentogami.kernel.events.registry import BYOK_KEY_UNAVAILABLE, PROVIDER_AUTH, PROVIDER_POLICY, PROVIDER_UNAVAILABLE
from agentogami.kernel.gateway import Fallback, Fatal, ModelGuard, ProviderModel, Transient, Wire, build_model, classify
from agentogami.kernel.gateway.context_limit import ContextExhausted
from agentogami.kernel.gateway.model import CUT_ANSWER_NOTE, STALE_READ_S, _stale_read_s, _with_read_cap
from agentogami.kernel.gateway.pricing import Prices, request_bound, usage_cost
from agentogami.kernel.gateway.retry import MAX_CUT_OFF_RETRIES, boosted_output_cap, cut_off_retry_cap
from agentogami.kernel.state import SqlUnitOfWorkFactory
from agentogami.testing.census import (CensusTransport, Cut, Error, InBandError, Minted, Ran, Recorded, Reply, SentRequest, Text,
                                     ToolCall, ToolCensus, attempt_mismatches)

MAIN = "census-model"
FALLBACK = "census-fallback"
UNBILLED = "anthropic billing notes: error responses are not billed (a test's stand-in)"
FOX = "the quick brown fox jumps"
COST = 120 * 2 + 30 * 5
"""What the harness's `price` makes of 120 input and 30 output tokens."""


def _attempts(db: BudgetDb, gw: Gateway, *runs: SeededRun) -> list[dict[str, Any]]:
    """The runs' reservations in the order of the requests that carried them, after the census matched
    each request to exactly one reservation by attempt ID, and each reservation to one request."""
    rows = [row for run in runs for row in db.reservations(run)]
    assert gw.transport.check(row["attempt_id"] for row in rows) == []
    by_id = {row["attempt_id"]: row for row in rows}
    return [by_id[request.attempt_ids[0]] for request in gw.transport.requests]


def _seen(attempts: list[dict[str, Any]]) -> list[tuple[str, str]]:
    return [(attempt["purpose"], attempt["model"]) for attempt in attempts]


def _held(attempt: dict[str, Any]) -> bool:
    return (attempt["status"], attempt["held"], attempt["actual"]) == ("held", BOUND.amount, None)


def _models(gw: Gateway) -> list[str]:
    return [request.model for request in gw.transport.requests]


async def _times_out(request: SentRequest) -> Text:
    """A reply the HTTP client's timeout cuts: the transport raises httpx's `ReadTimeout`, which the SDK
    turns into its `APITimeoutError` and pydantic_ai into a `ModelAPIError`."""
    raise httpx.ReadTimeout("timed out", request=None)  # type: ignore[arg-type]


def _chained(error: BaseException) -> list[BaseException]:
    """Every exception `error` chains, through `__cause__`, `__context__` and exception groups."""
    seen: list[BaseException] = []
    todo: list[BaseException] = [error]
    while todo:
        current = todo.pop()
        if any(current is known for known in seen):
            continue
        seen.append(current)
        todo.extend(e for e in (current.__cause__, current.__context__) if e is not None)
        todo.extend(getattr(current, "exceptions", ()))
    return seen


async def _streamed(gw: Gateway, deps: RunDeps) -> str:
    """The run streamed through `run_stream_events`, read to its end: the text it streamed."""
    texts: list[str] = []
    async with gw.agent.run_stream_events("hi", deps=deps) as events:
        async for event in events:
            if isinstance(event, PartStartEvent) and isinstance(event.part, TextPart):
                texts.append(event.part.content)
            elif isinstance(event, PartDeltaEvent) and isinstance(event.delta, TextPartDelta):
                texts.append(event.delta.content_delta)
    return "".join(texts)


async def _streamed_events(gw: Gateway, deps: RunDeps) -> tuple[list[Any], Any]:
    """The run streamed through `run_stream_events` (the SDK's `node.stream`, as runtime reads it), read to its end:
    every event the caller saw, and the run's result."""
    events: list[Any] = []
    async with gw.agent.run_stream_events("hi", deps=deps) as stream:
        async for event in stream:
            events.append(event)
    [done] = [event for event in events if isinstance(event, AgentRunResultEvent)]
    return [event for event in events if event is not done], done.result


def _heard(events: list[Any]) -> list[str]:
    """The text the caller was shown: each text part's start and each text delta."""
    heard: list[str] = []
    for event in events:
        if isinstance(event, PartStartEvent) and isinstance(event.part, TextPart) and event.part.content:
            heard.append(event.part.content)
        elif isinstance(event, PartDeltaEvent) and isinstance(event.delta, TextPartDelta) and event.delta.content_delta:
            heard.append(event.delta.content_delta)
    return heard


# --------------------------------------------------------------------------------------------
# T02.52: every retry and every fallback is a new governed attempt.
# --------------------------------------------------------------------------------------------


@pytest.mark.postgres
@pytest.mark.parametrize("source", [None, UNBILLED], ids=["no-source", "recorded-source"])
@pytest.mark.parametrize("wire", WIRES)
def test_transient_retry_is_new_attempt(gateway_db: BudgetDb, wire: Wire, source: str | None) -> None:
    """Design section 7.2 step 6 (L600): a retry goes back to step 1. A 529 then a 200: two requests,
    two reservations matched 1:1 by attempt ID, the first `main` and the second `retry`, each with an
    attempt ID of its own. The failed one is settled by 02.64's rule (held at its whole bound, or 0 when
    the provider's config records that its error responses are not billed); the second from its usage.
    The wait between them is Hermes's first backoff, 2 s plus up to half of it in jitter."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Error(529, "Overloaded"), Text("hello", input_tokens=120, output_tokens=30)],
                     SqlUnitOfWorkFactory(engine), unbilled_errors_source=source)
        result = await gw.agent.run("hi", deps=run_deps(run))
        return gw, result.output

    gw, output = gateway_db.run(go)
    assert output == "hello"
    first, second = _attempts(gateway_db, gw, run)
    assert first["attempt_id"] != second["attempt_id"]
    assert _seen([first, second]) == [("main", MAIN), ("retry", MAIN)]
    if source is None:
        assert _held(first)
    else:
        assert (first["status"], first["held"], first["actual"]) == ("settled", 0, 0)
    assert (second["status"], second["held"], second["actual"]) == ("settled", 0, COST)
    [wait] = gw.waits
    assert 2.0 <= wait <= 3.0


def _stalls(after_deltas: int, text: str = FOX) -> Cut:
    """A stream that opened, said `after_deltas` pieces of `text` and then stalled until the client's read timeout
    ended it (P25, live gate 11; P42): httpx's `ReadTimeout` out of the body."""
    return Cut(text, after_deltas=after_deltas, chunk_chars=5, read_timeout=True)


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_stream_stalled_after_it_opened_is_retried(
    gateway_db: BudgetDb, wire: Wire, caplog: pytest.LogCaptureFixture
) -> None:
    """P42 / (live: an upstream that stalls mid-body and never resumes; the stale read of cuts it with
    `ReadTimeout`): a stream that opened (HTTP 200, its first event read) and then stalled before any text is not a
    failed run. The cut attempt keeps its hold (no response says what was billed) and the request is retried
    by 's rule, one wait of Hermes's first backoff, as a new attempt admitted `retry` whose stream the gateway
    reads to its end itself: the output is the retry's, the caller saw no text of it (no duplicate display), and
    the retry is settled from its usage. One WARNING names the model, the cut attempt and the error's class, never
    the error's text."""
    run = gateway_db.seed_run()
    caplog.set_level("WARNING", logger="agentogami.kernel.gateway.model")

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_stalls(0), Text(FOX, input_tokens=120, output_tokens=30, chunk_chars=5)],
                     SqlUnitOfWorkFactory(engine))
        events, result = await _streamed_events(gw, run_deps(run))
        return gw, events, result

    gw, events, result = gateway_db.run(go)
    assert result.output == FOX
    assert _heard(events) == []  # the retry's stream is read inside the gateway: none of its text reached the caller
    first, second = _attempts(gateway_db, gw, run)
    assert first["attempt_id"] != second["attempt_id"]
    assert _seen([first, second]) == [("main", MAIN), ("retry", MAIN)]
    assert _held(first) and (second["status"], second["actual"]) == ("settled", COST)
    [wait] = gw.waits
    assert 2.0 <= wait <= 3.0
    [warning] = [record.getMessage() for record in caplog.records
                 if record.name == "agentogami.kernel.gateway.model" and "cut after it opened" in record.getMessage()]
    assert warning == (
        f"a model stream was cut after it opened (P42): model={MAIN} attempt={first['attempt_id']} error=ReadTimeout"
    )


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_stream_cut_after_a_delta_is_retried_and_only_the_retry_is_stored(gateway_db: BudgetDb, wire: Wire) -> None:
    """P42 / the case that replaces `test_no_retry_after_first_stream_event` (a stream cut after its first
    delta was never retried): the transport cuts the stream after its first delta, with a fallback set. The caller was
    shown that delta, "the q", and its part end, and nothing more; the run's output and its one stored
    `ModelResponse` are the retry's ("hello there"), so the cut text is in no history. The retry is on the same
    model (one failure is a retry, a switch comes after the second), and the cut attempt is held."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_stalls(1), Text("hello there")], SqlUnitOfWorkFactory(engine), fallbacks=[FALLBACK])
        events, result = await _streamed_events(gw, run_deps(run))
        return gw, events, result

    gw, events, result = gateway_db.run(go)
    assert _heard(events) == ["the q"]
    ends = [event for event in events if isinstance(event, PartEndEvent)]
    assert [end.part.content for end in ends] == ["the q"]  # the SDK ended the cut part where the reading ended
    assert not any(isinstance(event, (PartStartEvent, PartDeltaEvent)) for event in events[events.index(ends[0]) + 1:])
    assert result.output == "hello there"
    [stored] = [message for message in result.all_messages() if isinstance(message, ModelResponse)]
    assert [part.content for part in stored.parts if isinstance(part, TextPart)] == ["hello there"]
    first, second = _attempts(gateway_db, gw, run)
    assert _seen([first, second]) == [("main", MAIN), ("retry", MAIN)]
    assert _held(first) and second["status"] == "settled"
    assert _models(gw) == [MAIN, MAIN]


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_stream_cut_again_and_again_raises_the_cuts_own_error(gateway_db: BudgetDb, wire: Wire) -> None:
    """P42 / three streams in a row cut after their first delta, no fallback: 's three attempts on the
    model are spent, and the run fails with the last cut's own error, httpx's `ReadTimeout`, not a `Transient`
    (the P25 case rerun reads that class, `hosts/quality_evidence.py:transport_failure`). Three requests,
    admitted `main`, `retry`, `retry`, and every one of them held; two waits (none after the last)."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_stalls(1), _stalls(1), _stalls(1), Text("never sent")], SqlUnitOfWorkFactory(engine))
        with pytest.raises(httpx.ReadTimeout) as caught:
            await _streamed_events(gw, run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert not isinstance(error, Transient)
    attempts = _attempts(gateway_db, gw, run)
    assert _seen(attempts) == [("main", MAIN), ("retry", MAIN), ("retry", MAIN)]
    assert all(_held(attempt) for attempt in attempts)
    assert len(gw.waits) == 2


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_stream_cut_whose_retry_is_refused_raises_the_cuts_own_error(gateway_db: BudgetDb, wire: Wire) -> None:
    """P42 / the case's allowance (a spend of 900, live 15 625 against a bound of 21 044) is below one
    attempt's bound (1 000), and the brake admits while `settled + held < allowance`, so the first attempt is
    admitted and a second is not once the cut attempt's whole bound stays held. The retry's admission is
    refused with `LimitReached(budget)`, and the run fails with the cut's `ReadTimeout`, not as a limit stop, so a
    case run that stalls is still the transport failure P25 reruns. Exactly one request, nothing more sent, and no
    reservation for the refused retry."""
    run = gateway_db.seed_run(spend=900)

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_stalls(1), Text("never sent")], SqlUnitOfWorkFactory(engine))
        with pytest.raises(httpx.ReadTimeout) as caught:
            await _streamed_events(gw, run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert not isinstance(error, LimitReached)
    [attempt] = _attempts(gateway_db, gw, run)
    assert _seen([attempt]) == [("main", MAIN)] and _held(attempt)
    assert len(gw.transport.requests) == 1


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_stream_that_never_opened_whose_retry_is_refused_raises_the_providers_failure_not_a_limit(
    gateway_db: BudgetDb, wire: Wire
) -> None:
    """The first attempt's stream never opened (the connection dropped
    before the first event; live, a stall before the headers), its billing is unknown so its whole bound stays held, and the run's allowance (900, below one bound of 1 000; live a USD 0.05 cap against a USD 0.10 bound) has no room
    for 's retry. The retry's admission is refused, and the request ends as what happened, the provider's transient
    failure, exactly as a stream cut after it opened already does (`test_a_stream_cut_whose_retry_is_refused_...`), never
    `LimitReached(budget)`: the caller's own retry then makes sense, and a self-test reruns the case. One request, nothing
    more sent, no reservation for the refused retry, and the failed attempt's hold kept."""
    run = gateway_db.seed_run(spend=900)

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Cut(FOX, after_deltas=0, before_first_event=True), Text("never sent")],
                     SqlUnitOfWorkFactory(engine))
        with pytest.raises(Transient) as caught:
            await _streamed_events(gw, run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert not isinstance(error, LimitReached)
    [attempt] = _attempts(gateway_db, gw, run)
    assert _seen([attempt]) == [("main", MAIN)] and _held(attempt)
    assert len(gw.transport.requests) == 1


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_run_with_no_budget_left_before_any_failure_still_ends_as_a_limit(gateway_db: BudgetDb, wire: Wire) -> None:
    """'s other side: a first attempt the brake refuses (nothing failed before it) is a limit, as before: nothing is sent."""
    run = gateway_db.seed_run(spend=0)

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Text("never sent")], SqlUnitOfWorkFactory(engine))
        with pytest.raises(LimitReached) as caught:
            await _streamed_events(gw, run_deps(run))
        return gw, caught.value

    gw, stop = gateway_db.run(go)
    assert stop.reason is LimitReason.BUDGET and len(gw.transport.requests) == 0


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_stream_cut_whose_retry_never_opens_raises_the_cuts_own_error(gateway_db: BudgetDb, wire: Wire) -> None:
    """P42 / (round-7 review): a stream stalls after its first delta, and the gateway's retry fails to OPEN twice
    (a connection cut before the first event), so 's three attempts on the model are spent in the retry's own
    `_after`, which raises its `Transient`. That error must not leave `_streamed_again`: the run fails with the first cut's
    own error, httpx's `ReadTimeout`, which `hosts/quality_evidence.py:transport_failure` reads for the P25 case rerun.
    Three requests, admitted `main`, `retry`, `retry`, every one held; two waits (none after the last)."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_stalls(1), Cut(FOX, after_deltas=0, before_first_event=True),
                            Cut(FOX, after_deltas=0, before_first_event=True), Text("never sent")],
                     SqlUnitOfWorkFactory(engine))
        with pytest.raises(httpx.ReadTimeout) as caught:
            await _streamed_events(gw, run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert not isinstance(error, Transient)
    attempts = _attempts(gateway_db, gw, run)
    assert _seen(attempts) == [("main", MAIN), ("retry", MAIN), ("retry", MAIN)]
    assert all(_held(attempt) for attempt in attempts)
    assert len(gw.transport.requests) == 3 and len(gw.waits) == 2


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_stream_cut_whose_retry_cannot_wait_to_open_again_raises_the_cuts_own_error(
    gateway_db: BudgetDb, wire: Wire
) -> None:
    """The same with 's time rule: the first wait (2 s and up to half of it) fits in the run's 4 s, the retry then fails
    to open and the next wait (4 s and up to half of it) would reach the time left, so the retry's `_after` raises its
    `Transient`. The cut's `ReadTimeout` is raised instead; two requests, one wait."""
    run = gateway_db.seed_run(deadline=NOW + timedelta(seconds=4))

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_stalls(1), Cut(FOX, after_deltas=0, before_first_event=True), Text("never sent")],
                     SqlUnitOfWorkFactory(engine))
        with pytest.raises(httpx.ReadTimeout):
            await _streamed_events(gw, run_deps(run))
        return gw

    gw = gateway_db.run(go)
    assert _seen(_attempts(gateway_db, gw, run)) == [("main", MAIN), ("retry", MAIN)]
    assert len(gw.transport.requests) == 2 and len(gw.waits) == 1


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_stream_cut_when_the_wait_would_pass_the_time_left_raises_the_cuts_own_error(
    gateway_db: BudgetDb, wire: Wire
) -> None:
    """P42 / with 's time rule: a retry whose wait (2 s and up to half of it in jitter) would reach the
    run's time left (1 s) is not taken, as before an open (`test_a_wait_past_the_time_left_is_not_taken`). The cut's
    `ReadTimeout` is raised, with one request and no wait."""
    run = gateway_db.seed_run(deadline=NOW + timedelta(seconds=1))

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_stalls(1), Text("never sent")], SqlUnitOfWorkFactory(engine))
        with pytest.raises(httpx.ReadTimeout):
            await _streamed_events(gw, run_deps(run))
        return gw

    gw = gateway_db.run(go)
    [attempt] = _attempts(gateway_db, gw, run)
    assert _held(attempt)
    assert len(gw.transport.requests) == 1 and gw.waits == []


def _error_event(shape: str, code: str = "overloaded_error", message: str = "Overloaded") -> InBandError:
    """The provider's own error event inside a stream that answered HTTP 200 (H1-01): `first-event` is the stream's
    first event (the SDK's peek raises it from the stream's open), `no-text` follows the stream's opening events with
    no text yet, `after-text` follows two pieces of text the caller was shown."""
    return InBandError(
        code=code, message=message, text=FOX, chunk_chars=5,
        after_deltas=2 if shape == "after-text" else 0, before_first_event=shape == "first-event",
    )


IN_BAND_SHAPES = ["first-event", "no-text", "after-text"]


@pytest.mark.postgres
@pytest.mark.parametrize("shape", IN_BAND_SHAPES)
@pytest.mark.parametrize("wire", WIRES)
def test_a_transient_error_event_inside_a_stream_is_retried_and_only_the_retry_is_stored(
    gateway_db: BudgetDb, wire: Wire, shape: str
) -> None:
    """H1-01 / (live G2 run 23: four self-test runs failed on an in-band `api_error`): a provider error that
    `classify` types `Transient`, sent as an event inside a stream that answered 200 (Anthropic's `overloaded_error`
    after `message_start`, an OpenAI-compatible router's `{"error": ...}` chunk, even as the first one), is retried as a
    new attempt, as a transport cut is (P42). The retry is read inside the gateway, so the caller was shown
    only what the failed stream said before the error (the SDK ended the cut part there), and the run's one stored
    response is the retry's. The failed attempt keeps its hold (no source says it is not billed)."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_error_event(shape), Text(FOX, input_tokens=120, output_tokens=30, chunk_chars=5)],
                     SqlUnitOfWorkFactory(engine))
        events, result = await _streamed_events(gw, run_deps(run))
        return gw, events, result

    gw, events, result = gateway_db.run(go)
    assert result.output == FOX
    # An event as the stream's first one fails its open, so the retry's stream is the caller's own; one after the opening
    # events cuts the part the caller was reading, and the retry is read inside the gateway (no duplicate display).
    assert "".join(_heard(events)) == {"first-event": FOX, "no-text": "", "after-text": "the quick "}[shape]
    [stored] = [message for message in result.all_messages() if isinstance(message, ModelResponse)]
    assert [part.content for part in stored.parts if isinstance(part, TextPart)] == [FOX]
    first, second = _attempts(gateway_db, gw, run)
    assert first["attempt_id"] != second["attempt_id"]
    assert _seen([first, second]) == [("main", MAIN), ("retry", MAIN)]
    assert _held(first) and (second["status"], second["actual"]) == ("settled", COST)
    assert len(gw.waits) == 1


@pytest.mark.postgres
@pytest.mark.parametrize("shape", IN_BAND_SHAPES)
@pytest.mark.parametrize("wire", WIRES)
def test_an_error_event_the_provider_does_not_bill_releases_its_attempts_hold(
    gateway_db: BudgetDb, wire: Wire, shape: str
) -> None:
    """C2-02 / ((1) as for `ModelHTTPError`): anthropic relays an upstream failure as an error event
    inside the stream and bills nothing for a failure it sets
    itself (a status of 400 or above, as its first event). When the provider's config records that source, the attempt
    that failed with such an event settles at 0 instead of keeping its whole bound for the day, but only when the
    stream reported no usage before the event: the anthropic wire's `message_start` carries the input tokens (100), and
    the relay bills the usage it parsed when the event is an upstream one relayed raw, so that attempt keeps its hold.
    The openai wire reports usage only in its last chunk, so an error chunk always comes before any. The retry settles
    from its usage. (A transport cut keeps its hold with the same source:
    `test_a_stream_whose_body_fails_before_its_first_event_is_retried`.)"""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_error_event(shape, "api_error", "The model provider is temporarily unavailable."),
                            Text(FOX, input_tokens=120, output_tokens=30, chunk_chars=5)],
                     SqlUnitOfWorkFactory(engine), unbilled_errors_source=UNBILLED)
        events, result = await _streamed_events(gw, run_deps(run))
        return gw, result

    gw, result = gateway_db.run(go)
    assert result.output == FOX
    first, second = _attempts(gateway_db, gw, run)
    released = shape == "first-event" or wire == "openai"  # no usage was reported before the event
    if released:
        assert (first["status"], first["held"], first["actual"]) == ("settled", 0, 0)
    else:
        assert _held(first)
    assert (second["status"], second["held"], second["actual"]) == ("settled", 0, COST)
    assert gateway_db.root_row(run) == {
        "settled": COST, "held": 0 if released else BOUND.amount, "model_requests": 2, "tool_calls": 0}


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_error_events_again_and_again_raise_the_providers_own_error(gateway_db: BudgetDb, wire: Wire) -> None:
    """H1-01 / three streams in a row that fail with a transient error event, no fallback: 's three attempts on
    the model are spent and the run fails with the last event's own error (not a `Transient`), as a stream cut again and again
    does. Three requests, admitted `main`, `retry`, `retry`, two waits. With the provider's source recorded, every attempt
    that reported no usage before its event (the openai wire's) is released, where the anthropic wire's, which reported its
    input tokens in `message_start`, keeps its hold (C2-02)."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_error_event("after-text")] * 3 + [Text("never sent")], SqlUnitOfWorkFactory(engine),
                     unbilled_errors_source=UNBILLED)
        with pytest.raises(Exception) as caught:
            await _streamed_events(gw, run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert not isinstance(error, (Transient, Fatal)) and "overloaded" in str(error).lower()
    attempts = _attempts(gateway_db, gw, run)
    assert _seen(attempts) == [("main", MAIN), ("retry", MAIN), ("retry", MAIN)]
    assert all((a["status"], a["held"], a["actual"]) == ("settled", 0, 0) if wire == "openai" else _held(a) for a in attempts)
    assert len(gw.waits) == 2


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_retry_of_an_error_event_never_waits_past_the_time_left(gateway_db: BudgetDb, wire: Wire) -> None:
    """H1-01 / with 's time rule: the retry's wait (2 s and up to half of it) would reach the run's time left
    (1 s), so it is not taken and the event's own error is raised: one request, no wait."""
    run = gateway_db.seed_run(deadline=NOW + timedelta(seconds=1))

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_error_event("after-text"), Text("never sent")], SqlUnitOfWorkFactory(engine))
        with pytest.raises(Exception) as caught:
            await _streamed_events(gw, run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert not isinstance(error, Transient) and "overloaded" in str(error).lower()
    [attempt] = _attempts(gateway_db, gw, run)
    assert _held(attempt)
    assert len(gw.transport.requests) == 1 and gw.waits == []


def test_only_the_providers_own_error_event_is_in_band() -> None:
    """C2-02: the settlement that releases an unbilled error's hold reads the error's structure. An SDK client error that
    carries the provider's error object as its body and no error status is an event read from a stream that answered 200
    (the anthropic client's `APIStatusError` with status 200, wrapped by pydantic_ai as a plain `ModelAPIError`; the
    openai client's bare `APIError`); an HTTP error status, a timeout and a refused connection are not, so they keep the
    hold they had, with or without a recorded source."""
    import anthropic
    import openai
    from pydantic_ai import ModelAPIError
    from pydantic_ai.usage import RequestUsage

    from agentogami.kernel.gateway.errors import is_in_band_error
    from agentogami.kernel.gateway.model import _failed_response_cost

    request = httpx.Request("POST", "http://127.0.0.1/v1/messages")
    body = {"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}}

    def wrapped(client_error: Exception) -> ModelAPIError:
        wrapper = ModelAPIError("census-model", "wrapped")
        wrapper.__cause__ = client_error
        return wrapper

    event = wrapped(anthropic.APIStatusError("event", response=httpx.Response(200, request=request), body=body))
    bare = openai.APIError("Overloaded", request, body=body["error"])
    http_error = ModelHTTPError(529, "census-model", body)
    refused = wrapped(openai.APIConnectionError(request=request))
    for error in (event, bare):
        assert is_in_band_error(error)
        assert _failed_response_cost(error, UNBILLED, CURRENCY) is not None
        assert _failed_response_cost(error, UNBILLED, CURRENCY, RequestUsage()) is not None
        assert _failed_response_cost(error, None, CURRENCY) is None
        # the relay bills the usage reported before an event it relays unchanged: that attempt keeps its hold
        assert _failed_response_cost(error, UNBILLED, CURRENCY, RequestUsage(input_tokens=100, output_tokens=1)) is None
    for error in (http_error, refused, httpx.ReadTimeout("timed out"), ModelAPIError("census-model", "no body")):
        assert not is_in_band_error(error)
    assert _failed_response_cost(http_error, UNBILLED, CURRENCY) is not None  # (1), unchanged
    assert _failed_response_cost(httpx.ReadTimeout("timed out"), UNBILLED, CURRENCY) is None


@pytest.mark.postgres
@pytest.mark.parametrize("shape", ["first-event", "after-text"])
@pytest.mark.parametrize("wire", WIRES)
def test_a_fatal_error_event_inside_a_stream_still_fails_without_a_retry(
    gateway_db: BudgetDb, wire: Wire, shape: str
) -> None:
    """H1-01 / only an error `classify` types `Transient` is retried. A billing error sent as an event fails the run
    with the provider's own error, one request, no wait and no fallback tried (P8)."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_error_event(shape, "billing_error", "Your credit balance is too low to access the API"),
                            Text("never sent")], SqlUnitOfWorkFactory(engine), fallbacks=[FALLBACK])
        with pytest.raises(Exception) as caught:
            await _streamed_events(gw, run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    # Before the stream's first event the failed open raises the typed `Fatal` (as for an HTTP error); after it, the event's own error.
    assert (isinstance(error, Fatal) and error.kind == "billing") if shape == "first-event" else "credit balance" in str(error).lower()
    assert len(gw.transport.requests) == 1 and gw.waits == []
    assert _models(gw) == [MAIN]


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_stream_that_ends_with_no_finish_reason_is_a_drop_and_is_retried(gateway_db: BudgetDb, wire: Wire) -> None:
    """H1-03 (Hermes `agent/chat_completion_helpers.py:_finish_chat_stream` L3415-3455: "a stream ending with no
    finish_reason is a drop, not a completion"; codex `error.rs:Stream`: "stream disconnected before completion", retried):
    the body just ends after two deltas, with no closing events, no finish reason and no error. The SDK reports the
    response complete, but it is the cut text, not an answer: it was handed on as the run's finished answer, unmarked, with
    the second reply never asked for. Now it is retried like a transport cut (P42): the caller saw the two pieces the
    stream gave, the run's one stored response is the retry's, and the dropped attempt keeps its hold (no response says
    what was billed)."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Cut(FOX, after_deltas=2, chunk_chars=5, clean=True),
                            Text(FOX, input_tokens=120, output_tokens=30, chunk_chars=5)], SqlUnitOfWorkFactory(engine))
        events, result = await _streamed_events(gw, run_deps(run))
        return gw, events, result

    gw, events, result = gateway_db.run(go)
    assert result.output == FOX
    assert _heard(events) == ["the q", "uick "]
    [stored] = [message for message in result.all_messages() if isinstance(message, ModelResponse)]
    assert [part.content for part in stored.parts if isinstance(part, TextPart)] == [FOX]
    first, second = _attempts(gateway_db, gw, run)
    assert _seen([first, second]) == [("main", MAIN), ("retry", MAIN)]
    assert _held(first) and (second["status"], second["actual"]) == ("settled", COST)
    assert len(gw.waits) == 1


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_stream_that_fails_before_its_first_event_is_retried(gateway_db: BudgetDb, wire: Wire) -> None:
    """The other side of the stream rule: an error before the stream opened (the provider answered the
    streamed request with a 529) is retried as a new attempt, and the retry streams to its end."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Error(529, "Overloaded"), Text(FOX, input_tokens=120, output_tokens=30, chunk_chars=5)],
                     SqlUnitOfWorkFactory(engine))
        return gw, await _streamed(gw, run_deps(run))

    gw, streamed = gateway_db.run(go)
    assert streamed == FOX
    first, second = _attempts(gateway_db, gw, run)
    assert _seen([first, second]) == [("main", MAIN), ("retry", MAIN)]
    assert _held(first) and (second["status"], second["actual"]) == ("settled", COST)


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_stream_whose_body_fails_before_its_first_event_is_retried(gateway_db: BudgetDb, wire: Wire) -> None:
    """Review F1: a stream that opened (HTTP 200) and whose body then fails before its first event. The
    SDK reads that event before it hands the stream over, and wraps only API errors there
    (pydantic_ai 1.107.1 `models/anthropic.py` L975-982, `models/openai.py` L1178-1189), so httpx's own
    `RemoteProtocolError` comes out of the stream's open: `classify` types it `Transient(timeout)`, and the
    attempt is retried as a new one (`retry`), which streams to its end. The cut attempt keeps its hold:
    no response was read, so nothing says what was billed. After the first event nothing is
    retried: `test_no_retry_after_first_stream_event`."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Cut(FOX, after_deltas=0, before_first_event=True),
                            Text(FOX, input_tokens=120, output_tokens=30, chunk_chars=5)],
                     SqlUnitOfWorkFactory(engine), unbilled_errors_source=UNBILLED)
        return gw, await _streamed(gw, run_deps(run))

    gw, streamed = gateway_db.run(go)
    assert streamed == FOX
    first, second = _attempts(gateway_db, gw, run)
    assert _seen([first, second]) == [("main", MAIN), ("retry", MAIN)]
    assert _held(first) and (second["status"], second["actual"]) == ("settled", COST)
    assert len(gw.waits) == 1


RAW_TRANSPORT_ERRORS = [
    pytest.param(httpx.ReadTimeout("timed out"), id="read-timeout"),
    pytest.param(httpx.ConnectTimeout("timed out"), id="connect-timeout"),
    pytest.param(httpx.RemoteProtocolError("peer closed connection"), id="remote-protocol-error"),
    pytest.param(httpx.ReadError("connection reset"), id="read-error"),
    pytest.param(httpx.ConnectError("connection refused"), id="connect-error"),
]


@pytest.mark.parametrize("error", RAW_TRANSPORT_ERRORS)
def test_a_raw_transport_error_is_a_transient_timeout(error: httpx.TransportError) -> None:
    """Review F1, the unit: an httpx transport error that the SDK did not wrap (it comes out of a
    stream's first read) is a `Transient(timeout)` with no status, as Hermes types its transport error
    names (`agent/error_classifier.py:_TRANSPORT_ERROR_TYPES` L399, `_by_transport` L939). Its chain is
    the transport's own."""
    typed = classify(error, MAIN)
    assert type(typed) is Transient
    assert (typed.kind, typed.status, typed.model_name, typed.retry_after) == ("timeout", None, MAIN, None)
    assert typed.__cause__ is error


FATAL = [
    pytest.param(401, "authentication_error: invalid x-api-key", "auth", id="401"),
    pytest.param(402, "billing_error: credit balance too low", "billing", id="402"),
    pytest.param(403, "permission_error: forbidden", "auth", id="403"),
    pytest.param(400, "Your request was flagged by our safety system", "policy", id="policy-refusal"),
]


@pytest.mark.postgres
@pytest.mark.parametrize(("status", "message", "kind"), FATAL)
@pytest.mark.parametrize("wire", WIRES)
def test_fatal_never_retried_or_failed_over(gateway_db: BudgetDb, wire: Wire, status: int, message: str, kind: str) -> None:
    """P8 (spec section 9 rejects Hermes's switch on auth and billing): an auth, billing or policy error,
    with a fallback configured, is one request and a typed `Fatal` with its kind and status. No retry,
    no wait, and the fallback is never called."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Error(status, message), Text("never sent")], SqlUnitOfWorkFactory(engine), fallbacks=[FALLBACK])
        with pytest.raises(Fatal) as caught:
            await gw.agent.run("hi", deps=run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert (error.kind, error.status) == (kind, status)
    assert _models(gw) == [MAIN]
    [attempt] = _attempts(gateway_db, gw, run)
    assert _seen([attempt]) == [("main", MAIN)]
    if status == 402:   # HTTP 402 is not served, so it settles at 0 with no recorded source
        assert (attempt["status"], attempt["held"], attempt["actual"]) == ("settled", 0, 0)
    else:
        assert _held(attempt)
    assert gw.waits == []


# --------------------------------------------------------------------------------------------
# A cut-off response never runs its tools (legacy `tests/test_he_fix_cutoff.py`, HE fix F9).
# --------------------------------------------------------------------------------------------


class Search(BaseModel):
    """What the model sends the search tool."""

    q: str


SEARCH = ToolSpec(name="search", version="1", input_model=Search, effect=EffectClass.READ, scopes=[],
                  approval=ApprovalNever())


def _engine(gw: Gateway) -> tuple[Agent[RunDeps, Any], ToolCensus]:
    """The agent compose builds (`build_engine`) on the gateway's model, with one native tool, `search`,
    whose body records its run in the dispatch census (the connector boundary)."""
    census, registry = ToolCensus(), ToolRegistry()
    kernel = KernelToolCapability(registry, observer=census)

    @tool(SEARCH)
    async def search(action: AuthorizedAction, ctx: ToolContext) -> ToolOutcome:
        """Searches for the query."""
        census.ran("search")
        return ToolOutcome.success(model_result="found it", receipt=None)

    made = sdk_tool(search)
    registry.register(SEARCH, made.function)
    agent = build_engine(name="cut-off", model=gw.model, kernel=kernel, instructions="Search when asked.",
                         toolsets=[FunctionToolset([made])])
    return agent, census


async def _run(agent: Agent[RunDeps, Any], run: SeededRun, stream: bool) -> Any:
    """The run, its model requests streamed (`event_stream_handler`, through `node.stream`) or not."""
    if not stream:
        return await agent.run("find the fox", deps=run_deps(run))

    async def drain(ctx: RunContext[RunDeps], events: Any) -> None:
        async for _event in events:
            pass

    return await agent.run("find the fox", deps=run_deps(run), event_stream_handler=drain)


CUT_OFF = [
    pytest.param("anthropic", False, {"q": "fox"}, id="anthropic-parsing"),
    pytest.param("openai", False, {"q": "fox"}, id="openai-parsing"),
    pytest.param("openai", False, '{"q": "fo', id="openai-not-parsing"),
    pytest.param("anthropic", True, {"q": "fox"}, id="anthropic-stream-parsing"),
    pytest.param("anthropic", True, '{"q": "fo', id="anthropic-stream-not-parsing"),
    pytest.param("openai", True, {"q": "fox"}, id="openai-stream-parsing"),
    pytest.param("openai", True, '{"q": "fo', id="openai-stream-not-parsing"),
]


@pytest.mark.postgres
@pytest.mark.parametrize(("wire", "stream", "args"), CUT_OFF)
def test_cut_off_response_never_runs_tools(gateway_db: BudgetDb, wire: Wire, stream: bool, args: Any) -> None:
    """The provider stopped at its output limit inside a tool call (`finish_reason == 'length'`), with
    arguments that parse (the SDK would run them: its `check_incomplete_tool_call` refuses only arguments
    that fail to parse) or not (the SDK would send them back for a retry). The response is settled from
    its usage like any other, and a cut call never runs. Since the cut is retried with a larger limit
    (`test_cut_off_tool_call_is_retried_with_a_doubled_limit`); here the role's limit is already the model's
    `max_output`, so it cannot grow, and the request ends with the SDK's `IncompleteToolCall` at once: dispatch
    never sees the call (no token minted, nothing redeemed, nothing ran) and nothing more is sent. The legacy
    rule (`test_partial_arguments_that_parse_are_still_not_run`); the exhausted retries end the same way
    (`test_cut_off_retries_stop_at_four_then_refuse`)."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        cut = ToolCall("search", args, finish="length", input_tokens=120, output_tokens=30)
        gw = gateway(wire, [cut, Text("never sent")], SqlUnitOfWorkFactory(engine),
                     provider_changes={MAIN: {"max_output": 8192}})
        agent, census = _engine(gw)
        with pytest.raises(IncompleteToolCall) as caught:
            await _run(agent, run, stream)
        return gw, census, caught.value

    gw, census, error = gateway_db.run(go)
    assert census.events == []
    assert "cannot grow" in str(error)
    [attempt] = _attempts(gateway_db, gw, run)
    assert (attempt["purpose"], attempt["status"], attempt["held"], attempt["actual"]) == ("main", "settled", 0, COST)


@pytest.mark.postgres
@pytest.mark.parametrize("stream", [False, True], ids=["request", "stream"])
@pytest.mark.parametrize("wire", WIRES)
def test_a_finished_tool_call_still_runs(gateway_db: BudgetDb, wire: Wire, stream: bool) -> None:
    """The control for the cut-off rule: the same call, finished (`tool_calls`), runs through dispatch and
    the run goes on to its answer."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        replies = [ToolCall("search", {"q": "fox"}), Text("the fox is found")]
        gw = gateway(wire, replies, SqlUnitOfWorkFactory(engine))
        agent, census = _engine(gw)
        result = await _run(agent, run, stream)
        return gw, census, result.output

    gw, census, output = gateway_db.run(go)
    assert output == "the fox is found"
    assert len(census.of(Minted)) == len(census.of(Ran)) == 1
    assert len(_attempts(gateway_db, gw, run)) == 2


CUT_OFF_SHAPES = [
    pytest.param(
        ToolCall("search", {"q": "fox"}, finish="length", text="Let me look that up.", input_tokens=120,
                 output_tokens=30),
        id="text-then-call",
    ),
    pytest.param(
        ToolCall("search", {"q": "fox"}, finish="length", also=(("search", {"q": "hen"}),), input_tokens=120,
                 output_tokens=30),
        id="parallel-calls",
    ),
]
"""The shapes a cut-off turn takes besides one bare call: text first and then a call (the call is the
turn's second part, not its first), and two calls at once (both complete, the turn cut after the last)."""


@pytest.mark.postgres
@pytest.mark.parametrize("cut", CUT_OFF_SHAPES)
@pytest.mark.parametrize("stream", [False, True], ids=["request", "stream"])
@pytest.mark.parametrize("wire", WIRES)
def test_a_cut_off_turn_with_text_or_parallel_calls_never_runs_tools(
    gateway_db: BudgetDb, wire: Wire, stream: bool, cut: ToolCall
) -> None:
    """Review F3: the cut-off rule holds for a turn that says something before its call (text then one
    call: the tool call is not the response's first part) and for two parallel calls. On a model whose
    `max_output` is the role's limit (no retry can grow it), the response is settled from its usage,
    `IncompleteToolCall` is raised, no call runs (no token minted, nothing redeemed) and nothing more is
    sent."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [cut, Text("never sent")], SqlUnitOfWorkFactory(engine),
                     provider_changes={MAIN: {"max_output": 8192}})
        agent, census = _engine(gw)
        with pytest.raises(IncompleteToolCall) as caught:
            await _run(agent, run, stream)
        return gw, census, caught.value

    gw, census, error = gateway_db.run(go)
    assert census.events == []
    assert "cannot grow" in str(error)
    [attempt] = _attempts(gateway_db, gw, run)
    assert (attempt["purpose"], attempt["status"], attempt["held"], attempt["actual"]) == ("main", "settled", 0, COST)


# --------------------------------------------------------------------------------------------
# 02.52b: a tool call cut at the output limit is sent again with a larger one.
# --------------------------------------------------------------------------------------------


def _hermes_ladder(requested_cap: int | None, base: int | None = None, *, limit: int | None = None) -> list[int]:
    """The four retry caps Hermes's `_retry_truncated_tool_call` sets for one cut request whose cap was
    `requested_cap` (its test's `_tool_call_budgets`, where the requested cap stays the same for each `n`)."""
    return [boosted_output_cap(requested_cap, n, base, limit=limit) for n in range(1, MAX_CUT_OFF_RETRIES + 1)]


@pytest.mark.parametrize("requested_cap", [32768, 65536])
def test_boosted_output_cap_matches_hermes(requested_cap: int) -> None:
    """`retry.boosted_output_cap` is Hermes's, and so are its cases: Ported from hermes-agent@0a374d167
    tests/agent/test_truncated_tool_call_boost.py (`test_retry_raises_budget_above_large_requested_cap`,
    `test_boost_clamped_to_known_model_output_limit`, `test_small_explicit_max_tokens_ladder_still_capped_at_floor`),
    the tool-call site only (does not take Hermes's text continuation), with changes: the model's output
    limit is an argument (the deploy file's `max_output`), not Hermes's Anthropic table, and `base` is the cap
    the request's first attempt sent (Hermes's `agent.max_tokens`). Then the gateway's own rule on top,
    `cut_off_retry_cap`: the boost clamped to the room the window leaves, no retry when the cap cannot grow
    (#72770: an equal cap re-sends the same budget, a paid duplicate), and none after the 4th."""
    # Hermes: a large requested cap is still raised, by at most twice.
    budgets = _hermes_ladder(requested_cap)
    assert budgets[0] > requested_cap
    assert max(budgets) <= requested_cap * 2
    # Hermes: claude-sonnet-4-5 outputs at most 64000; never ask for more, and never double past it.
    assert _hermes_ladder(40000, limit=64000) == [64000] * 4
    assert _hermes_ladder(64000, limit=64000) == [64000] * 4
    # Hermes: a small explicit max_tokens doubles up to the 32768 floor.
    assert _hermes_ladder(None, 4096) == [8192, 16384, 32768, 32768]
    # The gateway's ladder: each retry's requested cap is the cut attempt's, so it doubles each time.
    assert [cut_off_retry_cap(cap, n, 8192, limit=None, room=None) for n, cap in
            enumerate([8192, 16384, 32768, 65536], start=1)] == [16384, 32768, 65536, 131072]
    # The window clamp: never more than the room the request leaves in the window (02.53's fit).
    assert cut_off_retry_cap(8192, 1, 8192, limit=None, room=12_000) == 12_000
    assert cut_off_retry_cap(8192, 1, 8192, limit=64000, room=100_000) == 16384
    # No retry when the cap cannot grow: at the model's limit, or no room above the cut attempt's cap.
    assert cut_off_retry_cap(8192, 1, 8192, limit=8192, room=None) is None
    assert cut_off_retry_cap(64000, 2, 8192, limit=64000, room=None) is None
    assert cut_off_retry_cap(8192, 1, 8192, limit=None, room=8192) is None
    assert cut_off_retry_cap(8192, 1, 8192, limit=None, room=5000) is None
    # And none after the 4th.
    assert MAX_CUT_OFF_RETRIES == 4
    assert cut_off_retry_cap(8192, MAX_CUT_OFF_RETRIES + 1, 8192, limit=None, room=None) is None


OUTPUT_PRICED = Prices(CURRENCY, input=0, output=1_000_000, cache_read=0, cache_write=0)
"""One micro-unit per output token and nothing for the input: an attempt's bound (`pricing.request_bound`) is the
output limit it sends, the larger of the role's and the run's `max_tokens`."""
INPUT_PRICED = Prices(CURRENCY, input=1_000_000, output=0, cache_read=0, cache_write=0)
"""One micro-unit per input token and nothing for the output: an attempt's bound is the gateway's estimate of
its input, `FRAMING_TOKENS` included, which is what the fit counts, padded by a quarter (`pricing.INPUT_PAD`)."""
CUT_COST = 120 * 2 + 40 * 5
"""What the harness's `price` makes of a cut response's usage (`_cut`): 120 input and 40 output tokens."""

RETRIED = [
    pytest.param("anthropic", False, id="anthropic"),
    pytest.param("openai", False, id="openai"),
    pytest.param("anthropic", True, id="anthropic-stream"),
    pytest.param("openai", True, id="openai-stream"),
]


def _cut(args: dict[str, Any] | str | None = None) -> ToolCall:
    """A response cut at its output limit inside a `search` call (`length`), its usage 120 in and 40 out."""
    return ToolCall("search", {"q": "fox"} if args is None else args, finish="length", input_tokens=120,
                    output_tokens=40)


def _whole() -> ToolCall:
    """The same call, finished, its usage 120 in and 30 out (`COST`)."""
    return ToolCall("search", {"q": "fox"}, input_tokens=120, output_tokens=30)


def _found() -> Text:
    return Text("the fox is found", input_tokens=120, output_tokens=30)


@pytest.mark.postgres
@pytest.mark.parametrize(("wire", "stream"), RETRIED)
def test_round_17_a_tool_call_cut_in_a_continuation_part_at_a_limit_that_cannot_grow_never_runs(
    gateway_db: BudgetDb, wire: Wire, stream: bool
) -> None:
    """Opus review of round 17: an answer cut with text is continued ((b)); a continuation part that is itself cut INSIDE a tool call,
    at a limit that cannot grow, was handed back raw by a note path and the SDK RAN the call (one execution, both wires, request and stream).
    holds for every part and every role: the request ends with `IncompleteToolCall` and none of its calls runs."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        first = Text("I will search for it now. ", input_tokens=120, output_tokens=40, finish="length")
        gw = gateway(wire, [first, _cut(), _found(), _found()], SqlUnitOfWorkFactory(engine),
                     provider_changes={MAIN: {"max_output": 8192}})
        agent, census = _engine(gw)
        with pytest.raises(IncompleteToolCall) as caught:
            await _run(agent, run, stream)
        return gw, census, caught.value

    gw, census, error = gateway_db.run(go)
    assert census.events == [] and not census.of(Ran), "a cut tool call ran"
    assert "cannot grow" in str(error) and len(gw.transport.requests) == 2


def _settled(attempts: list[dict[str, Any]]) -> list[tuple[str, str, int, int]]:
    return [(attempt["purpose"], attempt["status"], attempt["held"], attempt["actual"]) for attempt in attempts]


def _caps(gw: Gateway) -> list[int]:
    return [_max_tokens(request, gw.wire) for request in gw.transport.requests]


def _retry_warnings(caplog: pytest.LogCaptureFixture) -> list[str]:
    return [record.getMessage() for record in caplog.records
            if record.name == "agentogami.kernel.gateway.model" and "cut at its output limit" in record.getMessage()]


@pytest.mark.postgres
@pytest.mark.parametrize(("wire", "stream"), RETRIED)
def test_cut_off_tool_call_is_retried_with_a_doubled_limit(
    gateway_db: BudgetDb, wire: Wire, stream: bool, caplog: pytest.LogCaptureFixture
) -> None:
    """The first response is cut at its output limit inside a tool call, the retry is whole. Two attempts
    are admitted for the request, `main` then `retry`, each with an attempt ID of its own, each settled from its
    own usage; the retry sends Hermes's doubled limit (8192 to 16384) and its reservation is priced at it (the
    bound is the output limit here). The SDK is handed only the whole response: its history holds no cut
    response, its tool call is the retry's (`toolu_census_1`), its usage the retry's, and the tool runs once.
    Streamed, the retry is a stream too, read inside the gateway, and the cut stream's `sr.get()` answers the retry's
    response (the stream cases fail if the SDK stops taking the node's response from `get()`). One WARNING names the
    model, the retry (1/4) and the two limits, and never the call's arguments."""
    run = gateway_db.seed_run()
    caplog.set_level("WARNING", logger="agentogami.kernel.gateway.model")

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_cut(), _whole(), _found()], SqlUnitOfWorkFactory(engine),
                     bound_fn=request_bound(OUTPUT_PRICED, 8192))
        agent, census = _engine(gw)
        result = await _run(agent, run, stream)
        return gw, census, result

    gw, census, result = gateway_db.run(go)
    assert result.output == "the fox is found"
    assert len(census.of(Minted)) == len(census.of(Ran)) == 1
    cut, retry, answer = _attempts(gateway_db, gw, run)
    assert len({cut["attempt_id"], retry["attempt_id"], answer["attempt_id"]}) == 3
    assert _settled([cut, retry, answer]) == [
        ("main", "settled", 0, CUT_COST), ("retry", "settled", 0, COST), ("main", "settled", 0, COST)
    ]
    assert _caps(gw)[:2] == [8192, 16384]
    assert [cut["bound"], retry["bound"]] == [8192, 16384]
    responses = [message for message in result.all_messages() if isinstance(message, ModelResponse)]
    assert [response.finish_reason for response in responses] == ["tool_call", "stop"]
    assert [call.tool_call_id for call in responses[0].tool_calls] == ["toolu_census_1"]
    assert (responses[0].usage.input_tokens, responses[0].usage.output_tokens) == (120, 30)
    assert result.usage.output_tokens == 30 + 30  # the SDK counts the responses it was handed, not the cut one
    assert _retry_warnings(caplog) == [
        f"a tool call was cut at its output limit, retrying (1/4): model={MAIN} max_tokens 8192 -> 16384"
    ]
    assert not any("fox" in record.getMessage() for record in caplog.records)


@pytest.mark.postgres
@pytest.mark.parametrize(("wire", "stream"), RETRIED)
def test_cut_off_retries_stop_at_four_then_refuse(
    gateway_db: BudgetDb, wire: Wire, stream: bool, caplog: pytest.LogCaptureFixture
) -> None:
    """Five cut responses in one request give four retries, each a new attempt admitted `retry` with the
    limit doubled again (16384, 32768, 65536, 131072: the model's `max_output` is not set here), then the
    request is refused with `IncompleteToolCall`. Five attempts admitted and settled from their usage, nothing
    more sent, and no tool runs (no token minted, nothing redeemed). One WARNING per retry, 1/4 to 4/4."""
    run = gateway_db.seed_run()
    caplog.set_level("WARNING", logger="agentogami.kernel.gateway.model")

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_cut() for _ in range(5)] + [Text("never sent")], SqlUnitOfWorkFactory(engine))
        agent, census = _engine(gw)
        with pytest.raises(IncompleteToolCall) as caught:
            await _run(agent, run, stream)
        return gw, census, caught.value

    gw, census, error = gateway_db.run(go)
    assert census.events == []
    assert "5 times" in str(error)
    attempts = _attempts(gateway_db, gw, run)
    assert _settled(attempts) == [("main", "settled", 0, CUT_COST)] + [("retry", "settled", 0, CUT_COST)] * 4
    assert _caps(gw) == [8192, 16384, 32768, 65536, 131072]
    assert _retry_warnings(caplog) == [
        f"a tool call was cut at its output limit, retrying ({n}/4): model={MAIN} max_tokens {old} -> {new}"
        for n, (old, new) in enumerate([(8192, 16384), (16384, 32768), (32768, 65536), (65536, 131072)], start=1)
    ]


@pytest.mark.postgres
@pytest.mark.parametrize(("wire", "stream"), RETRIED)
def test_cut_off_retry_is_capped_at_the_model_max_output(gateway_db: BudgetDb, wire: Wire, stream: bool) -> None:
    """The boost stops at the model's `max_output`, never above.
    With a `max_output` of 12000, the retry sends 12000 (not 16384), priced at it, and a second cut is refused
    at once: the limit cannot grow. When the cut attempt already sent the `max_output` (8192), there is no retry
    at all: `IncompleteToolCall` with one attempt."""
    below, at = gateway_db.seed_run(), gateway_db.seed_run()

    async def go(engine: AsyncEngine, run: SeededRun, max_output: int) -> Any:
        gw = gateway(wire, [_cut(), _cut(), Text("never sent")], SqlUnitOfWorkFactory(engine),
                     bound_fn=request_bound(OUTPUT_PRICED, 8192), provider_changes={MAIN: {"max_output": max_output}})
        agent, census = _engine(gw)
        with pytest.raises(IncompleteToolCall) as caught:
            await _run(agent, run, stream)
        return gw, census, caught.value

    gw, census, error = gateway_db.run(lambda engine: go(engine, below, 12_000))
    assert census.events == [] and "cannot grow" in str(error)
    attempts = _attempts(gateway_db, gw, below)
    assert _settled(attempts) == [("main", "settled", 0, CUT_COST), ("retry", "settled", 0, CUT_COST)]
    assert _caps(gw) == [8192, 12_000]
    assert [attempt["bound"] for attempt in attempts] == [8192, 12_000]

    gw, census, error = gateway_db.run(lambda engine: go(engine, at, 8192))
    assert census.events == [] and "cannot grow" in str(error)
    [attempt] = _attempts(gateway_db, gw, at)
    assert _settled([attempt]) == [("main", "settled", 0, CUT_COST)]
    assert _caps(gw) == [8192]


WINDOW = 14_000
"""A window the role's 8192 fits with a short request, and Hermes's doubled 16384 does not."""


@pytest.mark.postgres
@pytest.mark.parametrize(("wire", "stream"), RETRIED)
def test_cut_off_retry_fits_the_window(gateway_db: BudgetDb, wire: Wire, stream: bool) -> None:
    """02.53's fit holds for a retry: a boost that would not fit the model's window (8192 doubled to 16384, in a
    window of 14000) is clamped to the room the request leaves, the window less the request's estimate with its
    framing (the bound here, priced per input token, is that estimate padded by a quarter), so the retry is sent and
    the run goes on: a cut-off never turns into a `limit_reached(context)` stop."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_cut(), _whole(), _found()], SqlUnitOfWorkFactory(engine),
                     bound_fn=request_bound(INPUT_PRICED, 8192), provider_changes={MAIN: {"window": WINDOW}})
        agent, census = _engine(gw)
        return gw, census, (await _run(agent, run, stream)).output

    gw, census, output = gateway_db.run(go)
    assert output == "the fox is found"
    assert len(census.of(Ran)) == 1
    cut, retry, _answer = _attempts(gateway_db, gw, run)
    assert (cut["purpose"], retry["purpose"]) == ("main", "retry")
    assert cut["bound"] == retry["bound"]  # one estimate: the retry sends the same messages
    estimate = WINDOW - _caps(gw)[1]  # the room the retry was clamped to is the window less the estimate
    assert _caps(gw)[0] == 8192 and retry["bound"] == -(-estimate * 5 // 4), "not the padded estimate's bound"
    assert 8192 < WINDOW - estimate < 16384


@pytest.mark.postgres
@pytest.mark.parametrize(("wire", "stream"), RETRIED)
def test_cut_off_retry_refused_by_admission_stops_the_run(gateway_db: BudgetDb, wire: Wire, stream: bool) -> None:
    """A retry is admitted like any attempt: with no money left once the cut attempt settled (the run's spend
    allowance is that attempt's cost), the brake refuses the retry's admission and the request stops
    `LimitReached(budget)`, as any refused admission does. Nothing more is sent, the refused retry leaves no
    reservation, and no tool runs."""
    run = gateway_db.seed_run(spend=CUT_COST)

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_cut(), Text("never sent")], SqlUnitOfWorkFactory(engine))
        agent, census = _engine(gw)
        with pytest.raises(LimitReached) as caught:
            await _run(agent, run, stream)
        return gw, census, caught.value

    gw, census, stop = gateway_db.run(go)
    assert stop.reason is LimitReason.BUDGET
    assert census.events == []
    [attempt] = _attempts(gateway_db, gw, run)
    assert _settled([attempt]) == [("main", "settled", 0, CUT_COST)]


@pytest.mark.postgres
@pytest.mark.parametrize(("wire", "stream"), RETRIED)
def test_the_request_after_a_cut_off_retry_sends_the_normal_cap(gateway_db: BudgetDb, wire: Wire, stream: bool) -> None:
    """The boost is one-shot and the count is per request (Hermes `_consume_ephemeral_max_output`, and
    `truncated_tool_call_retries = 0` after each tool round): the request after a retried one sends the role's
    8192 again, and a cut in it starts from the first retry (8192 to 16384, not 32768)."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_cut(), _whole(), _cut(), _whole(), _found()], SqlUnitOfWorkFactory(engine))
        agent, census = _engine(gw)
        return gw, census, (await _run(agent, run, stream)).output

    gw, census, output = gateway_db.run(go)
    assert output == "the fox is found"
    assert len(census.of(Ran)) == 2
    assert [attempt["purpose"] for attempt in _attempts(gateway_db, gw, run)] == ["main", "retry", "main", "retry", "main"]
    assert _caps(gw) == [8192, 16384, 8192, 16384, 8192]


def _empty_cut() -> Text:
    """P87: a response cut at its output limit with nothing written (the provider spent the whole limit on thinking, which
    the SDK's response does not carry as text): no parts, `finish_reason == 'length'`, usage 120 in and 40 out."""
    return Text("", no_content=True, finish="length", input_tokens=120, output_tokens=40)


@pytest.mark.postgres
@pytest.mark.parametrize(("wire", "stream"), RETRIED)
def test_a_reply_cut_with_no_answer_written_is_retried_with_a_doubled_limit(
    gateway_db: BudgetDb, wire: Wire, stream: bool, caplog: pytest.LogCaptureFixture
) -> None:
    """P87 (live G3 run 1, turn 11: 8192 output tokens, all of them thinking, then the SDK's `UnexpectedModelBehavior` and
    a failed run): a `main` response cut at its output limit with no tool call and no text is dropped and sent again with
    the same boosted limit as a cut tool call (8192 to 16384), a new attempt admitted `retry`. The SDK is handed only
    the answer: its history holds the retry's response alone, and the run completes."""
    run = gateway_db.seed_run()
    caplog.set_level("WARNING", logger="agentogami.kernel.gateway.model")

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_empty_cut(), _found()], SqlUnitOfWorkFactory(engine),
                     bound_fn=request_bound(OUTPUT_PRICED, 8192))
        agent, _census = _engine(gw)
        return gw, await _run(agent, run, stream)

    gw, result = gateway_db.run(go)
    assert result.output == "the fox is found"
    cut, answer = _attempts(gateway_db, gw, run)
    assert (cut["purpose"], answer["purpose"]) == ("main", "retry")
    assert _caps(gw) == [8192, 16384] and [cut["bound"], answer["bound"]] == [8192, 16384]
    responses = [message for message in result.all_messages() if isinstance(message, ModelResponse)]
    assert [response.finish_reason for response in responses] == ["stop"]
    assert _retry_warnings(caplog) == [
        f"a reply with no answer written was cut at its output limit, retrying (1/4): model={MAIN} max_tokens 8192 -> 16384"
    ]


@pytest.mark.postgres
@pytest.mark.parametrize(("wire", "stream"), RETRIED)
def test_a_reply_cut_with_no_answer_every_time_ends_with_a_note_not_a_failed_run(
    gateway_db: BudgetDb, wire: Wire, stream: bool, caplog: pytest.LogCaptureFixture
) -> None:
    """P87: five such responses give four retries (the same bound as a cut tool call), then the request ends with a platform
    note as its answer: the run COMPLETES, so the message it answers is in its stored messages (a failed run's is
    dropped from every later history, which is how the G3 brain lost the client's sample project and said "no
    sample project has reached me"). The note says the message arrived and was saved, and how many retries were
    spent; the cut response's finish reason stays `length`; all five attempts are settled from their usage."""
    run = gateway_db.seed_run()
    caplog.set_level("WARNING", logger="agentogami.kernel.gateway.model")

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_empty_cut() for _ in range(5)] + [Text("never sent")], SqlUnitOfWorkFactory(engine))
        agent, _census = _engine(gw)
        return gw, await _run(agent, run, stream)

    gw, result = gateway_db.run(go)
    assert result.output.startswith("[Platform note] This reply was cut at the model's output limit")
    assert "even after 4 retries with a larger limit" in result.output and "arrived in full and is saved" in result.output
    attempts = _attempts(gateway_db, gw, run)
    assert _settled(attempts) == [("main", "settled", 0, CUT_COST)] + [("retry", "settled", 0, CUT_COST)] * 4
    assert _caps(gw) == [8192, 16384, 32768, 65536, 131072]
    messages = result.all_messages()
    assert [type(message).__name__ for message in messages] == ["ModelRequest", "ModelResponse"]
    assert "find the fox" in str(messages[0]), "the message the note answers is in the run's messages"
    assert messages[1].finish_reason == "length" and [type(part).__name__ for part in messages[1].parts] == ["TextPart"]
    assert len(_retry_warnings(caplog)) == 4


@pytest.mark.postgres
@pytest.mark.parametrize(("wire", "stream"), RETRIED)
def test_a_reply_cut_with_no_answer_at_the_models_own_limit_ends_with_the_note_at_once(
    gateway_db: BudgetDb, wire: Wire, stream: bool
) -> None:
    """P87: when the cut attempt already sent the model's `max_output` the limit cannot grow: no retry, one attempt, the
    note (it names no retries), the run completed."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_empty_cut(), Text("never sent")], SqlUnitOfWorkFactory(engine),
                     provider_changes={MAIN: {"max_output": 8192}})
        agent, _census = _engine(gw)
        return gw, await _run(agent, run, stream)

    gw, result = gateway_db.run(go)
    assert result.output.startswith("[Platform note]") and "even after" not in result.output
    [attempt] = _attempts(gateway_db, gw, run)
    assert _settled([attempt]) == [("main", "settled", 0, CUT_COST)] and _caps(gw) == [8192]


async def _run_seen(agent: Agent[RunDeps, Any], run: SeededRun) -> tuple[Any, list[Any]]:
    """The run streamed, with every event its model requests gave the caller."""
    seen: list[Any] = []

    async def collect(ctx: RunContext[RunDeps], events: Any) -> None:
        async for event in events:
            seen.append(event)

    return await agent.run("find the fox", deps=run_deps(run), event_stream_handler=collect), seen


def _shown_text(seen: list[Any]) -> list[str]:
    """What the caller's reading was shown as answer text: a text part's start and each of its deltas."""
    return [event.part.content for event in seen if isinstance(event, PartStartEvent) and isinstance(event.part, TextPart)] + [
        event.delta.content_delta for event in seen if isinstance(event, PartDeltaEvent) and isinstance(event.delta, TextPartDelta)]


@pytest.mark.postgres
@pytest.mark.parametrize("wire", ["anthropic", "openai"])
def test_a_streamed_note_is_shown_to_the_reader_as_one_text_part_when_the_limit_cannot_grow(
    gateway_db: BudgetDb, wire: Wire
) -> None:
    """Round-13 review (9): the note was the request's answer but the live stream showed an empty reply until the run was
    stored. When the cut attempt already sent the model's own limit (no retry can follow), the stream ends with the note as one
    text part: a start with the note, then its end. The stored response still holds the note once, as the only part."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_empty_cut(), Text("never sent")], SqlUnitOfWorkFactory(engine),
                     provider_changes={MAIN: {"max_output": 8192}})
        agent, _census = _engine(gw)
        return await _run_seen(agent, run)

    result, seen = gateway_db.run(go)
    assert result.output.startswith("[Platform note]")
    assert _shown_text(seen) == [result.output], 'one text part, the note whole, nothing else shown as an answer'
    starts = [event for event in seen if isinstance(event, PartStartEvent) and isinstance(event.part, TextPart)]
    assert len(starts) == 1 and any(isinstance(event, PartEndEvent) and event.index == starts[0].index for event in seen)
    stored = [message for message in result.all_messages() if isinstance(message, ModelResponse)]
    assert [[type(part).__name__ for part in message.parts] for message in stored] == [["TextPart"]]
    assert stored[0].parts[0].content == result.output and stored[0].finish_reason == "length"


@pytest.mark.postgres
@pytest.mark.parametrize("wire", ["anthropic", "openai"])
def test_nothing_is_streamed_for_a_cut_that_a_retry_follows_and_the_retried_answer_is_the_only_one(
    gateway_db: BudgetDb, wire: Wire
) -> None:
    """A cut with no answer whose limit can grow is retried: the reader is shown no note (the retry's response is the answer,
    read inside the gateway), and the history holds the retry's response alone."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_empty_cut(), _found()], SqlUnitOfWorkFactory(engine), bound_fn=request_bound(OUTPUT_PRICED, 8192))
        agent, _census = _engine(gw)
        return await _run_seen(agent, run)

    result, seen = gateway_db.run(go)
    assert result.output == "the fox is found"
    assert not any("[Platform note]" in text for text in _shown_text(seen)), _shown_text(seen)


def test_the_cut_off_cap_is_none_when_the_limit_sent_is_the_models_own_max_output() -> None:
    """Round-13 review (2): a response cut at the limit it sent cannot be boosted above it, so a role equal to its model row has no retry
    and the note is the answer at once. (a) gave the opus row (the model the brain and the agents it builds run on, `deploy/dev.yaml` and
    `clients/brain/deploy/*.yaml`) 64,000, so the default 8,192 and the file writers' 32,000 have their retries; the sonnet rows (the
    judge, 4,096; the platform's own, 8,192) are unchanged, and a role at one of those still has none. REFERENCE-PARAMETERS says so."""
    import pathlib
    import yaml
    from agentogami.kernel.gateway.retry import cut_off_retry_cap
    assert cut_off_retry_cap(8192, 1, 8192, limit=8192, room=None) is None, 'limit == max_tokens: no retry'
    assert cut_off_retry_cap(8192, 1, 8192, limit=16384, room=None) == 16384, 'one step of headroom: one doubling'
    root = pathlib.Path(__file__).resolve().parents[3]
    rows = []
    for name in ("deploy/dev.yaml", "clients/brain/deploy/dev.yaml", "clients/brain/deploy/prod.yaml"):
        for provider in (yaml.safe_load((root / name).read_text())["providers"] or {}).values():
            for model, row in (provider.get("models") or {}).items():
                if str(model).endswith(("claude-opus-4-6", "claude-sonnet-4-6")):
                    rows.append((name, model, row.get("max_output")))
    assert rows, 'the deployed rows were found'
    for name, model, max_output in rows:
        assert max_output is not None
        # the number the built agents send by default (8,192, brain_designer_tools) grows above the row's own on the opus rows only
        assert (cut_off_retry_cap(8192, 1, 8192, limit=max_output, room=None) is None) == (max_output <= 8192), (name, model)
        assert (max_output == 64_000) == str(model).endswith("claude-opus-4-6"), (name, model, max_output)
    doc = (root / "docs/REFERENCE-PARAMETERS.md").read_text()
    assert "With the deployed rows the retries are 0" not in doc, ' (a): the opus rows leave room, the doc says what each role gets'
    assert "64,000" in doc and "FILE_WRITER_MAX_OUTPUT_TOKENS" in doc


def test_only_a_length_stop_with_no_text_and_no_tool_call_counts_as_cut_with_no_answer() -> None:
    """P87: the predicate. Empty and thinking-only `length` responses count; a cut answer with text, a cut tool call and a
    finished empty response (the SDK's own re-ask) do not."""
    from agentogami.kernel.gateway.model import _cut_without_an_answer
    from pydantic_ai.messages import TextPart, ThinkingPart, ToolCallPart
    assert _cut_without_an_answer(ModelResponse(parts=[], finish_reason="length"))
    assert _cut_without_an_answer(ModelResponse(parts=[ThinkingPart(content="")], finish_reason="length"))
    assert _cut_without_an_answer(ModelResponse(parts=[ThinkingPart(content="x"), TextPart(content="  ")],
                                                finish_reason="length"))
    assert not _cut_without_an_answer(ModelResponse(parts=[TextPart(content="the fox is")], finish_reason="length"))
    assert not _cut_without_an_answer(ModelResponse(parts=[ToolCallPart("search", {"q": "f"})], finish_reason="length"))
    assert not _cut_without_an_answer(ModelResponse(parts=[], finish_reason="stop"))
    assert not _cut_without_an_answer(ModelResponse(parts=[ThinkingPart(content="x")], finish_reason=None))


def test_only_an_answer_cut_with_text_gets_the_note_and_only_for_the_roles_that_answer() -> None:
    """P87 for the built agents: the note goes on a response stopped at its output limit with text and no tool call, on its
    last text part; a whole answer, a cut tool call and a cut with no text are returned as they are. The summarizer's answer
    would become a summary and the judge asks again by itself, so neither is marked."""
    from types import SimpleNamespace
    from pydantic_ai.messages import TextPart, ThinkingPart, ToolCallPart
    from agentogami.kernel.gateway.model import GovernedModel, _cut_answer_note, _cut_with_text
    cut = ModelResponse(parts=[ThinkingPart(content="t"), TextPart(content="part one "), TextPart(content="part two  ")],
                        finish_reason="length")
    noted = _cut_answer_note(cut)
    assert [type(part).__name__ for part in noted.parts] == ["ThinkingPart", "TextPart", "TextPart"]
    assert noted.parts[1].content == "part one " and noted.parts[2].content == "part two" + CUT_ANSWER_NOTE
    assert cut.parts[2].content == "part two  ", "the provider's response is not changed in place"
    for same in (ModelResponse(parts=[TextPart(content="whole")], finish_reason="stop"),
                 ModelResponse(parts=[TextPart(content="x"), ToolCallPart("search", {"q": "f"})], finish_reason="length"),
                 ModelResponse(parts=[ThinkingPart(content="x")], finish_reason="length"),
                 ModelResponse(parts=[], finish_reason="length")):
        assert not _cut_with_text(same) and _cut_answer_note(same) is same
    for role, marked in (("main", True), ("brain", True), ("client", True), ("summarizer", False), ("judge", False)):
        assert GovernedModel._answers_for_people(SimpleNamespace(role=role)) is marked, role


@pytest.mark.postgres
@pytest.mark.parametrize(("wire", "stream"), RETRIED)
def test_cut_off_text_only_is_continued_not_retried_at_a_larger_limit(gateway_db: BudgetDb, wire: Wire, stream: bool) -> None:
    """Out of 's scope, and in 's (b): an answer cut at its output limit with no tool call is not dropped and sent again at a
    doubled limit (that is the cut tool call's retry), it is CONTINUED: the next request is a new attempt admitted `main` at the role's
    own limit (8,192 twice, never 16,384), and the run's output is the two parts as one answer (the whole of it in
    tests/kernel/gateway/test_continuation.py). Before it ended with the note that it was cut (golden G4: whole-file answers cut at
    8,192 tokens were graded as if whole); the note now ends an answer only when its last part is cut too."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Text("the fox is", input_tokens=120, output_tokens=30, finish="length"),
                            Text(" found", input_tokens=120, output_tokens=30)],
                     SqlUnitOfWorkFactory(engine))
        agent, _census = _engine(gw)
        return gw, await _run(agent, run, stream)

    gw, result = gateway_db.run(go)
    assert result.output == "the fox is found" and CUT_ANSWER_NOTE not in result.output
    stored = [response for response in result.all_messages() if isinstance(response, ModelResponse)]
    assert [response.finish_reason for response in stored] == ["stop"]
    assert stored[0].parts[-1].content == "the fox is found"
    attempts = _attempts(gateway_db, gw, run)
    assert _settled(attempts) == [("main", "settled", 0, COST), ("main", "settled", 0, COST)] and _caps(gw) == [8192, 8192]


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_streamed_cut_off_is_retried_as_a_stream(
    gateway_db: BudgetDb, wire: Wire, caplog: pytest.LogCaptureFixture
) -> None:
    """The 02.52b review's I-1: on the stream path every retry is a stream too, as Hermes streams its retries (the
    `continue` of hermes-agent@0a374d167 agent/turn_truncation.py:_retry_truncated_tool_call, L415, goes back to the
    same call, streamed when the first one was: agent/turn_api_call.py:_perform_api_call L87-98). A boosted request
    that is not streamed would be read under one timeout for the whole answer
    (the gateway always sends one: `_bounded_timeout`), which the anthropic SDK requires a stream for above about
    21,333 `max_tokens`. The retries keep the request's rules: a 529 before the retry's stream opened is retried at
    the same boosted limit (the transient rule, one wait, its hold kept), a second cut doubles it again (the count
    of four is the request's: 2/4), and the request after the tool sends the role's limit (the boost is one-shot).
    Every request on the wire is `stream: true`."""
    run = gateway_db.seed_run()
    caplog.set_level("WARNING", logger="agentogami.kernel.gateway.model")

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_cut(), Error(529, "Overloaded"), _cut(), _whole(), _found()], SqlUnitOfWorkFactory(engine))
        agent, census = _engine(gw)
        return gw, census, (await _run(agent, run, True)).output

    gw, census, output = gateway_db.run(go)
    assert output == "the fox is found"
    assert len(census.of(Minted)) == len(census.of(Ran)) == 1
    assert [json.loads(request.body).get("stream") for request in gw.transport.requests] == [True] * 5
    assert _caps(gw) == [8192, 16384, 16384, 32768, 8192]
    cut, overloaded, cut_again, retry, answer = _attempts(gateway_db, gw, run)
    assert [attempt["purpose"] for attempt in (cut, overloaded, cut_again, retry, answer)] == [
        "main", "retry", "retry", "retry", "main"
    ]
    assert _held(overloaded) and len(gw.waits) == 1
    assert _settled([cut, cut_again, retry, answer]) == [
        ("main", "settled", 0, CUT_COST), ("retry", "settled", 0, CUT_COST), ("retry", "settled", 0, COST),
        ("main", "settled", 0, COST),
    ]
    assert _retry_warnings(caplog) == [
        f"a tool call was cut at its output limit, retrying (1/4): model={MAIN} max_tokens 8192 -> 16384",
        f"a tool call was cut at its output limit, retrying (2/4): model={MAIN} max_tokens 16384 -> 32768",
    ]


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_streamed_cut_off_retry_publishes_no_delta(gateway_db: BudgetDb, wire: Wire) -> None:
    """The 02.52b review's I-1: the gateway reads a retry's stream to its end itself, so none of its events reaches
    the caller (runtime publishes what it reads to the run's `DeltaChannel`). The caller's model-request stream holds
    the cut call's events only (its ID `toolu_census_0`, its query `fox`), then the answer's; the retry's call
    (`toolu_census_1`, `heron`) is in the run's messages, and runs, but was never streamed to the caller."""
    run = gateway_db.seed_run()
    retried = ToolCall("search", {"q": "heron"}, input_tokens=120, output_tokens=30)

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_cut(), retried, _found()], SqlUnitOfWorkFactory(engine))
        agent, census = _engine(gw)
        seen: list[Any] = []

        async def record(ctx: RunContext[RunDeps], events: Any) -> None:
            async for event in events:
                if isinstance(event, PartStartEvent | PartDeltaEvent | PartEndEvent):
                    seen.append(event)

        result = await agent.run("find the fox", deps=run_deps(run), event_stream_handler=record)
        return census, result, repr(seen)

    census, result, seen = gateway_db.run(go)
    assert result.output == "the fox is found"
    assert len(census.of(Ran)) == 1
    [call] = next(message for message in result.all_messages() if isinstance(message, ModelResponse)).tool_calls
    assert (call.tool_call_id, call.args_as_dict()) == ("toolu_census_1", {"q": "heron"})
    assert "toolu_census_0" in seen and "fox" in seen
    assert "toolu_census_1" not in seen and "heron" not in seen


@pytest.mark.postgres
@pytest.mark.parametrize(("wire", "stream"), RETRIED)
def test_cut_off_retry_room_counts_the_reported_input(gateway_db: BudgetDb, wire: Wire, stream: bool) -> None:
    """The 02.52b review's M-2: the room a retry's boost is clamped to counts the larger of the gateway's estimate
    and the input the provider reported for the cut response, plus Hermes's margin of 64 tokens
    (hermes-agent@0a374d167 agent/turn_overflow.py:_clamp_output_cap L293: the smaller of the provider's and the
    local room, less 64). An under-count of ours (the anthropic wire's `model_context_window_exceeded` is also a
    `length` stop) would otherwise buy paid retries that refill the window. Reported 3000 in a window of 14000: the
    retry sends 14000 - 3064 = 10936, not the room our estimate leaves. Reported 6000: the room (7936) is below the
    cut attempt's 8192, so the limit cannot grow and the request is refused at once, with one attempt."""
    smaller, none = gateway_db.seed_run(), gateway_db.seed_run()

    async def go(engine: AsyncEngine, run: SeededRun, reported: int) -> Any:
        cut = ToolCall("search", {"q": "fox"}, finish="length", input_tokens=reported, output_tokens=40)
        gw = gateway(wire, [cut, _whole(), _found()], SqlUnitOfWorkFactory(engine),
                     bound_fn=request_bound(INPUT_PRICED, 8192), provider_changes={MAIN: {"window": WINDOW}})
        agent, census = _engine(gw)
        try:
            return gw, census, (await _run(agent, run, stream)).output
        except IncompleteToolCall as error:
            return gw, census, error

    gw, census, output = gateway_db.run(lambda engine: go(engine, smaller, 3000))
    assert output == "the fox is found" and len(census.of(Ran)) == 1
    cut, retry, _answer = _attempts(gateway_db, gw, smaller)
    assert (cut["purpose"], retry["purpose"]) == ("main", "retry")
    assert retry["bound"] < 3000  # the estimate is below what the provider reported
    assert _caps(gw)[:2] == [8192, WINDOW - (3000 + 64)]

    gw, census, error = gateway_db.run(lambda engine: go(engine, none, 6000))
    assert isinstance(error, IncompleteToolCall) and "cannot grow" in str(error)
    assert census.events == []
    [attempt] = _attempts(gateway_db, gw, none)
    assert (attempt["purpose"], attempt["status"]) == ("main", "settled")
    assert _caps(gw) == [8192]


# --------------------------------------------------------------------------------------------
# A rate limit switches at once; the position is the run's.
# --------------------------------------------------------------------------------------------


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_rate_limit_switches_to_fallback_at_once(gateway_db: BudgetDb, wire: Wire) -> None:
    """A rate limit with a fallback left switches at once (Hermes's eager fallback,
    `agent/turn_recovery.py` L1904-1915): no wait, though the 429 asked for 30 s; the next request goes to
    the fallback, admitted `fallback`, and its reservation names the model actually sent. With no
    fallback the same 429 waits what its Retry-After says, then retries the same model."""
    switched, waited = gateway_db.seed_run(), gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        units = SqlUnitOfWorkFactory(engine)
        chain = gateway(wire, [Error(429, "rate limit exceeded", retry_after="30"), Text("from the fallback")], units,
                        fallbacks=[FALLBACK])
        first = await chain.agent.run("hi", deps=run_deps(switched))
        alone = gateway(wire, [Error(429, "rate limit exceeded", retry_after="7"), Text("after the wait")], units)
        second = await alone.agent.run("hi", deps=run_deps(waited))
        return chain, first.output, alone, second.output

    chain, first, alone, second = gateway_db.run(go)
    assert (first, second) == ("from the fallback", "after the wait")
    assert _models(chain) == [MAIN, FALLBACK]
    assert chain.waits == []
    assert _seen(_attempts(gateway_db, chain, switched)) == [("main", MAIN), ("fallback", FALLBACK)]
    assert _models(alone) == [MAIN, MAIN]
    assert alone.waits == [7.0]
    assert _seen(_attempts(gateway_db, alone, waited)) == [("main", MAIN), ("retry", MAIN)]


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_next_turn_starts_on_main_model(gateway_db: BudgetDb, wire: Wire) -> None:
    """and Hermes's turn-scoped fallback (`agent/agent_runtime_helpers.py:restore_primary_runtime`):
    one `GovernedModel` serves many runs, so the position in the chain is the run's. Run 1 switches on a
    429; its later request (an output-validation retry, a new request of the same run) stays on the
    fallback, admitted `output_retry` since it is the first attempt of the SDK's re-ask (02.56,
    `model._first_purpose`); run 2's first request goes to the main model."""
    run_one, run_two = gateway_db.seed_run(), gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        replies = [Error(429, "rate limit exceeded"), Text("one"), Text("two"), Text("three")]
        gw = gateway(wire, replies, SqlUnitOfWorkFactory(engine), fallbacks=[FALLBACK])
        first_deps = run_deps(run_one)
        rejected: list[str] = []

        @gw.agent.output_validator
        def once(ctx: RunContext[Any], output: str) -> str:
            if ctx.deps is first_deps and not rejected:
                rejected.append(output)
                raise ModelRetry("say that again")
            return output

        first = await gw.agent.run("hi", deps=first_deps)
        second = await gw.agent.run("hi", deps=run_deps(run_two))
        return gw, first.output, second.output

    gw, first, second = gateway_db.run(go)
    assert (first, second) == ("two", "three")
    assert _models(gw) == [MAIN, FALLBACK, FALLBACK, MAIN]
    attempts = _attempts(gateway_db, gw, run_one, run_two)
    assert _seen(attempts) == [("main", MAIN), ("fallback", FALLBACK), ("output_retry", FALLBACK), ("main", MAIN)]


def _cache_controls(body: dict[str, Any]) -> list[Any]:
    """Every `cache_control` an Anthropic request body carries, wherever it sits."""
    found: list[Any] = []

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            found.extend(node["cache_control"] for _ in [0] if "cache_control" in node)
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    walk(body)
    return found


@pytest.mark.postgres
@pytest.mark.parametrize(
    ("main_cache", "fallback_cache"), [("on", "off"), ("off", "on")], ids=["main-on-fallback-off", "main-off-fallback-on"]
)
def test_a_fallback_sends_its_own_cache_markers(gateway_db: BudgetDb, main_cache: str, fallback_cache: str) -> None:
    """02.97, on the Anthropic wire: each model of the chain sends the markers of its own `cache`
    setting. The SDK merges the main model's settings into every request's (`agent/__init__.py:
    get_model_settings`), among them its `anthropic_cache_instructions`, so a fallback with `cache: off`
    would otherwise send the main model's system marker, and one with `cache: on` would lose its own when
    the main model's is off. A 429 switches to the fallback: the main model's body has markers only if the
    main model is `on`, the fallback's only if the fallback is."""
    run = gateway_db.seed_run()
    changes = {MAIN: {"cache": main_cache}, FALLBACK: {"cache": fallback_cache}}

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway("anthropic", [Error(429, "rate limit exceeded"), Text("from the fallback")],
                     SqlUnitOfWorkFactory(engine), fallbacks=[FALLBACK], provider_changes=changes)
        result = await gw.agent.run("hi", deps=run_deps(run), instructions="Answer briefly.")  # a system block to mark
        return gw, result.output

    gw, output = gateway_db.run(go)
    assert output == "from the fallback"
    assert _models(gw) == [MAIN, FALLBACK]
    sent = [_cache_controls(json.loads(request.body)) for request in gw.transport.requests]
    marker = {"type": "ephemeral", "ttl": "5m"}  # the system block's and the user message's
    assert sent[0] == ([marker, marker] if main_cache == "on" else []), f"the main model, cache {main_cache}"
    assert sent[1] == ([marker, marker] if fallback_cache == "on" else []), f"the fallback, cache {fallback_cache}"


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_fallback_sends_its_own_max_tokens(gateway_db: BudgetDb, wire: Wire) -> None:
    """02.52 follow-up: each model of the chain sends its own output limit. The SDK merges the agent
    model's settings into every request's run settings (`agent/__init__.py:get_model_settings`), so the
    main model's `max_tokens` used to ride on the fallback's request, over the fallback's own (the run's
    settings win in a model's `prepare_request`). `GovernedModel.settings` is `None`, as the SDK's
    `FallbackModel`'s is, and each link's model merges its own. A 429 switches to the fallback: the main
    model's body says 8192, the fallback's 1000."""
    run = gateway_db.seed_run()
    changes = {FALLBACK: {"max_output_tokens": 1000}}

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Error(429, "rate limit exceeded"), Text("from the fallback")], SqlUnitOfWorkFactory(engine),
                     fallbacks=[FALLBACK], provider_changes=changes)
        return gw, (await gw.agent.run("hi", deps=run_deps(run))).output

    gw, output = gateway_db.run(go)
    assert output == "from the fallback"
    assert _models(gw) == [MAIN, FALLBACK]
    assert [_max_tokens(request, wire) for request in gw.transport.requests] == [8192, 1000]


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_run_level_max_tokens_wins_over_each_models_own(gateway_db: BudgetDb, wire: Wire) -> None:
    """The other side of the output limit: a `max_tokens` given for the run (the AgentSpec's binding, at
    `iter` as `model_settings`) is merged over a model's own (`merge_model_settings` puts the overrides
    last), so it is what the main model and the fallback both send."""
    run = gateway_db.seed_run()
    changes = {FALLBACK: {"max_output_tokens": 1000}}

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Error(429, "rate limit exceeded"), Text("from the fallback")], SqlUnitOfWorkFactory(engine),
                     fallbacks=[FALLBACK], provider_changes=changes)
        return gw, (await gw.agent.run("hi", deps=run_deps(run), model_settings={"max_tokens": 500})).output

    gw, output = gateway_db.run(go)
    assert output == "from the fallback"
    assert [_max_tokens(request, wire) for request in gw.transport.requests] == [500, 500]


def _max_tokens(request: SentRequest, wire: Wire) -> int:
    """The output limit a request body asks for: the anthropic wire's `max_tokens`, the openai wire's
    `max_completion_tokens` (pydantic_ai 1.107.1 `models/openai.py` L1015)."""
    return int(json.loads(request.body)["max_tokens" if wire == "anthropic" else "max_completion_tokens"])


def test_run_deps_can_key_the_chain_position() -> None:
    """Review F4: the gateway keys each run's position in the chain by its `RunDeps` in a
    `WeakKeyDictionary` (`GovernedModel._positions`), which needs the deps hashable and weak-referenceable.
    For the `RunDeps` the harness builds, `hash` works and a `weakref.ref` can be made, and an entry goes
    when its deps do. A future unhashable field of `RunDeps` fails here, rather than on every request."""
    deps = run_deps()
    assert isinstance(hash(deps), int)
    assert weakref.ref(deps)() is deps
    positions: weakref.WeakKeyDictionary[RunDeps, int] = weakref.WeakKeyDictionary()
    positions[deps] = 1
    assert positions[deps] == 1
    del deps
    gc.collect()
    assert len(positions) == 0


SWITCHING_FAILURES: list[Any] = [
    pytest.param(Error(500, "internal server error"), id="500-server"),
    pytest.param(Error(502, "bad gateway"), id="502-server"),
    pytest.param(Error(503, "unavailable"), id="503-overloaded"),
    pytest.param(Error(529, "Overloaded"), id="529-overloaded"),
    pytest.param(_times_out, id="timeout"),
]
"""The failures switches on after the 2nd failed attempt on a model: a server error (500, 502), an
overloaded model (503, 529) and a timeout (the census scripts it as the transport's `ReadTimeout`)."""


@pytest.mark.postgres
@pytest.mark.parametrize("failure", SWITCHING_FAILURES)
@pytest.mark.parametrize("wire", WIRES)
def test_an_overloaded_model_switches_after_its_second_failure(gateway_db: BudgetDb, wire: Wire, failure: Reply) -> None:
    """(the owner's rule) with Hermes's number (`_should_fallback`: a transport failure and
    `retry_count >= 2`): a model that fails with a server error (500, 502), as overloaded (503, 529) or
    with a timeout is retried once, after a backoff, and after its 2nd failed attempt the chain switches
    to the fallback at once: the request that follows goes to the fallback, admitted `fallback`."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        replies = [failure, failure, Text("from the fallback")]
        gw = gateway(wire, replies, SqlUnitOfWorkFactory(engine), fallbacks=[FALLBACK])
        return gw, (await gw.agent.run("hi", deps=run_deps(run))).output

    gw, output = gateway_db.run(go)
    assert output == "from the fallback"
    assert _models(gw) == [MAIN, MAIN, FALLBACK]
    assert _seen(_attempts(gateway_db, gw, run)) == [("main", MAIN), ("retry", MAIN), ("fallback", FALLBACK)]
    assert len(gw.waits) == 1


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_fatal_after_a_transient_never_fails_over(gateway_db: BudgetDb, wire: Wire) -> None:
    """P8: a `Fatal` never fails over, even on the attempt where would switch. A 503 then a 401 on
    the main model, a fallback set: the 503 is retried (one wait), the 401 is the 2nd failed attempt, and
    it raises as a typed `Fatal` with zero requests to the fallback."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        replies = [Error(503, "unavailable"), Error(401, "authentication_error: invalid x-api-key"), Text("never sent")]
        gw = gateway(wire, replies, SqlUnitOfWorkFactory(engine), fallbacks=[FALLBACK])
        with pytest.raises(Fatal) as caught:
            await gw.agent.run("hi", deps=run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert (error.kind, error.status) == ("auth", 401)
    assert _models(gw) == [MAIN, MAIN]
    assert FALLBACK not in _models(gw)
    assert _seen(_attempts(gateway_db, gw, run)) == [("main", MAIN), ("retry", MAIN)]
    assert len(gw.waits) == 1


# --------------------------------------------------------------------------------------------
# Out of credit on one provider account moves to the next model of the chain on
# another account. The account is the provider's key reference (`ProviderModel.account`, the deploy file's `api_key.secret`).
# --------------------------------------------------------------------------------------------

THIRD = "census-third"
OUT_OF_CREDIT = Error(402, "billing_error: credit balance too low")


def _accounts(**by_model: str | None) -> dict[str, dict[str, Any]]:
    """`provider_changes` that put each named model on the provider account `by_model` gives it."""
    return {model: {"account": account} for model, account in by_model.items()}


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_out_of_credit_switches_to_a_fallback_on_another_account(gateway_db: BudgetDb, wire: Wire) -> None:
    """A 402 on account A, the next model on account B: the request goes on to B at once, admitted `fallback` with an
    attempt of its own, and the 402 attempt stays on record. HTTP 402 is not served, so it settles at 0 with no recorded source
    (`settled_zero: payment_required`), and the fallback from its usage. No wait."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [OUT_OF_CREDIT, Text("from the other account", input_tokens=120, output_tokens=30)],
                     SqlUnitOfWorkFactory(engine), fallbacks=[FALLBACK],
                     provider_changes=_accounts(**{MAIN: "openai_api_key", FALLBACK: "anthropic_api_key"}))
        result = await gw.agent.run("hi", deps=run_deps(run))
        return gw, result.output

    gw, output = gateway_db.run(go)
    assert output == "from the other account"
    assert _models(gw) == [MAIN, FALLBACK]
    first, second = _attempts(gateway_db, gw, run)
    assert _seen([first, second]) == [("main", MAIN), ("fallback", FALLBACK)]
    assert first["attempt_id"] != second["attempt_id"]
    assert (first["status"], first["held"], first["actual"]) == ("settled", 0, 0)
    assert (second["status"], second["held"], second["actual"]) == ("settled", 0, COST)
    settled = {event["attempt_id"]: event["payload"] for event in gateway_db.events(run) if event["type"] == "attempt.settled"}
    assert settled[first["attempt_id"]].get("settled_zero") == "payment_required"
    assert "settled_zero" not in settled[second["attempt_id"]]
    assert gw.waits == []


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_out_of_credit_never_switches_to_a_fallback_on_the_same_account(gateway_db: BudgetDb, wire: Wire) -> None:
    """Two provider entries on one key (anthropic and openai share `anthropic_api_key`) are one account,
    which is out of credit on both: the 402 raises as today's typed `Fatal(billing)`, and the fallback is never sent."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [OUT_OF_CREDIT, Text("never sent")], SqlUnitOfWorkFactory(engine), fallbacks=[FALLBACK],
                     provider_changes=_accounts(**{MAIN: "anthropic_api_key", FALLBACK: "anthropic_api_key"}))
        with pytest.raises(Fatal) as caught:
            await gw.agent.run("hi", deps=run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert (type(error), error.kind, error.status, error.model_name) == (Fatal, "billing", 402, MAIN)
    assert _models(gw) == [MAIN]
    assert _seen(_attempts(gateway_db, gw, run)) == [("main", MAIN)]
    assert gw.waits == []


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_out_of_credit_skips_the_same_accounts_fallback_for_the_next_account(gateway_db: BudgetDb, wire: Wire) -> None:
    """The chain [A, A again, B]: a 402 on A skips the model on the same key and goes on to B (Hermes skips a fallback
    that resolves to the backend that just failed). The skipped model is never sent and holds nothing."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [OUT_OF_CREDIT, Text("from B")], SqlUnitOfWorkFactory(engine), fallbacks=[FALLBACK, THIRD],
                     provider_changes=_accounts(**{MAIN: "account_a", FALLBACK: "account_a", THIRD: "account_b"}))
        result = await gw.agent.run("hi", deps=run_deps(run))
        return gw, result.output

    gw, output = gateway_db.run(go)
    assert output == "from B"
    assert _models(gw) == [MAIN, THIRD]
    assert _seen(_attempts(gateway_db, gw, run)) == [("main", MAIN), ("fallback", THIRD)]


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_an_empty_account_answering_403_switches_to_another_account(gateway_db: BudgetDb, wire: Wire) -> None:
    """An aggregator that sends its empty account as HTTP 403 with the structured code `INSUFFICIENT_BALANCE` (and no
    billing words in the message) is out of credit, not a refused key: the request skips the model on the same account and
    goes on to the next account, as after a 402. Before, the 403 was `Fatal(auth)` and the run failed with the fallback unused."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Error(403, "forbidden", code="INSUFFICIENT_BALANCE"), Text("from B")],
                     SqlUnitOfWorkFactory(engine), fallbacks=[FALLBACK, THIRD],
                     provider_changes=_accounts(**{MAIN: "account_a", FALLBACK: "account_a", THIRD: "account_b"}))
        result = await gw.agent.run("hi", deps=run_deps(run))
        return gw, result.output

    gw, output = gateway_db.run(go)
    assert output == "from B"
    assert _models(gw) == [MAIN, THIRD]
    assert _seen(_attempts(gateway_db, gw, run)) == [("main", MAIN), ("fallback", THIRD)]


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_bad_key_never_switches_even_to_another_account(gateway_db: BudgetDb, wire: Wire) -> None:
    """keeps P8 for auth: a 401 on account A with the fallback on account B is one request and a typed `Fatal(auth)`."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Error(401, "authentication_error: invalid x-api-key"), Text("never sent")],
                     SqlUnitOfWorkFactory(engine), fallbacks=[FALLBACK],
                     provider_changes=_accounts(**{MAIN: "account_a", FALLBACK: "account_b"}))
        with pytest.raises(Fatal) as caught:
            await gw.agent.run("hi", deps=run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert (error.kind, error.status) == ("auth", 401)
    assert _models(gw) == [MAIN]
    assert _seen(_attempts(gateway_db, gw, run)) == [("main", MAIN)]


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_out_of_credit_on_the_last_account_raises_the_billing_error(gateway_db: BudgetDb, wire: Wire) -> None:
    """A answers 402, the switch goes to B, and B answers 402 too: no other account is left, so B's 402 raises as the
    typed `Fatal(billing)`, and both attempts are on record (`main` on A, `fallback` on B), each settled at 0."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [OUT_OF_CREDIT, OUT_OF_CREDIT, Text("never sent")], SqlUnitOfWorkFactory(engine),
                     fallbacks=[FALLBACK], provider_changes=_accounts(**{MAIN: "account_a", FALLBACK: "account_b"}))
        with pytest.raises(Fatal) as caught:
            await gw.agent.run("hi", deps=run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert (error.kind, error.status, error.model_name) == ("billing", 402, FALLBACK)
    assert _models(gw) == [MAIN, FALLBACK]
    attempts = _attempts(gateway_db, gw, run)
    assert _seen(attempts) == [("main", MAIN), ("fallback", FALLBACK)]
    assert [(a["status"], a["held"], a["actual"]) for a in attempts] == [("settled", 0, 0), ("settled", 0, 0)]


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_out_of_credit_with_no_known_account_never_switches(gateway_db: BudgetDb, wire: Wire) -> None:
    """fails closed: a model with no account (`account=None`, built outside compose) cannot be told apart from its
    fallback, so a 402 raises as before and the fallback is never sent."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [OUT_OF_CREDIT, Text("never sent")], SqlUnitOfWorkFactory(engine), fallbacks=[FALLBACK],
                     provider_changes=_accounts(**{MAIN: None, FALLBACK: "account_b"}))
        with pytest.raises(Fatal) as caught:
            await gw.agent.run("hi", deps=run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert (error.kind, error.status) == ("billing", 402)
    assert _models(gw) == [MAIN]


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_stream_that_opens_out_of_credit_switches_to_another_account(gateway_db: BudgetDb, wire: Wire) -> None:
    """on the stream path: a stream whose open answers 402 on account A is sent again on account B, read as usual."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [OUT_OF_CREDIT, Text(FOX)], SqlUnitOfWorkFactory(engine), fallbacks=[FALLBACK],
                     provider_changes=_accounts(**{MAIN: "account_a", FALLBACK: "account_b"}))
        return gw, await _streamed(gw, run_deps(run))

    gw, text = gateway_db.run(go)
    assert text == FOX
    assert _models(gw) == [MAIN, FALLBACK]
    assert _seen(_attempts(gateway_db, gw, run)) == [("main", MAIN), ("fallback", FALLBACK)]


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_three_transient_failures_with_no_fallback_raise_the_last(gateway_db: BudgetDb, wire: Wire) -> None:
    """At most 3 attempts on each model (Hermes `api_max_retries` 3): a 500, a 502 and a 503 with no
    fallback are three attempts, `main` then two `retry`, after waits of Hermes's backoff (2 s, then 4 s,
    each plus its jitter), and the last error goes on as a `Transient` with its kind and status."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        replies = [Error(500, "internal server error"), Error(502, "bad gateway"), Error(503, "unavailable"),
                   Text("never sent")]
        gw = gateway(wire, replies, SqlUnitOfWorkFactory(engine))
        with pytest.raises(Transient) as caught:
            await gw.agent.run("hi", deps=run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert (error.kind, error.status) == ("overloaded", 503)
    attempts = _attempts(gateway_db, gw, run)
    assert _seen(attempts) == [("main", MAIN), ("retry", MAIN), ("retry", MAIN)]
    assert all(_held(attempt) for attempt in attempts)
    first, second = gw.waits
    assert 2.0 <= first <= 3.0 and 4.0 <= second <= 6.0


# --------------------------------------------------------------------------------------------
# A last-resort model that refuses the account after the request switched to it for a passing failure does not turn that
# failure into a permanent-looking one: the request ends with the failure that caused the switch.
# --------------------------------------------------------------------------------------------

KEY_ECHO = "sk-" + "census-" + "A1b2C3d4E5f6"
ACCESS_CLOSED = Error(403, f"permission_error: forbidden for key {KEY_ECHO}")
"""The last-resort account's answer: HTTP 403, typed `Fatal(auth)`; its body echoes a key-shaped string no log may carry."""
FLAGGED = Error(400, "Your request was flagged by our safety system")
LAST_RESORT = _accounts(**{MAIN: "account_a", FALLBACK: "account_a", THIRD: "account_b"})
"""The main model and the first fallback on one provider account, the last-resort model on another."""
REFUSED_AFTER_SWITCH = "refused the request after a switch"


def _refused_after_switch(caplog: pytest.LogCaptureFixture) -> list[str]:
    return [record.getMessage() for record in caplog.records
            if record.name == "agentogami.kernel.gateway.model" and REFUSED_AFTER_SWITCH in record.getMessage()]


@pytest.mark.postgres
@pytest.mark.parametrize("stream", [False, True], ids=["request", "stream"])
@pytest.mark.parametrize("wire", WIRES)
def test_a_last_resort_model_that_refuses_the_account_after_a_switch_ends_with_the_failure_that_caused_it(
    gateway_db: BudgetDb, wire: Wire, stream: bool, caplog: pytest.LogCaptureFixture
) -> None:
    """The chain [main, fallback 1, last resort], the first two on one account: each fails twice for a while (a request: 529
    then 500; a stream: cut mid-answer), the request switches to the last resort, and that account answers 403. The request
    ends with the failure that caused the switch, so the run's reason is `provider_unavailable` (try again), never
    `provider_auth`, and the 403 is nowhere in what is raised. Every attempt is on record as before (the refused one too,
    admitted `fallback` and held), and one WARNING names the refusing model's place in the chain and the two errors' classes
    and statuses, never a message or a key."""
    run = gateway_db.seed_run()
    caplog.set_level("WARNING", logger="agentogami.kernel.gateway.model")
    first = [_stalls(1)] * 2 if stream else [Error(529, "Overloaded")] * 2
    second = [_stalls(1)] * 2 if stream else [Error(500, "internal server error")] * 2

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [*first, *second, ACCESS_CLOSED, Text("never sent")], SqlUnitOfWorkFactory(engine),
                     fallbacks=[FALLBACK, THIRD], provider_changes=LAST_RESORT)
        with pytest.raises(Exception) as caught:
            if stream:
                await _streamed_events(gw, run_deps(run))
            else:
                await gw.agent.run("hi", deps=run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    if stream:   # a stream cut after it opened ends with the cut's own error, which carries the reason (P42)
        assert type(error) is httpx.ReadTimeout, repr(error)
    else:
        assert (type(error), error.kind, error.status, error.model_name) == (Transient, "server", 500, FALLBACK), repr(error)
    assert getattr(error, "run_failure_reason", None) == PROVIDER_UNAVAILABLE != PROVIDER_AUTH
    assert not any(isinstance(chained, Fatal) for chained in _chained(error))
    assert _models(gw) == [MAIN, MAIN, FALLBACK, FALLBACK, THIRD]
    attempts = _attempts(gateway_db, gw, run)
    assert _seen(attempts) == [("main", MAIN), ("retry", MAIN), ("fallback", FALLBACK), ("retry", FALLBACK), ("fallback", THIRD)]
    assert all(_held(attempt) for attempt in attempts)
    assert len(gw.waits) == 2
    cause = "Transient(timeout) status=None" if stream else "Transient(server) status=500"
    assert _refused_after_switch(caplog) == [
        f"a fallback {REFUSED_AFTER_SWITCH} for a passing failure: position=3 of 3 model={THIRD} error=Fatal(auth) "
        f"status=403; the request ends with that failure: {cause} model={FALLBACK}"
    ]
    assert not any(KEY_ECHO in record.getMessage() or "forbidden" in record.getMessage() for record in caplog.records)


OWN_KEY_REFUSED = Error(401, "No active BYOK credential configured. Check Models & Providers.", code="byok_key_unavailable")
"""The platform's own-key egress proxy: the workspace's own provider key is missing or no longer opens (`own_key_unavailable`)."""
PASSING_TWICE_EACH = [Error(529, "Overloaded")] * 2 + [Error(500, "internal server error")] * 2
UNCHANGED_REFUSALS = [
    pytest.param([ACCESS_CLOSED], (), ("auth", 403, MAIN, PROVIDER_AUTH), [MAIN], id="single-model-refused"),
    pytest.param([ACCESS_CLOSED], (FALLBACK, THIRD), ("auth", 403, MAIN, PROVIDER_AUTH), [MAIN],
                 id="main-refused-with-fallbacks-left"),
    pytest.param([*PASSING_TWICE_EACH, FLAGGED], (FALLBACK, THIRD), ("policy", 400, THIRD, PROVIDER_POLICY),
                 [MAIN, MAIN, FALLBACK, FALLBACK, THIRD], id="last-resort-policy-after-a-switch"),
    pytest.param([*PASSING_TWICE_EACH, OWN_KEY_REFUSED], (FALLBACK, THIRD), ("auth", 401, THIRD, BYOK_KEY_UNAVAILABLE),
                 [MAIN, MAIN, FALLBACK, FALLBACK, THIRD], id="own-key-refused-after-a-switch"),
]


@pytest.mark.postgres
@pytest.mark.parametrize("stream", [False, True], ids=["request", "stream"])
@pytest.mark.parametrize(("replies", "fallbacks", "raised", "models"), UNCHANGED_REFUSALS)
@pytest.mark.parametrize("wire", WIRES)
def test_a_refusal_with_no_switch_for_a_passing_failure_before_it_is_raised_as_it_is(
    gateway_db: BudgetDb, wire: Wire, replies: list[Reply], fallbacks: tuple[str, ...], raised: tuple[str, int, str, str],
    models: list[str], stream: bool, caplog: pytest.LogCaptureFixture,
) -> None:
    """The other side, unchanged (P8): a 403 on the model the request started on is `Fatal(auth)` with `provider_auth` at once,
    with or without fallbacks left, and nothing is sent after it; a policy refusal on the last resort after a switch stays the
    policy refusal (`provider_policy`); and the workspace's own key refused on a model the request switched to stays that
    refusal (`byok_key_unavailable`), which the person can fix in Models & Providers. No such WARNING."""
    run = gateway_db.seed_run()
    caplog.set_level("WARNING", logger="agentogami.kernel.gateway.model")

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [*replies, Text("never sent")], SqlUnitOfWorkFactory(engine), fallbacks=list(fallbacks),
                     provider_changes=LAST_RESORT)
        with pytest.raises(Fatal) as caught:
            if stream:
                await _streamed_events(gw, run_deps(run))
            else:
                await gw.agent.run("hi", deps=run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert (error.kind, error.status, error.model_name, error.run_failure_reason) == raised
    assert _models(gw) == models
    assert _refused_after_switch(caplog) == []


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_later_request_of_a_run_already_on_its_fallback_that_is_refused_there_is_raised_as_it_is(
    gateway_db: BudgetDb, wire: Wire, caplog: pytest.LogCaptureFixture
) -> None:
    """A run switched to its fallback on a 429 and stays there; its next request (the SDK's re-ask) starts on the fallback,
    which now answers 403. That request switched nowhere, so the 403 is `Fatal(auth)`, `provider_auth`, as before."""
    run = gateway_db.seed_run()
    caplog.set_level("WARNING", logger="agentogami.kernel.gateway.model")

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Error(429, "rate limit exceeded"), Text("one"), ACCESS_CLOSED, Text("never sent")],
                     SqlUnitOfWorkFactory(engine), fallbacks=[FALLBACK],
                     provider_changes=_accounts(**{MAIN: "account_a", FALLBACK: "account_b"}))

        @gw.agent.output_validator
        def again(output: str) -> str:
            raise ModelRetry("say that again")

        with pytest.raises(Fatal) as caught:
            await gw.agent.run("hi", deps=run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert (error.kind, error.status, error.model_name, error.run_failure_reason) == ("auth", 403, FALLBACK, PROVIDER_AUTH)
    assert _models(gw) == [MAIN, FALLBACK, FALLBACK]
    assert _seen(_attempts(gateway_db, gw, run)) == [("main", MAIN), ("fallback", FALLBACK), ("output_retry", FALLBACK)]
    assert _refused_after_switch(caplog) == []


CONTEXT = [
    pytest.param(413, "request_too_large: request exceeds the maximum size", id="413"),
    pytest.param(400, "prompt is too long: 250000 tokens > 200000 maximum", id="400-context-length"),
]


@pytest.mark.postgres
@pytest.mark.parametrize(("status", "message"), CONTEXT)
@pytest.mark.parametrize("wire", WIRES)
def test_a_context_overflow_stops_the_run_with_no_retry(gateway_db: BudgetDb, wire: Wire, status: int, message: str) -> None:
    """A 413, or a 400 whose message says the prompt is too long, is a context overflow: the kernel stop
    `LimitReached(CONTEXT)` (the run ends `limit_reached(context)`), with no retry and no switch."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Error(status, message), Text("never sent")], SqlUnitOfWorkFactory(engine), fallbacks=[FALLBACK])
        with pytest.raises(LimitReached) as caught:
            await gw.agent.run("hi", deps=run_deps(run))
        return gw, caught.value

    gw, stop = gateway_db.run(go)
    assert stop.reason is LimitReason.CONTEXT
    assert _models(gw) == [MAIN]
    assert gw.waits == []


# --------------------------------------------------------------------------------------------
# Every wait and every attempt's timeout is bounded by the run's time left.
# --------------------------------------------------------------------------------------------


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_wait_past_the_time_left_is_not_taken(gateway_db: BudgetDb, wire: Wire) -> None:
    """The backoff after a 503 is at least 2 s; with 1 s left before the run's deadline the wait is not
    taken, and the 503 goes on at once as a `Transient(overloaded)`."""
    run = gateway_db.seed_run(deadline=NOW + timedelta(seconds=1))

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Error(503, "unavailable"), Text("never sent")], SqlUnitOfWorkFactory(engine))
        with pytest.raises(Transient) as caught:
            await gw.agent.run("hi", deps=run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert (error.kind, error.status) == ("overloaded", 503)
    assert _models(gw) == [MAIN]
    assert gw.waits == []


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_retry_after_past_the_time_left_raises_at_once(gateway_db: BudgetDb, wire: Wire) -> None:
    """A 429 asking for 30 s, with 10 s left and no fallback: the wait is not taken, and the rate limit
    goes on at once, carrying the Retry-After it was given."""
    run = gateway_db.seed_run(deadline=NOW + timedelta(seconds=10))

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Error(429, "rate limit exceeded", retry_after="30"), Text("never sent")],
                     SqlUnitOfWorkFactory(engine))
        with pytest.raises(Transient) as caught:
            await gw.agent.run("hi", deps=run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert (error.kind, error.status, error.retry_after) == ("rate_limit", 429, 30.0)
    assert _models(gw) == [MAIN]
    assert gw.waits == []


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_each_attempt_times_out_within_the_time_left(gateway_db: BudgetDb, wire: Wire) -> None:
    """Each attempt's request timeout is min(the provider's configured timeout, the run's time left),
    passed through the SDK's `timeout` setting: with a client of 20 s (3 s to connect), a run with 10 s
    left sends 10 s, and a run with its 600 s of active time left sends the client's own 20 s."""
    short, long = gateway_db.seed_run(deadline=NOW + timedelta(seconds=10)), gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Text("short"), Text("long")], SqlUnitOfWorkFactory(engine), timeout=httpx.Timeout(20, connect=3))
        await gw.agent.run("hi", deps=run_deps(short))
        await gw.agent.run("hi", deps=run_deps(long))
        return gw

    gw = gateway_db.run(go)
    assert [request.timeout for request in gw.transport.requests] == [
        {"connect": 3.0, "read": 10.0, "write": 10.0, "pool": 10.0},
        {"connect": 3.0, "read": 20.0, "write": 20.0, "pool": 20.0},
    ]


@pytest.mark.postgres
@pytest.mark.parametrize("size", ["small", "large"])
@pytest.mark.parametrize("stream", [False, True], ids=["request", "stream"])
@pytest.mark.parametrize("wire", WIRES)
def test_an_attempt_reads_for_at_most_the_stale_timeout(gateway_db: BudgetDb, wire: Wire, stream: bool, size: str) -> None:
    """The SDK clients' own timeout is `Timeout(600, connect=5)`, and a call
    whose upstream never sent headers waited the whole 600 s, then its retry was refused (the cut attempt's hold stays).
    Each attempt's READ phase is now at most the stale read timeout of the request's size (180 s; 240 s above 50 000
    estimated input tokens), whether it is requested or streamed; connect, write and pool are the client's, and every phase
    is still capped at the run's time left: with 10 s left, 10 s but for the 5 s to connect."""
    short, long = gateway_db.seed_run(deadline=NOW + timedelta(seconds=10)), gateway_db.seed_run()
    prompt = "hi" if size == "small" else "fox " * 60_000  # about 60 000 tokens by the gateway's estimate
    read = STALE_READ_S if size == "small" else 240.0

    async def drain(ctx: RunContext[RunDeps], events: Any) -> None:
        async for _event in events:
            pass

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Text("short"), Text("long")], SqlUnitOfWorkFactory(engine))
        handler = drain if stream else None
        await gw.agent.run(prompt, deps=run_deps(short), event_stream_handler=handler)
        await gw.agent.run(prompt, deps=run_deps(long), event_stream_handler=handler)
        return gw

    gw = gateway_db.run(go)
    assert [request.timeout for request in gw.transport.requests] == [
        {"connect": 5.0, "read": 10.0, "write": 10.0, "pool": 10.0},
        {"connect": 5.0, "read": read, "write": 600.0, "pool": 600.0},
    ]


def test_stale_read_scales_with_the_request() -> None:
    """Hermes's `_scale_stale_timeout_for_context` (agent/chat_completion_helpers.py): a slow model thinks for minutes
    before its first token on a large context, so the read timeout grows with the estimated input. The thresholds
    are exclusive, as Hermes's (`>`)."""
    assert [_stale_read_s(tokens) for tokens in (0, 50_000, 50_001, 100_000, 100_001, 400_000)] == [
        180.0, 180.0, 240.0, 240.0, 300.0, 300.0,
    ]


def test_a_read_cap_lowers_only_the_read_phase() -> None:
    """`_with_read_cap`: an httpx `Timeout` keeps connect, write and pool and takes the lower read; a smaller read than the
    cap is kept (a client of 20 s reads for 20 s, not for the cap); a number is every phase but its read is capped; none
    is unbounded but for the read."""
    assert _with_read_cap(httpx.Timeout(600, connect=5), 180.0) == httpx.Timeout(600, connect=5, read=180.0)
    assert _with_read_cap(httpx.Timeout(20, connect=3), 180.0) == httpx.Timeout(20, connect=3)
    assert _with_read_cap(httpx.Timeout(None, connect=5), 180.0) == httpx.Timeout(None, connect=5, read=180.0)
    assert _with_read_cap(60, 180.0) == httpx.Timeout(60.0) and _with_read_cap(600, 180.0) == httpx.Timeout(600.0, read=180.0)
    assert _with_read_cap(None, 180.0) == httpx.Timeout(None, read=180.0)


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_an_attempt_cut_by_its_timeout_is_a_transient_timeout(gateway_db: BudgetDb, wire: Wire) -> None:
    """An attempt the HTTP client's timeout cut (httpx's `ReadTimeout`, the SDK's `APITimeoutError`) is a
    `Transient(timeout)`: retried as a new attempt; the cut one keeps its hold (no response came, so
    nothing says what was billed: ), even with a recorded unbilled source."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [_times_out, Text("hello")], SqlUnitOfWorkFactory(engine), unbilled_errors_source=UNBILLED)
        return gw, (await gw.agent.run("hi", deps=run_deps(run))).output

    gw, output = gateway_db.run(go)
    assert output == "hello"
    first, second = _attempts(gateway_db, gw, run)
    assert _seen([first, second]) == [("main", MAIN), ("retry", MAIN)]
    assert _held(first) and second["status"] == "settled"


# --------------------------------------------------------------------------------------------
# The typed errors: the port of `tests/test_error_taxonomy.py`, and what their messages carry.
# --------------------------------------------------------------------------------------------


def _prompt() -> list[Any]:
    return [ModelRequest(parts=[UserPromptPart("hi")])]


TAXONOMY = [
    # Each case is one of the legacy file's tests (TestAdapterPreservesTaxonomy), through the real SDK error.
    pytest.param(401, "authentication_error: invalid x-api-key", Fatal, "auth", id="auth_401_is_not_retryable"),
    pytest.param(403, "permission_error: forbidden", Fatal, "auth", id="permission_403_is_not_retryable"),
    pytest.param(402, "billing_error: credit balance too low", Fatal, "billing", id="billing_402_is_not_retryable"),
    pytest.param(429, "rate limit exceeded", Transient, "rate_limit", id="rate_limit_429_is_typed_and_retryable"),
    # The legacy file calls a 529 the rate-limit class; Hermes calls it overloaded (`_STATUS_HANDLERS`).
    pytest.param(529, "Overloaded", Transient, "overloaded", id="overloaded_529"),
    pytest.param(413, "prompt is too long: maximum context length", ContextExhausted, "context",
                 id="overflow_413_routes_to_compaction_not_retry"),
    pytest.param(500, "internal server error", Transient, "server", id="server_500_is_retryable"),
]


@pytest.mark.parametrize(("status", "message", "expected", "kind"), TAXONOMY)
@pytest.mark.parametrize("wire", WIRES)
def test_provider_errors_are_typed(wire: Wire, status: int, message: str, expected: type, kind: str) -> None:
    """`classify` on the `ModelHTTPError` the SDK raised for the census's error response: the class, the
    kind and the status (the legacy `test_status_survives_normalization`) survive."""

    async def go(units: SqlUnitOfWorkFactory) -> Any:
        gw = gateway(wire, [Error(status, message)], units)
        with pytest.raises(ModelHTTPError) as caught:
            await gw.model.wrapped.request(_prompt(), None, ModelRequestParameters())
        return caught.value

    typed = classify(offline(go), MAIN)
    assert type(typed) is expected
    if isinstance(typed, LimitReached):
        assert typed.reason is LimitReason.CONTEXT
    else:
        assert (typed.kind, typed.status, typed.model_name) == (kind, status, MAIN)


def test_an_error_that_is_not_the_providers_is_not_typed() -> None:
    """Only a provider's error is typed: anything else (a bug, a kernel stop) goes on unchanged and is
    never retried, whatever its text says."""
    assert classify(ValueError("rate limit exceeded"), MAIN) is None
    assert classify(RuntimeError("Overloaded"), MAIN) is None
    assert classify(LimitReached(LimitReason.BUDGET), MAIN) is None


@pytest.mark.postgres
@pytest.mark.parametrize("wire", WIRES)
def test_a_typed_error_carries_no_body_and_no_key(gateway_db: BudgetDb, wire: Wire) -> None:
    """A typed error says its class, kind, model and status, never the response body, which may echo the
    request or the key (an OpenAI 401 echoes part of it): not in its message, and not in its rendered
    traceback either (no `__cause__` or `__context__` holds the provider's error; the SDK's task group may
    chain the group that carried the typed error itself)."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway(wire, [Error(401, f"invalid x-api-key {FAKE_KEY}")], SqlUnitOfWorkFactory(engine))
        with pytest.raises(Fatal) as caught:
            await gw.agent.run("hi", deps=run_deps(run))
        return caught.value

    error = gateway_db.run(go)
    assert str(error) == f"Fatal(auth): {MAIN!r} answered HTTP 401"
    assert error.__cause__ is None
    assert not [chained for chained in _chained(error) if isinstance(chained, ModelHTTPError)]
    rendered = "".join(traceback.format_exception(type(error), error, error.__traceback__))
    assert FAKE_KEY not in rendered and "invalid x-api-key" not in rendered


# ---- live round 1 (2026-11-16): anthropic's relayed `upstream_error` -------------------------------------------------------
# In two paid runs, 90 of 409 streamed calls of the built agent came back as HTTP 200 holding six `message_start` events (six
# message ids, all usage 0) and then `event: error` with `upstream_error` / "Upstream request failed". `classify` had no verdict
# for that code, so the gateway made no retry, the run failed and the attempt kept its whole hold. The cassette is one of those
# bodies, event lines only, as the metering proxy logged it (cmp-r1-uc12-p11, call 20687; no header, no key).
UPSTREAM_ERROR = Path(__file__).resolve().parent / "cassettes" / "anthropic_upstream_error_p11_call_20687.sse"


def _relayed() -> Recorded:
    return Recorded(UPSTREAM_ERROR.read_bytes())


def test_the_relayed_upstream_error_is_a_transient_server_error_by_its_code():
    """names Anthropic's relayed `api_error` as a transient in-band error, and its mechanism defers to the gateway's own
    classifier; adding the code `upstream_error` is within that mechanism, the verdict is ours. The code is read from the error's
    type in the body (rule 8: structural): the same message under an unknown type has no verdict. `upstream_error` is a generic
    wrapper name (Hermes scopes provider codes per family for this reason, #70414), so for it the message stage's fail-fast and
    limit verdicts decide first (a relayed context overflow, billing, auth or policy error), and only a message they do not
    recognise is a transient server error.

    | message under type `upstream_error`               | verdict                | before the code was known |
    | "Upstream request failed" (the live body)          | Transient(server)      | None                      |
    | "prompt is too long: 250000 tokens > 200000 ..."   | ContextExhausted       | ContextExhausted          |
    | "Your credit balance is too low ..."               | Fatal(billing)         | Fatal(billing)            |
    | "Authentication failed: invalid api key"           | Fatal(auth)            | Fatal(auth)               |
    | "invalid x-api-key" (no auth pattern matches it)   | Transient(server)      | None                      |
    The last row: an in-band event has no error status, so no status rule can say "auth"; the message stage does not know this
    wording either, and the code says the upstream failed, so it is retried at most twice and settles at 0 (a 401 sent as an HTTP
    status is still `Fatal(auth)` by the status stage)."""
    import anthropic
    from pydantic_ai import ModelAPIError

    body = json.loads(UPSTREAM_ERROR.read_text(encoding="utf-8").split("event: error\ndata: ", 1)[1].split("\n", 1)[0])
    assert body["error"]["type"] == "upstream_error"
    request = httpx.Request("POST", "http://127.0.0.1/v1/messages")

    def event(payload: dict) -> ModelAPIError:
        wrapper = ModelAPIError(MAIN, "wrapped")
        wrapper.__cause__ = anthropic.APIStatusError("event", response=httpx.Response(200, request=request), body=payload)
        return wrapper

    def wrapped(message: str, code: str = "upstream_error") -> ModelAPIError:
        return event({"type": "error", "error": {"type": code, "message": message}})

    verdict = classify(event(body), MAIN)
    assert isinstance(verdict, Transient) and verdict.kind == "server", verdict
    assert classify(wrapped("Upstream request failed", "census_unknown_code"), MAIN) is None, "the message alone decides nothing"
    assert isinstance(classify(wrapped("prompt is too long: 250000 tokens > 200000 maximum"), MAIN), ContextExhausted)
    billing = classify(wrapped("Your credit balance is too low to access the API"), MAIN)
    assert isinstance(billing, Fatal) and billing.kind == "billing", billing
    auth = classify(wrapped("Authentication failed: invalid api key"), MAIN)
    assert isinstance(auth, Fatal) and auth.kind == "auth", auth
    unknown = classify(wrapped("invalid x-api-key"), MAIN)
    assert isinstance(unknown, Transient) and unknown.kind == "server", unknown
    # the other provider codes keep their code-first verdict (unchanged): `api_error` with an overflow message stays a server error
    assert isinstance(classify(wrapped("prompt is too long: 250000 tokens > 200000 maximum", "api_error"), MAIN), Transient)
    http = ModelHTTPError(401, MAIN, {"type": "error", "error": {"type": "upstream_error", "message": "Upstream request failed"}})
    assert isinstance(classify(http, MAIN), Fatal), "an HTTP 401 is decided by its status first"


@pytest.mark.postgres
def test_the_relayed_upstream_error_is_retried_as_a_new_attempt_and_releases_its_hold(gateway_db: BudgetDb) -> None:
    """Live round 1: the recorded stream is retried as a NEW attempt with its own admission (`retry`), under 's window
    (one wait); the failed attempt settles at 0 and releases its hold, since its `message_start` events reported no usage and
    the provider's source says it bills no error; the run's one stored response is the retry's, and nothing
    of the failed attempt (its six empty starts) reaches the caller or the history (I13)."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway("anthropic", [_relayed(), Text(FOX, input_tokens=120, output_tokens=30, chunk_chars=5)],
                     SqlUnitOfWorkFactory(engine), unbilled_errors_source=UNBILLED)
        events, result = await _streamed_events(gw, run_deps(run))
        return gw, events, result

    gw, events, result = gateway_db.run(go)
    assert result.output == FOX
    # the error came after the stream opened (six starts), so the retry is read inside the gateway (as the existing
    # `no-text` shape): the caller hears nothing streamed, neither the failed attempt nor a duplicate; the answer is the stored one
    assert "".join(_heard(events)) == "", "nothing of the failed attempt was streamed to the caller"
    responses = [message for message in result.all_messages() if isinstance(message, ModelResponse)]
    assert len(responses) == 1 and [part.content for part in responses[0].parts if isinstance(part, TextPart)] == [FOX]
    first, second = _attempts(gateway_db, gw, run)
    assert first["attempt_id"] != second["attempt_id"]
    assert _seen([first, second]) == [("main", MAIN), ("retry", MAIN)]
    assert (first["status"], first["held"], first["actual"]) == ("settled", 0, 0)
    assert (second["status"], second["held"], second["actual"]) == ("settled", 0, COST)
    assert gateway_db.root_row(run) == {"settled": COST, "held": 0, "model_requests": 2, "tool_calls": 0}
    assert len(gw.waits) == 1


@pytest.mark.postgres
def test_the_relayed_upstream_error_again_and_again_spends_the_window_then_fails_with_nothing_held(gateway_db: BudgetDb) -> None:
    """Live round 1: identical requests failed again 3 to 7 s later in 55 of 55 pairs. 's window is spent (three attempts,
    `main`, `retry`, `retry`, two waits), every attempt released at 0, then the run fails with the event's own provider error,
    which `classify` types `Transient(server)` (as 's pinned behaviour for a spent window: the cut's or event's own error,
    test_error_events_again_and_again_raise_the_providers_own_error)."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw = gateway("anthropic", [_relayed()] * 3 + [Text("never sent")], SqlUnitOfWorkFactory(engine),
                     unbilled_errors_source=UNBILLED)
        with pytest.raises(Exception) as caught:
            await _streamed_events(gw, run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    verdict = classify(error, MAIN)
    assert isinstance(verdict, Transient) and verdict.kind == "server", (type(error), error)
    attempts = _attempts(gateway_db, gw, run)
    assert _seen(attempts) == [("main", MAIN), ("retry", MAIN), ("retry", MAIN)]
    assert all((a["status"], a["held"], a["actual"]) == ("settled", 0, 0) for a in attempts)
    assert gateway_db.root_row(run)["held"] == 0
    assert len(gw.transport.requests) == 3 and len(gw.waits) == 2


# ---- the brain's fallback chain (owner's order, 2026-11-18; 02.52, design section 7.2 step 6) -------------------------
# The gateway's Claude route failed for hours at a time: HTTP 200 streams ending in its relayed `upstream_error`, or an HTML 502. The
# brain's `main` and `summarizer` roles now name the chain [Opus on the gateway's anthropic wire, GPT-5.6 Terra, GPT-6 Luna on its
# OpenAI wire] (clients/brain/agent.yaml, generated). These tests build that chain as compose does (`composer.py`: each link from its
# own deploy row: window, output limit, prices, bound, cost, and its provider's unbilled-errors source), from the brain's own deploy
# file and agent file, on one census transport per wire, so a change to either file is what these tests run.

BRAIN = Path(__file__).resolve().parents[3] / "clients" / "brain"
OPUS_ID, TERRA_ID, LUNA_ID = "claude-opus-4-6", "gpt-5.4", "gpt-5.4-mini"
HTML_502 = ("<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body>\r\n<center><h1>502 Bad Gateway</h1></center>\r\n"
            "<hr><center>nginx</center>\r\n</body>\r\n</html>\r\n")
"""What a proxy in front of the gateway answers on its Claude route's bad hours: a 502 whose body is a page, not JSON."""
THOUGHT, SIGNATURE, CALL_ID = "Let me search for the fox.", "EqQBCkYIBxgCKkBbrain-signed-thinking==", "toolu_01BrainFallbackCall"


def _brain_roles() -> dict[str, Any]:
    import yaml

    return yaml.safe_load((BRAIN / "agent.yaml").read_text(encoding="utf-8"))["models"]


class _TwoWires(httpx.AsyncBaseTransport):
    """One census transport per wire, chosen by the request's path (the gateway's `/api/anthropic` and `/api/openai/v1`), and
    every request in the order it was sent, so `_attempts` matches each request to its reservation by attempt ID."""

    def __init__(self, anthropic: list[Reply], openai: list[Reply]) -> None:
        self.census = {"anthropic": CensusTransport("anthropic", anthropic), "openai": CensusTransport("openai", openai)}
        self.requests: list[SentRequest] = []
        self.wires: list[str] = []

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        wire = "openai" if request.url.path.startswith("/api/openai/") else "anthropic"
        census = self.census[wire]
        try:
            return await census.handle_async_request(request)
        finally:
            self.requests.append(census.requests[-1])
            self.wires.append(wire)

    def check(self, attempt_ids: Any) -> list[str]:
        return attempt_mismatches([request.attempt_ids for request in self.requests], attempt_ids)


def _brain_prices(model: str) -> Prices:
    deploy = load_deploy(BRAIN / "deploy" / "dev.yaml")
    [row] = [p.models[model] for p in deploy.providers.values() if model in p.models]
    return Prices(**row.prices.model_dump())


def _brain_chain(units: SqlUnitOfWorkFactory, anthropic: list[Reply], openai: list[Reply], *, role: dict[str, Any] | None = None,
                 deploy: Any = None) -> tuple[Gateway, dict[str, list[Any]]]:
    """The brain's `main` role as compose builds it: its model and its fallbacks from the agent file, each link from the deploy file,
    the role's requested output limit capped to each row (`validation._uses`). Returns the gateway and, per model, the inputs its
    own bound was asked for (so a test can check the reservation was that model's bound). `role` and `deploy` name another agent's
    role and deploy file (a built agent's); each link then bills its provider's key reference, as compose sets it."""
    other = role is not None
    deploy = load_deploy(BRAIN / "deploy" / "dev.yaml") if deploy is None else deploy
    role = _brain_roles()["main"] if role is None else role
    asked: dict[str, list[Any]] = {}

    def link(ref: str) -> tuple[ProviderModel, Any, Any]:
        name, _, model = ref.partition(":")
        provider = deploy.providers[name]
        row = provider.models[model]
        output = min(role["max_output_tokens"], row.max_output)
        prices = Prices(**row.prices.model_dump())
        own = request_bound(prices, output)

        def bound(input_tokens: int, settings: Any) -> Any:
            asked.setdefault(model, []).append((input_tokens, settings))
            return own(input_tokens, settings)

        made = ProviderModel(wire=provider.wire, base_url=BASE_URLS[provider.wire], model_name=model, api_key=Secret(FAKE_KEY),
                             max_output_tokens=output, unbilled_errors_source=provider.unbilled_errors_source,
                             window=row.window, max_output=row.max_output,
                             **({"account": provider.api_key.secret} if other else {}))
        return made, bound, usage_cost(prices)

    transport, waits = _TwoWires(anthropic, openai), []

    async def sleep(seconds: float) -> None:
        waits.append(seconds)

    main, main_bound, main_cost = link(role["model"])
    fallbacks = [Fallback(made, bound=bound, cost=cost) for made, bound, cost in map(link, role["fallback"])]
    model = build_model("main", main, budget=make_budget(RecordingEmit()), units=units, bound=main_bound, cost=main_cost,
                        fallbacks=fallbacks, http_client=httpx.AsyncClient(transport=transport), sleep=sleep)
    ledger = TokenLedger()
    agent = Agent(model, deps_type=RunDeps, capabilities=[ModelGuard(ledger, model)])
    return Gateway("anthropic", transport, model, ledger, agent, waits), asked  # type: ignore[arg-type]


def _own_bound(attempt: dict[str, Any], model: str, asked: dict[str, list[Any]], index: int = 0) -> bool:
    """The attempt reserved what ITS model's bound gives for the request it was asked about (the role's capped output at its own
    output price, its input at its own dearest input price)."""
    input_tokens, settings = asked[model][index]
    role = _brain_roles()["main"]
    row = next(p.models[model] for p in load_deploy(BRAIN / "deploy" / "dev.yaml").providers.values() if model in p.models)
    expected = request_bound(_brain_prices(model), min(role["max_output_tokens"], row.max_output))(input_tokens, settings)
    return (attempt["model"], attempt["bound"], attempt["held"]) == (model, expected.amount, 0)


def _usage_cost(model: str, input_tokens: int, output_tokens: int) -> int:
    response = ModelResponse(parts=[TextPart("x")], usage=RequestUsage(input_tokens=input_tokens, output_tokens=output_tokens))
    cost = usage_cost(_brain_prices(model))(response)
    assert cost is not None and cost.currency == "USD"
    return cost.amount


def test_the_brains_chains_are_the_owners_order() -> None:
    """Opus on the anthropic wire, then Terra only on `main` (Luna did poorly as the brain), and Terra then Luna on
    `summarizer`, on the gateway's OpenAI wire; each link resolves on the brain's deploy files (dev and prod)."""
    roles = _brain_roles()
    terra, luna = f"openai:{TERRA_ID}", f"openai:{LUNA_ID}"
    assert (roles["main"]["fallback"], roles["summarizer"]["fallback"]) == ([terra], [terra, luna])
    assert roles["main"]["model"] == roles["summarizer"]["model"] == f"anthropic:{OPUS_ID}"
    assert roles["embedding"]["fallback"] == []  # refused by design (validation._embedding_role, an index is one model's)
    for environment in ("dev", "prod"):
        deploy = load_deploy(BRAIN / "deploy" / f"{environment}.yaml")
        for role in ("main", "summarizer"):
            refs = [roles[role]["model"], *roles[role]["fallback"]]
            assert [deploy.providers[ref.partition(":")[0]].wire for ref in refs] == ["anthropic", *["openai"] * (len(refs) - 1)]


@pytest.mark.postgres
def test_the_brain_chain_the_relayed_upstream_error_once_then_terra_answers(gateway_db: BudgetDb) -> None:
    """on the live failure: the recorded body (HTTP 200, six empty starts, then `upstream_error`) on Opus ONCE, and the gateway
    switches at once (no wait, no second Opus attempt: 0 of 55 immediate retries succeeded live) to Terra, which answers on the OpenAI
    wire. Each try is a new admitted attempt: `main`, then `fallback`. The failed attempt settles at 0, as the anthropic provider's
    recorded source says (no usage came before the event); Terra's attempt reserved its OWN bound (Terra's prices, the role's
    32,000 output under its 128,000 row), was sent its own output cap, and settled at its own prices. The answer is the run's one stored
    response; nothing of the failed attempt reached the caller."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw, asked = _brain_chain(SqlUnitOfWorkFactory(engine), [_relayed()],
                                 [Text(FOX, input_tokens=1200, output_tokens=300, chunk_chars=5)])
        events, result = await _streamed_events(gw, run_deps(run))
        return gw, asked, events, result

    gw, asked, events, result = gateway_db.run(go)
    assert result.output == FOX
    assert "".join(_heard(events)) == "", "the error came after the stream opened: the switch is read inside the gateway"
    responses = [message for message in result.all_messages() if isinstance(message, ModelResponse)]
    assert len(responses) == 1 and [part.content for part in responses[0].parts if isinstance(part, TextPart)] == [FOX]
    assert gw.transport.wires == ["anthropic", "openai"]
    opus, terra = _attempts(gateway_db, gw, run)
    assert _seen([opus, terra]) == [("main", OPUS_ID), ("fallback", TERRA_ID)]
    assert opus["attempt_id"] != terra["attempt_id"]
    assert gw.waits == [], "the switch waits nothing"
    assert (opus["status"], opus["held"], opus["actual"]) == ("settled", 0, 0)
    assert _own_bound(opus, OPUS_ID, asked) and _own_bound(terra, TERRA_ID, asked)
    assert terra["bound"] < opus["bound"], "Terra's bound is its own (cheaper) prices, not the main model's"
    actual = _usage_cost(TERRA_ID, 1200, 300)
    assert actual == round(1200 * 2.5 + 300 * 15)  # micro-USD: USD 2 and 12 per million tokens
    assert (terra["status"], terra["actual"]) == ("settled", actual)
    sent = json.loads(gw.transport.requests[1].body)
    assert (sent["model"], sent["max_completion_tokens"], sent["stream"]) == (TERRA_ID, 32_000, True)
    assert gateway_db.root_row(run) == {"settled": actual, "held": 0, "model_requests": 2, "tool_calls": 0}


@pytest.mark.postgres
def test_the_brain_chain_on_its_last_model_retries_a_relayed_upstream_error_as_before(gateway_db: BudgetDb) -> None:
    """changes nothing when no fallback is left: Opus fails with the relayed `upstream_error` and the chain switches at once to
    Terra, its last model; Terra's own relay event (the OpenAI wire's in-band error chunk, code `upstream_error`) is then
    retried under 's window: three attempts on Terra, two backoffs (2 to 3 s, 4 to 6 s), and the run fails with the provider's
    own error. Every failed attempt settles at 0 by its own provider's source (no usage came before any event)."""
    run = gateway_db.seed_run()
    relay = InBandError(code="upstream_error", message="Upstream request failed")

    async def go(engine: AsyncEngine) -> Any:
        gw, _asked = _brain_chain(SqlUnitOfWorkFactory(engine), [_relayed()], [relay, relay, relay, Text("never sent")])
        with pytest.raises(Exception) as caught:
            await _streamed_events(gw, run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    verdict = classify(error, TERRA_ID)
    assert isinstance(verdict, Transient) and (verdict.kind, verdict.relayed_upstream) == ("server", True), (type(error), error)
    assert gw.transport.wires == ["anthropic", "openai", "openai", "openai"]
    attempts = _attempts(gateway_db, gw, run)
    assert _seen(attempts) == [("main", OPUS_ID), ("fallback", TERRA_ID), ("retry", TERRA_ID), ("retry", TERRA_ID)]
    first, second = gw.waits
    assert 2.0 <= first <= 3.0 and 4.0 <= second <= 6.0
    assert all((a["status"], a["held"], a["actual"]) == ("settled", 0, 0) for a in attempts)
    assert gateway_db.root_row(run)["held"] == 0


@pytest.mark.postgres
@pytest.mark.parametrize("failure", [pytest.param(Error(502, "bad gateway", html=HTML_502), id="html-502"),
                                     pytest.param(Error(500, "internal server error"), id="plain-500")])
def test_the_brain_chain_a_502_or_500_switches_after_the_second_failure_and_ends_with_the_providers_failure(
    gateway_db: BudgetDb, failure: Error
) -> None:
    """is the relay's in-band event only: an HTTP 502 whose body is a page (no JSON to read) and a plain 500 keep 's rule.
    Opus is retried once after a wait, then the chain switches to Terra; Terra, the main role's last model, fails the same way
    and is retried up to its 3rd attempt, then the run fails with Terra's own error: the client gets the honest provider failure, never
    a Luna answer. Every failed attempt was a complete error response, so each settles at 0 as ITS provider's recorded source says
    (anthropic's for Opus, openai's for Terra)."""
    run = gateway_db.seed_run()
    deploy = load_deploy(BRAIN / "deploy" / "dev.yaml")
    assert deploy.providers["openai"].unbilled_errors_source, "the OpenAI wire's errors settle at 0 only with a source"

    async def go(engine: AsyncEngine) -> Any:
        gw, _asked = _brain_chain(SqlUnitOfWorkFactory(engine), [failure, failure], [failure, failure, failure, Text("never sent")])
        with pytest.raises(Transient) as caught:
            await _streamed_events(gw, run_deps(run))
        return gw, caught.value

    gw, error = gateway_db.run(go)
    assert (error.kind, error.status, error.relayed_upstream, error.model_name) == ("server", failure.status, False, TERRA_ID)
    assert gw.transport.wires == ["anthropic", "anthropic", "openai", "openai", "openai"]
    attempts = _attempts(gateway_db, gw, run)
    assert _seen(attempts) == [("main", OPUS_ID), ("retry", OPUS_ID), ("fallback", TERRA_ID), ("retry", TERRA_ID),
                               ("retry", TERRA_ID)]
    opus_wait, terra_first, terra_second = gw.waits
    assert 2.0 <= opus_wait <= 3.0 and 2.0 <= terra_first <= 3.0 and 4.0 <= terra_second <= 6.0, "no wait on the switch"
    assert [(a["status"], a["held"], a["actual"]) for a in attempts] == [("settled", 0, 0)] * 5
    assert gateway_db.root_row(run)["held"] == 0
    assert LUNA_ID.encode() not in b"".join(request.body for request in gw.transport.requests)


@pytest.mark.postgres
def test_the_brain_chain_after_a_switch_a_request_past_the_main_window_is_refused_before_it_is_sent(gateway_db: BudgetDb) -> None:
    """Review of 2026-11-19, finding 1: the fallback's `window` is the main model's 200,000 (NET-NEW), so a switch never lets the
    history outgrow what Opus and OpenAI's short-context price accept. A run switches to Terra on a 429; a later request of the same
    run whose estimate is past 200,000 less the 32,000 reserve (but well inside OpenAI's own 922,000 input limit) is refused with
    `LimitReached(context)` before admission: no request reaches the OpenAI wire, nothing is reserved for it."""
    run = gateway_db.seed_run()
    deps = run_deps(run)
    big = "fox " * 180_000  # about 180,000 estimated tokens (bytes / 4): past 168,000, far below 922,000

    async def go(engine: AsyncEngine) -> Any:
        gw, asked = _brain_chain(SqlUnitOfWorkFactory(engine), [Error(429, "rate limit exceeded")], [Text("from terra")])
        first = await gw.agent.run("hi", deps=deps)
        with pytest.raises(LimitReached) as caught:
            await gw.agent.run(big, deps=deps, message_history=first.all_messages())  # the same run: its position is Terra's
        return gw, asked, caught.value

    gw, asked, stop = gateway_db.run(go)
    assert stop.reason is LimitReason.CONTEXT
    assert gw.transport.wires == ["anthropic", "openai"], "nothing more reached the OpenAI wire"
    assert _seen(_attempts(gateway_db, gw, run)) == [("main", OPUS_ID), ("fallback", TERRA_ID)]
    assert len(asked[TERRA_ID]) == 1, "the refused request never reached admission (no bound asked, nothing reserved)"
    assert gateway_db.root_row(run)["held"] == 0
    assert 168_000 < len(big.encode()) // 4 < 922_000 - 32_000


BRAIN_CHAIN_STEPS = [
    pytest.param(Error(429, "rate limit exceeded", retry_after="30"), None, id="429-switches-to-terra-at-once"),
    pytest.param(Error(401, "authentication_error: invalid x-api-key"), (Fatal, "auth"), id="401-auth-never-switches"),
    pytest.param(Error(402, "billing_error: credit balance too low"), (Fatal, "billing"), id="402-billing-never-switches"),
    pytest.param(Error(403, "Your account was blocked for a previous policy violation"), (Fatal, "policy"),
                 id="403-policy-never-switches"),
    pytest.param(Error(400, "invalid_request_error: messages: roles must alternate between user and assistant"),
                 (Fatal, "bad_request"), id="400-bad-request-never-switches"),
    pytest.param(Error(400, "prompt is too long: 250000 tokens > 200000 maximum"), (ContextExhausted, "context"),
                 id="400-context-overflow-never-switches"),
    # switches on the relay's in-band upstream failure only when its message is not a known fail-fast or limit verdict: the
    # same `upstream_error` event worded as a context overflow, a billing, auth or policy error stays what it was (never a switch).
    pytest.param(InBandError(code="upstream_error", message="prompt is too long: 250000 tokens > 200000 maximum",
                             before_first_event=True), (ContextExhausted, "context"), id="relayed-context-never-switches"),
    pytest.param(InBandError(code="upstream_error", message="Your credit balance is too low to access the API",
                             before_first_event=True), (Fatal, "billing"), id="relayed-billing-never-switches"),
    pytest.param(InBandError(code="upstream_error", message="Authentication failed: invalid api key", before_first_event=True),
                 (Fatal, "auth"), id="relayed-auth-never-switches"),
    pytest.param(InBandError(code="upstream_error", message="Your account was blocked for a previous policy violation",
                             before_first_event=True), (Fatal, "policy"), id="relayed-policy-never-switches"),
]


@pytest.mark.postgres
@pytest.mark.parametrize(("failure", "raised"), BRAIN_CHAIN_STEPS)
def test_the_brain_chain_switches_wires_on_a_rate_limit_and_never_on_a_fatal(
    gateway_db: BudgetDb, failure: Any, raised: tuple[type, str] | None
) -> None:
    """on the brain's cross-wire chain (P8): a rate limit on Opus switches to Terra at once, with no wait though the 429 asked
    for 30 s; an auth, billing, policy or bad-request error, or a context overflow, is raised at once and nothing is sent to the
    OpenAI wire (its census has no reply, so a request there would fail the run another way). The same holds for the relay's
    in-band `upstream_error` worded as one of those (never turns a Fatal into a switch)."""
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw, _asked = _brain_chain(SqlUnitOfWorkFactory(engine), [failure], [] if raised else [Text("from terra")])
        if raised is None:
            return gw, (await gw.agent.run("hi", deps=run_deps(run))).output
        with pytest.raises(LimitReached if raised[0] is ContextExhausted else raised[0]) as caught:
            await _streamed_events(gw, run_deps(run))
        return gw, caught.value

    gw, outcome = gateway_db.run(go)
    if raised is None:
        assert outcome == "from terra"
        assert gw.transport.wires == ["anthropic", "openai"] and gw.waits == []
        assert _seen(_attempts(gateway_db, gw, run)) == [("main", OPUS_ID), ("fallback", TERRA_ID)]
        return
    assert gw.transport.wires == ["anthropic"] and gw.waits == []
    if raised[0] is ContextExhausted:
        assert isinstance(outcome, LimitReached) and outcome.reason is LimitReason.CONTEXT
    else:
        assert outcome.kind == raised[1]
        if isinstance(failure, Error):
            assert outcome.status == failure.status


def _built_agent_on_production() -> tuple[dict[str, Any], Any]:
    """The `main` role of an agent the platform builds on production today (a new design: `compile_typed_draft` with the
    deployment's chain), and production's deploy file."""
    from types import SimpleNamespace

    from agentogami.hosts.brain_designer_ops import new_draft
    from agentogami.hosts.buildspec_destination import compile_typed_draft
    from agentogami.hosts.built_agent_base import base_chain, base_model, fallbacks_for
    from agentogami.hosts.client import load_client

    class Store:
        def build_profile(self, wid: str) -> dict[str, Any]:
            return {"profile": "assist", "revision": 0, "actor": None}

        def build_audience(self, wid: str) -> dict[str, Any]:
            return {"audience": "customer", "revision": 0, "actor": None}

    client = load_client(BRAIN, "prod")
    model, tokens = base_model(client.spec)
    state = new_draft("ws_built_agent", model=model, max_output_tokens=tokens, currency="USD", per_run=0.5)
    draft = SimpleNamespace(spec=state.spec, spec_hash=state.spec_hash, evidence=None)
    built, *_ = compile_typed_draft(Store(), "ws_built_agent", draft, client.spec, compaction=True,
                                    fallbacks=fallbacks_for(None, "sha256:" + state.spec_hash, base_chain(client.spec)))
    return built.models["main"].model_dump(mode="json"), client.deploy


UNAVAILABLE = [
    pytest.param(Error(503, "Service temporarily unavailable"), id="http-503"),
    pytest.param(InBandError(code="server_error", message="The service is temporarily unavailable, please retry", text=FOX,
                             chunk_chars=5, before_first_event=True), id="stream-error-event"),
]


@pytest.mark.postgres
@pytest.mark.parametrize("failure", UNAVAILABLE)
def test_a_built_agent_on_production_answers_from_anthropic_sonnet_when_openai_is_unavailable(
    gateway_db: BudgetDb, failure: Reply
) -> None:
    """on the outage that took agent-zjzxqy down (its one model's gateway said "temporarily unavailable"): an agent built on
    production now runs on api.openai.com's Terra with anthropic's Sonnet behind it. Terra failing as unavailable, as an HTTP 503 or as
    an error event inside a stream that answered 200, is retried once, then the chain switches to Sonnet on the anthropic
    wire, which answers. Each try is its own admitted attempt; Sonnet is sent its own row's output cap (4,096 under the role's
    8,192)."""
    role, deploy = _built_agent_on_production()
    assert (role["model"], role["fallback"]) == ("openai:gpt-5.4-mini", ["anthropic:claude-sonnet-4-6"])
    run = gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw, _asked = _brain_chain(SqlUnitOfWorkFactory(engine), [Text(FOX, input_tokens=900, output_tokens=40, chunk_chars=5)],
                                  [failure, failure], role=role, deploy=deploy)
        events, result = await _streamed_events(gw, run_deps(run))
        return gw, result

    gw, result = gateway_db.run(go)
    assert result.output == FOX
    assert gw.transport.wires == ["openai", "openai", "anthropic"]
    assert _seen(_attempts(gateway_db, gw, run)) == [("main", "gpt-5.4-mini"), ("retry", "gpt-5.4-mini"),
                                                     ("fallback", "claude-sonnet-4-6")]
    assert len(gw.waits) == 1, "one backoff before the retry, none on the switch"
    sent = json.loads(gw.transport.requests[-1].body)
    assert (sent["model"], sent["max_tokens"]) == ("claude-sonnet-4-6", 4096)


def test_only_the_relays_in_band_upstream_error_carries_the_d549_mark() -> None:
    """'s fact is set by `classify` from structure: the wrapper code inside a stream answered 200 (the recorded live body, and the
    OpenAI wire's in-band chunk with that code). The same code in an HTTP error body, another in-band code, and an HTML 502 are not
    marked, and `next_step` switches on the mark after the first failure only while a fallback is left."""
    import anthropic
    import openai
    from pydantic_ai import ModelAPIError

    from agentogami.kernel.gateway.retry import RELAYED_UPSTREAM_SWITCH_AFTER, SWITCH_AFTER, Step, next_step

    request = httpx.Request("POST", "http://127.0.0.1/v1/messages")

    def anthropic_event(payload: dict) -> ModelAPIError:
        wrapper = ModelAPIError(OPUS_ID, "wrapped")
        wrapper.__cause__ = anthropic.APIStatusError("event", response=httpx.Response(200, request=request), body=payload)
        return wrapper

    live = json.loads(UPSTREAM_ERROR.read_text(encoding="utf-8").split("event: error\ndata: ", 1)[1].split("\n", 1)[0])
    marked = classify(anthropic_event(live), OPUS_ID)
    assert isinstance(marked, Transient) and (marked.kind, marked.relayed_upstream) == ("server", True)
    chunk = openai.APIError("Upstream request failed", request,
                            body={"message": "Upstream request failed", "type": "upstream_error", "code": "upstream_error"})
    on_openai = classify(chunk, TERRA_ID)
    assert isinstance(on_openai, Transient) and on_openai.relayed_upstream is True
    other = classify(anthropic_event({"type": "error", "error": {"type": "api_error", "message": "Internal server error"}}), OPUS_ID)
    assert isinstance(other, Transient) and other.relayed_upstream is False, "another in-band code keeps 's rule"
    http = classify(ModelHTTPError(502, OPUS_ID, live), OPUS_ID)
    assert isinstance(http, Transient) and http.relayed_upstream is False, "an HTTP error is not the in-band event"
    page = classify(ModelHTTPError(502, OPUS_ID, HTML_502), OPUS_ID)
    assert isinstance(page, Transient) and page.relayed_upstream is False
    assert RELAYED_UPSTREAM_SWITCH_AFTER == 1 and SWITCH_AFTER == 2
    assert next_step("server", 1, fallback_left=True, relayed_upstream=True) is Step.SWITCH
    assert next_step("server", 1, fallback_left=False, relayed_upstream=True) is Step.RETRY
    assert next_step("server", 3, fallback_left=False, relayed_upstream=True) is Step.RAISE
    assert next_step("server", 1, fallback_left=True) is Step.RETRY
    assert next_step("server", 2, fallback_left=True) is Step.SWITCH


def _signed_tool_turn() -> Recorded:
    """Opus's streamed turn on the anthropic wire: a signed thinking block, then a call of `search` (the Messages API's events)."""
    events = [
        ("message_start", {"type": "message_start", "message": {
            "id": "msg_brain_1", "type": "message", "role": "assistant", "model": OPUS_ID, "content": [], "stop_reason": None,
            "stop_sequence": None, "usage": {"input_tokens": 120, "output_tokens": 1}}}),
        ("content_block_start", {"type": "content_block_start", "index": 0,
                                 "content_block": {"type": "thinking", "thinking": "", "signature": ""}}),
        ("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": THOUGHT}}),
        ("content_block_delta", {"type": "content_block_delta", "index": 0,
                                 "delta": {"type": "signature_delta", "signature": SIGNATURE}}),
        ("content_block_stop", {"type": "content_block_stop", "index": 0}),
        ("content_block_start", {"type": "content_block_start", "index": 1,
                                 "content_block": {"type": "tool_use", "id": CALL_ID, "name": "search", "input": {}}}),
        ("content_block_delta", {"type": "content_block_delta", "index": 1,
                                 "delta": {"type": "input_json_delta", "partial_json": '{"q": "fox"}'}}),
        ("content_block_stop", {"type": "content_block_stop", "index": 1}),
        ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "tool_use", "stop_sequence": None},
                           "usage": {"output_tokens": 30}}),
        ("message_stop", {"type": "message_stop"}),
    ]
    return Recorded("".join(f"event: {name}\ndata: {json.dumps(data)}\n\n" for name, data in events).encode())


TERRA_CALL_ID = "call_3f9a1c27b4e85d60a2c91e7f"
"""A Chat Completions tool-call ID as Terra sends them (round-6 live run: `call_` and 24 or 32 hex characters)."""


def _terra_tool_turn() -> Recorded:
    """Terra's streamed turn on the OpenAI wire: one call of `search`, with its own `call_<hex>` ID, then the usage chunk."""
    def chunk(delta: dict[str, Any] | None, finish: str | None = None, usage: dict[str, Any] | None = None) -> str:
        body: dict[str, Any] = {"id": "chatcmpl-terra", "object": "chat.completion.chunk", "created": 1, "model": TERRA_ID,
                                "choices": [] if delta is None else [{"index": 0, "delta": delta, "finish_reason": finish}]}
        if usage is not None:
            body["usage"] = usage
        return f"data: {json.dumps(body)}\n\n"

    call = {"index": 0, "id": TERRA_CALL_ID, "type": "function", "function": {"name": "search", "arguments": '{"q": "hen"}'}}
    return Recorded((chunk({"role": "assistant", "content": None, "tool_calls": [call]}) + chunk({}, "tool_calls")
                     + chunk(None, usage={"prompt_tokens": 900, "completion_tokens": 20, "total_tokens": 920})
                     + "data: [DONE]\n\n").encode())


@pytest.mark.postgres
def test_the_brain_chain_switches_wires_mid_run_after_a_tool_call_and_the_next_run_starts_on_opus(gateway_db: BudgetDb) -> None:
    """Cross-wire history. Run 1: Opus thinks (a signed block) and calls `search` through dispatch; the next request fails with the
    relayed `upstream_error` and the chain switches at once to Terra, which calls `search` itself (a `call_<hex>` ID) and then
    answers. Terra's requests carry the run's tool calls and results in its own wire's shape (assistant `tool_calls` entries and
    `tool` messages, with the stored IDs) and none of Opus's thinking, signature or redacted data, not even as text. Run 2,
    on the same model with run 1's history: it starts on Opus again (the position is the run's), and Opus is sent its own
    signed block byte for byte with its tool call, Terra's call replayed as a `tool_use` with Terra's ID (review finding 2: the
    ID passes Anthropic's `^[a-zA-Z0-9_-]+$`), both results with their `tool_use_id`, and Terra's answer as plain text."""
    run_one, run_two = gateway_db.seed_run(), gateway_db.seed_run()

    async def go(engine: AsyncEngine) -> Any:
        gw, _asked = _brain_chain(SqlUnitOfWorkFactory(engine), [_signed_tool_turn(), _relayed(), Text("Opus again.")],
                                  [_terra_tool_turn(), Text("Found it.", input_tokens=1200, output_tokens=300)])
        agent, census = _engine(gw)
        first = await _run(agent, run_one, stream=True)

        async def drain(ctx: RunContext[RunDeps], events: Any) -> None:
            async for _event in events:
                pass

        second = await agent.run("and now?", deps=run_deps(run_two), message_history=first.all_messages(),
                                 event_stream_handler=drain)
        return gw, census, first, second

    gw, census, first, second = gateway_db.run(go)
    assert (first.output, second.output) == ("Found it.", "Opus again.")
    assert len(census.of(Ran)) == 2, "each call ran once, in run 1"
    assert gw.transport.wires == ["anthropic", "anthropic", "openai", "openai", "anthropic"]
    attempts = _attempts(gateway_db, gw, run_one, run_two)
    assert [model for _purpose, model in _seen(attempts)] == [OPUS_ID, OPUS_ID, TERRA_ID, TERRA_ID, OPUS_ID]
    assert [purpose for purpose, _model in _seen(attempts)][:3] == ["main", "main", "fallback"]
    assert _seen(attempts)[-1] == ("main", OPUS_ID)
    stored = [part for message in first.all_messages() if isinstance(message, ModelResponse) for part in message.tool_calls]
    assert [call.tool_call_id for call in stored] == [CALL_ID, TERRA_CALL_ID], "each call keeps its ID: nothing renamed"

    # Terra's requests: the OpenAI wire's own shape, no thinking of the other family.
    for index in (2, 3):
        raw = gw.transport.requests[index].body
        for secret in (THOUGHT, SIGNATURE, "<think", "thinking", "signature"):
            assert secret.encode() not in raw, (index, secret)
        assert json.loads(raw)["model"] == TERRA_ID
    terra = json.loads(gw.transport.requests[3].body)
    assistants = [message for message in terra["messages"] if message["role"] == "assistant"]
    assert all(set(message) <= {"role", "content", "tool_calls"} for message in assistants)
    calls = [call for message in assistants for call in message.get("tool_calls") or []]
    assert [(call["id"], call["type"], call["function"]["name"], json.loads(call["function"]["arguments"])) for call in calls] == [
        (CALL_ID, "function", "search", {"q": "fox"}), (TERRA_CALL_ID, "function", "search", {"q": "hen"})]
    results = [message for message in terra["messages"] if message["role"] == "tool"]
    assert [result["tool_call_id"] for result in results] == [CALL_ID, TERRA_CALL_ID]
    assert all("found it" in json.dumps(result["content"]) for result in results)

    # Run 2 on Opus: its own signed block back byte for byte, Terra's call as a tool_use with Terra's ID, Terra's answer as text.
    opus_raw = gw.transport.requests[4].body
    opus = json.loads(opus_raw)
    assert SIGNATURE.encode() in opus_raw
    replayed = [message["content"] for message in opus["messages"] if message["role"] == "assistant"]
    assert replayed[0] == [{"type": "thinking", "thinking": THOUGHT, "signature": SIGNATURE},
                           {"type": "tool_use", "id": CALL_ID, "name": "search", "input": {"q": "fox"}}]
    assert replayed[1] == [{"type": "tool_use", "id": TERRA_CALL_ID, "name": "search", "input": {"q": "hen"}}]
    assert replayed[2] == [{"type": "text", "text": "Found it."}]
    tool_results = [block for message in opus["messages"] if message["role"] == "user" and isinstance(message["content"], list)
                    for block in message["content"] if block.get("type") == "tool_result"]
    assert [block["tool_use_id"] for block in tool_results] == [CALL_ID, TERRA_CALL_ID]
    assert all(re.fullmatch(r"[a-zA-Z0-9_-]+", block["tool_use_id"]) for block in tool_results)
