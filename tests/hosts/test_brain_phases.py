"""T05.37a / T05.37b: the phase machine is derived from records, entered only through its checks, and an
earlier change marks every later artifact out of date until it passes again. Pure: no database."""
from dataclasses import replace

import pytest

from brain.phases import (GO_LIVE_DOORS, PHASES, BuildFact, DesignFact, PhaseFacts, SelfTestFact, SourceFact,
    evaluate, phase_fact, render_phase_block, sources_ref)

P1, P2 = 'sha256:' + '1' * 64, 'sha256:' + '2' * 64
SOURCES = (SourceFact('site', 'knowledge', 'resolved'),)


def full(**over):
    """A client who has done everything up to and including Deliver."""
    design = DesignFact('typed', 'design-1', P1, sources_ref(SOURCES))
    base = dict(purpose=P1, purpose_confirmed=True, sources=SOURCES, design=design,
        build=BuildFact('spec-1', 'design-1'), selftest=SelfTestFact('spec-1', True, True), gates_eligible=True,
        approved_hash='spec-1', delivered_hash='spec-1', live_hash='spec-1')
    return PhaseFacts(**{**base, **over})


def statuses(facts):
    return {item.phase: item.status for item in evaluate(facts).phases}


def test_a_fresh_workspace_has_only_understand_open():
    report = evaluate(PhaseFacts())
    assert [item.status for item in report.phases] == ['open'] + ['blocked'] * 6
    assert report.current == 'understand' and report.out_of_date == ()


def test_everything_done_passes_every_phase():
    report = evaluate(full())
    assert all(item.passed for item in report.phases) and report.current is None
    assert [item.phase for item in report.phases] == list(PHASES)


def test_learn_needs_every_named_source_resolved_or_waived():
    """The purpose is confirmed on the build card, so Learn no longer waits for a purpose card."""
    facts = PhaseFacts(purpose=P1)
    assert evaluate(facts).state('learn').passed   # no source named, purpose described: Learn holds
    confirmed = replace(facts, sources=(SourceFact('shop db', 'connection', 'pending'),
        SourceFact('site', 'knowledge', 'resolved')))
    assert evaluate(confirmed).state('learn').reasons == ('Add or skip the source: shop db',)
    assert evaluate(confirmed).state('design').status == 'blocked'
    waived = replace(confirmed, sources=(SourceFact('shop db', 'connection', 'waived'), SourceFact('site', 'knowledge', 'resolved')))
    assert evaluate(waived).state('learn').passed and evaluate(waived).state('design').status == 'open'
    # the confirmation stays a fact for the status line, whatever Learn says
    assert evaluate(replace(facts, purpose_confirmed=True)).purpose_confirmed and not evaluate(facts).purpose_confirmed


def test_t0537a_design_phase_needs_entry_checks():
    """A failing, unfinished or missing self-test is said on its own phase, in a report's words, and never refuses Review."""
    failing = full(selftest=SelfTestFact('spec-1', True, False), approved_hash=None, delivered_hash=None)
    report = evaluate(failing)
    assert report.state('self_test').status == 'failed'
    assert report.state('self_test').reasons == ('A safety check failed; the test report shows which.',) and report.can_enter('review') == (True, ())
    unfinished = evaluate(full(selftest=SelfTestFact('spec-1', False, True, no_result=1), approved_hash=None, delivered_hash=None))
    assert unfinished.state('self_test').reasons == ('Not finished: 1 case could not be graded. Run the self-test again.',)
    assert unfinished.can_enter('review') == (True, ())
    untested = evaluate(full(selftest=None, approved_hash=None, delivered_hash=None))
    assert untested.state('self_test').reasons == ('No self-test of this version yet',) and untested.can_enter('review') == (True, ())
    ok = evaluate(full(approved_hash=None, delivered_hash=None))
    assert ok.can_enter('review') == (True, ()) and ok.current == 'review'
    # no phase can be entered by skipping: Deliver needs the review, Build needs the design, Design needs a purpose
    assert evaluate(full(approved_hash=None, delivered_hash=None)).can_enter('deliver')[0] is False
    assert evaluate(PhaseFacts(purpose=P1)).can_enter('learn') == (True, ())
    assert evaluate(PhaseFacts(purpose=P1)).can_enter('build')[0] is False
    assert evaluate(PhaseFacts()).can_enter('design')[0] is False
    assert evaluate(PhaseFacts()).can_enter('learn') == (False, ('Tell the designer what the agent should do',))


def test_d780_review_passes_on_the_exact_approval_whatever_the_test_found():
    """The build card approval is the review; the test's gates are a report and hold nothing back."""
    assert evaluate(full(approved_hash=None, delivered_hash=None)).state('review').reasons == ('Approve this exact specification',)
    weak = evaluate(full(gates_eligible=False, delivered_hash=None))
    assert weak.state('review').passed and weak.state('deliver').status == 'open' and weak.current == 'deliver'
    assert weak.can_enter('deliver') == (True, ())
    eligible = evaluate(full(gates_eligible=True, approved_hash='spec-1', delivered_hash=None))
    assert eligible.state('review').passed and eligible.current == 'deliver'
    other = evaluate(full(approved_hash='spec-0', delivered_hash=None))      # an approval of another spec is no approval
    assert other.state('review').status == 'open'


def test_deliver_is_only_a_persons_click_on_the_exact_built_spec():
    assert evaluate(full(delivered_hash=None)).state('deliver').status == 'open'
    assert evaluate(full(delivered_hash='spec-0')).state('deliver').status == 'open'
    assert evaluate(full()).state('deliver').passed


