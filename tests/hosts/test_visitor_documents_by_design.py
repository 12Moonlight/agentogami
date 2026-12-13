"""An agent designed for visitors' documents takes them from Go live, without a switch to find.

When the client's own words say the people chatting will attach documents, the designer records it (record_setting
`visitor_documents` on, evidence kind client_words). The build card shows it with their words and the client's one approval binds
it (it is in the build manifest the approval's digest covers). The engine then applies it at the client's own Go live, Start or
version switch: who may attach is `anyone` for a customer agent, unless the client chose by hand under Documents from visitors,
which always wins and is never flipped back by a later build, switch or Go live.

Attacks, each refused:

- the brain records it from a page, a test or words the client never wrote: the destination refuses the operation, and an entry
  that is not the client's words is ignored when the build reads the log, whoever wrote the draft;
- a later entry of the brain cannot drop what the client said, nor can the client's "off" be undone by the brain;
- a design that does not say it changes nothing: uploads stay off as before;
- the client turned it off by hand: a rebuild, another Go live and a Start keep it off;
- a team agent is unchanged (its team chat takes its members' documents whatever the design says).
"""
import io
import json
import zipfile
from types import SimpleNamespace

import pytest
import yaml
from test_api import ALICE, api_client, api_db, no_network, on_the_host, serving  # noqa: F401
from test_product_rollback import restore_client
from wiring_harness import settings_for

from agentogami.contracts import AgentSpec, AuthorizedAction, OutcomeKind, RunIdentity, SpecRef
from agentogami.hosts.brain_designer_ops import new_draft
from agentogami.hosts.buildspec_destination import _KernelBuildDestination, build_card
from agentogami.hosts.golive_deployer import Deployer, DeployerConfig
from agentogami.hosts.golive_spool import ServeRequest
from agentogami.hosts.product import ProductServices
from agentogami.hosts.spec_approval import DELIVER_SUBJECT, record_spec_decision
from agentogami.kernel.compose.load import spec_hash
from agentogami.kernel.dispatch.prepare import prepare_write
from agentogami.kernel.dispatch.tool_context import ClientToolContext
from brain import designer_ops as ops
from brain.build import build_agent
from brain.designer_destination import BrainDesignerDestination
from tests.hosts.test_golive_deployer import Docker, Http, routes_file_of

WORDS = 'customers attach their order confirmation PDF and ask about it'
CARD = {'build_profile': {'profile': 'assist', 'revision': 0, 'actor': None},
        'build_audience': {'audience': 'customer', 'revision': 0, 'actor': None},
        'spec': {'profile': 'assist', 'audience': 'customer'}, 'purpose': None, 'self_test_cap': None}


def _entry(value='on', kind='client_words', words=WORDS):
    return ops.EvidenceEntry(setting='visitor_documents', value=value, kind=kind, evidence=words, tile='purpose')


def _state(*entries):
    return SimpleNamespace(evidence=entries)


# the design record ------------------------------------------------------------------------------------------------------------
def test_visitors_documents_stand_only_on_the_clients_own_words_and_the_latest_of_theirs_wins():
    assert ops.design_visitor_documents(_state(_entry())) == ('on', WORDS)
    for other in ((), (_entry(kind='page'),), (_entry(kind='test'),), (_entry(value='yes'),), (_entry(), _entry(value='off'))):
        assert ops.design_visitor_documents(_state(*other)) is None, other
    assert ops.design_visitor_documents(None) is None
    # the brain can neither drop what the client said nor undo their "off"
    assert ops.design_visitor_documents(_state(_entry(), _entry(value='off', kind='page'))) == ('on', WORDS)
    assert ops.design_visitor_documents(_state(_entry(value='off'), _entry(kind='page'))) is None


def test_the_setting_is_not_reported_as_an_untested_agent_setting():
    settings, _ = ops.coverage_inputs(_state(_entry()))
    assert 'visitor_documents' not in settings


def _op(value, kind='client_words', words=WORDS):
    return {'op': 'record_setting', 'setting': 'visitor_documents', 'value': value, 'tile': 'purpose',
            'evidence': {'kind': kind, 'text': words}}


def _findings(*items, user=(f'Hi. Our {WORDS}.',), needs=''):
    request = ops.OpsRequest.model_validate({'ops': list(items)})
    return BrainDesignerDestination._evidence_findings(request, needs, user)


