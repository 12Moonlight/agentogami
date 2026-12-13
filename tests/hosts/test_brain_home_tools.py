"""BF.2: the brain's home reads and the Home status block (brain-first-studio §3.2, §4 BF.2; draft).

A scripted model drives the packaged brain through the real kernel and dispatch: a Home run reads the person's agents, Inbox
and quality, never another person's, and no other tool of the brain can act from a Home turn. Real Postgres, no live call.
"""
from __future__ import annotations

import json

import pytest
from clients.brain.test_asgi_brain import brain_api_db, brain_client, _headers  # noqa: F401
from test_api import no_network  # noqa: F401
from test_home_conversation import count, drive, home_api, person
from sqlalchemy import func, select

from agentogami.hosts.brain_home import AGENTS_PAGE, HOME_ONLY, NOT_YOURS, OWN_ONLY
from agentogami.hosts.home_conversation import home_session_id
from agentogami.hosts.product import principal_binding
from agentogami.kernel.gateway.tool_names import wire_name
from agentogami.kernel.state import tables
from agentogami.testing.census.models import Text, ToolCall
from agentogami.testing.db import run_async

pytestmark = pytest.mark.postgres

PLANTED = 'Planted Agent Zeta'
HOME_TOOLS = {'list_my_agents', 'read_inbox_summary', 'read_agent_quality', 'offer_actions'}   # The hand-off card is a Home read
RESEARCH_READS = {'research_search', 'research_read', 'research_compare', 'research_what_is_built'}


def shown(body, name=None):
    """Every tool result in one request body, in order: (tool name, text, is_error)."""
    names, found = {}, []
    for message in json.loads(body)['messages']:
        for block in message.get('content', []):
            if not isinstance(block, dict):
                continue
            if block.get('type') == 'tool_use':
                names[block['id']] = block['name']
            elif block.get('type') == 'tool_result':
                content = block.get('content')
                text = content if isinstance(content, str) else ''.join(
                    part.get('text', '') for part in content or [] if isinstance(part, dict))
                found.append((names.get(block['tool_use_id']), _unwrapped(text), bool(block.get('is_error'))))
    return [item for item in found if name is None or item[0] == name]


def _unwrapped(text):
    """An untrusted tool's result without the kernel's data fence (`<untrusted_tool_result ...>`)."""
    if text.startswith('<untrusted_tool_result'):
        return text.split('\n\n', 1)[1].rsplit('\n</untrusted_tool_result>', 1)[0]
    return text


def results(model, name=None):
    return shown(model.requests[-1].body, name)


async def home_run(api, kernel, who='alice', key='k', text='how are my agents?'):
    started = await api.post('/api/home/runs', headers=_headers(who), json={'input': text, 'request_key': key})
    assert started.status_code == 202, started.text
    await drive(kernel)
    return started.json()['run_id']


def name_agent(products, who, wid, name):
    products.owned(who, wid).set_agent_name(wid, name=name, principal=principal_binding(who))


async def next_page(sent):
    """A reply made when its request arrives: list the page after the one the last call returned."""
    [*_, (_, text, _)] = shown(sent.body, 'list_my_agents')
    return ToolCall('list_my_agents', {'after': json.loads(text)['next']})


def test_t_bf2c_list_my_agents_matches_home_and_pages_at_30(brain_api_db, brain_client, tmp_path):
    script = [ToolCall('list_my_agents', {}), next_page, Text('You have 31 agents.')]

    async def scenario():
        async with home_api(brain_api_db, brain_client, tmp_path, script) as (api, kernel, products, model, s):
            alice = person(s.client_id)
            wids = [products.create(alice) for _ in range(AGENTS_PAGE + 1)]
            name_agent(products, alice, wids[0], PLANTED)
            await home_run(api, kernel)
            first, second = (json.loads(text) for _, text, _ in results(model, 'list_my_agents'))
            home = {agent['workspace_id']: agent for agent in (await api.get('/api/home', headers=_headers())).json()['agents']}
            assert first['total'] == AGENTS_PAGE + 1 and len(first['agents']) == AGENTS_PAGE and first['next']
            assert len(second['agents']) == 1 and second['next'] is None
            listed = first['agents'] + second['agents']
            assert [agent['workspace_id'] for agent in listed] == list(home) and set(home) == set(wids)
            for agent in listed:
                assert (agent['name'], agent['status'], agent['committed_version']) == (
                    home[agent['workspace_id']]['name'], home[agent['workspace_id']]['status'],
                    home[agent['workspace_id']]['version'])
            assert PLANTED in {agent['name'] for agent in listed} and first['untrusted'] is True
    run_async(scenario())


