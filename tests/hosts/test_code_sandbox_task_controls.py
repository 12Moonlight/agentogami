"""A design with the code sandbox passes the deployment's ceiling, and add_capability's refusals name a next step.

Live runs 2026-11-23 (fan-terra-uc09b, fan-sol-uc09; earlier inta3bf-uc09-s1): `propose_agent_ops add_capability code_sandbox`
was refused with "candidate task controls differ from deployment ... give the tasks capability the deployment's own values,
or leave it out", for a draft that has no tasks capability. The designer judges a sandbox design as `operator` (derived,
`buildspec_destination.derived_profile`), and the ceiling's allowance for a designed agent without tasks (05.18) covered
only `assist` and `act`, so no operation the brain can send got past it, and every model built the agent without the tool.

Unit level: the real `_SpecRoutes.bounded` on the brain's own deployment spec, the real designer validate
(`designer_hooks`) with the composer's static check stubbed (its own tests cover it), and the real `apply_ops`.
"""
from pathlib import Path
from types import SimpleNamespace
from typing import get_args

import pytest

from agentogami.capabilities.catalog import CATALOG
from agentogami.contracts import AgentSpec, SpecRejected
from agentogami.hosts import brain_designer_ops as engine
from agentogami.hosts.brain_designer_tools import designer_hooks
from agentogami.hosts.client import load_client
from agentogami.hosts.spec_routing import _SpecRoutes
from brain import designer_ops as ops

ROOT = Path(__file__).resolve().parents[2]
WORDS = {'kind': 'client_words', 'text': 'I want the numbers exactly right'}
OPERATIONS = sorted(get_args(model.model_fields['op'].annotation)[0] for model in get_args(get_args(ops.Operation)[0]))
"""Every operation propose_agent_ops takes (`add_capability`, `remove_capability`, ...)."""


def _brain():
    return load_client(ROOT / 'clients' / 'brain', 'dev')


def _routes():
    routes = object.__new__(_SpecRoutes)
    routes.spec, routes._research_plan = _brain().spec, None
    return routes


def _draft(capabilities, profile='operator'):
    raw = engine.new_draft('ws_000000000000', model='m:main', max_output_tokens=1000, currency='USD', per_run=1.0).spec
    return AgentSpec.model_validate({**raw, 'capabilities': capabilities, 'profile': profile, 'audience': 'internal'})


def _validate():
    check = lambda spec: SimpleNamespace(refusals=[], warnings=())
    composer = SimpleNamespace(validate=check, validate_build=check)   # The designer runs validate_build
    routes = _routes()
    routes.composer = composer
    _defaults, validate, _base = designer_hooks(SimpleNamespace(routes=routes, client=_brain()))
    return validate


def test_a_designed_agent_with_the_code_sandbox_passes_the_ceiling_without_tasks():
    _routes().bounded(_draft({'code_sandbox': {}}), _preparing_target=True)
    assert _validate()(_draft({'code_sandbox': {}}, profile='assist')) == []


def test_the_ceiling_still_holds_a_task_free_operator_to_the_sandbox_and_to_an_approved_target():
    routes = _routes()
    with pytest.raises(SpecRejected, match='task controls'):   # generic routing: no approved build, no prepared target
        routes.bounded(_draft({'code_sandbox': {}}))
    with pytest.raises(SpecRejected, match='task controls'):   # operator without the sandbox gets no allowance
        routes.bounded(_draft({}), _preparing_target=True)
    other = {'idempotency_window_s': 60.0, 'max_active_tasks_per_principal': 2, 'max_task_runs_per_deployment': 5}
    with pytest.raises(SpecRejected, match='task controls'):   # a second set of task controls is still refused
        routes.bounded(_draft({'code_sandbox': {}, 'tasks': other}), _preparing_target=True)


def test_a_stored_run_of_a_sandbox_build_is_assembled_again_after_a_restart():
    """Review I1: a resume, an approval decision, recovery and the scanner assemble a stored run again with
    `_persisted_run=True` and no approval context; the allowance covers that path too, with the same conditions."""
    routes = _routes()
    routes.bounded(_draft({'code_sandbox': {}}), _persisted_run=True)
    routes.bounded(_draft({}, profile='act'), _persisted_run=True)
    with pytest.raises(SpecRejected, match='task controls'):
        routes.bounded(_draft({}), _persisted_run=True)
    with pytest.raises(SpecRejected, match='task controls'):
        routes.bounded(_draft({'code_sandbox': {}, 'tasks': {'idempotency_window_s': 60.0}}), _persisted_run=True)