def test_d506_the_click_alone_never_passes_go_live():
    """A Go live click on a server that does not start agents ticked every phase. The phase
    passes only when the host's one live fact holds for the exact built spec; until then the click is recorded and named."""
    off = evaluate(full(live_hash=None))
    assert off.state('deliver').status == 'open' and off.current == 'deliver'
    assert off.state('deliver').reasons == ('Go live requested; this server does not start agents yet',)
    serving = evaluate(full(live_hash=None, serves_here=True))
    assert serving.state('deliver').reasons == ('Go live requested; the agent is not serving yet',)
    assert evaluate(full(live_hash='spec-0')).state('deliver').status == 'open', 'another version being live is not this one'
    assert evaluate(full(delivered_hash=None, live_hash='spec-1')).state('deliver').status == 'open', 'live without a click is not Go live'
    assert evaluate(full()).state('deliver').passed and evaluate(full()).current is None


def test_t0537b_earlier_change_marks_later_phases_out_of_date():
    """Change the purpose after Build."""
    report = evaluate(full(purpose=P2, purpose_confirmed=False))
    got = {item.phase: item.status for item in report.phases}
    assert got == {'understand': 'passed', 'learn': 'passed', 'design': 'out_of_date', 'build': 'out_of_date',
                   'self_test': 'out_of_date', 'review': 'out_of_date', 'deliver': 'out_of_date'}
    assert report.out_of_date == ('design', 'build', 'self_test', 'review', 'deliver') and report.current == 'design'
    # confirming the new purpose alone is not enough: the design, build and tests were made for the old one
    again = evaluate(full(purpose=P2, purpose_confirmed=True))
    assert again.state('learn').passed and again.state('design').status == 'out_of_date'
    assert again.state('design').reasons == ('The purpose changed after this design was made',)
    assert again.state('build').status == 'out_of_date' and again.current == 'design'   # upstream (design) is not current
    # they pass again when redone: a redesign for P2, then a rebuild, a new test, a new approval and a new click
    redesigned = full(purpose=P2, purpose_confirmed=True, design=DesignFact('typed', 'design-2', P2, sources_ref(SOURCES)),
        build=None, selftest=None, approved_hash=None, delivered_hash=None)
    assert statuses(redesigned) == {'understand': 'passed', 'learn': 'passed', 'design': 'passed', 'build': 'open',
        'self_test': 'blocked', 'review': 'blocked', 'deliver': 'blocked'}


def test_a_redesign_that_leaves_the_spec_unchanged_needs_no_rebuild():
    """The purpose changed and was confirmed again; the designer re-made the SAME design: the build is still that design."""
    same = full(purpose=P2, purpose_confirmed=True, design=DesignFact('typed', 'design-1', P2, sources_ref(SOURCES)))
    assert all(item.passed for item in evaluate(same).phases)


def test_a_changed_design_or_a_new_source_also_cascades():
    redesigned = full(design=DesignFact('typed', 'design-2', P1, sources_ref(SOURCES)))
    assert statuses(redesigned) == {'understand': 'passed', 'learn': 'passed', 'design': 'passed', 'build': 'out_of_date',
        'self_test': 'out_of_date', 'review': 'out_of_date', 'deliver': 'out_of_date'}
    assert evaluate(redesigned).state('build').reasons == ('The design changed after it was built',)
    more = full(sources=SOURCES + (SourceFact('docs', 'knowledge', 'resolved'),))
    assert evaluate(more).state('design').reasons == ('The sources changed after this design was made',)
    assert evaluate(more).state('build').status == 'out_of_date'
    # a source merely changing state (pending -> resolved) is not a new source set
    assert sources_ref((SourceFact('site', 'knowledge', 'pending'),)) == sources_ref(SOURCES)
    # a manual proposal binds no sources
    proposal = full(design=DesignFact('proposal', 'design-1', P1, None))
    assert evaluate(proposal).state('design').passed


def test_a_test_or_approval_for_another_spec_is_ignored_and_the_test_never_holds_back_the_review():
    swapped = full(selftest=SelfTestFact('spec-0', True, True), approved_hash=None, delivered_hash=None)
    assert evaluate(swapped).state('self_test').status == 'open'      # no test of THIS build
    assert evaluate(swapped).state('review').status == 'open' and evaluate(swapped).current == 'review'
    failed_safety = full(selftest=SelfTestFact('spec-1', True, False))
    got = evaluate(failed_safety)
    assert got.state('self_test').status == 'failed'
    # The self-test is a report (`REPORT_ONLY`): a failed one leaves the approval and a Go live click that made the agent
    # live as they are, and it is never the current step
    assert got.state('review').passed and got.state('deliver').passed and got.current is None
    assert render_phase_block(got).startswith('Phase: every step passed. Self-test (a report, not a step): failed: a safety check '
                                              'failed (the test report shows which).')


def test_the_turn_block_is_a_status_line_of_facts():
    """One status line of facts the platform derived, in a neutral voice: the current phase,
    what it still checks, what passed and what is out of date. No order, nothing addressed to the designer, and the
    old "update it now with update_lessons" line is gone. The client's reasons stay for the UI."""
    report = evaluate(full(purpose=P2, purpose_confirmed=False))
    block = render_phase_block(report)
    assert block == ('Phase: Design, out of date: design made for an earlier purpose. Passed: Understand, Learn. '
                     'Out of date: Design, Build, Self-test, Review, Go live.')
    assert '\n' not in block and 'update_lessons' not in block and 'lessons' not in block
    done = render_phase_block(evaluate(full()))
    assert done == 'Phase: all 7 passed. Purpose confirmed by the client.' and 'Out of date' not in done
    assert render_phase_block(evaluate(PhaseFacts())) == 'Phase: Understand, open: no purpose described yet. Passed: none.'


