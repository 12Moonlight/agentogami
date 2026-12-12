"""Issue #112: a person who signed up (or was invited) can finish an agent on their own workspace, and nothing more.

The real packaged brain, kernel, ASGI app and Postgres, with a scripted model; the person signs in through the real Google routes
with exactly `identity.google.invite_grant` (the production shape) and is never staff. Every step of the journey is walked in
order: design (record_needs, propose_agent_ops), build (the build card), self-test, try-out, Go live, Stop. The attacks are from the
contract, not the code: another account's person is refused and writes nothing; the grant reaches no staff or operator action; a
removed invite loses everything at the next check; a run started before a removal is fenced as before. The tool list a customer's
designer is offered is pinned, so a later change that widens it fails here.
"""
import asyncio
import copy
import json
import re
import time
from contextlib import asynccontextmanager
from urllib.parse import parse_qs, urlparse

import httpx
import pytest
from sqlalchemy import select, text

from clients.brain.test_asgi_brain import TOKENS, _secret_values, brain_api_db, brain_client  # noqa: F401
from test_api import no_network  # noqa: F401
from test_google_signin import CODE, FakeGoogle
from test_quality_native import configured
from test_rebuild_selftest import _jobs, _report, _versions
from tests.capabilities.test_quality_sets import CASE
from wiring_harness import edit_yaml, key_secrets
from brain import designer_ops as ops
from brain.ext.workspace import WorkspaceError
from brain.phases import DAY_LIMIT_REASON, phase_fact
from agentogami.adapters.secrets import variable_for
from agentogami.capabilities.quality.models import QualityScope
from agentogami.contracts import SecretRef
from agentogami.hosts.api import create_app
from agentogami.hosts.auth import authenticator_for
from agentogami.hosts.bootstrap import bootstrap
from agentogami.hosts.brain import host_brain_deps
from agentogami.hosts.client import load_client
from agentogami.hosts.identity_registry import customer_scopes, invite_account, person_id
from agentogami.hosts.product import ProductServices
from agentogami.hosts.task_sandbox import configured_task_sandbox
from agentogami.hosts.test_world import demo_fixture
from agentogami.hosts.wiring import open_kernel
from agentogami.kernel.context.tail import VolatileStateFailed
from agentogami.kernel.gateway.tool_names import wire_name
from agentogami.kernel.state import tables
from agentogami.testing.census.models import CensusTransport, Text, ToolCall
from agentogami.testing.db import run_async

ORIGIN = 'http://127.0.0.1:8080'
SAFE = {'Origin': ORIGIN}
GOOGLE_ID = 'invited-journey.apps.googleusercontent.com'
GOOGLE_SECRET = 'GOCSPX-planted-google-secret-0042'
# identity.google.invite_grant as production has it (clients/brain/deploy/prod.yaml; DevOps' file is the same)
GRANT = {'scopes': ['tools.read', 'workspace.propose', 'workspace.build'], 'roles': ['client'], 'client_staff': False}
BOSS = {'email': 'boss@example.com', 'account': 'boss', 'user': 'boss', 'scopes': ['tools.read'], 'roles': ['client'],
        'client_staff': False, 'admin': True}
NEWCOMER = 'newcomer@example.com'
STRANGER = 'stranger@example.com'
WORDS = 'Answer my customers questions about opening hours'
# Issue #112: the fixed set the product adds for a person who may build. Never tasks.*, tools.execute, credentials.*, connectors.*.
CUSTOMER_SCOPES = frozenset({'tools.read', 'workspace.propose', 'workspace.build', 'workspace.notes', 'workspace.evaluate'})
# The tools a customer's designer run is offered, pinned (I4: exposure is by scope). A later change that widens it fails here: change
# this list only with a decision that says why, and review what the new tool does.
CUSTOMER_DESIGNER_TOOLS = (
    'approve_quality_fixture', 'approve_quality_set', 'ask_critic', 'brain.build_agent', 'check_spec',
    'edit_candidate', 'eval_run', 'fetch_passage', 'final_result', 'get_page_selection', 'get_sample_world', 'improvement_step',
    'ingest_document', 'ingest_pages', 'invoke_skill', 'list_my_agents', 'propose_agent_ops', 'propose_cases', 'propose_connector',
    'propose_domain_tool', 'propose_named_query', 'propose_pages', 'propose_spec', 'publish_quality_change', 'read_agent_quality',
    'read_artifact', 'read_inbox_summary', 'record_connection_need', 'record_needs', 'record_weekly_check', 'remove_source',
    'research_compare', 'research_read', 'research_search', 'research_what_is_built', 'review_feedback', 'run_agent_test',
    'search_artifact', 'search_knowledge', 'search_sessions', 'stage_quality_fixture', 'stage_quality_set', 'suggest_pages',
    'transition_quality_case', 'update_knowledge_map', 'update_lessons', 'update_project', 'web_fetch', 'web_search',
)
STAFF_ONLY_TOOLS = ('approve_scaffold_tool', 'test_scaffold', 'run_in_sandbox', 'run_code', 'create_task', 'ws_write', 'test_connection',
                    'introspect_database', 'propose_skill', 'set_task_state', 'todo_write',
                    'try_named_query', 'try_connector_read',   # RF-18: credentials.write, as test_connection
                    'try_draft', 'try_agent')   # their bodies refuse anyone who is not client staff (wiring.STAFF_ONLY_TOOLS)


