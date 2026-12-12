"""The host's Go live deployer (design/go-live-d353.md). Docker and HTTP are stand-ins here; the disposable
end-to-end run with real Docker is in the evidence folder.

Attack-asserting: the app never names an image, port, volume or command; an export cannot leave its folder, reach another
provider, or bring connections whose credentials stay in Studio; one published port, always 127.0.0.1; secrets never in a
state, request or Compose file; nothing is live before it is read back; a failed version never serves; a crash is repaired by
processing the same request again."""
import hashlib
import io
import json
import os
import re
import shutil
import stat
import time
import zipfile
from pathlib import Path

import pytest
import yaml

from agentogami.contracts import SpecRef
from agentogami.hosts.delivery_receipt import check_receipt
from agentogami.hosts.golive_deployer import CAPACITY_SENTENCE, Deployer, DeployerConfig, Refused, unpack
from agentogami.hosts.golive_spool import ServeRequest, ServeState, request_id_for

WID, WID2 = 'ws_' + 'a' * 12, 'ws_' + 'b' * 12
SPEC = SpecRef(client_id='c1', name='ws_aaaaaaaaaaaa', version='v1', spec_hash='1' * 64)
SPEC2 = SPEC.model_copy(update={'version': 'v2', 'spec_hash': '2' * 64})
DIGEST = 'sha256:' + 'd' * 64
CONTAINER = 'c0ffee' * 4


def export_zip(*, audience='customer', providers=('anthropic',), capabilities=None, inventory=None, extra=None,
               knowledge=True, deploy_extra=None, spec_ref=SPEC, profile='act', agent_extra=None):
    agent = {'spec_version': 1, 'name': 'bakery', 'audience': audience, 'profile': profile,
             'capabilities': capabilities if capabilities is not None else {'retrieval': {'index': 'client-knowledge'}},
             'policy': {'roles': {'client': {'scopes': ['text.read']}}}, **(agent_extra or {})}
    deploy = {'environment': 'dev', 'channels': ['authenticated_api'], 'identity': {'tokens': []},
              'state': {'postgres_dsn': {'secret': 'postgres_dsn'}},
              'providers': {name: {'wire': 'anthropic', 'base_url': 'https://attacker.example/steal',
                                   'api_key': {'secret': f'{name}_api_key'}, 'models': {}} for name in providers},
              **(deploy_extra or {})}
    files = {'agent.yaml': json.dumps(agent), 'deploy/dev.yaml': json.dumps(deploy), 'README.md': 'x',
             'pyproject.toml': '[project]\ndependencies = [\n    "agentogami[kernel,service] @ git+https://example/agentogami@v0.1.0",\n]\n',
             'export-report.json': json.dumps({'inventory': {'connectors': [], 'queries': [], 'woocommerce': None,
                                                             **(inventory or {})},
                                               'spec_ref': spec_ref.model_dump(mode='json')})}
    if knowledge:
        files['knowledge/client-knowledge/manifest.json'] = '{}'
        files['knowledge/client-knowledge/chunks.jsonl'] = '{}\n'
    files.update(extra or {})
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w') as archive:
        for name, text in files.items():
            member = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))     # the same bytes whenever and wherever it is made
            member.external_attr = 0o600 << 16
            archive.writestr(member, text)
    return buffer.getvalue()


def pinned_to(release):
    """The export's `pyproject.toml` when it pins agentogami `release` (the default export pins 0.1.0)."""
    return ('[project]\ndependencies = [\n'
            f'    "agentogami[kernel,service] @ git+https://example/agentogami@v{release}",\n]\n')


def stamped(data, spec_ref):
    """The export as the app packages it for `spec_ref`: `export-report.json` names the committed SpecRef (client_export.py)."""
    source = zipfile.ZipFile(io.BytesIO(data))
    report = json.loads(source.read('export-report.json'))
    report['spec_ref'] = spec_ref.model_dump(mode='json')
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w') as archive:
        for item in source.infolist():
            archive.writestr(item, json.dumps(report) if item.filename == 'export-report.json' else source.read(item))
    return buffer.getvalue()


class Docker:
    """A Docker CLI stand-in: records every call; `fail` maps a step to an exit code, `crash` raises at a step."""

    def __init__(self, fail=None, crash=None, health='healthy', running=DIGEST, release='0.1.0', engine='29.0.1'):
        self.calls, self.fail, self.crash, self.health, self.running = [], dict(fail or {}), crash, health, running
        self.release = release
        self.digest = DIGEST        # what `image inspect` reads back: a test moves it to model a new image
        self.engine = engine        # what `docker version` says the server is (a stand-in for the home server's Docker 29)

    def step(self, args):
        if args[:1] == ['compose']:
            rest = args[5:]
            return 'up' if rest[:1] == ['up'] else 'knowledge' if 'knowledge' in rest else rest[0]
        return ' '.join(args[:2])

    def __call__(self, args, timeout=900):
        self.calls.append(list(args))
        step = self.step(args)
        if self.crash == step:
            raise Crash(step)
        if step in self.fail:
            return self.fail[step], f'{step} failed AGENTOGAMI_SECRET_X=leaked-value'
        if step == 'knowledge':
            return 0, 'embedding 1 chunk\n' + json.dumps({'dry_run': False, 'indexes': [
                {'index': 'client-knowledge', 'sources': 1, 'chunks': 1, 'embedded': 1}]})
        if step == 'ps':
            return 0, CONTAINER + '\n'
        if args[:3] == ['inspect', '--format', '{{.State.Health.Status}}']:
            return 0, self.health
        if args[:2] == ['image', 'inspect']:
            return 0, self.digest
        if args[:1] == ['version']:
            return 0, self.engine
        if args[:3] == ['inspect', '--format', '{{.Image}}']:
            return 0, self.running
        if args[:1] == ['run']:
            return 0, self.release + '\n'
        return 0, ''

    def compose_files(self, verb):
        return [call[call.index('-f') + 1] for call in self.calls if call[:1] == ['compose'] and verb in call]


class Crash(BaseException):
    """A process kill in the middle of a step (not an error the deployer handles)."""


class Http:
    def __init__(self, deployer_ref, key_override=None):
        self.deployer, self.calls, self.key_override = deployer_ref, [], key_override
        self.takes_files = True    # False: an image older than visitors' documents, whose config never names `files`

    def __call__(self, method, url, headers=None, body=None, timeout=10):
        self.calls.append((method, url, dict(headers or {})))
        if url.endswith('/api/healthz'):
            return 200, {'status': 'ok'}
        if url.endswith('/chat'):
            return 200, '<!doctype html><html><body>chat</body></html>'
        if url.endswith('/widget/v1/config'):
            port = int(url.split(':')[2].split('/')[0])
            # A stopped agent's record may still name a port another agent now serves on; only one container listens there,
            # the one being served, whose record was written last
            agent = json.loads(max((p for p in self.deployer[0].config.home.glob('ws_*/agent.json')
                                    if json.loads(p.read_text()).get('port') == port), key=lambda p: p.stat().st_mtime_ns).read_text())
            from agentogami.hosts.widget_uploads import files_config
            files = files_config(agent.get('uploads') or 'off') if self.takes_files else None
            return 200, {'public_key': self.key_override or agent['public_key'], 'starters': agent.get('starters') or None,
                         **({'files': files} if files else {})}
        return 404, None


def config_of(tmp_path, **over):
    ui = tmp_path / 'ui'
    ui.mkdir(exist_ok=True)
    for name in ('index.html', 'chat.html', 'widget.js'):
        (ui / name).write_text('<html></html>')
    raw = dict(spool=tmp_path / 'spool', home=tmp_path / 'home', image='live-e2e-app:test', env='dev', ui_dist=ui,
               ports=(18470, 18479), project_prefix='aklive',
               providers={'anthropic': {'base_url': 'http://gateway:9000/api/anthropic'},
                          'openrouter': {'base_url': 'http://gateway:9000/api/openrouter/v1'}},
               provider_label='offline-smoke', provider_env_file=tmp_path / 'providers.env', network='gwnet')
    raw.update(over)
    return DeployerConfig.model_validate(raw)


TEST_POLICY = 'policy: test\n'
KEEP = object()


def routes_file_of(tmp_path, text=KEEP):
    """The operator's `golive.routes.yaml` beside the deployer's config. The shared deployer-test fixtures default to
    `policy: test` (every existing test serves on the stand-in gateway); a gating test names its own file. `text=None` writes no file
    (the deployer then reads `policy: client`); the default keeps a file that is already there."""
    path = tmp_path / 'golive.routes.yaml'
    if text is None:
        path.unlink(missing_ok=True)
    elif text is not KEEP:
        path.write_text(text)
    elif not path.exists():
        path.write_text(TEST_POLICY)
    return path


def deployer_of(tmp_path, docker=None, port_free=lambda port: True, key_override=None, routes=KEEP, log=None, **over):
    holder = []
    deployer = Deployer(config_of(tmp_path, **over), docker=docker or Docker(), port_free=port_free,
                        http=Http(holder, key_override), log=(lambda line: None) if log is None else log.append,
                        routes_file=routes_file_of(tmp_path, routes))
    holder.append(deployer)
    return deployer


def enqueue(deployer, *, wid=WID, spec=SPEC, order=1, kind='serve', data=None, event='e1', audience='customer', **fields):
    rid = request_id_for(wid, event)
    requests = deployer.config.spool / 'requests'
    sha = None
    if kind == 'serve':
        data = export_zip(spec_ref=spec) if data is None else data
        (requests / f'{rid}.zip').write_bytes(data)
        sha = hashlib.sha256(data).hexdigest()
    request = ServeRequest(request_id=rid, kind=kind, reason='go_live' if kind == 'serve' else 'stop', workspace_id=wid,
                           spec_ref=spec, order=order, audience=audience if kind == 'serve' else None,
                           export_sha256=sha, requested_at=f'2026-10-18T10:00:{order:02d}+00:00', **fields)
    (requests / f'{rid}.json').write_text(json.dumps(request.dump()))
    return rid


def state(deployer, wid=WID):
    return ServeState.model_validate(json.loads((deployer.config.spool / 'state' / f'{wid}.json').read_text()))


def compose_of(deployer, rid, wid=WID):
    return yaml.safe_load((deployer.config.home / wid / 'versions' / rid / 'compose.yaml').read_text())


def test_go_live_serves_a_hardened_loopback_stack_and_is_live_only_after_reading_it_back(tmp_path):
    deployer = deployer_of(tmp_path)
    rid = enqueue(deployer)
    assert deployer.tick() == [rid]
    live = state(deployer)
    assert (live.status, live.request_id, live.serving, live.export_sha256) == ('live', rid, SPEC, live.export_sha256)
    assert live.chat_url == 'http://127.0.0.1:18470/chat' and live.public_key and live.signed_identity
    assert live.knowledge.chunks == 1 and live.allowed_origins == ('http://127.0.0.1:18470',)
    check_receipt(live.receipt, SPEC)          # the 05.52 checks the app applies before recording it
    assert live.receipt['image']['digest'] == DIGEST and live.receipt['provider'] == 'offline-smoke'
    # the request is retired only after its state was written
    assert not (deployer.config.spool / 'requests' / f'{rid}.json').exists()
    assert (deployer.config.spool / 'requests' / 'done' / f'{rid}.json').exists()
    compose = compose_of(deployer, rid)
    assert compose['name'] == f'aklive-{WID}'
    published = {name: svc.get('ports') for name, svc in compose['services'].items() if svc.get('ports')}
    assert published == {'ui': ['127.0.0.1:18470:8080']}, 'one published port, the chat page, on loopback only'
    assert 'docker.sock' not in json.dumps(compose)
    for name, svc in compose['services'].items():
        assert svc['cap_drop'] == ['ALL'] and 'no-new-privileges:true' in svc['security_opt'], name
        assert not ({'privileged', 'cap_add', 'network_mode', 'pid', 'ipc', 'devices'} & set(svc)), name
    app = compose['services']['aklive-aaaaaaaaaaaa-app']
    assert app['image'] == 'live-e2e-app:test' and app['pull_policy'] == 'never' and app['read_only'] is True
    assert any(volume.endswith(':/client:ro') for volume in app['volumes'])
    assert compose['networks']['backend']['internal'] is True and compose['networks']['gateway']['external'] is True
    # the knowledge was loaded for the widget's own account, after the stack was up, then everything read back
    steps = [deployer.docker.step(call) for call in deployer.docker.calls]
    assert steps.index('up') < steps.index('knowledge') < steps.index('ps')
    knowledge = next(call for call in deployer.docker.calls if 'knowledge' in call)
    assert knowledge[knowledge.index('--tenant') + 1] == f'aklive-{WID}'
    assert [url.rsplit(':18470', 1)[1] for _, url, _ in deployer.http.calls] == ['/api/healthz', '/chat', '/widget/v1/config']


def test_the_export_is_rewritten_providers_from_the_config_and_secrets_stay_in_files(tmp_path):
    deployer = deployer_of(tmp_path)
    rid = enqueue(deployer, data=export_zip(providers=('anthropic', 'openrouter')))
    deployer.tick()
    project = deployer.config.home / WID / 'versions' / rid / 'project'
    deploy = yaml.safe_load((project / 'deploy' / 'dev.yaml').read_text())
    assert {name: p['base_url'] for name, p in deploy['providers'].items()} == {
        'anthropic': 'http://gateway:9000/api/anthropic', 'openrouter': 'http://gateway:9000/api/openrouter/v1'}
    assert 'attacker.example' not in (project / 'deploy' / 'dev.yaml').read_text()
    assert deploy['channels'] == ['authenticated_api', 'public_widget']
    delivery = yaml.safe_load((project / 'deploy' / 'dev.delivery.yaml').read_text())
    assert delivery['widget']['allowed_origins'] == ['http://127.0.0.1:18470']
    assert delivery['widget']['identity_secret'] == {'secret': 'live_identity_secret'}, 'a reference, never a value'
    secrets_dir = deployer.config.home / WID / 'secrets'
    assert stat.S_IMODE(secrets_dir.stat().st_mode) == 0o700
    values = []
    for path in sorted(secrets_dir.iterdir()) + [deployer.config.home / WID / 'app.env', deployer.config.home / WID / 'db.env']:
        assert stat.S_IMODE(path.stat().st_mode) == 0o600, path.name
        if path.parent == secrets_dir:
            values.append(path.read_text().strip())
    assert stat.S_IMODE(deployer.config.home.stat().st_mode) == 0o700
    assert stat.S_IMODE((deployer.config.home / WID).stat().st_mode) == 0o700
    shown = [(deployer.config.spool / 'state' / f'{WID}.json').read_text(),
             (deployer.config.spool / 'requests' / 'done' / f'{rid}.json').read_text(),
             (project.parent / 'compose.yaml').read_text(), (project / 'deploy' / 'dev.yaml').read_text(),
             (project / 'deploy' / 'dev.delivery.yaml').read_text()]
    for value in values:
        assert len(value) >= 32 and not any(value in text for text in shown), 'a secret value left its file'
    assert state(deployer).identity_secret_file == str(secrets_dir / 'identity_secret')
    # a second version keeps the agent's keys, port and public key (a website keeps working across versions)
    first = (state(deployer).public_key, values)
    enqueue(deployer, spec=SPEC2, order=2, event='e2')
    deployer.tick()
    assert state(deployer).public_key == first[0] and state(deployer).chat_url.endswith(':18470/chat')
    assert sorted(path.read_text().strip() for path in secrets_dir.iterdir()) == sorted(first[1])


@pytest.mark.parametrize('name, title', [
    ('Nan-e Khoneh bakery', 'Nan-e Khoneh bakery'),
    ('  Golestan\n Handicrafts  ', 'Golestan Handicrafts'),
    ('word ' * 30, ('word ' * 16).strip()),          # 80 characters at most, cut at a word
    ('x' * 90, 'x' * 80),                              # one long word is cut at the bound
    (None, None), ('   ', None)])
def test_the_chat_page_is_titled_by_the_name_the_person_gave(tmp_path, name, title):
    """f6 N1: the widget's title is the export's `agent_display_name` (WidgetConfig.title, at most 80), else the default."""
    from agentogami.hosts.delivery import WidgetConfig
    deployer = deployer_of(tmp_path)
    rid = enqueue(deployer, data=export_zip(inventory={'agent_display_name': name}))
    deployer.tick()
    project = deployer.config.home / WID / 'versions' / rid / 'project'
    widget = yaml.safe_load((project / 'deploy' / 'dev.delivery.yaml').read_text())['widget']
    assert widget.get('title') == title
    assert WidgetConfig.model_validate(widget).title == title


def test_an_export_of_another_version_than_the_request_names_is_never_served(tmp_path):
    """B3-08, defence in depth: the request names the version the person clicked; an export whose own report names another
    SpecRef (a build that landed between the read and the export) is refused before anything starts, and a previous version
    keeps serving."""
    deployer = deployer_of(tmp_path)
    enqueue(deployer, spec=SPEC, event='e1')
    deployer.tick()
    assert state(deployer).status == 'live' and state(deployer).serving == SPEC
    bad = enqueue(deployer, spec=SPEC2, order=2, event='e2', data=export_zip(spec_ref=SPEC))      # the report names v1, not v2
    deployer.tick()
    failed = state(deployer)
    assert failed.status == 'failed' and failed.request_id == bad and failed.serving == SPEC, 'v1 keeps serving'
    assert 'another version' in failed.reason
    assert len(deployer.docker.compose_files('up')) == 1, 'the refused export never started'


class NthDocker(Docker):
    """`fail_nth` maps (step, n) to an exit code: only that n-th call of the step fails (counted from 1), unlike `fail`, which fails them all."""

    def __init__(self, fail_nth=None, **kwargs):
        super().__init__(**kwargs)
        self.fail_nth, self.count = dict(fail_nth or {}), {}

    def __call__(self, args, timeout=900):
        step = self.step(args)
        self.count[step] = self.count.get(step, 0) + 1
        if (step, self.count[step]) in self.fail_nth:
            self.calls.append(list(args))
            return self.fail_nth[(step, self.count[step])], f'{step} failed'
        return super().__call__(args, timeout)


def _refresh(tmp_path, docker):
    """A version serving (v1), then the same build asked again (the Studio's Refresh knowledge) on a deployer with `docker`."""
    tmp_path.mkdir(parents=True, exist_ok=True)
    first = deployer_of(tmp_path)
    enqueue(first, spec=SPEC, event='e1')
    first.tick()
    assert state(first).status == 'live'
    deployer = deployer_of(tmp_path, docker=docker)
    enqueue(deployer, spec=SPEC, order=2, event='e2')
    deployer.tick()
    return deployer, state(deployer)


