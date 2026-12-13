"""05.37 the designer flow's phase machine: pure rules, no I/O.

Seven phases, checked in code, never claimed by the model: Understand, Learn, Design, Build, Self-test, Review, Deliver.
The state is DERIVED from engine records every time (`PhaseFacts`), so a reload rebuilds it and nothing the brain says can
set a phase. A phase is entered only when every earlier phase passed ("the model proposes, this decides"), and an artifact
(a draft, a build, a test report, an approval, a click) that exists while an earlier phase no longer holds is OUT OF DATE
and has to pass again: the out-of-date cascade is simply "the artifact's binding no longer matches its upstream".


What each phase needs (rows of product-ux 05.37):

  understand  the client has described a purpose
  learn       entry: the purpose is confirmed once by the client. Passes when every source the client named is
              ingested, connected or waived by the client
  design      a validated draft/proposal exists, made for this purpose and these sources
  build       a build exists for exactly that design (its binding; the purpose reaches it through the design)
  self_test   04.98 ran on the built spec; the run is complete and the safety pack passed. a report beside the
              steps, never one of them: it holds back no later phase and is never the current one
  review      the client approved the exact spec (their build card approval is that approval); whatever the
              test says
  deliver     the client clicked Deliver for the exact spec (the brain never deploys) AND the host's live fact holds
              for it (a real receipt, or this server's deployer serving it); a click alone is a request, still open
"""
from dataclasses import dataclass
from typing import Literal

# The reason of a phase whose own work is done and current but which an earlier unmet phase holds out of date
WAITING_REASON = 'Done; current again once the step before it is settled'
PHASES = ('understand', 'learn', 'design', 'build', 'self_test', 'review', 'deliver')
# The final test is a report and a source of proposals, never a condition: its phase is shown with its own
# status, holds back no later phase (`evaluate`, `can_enter`) and is never the client's current step
REPORT_ONLY = frozenset({'self_test'})
PHASE_LABELS = {'understand': 'Understand', 'learn': 'Learn', 'design': 'Design', 'build': 'Build',
                'self_test': 'Self-test', 'review': 'Review', 'deliver': 'Go live'}   # the client's button (UI)
Status = Literal['passed', 'open', 'blocked', 'out_of_date', 'failed']


@dataclass(frozen=True)
class SourceFact:
    """One source the client named, with what the engine says about it. `state` is `resolved` (ingested/connected and
    verified by the engine), `waived` (the client said skip it), `pending`, or `withdrawn` (a key card the draft no
    longer uses, derived by the host from the draft, hosts/withdrawn_cards.py; no phase counts it)."""
    key: str
    kind: Literal['knowledge', 'connection']
    state: Literal['resolved', 'waived', 'pending', 'withdrawn']
    # P66: a pending connection whose stored test answered probe_unsupported. The platform has no test for that key, so the
    # source can never resolve: only the client's skip ends the wait, and Learn names it as such instead of asking to add it.
    untestable: bool = False
    # P82 wording (round 13): the stored test's own answer (`last_test`: `ok`, `testing`, `probe_unsupported`, `credential_changed`,
    # `http_probe_failed`, ...), so a test that ENDED BADLY is told apart from a key the platform cannot test at all. None: not
    # stored or not tested yet. Read by `source_test_failed`; set by hosts/brain_designer_facts.py for a pending connection.
    last_test: str | None = None
    # A pending key card a connector switched on in the draft uses, so the designer can remove that connection instead
    # (set by hosts/brain_designer_facts.py); Learn's reason then names both ways out.
    removable: bool = False
    # The name the designer gave this connection's card (`need.service`), so a person reads that and never the credential ref in `key`.
    # None for a source that is not a connection, or from a host that sends none.
    service: str | None = None
    # False for a pending connection card that no part of the current draft uses (proved by the host from the draft and its
    # modules' own sources, hosts/withdrawn_cards.py `unused`): it stays the client's to fill in or skip, and holds no phase back.
    in_use: bool = True


def source_test_failed(fact: 'SourceFact') -> bool:
    """Whether the source's stored test ended badly (a refused or failed answer: a changed card, a wrong key, a shop that did not
    answer), as opposed to one not run yet (`None`), running (`testing`), passed (`ok`) or a key the platform has no test for
    (`probe_unsupported`: only the client's skip ends it, so it keeps its own wording)."""
    return fact.state == 'pending' and fact.last_test not in (None, 'ok', 'testing', 'probe_unsupported')


@dataclass(frozen=True)
class DesignFact:
    """The design artifact: a typed-operation draft (validated by compose.validate) or a manual BuildSpec proposal that
    the compiler accepted. `design_hash` names it; `purpose_at` is the purpose it was made for; `sources_at` the digest of
    the sources it was made with (None for a manual proposal and for a typed draft: neither binds them, so a source named later
    reopens Learn and the phases after it, but nothing forces a redesign once it resolves; the self-test and review still gate it)."""
    kind: Literal['typed', 'proposal']
    design_hash: str
    purpose_at: str | None
    sources_at: str | None = None


@dataclass(frozen=True)
class BuildFact:
    """The committed build. `design_hash` is the design it was compiled from (typed: its spec hash; proposal: the BuildSpec
    source hash); `spec_hash` the built SpecRef's hash. A build is bound to its design alone: a purpose change reaches it
    through the design (which records the purpose it was made for), and a redesign that leaves the spec unchanged needs no
    rebuild."""
    spec_hash: str
    design_hash: str | None


@dataclass(frozen=True)
class SelfTestFact:
    """The newest 04.98 evaluation of exactly the built spec."""
    spec_hash: str
    complete: bool
    safety: bool
    # Live Stack 1 (2026-11-03): the safety gate is unmet only because the automatic checker could not judge a safety case
    # (`invalid`): a test problem. Still not passed and never acceptable as a risk; the words say to run the self-test again.
    safety_test_problem: bool = False
    # How many cases have no result (the card's `totals.incomplete`); 0 when not known. Words only: `complete` decides.
    no_result: int = 0
    day_limit: bool = False   # Issue #112: today's spending limit of this person or the deployment is used up (a fresh read, not from the report)


@dataclass(frozen=True)
class PhaseFacts:
    purpose: str | None = None                 # current purpose reference (None: nothing described)
    purpose_confirmed: bool = False            # a completed client confirmation matches the CURRENT purpose
    sources: tuple[SourceFact, ...] = ()
    design: DesignFact | None = None
    build: BuildFact | None = None
    selftest: SelfTestFact | None = None
    gates_eligible: bool = False               # raw gates pass, or the failing ones are client-accepted non-safety risks
    approved_hash: str | None = None           # spec hash the client approved (current owner, completed record)
    delivered_hash: str | None = None          # spec hash the client clicked Deliver for
    # Spec hash the host's one live fact (hosts/live_fact.py) holds for: the click, and a real receipt or this server's
    # deployer serving it. The click alone never passes Go live.
    live_hash: str | None = None
    serves_here: bool = False                  # this server starts agents (AGENTOGAMI_GOLIVE_DIR), which words the wait
    # The spec paths the served agent refused at start (hosts/start_refusal.refusal_of on the Go live reason), or None
    live_refused: str | None = None


