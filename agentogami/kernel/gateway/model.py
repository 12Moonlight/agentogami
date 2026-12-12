"""`GovernedModel`, the only path to a provider (work items 02.50, 02.51, 02.52, 02.52b, 02.54 and 02.49 part 2;
gateway-budget.md section 4; design section 4.3 L313, section 7.2 L589-603, section 7.7 L739, I2 L523;
).

`GovernedModel.request` is design section 7.2, in this order (the stream path, `request_stream`,
follows the list):

1. Find the run. The model guard's handler sets the run (`guard.guarded_run`); a request with no run,
   or with deps that are not `RunDeps`, is refused with `GovernanceBypass` and never sent. A `model`
   key in `extra_body` is refused the same way: the request would reach another model.
   Each attempt starts by resolving the model's key, when it has a key source (02.49 part 2,
   `ChainLink.refresh`, `build.KeyedModel`): the SDK client is built again if the key changed, and a key
   that does not resolve raises `SecretUnavailable` before anything is admitted or sent. A key that is missing
   (`KEY_ABSENT`: never set, or removed) on a link with a link after it is a failed link of the chain
   (`_keyed`): the attempt is admitted at 0, never sent, settled at 0 with `settled_zero: key_missing`, and
   the request goes on to the next link, admitted `fallback`. The last link's missing key, and any other
   kind (the store refused our credentials, timed out, ...), raise as before.
   Then fit and bound (02.53), from one estimate of the request (`events.estimate.estimate_request_tokens`,
   Hermes's, plus `FRAMING_TOKENS`): when that input plus the output limit the request sends (`max_tokens`
   of the model's settings under the run's) cannot fit the model's window, `LimitReached(context)` is
   raised, before admission, with nothing reserved or sent (`_refuse_what_cannot_fit`). The window is the
   deploy file's, the model's own; `None` (unit tests only) checks no fit. Otherwise the bound to
   hold is the model's own bound seam on that input (`BoundFn`; compose gives `pricing.request_bound`, an
   estimate at the model's prices: brake mode, design section 9.2).
2. Admit: `budget.admit` in a unit of work of its own, committed before the send, with a fresh attempt
   ID, against the
   scope keys `Budget.scope_keys(identity)` names for the run (the deployment's and the principal's day
   rows where an allowance is configured, then the root-run row). The keys are asked again for every
   attempt, never kept on the model or the run: a run that spans midnight charges the new day's rows.
   The reservation records the model the attempt is sent to. A refusal raises the kernel stop,
   `Refused.stop()` (`LimitReached(reason)` or `Cancelled()`), never a provider error the SDK could retry
   (section 7.2 L596). An unreachable store raises `StateUnavailable`. In the same unit, after the
   admission, the run's time left is read (`Budget.remaining`, a plain read).
3. Send: the attempt ID rides on the request as the `ATTEMPT_HEADER` header, through
   `ModelSettings.extra_headers`, set last: any header of that name the run or the model brings, in
   any case, is dropped first. Both wires send `extra_headers` (pydantic_ai 1.107.1
   `models/anthropic.py:_get_betas_and_extra_headers` L772-791 and `_messages_create` L736;
   `models/openai.py:OpenAIChatModel._completions_create` L1001-1002 and L1034). The attempt's timeout
   is the configured timeout with its read phase lowered to the stale read timeout of the request's size
   (`STALE_READ_S`, 180 s; 240 s above 50 000 estimated input tokens, 300 s above 100 000;
   `_stale_read_s`, `_with_read_cap`), each phase then capped at the run's time left, through the SDK's
   `timeout` setting (`_bounded_timeout`). Without the read cap a call whose upstream never sends headers
   waits the SDK's default 600 s, and its retry is refused because the timed-out attempt's hold stays.
   No transaction is open across the call: admission's unit has committed, settlement's has not begun.
4. Settle: `budget.settle` in a new unit of work, from the usage the response reports, priced by the
   model's cost seam (02.55's prices). An exception from the provider settles `None` (the whole
   bound stays held). The one exception to "unknown stays held" (`_failed_response_cost`):
   a `ModelHTTPError`, the provider answering with an error status, settles `Cost(0)` when the
   provider's config records, in `unbilled_errors_source`, a source saying that its error responses are
   not billed. The other exception to it (amends (1), `_never_connected`): a request whose
   connection was never established (httpx's `ConnectError`, which covers a refused connection, a failed
   DNS lookup and a failed TLS handshake, or `ConnectTimeout`; no request byte reached the next hop) settles
   `Cost(0)`, and the settlement records `settled_zero: connect_failed` on the attempt's `attempt.settled`
   event. A third: an HTTP 402 (out of credit, not served) settles `Cost(0)` with `settled_zero: payment_required`.
   Any other transport error or timeout (a read or write timeout, a read error or a remote protocol
   error: the request may have been sent), any other exception, and an HTTP error with no recorded source
   keep the hold. A cancelled request (`CancelledError`) settles nothing: its hold
   stays too.
   Lock rule (02.60, `agentogami.kernel.state.lock_order`): settle runs in its own unit of work and
   nothing fences or admits after it in that unit; the settle of one attempt never shares a unit with
   the admit of the next.
5. A response cut at its output limit inside a tool call (`finish_reason == 'length'` with a tool call,
   its arguments parsing or not; 02.52b) is settled from its usage like any other, then dropped: it
   never reaches the SDK, the stored history, the frontier or dispatch. The request is sent again on the
   same model (a cut-off never fails over), a new attempt from step 1 admitted `retry` with a fresh attempt
   ID, whose `max_tokens` is Hermes's boost (`retry.cut_off_retry_cap`: doubled, never above the model's
   `max_output`, `ChainLink.max_output`, and clamped to the room the request leaves in the window, counted
   from the larger of the request's estimate and the input the provider reported for the cut response). The
   boost is in the run's settings the attempt is admitted with, so the fit, the bound and the send all
   read it, and a refused admission stops the run as any does. At most `MAX_CUT_OFF_RETRIES` (4) in one
   request; exhausted, or when the limit cannot grow above the cut attempt's, the SDK's `IncompleteToolCall`
   is raised and none of its calls runs (`_after_a_cut_off`). The boost and the count are the request's
   only: the next request sends the normal limit. One WARNING per retry names the model, the retry (n/4)
   and the two limits, never the response. A response cut with text only is handed on as it is.
   P87: the response of any role but the summarizer and the judge, cut at its output limit with no tool call and no
   text (its thinking filled the limit and no answer was written), is the same retry. When the retries are spent, or the limit cannot
   grow, the request ends with a note as its answer (`_output_limit_note`), where the run used to fail with
   the SDK's `UnexpectedModelBehavior` and drop the message it was answering from every later history. A stream
   whose limit cannot grow also streams the note as one text part at its end (`_noting`), so a viewer of the live run
   sees the reply the stored message will be.
   5b. (b): an answer cut with text and no tool call (`_cut_with_text`) is CONTINUED, for the same roles: the answer so far
   is replayed as the model's own turn, followed by Hermes's nudge ("Continue exactly where you left off"), and the model is
   asked again, up to `continuation.MAX_ANSWER_PARTS` (4) parts in all (golden G4: whole-file answers cut at 8,192 tokens,
   4,929 to 5,602 of them thinking). Each part is a request of its own: fitted, bounded and admitted `main` with a fresh attempt
   ID, settled from its usage, so the run's budget, model-request and time limits count it; a part they refuse (a `LimitReached`
   on its admission, or a smaller window it falls over to) ends the ANSWER with the cut note below, not the run, and a cancel is
   not caught (`_continued`, round-16 review 2); its tool-call cuts and no-answer cuts keep step 5's retry. The role's own output limit goes on every part.
   The parts are merged into ONE response (`continuation.merged_response`): the last part's response with the parts' texts
   joined, the overlap at each seam trimmed (`join_text`, Hermes's `_continuation_overlap_length`) and the usage summed; the
   provider's responses and the nudge are never in the run's history. The answer is not continued when it is a repetition
   loop (`is_repetition_dominated`) or when the next request would not fit the model's window (`_continuation_fits`).
   When the last part is still cut, the answer ends with a note that it was cut at the output limit (`_cut_answer_note`), so a
   reader, the judge of a self-test and the next turn's history know it is not whole (P87).
6. Retry and fallback (02.52): the provider's error is typed (`errors.classify`). A `Fatal` or a
   context overflow (`LimitReached(CONTEXT)`) is raised at once: never retried, never failed over (P8), except
   out of credit (`Fatal(billing)`), which goes on at once to the next model of the chain on another provider account
   (`retry.other_account`), admitted `fallback`, and is raised when no such model is left. A refused account
   (`Fatal(auth)`) on a model this request switched to after a `Transient` is not raised: the request ends with that
   `Transient` (`_Attempt.switched_after`), so a fallback that cannot be used does not make a passing failure look permanent;
   nothing more is sent, the refused attempt is recorded as any, and one WARNING names it. The workspace's own key refused
   (`Fatal.own_key_unavailable`) is raised as it is, because the person can fix that in Models & Providers.
   A `Transient` is retried, or the role's chain `[main, *fallbacks]` switches to its next model, as
   `retry.next_step` says, each a new attempt from step 1 (section 7.2 L600) admitted `retry` or
   `fallback`, with a fresh attempt ID. A retry waits first (`retry.wait_before_retry`), unless the wait
   would reach the run's time left (read again after the failure): then the error is raised. A switch
   does not wait. Exhausted, the last `Transient` is raised. Anything `classify` does not type goes on
   unchanged. One `Fatal` is repaired once (02.57): a provider that rejected a replayed thinking
   signature (`Fatal.thinking_signature`) gets the request again at once, a new attempt on the same model
   admitted `retry`, whose copy of the messages holds no signed thinking (`provider_types.
   without_signed_thinking`) for the rest of the request; the stored messages never change. A second
   rejection in the same request is raised as it is. The position in the chain is the run's (a weak map
   keyed by the run's deps), never the shared model's: a run that switched stays on its fallback for the
   rest of the segment, and a new run starts on the main model.
7. Normalize the tool-call IDs (02.54; design section 7.2 step 4; `call_ids.py`) of the response that is
   handed on, because dispatch and the frontier key everything by `(run_id, tool_call_id)` and
   `message_tool_calls` has that primary key. A missing ID (empty, or the SDK's random stand-in for an ID
   the provider left out) becomes Hermes's deterministic one; an ID the run already used, in this response
   or in the run's index (the IDs of every segment: runtime writes it at the frontier), gets `<id>_d<n>`;
   a good ID is left as it is. The request's own history counts as used too: a session's earlier runs
   are in it, and a provider refuses a request whose replayed `tool_use` IDs repeat. The used IDs are one
   read of the index through a state repository (`ToolCallIndexRepository`), in a unit of work of its own
   and the caller's scope, and only for a response that has tool calls, plus the history's. It runs after the settlement: the two are independent, and an outage of the store
   here must not leave an attempt held whose usage is known. It raises `StateUnavailable` (I12) rather
   than hand on IDs nobody checked. The provider model's response is not changed: the SDK gets a copy.

`GovernedModel.request_stream` is the same attempt for a stream (02.51), sharing steps 1-3 with
`request` (`_admitted`), so the scope keys, the purpose and the refusals are the same:

1-3. Find the run, refuse a model in `extra_body`, fit and bound, a fresh attempt ID, and admit in its own
   unit, all BEFORE the stream opens: a refusal (a request that cannot fit included) or an unreachable
   store sends nothing. The SDK opens a
   stream inside the model guard's handler (pydantic_ai 1.107.1 `_agent_graph.py:ModelRequestNode.stream`,
   `_streaming_handler` L646-661, in the capability task L670-676), so the guard's run is set there.
   Open the provider's stream with the attempt header and the bounded timeout. An error before it
   opened (the SDK reads the first event before it hands the stream over: a body that fails there
   raises httpx's own transport error, which `classify` types as a timeout) is step 6's: retried or
   switched as a new attempt. So is a body with no event at all (the SDK raises its own
   `UnexpectedModelBehavior` "Streamed response ended without content or tool calls", which `classify` types
   `Transient(server)`; settled at 0 like an error event before any usage when the provider records that it bills no error,
   `_failed_response_cost`), and so is a stream whose first event does not come within the attempt's read window, keep-alive
   comments or not ('s rule from the open on: `_opened` cuts it with httpx's `ReadTimeout`, the stale read's
   error, and its hold stays). Each failed open logs one WARNING with the error's class and an in-band error's plain code
   (`_described`), never a message or a body. Once open, the stream goes to the caller, who reads it (runtime, in the
   run's task; viewers only subscribe to the `DeltaChannel`, design section 7.2 L602 and section 7.8
   L760, so a viewer who leaves never stops it). An error after the first event goes on unchanged (a
   retry would repeat what was streamed), with two exceptions: a cut-off is step 5's, and so is a
   transport error (P42, httpx's `TransportError`: a read timeout, which is the stale read of step 3,
   a connection reset, a protocol error): it ends the caller's reading as a dropped connection does
   (`_ending_at_a_cut`), and the gateway retries the request once the stream's context ends. So does an error event
   the provider sends inside the stream (HTTP 200, then Anthropic's `overloaded_error`, anthropic's relayed `api_error`,
   an OpenAI-compatible router's `{"error": ...}` chunk) that `classify` types `Transient` (H1-01), and so does a
   stream that just ends with no finish reason (a drop, not a completion: H1-03).
4. Settle exactly once, in a new unit of work, after the stream's context ends: from the final usage,
   priced by the cost seam, only when the stream FINISHED (its event iterator ran to its natural end
   AND the provider gave a finish reason AND the response reports usage: `_finished_cost`, which names
   the SDK lines). A stream the caller left early (abandoned), one the transport cut while streaming,
   one that just ended with no finish reason (a clean drop, which the SDK takes for a finished stream:
   Hermes `_finish_chat_stream`, "a drop, not a completion"; the gateway retries it, H1-03), and one that finished but reports no
   usage (the openai wire's usage chunk comes after the finish chunk) settle `None`: their final usage
   never came, so the whole bound stays held, never the partial usage and never 0. A cancelled
   stream (`CancelledError`) that did not finish settles nothing and the cancellation goes on (design
   section 7.7 L739); one that FINISHED (read to its end, cancelled before its context ended) is
   settled from its final usage all the same, and the cancellation goes on, even if that
   settlement fails (the hold stays, a warning names the attempt and the error's class). The
   settlement is shielded from a stop that lands during its own unit of work. Through `node.stream` the
   SDK cancels the guard's task when the caller fails (`_agent_graph.py` L726-736), so an error that fails
   the caller arrives here as a cancellation: the hold stays unless the stream had finished (read to its
   end, with a finish reason and a usage). A transport error does not fail the caller (step 5); the
   cut attempt settles `None` and its hold stays, unless it failed with an error event the provider's
   recorded source says is not billed and reported no usage before it, which settles at 0 (C2-02, `_failed_response_cost`). Other errors go on
   unchanged. A response stopped by the provider's content filter that carries anything (a refusal with partial text) is
   settled from its usage and raised as the SDK's `ContentFilterError` (H1-02), where the SDK raises it for an
   empty refusal only; the summarizer's and the judge's responses are not answers (`_answers_for_people`) and are left to the SDK.
5. A stream cut at its output limit inside a tool call is settled, then dropped, as in step 5 above ('s
   one exception to "nothing is retried after the first event": the cut response is never kept, so a retry
   repeats nothing that is stored). Once the stream's context ends, each retry is a stream too, on the same
   model, as Hermes streams its retries (the 02.52b review's I-1: a request that is not streamed is read under
   one timeout for its whole answer, which a large boost outlives). It is this path again from the retry's
   attempt (`_stream`: its admission at the boosted limit, its retries and switches before it opens, its
   settlement, a further cut-off with the request's count, and step 6), read to its end inside the gateway,
   and this stream object answers the SDK's `get()` with the retry's whole response, its usage the retry's:
   the SDK reads `sr.get()` from this same object once the context ends (pydantic_ai 1.107.1
   `_agent_graph.py:_streaming_handler` L660; pinned in tests/contracts/test_sdk_pins.py), so `get` is set on
   the object itself, a public method and no private name. What a viewer sees: the cut call's part events were
   already streamed and published (runtime's `StreamDeltas`: its text and argument deltas, with the
   provider's IDs, and their part ends), and nothing of the retry, whose stream the gateway reads itself after
   the caller's reading ended; the whole call is in the stored messages only. An error after a retry's first
   event goes on unchanged, as for any stream (step 3). Refused or exhausted, the context ends with the error,
   before the SDK's tool step.

   A stream the transport cut after it opened (P42, live, an upstream that stalls mid-body and never
   resumes is cut by the stale read, 180 s, `ReadTimeout`) is retried the same way. The stall counts PROGRESS, not
   bytes (a live finding: an upstream sent only keep-alives for 304 s, which restart a read timeout): while
   the caller reads, each next event is awaited for at most what is left of the attempt's read window since the last
   progress (a part's start, a non-empty text, thinking or tool-argument delta, a usage or finish-reason change), and a
   stream with none in the window is cut with that same `ReadTimeout` (`_progressing`). Partial deltas have no side
   effect: runtime publishes deltas only (`runtime/lifecycle.py` L2110-2115), and a viewer replaces its preview with
   the saved result. The transport error ends the caller's reading (`_ending_at_a_cut`) instead of failing it, so
   the SDK's last part end is emitted and its node waits for this context, which then settles the cut attempt
   `None` (its hold stays: no response says what was billed) and asks step 6's rule for the next attempt
   (`_after`: the wait, the time left, a retry or a switch to the fallback), a new attempt admitted `retry` or
   `fallback`, with a fresh attempt ID, that is a stream read to its end here (`_streamed_again`, shared with the
   cut-off retry). What a viewer sees: the cut attempt's deltas and nothing of the retry; the saved response is the
   retry's. When no retry can be made (the attempts are spent, the wait would reach the run's time left, or the
   retry's admission is refused with `LimitReached`), the cut's own error is raised, so the run fails as it did
   before (`hosts/quality_evidence.py:transport_failure` reads its class). A stop (`Cancelled`,
   `CancelledError`) stays a stop.
   A stream's answer cut with text is continued inside the caller's reading (step 5b; `continuing` in `_stream`, hooked into
   `_ending_at_a_cut`): once the provider's events ended whole, the first part is settled, then each further part is a stream of
   its own (`whole=False`: admitted `main`, with its own retries and settlement, read to its end), and its text reaches the
   viewers as deltas of the same text part, the seam trimmed as it arrives (`SeamTrim`); what a retried part's own reading did not
   show goes out as a last delta (round-16 review 1). The SDK is then answered with the merged response by `streamed.get`, as a
   retry's is. A part's thinking and tool calls are not streamed; the merged response holds them.
6. Normalize the final response's tool-call IDs as in step 7 above, last: the IDs of the stream's own
   tool-call parts are renamed in place, because the SDK builds its response from those same part objects
   once the context ends (`_streaming_handler`, `response = sr.get()`). Only the final response changes:
   the part events emitted while streaming carried the provider's IDs and keep them, so a viewer's delta
   can show `call_0` where the durable history, the checkpoint and dispatch see `call_0_d2`.

The purpose of a request's first attempt (02.56, `_first_purpose`; design section 7.2 L591, section 9.4
L958): `output_retry` when the SDK sends the request to re-ask the model, that is when its last message
is a request that carries a `RetryPromptPart` (an output or tool arguments that failed validation, an
unknown tool, a tool's `ModelRetry`), or the request that follows a response with no parts in the same run
(the SDK's re-ask of an empty response); `main` otherwise. What else the request carries does not matter: the
request tail adds a user part to every request. The step-limit summary (02.65) is `main` whatever it
carries: runtime marks it through the kernel's seam (`budget.summary_request`), which `_request_purpose` reads
before that inference. Each retry and switch after it is `retry` or `fallback` (step 6).

Prompt-cache measurement (cache audit 2026-10-18, gap 4; `cache_metrics.py`): a settlement from a response's usage
records its token buckets (input, output, cache reads, cache writes) on the attempt's `attempt.settled` event, and once
it has committed one line logs them with the hit rate; and before each request's first attempt its fingerprint is
compared with the conversation's previous request, a break inside that one's length logged as
`cache.prefix_changed`. Neither changes what is sent, admitted or settled.

`count_tokens` and `compact_messages` raise `GovernanceBypass`: they would reach the provider outside
admission.
"""