@pytest.mark.parametrize('item,fragment', [
    (_op('on', kind='page'), 'client'), (_op('on', kind='test'), 'client'), (_op('off', kind='page'), 'client'),
    (_op('anyone'), "'on' or 'off'"), (_op('ON'), "'on' or 'off'"), (_op('true'), "'on' or 'off'"),
    (_op('on', words='visitors upload whatever they like'), 'not in what the client wrote')])
def test_the_destination_refuses_visitors_documents_the_client_did_not_ask_for_or_a_junk_value(item, fragment):
    [finding] = _findings(item)
    assert (finding['rule'], finding['op']) == ('visitor_documents', 0) and fragment in finding['message'], finding
    assert finding['hint']


def test_on_needs_words_from_the_clients_own_messages_never_the_needs_the_brain_wrote():
    assert _findings(_op('on')) == []
    assert _findings(_op('on'), user=('Please build it.',), needs=f'- {WORDS}') != [], 'the needs file is the brain\'s words'
    assert _findings(_op('off', words='no files please'), user=('No files please.',)) == []


def test_the_card_shows_visitors_documents_with_the_clients_words_and_a_design_without_them_shows_nothing_new(monkeypatch):
    from agentogami.hosts import buildspec_destination as module
    monkeypatch.setattr(module, 'design_summary', lambda manifest: {'knowledge_sources': [], 'connections': []})
    card = build_card({**CARD, 'visitor_documents': 'on', 'visitor_documents_words': WORDS})
    assert card['visitor_documents'] == {'value': 'on', 'from_words': WORDS}
    assert 'visitor_documents' not in build_card(CARD), 'a card without them is exactly as before'


# Go live on the real host ---------------------------------------------------------------------------------------------------
pytestmark = pytest.mark.usefixtures("studio_on_a_non_brain_client")


class _Owner:
    """The client's workspace and the designer's typed draft, built the way the build card's approval builds it."""

    def __init__(self, api):
        self.api = api
        self.n = 0

    async def open(self):
        response = await self.api.client.post('/api/sessions/vd-owner/runs', headers=ALICE,
                                              json={'input': 'design', 'request_key': 'vd-owner'})
        from agentogami.contracts import Scope
        async with self.api.host.units(Scope.system(self.api.kernel.spec_ref.client_id)) as uow:
            self.run = await uow.runs.get(response.json()['run_id'])
        self.products = ProductServices(self.api.kernel.client.root / 'workspaces')
        self.wid = self.products.create(self.run.principal)
        self.store = self.products.owned(self.run.principal, self.wid)
        return self

    def write_draft(self, evidence=(), *, audience=None, instructions='You answer questions about orders.'):
        """The draft the designer would have saved: a purpose, `audience` and `evidence` in its log."""
        self.n += 1
        client = self.api.kernel.client
        draft = new_draft(self.wid, model=client.spec.models['main'].model,
                          max_output_tokens=client.spec.models['main'].max_output_tokens, currency='USD', per_run=1.0)
        raw = {**draft.spec, 'instructions': f'{instructions} ({self.n})', **({} if audience is None else {'audience': audience})}
        state = draft.model_copy(update={'spec': raw, 'spec_hash': spec_hash(AgentSpec.model_validate(raw)),
                                         'purpose_at': 'sha256:' + '1' * 64, 'evidence': tuple(evidence)})
        path = self.store._proposal_path(self.wid, ops.DRAFT_PATH)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(ops.dumps(state), encoding='utf-8')
        return state

    def current_manifest(self):
        ref = SpecRef.model_validate(self.store.status(self.wid)['spec_ref'])
        return next(item for item in (json.loads(p.read_text()) for p in
                    (self.store._find(self.wid) / 'design' / 'spec-provenance').glob('k-*.json'))
                    if item['spec_ref'] == ref.model_dump(mode='json'))

    async def build(self, evidence=(), *, audience=None, instructions='You answer questions about orders.'):
        """Write the designer's draft (`evidence` in its log) and build it on the client's approval of the card."""
        state = self.write_draft(evidence, audience=audience, instructions=instructions)
        client = self.api.kernel.client
        destination = _KernelBuildDestination(self.products, self.api.kernel._spec_routes, self.run.principal, self.wid,
                                              client=client)
        identity = RunIdentity(principal=self.run.principal, acting_as=None, session_id=self.run.session_id,
            run_id=self.run.run_id, root_run_id=self.run.root_run_id, parent_run_id=None, segment_id=f'vd-build-{self.n}',
            generation=self.run.generation, policy_revision=self.run.policy_revision)
        prepared = await prepare_write(identity, build_agent.spec, tool_call_id=f'vd-build-{self.n}',
            args={'workspace_id': self.wid, 'spec_hash': 'sha256:' + state.spec_hash}, context=ClientToolContext(destination))
        outcome = await destination.execute_async(AuthorizedAction(prepared=prepared, approval_id=f'approved-build-{self.n}',
            reservation_id=None, generation=self.run.generation, idempotency_key=f'vd-build-{self.n}'))
        assert outcome.kind is OutcomeKind.SUCCESS, outcome
        return SpecRef.model_validate(self.store.status(self.wid)['spec_ref']), self.current_manifest()

    def go_live(self, ref, request_id):
        record_spec_decision(self.store, self.wid, self.run.principal, ref, decision='confirm', request_id=request_id,
                             subject=DELIVER_SUBJECT)