def _secrets():
    values = dict(_secret_values())
    values[variable_for(SecretRef(secret='google_client_id'))] = GOOGLE_ID
    values[variable_for(SecretRef(secret='google_client_secret'))] = GOOGLE_SECRET
    return key_secrets(**values)


def _invited_client(root):
    def edit(deploy):
        deploy['identity']['google'] = {'client_id': {'secret': 'google_client_id'}, 'client_secret': {'secret': 'google_client_secret'},
                                        'public_origin': ORIGIN, 'allow': [copy.deepcopy(BOSS)], 'invite_grant': copy.deepcopy(GRANT)}
    edit_yaml(root / 'deploy/dev.yaml', edit)
    return root


class Journey:
    """The host on its schema, the people's browsers, and one workspace's way through the steps."""

    def __init__(self, app, kernel, host, authenticator, google, settings, products, model):
        self.app, self.kernel, self.host, self.authenticator, self.google = app, kernel, host, authenticator, google
        self.settings, self.products, self.model = settings, products, model

    async def browser(self, email, expect='/'):
        browser = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url=ORIGIN, headers=SAFE)
        started = await browser.get('/api/auth/google/start', params={'return_to': '/'})
        query = {k: v[0] for k, v in parse_qs(urlparse(started.headers['location']).query).items()}
        now = time.time()
        self.google.claims = {'iss': 'https://accounts.google.com', 'aud': GOOGLE_ID, 'exp': now + 300, 'iat': now - 5,
                              'nonce': query['nonce'], 'sub': 'sub-' + email, 'email': email, 'email_verified': True, 'name': 'New Person'}
        done = await browser.get('/api/auth/google/callback', params={'code': CODE, 'state': query['state']})
        assert done.status_code == 302 and done.headers['location'] == expect, done.headers.get('location')
        return browser

    async def principal(self, email):
        account = invite_account(email)
        return (await self.kernel.composer._authority.current(self.settings.client_id, account, account)).principal

    async def workspace(self, browser):
        response = await browser.post('/api/workspaces', json={})
        assert response.status_code == 201, response.text
        wid = response.json()['workspace_id']
        for method, path, body in (('put', f'/api/workspaces/{wid}/sessions/brain:{wid}/mode', {'selected_mode': 'work'}),
                                   ('put', f'/api/workspaces/{wid}/composition/profile', {'profile': 'act', 'expected_revision': 0})):
            answered = await browser.request(method, path, json=body)
            assert answered.status_code == 200, (path, answered.text)
        return wid

    async def execute(self):
        [lease] = await self.kernel.runtime.claim('invited-journey', 1)
        await self.kernel.runtime.execute(lease)
        return lease.run_id

    async def turn(self, browser, wid, key, words=WORDS):
        result = await browser.post(f'/api/sessions/brain:{wid}/runs', json={'input': words, 'request_key': key})
        assert result.status_code == 202, (key, result.status_code, result.text)
        return await self.execute()

    async def drive(self, wid, target, *, until_report=False, seconds=45.0):
        """The scanner's passes over this workspace's self-test. A pass that finds the writer busy retries after a delay (LockBusy on a
        loaded server), so a test that needs the report polls for it, bounded, instead of trusting one pass."""
        hook = self.kernel.runtime._evaluation_scan
        deadline = time.monotonic() + seconds
        async with httpx.AsyncClient(transport=target) as http:
            hook.http_client = http
            while True:
                await hook.scan()
                await hook.idle()
                jobs = await _jobs(self.kernel, wid)
                if not until_report or (jobs and await _report(self.kernel, jobs[0]) is not None) or time.monotonic() >= deadline:
                    return
                await asyncio.sleep(0.5)

    def tool_results(self):
        out = []
        for message in json.loads(self.model.requests[-1].body)['messages']:
            for block in message.get('content', []) if isinstance(message.get('content'), list) else []:
                if isinstance(block, dict) and block.get('type') == 'tool_result':
                    content = block['content']
                    out.append(content if isinstance(content, str) else ''.join(part.get('text', '') for part in content))
        return out

    def offered(self):
        return sorted(item['name'] for item in json.loads(self.model.requests[-1].body).get('tools', []))

    async def approve_build(self, browser):
        pending = (await browser.get('/api/approvals')).json()
        [card] = [item for item in pending if item['tool'] == 'brain.build_agent']
        decided = await browser.post(f"/api/approvals/{card['approval_id']}", json={'decision': 'approve', 'revision': card['revision']})
        assert decided.status_code == 200, decided.text
        return await self.execute()

    async def count(self, table, *where):
        async with self.host.engine.connect() as conn:
            return (await conn.execute(select(func_count()).select_from(table).where(*where))).scalar_one()

    async def snapshot(self):
        """Rows that would prove anything was written by a refused caller."""
        async with self.host.engine.connect() as conn:
            found = {}
            for name in ('runs', 'operations', 'approvals', 'outbox_events'):
                table = getattr(tables, name)
                found[name] = (await conn.execute(select(func_count()).select_from(table))).scalar_one()
            return found