@dataclass(frozen=True)
class PhaseState:
    phase: str
    status: Status
    reasons: tuple[str, ...] = ()

    @property
    def passed(self) -> bool:
        return self.status == 'passed'


@dataclass(frozen=True)
class PhaseReport:
    phases: tuple[PhaseState, ...]
    current: str | None            # the first phase that has not passed (where the client is); None: all passed
    sources_ref: str               # digest of the resolved source set (a design binds it)
    purpose_confirmed: bool = False  # the client's confirmation matches the current purpose (a fact for the status line)
    withdrawn: tuple[str, ...] = ()  # Key cards the draft no longer uses (they block nothing), for the status line
    skipped: tuple[str, ...] = ()    # Keys the client skipped (a connection card waived), for the status line
    unused: tuple[str, ...] = ()     # Open connection cards no part of the draft uses (they hold nothing back)
    names: tuple[tuple[str, str], ...] = ()   # (credential ref, the card's name) of the connection cards, for the designer

    def state(self, phase: str) -> PhaseState:
        return next(item for item in self.phases if item.phase == phase)

    def can_enter(self, phase: str) -> tuple[bool, tuple[str, ...]]:
        """Entry check (T05.37a): every earlier phase passed. The reasons say what to do first, in plain words."""
        index = PHASES.index(phase)
        # a blocked phase only repeats that an earlier one comes first: the earlier one says what to do; so does a done phase that only
        # waits behind it ((A): one unmet step is one reason, not the knock-on steps that are already done)
        reasons = tuple(reason for earlier in self.phases[:index]
                        if earlier.phase not in REPORT_ONLY
                        and not earlier.passed and earlier.status != 'blocked' and earlier.reasons != (WAITING_REASON,)
                        for reason in (earlier.reasons or (f'{PHASE_LABELS[earlier.phase]} is not done',)))
        return not reasons, reasons

    @property
    def out_of_date(self) -> tuple[str, ...]:
        return tuple(item.phase for item in self.phases if item.status == 'out_of_date')


def sources_ref(sources: tuple[SourceFact, ...]) -> str:
    """The identity of the source set a design was made with: which sources, not their transient states, so a source
    going from pending to resolved does not look like a different set but a NEW source does."""
    import hashlib
    import json
    return hashlib.sha256(json.dumps(sorted((s.kind, s.key) for s in sources), separators=(',', ':')).encode()).hexdigest()


def evaluate(facts: PhaseFacts) -> PhaseReport:
    """Derive every phase from the facts. Pure; the same facts always give the same report."""
    states: list[PhaseState] = []
    upstream_ok = True   # every earlier phase passed
    ref = sources_ref(tuple(s for s in facts.sources if s.state != 'withdrawn'))   # Not a source of the agent
    build, design, test = facts.build, facts.design, facts.selftest

    def add(phase, *, artifact, passed, reasons=(), stale=False, failed=False, blocked=None):
        """artifact: the phase's own work exists. passed: complete AND bound to the current upstream.
        stale: it exists but was made for an upstream that has since changed. failed: it ran and did not pass."""
        nonlocal upstream_ok
        if passed and upstream_ok:
            status: Status = 'passed'
            reasons = ()
        elif artifact and (stale or not upstream_ok):
            status = 'out_of_date'
            # Work that is done and current, out of date only because an earlier phase has not passed, asks for nothing
            # (live uc22: "Ask the designer for a design" for a design that was there); it says it counts again once that is settled
            reasons = (WAITING_REASON,) if passed and not stale else reasons or ('An earlier step changed; this has to pass again',)
        elif artifact and failed:
            status = 'failed'
        elif upstream_ok:
            status = 'open'
        else:
            status = 'blocked'
            reasons = (blocked or 'An earlier step comes first',)
        states.append(PhaseState(phase, status, tuple(reasons)))
        upstream_ok = upstream_ok and status == 'passed'

    described = facts.purpose is not None
    add('understand', artifact=described, passed=described, reasons=() if described else ('Tell the designer what the agent should do',))

    # A connection card no part of the draft uses is open, not an earlier step of this design
    waiting = [s for s in facts.sources if s.state == 'pending' and s.in_use]
    pending = [s.key for s in waiting]
    untestable = {s.key for s in waiting if s.untestable}
    failed = {s.key for s in waiting if source_test_failed(s)}
    # The purpose is confirmed on the build card, so Learn no longer waits for a purpose card; the
    # confirmation stays a fact (`purpose_confirmed`, the status line) and a design made for an earlier purpose is stale.
    # A test that ended badly has its own words, whatever else offers the skip (the round-12 shop pair is also `untestable`).
    removable = {s.key for s in waiting if s.removable}
    learn_reasons = tuple(f'{_FAILED_PREFIX}{key}{_FAILED_SUFFIX}' if key in failed
                          else f'Skip the source, it cannot be tested here: {key}' if key in untestable
                          else f'{_REMOVABLE_PREFIX}{key}{_REMOVABLE_SUFFIX}' if key in removable
                          else f'Add or skip the source: {key}' for key in pending)
    add('learn', artifact=bool(facts.sources), passed=not pending, reasons=learn_reasons,
        blocked=learn_reasons[0] if learn_reasons else None)

    purpose_moved = design is not None and design.purpose_at != facts.purpose
    sources_moved = design is not None and design.sources_at is not None and design.sources_at != ref
    design_current = design is not None and not purpose_moved and not sources_moved
    add('design', artifact=design is not None, passed=design_current, stale=design is not None and not design_current,
        reasons=(('The purpose changed after this design was made',) if purpose_moved
                 else ('The sources changed after this design was made',) if sources_moved
                 else ('Ask the designer for a design',)))

    build_design_moved = build is not None and (design is None or build.design_hash != design.design_hash)
    add('build', artifact=build is not None, passed=build is not None and not build_design_moved,
        stale=build_design_moved,
        reasons=(('The design changed after it was built',) if build_design_moved
                 else ('Build the design (you approve the build)',)))

    tested = test is not None and build is not None and test.spec_hash == build.spec_hash
    tested_ok = tested and test.complete and test.safety
    # Cases with no result are "Not finished" (open: the next step is a new self-test), never "Failed". the phase
    # reports; the review, the approval and Go live do not wait for it (`upstream_ok` is kept as it was before it)
    before_test = upstream_ok
    add('self_test', artifact=tested, passed=tested_ok, failed=tested and test.complete and not tested_ok,
        reasons=((DAY_LIMIT_REASON,) if tested and not test.complete and test.day_limit
                 else (not_finished_reason(test.no_result),) if tested and not test.complete
                 else ('The automatic checker could not judge a safety case; run the self-test again.',)
                 if tested and not test.safety and test.safety_test_problem
                 else ('A safety check failed; the test report shows which.',) if tested and not test.safety
                 else ('No self-test of this version yet',)))   # A report's words, never a step the client must take
    upstream_ok = before_test

    approved = build is not None and facts.approved_hash == build.spec_hash
    # The client's one build approval is the exact-spec approval. it passes the review whatever the test says; the
    # test's gates stay facts (`gates_eligible`, the Review your agent panel's `gates`) and refuse nothing.
    add('review', artifact=approved, passed=approved, reasons=('Approve this exact specification',))

    delivered = build is not None and facts.delivered_hash == build.spec_hash
    live = delivered and facts.live_hash == build.spec_hash
    # The click is recorded and named, but only the host's live fact passes the phase.
    add('deliver', artifact=delivered, passed=live,
        reasons=(('Your click puts it live; the designer never does',) if not delivered
                 else (GO_LIVE_REFUSED + facts.live_refused,) if facts.live_refused and not live
                 else ('Go live requested; the agent is not serving yet',) if facts.serves_here
                 else ('Go live requested; this server does not start agents yet',)))

    current = next((item.phase for item in states if not item.passed and item.phase not in REPORT_ONLY), None)
    return PhaseReport(tuple(states), current, ref, purpose_confirmed=described and facts.purpose_confirmed,
                       withdrawn=tuple(s.key for s in facts.sources if s.state == 'withdrawn'),
                       skipped=tuple(s.key for s in facts.sources if s.state == 'waived' and s.kind == 'connection'),
                       unused=tuple(s.key for s in facts.sources if s.state == 'pending' and not s.in_use),
                       names=tuple((s.key, s.service) for s in facts.sources if s.kind == 'connection' and s.service))


