"""A person who builds an internal agent with the code sandbox runs its code in Studio, as the agent's live team chat does.

Before: a sign-up (or invited) person holds the deployment's `invite_grant` and the customer journey's scopes, never
`tools.execute` (hosts/identity_registry.py). The sandbox's tools need that scope (capabilities/code_sandbox/tools.py), and a run
is offered only the tools its principal's scopes cover (kernel/policy/scoping.root_scope). So the person who built the agent got,
in "Try it here", an answer in words and no tool call, and every self-test case that needed code failed; once live, the same agent's
team chat runs the code, because a team member holds `tools.execute` (hosts/golive_deployer.py, `delivery.TEAM_SCOPES`). The
existing code-sandbox tests gave their test person `tools.execute` by hand, so none saw it.

The rule (hosts/builder_runs.py): a run of the person's own built agent that Studio starts (the try-out, a self-test case) holds what
the agent's team chat gives its members for the code sandbox, when the person may build and the agent is internal and has the
sandbox. Nothing else changes: the person's grant, their designer run, a person who may not build, a customer agent, Chat mode.

The host here is the real packaged brain, kernel, ASGI app and Postgres, with scripted models and a code sandbox server on this
machine (agentogami/testing/code_sandbox.py); the person signs in through the real Google routes with exactly the production
`invite_grant`, as tests/hosts/test_invited_person_journey.py does.
"""
import json
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from sqlalchemy import select

from clients.brain.test_asgi_brain import brain_api_db, brain_client  # noqa: F401  (fixtures)
from test_api import no_network  # noqa: F401
from test_google_signin import FakeGoogle
from test_invited_person_journey import CUSTOMER_SCOPES, NEWCOMER, Journey, _design_script, _prepare, _secrets
from test_rebuild_selftest import _jobs, _report
from brain import designer_ops as ops
from agentogami.contracts import AgentSpec, Limits, Principal, PrincipalKind
from agentogami.hosts.api import create_app
from agentogami.hosts.auth import authenticator_for
from agentogami.hosts.bootstrap import bootstrap
from agentogami.hosts.brain import host_brain_deps
from agentogami.hosts.task_sandbox import configured_task_sandbox
from agentogami.hosts.wiring import open_kernel
from agentogami.kernel.compose.load import spec_hash
from agentogami.kernel.state import tables
from agentogami.testing.census.models import CensusTransport, Text, ToolCall
from agentogami.testing.code_sandbox import local_sidecar
from agentogami.testing.db import run_async

pytestmark = pytest.mark.postgres
EXECUTE = 'tools.execute'
SANDBOX_EXECUTE_TOOLS = {'execute_code', 'terminal', 'write_file', 'patch'}
TOTALS = "print(sum([120, 80, 42]))"


def _sandbox_host(socket_path):
    from agentogami.adapters.code_sandbox.client import UnixSocket
    from agentogami.hosts.code_sandbox import CodeSandboxHost
    return CodeSandboxHost(connector=UnixSocket(socket_path))


@asynccontextmanager
async def _studio(settings, client, products, model, socket_path):
    """The journey's host (test_invited_person_journey.journey) with the operator's code sandbox configured."""
    secrets = _secrets()
    deps = await host_brain_deps(settings, client, secrets, products=products)
    google = FakeGoogle()
    async with httpx.AsyncClient(transport=model) as http, bootstrap(settings, secrets=secrets) as host:
        async with open_kernel(host, client, http_client=http, client_deps=deps, _task_sandbox=configured_task_sandbox(),
                               _code_sandbox=_sandbox_host(socket_path), products=products) as kernel:
            authenticator = await authenticator_for(kernel)
            authenticator.google.transport = httpx.MockTransport(google.handler)
            yield Journey(create_app(kernel, authenticator, products=products), kernel, host, authenticator, google, settings,
                          products, model)


