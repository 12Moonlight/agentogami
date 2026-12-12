"""05.26 / owned, read-only blueprint (design 4.4, 8.1, 8.6).

The compiler, canonical workspace attribution, credential custodian and ingest
store remain the authorities. Text and legacy gates cannot certify a tile.
"""
import asyncio
import hashlib
import json
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field

from agentogami.contracts import GuardViolation, NotFound, Principal, TenantScope
from brain.designer_destination import read_draft
from brain.ext.workspace import WorkspaceError
from agentogami.hosts.buildspec_validation import cap_floor_gap, read_buildspec_validation
from agentogami.hosts.committed_build import read_committed_build
from agentogami.hosts.inbox import read_inbox
from agentogami.hosts.knowledge_routes import job_view
from agentogami.hosts.purpose_confirmation import _needs as purpose_needs
from agentogami.hosts.workspace_transcripts import _credential_requests, _wire_transcript
from agentogami.kernel.policy import scope_of
from agentogami.hosts.agent_copy_origins import knowledge_origins
from agentogami.kernel.runtime.workspace_reads import associated_workspace_runs, read_workspace_transcript


class BlueprintTile(BaseModel):
    model_config = ConfigDict(frozen=True, extra='forbid')
    key: Literal['purpose', 'knowledge', 'connections', 'actions', 'guardrails', 'model']
    state: Literal['not_started', 'drafted', 'verified', 'needs_you']
    # NET-NEW display bounds: keep summaries and click-open explanations compact.
    summary: str = Field(max_length=240)
    explanation: str = Field(max_length=800)
    origin: str = Field(max_length=120)
    evidence: str | None = None
    # Which existing card finishes a needs-you tile (the credential card in chat); a hint, never authority.
    action: Literal['add_key', 'test_connection'] | None = None


class BlueprintStep(BaseModel):
    model_config = ConfigDict(frozen=True, extra='forbid')
    key: Literal['describe', 'design', 'build', 'test', 'live']
    state: Literal['not_started', 'drafted', 'verified', 'needs_you', 'unavailable']
    summary: str


class Blueprint(BaseModel):
    model_config = ConfigDict(frozen=True, extra='forbid')
    source_hash: str | None
    spec_hash: str | None
    build_identity: str | None
    changed_since_build: bool
    tiles: tuple[BlueprintTile, ...]
    steps: tuple[BlueprintStep, ...]
    ready_count: int
    missing: tuple[str, ...]
    attention_count: int
    fingerprint: str


def _digest(value):
    return 'sha256:' + hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'),
        ensure_ascii=True, default=str).encode()).hexdigest()


def _tile(key, state, summary, explanation, origin, evidence=None, action=None):
    return BlueprintTile(key=key, state=state, summary=summary[:240], explanation=explanation[:800],
        origin=origin, evidence=None if evidence is None else _digest(evidence), action=action)


