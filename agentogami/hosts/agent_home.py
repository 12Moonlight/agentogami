"""05.24 named Home projection (product-ux, design 4.4/8.1, I11).

ProductServices supplies owned file records. Home reads create no workspace,
agent, budget or run and never infer machine truth from a designer's words.
"""
import asyncio
import re
import threading
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Request
from pydantic import Field, AfterValidator, BaseModel, ConfigDict, StringConstraints, ValidationError
from sqlalchemy import select
from sqlalchemy.exc import NoResultFound
from starlette.exceptions import HTTPException

from agentogami.contracts import Cost, GuardViolation, NotFound, Principal, PrincipalKind, SpecRef, TERMINAL_RUN_STATUSES, UsageSummary
from brain.ext.workspace import MAX_AGENT_NAME_CHARS, WorkspaceError
from agentogami.kernel.policy import scope_of
from agentogami.kernel.runtime.inspection import root_usage_rows, usage_of
from agentogami.kernel.runtime.workspace_reads import associated_workspaces_runs
from agentogami.kernel.state import tables
from agentogami.kernel.state.repositories import in_scope


class HomeAgent(BaseModel):
    model_config = ConfigDict(extra='forbid', frozen=True)
    workspace_id: str
    name: str
    # `ready` is a committed build that is not live (the host's one live fact, live_fact.py); `live` only when it is.
    status: Literal['draft', 'building', 'ready', 'live', 'needs_you', 'unavailable']
    version: int | None                  # the committed build's version
    # review F2: the version that is live, when it is: the committed one, or an earlier one the person put live that this
    # server still serves while the committed build waits for its own Go live (then `version` is the newer one, not live yet).
    live_version: int | None = None
    spend: UsageSummary | None
    copied: bool = Field(default=False, exclude_if=lambda value: not value)   # This agent was copied from another of the person's agents ("Copied" on Home); absent when false, so older readers' answers do not change


class AgentHome(BaseModel):
    model_config = ConfigDict(extra='forbid', frozen=True)
    agents: tuple[HomeAgent, ...]
    copy_enabled: bool = Field(default=False, exclude_if=lambda value: not value)   # The operator's switch; Studio shows "Copy" only when the routes exist; absent when off


def _name(value):
    from agentogami.hosts.api import _plain
    _plain(value)
    if not value.strip() or any(ord(char) < 32 for char in value):
        raise ValueError('name must contain plain text')
    return value.strip()


class AgentNameBody(BaseModel):
    model_config = ConfigDict(extra='forbid', frozen=True, hide_input_in_errors=True)
    name: Annotated[str, StringConstraints(strict=True, max_length=MAX_AGENT_NAME_CHARS), AfterValidator(_name)]


class AgentName(BaseModel):
    model_config = ConfigDict(extra='forbid', frozen=True)
    name: str


def require_person(principal):
    if principal.kind is not PrincipalKind.USER:
        raise HTTPException(404, 'unknown home')


_TITLE_CHARS = 60


def _purpose_title(text):
    """A short title from the purpose line (point 2: the design's title by default, renamable): its first sentence when it is at
    most `_TITLE_CHARS` characters, its own end punctuation dropped; None for a text with no words or a first sentence longer than
    a title, which is never cut (the caller then says its default, "New agent").

    N1 (e2e golden bakery run 2): "Answer bakery customers' questions (hours, location…" was shown to customers. Joint pass: a cut at a
    whole word still read as a sentence stopped half-way ("Sales Totals Helper gives the internal sales team exact")."""
    first = re.split(r'(?<=[.!?\u061f])\s|\n', (text or '').strip(), maxsplit=1)[0].strip().rstrip('.!?\u061f').strip()
    return first if first and len(first) <= _TITLE_CHARS else None


def _designed_name(store, workspace_id):
    """N1: the name the designer recorded on the typed draft (`record_setting` `name`, brain.designer_ops.design_name),
    checked as a design title is (Hermes sanitize_title, ext/workspace.validate_design_title); None when there is none or
    it is not a plain title."""
    from brain.designer_destination import read_draft
    from brain.designer_ops import design_name
    from brain.ext.workspace import validate_design_title
    try:
        return validate_design_title(design_name(read_draft(store, workspace_id)) or '')
    except (WorkspaceError, OSError, ValueError):
        return None