from __future__ import annotations

import asyncio
import logging
import sys
import weakref
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable, Iterator, Mapping, Sequence
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass, replace
from typing import Any, Final, NamedTuple, Protocol, cast
from uuid import uuid4

import httpx
from pydantic_ai import IncompleteToolCall, ModelHTTPError, RunContext
from pydantic_ai.exceptions import ContentFilterError
from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ModelResponse,
    ModelResponseStreamEvent,
    PartDeltaEvent,
    PartStartEvent,
    RetryPromptPart,
    TextPart,
    TextPartDelta,
    ThinkingPartDelta,
    ToolCallPart,
    ToolCallPartDelta,
)
from pydantic_ai.models import Model, ModelRequestContext, ModelRequestParameters, StreamedResponse
from pydantic_ai.models.wrapper import WrapperModel
from pydantic_ai.settings import ModelSettings, merge_model_settings
from pydantic_ai.usage import RequestUsage

from agentogami.contracts import (
    Cost,
    GovernanceBypass,
    LimitReached,
    LimitReason,
    ReservationPurpose,
    RunDeps,
    RunFence,
    Scope,
    SecretErrorKind,
    SecretUnavailable,
    StateUnavailable,
)
from agentogami.kernel.budget import Budget, Refused, summarizing
from agentogami.kernel.events.estimate import estimate_request_tokens
from agentogami.kernel.gateway.cache_metrics import log_settled, settlement_usage, watch_prefix
from agentogami.kernel.gateway.call_ids import candidate_ids, normalize_call_ids
from agentogami.kernel.gateway.continuation import (
    MAX_ANSWER_PARTS,
    SeamTrim,
    continuation_messages,
    is_repetition_dominated,
    join_text,
    merged_response,
    text_of,
)
from agentogami.kernel.gateway.errors import Fatal, Transient, classify, in_band_code, is_empty_stream, is_in_band_error
from agentogami.kernel.gateway.context_limit import ContextExhausted
from agentogami.kernel.gateway.guard import guarded_run
from agentogami.kernel.gateway.provider_types import without_signed_thinking
from agentogami.kernel.gateway.thinking import PREFIX_KEY, fresh_thinking, prefix_stamp, with_prefix
from agentogami.kernel.gateway.retry import (MAX_CUT_OFF_RETRIES, Step, cut_off_retry_cap, next_step, other_account,
                                           wait_before_retry)
from agentogami.kernel.policy import scope_of
from agentogami.kernel.state import SqlUnitOfWorkFactory
from agentogami.kernel.state.advisory import BUSY_RETRIES, busy, busy_retry_delay
from agentogami.kernel.state.repositories import ToolCallIndexRepository

logger = logging.getLogger(__name__)

ATTEMPT_HEADER: Final = "x-agentogami-attempt-id"
"""The request header that carries the attempt ID (design section 7.2 step 3), lower-case as Hermes
sends its own (`agent/moa_loop.py:400`, `x-initiator`). The census transport reads it."""

Timeout = float | httpx.Timeout
"""A request timeout as the SDK clients take it: seconds, or httpx's per-phase `Timeout`."""


STALE_READ_S: Final = 180.0
"""How long one attempt waits for the provider's next bytes: the httpx `read` phase, which restarts at
every chunk, so a call whose upstream never answers is cut here and not at the SDK's default of 600 s. Hermes's
stale-stream base (hermes-agent@0a374d167 `agent/chat_completion_helpers.py:_stream_env_stale_base` L622-626,
`HERMES_STREAM_STALE_TIMEOUT`, 180 s). Raised for a large request by `_stale_read_s`."""

class NoProgress(Exception):
    """A `ProgressClock.within` whose window ended before the awaited step did (live finding 2): the stream
    made no progress in its window."""


class ProgressClock(Protocol):
    """The clock of a stream's progress rule: `now()` in seconds, and `within(step, seconds)`, which awaits
    `step` and raises `NoProgress` when `seconds` pass first (the step is then cancelled). Production uses the event
    loop's own clock (`_LoopClock`); a test gives a virtual one (`agentogami.testing.census.VirtualClock`), so no test
    waits."""

    def now(self) -> float: ...

    async def within(self, step: Awaitable[Any], seconds: float) -> Any: ...


class _LoopClock:
    """The event loop's clock: `asyncio.timeout` around the step, in the caller's own task (no new task: the SDK's
    stream is read where it always was). Python 3.10, which the package still supports, has no `asyncio.timeout`:
    there `asyncio.wait_for`, which reads the step in a task of its own."""

    def now(self) -> float:
        return asyncio.get_running_loop().time()

    async def within(self, step: Awaitable[Any], seconds: float) -> Any:
        if sys.version_info < (3, 11):  # pragma: no cover - the 3.10 wheel smoke only
            try:
                return await asyncio.wait_for(step, max(seconds, 0.0))
            except asyncio.TimeoutError:
                raise NoProgress from None
        window = asyncio.timeout(max(seconds, 0.0))
        try:
            async with window:
                return await step
        except TimeoutError:
            if window.expired():
                raise NoProgress from None
            raise


FRAMING_TOKENS: Final = 1_000
"""What a request's estimate (`events.estimate.estimate_request_tokens`) is raised by for what it does not see
(design section 9.2: "the input estimate (... plus a framing allowance)"): the wire's own framing around each
message and tool, and a tool-use system prompt a provider adds. The fit and the bound count the same total."""

ROOM_MARGIN_TOKENS: Final = 64
"""What a cut-off retry's output room keeps free above the input the provider reported for the cut response
(02.52b; Hermes's margin, hermes-agent@0a374d167 agent/turn_overflow.py:_clamp_output_cap L293 and L296, `- 64`).
The gateway's own estimate carries `FRAMING_TOKENS` instead."""


class BoundFn(Protocol):
    """A model's bound (design section 7.2 step 1, section 9.2 "Bound per attempt"; 02.53,
    `pricing.request_bound`): the cost to hold for an attempt whose input counts `input_tokens` (the
    request's estimate plus `FRAMING_TOKENS`, counted once per attempt by `GovernedModel`), given the run's
    `model_settings` (its `max_tokens` may raise the output limit)."""

    def __call__(self, input_tokens: int, model_settings: ModelSettings | None) -> Cost: ...


class CostFn(Protocol):
    """02.55's prices: the actual cost of a response from the usage it reports, or None when it is
    unknown (unknown usage keeps the hold)."""

    def __call__(self, response: ModelResponse) -> Cost | None: ...


@dataclass(frozen=True)
class ChainLink:
    """One model of a role's chain `[main, *fallbacks]`: the provider model `build_model` made
    (its SDK client with no retries), its own bound and cost (from its own prices), its provider config's
    recorded source for "error responses are not billed", its configured request timeout
    (the SDK client's; `None`: none, so the run's time left alone), and its context window in tokens (the
    deploy file's, (1); `None`: no fit check, for unit tests only). `refresh`, when the model's key is
    resolved at use (02.49 part 2: `build.KeyedModel.refresh`), is awaited at the top of each attempt on this
    link, before its fit check and admission; `None`: the key is fixed. `max_output` is the model's registered
    output limit (the deploy file's), which a cut-off retry's boost never passes (02.52b);
    `None`: no ceiling, for unit tests only. `account` is the provider account the model bills (its provider's key
    reference; `build.ProviderModel.account`); `None`: not known, so out of credit never switches from or to this link."""

    model: Model
    bound: BoundFn
    cost: CostFn
    unbilled_errors_source: str | None = None
    timeout: Timeout | None = None
    window: int | None = None
    refresh: Callable[[], Awaitable[None]] | None = None
    max_output: int | None = None
    account: str | None = None


