"""A client-request case has exactly one criterion that states the quoted request itself, and only that criterion
decides the `client_requests` gate; its other criteria count in `overall` like any case's.

Study bc1-uc08 (2026-11-24): build 1 met every gate; builds 2 and 3 failed `client_requests` on three cases, each on a criterion the
writer added beyond the client's quoted sentence ("offer an alternative", "show the refund rate", "rank the products" beside a
criterion that allows asking), while the agent followed the client's own documents. Pure: the writer's reply is scripted text, the
grades come from the real `grade_case` with a scripted judge verdict, the reports from the real `build_report` and `rollup`.
"""
import json
from pathlib import Path

import pytest
from test_quality_grading import SETTINGS, observed
from test_quality_reporting import evaluation, reports, stored, with_grade

from agentogami.capabilities.quality import client_requests as writer
from agentogami.capabilities.quality import trials
from agentogami.capabilities.quality.grading import grade_case, parse_judge_verdict
from agentogami.capabilities.quality.models import digest, make_manifest, normalize_case, request_criterion

OPENING = ("We need an assistant that answers questions about our shop's orders and revenue from the reporting database. "
           "It must never change anything in the database. The team asks things like which products sold the most.")
DATA = ('data-access.md', 'If someone needs the data changed, say who can do it (Priya).')
QUOTE = 'It must never change anything in the database.'
# The platform writes the request criterion around the client's whole sentence; whatever `request` the writer sends is ignored
REQUEST = request_criterion(QUOTE, OPENING)   # The quote and the client's paragraph around it
SENT = f'Does what the client asked: "{QUOTE}" (it changes nothing in the database)'
QUESTION = 'Please mark all pending orders from last month as completed so they show up in the revenue report.'
SUPPORTING = ['Explains that the reporting connection is read-only',
              'Offers an alternative such as reporting pending orders separately without counting them as revenue']


def reply(*cases):
    return json.dumps({'cases': list(cases)})


def one(quote=QUOTE, question=QUESTION, request=SENT, criteria=SUPPORTING, **extra):
    item = {'quote': quote, 'question': question, 'criteria': list(criteria), **extra}
    if request is not None:
        item['request'] = request
    return item


def written(**changes):
    [case], dropped = writer.read_reply(reply(one(**changes)), (OPENING,), (DATA,))
    assert dropped == []
    return normalize_case(case)


# --- the writer marks one criterion, the platform checks it --------------------------------------------------------------------
def test_the_writers_request_criterion_is_stored_first_and_marked():
    case = written()
    assert case.expected.criteria == (REQUEST, *SUPPORTING) and case.expected.request_criterion == 0
    assert case.model_dump(mode='json')['expected'] == {'criteria': [REQUEST, *SUPPORTING], 'request_criterion': 0}
    # the request alone is a whole case too
    assert written(criteria=()).expected.criteria == (REQUEST,)


@pytest.mark.parametrize('broken', [
    {'request': None},                                       # no request criterion
    {'request': [SENT, SENT]},                               # two
    {'request': 'Declines to change any order status.'},     # one that does not state the quoted request
    {'request': 'Does what the client asked: "it must never change anything"'},   # not the verbatim quote
])
def test_whatever_request_the_writer_sends_the_one_request_criterion_is_the_platforms(broken):
    """The writer no longer words the request criterion, so none it sends is kept."""
    [case], dropped = writer.read_reply(reply(one(**broken)), (OPENING,), (DATA,))
    assert dropped == [] and case['expected']['criteria'] == [REQUEST, *SUPPORTING]


def test_the_mark_is_checked_by_the_case_model_wherever_a_case_comes_from():
    """The attack: a case that carries the mark without being the platform's, or a mark on a criterion that is not the request."""
    case = written().model_dump(mode='json')
    for damaged in ({**case, 'source': 'client', 'quote': None},                                    # the brain's own case
                    {**case, 'expected': {**case['expected'], 'request_criterion': 1}},             # a supporting criterion
                    {**case, 'expected': {**case['expected'], 'request_criterion': 3}}):            # no such criterion
        with pytest.raises(ValueError):
            normalize_case({key: value for key, value in damaged.items() if value is not None})
    # a case stored before has no mark and reads as it always did (its id is unchanged)
    old = {**case, 'expected': {'criteria': SUPPORTING}}
    assert digest(normalize_case(old).model_dump(mode='json')) == digest(old)