def test_t_bf2a_a_foreign_agents_quality_is_refused_like_a_missing_one_and_recorded(brain_api_db, brain_client, tmp_path):
    """Attack (cross-tenant): B (same tenant) and C (another tenant, Alice's subject id) name Alice's agent."""
    def script(wid):
        return [ToolCall('read_agent_quality', {'workspace_id': wid}), ToolCall('read_agent_quality', {'workspace_id': 'ws_000000000000'}),
                Text('I cannot see that agent.')]

    async def scenario():
        holder = {}

        async def call(n):
            async def reply(sent):
                return script(holder['wid'])[n]
            return reply
        replies = [await call(n) for n in range(3)] * 2

        async def own(sent):   # the control: Alice reads her own agent, and her Inbox, from her Home
            return ToolCall('read_agent_quality', {'workspace_id': holder['wid']}, also=(('read_inbox_summary', {}),))
        replies += [own, Text('Here is what I found.')]
        async with home_api(brain_api_db, brain_client, tmp_path, replies) as (api, kernel, products, model, s):
            alice = person(s.client_id)
            holder['wid'] = wid = products.create(alice)
            name_agent(products, alice, wid, PLANTED)
            for who in ('bob', 'carol'):
                run_id = await home_run(api, kernel, who=who, key=f'cross-{who}')
                foreign, missing = results(model, 'read_agent_quality')
                assert json.loads(foreign[1])['error'] == json.loads(missing[1])['error'] == NOT_YOURS, who
                assert json.loads(foreign[1]) == {'ok': False, 'error': NOT_YOURS}, who
                body = model.requests[-1].body.decode()
                assert PLANTED not in body and wid not in foreign[1], 'nothing of Alice reaches the tool result'
                events = tables.outbox_events
                async with kernel.host.engine.connect() as conn:
                    audited = (await conn.execute(select(events.c.payload).where(events.c.run_id == run_id,
                        events.c.type == 'tool.audited'))).scalars().all()
                refused = [p for p in audited if p.get('tool') == 'read_agent_quality']
                assert len(refused) == 2 and {p.get('outcome') for p in refused} == {'no_effect_failure'}, audited
            await home_run(api, kernel, who='alice', key='own')
            [*_, (_, quality, _)] = results(model, 'read_agent_quality')
            [(_, inbox, _)] = results(model, 'read_inbox_summary')
            facts, waiting = json.loads(quality), json.loads(inbox)
            assert (facts['workspace_id'], facts['agent_name'], facts['latest_self_test']) == (wid, PLANTED, None)
            assert waiting == {'items': [], 'approvals': 0, 'questions': 0, 'weekly_alerts': 0, 'more': 0, 'untrusted': True}
    run_async(scenario())