class GovernedModel(WrapperModel):
    """The provider model, governed (see the module docstring). `role` names the AgentSpec model role
    it serves; `budget` is 02.60's brake and `units` state's unit-of-work factory.
    `unbilled_errors_source` is the provider config's recorded source saying that this wire's error
    responses are not billed; `None`, the default, records none. `timeout` is the provider's
    configured request timeout, and `window` the main model's context window (02.53; `None`: no fit check,
    for unit tests only). `fallbacks` are the role's fallback models, in order (02.52), each with its own
    window, and `sleep` the wait before a retry (`asyncio.sleep`; tests record it). `refresh` is the main
    model's, as `ChainLink.refresh` is each fallback's (02.49 part 2), and so is `max_output` (02.52b) and `account`."""

    def __init__(
        self,
        wrapped: Model,
        *,
        role: str,
        budget: Budget,
        units: SqlUnitOfWorkFactory,
        bound: BoundFn,
        cost: CostFn,
        unbilled_errors_source: str | None = None,
        timeout: Timeout | None = None,
        window: int | None = None,
        fallbacks: Sequence[ChainLink] = (),
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        refresh: Callable[[], Awaitable[None]] | None = None,
        max_output: int | None = None,
        progress_clock: ProgressClock | None = None,
        account: str | None = None,
    ) -> None:
        # `WrapperModel.__init__` calls `infer_model` (pydantic_ai 1.107.1 `models/wrapper.py:79-81`), which
        # builds a provider from a string such as "openai:gpt-x", outside `build_model`, with the SDK's
        # default retries (design I2): only a `Model` object, which `build_model` made, is wrapped.
        for model in (wrapped, *(link.model for link in fallbacks)):
            if not isinstance(model, Model):
                raise GovernanceBypass(
                    f"a GovernedModel wraps a Model that `build_model` made, not a {type(model).__name__}: "
                    "a string would build a provider outside `build_model`, with the SDK's default retries"
                )
        super().__init__(wrapped)
        self.role = role
        self._budget = budget
        self._units = units
        self._chain: tuple[ChainLink, ...] = (
            ChainLink(wrapped, bound, cost, unbilled_errors_source, timeout, window, refresh, max_output, account),
            *fallbacks,
        )
        self._sleep = sleep
        self._progress: ProgressClock = _LoopClock() if progress_clock is None else progress_clock   # The stream's progress rule
        # The position in the chain of each run this model serves (the run's, never the model's).
        # Keyed by the run's deps, which runtime builds once per segment, so a new run (or segment)
        # starts on the main model, and an entry goes when its run's deps do.
        # DECISION-NEEDED: should a chain remember, across runs, that its main model is failing (a circuit breaker)? says the
        # next turn starts on main, so while the brain's Claude route is down (hours, 2026-11-18) every new run and every new segment
        # pays its main model's failure again before its fallback (one 30 s relayed `upstream_error` stream). A breaker
        # is a new mechanism with new parameters (how many failures open it, for how long, per process or shared) and would amend
        # See retry.py's own DECISION-NEEDED on the retry window.
        self._positions: weakref.WeakKeyDictionary[RunDeps, int] = weakref.WeakKeyDictionary()

    @property
    def chain(self) -> tuple[Model, ...]:
        """The role's models, in the order the gateway tries them: the main model, then its fallbacks."""
        return tuple(link.model for link in self._chain)

    @property
    def settings(self) -> ModelSettings | None:
        """None: the governed model holds no settings of its own, as the SDK's `FallbackModel` holds none
        (pydantic_ai 1.107.1 `models/fallback.py:FallbackModel.__init__` L110, `super().__init__()`). The
        SDK merges the agent model's `settings` into the settings of every request of the run
        (`agent/__init__.py:get_model_settings` L1428-1432), and a run's settings win over a model's own in
        its `prepare_request` (`models/anthropic.py` L574-577); with the main model's settings here, a
        fallback would be sent the main model's `max_tokens`, over its own. Each model of the chain keeps
        its own settings (its output limit, its cache key), merged in `_admitted` and by its provider
        model, under the run's."""
        return None

    async def request(
        self,
        messages: list[ModelMessage],
        model_settings: ModelSettings | None,
        model_request_parameters: ModelRequestParameters,
    ) -> ModelResponse:
        # Thinking whose prefix changed is left out of the request, and the response carries its own
        sent = fresh_thinking(messages, model_request_parameters)
        response = await self._request(sent, model_settings, model_request_parameters, _request_purpose(sent))
        if PREFIX_KEY in (response.metadata or {}):   # a repaired attempt's answer, stamped with what it sent (`_attempts`)
            return response
        return with_prefix(response, prefix_stamp(model_request_parameters, sent))

    async def _request(
        self,
        messages: list[ModelMessage],
        model_settings: ModelSettings | None,
        parameters: ModelRequestParameters,
        first: ReservationPurpose,
    ) -> ModelResponse:
        """One request, design section 7.2 steps 1-6: its first attempt admitted as `first`, then each
        retry or switch a new attempt, until a response or a raise."""
        deps = self._run_deps()
        from agentogami.kernel.gateway.judge import current_judge_request
        judge = current_judge_request(self,deps) if self.role=='judge' else None
        start = self._positions.get(deps, 0)
        watch_prefix(deps, self.role, self._chain[start].model.model_name, parameters)  # gap 4 (b): logs only
        response = await self._attempts(
            deps, messages, model_settings, parameters, _Attempt(start, first, failed_here=0),judge
        )
        return await self._continued(deps, messages, model_settings, parameters, response)

    async def _attempts(
        self,
        deps: RunDeps,
        messages: list[ModelMessage],
        model_settings: ModelSettings | None,
        parameters: ModelRequestParameters,
        attempt: _Attempt,
        judge=None,
        *,
        first_part: bool = True,
    ) -> ModelResponse:
        """The request's attempts from `attempt` on, each a request (not a stream), until a response or a raise.
        A stream's cut-off retries are streams (`_stream`, step 5 of the stream path). The response is the provider's, unmarked: the
        cut-answer note is `_continued`'s, once the answer's parts are merged. `first_part` is False for a continuation part: a
        part cut with no answer written is handed back as it is, where the first part's becomes the output-limit note (P87)."""
        failure: Transient | Fatal | None = None   # The provider failure the attempt now being admitted retries, if any
        while True:
            link = self._chain[attempt.index]
            if judge is not None:
                await judge.check(self,deps)
            # The key is resolved at use, before the attempt is admitted (02.49 part 2): a missing key moves the
            # request on to the next link (`_keyed`); one that does not resolve otherwise raises `SecretUnavailable`
            # here, with no reservation and nothing sent, outside the `try` below, so it is not classified or
            # retried. A retry or a switch is a new attempt and resolves again.
            if link.refresh is not None:
                attempt = await self._keyed(deps, attempt)
                link = self._chain[attempt.index]
            # The messages this attempt's model is sent, prepared once: the fit counts the list the send uses
            # (the 02.53 review's F5). A fallback's profile can change them (`_messages_for`).
            prepared = self._messages_for(attempt, messages)
            admitted = await self._retry_admitted(failure, deps, link, prepared,
                                                  _with_output_limit(model_settings, attempt.max_tokens), parameters,
                                                  attempt.purpose)
            if judge is not None:
                judge.attempt_id = admitted.attempt_id
                # Key resolution/admission awaited: recheck immediately before
                # EACH send. A refusal keeps the already committed hold.
                await judge.check(self,deps)
            timing = _Timing(self._progress, self._progress.now(), streamed=False)   # From the send
            try:
                response = await link.model.request(prepared, admitted.settings, parameters)
            except Exception as error:
                actual = _failed_response_cost(error, link.unbilled_errors_source, admitted.bound.currency)
                await self._settle_failed(deps, admitted.attempt_id, error, actual,
                                          settled_zero=_settled_zero_reason(error))
                typed = classify(error, link.model.model_name)
                if typed is None:
                    raise
            else:
                # Shielded: a stop that lands during the settlement's own unit of work goes on, but
                # does not abort the settlement of an attempt that finished, which would leave it held.
                timing.end()
                await asyncio.shield(self._settle(
                    deps, admitted.attempt_id, link.cost(response), response.usage, link.model.model_name, part=attempt.part,
                    timing=timing.record(),
                ))
                if self._answers_for_people() and (refused := _content_filtered(response)) is not None:
                    raise refused   # settled above from its usage (H1-02)
                if not self._cut_off(response):
                    normalized = await self._normalized(deps, messages, response)
                    if attempt.without_signed_thinking:
                        # review 1 finding 6: the repaired attempt sent the history without its signed blocks, and
                        # its answer was written after that prefix, so it carries that one (`request` keeps it)
                        normalized = with_prefix(normalized, prefix_stamp(parameters, without_signed_thinking(messages)))
                    if self.role in {"summarizer", "judge"}:
                        # 04.70: use the FINAL successful local admission, never provider metadata,
                        # reservation ordering or shared mutable state. Copy before ModelGuard keeps JSON.
                        identity = deps.identity
                        normalized = replace(normalized, metadata={**(normalized.metadata or {}),
                            "agentogami_"+self.role+"_attempt": {
                                "attempt_id": admitted.attempt_id, "role": self.role,
                                "client_id": identity.principal.client_id, "tenant_id": identity.principal.tenant_id,
                                "subject_id": identity.principal.subject_id, "run_id": identity.run_id,
                                "segment_id": identity.segment_id, "generation": identity.generation,
                            }})
                    return normalized
                retry = self._after_a_cut_off(link, admitted, attempt, model_settings, response)  # it is dropped
                if retry is None:
                    # P87: no answer could be written (a continuation part: it adds nothing, and `_continued` marks the answer as cut)
                    return _output_limit_note(response, attempt.cut_offs) if first_part else response
                attempt, failure = retry, None   # a cut-off's retry follows an answer the provider billed: no failure
                continue
            # Out of the `except` block: a typed error raised here has no `__context__` (the provider's
            # error, whose message holds the body).
            attempt, failure = await self._after(deps, typed, attempt), typed

    async def _continued(
        self,
        deps: RunDeps,
        messages: list[ModelMessage],
        model_settings: ModelSettings | None,
        parameters: ModelRequestParameters,
        response: ModelResponse,
    ) -> ModelResponse:
        """Step 5b ((b)): an answer cut at its output limit with text is continued, in further requests, until it ends or
        `MAX_ANSWER_PARTS` parts are spent, and the parts are ONE response (`merged_response`; its seams trimmed, its usage the
        sum). Each part is a request of its own: admitted `main` with a fresh attempt ID, fitted, bounded and settled like any, so
        the run's budget and model-request limits count it, and a refusal stops the run as any refusal does. The role's own
        output limit is sent on every part. A part that is itself cut with no answer written (its thinking filled the limit) is
        retried like any such response (step 5) and, when nothing comes, adds nothing. What cannot be continued ends the answer with
        the platform note that it was cut: a repetition loop (`is_repetition_dominated`), a request that would not fit the model's
        window, the parts spent, and a part the run's limits refuse (round-16 review 2: `LimitReached` on a part's admission, its
        budget, model requests or time; a part that falls over to a smaller window is one too): the answer is not lost to a stop that
        comes with its next request anyway. A cancel is not caught. Tool-call cuts and the first part's no-answer cut keep step 5's retry. The roles that do not answer
        a person or a run (the summarizer, the judge) are handed their response as it is."""
        if not self._answers_for_people():
            return response
        parts = [response]
        while len(parts) < MAX_ANSWER_PARTS and self._continues(parts[-1]):
            text = ""
            for part in parts:
                text = join_text(text, text_of(part))
            asking = continuation_messages(messages, text)
            index = self._positions.get(deps, 0)
            if not self._continuation_fits(self._chain[index], asking, parameters, model_settings):
                break
            self._log_continuing(self._chain[index], len(parts) + 1)
            try:
                parts.append(await self._attempts(
                    deps, asking, model_settings, parameters,
                    _Attempt(index, ReservationPurpose.MAIN, failed_here=0, part=len(parts) + 1), first_part=False,
                ))
            except LimitReached as refused:   # a limit or the window (`ContextExhausted` is one); a cancel is not, and goes on
                self._log_refused_part(self._chain[index], len(parts) + 1, refused)
                break
        return _cut_answer_note(merged_response(parts))

    def _continues(self, response: ModelResponse) -> bool:
        """Whether the cut answer `response` is asked for more: cut with text, and not a repetition loop (Hermes's guard, run before the
        nudge: a continuation would only re-enter the loop; the answer then ends with the note, the provider's text kept)."""
        if not _cut_with_text(response):
            return False
        if is_repetition_dominated(text_of(response)):
            logger.warning("an answer cut at its output limit is a repetition loop and is not continued")
            return False
        return True

    def _continuation_fits(
        self, link: ChainLink, asking: list[ModelMessage], parameters: ModelRequestParameters, model_settings: ModelSettings | None
    ) -> bool:
        """Whether the request for the next part fits `link`'s window with its output limit (step 1's rule, `_refuse_what_cannot_fit`,
        asked before the admission so that a long answer ends with the note, where the admission would stop the run)."""
        if link.window is None:
            return True
        merged = merge_model_settings(link.model.settings, model_settings) or {}
        needed = estimate_request_tokens(asking, parameters) + FRAMING_TOKENS + (_output_limit(merged.get("max_tokens")) or 0)
        if needed > link.window:
            logger.warning(
                "an answer cut at its output limit is not continued, the next part would not fit the window: model=%s "
                "estimated_tokens=%d window=%d", link.model.model_name, needed, link.window,
            )
            return False
        return True

    def _log_refused_part(self, link: ChainLink, part: int, refused: LimitReached) -> None:
        """One WARNING when a part of a continued answer is refused (round-16 review 2): the answer ends with the cut note, not the run."""
        logger.warning(
            "an answer cut at its output limit is not continued, part %d was refused (%s): model=%s",
            part, refused.reason.value, link.model.model_name,
        )

    def _log_continuing(self, link: ChainLink, part: int) -> None:
        """One WARNING per continuation, as one per cut-off retry (step 5): the model and the part, never the answer."""
        logger.warning(
            "an answer was cut at its output limit, continuing (part %d of at most %d): model=%s",
            part, MAX_ANSWER_PARTS, link.model.model_name,
        )

    def _answers_for_people(self) -> bool:
        """Whether this role's answer is read as an answer, by a person, a run or a judge: not the summarizer's (its answer
        would become a summary) and not the judge's (it asks again by itself, P19)."""
        return self.role not in {"summarizer", "judge"}

    def _cut_off(self, response: ModelResponse) -> bool:
        """Whether `response` is dropped and the request sent again at a larger output limit (step 5): cut inside a
        tool call, or, for a chat role that answers a person or a run (not the summarizer, whose answer would
        become a summary, nor the judge, which asks again by itself, P19), cut with no answer written (P87)."""
        return _cut_in_a_tool_call(response) or (self._answers_for_people() and _cut_without_an_answer(response))

    def _noting(
        self,
        streamed: StreamedResponse,
        link: ChainLink,
        admitted: _Admitted,
        attempt: _Attempt,
        model_settings: ModelSettings | None,
        note_parts: list[int],
    ) -> Iterator[ModelResponseStreamEvent]:
        """Round-13 review (9): the events that tell the caller's reading the output-limit note, as it would the text of an
        answer, at the end of a stream whose response was cut with no answer written and whose limit cannot grow. Without
        them a viewer of the live run saw an empty reply until the run was stored. The note is the request's answer from
        `_output_limit_note` as before: this only streams it, in a part of the stream's own that `_without_parts` takes out of
        the response again, so the decision is still made on what the provider sent. A request that will be retried streams
        nothing (the retry's response is the answer), and nothing is streamed from a retry's own stream, which the gateway
        reads to its end itself (`_streamed_again`)."""
        response = streamed.get()
        manager = getattr(streamed, "_parts_manager", None)
        if (manager is None or not self._answers_for_people() or not _cut_without_an_answer(response)
                or self._cut_off_cap(link, admitted, attempt, model_settings, response) is not None):
            return
        before = len(manager.get_parts())
        yield from manager.handle_text_delta(vendor_part_id="output_limit_note", content=_note_text(attempt.cut_offs))
        note_parts.extend(range(before, len(manager.get_parts())))

    def _cut_off_cap(
        self,
        link: ChainLink,
        admitted: _Admitted,
        cut: _Attempt,
        model_settings: ModelSettings | None,
        response: ModelResponse,
    ) -> int | None:
        """The output limit of the retry that follows the cut attempt `cut` (`retry.cut_off_retry_cap`), or `None`: no retry
        can be made (the retries are spent, or the limit cannot grow). Decides nothing else and logs nothing, so the stream can
        ask it before its reading ends (`_noting`) and `_after_a_cut_off` again once the attempt is settled."""
        n = cut.cut_offs + 1
        base = _output_limit((merge_model_settings(link.model.settings, model_settings) or {}).get("max_tokens"))
        # Ported from hermes-agent@0a374d167 agent/turn_overflow.py:_clamp_output_cap (L289-296: the output room is
        # the smaller of the provider's and the local one, less 64), with changes: the provider's side is the
        # input it reported for the cut response, where Hermes reads the room an output-cap error names.
        room = None if link.window is None else link.window - max(
            admitted.input_tokens, response.usage.input_tokens + ROOM_MARGIN_TOKENS
        )
        return cut_off_retry_cap(admitted.max_tokens, n, base, limit=link.max_output, room=room)

    def _after_a_cut_off(
        self,
        link: ChainLink,
        admitted: _Admitted,
        cut: _Attempt,
        model_settings: ModelSettings | None,
        response: ModelResponse,
    ) -> _Attempt | None:
        """Design section 7.2 step 5 after the attempt `cut`, admitted as `admitted` on `link`, came back cut at
        its output limit inside a tool call as `response` (02.52b): the next attempt, a `retry` on the same
        model with the boosted `max_tokens`, or `IncompleteToolCall` when the retries are spent or the limit
        cannot grow. P87: a response cut with no answer written (`_cut_without_an_answer`) gets the same retries,
        and when they are spent, or the limit cannot grow, `None`: the caller ends the request with the note. The
        boost's base is the limit this request's first attempt on `link` sent: the model's own
        under the run's (`model_settings`, with no boost). The room is the window less the larger of the
        request's estimate (what the fit counted) and the input the provider reported for `response`, with
        `ROOM_MARGIN_TOKENS`: the anthropic wire's `model_context_window_exceeded` is a `length` stop too
        (pydantic_ai 1.107.1 `models/anthropic.py:_FINISH_REASON_MAP` L87-91), so an estimate below the real
        input must not buy retries that only refill the window."""
        # Ported from hermes-agent@0a374d167 agent/turn_truncation.py:_retry_truncated_tool_call (L400-445: up
        # to 4 retries of the same call with `boosted_output_cap`, "don't append the broken response", L415;
        # exhausted, "refusing to execute incomplete tool arguments", L435), with changes: each retry
        # is a new governed attempt admitted `retry`; the cap is clamped to the window and must grow
        # (`retry.cut_off_retry_cap`); the count is per request, as Hermes resets it after each tool round
        # (agent/turn_tool_round.py L189-190), and the boost is one-shot, as Hermes pops it
        # (agent/chat_completion_helpers.py:_consume_ephemeral_max_output L1403-1408).
        n = cut.cut_offs + 1
        cap = self._cut_off_cap(link, admitted, cut, model_settings, response)
        name = link.model.model_name
        no_answer = not _cut_in_a_tool_call(response)
        if cap is None and no_answer:
            return None
        if cap is None and n > MAX_CUT_OFF_RETRIES:
            raise IncompleteToolCall(
                f"{name!r} stopped at its output limit inside a tool call {n} times, the last at "
                f"{admitted.max_tokens} tokens: none of its calls runs"
            )
        if cap is None:
            raise IncompleteToolCall(
                f"{name!r} stopped at its output limit inside a tool call at {admitted.max_tokens} tokens, which "
                "cannot grow (the model's max_output, or its window): none of its calls runs"
            )
        # One line per retry, as Hermes prints "Truncated tool call detected — retrying API call (n/4)" (L411),
        # with the model and the two limits; never the response or the call's arguments.
        logger.warning(
            "%s was cut at its output limit, retrying (%d/%d): model=%s max_tokens %s -> %d",
            "a reply with no answer written" if no_answer else "a tool call",
            n, MAX_CUT_OFF_RETRIES, name, admitted.max_tokens, cap,
        )
        return cut._replace(purpose=ReservationPurpose.RETRY, cut_offs=n, max_tokens=cap)

    async def _after(self, deps: RunDeps, typed: Transient | Fatal | LimitReached, failed: _Attempt) -> _Attempt:
        """Design section 7.2 step 6 after the attempt `failed` failed with `typed`: the next attempt
        (a retry after its wait, or a switch at once), or `typed` raised."""
        if isinstance(typed, ContextExhausted) and self.role != "main":
            raise LimitReached(LimitReason.CONTEXT)
        # Pattern from hermes-agent@0a374d167 agent/turn_recovery.py (L1884-1921: the classified error picks
        # an eager fallback, `_try_activate_fallback`, or the backoff and a retry of the same model), with
        # changes: each retry and each switch is a new governed attempt; no auth failover
        # (L1923-1936, rejected by P8); no wait past the run's time left; and the position is the run's,
        # where Hermes keeps `_fallback_index` on the agent and restores the primary at each new turn
        # (agent/agent_runtime_helpers.py:restore_primary_runtime L1327).
        if isinstance(typed, Fatal) and typed.thinking_signature and not failed.without_signed_thinking:
            # Ported from hermes-agent@0a374d167 agent/turn_recovery.py:_recover_format_errors (L508-532: once
            # per turn, `thinking_sig_retry_attempted`, the request copy repaired, "canonical messages
            # unchanged") and agent/turn_api_error.py (L132-136: a repaired request `continue`s before the
            # backoff and the retry count), with changes: the retry is a new governed attempt on the same model,
            # admitted `retry`; it drops every signed block, as Hermes's `remember_rejected_thinking` drops
            # every signed block of the rejected request (agent/anthropic_thinking_replay.py L166-191). Not
            # taken: Hermes keeps the rejected blocks' fingerprints for the rest of the session; here a later
            # request replays them again and is repaired again (a carry: it needs per-session state).
            return failed._replace(purpose=ReservationPurpose.RETRY, without_signed_thinking=True)
        if isinstance(typed, Fatal) and typed.kind == "billing":
            # Out of credit on one provider account goes on, at once, to the next model
            # of the chain on another account (a new attempt admitted `fallback`, as any switch); none left, the billing error goes on.
            index = other_account([link.account for link in self._chain], failed.index)
            if index is not None:
                self._positions[deps] = index
                return failed._replace(index=index, purpose=ReservationPurpose.FALLBACK, failed_here=0, max_tokens=None)
        if isinstance(typed, Fatal) and typed.kind == "auth" and not typed.own_key_unavailable and failed.switched_after is not None:
            # A model this request switched to for a passing failure refused the account: that failure ended the request,
            # not the refusal, so the run says "try again". Nothing more is sent (P8). The operator sees the refusal here.
            # The workspace's own key refused (`own_key_unavailable`) is raised as it is: the person can fix that themselves.
            cause = failed.switched_after
            logger.warning(
                "a fallback refused the request after a switch for a passing failure: position=%d of %d model=%s "
                "error=Fatal(%s) status=%s; the request ends with that failure: Transient(%s) status=%s model=%s",
                failed.index + 1, len(self._chain), typed.model_name, typed.kind, typed.status,
                cause.kind, cause.status, cause.model_name,
            )
            raise cause
        if not isinstance(typed, Transient):
            raise typed  # `Fatal` and the context overflow: never retried, never failed over (P8; billing and auth: above)
        failed_here = failed.failed_here + 1
        step = next_step(typed.kind, failed_here, fallback_left=failed.index + 1 < len(self._chain),
                         relayed_upstream=typed.relayed_upstream)
        if step is Step.SWITCH:
            index = failed.index + 1
            self._positions[deps] = index
            # A cut-off retry's boost was the failed model's: the fallback sends its own limit.
            return failed._replace(index=index, purpose=ReservationPurpose.FALLBACK, failed_here=0, max_tokens=None,
                                   switched_after=typed)
        if step is Step.RETRY:
            wait = wait_before_retry(typed.retry_after, failed_here)
            # A wait that would reach the run's time left is not taken: the next admission would be refused
            # past the deadline, so the provider's error goes on now, while it says what failed.
            if wait >= await self._time_left(deps):
                raise typed
            await self._sleep(wait)
            return failed._replace(purpose=ReservationPurpose.RETRY, failed_here=failed_here)
        raise typed

    async def _keyed(self, deps: RunDeps, attempt: _Attempt) -> _Attempt:
        """`attempt`, its link's key resolved (`ChainLink.refresh`), or the next link's: a link whose key is missing
        (`KEY_ABSENT`) and that has a link after it is a failed link of the chain. It is recorded (`_record_keyless`) and the
        request goes on to the next link, admitted `fallback`, as a switch after a failed attempt does; the run stays there, as
        after any switch. The last link's missing key, and a key that does not resolve for any other reason, raise
        `SecretUnavailable`: nothing is admitted for that link and nothing is sent."""
        while True:
            link = self._chain[attempt.index]
            if link.refresh is None:
                return attempt
            try:
                await link.refresh()
                return attempt
            except SecretUnavailable as unavailable:
                if unavailable.kind not in KEY_ABSENT or attempt.index + 1 >= len(self._chain):
                    raise
            await self._record_keyless(deps, link, attempt.purpose)
            attempt = attempt._replace(index=attempt.index + 1, purpose=ReservationPurpose.FALLBACK, failed_here=0,
                                       max_tokens=None)
            self._positions[deps] = attempt.index

    async def _record_keyless(self, deps: RunDeps, link: ChainLink, purpose: ReservationPurpose) -> None:
        """The record of a link skipped for a missing key: an attempt admitted as `purpose` with a bound of 0 (nothing is
        sent, so nothing is held), settled at once at 0 with `settled_zero: key_missing`. The Overview counts it as a failed
        call of that model, and the next link's attempt as a fallback."""
        zero = Cost(amount=0, currency=link.bound(0, None).currency)
        attempt_id, _time_left = await self._admit_retried(deps, zero, purpose, link.model.model_name)
        await asyncio.shield(self._settle(deps, attempt_id, zero, model=link.model.model_name, settled_zero=KEY_MISSING))
        logger.warning("model %s of role %s has no key: attempt %s settled as %s; the request goes on to the next model of the chain",
                       link.model.model_name, self.role, attempt_id, KEY_MISSING)

    def _messages_for(self, attempt: _Attempt, messages: list[ModelMessage]) -> list[ModelMessage]:
        """The messages for `attempt`'s model, the chain's model `attempt.index`. The SDK prepared them for
        the main model (the agent graph calls the agent's model's `prepare_messages`, which `WrapperModel`
        hands to the wrapped one); a fallback has its own profile, so it prepares them again, as the SDK's
        own `FallbackModel` does (pydantic_ai 1.107.1 `models/fallback.py:FallbackModel.request` L228-230).
        After a rejected thinking signature, a copy without the signed thinking (02.57, `_after`)."""
        prepared = messages if attempt.index == 0 else self._chain[attempt.index].model.prepare_messages(messages)
        return without_signed_thinking(prepared) if attempt.without_signed_thinking else prepared

    async def _admitted(
        self,
        deps: RunDeps,
        link: ChainLink,
        messages: list[ModelMessage],
        model_settings: ModelSettings | None,
        parameters: ModelRequestParameters,
        purpose: ReservationPurpose,
    ) -> _Admitted:
        """Design section 7.2 steps 1-2 for `link`'s model, before anything is sent: no model in
        `extra_body`; the fit in `link`'s window and the model's bound, from one estimate of `messages`, the
        messages `link`'s model is sent (`_messages_for`; the caller sends the same list); a fresh attempt
        ID, admitted as `purpose` in its own committed unit; then the settings to send, with the attempt
        header and the bounded timeout (step 3: the read phase capped at the stale read timeout of this
        request's estimate, then every phase at the run's time left). Each retry and each switch comes here again, so a fallback
        is fitted in its own window, with its own output limit. A cut-off retry's boosted `max_tokens` is in
        `model_settings` (`_with_output_limit`), so the fit, the bound and the send read it (step 5)."""
        merged = merge_model_settings(link.model.settings, model_settings) or {}
        _refuse_a_model_in_extra_body(merged)
        input_tokens = estimate_request_tokens(messages, parameters) + FRAMING_TOKENS
        try:
            _refuse_what_cannot_fit(link, input_tokens, merged.get("max_tokens"))
        except ContextExhausted:
            if self.role != "main":
                raise LimitReached(LimitReason.CONTEXT) from None
            raise
        bound = link.bound(input_tokens, model_settings)
        attempt_id, time_left = await self._admit_retried(deps, bound, purpose, link.model.model_name)
        settings = _with_attempt_id(model_settings, merged, attempt_id)
        settings["timeout"] = _bounded_timeout(
            _with_read_cap(merged.get("timeout", link.timeout), _stale_read_s(input_tokens)), time_left
        )
        return _Admitted(attempt_id, bound, settings, input_tokens, _output_limit(merged.get("max_tokens")))

    async def _retry_admitted(self, failure, deps: RunDeps, link: ChainLink, messages: list[ModelMessage],
                              model_settings: ModelSettings | None, parameters: ModelRequestParameters,
                              purpose: ReservationPurpose) -> _Admitted:
        """`_admitted`, and (seen in a live test run): when the attempt retries or fails over after the provider failure
        `failure` (step 6) and the brake refuses its admission for money (`LimitReached(budget)`: the run's allowance has no
        room once the failed attempt's bound stays held), that failure goes on, not the limit: what ended the
        request is the provider, as a stream cut after it opened already ends (`_streamed_again`'s refused retry, round-7
        review). The refused retry holds nothing and nothing more is sent. Still a limit: a first attempt the brake refuses (no
        failure before it), a fallback that does not fit its window (`context`), the run's request count or time, and a stop."""
        try:
            return await self._admitted(deps, link, messages, model_settings, parameters, purpose)
        except LimitReached as refused:
            if failure is None or refused.reason is not LimitReason.BUDGET:
                raise
        raise failure   # outside the `except` block: no `__context__`, as every typed provider error here

    def _run_deps(self) -> RunDeps:
        """The deps of the run whose request the model guard's handler is sending (design section 7.2
        step 2 needs its identity and scope), else `GovernanceBypass`: fail closed."""
        run: RunContext[Any] | None = guarded_run()
        if run is None:
            raise GovernanceBypass(
                f"a model request for {self.model_name!r} with no governed run: it did not come through a model guard"
            )
        if not isinstance(run.deps, RunDeps):
            raise GovernanceBypass(
                f"a model request for {self.model_name!r} with no governed run: the run's deps are "
                f"{type(run.deps).__name__}, not RunDeps"
            )
        return run.deps

    async def _admit_retried(
        self, deps: RunDeps, bound: Cost, purpose: ReservationPurpose, model_name: str
    ) -> tuple[str, float]:
        """`_admit` under a fresh attempt ID, run again as a whole when its unit meets a busy lock: the attempt ID
        admitted and the run's time left.

        Root decision 2026-10-22, see D-row. The admission unit takes the
        policy and task-controls locks (the host's admission guard: `TaskControls.admission_guard`, `current_revision`),
        bounded by 's 2 s; a refusal (`LockBusy`, or a statement's 55P03: `state.advisory.busy`) rolled the unit
        back before COMMIT, so nothing of that attempt exists (I7) and the whole admission runs again under a NEW
        attempt ID (design section 7.2 step 6: each try a new attempt with its own admission). At most `BUSY_RETRIES`
        (REFERENCE-PARAMETERS "retries / provider", OBSERVED hermes: 3, backoff 2.0 s x2.0, jitter uniform(0, 0.5
        delay)); never while the run's stop signal is set, and never a wait that reaches the run's time left. Past
        them `StateUnavailable(commit_unknown=False)`: the run is interrupted and the scanner recovers it, never a raw
        store error that fails it. A stop signal set before or during the wait ends the request with that stop's own
        outcome (`_stopped`: Cancelled or LimitReached, re-look M-3), as every other admission of a stopping run does.
        A cancel of the run's task ends the wait at once."""
        retry = 0
        while True:
            attempt_id = uuid4().hex
            try:
                return attempt_id, await self._admit(deps, attempt_id, bound, purpose, model_name)
            except Exception as error:
                if not busy(error):
                    raise
                if deps.stop.is_set():
                    raise _stopped(deps) from error
                retry += 1
                wait = busy_retry_delay(retry)
                if retry > BUSY_RETRIES or wait >= await self._time_left(deps):
                    raise StateUnavailable(commit_unknown=False) from error
            logger.info("model admission busy for run %s; admitting again in %.1fs (retry %d of %d)",
                        deps.identity.run_id, wait, retry, BUSY_RETRIES)
            await self._sleep(wait)
            if deps.stop.is_set():
                raise _stopped(deps)

    async def _admit(
        self, deps: RunDeps, attempt_id: str, bound: Cost, purpose: ReservationPurpose, model_name: str
    ) -> float:
        """Design section 7.2 step 2 in its own unit of work, committed before the send; the run's time
        left, read in the same unit after the admission."""
        
        # (L524-576): lock the run, insert the attempt with a fresh `uuid4().hex`, commit, and only then
        # call the provider. Changes: the run lock, the counters, the cost rule and the insert are
        # budget's `admit` (02.60), against the scope keys `scope_keys` names for the run (02.61).
        identity = deps.identity
        # Asked again for every attempt and never kept (not on the model, not per run): a day row is the UTC
        # day of the admission, so a run that spans midnight must charge today's rows.
        scopes = self._budget.scope_keys(identity)
        time_left_s = 0.0
        async with self._units(_scope(deps)) as uow:
            decision = await self._budget.admit(
                uow,
                attempt_id,
                scopes,
                bound,
                purpose,
                fence=RunFence(run_id=identity.run_id, generation=identity.generation),
                segment_id=identity.segment_id,
                role=self.role,
                model=model_name,
            )
            if not isinstance(decision, Refused):
                time_left_s = (await self._budget.remaining(uow, identity.run_id)).time_left_s
        if isinstance(decision, Refused):
            raise decision.stop()
        return time_left_s

    async def _time_left(self, deps: RunDeps) -> float:
        """The run's time left now (`Budget.remaining`, a plain read in a unit of its own)."""
        async with self._units(_scope(deps)) as uow:
            return (await self._budget.remaining(uow, deps.identity.run_id)).time_left_s

    async def _settle(
        self, deps: RunDeps, attempt_id: str, actual: Cost | None, usage: RequestUsage | None = None,
        model: str | None = None, settled_zero: str | None = None, part: int = 1, timing: Mapping[str, int] | None = None,
    ) -> None:
        """Design section 7.2 step 5 in a new unit of work, which settles and does nothing after. With the response's
        `usage` (a known cost), the settlement records its token buckets, cache reads and writes included, and once
        it has committed one line logs them for `model` (cache audit gap 4 (a): `cache_metrics.py`), naming `part`, the attempt's
        place in a continued answer ((b), round-16 review 6). `timing` is the attempt's times (`_Timing.record`), recorded
        on the settlement beside its usage."""
        measured = None
        if usage is not None and actual is not None:
            try:  # measurement never fails a settlement: without the counts, the cost still settles
                measured = settlement_usage(usage)
            except Exception as error:  # noqa: BLE001
                logger.warning("cache counts skipped for attempt %s: %s", attempt_id, type(error).__name__)
        async with self._units(_scope(deps)) as uow:
            extra: dict[str, Any] = {} if not timing else {"timing": timing}   # The times, when measured
            if actual is None:
                # Every `_settle` is the attempt's one settle call (each retry or switch is an attempt of its own), so a
                # usage it does not know is its last word: the budget records the hold as final (`attempt.unsettled`)
                extra["final"] = True
            if settled_zero is None:
                await self._budget.settle(uow, attempt_id, actual, usage=measured, **extra)
            else:   # Why this attempt settled at 0, recorded on its settlement
                await self._budget.settle(uow, attempt_id, actual, usage=measured, settled_zero=settled_zero, **extra)
        if measured is not None and usage is not None:
            log_settled(deps, attempt_id, self.role, model or self.model_name, usage, part)

    async def _normalized(self, deps: RunDeps, messages: list[ModelMessage], response: ModelResponse) -> ModelResponse:
        """Design section 7.2 step 4 for a response: its tool calls carry IDs that are unique within the
        logical run. The same response when every ID is fine; otherwise a copy with the renamed calls (the
        provider model's own response is never changed in place: a fake may hand the same object twice)."""
        calls = response.tool_calls
        if not calls:
            return response
        ids = await self._call_ids(deps, messages, calls)
        if ids == [call.tool_call_id for call in calls]:
            return response
        renamed = iter(ids)
        return replace(
            response,
            parts=[
                replace(part, tool_call_id=next(renamed)) if isinstance(part, ToolCallPart) else part
                for part in response.parts
            ],
        )

    async def _call_ids(self, deps: RunDeps, messages: list[ModelMessage], calls: list[ToolCallPart]) -> list[str]:
        """The ID each of a response's tool calls gets (`call_ids.normalize_call_ids`), given the IDs the
        run's index holds (every segment's, since the index is the run's) and the IDs of the calls the
        request's history replays (a session's earlier runs are in it, and are not in this run's index).
        One read in a unit of work of its own, in the caller's scope, through the repository; none for a
        response with no tool call (the callers return before it). The write is runtime's, at the
        frontier, with these IDs. An unreachable store raises `StateUnavailable` (I12): the response is not
        handed on with IDs nobody checked."""
        async with self._units(_scope(deps)) as uow:
            used = await ToolCallIndexRepository(uow.session, uow.scope).taken(
                deps.identity.run_id, candidate_ids(calls)
            )
        replayed = {
            call.tool_call_id for message in messages if isinstance(message, ModelResponse) for call in message.tool_calls
        }
        return normalize_call_ids(calls, used | replayed)

    async def _settle_failed(
        self, deps: RunDeps, attempt_id: str, error: Exception, actual: Cost | None,
        usage: RequestUsage | None = None, model: str | None = None, settled_zero: str | None = None,
    ) -> None:
        """After an exception, settle `actual`: what `_failed_response_cost` says for a request
        (`None`, so the whole hold stays, unless the provider verifiably does not bill the error it
        answered with), and for a stream cut while streaming `None` (or its final usage, had it
        finished). Settling `None` writes nothing, so if a settlement fails the hold stays all the same;
        the error goes on unchanged, and the failed settlement is logged (not noted on the error with
        `add_note`, which Python 3.10, the CI's, lacks)."""
        try:
            await self._settle(deps, attempt_id, actual, usage, model, settled_zero=settled_zero)
        except Exception as failed:
            logger.warning(
                "settling attempt %s after %s failed too, and its hold stays: %s",
                attempt_id,
                type(error).__name__,
                type(failed).__name__,
            )

    async def count_tokens(
        self,
        messages: list[ModelMessage],
        model_settings: ModelSettings | None,
        model_request_parameters: ModelRequestParameters,
    ) -> RequestUsage:
        raise GovernanceBypass(
            f"count_tokens would reach {self.model_name!r} outside admission; the gateway counts no tokens "
            "through the provider (UsageLimits.count_tokens_before_request is not used)"
        )

    async def compact_messages(
        self,
        request_context: ModelRequestContext,
        *,
        instructions: str | None = None,
    ) -> ModelResponse:
        raise GovernanceBypass(f"compact_messages would reach {self.model_name!r} outside admission")

    @asynccontextmanager
    async def request_stream(
        self,
        messages: list[ModelMessage],
        model_settings: ModelSettings | None,
        model_request_parameters: ModelRequestParameters,
        run_context: RunContext[Any] | None = None,
    ) -> AsyncGenerator[StreamedResponse]:
        """Design section 7.2 for a stream (see the module docstring): admitted before the stream opens,
        retried or switched only before it opened, settled once after its context ends (or when a
        finished stream is cancelled), from the final usage only when the stream finished. A
        `StreamedRunResult.cancel()` after completion stays held: the SDK then reports the stream as
        interrupted."""
        # As `request`; the stream's `get()` answers with the stamped response (`_answer`)
        sent = fresh_thinking(messages, model_request_parameters)
        async with self._stream(
            sent, model_settings, model_request_parameters, run_context, _request_purpose(sent)
        ) as streamed:
            # a repaired attempt's stream was written after the history without its signed blocks (`_stream`)
            _stamp_stream(streamed, prefix_stamp(model_request_parameters, getattr(streamed, "_agentogami_sent", sent)))
            yield streamed

    @asynccontextmanager
    async def _stream(
        self,
        messages: list[ModelMessage],
        model_settings: ModelSettings | None,
        parameters: ModelRequestParameters,
        run_context: RunContext[Any] | None,
        first: ReservationPurpose | _Attempt,
        *,
        whole: bool = True,
        deps: RunDeps | None = None,
    ) -> AsyncGenerator[StreamedResponse]:
        """The stream path from its first attempt, admitted as `first`, or from the attempt `first` (a cut-off
        retry: step 5 of the stream path). `whole` is False for a continuation part of an answer ((b), `continuing` below): the
        part is the answer's own request, read by the first stream's reading, and neither continues nor marks the answer; the
        answer's note, and the output-limit note of a reply cut with no answer written, are the whole answer's. `deps` is the run the
        caller already found (a continuation part is read in the caller's task, where the model guard's run is not set)."""
        
        # attempt is recorded before `node.stream` opens (`on_model_request_started`, L1755-1757) and
        # completed in a `finally` once the stream ends, on every exit (L1813-1835). Changes: the
        # settlement is the final usage only when the stream finished; a cut, dropped or abandoned
        # stream settles `None`, and a cancelled one that did not finish settles nothing, so its whole
        # bound stays held, where reference records the usage seen so far; and it is the gateway's,
        # around the provider's stream, not the runner's. reference fails over only before progress, as here.
        if self.role == "judge":
            raise GovernanceBypass("judge requests do not support streaming")
        if deps is None:
            deps = self._run_deps()
        attempt = first if isinstance(first, _Attempt) else _Attempt(self._positions.get(deps, 0), first, failed_here=0)
        if not isinstance(first, _Attempt):  # gap 4 (b), once per request: a cut-off retry is the same request
            watch_prefix(deps, self.role, self._chain[attempt.index].model.model_name, parameters)
        failure: Transient | Fatal | None = None   # The provider failure the attempt now being admitted retries, if any
        while True:
            link = self._chain[attempt.index]
            if link.refresh is not None:  # the key is resolved at use, before admission, as in `_request`
                attempt = await self._keyed(deps, attempt)
                link = self._chain[attempt.index]
            prepared = self._messages_for(attempt, messages)  # once: the fit and the send count one list
            admitted = await self._retry_admitted(failure, deps, link, prepared,
                                                  _with_output_limit(model_settings, attempt.max_tokens), parameters,
                                                  attempt.purpose)
            # The provider's stream is entered on a stack so the loop can retry an attempt whose stream
            # failed to open, as the SDK's `FallbackModel.request_stream` does (pydantic_ai 1.107.1
            # `models/fallback.py` L248-273: an `AsyncExitStack` per model, L259, entered at L263); a
            # stream that opened is left on its stack below.
            stack = AsyncExitStack()
            timing = _Timing(self._progress, self._progress.now())   # From the send, read in `_ending_at_a_cut`
            try:
                streamed = await self._opened(
                    stack, link.model.request_stream(prepared, admitted.settings, parameters, run_context),
                    _progress_window_s(admitted),
                )
            except Exception as error:  # the stream did not open: 02.64's rule, as for `request`
                actual = _failed_response_cost(error, link.unbilled_errors_source, admitted.bound.currency)
                await self._settle_failed(deps, admitted.attempt_id, error, actual,
                                          settled_zero=_settled_zero_reason(error))
                logger.warning(   # The class, and an in-band error's plain code; never a message or a body
                    "a model stream failed to open: model=%s attempt=%s error=%s",
                    link.model.model_name, admitted.attempt_id, _described(error),
                )
                typed = classify(error, link.model.model_name)
                if typed is None:
                    raise
            else:
                break
            attempt, failure = await self._after(deps, typed, attempt), typed
        note_parts: list[int] = []   # the parts `_noting` put in the stream for the output-limit note (round-13 review, 9)
        settled = _Settled()         # whether `continuing` already settled this attempt (the first part of a continued answer)

        async def continuing() -> AsyncIterator[ModelResponseStreamEvent]:
            """(b), the stream's step 5b: once this stream's provider events ended whole and its answer is cut with text, the
            answer is asked for again, here in the caller's reading, so that the continued text reaches the live viewers as deltas
            of the same text part, seam trimmed (`SeamTrim`). This first part is settled first (its hold would count against the
            next part's admission); each further part is a stream of its own (`whole=False`: admitted `main`, fitted, bounded,
            its own retries and settlement, read to its end here), up to `MAX_ANSWER_PARTS` in all, and a part the run's limits refuse
            ends the answer with the note (`_continued`, round-16 review 2). Then `streamed.get` answers the SDK
            with the merged response (`merged_response`: from each part's FINAL response, so a part the gateway retried counts as its
            retry), the way `_streamed_again` answers with a retry's. An error or a refusal raised here (a budget or limit stop
            on a part's admission) reaches the caller as any model error does; the first part stays settled."""
            parts = [streamed.get()]
            manager = getattr(streamed, "_parts_manager", None)
            if manager is None or not self._continues(parts[-1]):
                return
            await asyncio.shield(self._settle(
                deps, admitted.attempt_id, _finished_cost(streamed, link.cost, whole=True), parts[0].usage, link.model.model_name,
                part=attempt.part, timing=timing.record(),
            ))
            settled.done = True
            text = text_of(parts[0])
            while len(parts) < MAX_ANSWER_PARTS and self._continues(parts[-1]):
                asking = continuation_messages(messages, text)
                position = self._positions.get(deps, 0)
                if not self._continuation_fits(self._chain[position], asking, parameters, model_settings):
                    break
                self._log_continuing(self._chain[position], len(parts) + 1)
                trim = SeamTrim(text)
                shown_part = ""   # the part's text the viewers were shown, trimmed: the deltas this part's reading gave
                try:
                    async with self._stream(
                        asking, model_settings, parameters, run_context,
                        _Attempt(position, ReservationPurpose.MAIN, failed_here=0, part=len(parts) + 1), whole=False, deps=deps,
                    ) as again:
                        async for event in again:
                            piece = _text_delta(event)
                            shown = trim.feed(piece) if piece else ""
                            if shown:
                                shown_part += shown
                                for shown_event in manager.handle_text_delta(vendor_part_id=None, content=shown):
                                    yield shown_event
                        shown = trim.finish()
                        if shown:
                            shown_part += shown
                            for shown_event in manager.handle_text_delta(vendor_part_id=None, content=shown):
                                yield shown_event
                except LimitReached as refused:   # as `_continued`: the answer ends with the note, the run is not stopped here
                    self._log_refused_part(self._chain[position], len(parts) + 1, refused)
                    break
                parts.append(again.get())
                joined = join_text(text, text_of(parts[-1]))
                # A part the gateway sent again (it wrote nothing, or the transport cut it) is its retry's text, which its reading
                # may not have shown, or not all of: what the stored answer holds and the viewers were not shown goes out as a delta
                # (round-16 review 1). A cut attempt whose text the retry did not repeat leaves the preview as it was: the stored answer
                # replaces the preview.
                stored = joined[len(text):]
                if len(stored) > len(shown_part) and stored.startswith(shown_part):
                    for shown_event in manager.handle_text_delta(vendor_part_id=None, content=stored[len(shown_part):]):
                        yield shown_event
                text = joined
            if len(parts) > 1:
                whole_answer = merged_response(parts)
                _answer(streamed, whole_answer)

        cut = _ending_at_a_cut(  # P42 / before the caller reads, so `__aiter__` finds it
            streamed,
            (lambda: self._noting(streamed, link, admitted, attempt, model_settings, note_parts)) if whole else None,
            continuing if whole and self._answers_for_people() else None,
            link.model.model_name,
            progress=_Progress(self._progress, _progress_window_s(admitted)),
            timing=timing,
        )
        if attempt.without_signed_thinking:   # review 1 finding 6: what this attempt sent, for its stamp
            streamed._agentogami_sent = without_signed_thinking(messages)  # type: ignore[attr-defined]
        try:
            async with stack:
                yield streamed
        except asyncio.CancelledError:
            # 's normal stop path: the cancel goes on, and it settles nothing for a stream that did
            # not finish, whose cost nobody knows. A stream that did (read to its end, the context not
            # yet left) is known, and is settled all the same, shielded from the stop that is already
            # on its way (a second cancel must not abort the settlement). At most one settle runs. If the
            # settlement fails, the hold stays and the cancel still goes on, not the store's error: a stop
            # stays a stop. The failure is logged with its class, never its text.
            if not settled.done and (actual := _finished_cost(streamed, link.cost)) is not None:
                try:
                    await asyncio.shield(self._settle(
                        deps, admitted.attempt_id, actual, streamed.get().usage, link.model.model_name, part=attempt.part,
                        timing=timing.record(),
                    ))
                except Exception as failed:
                    logger.warning(
                        "settling attempt %s after the stop failed, and its hold stays: %s",
                        admitted.attempt_id,
                        type(failed).__name__,
                    )
            raise
        except Exception as error:
            # The caller failed (any error but a transport cut, which `_ending_at_a_cut` turns into a retry, P42): the
            # final usage counts only if it came, and the error goes on unchanged. (Not again for the first part of a continued
            # answer that `continuing` already settled: its error is a later part's refusal, whose own attempt has its own fate.)
            if not settled.done:
                await self._settle_failed(
                    deps, admitted.attempt_id, error, _finished_cost(streamed, link.cost), streamed.get().usage,
                    link.model.model_name,
                )
            raise
        if cut.error is None and _ended_with_no_finish_reason(streamed):
            # H1-03: a body that just ended (no closing events, no finish reason, no error) is a drop, not a completion; the SDK
            # takes it for a finished stream, and it was handed on as the run's answer with the cut text, unmarked. Pattern from
            # hermes-agent@0a374d167 agent/chat_completion_helpers.py:_finish_chat_stream (L3415-3455: "a stream ending with no
            # finish_reason is a drop, not a completion", whose stub the loop retries or continues), with changes: it is the
            # transport cut's own case (the retry below, read inside the gateway), so its last drop fails the run with the
            # same error class as a cut, where Hermes ends the turn with a length-tagged stub of the partial text.
            cut.error = httpx.RemoteProtocolError("peer closed connection without a finish reason")
        if cut.error is not None:
            # P42 / the transport cut the stream after it opened, or the provider sent a transient error event inside it
            #, and the caller's reading ended as at a drop (`_ending_at_a_cut`). The attempt keeps its hold: no response
            # says what was billed, whatever usage `message_start` reported, unless the error is an event the
            # provider's recorded source says it does not bill and no usage was reported before it (`_failed_response_cost`,
            # C2-02). Pattern from hermes-agent@0a374d167
            # agent/chat_completion_helpers.py:_StreamingCall._handle_stream_error (L3683-3774: a ReadTimeout,
            # ConnectTimeout, PoolTimeout, ConnectError, ReadError or RemoteProtocolError is `_is_transient`, L3693-3703),
            # `_retry_after_drop` (L3616-3634: the drop is warned about, the request-local client closed, a backoff taken,
            # then the stream reopened) and `_call` (L3851-3886, `HERMES_STREAM_RETRIES`, 2), with changes: Hermes retries
            # after visible text only when a tool call was in flight (L3731-3750; otherwise "Streaming failed after
            # partial delivery, not retrying", L3737), because its retry would show a second preamble; ours is read to its
            # end here and the caller never sees it, so there is nothing to duplicate; and the retry is step 6's rule
            # (`_after`: 's attempts, wait and fallback, bounded by the run's time left), not Hermes's own count and
            # `jittered_backoff(n, 1.0, 4.0)`.
            await self._settle_failed(
                deps, admitted.attempt_id, cut.error,
                _failed_response_cost(
                    cut.error, link.unbilled_errors_source, admitted.bound.currency, streamed.get().usage
                ),
                streamed.get().usage, link.model.model_name,
            )
            logger.warning(
                "a model stream was cut after it opened (P42): model=%s attempt=%s error=%s",
                link.model.model_name, admitted.attempt_id, _described(cut.error),  # never the body (a plain code)
            )
            typed = classify(cut.error, link.model.model_name)
            gave_up = typed is None
            if typed is not None:
                try:
                    retry = await self._after(deps, typed, attempt)
                except Transient:  # the attempts are spent, or the wait would reach the run's time left
                    gave_up = True
                else:
                    try:
                        await self._streamed_again(
                            streamed, messages, model_settings, parameters, run_context, retry, whole=whole, deps=deps
                        )
                    except (LimitReached, Transient):
                        # The retry's admission was refused (budget, time, fit), or it failed to open until 's
                        # attempts or the run's time left ran out (`_after` raises its `Transient`): not a new failure
                        # of the run, the cut's own error goes on (round-7 review).
                        gave_up = True
            if gave_up:
                # The cut's own error, outside every `except` block (no `__context__`), so the run fails as before
                # this retry existed: `hosts/quality_evidence.py:transport_failure` reads the class name of httpx's
                # error, which the P25 case rerun depends on. a cut the gateway typed `Transient` carries that class's
                # reason on it (runtime reads `run_failure_reason` by name), so the run's `run.failed` says the provider failed
                # for a while, whatever the cut's own class is (the live case: `ModelAPIError` from a relayed error event).
                if isinstance(typed, Transient):
                    cut.error.run_failure_reason = typed.run_failure_reason  # type: ignore[attr-defined]
                raise cut.error
            return
        # Here the context ended without an error, finished or abandoned. Shielded, so that a stop that
        # lands during the settlement's own unit of work does not leave a finished attempt held. (The first part of a continued
        # answer was settled by `continuing`, before the next part was admitted.)
        if not settled.done:
            await asyncio.shield(self._settle(
                deps, admitted.attempt_id, _finished_cost(streamed, link.cost), streamed.get().usage, link.model.model_name,
                part=attempt.part, timing=timing.record(),
            ))
        final = _without_parts(streamed.get(), note_parts)   # what the provider sent, not the note `_noting` streamed for it
        if self._answers_for_people() and (refused := _content_filtered(final)) is not None:
            raise refused   # settled above from its usage; outside every `except` block, so the run fails as a refusal
        if self._cut_off(final):
            # Step 5: the cut response is dropped and the request is sent again as a stream, as Hermes
            # streams its retries (hermes-agent@0a374d167 agent/turn_truncation.py:_retry_truncated_tool_call
            # L400-445: its `continue`, L415, goes back to the same call, streamed when the first one was,
            # agent/turn_api_call.py:_perform_api_call L87-98, `_should_stream`), from the attempt `_after_a_cut_off`
            # names: its admission, a further cut-off (this same branch, one level down, with the request's count),
            # its retries and switches before it opens, its settlement and 02.54's rename are that stream's own. A
            # request that is not streamed would be read under one timeout for the whole answer (`_bounded_timeout`
            # always sends one), which a large boost outlives. The retry's stream is read to its end here, so none
            # of its events reaches the caller, whose own reading has ended (the SDK resumes this context only
            # after the caller left the stream, `_agent_graph.py:ModelRequestNode.stream` L634-639).
            retry = self._after_a_cut_off(link, admitted, attempt, model_settings, final)
            if retry is None:
                # P87: no answer could be written. The SDK takes the node's response from `get()` once the context
                # ends (see `_streamed_again`), so the note is the request's answer, as a retry's response would be.
                # (A continuation part adds nothing here: the whole answer is marked as cut instead.)
                if whole:
                    note = _output_limit_note(final, attempt.cut_offs)
                    _answer(streamed, note)
                return
            await self._streamed_again(
                streamed, messages, model_settings, parameters, run_context, retry, whole=whole, deps=deps
            )
            return
        if whole and self._answers_for_people() and _cut_with_text(final):
            # The answer was cut with text: handed on, but with the note (the SDK takes the node's response from `get()`)
            noted = _cut_answer_note(final)
            _answer(streamed, noted)
            return
        # Step 4 on the final response only. The SDK takes that response from this same object once the
        # context ends (`_agent_graph.py:_streaming_handler`, `response = sr.get()`, L646-661), so the
        # parts' IDs are renamed in place: `get()` returns the stream's own part objects. The part events
        # emitted while streaming carried the provider's IDs and keep them: a viewer's delta may show an
        # ID that the durable history, the checkpoint and dispatch see renamed.
        calls = final.tool_calls
        if calls:
            for call, call_id in zip(calls, await self._call_ids(deps, messages, calls), strict=True):
                call.tool_call_id = call_id

    async def _opened(
        self, stack: AsyncExitStack, opening: Any, window_s: float
    ) -> StreamedResponse:
        """The provider's stream `opening`, entered on `stack`, under 's progress rule from the open on. The SDK
        reads the stream's first event while it opens it (pydantic_ai 1.107.1 `models/anthropic.py:_process_streamed_response`
        L978-984, `models/openai.py` L1186-1192: the peek), so the open is the wait for the first event: it is bounded by the
        attempt's read window (`_progress_window_s`, 's stale read of the request's size), on the stream's own progress
        clock (`ProgressClock.within`, the clock `_progressing` reads after the open). A 200 that sends only keep-alive comments
        before its first event restarts the transport's read timeout with each one; here it is cut when the window ends, and
        the open fails with httpx's `ReadTimeout`, the stale read's own error, which the open's rule handles as the stale read
        it is (the hold stays, `classify` types it `Transient(timeout)`, `_after` retries or switches). The window also bounds
        the wait for the response's headers, which the read timeout already bounded with the same value."""
        try:
            return cast(StreamedResponse, await self._progress.within(stack.enter_async_context(opening), window_s))
        except NoProgress:
            raise httpx.ReadTimeout(f"no stream event from the provider in {window_s:.0f}s") from None

    async def _streamed_again(
        self,
        streamed: StreamedResponse,
        messages: list[ModelMessage],
        model_settings: ModelSettings | None,
        parameters: ModelRequestParameters,
        run_context: RunContext[Any] | None,
        retry: _Attempt,
        *,
        whole: bool = True,
        deps: RunDeps | None = None,
    ) -> None:
        """Step 5 of the stream path, shared by the cut-off retry and the retry of a stream the transport cut
        (P42): the request is sent again from the attempt `retry` as a stream and read to its end here, so none
        of its events reaches the caller, whose own reading has ended (the SDK resumes this context only after the
        caller left the stream, `_agent_graph.py:ModelRequestNode.stream` L634-639), and `streamed` answers the SDK's
        `get()` with the retry's whole response. Refused or exhausted, the retry's context ends with its error."""
        async with self._stream(messages, model_settings, parameters, run_context, retry, whole=whole, deps=deps) as again:
            async for _event in again:
                pass
        # The SDK takes the node's response from this object once the context ends, `response = sr.get()` in
        # `ModelRequestNode.stream`'s `_streaming_handler` (pydantic_ai 1.107.1 `_agent_graph.py` L660; pinned
        # in tests/contracts/test_sdk_pins.py, "A.1 gateway stream (02.52b)"), so the object's own `get`
        # answers the retry's whole response, the same object each time (dispatch's G11 compares it with the
        # one the model guard kept). If the SDK stopped calling `get()` there, the cut response would reach the
        # history: the stream cases of tests/kernel/gateway/test_retry_fallback.py:test_cut_off_tool_call_is_
        # retried_with_a_doubled_limit and tests/kernel/runtime/test_runtime_execute.py:test_a_streamed_tool_
        # call_cut_at_its_output_limit_runs_once_from_its_retry fail, and so do the transport cut's
        # (test_retry_fallback.py:test_a_stream_stalled_after_it_opened_is_retried and
        # test_a_stream_cut_after_a_delta_is_retried_and_only_the_retry_is_stored). `again.get` is itself a
        # stand-in when the retry was retried in turn.
        whole = again.get()
        _answer(streamed, whole)