def _display_name(products, principal, workspace_id, default='New agent', derived=True):
    from agentogami.hosts.product import principal_binding
    store = products.owned(principal, workspace_id)
    # Adapt Hermes hermes_state_titles.py:_set_session_title provenance ranking:
    # separate person metadata always wins; proposal writers never touch it.
    with store.writer(workspace_id):
        row = store.status(workspace_id)
        if row.get('principal') != principal_binding(principal):
            raise HTTPException(404, 'unknown workspace')
        named = row.get('agent_name') or store.proposal_title(workspace_id) or _designed_name(store, workspace_id)
        if named or not derived:
            return named or default
        # Lane A (D14): a typed design has no title of its own (only `propose_spec` carried one), so the agent is named by
        # its purpose, the line the build card confirms, until the person renames it.
        try:
            from agentogami.hosts.purpose_confirmation import _needs
            title = _purpose_title(_needs(store, workspace_id)[0])
        except (WorkspaceError, OSError, ValueError):
            title = None
        return title or default


def _summary(roots, building_runs, usage_rows):
    """(building, spend) of one agent from its verified roots (`_records`)."""
    if not roots:
        return False, None
    building = any(run.run_id in building_runs for run, _binding in roots)
    try:
        measured = [usage_of(usage_rows, run) for run, _binding in roots]
    except (NoResultFound, ValueError):
        return building, None
    currencies = {usage.settled.currency for usage in measured}
    if len(currencies) != 1:
        return building, None
    currency = currencies.pop()
    return building, UsageSummary(settled=Cost(amount=sum(item.settled.amount for item in measured), currency=currency),
        held=Cost(amount=sum(item.held.amount for item in measured), currency=currency))


async def _records(kernel, principal, workspace_ids):
    """{workspace id: (building, spend), or the refusal that makes the agent 'unavailable'} for each of `workspace_ids`.

    Reuse the admin projection's verified-root/root_usage mechanism without its operator grant.
    associated_workspaces_runs enforces this exact owner. N3: one unit reads every agent's verified roots, the build
    operations among them and their usage in bulk; each agent's answer is the one its own reads would give."""
    reads = {}
    async with kernel.host.units(scope_of(principal)) as uow:
        associated = await associated_workspaces_runs(uow, principal, workspace_ids, reads=reads)
        every = [run for roots in associated.values() if isinstance(roots, list) for run, _binding in roots]
        active = [run.run_id for run in every if run.status not in TERMINAL_RUN_STATUSES]
        operations = tables.operations
        building_runs = set() if not active else set((await uow.session.execute(select(operations.c.run_id).where(
            *in_scope(operations, uow.scope), operations.c.run_id.in_(active),
            operations.c.tool == 'brain.build_agent', operations.c.status.in_(['awaiting_approval', 'admitted']),
        ))).scalars())
        usage_rows = await root_usage_rows(uow, every)
    return {workspace_id: roots if isinstance(roots, Exception) else _summary(roots, building_runs, usage_rows)
            for workspace_id, roots in associated.items()}


def _display_names(products, principal, workspace_ids, stop):
    names = {}
    for workspace_id in workspace_ids:
        if stop.is_set():
            raise InterruptedError('the request was cancelled')
        names[workspace_id] = _display_name(products, principal, workspace_id)
    return names


async def in_thread(function, *args):
    """`asyncio.to_thread` for a worker that takes a `threading.Event` as its last argument and stops between items when
    it is set: a cancelled request (a restart in the middle of it) tells its thread to stop, so the shutdown does not
    wait for the whole scan to finish (N6)."""
    stop = threading.Event()
    try:
        return await asyncio.to_thread(function, *args, stop)
    except asyncio.CancelledError:
        stop.set()
        raise


def _live_refs(products, principal, rows, golive, stop):
    """{workspace id: (live, live version)} by the host's one live fact (live_fact.py): the person's Go live click and a
    real receipt, or this server's deployer state file (a local read; no deployer round trip per agent, brain-first-studio §3.2).
    While the committed build is not live, an earlier version the person put live that the deployer still serves keeps the agent
    live, with THAT version (review F2: the header shows it, customers use it). An unreadable record is not live."""
    from agentogami.hosts.live_fact import earlier_live, live_fact, serving_of, version_of
    found = {}
    for row in rows:
        if stop.is_set():
            raise InterruptedError('the request was cancelled')
        wid = row['workspace_id']
        found[wid] = (False, None)
        try:
            ref = SpecRef.model_validate(row['spec_ref']) if row.get('spec_ref') is not None else None
            if ref is None:
                continue
            store, serving = products.owned(principal, wid), serving_of(golive, wid)
            if live_fact(store, wid, principal, ref, serving=serving, served_here=golive is not None and golive.configured).live:
                found[wid] = (True, row.get('spec_current') if type(row.get('spec_current')) is int else None)
            elif (earlier := earlier_live(store, wid, principal, ref, serving)) is not None:
                found[wid] = (True, version_of(row, earlier))
        except (HTTPException, WorkspaceError, ValidationError, ValueError, KeyError, TypeError, OSError):
            found[wid] = (False, None)
    return found