def test_t_bf2d_the_home_block_holds_counts_only(brain_api_db, brain_client, tmp_path):
    async def scenario():
        async with home_api(brain_api_db, brain_client, tmp_path, [Text('Two agents.'), Text('Hi.')]) as (
                api, kernel, products, model, s):
            alice = person(s.client_id)
            for wid in (products.create(alice), products.create(alice)):
                name_agent(products, alice, wid, PLANTED)
            await home_run(api, kernel)
            body = model.requests[-1].body.decode()
            assert '## Workspace home' in body and 'Agents: 2 (drafts 2, being built 0, built and not live 0, live 0, needing the client 0, unavailable 0)' in body
            assert 'Inbox: 0 approvals and 0 questions waiting.' in body
            assert PLANTED not in body, 'no agent name on the status block (nor anywhere, with no tool called)'
            assert '## Design phases' not in body and '## Platform facts' not in body and '## Workspace records' not in body
            assert '## Next move' not in body, 'Home gets its counts and no move'
            # a design conversation never gets the home block
            wid = products.list(alice)[0]['workspace_id']
            started = await api.post(f'/api/sessions/brain:{wid}/runs', headers=_headers(), json={'input': 'hi', 'request_key': 'd'})
            assert started.status_code == 202, started.text
            await drive(kernel)
            assert '## Workspace home' not in model.requests[-1].body.decode()
            from brain import tool_text
            if tool_text.PROMPT not in tool_text.P12_SURFACE:   # the Next move block is p12's alone (RF-23); its home move is checked in the twin below
                assert 'Not now:' not in body and 'Not now:' not in model.requests[-1].body.decode(), 'RF-23: p11 has no Next line'
    run_async(scenario())



def test_the_home_count_follows_drafts_created_between_two_turns_of_one_conversation(brain_api_db, brain_client, tmp_path):
    """Quick win 10 (UI review 2026-11-29): the home brain said "0 agents" while draft agents were listed below it. The count reads the
    same projection as the page (`home_agents`: every workspace of the person, a draft included) and is read again on every turn, so
    an agent made after an earlier "0 agents" answer shows in the next turn of the same conversation, as the section that replaces it.
    Slice 7: the parts in brackets name every status and add up to the total, so two drafts never read as "live 0, being built
    0, needing the client 0" and nothing else."""
    async def scenario():
        async with home_api(brain_api_db, brain_client, tmp_path, [Text('None yet.'), Text('Now two.')]) as (
                api, kernel, products, model, s):
            alice = person(s.client_id)
            await home_run(api, kernel, key='c-1', text='how many agents do I have?')
            assert 'Agents: 0 (drafts 0, being built 0, built and not live 0, live 0, needing the client 0, unavailable 0)' in model.requests[-1].body.decode()
            for _ in range(2):
                products.create(alice)    # two drafts: no spec, no build, no go-live
            await home_run(api, kernel, key='c-2', text='and now?')
            body = model.requests[-1].body.decode()
            assert 'Agents: 2 (drafts 2, being built 0, built and not live 0, live 0, needing the client 0, unavailable 0)' in body
            # the earlier statement stays in the history, but the new one is marked as replacing it and is the last the model reads
            assert body.rindex('Agents: 2 (') > body.rindex('Agents: 0 (')
            assert '(This replaces the earlier statement of this section.)' in body.split('Agents: 0 (')[1]
    run_async(scenario())


def _texts(body) -> str:
    """Every text the request sends the model (its system prompt and each message's text parts), joined, decoded from the JSON."""
    sent = json.loads(body)
    system = sent.get('system') or ''
    parts = [system] if isinstance(system, str) else [block.get('text', '') for block in system if isinstance(block, dict)]
    for message in sent['messages']:
        content = message.get('content')
        parts.extend([content] if isinstance(content, str) else
                     [block.get('text', '') for block in content or [] if isinstance(block, dict)])
    return '\n'.join(parts)


SERVED = 'Go live on this server: chat page and API.'
NOT_SERVED = 'Go live on this server: not available yet (agents are not served here).'