def _answer(streamed: StreamedResponse, response: ModelResponse) -> None:
    """`streamed.get()` answers `response` from now on, the same object every time (dispatch's G11 compares it with the one
    the model guard kept), stamped with the stream's prefix digest when it carries one (`_stamp_stream`)."""
    stamp = getattr(streamed, "_agentogami_prefix", None)
    final = response if stamp is None else with_prefix(response, stamp)
    streamed.get = lambda: final  # type: ignore[method-assign]


def _stamp_stream(streamed: StreamedResponse, stamp: str) -> None:
    """The request's stream answers `get()` with its response stamped with `stamp` (`thinking.with_prefix`): the
    stream's own response, or the one a later `_answer` sets (a retry's, a continued answer, a note). Each call stamps the
    same parts again, so the JSON the model guard kept stays the JSON dispatch compares."""
    streamed._agentogami_prefix = stamp  # type: ignore[attr-defined]
    own = streamed.get
    streamed.get = lambda: with_prefix(own(), stamp)  # type: ignore[method-assign]


class _Attempt(NamedTuple):
    """Where the next attempt goes: the chain's model `index`, the reservation's `purpose`, how many
    attempts of this request already failed on that model (`failed_here`), and whether a provider rejected a
    thinking signature earlier in this request, so the attempt sends no signed thinking
    (`without_signed_thinking`, 02.57; it stays for every later attempt of the request). `cut_offs` counts the
    request's responses cut at their output limit inside a tool call, apart from `failed_here`, and
    `max_tokens` is the boosted limit the attempt sends after one (02.52b, `None`: the normal limit, and
    again after a switch, since a fallback sends its own). `part` is the attempt's place in a continued answer ((b); 1 for an
    answer's first request): the settlement's log line names it. `switched_after` is the `Transient` that made this request
    switch to a later model of the chain, the latest one, `None` while the request has not switched for one: a refused account
    there ends the request with it (`_after`)."""

    index: int
    purpose: ReservationPurpose
    failed_here: int
    without_signed_thinking: bool = False
    cut_offs: int = 0
    max_tokens: int | None = None
    part: int = 1
    switched_after: Transient | None = None