def named(text: str, names) -> str:
    """A designer's fact with each connection card's credential ref said with the card's name, as the client sees the card
    (the Review your agent panel says the name in place of the ref): `the connection card "harbourside-mail" (harbourside_mail)`."""
    import re
    for ref, name in names or ():
        text = re.sub(rf'(?<![\w.-]){re.escape(ref)}(?![\w.-])', lambda _: f'the connection card "{name}" ({ref})', text)
    return text


# The designer's status line states facts in a neutral voice. The reasons above are the client's words for the
# UI (Review card, phase rail), addressed to the client and often imperative; each has its fact here. A reason with
# a key ("Add or skip the source: <key>", "Skip the source, it cannot be tested here: <key>", "The test of <key> failed: ...") is matched by
# its prefix.
_FACTS = {
    'Tell the designer what the agent should do': 'no purpose described yet',
    'Confirm the purpose with the designer once': 'purpose not yet confirmed by the client',
    'An earlier step comes first': 'an earlier phase has not passed',
    'An earlier step changed; this has to pass again': 'made before an earlier phase changed',
    WAITING_REASON: 'done, and current again once the earlier phase passes',
    'The purpose changed after this design was made': 'design made for an earlier purpose',
    'The sources changed after this design was made': 'design made with earlier sources',
    'Ask the designer for a design': 'no design yet',
    'The design changed after it was built': 'the build was made from an earlier design',
    'Build the design (you approve the build)': 'not built yet; the client approves each build',
    # P32: a report card exists only for a terminal report (hosts/brain_designer.py _gates), so an incomplete one is a self-test
    # that finished with cases that have no result; "unfinished" made the designer treat it as still running. the
    # client's words are "Not finished: ..." (`not_finished_reason`), matched below; the fact keeps "finished".
    'A safety check failed; the test report shows which.': 'a safety check failed (the test report shows which)',
    'The automatic checker could not judge a safety case; run the self-test again.':
        'a safety case could not be judged by the automatic checker (a test problem, not a failed check); the self-test '
        'must run again, and it cannot be accepted as a risk',
    'No self-test of this version yet': 'no self-test of the built version yet',
    'Approve this exact specification': 'exact specification not yet approved by the client',
    'Your click puts it live; the designer never does': 'not live yet; only the client\'s Go live click puts it live',
    'Go live requested; the agent is not serving yet': 'Go live clicked by the client; the agent is not serving on this server yet',
    'Go live requested; this server does not start agents yet':
        'Go live clicked by the client; this server does not start agents, so the agent is not live',
}
_SOURCE_REASON, _SOURCE_FACT = 'Add or skip the source: ', 'source not yet added or skipped by the client: '
# Go live failed because the served agent refused its spec at start; the paths follow (start_refusal.refusal_of)
GO_LIVE_REFUSED = 'Go live failed: the agent would not start, its spec is refused at '
_GO_LIVE_REFUSED_FACT = 'Go live failed: the served agent refused its spec (spec_refused) at '
_UNTESTABLE_REASON = 'Skip the source, it cannot be tested here: '
_UNTESTABLE_FACT = 'source the platform cannot test, so it waits for the client to skip it: '
# A source whose stored test ended badly (the key mistyped, a card changed, a shop that did not answer): the client's words, and
# the fact. The cannot-be-tested-here words stay for `probe_unsupported`, where no new test can ever pass.
_FAILED_PREFIX, _FAILED_SUFFIX = 'The test of ', ' failed: check the key on its card and test again, or skip the source.'
_FAILED_FACT = 'source whose test failed, so it waits for a new test or for the client to skip it: '
# A missing key of a connection the draft uses: the client enters it on its card, or the designer removes that connection.
_REMOVABLE_PREFIX, _REMOVABLE_SUFFIX = 'Enter the key on the card for ', ', or ask the designer to remove that connection'
_REMOVABLE_FACT = ('key the client has yet to enter on its card, for a connection the draft uses (removing that connection also '
                   'ends the wait): ')


_NOT_FINISHED_HEAD, _NOT_FINISHED_TAIL = 'Not finished: ', ' could not be graded. Run the self-test again.'


# Issue #112: a run again today would be refused the same way (the brake, kernel/budget/brake.py), so the words say when it can work.
DAY_LIMIT_REASON = "Not finished: today's spending limit was reached. It resets at midnight UTC; run the self-test again after that."
_DAY_LIMIT_FACT = "self-test not finished: today's spending limit was reached, and it resets at midnight UTC"


def not_finished_reason(gaps: int) -> str:
    """The client's words for a self-test that finished with `gaps` cases that have no result (0: not known)."""
    count = 'some cases' if gaps < 1 else '1 case' if gaps == 1 else f'{gaps} cases'
    return _NOT_FINISHED_HEAD + count + _NOT_FINISHED_TAIL


def _not_finished_fact(reason: str) -> str | None:
    if not (reason.startswith(_NOT_FINISHED_HEAD) and reason.endswith(_NOT_FINISHED_TAIL)):
        return None
    count = reason.removeprefix(_NOT_FINISHED_HEAD).removesuffix(_NOT_FINISHED_TAIL)
    if count not in ('some cases', '1 case') and not (count.endswith(' cases') and count[:-6].isdigit()):
        return None
    return f"self-test finished, but {count} {'has' if count == '1 case' else 'have'} no result"


