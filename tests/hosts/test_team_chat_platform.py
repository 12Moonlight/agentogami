"""the platform's side: a live team agent's team chat, and a customer agent's public link that only its client turns on.

- The live view: a team (internal) agent on a platform with the gateway is served with a team chat (`team_chat: ready`); its serve
  request carries the gateway's digest and the platform's own page. A customer agent that goes live now has its public chat page and
  widget OFF (`public_link: off`, no link, no snippet) until its owner's click turns them on; the click is recorded with who and when.
- The switch: only the current human workspace owner's own request sets it; another person, a service principal and an internal
  agent are refused, and nothing changes.
- The public door (`/agents/<slug>/...`): an agent whose public link is off is the same 404 as no agent, nothing forwarded.
- The team door (`/api/workspaces/<id>/team-chat/widget/v1/...`): only a signed-in person of the agent's account; the agent is
  called with its gateway secret, the member's opaque name and the platform's own page as the origin, never the Studio token or a
  cookie. Signed out is 401, another account is 404, a customer agent is 404, an agent not yet started for it is 503; nothing reaches
  any agent on a refusal.
"""
from __future__ import annotations

import json
from types import SimpleNamespace

import httpx
import pytest
from developer_harness import PUBLIC, SECRET, Authn, kernel_of, serve_state, write_state
from fastapi import FastAPI
from starlette.exceptions import HTTPException
from tests.hosts.test_golive import Exporter, click, golive_of, requests_of
from tests.hosts.test_golive_deployer import deployer_of, export_zip
from tests.hosts.test_quality_named_risk import principal
from tests.kernel.state.conftest import state_db  # noqa: F401 (fixture)

from agentogami.contracts import Principal, PrincipalKind, Scope
from agentogami.hosts.agent_gateway import AgentGateway, agent_gateway_router, team_chat_router
from agentogami.hosts.delivery_widget import member_subject
from agentogami.hosts.developer_keys import GatewayConfig, slug_for
from agentogami.hosts.golive import GoLive, PublicLinkBody
from agentogami.hosts.golive_spool import ServeRequest
from agentogami.hosts.product import ProductServices
from agentogami.kernel.policy.developer_keys import ensure_address, set_public_chat

pytestmark = pytest.mark.postgres
CONFIG = GatewayConfig(secret=SECRET.encode(), public_url=PUBLIC)
INGRESS = 'agentogami-ingress'
UP = 'http://aklive-aaaaaaaaaaaa-ui:8080'
WIDGET_KEY = 'gl0123456789abcdef012345'
VISITOR = 'wst1.eyJ2IjoxfQ.c2ln'


def live(state_db, tmp_path, *, audience='customer', gateway=CONFIG, actions=None, takes_files=True):
    """Go live, the real deployer serves it, then `actions(golive, alice, wid)` (clicks) and the owner's live view after them.
    `takes_files=False`: the agent's image is older than documents in the chat (its config never names `files`)."""
    products = ProductServices(tmp_path / 'workspaces')
    alice = principal()
    wid = products.create(alice)
    store = products.owned(alice, wid)

    async def go(engine):
        data = export_zip(audience=audience, knowledge=False) if audience == 'internal' else None
        golive = golive_of(tmp_path, products, alice, audience=audience, exporter=Exporter() if data is None else Exporter(data=data))
        golive.kernel, golive.gateway = kernel_of(engine, alice.client_id), gateway
        click(store, wid, alice)
        await golive.after_deliver(alice, wid)
        deployer = deployer_of(tmp_path, provider_label='openrouter', ingress_network=INGRESS)
        deployer.http.takes_files = takes_files
        deployer.heartbeat()
        deployer.tick()
        before = await golive.view(alice, wid)
        done = None if actions is None else await actions(golive, alice, wid)
        after = await golive.view(alice, wid)
        async with engine.connect() as conn:
            from sqlalchemy import text
            rows = [dict(row) for row in (await conn.execute(text(
                'SELECT slug, public_chat, public_chat_by FROM agent_addresses WHERE workspace_id = :w'), {'w': wid})).mappings()]
        sent = [ServeRequest.model_validate(json.loads((tmp_path / 'spool' / 'requests' / 'done' / name).read_text()))
                for name in requests_of(tmp_path, 'done')]
        return before, after, done, rows, sent

    return state_db.run(go)


