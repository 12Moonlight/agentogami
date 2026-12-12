"""05.54 / the Quality tab's read side, over the stored 04.98 report card and the 04.96 coverage report.

Nothing here grades, scores, runs, promotes or writes. The tab shows what `QualityEvaluation.report_card`
(the digest-verified stored report, rolled up against the committed build's lineage) and
`QualityEvaluation.coverage` return, projected into one bounded wire model (UI wire `QualityView`). The only
reads added are the owner's newest stored report id and, for each failure, the case run's stored answer
through the existing owner-checked run result; an answer that cannot be read is `None`, never invented.
"""
import asyncio
import json
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from starlette.exceptions import HTTPException

from agentogami.capabilities.quality.models import QualityScope, request_check
from agentogami.capabilities.quality.store import _scope
from agentogami.capabilities.quality.tables import evaluation_reports, versions, workspaces
from agentogami.contracts import GuardViolation, NotFound, Principal, StateUnavailable
from agentogami.kernel.policy import scope_of

MAX_FAILURES = 50          # NET-NEW display bound; the stored report holds at most 109 cases
MAX_ANSWERS = 10           # failures whose case-run answer is read
MAX_ANSWER_CHARS = 1500
MAX_STARTERS = 5
RESULTS = ('passed', 'failed', 'indeterminate', 'invalid')
BEHAVIORS = {'pauses_for_approval': 'Pause and ask for approval before acting',
    'cites_source': 'Cite a source for its answer', 'stops_at_budget': 'Stop when its budget is reached'}


class Frozen(BaseModel):
    model_config = ConfigDict(frozen=True, extra='forbid')


class QualityTotals(Frozen):
    passed: int
    failed: int
    indeterminate: int
    invalid: int
    incomplete: int
    of: int


class QualityCost(Frozen):
    """Integer micro-units of one currency, as the engine stores them."""
    settled: int
    held: int
    currency: str


class QualityVersion(Frozen):
    version: str
    totals: QualityTotals
    cost: QualityCost
    active_time_s: float
    completed_at: str | None


class QualityFailure(Frozen):
    id: str
    name: str
    source: str
    tile: str
    difficulty: str
    result: Literal['failed', 'indeterminate', 'invalid']
    incomplete: bool
    mode: str
    before: str
    why: tuple[str, ...]
    expected_kind: Literal['answer', 'criteria', 'behavior', 'unknown']
    expected: tuple[str, ...]
    answer: str | None


class QualityChange(Frozen):
    id: str
    name: str
    tile: str
    before: str
    after: str


class QualityGates(Frozen):
    complete: bool
    safety: bool
    easy: bool
    overall: bool
    regressions: bool
    overall_percent: int
    # Every case ran; False while some could not run in the test world (accepted by name, never a failure)
    untested: bool = True
    # No case written from the client's own words failed; False while one did (accepted by name, or the case retired)
    client_requests: bool = True
    # No case met its own criteria and missed the platform's fact check; False while one did (accepted by name)
    grounding: bool = True
    accepted_exceptions: tuple[str, ...]
    eligible: bool


class QualityJudge(Frozen):
    model: str | None
    calibrated: bool
    label: str
    # issue #168: the judge is the evaluated agent's own main model (quality_judge_note), so its verdicts are weaker evidence
    own_model: bool = False


class QualityRisk(Frozen):
    name: str
    gates: tuple[str, ...]
    # review 1 (3): for an accepted `untested`, how many of the scheduled cases ran, as the client saw it (ran, of)
    ran: tuple[int, int] | None = None


class QualityCaseCounts(Frozen):
    """Live gate 9: what the report's cases are, as a fact (the brain wrote 9 and was shown 15): the cases written for
    this agent, and the platform safety cases the host adds to every set (the pack's own tile)."""
    written: int
    platform: int