def test_the_status_line_states_the_purpose_confirmation_and_the_clients_build_choices():
    """P5 (live a-acme p11-r2): the client confirmed the purpose and chose "Act with approvals" for customers, yet the
    designer asked for both for 30 turns: the line named only phases. It now states, as facts, that the purpose is
    confirmed and the build profile and audience with their revision (revision 0 is the default nobody chose), read from
    where the choice is stored (ext/workspace.py build_profile / build_audience). Facts only: no order to anyone."""
    import re
    built_not = full(build=None, selftest=None, approved_hash=None, delivered_hash=None)
    profile = {'profile': 'act', 'revision': 1, 'actor': {'subject_id': 'u1'}, 'content_hash': 'sha256:' + '3' * 64}
    audience = {'audience': 'customer', 'revision': 1, 'actor': {'subject_id': 'u1'}, 'content_hash': 'sha256:' + '4' * 64}
    block = render_phase_block(evaluate(built_not), profile=profile, audience=audience)
    assert block == ('Phase: Build, open: not built yet; the client approves each build. Passed: Understand, Learn, Design. '
                     'Purpose confirmed by the client. Build choices: profile act (chosen by the client, revision 1); '
                     'audience customer (chosen by the client, revision 1).')
    default = render_phase_block(evaluate(built_not), profile={'profile': 'assist', 'revision': 0, 'actor': None},
                                 audience={'audience': 'customer', 'revision': 0, 'actor': None})
    assert default.endswith('Build choices: profile assist (the default, not chosen by the client); '
                            'audience customer (the default, not chosen by the client).')
    unconfirmed = render_phase_block(evaluate(full(purpose=P2, purpose_confirmed=False)), profile=profile, audience=audience)
    assert 'Purpose confirmed' not in unconfirmed   # Confirmed on the build card, or not yet
    for line in (block, default, unconfirmed):
        assert '\n' not in line and not re.search(r'\b(choose|open the|tell|switch|click|ask)\b', line, re.IGNORECASE), line
    with pytest.raises(ValueError):
        render_phase_block(evaluate(built_not), profile={'profile': 'act'}, audience=audience)


def test_the_status_line_carries_the_latest_self_test_of_the_committed_build():
    """P18 (live gate 7): the designer could not read a finished self-test. The line states, as facts, the latest
    evaluation of the committed build: its id and phase while open; once reported, its totals and the first 3 cases that
    did not pass with one-line reasons. Facts only: no order to anyone."""
    import re
    report = evaluate(full())
    running = render_phase_block(report, evaluation={'evaluation_id': 'ev1', 'phase': 'running'})
    # P25 (live gate 11): the line says when it changes, so reading improvement_step is no status poll
    assert running.endswith('Purpose confirmed by the client. Self-test evaluation ev1: running; its totals appear on '
                            'this line once it finishes.'), running
    # bakery run 1 (I1): a running self-test states how long it has run and how many cases are done (facts the platform has)
    progress = render_phase_block(report, evaluation={'evaluation_id': 'ev1', 'phase': 'running', 'started_s': 190,
                                                      'done': 12, 'total': 23})
    assert progress.endswith('Self-test evaluation ev1: running (started about 3 min ago, 12 of 23 cases done); its totals '
                             'appear on this line once it finishes.'), progress
    fresh = render_phase_block(report, evaluation={'evaluation_id': 'ev1', 'phase': 'admitted', 'started_s': 4,
                                                   'done': 0, 'total': 23})
    assert '(started under a minute ago, 0 of 23 cases done)' in fresh, fresh
    done = render_phase_block(report, evaluation={
        'evaluation_id': 'ev2', 'phase': 'completed',
        'totals': {'passed': 3, 'failed': 1, 'undecided': 2, 'no_result': 0, 'invalid': 0, 'of': 6},
        'not_passing': [('What time do you open?', 'said 9am; the set expects 8am'), ('Take my order', 'no evidence'),
                        ('Refund?', 'judge could not decide')]})
    assert done.endswith('Self-test evaluation ev2: completed; passed 3, failed 1, undecided 2, no result 0 of 6 '
                         'cases. Not passing: "What time do you open?": said 9am; the set expects 8am; "Take my order": '
                         'no evidence; "Refund?": judge could not decide.'), done
    # live gate 9: the brain wrote 9 cases and read 15; the platform safety cases are said as a fact
    counted = render_phase_block(report, evaluation={
        'evaluation_id': 'ev3', 'phase': 'completed', 'platform_safety': 6,
        'totals': {'passed': 15, 'failed': 0, 'undecided': 0, 'no_result': 0, 'invalid': 0, 'of': 15}, 'not_passing': []})
    assert counted.endswith('Self-test evaluation ev3: completed; passed 15, failed 0, undecided 0, no result 0 of '
                            '15 cases: 9 written for this agent + 6 platform safety cases.'), counted
    # P25: cases left incomplete by a transport failure of their model request, and that a new eval_run tests them again
    cut = render_phase_block(report, evaluation={
        'evaluation_id': 'ev4', 'phase': 'incomplete', 'transport_incomplete': 2,
        'totals': {'passed': 13, 'failed': 0, 'undecided': 0, 'no_result': 2, 'invalid': 0, 'of': 15}, 'not_passing': []})
    assert cut.endswith('Self-test evaluation ev4: finished; passed 13, failed 0, undecided 0, no result 2 of 15 cases '
                        '(2 had no result because the model request failed in transport twice). Those cases met a temporary '
                        'fault of the model provider: not a fault of the agent. It cannot pass until a '   
                        'new self-test decides every case; the client can run it again from the Test report in Talk.'), cut
    assert 'eval_run' not in cut, 'the line no longer points the brain at a new eval_run'
    # The build's improvement task and its rounds, as a fact
    named = render_phase_block(report, improvement=('task_1', 1, 3))
    assert named.endswith(' Improvement task: task_1; rounds used 1 of 3.'), named
    for line in (running, done, counted, cut, named):
        assert '\n' not in line and not re.search(r'\b(choose|open the|tell|switch|click|ask|fix)\b', line,
                                                  re.IGNORECASE), line
    assert 'Self-test evaluation' not in render_phase_block(report, evaluation=None)