def turn(on):
    async def action(golive, alice, wid):
        return await golive.set_public_link(alice, wid, PublicLinkBody(request_id='pl-1', on=on))
    return action


# ---- the live view and the switch ---------------------------------------------------------------------------------------


def test_a_customer_agent_that_goes_live_now_has_its_public_link_off_until_its_owner_turns_it_on(state_db, tmp_path):
    before, after, done, rows, sent = live(state_db, tmp_path, actions=turn(True))
    assert (before.status, before.public_chat, before.public_link) == ('live', 'ready', 'off')
    assert (before.chat_url, before.snippet) == (None, None), 'no link and no snippet while it is off'
    assert [request.allowed_origins for request in sent] == [(PUBLIC,)], 'the agent itself is ready: only the platform door is shut'
    [row] = rows
    assert (after.public_link, after.chat_url) == ('on', f'{PUBLIC}/agents/{row["slug"]}/chat') and after.snippet
    assert row['public_chat'] is True and row['public_chat_by'] == 'u1', 'the click is recorded with the person who made it'
    assert done.public_link == 'on', 'the click answers with the view after it'


def test_the_owner_turns_the_public_link_off_again(state_db, tmp_path):
    async def on_then_off(golive, alice, wid):
        await golive.set_public_link(alice, wid, PublicLinkBody(request_id='pl-1', on=True))
        return await golive.set_public_link(alice, wid, PublicLinkBody(request_id='pl-2', on=False))

    _, after, _, rows, _ = live(state_db, tmp_path, actions=on_then_off)
    assert (after.public_link, after.chat_url, after.snippet) == ('off', None, None) and rows[0]['public_chat'] is False


def test_only_the_current_human_owner_can_turn_the_public_link_on(state_db, tmp_path):
    """Invariant 1: the switch is set only by the owner's own request. Another person (of another account or the same one), a
    service principal (a model's or a tool's) and a person the authority no longer knows are each refused, and it stays off."""
    async def attacks(golive, alice, wid):
        refused = {}
        for name, who in (('stranger', principal('mallory', tenant='t9')), ('teammate', principal('bita')),
                          ('service', alice.model_copy(update={'kind': PrincipalKind.SERVICE}))):
            try:
                await golive.set_public_link(who, wid, PublicLinkBody(request_id='pl-' + name, on=True))
                refused[name] = None
            except HTTPException as error:
                refused[name] = error.status_code
        return refused

    _, after, refused, rows, _ = live(state_db, tmp_path, actions=attacks)
    assert refused == {'stranger': 404, 'teammate': 404, 'service': 403}
    assert after.public_link == 'off' and rows[0]['public_chat'] is False and rows[0]['public_chat_by'] is None


def test_a_team_agent_gets_a_team_chat_no_public_link_and_its_switch_is_refused(state_db, tmp_path):
    async def try_switch(golive, alice, wid):
        try:
            await golive.set_public_link(alice, wid, PublicLinkBody(request_id='pl-1', on=True))
        except HTTPException as error:
            return error.status_code
        return None

    before, after, refused, rows, sent = live(state_db, tmp_path, audience='internal', actions=try_switch)
    assert (before.status, before.public_chat, before.team_chat, before.public_link) == ('live', 'internal', 'ready', None)
    assert (before.chat_url, before.snippet) == (None, None)
    [request] = sent
    assert request.gateway_sha256 == CONFIG.gateway_sha256(request.workspace_id) and request.allowed_origins == (PUBLIC,)
    assert refused == 409 and rows == [], 'a team agent has no public link to turn on'


def test_a_team_agent_on_a_server_without_the_platform_gateway_has_no_team_chat(state_db, tmp_path):
    before, _, _, _, sent = live(state_db, tmp_path, audience='internal', gateway=None)
    assert (before.status, before.team_chat) == ('live', 'off')
    assert [request.gateway_sha256 for request in sent] == [None]
    assert (before.uploads, before.uploads_words) == ('off', None), 'no team chat, so nobody can attach a file'
    assert [widget for widget in delivery_widgets(tmp_path)] == [None], 'an internal agent without a team chat has no widget'