def func_count():
    from sqlalchemy import func
    return func.count()


@asynccontextmanager
async def journey(settings, client, products, model):
    secrets = _secrets()
    deps = await host_brain_deps(settings, client, secrets, products=products)
    google = FakeGoogle()
    async with httpx.AsyncClient(transport=model) as http, bootstrap(settings, secrets=secrets) as host:
        async with open_kernel(host, client, http_client=http, client_deps=deps, _task_sandbox=configured_task_sandbox(),
                               products=products) as kernel:
            authenticator = await authenticator_for(kernel)
            authenticator.google.transport = httpx.MockTransport(google.handler)
            yield Journey(create_app(kernel, authenticator, products=products), kernel, host, authenticator, google, settings, products, model)


def _prepare(monkeypatch, brain_api_db, brain_client, tmp_path):
    monkeypatch.setenv('AGENTOGAMI_GOOGLE_OPEN_SIGNUP', '1')
    monkeypatch.setenv('AGENTOGAMI_GOLIVE_DIR', str(tmp_path / 'spool'))
    _invited_client(brain_client)
    settings, _, products = configured(brain_api_db, tmp_path, brain_client, inject=False)
    return settings, load_client(brain_client, 'dev'), products


def _design_script(shared, products, settings):
    """A sign-up's scripted designer: record the purpose, draft, ask for the build."""
    async def draft(_):
        return ToolCall('propose_agent_ops', {'ops': [{'op': 'set_purpose', 'text': WORDS, 'evidence': {'kind': 'client_words', 'text': WORDS}}]})

    async def build(_):
        made = ops.loads(products.owned(shared['actor'], shared['wid']).read_file(shared['wid'], ops.DRAFT_PATH))
        return ToolCall('brain.build_agent', {'workspace_id': shared['wid'], 'spec_hash': 'sha256:' + made.spec_hash})

    def world():
        account = invite_account(shared['email'])
        return demo_fixture(QualityScope(client_id=settings.client_id, tenant_id=account, subject_id=account,
                                         workspace_id=shared['wid'])).model_dump(mode='json', by_alias=True)

    async def evaluate(_):
        # F4: the normal first self-test, the designer's own dispatched eval_run under the build approval
        published = await _versions(shared['kernel'], shared['wid'])
        return ToolCall('eval_run', dict(workspace_id=shared['wid'], set_version=published['set']['version_id'],
            set_sha256=published['set']['sha256'], fixture_version=published['fixture']['version_id'],
            fixture_sha256=published['fixture']['sha256'], agent_version=products.store().status(shared['wid'])['spec_ref']))

    def quality(name, **payload):
        async def call(_):
            return ToolCall(name, dict(workspace_id=shared['wid'], draft_id='journey',
                                       payload=payload.get('value') if 'value' in payload else payload['make'](), expected_revision=payload.get('revision')))
        return call
    return [
        ToolCall('record_needs', {'statements': WORDS}), Text('Recorded'),
        draft, Text('Drafted'),
        build, Text('Built'),
        quality('stage_quality_set', value={'cases': [CASE], 'settings': {}}, revision=None), Text('Set drafted'),
        quality('approve_quality_set', value={'cases': [CASE], 'settings': {}}, revision=0), Text('Set published'),
        quality('stage_quality_fixture', make=world, revision=None), Text('World drafted'),
        quality('approve_quality_fixture', make=world, revision=0), Text('World published'),
        evaluate, Text('Self-test admitted'),
        Text('Here to help with opening hours.')]


async def _answer_or_judge(sent):
    """The target agent's replies and the deployment judge's: every criterion passed, quoting the agent's own words."""
    body = json.loads(sent.body)
    if 'Grade each supplied criterion' not in json.dumps(body.get('system')):
        return Text('Shipped')
    content = body['messages'][-1]['content']
    payload = content if isinstance(content, str) else ''.join(block.get('text', '') for block in content)
    data = json.loads(re.search(r'<untrusted-evaluation>\n(.*)\n</untrusted-evaluation>', payload, re.S).group(1))
    answer = data['answer'] if isinstance(data['answer'], str) else 'Shipped'
    criteria = [{'result': 'passed', 'reason': f'The answer says "{answer}".'}
                for _ in range(('answer' in data['expected']) + len(data['expected'].get('criteria', ())))]
    return Text(json.dumps({'criteria': criteria}))