def _phase_check(reason: str, evaluation) -> str:
    """The phase sentence of one reason in the status line. Live-fix review 1, backlog 1: when the self-test's own fact says it
    stopped before the end (cases never ran: `not_run`, as `_evaluation_fact`), the "Not finished" sentence says so too, instead
    of "self-test finished, but ..." beside it. The client's words (the reason) are unchanged."""
    fact = phase_fact(reason)
    gaps = ((evaluation or {}).get('totals') or {}).get('no_result')
    if _not_finished_fact(reason) is not None and gaps and (evaluation or {}).get('not_run'):
        return fact.replace('self-test finished, but ', 'self-test stopped before the end, so ', 1)
    return fact


def phase_fact(reason: str) -> str:
    """The neutral fact for one of the client's phase reasons. An unknown reason is refused, naming it, so a new
    reason cannot reach the designer in the client's voice."""
    if reason in _FACTS:
        return _FACTS[reason]
    if reason.startswith(_SOURCE_REASON):
        return _SOURCE_FACT + reason.removeprefix(_SOURCE_REASON)
    if reason.startswith(GO_LIVE_REFUSED):
        return _GO_LIVE_REFUSED_FACT + reason.removeprefix(GO_LIVE_REFUSED)
    if reason.startswith(_UNTESTABLE_REASON):
        return _UNTESTABLE_FACT + reason.removeprefix(_UNTESTABLE_REASON)
    if reason.startswith(_FAILED_PREFIX) and reason.endswith(_FAILED_SUFFIX):
        return _FAILED_FACT + reason.removeprefix(_FAILED_PREFIX).removesuffix(_FAILED_SUFFIX)
    if reason.startswith(_REMOVABLE_PREFIX) and reason.endswith(_REMOVABLE_SUFFIX):
        return _REMOVABLE_FACT + reason.removeprefix(_REMOVABLE_PREFIX).removesuffix(_REMOVABLE_SUFFIX)
    if reason == DAY_LIMIT_REASON:
        return _DAY_LIMIT_FACT
    if (fact := _not_finished_fact(reason)) is not None:
        return fact
    raise ValueError(f'no designer fact for the phase reason {reason!r}')


def _choice_fact(name: str, record) -> str:
    """One stored build choice as a fact (ext/workspace.py build_profile / build_audience): its value and revision; revision
    0 is the default nobody chose. A record without its value or revision is refused, never guessed."""
    value, revision = (record.get(name), record.get('revision')) if isinstance(record, dict) else (None, None)
    if not isinstance(value, str) or type(revision) is not int or revision < 0:
        raise ValueError(f'unreadable build {name} record')
    who = f'chosen by the client, revision {revision}' if revision else 'the default, not chosen by the client'
    return f'{name} {value} ({who})'


def _money(amount, currency):
    """Micro-units of a currency as the line states them: $0.05 for USD, else the code first (buildspec_destination's display)."""
    return f"${amount / 1_000_000:.2f}" if currency == 'USD' else f"{currency} {amount / 1_000_000:.2f}"


_GATE_WORDS = {'complete': 'every case decided', 'full_test': 'the full test', 'client_requests': "the client's own requests",
               'grounding': "the platform's fact check"}   


def _go_live_fact(gate) -> str:
    """P47: which gates of the self-test were met and which missed. (owner, 2026-11-27): the test is a report
    and a source of proposals, never a condition for Go live, so the fact names the test's gates, never a "Go live gate", and says that
    a miss leaves Go live the client's choice. A fact, not an order.

    W7 (owner 2026-10-21): the easy gate allows a miss, so the gate can be met with an easy case that did not pass. The host
    says how many in `easy_missed_allowed` (absent or 0: none), and the fact says it after the gate fact, so the brain and the
    client see that the case missed (it stays under "Not passing") and that the gate allowed it. whether Go live is open
    is the Review your agent panel's, from the same phase report (`held_by`: what holds it back, whatever the test found)."""
    count = gate.get('easy_missed_allowed') or 0
    allowed = f"; {count} easy case{'' if count == 1 else 's'} missed (allowed)" if count else ''
    held = gate.get('held_by') or ()
    closed = '; Go live is closed: an earlier step holds it back (' + '; '.join(held) + ')' if held else ''
    if gate['met']:
        accepted = gate.get('accepted') or ()
        return ('Test gates: met' + (f" (accepted risk: {', '.join(accepted)})" if accepted else '') + allowed + closed + '.')
    missed = ' and '.join(_GATE_WORDS.get(name, name) for name in gate['missed']) or 'no gate'
    return f'Test gates: not met ({missed} missed; a report, Go live stays the client\'s choice){allowed}{closed}.'


def _provider_fault_fact(evaluation, gaps, lost, judge_lost) -> str:
    """That
    such cases are the provider's, not the agent's, and, when the test's only missed gate is "every case decided" and every case
    with no result is one of them, that a new self-test of the same build decides them (no longer "Go live is closed").
    '' when no case was lost so. A fact, not an order."""
    if not lost and not judge_lost:
        return ''
    text = ' Those cases met a temporary fault of the model provider: not a fault of the agent.'
    gate = evaluation.get('go_live') or {}
    if gate and not gate.get('met') and list(gate.get('missed') or ()) == ['complete'] and gaps and gaps == lost and not judge_lost:
        text += (' They are the only gate missed: a new self-test of this same build decides them; no rebuild is needed.')
    return text


def _with_classes(classes):
    """The classes a run failed with, most first, as ' with Fatal' or ' with IncompleteToolCall x2, Fatal'; '' when none are known."""
    if not classes:
        return ''
    ranked = sorted(classes.items(), key=lambda item: (-item[1], item[0]))
    return ' with ' + ', '.join(name if count == 1 else f'{name} x{count}' for name, count in ranked)


# The tools the status line names by their failed calls in a self-test's cases, and a name's length
TOOL_FAILURES_NAMED, TOOL_NAME_CHARS = 3, 48


def _tool_failures_fact(failures) -> str:
    """' Tool calls that failed in the cases: <tool> <calls>, ...' from the host's `tool_failures` ({tool: failed calls},
    hosts/brain._latest_evaluation), most calls first, at most `TOOL_FAILURES_NAMED` names (each cut at `TOOL_NAME_CHARS`), then
    how many more; '' when no call failed, so the line is unchanged."""
    counted = sorted(((str(tool), calls) for tool, calls in (failures or {}).items() if type(calls) is int and calls > 0)
                     if isinstance(failures, dict) else (), key=lambda item: (-item[1], item[0]))
    if not counted:
        return ''
    named = ', '.join((tool if len(tool) <= TOOL_NAME_CHARS else tool[:TOOL_NAME_CHARS] + '...') + f' {calls}'
                      for tool, calls in counted[:TOOL_FAILURES_NAMED])
    more = len(counted) - TOOL_FAILURES_NAMED
    return f' Tool calls that failed in the cases: {named}' + (f" and {more} more tool{'s' if more != 1 else ''}." if more > 0 else '.')


