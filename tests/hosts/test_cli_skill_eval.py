"""Offline CLI comparisons. No provider credentials or external network."""
import asyncio
import json
import os
import shutil
from contextlib import asynccontextmanager
from pathlib import Path

import pytest

from agentogami.hosts.cli import main
from agentogami.hosts.skill_check import check_skill_folder


@pytest.fixture
def skill(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    root = tmp_path / 'sales'
    case = root / 'evals' / 'totals'
    (case / 'graders').mkdir(parents=True)
    (root / 'SKILL.md').write_text('---\nname: sales\ndescription: Calculate sales when asked for totals.\n---\n'
                                  '# Sales\n\nAdd the values. Use the label Grand total.\n')
    (case / 'prompt.md').write_text('Total sales of 2 and 3.')
    (case / 'case.yaml').write_text('name: totals\nexpected_outcome: Label and sum the values.\nshould_open: true\n')
    (case / 'graders' / 'sum.md').write_text('The answer says Grand total 5.')
    return root


def invoke(skill, *args):
    return main(['skill', 'eval', str(skill), *args])


def test_estimate_and_refusal_before_any_call(skill, capsys, monkeypatch):
    from agentogami.hosts import skill_eval
    monkeypatch.setattr(skill_eval, '_deployment', lambda *a: pytest.fail('model called'))
    assert invoke(skill, '--dry-run', '--json') == 0
    plan = json.loads(capsys.readouterr().out)
    assert plan['runs'] == 3 and plan['case_runs'] == plan['grading_runs'] == 6
    assert plan['estimate_usd'] == pytest.approx(6 * 411_928 / 1e6)
    assert invoke(skill) == 2
    assert invoke(skill, '--max-usd', '0.001') == 2
    assert 'estimate' in capsys.readouterr().err
    assert not Path('.agentogami').exists()


def test_paired_gain_and_opening_rates(skill, capsys, monkeypatch):
    from agentogami.hosts import skill_eval
    pin = check_skill_folder(skill).lint.pin
    case = skill / 'evals' / 'totals'
    other = shutil.copytree(case, case.parent / 'unrelated')
    (other / 'case.yaml').write_text('name: unrelated\nexpected_outcome: A reply\nshould_open: false\n')
    (other / 'prompt.md').write_text('Say hello.')
    replies = iter(['Grand total 5', 'PASS', '5', 'FAIL', 'hi', 'PASS', 'hi', 'PASS'])
    async def scripted(name, prompt, remaining, judging):
        if not judging:
            assert 'Grand total' not in prompt
        return next(replies), 100, bool(name and 'sales' in prompt)
    monkeypatch.setattr(skill_eval, '_deployment', lambda *_: scripted)
    assert invoke(skill, '--runs', '1', '--max-usd', '5', '--json') == 0
    report = json.loads(capsys.readouterr().out)
    assert report['gain'] == 0.5
    assert report['activation'] == {'should_open': 1, 'should_not_open': 0}
    assert report['activation_counts'] == {'should_open': {'opened': 1, 'requests': 1},
                                          'should_not_open': {'opened': 0, 'requests': 1}}
    assert report['cases'][0]['gain'] == 1
    assert check_skill_folder(skill).lint.pin == pin
    directory = Path(report['directory'])
    assert not directory.resolve().is_relative_to(skill)
    assert len(list(directory.glob('*.json'))) == 3
    assert json.loads((directory / 'report.json').read_text()) == report


def test_stop_preserves_completed_pairs(skill, monkeypatch, capsys):
    from agentogami.hosts import skill_eval
    calls = []
    async def scripted(name, prompt, remaining, judging):
        calls.append(remaining)
        return ('PASS' if judging else 'ok'), 1_000_000, False
    monkeypatch.setattr(skill_eval, '_deployment', lambda *_: scripted)
    assert invoke(skill, '--runs', '2', '--max-usd', '4', '--json') == 1
    result = json.loads(capsys.readouterr().out)
    assert calls == [4000000, 3000000, 2000000, 1000000]
    assert result['stopped'] == 'budget' and result['completed_pairs'] == 1
    assert result['activation']['should_open'] == 0
    assert result['with_skill']['pass_rate'] == 1


@pytest.mark.parametrize("last_cost,exceeded", [(290_000, True), (250_000, False)])
@pytest.mark.parametrize("json_output", [True, False])
def test_last_grade_reports_budget_boundary(skill, monkeypatch, capsys, last_cost, exceeded, json_output):
    from agentogami.hosts import skill_eval

    costs = iter([250_000, 250_000, 250_000, last_cost])
    remaining_limits = []

    async def scripted(name, prompt, remaining, judging):
        remaining_limits.append(remaining)
        return ("PASS" if judging else "answer"), next(costs), bool(name)

    monkeypatch.setattr(skill_eval, "_deployment", lambda *_: scripted)
    code = invoke(skill, "--runs", "1", "--max-usd", "1.00", *(["--json"] if json_output else []))
    output = capsys.readouterr().out
    report = json.loads(next(Path(".agentogami").rglob("report.json")).read_text())
    assert remaining_limits == [1_000_000, 750_000, 500_000, 250_000]
    assert report["completed_pairs"] == 1 and report["cases"][0]["pairs"][0]["without_skill"] is True
    assert report["spent_usd"] == pytest.approx(1.04 if exceeded else 1.00)
    assert (code, report["stopped"]) == ((1, "budget") if exceeded else (0, None)), report
    assert report["budget_reached"] is True
    assert report["budget_exceeded"] is exceeded
    assert report["overrun_usd"] == pytest.approx(0.04 if exceeded else 0)
    if json_output:
        assert json.loads(output) == report
    elif exceeded:
        assert "Budget exceeded by USD 0.040000" in output
    else:
        assert "Budget reached" in output and "Budget exceeded" not in output


def test_refuse_writes_inside_skill(skill, monkeypatch):
    monkeypatch.chdir(skill)
    assert invoke(skill, '--max-usd', '5') == 2
    assert not (skill / '.agentogami').exists()


def test_deployment_artifacts_cannot_write_inside_skill(skill, monkeypatch, capsys):
    monkeypatch.setenv("AGENTOGAMI_CLIENT_ID", "skill-eval-test")
    monkeypatch.setenv("AGENTOGAMI_ARTIFACTS_DIR", str(skill / "artifacts"))
    assert invoke(skill, "--max-usd", "5") == 2
    assert "deployment state files must be outside the skill folder" in capsys.readouterr().err
    assert not (skill / "artifacts").exists()
    assert not Path(".agentogami").exists()


@pytest.mark.postgres
@pytest.mark.parametrize("json_output,wrong_skill,operator_route", [(True, False, False), (False, False, False), (True, True, True)])
def test_scripted_gateway_opens_only_the_pinned_skill(skill, pg_schema, monkeypatch, capsys, json_output, wrong_skill, operator_route):
    import httpx
    import yaml
    from agentogami.hosts import operator_routes, services, wiring
    from agentogami.kernel.state.migrate import upgrade
    from agentogami.testing.census import CensusTransport, Text, ToolCall
    from agentogami.testing.db import isolated_schema, run_async
    from wiring_harness import FAKE_KEY, KEY_VARIABLE
    from agentogami.hosts.client import load_client

    deployment = shutil.copytree(Path(__file__).resolve().parents[2] / "examples/assist_minimal", skill.parent / "deployment")
    agent_file = deployment / "agent.yaml"
    agent_data = yaml.safe_load(agent_file.read_text())
    agent_data["policy"] = {"roles": {"reviewer": ["review"]}}
    agent_data["budget"]["per_deployment_day"] = 5
    agent_file.write_text(yaml.safe_dump(agent_data))
    deploy_file = deployment / "deploy/dev.yaml"
    deploy_data = yaml.safe_load(deploy_file.read_text())
    deploy_data["budget"] = {"principal_day": {"currency": "USD", "amount": 2_000_000}}
    models = deploy_data["providers"]["anthropic"]["models"]
    models["claude-haiku-4-5"] = dict(models["claude-sonnet-4-6"])
    deploy_file.write_text(yaml.safe_dump(deploy_data))
    (deployment / "deploy/dev.plans.yaml").write_text("paid: {day: {currency: USD, amount: 3000000}, accounts: [assist-minimal]}\n")
    (deployment / "deploy/dev.models.yaml").write_text("roles: {main: {model: 'anthropic:claude-sonnet-4-6', max_output_tokens: 700}}\n")
    (deployment / "deploy/dev.thinking.yaml").write_text("roles: {main: 'off'}\n")
    source = load_client(deployment, "dev")
    expected = source.spec
    route_loads = []
    if operator_route:
        roles = {"main": {"model": "anthropic:claude-haiku-4-5", "fallback": []}}
        expected = operator_routes.with_routes(expected, roles)
        monkeypatch.setattr(services, "brings_product_layer", lambda client: client.spec.name == source.spec.name)

        async def active_route(units, client_id):
            route_loads.append(client_id)
            return operator_routes.ActiveRoute(client_id, operator_routes.Route(roles=roles))

        monkeypatch.setattr(operator_routes, "load", active_route)
    if wrong_skill:
        (skill / "evals/totals/case.yaml").write_text("name: totals\nexpected_outcome: Label and sum the values.\nshould_open: false\n")
    pin = check_skill_folder(skill).lint.pin
    transport = CensusTransport("anthropic", [ToolCall("invoke_skill", {"name": "other" if wrong_skill else "sales"}),
                                              Text("Grand total 5"), Text("PASS"), Text("5"), Text("FAIL")])
    original = wiring.open_kernel

    @asynccontextmanager
    async def scripted_kernel(host, client):
        assert client.spec.policy == source.spec.policy
        assert client.spec.models["main"] == expected.models["main"]
        assert not client.spec.tools.modules
        assert (client.root / "deploy/dev.thinking.yaml").read_text() == (deployment / "deploy/dev.thinking.yaml").read_text()
        async with httpx.AsyncClient(transport=transport) as http:
            async with original(host, client, http_client=http) as kernel:
                assert kernel.budget.allowances.deployment_day.amount == 5_000_000
                assert kernel.budget.allowances.principal_day_by_tenant["assist-minimal"].amount == 3_000_000
                yield kernel

    monkeypatch.setattr(wiring, "open_kernel", scripted_kernel)
    monkeypatch.setenv("AGENTOGAMI_CLIENT_ROOT", str(deployment))
    monkeypatch.setenv("AGENTOGAMI_CLIENT_ID", "assist-minimal")
    monkeypatch.setenv(KEY_VARIABLE, FAKE_KEY)
    with isolated_schema(pg_schema.url) as db:
        async def migrate():
            engine = db.engine()
            try:
                await upgrade(engine, contract=True)
            finally:
                await engine.dispose()
        run_async(migrate())
        monkeypatch.setenv("AGENTOGAMI_DATABASE_URL", db.url.render_as_string(hide_password=False))
        assert invoke(skill, "--runs", "1", "--max-usd", "5", *(["--json"] if json_output else [])) == 0
    output = capsys.readouterr()
    report_file = next(Path(".agentogami/skill-evals").rglob("report.json"))
    result = json.loads(report_file.read_text())
    if json_output:
        assert json.loads(output.out) == result
        assert "Cost estimate" in output.err
    else:
        assert "totals with / without: pass / fail" in output.out
        assert "Gain: 100.0%" in output.out
        assert "Cost estimate" in output.out
    assert result["gain"] == 1
    if wrong_skill:
        assert result["activation"] == {"should_open": None, "should_not_open": 0}
    else:
        assert result["activation"]["should_open"] == 1
    assert result["model"] == expected.models["main"].model
    assert len(route_loads) == int(operator_route)
    assert len(transport.requests) == 5 and result["spent_usd"] > 0
    bodies = [json.loads(request.body) for request in transport.requests]
    assert "invoke_skill" in str(bodies[0]) and "invoke_skill" not in str(bodies[3])
    assert "The answer says" not in str(bodies[0]) and "The answer says" in str(bodies[2])
    assert "The answer says" not in str(bodies[3]) and "Grand total" not in str(bodies[3])
    assert "Help the user with their request." in str(bodies[0]) and "Help the user with their request." in str(bodies[3])
    assert "Use relevant skills when available" not in str(bodies[0]) + str(bodies[3])
    assert all(body["model"] == bodies[0]["model"] for body in bodies)
    assert all(body["max_tokens"] == 700 for body in bodies)
    pair = result["cases"][0]["pairs"][0]
    assert pair["with_skill_grade_cost_usd"] > 0 and pair["without_skill_grade_cost_usd"] > 0
    assert result["spent_usd"] == pytest.approx(sum(value for key, value in pair.items() if key.endswith("_cost_usd")))
    assert check_skill_folder(skill).lint.pin == pin


def test_never_opened_and_repeat_spread(skill, monkeypatch, capsys):
    from agentogami.hosts import skill_eval
    grades = iter(["PASS", "FAIL", "FAIL", "FAIL", "PASS", "PASS"])

    async def scripted(name, prompt, remaining, judging):
        return (next(grades) if judging else "answer"), 100, False

    monkeypatch.setattr(skill_eval, "_deployment", lambda *_: scripted)
    assert invoke(skill, "--max-usd", "5") == 0
    out = capsys.readouterr().out
    assert "Skill never opened" in out and "spread: 100.0%" in out
    report = json.loads(next(Path(".agentogami").rglob("report.json")).read_text())
    assert report["with_skill"]["repeat_rates"] == [1, 0, 1]
    assert report["activation"] == {"should_open": 0, "should_not_open": None}


@pytest.mark.parametrize("args", [("--runs", "0"), ("--max-usd", "NaN"), ("--max-usd", "-1")])
def test_invalid_options(skill, args):
    assert invoke(skill, *args) == 2
    assert not Path(".agentogami").exists()


def test_invalid_grade_is_not_a_success_or_a_baseline_failure(skill, monkeypatch, capsys):
    from agentogami.hosts import skill_eval

    async def scripted(*args):
        return "uncertain", 1, False

    monkeypatch.setattr(skill_eval, "_deployment", lambda *_: scripted)
    assert invoke(skill, "--max-usd", "5", "--json") == 1
    report = json.loads(capsys.readouterr().out)
    assert report["gain"] is None and report["stopped"] == "invalid grade"


def test_stop_mid_pair_does_not_invent_a_baseline(skill, monkeypatch, capsys):
    from agentogami.hosts import skill_eval
    calls = []

    async def scripted(name, prompt, remaining, judging):
        calls.append(remaining)
        return "answer", remaining, False

    monkeypatch.setattr(skill_eval, "_deployment", lambda *_: scripted)
    assert invoke(skill, "--max-usd", "5", "--json") == 1
    report = json.loads(capsys.readouterr().out)
    assert len(calls) == 1 and report["completed_pairs"] == 0
    assert report["gain"] is None and report["with_skill"]["pass_rate"] is None


def test_bad_case_has_no_side_effects(skill, capsys):
    (skill / "evals" / "totals" / "case.yaml").write_text("name: totals\nshould_open: later\n")
    assert invoke(skill, "--dry-run") == 2
    assert "should_open" in capsys.readouterr().err
    assert not Path(".agentogami").exists()


def test_dry_run_is_read_only_and_does_not_require_a_deployment(skill, capsys):
    before = {p: p.read_bytes() for p in skill.rglob("*") if p.is_file()}
    assert invoke(skill, "--dry-run") == 0
    assert "3 runs x 2 conditions" in capsys.readouterr().out
    assert not Path(".agentogami").exists()
    assert before == {p: p.read_bytes() for p in skill.rglob("*") if p.is_file()}


def test_output_link_into_skill_is_refused(skill, monkeypatch, capsys):
    try:
        Path(".agentogami").symlink_to(skill, target_is_directory=True)
    except OSError:
        pytest.skip("directory symlinks unavailable")
    assert invoke(skill, "--max-usd", "5") == 2
    assert "outside" in capsys.readouterr().err
    assert not (skill / "skill-evals").exists()


@pytest.mark.parametrize("content", ["name: totals\nname: other\nexpected_outcome: ok", "[invalid", "[]", ""])
def test_bad_yaml_is_refused_before_model_or_writes(skill, content, monkeypatch):
    from agentogami.hosts import skill_eval

    monkeypatch.setattr(skill_eval, "_deployment", lambda *_: pytest.fail("model called"))
    (skill / "evals/totals/case.yaml").write_text(content)
    assert invoke(skill, "--max-usd", "5") == 2
    assert not Path(".agentogami").exists()


@pytest.mark.parametrize("relative", ["prompt.md", "graders/sum.md"])
def test_empty_case_content_is_refused(skill, relative):
    (skill / "evals/totals" / relative).write_text(" \n")
    assert invoke(skill, "--dry-run") == 2
    assert not Path(".agentogami").exists()


def test_empty_eval_directory_is_refused(skill):
    shutil.rmtree(skill / "evals/totals")
    assert invoke(skill, "--dry-run") == 2
    assert not Path(".agentogami").exists()


@pytest.mark.parametrize("kind", ["root", "case", "grader", "broken", "hardlink"])
def test_case_links_are_refused(skill, kind, monkeypatch):
    from agentogami.hosts import skill_eval

    monkeypatch.setattr(skill_eval, "_deployment", lambda *_: pytest.fail("model called"))
    target = skill / "evals/totals/graders/sum.md"
    outside = skill.parent / "outside"
    outside.write_text("external data")
    if kind == "root":
        root_link = skill.parent / "linked"
        root_link.symlink_to(skill, target_is_directory=True)
        skill = root_link
    elif kind == "case":
        case_link = skill / "evals/linked"
        case_link.symlink_to(skill / "evals/totals", target_is_directory=True)
    else:
        target.unlink()
        if kind == "hardlink":
            os.link(outside, target)
        else:
            target.symlink_to(outside if kind == "grader" else outside.with_name("missing"))
    assert invoke(skill, "--max-usd", "5") == 2
    assert not Path(".agentogami").exists()


def test_partial_grade_and_checkpoint_survive_error(skill, monkeypatch, capsys):
    from agentogami.hosts import skill_eval

    replies = iter(["answer", "PASS", "answer", "PASS", "answer", "PASS"])

    async def scripted(name, prompt, remaining, judging):
        answer = next(replies, None)
        if answer is None:
            saved = json.loads(next(Path(".agentogami").rglob("report.json")).read_text())
            assert saved["completed_pairs"] == 1 and saved["cases"][0]["partial"]["with_skill"] is True
            raise skill_eval.TrialStopped("scripted provider failure", 100)
        return answer, 100, bool(name)

    monkeypatch.setattr(skill_eval, "_deployment", lambda *_: scripted)
    assert invoke(skill, "--runs", "2", "--max-usd", "5", "--json") == 1
    report = json.loads(capsys.readouterr().out)
    assert report["completed_pairs"] == 1
    assert report["cases"][0]["partial"]["with_skill"] is True
    assert report["gain"] == 0 and report["spent_usd"] == pytest.approx(0.0007)
    assert report["stopped"] == "scripted provider failure"
    assert json.loads((Path(report["directory"]) / "report.json").read_text()) == report


@pytest.mark.postgres
def test_gateway_budget_refuses_next_request_and_keeps_pair(skill, pg_schema, monkeypatch, capsys):
    import httpx
    import yaml
    from sqlalchemy import func, select

    from agentogami.contracts import BudgetScopeKind, EventType
    from agentogami.hosts import wiring
    from agentogami.kernel.state.migrate import upgrade
    from agentogami.kernel.state.tables import budget_scopes, outbox_events
    from agentogami.testing.census import CensusTransport, Text, ToolCall
    from agentogami.testing.db import isolated_schema, run_async
    from wiring_harness import FAKE_KEY, KEY_VARIABLE

    deployment = shutil.copytree(Path(__file__).resolve().parents[2] / "examples/assist_minimal", skill.parent / "deployment")
    deploy_file = deployment / "deploy/dev.yaml"
    deploy = yaml.safe_load(deploy_file.read_text())
    prices = deploy["providers"]["anthropic"]["models"]["claude-sonnet-4-6"]["prices"]
    for key in ("input", "output", "cache_read", "cache_write"):
        prices[key] *= 10
    deploy_file.write_text(yaml.safe_dump(deploy))
    # Four settled calls cost $1.6496. The brake admits the next request with $0.0004 left,
    # records its actual $0.0008 charge, then refuses the next model request after the skill call.
    # The last in-flight request may overrun; there must be no sixth request.
    transport = CensusTransport("anthropic", [
        *[Text(value, input_tokens=103_000) for value in ("answer", "PASS", "answer", "PASS")],
        ToolCall("invoke_skill", {"name": "sales"}),
    ])
    original = wiring.open_kernel

    @asynccontextmanager
    async def scripted_kernel(host, client):
        async with httpx.AsyncClient(transport=transport) as http:
            async with original(host, client, http_client=http) as kernel:
                yield kernel

    monkeypatch.setattr(wiring, "open_kernel", scripted_kernel)
    monkeypatch.setenv("AGENTOGAMI_CLIENT_ROOT", str(deployment))
    monkeypatch.setenv("AGENTOGAMI_CLIENT_ID", "assist-minimal")
    monkeypatch.setenv(KEY_VARIABLE, FAKE_KEY)
    with isolated_schema(pg_schema.url) as db:
        async def migrate():
            engine = db.engine()
            try:
                await upgrade(engine, contract=True)
            finally:
                await engine.dispose()

        run_async(migrate())
        monkeypatch.setenv("AGENTOGAMI_DATABASE_URL", db.url.render_as_string(hide_password=False))
        assert invoke(skill, "--runs", "2", "--max-usd", "1.65", "--json") == 1
        report = json.loads(capsys.readouterr().out)

        async def ledger():
            engine = db.engine()
            try:
                async with engine.connect() as connection:
                    spend = await connection.scalar(select(func.sum(budget_scopes.c.settled + budget_scopes.c.held)).where(
                        budget_scopes.c.kind == BudgetScopeKind.ROOT_RUN.value))
                    limits = (await connection.execute(select(outbox_events.c.payload).where(
                        outbox_events.c.type == EventType.RUN_LIMIT_REACHED.value))).scalars().all()
                return spend, limits
            finally:
                await engine.dispose()

        spent, limits = run_async(ledger())
    assert report["stopped"] == "budget" and report["completed_pairs"] == 1
    assert report["with_skill"]["pass_rate"] == report["without_skill"]["pass_rate"] == 1
    assert len(transport.requests) == 5
    assert report["spent_usd"] == pytest.approx(1.6504)
    assert report["spent_usd"] == pytest.approx(int(spent) / 1e6)
    assert any(event.get("limit_reason") == "budget" for event in limits)
    assert report["cases"][0]["partial"]["opened"] is True
    assert report["activation"]["should_open"] == 0.5
    assert report["activation_counts"]["should_open"] == {"opened": 1, "requests": 2}


@pytest.mark.postgres
@pytest.mark.parametrize("admitted", [True, False])
def test_unavailable_activation_evidence_distinguishes_admission(skill, pg_schema, monkeypatch, capsys, admitted):
    import httpx
    import yaml

    from agentogami.hosts import wiring
    from agentogami.kernel.runtime.lifecycle import Runtime
    from agentogami.kernel.state.migrate import upgrade
    from agentogami.testing.census import CensusTransport, Text
    from agentogami.testing.db import isolated_schema, run_async
    from wiring_harness import FAKE_KEY, KEY_VARIABLE

    deployment = shutil.copytree(Path(__file__).resolve().parents[2] / "examples/assist_minimal", skill.parent / "deployment")
    replies = [Text(value) for value in ("answer", "PASS", "answer", "PASS")]
    if admitted:
        replies.append(Text("another answer"))
    else:
        # The first pair costs $0.00032. The second enabled trial is refused before any model request.
        agent_file = deployment / "agent.yaml"
        spec = yaml.safe_load(agent_file.read_text())
        spec["budget"]["per_deployment_day"] = 0.00032
        agent_file.write_text(yaml.safe_dump(spec))
    transport = CensusTransport("anthropic", replies)
    original_kernel = wiring.open_kernel
    original_inspect = Runtime.inspect
    inspections = []

    @asynccontextmanager
    async def scripted_kernel(host, client):
        async with httpx.AsyncClient(transport=transport) as http:
            async with original_kernel(host, client, http_client=http) as kernel:
                yield kernel

    async def inspect(self, run_id, actor):
        inspections.append(run_id)
        if len(inspections) == 2:
            raise RuntimeError("scripted audit unavailable")
        return await original_inspect(self, run_id, actor)

    monkeypatch.setattr(wiring, "open_kernel", scripted_kernel)
    monkeypatch.setattr(Runtime, "inspect", inspect)
    monkeypatch.setenv("AGENTOGAMI_CLIENT_ROOT", str(deployment))
    monkeypatch.setenv("AGENTOGAMI_CLIENT_ID", "assist-minimal")
    monkeypatch.setenv(KEY_VARIABLE, FAKE_KEY)
    with isolated_schema(pg_schema.url) as db:
        async def migrate():
            engine = db.engine()
            try:
                await upgrade(engine, contract=True)
            finally:
                await engine.dispose()

        run_async(migrate())
        monkeypatch.setenv("AGENTOGAMI_DATABASE_URL", db.url.render_as_string(hide_password=False))
        assert invoke(skill, "--runs", "2", "--max-usd", "5") == 1
    output = capsys.readouterr().out
    report = json.loads(next(Path(".agentogami").rglob("report.json")).read_text())
    assert report["completed_pairs"] == 1
    assert len(transport.requests) == (5 if admitted else 4)
    assert len(inspections) == 2
    assert report["activation"]["should_open"] == 0
    assert report["activation_counts"]["should_open"] == {"opened": 0, "requests": 1}
    if admitted:
        assert "Skill never opened" not in output, output
        assert "Unknown activation evidence: 1" in output
        assert report["stopped"].startswith("skill activation evidence unavailable")
        assert report["cases"][0]["openings"] == [False, None]
        assert report["cases"][0]["partial"]["activation_status"] == "unknown"
        assert report["spent_usd"] == pytest.approx(0.0004)
    else:
        assert report["stopped"] == "budget", report
        assert report["cases"][0]["openings"] == [False]
        assert report["cases"][0]["partial"]["activation_status"] == "not_admitted"
        assert "Skill never opened" in output
        assert report["spent_usd"] == pytest.approx(0.00032)
    assert report["activation_unknown_counts"]["should_open"] == int(admitted)


@pytest.mark.parametrize("invalid", ["missing-client", "non-usd", "missing-model", "bad-deploy"])
def test_refused_deployment_leaves_no_results(skill, monkeypatch, invalid):
    import yaml

    from agentogami.hosts import bootstrap

    deployment = shutil.copytree(Path(__file__).resolve().parents[2] / "examples/assist_minimal", skill.parent / "deployment")
    monkeypatch.setenv("AGENTOGAMI_CLIENT_ROOT", str(deployment))
    monkeypatch.setenv("AGENTOGAMI_CLIENT_ID", "assist-minimal")
    monkeypatch.setenv("AGENTOGAMI_ENV", "dev")
    monkeypatch.setattr(bootstrap, "bootstrap", lambda *a, **kw: pytest.fail("opened the host"))
    if invalid == "missing-client":
        monkeypatch.delenv("AGENTOGAMI_CLIENT_ID")
    elif invalid == "bad-deploy":
        (deployment / "deploy/dev.yaml").write_text("[")
    else:
        agent_file = deployment / "agent.yaml"
        data = yaml.safe_load(agent_file.read_text())
        if invalid == "non-usd":
            data["budget"]["currency"] = "EUR"
        else:
            data["models"] = {}
        agent_file.write_text(yaml.safe_dump(data))
    assert invoke(skill, "--max-usd", "5") == 2
    assert not Path(".agentogami").exists()
    assert set(skill.parent.iterdir()) == {skill, deployment}


def test_interrupt_reports_the_checkpoint_path(skill, monkeypatch, capsys):
    from agentogami.hosts import skill_eval

    calls = []

    async def interrupt(name, prompt, remaining, judging):
        calls.append(name)
        if len(calls) == 5:
            raise asyncio.CancelledError
        return ("PASS" if judging else "answer"), 100, bool(name)

    monkeypatch.setattr(skill_eval, "_deployment", lambda *_: interrupt)
    assert invoke(skill, "--max-usd", "5", "--json") == 1
    output = capsys.readouterr()
    report = json.loads(output.out)
    path = Path(report["directory"]) / "report.json"
    assert str(path) in output.err
    assert not report["usage_complete"] and report["stopped"].startswith("interrupted")
    assert len(calls) == 5 and report["completed_pairs"] == 1
    assert report["spent_usd"] == pytest.approx(0.0004)
    assert json.loads(path.read_text()) == report


@pytest.mark.postgres
@pytest.mark.parametrize("lease_lost", [False, True], ids=["interrupted", "lease-lost"])
def test_cancelled_gateway_run_is_cleaned_up(skill, pg_schema, monkeypatch, capsys, lease_lost):
    import httpx
    from sqlalchemy import select

    from agentogami.hosts import wiring
    from agentogami.kernel.state.migrate import upgrade
    from agentogami.kernel.state.tables import budget_scopes, runs
    from agentogami.testing.census import CensusTransport, Text
    from agentogami.testing.db import isolated_schema, run_async
    from wiring_harness import FAKE_KEY, KEY_VARIABLE

    callbacks = []
    if lease_lost:
        from agentogami.kernel import runtime

        keeper = runtime.LeaseKeeper

        def capture_keeper(owner, lease, on_lost, *, renew_every):
            callbacks.append(on_lost)
            return keeper(owner, lease, on_lost, renew_every=renew_every)

        monkeypatch.setattr(runtime, "LeaseKeeper", capture_keeper)

    async def interrupt(_request):
        if lease_lost:
            # Signal loss only after the gateway has admitted the first request.
            callbacks[0]("StaleGeneration")
            await asyncio.sleep(0)
        raise asyncio.CancelledError

    deployment = shutil.copytree(Path(__file__).resolve().parents[2] / "examples/assist_minimal", skill.parent / "deployment")
    replies = [] if lease_lost else [Text(value) for value in ("answer", "PASS", "answer", "PASS")]
    transport = CensusTransport("anthropic", [*replies, interrupt])
    original = wiring.open_kernel

    @asynccontextmanager
    async def scripted_kernel(host, client):
        async with httpx.AsyncClient(transport=transport) as http:
            async with original(host, client, http_client=http) as kernel:
                yield kernel

    monkeypatch.setattr(wiring, "open_kernel", scripted_kernel)
    monkeypatch.setenv("AGENTOGAMI_CLIENT_ROOT", str(deployment))
    monkeypatch.setenv("AGENTOGAMI_CLIENT_ID", "assist-minimal")
    monkeypatch.setenv(KEY_VARIABLE, FAKE_KEY)
    with isolated_schema(pg_schema.url) as db:
        async def migrate():
            engine = db.engine()
            try:
                await upgrade(engine, contract=True)
            finally:
                await engine.dispose()

        async def recorded_runs():
            engine = db.engine()
            try:
                async with engine.connect() as connection:
                    run_rows = (
                        await connection.execute(select(runs.c.run_id, runs.c.status, runs.c.lease_owner, runs.c.lease_expires_at))
                    ).all()
                    usage_rows = (
                        await connection.execute(
                            select(budget_scopes.c.key, budget_scopes.c.settled, budget_scopes.c.held).where(
                                budget_scopes.c.kind == "root_run"
                            )
                        )
                    ).all()
                    return run_rows, usage_rows
            finally:
                await engine.dispose()

        run_async(migrate())
        monkeypatch.setenv("AGENTOGAMI_DATABASE_URL", db.url.render_as_string(hide_password=False))
        assert invoke(skill, "--runs", "2", "--max-usd", "5", "--json") == 1
        recorded, usage_rows = run_async(recorded_runs())
    output = capsys.readouterr()
    report = json.loads(output.out)
    assert len(transport.requests) == len(replies) + 1
    assert sorted(row.status for row in recorded) == ["cancelled", *["completed"] * len(replies)]
    assert all(row.lease_owner is None and row.lease_expires_at is None for row in recorded)
    usage_by_run = {row.key: int(row.settled) + int(row.held) for row in usage_rows}
    cancelled_id = next(row.run_id for row in recorded if row.status == "cancelled")
    assert usage_by_run[cancelled_id] > 0
    assert report["spent_usd"] == pytest.approx(sum(usage_by_run.values()) / 1e6)
    if lease_lost:
        assert report["stopped"] == "evaluation lease lost"
        assert report["completed_pairs"] == 0 and report["gain"] is None
        assert report["cases"][0]["partial"]["with_skill_answer_cost_usd"] == pytest.approx(report["spent_usd"])
    else:
        assert report["completed_pairs"] == 1 and report["gain"] == 0
        assert report["stopped"].startswith("interrupted") and not report["usage_complete"]
    path = Path(report["directory"]) / "report.json"
    assert str(path) in output.err and json.loads(path.read_text()) == report


@pytest.mark.parametrize("error_type", [asyncio.CancelledError, KeyboardInterrupt])
def test_cancelled_trial_cost_is_counted(skill, monkeypatch, capsys, error_type):
    from agentogami.hosts import skill_eval

    calls = []

    async def interrupt(name, prompt, remaining, judging):
        calls.append(name)
        if len(calls) == 5:
            error = error_type()
            error.cost = 250  # type: ignore[attr-defined]
            raise error
        return ("PASS" if judging else "answer"), 100, bool(name)

    monkeypatch.setattr(skill_eval, "_deployment", lambda *_: interrupt)
    assert invoke(skill, "--max-usd", "5", "--json") == 1
    report = json.loads(capsys.readouterr().out)
    assert report["spent_usd"] == pytest.approx(0.00065)
    assert report["cases"][0]["partial"]["with_skill_answer_cost_usd"] == pytest.approx(0.00025)


def test_keyboard_interrupt_reports_path_and_exits_nonzero(skill, monkeypatch, capsys):
    from agentogami.hosts import skill_eval

    run_async = skill_eval.run_async

    async def scripted(name, prompt, remaining, judging):
        return ("PASS" if judging else "answer"), 100, bool(name)

    def abort(coro):
        run_async(coro)
        raise KeyboardInterrupt

    monkeypatch.setattr(skill_eval, "_deployment", lambda *_: scripted)
    monkeypatch.setattr(skill_eval, "run_async", abort)
    assert invoke(skill, "--runs", "1", "--max-usd", "5") == 1
    output = capsys.readouterr()
    assert "interrupted" in output.err
    [path] = (Path.cwd() / ".agentogami" / "skill-evals").glob("*/report.json")
    assert f"Report: {path}" in output.err.splitlines()
    assert json.loads(path.read_text())["completed_pairs"] == 1