def _capture(kernel, products, principal, wid):
    store = products.owned(principal, wid)
    with store.writer(wid):
        products.owned(principal, wid)
        status = store.status(wid)
        try:
            content = store.read_file(wid, 'design/proposed-spec.json')
        except WorkspaceError:
            content = None
        try:
            draft = read_draft(store, wid)
        except WorkspaceError:
            draft = None  # An unreadable draft is never a design.
        # Once its purpose is set the designer's typed draft IS the design the build compiles (there is no
        # proposed-spec.json), and `read_buildspec_validation` checks exactly that draft, so the blueprint reads the same.
        typed = draft if draft is not None and draft.purpose_at is not None else None
        check = None if content is None and typed is None else read_buildspec_validation(kernel, store, wid)
        # A saved design the check refuses only for the per-answer cap's floor names that reason, with its numbers
        floor = cap_floor_gap(kernel, store, wid) if typed is not None and _only_the_floor(check) else None
        try:
            # Same exact-byte reader and hash as the purpose card (05.37): read_file
            # normalizes CRLF, so hashing its text would never match the ledger.
            needs, needs_ref = purpose_needs(store, wid)
        except (WorkspaceError, OSError, ValueError):
            needs, needs_ref = None, None
        # Require the exact final confirmation and completed human request ledger,
        # including rejection ordering. A gate flag or older confirmed_ref is not proof.
        confirmations = [event for event in store._events(wid) if event.get('subject') == 'needs'
            and event.get('type') in ('user_confirmed', 'user_rejected')]
        purpose = None
        if needs_ref and confirmations:
            event = confirmations[-1]
            payload = event.get('payload') or {}
            kept = store.recall_result(wid, payload.get('request_id', ''))
            if (event.get('type') == 'user_confirmed'
                    and payload.get('subject_ref') == needs_ref
                    and kept and kept.get('_pending') is not True and kept.get('decision') == 'confirm'
                    and kept.get('event_id') == event.get('event_id') and kept.get('subject') == 'needs'):
                purpose = event['event_id']
        build = None
        if status.get('spec_ref'):
            try:
                _, ref, manifest = read_committed_build(store, wid, principal, status, client_root=kernel.client.root)
                build = {'ref': ref.model_dump(mode='json'), 'source_hash': manifest['source_hash']}
                # (amends ), lane A D6: the owner's approval of the build card IS the purpose confirmation (the
                # card shows the purpose line). It confirms the CURRENT purpose only while the card's line is the current
                # S1, and only when the owner approved that exact spec (never a peer's decision or a session-grant build):
                # the rule hosts/brain_designer_facts.py applies to the Learn step.
                from agentogami.hosts.spec_approval import spec_approval_state
                shown = (manifest.get('purpose') or {}).get('subject_ref')
                if (purpose is None and needs_ref and shown == needs_ref
                        and spec_approval_state(store, wid, principal, ref).approved):
                    purpose = 'build-approval:' + ref.spec_hash
            except (WorkspaceError, OSError, ValueError, KeyError, TypeError):
                pass  # A stale status pointer never proves a build.
        return check, needs is not None, purpose, build, typed, floor


# What the blueprint says of a saved design below the per-answer cap's floor. The build the client approved keeps its
# approval and may go live as approved (the served agent starts on compose's own report, where the floor is a warning); the floor
# applies from the next build, whose card refuses a lower cap.
FLOOR_SUMMARY = 'The per-answer cap {currency} {cap} is below the minimum {currency} {least} for this model; raise it on the next build.'
FLOOR_APPROVED = ('This build was approved before this minimum existed: it may go live as approved. The next build needs the '
                  'higher cap.')
FLOOR_NOT_BUILT = 'The build card refuses a lower cap: raise it before the build.'


def _only_the_floor(check) -> bool:
    """Whether the saved design's check refuses only for the retry floor (`validation.RETRY_FLOOR_RULE`), by its rule id."""
    from agentogami.kernel.compose.validation import RETRY_FLOOR_RULE
    validation = None if check is None else check.report.validation
    return (check is not None and not check.report.refusals and validation is not None and bool(validation.refusals)
            and all(item.rule == RETRY_FLOOR_RULE for item in validation.refusals))


async def _knowledge(kernel, principal, wid, check):
    if check is None or not check.knowledge_indexes:
        return _tile('knowledge', 'not_started', 'No knowledge sources declared.',
            'Choose the sources this agent should use.', 'Saved design')
    from agentogami.capabilities.knowledge.store import KnowledgeStore
    async with kernel.host.units(scope_of(principal)) as uow:
        associated = await associated_workspace_runs(uow, principal, wid)
        run_map = {run.run_id: run for run, _ in associated}
        # The job of a copied workspace names the copy's job run (agent_copy_origins); it has no run row.
        run_ids = await knowledge_origins(uow.session, principal.client_id, principal.tenant_id, principal.subject_id, wid, tuple(run_map))
    rows = await KnowledgeStore(kernel.host.engine).blueprint_jobs(
        scope=TenantScope(client_id=principal.client_id, tenant_id=principal.tenant_id), owner_subject_id=principal.subject_id,
        run_ids=run_ids, index_names=check.knowledge_indexes)
    chosen = []
    valid = True
    for index in check.knowledge_indexes:
        candidates = [row for row in rows if row['index_name'] == index]
        if not candidates:
            valid = False
            continue
        newest = candidates[0]
        if len(candidates) > 1 and candidates[1]['created_at'] == newest['created_at']:
            valid = False
        selection = newest['selection'] or {}
        run = run_map.get(newest['run_id'])
        sources = selection.get('sources')
        # A copy's job has no run row (run is None); its selection's principal identity is compared with the caller, and the run lookup is skipped.
        identity = selection.get('principal') or {}
        owned = (identity.get('client_id') == principal.client_id and identity.get('tenant_id') == principal.tenant_id
                 and identity.get('subject_id') == principal.subject_id) if run is None else (
                selection.get('principal') == run.principal.model_dump(mode='json') and selection.get('scope') == run.scope.model_dump(mode='json'))
        if (not owned
                or selection.get('model_id') != newest['current_model_id']
                or selection.get('dimensions') != newest['current_dimensions']
                or selection.get('kind') not in ('pages', 'document')
                or not isinstance(sources, list) or not sources or len(set(sources)) != len(sources)
                or newest['state'] != 'complete' or newest['pages_skipped']
                or newest['pages_read'] != len(sources) or newest['cost'].get('usage_complete') is not True):
            valid = False
        chosen.append(newest)
    count = sum(row['pages_read'] for row in chosen)
    stuck = [row['index_name'] for row in chosen if row['state'] in ('failed', 'unresolved')]
    state = 'verified' if valid else 'needs_you' if stuck else 'drafted'
    return _tile('knowledge', state,
        f'Your knowledge · {count} pages read' if valid else f"Reading {stuck[0]} did not finish. Try it again." if stuck
        else 'Knowledge sources await a complete ingest.',
        'The latest owned selection for every declared index must finish completely under this workspace run and the current index model.',
        'Knowledge ingest results', [{'result': job_view(row), 'selection': _digest(row['selection']),
            'run': _digest(row['run_id']), 'model': row['current_model_id'],
            'dimensions': row['current_dimensions']} for row in chosen])