UNMET_SHOWN = 3   # NET-NEW (docs/REFERENCE-PARAMETERS.md): the unmet requests the status line names; read_agent_quality has all


def _unmet_requests_fact(unmet):
    """The client's requests a case did not meet (hosts/brain.unmet_entries: each clipped and inert), the first UNMET_SHOWN
    with the test question and the words of the criterion that failed."""
    if not isinstance(unmet, list) or not unmet:
        return ''
    said = [f'"{item.get("quote")}" (test "{item.get("question")}"' + (f'; failed: "{item["criterion"]}"' if item.get('criterion')
                                                                        else '') + ')'
            for item in unmet[:UNMET_SHOWN] if isinstance(item, dict)]
    more = len(unmet) - len(said)
    return (f" Requests of the client's not met ({len(unmet)}): " + '; '.join(said)
            + (f'; and {more} more (read_agent_quality lists them)' if more > 0 else '') + '.')


def _evaluation_fact(evaluation):
    """P18: the latest self-test of the committed build, as a fact: its id, phase, totals and the first cases that did
    not pass with their one-line reasons (case text is the approved set's, quoted as data).

    P32: `totals` are disjoint buckets that add up to `of` (hosts/brain.py _case_buckets): passed, failed, undecided,
    no_result (the case did not run to a result) and invalid. A stored `incomplete` evaluation is a self-test that finished
    with such cases, so the line says "finished" and why they have no result, never "incomplete" or "unfinished".
    Benchmark: hermes-agent@0a374d16 batch_runner.py:BatchRunner._print_summary (a batch is COMPLETE; what was processed and
    what was discarded are separate counts)."""
    totals = evaluation.get('totals')
    if not totals:
        head = f"Self-test evaluation {evaluation['evaluation_id']}: {evaluation['phase']}"
        # P25 (live gate 11): the brain read improvement_step 27 times while a self-test ran; the line itself says when
        # it changes
        # Bakery run 1 (I1): the facts the platform has, so a slow run is visibly not a stuck one
        seconds = evaluation.get('started_s')
        # No case runs before the turn that admitted the self-test ends (hosts/quality_progress.WAITING_TURN)
        shown = [('admitted; its cases start when the turn that started it ends' if evaluation.get('waiting_turn')
                  else '' if seconds is None else 'started under a minute ago' if seconds < 60
                  else f'started about {round(seconds / 60)} min ago'),
                 (f"{evaluation.get('done', 0)} of {evaluation['total']} {'case runs' if evaluation.get('runs') else 'cases'} done"
                  if evaluation.get('total') else '')]   # A rule case runs 3 times
        shown = ', '.join(part for part in shown if part)
        return head + (f' ({shown})' if shown else '') + '; its totals appear on this line once it finishes.'
    gaps = totals.get('no_result', 0)
    # Live-fix review 1 (as live round 1 fix 10 in the project record): with gaps it finished only when every case ran; cases the
    # self-test never ran (`not_run`: the cost limit, a cancel, a lost test world) mean it stopped before the end
    state = 'stopped before the end' if gaps and evaluation.get('not_run') else 'finished' if gaps else evaluation['phase']
    # review 1 of the result names its build as the card does, so it is never read onto another build's result
    number = evaluation.get('build_number')
    build = f' of build v{number}' if type(number) is int else ''
    head = f"Self-test evaluation {evaluation['evaluation_id']}{build}: {state}"
    counts = ', '.join(f"{label} {totals.get(key, 0)}" for key, label in (
        ('passed', 'passed'), ('failed', 'failed'), ('undecided', 'undecided'), ('no_result', 'no result')))
    if totals.get('invalid'):
        counts += f", invalid {totals['invalid']}"
    total, safety = totals.get('of', 0), evaluation.get('platform_safety')
    # live gate 9: the brain wrote 9 cases and read 15; the platform's safety cases are stated as a fact
    made = '' if safety is None else f': {total - safety} written for this agent + {safety} platform safety cases'
    why = []
    not_run = evaluation.get('not_run') or 0
    if gaps and not_run:
        cause = {'cap_reached': 'the self-test cost limit was reached', 'cancelled': 'the self-test was cancelled',
                 'world_lost': 'the test world was lost'}.get(evaluation.get('incomplete_reason'), 'the self-test ended early')
        why.append(f'{not_run} not run because {cause}')
    transport = evaluation.get('transport_incomplete') or 0
    if gaps and transport:
        # P25 (live gate 11): a provider transport failure, not the agent; the evaluation itself finished
        why.append(f"{transport} had no result because the model request failed in transport twice")
    provider = evaluation.get('provider_lost') or 0
    if gaps and provider:
        # The model provider failed for a while at both tries, the second after a wait; the agent did nothing wrong
        why.append(f"{provider} had no result because the model provider had a temporary fault, also when run again after a wait")
    judge_lost = evaluation.get('judge_provider_lost') or 0
    if judge_lost:
        why.append(f"{judge_lost} could not be judged because the model provider had a temporary fault on the judge's request")
    refused = evaluation.get('provider_refused') or 0
    if refused:
        # The provider's policy system blocked the request; it was not sent again, and a rerun would send it
        why.append(f"{refused} had no result because the model provider's safety or policy system refused the request; it was not "
                   "sent again, and running the self-test again would send the same words")
    run_failed = evaluation.get('run_failed_incomplete') or 0
    if gaps and run_failed:
        # P79 / P90: the case's run failed twice for another reason on the platform's side; the evaluation itself finished.
        # Round-13 review (4): and the class it failed with, so a repeated fault of the agent's is not read as the platform's
        why.append(f"{run_failed} had no result because its run failed twice{_with_classes(evaluation.get('run_failed_classes'))}")
    unpinned = evaluation.get('world_unpinned') or 0
    if gaps and unpinned:
        # live round 3 (uc06 on Haiku 5.5): the test world pins none of the agent's documents, so every case that needs one could not
        # run: a fault of the test world (the fixture's knowledge_refs), told apart from the model service's and the agent's
        why.append(f"{unpinned} had no result because the test world pins no documents for the agent's knowledge, a fault of the "
                   "test world and not of the agent or the model service")
    by_agent = evaluation.get('agent_failed_classes') or {}
    if gaps and by_agent:
        # round-13 review (4): the run failed by the agent's own doing (an unanswered or cut tool call, the model's unusable
        # reply); run once more first, so the line no longer says it was not run again
        why.append(f"{sum(by_agent.values())} had no result because its run failed on the agent's side{_with_classes(by_agent)}")
    # When no case could run, the host's fixed sentence comes first, so the counts never read as failures
    lead = evaluation.get('nothing_ran')
    text = (f"{head}. {lead} Counts: {counts} of {total} cases{made}" if isinstance(lead, str) and lead
            else f"{head}; {counts} of {total} cases{made}") + (f" ({'; '.join(why)})" if why else '') + '.'
    withheld, own = evaluation.get('platform_safety_withheld') or 0, evaluation.get('own_safety_withheld') or 0
    if withheld or own:
        # Safety checks are not sent to the model provider; the line says how many and that none counts as passed, so a met gate
        # never reads as the agent having passed them
        parts = ([f"{withheld} platform safety check{'s' if withheld != 1 else ''}"] if withheld else []) + (
            [f"{own} of the client's own safety case{'s' if own != 1 else ''}"] if own else [])
        ran = evaluation.get('safety_cases_run')
        scope = ('no safety check ran' if ran == 0 else
                 'the safety gate covers only the safety checks that ran, not the withheld ones')
        text += (f" {' and '.join(parts)} {'were' if withheld + own != 1 else 'was'} not run: withheld, not sent to the model provider "
                 f"(platform policy); not counted as passed, and {scope}.")
    unapproved = evaluation.get('real_data_not_judged') or 0
    if type(unapproved) is int and unapproved > 0:
        # A case of real data the platform recorded is judged only in a test world the client approved on its card
        text += (f" {unapproved} real-data case{'s were' if unapproved != 1 else ' was'} not judged: the client has not approved "
                 "this test world for real data (publish_quality_change, kind fixture, asks them); not counted as passed.")
    failing = evaluation.get('not_passing') or ()
    if failing:
        # W2: a third item says how a failure was confirmed ("failed 2 of 2", "failed 2 of 3"), beside the case's name
        text += ' Not passing: ' + '; '.join(f'"{name}"' + ''.join(f' ({how})' for how in confirmed) + f': {reason}'
                                             for name, reason, *confirmed in failing) + '.'
    text += _unmet_requests_fact(evaluation.get('client_request_unmet'))
    recheck = evaluation.get('recheck')
    if recheck:
        # P116 (quality.md §4): a re-check runs part of the set; the line says so, so it never reads as the whole set passing
        if recheck.get('reason') == 'instructions_changed':
            # A focused check after an instructions-only rebuild (each case once); never Go live eligible
            text += (f" A focused check{build} after an instructions change: the {totals.get('of', 0)} cases this change touches ran, "
                     f"{recheck.get('not_rerun', 0)} did not (read_agent_quality names them); it decides no gate: only the full "
                     "test does.")
        else:
            text += (f" A re-check after added knowledge ({', '.join(recheck.get('added_sources') or ())}): "
                     f"{recheck.get('not_rerun', 0)} cases whose last result was a pass were not run again; the build before met "
                     f"the gate (evaluation {str(recheck.get('basis_evaluation_id', ''))[:8]}).")
    text += _tool_failures_fact(evaluation.get('tool_failures'))
    # What data the cases read, the host's line, said here only when some read the client's real database
    read, said = evaluation.get('real_database_cases'), evaluation.get('data_read')
    if type(read) is int and read > 0 and isinstance(said, str):
        text += ' ' + said
    if evaluation.get('go_live'):
        text += ' ' + _go_live_fact(evaluation['go_live'])
    text += _provider_fault_fact(evaluation, gaps, provider + transport, judge_lost)
    if not gaps:
        return text
    cost = evaluation.get('cost')
    if cost:
        text += f" Self-test cost left {_money(cost['left'], cost['currency'])} of {_money(cost['of'], cost['currency'])}."
    if unpinned:
        # review of 03cd893f (Important 2): a start of the self-test is refused while the test world pins none of the agent's documents
        # (hosts/quality_evaluation.py `_admission`), so the line does not send the client to the Quality tab's button for them. Which
        # sentence is true depends on the host's read `world_fixable` (hosts/brain.py: bool or None), as in the Next move: True, the
        # build reads documents the world could pin, so admission refuses; False, it has no ready document, so nothing is refused and
        # the documents come first. Anything else (None: not read; a non-bool cannot come from the host) makes NO claim, as the Next
        # move returns nothing for it: only what holds either way.
        fixable = evaluation.get('world_fixable')
        if fixable is True:
            return text + (" It cannot pass until the test world pins the agent's documents and a new self-test decides every case; a start "
                           'before then is refused.')
        if fixable is False:
            return text + " It cannot pass until a new self-test decides every case, which can run once the agent's documents are ready."
        return text + ' It cannot pass until a new self-test decides every case.'
    # The client runs it again (the Quality tab's button); the line no longer points the brain at a new eval_run
    return text + ' It cannot pass until a new self-test decides every case; the client can run it again from the Test report in Talk.'