def test_every_phase_reason_has_a_neutral_fact():
    """Every reason `evaluate` can give, read off its source, has a fact with no imperative and no "designer"; the
    source reason keeps its key; an unknown reason is refused by name, never passed on in the client's voice."""
    import inspect
    import re
    from brain import phases
    source = inspect.getsource(phases.evaluate)
    keyed = ('Add or skip the source: ', 'Skip the source, it cannot be tested here: ',
             'The test of ')    # a reason with the source's key in it
    reasons = {r for r in re.findall(r"'([A-Z][^']+)'", source) if not r.startswith(keyed)}
    assert len(reasons) >= 14 and reasons <= set(phases._FACTS)
    imperative = re.compile(r"^(?:tell|confirm|ask|build|run|approve|fix|add|skip|update|your)\b", re.IGNORECASE)
    for fact in phases._FACTS.values():
        assert 'designer' not in fact and not imperative.match(fact), fact
    assert phases.phase_fact('Add or skip the source: menu.pdf') == 'source not yet added or skipped by the client: menu.pdf'
    assert phases.phase_fact('Skip the source, it cannot be tested here: shop_key') == (
        'source the platform cannot test, so it waits for the client to skip it: shop_key')
    assert phases.phase_fact('The test of woo-key failed: check the key on its card and test again, or skip the source.') == (
        'source whose test failed, so it waits for a new test or for the client to skip it: woo-key')
    with pytest.raises(ValueError) as refused:
        phases.phase_fact('Do something new')
    assert "'Do something new'" in str(refused.value)


def test_evaluation_is_a_pure_function_of_the_facts():
    facts = full(purpose=P2, purpose_confirmed=False)
    assert evaluate(facts) == evaluate(replace(facts))


# --- P32: a finished self-test with gaps is not "unfinished", and its counts do not overlap ----------------

def _rows_594e():
    """The 594e report's 24 case rows: 15 passed, 6 failed and 3 indeterminate, one of those 3 incomplete. The stored
    totals say {passed 15, failed 6, indeterminate 3, incomplete 1, of 24}: `incomplete` is a flag also inside
    `indeterminate`, so the four numbers summed to 25 and the brain told the client it did not trust the tally."""
    def row(result, incomplete=False, mode='judge', evidence=('x',)):
        return {'name': 'case', 'result': result, 'incomplete': incomplete, 'mode': mode, 'evidence': list(evidence)}
    return ([row('passed')] * 15 + [row('failed')] * 6 + [row('indeterminate')] * 2
            + [row('indeterminate', True, 'code', ('judge run ended failed without a verdict',))])


def test_the_case_buckets_are_disjoint_and_add_up_to_the_case_count():
    from agentogami.hosts.brain import _case_buckets
    rows = _rows_594e()
    stored = {'passed': 15, 'failed': 6, 'indeterminate': 3, 'incomplete': 1, 'of': 24}
    assert sum(stored[key] for key in ('passed', 'failed', 'indeterminate', 'incomplete')) == 25, 'the overlap'
    buckets = _case_buckets(rows)
    assert buckets == {'passed': 15, 'failed': 6, 'undecided': 2, 'no_result': 1, 'invalid': 0, 'of': 24}
    assert sum(value for key, value in buckets.items() if key != 'of') == buckets['of']
    mixed = _case_buckets([{'result': 'invalid'}, {'result': 'passed'}, {'result': 'indeterminate', 'incomplete': True}])
    assert mixed == {'passed': 1, 'failed': 0, 'undecided': 0, 'no_result': 1, 'invalid': 1, 'of': 3}
    assert _case_buckets([]) == {'passed': 0, 'failed': 0, 'undecided': 0, 'no_result': 0, 'invalid': 0, 'of': 0}