def delivery_widgets(tmp_path):
    """The `widget` block of every delivery file the deployer wrote, oldest first."""
    import yaml
    found = sorted((tmp_path / 'home').glob('ws_*/versions/gl-*/project/deploy/dev.delivery.yaml'), key=lambda item: item.stat().st_mtime_ns)
    return [yaml.safe_load(item.read_text()).get('widget') for item in found]


def test_a_team_agents_team_chat_takes_its_members_documents_and_the_live_view_says_so(state_db, tmp_path):
    """A team agent's people attach documents in its team chat, always: the deployer writes `uploads: signed_in` into its team
    widget (only the members the platform names ever hold a session there), and the owner reads it in one plain sentence."""
    from agentogami.hosts.widget_uploads import TEAM_UPLOAD_WORDS
    before, _, _, _, sent = live(state_db, tmp_path, audience='internal')
    assert (before.status, before.team_chat, before.uploads) == ('live', 'ready', 'signed_in')
    assert before.uploads_words == TEAM_UPLOAD_WORDS
    [widget] = delivery_widgets(tmp_path)
    assert (widget['team'], widget['uploads']) == (True, 'signed_in')
    assert [request.uploads for request in sent] == [None], 'nothing new travels in the request: the team chat decides it'


def test_a_team_agent_on_an_image_that_takes_no_files_stays_live_and_says_its_team_cannot_attach_yet(state_db, tmp_path):
    """Never takes a working agent down: an image older than documents in the chat answers its config without `files`. The team
    agent still goes live (nobody chose files, so nothing promised is missing), and the view says what the agent really does."""
    before, _, _, _, _ = live(state_db, tmp_path, audience='internal', takes_files=False)
    assert (before.status, before.team_chat) == ('live', 'ready')
    assert (before.uploads, before.uploads_words) == ('off', None)


# ---- the public door ----------------------------------------------------------------------------------------------------


class Platform:
    """The proxy and the team door on one app; an internal and a customer agent; Alice owns the internal one (`wid`)."""

    def __init__(self, engine, tmp_path, client):
        self.engine, self.client, self.calls = engine, client, []
        self.products = ProductServices(tmp_path / 'workspaces')
        self.alice = principal('alice', client=client, tenant='acme')
        self.wid = self.products.create(self.alice)
        self.customer_wid = self.products.create(self.alice)
        self.spool = tmp_path / 'spool'
        self.kernel = kernel_of(engine, client)
        # The live Google registry knows Bita (an invited person of Alice's account); Tara is only a token of the deploy file's
        # table in the same account (kind user by default), which is no person of the account (review 7)
        registry = SimpleNamespace(current=lambda client_id, tenant_id, subject_id: SimpleNamespace(principal=self.people['bita'])
                                   if (tenant_id, subject_id) == ('acme', 'bita') else None)
        golive = GoLive(None, self.products, SimpleNamespace(registry=registry), self.spool)
        self.gateway = AgentGateway(self.kernel, golive, CONFIG, transport=httpx.MockTransport(self.upstream), trusted_proxy=True,
                                    flush_s=3600.0)
        self.people = {'alice': self.alice, 'bita': principal('bita', client=client, tenant='acme'),
                       'tara': principal('tara', client=client, tenant='acme'),
                       'mallory': principal('mallory', client=client, tenant='evil')}
        app = FastAPI()
        app.include_router(team_chat_router(self.gateway, Authn(**self.people)))
        app.include_router(agent_gateway_router(self.gateway))
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=('203.0.113.5', 1234)), base_url='http://platform.test')
        self.team(origins=(PUBLIC,))
        write_state(self.spool, serve_state(self.customer_wid, upstream=UP, origins=(PUBLIC,)).model_copy(
            update={'public_key': WIDGET_KEY, 'receipt': {'provider': 'openrouter'}}))

    def team(self, **more):
        state = serve_state(self.wid, audience='internal', upstream=UP, **more).model_copy(update={'public_key': WIDGET_KEY})
        write_state(self.spool, state)

    async def upstream(self, request):
        self.calls.append(request)
        return httpx.Response(201, json={'token': VISITOR, 'expires_at': 1, 'identified': True})

    async def slug(self, wid, on=None):
        async with self.kernel.host.units(Scope.system(self.client)) as uow:
            found = await ensure_address(uow, client_id=self.client, workspace_id=wid, make_slug=lambda: slug_for('bakery'))
            if on is not None:
                from datetime import datetime, timezone
                await set_public_chat(uow, client_id=self.client, workspace_id=wid, on=on, by='alice', at=datetime.now(timezone.utc))
        self.gateway._slugs.clear()
        return found.slug

    def session(self, who='alice', wid=None, **headers):
        auth = {} if who is None else {'Authorization': f'Bearer tok-{who}'}
        return self.http.post(f'/api/workspaces/{wid or self.wid}/team-chat/widget/v1/session',
                              json={'public_key': WIDGET_KEY}, headers={**auth, **headers})