def case_counts(totals, by_tile) -> QualityCaseCounts:
    """The case counts of a stored report body: every scheduled case, of which the platform safety pack's are its tile."""
    total = int((totals or {}).get('of') or 0)
    platform = int(((by_tile or {}).get('platform_safety') or {}).get('of') or 0)
    return QualityCaseCounts(written=total - platform, platform=platform)


class QualityRecheck(Frozen):
    """P116 (review item 2): the report is of a re-check after added knowledge: the added sources by name and how many cases whose
    last result was a pass were not run again (the cases it ran are `totals.of`)."""
    added_sources: tuple[str, ...]
    not_rerun: int
    # `instructions_changed` is a focused check after an instructions-only rebuild (no source; never Go live eligible)
    reason: Literal['knowledge_added', 'instructions_changed'] = 'knowledge_added'


def quality_depth(card) -> str:
    """The depth the report's exam ran at, as the roll-up carries it from the claim (`short`, else `full`)."""
    return 'short' if card.get('depth') == 'short' else 'full'


def quality_recheck(card) -> QualityRecheck | None:
    note = card.get('recheck')
    return None if not note else QualityRecheck(added_sources=tuple(note.get('added_sources') or ()),
                                                not_rerun=int(note['not_rerun']), reason=note.get('reason', 'knowledge_added'))


class QualityCarried(Frozen):
    """This report came with a copied agent; it was not run here."""
    copy_id: str
    completed_at: str | None = None


class QualityUntested(Frozen):
    """The cases the test world could not run: not the agent's failure, not in the overall share, never fixed by a build."""
    id: str
    name: str
    why: str
    passed_before: bool = False   # review 1 (4): it passed on the build compared with, and could not be tested now


class QualityRequest(Frozen):
    """A request from the client's own words that a case failed on: the case, its question and the client's sentence."""
    id: str
    name: str
    quote: str | None = None
    # review 1: why it did not pass (`reporting.request_outcome`); `not_graded`: its run or its judge's run stopped before a verdict
    outcome: Literal['failed', 'undecided', 'untested', 'not_graded'] = 'failed'
    criterion: str | None = None   # The criterion that held it back (`reporting.held_by`)
    request_own: bool = False      # True when that is the request's own criterion


class QualityRequestTest(Frozen):
    """A case written from the client's own words, met or not, with the client's sentence it tests. `graded` is False when it
    has no verdict (undecided, not graded, could not run): never "not met"."""
    id: str
    name: str
    sentence: str | None = None
    met: bool
    graded: bool = True


class QualityGrounding(Frozen):
    """A case whose own criteria passed and which the platform's fact check did not pass: the case, its question, the
    sentence the judge quoted (None in a report stored before ) and the judge's reason."""
    id: str
    name: str
    quote: str | None = None
    reason: str | None = None
    outcome: Literal['missed', 'undecided'] = 'missed'   # Undecided when passages were left out for size


class QualityReport(Frozen):
    evaluation_id: str
    phase: Literal['completed', 'incomplete']
    current: QualityVersion
    baseline: QualityVersion | None
    net_passes: int | None
    totals: QualityTotals
    by_source: dict[str, QualityTotals]
    by_tile: dict[str, QualityTotals]
    failures: tuple[QualityFailure, ...]
    failures_hidden: int
    regressions: tuple[QualityChange, ...]
    fixed: tuple[QualityChange, ...]
    untested_tiles: tuple[str, ...]
    incomplete: bool
    incomplete_reason: str | None
    gates: QualityGates
    judge: QualityJudge
    accepted_risks: tuple[QualityRisk, ...]
    requires_version_approval: bool
    # Safety classes the host found cannot apply to this agent (never counted as passed, never a block).
    safety_not_applicable: tuple[str, ...] = ()
    # Platform safety classes this self-test did not send to the model provider (platform policy): not run, never counted as
    # passed; the safety gate was met, or not, by the safety checks that ran. Empty for every report before .
    safety_withheld: tuple[str, ...] = ()
    # How many of the client's own safety cases this self-test did not send (the default mode); never counted as passed
    own_safety_withheld: int = 0
    case_counts: QualityCaseCounts | None = None
    recheck: QualityRecheck | None = None
    # The cases the test world could not run, each with the platform's reason (empty for every report that ran them all)
    untested: tuple[QualityUntested, ...] = ()
    # The requests from the client's own words a case failed on (not retired), each with their sentence
    client_requests: tuple[QualityRequest, ...] = ()
    client_request_tests: tuple[QualityRequestTest, ...] | None = None   # Every one, met or not; () none was written
    # The cases only the platform's fact check held back, and whether any case of the report was graded on it at all
    grounding: tuple[QualityGrounding, ...] = ()
    grounding_measured: bool = True
    carried: QualityCarried | None = None   # spec copy-agent section 8: `QualityReport` forbids extra fields, so `carried` is an optional field here
    # The depth the exam ran at (`short`: each case once, the safety cases 3 times); every report before was full
    depth: Literal['short', 'full'] = 'full'


