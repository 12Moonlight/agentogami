"""The retry and fallback rule (work item 02.52; gateway-budget.md section 4 "Retry rule" and "Fallback
", section 9 "Waiting" and "Fallback"; design section 7.2 step 6 L600).

`GovernedModel` asks `next_step` what to do after an attempt failed with a `Transient`, and
`wait_before_retry` how long to wait before a retry. Both are pure; the gateway does the rest (a new
attempt for every retry and every switch, admitted `retry` or `fallback`, and no wait past the run's
time left).

The rule, on the role's chain `[main, *fallbacks]`:

- at most `MAX_ATTEMPTS_PER_MODEL` (3) attempts on each model;
- a rate limit with a fallback left switches at once (Hermes's eager fallback: "the primary won't
  recover in the retry window"); with none left it is retried after a wait;
- an overloaded, server or timeout error retries the same model, and switches after its
  `SWITCH_AFTER`-th (2nd) failed attempt when a fallback is left (Hermes: a transport failure gets one
  retry first); with none left it is retried up to the 3rd attempt, then raised;
- the wait is the provider's Retry-After when it gave one, else 2 s doubling, with jitter.

A relay's in-band upstream failure (`Transient.relayed_upstream`: anthropic's
`upstream_error` event inside a 200 stream) with a fallback left switches after its `RELAYED_UPSTREAM_SWITCH_AFTER`-th (1st) failed
attempt, with no wait: live, 0 of 55 immediate identical retries succeeded, and each failed attempt takes about 30 s. With no fallback
left it is retried as any server error. Every other kind keeps 's rule (an HTML 502, a plain 500 included).

`Fatal` and a context overflow never reach here: they are raised at once (P8), with one exception (decided 2026-11-29;
amends (2)): out of credit (`Fatal(billing)`) moves to the next model of the chain on another provider account
(`other_account`), at once; a bad key, a policy refusal and the rest stay fatal, and so does billing with no other account left.
A bad key on a model the request switched to after a `Transient` switches nowhere either, but the request then ends with that
`Transient`, not with the refusal (`model.py`, step 6).

The cut-off retry (02.52b): a response the provider stopped at its output limit inside a tool call
is sent again on the same model with a larger output limit, at most `MAX_CUT_OFF_RETRIES` (4) times in one
request (P87: a chat role's response cut with no answer written, its thinking filling the limit, is the same retry).
`cut_off_retry_cap` says the limit of the next retry, or that there is none: Hermes's
`boosted_output_cap` (doubling, never below the cut attempt's cap, at most `max(32768, 2 x cap)`, never
above the model's `max_output`), clamped to the room the request leaves in the model's window, and no
retry when that cannot grow above the cut attempt's cap.
"""

from __future__ import annotations

import enum
import random
import threading
import time
from collections.abc import Sequence
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any, Final, Optional

MAX_ATTEMPTS_PER_MODEL: Final = 3
"""Attempts on one model of the chain (the legacy number; Hermes `agent/agent_init.py:1463`,
`api_max_retries` 3)."""

SWITCH_AFTER: Final = 2
"""Failed attempts on one model after which an overloaded, server or timeout error switches to the next
model, when one is left (Hermes `agent/turn_recovery.py` L1905-1908: `_is_transport_failure and
retry_count >= 2`)."""

BACKOFF_BASE_S: Final = 2.0
BACKOFF_MAX_S: Final = 60.0
"""Hermes `agent/turn_recovery.py:compute_error_backoff` (L1449): `jittered_backoff(retry_count,
base_delay=2.0, max_delay=60.0)`."""

RELAYED_UPSTREAM_SWITCH_AFTER: Final = 1
"""Failed attempts on one model after which a relay's in-band upstream failure
(`Transient.relayed_upstream`) switches to the next model, when one is left, with no wait. Live round 1: identical requests failed
again 3 to 7 s later in 55 of 55 pairs, each failed attempt about 30 s."""

# DECISION-NEEDED: settled the case with a fallback left (switch after the 1st relayed `upstream_error`; the brain's main role has
# Terra since ). Still open: (1) the retry window when NO fallback is set (a built agent, the judge, a chain already on its last
# model): this window waits 6 to 9 s in all over 3 attempts, which the live pairs say does not outlast the relay's bad hours, and the
# self-test's second run of a case followed at once (now holds that rerun back, `hosts/quality_driver.LOST_RERUN_WAIT_S`, so
# only the window of a run outside a self-test is still open); a longer window needs a value (rule 3) or a decision; (2) no memory across runs: every new run starts on main and pays its failure again (
# the DECISION-NEEDED in model.py).
MAX_CUT_OFF_RETRIES: Final = 4
"""Retries of a request whose response was cut at its output limit inside a tool call (Hermes
`agent/turn_truncation.py:_retry_truncated_tool_call` L405, `truncated_tool_call_retries < 4`)."""