def platform(state_db, tmp_path, body):
    import hashlib
    client = 'q' + hashlib.sha256(str(tmp_path).encode()).hexdigest()[:10]

    async def go(engine):
        found = Platform(engine, tmp_path, client)
        try:
            return await body(found)
        finally:
            await found.http.aclose()
            await found.gateway.close()

    return state_db.run(go)


def test_the_public_door_of_an_agent_whose_link_is_off_is_the_404_of_no_agent_and_forwards_nothing(state_db, tmp_path):
    async def body(p):
        slug = await p.slug(p.customer_wid)
        off = {'page': await p.http.get(f'/agents/{slug}/chat'),
               'session': await p.http.post(f'/agents/{slug}/widget/v1/session', json={'public_key': WIDGET_KEY},
                                            headers={'Origin': 'https://shop.example'}),
               'script': await p.http.get(f'/agents/{slug}/widget.js')}
        calls_off = len(p.calls)
        await p.slug(p.customer_wid, on=True)
        on = await p.http.get(f'/agents/{slug}/chat')
        return off, calls_off, on, p.calls

    off, calls_off, on, calls = platform(state_db, tmp_path, body)
    assert {name: response.status_code for name, response in off.items()} == {'page': 404, 'session': 404, 'script': 404}
    assert calls_off == 0, 'nothing reached the agent while its public link was off'
    assert on.status_code != 404 and [str(call.url) for call in calls] == [f'{UP}/chat']


# ---- the team door ------------------------------------------------------------------------------------------------------


def test_a_person_of_the_agents_account_reaches_its_team_chat_as_a_member_the_agent_can_check(state_db, tmp_path):
    async def body(p):
        ok = await p.session('bita', Cookie='session=x', Origin='https://evil.example', **{
            'X-Agentogami-Member': 'team.' + '0' * 24, 'X-Agentogami-Gateway': 'forged', 'X-Agentogami-Visitor-Token': f'Bearer {VISITOR}'})
        return ok, p.calls

    ok, calls = platform(state_db, tmp_path, body)
    assert ok.status_code == 201 and ok.json()['token'] == VISITOR
    [call] = calls
    assert str(call.url) == f'{UP}/widget/v1/session' and call.method == 'POST'
    sent = {name.lower(): value for name, value in call.headers.items()}
    member = sent['x-agentogami-member']
    assert member.startswith('team.') and member != 'team.' + '0' * 24, "the platform names the member, never the browser"
    assert sent['x-agentogami-gateway'] != 'forged' and sent['origin'] == PUBLIC, "the agent's own secret and the platform's page"
    assert sent['authorization'] == f'Bearer {VISITOR}', 'the visitor token goes on as the agent reads it'
    assert 'cookie' not in sent and 'tok-bita' not in json.dumps(sent), 'no Studio token and no cookie reach the agent'


def test_the_team_door_refuses_the_signed_out_another_account_a_customer_agent_and_an_agent_not_started_for_it(state_db, tmp_path):
    async def body(p):
        seen = {'signed_out': await p.session(None), 'stranger': await p.session('mallory'),
                'customer': await p.session('alice', wid=p.customer_wid), 'unknown': await p.session('alice', wid='ws_' + 'f' * 12)}
        p.team(origins=())        # served before no platform page among its sites, so a Start is needed
        seen['restart'] = await p.session('alice')
        p.team(origins=(PUBLIC,), gateway_sha256=None)
        seen['no_secret'] = await p.session('alice')
        return seen, p.calls

    seen, calls = platform(state_db, tmp_path, body)
    assert {name: response.status_code for name, response in seen.items()} == {
        'signed_out': 401, 'stranger': 404, 'customer': 404, 'unknown': 404, 'restart': 503, 'no_secret': 503}
    assert calls == [], 'no refusal reached any agent'