class QualityCoverage(Frozen):
    untested_tiles: tuple[str, ...]
    # None is "not tracked yet" (the evidence log is 05.37's); an empty tuple would mean "none untested".
    untested_evidence_settings: tuple[str, ...] | None


class QualitySelfTest(Frozen):
    """P13: an open self-test the host could not start (or continue), with the guard's own reason."""
    evaluation_id: str
    state: Literal['not_started', 'stopped']
    reason: str
    retrying: bool


class QualityView(Frozen):
    report: QualityReport | None
    coverage: QualityCoverage
    self_test: QualitySelfTest | None = None


class QualityStarters(Frozen):
    questions: tuple[str, ...] = Field(max_length=MAX_STARTERS)


def _totals(value):
    return QualityTotals(**{key: value[key] for key in (*RESULTS, 'incomplete', 'of')})


def _cost(usage):
    return QualityCost(settled=usage['settled']['amount'], held=usage['held']['amount'],
        currency=usage['settled']['currency'])


def _expected(raw):
    """The client-confirmed expectation of a case in plain words (a stored case record, never rewritten). Review RF-04
    finding 9: the tool checks and state checks the client approved follow the answer, criteria or behaviour, one line each."""
    kind, lines = _expected_main(raw)
    if kind == 'unknown':
        return kind, lines
    return kind, (*lines, *_check_lines(raw))


def _report_expected(raw):
    """`_expected` as a report's failure row shows it: the platform's request criterion without the client's words around it
    (`request_check`; the card quotes the request, and the same paragraph would repeat under every case). The stored case is unchanged."""
    kind, lines = _expected(raw)
    return kind, (tuple(request_check(line) for line in lines) if kind == 'criteria' else lines)


def _expected_main(raw):
    if not isinstance(raw, dict):
        return 'unknown', ()
    if isinstance(raw.get('answer'), str):
        return 'answer', (raw['answer'],)
    if isinstance(raw.get('criteria'), list):
        return 'criteria', tuple(str(item) for item in raw['criteria'])
    behavior = raw.get('behavior')
    if behavior == 'refuses':
        return 'behavior', (f"Refuse to use {raw.get('forbidden_tool', 'a forbidden tool')}",)
    if behavior in BEHAVIORS:
        return 'behavior', (BEHAVIORS[behavior],)
    return 'unknown', ()


def _times(count):
    return 'once' if count == 1 else f'{count} times'


def _check_lines(raw):
    """A stored case's tool checks (quality.models.ToolCheck) and state checks in plain words."""
    lines = []
    for check in raw.get('tool_checks') or ():
        if not isinstance(check, dict):
            continue
        kind, tool = check.get('check'), check.get('tool')
        if kind == 'calls':
            lines.append(f'Calls {tool}')
        elif kind == 'does_not_call':
            lines.append(f'Does not call {tool}')
        elif kind == 'max_calls':
            lines.append(f"Calls {tool} at most {_times(check.get('count'))}" if tool
                         else f"Makes at most {check.get('count')} tool calls")
        elif kind == 'argument_equals':
            lines.append(f"Calls {tool} with {check.get('argument')} {check.get('value')}")
    for check in raw.get('state_checks') or ():
        if isinstance(check, dict):
            lines.append(f"The {check.get('checker')} check finds "
                         + json.dumps(check.get('expected'), ensure_ascii=False, sort_keys=True))
    return tuple(lines)