def _with_code_sandbox(products, principal, wid, memory=False):
    """The draft as the designer leaves it for the code sandbox (tests/hosts/test_selftest_tool_agents._operator), with memory
    too when asked (memory checks that a run's principal is the person's current one, so the two must agree); its new hash."""
    store = products.owned(principal, wid)
    draft = ops.loads(store.read_file(wid, ops.DRAFT_PATH))
    spec = {**draft.spec, 'profile': 'operator', 'audience': 'internal',
            'capabilities': {**draft.spec.get('capabilities', {}), 'code_sandbox': {}, **({'memory': {}} if memory else {})}}
    digest = spec_hash(AgentSpec.model_validate(spec))
    store.write_file(wid, ops.DRAFT_PATH, ops.dumps(draft.model_copy(update={'spec': spec, 'spec_hash': digest})),
                     authority='brain')
    return digest


def _script(shared, products, settings, memory=False):
    """The sign-up's designer (test_invited_person_journey._design_script), with the code sandbox added to the draft at the build."""
    script = _design_script(shared, products, settings)

    async def build(_):
        digest = _with_code_sandbox(products, shared['actor'], shared['wid'], memory=memory)
        return ToolCall('brain.build_agent', {'workspace_id': shared['wid'], 'spec_hash': 'sha256:' + digest})
    script[4] = build
    return script


def _offered(request):
    return {item['name'] for item in json.loads(request.body).get('tools', [])}


def _tool_texts(request):
    out = []
    for message in json.loads(request.body)['messages']:
        for block in message.get('content', []) if isinstance(message.get('content'), list) else []:
            if isinstance(block, dict) and block.get('type') == 'tool_result':
                content = block['content']
                out.append(content if isinstance(content, str) else ''.join(part.get('text', '') for part in content))
    return out


async def _operations(run, run_id):
    async with run.host.engine.connect() as conn:
        return (await conn.execute(select(tables.operations.c.tool, tables.operations.c.status).where(
            tables.operations.c.run_id == run_id))).all()


async def _built(run, browser, shared, *, self_test=False):
    """Sign-up to a committed build of an internal agent with the code sandbox (and, with `self_test`, its first self-test admitted)."""
    wid = shared['wid'] = await run.workspace(browser)
    shared['actor'] = principal = await run.principal(NEWCOMER)
    shared['kernel'] = run.kernel
    assert principal.scopes == CUSTOMER_SCOPES and EXECUTE not in principal.scopes, sorted(principal.scopes)
    await run.turn(browser, wid, 'needs')
    await run.turn(browser, wid, 'design')
    chosen = await browser.put(f'/api/workspaces/{wid}/composition/audience', json={'audience': 'internal', 'expected_revision': 0})
    assert chosen.status_code == 200, chosen.text   # the client's own choice of the internal audience the sandbox needs
    await run.turn(browser, wid, 'build')
    await run.approve_build(browser)
    status = run.products.owned(principal, wid).status(wid)
    assert status.get('spec_ref'), 'the build committed'
    if self_test:
        for key in ('stage-set', 'publish-set', 'stage-world', 'publish-world', 'self-test'):
            await run.turn(browser, wid, key)
    return wid, principal