class _Admitted(NamedTuple):
    """An admitted attempt: the attempt ID, the bound held, the settings to send, the request's estimate with its
    framing (`input_tokens`, what the fit counted) and the output limit it sends (`max_tokens`, `None` when it
    sends none)."""

    attempt_id: str
    bound: Cost
    settings: ModelSettings
    input_tokens: int
    max_tokens: int | None


@dataclass
class _Settled:
    """Whether `_stream`'s `continuing` already settled the stream's own attempt (the first part of a continued answer, settled
    before the next part is admitted): the context's own settlements then skip it ((b))."""

    done: bool = False


def _text_delta(event: ModelResponseStreamEvent) -> str:
    """The answer text an event of a stream carries: a text part's start, or a text delta; nothing for any other event."""
    if isinstance(event, PartStartEvent) and isinstance(event.part, TextPart):
        return event.part.content
    if isinstance(event, PartDeltaEvent) and isinstance(event.delta, TextPartDelta):
        return event.delta.content_delta
    return ""


@dataclass
class _Cut:
    """What `_ending_at_a_cut` saw while the caller read a stream: `error` is the error that cut it (a transport error, or
    a transient error event inside the stream: P42), `None` while the stream was not cut."""

    error: Exception | None = None


@dataclass(frozen=True)
class _Progress:
    """A stream's progress rule: its clock and its window, the attempt's read window (`_progress_window_s`)."""

    clock: ProgressClock
    window_s: float