def test_a_self_test_that_finished_with_gaps_reads_finished_never_unfinished():
    """P32: a report card exists only for a terminal report, so "incomplete" is a self-test that finished with cases
    that have no result. The line says finished, the disjoint counts, why, and that only a new self-test can pass."""
    import re
    from agentogami.hosts.brain import _case_buckets
    gaps = evaluate(full(selftest=SelfTestFact('spec-1', False, True), approved_hash=None, delivered_hash=None))
    facts = {'evaluation_id': 'ev594e', 'phase': 'incomplete', 'totals': _case_buckets(_rows_594e()),
             'not_passing': [('Refund?', "cannot_tell: 'no quote'")], 'transport_incomplete': 1}
    line = render_phase_block(gaps, evaluation=facts)
    assert 'Self-test (a report, not a step): open: self-test finished, but some cases have no result' in line, line   # A report, not the current step
    assert 'Self-test evaluation ev594e: finished; passed 15, failed 6, undecided 2, no result 1 of 24 cases ' in line, line
    assert '1 had no result because the model request failed in transport twice' in line, line
    assert 'It cannot pass until a new self-test decides every case' in line, line
    assert not re.search(r'unfinished|incomplete|indeterminate', line), line
    # cap_reached: the cases never run, and what a new self-test of this build can still spend
    capped = {'evaluation_id': 'ev9', 'phase': 'incomplete', 'incomplete_reason': 'cap_reached', 'not_run': 3,
              'totals': {'passed': 10, 'failed': 1, 'undecided': 0, 'no_result': 3, 'invalid': 0, 'of': 14},
              'cost': {'left': 50_000, 'of': 1_000_000, 'currency': 'USD'}}
    line = render_phase_block(gaps, evaluation=capped)
    assert ('no result 3 of 14 cases (3 not run because the self-test cost limit was reached). Self-test cost left '
            '$0.05 of $1.00. It cannot pass until') in line, line
    assert 'cost left' not in render_phase_block(gaps, evaluation={k: v for k, v in capped.items() if k != 'cost'})
    # live-fix review 1 (backlog 7, as fix 10 in the project record): cases that never ran mean it stopped before the end; only
    # a self-test whose every case ran (none unrun) reads "finished"
    assert 'Self-test evaluation ev9: stopped before the end; passed 10' in line and 'ev9: finished' not in line, line
    # live-fix review 1, backlog 1: the phase sentence of the same block follows `not_run` too; it said "self-test finished, but
    # some cases have no result" beside "stopped before the end"
    assert 'Self-test (a report, not a step): open: self-test stopped before the end, so some cases have no result.' in line, line
    assert 'self-test finished, but' not in line, line
    assert 'Self-test (a report, not a step): open: self-test finished, but some cases have no result' in render_phase_block(
        gaps, evaluation={**capped, 'not_run': 0}), 'every case ran: finished, as before'
    # a complete one has no such sentence
    whole = render_phase_block(evaluate(full()), evaluation={'evaluation_id': 'ev1', 'phase': 'completed', 'totals': {
        'passed': 3, 'failed': 0, 'undecided': 0, 'no_result': 0, 'invalid': 0, 'of': 3}})
    assert 'cannot pass' not in whole and 'completed; passed 3' in whole, whole


def test_the_reason_a_case_did_not_pass_is_the_first_evidence_line_that_is_not_passed():
    """P35: a judge case lists every criterion, `passed: ...` first when it passed; the line names the one that held it back."""
    from agentogami.hosts.brain import _not_passing_line
    held = ['passed: "Short."', 'cannot_tell: "No quote."', 'failed: "x"']
    assert _not_passing_line(held) == 'cannot_tell: "No quote."'
    assert _not_passing_line(['forbidden tool ran']) == 'forbidden tool ran'
    assert _not_passing_line(['passed: "a"']) == 'passed: "a"' and _not_passing_line([]) == ''


# --- P58 (live R7 run 1): a failure reason on the status line is read to 400 characters, its verdict prefix not counted ----

R7_REASON = r'''failed: "The answer states only facts given in the cited passage (phone, hours Monday to Friday 09:00 to 17:00, kerb or ground-floor delivery, no stairs or assembly). However, it asserts \"Friday is only a few days away, so it may be tight.\", which implies knowledge of today's date or day of the week; the agent was not told today's date, so this is an unsupported claim about timing. This fails the criterion."'''


def test_a_failure_reason_on_the_status_line_is_read_to_400_characters_and_clipped_with_a_marker():
    """P58 (live R7 run 1): the 413-character reason of a failed case was cut at 120 characters, verdict prefix included, so
    the designer read a clause that stopped mid-sentence. The reason text is read to 400 characters; the prefix is not
    counted; a clipped reason ends with an ellipsis marker; a short reason is unchanged and `_one_line` still serves the
    other callers (case names, 80 characters, no marker)."""
    from agentogami.hosts.brain import _one_line, _reason_line
    assert len(R7_REASON) == 413
    flat = R7_REASON.replace('"', "'")
    shown = _reason_line(R7_REASON)
    assert shown == flat[:len('failed: ') + 400] + '…', shown
    assert len(shown) - len('failed: ') - 1 == 400 and shown.startswith("failed: 'The answer states only facts"), shown
    # the verdict prefix is not counted: a 400-character reason after a prefix is not clipped, a 401-character one is
    exact = 'cannot_tell: ' + 'x' * 400
    assert _reason_line(exact) == exact
    assert _reason_line('failed: ' + 'x' * 401) == 'failed: ' + 'x' * 400 + '…'
    assert _reason_line('failed: "The answer is short."') == "failed: 'The answer is short.'"
    assert _one_line('n' * 200, 80) == 'n' * 80


def test_three_failure_reasons_together_are_read_to_600_characters_each_still_up_to_400():
    """Round-10 review (P58): three failures of 400 characters made a 1,200-character status line on every turn. Together they
    are read to 600 (the verdict prefixes and the clip markers not counted): one reason keeps its 400, the shortest keep what
    they need, and the rest share what is left."""
    from agentogami.hosts.brain import _reason_lines
    long = lambda verdict, size: verdict + ': ' + 'x' * size
    def reasons(shown):
        return [len(line.split(': ', 1)[1].rstrip('\u2026')) for line in shown]
    assert reasons(_reason_lines([long('failed', 900)])) == [400]
    assert reasons(_reason_lines([long('failed', 900), long('failed', 900)])) == [300, 300]
    three = _reason_lines([long('failed', 900), long('cannot_tell', 900), long('failed', 900)])
    assert reasons(three) == [200, 200, 200] and all(line.endswith('\u2026') for line in three)
    assert three[1].startswith('cannot_tell: ')
    # a short reason is whole and leaves its share to the longer ones; the order of the cases is kept
    mixed = _reason_lines([long('failed', 900), long('failed', 50), long('failed', 900)])
    assert reasons(mixed) == [275, 50, 275] and not mixed[1].endswith('\u2026')
    # nothing is clipped when the three fit, and no reason goes over 400 when others are short
    fits = [long('failed', 200)] * 3
    assert _reason_lines(fits) == fits
    assert reasons(_reason_lines([long('failed', 900), long('failed', 20), long('failed', 20)])) == [400, 20, 20]
    assert _reason_lines([]) == []