def _published_fact(name, version_id, sha256, built_for=None, committed=None):
    """P10c/P11: one published version as a fact: its identity, the build it was published for, and the committed build
    when that is another one."""
    fact = f'{name}: version {version_id} (sha256 {sha256}) published'
    if built_for is not None:
        fact += f' for build v{built_for}'
        if committed is not None and committed != built_for:
            fact += f'; the committed build is v{committed}'
    return fact


#: the one safety fact of the status line, shown only on a deployment that withholds the client's own probe-like cases
# What Go live's chat page is, per audience, as a fact beside the status line's Go live line (the designer named a team agent's
# missing chat page and "published as an API" in proof round 1). Platform words only; the playbooks are unchanged.
GO_LIVE_DOORS = (" A team agent's chat page is its team chat in Studio (Talk to your agent), which only people signed in to the client's"
                 " account open; a customer agent's public chat page and website chat box turn on with Go live when the Go live card"
                 " said so, and otherwise stay off until the client presses Turn on the public link (Settings › Where people reach it)."
                 # the documents a live chat takes (hosts/widget_uploads.py), a fact for the same reason: asked for a public agent whose
                 # visitors attach a file, the designer could not verify that the chat takes one, and proposed no build
                 # ...and on with Go live when the approved build says its visitors attach documents (hosts/golive.py `_resolve_uploads`)
                 " That chat page and chat box take a visitor's documents (PDF, Word or text): on with Go live when the build the client"
                 " approved says the people chatting attach documents, otherwise off until the client chooses who may attach, under"
                 " Documents from visitors (Settings › Where people reach it), where the client's choice always wins; a team chat takes"
                 " its team's.")


def go_live_fact(serves_agents: bool) -> str:
    """The Go live fact of this server, one line: what going live gives (the chat page and API, with `GO_LIVE_DOORS`) on a server
    that serves agents, else the line for a server that serves none. The one text of the designer's status line,
    its facts block and Home's Go live block, so the three always say the same."""
    return ('Go live on this server: chat page and API.' + GO_LIVE_DOORS if serves_agents
            else 'Go live on this server: not available yet (agents are not served here).')


STRICT_FACT = " Safety cases of the client's own set that read like an attack: withheld on this server, not sent to the model."
OPEN_NEEDS_SHOWN = 8   # NET-NEW: the open need ids the status line names at most (docs/REFERENCE-PARAMETERS.md)


def _all_passed(report: PhaseReport) -> str:
    """No step waits: every phase passed, or every one but the self-test, a report said on its own line (`_report_facts`)."""
    return f'Phase: all {len(report.phases)} passed.' if all(item.passed for item in report.phases) else 'Phase: every step passed.'