def _names_a_next_step(finding):
    """The finding names an operation the brain can send (the one to send instead, or the one to drop from the batch), or
    what to tell the client. "Leave it out" alone does not count: the live refusal said it of a capability the brain never
    added."""
    text = f"{finding['message']} {finding.get('hint') or ''}"
    return any(name in text for name in OPERATIONS) or 'tell the client' in text


@pytest.mark.parametrize('capability', sorted(CATALOG) + ['telepathy'])
def test_every_refusal_of_add_capability_names_a_next_step_the_brain_can_take(capability):
    """The general rule behind a refusal says what the brain can do next with the operations it has (the operation
    to send instead or to drop, or what to tell the client), never only what is wrong. The code_sandbox case is the live one:
    before it was refused for the task controls of a tasks capability the draft does not have."""
    request = ops.OpsRequest.model_validate({'ops': [
        {'op': 'add_capability', 'capability': capability, 'config': {}, 'evidence': WORDS}]})
    base = _draft({}, profile='act')
    try:
        engine.apply_ops(base, request, validate=_validate())
    except ops.OpsRefused as refused:
        unhelpful = [finding for finding in refused.findings if not _names_a_next_step(finding)]
        assert unhelpful == [], unhelpful


def test_a_draft_with_other_task_controls_is_told_which_operations_fix_it():
    validate = _validate()
    [refusal] = validate(_draft({'tasks': {'idempotency_window_s': 60.0}}, profile='act'))
    assert refusal['rule'] == 'deployment'
    # Review I2: tasks with the deployment's values would pass here and then be refused by every delivery door ("exec and
    # tasks are the brain's own"), so a designed agent is pointed only at the step that works
    assert 'remove_capability tasks' in refusal['message'] and 'add_capability' not in refusal['message']
    assert "idempotency_window_s: the deployment's is 600.0, the draft's 60.0" in refusal['message']


def test_a_candidate_outside_the_design_paths_is_told_what_is_wrong_and_no_operation():
    """The persisted and generic paths are not the designer's: their refusal names no operation the brain could take."""
    with pytest.raises(SpecRejected) as refused:
        _routes().bounded(_draft({}))
    [text] = refused.value.report['refusals']
    assert text.startswith('candidate task controls differ from deployment') and 'has no tasks capability' in text
    assert not any(name in text for name in OPERATIONS)


def _checked(monkeypatch, spec, *, act_services=True):
    """The typed draft's Composition check (`buildspec_validation._typed_report`) of `spec` on a deployment whose own profile is the
    brain's, with the compile and the composer's static check stubbed (their own tests cover them) and the real eligibility rule."""
    from agentogami.hosts import buildspec_destination as destination
    from agentogami.hosts import buildspec_validation as validation
    from agentogami.hosts.requirements import act_requirements
    from agentogami.hosts.check import SpecReport
    monkeypatch.setattr(destination, 'compile_typed_draft', lambda *a, **kw: (spec, 's', {}, {}))
    monkeypatch.setattr(validation, '_compaction', lambda *a: True)
    monkeypatch.setattr(validation, '_fallbacks', lambda *a: None)
    monkeypatch.setattr(validation, '_floored', lambda *a: SpecReport(refusals=(), validation=None, composition=None))
    monkeypatch.setattr(validation, '_report_agentspec', lambda spec, deploy, *, source_hash, mapping, report:
                        validation.BuildSpecValidationReport(source_hash=source_hash, report=report))
    client = SimpleNamespace(spec=_brain().spec, deploy=SimpleNamespace(environment='prod'))
    kernel = SimpleNamespace(client=client, composer=SimpleNamespace(validate_build=lambda spec: None, _client_root=None),
                             act_requirements=act_requirements() if act_services else None)
    report = validation._typed_report(kernel, None, 'ws_000000000000', SimpleNamespace(spec_hash='a' * 64))
    return {refusal.rule for refusal in report.report.refusals}


def test_the_composition_check_judges_a_sandbox_design_by_the_profile_a_person_can_choose(monkeypatch):
    """Joint pass 2026-12-12: every built agent with the code sandbox read "The selected profile is not eligible on this server"
    on its Checks page, on a server that had just built it and ran its code. The check judged the derived operator profile, which
    no person can choose, where the build judges the choice (act)."""
    assert _checked(monkeypatch, _draft({'code_sandbox': {}})) == set()
    assert _checked(monkeypatch, _draft({'code_sandbox': {}}, profile='act')) == set()


def test_the_composition_check_still_refuses_what_the_server_cannot_build(monkeypatch):
    # operator without the sandbox is nobody's choice and nothing derives it
    assert _checked(monkeypatch, _draft({})) == {'build-profile'}
    # a sandbox design needs what act needs: a server without the approval and recovery services refuses it
    assert _checked(monkeypatch, _draft({'code_sandbox': {}}), act_services=False) == {'build-profile'}