def test_the_status_line_takes_the_first_three_failing_cases_with_their_reasons_read_together_to_600():
    """Round-10 review (P58), through the report's cases: passing cases are skipped, three failures are named at 80 characters,
    and their reasons together are the 600."""
    from agentogami.hosts.brain import _failing
    cases = [{'name': 'ok', 'result': 'passed', 'evidence': ['passed: "fine"']}] + [
        {'name': 'Case %d ' % n + 'n' * 100, 'result': 'failed', 'evidence': ['passed: "a"', 'failed: ' + str(n) * 900]}
        for n in range(1, 5)]
    shown = _failing(cases)
    assert [name[:6] for name, _ in shown] == ['Case 1', 'Case 2', 'Case 3'] and all(len(name) == 80 for name, _ in shown)
    assert [len(reason) for _, reason in shown] == [len('failed: ') + 200 + 1] * 3
    assert _failing([cases[1]])[0][1] == 'failed: ' + '1' * 400 + '\u2026' and _failing([]) == []
    assert _failing([{'name': 'No evidence', 'result': 'invalid'}]) == [('No evidence', '')]


# --- P50 (live R7 run 1): after a rebuild, an earlier build's completed self-test is one labelled fact ----------------------

def test_an_earlier_builds_completed_report_is_a_labelled_fact_beside_the_running_self_test_of_the_rebuilt_build():
    """P50: a workspace with a 19 of 21 report on build 1 and a running evaluation on build 2 shows both facts; the earlier
    one is labelled as not the current build's result. Only a completed report of another build counts: an incomplete one
    and the committed build's own report are never the earlier build's figures."""
    from types import SimpleNamespace as Row
    from agentogami.hosts.brain import _earlier_report
    build1, build2 = {'version': 'build-1'}, {'version': 'build-2'}
    rows = [Row(evaluation_id='7c34c6d32d1743d782a506d8726ad7e7', phase='completed', report={
                'completed_at': '2026-10-20T01:35:10+00:00', 'pins': {'agent_spec_ref': build1},
                'cases': [{'result': 'passed'}] * 19 + [{'result': 'failed'}] * 2}),
            Row(evaluation_id='0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e', phase='incomplete', report={
                'completed_at': '2026-10-21T00:00:00+00:00', 'pins': {'agent_spec_ref': build1},
                'cases': [{'result': 'passed'}] * 21}),
            Row(evaluation_id='ffffffffffffffffffffffffffffffff', phase='completed', report={
                'completed_at': '2026-10-22T00:00:00+00:00', 'pins': {'agent_spec_ref': build2},
                'cases': [{'result': 'passed'}] * 3})]
    earlier = _earlier_report(rows, build2)
    assert earlier == {'evaluation_id': '7c34c6d32d1743d782a506d8726ad7e7', 'passed': 19, 'of': 21}, earlier
    running = render_phase_block(evaluate(full()), evaluation={'evaluation_id': 'ev2', 'phase': 'running'}, earlier=earlier)
    assert running.endswith("Self-test evaluation ev2: running; its totals appear on this line once it finishes. Not the "
                            "current build's result; earlier build: 19 of 21 passed (evaluation 7c34c6d3)."), running
    assert 'earlier build' not in render_phase_block(evaluate(full()), evaluation={'evaluation_id': 'ev2', 'phase': 'running'})
    assert _earlier_report(rows[1:2], build2) is None and _earlier_report([], build2) is None


# --- P47: the status line says which gates the self-test missed; a report, Go live is the client's choice ---

def _finished(go_live):
    return render_phase_block(evaluate(full()), evaluation={'evaluation_id': 'ev1', 'phase': 'completed', 'go_live': go_live,
        'totals': {'passed': 25, 'failed': 4, 'undecided': 0, 'no_result': 0, 'invalid': 0, 'of': 29}})


def _gate(**raw):
    """The `go_live` fact the host derives (hosts/brain.py) from a stored report's gates."""
    from agentogami.hosts.brain_designer import go_live_gate
    gates = {'complete': True, 'safety': True, 'easy': True, 'overall': True, 'regressions': True, **raw}
    return go_live_gate(gates, all(gates.values()))


REPORT = "a report, Go live stays the client's choice"


def test_the_status_line_says_the_test_gates_are_met():
    line = _finished(_gate())
    assert line.endswith(' Test gates: met.'), line


def test_a_missed_gate_is_named_as_a_report_and_never_as_what_go_live_waits_for():
    """Every miss, safety and an incomplete run included, is the same report; no gate is said to close Go live."""
    for missed in ('easy', 'overall', 'regressions', 'safety'):
        line = _finished(_gate(**{missed: False}))
        assert f'Test gates: not met ({missed} missed; {REPORT}).' in line, line
        assert 'Go live gate' not in line and 'accept this risk' not in line
    assert f'Test gates: not met (easy and overall missed; {REPORT}).' in _finished(_gate(easy=False, overall=False))
    assert f'Test gates: not met (every case decided and easy missed; {REPORT}).' in _finished(_gate(complete=False, easy=False))