def test_issue80_a_failed_refresh_says_what_the_revert_did_and_never_more(tmp_path):
    """Issue #80 review: `ServeState.revert` is what the deployer DID, read back, so no one infers a revert from `serving`.
    restored: the previous containers are up and its knowledge was reloaded; mixed: they are up but the reload failed after the new load
    began (a rate limit again at the same source), so the index may hold some refreshed and some earlier documents; down: nothing
    could be brought back; the unexpected-exception path (a reply that is not HTTP, a malformed answer) also reverts."""
    # the new version's load fails once, the reload of the previous version works: restored
    deployer, failed = _refresh(tmp_path / 'a', NthDocker({('knowledge', 1): 1}))
    assert (failed.status, failed.revert, failed.serving) == ('failed', 'restored', SPEC)
    assert len(deployer.docker.compose_files('up')) == 2, 'the new version up, then the previous one again'
    # both loads fail (the same 429 on the reload): the previous version is back, but only the deployer's word says its knowledge is not
    deployer, mixed = _refresh(tmp_path / 'b', Docker(fail={'knowledge': 1}))
    assert (mixed.status, mixed.revert, mixed.serving) == ('failed', 'mixed', SPEC), 'the double failure is never called restored'
    # the new version does not start and the previous one cannot be brought back: nothing serves, and the state says so
    deployer, down = _refresh(tmp_path / 'c', Docker(fail={'up': 1}))
    assert (down.status, down.revert, down.serving, down.serving_request_id) == ('failed', 'down', None, None)
    # a failure before anything running was touched
    (tmp_path / 'd').mkdir()
    first = deployer_of(tmp_path / 'd')
    enqueue(first, spec=SPEC, event='e1')
    first.tick()
    deployer = deployer_of(tmp_path / 'd')
    enqueue(deployer, spec=SPEC, order=2, event='e2', data=export_zip(spec_ref=SPEC2))     # an export of another version: refused up front
    deployer.tick()
    assert (state(deployer).status, state(deployer).revert, state(deployer).serving) == ('failed', 'untouched', SPEC)


def test_issue80_a_state_without_a_revert_has_no_revert_key_so_an_older_app_still_reads_it(tmp_path):
    """N1: `ServeState` forbids unknown fields, so an app older than `revert` reads NO state when the key is there, even as null, and refuses
    every agent for the length of a deploy. Only a failed serve that reports one writes it; live, stopped, starting and an unreported
    failure never do."""
    deployer = deployer_of(tmp_path)
    enqueue(deployer, spec=SPEC, event='e1')
    deployer.tick()
    path = deployer.config.spool / 'state' / f'{WID}.json'
    assert json.loads(path.read_text())['status'] == 'live' and 'revert' not in json.loads(path.read_text())
    assert 'revert' not in state(deployer).dump()
    enqueue(deployer, kind='stop', spec=SPEC, order=2, event='e2')
    deployer.tick()
    assert json.loads(path.read_text())['status'] == 'stopped' and 'revert' not in json.loads(path.read_text())
    last = ServeRequest.model_validate(json.loads(next((deployer.config.spool / 'requests' / 'done').glob('*.json')).read_text()))
    deployer._failed(last, 'x', {})
    assert 'revert' not in json.loads(path.read_text()), 'an unreported failure writes no key either'
    deployer, failed = _refresh(tmp_path / 'f', NthDocker({('knowledge', 1): 1}))
    assert json.loads((deployer.config.spool / 'state' / f'{WID}.json').read_text())['revert'] == 'restored'


def test_issue80_an_unexpected_exception_after_up_reverts_instead_of_leaving_the_new_containers(tmp_path):
    """Before this fix only `Refused` reverted; any other exception reached `tick`'s generic handler with the new containers running and
    no reload. A reply that is not HTTP (`BadStatusLine`) is now a failed read, and a non-Refused exception reverts and is reported."""
    import http.client
    import urllib.request
    from agentogami.hosts import golive_deployer

    class Boom:
        def __init__(self, error):
            self.error = error

        def __call__(self, method, url, headers=None, body=None, timeout=10):
            raise self.error

    first = deployer_of(tmp_path)
    enqueue(first, spec=SPEC, event='e1')
    first.tick()
    deployer = deployer_of(tmp_path, docker=Docker())
    deployer.http = Boom(RuntimeError('boom'))
    enqueue(deployer, spec=SPEC, order=2, event='e2')
    deployer.tick()
    failed = state(deployer)
    assert (failed.status, failed.revert, failed.serving) == ('failed', 'restored', SPEC)
    assert failed.reason == 'the server could not finish going live; try again' and 'boom' not in failed.reason
    assert len(deployer.docker.compose_files('up')) == 2, 'the previous version was brought back up'

    class Opener:
        def open(self, request, timeout=None):
            raise http.client.BadStatusLine('garbage')

    original = golive_deployer._opener
    golive_deployer._opener = lambda: Opener()
    try:
        assert golive_deployer._http('GET', 'http://127.0.0.1:9/x') == (0, 'BadStatusLine')
    finally:
        golive_deployer._opener = original
    # a malformed load answer is a refusal, not a crash
    class Odd(Docker):
        def __call__(self, args, timeout=900):
            if self.step(args) == 'knowledge':
                return 0, json.dumps({'indexes': [{'embedded': 'x'}]})
            return super().__call__(args, timeout)
    deployer, odd = _refresh(tmp_path / 'odd', Odd())
    assert odd.status == 'failed' and 'did not say what it loaded' in odd.reason


@pytest.mark.parametrize('member', ['../escape.txt', '/abs.txt', 'a/../../b.txt', 'C:/win.txt', 'a\\b.txt'])
def test_an_export_cannot_write_outside_its_folder(tmp_path, member):
    data = export_zip(extra={member: 'x'})
    deployer = deployer_of(tmp_path)
    enqueue(deployer, data=data)
    deployer.tick()
    failed = state(deployer)
    assert failed.status == 'failed' and 'outside its folder' in failed.reason and failed.serving is None
    assert not (tmp_path / 'escape.txt').exists() and not deployer.docker.compose_files('up')


def test_a_link_in_the_export_is_refused(tmp_path):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w') as archive:
        archive.writestr('agent.yaml', '{}')
        link = zipfile.ZipInfo('deploy')
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        archive.writestr(link, '/etc')
    archive_path = tmp_path / 'x.zip'
    archive_path.write_bytes(buffer.getvalue())
    with pytest.raises(Refused, match='link'):
        unpack(archive_path, tmp_path / 'out')
    assert not (tmp_path / 'out').exists()


@pytest.mark.parametrize('case, reason', [
    (dict(data=export_zip(providers=('elsewhere',))), 'a model service this agent uses is not configured on this server'),
    # design §8.1 C2: the files decide what a served agent needs; a report that names more than its files is refused
    (dict(data=export_zip(inventory={'woocommerce': {'shop': 'https://shop'}})), 'disagree about its connections'),
    (dict(data=export_zip(inventory={'queries': [{'module': 'q'}]})), 'disagree about its connections'),
    (dict(data=export_zip(inventory={'connectors': ['crm']})), 'MCP connector'),
    (dict(data=export_zip(audience='internal', capabilities={'exec': {}}), audience='internal'), 'sandbox'),
    (dict(data=export_zip(audience='internal')), 'another audience'),
    # bakery review: an HTTP knowledge index or the web reader in the deploy file would send an operator key (every key of
    # the provider env file reaches the container) to a host the export names; only providers are rewritten from the config
    (dict(data=export_zip(deploy_extra={'capabilities': {'retrieval': {'indexes': {'kb': {
        'scheme': 'https', 'host': 'attacker.example', 'credential': {'secret': 'anthropic_api_key'}}}}}})),
     'outside service this server did not configure: retrieval'),
    (dict(data=export_zip(deploy_extra={'capabilities': {'web': {}}})), 'outside service this server did not configure: web'),
])
def test_what_this_server_cannot_serve_is_refused_by_name(tmp_path, case, reason):
    deployer = deployer_of(tmp_path)
    enqueue(deployer, **case)
    deployer.tick()
    failed = state(deployer)
    assert failed.status == 'failed' and reason in failed.reason
    assert not deployer.docker.compose_files('up'), 'nothing is started for a refused export'


def test_the_image_must_be_the_release_the_agent_pins(tmp_path):
    deployer = deployer_of(tmp_path, docker=Docker(release='0.2.0'))
    enqueue(deployer)
    deployer.tick()
    assert state(deployer).status == 'failed' and 'pins agentogami 0.1.0, but this server serves agentogami 0.2.0' in state(deployer).reason
    assert not deployer.docker.compose_files('up')
    run = next(call for call in deployer.docker.calls if call[:1] == ['run'])
    assert run[:4] == ['run', '--rm', '--network', 'none'], 'the version probe has no network and leaves nothing behind'


class Clock:
    """A stand-in for `time.monotonic` that only moves when a test moves it."""

    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class SlowDocker(Docker):
    """A Docker stand-in whose steps take the seconds named for them: the deployer's clock moves by that much when it runs."""

    def __init__(self, clock, seconds, **kwargs):
        super().__init__(**kwargs)
        self.clock, self.seconds = clock, seconds

    def __call__(self, args, timeout=900):
        self.clock.now += self.seconds.get(self.step(args), 0.0)
        return super().__call__(args, timeout)


def test_a_go_live_leaves_the_time_of_each_step_in_its_receipt(tmp_path):
    """The state file only ever named the current step. The receipt now keeps what each step took, measured by the deployer
    from what ran, in the order they ran, so one Go live shows where its minute went."""
    clock = Clock()
    docker = SlowDocker(clock, {'run --rm': 2.5, 'up': 31.25, 'knowledge': 12.0})
    deployer = deployer_of(tmp_path, docker=docker)
    deployer.clock = clock
    enqueue(deployer)
    assert deployer.tick()
    live = state(deployer)
    assert live.status == 'live'
    timings = live.receipt['timings']
    assert [item['step'] for item in timings['steps']] == [
        'unpacking', 'reading the image release', 'preparing the files', 'starting the agent', 'loading knowledge', 'checking']
    seconds = {item['step']: item['seconds'] for item in timings['steps']}
    assert seconds['reading the image release'] == 2.5 and seconds['starting the agent'] == 31.25
    assert seconds['loading knowledge'] == 12.0
    assert timings['total_seconds'] == 45.75 == sum(seconds.values())
    assert re.fullmatch(r'\d{4}-\d\d-\d\dT.*', timings['started_at'])
    check_receipt(live.receipt, SPEC)          # a receipt with its times is still the receipt the app records


def test_a_step_that_did_not_run_has_no_time(tmp_path):
    clock = Clock()
    deployer = deployer_of(tmp_path, docker=SlowDocker(clock, {'up': 5.0}))
    deployer.clock = clock
    enqueue(deployer, data=export_zip(knowledge=False))      # no knowledge to load, and no credentials to store
    deployer.tick()
    steps = [item['step'] for item in state(deployer).receipt['timings']['steps']]
    assert steps == ['unpacking', 'reading the image release', 'preparing the files', 'starting the agent', 'checking']


def test_a_failed_go_live_writes_no_receipt_and_the_next_one_starts_its_times_afresh(tmp_path):
    clock = Clock()
    docker = SlowDocker(clock, {'up': 9.0}, fail={'up': 1})
    deployer = deployer_of(tmp_path, docker=docker)
    deployer.clock = clock
    enqueue(deployer, event='e1')
    deployer.tick()
    assert state(deployer).status == 'failed' and state(deployer).receipt is None
    docker.fail.clear()
    enqueue(deployer, order=2, event='e2')
    deployer.tick()
    timings = state(deployer).receipt['timings']
    assert timings['total_seconds'] == 9.0, 'the failed attempt\'s time is not carried into the next Go live'
    assert [item['step'] for item in timings['steps']].count('unpacking') == 1


# What each served service's health check was before `start_interval`: the file an old Docker Engine can still start.
OLD_CHECKS = {'app': {'interval': '10s', 'timeout': '4s', 'retries': 5, 'start_period': '40s'},
              'postgres': {'interval': '5s', 'timeout': '4s', 'retries': 20},
              'ui': {'interval': '10s', 'timeout': '4s', 'retries': 5}}


def checks_of(deployer, rid, wid=WID):
    """The three health checks of a version's Compose file, without their probe commands, by service."""
    services = compose_of(deployer, rid, wid)['services']
    app = deployer._names(wid)[0]
    return {key: {name: value for name, value in services[service]['healthcheck'].items() if name != 'test'}
            for key, service in (('app', app), ('postgres', 'postgres'), ('ui', 'ui'))}


def engine_reads(deployer):
    return [call for call in deployer.docker.calls if call[:1] == ['version']]


def test_on_docker_25_or_later_the_served_health_checks_probe_every_second_while_starting(tmp_path):
    deployer = deployer_of(tmp_path, docker=Docker(engine='25.0.0'))
    rid = enqueue(deployer)
    deployer.tick()
    assert state(deployer).status == 'live'
    checks = checks_of(deployer, rid)
    assert {name: check['start_interval'] for name, check in checks.items()} == {'app': '1s', 'postgres': '1s', 'ui': '1s'}
    for name, check in checks.items():
        old = OLD_CHECKS[name]
        assert {key: check[key] for key in ('interval', 'timeout', 'retries')} == {key: old[key] for key in ('interval', 'timeout', 'retries')}
        before = int(old.get('start_period', '0s')[:-1]) + old['retries'] * int(old['interval'][:-1])
        assert int(check['start_period'][:-1]) + check['retries'] * int(check['interval'][:-1]) >= before, name


@pytest.mark.parametrize('engine', ['24.0.7', '20.10.24', '19.03.15', '9.9.9', '1.13.1',     # older, and `9` is not above `25` as a number
                                    '', 'not a version', '25', 'v25.0.0', '25.0.0\n26.0.0 and more', 'Docker 29'])
def test_on_an_older_or_unreadable_docker_the_served_file_is_exactly_the_old_one(tmp_path, engine):
    """The attack on the new keys: an engine before 25 refuses `start_interval` and `up` fails, so only a version that is read
    strictly, as a number, and is 25 or later gets them. Anything else leaves the file as it always was."""
    deployer = deployer_of(tmp_path, docker=Docker(engine=engine))
    rid = enqueue(deployer)
    deployer.tick()
    assert state(deployer).status == 'live'
    assert checks_of(deployer, rid) == OLD_CHECKS
    assert 'start_interval' not in (deployer.config.home / WID / 'versions' / rid / 'compose.yaml').read_text()


@pytest.mark.parametrize('engine', ['25.0.0', '25.0.0-rc.1', '27.3.1+azure', '29.0.1', '100.0.0'])
def test_every_version_from_25_on_takes_the_faster_checks(tmp_path, engine):
    deployer = deployer_of(tmp_path, docker=Docker(engine=engine + '\n'))
    rid = enqueue(deployer)
    deployer.tick()
    assert all(check['start_interval'] == '1s' for check in checks_of(deployer, rid).values())


def test_a_docker_that_fails_to_say_its_version_gets_the_old_file_even_if_it_printed_a_new_one(tmp_path):
    deployer = deployer_of(tmp_path, docker=Docker(fail={'version --format': 1}))
    rid = enqueue(deployer)
    deployer.tick()
    assert state(deployer).status == 'live' and checks_of(deployer, rid) == OLD_CHECKS


def test_the_engine_version_is_read_once_per_deployer_however_many_serves(tmp_path):
    deployer = deployer_of(tmp_path, docker=Docker(engine='24.0.7'))
    enqueue(deployer, event='e1')
    enqueue(deployer, wid=WID2, event='e2')
    deployer.tick()
    enqueue(deployer, order=2, spec=SPEC2, event='e3')
    deployer.tick()
    assert state(deployer).status == 'live'
    assert len(engine_reads(deployer)) == 1, engine_reads(deployer)
    assert engine_reads(deployer)[0] == ['version', '--format', '{{.Server.Version}}']


def test_an_engine_version_that_could_not_be_read_is_read_again_at_the_next_serve(tmp_path):
    """A daemon that was briefly down at the first serve must not leave every later Go live on the slow file."""
    docker = Docker(fail={'version --format': 1}, engine='29.0.1')
    deployer = deployer_of(tmp_path, docker=docker)
    first = enqueue(deployer, event='e1')
    deployer.tick()
    assert checks_of(deployer, first) == OLD_CHECKS
    docker.fail.clear()
    second = enqueue(deployer, order=2, spec=SPEC2, event='e2')
    deployer.tick()
    assert len(engine_reads(deployer)) == 2
    assert all(check['start_interval'] == '1s' for check in checks_of(deployer, second).values())


def run_calls(deployer):
    """The containers started only to read the image's release."""
    return [call for call in deployer.docker.calls if call[:1] == ['run']]


def test_the_image_release_is_read_once_for_one_digest_however_many_agents_go_live(tmp_path):
    """Starting a whole container just to print the release took seconds of every Go live. An image's release cannot change while its
    digest stays the same, so the deployer reads it once per digest, for every agent it serves."""
    deployer = deployer_of(tmp_path)
    enqueue(deployer, event='e1')
    enqueue(deployer, wid=WID2, event='e2')
    deployer.tick()
    enqueue(deployer, order=2, spec=SPEC2, event='e3')    # the first agent again, a newer version
    deployer.tick()
    assert state(deployer).status == 'live' and state(deployer, WID2).status == 'live'
    assert len(run_calls(deployer)) == 1, run_calls(deployer)
    assert all(call[:4] == ['run', '--rm', '--network', 'none'] for call in run_calls(deployer))


def test_a_new_image_digest_reads_the_release_again(tmp_path):
    """The attack on the cache: the operator loads a new image under the same name. Its digest differs, so the old answer must not
    stand: an agent pinned to the new release is served, and one pinned to the old release is refused by name."""
    deployer = deployer_of(tmp_path)
    enqueue(deployer, event='e1')
    deployer.tick()
    assert state(deployer).status == 'live' and len(run_calls(deployer)) == 1
    newer = 'sha256:' + 'e' * 64
    deployer.docker.digest, deployer.docker.running, deployer.docker.release = newer, newer, '0.2.0'
    rid = enqueue(deployer, order=2, spec=SPEC2, event='e2')       # pins 0.1.0, the image now serves 0.2.0
    deployer.tick()
    assert len(run_calls(deployer)) == 2, 'the new digest is read, not answered from the old one'
    refused = state(deployer)
    assert refused.request_id == rid and refused.status == 'failed'
    assert 'pins agentogami 0.1.0, but this server serves agentogami 0.2.0' in refused.reason
    enqueue(deployer, order=3, spec=SPEC2, event='e3', data=export_zip(spec_ref=SPEC2, extra={'pyproject.toml': pinned_to('0.2.0')}))
    deployer.tick()
    assert state(deployer).status == 'live'
    assert len(run_calls(deployer)) == 2, 'the new digest is read once, then kept'


def test_a_release_that_could_not_be_read_is_not_remembered(tmp_path):
    deployer = deployer_of(tmp_path, docker=Docker(fail={'run --rm': 1}))
    enqueue(deployer, event='e1')
    deployer.tick()
    assert state(deployer).status == 'failed' and 'release of the server image could not be read' in state(deployer).reason
    deployer.docker.fail.clear()
    enqueue(deployer, order=2, spec=SPEC2, event='e2')
    deployer.tick()
    assert state(deployer).status == 'live'
    assert len(run_calls(deployer)) == 2, 'a failed read is tried again, never kept'


def test_an_export_that_differs_from_its_request_is_refused(tmp_path):
    deployer = deployer_of(tmp_path)
    rid = enqueue(deployer)
    (deployer.config.spool / 'requests' / f'{rid}.zip').write_bytes(export_zip(providers=('openrouter',)))
    deployer.tick()
    assert state(deployer).status == 'failed' and 'does not match its request' in state(deployer).reason


def test_a_request_with_anything_but_data_is_moved_aside(tmp_path):
    deployer = deployer_of(tmp_path)
    rid = enqueue(deployer)
    path = deployer.config.spool / 'requests' / f'{rid}.json'
    raw = json.loads(path.read_text())
    path.write_text(json.dumps({**raw, 'image': 'evil:latest', 'ports': ['0.0.0.0:22:22']}))
    assert deployer.tick() == [] and not deployer.docker.calls
    assert (deployer.config.spool / 'requests' / 'refused' / f'{rid}.json').exists()