async def home_agents(kernel, products, service, principal, *, inbox=None, golive=None) -> AgentHome:
    """The person's agents as Home shows them (`GET /api/home`); BF.2's `list_my_agents` and the Home status block read the
    same projection. `inbox` is a `read_inbox` result the caller already holds (its approvals and questions mark an agent
    `needs_you`); None reads it here. `golive` is this server's Go live entry (None: the one `golive_for` builds)."""
    rows = await in_thread(products.list, principal)
    if not rows:
        from agentogami.hosts.agent_copy_origins import copy_enabled
        return AgentHome(agents=(), copy_enabled=copy_enabled())
    from agentogami.hosts.golive import golive_for
    from agentogami.hosts.inbox import read_inbox
    if golive is None:
        golive = golive_for(kernel, products, None)    # only its spool is read here (`state_of`), never a person's authority
    workspace_ids = [row['workspace_id'] for row in rows]
    names = await in_thread(_display_names, products, principal, workspace_ids)
    live = await in_thread(_live_refs, products, principal, rows, golive)
    if inbox is None:
        inbox = await read_inbox(kernel, products, service, principal, names=names)
    attention = {row.workspace_id for row in (*inbox.approvals, *inbox.questions) if row.workspace_id is not None}
    records = await _records(kernel, principal, workspace_ids)
    agents = []
    from agentogami.hosts.agent_copy_origins import copied_workspaces
    async with kernel.host.units(scope_of(principal)) as uow:
        copied = await copied_workspaces(uow.session, principal.client_id, principal.tenant_id, principal.subject_id)
    for row in rows:
        name = names[row['workspace_id']]
        version, status = None, 'draft'
        try:
            if row.get('spec_ref') is not None:
                binding = SpecRef.model_validate(row['spec_ref'])
                if binding.client_id != principal.client_id or type(row.get('spec_current')) is not int or row['spec_current'] < 1:
                    raise ValueError('unreadable native agent binding')
                version, status = row['spec_current'], 'live' if live[row['workspace_id']][0] else 'ready'
            if isinstance(records[row['workspace_id']], Exception):
                raise records[row['workspace_id']]
            building, spend = records[row['workspace_id']]
            if building:
                status = 'building'
            if row['workspace_id'] in attention:
                status = 'needs_you'
        except (GuardViolation, NotFound, ValidationError, ValueError):
            status, spend = 'unavailable', None
        live_version = live[row['workspace_id']][1] if status != 'unavailable' and live[row['workspace_id']][0] else None
        agents.append(HomeAgent(workspace_id=row['workspace_id'], name=name,
            status=status, version=version, live_version=live_version, spend=spend, copied=row['workspace_id'] in copied))
    from agentogami.hosts.agent_copy_origins import copy_enabled
    return AgentHome(agents=tuple(agents), copy_enabled=copy_enabled())


def agent_home_router(kernel, products, authenticator):
    from agentogami.hosts.api import bearer

    actor = Annotated[Principal, Depends(bearer(authenticator))]
    router = APIRouter(prefix='/api', tags=['home'])
    from agentogami.hosts.golive import golive_for
    golive = golive_for(kernel, products, authenticator)

    @router.get('/home', response_model=AgentHome)
    async def home(request: Request, principal: actor):
        require_person(principal)
        return await home_agents(kernel, products, request.app.state.approval_service, principal, golive=golive)

    async def owned(workspace_id: str, principal: actor):
        require_person(principal)
        return await asyncio.to_thread(products.owned, principal, workspace_id)

    async def rename_body(request: Request, _store=Depends(owned)):
        from agentogami.hosts.product_routes import read_body
        return await read_body(request, AgentNameBody)

    @router.put('/workspaces/{workspace_id}/name', response_model=AgentName)
    async def rename(workspace_id: str, principal: actor, store=Depends(owned), body=Depends(rename_body)):
        from agentogami.hosts.product import principal_binding
        name = await asyncio.to_thread(store.set_agent_name, workspace_id,
            name=body.name, principal=principal_binding(principal))
        return AgentName(name=name)

    return router