async def _listed_knowledge(kernel, principal, wid, typed, listed):
    """The typed draft's own list of the sources this agent may search, shown by name.

    The list is the draft's `retrieval.sources` (source ids of THIS workspace, as `add_knowledge` resolved them) and the
    names are the host's record of them (`knowledge_names`). The tile is verified only when the engine's own source rows
    show every listed source ready in this workspace (the ingest result, `cap_knowledge.sources`), never from the draft."""
    from agentogami.hosts.knowledge_scope import workspace_sources
    index = ((typed.spec.get('capabilities') or {}).get('retrieval') or {}).get('index')
    async with kernel.host.units(scope_of(principal)) as uow:
        ready = await workspace_sources(await uow.session.connection(),
            TenantScope(client_id=principal.client_id, tenant_id=principal.tenant_id), wid)
    held = {source_id: name for found_index, source_id, name in ready if found_index == index}
    names = list(dict.fromkeys(typed.knowledge_names.get(source_id) or held.get(source_id) or source_id for source_id in listed))
    reads = names[0] if len(names) == 1 else f'{len(names)} sources: ' + ', '.join(names)
    complete = all(source_id in held for source_id in listed)
    return _tile('knowledge', 'verified' if complete else 'drafted',
        f'Reads {reads}' if complete else f'Not ready yet: {reads}',
        'This agent reads only the sources listed in its design, and each one must be ready in this workspace.',
        'Knowledge sources of this workspace', [{'index': index, 'source_id': source_id, 'name': held.get(source_id)}
            for source_id in listed])


async def _knowledge_tile(kernel, principal, wid, check, typed):
    listed = None if typed is None else ((typed.spec.get('capabilities') or {}).get('retrieval') or {}).get('sources')
    if not listed:
        return await _knowledge(kernel, principal, wid, check)   # a BuildSpec proposal: its index's latest ingest
    return await _listed_knowledge(kernel, principal, wid, typed, tuple(listed))


# A database or mail card that names no destination takes the one the client types on it, so a
# stored login of its kind with a destination is that card's; a card that names one holds only a login stored for exactly it.
TYPED_ON_CARD = ('postgresql', 'mysql', 'smtp')


def card_holds(need, current) -> bool:
    """Whether the stored credential metadata `current` (or None) is the one the card `need` asks for: its kind, and its
    destination (any the client typed, for a card of `TYPED_ON_CARD` that names none)."""
    if current is None or current['kind'] != need['kind']:
        return False
    if need.get('destination') is None and need['kind'] in TYPED_ON_CARD:
        return current['destination'] is not None
    return current['destination'] == need.get('destination')