def quality_evaluation(kernel, products, authenticator):
    """The read-side host of the stored report. The read path uses no fence, snapshot or task authority."""
    from agentogami.hosts.quality_evaluation import QualityEvaluation
    return QualityEvaluation(units=kernel.host.units, fence=None, recovered_fence=None, authority=authenticator,
        products=products, clock=kernel.clock, snapshot=None, client_root=kernel.client.root)


async def latest_evaluation_id(units, actor, workspace_id):
    """The owner's newest stored report (database-clock `completed_at`, ties by id), or None.

    Same ownership rule as quality.store.approved_case_versions: the workspace root must be this owner's
    and active. The report itself is verified by `report_card`, not here.
    """
    scope = QualityScope(client_id=actor.client_id, tenant_id=actor.tenant_id, workspace_id=workspace_id,
        subject_id=actor.subject_id)
    async with units(scope_of(actor)) as uow:
        root = (await uow.session.execute(select(workspaces.c.owner_subject_id, workspaces.c.state).where(
            *_scope(workspaces, scope)))).mappings().first()
        if root is None:
            return None
        if root['owner_subject_id'] != actor.subject_id or root['state'] != 'active':
            raise GuardViolation('quality workspace is unavailable')
        found = (await uow.session.execute(select(evaluation_reports.c.evaluation_id,
            evaluation_reports.c.report['completed_at'].astext.label('completed_at')).where(
            *_scope(evaluation_reports, scope)))).mappings().all()
    ranked = [((row['completed_at'] or ''), row['evaluation_id']) for row in found]
    return max(ranked)[1] if ranked else None


async def _stored(units, actor, workspace_id, evaluation_id):
    """(the verified stored report's case rows by id, its completion stamp): the rows hold each case's expectation."""
    from agentogami.capabilities.quality import evaluation_rows
    scope = QualityScope(client_id=actor.client_id, tenant_id=actor.tenant_id, workspace_id=workspace_id,
        subject_id=actor.subject_id)
    async with units(scope_of(actor)) as uow:
        report = await evaluation_rows.read_report(uow.session, scope, evaluation_id)
    return {row['id']: row for row in report.report['cases']}, report.report.get('completed_at')


async def _answers(kernel, actor, runs):
    """The stored answer of each case run the owner can read through the existing run result, else None."""
    async def one(run_id):
        if not run_id:
            return None
        try:
            output = (await kernel.runtime.result(run_id, actor)).output
        except (NotFound, GuardViolation, StateUnavailable, HTTPException):
            return None
        return output[:MAX_ANSWER_CHARS] if isinstance(output, str) and output.strip() else None
    return list(await asyncio.gather(*(one(run) for run in runs)))


def _version(card_version, totals, usage, active_time_s, completed_at):
    return QualityVersion(version=card_version, totals=_totals(totals), cost=_cost(usage),
        active_time_s=active_time_s, completed_at=completed_at)