class Step(enum.Enum):
    """What the gateway does after a `Transient`: retry the same model, switch to the next, or raise."""

    RETRY = "retry"
    SWITCH = "switch"
    RAISE = "raise"


def next_step(kind: str, failed_here: int, *, fallback_left: bool, relayed_upstream: bool = False) -> Step:
    """The step after the `failed_here`-th failed attempt (1-based) on the current model, failed with a
    `Transient` of `kind`, when another model of the chain is (`fallback_left`) or is not left. `relayed_upstream` is the
    `Transient`'s own: a relay's in-band upstream failure switches after `RELAYED_UPSTREAM_SWITCH_AFTER` attempts."""
    # Pattern from hermes-agent@0a374d167 agent/turn_recovery.py (L1884-1908, `_should_fallback`: a rate
    # limit switches at once, a transport failure after `retry_count >= 2`; L1674-1677, the reason sets),
    # with changes: billing is `Fatal` and switches only to another account (`other_account`); a server error
    # switches like an overloaded or timed-out model (Hermes keeps 500/502 on the same model); there is
    # no credential pool to rotate first; and the number of attempts is per model, not per turn.
    if fallback_left and (kind == "rate_limit" or failed_here >= SWITCH_AFTER):
        return Step.SWITCH
    if fallback_left and relayed_upstream and failed_here >= RELAYED_UPSTREAM_SWITCH_AFTER:
        return Step.SWITCH  # The relay's upstream failure is not retried on the same model while a fallback is left
    if failed_here < MAX_ATTEMPTS_PER_MODEL:
        return Step.RETRY
    return Step.RAISE


def other_account(accounts: Sequence[str | None], failed: int) -> int | None:
    """After the chain's model `failed` answered out of credit (`Fatal(billing)`), the
    index of the next model of the chain on another provider account, or `None`: the billing error is raised as before. `accounts`
    are the chain's accounts in order (each its provider's key reference). A model on the account that ran out is skipped, since
    the same key is out of credit there too; an unknown account (`None`), on either side, is never taken for another one."""
    # Pattern from hermes-agent@0a374d167 agent/chat_completion_helpers.py:try_activate_fallback (L2082-2094: walk the chain,
    # skipping each candidate `_should_skip_fallback_candidate` refuses) and `_should_skip_fallback_candidate` (L1985-1995: skip
    # an entry that resolves to the backend that just failed), with changes: only billing switches this way (P8 keeps a bad key
    # fatal, where Hermes also fails over on auth), and the backend's identity is the key reference, not provider and base URL.
    spent = accounts[failed]
    if spent is None:
        return None
    for index in range(failed + 1, len(accounts)):
        if accounts[index] is not None and accounts[index] != spent:
            return index
    return None


def wait_before_retry(retry_after: float | None, failed_here: int) -> float:
    """Seconds to wait before retrying after the `failed_here`-th failed attempt (1-based): the
    provider's Retry-After when it gave one (already capped, `errors.retry_after_of`), else 2 s
    doubling with jitter. The caller never waits past the run's time left."""
    # Ported from hermes-agent@0a374d167 agent/turn_recovery.py:compute_error_backoff (L1428-1449): the
    # Retry-After wins on every retryable error, else `jittered_backoff(retry_count, base_delay=2.0,
    # max_delay=60.0)`, with changes: the adaptive rate-limit and Z.AI policies are not taken, and the
    # Retry-After is read and capped when the error is typed.
    if retry_after is not None:
        return retry_after
    return jittered_backoff(failed_here, base_delay=BACKOFF_BASE_S, max_delay=BACKOFF_MAX_S)