@pytest.mark.parametrize('serves', [True, False], ids=['serves-agents', 'serves-none'])
def test_the_home_brain_is_told_what_going_live_on_this_server_offers(brain_api_db, brain_client, tmp_path, monkeypatch, serves):
    """Home's brain turned down a normal brief (a customer chat that reads the PDF a visitor uploads) because it could not verify the
    chat takes a visitor's document: the designer's facts said so, Home's said nothing. Home is now told the same Go live fact the
    designer reads, from the same text, as data: on a server that serves agents, the chat page and API and the documents a
    visitor may attach; on one that does not, that going live is not available here. The fact is its own section, stated once in
    the conversation: a later turn whose counts changed states the counts again, not the fact."""
    from agentogami.hosts.golive import GOLIVE_VAR
    from brain.phases import GO_LIVE_DOORS
    if serves:
        monkeypatch.setenv(GOLIVE_VAR, str(tmp_path / 'golive'))
    else:
        monkeypatch.delenv(GOLIVE_VAR, raising=False)

    async def scenario():
        async with home_api(brain_api_db, brain_client, tmp_path, [Text('Hello.'), Text('Now one.')]) as (
                api, kernel, products, model, s):
            await home_run(api, kernel, key='g-1', text='Can visitors of a customer chat upload a PDF?')
            first = _texts(model.requests[-1].body)
            if serves:
                assert SERVED + GO_LIVE_DOORS in first
                assert "take a visitor's documents (PDF, Word or text)" in first
                assert NOT_SERVED not in first
            else:
                assert NOT_SERVED in first
                assert SERVED not in first and "visitor's documents" not in first
            products.create(person(s.client_id))   # the counts change between the two turns
            await home_run(api, kernel, key='g-2', text='and now?')
            second = _texts(model.requests[-1].body)
            assert second.count('Agents: ') == 2, 'the counts are stated again'
            assert second.count(SERVED if serves else NOT_SERVED) == 1, 'the Go live fact is stated once, not with the counts'
    run_async(scenario())


QUESTION = {'questions': [{'question': 'Which agent do you mean?', 'choices': None, 'multi_select': False}]}


def test_a_home_question_stays_at_home_and_never_reaches_the_inbox(brain_api_db, brain_client, tmp_path):
    """Review fix 1 (ratchet; brain-first-studio §3.1, §3.2): a Home turn that ends in the kernel's terminal question
    (`final_result`, offered every turn) is the Home transcript's own question part, answered in the Home composer. It is
    never an Inbox question: `/api/inbox` (and its badge count), the `## Workspace home` count and `read_inbox_summary` all
    leave it out, since a `home:` session cannot be continued by name (404) and the Inbox reply could never land."""
    script = [ToolCall('final_result', QUESTION), ToolCall('read_inbox_summary', {}), Text('Nothing waits for you.')]

    async def scenario():
        async with home_api(brain_api_db, brain_client, tmp_path, script) as (api, kernel, products, model, s):
            run_id = await home_run(api, kernel, key='ask', text='how is my agent doing?')
            done = (await api.get(f'/api/runs/{run_id}', headers=_headers())).json()
            assert done['status'] == 'completed' and done['output'] == QUESTION, done
            saved = (await api.get('/api/home/transcript', headers=_headers())).json()
            asked = [p for m in saved['messages'] for p in m['parts'] if p['kind'] == 'question']
            assert [p['questions'] for p in asked] == [QUESTION['questions']], 'the question is shown at Home'
            for query in ('', '?checks=true'):
                inbox = (await api.get(f'/api/inbox{query}', headers=_headers())).json()
                assert inbox['questions'] == [] and inbox['count'] == 0, inbox
            await home_run(api, kernel, key='next', text='anything waiting for me?')
            body = model.requests[-1].body.decode()
            assert 'Inbox: 0 approvals and 0 questions waiting.' in body
            [(_, text, _)] = results(model, 'read_inbox_summary')
            summary = json.loads(text)
            assert (summary['items'], summary['questions'], summary['more']) == ([], 0, 0), summary
    run_async(scenario())


