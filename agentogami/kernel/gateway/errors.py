"""Typed provider errors (work item 02.52; gateway-budget.md section 4 "Typed errors", section 9
"Fallback"; design section 7.2 step 6 L600; P8).

`classify(error, model_name)` turns the error a provider request raised into what the gateway and the
runtime act on:

- `Transient(kind)`, kind `rate_limit`, `overloaded`, `server` or `timeout`: the gateway may retry it or
  switch to a fallback, each a new governed attempt (`retry.py`); exhausted, it goes on unchanged and
  runtime (02.33) ends the run `failed` with the class and the kind;
- `Fatal(kind)`, kind `auth`, `billing`, `policy`, `not_found` or `bad_request`: never retried and never
  failed over (P8), except `billing`, which goes on to the next model of the chain on another provider account (
  `retry.other_account`); runtime ends the run `failed`. One `bad_request` is marked: a provider that rejected a
  replayed thinking block's signature (`Fatal.thinking_signature`, 02.57), which the gateway sends once
  more without the signed thinking, a new attempt on the same model (`model.py`). An `auth` one names the reason
  `provider_auth` (`run_failure_reason`), which the run's `run.failed` event carries for Studio's words;
- contracts' `LimitReached(LimitReason.CONTEXT)` for a context overflow: the kernel stop, the run ends
  `limit_reached(context)`, with no retry;
- `None` for anything that is not a provider's error (a bug, a kernel stop, an SDK `UserError`): it goes
  on unchanged and is never retried.

A provider's error is pydantic_ai's `ModelAPIError`, or a raw `httpx.TransportError`, or the openai SDK's own
`APIError`: the SDK wraps only the client's connection and status errors, so a stream that opened (HTTP 200) and whose
body fails before its first event raises httpx's own error out of the SDK's peek of that event; it is a
`Transient(timeout)` like the timeout and the refused connection the SDK does wrap. An error event inside a stream that
answered 200 (an Anthropic `event: error`, an OpenAI-compatible router's `{"error": ...}` chunk: an in-band error) is
the SDK client's error with the event as its body: the anthropic client's `APIStatusError` with status 200, which the SDK
wraps as a `ModelAPIError` (status below 400), and the openai client's bare `APIError`, which it does not wrap at all
(H1-01). Both are classified from that body like an HTTP error. A stream that fails after its first event: a transport
error or an in-band error that classifies `Transient` is retried once the stream's context ends (P42, `model.py:_ending_at_a_cut`; when no retry can be made the cut's own error is raised, not the `Transient`); any other
error is not classified at all (the gateway re-raises it, `model.py:_stream`). One error of the SDK's own is a provider's
too: a stream that answered 200 and whose body holds no event at all, which the SDK raises from
its peek at the first event as `UnexpectedModelBehavior` with the fixed sentence `EMPTY_STREAM_SENTENCE` (`is_empty_stream`:
the class and the whole sentence, never a part); it is `Transient(server)`. Every other `UnexpectedModelBehavior` stays
`None`.

A typed error's message names its class, kind, model and HTTP status, never the response body, which
may echo the request or the key. It holds no `__cause__` either, except for an error that got no
response at all (no status and no body: a timeout, a refused connection), whose chain is the transport's
own and carries no body; the gateway raises it outside the `except` block, so no `__context__` holds
the provider's error.

The classification is Hermes's (`agent/error_classifier.py`), its stages in its order (provider special
cases, HTTP status, structured error code, message patterns, transport), its pattern tables and helpers
verbatim, mapped to our kinds. What our two anthropic wires cannot send (Nous, Codex, xAI, OpenRouter,
Gemini, llama.cpp and MoA shapes, images, encrypted replays), the recoveries we do not have (credential
rotation, compression from the gateway, large-session guesses) and the plugin and profile hooks are not
taken; where a reference shape would have needed one of them it falls to the plain status rule (a 4xx is
`bad_request`, a 5xx `server`). Our wires do send thinking signatures (02.57: Claude's signed blocks),
so Hermes's thinking-signature rule is taken, with its one-shot repair (`Fatal.thinking_signature`).
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass
from typing import Any, ClassVar, Final, Literal, Optional, TypeAlias, get_args

import httpx
from pydantic_ai import ModelAPIError, ModelHTTPError, UnexpectedModelBehavior

from google.genai.errors import APIError as GoogleGenAIAPIError
from openai import APIError as OpenAIAPIError

from agentogami.contracts import LimitReached, LimitReason
from agentogami.kernel.events.registry import (
    BYOK_KEY_UNAVAILABLE,
    PROVIDER_AUTH,
    PROVIDER_POLICY,
    PROVIDER_UNAVAILABLE,
    RunFailureReason,
)
from agentogami.kernel.gateway.context_limit import ContextExhausted
from agentogami.kernel.gateway.retry import parse_retry_after_seconds

TransientKind: TypeAlias = Literal["rate_limit", "overloaded", "server", "timeout"]
FatalKind: TypeAlias = Literal["auth", "billing", "policy", "not_found", "bad_request"]

RETRY_AFTER_CAP_S = 600.0
"""Hermes `agent/turn_recovery.py:compute_error_backoff` (L1440-1443): a Retry-After is capped at 10
minutes ("600s covers all realistic provider reset windows while still rejecting pathological values")."""


class GatewayError(Exception):
    """A provider's error, typed: `kind`, the model that answered (`model_name`) and its HTTP status
    (`status`, `None` when no response came). The message is those, never the response body."""

    kinds: ClassVar[frozenset[str]] = frozenset()

    def __init__(self, kind: str, *, model_name: str, status: int | None = None) -> None:
        if kind not in self.kinds:
            raise ValueError(f"{type(self).__name__} kinds are {sorted(self.kinds)}, not {kind!r}")
        self.kind = kind
        self.model_name = model_name
        self.status = status
        answered = f"answered HTTP {status}" if status is not None else "gave no HTTP status"
        super().__init__(f"{type(self).__name__}({kind}): {model_name!r} {answered}")

    @property
    def run_failure_reason(self) -> RunFailureReason | None:
        """The reason code a run that fails on this error carries on its `run.failed` event, or `None`. Read by
        runtime (`lifecycle._fail`), which sits beside the gateway and so reads it by this name, not by the class."""
        return None


class Transient(GatewayError):
    """A provider error that may pass: retried or failed over, each a new attempt (`retry.py`).
    `retry_after` is the wait the provider asked for, in seconds (capped at 600), or `None`.

    `relayed_upstream` (amends ): True only for a relay's in-band "my upstream failed" event, the error event inside a
    stream the provider answered 200 (`is_in_band_error`) whose structured code is a relay wrapper code (`_WRAPPER_CODES`:
    anthropic's `upstream_error`) and whose message the fail-fast and limit stages did not recognise. `classify` sets it from that
    structure, never from the text at the decision point; `retry.next_step` switches on it after the first failed attempt when a
    fallback is left. An HTTP error with the same code (a 502 body) is not in-band, so it is False there."""

    kinds: ClassVar[frozenset[str]] = frozenset(get_args(TransientKind))

    def __init__(
        self, kind: str, *, model_name: str, status: int | None = None, retry_after: float | None = None,
        relayed_upstream: bool = False,
    ) -> None:
        super().__init__(kind, model_name=model_name, status=status)
        self.retry_after = retry_after
        self.relayed_upstream = relayed_upstream

    @property
    def run_failure_reason(self) -> RunFailureReason | None:
        """`provider_unavailable` for every kind: the provider failed this request for a while and the gateway's own retries
        ran out, so the same request may pass later (a self-test runs its case again after a wait). From the class only."""
        return PROVIDER_UNAVAILABLE


class Fatal(GatewayError):
    """A provider error the same request cannot get past: never retried, never failed over (P8), except `billing`, which moves
    to the next model of the chain on another provider account (`retry.other_account`).

    `thinking_signature` is True on a `bad_request` that rejected a replayed thinking block's signature
    (Hermes `FailoverReason.thinking_signature`): the gateway sends the request once more, a new attempt on
    the same model whose copy holds no signed thinking, which is not the same request (`model.py`); a second
    one is raised as it is.

    `own_key_unavailable` is True on an `auth` refusal whose structured error code is exactly `byok_key_unavailable`: the
    platform's own-key egress proxy (`hosts/byok_egress.py`) answered for a live agent that the owner's key is missing or no longer
    opens, and nothing went to the provider. Its reason is the own-key one, so the owner is told to add the key again."""

    kinds: ClassVar[frozenset[str]] = frozenset(get_args(FatalKind))

    def __init__(
        self, kind: str, *, model_name: str, status: int | None = None, thinking_signature: bool = False,
        own_key_unavailable: bool = False,
    ) -> None:
        super().__init__(kind, model_name=model_name, status=status)
        self.thinking_signature = thinking_signature
        self.own_key_unavailable = own_key_unavailable and kind == "auth"

    @property
    def run_failure_reason(self) -> RunFailureReason | None:
        """`provider_auth` for an `auth` refusal (HTTP 401, or a 403 that is not a billing wall: a bad, revoked or
        suspended account or key), which no retry and no wait gets past; `provider_policy` for a `policy` refusal (the
        provider's safety or policy system blocked the request), whose words the platform never sends again; `None` for every
        other kind; `byok_key_unavailable` for the own-key egress proxy's refusal (`own_key_unavailable`). From the typed kind and
        the structured code only, never from the response's text."""
        if self.own_key_unavailable:
            return BYOK_KEY_UNAVAILABLE
        return {"auth": PROVIDER_AUTH, "policy": PROVIDER_POLICY}.get(self.kind)


def classify(error: BaseException, model_name: str) -> Transient | Fatal | LimitReached | None:
    """The typed form of `error`, raised by `model_name`'s request (see the module docstring); `None`
    when it is not a provider's error. Only pydantic_ai's `ModelAPIError` (and its `ModelHTTPError`) and a
    raw `httpx.TransportError` are a provider's error: the SDK wraps the client's own errors in it (pydantic_ai 1.107.1
    `models/anthropic.py:_map_api_errors` L244-253, `models/openai.py:_map_api_errors` L183-192: an
    `APIStatusError` of 400 or more becomes `ModelHTTPError(...) from e`, an `APIConnectionError` or a
    timeout `ModelAPIError(message) from e`), so the client's error is its `__cause__`. Those wrappers
    cover the request and the stream open, but inside the stream open only API errors are wrapped
    (`models/anthropic.py:_process_streamed_response` L975-982 and `models/openai.py` L1178-1189 peek at
    the first event under `_map_api_errors`): a body that fails before its first event raises the raw
    `httpx.TransportError` (`ReadTimeout`, `RemoteProtocolError`, ...), which is a `Transient(timeout)`."""
    if isinstance(error, httpx.TransportError):
        # Ported from hermes-agent@0a374d167 agent/error_classifier.py:_TRANSPORT_ERROR_TYPES (L399-405) and
        # `_by_transport` (L939), with changes: by class (every httpx transport error, not the names of
        # some), and straight to the verdict: this error carries no status, no body and no message the
        # patterns could read.
        timed_out = Transient("timeout", model_name=model_name)
        timed_out.__cause__ = error  # no response came: the chain is the transport's own and holds no body
        return timed_out
    if is_empty_stream(error):
        # A 200 stream with no event at all is the provider's server-side failure of this
        # attempt, so 's rule retries it once, then switches (a relayed `upstream_error` body is 's, typed below).
        # Hermes treats an empty response the same way (hermes-agent@0a374d167 agent/error_classifier.py
        # `_EMPTY_PROVIDER_RESPONSE_PATTERNS` -> server error; agent/turn_response_check.py:retry_invalid_response), with
        # changes: matched by class and the SDK's whole sentence, not by patterns, and Hermes's eager fallback, its budget of
        # 3 cut to 1 above a cost threshold and its stop on a repeated empty answer are not taken ('s counts stay: a
        # second empty answer already switches when a fallback is left).
        empty = Transient("server", model_name=model_name)
        empty.__cause__ = error  # the SDK's fixed sentence and no body: nothing of the provider's is in it
        return empty
    # A bare `openai.APIError` is the openai client's in-band error (an error chunk inside a stream that answered 200, the
    # SDK's `_streaming.py`): pydantic_ai maps only the client's connection and status errors, so it comes out unwrapped
    # (H1-01). Its `body` is the error object, read like an HTTP error's.
    if not isinstance(error, (ModelAPIError, OpenAIAPIError, GoogleGenAIAPIError)):
        return None
    # Hermes reads the SDK client's own exception; pydantic_ai's sits on top of it (its message adds the
    # model name, which must not match a pattern), so the client's is read and the chain gives the rest.
    client_error = error.__cause__ if isinstance(error.__cause__, Exception) else error
    status = _extract_status_code(error)
    body = _extract_error_body(error)
    c = _Ctx(client_error, status, body, _build_error_msg(client_error, body), _from_cause_chain(error, _headers_of, None))
    verdict = next((v for v in (stage(c) for stage in _STAGES) if v is not None), None)
    if verdict is None:
        return None
    typed: Transient | Fatal | LimitReached
    if verdict.of == "context":
        typed = ContextExhausted()
    elif verdict.of == "fatal":
        # The own-key egress proxy's refusal, by its exact structured code (never a part of the text)
        typed = Fatal(verdict.kind, model_name=model_name, status=status, thinking_signature=verdict.thinking_signature,
                      own_key_unavailable=c.code == BYOK_KEY_UNAVAILABLE)
    else:
        # The relay's in-band upstream failure, by its structure: the body's code is a wrapper code and the error came inside a
        # stream answered 200 (a Fatal or a context overflow worded under the same code was decided above and is never this).
        relayed = c.code in _WRAPPER_CODES and is_in_band_error(error)
        typed = Transient(verdict.kind, model_name=model_name, status=status, retry_after=retry_after_of(error),
                          relayed_upstream=relayed)
    if status is None and not body:
        # No response came (a timeout, a refused connection): the transport's chain holds no body, and it
        # says what failed (the census's "census exhausted" sits at its end).
        typed.__cause__ = error
    return typed


def is_in_band_error(error: BaseException) -> bool:
    """Whether `error` is the provider's own error event read from a stream that answered with a success status (H1-01,
    C2-02): the SDK client's error carries the event as its `body` and no error status (the anthropic client's
    `APIStatusError` with the stream's 200, wrapped by pydantic_ai as a plain `ModelAPIError`; the openai client's bare
    `APIError`, which has no status at all). An HTTP error (`ModelHTTPError`, status 400 and above), a transport error
    and a timeout are not: they carry no such body, or an error status. Decided from the structure, never from the text."""
    if isinstance(error, ModelHTTPError):
        return False
    status = _from_cause_chain(error, _status_of, None)
    return (status is None or status < 400) and bool(_from_cause_chain(error, _body_of, {}))


EMPTY_STREAM_SENTENCE: Final = "Streamed response ended without content or tool calls"
"""The pinned SDK's sentence for a stream that answered HTTP 200 and whose body holds no event it reads (an empty body, or only
SSE comments, anthropic pings or the openai wire's `[DONE]`): its peek at the first event, while it opens the stream, found none
(pydantic_ai 1.107.1 `models/anthropic.py:_process_streamed_response` L984, `models/openai.py:_process_streamed_response`
L1192). Pinned by tests/contracts/test_sdk_pins.py; matched whole, never as a part (invariant 8)."""


def is_empty_stream(error: BaseException) -> bool:
    """Whether `error` is the SDK's own error for a 200 stream with no event: exactly the class
    `UnexpectedModelBehavior` (not a subclass such as `ContentFilterError`), its message EQUAL to `EMPTY_STREAM_SENTENCE`, and no
    body (the SDK raises it with none: nothing was read). By structure and the whole fixed sentence, never a substring."""
    return (type(error) is UnexpectedModelBehavior and error.message == EMPTY_STREAM_SENTENCE  # noqa: E721 - exact class
            and error.body is None)


_PLAIN_CODE = re.compile(r"[a-z_]{1,64}")
"""The only shape of an in-band error code a log line names: anything else could carry text."""


def in_band_code(error: BaseException) -> str | None:
    """The structured code of the provider's own error event inside a stream that answered 200 (`is_in_band_error`:
    the anthropic wire's `error.type`, the openai wire's `error.code` or `error.type`), lower-cased, when it is plain
    (`[a-z_]{1,64}`); `None` for any other error or shape. Never the event's message or body: a warning names this so the next
    relay fault can be told apart from the logs."""
    if not is_in_band_error(error):
        return None
    code = _extract_error_code(_extract_error_body(error)).lower()
    return code if _PLAIN_CODE.fullmatch(code) else None


def retry_after_of(error: BaseException) -> float | None:
    """The wait a provider asked for, in seconds: its `Retry-After` header, else a `retry_after` in its
    error body; capped at 600 s; `None` when it asked for none, or for 0 or a time already past."""
    # Ported from hermes-agent@0a374d167 agent/turn_recovery.py:compute_error_backoff (L1424-1448), with
    # changes: the headers and the body are read along the error's cause chain (pydantic_ai's error sits
    # on the client's), and a wait of 0 or less is `None` here, before the backoff is picked.
    retry_after = parse_retry_after_seconds(_from_cause_chain(error, _headers_of, None))
    if retry_after is None:
        error_body = _extract_error_body(error)
        nested = error_body.get("error")
        payload = nested if isinstance(nested, dict) else error_body
        retry_after = parse_retry_after_seconds(payload.get("retry_after"))
    if retry_after is None:
        return None
    retry_after = min(retry_after, RETRY_AFTER_CAP_S)
    return retry_after if retry_after > 0 else None


# -------------------------------------------------------------------------------------------------
# Verdicts: Hermes's `FailoverReason` values mapped to our classes and kinds.
# -------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class _Verdict:
    of: Literal["transient", "fatal", "context"]
    kind: str = ""
    thinking_signature: bool = False


# Hermes reason -> ours: rate_limit and upstream_rate_limit -> rate_limit; overloaded (and the memory
# ceiling) -> overloaded; server_error (and an empty response) -> server; timeout -> timeout;
# context_overflow and payload_too_large -> the CONTEXT stop; auth and auth_permanent -> auth; billing ->
# billing; provider_policy_blocked and content_policy_blocked -> policy; model_not_found -> not_found;
# format_error -> bad_request; thinking_signature -> bad_request, marked (repaired once, `model.py`).
_V_RATE_LIMIT = _Verdict("transient", "rate_limit")
_V_OVERLOADED = _Verdict("transient", "overloaded")
_V_SERVER_ERROR = _Verdict("transient", "server")
_V_TIMEOUT = _Verdict("transient", "timeout")
_V_CONTEXT_OVERFLOW = _Verdict("context")
_V_AUTH = _Verdict("fatal", "auth")
_V_BILLING = _Verdict("fatal", "billing")
_V_POLICY_BLOCKED = _Verdict("fatal", "policy")
_V_MODEL_NOT_FOUND = _Verdict("fatal", "not_found")
_V_FORMAT_ERROR = _Verdict("fatal", "bad_request")
_V_THINKING_SIGNATURE = _Verdict("fatal", "bad_request", thinking_signature=True)


# -------------------------------------------------------------------------------------------------
# Pattern tables (lowercased substrings).
# Ported from hermes-agent@0a374d167 agent/error_classifier.py (L102-435), verbatim, the tables our
# stages read.
# -------------------------------------------------------------------------------------------------

# Billing exhaustion (not transient rate limit). "out of extra usage" is the
# Anthropic OAuth Pro/Max overage bucket depleted (HTTP 400).
# The Nous gateway's own words for "the free tier will not serve this" — a billing wall for a
# named account, the tier refusing for an anonymous one (see ``_WELCOME_403_NAMED_PATTERNS``).
_FREE_TIER_REFUSAL_PATTERNS = ("model_not_supported_on_free_tier", "not available on the free tier")
_BILLING_PATTERNS = (
    "insufficient credits", "insufficient_quota", "insufficient balance", "credit balance",
    "credits exhausted", "credits have been exhausted", "requires available credits",
    "account balance is too low", "no usable credits", "top up your credits", "payment required",
    "billing hard limit", "exceeded your current quota", "account is deactivated", "plan does not include",
    "out of extra usage", "out of funds", "run out of funds", "balance_depleted",
    # OpenRouter org-level monthly cap arrives as 403 "Budget limit exceeded (monthly limit)" (#107166):
    # account exhaustion, not a credential problem.
    "budget limit exceeded",
    *_FREE_TIER_REFUSAL_PATTERNS,
    # LiteLLM proxies word a hard cap as "hard billing limit" (structured twin:
    # ``terminal_quota_exhausted`` in _BILLING_ERROR_CODES). "terminal billing
    # limit" free text is NOT matched: substring rules can't negate the
    # "non-terminal billing limit" wording, and the structured code covers it.
    "hard billing limit",
)

# xAI's Grok credit-exhaustion code arrives as HTTP 403, not 402. Provider-
# scoped on purpose: other providers' billing codes on a 403 stay auth failures.
_XAI_SPENDING_LIMIT_ERROR_CODE = "personal-team-blocked:spending-limit"

# Structured codes meaning the account cannot serve paid traffic.
_BILLING_ERROR_CODES = frozenset({
    "insufficient_quota", "billing_not_active", "payment_required", "insufficient_credits",
    "no_usable_credits", "balance_depleted", "model_not_supported_on_free_tier",
    "member_spend_cap_exceeded", "terminal_quota_exhausted", _XAI_SPENDING_LIMIT_ERROR_CODE,
    # OpenAI (and OpenAI-compatible aggregators) spend/usage-limit family:
    # a credit balance or an org/project spend or usage cap is exhausted —
    # terminal for this credential until limits are raised.
    "credit_balance_exhausted", "organization_spend_limit_exceeded",
    # An OpenAI-compatible aggregator's empty account, sent as HTTP 403 {"code": "INSUFFICIENT_BALANCE"}: out of credit,
    # not a refused key, so the request goes on to a model on another account.
    "insufficient_balance",
    "organization_usage_limit_exceeded", "project_spend_limit_exceeded",
    # Nous paid model behind an empty credit balance arrives as a 404 (#115702).
    "insufficient_credits_for_paid_model",
})

# Transient rate limiting. Bedrock "Throttling error: Too many tokens" also
# contains an overflow phrase; rate limit is matched first so throttle wins.
_RATE_LIMIT_PATTERNS = (
    "rate limit", "rate_limit", "too many requests", "throttled", "requests per minute",
    "tokens per minute", "requests per day", "try again in", "please retry after",
    "resource exhausted", "resource_exhausted", "resource-exhausted", "resourceexhausted",
    "rate increased too quickly", "throttlingexception", "too many concurrent requests",
    "servicequotaexceededexception", "throttling",
)

# Server busy, credential fine: back off on the same key, never rotate. Z.AI/
# Zhipu reuse HTTP 429 for this, so the 429 path checks these first. Kept narrow
# so a plain "you have been rate-limited" doesn't land here. (#14038, #15297)
_OVERLOADED_PATTERNS = (
    "overloaded", "temporarily overloaded", "service is temporarily overloaded",
    "service may be temporarily overloaded", "server is overloaded", "server overloaded",
    "server overload", "server_overload",
    "service overloaded", "service is overloaded", "upstream overloaded", "currently overloaded",
    # CommandCode's 429 body for an unavailable upstream model — the key is healthy (#117111).
    "upstream model provider is temporarily unavailable. please try again in a moment.",
    "at capacity", "over capacity",
)

# Usage-limit patterns that need disambiguation (billing OR rate_limit), and
# the signals that mark such a limit as transient (periodic quota, not billing).
_USAGE_LIMIT_PATTERNS = ("usage limit", "quota", "limit exceeded", "key limit exceeded")
_USAGE_LIMIT_TRANSIENT_SIGNALS = (
    "try again", "retry", "resets at", "reset in", "resets in", "reset after", "available in",
    "wait", "requests remaining", "periodic", "window", "per minute", "per second",
)

# 413 detected from message text (proxies embed the status or re-wrap
# Anthropic's "request_too_large" type without one).
_PAYLOAD_TOO_LARGE_PATTERNS = (
    "request entity too large", "payload too large", "error code: 413", "request_too_large",
    # Normally arrives with an HTTP 413 status (handled by the status path), but aggregators/proxies can
    # re-wrap it into a plain message with no status attribute — route it to the same compression recovery.
    # (port of anomalyco/opencode#37848)
    "request exceeds the maximum size",
)

# Local-inference memory/resource-ceiling rejections (oMLX/MLX memory guard,
# llama.cpp/vLLM OOM, Metal/CUDA allocation ceilings). The server aborts on a
# prefill memory PEAK, not a window limit, yet its remediation tail says
# "reduce context length" — so without this list the request routes into
# compression, which cannot lower a prefill peak: it burns the compression
# budget, re-hits the wedged server each attempt and ends in a session reset.
# Every token names memory/allocation in BYTES, never a token count, so the
# list is disjoint from _CONTEXT_OVERFLOW_PATTERNS. Must be checked BEFORE
# both overflow AND the usage-limit disambiguation ("memory limit exceeded"
# contains "limit exceeded", which would otherwise read as billing). oMLX
# reworded the accounting sentence in 0.5.7 ("predicted peak would require /
# exceed"); the 0.5.6 wording is still in the field, so both stay. (#52261)
_MEMORY_CEILING_PATTERNS = (
    "memory guard", "memory limit exceeded", "memory_guard_tier", "dynamic ceiling",
    "memory ceiling", "available memory", "out of memory", "insufficient memory",
    "prefill would require", "predicted peak would", "prefill safety cap", "metal_cap",
)

# Structured codes identifying the same rejection at the source, before an
# OpenAI-compatible proxy flattens the body and drops the wording.
_MEMORY_CEILING_ERROR_CODES = frozenset({
    "prefill_memory_exceeded", "prefill_memory_aborted", "omlx_prefill_memory_exceeded",
})

# Bare "max_tokens" is load-bearing: the output-cap-retry path keys off it;
# empty-response advisories mentioning it are intercepted earlier. Groups:
# generic; vLLM; Ollama; llama.cpp; Chinese; Z.AI (1210); Bedrock; Together.
_CONTEXT_OVERFLOW_PATTERNS = (
    "context length", "context size", "maximum context", "token limit", "too many tokens",
    "reduce the length", "exceeds the limit", "context window", "prompt is too long",
    "prompt exceeds max length", "max_tokens", "maximum number of tokens",
    "exceeds the max_model_len", "max_model_len", "prompt length", "input is too long", "maximum model length",
    "context length exceeded", "truncating input",
    "slot context", "n_ctx_slot",
    "超过最大长度", "上下文长度",
    "tokens in request more than max tokens allowed",
    "input is too long", "max input token", "input token", "exceeds the maximum number of input tokens",
    # Together/Fireworks-style: "Input length 131393 exceeds the maximum allowed input length of 131040
    # tokens."  No other pattern in this list matches that wording. (port of anomalyco/opencode#37848)
    "maximum allowed input length",
)

_MODEL_NOT_FOUND_PATTERNS = (
    "is not a valid model", "invalid model", "model not found", "model_not_found", "does not exist",
    "no such model", "unknown model", "unsupported model", "no endpoints found that support tool use",
)

# Qwen/vLLM chat-template "No user query found". Shared by the invalid-body
# table (→ format_error) and the llama.cpp grammar guard so they cannot drift.
_NO_USER_QUERY_SIGNAL = "no user query found"

# Deterministic rejections of the *transcript* (e.g. a content-less assistant
# stub after a dead stream). NOT overflow — input may be tiny and compression
# cannot invent a missing turn — so fail fast as format_error.
_INVALID_MESSAGE_BODY_PATTERNS = (
    "must have non-empty content", "messages must have non-empty", "invalid_request_body",
    "text content blocks must be non-empty", "content field is required",
    "messages: at least one message is required", _NO_USER_QUERY_SIGNAL,
)

# Malformed request, identical on every retry. Some gateways (codex.nekos.me)
# return these as 5xx, so the 5xx path also checks them.
_REQUEST_VALIDATION_PATTERNS = (
    "unknown parameter", "unsupported parameter", "unrecognized request argument",
    "invalid_request_error", "unknown_parameter", "unsupported_parameter",
)

# OpenRouter 404 when the account data policy excludes the only endpoint. Not
# model_not_found: the model exists, fallback can't help, body has the fix URL.
_PROVIDER_POLICY_BLOCKED_PATTERNS = (
    "no endpoints available matching your guardrail", "no endpoints available matching your data policy",
    "no endpoints found matching your data policy",
)

# Upstream account ban relayed by an aggregator, often as HTTP 200 + an SSE error
# event (no status): permanent for this account, so never the transient retry ladder.
_ACCOUNT_POLICY_BLOCK_PATTERNS = ("blocked for a previous policy violation",)

# Per-prompt safety-filter blocks: deterministic for the unchanged request, so
# fallback immediately. Each phrase is verbatim from one provider (Codex cyber
# flags #18028, OpenAI moderation, Anthropic safety, Azure token, MiniMax
# #32421, CommandCode gateway moderation #115218) — never a generic word like
# "policy" that collides with billing/auth.
# "content_filter" deliberately excludes the space variant seen in echoed config.
_CONTENT_POLICY_BLOCKED_PATTERNS = (
    "flagged for possible cybersecurity risk", "trusted access for cyber",
    "violates our usage policies", "violates openai's usage policies", "your request was flagged by",
    "prompt was flagged by our safety", "responses cannot be generated due to safety",
    "content_filter", "responsibleaipolicyviolation", "new_sensitive",
    "content exists risk",
)

# Anthropic thinking-block 400 wordings (see _provider_special_cases).
_THINKING_MUTATION_WORDS = ("signature", "cannot be modified", "must remain as they were")

# Auth patterns (non-status-code signals).
_AUTH_PATTERNS = (
    "invalid api key", "invalid_api_key", "gateway_auth_failed", "authentication", "unauthorized",
    "forbidden", "invalid token", "token expired", "token revoked", "access denied",
    # Codex backend rejecting an OAuth access token without a usable
    # ``chatgpt_account_id`` claim; arrives as a bare ``detail`` string.
    "failed to extract accountid from token",
)

# Empty-response advisories (OpenRouter / nano-gpt). Checked before overflow
# because the text often mentions "max_tokens" (caused compression spirals).
_EMPTY_PROVIDER_RESPONSE_PATTERNS = (
    "returned an empty response", "empty response despite retries", "provider returned an empty response",
    "model returning empty responses", "empty response stream",
)

# Timeout wording from generic exception types the type heuristics would miss.
_TIMEOUT_MESSAGE_PATTERNS = (
    "timed out", "turn timed out", "request timed out", "deadline exceeded", "operation timed out",
    "upstream timed out",
)

# Connect/DNS failures from generic exception types with no status. EXCLUDES
# mid-stream disconnects (_SERVER_DISCONNECT_PATTERNS may route large sessions
# to compression; a never-established connection cannot be an overflow).
# Groups: TCP connect; DNS (Python/glibc/macOS/Node); undici bridge; Envoy.
_CONNECTION_MESSAGE_PATTERNS = (
    "connection refused", "econnrefused", "no route to host", "network is unreachable", "network unreachable",
    "name or service not known", "temporary failure in name resolution", "nodename nor servname provided",
    "getaddrinfo failed", "getaddrinfo enotfound", "eai_again",
    "fetch failed", "failed to fetch",
    "upstream connect error",
)

# SSL names keep provider-wrapped SSL errors (chain lost) as transport, not
# unknown; OpenAI SDK errors are not subclasses of Python builtins.
_TRANSPORT_ERROR_TYPES = frozenset({
    "ReadTimeout", "ConnectTimeout", "PoolTimeout", "ConnectError", "RemoteProtocolError",
    "ConnectionError", "ConnectionResetError", "ConnectionAbortedError", "BrokenPipeError",
    "TimeoutError", "ReadError", "ServerDisconnectedError",
    "SSLError", "SSLZeroReturnError", "SSLWantReadError", "SSLWantWriteError", "SSLEOFError", "SSLSyscallError",
    "APIConnectionError", "APITimeoutError",
})

# Ambiguous disconnects (no status): transient hiccup OR a gateway dropping an
# oversized request. A large session + one of these → context-overflow path.
_SERVER_DISCONNECT_PATTERNS = (
    "server disconnected", "peer closed connection", "connection reset by peer", "connection was closed",
    "network connection lost", "unexpected eof", "incomplete chunked read",
)


def _first_match(error_msg: str, rules: Sequence[tuple[Sequence[str], _Verdict]]) -> Optional[_Verdict]:
    """Verdict of the first rule whose pattern list hits ``error_msg``."""
    # Ported from hermes-agent@0a374d167 agent/error_classifier.py:_first_match (L576-581), with changes:
    # a verdict is a value, never a callable (Hermes's `_billing_hints` adds context we do not keep).
    for patterns, verdict in rules:
        if any(p in error_msg for p in patterns):
            return verdict
    return None


# Ported from hermes-agent@0a374d167 agent/error_classifier.py (L593-610, L617-631, L635-662), the rule
# tables, with changes: the rules for shapes our wires cannot send are not taken (images, role
# alternation, stream rendering), and the provider-scoped codes of the two anthropic wires are merged.

# Overflow signals arriving as 5xx (llama.cpp reports overflow as 500; busy /
# model-load OOM as 503). Empty-response advisories must not enter compression.
_OVERFLOW_AS_5XX_RULES = (
    (_EMPTY_PROVIDER_RESPONSE_PATTERNS, _V_SERVER_ERROR), (_MEMORY_CEILING_PATTERNS, _V_OVERLOADED),
    (_CONTEXT_OVERFLOW_PATTERNS, _V_CONTEXT_OVERFLOW),
)

# 404: Nous API surfaces credit depletion as a paid model vanishing from the
# Free Tier (billing, not missing model); policy block before model_not_found.
_404_RULES = (
    (_BILLING_PATTERNS, _V_BILLING), (_PROVIDER_POLICY_BLOCKED_PATTERNS, _V_POLICY_BLOCKED),
    (_MODEL_NOT_FOUND_PATTERNS, _V_MODEL_NOT_FOUND),
)

# 400 tail after the deterministic request-shape checks. Some providers return
# model-not-found / rate-limit / billing as 400 instead of 404/429/402.
_400_TAIL_RULES = _OVERFLOW_AS_5XX_RULES + (
    (_PROVIDER_POLICY_BLOCKED_PATTERNS, _V_POLICY_BLOCKED), (_MODEL_NOT_FOUND_PATTERNS, _V_MODEL_NOT_FOUND),
    (_RATE_LIMIT_PATTERNS, _V_RATE_LIMIT), (_BILLING_PATTERNS, _V_BILLING),
)

# Status-less message path, head (before usage-limit disambiguation).
_MESSAGE_HEAD_RULES = ((_MEMORY_CEILING_PATTERNS, _V_OVERLOADED),
                       (_PAYLOAD_TOO_LARGE_PATTERNS, _V_CONTEXT_OVERFLOW))

# Status-less tail. Overload before rate_limit/billing so "overloaded" backs off
# instead of rotating; policy block before model_not_found; timeout/connection
# wording last, classified as transport (never compression).
_MESSAGE_TAIL_RULES = (
    (_OVERLOADED_PATTERNS, _V_OVERLOADED), (_BILLING_PATTERNS, _V_BILLING),
    (_RATE_LIMIT_PATTERNS, _V_RATE_LIMIT), (_EMPTY_PROVIDER_RESPONSE_PATTERNS, _V_SERVER_ERROR),
    (_CONTEXT_OVERFLOW_PATTERNS, _V_CONTEXT_OVERFLOW), (_AUTH_PATTERNS, _V_AUTH),
    (_PROVIDER_POLICY_BLOCKED_PATTERNS, _V_POLICY_BLOCKED), (_MODEL_NOT_FOUND_PATTERNS, _V_MODEL_NOT_FOUND),
    (_TIMEOUT_MESSAGE_PATTERNS, _V_TIMEOUT), (_CONNECTION_MESSAGE_PATTERNS, _V_TIMEOUT),
)

# Structured error code → verdict.
_ERROR_CODE_VERDICTS: dict[str, _Verdict] = {
    **dict.fromkeys(("resource_exhausted", "throttled", "rate_limit_exceeded"), _V_RATE_LIMIT),
    **dict.fromkeys(_BILLING_ERROR_CODES, _V_BILLING),
    **dict.fromkeys(("model_not_found", "model_not_available", "invalid_model"), _V_MODEL_NOT_FOUND),
    **dict.fromkeys(("context_length_exceeded", "max_tokens_exceeded"), _V_CONTEXT_OVERFLOW),
    **dict.fromkeys(_MEMORY_CEILING_ERROR_CODES, _V_OVERLOADED),
}

# Provider-native codes that arrive as a bare ``{"error": {"code": …}}`` body (no HTTP status, no
# prose): Hermes's `_PROVIDER_CODE_VERDICTS` for the "anthropic" and "openai" families, merged (the
# codes do not collide, and the gateway serves those two wires only).
# `upstream_error` (live round 1, 2026-11-16): anthropic relays a failed
# upstream as HTTP 200, six `message_start` events with zero usage, then `event: error` of this type ("Upstream request failed").
# names Anthropic's relayed `api_error` as a transient in-band error and defers to this classifier, so adding this code is
# within the same mechanism; the verdict is ours (Hermes has no such code). It is a generic wrapper name, so `_by_error_code` lets
# the message stage's fail-fast and limit verdicts decide first for it (`_WRAPPER_CODES`), as Hermes scopes codes per provider
# family "so a coincidentally named code from another backend stays unknown" (agent/error_classifier.py L645-656, #70414).
_PROVIDER_CODE_VERDICTS: dict[str, _Verdict] = {
    "server_error": _V_SERVER_ERROR, "api_error": _V_SERVER_ERROR, "rate_limit_error": _V_RATE_LIMIT,
    "upstream_error": _V_SERVER_ERROR,
}
# Codes that only say a relay's upstream failed, whatever failed there: the message's own context-overflow, billing, auth or policy
# verdict (`_by_message`) wins over the code's, and only a message it does not recognise takes the code's server error.
_WRAPPER_CODES = frozenset({"upstream_error"})

# Generic ``invalid_request_error`` is deliberately NOT a 400 validation
# signal — OpenAI stamps it on genuine overflow 400s too.
_400_VALIDATION_CODES = {"unknown_parameter", "unsupported_parameter"}
_5XX_VALIDATION_CODES = _400_VALIDATION_CODES | {"invalid_request_error"}
_400_VALIDATION_PATTERNS = tuple(p for p in _REQUEST_VALIDATION_PATTERNS if p != "invalid_request_error")


# -------------------------------------------------------------------------------------------------
# The classification pipeline.
# -------------------------------------------------------------------------------------------------


@dataclass
class _Ctx:
    """Everything the classifier stages need about one failed call."""

    # Ported from hermes-agent@0a374d167 agent/error_classifier.py:_Ctx (L667-695), with changes: no
    # provider, model, route or session size (our stages do not read them), and the headers are given.
    error: BaseException
    status_code: Optional[int]
    body: dict[str, Any]
    msg: str  # lowercased str(error) + body message(s)
    headers: Any

    def __post_init__(self) -> None:
        self.error_type = type(self.error).__name__
        self.error_code = _extract_error_code(self.body)
        self.code = self.error_code.lower()


def _provider_special_cases(c: _Ctx) -> Optional[_Verdict]:
    """Highest-priority provider-specific shapes that a status code would misroute."""
    # Ported from hermes-agent@0a374d167 agent/error_classifier.py:_provider_special_cases (L822-873), the
    # two status-agnostic policy rules (L828-834) and the two thinking-signature rules (L842-850, 02.57); the
    # Nous, Codex masked-replay, long-context, llama.cpp and xAI shapes are not taken. Changes: the OpenAI
    # Responses code is the plain 400 (`bad_request`), where Hermes strips its encrypted reasoning item (a wire
    # not built here); it is kept for its place, before the Anthropic rule its text would also match.
    msg, status = c.msg, c.status_code
    # Safety refusal before status classification so a 400 block isn't downgraded
    # to format_error and a status-less block isn't left retryable (#18028).
    if any(p in msg for p in _CONTENT_POLICY_BLOCKED_PATTERNS):
        return _V_POLICY_BLOCKED
    # Status-agnostic: the stream-relayed ban has no status, and a 403 variant is not a bad key.
    if any(p in msg for p in _ACCOUNT_POLICY_BLOCK_PATTERNS):
        return _V_POLICY_BLOCKED
    # OpenAI Responses rejects a stale encrypted-reasoning replay with this code (#70595). It contains
    # both "thinking" and "signature", so it must beat the Anthropic heuristic below: that recovery
    # strips Anthropic thinking blocks and resends the same encrypted item forever.
    if status == 400 and (c.code == "thinking_signature_invalid" or "thinking_signature_invalid" in msg):
        return _V_FORMAT_ERROR
    # Anthropic thinking-block 400s (signature mismatch after transcript
    # mutation). Not gated on provider — OpenRouter proxies Anthropic errors.
    if status == 400 and "thinking" in msg and any(p in msg for p in _THINKING_MUTATION_WORDS):
        return _V_THINKING_SIGNATURE
    return None


def _by_error_code(c: _Ctx) -> Optional[_Verdict]:
    """Structured error codes from the response body."""
    # Ported from hermes-agent@0a374d167 agent/error_classifier.py:_by_error_code (L886-896), with
    # changes: the provider's codes are the merged table, and the Codex stream code is not taken.
    if c.code in _WRAPPER_CODES:
        worded = _by_message(c)
        if worded is not None and worded.of in ("context", "fatal"):
            return worded
    return _ERROR_CODE_VERDICTS.get(c.code) or _PROVIDER_CODE_VERDICTS.get(c.code)


def _by_message(c: _Ctx) -> Optional[_Verdict]:
    """Message patterns when no status code settled it; status-less usage
    limits get the same disambiguation as 402."""
    # Ported from hermes-agent@0a374d167 agent/error_classifier.py:_by_message (L899-906), verbatim.
    head = _first_match(c.msg, _MESSAGE_HEAD_RULES)
    if head is not None:
        return head
    usage_limit = any(p in c.msg for p in _USAGE_LIMIT_PATTERNS)
    return _classify_402(c.msg) if usage_limit else _first_match(c.msg, _MESSAGE_TAIL_RULES)


def _by_transport(c: _Ctx) -> Optional[_Verdict]:
    """Disconnect and transport-type heuristics, in that order."""
    # Ported from hermes-agent@0a374d167 agent/error_classifier.py:_by_transport (L909-940), with changes:
    # a disconnect is a timeout whatever the session's size (the gateway does not guess an overflow from
    # it: fit and bound is 02.53's), and the SSL and stale-call rules are not taken (an SSL error type is
    # a transport error, so a timeout, as in Hermes's type list).
    if any(p in c.msg for p in _SERVER_DISCONNECT_PATTERNS) and not c.status_code:
        return _V_TIMEOUT
    transport = c.error_type in _TRANSPORT_ERROR_TYPES or isinstance(c.error, (TimeoutError, ConnectionError, OSError))
    return _V_TIMEOUT if transport else None


def _by_status(c: _Ctx) -> Optional[_Verdict]:
    """HTTP status code with message-aware refinement (unlisted 4xx/5xx → generic)."""
    # Ported from hermes-agent@0a374d167 agent/error_classifier.py:_by_status (L943-949), verbatim.
    status = c.status_code
    if status is None:
        return None
    default = _V_FORMAT_ERROR if 400 <= status < 500 else _V_SERVER_ERROR if 500 <= status < 600 else None
    return _STATUS_HANDLERS[status](c) if status in _STATUS_HANDLERS else default


# Stage order: provider-specific special cases → HTTP status → structured error code → message
# patterns → transport types → not a provider's error (Hermes: unknown, retried; here raised unchanged).
_STAGES: Sequence[Callable[[_Ctx], Optional[_Verdict]]] = (
    _provider_special_cases, _by_status, _by_error_code, _by_message, _by_transport,
)


# -------------------------------------------------------------------------------------------------
# Status code handlers.
# Ported from hermes-agent@0a374d167 agent/error_classifier.py (L1012-1220), with the changes each names.
# -------------------------------------------------------------------------------------------------

# Structured codes some gateways put on a 403 that mean "the upstream is down,
# retry later" — not a credential refusal (#75388). Checked before the auth
# default so the configured retry budget applies and no credential is benched.
_403_TRANSIENT_CODES = frozenset({"upstream_unavailable"})


def _status_403(c: _Ctx) -> _Verdict:
    # Changes: the xAI and WAF-page rules are not taken (a WAF's 403 stays auth, still Fatal).
    if c.code in _403_TRANSIENT_CODES:
        return _V_OVERLOADED
    # Changes: a structured billing code on a 403 is billing too, as on a 402, 404 or 429 (an empty account, not a bad key).
    # OpenRouter 403 "key limit exceeded" and similar plan/credit exhaustion are billing.
    billing = c.code in _BILLING_ERROR_CODES or any(p in c.msg for p in ("key limit exceeded", "spending limit") + _BILLING_PATTERNS)
    if billing:
        return _V_BILLING
    return _V_AUTH


def _status_404(c: _Ctx) -> _Verdict:
    # Changes: a 404 that names nothing is `not_found` (Fatal), where Hermes keeps it `unknown` and
    # retries; the same request reaches the same missing path again.
    # Structured billing code first, as in _status_429: this handler always returns,
    # so _by_error_code never sees it; a bare "Not Found" message has nothing to match.
    if c.code in _BILLING_ERROR_CODES:
        return _V_BILLING
    return _first_match(c.msg, _404_RULES) or _V_MODEL_NOT_FOUND


def _status_429(c: _Ctx) -> _Verdict:
    # Changes: the OpenRouter upstream rule and the reset-window context are not taken.
    # A structured billing code is decisive: LiteLLM stamps
    # ``terminal_quota_exhausted`` (a hard cap, not throttling) on 429s, and
    # this handler always returns, so _by_error_code never sees the code.
    if c.code in _BILLING_ERROR_CODES:
        return _V_BILLING
    # Z.AI/Zhipu reuse 429 for server-wide overload: back off on the same
    # key instead of burning the pool (#14038).
    if any(p in c.msg for p in _OVERLOADED_PATTERNS):
        return _V_OVERLOADED
    # Quota walls as 429 (Anthropic ``usage_limit_reached``, "quota", billing
    # phrases) are billing ONLY when the body is not itself a rate-limit phrase
    # ("Rate limit exceeded" contains "limit exceeded") and carries no reset/
    # retry signal (#93419, #39441).
    quota_wall = c.code == "usage_limit_reached" or any(
        p in c.msg for p in ("usage_limit_reached",) + _USAGE_LIMIT_PATTERNS + _BILLING_PATTERNS
    )
    explicit_rate_limit = any(p in c.msg for p in _RATE_LIMIT_PATTERNS)
    if quota_wall and not explicit_rate_limit and not _has_usage_limit_transient_signal(c.msg, c.body, c.headers):
        return _V_BILLING
    return _V_RATE_LIMIT


def _status_5xx(c: _Ctx) -> _Verdict:
    # Changes: the Codex server-injected parameter exception is not taken.
    # Request-validation errors as 5xx (codex.nekos.me) fail fast instead of
    # retry-flooding.
    validation = any(p in c.msg for p in _REQUEST_VALIDATION_PATTERNS) or c.code in _5XX_VALIDATION_CODES
    if validation:
        return _V_FORMAT_ERROR
    return _first_match(c.msg, _OVERFLOW_AS_5XX_RULES) or _V_SERVER_ERROR


def _classify_402(error_msg: str) -> _Verdict:
    """Disambiguate 402: "usage limit, try again in 5 minutes" is a periodic quota, not billing."""
    transient = any(p in error_msg for p in _USAGE_LIMIT_PATTERNS) and any(
        p in error_msg for p in _USAGE_LIMIT_TRANSIENT_SIGNALS
    )
    return _V_RATE_LIMIT if transient else _V_BILLING


def _classify_400(c: _Ctx) -> _Verdict:
    """400 Bad Request — request-shape rejections, overflow, or generic."""
    # Changes: the image, Codex entitlement, encrypted-replay, reasoning, server-injected parameter,
    # malformed tool-argument and role-alternation rules are not taken (each is `bad_request` here,
    # the plain 400), nor the large-session overflow guess on a bare 400.
    msg, code = c.msg, c.code
    # Before overflow: GPT-5's "Unsupported parameter: 'max_tokens'" contains it.
    if any(p in msg for p in _400_VALIDATION_PATTERNS) or code in _400_VALIDATION_CODES:
        return _V_FORMAT_ERROR
    # Malformed message array before overflow: input can be tiny and compression
    # cannot fix it. litellm/Bedrock proxies use errorCode=INVALID_REQUEST_BODY.
    if any(p in msg for p in _INVALID_MESSAGE_BODY_PATTERNS) or code == "invalid_request_body":
        return _V_FORMAT_ERROR
    # Memory ceiling by code: _by_status runs before _by_error_code, so a
    # 400 whose wording a proxy stripped would fall through to format_error.
    if code in _MEMORY_CEILING_ERROR_CODES:
        return _V_OVERLOADED
    return _first_match(msg, _400_TAIL_RULES) or _V_FORMAT_ERROR


# 401 not retryable on its own. 408 is retry-safe (RFC 9110 §15.5.9; proxies emit it when generation
# outruns the read window). Unlisted 4xx → format_error, 5xx → server_error.
_STATUS_HANDLERS: dict[int, Callable[[_Ctx], _Verdict]] = {
    400: _classify_400, 401: lambda c: _V_AUTH, 402: lambda c: _classify_402(c.msg),
    403: _status_403, 404: _status_404, 408: lambda c: _V_TIMEOUT, 413: lambda c: _V_CONTEXT_OVERFLOW,
    429: _status_429, 500: _status_5xx, 502: _status_5xx,
    503: lambda c: _first_match(c.msg, _OVERFLOW_AS_5XX_RULES) or _V_OVERLOADED,
    529: lambda c: _first_match(c.msg, _OVERFLOW_AS_5XX_RULES) or _V_OVERLOADED,
}


# -------------------------------------------------------------------------------------------------
# Helpers.
# Ported from hermes-agent@0a374d167 agent/error_classifier.py (L1225-1238, L1312-1465), verbatim
# unless a change is named.
# -------------------------------------------------------------------------------------------------

_RESET_FIELDS = ("resets_in_seconds", "resets_at", "reset_at", "retry_after")
_RESET_HEADERS = ("retry-after", "Retry-After", "x-ratelimit-reset", "X-RateLimit-Reset")


def _has_usage_limit_transient_signal(error_msg: str, body: dict[str, Any], response_headers: Any) -> bool:
    """Whether a usage-limit response identifies a reset window (message, body fields, or headers)."""
    if any(pattern in error_msg for pattern in _USAGE_LIMIT_TRANSIENT_SIGNALS):
        return True
    payloads = [p for p in (body, _error_obj(body)) if isinstance(p, dict)]
    if any(payload.get(f) not in (None, "") for payload in payloads for f in _RESET_FIELDS):
        return True
    if response_headers and hasattr(response_headers, "get"):
        return any(response_headers.get(h) not in (None, "") for h in _RESET_HEADERS)
    return False


def _error_obj(body: Any) -> dict[str, Any]:
    """``body["error"]`` when it is a dict, else ``{}``."""
    err = body.get("error") if isinstance(body, dict) else None
    return err if isinstance(err, dict) else {}


def _json_dict(text: Any) -> Optional[dict[str, Any]]:
    """Parse a JSON object string; None for non-strings, blanks, invalid JSON or non-objects."""
    if not (isinstance(text, str) and text.strip()):
        return None
    try:
        inner = json.loads(text)
    except (json.JSONDecodeError, TypeError):
        return None
    return inner if isinstance(inner, dict) else None


def _build_error_msg(error: BaseException, body: Any) -> str:
    """Lowercased str(error) + body message (OpenAI SDK's APIStatusError.__str__ omits the body, so it
    is appended)."""
    # Changes: the OpenRouter-wrapped upstream message is not read.
    raw_msg = str(error).lower()
    body_msg = ""
    if isinstance(body, dict):
        err_obj = _error_obj(body)
        body_msg = str(err_obj.get("message") or "").lower() or str(body.get("message") or "").lower()
    parts = [raw_msg]
    if body_msg and body_msg not in raw_msg:
        parts.append(body_msg)
    return " ".join(parts)


def _body_message_candidates(body: dict[str, Any]) -> Iterator[Any]:
    """Body message fields in priority order (OpenAI, flat, litellm/Bedrock proxy, FastAPI shapes)."""
    yield _error_obj(body).get("message")
    yield body.get("message")
    yield body.get("errorMessage")
    args = body.get("errorArgs")
    yield args.get("reason") if isinstance(args, dict) else None
    detail = body.get("detail")
    yield detail.get("message") if isinstance(detail, dict) else detail if isinstance(detail, str) else None


def _from_cause_chain(error: BaseException, pick: Callable[[Any], Any], default: Any) -> Any:
    """First non-None ``pick(exc)`` over the error and its __cause__/__context__ chain (max 5 deep)."""
    current: BaseException = error
    for _ in range(5):
        found = pick(current)
        if found is not None:
            return found
        cause = getattr(current, "__cause__", None) or getattr(current, "__context__", None)
        if cause is None or cause is current:
            break
        current = cause
    return default


def _status_of(exc: Any) -> Optional[int]:
    code = getattr(exc, "status_code", None)
    if isinstance(code, int) and not isinstance(code, bool):
        return code
    code = getattr(exc, "status", None)  # some SDKs use .status; google-genai puts symbolic string in .status and int in .code
    if isinstance(code, int) and not isinstance(code, bool) and 100 <= code < 600:
        return code
    code = getattr(exc, "code", None)
    return code if isinstance(code, int) and not isinstance(code, bool) and 100 <= code < 600 else None


def _body_of(exc: Any) -> Optional[dict[str, Any]]:
    body = getattr(exc, "body", None)
    if isinstance(body, dict):
        return body
    details = getattr(exc, "details", None)
    if isinstance(details, dict):
        return details
    response = getattr(exc, "response", None)
    try:
        json_body = response.json() if response is not None else None
    except Exception:
        return None
    return json_body if isinstance(json_body, dict) else None


def _headers_of(exc: Any) -> Any:
    headers = getattr(getattr(exc, "response", None), "headers", None)
    return headers if headers and hasattr(headers, "get") else None


def _status_code_from_body(body: Any) -> Optional[int]:
    """Numeric HTTP error status (400-599) from ``error.code``/``code`` in a structured body."""
    if not isinstance(body, dict):
        return None
    error_obj = _error_obj(body)
    candidates = [error_obj.get(k) for k in ("status_code", "status", "http_status", "code")] + [body.get("code")]
    return next(
        (c for c in candidates if isinstance(c, int) and not isinstance(c, bool) and 400 <= c < 600),
        None,
    )


def _extract_status_code(error: BaseException) -> Optional[int]:
    """HTTP status code from the error or its cause chain; a body-carried numeric
    ``code`` counts when the exception itself carries no status (#121270)."""
    status = _from_cause_chain(error, _status_of, None)
    if status is None:
        status = _status_code_from_body(_from_cause_chain(error, _body_of, {}))
    return status  # type: ignore[no-any-return]


def _extract_error_body(error: BaseException) -> dict[str, Any]:
    """Structured error body from an SDK exception or its cause chain."""
    return _from_cause_chain(error, _body_of, {})  # type: ignore[no-any-return]


def _code_from_payload(payload: Any, top_keys: Sequence[str], peek_message: bool) -> str:
    """Code/type from ``payload.error`` or a top-level key; ``"400"`` is not a code.
    ``peek_message`` also parses a JSON ``error.message`` for a nested code
    (Responses API surfaces ``invalid_encrypted_content`` this way). Gemini
    puts the HTTP status in ``error.code`` and the symbolic code
    (``UNAVAILABLE``) in ``error.status``, so a numeric code defers to it."""
    if not isinstance(payload, dict):
        return ""
    error_obj = payload.get("error", {})
    if isinstance(error_obj, dict):
        code = error_obj.get("code") or error_obj.get("type") or ""
        if not isinstance(code, str):
            code = error_obj.get("status") or code
        if isinstance(code, str) and code.strip() and code.strip() != "400":
            return code.strip()
        message = error_obj.get("message")
        if peek_message and isinstance(message, str) and message.strip().startswith("{"):
            nested_code = _code_from_payload(_json_dict(message), ("code", "error_code"), False)
            if nested_code:
                return nested_code
    code = next((payload.get(k) for k in top_keys if payload.get(k)), "")
    text = str(code).strip() if isinstance(code, (str, int)) else ""
    return text if text and text != "400" else ""


def _extract_error_code(body: dict[str, Any]) -> str:
    """Extract an error code string from the response body."""
    return _code_from_payload(body, ("code", "error_code", "errorCode"), True) if body else ""