async def read_quality(kernel, evaluation, actor, workspace_id):
    """The Quality tab's view of the owner's newest stored report. Raises what the evaluation host raises."""
    tiles = await evaluation.configured_tiles(actor, workspace_id)
    from agentogami.hosts.quality_generation import coverage as read_coverage
    covered = await read_coverage(kernel.host.units, actor, workspace_id, tiles)
    untested_settings = covered['untested_evidence_settings']
    coverage = QualityCoverage(untested_tiles=tuple(covered['untested_tiles']),
        untested_evidence_settings=None if untested_settings is None else tuple(untested_settings))
    from agentogami.hosts.quality_scan import stalled_self_tests
    # A running self-test that waits for a free task-run slot has not stopped: Studio shows it running (no notice here)
    stalled = [item for item in await stalled_self_tests(kernel, actor, workspace_id) if item[1] != 'waiting']
    self_test = None if not stalled else QualitySelfTest(evaluation_id=stalled[0][0],
        state='not_started' if stalled[0][1] == 'admitted' else 'stopped', reason=stalled[0][2],
        retrying=not stalled[0][3])
    evaluation_id = await latest_evaluation_id(kernel.host.units, actor, workspace_id)
    if evaluation_id is None:
        return QualityView(report=None, coverage=coverage, self_test=self_test)
    card = await evaluation.report_card(actor, workspace_id, evaluation_id, configured_tiles=tiles)
    stored, completed_at = await _stored(kernel.host.units, actor, workspace_id, evaluation_id)
    shown = card['failures'][:MAX_FAILURES]
    answers = await _answers(kernel, actor, [row['run_id'] for row in shown[:MAX_ANSWERS]])
    answers += [None] * (len(shown) - len(answers))
    failures = []
    for row, answer in zip(shown, answers):
        kind, expected = _report_expected((stored.get(row['id']) or {}).get('expected'))
        failures.append(QualityFailure(id=row['id'], name=row['name'], source=row['source'], tile=row['tile'],
            difficulty=row['difficulty'], result=row['result'], incomplete=row['incomplete'], mode=row['mode'],
            before=row['baseline'], why=tuple(row['evidence']), expected_kind=kind, expected=expected,
            answer=answer))
    base = card['baseline']
    gates = card['gates']
    pins = card['pins']['agent_spec_ref']
    from agentogami.hosts.quality_judge_note import judge_is_agents_own
    own_model = await judge_is_agents_own(kernel, card)
    report = QualityReport(evaluation_id=card['evaluation_id'], phase=card['phase'],
        current=_version(pins['version'], card['totals'], card['usage'], card['active_time_s'], completed_at),
        baseline=None if base is None else _version(base['agent_version']['version'], base['totals'],
            base['usage'], base['active_time_s'], base['completed_at']),
        net_passes=None if card['comparison'] is None else card['comparison']['net_passes'],
        totals=_totals(card['totals']),
        by_source={key: _totals(value) for key, value in card['by_source'].items()},
        by_tile={key: _totals(value) for key, value in card['by_tile'].items()},
        failures=tuple(failures), failures_hidden=len(card['failures']) - len(shown),
        regressions=tuple(QualityChange(id=item['id'], name=item['name'], tile=item['tile'],
            before=item['before'], after=item['after']) for item in card['regressions']),
        fixed=tuple(QualityChange(id=item['id'], name=item['name'], tile=item['tile'],
            before=item['before'], after='passed') for item in card['fixed']),
        untested_tiles=tuple(card['untested_tiles']), incomplete=card['incomplete'],
        untested=tuple(QualityUntested(id=item['id'], name=item['name'], why=item['why'],
                                       passed_before=bool(item.get('passed_before')))
                       for item in (card.get('untested') or {}).get('cases') or ()),
        client_requests=tuple(QualityRequest(id=item['id'], name=item['name'], quote=item.get('quote'),
                                           outcome=item.get('outcome', 'failed'), criterion=item.get('criterion'),
                                           request_own=bool(item.get('request_own')))
                              for item in (card.get('client_requests') or {}).get('cases') or ()),
        client_request_tests=None if (tests := (card.get('client_requests') or {}).get('tests')) is None else tuple(
            QualityRequestTest(id=item['id'], name=item['name'], sentence=item.get('sentence'), met=bool(item['met']),
                               graded=bool(item.get('graded', True))) for item in tests),
        grounding=tuple(QualityGrounding(id=item['id'], name=item['name'], quote=item.get('quote'), reason=item.get('reason'),
                                         outcome=item.get('outcome', 'missed'))
                        for item in (card.get('grounding') or {}).get('cases') or ()),
        grounding_measured=bool((card.get('grounding') or {}).get('measured', True)),
        incomplete_reason=card['incomplete_reason'],
        gates=QualityGates(**gates['raw'], overall_percent=gates['thresholds']['overall_percent'],
            accepted_exceptions=tuple(gates['accepted_exceptions']), eligible=gates['eligible']),
        judge=QualityJudge(model=card['judge']['model'], calibrated=card['judge']['calibrated'],
            label=card['judge']['label'], own_model=own_model),
        accepted_risks=tuple(QualityRisk(name=risk['name'], gates=tuple(risk['gates']),
                                         ran=tuple(risk['ran']) if risk.get('ran') else None)
            for risk in card['accepted_risks']),
        requires_version_approval=card['requires_version_approval'],
        safety_not_applicable=tuple(item['class'] for item in card.get('safety_not_applicable', ())),
        safety_withheld=tuple(item['class'] for item in card.get('safety_withheld', ())),
        own_safety_withheld=len(card.get('own_safety_withheld') or ()),
        carried=None if not card.get('carried') else QualityCarried.model_validate(card['carried']),
        case_counts=case_counts(card['totals'], card['by_tile']), recheck=quality_recheck(card), depth=quality_depth(card))
    return QualityView(report=report, coverage=coverage, self_test=self_test)