async def _connections(kernel, products, credentials, principal, wid, check):
    _, _, rows = await read_workspace_transcript(kernel.host.units, principal, wid)
    requests = await _credential_requests(kernel, products, principal, wid, rows)
    transcript = _wire_transcript(rows, requests)
    needs = {}
    for message in transcript:
        for part in message.get('parts', []):
            if part.get('kind') == 'credential_request':
                need = part['need']
                needs[need['ref']] = need  # latest canonical request supersedes an older destination
    # A key card the draft no longer uses (a removed connector) is not a connection this agent needs
    from agentogami.hosts.brain_designer_facts import needs_use
    withdrawn = (await needs_use(kernel, products, principal, wid, needs)).withdrawn
    needs = {ref: need for ref, need in needs.items() if ref not in withdrawn}
    if not needs:
        declared = bool(check and check.connectors)
        return _tile('connections', 'drafted' if declared else 'not_started',
            'Connection settings proposed.' if declared else 'No connections requested.',
            'A declared connector or a claim in chat cannot replace an owned connection request and a current passed test.', 'Connection requests')
    try:
        metadata = {row['ref']: row for row in await credentials.current_tests(principal, needs)}
    except NotFound:
        metadata = {}
    evidence = []
    for need in needs.values():
        current = metadata.get(need['ref'])
        if not card_holds(need, current) or not current['current_success']:
            # "Orders database · needs a key": the person's service name, and whether a key or only a test is missing.
            stored = card_holds(need, current)
            return _tile('connections', 'needs_you', f"{need['service']} · {'needs a test' if stored else 'needs a key'}",
                'Use the connection card in chat. Its destination and current credential revision must match a passed test.',
                'Owned connection requests', [needs, metadata], action='test_connection' if stored else 'add_key')
        evidence.append(current)
    names = [need['service'] for need in needs.values()]
    return _tile('connections', 'verified', f'{names[0]} · connected' if len(names) == 1 else f'{len(names)} connection tests passed.',
        'Each requested destination matches the current credential revision and its latest passed test.',
        'Credential test records', [needs, evidence])


async def _test_step(units, quality, principal, wid, build, changed):
    """05.26: Test is verified only by the owner's newest stored 04.98 report for the CURRENT committed build,
    and only when that report is complete and its gates are eligible. No report, another version's report, a
    build that changed since, or an unreadable record leaves it unavailable; a failing report needs the person."""
    from agentogami.hosts.report_card_routes import latest_evaluation_id
    none = BlueprintStep(key='test', state='unavailable', summary='A current passing agent test report is not available.')
    if quality is None or build is None or changed:
        return none
    try:
        evaluation_id = await latest_evaluation_id(units, principal, wid)
        if evaluation_id is None:
            return none
        card = await quality.report_card(principal, wid, evaluation_id)
    except (GuardViolation, NotFound, ValueError):
        return none
    if card['pins']['agent_spec_ref'] != build['ref']:
        return BlueprintStep(key='test', state='unavailable', summary='The latest test report is for a different version.')
    totals = card['totals']
    if totals['of'] and int(totals.get('invalid') or 0) >= totals['of']:
        # No question ran (each `invalid` after its one rerun): not tested, never "0 of N passed"
        return BlueprintStep(key='test', state='needs_you', summary=f"None of its {totals['of']} test questions could run, so "
                             'this version is not tested yet. Run the test again from Quality.')
    done = f"{totals['passed']} of {totals['of']} test questions passed."
    if card['phase'] == 'completed' and not card['incomplete'] and card['gates']['eligible']:
        return BlueprintStep(key='test', state='verified', summary=done)
    graded = int(totals['passed']) + int(totals.get('failed') or 0)
    if graded < totals['of']:
        # Cases with no verdict (a limit stopped them first) are not graded, never counted as answers that did not pass
        rest = totals['of'] - graded
        return BlueprintStep(key='test', state='needs_you', summary=f"{totals['passed']} of {graded} graded test questions "
                             f"passed; {rest} {'was' if rest == 1 else 'were'} not graded. Open Quality to see why.")
    return BlueprintStep(key='test', state='needs_you', summary=f'{done} Open Quality to see what did not pass.')


def _who(products, principal, wid):
    """The agent for a person, never a hash: ": <name> · Version <n>" (the name the person gave it, or the one it was
    given from its purpose, and the number of the version that is live). A part that cannot be read is left out, and with
    neither the sentence says no more than it did. The image digest of the receipt is a fact for Advanced, not for this line."""
    from fastapi import HTTPException

    from agentogami.hosts.agent_home import _display_name
    try:
        name = _display_name(products, principal, wid, default='')
        store = products.owned(principal, wid)
        with store.writer(wid):
            version = store.status(wid).get('spec_current')
    except (HTTPException, WorkspaceError, ValueError, KeyError, TypeError, OSError):
        return ''
    number = version if type(version) is int and version >= 1 else None
    if name and number is not None:
        return f': {name} · Version {number}'
    return f': {name}' if name else ''