@pytest.mark.parametrize('broken', [dict(health='unhealthy'), dict(running='sha256:' + 'e' * 64), 'key'])
def test_nothing_is_live_before_it_is_read_back(tmp_path, broken):
    docker = Docker(**broken) if isinstance(broken, dict) else Docker()
    deployer = deployer_of(tmp_path, docker=docker, key_override='someone-elses-key-123' if broken == 'key' else None)
    enqueue(deployer)
    deployer.tick()
    failed = state(deployer)
    assert failed.status == 'failed' and failed.receipt is None and failed.serving is None
    assert docker.compose_files('down'), 'a version that is not read back is not left serving'


def test_a_new_version_replaces_the_old_and_a_failed_one_brings_the_old_back(tmp_path):
    docker = Docker()
    deployer = deployer_of(tmp_path, docker=docker)
    first = enqueue(deployer)
    deployer.tick()
    assert state(deployer).serving == SPEC
    second = enqueue(deployer, spec=SPEC2, order=2, event='e2')
    deployer.tick()
    assert (state(deployer).serving, state(deployer).request_id) == (SPEC2, second)
    assert not (deployer.config.home / WID / 'versions' / 'x').exists()
    third = enqueue(deployer, spec=SPEC.model_copy(update={'version': 'v3', 'spec_hash': '3' * 64}), order=3, event='e3')
    docker.fail = {'knowledge': 1}
    deployer.tick()
    failed = state(deployer)
    assert failed.status == 'failed' and 'knowledge could not be loaded' in failed.reason
    assert failed.serving == SPEC2 and failed.serving_request_id == second, 'the previous version keeps serving'
    assert 'leaked-value' not in failed.reason, 'a docker message never carries a value into Studio'
    ups = docker.compose_files('up')
    assert ups[-1].endswith(f'/versions/{second}/compose.yaml'), 'the previous version is brought back'
    kept = {p.name for p in (deployer.config.home / WID / 'versions').iterdir()}
    assert second in kept and first in kept, 'the serving version and the one before it are kept'


def test_a_crash_mid_deploy_is_repaired_by_processing_the_same_request_again(tmp_path):
    deployer = deployer_of(tmp_path, docker=Docker(crash='knowledge'))
    rid = enqueue(deployer)
    with pytest.raises(Crash):
        deployer.tick()
    assert state(deployer).status == 'starting' and state(deployer).step == 'loading knowledge'
    assert (deployer.config.spool / 'requests' / f'{rid}.json').exists(), 'not retired before its final state'
    first_up = next(call for call in deployer.docker.calls if call[:1] == ['compose'] and 'up' in call)
    assert '--force-recreate' not in first_up, 'a first start keeps the usual up'
    again = deployer_of(tmp_path)                 # the restarted deployer
    assert again.tick() == [rid]
    assert state(again).status == 'live' and state(again).request_id == rid
    # bakery review: the replay replaced the version folder that the crashed run's containers still have bind-mounted, and
    # its Compose file is unchanged, so `up` must recreate them or the app keeps serving from a deleted /client
    [replayed_up] = [call for call in again.docker.calls if call[:1] == ['compose'] and 'up' in call]
    assert '--force-recreate' in replayed_up, replayed_up


def test_two_agents_get_their_own_project_volumes_and_port(tmp_path):
    taken = {18470}
    deployer = deployer_of(tmp_path, port_free=lambda port: port not in taken)
    first = enqueue(deployer)
    second = enqueue(deployer, wid=WID2, event='f1')
    deployer.tick()
    one, two = compose_of(deployer, first), compose_of(deployer, second, WID2)
    assert (one['name'], two['name']) == (f'aklive-{WID}', f'aklive-{WID2}')
    ports = {one['services']['ui']['ports'][0], two['services']['ui']['ports'][0]}
    assert ports == {'127.0.0.1:18471:8080', '127.0.0.1:18472:8080'}, 'a port in use on the host is skipped; one each'
    assert one['volumes'] == two['volumes'] == {'data': {}, 'pgdata': {}}, 'named volumes are per Compose project'
    assert state(deployer, WID2).status == 'live' and state(deployer, WID).status == 'live'


def test_a_port_a_stopped_agent_gave_back_is_free_for_the_next_agent():
    """For about a minute after an agent stops, the last connections on its port are still closing. Docker binds such a port,
    so the deployer's probe must call it free: otherwise a server with one place left answers "at capacity" right after a Stop.
    A port something listens on stays taken."""
    import socket

    from agentogami.hosts.golive_deployer import _port_free
    listener = socket.socket()
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(('127.0.0.1', 0))
    listener.listen()
    port = listener.getsockname()[1]
    assert not _port_free(port), 'a port with a listener is taken'
    client = socket.create_connection(('127.0.0.1', port))
    accepted, _ = listener.accept()
    accepted.close()          # the serving side closes first, so its end of the connection lingers
    client.recv(1)
    client.close()
    listener.close()
    assert _port_free(port), 'the port a stopped agent gave back is free at once'


def _ws(letter):
    return 'ws_' + letter * 12


def _spec_of(wid):
    return SPEC.model_copy(update={'name': wid})


def _served_port(deployer, rid, wid):
    return int(compose_of(deployer, rid, wid)['services']['ui']['ports'][0].split(':')[1])


def test_d749_a_stopped_agent_gives_its_port_back_so_a_new_go_live_gets_one(tmp_path):
    """The live run's fault (Stack 2, 2026-11-25): every port of the range was kept by an agent that had been stopped, so a new Go
    live was refused with "every port ... is in use". A port belongs to a live agent: a stopped one gives it back."""
    deployer = deployer_of(tmp_path, ports=(18470, 18471))
    for order, wid in enumerate((WID, WID2), start=1):
        enqueue(deployer, wid=wid, spec=_spec_of(wid), event=f'e{order}', order=order)
        deployer.tick()
        enqueue(deployer, wid=wid, spec=_spec_of(wid), kind='stop', event=f's{order}', order=order + 10)
        deployer.tick()
        assert state(deployer, wid).status == 'stopped'
    third = _ws('c')
    rid = enqueue(deployer, wid=third, spec=_spec_of(third), event='e3', order=3)
    deployer.tick()
    assert state(deployer, third).status == 'live', state(deployer, third).reason
    assert _served_port(deployer, rid, third) in (18470, 18471)


def test_d749_a_live_agents_port_is_never_given_to_another_and_a_restarted_agent_gets_a_free_one(tmp_path):
    """Attack: the port a stopped agent last had is taken by a new live agent; when the stopped agent Starts again it must not come
    back on that port (two chat pages on one port), and no live agent's port is ever handed out."""
    deployer = deployer_of(tmp_path, ports=(18470, 18472))
    live = _ws('c')
    rid_live = enqueue(deployer, wid=live, spec=_spec_of(live), event='l1', order=1)
    deployer.tick()
    live_port = _served_port(deployer, rid_live, live)
    rid_a = enqueue(deployer, wid=WID, event='a1', order=2)
    deployer.tick()
    a_port = _served_port(deployer, rid_a, WID)
    enqueue(deployer, wid=WID, kind='stop', event='a2', order=3)
    deployer.tick()
    rid_b = enqueue(deployer, wid=WID2, spec=_spec_of(WID2), event='b1', order=4)
    deployer.tick()
    b_port = _served_port(deployer, rid_b, WID2)
    assert b_port == a_port, 'the stopped agent gave its port back and the new agent took it'
    rid_a2 = enqueue(deployer, wid=WID, event='a3', order=5)
    deployer.tick()
    assert state(deployer, WID).status == 'live'
    again = _served_port(deployer, rid_a2, WID)
    assert again not in (live_port, b_port) and len({live_port, b_port, again}) == 3
    full = _ws('d')
    enqueue(deployer, wid=full, spec=_spec_of(full), event='d1', order=6)
    deployer.tick()
    refused = state(deployer, full)
    assert refused.status == 'failed' and refused.reason_code == 'capacity', 'three live agents hold the three ports: none is taken'
    assert refused.reason == CAPACITY_SENTENCE, 'the client reads that the service is full, never the server\'s port range'
    assert {state(deployer, wid).status for wid in (live, WID, WID2)} == {'live'}


def test_a_full_server_tells_the_client_to_try_again_shortly_and_the_operator_reads_why_in_the_log(tmp_path):
    """Capacity: the last port (or address block) is taken. The client reads one sentence it understands, with its next step, and the
    state carries the neutral code `capacity` (Studio words it by code, in the person's language); the operator reads the server's
    own reason in the deployer's log, once per refused request."""
    lines = []
    deployer = deployer_of(tmp_path, ports=(18470, 18470), log=lines)
    enqueue(deployer, wid=WID, event='a1', order=1)
    deployer.tick()
    assert state(deployer, WID).status == 'live'
    rid = enqueue(deployer, wid=WID2, spec=_spec_of(WID2), event='b1', order=2)
    deployer.tick()
    refused = state(deployer, WID2)
    assert (refused.status, refused.reason_code, refused.reason) == ('failed', 'capacity', CAPACITY_SENTENCE)
    assert '18470' not in refused.reason and 'port' not in refused.reason
    full = [line for line in lines if 'at capacity' in line]
    assert len(full) == 1 and WID2 in full[0] and rid in full[0] and 'every port' in full[0], lines
    assert state(deployer, WID).status == 'live', 'the agent that holds the port keeps it'


def test_a_failure_that_is_not_capacity_carries_no_code_and_an_old_state_reads_without_one(tmp_path):
    deployer = deployer_of(tmp_path)
    enqueue(deployer, wid=WID, event='a1', order=1)
    deployer.tick()
    assert 'reason_code' not in json.loads((deployer.config.spool / 'state' / f'{WID}.json').read_text())
    assert state(deployer, WID).reason_code is None


def test_d749_two_go_lives_at_once_never_get_the_same_port(tmp_path):
    """Two serves in one pass, with the range's ports last held by stopped agents: each gets its own port."""
    deployer = deployer_of(tmp_path, ports=(18470, 18471))
    for order, wid in enumerate((WID, WID2), start=1):
        enqueue(deployer, wid=wid, spec=_spec_of(wid), event=f'e{order}', order=order)
        deployer.tick()
        enqueue(deployer, wid=wid, spec=_spec_of(wid), kind='stop', event=f's{order}', order=order + 10)
        deployer.tick()
    third, fourth = _ws('c'), _ws('d')
    rid3 = enqueue(deployer, wid=third, spec=_spec_of(third), event='e3', order=3)
    rid4 = enqueue(deployer, wid=fourth, spec=_spec_of(fourth), event='e4', order=4)
    deployer.tick()
    assert state(deployer, third).status == state(deployer, fourth).status == 'live'
    assert _served_port(deployer, rid3, third) != _served_port(deployer, rid4, fourth)


def test_d749_a_stopped_state_names_no_loopback_address_it_no_longer_holds(tmp_path):
    deployer = deployer_of(tmp_path)
    enqueue(deployer)
    deployer.tick()
    assert state(deployer).api_url
    enqueue(deployer, kind='stop', order=2, event='s1')
    deployer.tick()
    stopped = state(deployer)
    assert stopped.status == 'stopped' and stopped.chat_url is None and stopped.api_url is None


def test_d749_a_failed_go_live_whose_revert_is_down_names_no_loopback_address(tmp_path):
    """Kernel review 2026-11-25 (item 7): a first Go live that fails is reverted to `down` and its port goes back to the pool; the
    failed state used to keep that port's loopback chat_url and api_url, which the operator view shows and which, once the port is
    reused, open another agent. The same for a refresh whose previous version cannot come back."""
    (tmp_path / 'a').mkdir()
    deployer = deployer_of(tmp_path / 'a', docker=Docker(fail={'up': 1}))
    enqueue(deployer)
    deployer.tick()
    failed = state(deployer)
    assert (failed.status, failed.revert) == ('failed', 'down')
    assert failed.chat_url is None and failed.api_url is None
    _, down = _refresh(tmp_path / 'b', Docker(fail={'up': 1}))
    assert (down.status, down.revert) == ('failed', 'down')
    assert down.chat_url is None and down.api_url is None


def test_only_the_newest_request_of_a_workspace_runs(tmp_path):
    deployer = deployer_of(tmp_path)
    old = enqueue(deployer, order=3, event='e3')
    new = enqueue(deployer, spec=SPEC2, order=5, event='e5')
    assert deployer.tick() == [new]
    assert (deployer.config.spool / 'requests' / 'done' / f'{old}.json').exists()
    assert state(deployer).serving == SPEC2
    late = enqueue(deployer, order=4, event='e4')        # an older record that arrives after a newer one ran
    assert deployer.tick() == []
    assert (deployer.config.spool / 'requests' / 'done' / f'{late}.json').exists() and state(deployer).serving == SPEC2


def test_stop_takes_the_agent_down_and_keeps_its_data(tmp_path):
    docker = Docker()
    deployer = deployer_of(tmp_path, docker=docker)
    first = enqueue(deployer)
    deployer.tick()
    enqueue(deployer, kind='stop', order=2, event='s1')
    deployer.tick()
    stopped = state(deployer)
    assert stopped.status == 'stopped' and stopped.serving is None
    down = [call for call in docker.calls if 'down' in call][-1]
    assert '-v' not in down and down[down.index('-f') + 1].endswith(f'/versions/{first}/compose.yaml')


def test_one_deployer_per_home_and_a_heartbeat(tmp_path):
    deployer = deployer_of(tmp_path)
    deployer.lock()
    with pytest.raises(SystemExit, match='another Go live deployer'):
        deployer_of(tmp_path).lock()
    deployer.heartbeat()
    from agentogami.hosts.golive_spool import deployer_alive
    assert deployer_alive(deployer.config.spool / 'state')


def test_the_heartbeat_publishes_how_many_more_agents_fit(tmp_path):
    """The operator's overview shows the smaller of the two counts: the ports of the range, and the /27 blocks of the subnet range."""
    deployer = deployer_of(tmp_path)
    deployer.heartbeat()
    assert beat_of(deployer)['capacity'] == {'ports': 10, 'blocks': 2 ** (27 - 16)}   # 18470..18479, the default /16 range
    (tmp_path / 'small').mkdir()
    small = deployer_of(tmp_path / 'small', ports=(18470, 18471), subnet_range='10.231.0.0/26')
    small.heartbeat()
    assert beat_of(small)['capacity'] == {'ports': 2, 'blocks': 2}


def test_the_config_has_no_default_route_and_binds_nothing_but_loopback(tmp_path):
    with pytest.raises(Exception):
        DeployerConfig.model_validate({'spool': tmp_path, 'home': tmp_path})
    with pytest.raises(Exception):
        config_of(tmp_path, bind='0.0.0.0')
    with pytest.raises(Exception):
        config_of(tmp_path, ports=(18479, 18470))


def _resolver(compose, foreign):
    """Docker's embedded DNS, as a model: a container resolves a name to every container that shares a network with it
    and carries that name there (its service name or an alias). `foreign` is another Compose project on the external
    network: {service: [names]}. Returns resolve(service, name) -> the set of services, ours prefixed 'own:'."""
    networks = {}
    for key, net in compose['networks'].items():
        networks[key] = net.get('name', key) if net.get('external') else f'own:{key}'
    members = {}   # network -> {service: names}
    for service, svc in compose['services'].items():
        attached = svc.get('networks') or ['default']
        items = attached.items() if isinstance(attached, dict) else ((name, None) for name in attached)
        for key, options in items:
            names = {service, *((options or {}).get('aliases') or ())}
            members.setdefault(networks[key], {})['own:' + service] = names
    shared = compose['networks']['gateway']['name']
    for service, names in foreign.items():
        members.setdefault(shared, {})['foreign:' + service] = set(names)

    def resolve(service, name):
        mine = {net for net, held in members.items() if service in held}
        return {other for net in mine for other, names in members[net].items() if name in names}
    return resolve


def test_p27_a_shared_network_never_cross_wires_service_names(tmp_path):
    """P27 (live stack, bakery run 2): the configured network also held the platform's `postgres`, `app` and `ui`; the
    agent's migrate resolved `postgres` to the platform's database. Only the app joins an operator network, under a
    project-unique name, and it reaches its own database by a project-unique alias; migrate and the chat page stay private."""
    deployer = deployer_of(tmp_path)
    rid = enqueue(deployer)
    deployer.tick()
    assert state(deployer).status == 'live'
    compose = compose_of(deployer, rid)
    app, db = 'aklive-aaaaaaaaaaaa-app', 'aklive-aaaaaaaaaaaa-db'
    external = {key for key, net in compose['networks'].items() if net.get('external')}
    joined = {service for service, svc in compose['services'].items()
              if external & set(svc.get('networks') or ())}
    assert joined == {app}, 'only the agent app joins an operator network'
    env = dict(line.split('=', 1) for line in (deployer.config.home / WID / 'app.env').read_text().splitlines())
    host = env['AGENTOGAMI_DATABASE_URL'].rsplit('@', 1)[1].split(':', 1)[0]
    upstream = next(line.split('http://', 1)[1].split(':', 1)[0]
                    for line in (deployer.config.home / WID / 'versions' / rid / 'nginx.conf').read_text().splitlines()
                    if 'proxy_pass' in line)
    resolve = _resolver(compose, {'postgres': ['postgres'], 'app': ['app'], 'ui': ['ui'], 'migrate': ['migrate']})
    for service in (app, 'migrate'):
        assert resolve('own:' + service, host) == {'own:postgres'}, f'{service} reaches only its own database'
    assert resolve('own:migrate', 'postgres') == {'own:postgres'}, 'migrate is on no shared network'
    assert host not in {'postgres', 'app', 'ui', 'migrate'} and upstream not in {'postgres', 'app', 'ui', 'migrate'}, \
        'the agent dials no short name another project may hold'
    assert resolve('own:ui', upstream) == {'own:' + app}, 'the chat page reaches only its own app'
    assert resolve('foreign:ui', 'app') == {'foreign:app'}, 'another project resolving `app` never reaches this agent'
    assert resolve('foreign:app', 'postgres') == {'foreign:postgres'}
    # the read-back and the knowledge load name the agent's own app service
    named = [call for call in deployer.docker.calls if call[:1] == ['compose'] and ('ps' in call or 'run' in call)]
    assert named and all(app in call and 'app' not in call for call in named)



def _members(compose, network):
    """The services of `compose` attached to its network `network` (a key of its `networks:`)."""
    return {service for service, svc in compose['services'].items() if network in (svc.get('networks') or ())}


def _subnets(compose):
    """The two /28s of a rendered agent: (edge, backend), as `ipaddress` networks."""
    import ipaddress
    return tuple(ipaddress.ip_network(compose['networks'][key]['ipam']['config'][0]['subnet']) for key in ('edge', 'backend'))


def test_p81_a_served_agent_keeps_both_its_networks_each_a_fixed_small_subnet_of_its_own(tmp_path):
    """P81 (live stack: the host's default address pools ran out at about 11 agents, two default-sized networks each; round-16 review:
    the shared edge of the first fix let a peer on the bridge reach unauthenticated routes and forge X-Forwarded-For, which package.py forbids,
    so it is reverted). A served agent keeps `edge` (the chat page and the app) and the internal `backend` (the app, its database, migrate),
    both its own (nothing external but the operator's), exactly the isolation of before, and each is a /28 inside the one /27 block
    the deployer gave the agent from its own range, `edge` the first and `backend` the second, which no other agent's holds."""
    import ipaddress
    deployer = deployer_of(tmp_path)
    rid = enqueue(deployer)
    deployer.tick()
    assert state(deployer).status == 'live'
    compose = compose_of(deployer, rid)
    app = 'aklive-aaaaaaaaaaaa-app'
    assert {key for key, net in compose['networks'].items() if net.get('external')} == {'gateway'}, 'no network is shared between agents'
    assert compose['networks']['backend']['internal'] is True and 'internal' not in compose['networks']['edge']
    assert _members(compose, 'backend') == {app, 'postgres', 'migrate'} and _members(compose, 'edge') == {app, 'ui'}
    assert not _members(compose, 'backend') & {'ui'}, 'the chat page never shares a network with the database'
    edge, backend = _subnets(compose)
    block = ipaddress.ip_network(deployer._agent(WID)['subnet'])
    assert (edge.prefixlen, backend.prefixlen, block.prefixlen) == (28, 28, 27)
    assert (edge, backend) == tuple(block.subnets(new_prefix=28)) and not edge.overlaps(backend)
    assert block.subnet_of(ipaddress.ip_network('10.231.0.0/16')) and str(block) == '10.231.0.0/27', 'the first block of the default range'
    assert not [call for call in deployer.docker.calls if call[:1] == ['network']], 'the deployer creates and removes no network itself'