def test_t_bf2e_in_a_design_conversation_quality_reads_only_its_own_agent(brain_api_db, brain_client, tmp_path):
    async def scenario():
        holder = {}

        async def other(sent):
            return ToolCall('read_agent_quality', {'workspace_id': holder['other']})
        script = [other, ToolCall('read_agent_quality', {}), Text('Read.')]
        async with home_api(brain_api_db, brain_client, tmp_path, script) as (api, kernel, products, model, s):
            alice = person(s.client_id)
            own, holder['other'] = products.create(alice), products.create(alice)
            started = await api.post(f'/api/sessions/brain:{own}/runs', headers=_headers(),
                                     json={'input': 'how did it do?', 'request_key': 'q'})
            assert started.status_code == 202, started.text
            await drive(kernel)
            refused, read = results(model, "read_agent_quality")
            assert json.loads(refused[1]) == {'ok': False, 'error': OWN_ONLY}
            facts = json.loads(read[1])
            assert facts['workspace_id'] == own and facts['committed_build'] is False and facts['latest_self_test'] is None
            assert facts['new_self_test'] == {'admitted': False, 'why_not': 'the agent has no build yet'}
    run_async(scenario())


def test_in_a_design_conversation_the_person_wide_reads_are_refused(brain_api_db, brain_client, tmp_path):
    """Review fix 3 (attack; brain-first-studio §3.2): `list_my_agents` and `read_inbox_summary` read all of the
    person's workspaces. From a design conversation (`brain:<A>`, whose transcript is erased with A alone) both refuse with one
    fixed text, like `read_agent_quality`'s OWN_ONLY, and nothing of the person's other agent reaches the tool result."""
    script = [ToolCall('list_my_agents', {}), ToolCall('read_inbox_summary', {}), Text('I read only this agent here.')]

    async def scenario():
        async with home_api(brain_api_db, brain_client, tmp_path, script) as (api, kernel, products, model, s):
            alice = person(s.client_id)
            own, other = products.create(alice), products.create(alice)
            name_agent(products, alice, other, PLANTED)
            started = await api.post(f'/api/sessions/brain:{own}/runs', headers=_headers(),
                                     json={'input': 'what about my other agents?', 'request_key': 'wide'})
            assert started.status_code == 202, started.text
            await drive(kernel)
            [(_, agents, _)] = results(model, 'list_my_agents')
            [(_, inbox, _)] = results(model, 'read_inbox_summary')
            from brain import tool_text
            # At p13 a design conversation is not offered them at all, so dispatch refuses before the tool's own refusal
            refused = ({'error': 'This tool is not available in this run.'} if tool_text.PROMPT == 'p13'
                       else {'ok': False, 'error': HOME_ONLY})
            assert json.loads(agents) == json.loads(inbox) == refused
            body = model.requests[-1].body.decode()
            assert PLANTED not in body and other not in body, 'nothing of the other workspace enters brain:<own>'
            done = (await api.get(f"/api/runs/{started.json()['run_id']}", headers=_headers())).json()
            assert done['status'] == 'completed', done
    run_async(scenario())


def _example(schema, defs):
    """A small value of a JSON schema, so a ratchet call reaches the tool body where it can (best effort)."""
    if '$ref' in schema:
        return _example(defs[schema['$ref'].split('/')[-1]], defs)
    for key in ('anyOf', 'oneOf', 'allOf'):
        if key in schema:
            options = [item for item in schema[key] if item.get('type') != 'null'] or schema[key]
            return _example(options[0], defs)
    if 'const' in schema:
        return schema['const']
    if 'enum' in schema:
        return schema['enum'][0]
    kind = schema.get('type')
    if kind == 'object' or 'properties' in schema:
        return {name: _example(sub, defs) for name, sub in schema.get('properties', {}).items()
                if name in schema.get('required', ())}
    if kind == 'array':
        return [_example(schema.get('items', {}), defs) for _ in range(schema.get('minItems', 0))]
    if kind == 'integer':
        return max(schema.get('minimum', 1), 1)
    if kind == 'number':
        return 1.0
    if kind == 'boolean':
        return False
    pattern = schema.get('pattern', '')
    for shape, value in (('ws_', 'ws_000000000000'), ('sha256:', 'sha256:' + 'a' * 64), ('{64}', 'a' * 64), ('{32}', 'a' * 32)):
        if shape in pattern:
            return value
    return 'x' * max(schema.get('minLength', 1), 1)