@pytest.mark.postgres
def test_a_sign_up_walks_the_whole_journey_on_their_own_workspace_and_is_never_staff(brain_api_db, brain_client, tmp_path, monkeypatch):
    """Sign up, record the purpose, draft, approve the build card, self-test (the case runs and judge run as the person), try the agent
    out, approve the review, press Go live and Stop, on the person's own workspace with exactly the invite grant. The fix under test:
    `workspace.notes` and `workspace.evaluate` on top of the grant; `client_staff` stays false; `tasks.write` stays absent."""
    settings, client, products = _prepare(monkeypatch, brain_api_db, brain_client, tmp_path)
    shared = {'email': NEWCOMER}
    model = CensusTransport('anthropic', _design_script(shared, products, settings) + [Text('Tried out')] * 4)
    target = CensusTransport('anthropic', [_answer_or_judge] * 40)
    async def scenario():
        async with journey(settings, client, products, model) as run:
            browser = await run.browser(NEWCOMER)
            wid = shared['wid'] = await run.workspace(browser)
            shared['actor'] = principal = await run.principal(NEWCOMER)
            shared['kernel'] = run.kernel
            assert principal.scopes == CUSTOMER_SCOPES, sorted(principal.scopes)
            current = await run.kernel.composer._authority.current(settings.client_id, principal.tenant_id, principal.subject_id)
            assert current.client_staff is False, 'the customer never becomes the client\'s staff'

            await run.turn(browser, wid, 'needs')
            assert 'record_needs' in run.offered() and 'tasks.write' not in principal.scopes
            await run.turn(browser, wid, 'design')
            await run.turn(browser, wid, 'build')
            await run.approve_build(browser)
            assert products.owned(principal, wid).status(wid).get('spec_ref'), 'the build committed'
            for key in ('stage-set', 'publish-set', 'stage-world', 'publish-world', 'self-test'):
                await run.turn(browser, wid, key)
            assert any('evaluation_id' in result for result in run.tool_results()), run.tool_results()[-1:]
            await run.drive(wid, target, until_report=True)
            assert not run.kernel.runtime._evaluation_scan._failures, run.kernel.runtime._evaluation_scan._failures
            [job] = await _jobs(run.kernel, wid)
            report = await _report(run.kernel, job)
            assert report is not None and report.phase == 'completed', report
            assert len(target.requests) > 1, 'the case and judge runs executed as the person'

            tryout = await browser.post(f'/api/workspaces/{wid}/agent/runs', json={'input': 'When are you open?', 'request_key': 'try'})
            assert tryout.status_code == 202, tryout.text
            await run.execute()
            answer = await browser.get(f"/api/runs/{tryout.json()['run_id']}")
            assert answer.status_code == 200 and answer.json()['status'] == 'completed', answer.text

            review = (await browser.get(f'/api/workspaces/{wid}/designer/review')).json()
            assert review['can_approve'] is True, review.get('blockers')
            spec_hash = review['spec']['spec_hash']
            assert (await browser.post(f'/api/workspaces/{wid}/designer/review/approval',
                                       json={'spec_hash': spec_hash, 'decision': 'confirm', 'request_id': 'r1'})).status_code == 200
            delivered = await browser.post(f'/api/workspaces/{wid}/designer/deliver', json={'spec_hash': spec_hash, 'request_id': 'd1'})
            assert delivered.status_code == 200 and delivered.json()['deliver']['clicked'] is True, delivered.text
            live = await browser.post(f'/api/workspaces/{wid}/designer/live/start', json={'request_id': 's1', 'origins': []})
            assert live.status_code == 200 and live.json()['configured'] is True, live.text
            assert (await browser.get(f'/api/workspaces/{wid}/designer/live')).json()['status'] in ('waiting', 'starting')
            stopped = await browser.post(f'/api/workspaces/{wid}/designer/live/stop', json={'request_id': 'st1'})
            assert stopped.status_code == 200, stopped.text
            # the Quality tab's start is the client's own re-run, and passes the same owner's check
            again = await browser.post(f'/api/workspaces/{wid}/quality/evaluations', json={'request_id': 'r1'})
            assert again.status_code == 202, again.text
    run_async(scenario())