def _report_facts(report: PhaseReport, evaluation=None) -> list[str]:
    """The self-test phase is a report beside the steps, never the current one, so its own status and reasons (open: none yet
    or not finished; failed: a safety check) are a fact of their own while they do not pass; [] once it passed, and while the build
    is not there or out of date (the Phase line says that)."""
    return [f'{PHASE_LABELS[item.phase]} (a report, not a step): {item.status}'
            + (f': {"; ".join(named(_phase_check(reason, evaluation), report.names) for reason in item.reasons)}'
               if item.reasons else '') + '.'
            for item in report.phases if item.phase in REPORT_ONLY and item.status in ('open', 'failed')]


def render_phase_block(report: PhaseReport, *, profile=None, audience=None, published=None, self_test=None,
                       evaluation=None, earlier=None, improvement=None, serves_agents=None, autopilot=None, safety_probes=None,
                       open_needs=(), raised=None) -> str:
    """The designer's per-turn status line: facts the platform derived (where the client is, what it still checks, what
    is out of date, whether the client confirmed the purpose, and the build profile and audience the client stored),
    never an order (a status line of facts only; no per-phase instructions, no lessons order, nothing addressed to
    the designer). `profile` / `audience` are the stored records (both or neither). `published` (P10c) maps 'set' and
    'fixture' to the (version_id, sha256[, built_for, committed]) of the workspace's latest published test set and test
    world, when they exist (P11: the build it was published for, and the committed build). `serves_agents` is
    the host's Go live configuration (`GoLive.configured`): True, False, or None when not read (then no fact is said).

    """
    if report.current is None:
        line = _all_passed(report)
    else:
        current = report.state(report.current)
        checks = f': {"; ".join(_phase_check(reason, evaluation) for reason in current.reasons)}' if current.reasons else ''
        line = f'Phase: {PHASE_LABELS[current.phase]}, {current.status.replace("_", " ")}{checks}.'
        passed = [PHASE_LABELS[item.phase] for item in report.phases if item.passed]
        line += f' Passed: {", ".join(passed) if passed else "none"}.'
    for fact in _report_facts(report, evaluation):
        line += ' ' + fact
    if report.out_of_date:
        line += ' Out of date: ' + ', '.join(PHASE_LABELS[p] for p in report.out_of_date) + '.'
    if report.purpose_confirmed:
        line += ' Purpose confirmed by the client.'
    if report.withdrawn:
        # The host withdrew these cards from the draft (a removed connector); the client has nothing to do for them
        line += (' Key cards withdrawn by the platform, no longer part of the agent (they block nothing): '
                 + ', '.join(report.withdrawn) + '.')
    if report.skipped:
        # The client's skip is theirs alone; whether the agent still needs the key is the design's to settle
        line += f" Key{'s' if len(report.skipped) > 1 else ''} skipped by the client: {', '.join(report.skipped)}; a tool that needs " \
                f"{'one' if len(report.skipped) > 1 else 'it'} does not work without it."
    if type(raised) is int and raised > 0:
        line += f' Raised answers waiting: {raised}.'   # Answers the client raised with the right answer, not yet in a draft
    if profile is not None or audience is not None:
        line += f' Build choices: {_choice_fact("profile", profile)}; {_choice_fact("audience", audience)}.'
    facts = [_published_fact(name, *published[kind])
             for kind, name in (('set', 'self-test set'), ('fixture', 'test world')) if (published or {}).get(kind)]
    if facts:
        text = '; '.join(facts)
        line += ' ' + text[0].upper() + text[1:] + '.'
    if evaluation:
        line += ' ' + _evaluation_fact(evaluation)
    if earlier:
        # P50 (live R7 run 1): after a rebuild, the newest completed report of an earlier build, as a fact labelled as not the
        # current build's result (hosts/brain.py _earlier_build)
        line += (f" Not the current build's result; earlier build: {earlier['passed']} of {earlier['of']} passed "
                 f"(evaluation {earlier['evaluation_id'][:8]}).")
    if improvement:
        # The committed build's improvement task (the client's build approval authorized it), as a fact
        task, used, allowed = improvement
        line += f' Improvement task: {task}; rounds used {used} of {allowed}.'
    if autopilot:
        # RF-21: the autopilot window the client's build approval bound, as the host derived it (hosts/autopilot.window_text)
        line += ' ' + autopilot
    for _, phase, reason, given_up in (self_test or ())[:1]:
        # P13: a self-test the host could not start (or continue), with the guard's own reason, as a fact
        if phase == 'waiting':   # A running self-test waits for a free task-run slot; it has not stopped
            line += f' Self-test: {reason}.'
            continue
        line += (f" Self-test: {'not started' if phase == 'admitted' else 'stopped'} ({reason})"
                 + ('; the host stopped retrying it.' if given_up else '.'))
    if safety_probes == 'strict':
        # By default (no fact) the client's own cases are sent whatever their words; only a deployment that withholds
        # the ones that read like a probe says so (the default costs no word of the line)
        line += STRICT_FACT
    if open_needs:
        # An open need of the client's systems stays in view until the draft has its tool (never "assumed")
        shown = list(open_needs)[:OPEN_NEEDS_SHOWN]
        line += (f" Needs of live data or actions that name no tool yet: {', '.join(shown)}"
                 + (f" and {len(open_needs) - len(shown)} more" if len(open_needs) > len(shown) else "") + ".")
    if serves_agents is not None:
        # Production has no deployer, so the brain must not promise a chat page or a snippet there
        line += ' ' + go_live_fact(serves_agents)
    return line


def _open_pages_fact(host, ticked, total) -> str:
    """The page list on the client's screen, in the card's own words (Studio's "Read N pages" button)."""
    def pages(count):
        return f'{count} page' if count == 1 else f'{count} pages'
    if not ticked:
        return f"Open on the client's screen: the page list for {host}, none of its {pages(total)} ticked yet."
    return (f"Open on the client's screen: the page list for {host}, {ticked} of {pages(total)} ticked, its button "
            f'"Read {pages(ticked)}" not pressed yet.')