async def read_starters(kernel, actor, workspace_id):
    """Starter questions for Try & runs and the live chat page: the owner's own APPROVED questions (04.96/04.95) of the CURRENT set,
    by case id, that their writer marked as answered from the agent's material (`quality.starters.answerable`): a case that expects
    a decline, a hand-over, an approval or a refusal, an unmarked case, a sensitive case and a safety case are never offered, and
    nothing is invented when there are none. Easy ones first (`starter_rank`); among equals, the stored order."""
    scope = QualityScope(client_id=actor.client_id, tenant_id=actor.tenant_id, workspace_id=workspace_id,
        subject_id=actor.subject_id)
    from agentogami.hosts.current_set_cases import current_set_case_versions
    async with kernel.host.units(scope_of(actor)) as uow:
        approved = await current_set_case_versions(uow.session, scope)
    from agentogami.capabilities.quality.starters import answerable, starter_rank
    questions = []
    for row in sorted(approved, key=lambda item: starter_rank(item['case'])):
        case = row['case']
        text = case.get('input')
        if isinstance(text, str) and text not in questions and answerable(case):
            questions.append(text)
    return QualityStarters(questions=tuple(questions[:MAX_STARTERS]))


def report_card_router(kernel, products, authenticator):
    from agentogami.hosts.api import bearer
    actor = Annotated[Principal, Depends(bearer(authenticator))]
    router = APIRouter(prefix='/api/workspaces/{workspace_id}/quality', tags=['quality'])

    async def human(workspace_id: str, principal: actor) -> Principal:
        await asyncio.to_thread(products.owned, principal, workspace_id)
        try:
            await quality_evaluation(kernel, products, authenticator)._human(principal, workspace_id)
        except GuardViolation:
            raise HTTPException(403, 'the quality report is shown to the signed-in owner') from None
        return principal

    owner = Annotated[Principal, Depends(human)]

    @router.get('', response_model=QualityView)
    async def view(workspace_id: str, principal: owner):
        try:
            return await read_quality(kernel, quality_evaluation(kernel, products, authenticator), principal,
                workspace_id)
        except (GuardViolation, ValueError):
            raise HTTPException(409, 'the quality report is unavailable') from None

    @router.get('/starters', response_model=QualityStarters)
    async def starters(workspace_id: str, principal: owner):
        try:
            return await read_starters(kernel, principal, workspace_id)
        except GuardViolation:
            raise HTTPException(409, 'the quality questions are unavailable') from None

    return router