@pytest.mark.postgres
def test_the_tools_offered_to_a_customers_designer_run_are_pinned(brain_api_db, brain_client, tmp_path, monkeypatch):
    """The exact tool list a customer's designer run gets, in Work mode (I4: scope exposes tools); any addition fails this test,
    and no staff-only or operator tool is among them."""
    settings, client, products = _prepare(monkeypatch, brain_api_db, brain_client, tmp_path)
    model = CensusTransport('anthropic', [Text('Hello')])
    async def scenario():
        async with journey(settings, client, products, model) as run:
            browser = await run.browser(NEWCOMER)
            wid = await run.workspace(browser)
            await run.turn(browser, wid, 'first')
            offered = run.offered()
            # p12 (the default since 2026-11-19) offers two more: the project tree's two reads of the customer's own workspace
            # (tools.read); a p11 process offers neither. try_draft is staff's only, so a customer is not offered it at all
            # (wiring.STAFF_ONLY_TOOLS; tests/hosts/test_draft_trial_journey.py)
            from brain import tool_text
            expected = sorted((*CUSTOMER_DESIGNER_TOOLS, 'project_list', 'project_read')
                              if tool_text.PROMPT in tool_text.P12_SURFACE else CUSTOMER_DESIGNER_TOOLS)
            if tool_text.PROMPT == 'p13':
                # Home's two reads are Home's, and the duplicates are not offered
                held = {'list_my_agents', 'read_inbox_summary', 'todo_write', 'run_agent_test'}
                expected = [name for name in expected if name not in held]
            if tool_text.PROMPT in tool_text.P13_SURFACE:
                expected = [*expected, 'update_checklist']   # The designer's optional checklist, a read that writes nothing
                # The lookup of ready connections (agentogami/connections.py `find`): it reads the engine's own reviewed data
                # files by a search word, at most five entries; it reads nothing of a workspace or a credential and writes nothing
                expected = [*expected, 'find_connection']
            expected = sorted(wire_name(name) for name in expected)   # The request body holds the wire form of a dotted name
            assert offered == expected, sorted(set(offered) ^ set(expected))
            assert not set(offered) & {wire_name(name) for name in STAFF_ONLY_TOOLS}
    run_async(scenario())


@pytest.mark.postgres
def test_another_accounts_person_is_refused_at_every_step_and_writes_nothing(brain_api_db, brain_client, tmp_path, monkeypatch):
    """A second sign-up is another account: every step of the first person's workspace answers as if it does not exist, and no row
    is written by trying (the owner's approval included)."""
    settings, client, products = _prepare(monkeypatch, brain_api_db, brain_client, tmp_path)
    shared = {'email': NEWCOMER}
    model = CensusTransport('anthropic', _design_script(shared, products, settings) + [Text('spare')] * 4)
    async def scenario():
        async with journey(settings, client, products, model) as run:
            owner = await run.browser(NEWCOMER)
            wid = shared['wid'] = await run.workspace(owner)
            shared['actor'] = await run.principal(NEWCOMER)
            await run.turn(owner, wid, 'needs')
            await run.turn(owner, wid, 'design')
            await run.turn(owner, wid, 'build')
            [card] = [item for item in (await owner.get('/api/approvals')).json() if item['tool'] == 'brain.build_agent']

            stranger = await run.browser(STRANGER)
            before = await run.snapshot()
            attacks = [
                ('post', f'/api/sessions/brain:{wid}/runs', {'input': WORDS, 'request_key': 'x'}),
                ('put', f'/api/workspaces/{wid}/sessions/brain:{wid}/mode', {'selected_mode': 'work'}),
                ('put', f'/api/workspaces/{wid}/composition/profile', {'profile': 'act', 'expected_revision': 1}),
                ('post', f'/api/workspaces/{wid}/agent/runs', {'input': 'x', 'request_key': 'x'}),
                ('post', f'/api/workspaces/{wid}/quality/evaluations', {'request_id': 'x'}),
                ('get', f'/api/workspaces/{wid}/designer/review', None),
                ('post', f'/api/workspaces/{wid}/designer/review/approval', {'spec_hash': 'x' * 64, 'decision': 'confirm', 'request_id': 'x'}),
                ('post', f'/api/workspaces/{wid}/designer/deliver', {'spec_hash': 'x' * 64, 'request_id': 'x'}),
                ('get', f'/api/workspaces/{wid}/designer/live', None),
                ('post', f'/api/workspaces/{wid}/designer/live/start', {'request_id': 'x', 'origins': []}),
                ('post', f'/api/workspaces/{wid}/designer/live/stop', {'request_id': 'x'}),
                ('post', f"/api/approvals/{card['approval_id']}", {'decision': 'approve', 'revision': card['revision']}),
            ]
            for method, path, body in attacks:
                answer = await stranger.request(method, path, **({} if body is None else {'json': body}))
                assert answer.status_code in (403, 404), (path, answer.status_code, answer.text[:200])
            assert [a for a in (await stranger.get('/api/approvals')).json() if a['approval_id'] == card['approval_id']] == [], \
                'another account does not even see the card'
            assert await run.snapshot() == before, 'a refused call writes nothing'
    run_async(scenario())