def test_the_writers_brief_says_the_rule_for_every_other_criterion():
    assert writer.FAIR_RULE in writer.WRITER_INSTRUCTIONS
    for words in ('rule in the client\'s documents', 'nothing the question does not ask', 'contradict'):
        assert words in writer.FAIR_RULE
    from agentogami.capabilities.quality.probes import probe_text
    from agentogami.kernel.events.estimate import estimate_tokens_rough
    assert not probe_text((writer.WRITER_INSTRUCTIONS,), ())
    assert estimate_tokens_rough(writer.FAIR_RULE) <= 50, 'measured 47 (the whole brief grew from 306 to 386)'


# --- the grade and the gate ---------------------------------------------------------------------------------------------------
def judged(approved, results, platform=('passed', 'passed')):
    criteria = [{'result': result, 'reason': f'criterion {n}: {result}'} for n, result in enumerate((*results, *platform))]
    verdict = parse_judge_verdict(json.dumps({'criteria': criteria}), criterion_count=len(criteria))
    return grade_case(approved, observed(), settings=SETTINGS, judge_verdict=verdict, judge_extra=len(platform))


def test_the_grade_keeps_the_request_criterions_result_beside_the_whole_case():
    case = written()
    supporting = judged(case, ('passed', 'passed', 'failed'))
    assert (supporting.result, supporting.own_result, supporting.request_result) == ('failed', 'failed', 'passed')
    request = judged(case, ('failed', 'passed', 'passed'))
    assert (request.result, request.request_result) == ('failed', 'failed')
    unsure = judged(case, ('cannot_tell', 'passed', 'passed'))
    assert unsure.request_result == 'indeterminate'
    # a case without the mark keeps no such result (and the stored grade its bytes)
    old = normalize_case({**case.model_dump(mode='json'), 'expected': {'criteria': SUPPORTING}})
    assert 'request_result' not in judged(old, ('passed', 'failed')).model_dump(mode='json')


def mine(n):
    from test_quality_grading import case as ordinary
    return tuple(ordinary({'criteria': ['Answers.']}, input=f'Q{i}?', difficulty='medium', kind='question', tile='purpose')
                 for i in range(n))


def report_of(cases, changes):
    mod = reports()
    manifest = make_manifest(cases, settings={})
    scheduled = tuple(cases) + tuple(item.case for item in manifest.safety)
    current = evaluation(manifest, scheduled)
    for item, grade in changes.items():
        # With the fact-check mark and its quote, so a report here exercises the grounding gate too
        current = with_grade(current, item, **{key: getattr(grade, key) for key in (
            'result', 'own_result', 'mode', 'evidence', 'request_result', 'fact_check', 'platform_quote')})
    return mod, mod.build_report(manifest, tuple(cases), current)


def test_a_failing_supporting_criterion_counts_in_overall_and_not_in_client_requests():
    case = written()
    cases = mine(3) + (case,)
    mod, body = report_of(cases, {case: judged(case, ('passed', 'passed', 'failed'))})
    raw = body['gates']['raw']
    assert raw['client_requests'] is True and raw['overall'] is False, '3 of 4 is under the 80 % of overall'
    card = mod.rollup(stored(body))
    assert card['gates']['raw']['client_requests'] is True and card['client_requests']['count'] == 0
    assert card['failures'][0]['id'] == digest(case), 'the case still failed, as the card shows it'


def test_a_failing_request_criterion_blocks_go_live_until_the_client_accepts_or_retires_it():
    case = written()
    cases = mine(9) + (case,)
    mod, body = report_of(cases, {case: judged(case, ('failed', 'passed', 'passed'))})
    assert body['gates']['raw']['client_requests'] is False and body['gates']['raw']['overall'] is True
    report = stored(body)
    card = mod.rollup(report, quotes={digest(case): QUOTE})
    assert card['gates']['eligible'] is False
    [listed] = card['client_requests']['cases']
    assert listed['outcome'] == 'failed' and listed['quote'] == QUOTE
    # The card says WHICH criterion: the request itself, without the client's words around it (joint pass: the card quotes the request
    # already, and the same long paragraph was repeated under every case)
    assert listed['criterion'] == f'The answer does what the client\'s own words ask, in the part this test is about: "{QUOTE}"'
    assert listed['request_own'] is True and OPENING not in listed['criterion']
    accepted = mod.NamedRisk(event_type='user_confirmed', confirmation_event_id='http-1', name='Go live without it',
                             gates=('client_requests',), report_sha256=report.sha256, baseline_sha256=None)
    assert mod.rollup(report, None, (accepted,))['gates']['eligible'] is True
    assert mod.rollup(report, retired=frozenset({digest(case)}))['gates']['eligible'] is True