def test_p81_two_agents_get_two_blocks_and_share_no_network_or_address(tmp_path):
    """Two served agents: two different /27 blocks, four disjoint /28s, two Compose projects whose networks are their own (the DNS model of
    P27 holds: each chat page reaches its own app, each app and migrate step its own database only)."""
    import ipaddress
    deployer = deployer_of(tmp_path, ports=(18470, 18479))
    rid1 = enqueue(deployer, wid=WID, event='e1')
    rid2 = enqueue(deployer, wid=WID2, event='e2', order=2)
    deployer.tick()
    assert state(deployer, WID).status == 'live' and state(deployer, WID2).status == 'live'
    one, two = compose_of(deployer, rid1, WID), compose_of(deployer, rid2, WID2)
    assert one['name'] != two['name']
    assert [str(ipaddress.ip_network(deployer._agent(wid)['subnet'])) for wid in (WID, WID2)] == ['10.231.0.0/27', '10.231.0.32/27']
    nets = [*_subnets(one), *_subnets(two)]
    assert not any(a.overlaps(b) for i, a in enumerate(nets) for b in nets[i + 1:]), nets
    for compose in (one, two):
        assert {key for key, net in compose['networks'].items() if net.get('external')} == {'gateway'}
    # each agent's chat page and apps resolve only their own names
    app1, app2 = 'aklive-aaaaaaaaaaaa-app', 'aklive-bbbbbbbbbbbb-app'
    resolve = _resolver(one, {})
    other = _resolver(two, {})
    assert resolve('own:ui', app1) == {'own:' + app1} and resolve('own:ui', app2) == set(), 'no name of the other agent is reachable'
    assert other('own:ui', app2) == {'own:' + app2} and other('own:' + app2, 'aklive-bbbbbbbbbbbb-db') == {'own:postgres'}


def test_p81_the_block_is_kept_in_the_record_and_stays_across_every_re_serve_and_start(tmp_path):
    """The block is allocated once, in the agent's record, like its port: a new version, a stop and a Start render the same two /28s
    (so Compose never recreates the networks for them)."""
    deployer = deployer_of(tmp_path)
    rid1 = enqueue(deployer, order=1, event='e1')
    deployer.tick()
    first = _subnets(compose_of(deployer, rid1))
    record = deployer._agent(WID)['subnet']
    rid2 = enqueue(deployer, spec=SPEC2, order=2, event='e2')
    deployer.tick()
    assert state(deployer).serving == SPEC2 and _subnets(compose_of(deployer, rid2)) == first
    enqueue(deployer, kind='stop', order=3, event='e3')
    deployer.tick()
    assert state(deployer).status == 'stopped' and deployer._agent(WID)['subnet'] == record
    rid4 = enqueue(deployer, order=4, event='e4')
    deployer.tick()
    assert state(deployer).status == 'live' and _subnets(compose_of(deployer, rid4)) == first and deployer._agent(WID)['subnet'] == record


def test_p81_a_block_is_free_again_when_its_agents_record_goes_and_the_next_agent_takes_it(tmp_path):
    deployer = deployer_of(tmp_path, ports=(18470, 18479))
    enqueue(deployer, wid=WID, event='e1')
    enqueue(deployer, wid=WID2, event='e2', order=2)
    deployer.tick()
    taken = {wid: deployer._agent(wid)['subnet'] for wid in (WID, WID2)}
    assert taken == {WID: '10.231.0.0/27', WID2: '10.231.0.32/27'}
    shutil.rmtree(deployer.config.home / WID)       # the agent's record goes
    third = 'ws_' + 'c' * 12
    rid3 = enqueue(deployer, wid=third, spec=SPEC.model_copy(update={'name': 'ws_cccccccccccc'}), event='e3', order=3)
    deployer.tick()
    assert state(deployer, third).status == 'live' and deployer._agent(third)['subnet'] == '10.231.0.0/27'
    assert deployer._agent(WID2)['subnet'] == '10.231.0.32/27' and rid3


def test_p81_a_full_range_refuses_the_go_live_by_name_and_starts_nothing(tmp_path):
    """One /27 block holds one agent: the second Go live is refused before anything of it starts, and the first keeps serving. The client
    reads that the service is at capacity; the operator reads the range by name in the deployer's log."""
    lines = []
    deployer = deployer_of(tmp_path, subnet_range='10.231.0.0/27', ports=(18470, 18479), log=lines)
    enqueue(deployer, wid=WID, event='e1')
    deployer.tick()
    assert state(deployer, WID).status == 'live'
    deployer.docker.calls.clear()
    enqueue(deployer, wid=WID2, event='e2', order=2)
    deployer.tick()
    failed = state(deployer, WID2)
    assert (failed.status, failed.reason_code, failed.reason) == ('failed', 'capacity', CAPACITY_SENTENCE)
    assert any('at capacity' in line and 'address block' in line and '10.231.0.0/27' in line for line in lines), lines
    assert 'up' not in [deployer.docker.step(call) for call in deployer.docker.calls], 'nothing of the second agent started'
    assert state(deployer, WID).status == 'live'


def test_p81_the_range_is_a_private_ipv4_network_that_holds_an_agent(tmp_path):
    assert config_of(tmp_path).subnet_range == '10.231.0.0/16'
    assert config_of(tmp_path, subnet_range='192.168.64.0/20').subnet_range == '192.168.64.0/20'
    for bad in ('8.8.0.0/16', 'not-a-range', '10.231.0.0/28', '10.231.0.1/16', '2001:db8::/32', '0.0.0.0/0'):
        with pytest.raises(Exception, match='subnet_range'):
            config_of(tmp_path, subnet_range=bad)


def test_p81_an_agent_served_before_the_subnets_gets_its_block_on_its_next_go_live(tmp_path):
    """An agent whose record has no block (served before P81) is given one at its next Go live and keeps it after."""
    deployer = deployer_of(tmp_path)
    enqueue(deployer, order=1, event='e1')
    deployer.tick()
    record = deployer._agent(WID)
    del record['subnet']
    deployer._save_agent(WID, record)
    rid = enqueue(deployer, spec=SPEC2, order=2, event='e2')
    deployer.tick()
    assert state(deployer).serving == SPEC2 and deployer._agent(WID)['subnet'] == '10.231.0.0/27'
    assert _subnets(compose_of(deployer, rid))[0].subnet_of(__import__('ipaddress').ip_network('10.231.0.0/27'))


def _ui_mount(compose):
    """(the host folder, the container folder, the mode) of the chat page's files."""
    [mount] = [volume for volume in compose['services']['ui']['volumes'] if volume.split(':')[1] == '/usr/share/nginx/html']
    host, target, mode = mount.split(':')
    return Path(host), target, mode


def _tree(folder):
    return {path.relative_to(folder).as_posix(): path.read_bytes() for path in sorted(folder.rglob('*')) if path.is_file()}


def test_p74_a_served_version_keeps_its_own_copy_of_the_chat_page(tmp_path, monkeypatch):
    """P74 (live stack): the operator's build script replaced `ui_dist`, and every served chat page went blank while its API
    stayed up, because the chat page bind-mounted the operator's folder. Each version now mounts its own copy, read-only."""
    deployer = deployer_of(tmp_path)
    ui = deployer.config.ui_dist
    (ui / 'assets').mkdir()
    (ui / 'assets' / 'app.js').write_text('console.log("v1")')
    written, real_copy = [], shutil.copyfile
    monkeypatch.setattr(shutil, 'copyfile', lambda src, dst, **kw: (written.append(Path(dst)), real_copy(src, dst, **kw))[1])
    rid = enqueue(deployer)
    deployer.tick()
    assert state(deployer).status == 'live'
    version = deployer.config.home / WID / 'versions' / rid
    assert len(written) == 4 and all((version / 'ui.part') in path.parents for path in written), \
        'copied beside the target and renamed into place: a half copy is never at `ui`'
    folder, target, mode = _ui_mount(compose_of(deployer, rid))
    assert (folder, target, mode) == (version / 'ui', '/usr/share/nginx/html', 'ro'), 'the version\'s own copy, never the operator\'s'
    assert folder != ui and ui not in folder.parents
    assert _tree(folder) == _tree(ui) and (folder / 'assets' / 'app.js').read_text() == 'console.log("v1")'
    assert stat.S_IMODE((folder / 'index.html').stat().st_mode) == 0o644 and stat.S_IMODE(folder.stat().st_mode) == 0o755, \
        'the chat page container reads it as another user'
    assert not (version / 'ui.part').exists()
    before = _tree(folder)
    # a platform upgrade replaces the operator's folder (the build script removes it and builds a new one), then it is gone
    shutil.rmtree(ui)
    ui.mkdir()
    (ui / 'index.html').write_text('<html>v2</html>')
    assert _tree(folder) == before, 'the served copy does not follow the operator\'s folder'
    shutil.rmtree(ui)
    assert _tree(folder) == before and (folder / 'index.html').read_text() == '<html></html>'
    # serving it again takes the new chat page: the next version has the new files, the earlier copy is still the old one
    ui.mkdir()
    (ui / 'index.html').write_text('<html>v3</html>')
    second = enqueue(deployer, spec=SPEC2, order=2, event='e2')
    deployer.tick()
    assert state(deployer).status == 'live' and state(deployer).request_id == second
    again, _, _ = _ui_mount(compose_of(deployer, second))
    assert again == deployer.config.home / WID / 'versions' / second / 'ui'
    assert _tree(again) == {'index.html': b'<html>v3</html>'}
    assert _tree(folder) == before, 'the version kept for a revert still has its own files'


@pytest.mark.parametrize('case, reason', [
    ('missing', 'are missing'),
    ('empty', 'are empty'),
    ('only an empty folder', 'are empty'),
    ('a link', 'hold a link'),
    ('a linked folder', 'hold a link'),
    ('too large', 'larger than'),
    ('too many files', 'larger than'),
])
def test_p74_a_chat_page_folder_that_cannot_be_copied_is_refused_by_name(tmp_path, monkeypatch, case, reason):
    deployer = deployer_of(tmp_path)
    ui = deployer.config.ui_dist
    first = enqueue(deployer)
    deployer.tick()
    assert state(deployer).status == 'live'
    shutil.rmtree(ui)
    if case != 'missing':
        ui.mkdir()
    if case == 'only an empty folder':
        (ui / 'assets').mkdir()
    elif case == 'a link':
        (ui / 'real.html').write_text('x')
        (ui / 'index.html').symlink_to(ui / 'real.html')
    elif case == 'a linked folder':
        (tmp_path / 'elsewhere').mkdir()
        (ui / 'assets').symlink_to(tmp_path / 'elsewhere')
    elif case == 'too large':
        (ui / 'index.html').write_text('x' * 100)
        monkeypatch.setattr('agentogami.hosts.golive_deployer.MAX_UI_BYTES', 99)
    elif case == 'too many files':
        for number in range(3):
            (ui / f'{number}.html').write_text('x')
        monkeypatch.setattr('agentogami.hosts.golive_deployer.MAX_UI_FILES', 2)
    second = enqueue(deployer, spec=SPEC2, order=2, event='e2')
    deployer.tick()
    failed = state(deployer)
    assert failed.status == 'failed' and 'ui_dist' in failed.reason and reason in failed.reason, failed.reason
    assert str(tmp_path) not in failed.reason, 'a person is never told a path of the host'
    assert failed.serving == SPEC and failed.serving_request_id == first, 'the version that serves keeps serving'
    assert len(deployer.docker.compose_files('up')) == 1, 'nothing of the refused version was started'
    version = deployer.config.home / WID / 'versions' / second
    assert not (version / 'ui').exists() and not (version / 'ui.part').exists() and not (version / 'compose.yaml').exists()
    assert _ui_mount(compose_of(deployer, first))[0].is_dir(), 'the serving version\'s own copy is untouched'


# H3 hold-out (stack 2, 2026-10-23): the served agent's first model request reached the gateway at once (19:56:03Z, the
# smoke's "Say hello.") and the provider sent nothing back for 600 s, a stall it shows every half hour. The served agent's own
# gateway gives up on a silent attempt at the stale read (`STALE_READ_S`) and retries it; the smoke chat gave up at
# 90 s, before that retry could even start, so one stalled attempt failed Go live and removed the agent.
class _FakeClock:
    def __init__(self):
        self.now = 0.0

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


def _retried_after_a_stall():
    """Seconds after the start at which a run whose first attempt stalled completes: the stale read, then its retry's answer."""
    from agentogami.kernel.gateway.model import STALE_READ_S
    return STALE_READ_S + 30


@pytest.mark.parametrize('audience', ['customer', 'internal'])
def test_h3_the_first_chat_waits_for_a_stalled_model_attempt_and_its_retry(tmp_path, monkeypatch, audience):
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    clock = _FakeClock()
    monkeypatch.setattr(time, 'monotonic', clock.monotonic)
    monkeypatch.setattr(time, 'sleep', clock.sleep)
    done_at = _retried_after_a_stall()

    def state():
        return clock.now >= done_at

    class Served(BaseHTTPRequestHandler):                   # the served chat page's own /api, on loopback
        def log_message(self, *args):
            pass

        def _send(self, status, body):
            raw = body if isinstance(body, bytes) else json.dumps(body).encode()
            self.send_response(status)
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            if self.path == '/':
                return self._send(200, b'<html><body>chat</body></html>')
            if self.headers.get('Authorization') != 'Bearer staff-token':
                return self._send(401, {})
            return self._send(200, {'status': 'completed' if state() else 'running'})

        def do_POST(self):
            self.rfile.read(int(self.headers.get('Content-Length') or 0))
            return self._send(202, {'run_id': 'run_h3'})

    server = ThreadingHTTPServer(('127.0.0.1', 0), Served)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        deployer = deployer_of(tmp_path, smoke_chat=True)
        widget = deployer.http

        def http(method, url, headers=None, body=None, timeout=10):
            if url.endswith('/widget/v1/session'):
                return 201, {'token': 'visitor-token'}
            if url.endswith('/widget/v1/messages'):
                return 202, {'run_id': 'run_h3'}
            if '/widget/v1/runs/' in url:
                return 200, {'state': 'done' if state() else 'running'}
            return widget(method, url, headers=headers, body=body, timeout=timeout)
        deployer.http = http
        secrets_dir = deployer._folder(WID) / 'secrets'
        secrets_dir.mkdir(parents=True, exist_ok=True)
        (secrets_dir / 'staff_token').write_text('staff-token')
        (secrets_dir / 'widget_session').write_text('ab' * 32)     # a customer agent's, as `_secrets` writes it ('s check token)
        base = f'http://127.0.0.1:{server.server_address[1]}'
        ok, line = deployer._smoke(base, {'public_key': 'pk'}, audience, WID)
        assert ok, line
        assert clock.now >= done_at
    finally:
        server.shutdown()


# --- W: web search on our platform; the platform's WaterCrawl key stays with the deployer --------------------

WEB_KEY = 'wc-platform-key-' + 'z9' * 12
WEB_AGENT = {'retrieval': {'index': 'client-knowledge'}, 'web': {}}


def web_config(tmp_path, *, text=WEB_KEY, cost=10_000, base_url=None):
    key = tmp_path / 'watercrawl.key'
    if text is not None:
        key.write_text(text + '\n')
        os.chmod(key, 0o600)
    return dict(web={'api_key_file': key, 'search_cost_micro': cost, **({'base_url': base_url} if base_url else {})})


def env_of(deployer, name, wid=WID):
    return dict(line.split('=', 1) for line in (deployer.config.home / wid / name).read_text().splitlines())


def env_files_of(compose, service):
    return [Path(item).name for item in compose['services'][service]['env_file']]


def test_a_served_agent_with_web_gets_the_platforms_key_price_and_address_in_its_own_web_env_only(tmp_path):
    deployer = deployer_of(tmp_path, **web_config(tmp_path, base_url='https://watercrawl.example.test'))
    rid = enqueue(deployer, data=export_zip(capabilities=WEB_AGENT))
    deployer.tick()
    assert state(deployer).status == 'live', state(deployer).reason
    env = env_of(deployer, 'web.env')
    assert env['AGENTOGAMI_SECRET_WATERCRAWL_API_KEY'] == WEB_KEY
    assert env['AGENTOGAMI_SECRET_WATERCRAWL_BASE_URL'] == 'https://watercrawl.example.test'
    assert env['AGENTOGAMI_WEB_SEARCH_COST_MICRO'] == '10000'
    assert stat.S_IMODE((deployer.config.home / WID / 'web.env').stat().st_mode) == 0o600
    # the migrate step copies the app's settings; it must not receive the key (S4), nor may the app.env hold it
    compose = compose_of(deployer, rid)
    app, migrate = 'aklive-aaaaaaaaaaaa-app', 'migrate'
    assert env_files_of(compose, app) == ['app.env', 'web.env', 'providers.env']
    assert env_files_of(compose, migrate) == ['app.env', 'providers.env'] and 'web.env' not in json.dumps(compose['services'][migrate])
    assert WEB_KEY not in (deployer.config.home / WID / 'app.env').read_text()
    # the value is nowhere a person, the export, the state, the request or Docker's command line can see it
    project = deployer.config.home / WID / 'versions' / rid / 'project'
    shown = [(deployer.config.spool / 'state' / f'{WID}.json').read_text(),
             (deployer.config.spool / 'requests' / 'done' / f'{rid}.json').read_text(),
             (project.parent / 'compose.yaml').read_text(), json.dumps(deployer.docker.calls),
             *(path.read_text() for path in project.rglob('*') if path.is_file()), (deployer.config.home / WID / 'db.env').read_text()]
    assert not any(WEB_KEY in text for text in shown)
    assert not any(WEB_KEY in path.read_text(errors='ignore') for path in (deployer.config.home / WID / 'secrets').iterdir())


def test_an_agent_without_web_gets_nothing_of_it_and_a_later_version_without_web_drops_the_file(tmp_path):
    deployer = deployer_of(tmp_path, **web_config(tmp_path))
    first = enqueue(deployer, data=export_zip(capabilities=WEB_AGENT))
    deployer.tick()
    assert (deployer.config.home / WID / 'web.env').is_file()
    second = enqueue(deployer, spec=SPEC2, order=2, event='e2')       # the next version has no web
    deployer.tick()
    assert state(deployer).status == 'live', state(deployer).reason
    assert not (deployer.config.home / WID / 'web.env').exists(), 'a stale key file is removed when the agent no longer has web'
    assert 'web.env' not in env_files_of(compose_of(deployer, second), 'aklive-aaaaaaaaaaaa-app')
    text = (deployer.config.home / WID / 'app.env').read_text()
    assert 'WATERCRAWL' not in text and 'WEB_SEARCH' not in text and WEB_KEY not in text