def _live_step(products, principal, wid, build, changed, serving=None, served_here=False):
    """05.26: the Live step of the CURRENT committed build, worded from the host's one live fact (`live_fact.py`): the
    person's Go live click on that build AND a receipt that is not a local test, or this server's deployer serving it. A changed
    build or a record that cannot be read leaves it unavailable. The brain's words never make an agent live.

    On a server that serves agents, `serving` is the deployer's state (golive.py). While it is starting, has failed or
    is stopped for this build, the step says so; the receipt it read back is recorded by the live read before this step.
    On a server that does not serve agents, a click is a request nothing here will start, and the step says so (it no
    longer asks for a packaging receipt the person has no control for)."""
    from agentogami.contracts import SpecRef
    from agentogami.hosts.live_fact import earlier_live, live_fact
    none = BlueprintStep(key='live', state='unavailable', summary='Not live yet.')
    if build is None or changed:
        return none
    try:
        ref = SpecRef.model_validate(build['ref'])
        store = products.owned(principal, wid)
        fact = live_fact(store, wid, principal, ref, serving=serving, served_here=served_here)
        earlier = earlier_live(store, wid, principal, ref, serving) if fact.state == 'none' else None
    except (WorkspaceError, ValueError, KeyError, TypeError, OSError):
        return none
    if fact.state == 'none':
        # review F2: an earlier version the person put live is still served (Home and the header say live, with it)
        return none if earlier is None else BlueprintStep(key='live', state='drafted',
            summary='An earlier version is live; this version is not live yet.')
    if fact.state == 'starting':
        return BlueprintStep(key='live', state='drafted', summary='Starting your agent on this server.')
    if fact.state == 'failed':
        return BlueprintStep(key='live', state='drafted', summary=f'Going live failed: {fact.reason or "see the review"}'[:1000])   # P58
    if fact.state == 'stopped':
        return BlueprintStep(key='live', state='unavailable', summary='Stopped. Start it again from the review.')
    if fact.state == 'pending':   # The receipt comes from this server's deployer, not from a person's paste
        return BlueprintStep(key='live', state='drafted', summary='Going live on this server.')
    if fact.state == 'requested':
        return BlueprintStep(key='live', state='drafted', summary='Go live requested — this server does not start agents yet.')
    who = _who(products, principal, wid)
    if fact.state == 'local':    # a stand-in proof: the package boots and answers, nothing is deployed (owner's question)
        return BlueprintStep(key='live', state='drafted', summary=f'Delivered — tested locally (not yet deployed){who}.')
    return BlueprintStep(key='live', state='verified', summary=f'Your agent is live{who}.')


async def _serving(golive, principal, wid, build):
    """Reconcile serving first (so a read-back receipt is recorded), then the deployer's state; None off-server."""
    if golive is None or not golive.configured or build is None:
        return None
    try:
        await golive.view(principal, wid)
    except Exception:   # the live step falls back to the ledger's records; the review shows the reason
        return None
    return await asyncio.to_thread(golive.state_of, wid)


def actions_summary(tools) -> str:
    """The Actions tile's sentence: how many tools the composition check checked and how many of them only read, one of each
    singular ("1 checked tool · 1 read tool")."""
    def count(n, word):
        return f'{n} {word}' + ('' if n == 1 else 's')
    return f'{count(len(tools), "checked tool")} · {count(sum(tool.effect.value == "read" for tool in tools), "read tool")}'