def _deployer(path, spool, first):
    deploy = json.loads(zipfile.ZipFile(io.BytesIO(first.with_suffix('.zip').read_bytes())).read('deploy/dev.yaml'))
    ui = path / 'ui'
    ui.mkdir(exist_ok=True)
    (ui / 'index.html').write_text('<html></html>')
    holder = []
    config = DeployerConfig.model_validate(dict(spool=spool, home=path / 'home', image='agentogami:test', env='dev',
        ui_dist=ui, ports=(18470, 18479), project_prefix='aklive', provider_label='offline-smoke',
        providers={name_: {'base_url': 'http://gateway:9000/x'} for name_ in deploy['providers']}))
    deployer = Deployer(config, docker=Docker(), http=Http(holder), port_free=lambda port: True, log=lambda _: None,
                        routes_file=routes_file_of(path))
    holder.append(deployer)
    deployer.heartbeat()
    return deployer


def _pending(spool):
    [name] = sorted((spool / 'requests').glob('gl-*.json'))
    return name, ServeRequest.model_validate(json.loads(name.read_text()))


def _widgets(path):
    return [yaml.safe_load(item.read_text())['widget']
            for item in sorted((path / 'home').glob('ws_*/versions/gl-*/project/deploy/dev.delivery.yaml'),
                               key=lambda item: item.stat().st_mtime_ns)]


@pytest.mark.postgres
def test_a_design_that_says_visitors_attach_documents_goes_live_taking_them_and_the_clients_off_by_hand_stays_off(
        api_db, tmp_path_factory, monkeypatch):
    path = tmp_path_factory.mktemp('vd-on')
    root = api_client(path)
    spool = path / 'spool'
    monkeypatch.setenv('AGENTOGAMI_GOLIVE_DIR', str(spool))

    async def scenario():
        async with serving(settings_for(api_db, path, root), root) as api:
            owner = await (_Owner(api)).open()
            ref, manifest = await owner.build((_entry(),))
            # the approval's manifest carries it, with the client's words for the card
            assert (manifest['visitor_documents'], manifest['visitor_documents_words']) == ('on', WORDS)
            live_url = f'/api/workspaces/{owner.wid}/designer/live'
            before = (await api.client.get(live_url, headers=ALICE)).json()
            assert before['uploads_by_design'] is True, 'the Go live card can say it before the click'
            owner.go_live(ref, 'd1')
            assert (await api.client.get(live_url, headers=ALICE)).status_code == 200
            first, request = _pending(spool)
            assert request.uploads == 'anyone', 'Go live applies the approved design: anyone who uses the chat may attach'
            deployer = _deployer(path, spool, first)
            deployer.tick()
            view = (await api.client.get(live_url, headers=ALICE)).json()
            assert (view['status'], view['uploads']) == ('live', 'anyone'), view
            assert _widgets(path)[-1]['uploads'] == 'anyone', 'the served chat takes a signed-out visitor\'s documents'
            # the client turns it off by hand: it stays off through a Start, a rebuild and the next Go live
            start = f'{live_url}/start'
            saved = await api.client.post(start, json={'request_id': 'u-off', 'uploads': 'off'}, headers=ALICE)
            assert saved.status_code == 200, saved.text
            assert _pending(spool)[1].uploads is None
            deployer.tick()
            view = (await api.client.get(live_url, headers=ALICE)).json()
            assert (view['uploads'], view['uploads_by_design']) == ('off', False), view
            again = await api.client.post(start, json={'request_id': 'u-keep', 'starters': ['Where is my order?']},
                                          headers=ALICE)
            assert again.status_code == 200 and _pending(spool)[1].uploads is None, again.text
            deployer.tick()
            ref2, manifest2 = await owner.build((_entry(),))
            assert ref2 != ref and manifest2['visitor_documents'] == 'on'
            assert (await api.client.get(live_url, headers=ALICE)).json()['uploads_by_design'] is False
            owner.go_live(ref2, 'd2')
            assert (await api.client.get(live_url, headers=ALICE)).status_code == 200
            assert _pending(spool)[1].uploads is None, 'a rebuild and its Go live never flip the client\'s choice back'

    on_the_host(root, scenario())