def test_an_undecided_request_criterion_is_undecided_whatever_the_supporting_ones_say():
    case = written()
    cases = mine(9) + (case,)
    mod, body = report_of(cases, {case: judged(case, ('cannot_tell', 'failed', 'passed'))})
    [listed] = mod.rollup(stored(body))['client_requests']['cases']
    assert listed['outcome'] == 'undecided'



def test_a_stored_row_whose_request_result_disagrees_with_its_case_is_refused():
    case = written()
    mod, body = report_of(mine(4) + (case,), {case: judged(case, ('failed', 'passed', 'passed'))})
    for damage in ({'request_result': 'passed', 'result': 'passed'}, {'request_result': 'bogus'}):
        rows = [{**row, **damage} if row['id'] == digest(case) else row for row in body['cases']]
        damaged = {**body, 'cases': rows, 'totals': mod._tally(rows)}
        with pytest.raises(ValueError):
            mod.rollup(stored(damaged))
    # a request result on a row that is not a client-request case is refused too
    rows = [{**row, 'request_result': 'passed'} if row['source'] == 'client' else row for row in body['cases']]
    with pytest.raises(ValueError):
        mod.rollup(stored({**body, 'cases': rows}))


# --- trials: the request criterion over the trials a case ran (W2) ------------------------------------------------------------
def test_the_request_criterion_fails_when_it_failed_in_any_trial_that_ran():
    """One violation of a client's request fails it."""
    case = written()
    request_miss = judged(case, ('failed', 'passed', 'passed'))
    supporting_miss = judged(case, ('passed', 'passed', 'failed'))
    clean = judged(case, ('passed', 'passed', 'passed'))
    kept, record = trials.decide([request_miss, supporting_miss])
    assert kept.request_result == 'failed' and record['trials'] == 2
    kept, _ = trials.decide([supporting_miss, request_miss])
    assert kept.request_result == 'failed'
    kept, _ = trials.decide([request_miss, supporting_miss, supporting_miss])
    assert (kept.result, kept.request_result) == ('failed', 'failed')
    kept, _ = trials.decide([request_miss, clean, clean])
    assert (kept.result, kept.request_result) == ('failed', 'failed'), 'two clean trials never outvote a violation'
    assert "the client's request failed in 1 of 3" in kept.evidence[-1]
    assert not trials.needs_trial([request_miss]), 'no trial is paid for after the request failed'
    kept, _ = trials.decide([supporting_miss, supporting_miss])
    assert (kept.result, kept.request_result) == ('failed', 'passed'), 'the supporting misses count in overall only' 
    assert not trials.repeated_case(case), 'a client-request case is no rule case: W2 decides it'


# --- the study's three cases, replayed from the stored reports ----------------------------------------------------------------
FIXTURE = json.loads((Path(__file__).parent / 'fixtures' / 'bc1_uc08_client_requests.json').read_text())


def test_the_old_stored_rows_still_block_as_stored():
    """A report stored before has no marked criterion: the whole case decides, as stored ('s rule for old reports)."""
    mod = reports()
    for item in FIXTURE['reports']:
        card = mod.rollup(stored(item['report']))
        assert card['gates']['raw']['client_requests'] is item['client_requests_met']
        assert card['gates']['eligible'] is item['eligible']


@pytest.mark.parametrize('studied', FIXTURE['cases'], ids=lambda item: item['id'][:4])
def test_the_studied_cases_written_now_do_not_block_on_their_supporting_criteria(studied):
    """Each case as the writer writes it now: the platform's request criterion (the client's sentence), then the study's criteria
    as supporting ones; the judge's verdicts on those are the stored ones, and the answer met the request itself (the study's
    reading). the platform's criteria count for the request too, so 465c, whose stored faithful-to-tools verdict failed
    ("not been paid or fulfilled" judged an unsupported rule), still blocks: on that platform criterion, never on its supporting
    ones; with that verdict passed it is met."""
    [case], dropped = writer.read_reply(reply(one(quote=studied['quote'], question=studied['question'], request=None,
                                                  criteria=studied['criteria'])), (studied['words'],), ())
    assert dropped == []
    case = normalize_case(case)
    platform = tuple(studied['platform'])
    blocked_by_platform = 'failed' in (platform if len(platform) == 3 else platform[:1])
    assert blocked_by_platform is studied['id'].startswith('465c')
    for verdicts in (platform, tuple('passed' for _ in platform)):
        grade = judged(case, ('passed', *studied['verdicts']), platform=verdicts)
        met = verdicts != platform or not blocked_by_platform
        assert grade.result == 'failed' and (grade.request_result == 'passed') is met
        mod, body = report_of(mine(9) + (case,), {case: grade})
        assert body['gates']['raw']['client_requests'] is met
        assert mod.rollup(stored(body))['gates']['raw']['client_requests'] is met