def test_a_members_document_reaches_the_team_agent_whole_and_nobody_else_can_attach_one(state_db, tmp_path):
    """The team door carries a member's multipart upload to the agent with the member's name and the agent's secret. The signed
    out, another account's person and the public door of the same (internal) agent are refused, and none of them reaches it."""
    cid = '0123456789abcdef01234567'
    note = b'date,amount\n2026-12-01,40\n'

    def attach(who):
        auth = {} if who is None else {'Authorization': f'Bearer tok-{who}'}
        return {'X-Agentogami-Visitor-Token': f'Bearer {VISITOR}', **auth}

    async def body(p):
        path = f'/team-chat/widget/v1/conversations/{cid}/files'
        refused = {'signed_out': await p.http.post(f'/api/workspaces/{p.wid}{path}', headers=attach(None),
                                                   files={'file': ('sales.csv', note)}),
                   'stranger': await p.http.post(f'/api/workspaces/{p.wid}{path}', headers=attach('mallory'),
                                                 files={'file': ('sales.csv', note)})}
        slug = await p.slug(p.wid)
        refused['public_door'] = await p.http.post(f'/agents/{slug}/widget/v1/conversations/{cid}/files',
                                                   headers={'Origin': PUBLIC, 'Authorization': f'Bearer {VISITOR}'},
                                                   files={'file': ('sales.csv', note)})
        calls_refused = len(p.calls)
        ok = await p.http.post(f'/api/workspaces/{p.wid}{path}', headers=attach('bita'), files={'file': ('sales.csv', note)})
        return refused, calls_refused, ok, p.calls, p.client

    refused, calls_refused, ok, calls, client = platform(state_db, tmp_path, body)
    assert {name: response.status_code for name, response in refused.items()} == {
        'signed_out': 401, 'stranger': 404, 'public_door': 404}
    assert calls_refused == 0, 'no refusal reached the agent'
    assert ok.status_code == 201
    [call] = calls
    assert (str(call.url), call.method) == (f'{UP}/widget/v1/conversations/{cid}/files', 'POST')
    assert call.headers['content-type'].startswith('multipart/form-data; boundary=') and note in call.content
    assert call.headers['x-agentogami-member'] == member_subject(client, 'acme', 'bita')
    assert call.headers['authorization'] == f'Bearer {VISITOR}' and 'tok-bita' not in json.dumps(dict(call.headers))


def test_the_member_name_is_the_signed_in_persons_own(state_db, tmp_path):
    async def body(p):
        await p.session('alice')
        await p.session('bita')
        return [call.headers['x-agentogami-member'] for call in p.calls], p.client

    members, client = platform(state_db, tmp_path, body)
    assert members == [member_subject(client, 'acme', 'alice'), member_subject(client, 'acme', 'bita')]


class PauseRecorder:
    """A billing object as far as the team door uses it (`billing_port.BillingPort.owner_pause`): the pause it builds answers
    `reason` from `self.why` and records each workspace it is asked about, and each owner the door's lookup found for it."""

    def __init__(self, why=None):
        self.why, self.asked, self.owners = why, [], []

    def owner_pause(self, owners, *, clock=None):
        recorder = self

        class Pause:
            billing = recorder

            async def reason(self, workspace_id):
                recorder.asked.append(workspace_id)
                recorder.owners.append(await owners(workspace_id))
                return recorder.why
        return Pause()


def message(p, who):
    return p.http.post(f'/api/workspaces/{p.wid}/team-chat/widget/v1/messages', json={'input': 'hi', 'request_key': 'k-' + who},
                       headers={'Authorization': f'Bearer tok-{who}', 'X-Agentogami-Visitor-Token': f'Bearer {VISITOR}'})