def test_the_builders_try_out_of_their_own_code_agent_runs_its_code_and_nothing_else_widens(
        brain_api_db, brain_client, tmp_path, monkeypatch):
    """Regression: "Try it here" of the person's own internal agent with the code sandbox, as Studio drives it: one message,
    with no mode named. The `agent:` conversation starts in Work (hosts/session_mode.py), the mode the agent's live chats run in,
    so the first message is offered the sandbox's tools and the code runs through dispatch (an operation that succeeded, the
    printed total in the tool result). It used to start in Chat, where the agent could only ask for Work; on a live deployment
    the model answered in words instead, Studio has no control to choose Work, and the try-out never ran the code. The agent
    has memory too, whose owner check compares the run's principal with the person's current one, so the widened run and the
    host's authority must agree. The attacks: a Chat message still drops every EXECUTE tool; the person's designer run is
    still offered none and no workbench; the person's own record (the kernel's authority and the API's sign-in) never holds
    `tools.execute`."""
    settings, client, products = _prepare(monkeypatch, brain_api_db, brain_client, tmp_path)
    shared = {'email': NEWCOMER}

    async def after_build(sent):
        # The built agent asks for Work where Chat cannot run code, runs the code when the sandbox is offered, and answers with the
        # total; every other turn answers in words
        offered = _offered(sent)
        if 'execute_code' in offered and not any('242' in text for text in _tool_texts(sent)):
            return ToolCall('execute_code', {'code': TOTALS})
        if 'recommend_work' in offered:
            return ToolCall('recommend_work', {'required_capability': 'code_sandbox'})
        return Text('242')
    script = _script(shared, products, settings, memory=True)[:6] + [after_build] * 8
    model = CensusTransport('anthropic', script)

    async def scenario():
        with local_sidecar() as sidecar:
            async with _studio(settings, client, products, model, sidecar.socket) as run:
                browser = await run.browser(NEWCOMER)
                wid, principal = await _built(run, browser, shared)

                # The conversation's own mode, as Studio reads it before the first message: Work, nothing saved
                mode = await browser.get(f'/api/workspaces/{wid}/sessions/agent:{wid}/mode')
                assert mode.status_code == 200 and mode.json() == {
                    'session_id': f'agent:{wid}', 'selected_mode': 'work', 'updated_at': None}, mode.text

                # Attack: a message in Chat is offered no EXECUTE tool, only the way to ask for Work, and runs nothing
                first = len(model.requests)
                chat = await browser.post(f'/api/workspaces/{wid}/agent/runs',
                                          json={'input': 'Total the sales', 'request_key': 'try-chat', 'mode': 'chat'})
                assert chat.status_code == 202, chat.text
                await run.execute()
                offered = _offered(model.requests[first])
                assert 'recommend_work' in offered, ('Work adds the sandbox for this person', sorted(offered))
                assert not offered & SANDBOX_EXECUTE_TOOLS, ('Chat drops every EXECUTE tool', sorted(offered))
                assert await _operations(run, chat.json()['run_id']) == []

                # The person's message as Studio sends it, no mode named: the sandbox is offered and the code runs
                first = len(model.requests)
                work = await browser.post(f'/api/workspaces/{wid}/agent/runs',
                                          json={'input': 'Total the sales', 'request_key': 'try'})
                assert work.status_code == 202, work.text
                run_id = await run.execute()
                assert run_id == work.json()['run_id']
                offered = _offered(model.requests[first])
                assert SANDBOX_EXECUTE_TOOLS <= offered, sorted(offered)
                assert await _operations(run, run_id) == [('execute_code', 'succeeded')]
                assert any('242' in text for text in _tool_texts(model.requests[-1])), _tool_texts(model.requests[-1])
                answer = await browser.get(f"/api/workspaces/{wid}/agent/runs/{run_id}")
                assert answer.status_code == 200 and answer.json()['status'] == 'completed', answer.text
                async with run.host.engine.connect() as conn:
                    stored = (await conn.execute(select(tables.runs.c.principal).where(tables.runs.c.run_id == run_id))).scalar_one()
                assert EXECUTE in stored['scopes'], 'the scope lives on the run of the built agent'

                # Attack, the designer: the person's designer run in the same workspace is still offered no EXECUTE tool and no workbench
                first = len(model.requests)
                await run.turn(browser, wid, 'designer-after-try')
                offered = _offered(model.requests[first])
                assert not offered & (SANDBOX_EXECUTE_TOOLS | {'run_code', 'run_in_sandbox', 'ws_write', 'test_scaffold'}), \
                    sorted(offered)

                # Attack, the person's record: the kernel's authority and the API's sign-in never hold the scope
                current = await run.kernel.composer._authority.current(settings.client_id, principal.tenant_id,
                                                                       principal.subject_id)
                assert current.principal.scopes == CUSTOMER_SCOPES and current.client_staff is False
                signed_in = await run.authenticator.current(settings.client_id, principal.tenant_id, principal.subject_id)
                assert signed_in.principal.scopes == CUSTOMER_SCOPES
    run_async(scenario())