@pytest.mark.postgres
@pytest.mark.parametrize('evidence', [(), (_entry(kind='page'),), (_entry(), _entry(value='off'))],
                         ids=['not-said', 'brain-from-a-page', 'client-took-it-back'])
def test_a_design_that_does_not_say_it_or_a_forged_entry_leaves_uploads_off_as_before(api_db, tmp_path_factory, monkeypatch,
                                                                                    evidence):
    path = tmp_path_factory.mktemp('vd-off')
    root = api_client(path)
    spool = path / 'spool'
    monkeypatch.setenv('AGENTOGAMI_GOLIVE_DIR', str(spool))

    async def scenario():
        async with serving(settings_for(api_db, path, root), root) as api:
            owner = await (_Owner(api)).open()
            ref, manifest = await owner.build(evidence)
            assert 'visitor_documents' not in manifest and 'visitor_documents_words' not in manifest
            live_url = f'/api/workspaces/{owner.wid}/designer/live'
            assert (await api.client.get(live_url, headers=ALICE)).json()['uploads_by_design'] is False
            owner.go_live(ref, 'd1')
            assert (await api.client.get(live_url, headers=ALICE)).status_code == 200
            first, request = _pending(spool)
            assert request.uploads is None and 'uploads' not in json.loads(first.read_text()), 'the request is as before'

    on_the_host(root, scenario())


@pytest.mark.postgres
def test_a_choice_made_by_hand_before_the_design_said_it_wins(api_db, tmp_path_factory, monkeypatch):
    """The client chose signed-in visitors only for an earlier version; a later design that says visitors attach documents keeps
    their choice (a design never widens who may attach past what the client chose)."""
    path = tmp_path_factory.mktemp('vd-hand')
    root = api_client(path)
    spool = path / 'spool'
    monkeypatch.setenv('AGENTOGAMI_GOLIVE_DIR', str(spool))

    async def scenario():
        async with serving(settings_for(api_db, path, root), root) as api:
            owner = await (_Owner(api)).open()
            ref, _ = await owner.build()
            live_url = f'/api/workspaces/{owner.wid}/designer/live'
            owner.go_live(ref, 'd1')
            assert (await api.client.get(live_url, headers=ALICE)).status_code == 200
            first, _ = _pending(spool)
            deployer = _deployer(path, spool, first)
            deployer.tick()
            saved = await api.client.post(f'{live_url}/start', json={'request_id': 'u-si', 'uploads': 'signed_in'},
                                          headers=ALICE)
            assert saved.status_code == 200, saved.text
            deployer.tick()
            ref2, manifest2 = await owner.build((_entry(),))
            assert manifest2['visitor_documents'] == 'on'
            owner.go_live(ref2, 'd2')
            assert (await api.client.get(live_url, headers=ALICE)).status_code == 200
            assert _pending(spool)[1].uploads == 'signed_in'

    on_the_host(root, scenario())