@pytest.mark.postgres
def test_the_grant_reaches_no_staff_or_operator_action(brain_api_db, brain_client, tmp_path, monkeypatch):
    """A customer can ask, but: no staff or operator route answers, the admin panel is closed, and a model that calls a staff-only
    tool (never offered to them) is refused and nothing runs."""
    settings, client, products = _prepare(monkeypatch, brain_api_db, brain_client, tmp_path)
    model = CensusTransport('anthropic', [ToolCall('create_task', {'objective': WORDS, 'constraints': [], 'done_criteria': [],
                                                                   'limits': {'spend': 1, 'max_runs': 1}, 'scope': []}),
                                          ToolCall('run_code', {'task': 'task_x', 'code': 'print(1)'}),
                                          ToolCall('test_connection', {'ref': 'db'}), Text('Ok')])
    async def scenario():
        async with journey(settings, client, products, model) as run:
            browser = await run.browser(NEWCOMER)
            wid = await run.workspace(browser)
            run_id = await run.turn(browser, wid, 'staffish')
            results = run.tool_results()
            assert len(results) == 3 and all('not available in this run' in result or 'refused' in result for result in results), results
            async with run.host.engine.connect() as conn:
                tried = (await conn.execute(select(tables.operations.c.tool, tables.operations.c.status).where(
                    tables.operations.c.run_id == run_id))).all()
            assert not [row for row in tried if str(row.status) in ('succeeded',) and row.tool in STAFF_ONLY_TOOLS], tried
            for path, ok in (('/api/admin/people', (403, 404)), ('/api/admin/overview', (403, 404)),
                             ('/api/conversations', (403, 404)), ('/api/tasks', (200,))):
                answer = await browser.get(path)
                assert answer.status_code in ok, (path, answer.status_code)
            assert (await browser.get('/api/tasks')).json()['tasks'] == [], 'tasks stay out of a customer\'s reach'
            current = await run.kernel.composer._authority.current(settings.client_id, *(2 * (invite_account(NEWCOMER),)))
            assert current.client_staff is False and 'operator' not in current.principal.scopes and not current.roles & {'operator'}
    run_async(scenario())


@pytest.mark.postgres
def test_a_removed_invite_loses_everything_at_the_next_check_and_a_started_self_test_is_fenced(brain_api_db, brain_client, tmp_path, monkeypatch):
    """The admin removes the person: the very next request is refused, the workspace's run fails closed at its next check, and a
    self-test admitted while they held authority stops with no case run, at its next check (the existing fence)."""
    settings, client, products = _prepare(monkeypatch, brain_api_db, brain_client, tmp_path)
    shared = {'email': NEWCOMER}
    model = CensusTransport('anthropic', _design_script(shared, products, settings) + [Text('After')] * 2)
    target = CensusTransport('anthropic', [Text('Should never run')])
    async def scenario():
        async with journey(settings, client, products, model) as run:
            browser = await run.browser(NEWCOMER)
            wid = shared['wid'] = await run.workspace(browser)
            shared['actor'] = await run.principal(NEWCOMER)
            shared['kernel'] = run.kernel
            for key in ('needs', 'design', 'build'):
                await run.turn(browser, wid, key)
            await run.approve_build(browser)
            for key in ('stage-set', 'publish-set', 'stage-world', 'publish-world', 'self-test'):
                await run.turn(browser, wid, key)
            boss = await run.browser(BOSS['email'])
            removed = await boss.delete(f'/api/admin/people/{person_id(NEWCOMER)}')
            assert removed.status_code in (200, 204), removed.text
            for method, path, body in (('get', '/api/approvals', None),
                                       ('post', f'/api/sessions/brain:{wid}/runs', {'input': WORDS, 'request_key': 'k'}),
                                       ('post', f'/api/workspaces/{wid}/quality/evaluations', {'request_id': 'r2'})):
                answer = await browser.request(method, path, **({} if body is None else {'json': body}))
                assert answer.status_code == 401, (path, answer.status_code, answer.text[:160])
            hook = run.kernel.runtime._evaluation_scan
            async with httpx.AsyncClient(transport=target) as http:
                hook.http_client = http
                await hook.scan()
                await hook.idle()
            assert target.requests == [], 'no case runs after the person is gone'
            [job] = await _jobs(run.kernel, wid)
            report = await _report(run.kernel, job)
            assert report is None or report.phase == 'incomplete', report
    run_async(scenario())


@pytest.mark.postgres
def test_a_run_started_before_the_removal_is_fenced_when_it_acts(brain_api_db, brain_client, tmp_path, monkeypatch):
    """The designer turn was admitted while the person held authority; the admin removes them before it runs. The notes write is
    refused at its current-authority check and nothing is recorded (the notes fence, hosts/brain_notes.py)."""
    settings, client, products = _prepare(monkeypatch, brain_api_db, brain_client, tmp_path)
    model = CensusTransport('anthropic', [ToolCall('record_needs', {'statements': WORDS}), Text('Done')])
    async def scenario():
        async with journey(settings, client, products, model) as run:
            browser = await run.browser(NEWCOMER)
            wid = await run.workspace(browser)
            started = await browser.post(f'/api/sessions/brain:{wid}/runs', json={'input': WORDS, 'request_key': 'k'})
            assert started.status_code == 202, started.text
            boss = await run.browser(BOSS['email'])
            assert (await boss.delete(f'/api/admin/people/{person_id(NEWCOMER)}')).status_code in (200, 204)
            with pytest.raises(VolatileStateFailed):      # the run's per-turn notes fail closed at the next model request (the fence)
                await run.execute()
            assert model.requests == [], 'no request was sent for a person who is gone'
    run_async(scenario())