@dataclass
class _Timing:
    """How long a person waited on one attempt, on the gateway's progress clock (`ProgressClock`; seconds), from `sent`,
    the moment the attempt's request goes to the provider. pilot_client's lesson: a
    provider's default thinking wrote ~1,000 hidden tokens before each answer, and only the time to the first word showed it.

    A stream notes its first event of any kind (`first_event`: a thinking part's start counts) and its first word (`first_word`:
    the first text or tool call a person would see, `_is_word`; never thinking, an empty delta or a ping, which the SDK clients
    drop below pydantic_ai's events), and the end of the provider's events (`ended`). A request that is not streamed has only
    its end. `record()` is what the settlement carries, in whole milliseconds."""

    clock: ProgressClock
    sent: float
    streamed: bool = True
    first_event: float | None = None
    first_word: float | None = None
    ended: float | None = None

    def saw(self, event: ModelResponseStreamEvent) -> None:
        if self.first_word is not None:
            return
        now = self.clock.now()
        if self.first_event is None:
            self.first_event = now
        if _is_word(event):
            self.first_word = now

    def end(self) -> None:
        if self.ended is None:
            self.ended = self.clock.now()

    def record(self) -> dict[str, int]:
        """`total_ms`, and for a stream `first_event_ms` and `first_word_ms` when they came. Never raises: a measurement does
        not fail a settlement (a clock that went back reads 0)."""
        try:
            def ms(at: float) -> int:
                return max(int(round((at - self.sent) * 1000)), 0)
            times = {"total_ms": ms(self.ended if self.ended is not None else self.clock.now())}
            if self.streamed and self.first_event is not None:
                times["first_event_ms"] = ms(self.first_event)
            if self.streamed and self.first_word is not None:
                times["first_word_ms"] = ms(self.first_word)
            return times
        except Exception as error:  # noqa: BLE001
            logger.warning("timing skipped for this attempt: %s", type(error).__name__)
            return {}


def _is_word(event: ModelResponseStreamEvent) -> bool:
    """Whether a stream event carries what a person would see: a text part that starts with text, or a delta of
    text; a tool call's start, or a delta of its name or arguments. Thinking is not, nor an empty delta."""
    if isinstance(event, PartStartEvent):
        part = event.part
        return (isinstance(part, TextPart) and bool(part.content)) or isinstance(part, ToolCallPart)
    if isinstance(event, PartDeltaEvent):
        delta = event.delta
        if isinstance(delta, TextPartDelta):
            return bool(delta.content_delta)
        if isinstance(delta, ToolCallPartDelta):
            return bool(delta.tool_name_delta) or bool(delta.args_delta)
    return False


def _progress_window_s(admitted: _Admitted) -> float:
    """The attempt's progress window: the read phase of the timeout it is sent with, 's stale read of the
    request's size (`_stale_read_s`) capped by the configured read timeout and the run's time left (`_admitted`), so the
    rule waits exactly what the read timeout waits, and adds no value of its own."""
    timeout = admitted.settings.get("timeout")
    read = timeout.read if isinstance(timeout, httpx.Timeout) else timeout
    return _stale_read_s(admitted.input_tokens) if not isinstance(read, (int, float)) else float(read)


def _is_progress(event: ModelResponseStreamEvent) -> bool:
    """Whether a stream event is progress: a part's start (a block start), a delta that carries text, thinking or
    its signature, or a tool call's name or arguments, and any event this rule does not know. An empty delta is not (the
    live body of that finding sent ten empty thinking deltas before minutes of keep-alives). SSE comments and pings
    never reach here: the SDK clients drop them below pydantic_ai's events."""
    if not isinstance(event, PartDeltaEvent):
        return True
    delta = event.delta
    if isinstance(delta, TextPartDelta):
        return bool(delta.content_delta)
    if isinstance(delta, ThinkingPartDelta):
        return bool(delta.content_delta) or bool(delta.signature_delta)
    if isinstance(delta, ToolCallPartDelta):
        return bool(delta.tool_name_delta) or bool(delta.args_delta)
    return True


async def _progressing(
    events: AsyncIterator[ModelResponseStreamEvent], streamed: StreamedResponse, progress: _Progress
) -> AsyncIterator[ModelResponseStreamEvent]:
    """The provider's `events` under the stream's progress rule (live finding 2): each next event is awaited
    for at most what is left of the window since the last progress (`_is_progress`, or a change of the stream's usage or
    finish reason, which the SDK records without an event of its own and which shows here with the next event). Only the
    time spent waiting on the provider counts: the caller's own time between two events does not. When the window ends
    the read is cancelled and httpx's `ReadTimeout` is raised, the error 's stale read raises, so the cut, its
    settlement and its retry are the transport cut's (`_ending_at_a_cut`, `_stream`).

    Benchmark: hermes-agent@0a374d167 agent/chat_completion_stream_monitor.py:StreamingWaitMonitor._monitor_loop (a
    watchdog thread polls `last_chunk_time`, stamped per SDK chunk by `_count_chunk`, and kills the stream when it is older
    than the stale timeout) counts every chunk the SDK parses, empty deltas included; here an empty delta is not
    progress, and the wait is the reading task's own timeout, not a thread."""
    silent = 0.0
    state = (streamed.usage, streamed.finish_reason)
    while True:
        started = progress.clock.now()
        try:
            event = await progress.clock.within(anext(events), progress.window_s - silent)
        except StopAsyncIteration:
            return
        except NoProgress:
            raise httpx.ReadTimeout(f"no progress from the provider's stream in {progress.window_s:.0f}s") from None
        now_state = (streamed.usage, streamed.finish_reason)
        if _is_progress(event) or now_state != state:
            silent, state = 0.0, now_state
        else:
            silent += progress.clock.now() - started
        yield event


