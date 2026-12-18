"""Studio redesign slice 6: the conversation keeps a record line for each thing the platform recorded, made by the host from its
own records and never from what anyone wrote.

The person's Go live, a switch to another version, Stop, Start again and going back to a version are read from the workspace ledger's
verified decisions (the one producer `record_spec_decision`, through the host's routes); a reading of pages or a document from the
ingest results. Each line sits in the thread where it happened, by its record's time. Attacks: a confirmation written to the ledger
without the host's route (forged, or left unfinished) makes no line, and a designer's message that claims Go live makes none.
"""
from datetime import datetime, timedelta, timezone

import pytest
from pydantic_ai.messages import ModelRequest, ModelResponse, TextPart, UserPromptPart

from agentogami.hosts.spec_approval import DELIVER_SUBJECT, SERVING_SUBJECT, record_spec_decision
from agentogami.hosts.workspace_transcripts import _wire_transcript, evaluation_records, ledger_records, reading_records
from tests.capabilities.test_quality_report_rollup import V1, V2
from tests.hosts.test_quality_named_risk import owned, principal  # noqa: F401
from clients.brain.test_asgi_brain import brain_api_db, brain_client, _headers  # noqa: F401
from test_api import no_network  # noqa: F401
from test_brain_mounting_union import _serve

T0 = datetime(2026, 11, 29, 9, 0, tzinfo=timezone.utc)


def _lines(records):
    return [(item['record'], item.get('version'), item.get('count')) for item in records]


def test_go_live_a_switch_stop_start_and_restore_each_make_one_line_from_the_ledger(owned):
    products, store, wid, alice = owned
    record_spec_decision(store, wid, alice, V1, decision='confirm', request_id='deliver-1', subject=DELIVER_SUBJECT)
    record_spec_decision(store, wid, alice, V2, decision='confirm', request_id='deliver-2', subject=DELIVER_SUBJECT)
    record_spec_decision(store, wid, alice, V2, decision='reject', request_id='golive-stop:s1', subject=SERVING_SUBJECT)
    record_spec_decision(store, wid, alice, V2, decision='confirm', request_id='golive-start:s2', subject=SERVING_SUBJECT)
    record_spec_decision(store, wid, alice, V1, decision='confirm', request_id='golive-restore:r1', subject=SERVING_SUBJECT)
    records = ledger_records(store, wid, alice)
    assert _lines(records) == [('go_live', 1, None), ('switch', 2, None), ('stop', 2, None), ('start', 2, None), ('restore', 1, None)]
    assert all(item['kind'] == 'record' and item['id'].startswith('record:ev_') and item['at'] for item in records)
    assert len({item['id'] for item in records}) == 5


def test_a_confirmation_the_host_route_did_not_finish_or_another_person_made_records_no_line(owned):
    """Invariant 1: only the ledger's verified decision counts. An event appended past the producer (no kept result) is not a Go live,
    and a decision bound to another owner is not this person's."""
    products, store, wid, alice = owned
    store.record_event(wid, 'user_confirmed', {'subject_ref': 'sha256:forged', 'request_id': 'forged-1'}, subject=DELIVER_SUBJECT,
                       _internal=True)   # what a bypass of record_spec_decision would leave: an event with no verified result
    assert ledger_records(store, wid, alice) == []
    record_spec_decision(store, wid, alice, V1, decision='confirm', request_id='deliver-1', subject=DELIVER_SUBJECT)
    assert ledger_records(store, wid, principal('bob')) == [], "another person's read shows none of alice's decisions"


def test_readings_make_a_line_only_when_the_engine_read_something():
    rows = [{'job_id': 'j3', 'state': 'running', 'pages_read': 0, 'selection': {'kind': 'pages'}, 'created_at': T0},
            {'job_id': 'j2', 'state': 'partial', 'pages_read': 4, 'selection': {'kind': 'document'}, 'created_at': T0},
            {'job_id': 'j1', 'state': 'complete', 'pages_read': 18, 'selection': {'kind': 'pages'}, 'created_at': T0},
            {'job_id': 'j0', 'state': 'failed', 'pages_read': 0, 'selection': {'kind': 'pages'}, 'created_at': T0}]
    assert _lines(reading_records(rows)) == [('document_read', None, 4), ('pages_read', None, 18)]


def test_each_line_sits_in_the_thread_where_its_record_happened_and_words_make_none():
    rows = [('run_a', 0, ModelRequest(parts=[UserPromptPart(content='Build my shop agent', timestamp=T0)])),
            ('run_a', 1, ModelResponse(parts=[TextPart(content='I put version 1 live for you.')], timestamp=T0 + timedelta(minutes=1))),
            ('run_b', 0, ModelRequest(parts=[UserPromptPart(content='Thanks', timestamp=T0 + timedelta(minutes=10))])),
            ('run_b', 1, ModelResponse(parts=[TextPart(content='Glad to help.')], timestamp=T0 + timedelta(minutes=11)))]
    assert not [part for message in _wire_transcript(rows) for part in message['parts'] if part['kind'] == 'record'], \
        "the designer's claim makes no line"
    went = {'kind': 'record', 'id': 'record:ev_1', 'record': 'go_live', 'version': 1, 'count': None,
            'at': (T0 + timedelta(minutes=5)).isoformat()}
    late = {'kind': 'record', 'id': 'record:ev_2', 'record': 'stop', 'version': 1, 'count': None,
            'at': (T0 + timedelta(minutes=30)).isoformat()}
    shown = _wire_transcript(rows, records=[late, went])
    kinds = [part.get('record') or part.get('text') for message in shown for part in message['parts']]
    assert kinds == ['Build my shop agent', 'I put version 1 live for you.', 'go_live', 'Thanks', 'Glad to help.', 'stop']
    assert [message['role'] for message in shown if message['parts'][0]['kind'] == 'record'] == ['assistant', 'assistant']