@pytest.mark.postgres
def test_my_agent_should_read_my_orders_is_told_plainly_and_opens_no_card(brain_api_db, brain_client, tmp_path, monkeypatch):
    """F1: a customer cannot save a credential, so asking for a connection or a connector ends with a no-effect sentence the brain can
    repeat, and the per-turn context says it before the brain tries. No card is written and no connector is drafted."""
    settings, client, products = _prepare(monkeypatch, brain_api_db, brain_client, tmp_path)
    need = {'ref': 'orders_db', 'service': 'Orders database', 'kind': 'http', 'scope': 'read orders'}
    connector = {'name': 'orders', 'source': 'curl', 'text': 'curl https://shop.example.com/api/orders'}
    model = CensusTransport('anthropic', [ToolCall('record_connection_need', need), ToolCall('propose_connector', connector), Text('Told them')])
    async def scenario():
        async with journey(settings, client, products, model) as run:
            browser = await run.browser(NEWCOMER)
            wid = await run.workspace(browser)
            principal = await run.principal(NEWCOMER)
            await run.turn(browser, wid, 'orders', 'my agent should read my orders')
            results = run.tool_results()
            assert len(results) == 2 and all('Connections are not open for this account yet' in result for result in results), results
            store = products.owned(principal, wid)
            assert 'credential_required' not in ' '.join(results)
            try:
                note = store.read_file(wid, 'connections.md')
            except (WorkspaceError, OSError):
                note = ''
            assert 'orders_db' not in note, note
            assert 'this account cannot connect to X yet' in model.requests[0].body.decode(), 'the rule reaches the brain before it tries'
            assert (await browser.get('/api/credentials')).status_code in (403, 404), 'the credential routes stay closed'
    run_async(scenario())


@pytest.mark.postgres
def test_a_person_who_may_connect_gets_the_card_and_the_same_prompt_as_before(brain_api_db, brain_client, tmp_path, monkeypatch):
    """F1's other half: `credentials.write` keeps today's behaviour, and the closing sentence never reaches that person's request."""
    settings, client, products = _prepare(monkeypatch, brain_api_db, brain_client, tmp_path)
    def grant(deploy):
        deploy['identity']['tokens'][0].update(scopes=['tools.read', 'workspace.notes', 'workspace.propose', 'workspace.build', 'credentials.write'])
    edit_yaml(brain_client / 'deploy/dev.yaml', grant)
    client = load_client(brain_client, 'dev')
    need = {'ref': 'orders_db', 'service': 'Orders database', 'kind': 'http', 'scope': 'read orders'}
    model = CensusTransport('anthropic', [ToolCall('record_connection_need', need), Text('Card opened')])
    async def scenario():
        async with journey(settings, client, products, model) as run:
            headers = {'Authorization': 'Bearer ' + TOKENS['alice']}
            api = httpx.AsyncClient(transport=httpx.ASGITransport(app=run.app), base_url=ORIGIN, headers=headers)
            wid = (await api.post('/api/workspaces', json={})).json()['workspace_id']
            assert (await api.put(f'/api/workspaces/{wid}/sessions/brain:{wid}/mode', json={'selected_mode': 'work'})).status_code == 200
            started = await api.post(f'/api/sessions/brain:{wid}/runs', json={'input': 'my agent should read my orders', 'request_key': 'k'})
            assert started.status_code == 202, started.text
            await run.execute()
            assert any('credential_required' in result for result in run.tool_results()), run.tool_results()
            assert 'this account cannot connect' not in model.requests[0].body.decode()
            await api.aclose()
    run_async(scenario())


@pytest.mark.postgres
def test_a_customers_named_query_is_a_plain_refusal_not_an_unknown_write(brain_api_db, brain_client, tmp_path, monkeypatch):
    """F9: the credential service answers NotFound to a person with no credential authority; the tool says connections are closed and
    the write is a known no-effect, never an uncertain outcome that only an operator could clear."""
    settings, client, products = _prepare(monkeypatch, brain_api_db, brain_client, tmp_path)
    query = {'credential': 'orders', 'name': 'order_totals', 'sql': 'SELECT 1 AS one'}
    model = CensusTransport('anthropic', [ToolCall('propose_named_query', query), Text('Told them')])
    async def scenario():
        async with journey(settings, client, products, model) as run:
            browser = await run.browser(NEWCOMER)
            wid = await run.workspace(browser)
            run_id = await run.turn(browser, wid, 'query')
            [result] = run.tool_results()
            assert 'Connections are not open for this account yet' in result, result
            async with run.host.engine.connect() as conn:
                statuses = (await conn.execute(select(tables.operations.c.status).where(tables.operations.c.run_id == run_id))).scalars().all()
            assert statuses and not [status for status in statuses if status in ('unknown', 'uncertain', 'needs_reconciliation')], statuses
    run_async(scenario())