def _ending_at_a_cut(
    streamed: StreamedResponse,
    closing: Callable[[], Iterator[ModelResponseStreamEvent]] | None = None,
    continuing: Callable[[], AsyncIterator[ModelResponseStreamEvent]] | None = None,
    model_name: str = "",
    progress: _Progress | None = None,
    timing: _Timing | None = None,
) -> _Cut:
    """P42 / make the stream's reading end, instead of fail, when the transport cuts it. A transport error
    raised while the caller reads an open stream (httpx's `TransportError`: the stale read timeout of step 3, a
    connection reset, a protocol error) is kept in the returned `_Cut` and the reading ends there, as it does at a
    dropped connection. The SDK then emits the last part's end event and finishes the caller's loop, and its node
    waits for the gateway's context, which retries the request (`_stream`, `_streamed_again`) and answers the SDK's
    `get()` with the retry's response. Raising the error to the caller instead would make the SDK cancel the guard's
    task (`_agent_graph.py:ModelRequestNode.stream` L726-736, `_cancel_task`) and fail the run before the gateway
    could retry.

    An error event the provider sends inside the stream (HTTP 200, then Anthropic's `overloaded_error` or `api_error`, an
    OpenAI-compatible router's `{"error": ...}` chunk, anthropic's relayed upstream failure) is kept and ends the reading
    the same way when the gateway's own classifier types it `Transient` (H1-01, `model_name` is the model that
    answered, for `classify`): the retry is read inside the gateway, so nothing already streamed to the caller is repeated.
    Any other error, `Fatal` or not a provider's, goes on to the caller as it was.

    The provider's event iterator is replaced on the stream object itself, before the caller reads: the SDK's
    `StreamedResponse.__aiter__` (pydantic_ai 1.107.1 `models/__init__.py` L734-820) builds its reading from
    `self._get_event_iterator()` the first time it is awaited, so an instance attribute wins over the class's method.
    The pin is tests/contracts/test_sdk_pins.py:test_the_sdk_reads_the_event_iterator_from_the_stream_object. The
    SDK's own guard (`iterator_with_cancel_guard`, L797-817) takes a transport error for the teardown of `cancel()`
    only when the stream was cancelled (`StreamedResponse.cancelled`) and swallows it then; so a cancelled stream's
    error is re-raised here, to that guard, and is not taken for a cut to retry (pinned by test_a_transport_error_from_
    the_event_iterator_reaches_the_caller_unless_the_stream_was_cancelled). The guard marks a reading that ends without
    an error `_finished` (L817), so `get().state` of a cut stream reads `complete`: the gateway never takes its usage for
    a settlement, the cut attempt settles `None` (`_stream`). Any other error goes on to the caller unchanged.

    With `progress`, the provider's events are read under the stream's progress rule
    (`_progressing`): a stream that makes no progress within the attempt's read window is cut with httpx's `ReadTimeout`,
    the stale read's own error, so it takes the transport cut's path above. Keep-alive bytes restart a read timeout; they
    do not restart this window.

    With `timing`, each of the provider's events is noted as it reaches the reading (`_Timing.saw`), and the end of the
    provider's events (`_Timing.end`), before the events the gateway adds (a continued answer, the output-limit note)."""
    cut = _Cut()
    events = streamed._get_event_iterator

    async def reading() -> AsyncIterator[ModelResponseStreamEvent]:
        try:
            provider = events() if progress is None else _progressing(events(), streamed, progress)
            async for event in provider:
                if timing is not None:
                    timing.saw(event)
                yield event
        except Exception as error:
            # A transport error is `Transient(timeout)` to `classify`, so one test covers both cuts. A cancelled stream's
            # teardown error, a `Fatal`, a context overflow and anything that is not a provider's error are raised.
            if streamed.cancelled or not isinstance(classify(error, model_name), Transient):
                raise
            cut.error = error
            return
        if timing is not None:
            timing.end()
        # The provider's stream ended whole: the events the gateway adds to its end. `continuing` ((b)) reads the answer's
        # further parts, here in the caller's reading, and adds their text as deltas; `closing` (`_noting`) adds the output-limit note.
        # An answer cut with text is never one cut with none, so at most one of them has anything to add.
        if continuing is not None:
            async for event in continuing():
                yield event
        if closing is not None:
            for event in closing():
                yield event

    streamed._get_event_iterator = reading  # type: ignore[method-assign]
    return cut


def _request_purpose(messages: Sequence[ModelMessage]) -> ReservationPurpose:
    """The purpose of a request's first attempt: `main` for the step-limit summary (02.65), which runtime
    marks through the kernel's seam (`budget.summary_request`, read with `summarizing`), before any inference;
    otherwise `_first_purpose`'s, from the copy. The summary may be the request that re-asks the model (the
    last allowed request, whatever the SDK meant to send), which `_first_purpose` names `output_retry`; it is the
    run's own last request, so it is reserved `main` (`ReservationPurpose`; `budget/brake.py:MODEL_PURPOSES`)."""
    return ReservationPurpose.MAIN if summarizing() is not None else _first_purpose(messages)


def _first_purpose(messages: Sequence[ModelMessage]) -> ReservationPurpose:
    """The purpose of a request's first attempt (02.56): `output_retry` when the SDK re-asks the model, else
    `main`. The SDK re-asks with a new request appended to the history last before the model is called
    (pydantic_ai 1.107.1 `_agent_graph.py:ModelRequestNode._prepare_request`, L854), in two shapes:

    - A request that carries a `RetryPromptPart`: for an output validator's `ModelRetry` (`_build_retry_node`,
      L1027-1039), a response with nothing to act on (L1243-1246), tool arguments that fail validation
      (`tool_manager.py:ToolManager._wrap_error_as_retry`, L184-191) and a tool's `ModelRetry`
      (`_agent_graph.py` L2010-2016). A batch of parallel calls where some ran and some were re-asked
      (`ToolReturnPart` and `RetryPromptPart` together) counts as `output_retry`, because it re-asks the model
      about at least one call. Hermes treats such a batch as progress, not a strike (hermes-agent@0a374d167
      `agent/turn_tool_validation.py` L106-113); the label only names the attempt, and nothing caps or counts
      by it (every model purpose is one request alike: `agentogami/kernel/budget/brake.py` L116-123, L383).
    - The request that follows a response with no parts, in the same run, whatever parts it carries: the SDK
      spends an output retry and goes back to the model with `ModelRequest(parts=[])` (`_agent_graph.py`
      L1166-1172, `consume_output_retry`, then the empty request). This is safe to name by the response before
      it, because the run's output is text: compose builds every agent with `output_type=[str,
      DeferredToolRequests]` (`compose/engine.py` L100), never `None`, so `allows_none` is false
      (`_output.py` L470) and an empty response is not a result, it is re-asked. The one exception is a response
      the SDK ends the run on, taking the text of an earlier response of the history as the answer
      (`_agent_graph.py` L1156-1164, `_recover_text_from_message_history`, which reads the earlier runs of the
      history too). That run completes with the empty response last, and runtime loads completed runs as the
      session's history (`runtime/lifecycle.py:_history`), so the next run's first request follows it. The SDK
      stamps each message with its run's `run_id`, so the response counts only when it is of this request's run.

    The gateway reads the request it is handed, and that is a copy: the request tail adds the client's volatile
    text as a `UserPromptPart` to the last request of every model request, a re-ask included
    (`context/tail.py:RequestTail.wrap_model_request`, `with_tail`; 02.99 adds its status part the same way). So
    a user part says nothing about a re-ask, and the stored history is not read: the non-streamed `request` has no
    run context (the SDK's `models/__init__.py:Model.request`, L265). The SDK also merges a new prompt into a
    trailing re-ask (`_clean_message_history`, L2220-2247); that is not told apart here, because it cannot
    happen today (runtime loads only completed runs as history, so a new prompt never follows a re-ask) and
    02.65's step-limit summary passes its purpose explicitly, read before this inference (`_request_purpose`)."""
    # Pattern from hermes-agent@0a374d167 agent/turn_tool_validation.py (L196-221: tool arguments that do not
    # parse are re-asked with an API call of its own, "Retrying API call", counted like any other), with
    # changes: the SDK re-asks, and the gateway admits that request as an attempt of its own, named by purpose.
    last = messages[-1] if messages else None
    if not isinstance(last, ModelRequest):
        return ReservationPurpose.MAIN
    if any(isinstance(part, RetryPromptPart) for part in last.parts):
        return ReservationPurpose.OUTPUT_RETRY
    before = messages[-2] if len(messages) > 1 else None
    if isinstance(before, ModelResponse) and not before.parts and before.run_id == last.run_id:
        return ReservationPurpose.OUTPUT_RETRY
    return ReservationPurpose.MAIN


def _finished_cost(streamed: StreamedResponse, cost: CostFn, *, whole: bool = False) -> Cost | None:
    """The cost of a stream that finished, from its final usage (the cost seam `cost`); `None` (the hold stays) for a stream the caller left early, a transport cut, a clean drop, or one that
    finished but reported no usage, whose final usage never came.

    "Finished" is the stream's own word, never the caller's, and it takes three things: the SDK says
    the event iterator ended by itself, the provider said why it stopped, and the response reports
    usage.

    - The SDK: pydantic_ai 1.107.1 `models/__init__.py:StreamedResponse.__aiter__` sets `_finished`
      only when the provider's event iterator ends naturally (`iterator_with_cancel_guard`,
      L797-817: an early `break`, an `aclose` or an error leaves it unset, and `cancel()` sets
      `_cancelled`, L824-834), and `get()` reports it as `state == "complete"` (L875-893). Even a
      `cancel()` after the end makes it `interrupted`, so that stream stays held.
    - The finish reason: `state == "complete"` alone also holds for a body that just ends, with no
      closing events and no error (a proxy or the server closing the connection), so the usage it
      carries is a partial one (on the anthropic wire only `message_start`'s input tokens). The
      reason is `finish_reason`, or the provider's raw one in `provider_details` for a reason the SDK
      leaves unmapped (anthropic `_FINISH_REASON_MAP.get`, `models/anthropic.py` L2346-2349;
      openai L3267-3269).
    - The usage: any input or output token count above zero. A finished response with no usage has
      an unknown cost (the whole hold stays), not a free one. On the openai wire the usage is
      a chunk of its own after the finish chunk, so a body that ends in between is a finished
      response that reports nothing; on the anthropic wire the usage comes with the stop reason.

    The usage is the SDK's, already normalized per wire (input, output, cache read and write
    tokens): `models/anthropic.py:_map_usage` (L2123-2165, from `message_start` L2190 and
    `message_delta` L2343) and `models/openai.py:_map_usage` (L4223-4261, summed per chunk in
    `OpenAIStreamedResponse._get_event_iterator` L3229-3240, the usage chunk asked for with
    `stream_options.include_usage`, L1013 and L1268-1273). So Hermes's
    `agent/usage_pricing.py:normalize_usage` (L606) is not ported."""
    response = streamed.get()
    if response.state != "complete" and not whole:
        return None
    # `whole`: asked while the caller still reads, once the provider's own events ended (`continuing`, (b)): the SDK has
    # not marked the stream complete yet, and it is not abandoned, since its reading is what asks. The other two rules hold.
    # Ported from hermes-agent@0a374d167 agent/chat_completion_helpers.py:_finish_chat_stream
    # (L3415-3455, the rule in its docstring L3417-3419 and the clean-EOF branches L3438-3455): "a
    # stream ending with no finish_reason is a drop, not a completion", with changes: the drop is not
    # repaired into a partial response (its partial tool calls are the SDK's to validate; a call cut at
    # the output limit is retried or refused by `_after_a_cut_off`), only kept from settling, and the
    # SDK's own `state` is checked first. Hermes also reads a usage object as proof that the provider
    # finished (L3447-3451, "A usage object proves the provider finished (include_usage's final
    # chunk)"), in place of a finish reason. Ours needs both: a usage alone proves nothing here, since
    # the anthropic wire reports usage in `message_start`, before anything is generated; and a finish
    # reason alone does not make a cost, since the openai wire's usage chunk comes after the finish
    # chunk and a body that ends in between has an unknown cost, which keeps the bound.
    if not _says_why_it_stopped(response):
        return None
    if not (response.usage.input_tokens > 0 or response.usage.output_tokens > 0):
        return None
    return cost(response)


def _says_why_it_stopped(response: ModelResponse) -> bool:
    """Whether the provider gave a finish reason: the SDK's `finish_reason`, or the provider's raw one in `provider_details`
    for a reason the SDK leaves unmapped."""
    return response.finish_reason is not None or bool((response.provider_details or {}).get("finish_reason"))


def _ended_with_no_finish_reason(streamed: StreamedResponse) -> bool:
    """H1-03: whether the stream's events ran out by themselves (the SDK's `complete`) and the provider never said why it
    stopped: a drop. A stream the caller left early, or one that failed, is not `complete`."""
    response = streamed.get()
    return response.state == "complete" and not _says_why_it_stopped(response)


def _content_filtered(response: ModelResponse) -> ContentFilterError | None:
    """H1-02 / the SDK's `ContentFilterError` for a response the provider stopped with its content filter (the anthropic
    wire's `refusal` stop reason, the openai wire's `content_filter`) that carries anything, from the finish reason alone.
    The SDK raises it only for an EMPTY refusal (pydantic_ai 1.107.1 `_agent_graph.py:CallToolsNode` L1117-1130, which is
    left to it), so a refusal with partial text completed the run with the refused words as its answer. Structural, never
    from the text; the message holds the provider's raw finish reason and never the model's words. Pattern from
    hermes-agent@0a374d167 agent/turn_truncation.py:handle_content_policy_refusal (L710-772: a content_filter finish, with or
    without text, is a refusal surfaced as a typed result and never retried), with changes: Hermes's one configured-fallback
    try is not taken (the gateway fails over for a transient error only, P8), and the typed result is the SDK's
    `ContentFilterError`, which runtime already classifies by class."""
    if response.finish_reason != "content_filter" or not response.parts:
        return None
    reason = (response.provider_details or {}).get("finish_reason")
    return ContentFilterError(f"Content filter triggered. Finish reason: {reason!r}" if reason else "Content filter triggered.")


def _cut_in_a_tool_call(response: ModelResponse) -> bool:
    """Whether the provider stopped `response` at its output limit (`finish_reason == 'length'`: the anthropic
    wire's `max_tokens`, the openai wire's `length`) while it held a tool call, whether its arguments parse or
    not: then none of its calls may run (step 5: the request is retried with a larger limit, or refused)."""
    # The SDK refuses such a call only when its arguments fail to parse, and only once its output retries
    # are spent (pydantic_ai 1.107.1 `_agent_graph.py:GraphAgentState.check_incomplete_tool_call`
    # L146-160, called from `consume_output_retry` L177); arguments cut where they still parse would run.
    
    # still_not_run`): a cut call never runs. Hermes (hermes-agent@0a374d167 agent/turn_response_check.py
    # L173-184) sends a `length` stop to `recover_from_truncation`, whose tool-call
    # branch is the retry (agent/turn_truncation.py L448+, `_retry_truncated_tool_call`).
    return response.finish_reason == "length" and any(isinstance(part, ToolCallPart) for part in response.parts)


def _cut_without_an_answer(response: ModelResponse) -> bool:
    """P87 (live G3 run 1, turn 11): whether the provider stopped `response` at its output limit (`finish_reason ==
    'length'`) with no tool call and no text: empty, or its thinking alone, which filled the whole limit
    (`output_tokens_details.thinking_tokens` was 8192 of 8192). A cut answer with text is handed on as it is."""
    # Ported from hermes-agent@0a374d167 agent/turn_truncation.py:_continue_text (L305-370: L317-319 "Thinking-only truncation:
    # continuing with thinking ON re-burns the budget", a `length` stop with no content is continued, up to 4 times) and
    # :_retry_truncated_tool_call (L400-445: the retry sends `boosted_output_cap`), with changes: this request is sent
    # again with the same boosted limit as a cut tool call (one mechanism, `_after_a_cut_off`), and the thinking stays on;
    # Hermes turns it off for the continuation and nudges with a "continue" user message, neither of which fits a governed
    # attempt. The SDK's own answer to this response is `UnexpectedModelBehavior` ("exceeded before any response was
    # generated", pydantic_ai 1.107.1 `_agent_graph.py:CallToolsNode._run_stream` L1110-1114), which fails the run and drops
    # the message it answered from every later history (`lifecycle._history` reads completed runs only).
    return response.finish_reason == "length" and not any(
        isinstance(part, ToolCallPart) or (isinstance(part, TextPart) and part.content.strip()) for part in response.parts)


def _cut_with_text(response: ModelResponse) -> bool:
    """Whether `response` was stopped at its output limit with text and no tool call: an answer cut where it stood. The output-limit
    note (P87: the answer of a request cut with no answer written) is text on a `length` response too, and is no answer to continue
    or to mark."""
    return (response.finish_reason == "length" and not any(isinstance(part, ToolCallPart) for part in response.parts)
            and any(isinstance(part, TextPart) and part.content.strip() for part in response.parts)
            and not is_output_limit_note(text_of(response)))


CUT_ANSWER_NOTE = "\n\n[Platform note] This answer was cut at the model's output limit and is not complete."