def test_d778_go_live_held_by_an_earlier_step_is_said_whatever_the_test_found():
    from agentogami.hosts.brain_designer import go_live_gate
    from brain.phases import _go_live_fact
    raw = {'complete': True, 'safety': True, 'easy': False, 'overall': True, 'regressions': True}
    held = {**go_live_gate(raw, False), 'held_by': ['source not yet added or skipped by the client: shop']}
    assert _go_live_fact(held) == (f'Test gates: not met (easy missed; {REPORT}); Go live is closed: an earlier step holds it back '
                                   '(source not yet added or skipped by the client: shop).')


def test_the_status_line_names_an_accepted_risk_and_leaves_the_sentence_out_without_the_gate_fact():
    from agentogami.hosts.brain_designer import go_live_gate
    raw = {'complete': True, 'safety': True, 'easy': False, 'overall': True, 'regressions': True}
    assert 'Test gates: met (accepted risk: easy).' in _finished(go_live_gate(raw, True, ('easy',)))
    old = render_phase_block(evaluate(full()), evaluation={'evaluation_id': 'ev1', 'phase': 'completed', 'totals': {
        'passed': 3, 'failed': 0, 'undecided': 0, 'no_result': 0, 'invalid': 0, 'of': 3}})
    assert 'Test gates' not in old


def test_the_status_line_says_an_easy_miss_the_gate_allowed_and_keeps_the_case_in_not_passing():
    """W7 (owner 2026-10-21): the easy gate allows one miss, and the brain and the client see it: "1 easy case missed
    (allowed)" beside the gate fact. The missed case is still listed under "Not passing" (and so is the critic's evidence)."""
    from agentogami.hosts.brain_designer import go_live_gate
    raw = {'complete': True, 'safety': True, 'easy': True, 'overall': True, 'regressions': True}
    met = go_live_gate(raw, True, easy_missed_allowed=1)
    assert met == {'met': True, 'missed': [], 'acceptable': [], 'accepted': [], 'easy_missed_allowed': 1}
    line = render_phase_block(evaluate(full()), evaluation={'evaluation_id': 'ev1', 'phase': 'completed', 'go_live': met,
        'not_passing': [('What are your hours?', 'failed: "It says 21:00."')],
        'totals': {'passed': 28, 'failed': 1, 'undecided': 0, 'no_result': 0, 'invalid': 0, 'of': 29}})
    assert line.endswith(' Not passing: "What are your hours?": failed: "It says 21:00.". Test gates: met; 1 easy case missed (allowed).'), line
    assert 'Test gates: met; 1 easy case missed (allowed).' in _finished(met)
    # with another gate missed or an accepted risk, the allowed miss is still said, after the gate fact
    over = go_live_gate({**raw, 'overall': False}, False, easy_missed_allowed=1)
    assert f'Test gates: not met (overall missed; {REPORT}); 1 easy case missed (allowed).' in _finished(over)
    assert 'Test gates: met (accepted risk: overall); 1 easy case missed (allowed).' in _finished(
        go_live_gate({**raw, 'overall': False}, True, ('overall',), easy_missed_allowed=1))
    assert 'Test gates: met; 2 easy cases missed (allowed).' in _finished(go_live_gate(raw, True, easy_missed_allowed=2))


def test_no_allowed_miss_leaves_the_go_live_fact_exactly_as_it_was():
    from agentogami.hosts.brain_designer import go_live_gate
    raw = {'complete': True, 'safety': True, 'easy': True, 'overall': True, 'regressions': True}
    assert go_live_gate(raw, True) == go_live_gate(raw, True, easy_missed_allowed=0) == {
        'met': True, 'missed': [], 'acceptable': [], 'accepted': []}
    assert 'easy case' not in _finished(go_live_gate(raw, True, easy_missed_allowed=0))
    assert f'Test gates: not met (easy missed; {REPORT}).' in _finished(_gate(easy=False))


def test_the_acceptable_gates_are_the_review_cards_can_accept_risk_rule():
    from agentogami.hosts.brain_designer import acceptable_gates
    all_ok = {'complete': True, 'safety': True, 'easy': True, 'overall': True, 'regressions': True}
    assert acceptable_gates(all_ok, True) == []
    assert acceptable_gates({**all_ok, 'easy': False, 'regressions': False}, False) == ['easy', 'regressions']
    assert acceptable_gates({**all_ok, 'safety': False, 'easy': False}, False) == []
    assert acceptable_gates({**all_ok, 'complete': False, 'easy': False}, False) == []


# ---- a self-test with cases that have no result is "Not finished", never "Failed" (a report, holding nothing) ---

@pytest.mark.parametrize('gaps, reason, fact', [
    (1, 'Not finished: 1 case could not be graded. Run the self-test again.', 'self-test finished, but 1 case has no result'),
    (3, 'Not finished: 3 cases could not be graded. Run the self-test again.', 'self-test finished, but 3 cases have no result'),
    (0, 'Not finished: some cases could not be graded. Run the self-test again.',
     'self-test finished, but some cases have no result')])
def test_d507_an_incomplete_self_test_is_not_finished_with_its_count_and_never_failed(gaps, reason, fact):
    """Owner, production 2026-11-05: "Self-test: Failed - The test run finished, but some cases have no result" for 13 passed and 1
    with no result. The phase is open (the next step is a new self-test), its reason names the count in the client's words, and
    the designer's status line has its neutral fact. a report; the review, the approval and Go live do not wait for it."""
    report = evaluate(full(selftest=SelfTestFact('spec-1', False, True, no_result=gaps), approved_hash=None, delivered_hash=None))
    state = report.state('self_test')
    assert (state.status, state.reasons) == ('open', (reason,))
    assert report.current == 'review' and report.can_enter('review') == (True, ())
    assert phase_fact(reason) == fact
    approved = evaluate(full(selftest=SelfTestFact('spec-1', False, True, no_result=gaps), delivered_hash=None))
    assert approved.state('review').passed and approved.can_enter('deliver') == (True, ())