async def read_blueprint(kernel, products, credentials, approvals, principal, wid, quality=None, golive=None):
    check, has_needs, purpose, build, typed, floor = await asyncio.to_thread(_capture, kernel, products, principal, wid)
    drafted = has_needs or check is not None
    tiles = [_tile('purpose', 'verified' if purpose else 'drafted' if drafted else 'not_started',
        'Your purpose is confirmed.' if purpose else 'Your purpose is drafted.' if drafted else 'Describe what you need.',
        'Confirmation must match the current saved needs. You confirm your purpose once, together with the build, on the build card.' if not purpose
        else 'Your completed confirmation matches the exact saved needs.',
        'Your saved needs' if has_needs else 'Saved proposal', purpose)]
    tiles.append(await _knowledge_tile(kernel, principal, wid, check, typed))
    tiles.append(await _connections(kernel, products, credentials, principal, wid, check))
    composition = check.report.composition if check and (check.report.ok or floor) else None
    summaries = {}
    if composition:
        # Effect classes and limits come from the real check, never labels.
        profile = 'Read and suggest' if composition.profile.value == 'assist' else 'Act with approvals'
        summaries = {'actions': actions_summary(composition.tools),
            'guardrails': f'{profile} · {composition.limits.model_requests} model requests per run' +
                (f' · {composition.spend.per_run} {composition.spend.currency} per run' if composition.spend.per_run is not None else ''),
            'model': f'{len(check.models)} model roles · ' + ' · '.join(sorted({role.model for role in check.models.values()}))}
    source = check.source_hash if check else None
    changed = bool(build and (build['source_hash'] != source or build['ref']['spec_hash'] != (check.spec_hash if check else None)))
    said = None if floor is None else FLOOR_SUMMARY.format(cap=floor[0], least=floor[1], currency=floor[2])
    for key in ('actions', 'guardrails', 'model'):
        if key == 'guardrails' and said is not None:
            tiles.append(_tile(key, 'drafted', said, FLOOR_APPROVED if build and not changed else FLOOR_NOT_BUILT,
                               'Current composition check', check.model_dump(mode='json')))
            continue
        tiles.append(_tile(key, 'verified' if composition else 'drafted' if check else 'not_started',
            summaries.get(key, 'The saved design needs a successful composition check.' if check else 'No design proposed yet.'),
            {'actions': 'Tools and effect classes were checked against the current server catalog. This grants no permission to run an action.',
             'guardrails': 'The current composition supplies this profile, its exact run limits and approval rules.',
             'model': 'Model roles come from the current compiled design.'}[key] if composition else 'A current successful composition report is required.',
            'Current composition check', check.model_dump(mode='json') if check else None))
    inbox = await read_inbox(kernel, products, approvals, principal)
    attention = sum(item.workspace_id == wid for item in (*inbox.approvals, *inbox.questions))
    if attention:
        tiles[0] = tiles[0].model_copy(update={'state': 'needs_you',
            'explanation': 'An approval or question needs your response in the shared chat or Inbox.'})
    identity = _digest(build['ref']) if build else None
    steps = (
        BlueprintStep(key='describe', state=tiles[0].state, summary=tiles[0].summary),
        BlueprintStep(key='design', state='drafted' if said else 'verified' if composition else 'drafted' if check else 'not_started',
                      summary=said or ('Current composition checked.' if composition else 'Design your agent.')),
        BlueprintStep(key='build', state='verified' if build and not changed else 'drafted' if check else 'not_started', summary='Current approved build.' if build and not changed else 'An approved current build is required.'),
        await _test_step(kernel.host.units, quality, principal, wid, build, changed),
        await asyncio.to_thread(_live_step, products, principal, wid, build, changed,
                                await _serving(golive, principal, wid, build), golive is not None and golive.configured),
    )
    body = dict(source_hash=source, spec_hash=check.spec_hash if check else None, build_identity=identity,
        changed_since_build=changed, tiles=tuple(tiles), steps=steps,
        ready_count=sum(tile.state == 'verified' for tile in tiles),
        missing=tuple(f'{tile.key.capitalize()}: {tile.summary}' for tile in tiles if tile.state != 'verified'),
        attention_count=attention)
    return Blueprint(**body, fingerprint=_digest({**body, 'tiles': [tile.model_dump() for tile in tiles],
        'steps': [step.model_dump() for step in steps]}))


def blueprint_router(kernel, products, authenticator):
    from agentogami.hosts.api import bearer
    actor = Annotated[Principal, Depends(bearer(authenticator))]
    router = APIRouter(prefix='/api/workspaces/{workspace_id}', tags=['blueprint'])
    from agentogami.hosts.golive import golive_for
    golive = golive_for(kernel, products, authenticator)

    @router.get('/blueprint', response_model=Blueprint)
    async def blueprint(workspace_id: str, request: Request, principal: actor):
        await asyncio.to_thread(products.owned, principal, workspace_id)
        from agentogami.hosts.report_card_routes import quality_evaluation
        return await read_blueprint(kernel, products, request.app.state.credentials,
            request.app.state.approval_service, principal, workspace_id,
            quality=quality_evaluation(kernel, products, authenticator), golive=golive)

    return router