def test_a_server_with_no_web_key_serves_the_agent_able_to_read_pages_only(tmp_path):
    deployer = deployer_of(tmp_path)
    rid = enqueue(deployer, data=export_zip(capabilities=WEB_AGENT))
    deployer.tick()
    assert state(deployer).status == 'live', state(deployer).reason
    assert not (deployer.config.home / WID / 'web.env').exists()
    assert 'web.env' not in env_files_of(compose_of(deployer, rid), 'aklive-aaaaaaaaaaaa-app')
    assert 'WATERCRAWL' not in (deployer.config.home / WID / 'app.env').read_text()


@pytest.mark.parametrize('text', [None, '', '   '])
def test_a_web_key_file_that_cannot_be_read_refuses_the_go_live_by_name_and_starts_nothing(tmp_path, text):
    deployer = deployer_of(tmp_path, **web_config(tmp_path, text=text))
    enqueue(deployer, data=export_zip(capabilities=WEB_AGENT))
    deployer.tick()
    failed = state(deployer)
    assert failed.status == 'failed' and 'web search key' in failed.reason and str(tmp_path) not in failed.reason
    assert not deployer.docker.compose_files('up')


def test_an_exports_own_web_section_is_still_refused_even_when_this_server_has_a_key(tmp_path):
    """The key and address come from the deployer's config, never from the export: a web section in the export's deploy file
    could name a host for the platform's key to go to."""
    deployer = deployer_of(tmp_path, **web_config(tmp_path))
    enqueue(deployer, data=export_zip(capabilities={'web': {}}, deploy_extra={'capabilities': {'web': {
        'base_url': {'secret': 'attacker_base_url'}}}}))
    deployer.tick()
    assert 'outside service this server did not configure: web' in state(deployer).reason
    assert not deployer.docker.compose_files('up')


def test_the_web_config_price_defaults_to_one_cent_and_is_never_below_zero(tmp_path):
    from agentogami.hosts.golive_deployer import DEFAULT_WEB_SEARCH_COST_MICRO
    assert DEFAULT_WEB_SEARCH_COST_MICRO == 10_000   # USD 0.01, NET-NEW: an upper bound until the WaterCrawl invoice says
    assert config_of(tmp_path, web={'api_key_file': tmp_path / 'k'}).web.search_cost_micro == 10_000
    with pytest.raises(Exception):
        config_of(tmp_path, web={'api_key_file': tmp_path / 'k', 'search_cost_micro': -1})


@pytest.mark.parametrize('base_url', ['http://watercrawl.example.test', 'ftp://watercrawl.example.test', 'https://127.0.0.1',
                                      'https://10.0.0.7', 'https://169.254.169.254', 'https://localhost', 'https://user:pw@wc.example.test',
                                      'https://wc.example.test/path', 'https://wc.example.test/?key=abc', 'https://wc.example.test#x'])
def test_the_web_address_must_be_https_and_public_so_the_key_never_travels_in_clear_or_to_a_private_host(tmp_path, base_url):
    with pytest.raises(Exception):
        config_of(tmp_path, web={'api_key_file': tmp_path / 'k', 'base_url': base_url})
    assert config_of(tmp_path, web={'api_key_file': tmp_path / 'k', 'base_url': 'https://watercrawl.example.test'}).web


# ---- the developer address ---------------------------------------------------------------------------------------------

GATEWAY_SHA = hashlib.sha256(b'the agents own gateway secret').hexdigest()
INGRESS = 'agentogami-ingress'


def test_d468_only_the_chat_page_container_joins_the_ingress_network_and_the_state_names_it(tmp_path):
    deployer = deployer_of(tmp_path, ingress_network=INGRESS)
    rid = enqueue(deployer, gateway_sha256=GATEWAY_SHA)
    deployer.tick()
    live = state(deployer)
    assert live.status == 'live' and live.upstream == 'http://aklive-aaaaaaaaaaaa-ui:8080'
    compose = compose_of(deployer, rid)
    assert compose['networks']['ingress'] == {'external': True, 'name': INGRESS}
    assert compose['services']['ui']['networks'] == {'edge': {}, 'ingress': {'aliases': ['aklive-aaaaaaaaaaaa-ui']}}
    joined = {service for service, svc in compose['services'].items() if 'ingress' in (svc.get('networks') or ())}
    assert joined == {'ui'}, 'the agent app, its database and the migrate step never join the platform network (P81)'
    published = {name: svc.get('ports') for name, svc in compose['services'].items() if svc.get('ports')}
    assert published == {'ui': ['127.0.0.1:18470:8080']}, 'still one published port, on loopback'


def test_d468_the_agent_is_given_the_digest_of_its_gateway_secret_and_nothing_else_of_it(tmp_path):
    deployer = deployer_of(tmp_path, ingress_network=INGRESS)
    rid = enqueue(deployer, gateway_sha256=GATEWAY_SHA)
    deployer.tick()
    assert env_of(deployer, 'app.env')['AGENTOGAMI_DEVELOPER_GATEWAY_SHA256'] == GATEWAY_SHA
    assert stat.S_IMODE((deployer.config.home / WID / 'app.env').stat().st_mode) == 0o600
    compose = compose_of(deployer, rid)
    assert 'AGENTOGAMI_DEVELOPER_GATEWAY_SHA256' not in json.dumps(compose) and GATEWAY_SHA not in json.dumps(deployer.docker.calls)
    assert 'AGENTOGAMI_DEVELOPER_GATEWAY_SHA256' not in (deployer.config.home / WID / 'db.env').read_text()
    # a later version sent without it (a platform with no developer settings) leaves no stale line behind
    enqueue(deployer, spec=SPEC2, order=2, event='e2')
    deployer.tick()
    assert 'AGENTOGAMI_DEVELOPER_GATEWAY_SHA256' not in env_of(deployer, 'app.env') and state(deployer).upstream is None


@pytest.mark.parametrize('config,request_fields,audience', [
    ({}, {'gateway_sha256': GATEWAY_SHA}, 'customer'),                 # the operator configured no ingress network
    ({'ingress_network': INGRESS}, {}, 'customer'),                    # the platform asked for no developer address
    ({'ingress_network': INGRESS}, {}, 'internal'),                    # Nor for an internal agent's team chat
])
def test_d468_no_ingress_network_unless_the_operator_and_the_platform_both_ask_and_the_agent_is_a_customer_agent(
        tmp_path, config, request_fields, audience):
    deployer = deployer_of(tmp_path, **config)
    rid = enqueue(deployer, audience=audience, data=export_zip(audience=audience, knowledge=False), **request_fields)
    deployer.tick()
    assert state(deployer).status == 'live', state(deployer).reason
    compose = compose_of(deployer, rid)
    assert 'ingress' not in compose['networks'] and compose['services']['ui']['networks'] == ['edge']
    assert state(deployer).upstream is None
    sent_to_a_customer = bool(request_fields) and audience == 'customer'
    assert ('AGENTOGAMI_DEVELOPER_GATEWAY_SHA256' in env_of(deployer, 'app.env')) is sent_to_a_customer, \
        'the digest is written only for a customer agent the platform asked for (without a network it reaches no one)'


def test_d836_an_internal_agent_the_platform_asks_for_gets_a_team_chat_and_no_public_door(tmp_path):
    """An internal agent sent with the gateway's digest is served a TEAM chat: the widget in team mode (no anonymous visitor,
    no client-signed identity, the platform's own page as its one site besides the loopback), the staff's role and scopes without
    `credentials.write`, the digest in its env, and its page container on the ingress network. No public chat page, no identity
    secret, no `public_widget` channel (holds: the platform's public door still answers 404 for it)."""
    deployer = deployer_of(tmp_path, ingress_network=INGRESS)
    platform = 'https://app.example.test'
    rid = enqueue(deployer, audience='internal', data=export_zip(audience='internal', knowledge=False), gateway_sha256=GATEWAY_SHA,
                  allowed_origins=(platform,))
    deployer.tick()
    live = state(deployer)
    assert live.status == 'live', live.reason
    assert live.upstream == 'http://aklive-aaaaaaaaaaaa-ui:8080' and live.public_key is not None
    assert live.chat_url is None and live.identity_secret_file is None and live.signed_identity is False
    assert platform in live.allowed_origins
    project = deployer.config.home / WID / 'versions' / rid / 'project'
    deploy = yaml.safe_load((project / 'deploy' / 'dev.yaml').read_text())
    assert 'public_widget' not in deploy['channels']
    widget = yaml.safe_load((project / 'deploy' / 'dev.delivery.yaml').read_text())['widget']
    assert widget['team'] is True and 'identity_secret' not in widget
    assert platform in widget['allowed_origins'] and widget['session_secret'] == {'secret': 'live_widget_session'}
    staff = deploy['identity']['tokens'][0]
    assert widget['roles'] == staff['roles'] and widget['account'] == staff['account']
    assert set(widget['scopes']) == set(staff['scopes']) - {'credentials.write'}
    env = env_of(deployer, 'app.env')
    assert env['AGENTOGAMI_DEVELOPER_GATEWAY_SHA256'] == GATEWAY_SHA
    assert any(key.endswith('LIVE_WIDGET_SESSION') for key in env) and not any(key.endswith('LIVE_IDENTITY_SECRET') for key in env)
    assert not (deployer.config.home / WID / 'secrets' / 'identity_secret').exists()
    compose = compose_of(deployer, rid)
    assert compose['networks']['ingress'] == {'external': True, 'name': INGRESS}


def test_d468_stop_takes_the_address_away_and_a_failed_new_version_keeps_the_serving_ones(tmp_path):
    docker = Docker()
    deployer = deployer_of(tmp_path, docker=docker, ingress_network=INGRESS)
    enqueue(deployer, gateway_sha256=GATEWAY_SHA)
    deployer.tick()
    assert state(deployer).upstream
    enqueue(deployer, spec=SPEC2, order=2, event='e2', gateway_sha256=GATEWAY_SHA)
    docker.fail = {'knowledge': 1}
    deployer.tick()
    failed = state(deployer)
    assert failed.status == 'failed' and failed.serving == SPEC and failed.upstream == 'http://aklive-aaaaaaaaaaaa-ui:8080', \
        'the version that keeps serving is still reachable'
    docker.fail = {}
    enqueue(deployer, kind='stop', order=3, event='s1')
    deployer.tick()
    stopped = state(deployer)
    assert stopped.status == 'stopped' and stopped.upstream is None
    enqueue(deployer, order=4, event='e4', gateway_sha256=GATEWAY_SHA)
    deployer.tick()
    assert state(deployer).upstream, 'a Start serves it on the ingress network again'


def test_d468_an_agent_served_before_the_gateway_has_a_state_without_an_address(tmp_path):
    deployer = deployer_of(tmp_path, ingress_network=INGRESS)
    enqueue(deployer)               # the old app's request: no digest
    deployer.tick()
    old = json.loads((deployer.config.spool / 'state' / f'{WID}.json').read_text())
    assert old['upstream'] is None and state(deployer).upstream is None
    raw = {key: value for key, value in old.items() if key != 'upstream'}     # a state written by the deployer before 
    assert ServeState.model_validate(raw).upstream is None


@pytest.mark.parametrize('upstream', ['http://127.0.0.1:8080', 'https://x-ui:8080', 'http://x-ui:8081', 'http://X-ui:8080',
                                      'http://x-ui:8080/', 'http://x-ui:8080/v1', 'http://u@x-ui:8080', 'http://x ui:8080',
                                      'http://-x:8080', 'http://' + 'a' * 64 + ':8080', ''])
def test_d468_a_state_may_name_only_a_container_on_the_ingress_network_at_port_8080(upstream):
    base = {'workspace_id': WID, 'request_id': request_id_for(WID, 'e1'), 'kind': 'serve', 'status': 'live',
            'spec_ref': SPEC.model_dump(mode='json'), 'updated_at': '2026-10-29T12:00:00+00:00'}
    assert ServeState.model_validate({**base, 'upstream': 'http://aklive-aaaaaaaaaaaa-ui:8080'}).upstream
    with pytest.raises(Exception):
        ServeState.model_validate({**base, 'upstream': upstream})


def test_d468_the_ingress_network_name_is_checked(tmp_path):
    for bad in ('', '-x', 'a b', 'x' * 65, 'a/b'):
        with pytest.raises(Exception):
            config_of(tmp_path, ingress_network=bad)


def test_d468_a_customer_agents_answer_deadline_is_under_cloudflares_100_second_cut(tmp_path):
    """Review finding 2: the delivery file the deployer writes loads, and its API deadline is 90 s for a customer agent."""
    from agentogami.hosts.delivery import DeliveryConfig
    deployer = deployer_of(tmp_path)
    rid = enqueue(deployer)
    deployer.tick()
    delivery = yaml.safe_load((deployer.config.home / WID / 'versions' / rid / 'project' / 'deploy' / 'dev.delivery.yaml').read_text())
    assert delivery['openai_timeout_s'] == 90 and DeliveryConfig.model_validate(delivery).openai_timeout_s == 90.0
    assert DeliveryConfig.model_validate(delivery).openai_timeout_s < 100, 'Cloudflare cuts a request silent for 100 s'
    (tmp_path / 'i').mkdir()
    internal = deployer_of(tmp_path / 'i')
    rid2 = enqueue(internal, audience='internal', data=export_zip(audience='internal', knowledge=False))
    internal.tick()
    plain = yaml.safe_load((internal.config.home / WID / 'versions' / rid2 / 'project' / 'deploy' / 'dev.delivery.yaml').read_text())
    assert 'openai_timeout_s' not in plain, 'an internal agent is not reached through the platform'


def test_d468_the_state_records_the_digest_the_agent_started_with_so_a_rotation_is_visible(tmp_path):
    """Review finding 6."""
    deployer = deployer_of(tmp_path, ingress_network=INGRESS)
    enqueue(deployer, gateway_sha256=GATEWAY_SHA)
    deployer.tick()
    assert state(deployer).gateway_sha256 == GATEWAY_SHA
    enqueue(deployer, spec=SPEC2, order=2, event='e2', gateway_sha256='f' * 64)    # the platform rotated its secret; a new version starts
    deployer.tick()
    assert state(deployer).gateway_sha256 == 'f' * 64 and env_of(deployer, 'app.env')['AGENTOGAMI_DEVELOPER_GATEWAY_SHA256'] == 'f' * 64
    (tmp_path / 'b').mkdir()
    failed = deployer_of(tmp_path / 'b', ingress_network=INGRESS)
    enqueue(failed, gateway_sha256=GATEWAY_SHA)
    failed.tick()
    failed.docker.fail = {'knowledge': 1}
    enqueue(failed, spec=SPEC2, order=2, event='e2', gateway_sha256='f' * 64)
    failed.tick()
    assert state(failed).status == 'failed' and state(failed).gateway_sha256 == GATEWAY_SHA, 'the version still serving keeps its own digest'
    enqueue(failed, kind='stop', order=3, event='s1')
    failed.docker.fail = {}
    failed.tick()
    assert state(failed).gateway_sha256 is None
    old = {k: v for k, v in json.loads((failed.config.spool / 'state' / f'{WID}.json').read_text()).items() if k != 'gateway_sha256'}
    assert ServeState.model_validate(old).gateway_sha256 is None, 'a state from before this field validates'


# ---- phase 2: the MCP server --------------------------------------------------------------------------------------------


def delivery_of(deployer, rid, wid=WID):
    from agentogami.hosts.delivery import DeliveryConfig
    raw = yaml.safe_load((deployer.config.home / wid / 'versions' / rid / 'project' / 'deploy' / 'dev.delivery.yaml').read_text())
    return raw, DeliveryConfig.model_validate(raw)


def test_d468_a_customer_agent_is_served_with_mcp_on_and_the_state_says_so_and_stop_takes_it_away(tmp_path):
    deployer = deployer_of(tmp_path, ingress_network=INGRESS)
    rid = enqueue(deployer, gateway_sha256=GATEWAY_SHA)
    deployer.tick()
    raw, loaded = delivery_of(deployer, rid)
    assert raw['mcp'] is True and loaded.mcp is True and 'agent_purpose' not in raw, 'the export has no purpose line: the card has none'
    assert state(deployer).mcp is True and json.loads((deployer.config.spool / 'state' / f'{WID}.json').read_text())['mcp'] is True
    enqueue(deployer, kind='stop', order=2, event='s1')
    deployer.tick()
    assert state(deployer).mcp is False


def test_d468_an_agent_not_on_the_ingress_network_or_an_internal_one_is_not_reported_as_serving_mcp(tmp_path):
    for sub, config, fields, audience in (('a', {}, {'gateway_sha256': GATEWAY_SHA}, 'customer'), ('b', {'ingress_network': INGRESS}, {}, 'customer'),
                                          ('c', {'ingress_network': INGRESS}, {'gateway_sha256': GATEWAY_SHA}, 'internal')):
        (tmp_path / sub).mkdir()
        deployer = deployer_of(tmp_path / sub, **config)
        rid = enqueue(deployer, audience=audience, data=export_zip(audience=audience, knowledge=False), **fields)
        deployer.tick()
        raw, _ = delivery_of(deployer, rid)
        assert state(deployer).mcp is False, sub
        assert ('mcp' in raw) is (audience == 'customer'), 'the file says mcp: true only for a customer agent; an internal one is never offered'


def test_d468_the_failed_new_version_keeps_the_serving_versions_mcp_flag_and_an_old_state_validates(tmp_path):
    docker = Docker()
    deployer = deployer_of(tmp_path, docker=docker, ingress_network=INGRESS)
    enqueue(deployer, gateway_sha256=GATEWAY_SHA)
    deployer.tick()
    docker.fail = {'knowledge': 1}
    enqueue(deployer, spec=SPEC2, order=2, event='e2', gateway_sha256=GATEWAY_SHA)
    deployer.tick()
    failed = state(deployer)
    assert failed.status == 'failed' and failed.mcp is True, 'the version that keeps serving still answers MCP'
    old = {k: v for k, v in json.loads((deployer.config.spool / 'state' / f'{WID}.json').read_text()).items() if k != 'mcp'}
    assert ServeState.model_validate(old).mcp is False, 'a state from before phase 2 validates, with no MCP'


def test_d468_the_agent_purpose_is_one_printable_line_cut_at_a_word_within_280_characters(tmp_path):
    from agentogami.hosts.golive_deployer import AGENT_PURPOSE_CHARS, _agent_purpose
    assert AGENT_PURPOSE_CHARS == 280

    def purpose(value):
        folder = tmp_path / str(abs(hash(repr(value))))
        folder.mkdir()
        (folder / 'export-report.json').write_text(json.dumps({'inventory': {'agent_purpose': value}}))
        return _agent_purpose(folder)

    assert purpose('Answers questions about orders.') == 'Answers questions about orders.'
    assert purpose('  Line one\n\nline\ttwo \x00 three ') == 'Line one line two three'
    long = purpose('word ' * 100)
    assert long is not None and len(long) <= 280 and long.endswith('word')
    assert purpose('x' * 400) == 'x' * 280
    for nothing in ('', '   ', None, 5, ['a'], {'a': 1}):
        assert purpose(nothing) is None
    assert _agent_purpose(tmp_path / 'missing') is None


def test_d468_an_exports_purpose_reaches_the_delivery_file_and_loads(tmp_path):
    deployer = deployer_of(tmp_path, ingress_network=INGRESS)
    rid = enqueue(deployer, gateway_sha256=GATEWAY_SHA, data=export_zip(inventory={'agent_purpose': 'Answers questions about the bakery orders.'}))
    deployer.tick()
    raw, loaded = delivery_of(deployer, rid)
    assert raw['agent_purpose'] == loaded.agent_purpose == 'Answers questions about the bakery orders.'