@pytest.mark.postgres
def test_a_customers_custom_tool_is_refused_before_anything_is_saved(brain_api_db, brain_client, tmp_path, monkeypatch):
    """F10: a custom tool's tests need test_scaffold on a create_task sandbox task, which a customer has neither of, so it is refused
    with a sentence the brain can repeat, the per-turn line names it, and no version file is written."""
    settings, client, products = _prepare(monkeypatch, brain_api_db, brain_client, tmp_path)
    manifest = {'name': 'lookup_order', 'version': 1, 'purpose': 'The status of one order', 'side_effects': False, 'secret_refs': [],
                'egress': [], 'dependencies': [], 'reads': [], 'writes': [], 'traces_to': []}
    tool = {'name': 'lookup_order', 'code': 'def lookup_order(order_id: int) -> dict:\n    return {"id": order_id}\n',
            'tests': 'def test_it():\n    assert lookup_order(1)["id"] == 1\n', 'manifest': json.dumps(manifest)}
    model = CensusTransport('anthropic', [ToolCall('propose_domain_tool', tool), Text('Told them')])
    async def scenario():
        async with journey(settings, client, products, model) as run:
            browser = await run.browser(NEWCOMER)
            wid = await run.workspace(browser)
            principal = await run.principal(NEWCOMER)
            await run.turn(browser, wid, 'tool')
            [result] = run.tool_results()
            assert 'Custom tools are not open for this account yet' in result, result
            assert 'do not call propose_domain_tool' in model.requests[0].body.decode()
            assert not [event for event in products.owned(principal, wid)._events(wid) if 'scaffold' in str(event.get('type'))]
    run_async(scenario())


@pytest.mark.postgres
def test_a_self_test_stopped_by_todays_spending_limit_says_so_and_when_it_resets(brain_api_db, brain_client, tmp_path, monkeypatch):
    """F11, with a real cap: the operator's day cap is lowered after the self-test is admitted, so the brake refuses its cases. The
    person is told it was today's limit and when it resets, not to run it again today."""
    settings, client, products = _prepare(monkeypatch, brain_api_db, brain_client, tmp_path)
    shared = {'email': NEWCOMER}
    model = CensusTransport('anthropic', _design_script(shared, products, settings))
    target = CensusTransport('anthropic', [Text('Should never run')] * 4)
    async def scenario():
        async with journey(settings, client, products, model) as run:
            browser = await run.browser(NEWCOMER)
            wid = shared['wid'] = await run.workspace(browser)
            shared['actor'] = await run.principal(NEWCOMER)
            shared['kernel'] = run.kernel
            for key in ('needs', 'design', 'build'):
                await run.turn(browser, wid, key)
            await run.approve_build(browser)
            for key in ('stage-set', 'publish-set', 'stage-world', 'publish-world', 'self-test'):
                await run.turn(browser, wid, key)
            boss = await run.browser(BOSS['email'])
            shown = (await boss.get('/api/admin/budget-caps')).json()
            saved = await boss.put('/api/admin/budget-caps', json={**{name: shown[name] for name in (
                'platform_day', 'paid_day', 'paid_accounts', 'revision')}, 'trial_day': 1})
            assert saved.status_code == 200, saved.text
            await run.drive(wid, target, until_report=True)
            assert target.requests == [], 'the brake refused every case before a model request'
            async with run.host.engine.connect() as conn:
                stops = (await conn.execute(select(tables.runs.c.limit_reason).where(tables.runs.c.status == 'limit_reached'))).scalars().all()
            assert stops and set(stops) == {'budget'}, stops
            # Studio's read of why the turn stopped: this person's day row is used up, it renews at midnight UTC, and on a server
            # with no billing provider only the operator lifts it before then. Another person's read shows their own day, not hers.
            answer = await browser.get('/api/account/day-limit')
            assert answer.status_code == 200, answer.text
            day = answer.json()
            assert (day['used_up'], day['lifted_by']) == (True, 'operator') and day['renews_at'].endswith('T00:00:00+00:00'), day
            assert (await boss.get('/api/account/day-limit')).json()['used_up'] is False
            review = (await browser.get(f'/api/workspaces/{wid}/designer/review')).json()
            # The self-test is a report beside the steps, never a condition. The day limit is said on its own phase, and
            # the review card no longer holds blockers or closes Go live for it.
            assert review['blockers'] == [], review['blockers']
            reasons = {item['phase']: item['reasons'] for item in review['phases']}
            assert reasons['self_test'] == [DAY_LIMIT_REASON], reasons['self_test']
            assert review['deliver']['available'] and review['can_approve'], review
            assert 'run the self-test again.' not in json.dumps(review)
    run_async(scenario())


def test_the_day_limit_reason_has_its_own_fact_for_the_designer():
    assert phase_fact(DAY_LIMIT_REASON) == "self-test not finished: today's spending limit was reached, and it resets at midnight UTC"


def test_customer_scopes_add_the_journey_set_only_to_a_grant_that_builds():
    assert set(customer_scopes(GRANT['scopes'])) == CUSTOMER_SCOPES
    assert customer_scopes(('tools.read',)) == ('tools.read',), 'a read-only grant stays read-only'
    assert customer_scopes(GRANT['scopes']).count('workspace.notes') == 1