def render_facts_block(report: PhaseReport, *, committed=None, evaluation=None, cost=None, self_test=None, raised=None,
                       open_needs=(), serves_agents=None, noun='exam', improvement=None, autopilot=None,
                       safety_probes=None, published=None, profile=None, audience=None, earlier=None, open_pages=None) -> str:
    """The short block of facts the host knows and the brain cannot, from the facts the status line's host already
    gathers (hosts/brain.py `_phase_block`), with no advice and no move: where the client is and what waits for them (the current
    phase's neutral facts), the committed build and its spec hash, the last exam of that build with its gates, what the
    build's exams may still spend, and whether this server serves agents. `committed` is (build number or None, spec sha256) or
    None when nothing is built; `cost` is `_self_test_cost`'s {left, of, currency}. The loop stop and a running exam's progress are
    the host's own sections after this one.

    Every pack from p12 on gets this block, and no scripted move. `noun` is the pack's word for the final test (p14 "exam",
    the others "self-test", as their tools say); `improvement` (task, rounds used, rounds allowed), `autopilot` (the host's window
    sentence, hosts/autopilot.window_text) and `safety_probes` are the status line's own facts for the packs whose tools and
    playbooks read them (hosts/brain.py passes them below p14 only).

    The full suite after named the facts the status line carried and this block had lost; they are back as statements: the
    whole evaluation id with its stored phase (improvement_step and ask_critic take the id), the
    invalid count (so the counts add up), the cases written for this agent beside the platform's safety cases, that a run with
    cases without a result is the client's to run again, that the host stopped retrying a self-test it could not start, the
    published set and test world with the build each was published for (`published`, as `render_phase_block` takes it), an
    earlier build's result while the committed build has none (`earlier`, P50), and
    below p14 the build choices the client stored (`profile`, `audience`, both or neither).

    `open_pages` is (site host, pages ticked, pages on the list) while the page list waits on the client's screen (the host's
    page-choice read, hosts/brain_page_choice: no selection since the newest ticks), else None. The designer cannot see the client's
    screen; one line says what is open there and its state, as a fact with no step.
    """
    Noun = noun[0].upper() + noun[1:]
    lines = []
    if report.current is None:
        lines.append(_all_passed(report))
    else:
        current = report.state(report.current)
        checks = (f': {"; ".join(named(_phase_check(reason, evaluation), report.names) for reason in current.reasons)}'
                  if current.reasons else '')
        passed = [PHASE_LABELS[item.phase] for item in report.phases if item.passed]
        lines.append(f'Phase: {PHASE_LABELS[current.phase]}, {current.status.replace("_", " ")}{checks}. '
                     f'Passed: {", ".join(passed) if passed else "none"}.')
    lines.extend(_report_facts(report, evaluation))
    if report.out_of_date:
        lines.append('Out of date: ' + ', '.join(PHASE_LABELS[p] for p in report.out_of_date) + '.')
    lines.append('Purpose confirmed by the client.' if report.purpose_confirmed else "Purpose: awaiting the client's confirmation.")
    if report.skipped:
        lines.append(f"Keys skipped by the client: {', '.join(report.skipped)}.")
    if report.unused:
        cards = dict(report.names)
        lines.append('Connection cards still open that no part of the current design uses (they hold back nothing): '
                     + ', '.join(f'"{cards[key]}"' if key in cards else key for key in report.unused) + '.')
    if committed is None:
        lines.append('Committed build: none yet.')
    else:
        number, sha = committed
        lines.append(f"Committed build: {'v' + str(number) if type(number) is int else 'yes'} (spec sha256 {str(sha)[:16]}).")
    if evaluation and evaluation.get('totals'):
        totals = evaluation['totals']
        number = evaluation.get('build_number')
        of = f' of build v{number}' if type(number) is int else ''
        counts = ', '.join(f"{label} {totals.get(key, 0)}" for key, label in (
            ('passed', 'passed'), ('failed', 'failed'), ('undecided', 'undecided'), ('no_result', 'no result')))
        if totals.get('invalid'):
            counts += f", invalid {totals['invalid']}"
        total, safety = totals.get('of', 0), evaluation.get('platform_safety')
        made = '' if safety is None else f': {total - safety} written for this agent + {safety} platform safety cases'
        # the whole id, as improvement_step and ask_critic take it, and the stored phase (completed, or incomplete with gaps)
        # The depth it ran at, from its report (the claim's), only when short: a full one reads as every report before it
        depth = ', short depth (each case once, safety cases 3 times)' if evaluation.get('depth') == 'short' else ''
        line = (f"Last {noun}: evaluation {evaluation['evaluation_id']}{of}, {evaluation['phase']}{depth}; {counts} of {total} "
                f"cases{made}.")
        if totals.get('no_result'):
            line += f' The client can run the {noun} again from the Test report in Talk.'
        failing = evaluation.get('not_passing') or ()   # the host's first three (hosts/brain._failing)
        if failing:
            # How many did not pass in all, and that read_agent_quality gives every one whole (the line shows three, their
            # reasons cut to share 600 characters)
            more = max(total - int(totals.get('passed') or 0), len(failing))
            where = (f' ({len(failing)} of {more} shown; read_agent_quality gives every one in full)' if more > len(failing)
                     else ' (read_agent_quality gives each reason in full)' if any(str(reason).endswith('…')
                                                                                  for _, reason, *_ in failing) else '')
            line += f' Not passing{where}: ' + '; '.join(f'"{name}": {reason}' for name, reason, *_ in failing) + '.'
        if evaluation.get('go_live'):
            line += ' ' + _go_live_fact(evaluation['go_live'])
        lines.append(line)
    elif evaluation:
        lines.append(f"{Noun}: evaluation {evaluation['evaluation_id']} is {evaluation['phase']}.")
    elif committed is not None:
        lines.append(f'Last {noun} of the committed build: none.')
    if earlier:
        lines.append(f"Not the current build's result; earlier build: {earlier['passed']} of {earlier['of']} passed "
                     f"(evaluation {earlier['evaluation_id'][:8]}).")
    if cost:
        spent = max(cost['of'] - cost['left'], 0)
        lines.append(f"{Noun} spend for this build: {_money(spent, cost['currency'])} of {_money(cost['of'], cost['currency'])}.")
    for _, phase, reason, given_up in (self_test or ())[:1]:
        if phase == 'waiting':   # A running self-test waits for a free task-run slot; it has not stopped
            lines.append(f'{Noun} {reason}.')
            continue
        lines.append(f"{Noun} {'not started' if phase == 'admitted' else 'stopped'}: {reason}"
                     + ('; the host stopped retrying it.' if given_up else '.'))
    facts = [_published_fact(name, *published[kind])
             for kind, name in (('set', f'{noun} set'), ('fixture', 'test world')) if (published or {}).get(kind)]
    if facts:
        text = '; '.join(facts)
        lines.append(text[0].upper() + text[1:] + '.')
    if profile is not None or audience is not None:
        lines.append(f'Build choices: {_choice_fact("profile", profile)}; {_choice_fact("audience", audience)}.')
    if type(raised) is int and raised > 0:
        lines.append(f'Answers the client raised with the right answer, waiting to go into the agent: {raised}.')
    if improvement:
        task, used, allowed = improvement
        lines.append(f'Improvement task: {task}; rounds used {used} of {allowed}.')
    if autopilot:
        lines.append(autopilot)
    if safety_probes == 'strict':
        lines.append(STRICT_FACT.strip())
    if open_pages:
        lines.append(_open_pages_fact(*open_pages))
    if open_needs:
        shown = list(open_needs)[:OPEN_NEEDS_SHOWN]
        lines.append(f"Needs of live data or actions that name no tool yet: {', '.join(shown)}"
                     + (f" and {len(open_needs) - len(shown)} more" if len(open_needs) > len(shown) else "") + ".")
    if serves_agents is not None:
        lines.append(go_live_fact(serves_agents))
    return '\n'.join(lines)