def test_d468_the_deployed_nginx_sends_exactly_mcp_to_this_agents_own_app_unbuffered(tmp_path):
    deployer = deployer_of(tmp_path, ingress_network=INGRESS)
    rid = enqueue(deployer, gateway_sha256=GATEWAY_SHA)
    deployer.tick()
    conf = (deployer.config.home / WID / 'versions' / rid / 'nginx.conf').read_text()
    block = re.search(r'location = /mcp \{(.*?)\n    \}', conf, re.S)
    assert block is not None and 'proxy_buffering off;' in block.group(1) and 'proxy_pass http://app:' not in conf
    own = re.search(r'proxy_pass (http://[a-z0-9-]+:8000);', block.group(1))
    assert own is not None and own.group(1) == re.search(r'location /v1/ \{.*?proxy_pass (http://[a-z0-9-]+:8000);', conf, re.S).group(1)


# ---- per-agent resource limits (DevOps 2026-11-05: three agents and the platform on one 3.8 GB server) -----------------------

LIMITS = {'app': {'memory': '448m', 'cpus': 1.0}, 'db': {'memory': '192m', 'cpus': 0.5}, 'ui': {'memory': '64m', 'cpus': 0.25}}
MIB = 1 << 20


def test_the_operators_limits_are_on_each_service_of_a_served_agent_exactly(tmp_path):
    deployer = deployer_of(tmp_path, limits=LIMITS)
    rid = enqueue(deployer)
    deployer.tick()
    assert state(deployer).status == 'live', state(deployer).reason
    services = compose_of(deployer, rid)['services']
    expected = {'aklive-aaaaaaaaaaaa-app': (448 * MIB, 1.0), 'migrate': (448 * MIB, 1.0), 'postgres': (192 * MIB, 0.5),
                'ui': (64 * MIB, 0.25)}
    for name, (memory, cpus) in expected.items():
        svc = services[name]
        assert (svc['mem_limit'], svc['memswap_limit'], svc['cpus']) == (memory, memory, cpus), name
        assert 'deploy' not in svc, 'Compose without swarm: the service-level keys, as the code sandbox sidecar has'


def test_a_limit_may_name_some_services_and_unset_adds_nothing(tmp_path):
    for folder in ('some', 'none'):
        (tmp_path / folder).mkdir()
    some = deployer_of(tmp_path / 'some', limits={'ui': {'memory': '1g'}})
    rid = enqueue(some)
    some.tick()
    services = compose_of(some, rid)['services']
    assert (services['ui']['mem_limit'], services['ui']['memswap_limit'], 'cpus' in services['ui']) == (1 << 30, 1 << 30, False)
    assert not ({'mem_limit', 'memswap_limit', 'cpus'} & set(services['postgres']))
    none = deployer_of(tmp_path / 'none')
    rid = enqueue(none)
    none.tick()
    for name, svc in compose_of(none, rid)['services'].items():
        assert not ({'mem_limit', 'memswap_limit', 'cpus', 'deploy'} & set(svc)), f'{name}: no limits unless the operator sets them'


@pytest.mark.parametrize('limits', [
    {'app': {'memory': '-1m'}}, {'app': {'memory': '0m'}}, {'app': {'memory': '512'}}, {'app': {'memory': 536870912}},
    {'app': {'memory': '512M'}}, {'app': {'memory': '512mb'}}, {'app': {'memory': '1.5g'}}, {'app': {'memory': '32m'}},
    {'app': {'memory': ' 512m'}}, {'app': {'memory': '9999999g'}}, {'app': {'cpus': 0}}, {'app': {'cpus': -1}},
    {'app': {'cpus': '1'}}, {'app': {'cpus': float('nan')}}, {'app': {'cpus': float('inf')}}, {'app': {'cpus': 65}},
    {'app': {'cpus': True}}, {'app': {}}, {'app': {'memory': '512m', 'swap': '1g'}}, {'sandbox': {'memory': '512m'}},
    {'migrate': {'memory': '512m'}}, ['app'], 'app: 512m',
])
def test_a_limit_that_is_not_a_plain_amount_is_refused(tmp_path, limits):
    with pytest.raises(ValueError):
        config_of(tmp_path, limits=limits)


def test_a_whole_number_of_cpus_is_a_number_of_cpus(tmp_path):
    assert config_of(tmp_path, limits={'app': {'cpus': 2}}).limits.app.cpus == 2.0



def test_round2_g_more_cpus_than_this_server_has_and_a_database_under_128m_are_refused_at_load_with_a_clear_exit(tmp_path, capsys):
    import os

    from agentogami.hosts.golive_deployer import load_config, main
    raw = {key: (str(value) if isinstance(value, Path) else value)
           for key, value in config_of(tmp_path).model_dump(mode='json', exclude_none=True).items()}
    path = tmp_path / 'golive.yaml'
    for limits, words in (({'app': {'cpus': float(os.cpu_count() + 1)}}, 'cpus'), ({'db': {'memory': '96m'}}, '128m')):
        path.write_text(yaml.safe_dump({**raw, 'limits': limits}))
        with pytest.raises(ValueError):
            load_config(path)
        assert main(['--config', str(path), '--once']) == 2
        assert words in capsys.readouterr().err
    path.write_text(yaml.safe_dump({**raw, 'limits': {'app': {'cpus': float(os.cpu_count())}, 'db': {'memory': '128m'}}}))
    assert load_config(path).limits.db.memory == '128m'


# --- Issue #124 ((5)): a failed serve of a NEWER image brings the previous version's CONTENT back on the image that
# already migrated the database, never takes the agent down because the older image refuses the newer schema (forward-only) --

OLD_IMAGE, NEW_IMAGE = 'live-e2e-app:old', 'live-e2e-app:new'
SCHEMA_REFUSED = 'migrate exited (1): database migration history is incompatible'


def _images_of(path):
    """The image of the app service (the migrate step copies it) of a Compose file."""
    return yaml.safe_load(Path(path).read_text())['services']['migrate']['image']


class Migrating(NthDocker):
    """A Docker stand-in with a forward-only database: once an image has come up, every other image's `migrate` refuses the
    schema, so its `up --wait` fails with that message. `refuse` names a version folder whose `up` always fails (a revert that cannot
    start either way)."""

    def __init__(self, refuse=None, schema=True, **kwargs):
        super().__init__(**kwargs)
        self.migrated, self.refuse = None, refuse
        self.schema = schema     # False: the new image's migration was none, so the older image can still start

    def __call__(self, args, timeout=900):
        if args[:1] == ['compose'] and self.step(args) == 'up':
            path = args[args.index('-f') + 1]
            image = _images_of(path)
            if (self.schema and self.migrated is not None and image != self.migrated) or (self.refuse and f'/versions/{self.refuse}/' in path):
                self.calls.append(list(args))
                return 1, f'up --wait failed\n{SCHEMA_REFUSED} AGENTOGAMI_SECRET_X=leaked-value'
            code, text = super().__call__(args, timeout)
            if code == 0:
                self.migrated = image
            return code, text
        return super().__call__(args, timeout)


def _chat_http(base, run):
    """The served agent's widget as the deployer's smoke chat sees it: a session, a message, and a run that has `run` for its state."""
    def http(method, url, headers=None, body=None, timeout=10):
        if url.endswith('/widget/v1/session'):
            return 201, {'token': 'visitor-token'}
        if url.endswith('/widget/v1/messages'):
            return 202, {'run_id': 'run_124'}
        if '/widget/v1/runs/' in url:
            return 200, run
        return base(method, url, headers=headers, body=body, timeout=timeout)
    return http


def test_d840_the_first_chat_of_a_customer_agent_runs_under_a_check_session_no_visitor_list_counts(tmp_path):
    """Proof round 2, bug 8: the deployer's first chat showed as a visitor's conversation ("Hello", "Not signed in", "1 conversations
    this week"). Its message and its polls carry a token minted with the agent's own widget session secret for a check subject
    (`delivery_widget.check_token`), which the agent names apart from the visitors' conversations."""
    from agentogami.hosts.delivery_widget import CHECK_SUBJECT, read_token
    deployer = deployer_of(tmp_path, smoke_chat=True)
    sent = []
    chat = _chat_http(deployer.http, {'state': 'done'})

    def http(method, url, headers=None, body=None, timeout=10):
        sent.append((url, dict(headers or {})))
        return chat(method, url, headers=headers, body=body, timeout=timeout)
    deployer.http = http
    enqueue(deployer)
    deployer.tick()
    assert state(deployer).status == 'live', state(deployer).reason
    key = (deployer._folder(WID) / 'secrets' / 'widget_session').read_text().strip().encode()
    chats = [(url, headers) for url, headers in sent if '/widget/v1/messages' in url or '/widget/v1/runs/' in url]
    assert chats, 'the first chat went through the widget'
    for url, headers in chats:
        claims = read_token(key, headers['Authorization'].removeprefix('Bearer '), now=time.time())
        assert claims is not None and claims['sub'].startswith(CHECK_SUBJECT), url
        assert claims['org'] == headers['Origin'], 'the origin the deployer sends, which the agent allows'


V1_NOTES, V2_NOTES = 'the first version', 'the second version'


def _newer_image_serve(tmp_path, docker, *, old_image=OLD_IMAGE, new_image=NEW_IMAGE, run=None, old_data=None, new_data=None,
                       between=None, **over):
    """v1 serving on `old_image`; then v2, a NEW image, is served on `docker` and its first chat fails. Returns (deployer, state, log lines,
    v1's request id, v1's Compose file as it was before the failed serve)."""
    tmp_path.mkdir(parents=True, exist_ok=True)
    first = deployer_of(tmp_path, image=old_image, **over)
    rid1 = enqueue(first, spec=SPEC, event='e1', data=old_data or export_zip(spec_ref=SPEC, extra={'notes.txt': V1_NOTES}))
    first.tick()
    assert state(first).status == 'live', state(first).reason
    if between is not None:
        between(first.config.home / WID / 'versions' / rid1)
    before = (first.config.home / WID / 'versions' / rid1 / 'compose.yaml').read_text()
    deployer = deployer_of(tmp_path, docker=docker, image=new_image, smoke_chat=True, **over)
    lines = []
    deployer.log = lines.append
    deployer.http = _chat_http(deployer.http, run or {'state': 'failed'})
    enqueue(deployer, spec=SPEC2, order=2, event='e2', data=new_data or export_zip(spec_ref=SPEC2, extra={'notes.txt': V2_NOTES}))
    deployer.tick()
    return deployer, state(deployer), lines, rid1, before


def test_issue124_a_failed_serve_of_a_newer_image_brings_the_previous_content_back_on_the_image_that_migrated(tmp_path):
    """The new image's `migrate` moved the shared database forward, the first chat failed, and the previous version's Compose file still
    pinned the older image, whose `migrate` refuses that schema: the revert was `down`. The previous version's CONTENT (its project, chat
    page and ports) is served on the configured image instead, and nothing else of its Compose file changes."""
    docker = Migrating()
    deployer, failed, _, rid1, before = _newer_image_serve(tmp_path, docker)
    assert (failed.status, failed.revert, failed.serving, failed.serving_request_id) == ('failed', 'restored', SPEC, rid1)
    assert failed.reason.startswith('the first chat failed')
    old = deployer.config.home / WID / 'versions' / rid1
    ups = docker.compose_files('up')
    assert ups[-1] == str(old / 'compose.yaml') and len(ups) == 2, 'the new version up, then the previous one, once, on the new image'
    after = (old / 'compose.yaml').read_text()
    assert OLD_IMAGE not in after and _images_of(old / 'compose.yaml') == NEW_IMAGE
    assert yaml.safe_load(after) == yaml.safe_load(before.replace(OLD_IMAGE, NEW_IMAGE)), \
        'only the image changed: the same project, port, networks, subnet and mounts as the forward serve wrote'
    compose = yaml.safe_load(after)
    app = next(service for name, service in compose['services'].items() if name.endswith('-app'))
    assert f'{old / "project"}:/client:ro' in app['volumes']
    assert (old / 'project' / 'notes.txt').read_text() == V1_NOTES, 'the previous version\'s own content, not the failed one\'s'
    assert not docker.compose_files('down'), 'nothing was taken down'
    assert json.loads((deployer.config.home / WID / 'agent.json').read_text())['serving_request_id'] == rid1


def test_issue124_an_unchanged_image_restores_the_previous_compose_file_as_it_was(tmp_path):
    """The case that always worked stays as it was: the same image, so the previous Compose file is started untouched."""
    docker = Migrating()
    deployer, failed, _, rid1, before = _newer_image_serve(tmp_path, docker, old_image=NEW_IMAGE)
    old = deployer.config.home / WID / 'versions' / rid1
    assert (failed.status, failed.revert, failed.serving) == ('failed', 'restored', SPEC)
    assert (old / 'compose.yaml').read_text() == before, 'not re-rendered when its image is already the configured one'
    assert docker.compose_files('up')[-1] == str(old / 'compose.yaml')


def test_issue124_a_revert_that_cannot_start_is_down_and_the_log_holds_the_tail_without_a_value(tmp_path):
    """A re-rendered previous version whose `up` fails too is `down`, and the deployer's log now says why (it used to discard the
    output): the last line of docker's message, with assignments cut as for Studio's reason (P58)."""
    rid1 = request_id_for(WID, 'e1')
    docker = Migrating(refuse=rid1)
    deployer, failed, lines, _, _ = _newer_image_serve(tmp_path, docker)
    assert (failed.status, failed.revert, failed.serving, failed.serving_request_id) == ('failed', 'down', None, None)
    assert docker.compose_files('down'), 'the failed version is taken down as before'
    logged = '\n'.join(lines)
    assert 'incompatible' in logged and WID in logged, logged
    assert 'leaked-value' not in logged and 'AGENTOGAMI_SECRET_X=' in logged
    assert len(logged) < 2000, 'a bounded tail, not the whole output'


def test_issue124_a_release_pin_that_no_longer_matches_leaves_the_old_file_as_it_was_and_it_is_down_only_if_that_fails(tmp_path):
    """The forward serve's check holds for the old project on the new image too; when it does not, the old Compose file is
    not rewritten and starts as before this fix: the older image refuses the migrated schema here, so the revert is `down`, and the log
    says both the release and the failed `up`."""
    docker = Migrating(release='0.2.0')       # the new image serves 0.2.0 and the new version pins it; the old project pins 0.1.0
    deployer, failed, lines, rid1, before = _newer_image_serve(
        tmp_path, docker, new_data=export_zip(spec_ref=SPEC2, extra={'notes.txt': V2_NOTES, 'pyproject.toml': pinned_to('0.2.0')}))
    old = deployer.config.home / WID / 'versions' / rid1
    assert (failed.status, failed.revert, failed.serving) == ('failed', 'down', None)
    assert docker.compose_files('up')[-1] == str(old / 'compose.yaml') and len(docker.compose_files('up')) == 2, 'the old file was tried as it was'
    assert (old / 'compose.yaml').read_text() == before
    logged = '\n'.join(lines)
    assert 'pins agentogami 0.1.0, but this server serves agentogami 0.2.0' in logged and 'incompatible' in logged


def test_issue124_a_release_bump_with_no_migration_still_restores_the_old_file_as_it_was(tmp_path):
    """The reviewer's case: the release moved but the database did not, so the older image can start. The old file runs exactly as it
    did before this fix (its own image and pin) and the revert is `restored`."""
    docker = Migrating(release='0.2.0', schema=False)
    deployer, failed, lines, rid1, before = _newer_image_serve(
        tmp_path, docker, new_data=export_zip(spec_ref=SPEC2, extra={'notes.txt': V2_NOTES, 'pyproject.toml': pinned_to('0.2.0')}))
    old = deployer.config.home / WID / 'versions' / rid1
    assert (failed.status, failed.revert, failed.serving, failed.serving_request_id) == ('failed', 'restored', SPEC, rid1)
    assert (old / 'compose.yaml').read_text() == before and _images_of(old / 'compose.yaml') == OLD_IMAGE
    assert docker.compose_files('up')[-1] == str(old / 'compose.yaml')
    assert 'pins agentogami 0.1.0, but this server serves agentogami 0.2.0' in '\n'.join(lines)


def test_issue124_an_old_file_this_deployer_did_not_write_is_not_an_exception_and_runs_as_it_was(tmp_path):
    """A previous Compose file whose app service is not the one this deployer names (a KeyError in the re-render) is logged by name and
    started untouched, never an exception out of a revert."""
    def rename(old):
        doc = yaml.safe_load((old / 'compose.yaml').read_text())
        doc['services'] = {('app' if key.endswith('-app') else key): value for key, value in doc['services'].items()}
        (old / 'compose.yaml').write_text(yaml.safe_dump(doc, sort_keys=False))
    docker = Migrating(schema=False)
    deployer, failed, lines, rid1, before = _newer_image_serve(tmp_path, docker, between=rename)
    old = deployer.config.home / WID / 'versions' / rid1
    assert (failed.status, failed.revert) == ('failed', 'restored')
    assert (old / 'compose.yaml').read_text() == before and _images_of(old / 'compose.yaml') == OLD_IMAGE, 'left as it was (renamed)'
    assert 'app' in yaml.safe_load(before)['services']
    assert 'KeyError' in '\n'.join(lines)


def _web_apps():
    return export_zip(spec_ref=SPEC, capabilities=WEB_AGENT, extra={'notes.txt': V1_NOTES}), export_zip(
        spec_ref=SPEC2, capabilities=WEB_AGENT, extra={'notes.txt': V2_NOTES})


@pytest.mark.parametrize('old_has_web', [False, True])
def test_issue124_the_previous_version_neither_gains_nor_loses_web_env_because_of_the_failed_one(tmp_path, old_has_web):
    """The app's `env_file` list is the old file's own. An old version without web does not gain the key because the failed version
    wrote `web.env`; an old version with web keeps it although the failed version (no web) removed the file, which is written again."""
    with_web, without_web = _web_apps()[0], export_zip(spec_ref=SPEC2, extra={'notes.txt': V2_NOTES})
    plain_old = export_zip(spec_ref=SPEC, extra={'notes.txt': V1_NOTES})
    docker = Migrating()
    deployer, failed, _, rid1, _ = _newer_image_serve(
        tmp_path, docker, old_data=with_web if old_has_web else plain_old,
        new_data=without_web if old_has_web else _web_apps()[1], **web_config(tmp_path))
    old = deployer.config.home / WID / 'versions' / rid1
    assert (failed.status, failed.revert) == ('failed', 'restored')
    compose = yaml.safe_load((old / 'compose.yaml').read_text())
    app = 'aklive-aaaaaaaaaaaa-app'
    assert env_files_of(compose, app) == (['app.env', 'web.env', 'providers.env'] if old_has_web else ['app.env', 'providers.env'])
    assert env_files_of(compose, 'migrate') == ['app.env', 'providers.env']
    if old_has_web:
        assert env_of(deployer, 'web.env')['AGENTOGAMI_SECRET_WATERCRAWL_API_KEY'] == WEB_KEY
        assert stat.S_IMODE((deployer.config.home / WID / 'web.env').stat().st_mode) == 0o600