def cut_off_retry_cap(
    requested_cap: int | None, n: int, base: int | None, *, limit: int | None, room: int | None
) -> int | None:
    """The output limit of cut-off retry `n` (1-based), or `None`: no retry. `requested_cap` is the cap the cut
    attempt sent, `base` the cap the request's first attempt sent (the role's `max_output_tokens` under the
    run's `max_tokens`), `limit` the model's `max_output` (`None`: unknown) and `room` what the request leaves
    of the model's window (`None`: no window). `None` after the `MAX_CUT_OFF_RETRIES`-th retry, and when the
    clamped cap is not above the cut attempt's: a `length` stop at the same cap would be a paid duplicate."""
    # Pattern from hermes-agent@0a374d167 agent/turn_truncation.py:_retry_truncated_tool_call (L400-415: up to
    # 4 retries, each with `boosted_output_cap(agent, requested_cap, n)`), with changes: the boost is
    # clamped to the window's room, as agent/turn_overflow.py:_clamp_output_cap clamps an output cap to the
    # window less the request's estimate (L285-297); and a cap that cannot grow is no retry, where Hermes
    # re-sends an equal one (harmless only for its dropped stream, which here is 02.52's `Transient` path).
    if n > MAX_CUT_OFF_RETRIES:
        return None
    cap = boosted_output_cap(requested_cap, n, base, limit=limit)
    if room is not None:
        cap = min(cap, room)
    return cap if cap > (requested_cap or 0) else None


# Ported from hermes-agent@0a374d167 agent/turn_truncation.py:boosted_output_cap (L382-397), verbatim but for
# the agent: Hermes's `agent` gives the default `base` (`agent.max_tokens`) and the model's output limit (its
# Anthropic table, `_model_output_limit`); here the caller passes the base, and the limit is the deploy file's
# `max_output`.
def boosted_output_cap(
    requested_cap: Optional[int], n: int, base: Optional[int] = None, *, limit: Optional[int] = None
) -> int:
    """Output budget for truncation retry ``n`` (1-based): ``base·2ⁿ``, never below the
    failed request's cap, at most ``max(32768, 2×cap)``, and never above the model's
    known output limit. ``base`` defaults to the cap actually sent.

    A ceiling equal to the requested cap would re-send the same budget (#72770); a
    ceiling past the model limit only buys a provider 400 (#79715).
    """
    if base is None:
        base = requested_cap or 4096
    anchor = requested_cap or base
    if limit and anchor >= limit:
        return anchor  # already at the model ceiling: doubling cannot help
    boost = min(max(base * (2 ** n), requested_cap or 0), max(32768, anchor * 2))
    return min(boost, limit) if limit else boost


# Ported from hermes-agent@0a374d167 agent/retry_utils.py (L15-18, L30-64, L121-134): `_jitter_counter`,
# `_jitter_lock`, `parse_retry_after_seconds` and `jittered_backoff`, verbatim.

# Monotonic counter for jitter-seed uniqueness within a process; locked
# because concurrent gateway sessions retry simultaneously.
_jitter_counter = 0
_jitter_lock = threading.Lock()


def parse_retry_after_seconds(value_or_headers: Any) -> Optional[float]:
    """Parse a ``Retry-After`` value (numeric / HTTP-date) or a headers mapping (both casings tried) into
    seconds, clamped at 0.0; None when absent / unparseable."""
    raw = value_or_headers
    if raw is not None and not isinstance(raw, (str, int, float)):
        getter = getattr(raw, "get", None)
        if not callable(getter):
            return None
        try:
            raw = getter("Retry-After")
            if raw is None:
                raw = getter("retry-after")
        except Exception:
            return None
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        return max(0.0, float(raw))
    text = str(raw).strip()
    if not text:
        return None
    try:
        return max(0.0, float(text))
    except (TypeError, ValueError):
        pass
    # HTTP-date form (RFC 7231): seconds until that instant, clamped at 0.
    try:
        when = parsedate_to_datetime(text)
    except (TypeError, ValueError):
        return None
    if when is None:  # older stdlib returns None instead of raising
        return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return max(0.0, (when - datetime.now(timezone.utc)).total_seconds())


def jittered_backoff(attempt: int, *, base_delay: float = 5.0, max_delay: float = 120.0, jitter_ratio: float = 0.5) -> float:
    """min(base * 2^(attempt-1), max_delay) + uniform jitter in
    [0, jitter_ratio * delay]. ``attempt`` is 1-based."""
    global _jitter_counter
    with _jitter_lock:
        _jitter_counter += 1
        tick = _jitter_counter

    exponent = max(0, attempt - 1)
    delay = max_delay if (exponent >= 63 or base_delay <= 0) else min(base_delay * (2 ** exponent), max_delay)

    # Seed from time + counter so coarse clocks still decorrelate.
    seed = (time.time_ns() ^ (tick * 0x9E3779B9)) & 0xFFFFFFFF
    return delay + random.Random(seed).uniform(0, jitter_ratio * delay)