@pytest.mark.slow   # one Home run per composed tool (about 70 runs)
def test_t_bf2b_no_tool_of_the_brain_acts_from_a_home_turn(brain_api_db, brain_client, tmp_path):
    """Attack (ratchet): every tool the brain is composed with, but the home reads and the research reads, called from a
    Home run, is refused; no operation, approval, task or workspace row appears and the Home conversation stays free. The list
    comes from compose, so a new tool of any capability is covered without editing this test.

    Found by this test: the quality capability's writes check their workspace only inside their body, so from a run without
    one `propose_cases` admitted an operation, raised, and left the Home run `needs_reconciliation` (the person's Home busy).
    A Home run therefore keeps only `home_conversation.HOME_TOOLS` in its scope."""
    async def scenario():
        async with home_api(brain_api_db, brain_client, tmp_path, [], scopes=(
                'workspace.propose', 'workspace.build', 'workspace.notes', 'workspace.evaluate', 'tasks.read', 'tasks.write',
                'tools.execute', 'credentials.write')) as (api, kernel, products, model, s):
            alice = person(s.client_id)
            wid = products.create(alice)   # an agent exists, so a tool that guessed a workspace would find one
            tools = {spec.name: spec for spec in kernel.root_scope.tools}
            checked = sorted(set(tools) - HOME_TOOLS - RESEARCH_READS)
            assert {'brain.build_agent', 'propose_agent_ops', 'record_needs', 'eval_run', 'propose_cases', 'create_task',
                    'ingest_pages', 'run_code', 'invoke_skill'} <= set(checked), 'the ratchet reads the composed tool list'
            for name in checked:   # one tool per run: a call that failed its run could not hide the others
                schema = tools[name].input_model.model_json_schema()
                model._replies.extend([ToolCall(name, _example(schema, schema.get('$defs', {}))), Text('Nothing changed.')])
            lifecycle, tasks_before = await count(kernel, 'workspace_lifecycle'), await _tasks(kernel)
            run_ids, refused = [], {}
            for name in checked:
                run_ids.append(await home_run(api, kernel, key=f'ratchet-{name}', text=f'use {name}'))
                called, text, error = results(model)[-1]
                assert called == wire_name(name)   # The request body holds the wire form (`brain_build_agent`)
                refused[name] = bool(error or _error_of(text))   # sent back by the SDK, or refused by name
            assert [name for name, ok in refused.items() if not ok] == []
            ops, approvals, runs = tables.operations, tables.approvals, tables.runs
            async with kernel.host.engine.connect() as conn:
                assert (await conn.execute(select(func.count()).select_from(ops).where(ops.c.run_id.in_(run_ids)))).scalar_one() == 0
                assert (await conn.execute(select(func.count()).select_from(approvals).where(
                    approvals.c.run_id.in_(run_ids)))).scalar_one() == 0
                rows = (await conn.execute(select(runs.c.status, runs.c.session_id).where(runs.c.run_id.in_(run_ids)))).all()
            assert {(status, session) for status, session in rows} == {('completed', home_session_id(alice))}
            assert await count(kernel, 'workspace_lifecycle') == lifecycle and await _tasks(kernel) == tasks_before
            assert [row['workspace_id'] for row in products.list(alice)] == [wid]
    run_async(scenario())


def _error_of(text):
    """The refusal named in a tool result (`{"error": ...}`: out of scope, not authorized, or the tool's own refusal), or None."""
    try:
        value = json.loads(text)
    except ValueError:
        return None
    return value.get('error') if isinstance(value, dict) else None


async def _tasks(kernel):
    from agentogami.hosts.task_schema import tasks
    async with kernel.host.engine.connect() as conn:
        return (await conn.execute(select(func.count()).select_from(tasks))).scalar_one()


async def _runs(kernel, run_ids):
    runs = tables.runs
    async with kernel.host.engine.connect() as conn:
        return [dict(row) for row in (await conn.execute(select(runs.c.session_id).where(runs.c.run_id.in_(run_ids)))).mappings()]