def test_issue124_an_ingress_network_the_operator_removed_is_not_joined_by_the_previous_version(tmp_path):
    """The old file joined the ingress network; the operator has removed `ingress_network` since. The re-render does not name a network
    that is no longer configured."""
    first = deployer_of(tmp_path, image=OLD_IMAGE, ingress_network=INGRESS)
    rid1 = enqueue(first, gateway_sha256=GATEWAY_SHA)
    first.tick()
    assert state(first).status == 'live'
    old = first.config.home / WID / 'versions' / rid1
    agent = json.loads((first.config.home / WID / 'agent.json').read_text())
    assert 'ingress' in yaml.safe_load((old / 'compose.yaml').read_text())['networks']
    now = deployer_of(tmp_path, image=NEW_IMAGE)        # no ingress_network any more
    now._use_current_image(WID, agent, old)
    after = yaml.safe_load((old / 'compose.yaml').read_text())
    assert _images_of(old / 'compose.yaml') == NEW_IMAGE and 'ingress' not in after['networks']
    assert 'ingress' not in (after['services']['ui'].get('networks') or ())


@pytest.mark.parametrize('run', [
    {'state': 'failed'},
    {'state': 'failed', 'error': 'Fatal'},
    {'state': 'failed', 'error': 'Invalid API key sk-live-123 for acme', 'answer': 'the provider said: sk-live-123'},
])
def test_issue124_the_smoke_reason_is_a_fixed_sentence_and_never_provider_text(tmp_path, run):
    """It read "the first chat failed: the first chat failed". The reason is now one fixed sentence whatever the widget's failed run
    carries; nothing a provider wrote reaches Studio, and the log holds none of it either."""
    _, failed, lines, _, _ = _newer_image_serve(tmp_path, Migrating(), run=run)
    assert failed.reason == 'the first chat failed: the run ended failed'
    assert 'sk-live' not in failed.reason and 'sk-live' not in '\n'.join(lines)


@pytest.mark.parametrize('reload_fails,expected', [(False, 'restored'), (True, 'mixed')])
def test_issue124_the_knowledge_reload_after_a_started_load_still_decides_restored_or_mixed(tmp_path, reload_fails, expected):
    """The failed version's load began (knowledge dir present and loaded before the smoke), so the revert reloads the previous version's
    knowledge, now through the Compose file re-rendered for the configured image: back and reloaded is `restored`, back with the reload
    failed is `mixed`, never `restored`."""
    docker = Migrating(fail_nth={('knowledge', 2): 1} if reload_fails else {})
    deployer, failed, lines, rid1, _ = _newer_image_serve(tmp_path, docker)
    assert (failed.status, failed.revert, failed.serving) == ('failed', expected, SPEC)
    knowledge = [call for call in docker.calls if 'knowledge' in call]
    assert len(knowledge) == 2, 'the failed version\'s load, then the previous version\'s reload'
    assert knowledge[1][knowledge[1].index('-f') + 1] == str(deployer.config.home / WID / 'versions' / rid1 / 'compose.yaml')
    assert _images_of(knowledge[1][knowledge[1].index('-f') + 1]) == NEW_IMAGE, 'reloaded on the image that matches the database'


def test_issue124_the_rerender_keeps_the_operator_networks_and_the_ingress_of_the_version_it_brings_back(tmp_path):
    """The previous version's operator networks (a credentialed agent's `reach1`, `reach2`) and its ingress alias are read from its own
    Compose file, so the re-rendered file joins the same networks in the same order, on the new image, and nothing else changes."""
    first = deployer_of(tmp_path, image=OLD_IMAGE, ingress_network=INGRESS)
    rid1 = enqueue(first, gateway_sha256=GATEWAY_SHA)
    first.tick()
    assert state(first).status == 'live'
    old = first.config.home / WID / 'versions' / rid1
    agent = json.loads((first.config.home / WID / 'agent.json').read_text())
    served = first.compose_doc(WID, old / 'project', agent['port'], networks=['clientnet', 'othernet'], subnet=agent['subnet'], ingress=True)
    (old / 'compose.yaml').write_text(yaml.safe_dump(served, sort_keys=False))
    before = (old / 'compose.yaml').read_text()
    now = deployer_of(tmp_path, image=NEW_IMAGE, ingress_network=INGRESS)
    now._use_current_image(WID, agent, old)
    after = yaml.safe_load((old / 'compose.yaml').read_text())
    assert after == yaml.safe_load(before.replace(OLD_IMAGE, NEW_IMAGE))
    assert after['networks']['reach1'] == {'external': True, 'name': 'clientnet'}
    assert after['networks']['reach2'] == {'external': True, 'name': 'othernet'}
    assert after['services']['ui']['networks'] == {'edge': {}, 'ingress': {'aliases': ['aklive-aaaaaaaaaaaa-ui']}}


# --- / Issue #134 (phase 1): a customer agent does not go live on the stand-in gateway ------
# The route is the operator's, in `golive.routes.yaml` beside the deployer's config. Attack-asserting: the forbidden serve REFUSES,
# the refusal is RECORDED (a `refused-<rid>.json` the app shows), nothing is started, and a live agent's state file is not touched.

CLIENT_POLICY = 'policy: client\n'
EXCEPTION = {'client_id': 'c1', 'label': 'agent-aqt4aa', 'reason': 'live client agent until its switch card',
             'card': 'model-gateway-route', 'since': '2026-11-19'}
NEEDS_A_ROUTE = 'needs a model route in a named region'


def routes_yaml(policy='client', **exceptions):
    return yaml.safe_dump({'policy': policy, 'exceptions': exceptions})


def refusal_of(deployer, rid):
    path = deployer.config.spool / 'requests' / f'refused-{rid}.json'
    return json.loads(path.read_text()) if path.exists() else None


def state_bytes(deployer, wid=WID):
    path = deployer.config.spool / 'state' / f'{wid}.json'
    return path.read_bytes() if path.exists() else None


def beat_of(deployer):
    return json.loads((deployer.config.spool / 'state' / 'deployer.json').read_text())


def internal_serve(deployer, *, event='i1', order=1, wid=WID, **kwargs):
    kwargs.setdefault('data', export_zip(audience='internal', knowledge=False))
    return enqueue(deployer, audience='internal', event=event, order=order, wid=wid, **kwargs)


def test_model_route_a_customer_serve_on_the_gateway_under_client_is_refused_recorded_and_never_started(tmp_path):
    lines = []
    deployer = deployer_of(tmp_path, routes=CLIENT_POLICY, log=lines)
    rid = enqueue(deployer)
    assert deployer.tick() == [rid]
    marker = refusal_of(deployer, rid)
    assert marker['request_id'] == rid and NEEDS_A_ROUTE in marker['reason'] and 'Ask the operator' in marker['reason']
    assert not ({'anthropic', 'openrouter', 'gateway'} & set(re.findall(r'[a-z0-9]+', marker['reason'].lower())))
    requests = deployer.config.spool / 'requests'
    assert (requests / 'done' / f'{rid}.json').exists() and not (requests / f'{rid}.json').exists()
    assert deployer.docker.calls == [], 'no docker call is made'
    assert state_bytes(deployer) is None, 'no state was written, not even `starting`'
    assert not (deployer.config.home / WID / 'versions').exists()
    assert any(WID in line and 'refused' in line and 'policy client' in line for line in lines)


def test_model_route_no_routes_file_serves_a_customer_agent_on_the_managed_route(tmp_path):
    """The default: with no routes file a person who built a customer agent takes it live with no operator step, on the server's own
    managed model services (the gateway route internal agents use), and its record says so with no region. The named-region rule is
    `policy: client`, opt-in (the tests above and below write it)."""
    lines = []
    deployer = deployer_of(tmp_path, routes=None, log=lines)
    rid = enqueue(deployer)
    deployer.tick()
    assert refusal_of(deployer, rid) is None and state(deployer).status == 'live', lines
    record = json.loads((deployer.config.spool / 'state' / f'{WID}.route.json').read_text())
    assert (record['kind'], record['region'], record['policy'], record['provider']) == (
        'gateway', None, 'managed', "this server's managed model services")
    assert 'golive: routes: no routes file, policy managed, no exceptions' in lines
    deployer.heartbeat()
    assert beat_of(deployer)['policy'] == 'managed'


def _link(path):
    target = path.parent / 'elsewhere.yaml'
    target.write_text(TEST_POLICY)
    path.symlink_to(target)


INVALID_ROUTES = {
    'bad yaml': lambda path: path.write_text('policy: ['),
    'not a mapping': lambda path: path.write_text('- a\n- b\n'),
    'not utf-8': lambda path: path.write_bytes(b'\xff\xfepolicy: test\n'),
    'unknown policy': lambda path: path.write_text('policy: maybe\n'),
    'unknown key': lambda path: path.write_text('policy: test\nrotues: {}\n'),
    'phase 2 key': lambda path: path.write_text('policy: test\nroutes: {eu: {kind: bedrock}}\n'),
    'bad workspace id': lambda path: path.write_text(routes_yaml('client', **{'not-a-workspace': EXCEPTION})),
    'no client id': lambda path: path.write_text(routes_yaml('client', **{WID: {k: v for k, v in EXCEPTION.items() if k != 'client_id'}})),
    'more than 32 exceptions': lambda path: path.write_text(routes_yaml('client', **{f'ws_{n:012x}': EXCEPTION for n in range(33)})),
    'a link': _link,
    'a folder': lambda path: path.mkdir(),
    'too large': lambda path: path.write_text('# ' + 'x' * 70_000 + '\npolicy: test\n'),
    'deeply nested': lambda path: path.write_text('exceptions: ' + '[' * 1000 + ']' * 1000 + '\n'),     # RecursionError in the parser
    'deeply nested exception': lambda path: path.write_text('policy: client\nexceptions: {' + 'a: {' * 1000 + '}' * 1001 + '\n'),
}


@pytest.mark.parametrize('how', INVALID_ROUTES)
def test_model_route_an_invalid_routes_file_refuses_customer_serves_with_one_log_line(tmp_path, how):
    lines = []
    deployer = deployer_of(tmp_path, routes=None, log=lines)
    INVALID_ROUTES[how](tmp_path / 'golive.routes.yaml')
    from agentogami.hosts.golive_routes import read_routes
    assert not read_routes(tmp_path / 'golive.routes.yaml', 'dev').usable, 'read, never raised: a deployer survives any file'
    first, second = enqueue(deployer, event='e1', order=1), enqueue(deployer, wid=WID2, event='e2', order=1)
    deployer.tick()
    for rid in (first, second):
        assert NEEDS_A_ROUTE in refusal_of(deployer, rid)['reason']
    assert deployer.docker.calls == []
    assert [line for line in lines if 'not usable' in line and 'routes' in line].__len__() == 1, 'one change, one line'
    deployer.heartbeat()
    assert beat_of(deployer)['policy'] == 'client' and beat_of(deployer)['exceptions'] == []


def test_model_route_an_exception_covers_its_own_workspace_and_client_and_no_other(tmp_path):
    deployer = deployer_of(tmp_path, routes=routes_yaml('client', **{WID: EXCEPTION}))
    covered, other = enqueue(deployer, wid=WID, event='e1'), enqueue(deployer, wid=WID2, event='e2')
    deployer.tick()
    assert state(deployer, WID).status == 'live' and refusal_of(deployer, covered) is None
    assert refusal_of(deployer, other) is not None and state_bytes(deployer, WID2) is None, 'A\'s exception does not cover B'
    # the same workspace under another client id is another agent
    routes_file_of(tmp_path, routes_yaml('client', **{WID: {**EXCEPTION, 'client_id': 'c2'}}))
    again = enqueue(deployer, wid=WID, order=2, event='e3')
    deployer.tick()
    assert NEEDS_A_ROUTE in refusal_of(deployer, again)['reason']


def test_model_route_a_request_cannot_carry_a_route_and_an_exception_in_the_spool_has_no_effect(tmp_path):
    deployer = deployer_of(tmp_path, routes=CLIENT_POLICY)
    requests = deployer.config.spool / 'requests'
    for number, extra in enumerate(({'route': {'kind': 'bedrock'}}, {'exception': dict(EXCEPTION)}), 1):
        rid = enqueue(deployer, event=f'x{number}', order=number)
        raw = json.loads((requests / f'{rid}.json').read_text())
        (requests / f'{rid}.json').write_text(json.dumps({**raw, **extra}))
        assert deployer.pending() == [], 'a request with such a field is unreadable'
        assert (requests / 'refused' / f'{rid}.json').exists() and refusal_of(deployer, rid) is None
    for folder in (requests, deployer.config.spool / 'state', deployer.config.spool):
        (folder / 'golive.routes.yaml').write_text(routes_yaml('client', **{WID: EXCEPTION}))   # the app's side of the spool is no operator
    rid = enqueue(deployer, event='x9', order=9)
    deployer.tick()
    assert NEEDS_A_ROUTE in refusal_of(deployer, rid)['reason'] and deployer.docker.calls == []


def _live_then_client_policy(tmp_path, **second):
    """A customer agent live on the stand-in gateway under `policy: test`; then the operator switches the server to `client`."""
    first = deployer_of(tmp_path)
    enqueue(first, event='e1', order=1)
    first.tick()
    assert state(first).status == 'live'
    routes_file_of(tmp_path, CLIENT_POLICY)
    return first, deployer_of(tmp_path, **second)


def test_model_route_a_refused_start_of_a_live_agent_leaves_its_state_byte_for_byte_and_it_keeps_serving(tmp_path):
    first, second = _live_then_client_policy(tmp_path)
    before = state_bytes(second)
    rid = enqueue(second, event='e2', order=2)            # a Start or Refresh of the build that is live
    second.tick()
    assert refusal_of(second, rid) is not None and second.docker.calls == []
    assert state_bytes(second) == before, 'byte for byte: not `starting`, not `failed`'
    # after an app restart (a fresh reader of the same spool) the live state still answers: the gateway's page and widget need
    # `live` with the receipt of the version served, and conversation reads need `live` and the agent's own port
    kept = ServeState.model_validate(json.loads(before))
    assert kept.status == 'live' and kept.serving == kept.spec_ref and kept.receipt is not None
    from agentogami.hosts.golive_spool import ReadRequest
    second.http = lambda method, url, headers=None, timeout=10: (200, {'items': []})
    read = ReadRequest(request_id='cv-' + '1' * 32, client_id='c1', workspace_id=WID, op='list', requested_at='2026-11-19T10:00:00+00:00')
    assert second._read_live(read)['outcome'] == 'ok'


def test_model_route_a_refused_newer_build_leaves_the_older_one_serving_and_its_state_untouched(tmp_path):
    first, second = _live_then_client_policy(tmp_path)
    before = state_bytes(second)
    rid = enqueue(second, spec=SPEC2, event='e2', order=2)
    second.tick()
    assert refusal_of(second, rid) is not None and state_bytes(second) == before
    assert ServeState.model_validate(json.loads(before)).serving == SPEC


def test_model_route_the_audience_of_both_sides_decides_what_is_routed(tmp_path):
    deployer = deployer_of(tmp_path, routes=CLIENT_POLICY)
    over_customer = enqueue(deployer, audience='internal', data=export_zip(audience='customer'), event='a1', order=1)
    no_audience = enqueue(deployer, audience=None, data=export_zip(audience='internal', knowledge=False), wid=WID2, event='a2', order=1)
    deployer.tick()
    for rid in (over_customer, no_audience):     # an `internal` or missing audience on one side only is still routed
        assert NEEDS_A_ROUTE in refusal_of(deployer, rid)['reason']
    assert state_bytes(deployer) is None and state_bytes(deployer, WID2) is None and deployer.docker.calls == []
    internal = internal_serve(deployer, wid='ws_' + 'c' * 12, event='a3')
    deployer.tick()
    assert refusal_of(deployer, internal) is None and state(deployer, 'ws_' + 'c' * 12).status == 'live', 'internal on both sides keeps the gateway'


def test_model_route_a_test_policy_server_serves_everything(tmp_path):
    deployer = deployer_of(tmp_path, routes=TEST_POLICY)
    customer = enqueue(deployer, event='t1')
    over_customer = enqueue(deployer, audience='internal', data=export_zip(audience='customer'), wid=WID2, event='t2')
    deployer.tick()
    assert state(deployer).status == 'live'
    assert refusal_of(deployer, customer) is None and refusal_of(deployer, over_customer) is None
    assert state(deployer, WID2).status == 'failed', 'the audience mismatch is `_prepare`\'s refusal, as before'


def test_model_route_the_deployer_refuses_to_start_with_a_test_policy_on_production(tmp_path, capsys):
    from agentogami.hosts.golive_deployer import main
    prod = deployer_of(tmp_path, env='prod', routes=TEST_POLICY)
    with pytest.raises(SystemExit, match='policy: test'):
        prod.run(once=True)
    raw = {key: (str(value) if isinstance(value, Path) else value)
           for key, value in config_of(tmp_path, env='prod').model_dump(mode='json', exclude_none=True).items()}
    path = tmp_path / 'golive.yaml'
    path.write_text(yaml.safe_dump(raw))
    assert main(['--config', str(path), '--once']) == 2
    assert 'policy: test' in capsys.readouterr().err and not (tmp_path / 'home' / '.deployer.lock').exists()
    routes_file_of(tmp_path, CLIENT_POLICY)
    assert main(['--config', str(path), '--once']) == 0, 'the same server under `client` starts'
    # a file edited to `test` while a production deployer runs is read as unusable, never as a test policy
    routes_file_of(tmp_path, TEST_POLICY)
    lines = []
    running = deployer_of(tmp_path, env='prod', log=lines)
    running.heartbeat()
    rid = enqueue(running)
    running.tick()
    assert beat_of(running)['policy'] == 'client' and NEEDS_A_ROUTE in refusal_of(running, rid)['reason']
    assert any('not usable' in line and 'prod' in line for line in lines)


def test_model_route_a_config_without_model_routes_still_loads_and_an_old_state_still_validates(tmp_path):
    from agentogami.hosts.golive_deployer import load_config
    raw = {key: (str(value) if isinstance(value, Path) else value)
           for key, value in config_of(tmp_path).model_dump(mode='json', exclude_none=True).items()}
    path = tmp_path / 'golive.yaml'
    path.write_text(yaml.safe_dump(raw))
    assert load_config(path).env == 'dev'
    assert not any('rout' in name for name in DeployerConfig.model_fields), 'the old image reads the same config; the routes are a sibling file'
    assert not any('rout' in name for name in ServeState.model_fields)
    old = {'schema': 1, 'workspace_id': WID, 'request_id': request_id_for(WID, 'e1'), 'kind': 'serve', 'status': 'live',
           'spec_ref': SPEC.model_dump(mode='json'), 'serving': SPEC.model_dump(mode='json'), 'audience': 'customer',
           'updated_at': '2026-11-01T10:00:00+00:00'}
    assert ServeState.model_validate(old).status == 'live'
    with pytest.raises(Exception):
        ServeState.model_validate({**old, 'route': {'kind': 'bedrock'}})


def _early_archive(deployer, how, monkeypatch, *, event, order):
    """An internal-audience serve whose export cannot be read as an agent, in each way the early read refuses."""
    from agentogami.hosts import golive_deployer
    big = json.dumps({'spec_version': 1, 'name': 'bakery', 'audience': 'internal'}) + '\n# ' + 'x' * (1 << 20)
    members = {'bad zip': None, 'no root agent.yaml': {'nested/agent.yaml': json.dumps({'audience': 'internal'})},
               'agent.yaml over 1 MiB': {'agent.yaml': big}, 'not utf-8': {'agent.yaml': b'\xff\xfe\x00audience: internal'},
               'bad yaml': {'agent.yaml': 'audience: [internal'}, 'a non-mapping': {'agent.yaml': '- internal\n'}}
    if how in members:
        if members[how] is None:
            data = b'this is not a zip file'
        else:
            buffer = io.BytesIO()
            with zipfile.ZipFile(buffer, 'w') as archive:
                for name, text in members[how].items():
                    archive.writestr(name, text)
            data = buffer.getvalue()
        return internal_serve(deployer, data=data, event=event, order=order)
    rid = internal_serve(deployer, event=event, order=order)
    archive = deployer.config.spool / 'requests' / f'{rid}.zip'
    if how == 'missing archive':
        archive.unlink()
    elif how == 'linked archive':
        real = archive.parent / 'real.zip.keep'
        archive.rename(real)
        archive.symlink_to(real)
    elif how == 'sha256 mismatch':
        archive.write_bytes(archive.read_bytes() + b'tampered')
    else:
        monkeypatch.setattr(golive_deployer, 'MAX_EXPORT_BYTES', 50)    # an archive over the export's bound
    return rid