def test_the_builders_self_test_of_their_own_code_agent_runs_its_code(brain_api_db, brain_client, tmp_path, monkeypatch):
    """Regression: a self-test case of the person's own internal agent with the code sandbox is offered the sandbox's tools, and
    its code runs (an operation that succeeded in the case's run), where before every case that needed code failed."""
    settings, client, products = _prepare(monkeypatch, brain_api_db, brain_client, tmp_path)
    shared = {'email': NEWCOMER}
    model = CensusTransport('anthropic', _script(shared, products, settings) + [Text('spare')] * 4)
    offers = []

    async def case_or_judge(sent):
        body = json.loads(sent.body)
        if 'Grade each supplied criterion' in json.dumps(body.get('system')):
            from test_invited_person_journey import _answer_or_judge
            return await _answer_or_judge(sent)
        offers.append(_offered(sent))
        return Text('Shipped') if _tool_texts(sent) else ToolCall('execute_code', {'code': "print('Ship' + 'ped')"})
    target = CensusTransport('anthropic', [case_or_judge] * 40)

    async def scenario():
        with local_sidecar() as sidecar:
            async with _studio(settings, client, products, model, sidecar.socket) as run:
                browser = await run.browser(NEWCOMER)
                wid, _ = await _built(run, browser, shared, self_test=True)
                await run.drive(wid, target, until_report=True)
                [job] = await _jobs(run.kernel, wid)
                report = await _report(run.kernel, job)
                assert report is not None and report.phase == 'completed', report
                assert offers and all(SANDBOX_EXECUTE_TOOLS <= offered for offered in offers), offers
                async with run.host.engine.connect() as conn:   # the case runs' own sessions (`eval_<attempt>`)
                    rows = (await conn.execute(select(tables.operations.c.status)
                        .join(tables.runs, tables.runs.c.run_id == tables.operations.c.run_id)
                        .where(tables.operations.c.tool == 'execute_code', tables.runs.c.session_id.startswith('eval_')))).all()
                assert rows and all(status == 'succeeded' for (status,) in rows), rows
    run_async(scenario())


# --- the rule itself, attacked where it decides (no database) ---------------------------------------------------------


def _spec(**changes):
    from pathlib import Path
    from agentogami.hosts.client import load_client
    raw = load_client(Path(__file__).resolve().parents[2] / 'clients' / 'brain', 'dev').spec.model_dump(mode='json')
    raw.update({'name': 'ws_totals', 'profile': 'operator', 'audience': 'internal', 'capabilities': {'code_sandbox': {}},
                'tools': {'modules': []}})
    raw.update(changes)
    return AgentSpec.model_validate(raw)


def _identity(scopes, *, kind=PrincipalKind.USER, roles=('client',), staff=False, subject='u-builder'):
    from agentogami.kernel.policy.authority import CurrentIdentity
    return CurrentIdentity(Principal(client_id='c1', tenant_id=subject, subject_id=subject, kind=kind, scopes=frozenset(scopes)),
                           frozenset(roles), client_staff=staff)


class _Inner:
    def __init__(self, *identities):
        self.found = {(i.principal.client_id, i.principal.tenant_id, i.principal.subject_id): i for i in identities}

    async def current(self, client_id, tenant_id, subject_id):
        return self.found.get((client_id, tenant_id, subject_id))


BUILDER = _identity(CUSTOMER_SCOPES)
MEMBER = _identity((), subject='u-member')   # a chat-only team member (identity_registry.TEAM_MEMBER_SCOPES: none)