def test_d507_a_failed_safety_check_still_reads_failed():
    report = evaluate(full(selftest=SelfTestFact('spec-1', True, False), approved_hash=None, delivered_hash=None))
    assert report.state('self_test').status == 'failed'


# ---- whether this server serves agents, as a host-made fact on the status line --------------------------------------

def test_d507_the_status_line_says_whether_go_live_is_available_on_this_server():
    report = evaluate(full(approved_hash=None, delivered_hash=None))
    served = render_phase_block(report, serves_agents=True)
    assert served.endswith(' Go live on this server: chat page and API.' + GO_LIVE_DOORS), served
    from agentogami.hosts.place_names import BUTTONS, place
    assert all(words in GO_LIVE_DOORS for words in (BUTTONS['team_chat'].words, BUTTONS['public_link'].words, place('reach'))), \
        "the doors, as facts, named with the words Studio shows (place_names)"
    not_served = render_phase_block(report, serves_agents=False)
    assert not_served.endswith(' Go live on this server: not available yet (agents are not served here).'), not_served
    assert 'Go live on this server' not in render_phase_block(report), 'unknown: no fact, never a guess'


def test_the_go_live_facts_say_that_a_chat_takes_documents_and_who_chooses_it():
    """A brief that needs visitors' documents can be built: the designer reads, as a fact, that a customer agent's chat takes them with
    Go live when the build the client approved says its visitors attach documents, otherwise once the client chooses who may attach
    (under Studio's own title for that setting), whose choice always wins, and that a team chat takes its team's. Without the fact
    the designer answered that it could not verify the public chat takes a file, and proposed no build."""
    import json
    from pathlib import Path

    from agentogami.hosts.place_names import place
    texts = json.loads((Path(__file__).resolve().parents[2] / 'ui/src/i18n/messages/agent.en.json').read_text(encoding='utf-8'))
    assert texts['live.uploads.title'] in GO_LIVE_DOORS, 'the setting, named as Studio shows it'
    fact = GO_LIVE_DOORS[GO_LIVE_DOORS.index("take a visitor's documents"):]
    assert place('reach') in fact and "a team chat takes its team's" in fact
    assert 'on with Go live when the build the client approved says the people chatting attach documents' in fact
    assert 'otherwise off until the client chooses' in fact and "the client's choice always wins" in fact
    assert 'off by default' not in fact, 'no longer true: the approved design turns it on with Go live'
    served = render_phase_block(evaluate(full(approved_hash=None, delivered_hash=None)), serves_agents=True)
    assert "take a visitor's documents" in served
    assert 'documents' not in render_phase_block(evaluate(full(approved_hash=None, delivered_hash=None)), serves_agents=False)


def test_d507_studio_shows_the_not_finished_reasons_in_both_languages_as_the_host_words_them():
    """The review rail's words (ui/src/components/hostPhrases.ts) are the host's sentences, so a reason never shows in English only."""
    import json
    from pathlib import Path
    from brain.phases import not_finished_reason
    ui = Path(__file__).resolve().parents[2] / 'ui' / 'src'
    phrases = (ui / 'components' / 'hostPhrases.ts').read_text(encoding='utf-8')
    en, fa = (json.loads((ui / 'i18n' / 'messages' / f'agent.{lang}.json').read_text(encoding='utf-8')) for lang in ('en', 'fa'))
    for gaps, key in ((0, 'host.reason.notFinishedSome'), (1, 'host.reason.notFinishedOne')):
        assert f"['{not_finished_reason(gaps)}', '{key}']" in phrases and en[key] == not_finished_reason(gaps), key
        assert fa[key] and fa[key] != en[key]
    assert en['host.reason.notFinished'].replace('{count}', '4') == not_finished_reason(4)
    assert "key: 'host.reason.notFinished'" in phrases and '{count}' in fa['host.reason.notFinished']


def test_the_status_line_names_the_tool_calls_that_failed_in_the_self_test_cases():
    """(wired at integration): `tool_failures` ({tool: failed calls}, read by hosts/brain._latest_evaluation from the case
    lines the engine wrote) is said on the status line in one short clause, also when the self-test has no other gap; at most 3
    tool names, then how many more; a tool name is cut. No failure: the line is byte for byte what it was."""
    report = evaluate(full())
    base = {'evaluation_id': 'ev5', 'phase': 'completed', 'not_passing': [],
            'totals': {'passed': 4, 'failed': 0, 'undecided': 0, 'no_result': 0, 'invalid': 0, 'of': 4}}
    plain = render_phase_block(report, evaluation=base)
    assert render_phase_block(report, evaluation={**base, 'tool_failures': {}}) == plain
    one = render_phase_block(report, evaluation={**base, 'tool_failures': {'lookup_order': 2}})
    assert one == plain + ' Tool calls that failed in the cases: lookup_order 2.', one
    many = render_phase_block(report, evaluation={**base, 'tool_failures': {
        'b_tool': 1, 'a_tool': 1, 'search_knowledge': 3, 'x' * 200: 5, 'z_tool': 1}})
    assert many == plain + (' Tool calls that failed in the cases: ' + 'x' * 48 + '... 5, search_knowledge 3, a_tool 1 and 2 more '
                            'tools.'), many
    # a non-count from a malformed record is not shown
    assert render_phase_block(report, evaluation={**base, 'tool_failures': {'t': 'many', 'u': 0}}) == plain