def test_a_team_chat_message_while_the_owner_is_paused_is_the_fixed_402_for_the_owner_and_a_member_and_reaches_no_agent(state_db,
                                                                                                                         tmp_path):
    """The team door asks the billing object's pause for the one call that starts a run (a message), about the WORKSPACE, whose
    owner the door's lookup finds, whoever is chatting: the owner and a member get the same fixed 402 and nothing reaches the agent;
    a session (no run) is served; once the pause says nothing, the message is served."""
    async def body(p):
        billing = PauseRecorder(why='agent_paused')
        p.kernel._billing = billing
        seen = {'owner': await message(p, 'alice'), 'member': await message(p, 'bita')}
        calls_paused = len(p.calls)
        seen['session'] = await p.session('bita')
        billing.why = None
        seen['served'] = await message(p, 'bita')
        return seen, calls_paused, p.calls, billing, p.wid, p.alice.tenant_id

    seen, calls_paused, calls, billing, wid, owner = platform(state_db, tmp_path, body)
    for who in ('owner', 'member'):
        assert seen[who].status_code == 402 and seen[who].json() == {'error': {
            'message': 'This agent is paused.', 'type': 'insufficient_quota', 'param': None, 'code': 'agent_paused'}}, who
    assert calls_paused == 0, 'a paused message reaches no agent'
    assert seen['session'].status_code == 201 and seen['served'].status_code == 201 and len(calls) == 2
    assert billing.asked == [wid, wid, wid] and billing.owners == [owner] * 3, 'asked about the workspace; its owner, not the member'


def test_with_billing_off_the_team_door_asks_nobody(state_db, tmp_path):
    async def body(p):
        assert getattr(p.kernel, '_billing', None) is None
        return await message(p, 'alice'), p.gateway._pause, p.calls

    response, pause, calls = platform(state_db, tmp_path, body)
    assert response.status_code == 201 and pause is None and len(calls) == 1


def test_a_token_of_the_owners_account_that_is_no_signed_in_person_is_refused(state_db, tmp_path):
    """Review 7: a deploy file's token is kind `user` and may share the owner's account; it is not the owner and the live registry
    does not know it, so the team door is the 404 of an unknown workspace and nothing reaches the agent."""
    async def body(p):
        return await p.session('tara'), p.calls

    response, calls = platform(state_db, tmp_path, body)
    assert response.status_code == 404 and calls == []


def test_a_retiring_workspace_has_no_team_chat(state_db, tmp_path):
    async def body(p):
        from agentogami.hosts.product import principal_binding
        store = p.products.store()
        store._prepare_retirement(p.wid, principal=dict(principal_binding(p.alice)), retirement_id='a' * 32)
        return await p.session('alice'), p.calls

    response, calls = platform(state_db, tmp_path, body)
    assert response.status_code == 404 and calls == []


def test_a_service_principal_of_the_account_is_not_a_team_member(state_db, tmp_path):
    async def body(p):
        p.people['robot'] = Principal(client_id=p.client, tenant_id='acme', subject_id='robot', kind=PrincipalKind.SERVICE,
                                      scopes=frozenset())
        app = FastAPI()
        app.include_router(team_chat_router(p.gateway, Authn(**p.people)))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://platform.test') as http:
            response = await http.post(f'/api/workspaces/{p.wid}/team-chat/widget/v1/session', json={'public_key': WIDGET_KEY},
                                       headers={'Authorization': 'Bearer tok-robot'})
        return response, p.calls

    response, calls = platform(state_db, tmp_path, body)
    assert response.status_code == 404 and calls == []


def test_before_go_live_a_team_agent_on_a_server_without_the_gateway_already_says_it_gets_no_team_chat(state_db, tmp_path):
    """Proof round 2 (2026-12-02, bug 5): on a server without the platform gateway the Go live card promised "a chat page in Studio";
    only after going live did Settings say "This server does not publish team chats yet". The live view gives the same `team_chat`
    fact before Go live, so the card can read it; with the gateway there is nothing to say until the agent is live."""
    seen = {}
    for name, gateway in (('without', None), ('with', CONFIG)):
        products = ProductServices(tmp_path / name / 'workspaces')
        alice = principal()
        wid = products.create(alice)

        async def go(engine, gateway=gateway, products=products, alice=alice, wid=wid):
            data = export_zip(audience='internal', knowledge=False)
            golive = golive_of(tmp_path / name, products, alice, audience='internal', exporter=Exporter(data=data))
            golive.kernel, golive.gateway = kernel_of(engine, alice.client_id), gateway
            return await golive.view(alice, wid)
        seen[name] = state_db.run(go)
    assert (seen['without'].status, seen['without'].audience, seen['without'].team_chat) == ('not_live', 'internal', 'off')
    assert (seen['with'].status, seen['with'].team_chat) == ('not_live', None)