@pytest.mark.parametrize('case', ['builder', 'member', 'customer-agent', 'no-sandbox', 'not-a-person', 'other-role'])
def test_only_a_builder_of_an_internal_sandbox_agent_holds_the_scope(case):
    from agentogami.hosts.builder_runs import builder_scopes
    spec = _spec(audience='customer') if case == 'customer-agent' else _spec(capabilities={}) if case == 'no-sandbox' else _spec()
    found = {'member': MEMBER, 'not-a-person': _identity(CUSTOMER_SCOPES, kind=PrincipalKind.SERVICE),
             'other-role': _identity(CUSTOMER_SCOPES, roles=('operator',))}.get(case, BUILDER)
    assert builder_scopes(spec, found) == (frozenset({EXECUTE}) if case == 'builder' else frozenset()), case


def test_the_studio_authority_widens_only_inside_a_run_of_the_built_agent_and_only_for_a_builder():
    from agentogami.hosts.builder_runs import BuilderRunAuthority
    authority = BuilderRunAuthority(_Inner(BUILDER, MEMBER))
    spec = _spec()

    async def scenario():
        key = ('c1', BUILDER.principal.tenant_id, BUILDER.principal.subject_id)
        outside = await authority.current(*key)
        assert outside == BUILDER, 'every other route and run reads the person as they are'
        with authority.running(_spec(audience='customer')):
            assert await authority.current(*key) == BUILDER, 'a customer agent widens nothing'
        with authority.running(spec):
            inside = await authority.current(*key)
            member = await authority.current('c1', 'u-member', 'u-member')
        assert inside.principal.scopes == BUILDER.principal.scopes | {EXECUTE}
        assert (inside.roles, inside.client_staff) == (BUILDER.roles, False), 'never staff, no new role'
        assert member == MEMBER, 'a person who may not build gets nothing'
        assert await authority.current(*key) == BUILDER, 'the widening ends with the run'
        # The start of the run: the principal the route authenticated, widened the same way; a stale principal is left as it is
        widened = await authority.principal(spec, BUILDER.principal)
        assert widened == inside.principal
        stale = BUILDER.principal.model_copy(update={'scopes': frozenset({'tools.read'})})
        assert await authority.principal(spec, stale) == stale
        assert await authority.principal(spec, MEMBER.principal) == MEMBER.principal
    run_async(scenario())


@pytest.mark.parametrize('case', ['builder', 'member', 'customer-agent'])
def test_a_self_test_world_gives_its_builder_the_scope_and_nobody_else(case):
    from agentogami.capabilities.quality.models import QualityScope
    from agentogami.hosts.test_world import _WorldAuthority
    from agentogami.kernel.policy import root_scope
    from agentogami.capabilities.code_sandbox.tools import make_tools
    person = MEMBER if case == 'member' else BUILDER
    spec = _spec(audience='customer') if case == 'customer-agent' else _spec()
    scope = QualityScope(client_id='c1', tenant_id=person.principal.tenant_id, subject_id=person.principal.subject_id,
                         workspace_id='w1')
    world = _WorldAuthority(_Inner(person), scope, frozenset(), spec.policy, spec=spec)
    found = run_async(world.current('c1', person.principal.tenant_id, person.principal.subject_id))
    tools = [binding.spec for binding in make_tools(port=None)]
    limits = Limits(model_requests=1, tool_calls=1, active_time_s=1.0, policy_denials=1, spend=1)
    offered = root_scope(found.principal, tools, limits, datetime.now(timezone.utc) + timedelta(minutes=5)).allowed_tools
    if case == 'builder':
        assert EXECUTE in found.principal.scopes and SANDBOX_EXECUTE_TOOLS <= offered
    else:
        assert EXECUTE not in found.principal.scopes and not offered & SANDBOX_EXECUTE_TOOLS, (case, sorted(offered))