# The finished self-test (walk of 2026-12-14): the designer's answer "The self-test is queued... Results aren't available yet"
# stayed the last word on the page after the test had passed 8 of 8. The engine's stored report makes its own line after it.

def _report(evaluation_id, completed_at, results, phase='completed'):
    cases = [{'id': f'c{index}', 'result': result} for index, result in enumerate(results)]
    return (evaluation_id, phase, {'completed_at': completed_at, 'cases': cases})


def test_each_finished_self_test_makes_one_line_with_the_engines_own_counts():
    rows = [_report('ev_b', (T0 + timedelta(minutes=9)).isoformat(), ['passed', 'failed', 'indeterminate', 'passed']),
            _report('ev_a', (T0 + timedelta(minutes=4)).isoformat(), ['passed'] * 8),
            _report('ev_c', None, ['passed']),                                             # no completion stamp: no line
            _report('ev_d', (T0 + timedelta(minutes=12)).isoformat(), ['invalid', 'invalid'], phase='incomplete')]
    lines = evaluation_records(rows)
    assert [(item['record'], item['count'], item.get('of')) for item in lines] == [
        ('self_test', 2, 4), ('self_test', 8, 8), ('self_test', None, None)], "no question graded: no '0 of 2 passed'"
    assert [item['id'] for item in lines] == ['record:eval:ev_b', 'record:eval:ev_a', 'record:eval:ev_d']
    assert lines[1]['at'] == (T0 + timedelta(minutes=4)).isoformat() and all(item['kind'] == 'record' for item in lines)


def test_the_finished_self_test_line_follows_the_designers_queued_message_and_its_words_make_none():
    rows = [('run_a', 0, ModelRequest(parts=[UserPromptPart(content='Build it', timestamp=T0)])),
            ('run_a', 1, ModelResponse(parts=[TextPart(content="The self-test is queued. Results aren't available yet.")],
                                       timestamp=T0 + timedelta(minutes=1))),
            ('run_b', 0, ModelRequest(parts=[UserPromptPart(content='Did it pass?', timestamp=T0 + timedelta(minutes=20))])),
            ('run_b', 1, ModelResponse(parts=[TextPart(content='The self-test passed every question.')],
                                       timestamp=T0 + timedelta(minutes=21)))]
    assert not evaluation_records([]), "no stored report, no line, whatever the designer said"
    finished = evaluation_records([_report('ev_a', (T0 + timedelta(minutes=4)).isoformat(), ['passed'] * 8)])
    shown = _wire_transcript(rows, records=finished)
    kinds = [part.get('record') or part.get('text') for message in shown for part in message['parts']]
    assert kinds == ['Build it', "The self-test is queued. Results aren't available yet.", 'self_test', 'Did it pass?',
                     'The self-test passed every question.']


@pytest.mark.postgres
def test_the_transcript_route_shows_the_finished_self_test_after_the_message_that_said_it_was_queued(
        brain_api_db, brain_client, tmp_path, monkeypatch):
    """The real flow, scripted: the designer builds, admits the self-test and says "Admitted"; while the test runs the conversation
    shows no line; once the engine stored its report, the route shows one line after that message, as the report counts."""
    from sqlalchemy import select
    from test_autopilot_window import _CURRENT, _drive, _fixture
    from test_selftest_evicted import _built_and_admitted, _script
    from agentogami.capabilities.quality.tables import evaluation_reports
    from agentogami.hosts import quality_judge
    from agentogami.testing.census.models import CensusTransport
    from agentogami.testing.db import run_async
    monkeypatch.setattr(quality_judge, 'deployment_judge', lambda deploy, spec: None)   # code-graded, as the rig's own tests
    settings, client, products, wid, shared, _ = _fixture(brain_api_db, tmp_path, brain_client, window=False)
    source = CensusTransport('anthropic', _script(products, wid, shared, settings))

    async def scenario():
        async with _serve(settings, client, products, source) as (api, kernel):
            shared['kernel'] = kernel
            job = await _built_and_admitted(api, kernel, wid)

            async def lines():
                transcript = (await api.get(f'/api/workspaces/{wid}/brain/transcript', headers=_headers())).json()
                return [part.get('record') or part.get('text') for message in transcript['messages'] for part in message['parts']
                        if part['kind'] in ('record', 'text')], transcript
            said, _ = await lines()
            assert said[-1] == 'Admitted' and 'self_test' not in said, 'a test still running has no line'
            await _drive(kernel, products, job)
            async with kernel.host.engine.connect() as conn:
                report = (await conn.execute(select(evaluation_reports.c.report).where(
                    evaluation_reports.c.evaluation_id == job.evaluation_id))).scalar_one()
            said, transcript = await lines()
            assert said[-2:] == ['Admitted', 'self_test']
            [line] = [part for message in transcript['messages'] for part in message['parts'] if part.get('record') == 'self_test']
            results = [case['result'] for case in report['cases']]
            assert line['id'] == f'record:eval:{job.evaluation_id}'
            # this rig's cases end undecided (no judge), so the line gives no counts: never "0 of 3 passed" (the counted case is
            # pinned above with literals)
            assert results and set(results) == {'indeterminate'}, results
            assert line['count'] is None and 'of' not in line
    try:
        run_async(scenario())
    finally:
        _CURRENT.clear()