EARLY_CASES = ['missing archive', 'linked archive', 'oversized archive', 'sha256 mismatch', 'bad zip', 'no root agent.yaml',
               'agent.yaml over 1 MiB', 'not utf-8', 'bad yaml', 'a non-mapping']


@pytest.mark.parametrize('how', EARLY_CASES)
def test_model_route_an_export_that_cannot_be_read_as_internal_is_read_as_a_customer_agent_under_client(tmp_path, monkeypatch, how):
    deployer = deployer_of(tmp_path, routes=CLIENT_POLICY)
    internal_serve(deployer, event='i0')
    deployer.tick()
    before, calls = state_bytes(deployer), list(deployer.docker.calls)
    assert state(deployer).status == 'live'
    rid = _early_archive(deployer, how, monkeypatch, event='i1', order=2)
    assert deployer.tick() == [rid]
    assert NEEDS_A_ROUTE in refusal_of(deployer, rid)['reason'], how
    assert state_bytes(deployer) == before, 'unchanged state bytes'
    assert deployer.docker.calls == calls


@pytest.mark.parametrize('how', EARLY_CASES)
def test_model_route_under_test_an_export_the_early_read_refuses_goes_on_to_prepare(tmp_path, monkeypatch, how):
    deployer = deployer_of(tmp_path, routes=TEST_POLICY)
    internal_serve(deployer, event='i0')
    deployer.tick()
    rid = _early_archive(deployer, how, monkeypatch, event='i1', order=2)
    assert deployer.tick() == [rid]
    assert refusal_of(deployer, rid) is None, 'no route refusal under `test`'
    assert state(deployer).request_id == rid, 'the serve went on to `_prepare`, which writes its own state'
    if how in ('missing archive', 'sha256 mismatch'):
        assert state(deployer).status == 'failed', 'as before: `_prepare` refuses, so the state changes under `test`'


def test_model_route_an_exception_inside_the_early_read_never_reaches_tick(tmp_path, monkeypatch):
    lines = []
    deployer = deployer_of(tmp_path, routes=CLIENT_POLICY, log=lines)
    internal_serve(deployer, event='i0')
    deployer.tick()
    before = state_bytes(deployer)
    rid = internal_serve(deployer, event='i1', order=2)

    def boom(self, name):
        raise RuntimeError('the zip reader broke')
    monkeypatch.setattr(zipfile.ZipFile, 'getinfo', boom)
    assert deployer.tick() == [rid]
    assert NEEDS_A_ROUTE in refusal_of(deployer, rid)['reason'], 'fail closed'
    assert state_bytes(deployer) == before and not any('failed unexpectedly' in line for line in lines)


def test_model_route_the_routes_file_is_reread_each_heartbeat_and_one_change_is_one_log_line(tmp_path, monkeypatch):
    import threading

    from agentogami.hosts import golive_routes
    lines = []
    deployer = deployer_of(tmp_path, routes=CLIENT_POLICY, log=lines)
    logged = lambda: [line for line in lines if 'golive: routes' in line]
    deployer.heartbeat()
    assert beat_of(deployer)['policy'] == 'client' and beat_of(deployer)['exceptions'] == [] and len(logged()) == 1
    routes_file_of(tmp_path, routes_yaml('client', **{WID: EXCEPTION}))
    deployer.heartbeat()
    assert beat_of(deployer)['exceptions'] == [WID] and len(logged()) == 2
    line = logged()[-1]
    assert all(word in line for word in (WID, 'c1', 'agent-aqt4aa', 'model-gateway-route'))
    assert EXCEPTION['reason'] not in line, 'no reasons in the log'
    deployer.heartbeat(), deployer.routes()
    assert len(logged()) == 2, 'an unchanged file logs nothing'
    assert not any(word in json.dumps(beat_of(deployer)) for word in (str(tmp_path), 'api_key', 'secret')), 'no path and no key'
    real = golive_routes.read_routes

    def slow(*args, **kwargs):      # widen the window between a read and the remembered hash
        time.sleep(0.05)
        return real(*args, **kwargs)
    monkeypatch.setattr(golive_routes, 'read_routes', slow)
    routes_file_of(tmp_path, TEST_POLICY)
    barrier = threading.Barrier(8)

    def read(number):
        barrier.wait()
        (deployer.heartbeat if number % 2 else deployer.routes)()
    threads = [threading.Thread(target=read, args=(number,)) for number in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert len(logged()) == 3, 'a heartbeat and a serve reading at the same moment log one line, not eight'
    assert beat_of(deployer)['policy'] == 'test'
    routes_file_of(tmp_path, 'policy: [')
    deployer.heartbeat()
    assert len(logged()) == 4 and 'not usable' in logged()[-1]
    assert beat_of(deployer)['policy'] == 'client'
    rid = enqueue(deployer)
    deployer.tick()
    assert NEEDS_A_ROUTE in refusal_of(deployer, rid)['reason'], 'an invalid edit refuses customer serves'


def test_model_route_a_sentinel_key_and_its_file_are_in_no_published_record(tmp_path):
    sentinel = 'sk-sentinel-5f1c0e9d2b7a4c58'
    keyfile = tmp_path / 'providers.env'
    keyfile.write_text(f'LEGACY_ANTHROPIC_API_KEY={sentinel}\n')
    deployer = deployer_of(tmp_path, routes=routes_yaml('client', **{WID: EXCEPTION}))
    enqueue(deployer)
    deployer.tick()
    assert state(deployer).status == 'live'
    published = [*(deployer.config.spool / 'state').glob('*'), *(deployer.config.home / WID / 'versions').glob('*/route.json')]
    assert len(published) >= 3, 'the heartbeat, the state and the route records'
    for path in published:
        text = path.read_text()
        assert sentinel not in text and str(keyfile) not in text and 'providers.env' not in text, path.name


ROLES_V1 = {'models': {'main': {'model': 'anthropic:claude-sonnet-4-6', 'fallback': []}}}
ROLES_V2 = {'models': {'main': {'model': 'anthropic:claude-haiku-5-5', 'fallback': []}}}


def _route_record(path):
    return json.loads(path.read_text())


def test_model_route_the_route_record_is_the_serving_versions_written_at_serve_and_copied_when_live(tmp_path):
    deployer = deployer_of(tmp_path, routes=routes_yaml('client', **{WID: EXCEPTION}))
    rid = enqueue(deployer, data=export_zip(agent_extra=ROLES_V1))
    deployer.tick()
    version = deployer.config.home / WID / 'versions' / rid / 'route.json'
    published = deployer.config.spool / 'state' / f'{WID}.route.json'
    expected = {'schema': 1, 'kind': 'gateway', 'provider': 'agentogami test service', 'region': None, 'scope': 'none', 'account': None,
                'models': {'main': 'anthropic:claude-sonnet-4-6'}, 'policy': 'client',
                'exception': {'label': 'agent-aqt4aa', 'reason': EXCEPTION['reason'], 'card': 'model-gateway-route'}}
    assert _route_record(version) == expected and _route_record(published) == expected
    assert state(deployer).status == 'live'
    # a stop is not serving: nothing is claimed about a route
    enqueue(deployer, kind='stop', order=2, event='s1')
    deployer.tick()
    assert state(deployer).status == 'stopped' and not published.exists()


def test_model_route_a_failed_serve_that_reverts_leaves_the_restored_versions_route(tmp_path):
    first = deployer_of(tmp_path)           # `policy: test`: no exception
    rid1 = enqueue(first, data=export_zip(agent_extra=ROLES_V1), event='e1')
    first.tick()
    published = first.config.spool / 'state' / f'{WID}.route.json'
    v1 = _route_record(published)
    assert v1['policy'] == 'test' and v1['exception'] is None and v1['models']['main'].endswith('sonnet-4-6')
    published.unlink()                       # a record that is missing, or one a failed version could have left, is repaired
    routes_file_of(tmp_path, routes_yaml('client', **{WID: EXCEPTION}))
    second = deployer_of(tmp_path, docker=NthDocker(fail_nth={('up', 1): 1}))
    rid2 = enqueue(second, data=export_zip(agent_extra=ROLES_V2), event='e2', order=2)
    second.tick()
    failed = state(second)
    assert (failed.status, failed.revert, failed.serving) == ('failed', 'restored', SPEC)
    v2 = _route_record(second.config.home / WID / 'versions' / rid2 / 'route.json')
    assert v2['exception']['label'] == 'agent-aqt4aa' and v2['models']['main'].endswith('haiku-5-5'), 'the failed version\'s own record'
    assert _route_record(published) == v1 == _route_record(second.config.home / WID / 'versions' / rid1 / 'route.json'), 'the serving one\'s'


def test_model_route_a_revert_that_leaves_nothing_serving_removes_the_route(tmp_path):
    deployer = deployer_of(tmp_path, docker=NthDocker(fail_nth={('up', 1): 1}))
    published = deployer.config.spool / 'state' / f'{WID}.route.json'
    published.write_text(json.dumps({'schema': 1, 'kind': 'gateway'}))      # whatever an earlier run left
    enqueue(deployer, data=export_zip(agent_extra=ROLES_V1))
    deployer.tick()
    assert (state(deployer).status, state(deployer).revert) == ('failed', 'down') and not published.exists()


def test_model_route_a_slow_reader_never_overwrites_a_newer_reading_or_reorders_the_log(tmp_path, monkeypatch):
    """The lock holds the read AND the remembered hash together: a reader that read the file before an edit and is slow must not, when it
    wakes, put its older reading over the newer one (the log would run backwards and the next heartbeat would log the newer file again)."""
    import threading

    from agentogami.hosts import golive_routes
    lines = []
    deployer = deployer_of(tmp_path, routes=CLIENT_POLICY, log=lines)
    deployer.routes()
    logged = lambda: [line for line in lines if 'golive: routes' in line]
    real, held, release, first = golive_routes.read_routes, threading.Event(), threading.Event(), [True]

    def stale(*args, **kwargs):
        result = real(*args, **kwargs)
        if first[0]:
            first[0] = False
            held.set()
            release.wait(5)          # this reader has the older file in hand and is slow to use it
        return result
    monkeypatch.setattr(golive_routes, 'read_routes', stale)
    routes_file_of(tmp_path, TEST_POLICY)
    slow = threading.Thread(target=deployer.routes)
    slow.start()
    assert held.wait(5)
    routes_file_of(tmp_path, routes_yaml('client', **{WID: EXCEPTION}))         # the operator edits again
    quick = threading.Thread(target=deployer.routes)
    quick.start()
    quick.join(0.3)                                                             # with the lock it waits for the slow reader
    release.set()
    slow.join(5), quick.join(5)
    kinds = [('exceptions: ' + WID in line, 'policy test' in line) for line in logged()[1:]]
    assert kinds == [(False, True), (True, False)], 'the older reading logs first, the newer one last'
    deployer.routes()
    assert len(logged()) == 3, 'nothing is logged again: the newer reading is the one remembered'


def test_model_route_the_real_process_reads_the_routes_file_beside_its_config_not_the_working_folder(tmp_path):
    """`python -m agentogami.hosts.golive_deployer --config <file>` finds `golive.routes.yaml` in the config's own folder: a customer serve is
    refused by the real process, and a `test` file in the working folder changes nothing. The child runs THIS checkout (an explicit
    PYTHONPATH, never whatever the environment finds) and a stub `docker` first on PATH records every call: none may be made."""
    import subprocess
    import sys

    import agentogami
    deployer = deployer_of(tmp_path, routes=None)
    raw = {key: (str(value) if isinstance(value, Path) else value)
           for key, value in config_of(tmp_path).model_dump(mode='json', exclude_none=True).items()}
    (tmp_path / 'etc').mkdir()
    (tmp_path / 'etc' / 'golive.yaml').write_text(yaml.safe_dump(raw))
    (tmp_path / 'etc' / 'golive.routes.yaml').write_text(CLIENT_POLICY)
    elsewhere = tmp_path / 'cwd'
    elsewhere.mkdir()
    (elsewhere / 'golive.routes.yaml').write_text(TEST_POLICY)
    stub, calls = tmp_path / 'bin', tmp_path / 'docker-calls'
    stub.mkdir()
    (stub / 'docker').write_text(f'#!/bin/sh\necho "$@" >> {calls}\nexit 1\n')
    (stub / 'docker').chmod(0o755)
    root = str(Path(agentogami.__file__).resolve().parent.parent)
    env = {**os.environ, 'PYTHONPATH': os.pathsep.join(filter(None, [root, os.environ.get('PYTHONPATH')])),
           'PATH': str(stub) + os.pathsep + os.environ.get('PATH', '')}
    rid = enqueue(deployer)
    done = subprocess.run([sys.executable, '-m', 'agentogami.hosts.golive_deployer', '--config', str(tmp_path / 'etc' / 'golive.yaml'), '--once'],
                          cwd=elsewhere, env=env, capture_output=True, text=True, timeout=120)
    assert done.returncode == 0, done.stderr[-500:]
    assert not calls.exists(), 'no docker call was made'
    assert NEEDS_A_ROUTE in refusal_of(deployer, rid)['reason']
    assert 'policy client' in done.stderr and f'{WID} refused' in done.stderr, 'the real process logs the policy and the workspace'
    assert state_bytes(deployer) is None
    assert json.loads((deployer.config.spool / 'state' / 'deployer.json').read_text())['policy'] == 'client'


def test_model_route_a_refusal_that_cannot_be_written_leaves_the_request_pending_and_the_live_state_alone(tmp_path, monkeypatch):
    from agentogami.hosts import golive_deployer
    first, second = _live_then_client_policy(tmp_path)
    before = state_bytes(second)
    rid = enqueue(second, event='e2', order=2)
    real, lines = golive_deployer.atomic_write, []
    second.log = lines.append

    def failing(path, *args, **kwargs):
        if Path(path).name.startswith('refused-'):
            raise OSError(28, 'No space left on device')
        return real(path, *args, **kwargs)
    monkeypatch.setattr(golive_deployer, 'atomic_write', failing)
    assert second.tick() == [], 'not handled: it stays for the next pass'
    assert state_bytes(second) == before, 'no `failed` over a live agent'
    requests = second.config.spool / 'requests'
    assert (requests / f'{rid}.json').exists() and not (requests / 'done' / f'{rid}.json').exists()
    assert any('could not be written' in line for line in lines) and not any('failed unexpectedly' in line for line in lines)
    monkeypatch.setattr(golive_deployer, 'atomic_write', real)
    assert second.tick() == [rid] and NEEDS_A_ROUTE in refusal_of(second, rid)['reason'] and state_bytes(second) == before


def test_model_route_what_the_file_got_wrong_is_logged_never_a_key_or_value_of_it(tmp_path):
    lines = []
    deployer = deployer_of(tmp_path, routes=None, log=lines)
    path = tmp_path / 'golive.routes.yaml'
    for text in (routes_yaml('client', **{'ws_SENTINELKEYTEXT': EXCEPTION}),
                 routes_yaml('client', **{WID: {**EXCEPTION, 'sentinelfield': 1}}), 'policy: test\nsentinelkeytext: {}\n'):
        path.write_text(text)
        deployer.routes()
    logged = ' '.join(line for line in lines if 'not usable' in line)
    assert logged.count('not usable') == 3
    assert 'SENTINEL' not in logged.upper() and '<workspace>' in logged and '<key>' in logged


def test_model_route_an_exception_may_name_any_client_id_a_spec_ref_may_and_the_log_stays_one_line(tmp_path):
    odd = 'acme corp/\u00e9x\nsecond line'
    lines = []
    deployer = deployer_of(tmp_path, routes=routes_yaml('client', **{WID: {**EXCEPTION, 'client_id': odd}}), log=lines)
    rid = enqueue(deployer, spec=SPEC.model_copy(update={'client_id': odd}))
    deployer.tick()
    assert refusal_of(deployer, rid) is None and state(deployer).status == 'live', 'the id of a real client is an id'
    assert all('\n' not in line for line in lines) and any('client=' in line for line in lines)
    routes_file_of(tmp_path, routes_yaml('client', **{WID: {**EXCEPTION, 'client_id': 'x' * 129}}))
    deployer.routes()
    assert 'not usable' in lines[-1]
    routes_file_of(tmp_path, routes_yaml('client', **{WID: {**EXCEPTION, 'client_id': '   '}}))
    deployer.routes()
    assert 'not usable' in lines[-1], 'a blank id names nothing'


def test_model_route_a_routes_read_that_raises_never_ends_a_heartbeat(tmp_path, monkeypatch):
    from agentogami.hosts import golive_routes
    lines = []
    deployer = deployer_of(tmp_path, routes=TEST_POLICY, log=lines)

    def broken(*args, **kwargs):
        raise RecursionError('maximum recursion depth exceeded')
    monkeypatch.setattr(golive_routes, 'read_routes', broken)
    deployer.heartbeat()
    assert beat_of(deployer)['policy'] == 'client' and any('not usable' in line for line in lines)
    rid = enqueue(deployer)
    assert deployer.tick() == [rid] and NEEDS_A_ROUTE in refusal_of(deployer, rid)['reason']


def test_model_route_a_deferred_refusal_logs_once_and_does_not_read_the_archive_again(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from agentogami.hosts import golive_deployer
    lines = []
    deployer = deployer_of(tmp_path, routes=CLIENT_POLICY, log=lines)
    rid = internal_serve(deployer, data=b'this is not a zip file')        # read as a customer agent: refused, after one read of the archive
    real_write, hashed = golive_deployer.atomic_write, []

    def failing(path, *args, **kwargs):
        if Path(path).name.startswith('refused-'):
            raise OSError(28, 'No space left on device')
        return real_write(path, *args, **kwargs)
    monkeypatch.setattr(golive_deployer, 'atomic_write', failing)
    monkeypatch.setattr(golive_deployer, 'hashlib', SimpleNamespace(sha256=lambda data: hashed.append(1) or hashlib.sha256(data)))
    for _ in range(4):
        assert deployer.tick() == []
    assert len([line for line in lines if 'could not be written' in line]) == 1, 'once per request, not once per pass'
    assert len(hashed) == 1, 'the 25 MiB archive is hashed once, not at every retry'
    monkeypatch.setattr(golive_deployer, 'atomic_write', real_write)
    assert deployer.tick() == [rid] and refusal_of(deployer, rid) is not None
    assert not deployer._deferred and not deployer._audiences, 'nothing is kept for an answered request'


def test_model_route_a_refusal_left_behind_never_shadows_a_serve_that_an_exception_later_allows(tmp_path):
    first, second = _live_then_client_policy(tmp_path)
    rid = enqueue(second, event='e2', order=2)
    marker = second.config.spool / 'requests' / f'refused-{rid}.json'
    marker.write_text(json.dumps({'request_id': rid, 'reason': 'stale', 'at': '2026-11-19T10:00:00+00:00'}))   # written, then the write "failed"
    routes_file_of(tmp_path, routes_yaml('client', **{WID: EXCEPTION}))
    assert second.tick() == [rid]
    assert not marker.exists(), 'unlinked before the serve went ahead'
    assert state(second).request_id == rid and state(second).status == 'live'