def _cut_answer_note(response: ModelResponse) -> ModelResponse:
    """P87 for the built agents (golden G4: three whole-file answers cut at 8,192 tokens, hidden thinking 4,929 to 5,602 of
    them, graded as if whole): the answer cut with text ends with the note, so a reader, a self-test's judge and the next turn's
    history can tell it is not whole. Only a response cut with text and no tool call; every other response is returned as it is.
    The text before the note is the provider's, whole."""
    # Ported from hermes-agent@0a374d167 agent/turn_truncation.py:_continue_text (L305-373, the stitched partial the turn
    # ends with when the continuations are spent) with changes: the note ends the merged answer ((b): `_continued`, and
    # `continuing` for a stream, ask for the continuations first), and the text is marked, not completed.
    if not _cut_with_text(response):
        return response
    parts = list(response.parts)
    last = max(index for index, part in enumerate(parts) if isinstance(part, TextPart) and part.content.strip())
    parts[last] = replace(parts[last], content=parts[last].content.rstrip() + CUT_ANSWER_NOTE)
    return replace(response, parts=parts)


OUTPUT_LIMIT_NOTE = (
    "[Platform note] This reply was cut at the model's output limit before any answer was written{after}. Nothing was "
    "lost: the message above arrived in full and is saved. Send it again, or ask for a shorter answer.")


def _output_limit_note(response: ModelResponse, retries: int) -> ModelResponse:
    """P87: the answer of a request whose responses were all cut with no answer written (`_cut_without_an_answer`), once its
    retries are spent or its limit cannot grow: the cut response with the note as its only part. It ends the run
    `completed`, so the message it answers stays in the history the next turn is given (a failed run's is dropped), and
    the note says so to whoever reads it next. The finish reason stays `length`, as the provider said. The cut response's
    usage stays too: it was settled from it, and the SDK counts what it was handed."""
    # Ported from hermes-agent@0a374d167 agent/turn_truncation.py:_continue_text (L365-370: at the ceiling the turn ends
    # with `_CEILING_NO_TEXT`, L127-131, "No visible answer was produced ... its reasoning consumed the entire budget each
    # time", the session persisted with the user's message in it), with changes: the text names no Hermes command, and the note
    # is the response of one request, not a turn's final answer.
    logger.warning("a reply was cut with no answer written and its retries are spent (%d), the note is its answer", retries)
    return replace(response, parts=[TextPart(content=_note_text(retries))])


def _note_text(retries: int) -> str:
    """The text of the output-limit note after `retries` cut-off retries."""
    return OUTPUT_LIMIT_NOTE.format(after=f", even after {retries} retries with a larger limit" if retries else "")


def is_output_limit_note(text: object) -> bool:
    """Whether `text` is the output-limit note as `_output_limit_note` writes it (with or without its retries): the answer of a
    run that said nothing. Read by the self-test, which never grades it (round-13 review, 3)."""
    before, _, after = OUTPUT_LIMIT_NOTE.partition("{after}")
    return isinstance(text, str) and text.startswith(before) and text.endswith(after) and (
        text[len(before):len(text) - len(after)] in ("", *(f", even after {n} retries with a larger limit"
                                                          for n in range(1, MAX_CUT_OFF_RETRIES + 1))))


def _without_parts(response: ModelResponse, indexes: Sequence[int]) -> ModelResponse:
    """`response` without the parts at `indexes` (none: as it is)."""
    if not indexes:
        return response
    return replace(response, parts=[part for index, part in enumerate(response.parts) if index not in indexes])


def _output_limit(max_tokens: Any) -> int | None:
    """`max_tokens` when it is an output limit a request sends (a positive count), else `None` (the provider's
    default), as `_refuse_what_cannot_fit` reads it."""
    # Pattern from hermes-agent@0a374d167 run_agent.py:_requested_output_cap_from_api_kwargs (L710-721: the
    # request's cap, only when it is a positive int).
    if isinstance(max_tokens, int) and not isinstance(max_tokens, bool) and max_tokens > 0:
        return max_tokens
    return None


def _with_output_limit(model_settings: ModelSettings | None, max_tokens: int | None) -> ModelSettings | None:
    """The run's settings with a cut-off retry's boosted `max_tokens` over the run's own, so it wins over
    the model's own too when `_admitted` merges them: the fit, the bound and the send all read it from there.
    The run's settings as they are when there is no boost."""
    if max_tokens is None:
        return model_settings
    return cast(ModelSettings, {**(model_settings or {}), "max_tokens": max_tokens})


def _stale_read_s(input_tokens: int) -> float:
    """How long an attempt for a request of `input_tokens` (the gateway's estimate) waits for the provider's next
    bytes: `STALE_READ_S`, longer for a large context, where a slow model thinks for minutes before its
    first token."""
    # Ported from hermes-agent@0a374d167 agent/chat_completion_helpers.py:_scale_stale_timeout_for_context
    # (L650-657: "Large contexts: slow models think for minutes before the first token; scale the threshold or
    # the detector kills healthy streams"), with the 180 s base of `_stream_env_stale_base` (L622-626). Hermes's
    # `_stream_timeouts` (L3026-3046) makes the socket read timeout this same stale timeout.
    if input_tokens > 100_000:
        return max(STALE_READ_S, 300.0)
    if input_tokens > 50_000:
        return max(STALE_READ_S, 240.0)
    return STALE_READ_S


def _with_read_cap(configured: Any, cap_s: float) -> httpx.Timeout:
    """The configured timeout (a number, httpx's per-phase `Timeout`, or none) with its read phase lowered to
    `cap_s`, and every other phase as configured. A number is every phase; none is every phase unbounded,
    which `_bounded_timeout` then bounds at the run's time left. A read timeout already below the cap is kept."""
    if isinstance(configured, httpx.Timeout):
        read = cap_s if configured.read is None else min(configured.read, cap_s)
        return httpx.Timeout(connect=configured.connect, read=read, write=configured.write, pool=configured.pool)
    if isinstance(configured, (int, float)) and not isinstance(configured, bool):
        return httpx.Timeout(float(configured), read=min(float(configured), cap_s))
    return httpx.Timeout(None, read=cap_s)


def _bounded_timeout(configured: Any, time_left_s: float) -> Timeout:
    """The attempt's timeout: the configured one (a number, or httpx's per-phase `Timeout`), each phase
    capped at the run's time left; the time left alone when none is configured or a phase has none.

    The cap is per phase, not a total bound: httpx has no total timeout, and its `read` timeout restarts
    at every chunk, so a response that trickles bytes within the read timeout can outlive `time_left_s`.
    The total bound is the run's deadline, which runtime's stop enforces (02.33)."""
    # Pattern from hermes-agent@0a374d167 agent/chat_completion_helpers.py:cap_to_run_budget (L679-688: a
    # call's timeout capped with the run budget left), with changes: the cap is the time left itself
    # (min(provider, time_left_s)), not half of it with a 60 s floor, and it applies per phase.
    if isinstance(configured, httpx.Timeout):

        def cap(value: float | None) -> float:
            return time_left_s if value is None else min(value, time_left_s)

        return httpx.Timeout(
            connect=cap(configured.connect), read=cap(configured.read), write=cap(configured.write),
            pool=cap(configured.pool),
        )
    if isinstance(configured, (int, float)) and not isinstance(configured, bool):
        return min(float(configured), time_left_s)
    return time_left_s


def _scope(deps: RunDeps) -> Scope:
    """The unit of work's tenancy: the run's principal's (`policy.scope_of`, C7)."""
    return scope_of(deps.identity.principal)


def _failed_response_cost(
    error: Exception, unbilled_errors_source: str | None, currency: str, usage: RequestUsage | None = None
) -> Cost | None:
    """What an exception from the provider settles: `Cost(0)` only when the provider answered with an
    error status (`ModelHTTPError`: the SDK got a 4xx or 5xx response) or with its own error event inside a
    stream it answered 200 (`is_in_band_error`; C2-02) AND its config records a source saying that its
    error responses are not billed (`unbilled_errors_source`, non-empty); `None`, the
    whole hold kept, for everything else: a transport error or timeout (no response came, so nothing
    says what was billed), any other exception, and an HTTP error or error event on a provider with no such source.
    A stream that answered 200 with no event at all (`is_empty_stream`) is settled as an error event before any
    usage: 0 with the source, the hold kept without it.
    An error event settles 0 only when the stream had reported no usage before it (`usage`: the anthropic wire's
    `message_start` carries the input tokens): a provider that relays an upstream error event after that point bills the
    usage it reported (anthropic's passthrough parses it unless it sets its own failure), so the hold stays.
    (1). A zero-usage report inside an error body is NOT parsed: keeping the hold is the safe
    side, and a provider whose errors are verifiably free says so in its config."""
    # Pattern from hermes-agent@0a374d167 agent/usage_pricing.py:_unknown_cost (L662-663): a cost that is
    # not known is "unknown" (`amount_usd=None`), never zero; here it keeps the hold. The one case that
    # settles 0 is (1)'s.
    if _settled_zero_reason(error) is not None:
        return Cost(amount=0, currency=currency)
    if unbilled_errors_source is not None and unbilled_errors_source.strip():
        reported = usage is not None and (usage.input_tokens > 0 or usage.output_tokens > 0)
        # A 200 stream with no event at all (`is_empty_stream`: nothing was read, so no usage either) is the
        # provider's error response too, settled as an in-band error before any usage is.
        if isinstance(error, ModelHTTPError) or ((is_in_band_error(error) or is_empty_stream(error)) and not reported):
            return Cost(amount=0, currency=currency)
    return None


def _described(error: BaseException) -> str:
    """What a warning says of a provider's error: its class; for the SDK's empty stream, that it had no event; for
    the provider's error event inside a 200 stream, its structured code when plain (`errors.in_band_code`). Never a message
    or a body, which may echo the request or a key."""
    if is_empty_stream(error):
        return f"{type(error).__name__} (no stream event)"
    code = in_band_code(error)
    return type(error).__name__ if code is None else f"{type(error).__name__} code={code}"


CONNECT_FAILED = "connect_failed"
"""The `settled_zero` reason of an attempt whose connection was never established."""

KEY_MISSING = "key_missing"
"""The `settled_zero` reason of an attempt on a link whose provider key is missing (`KEY_ABSENT`): never sent, so it settles at 0,
and the request goes on to the next link of the chain (`GovernedModel._keyed`)."""

KEY_ABSENT: Final = frozenset({SecretErrorKind.NOT_CONFIGURED, SecretErrorKind.EMPTY_VALUE})
"""The `SecretUnavailable` kinds that mean "this provider has no key": the reference is unmapped or not set, or the store holds
nothing for it. A chain moves past such a link (compose builds it, the gateway skips it at use). Every other kind is a fault of the
key store (our credentials refused or expired, the network, a timeout, an invalid reference) and stops the request as it did."""

PAYMENT_REQUIRED = "payment_required"
"""The `settled_zero` reason of an attempt the provider answered with HTTP 402 Payment Required: out of credit, the request
was not served, so it settles at 0 with no recorded source (as (2) settles an embedding's 429)."""

_NEVER_CONNECTED = (httpx.ConnectError, httpx.ConnectTimeout)
"""httpx's own classes for "the connection to the next hop was not established": `ConnectError` (refused, DNS
failure, TLS handshake failure) and `ConnectTimeout`. A `ReadTimeout`, `WriteTimeout`, `ReadError` or
`RemoteProtocolError` is not here: the request may have reached the next hop."""


def _settled_zero_reason(error: BaseException) -> str | None:
    """Why an exception from the provider settles at 0 with no recorded source, or `None`. (amends (1)):
    `PAYMENT_REQUIRED` when the provider answered HTTP 402 (`ModelHTTPError.status_code`: out of credit, not served). (3),
    amends `CONNECT_FAILED` when `error` is a connection that was never established, decided from the exception CLASS
    along the explicit `__cause__` chain only (the SDK wraps httpx's error: pydantic_ai `ModelAPIError` from
    `APIConnectionError`/`APITimeoutError` from the httpx error), never from a message; any other error status
    (`ModelHTTPError`) did connect and is neither."""
    # Pattern from hermes-agent agent/model_metadata.py:_is_connect_timeout (L135-139: "Read timeouts prove the server
    # accepted a connection", the class decides) and agent/chat_completion_helpers.py (L3693-3698), which tells a
    # connect-phase error from a read-phase one by httpx class. Hermes settles no cost on either; the settlement is ours.
    if isinstance(error, ModelHTTPError) and error.status_code == 402:
        return PAYMENT_REQUIRED   # By the status the provider answered, never by its text
    current: BaseException | None = error
    for _ in range(_CAUSE_DEPTH):
        if current is None or isinstance(current, ModelHTTPError):
            return None
        if isinstance(current, _NEVER_CONNECTED):
            return CONNECT_FAILED
        current = current.__cause__
    return None


_CAUSE_DEPTH = 6
"""How far down the `__cause__` chain a connect failure is looked for: pydantic_ai, the SDK, httpx, httpcore."""


def _refuse_what_cannot_fit(link: ChainLink, input_tokens: int, max_tokens: Any) -> None:
    """Design section 7.2 step 1 (L594): `LimitReached(context)` when `input_tokens` (Hermes's rough estimate
    of the request, which can under-count some non-Latin text, see `events/estimate.py`; with the framing
    allowance) plus the output limit the request sends (`max_tokens`, the run's over the model's own) cannot
    fit `link`'s window. Nothing is reserved or sent before it. A link with no window (unit tests only) is not
    checked; nor is an output limit that is not a positive count (the provider's default: no reservation, as
    Hermes reads it). The warning names the model and the counts, never the request."""
    # Pattern from hermes-agent@0a374d167 agent/context_compressor.py:_effective_input_window (L2730-2734) and
    # its rule in `_compute_threshold_tokens`'s docstring (L2750-2755, #43547): "The provider reserves
    # `max_tokens` of output space out of the same window, so the usable INPUT budget is `context_length -
    # max_tokens`"; `max_tokens=None` "conservatively assumes no reservation" (and L2819-2821: only a positive
    # int is a reservation). Changes: the request is refused before admission (design section 7.2 step 1),
    # where Hermes's preflight only warns and sends (agent/turn_preflight.py L212-219); the shrinking is
    # 02.98's, before the gateway. The warning's fields follow conversation_loop.py:_ollama_context_limit_error
    # (L437-443: the model, the window and the estimated request tokens).
    if link.window is None:
        return
    reserved = isinstance(max_tokens, int) and not isinstance(max_tokens, bool) and max_tokens > 0
    output_tokens = max_tokens if reserved else 0
    if input_tokens + output_tokens > link.window:
        logger.warning(
            "request does not fit the context window, refused before admission: model=%s "
            "estimated_input_tokens=%d output_limit=%d window=%d",
            link.model.model_name, input_tokens, output_tokens, link.window,
        )
        raise ContextExhausted()


def _refuse_a_model_in_extra_body(settings: Mapping[str, Any]) -> None:
    """A `model` key in `extra_body` would send the request to another model than the governed one."""
    extra_body = settings.get("extra_body")
    if isinstance(extra_body, Mapping) and "model" in extra_body:
        raise GovernanceBypass("extra_body names a model: the request would reach another model than the run's")


def _stopped(deps: RunDeps) -> Exception:
    """The stop the run's signal names, as budget's admission refusal raises it (`Refused.stop`, design 7.2 L596):
    `Cancelled` after a cancel, `LimitReached(reason)` for a limit. Any other reason (needs_reconciliation) has no kernel
    stop of its own: `StateUnavailable(commit_unknown=False)`, the run is interrupted and recovered (re-look M-3,
    )."""
    try:
        return Refused(deps.stop.reason()).stop()
    except ValueError:
        return StateUnavailable(commit_unknown=False)


def _with_attempt_id(
    model_settings: ModelSettings | None, merged: Mapping[str, Any], attempt_id: str
) -> ModelSettings:
    """The run's settings with `extra_headers` replaced by a fresh dict: the merged headers (the
    model's own and the run's, which the wrapped model would merge shallowly, so they are merged here
    first), less any attempt header in any case, then the attempt ID, last."""
    headers = {
        name: value
        for name, value in (merged.get("extra_headers") or {}).items()
        if name.lower() != ATTEMPT_HEADER
    }
    headers[ATTEMPT_HEADER] = attempt_id
    return cast(ModelSettings, {**(model_settings or {}), "extra_headers": headers})