@pytest.mark.postgres
def test_a_team_agent_is_unchanged_by_the_design(api_db, tmp_path_factory, monkeypatch):
    """A team (internal) agent's chat takes its members' documents through the deployer, whatever the design says: the serve
    request carries no visitor uploads, as before."""
    path = tmp_path_factory.mktemp('vd-team')
    root = api_client(path)
    spool = path / 'spool'
    monkeypatch.setenv('AGENTOGAMI_GOLIVE_DIR', str(spool))
    staff = ops.EvidenceEntry(setting='audience', value='internal', kind='client_words', evidence='Only my staff use it',
                              tile='purpose')

    async def scenario():
        async with serving(settings_for(api_db, path, root), root) as api:
            owner = await (_Owner(api)).open()
            ref, manifest = await owner.build((staff, _entry()), audience='internal')
            assert manifest['spec']['audience'] == 'internal'
            live_url = f'/api/workspaces/{owner.wid}/designer/live'
            assert (await api.client.get(live_url, headers=ALICE)).json()['uploads_by_design'] is False
            owner.go_live(ref, 'd1')
            assert (await api.client.get(live_url, headers=ALICE)).status_code == 200
            _, request = _pending(spool)
            assert (request.audience, request.uploads) == ('internal', None)

    on_the_host(root, scenario())


@pytest.mark.postgres
def test_the_brains_record_alone_changes_nothing_live_only_the_clients_approved_build_carries_it(api_db, tmp_path_factory,
                                                                                               monkeypatch):
    """The designer recording it (in the draft, from the client's words) does not reach the served agent: the committed build the
    client approved does not have it, so Go live, a Start and the card read it as off until the client approves a build that has
    it. No tool sets who may attach; only the person's Go live, Start and version switch write a serve request."""
    path = tmp_path_factory.mktemp('vd-draft')
    root = api_client(path)
    spool = path / 'spool'
    monkeypatch.setenv('AGENTOGAMI_GOLIVE_DIR', str(spool))

    async def scenario():
        async with serving(settings_for(api_db, path, root), root) as api:
            owner = await (_Owner(api)).open()
            ref, _ = await owner.build()
            owner.write_draft((_entry(),))           # recorded after the build: the client has not approved it
            live_url = f'/api/workspaces/{owner.wid}/designer/live'
            assert (await api.client.get(live_url, headers=ALICE)).json()['uploads_by_design'] is False
            owner.go_live(ref, 'd1')
            assert (await api.client.get(live_url, headers=ALICE)).status_code == 200
            assert _pending(spool)[1].uploads is None

    on_the_host(root, scenario())


@pytest.mark.postgres
def test_a_version_switch_back_to_a_design_with_visitors_documents_carries_it(api_db, tmp_path_factory, monkeypatch):
    """The Versions tab's switch commits a build of its own for the older version: it carries that version's approved choice, so
    serving it again takes visitors' documents as it did; switching to a version without it does not."""
    path = tmp_path_factory.mktemp('vd-switch')
    root = restore_client(path)       # the owner holds the build authority a switch needs
    spool = path / 'spool'
    monkeypatch.setenv('AGENTOGAMI_GOLIVE_DIR', str(spool))

    async def scenario():
        async with serving(settings_for(api_db, path, root), root) as api:
            owner = await (_Owner(api)).open()
            await owner.build((_entry(),))
            await owner.build()
            live_url = f'/api/workspaces/{owner.wid}/designer/live'
            assert (await api.client.get(live_url, headers=ALICE)).json()['uploads_by_design'] is False
            restored = await api.client.post(f'/api/workspaces/{owner.wid}/spec/rollback', headers=ALICE,
                                             json={'to': 1, 'request_id': 'vd-restore-1'})
            assert restored.status_code == 200, restored.text
            manifest = owner.current_manifest()
            assert manifest['restore']['to'] == 1 and manifest['visitor_documents'] == 'on'
            assert 'visitor_documents_words' not in manifest, 'the words stay on the card the client approved'
            assert (await api.client.get(live_url, headers=ALICE)).json()['uploads_by_design'] is True
            again = await api.client.post(f'/api/workspaces/{owner.wid}/spec/rollback', headers=ALICE,
                                          json={'to': 2, 'request_id': 'vd-restore-2'})
            assert again.status_code == 200, again.text
            assert 'visitor_documents' not in owner.current_manifest()
            assert (await api.client.get(live_url, headers=ALICE)).json()['uploads_by_design'] is False

    on_the_host(root, scenario())
