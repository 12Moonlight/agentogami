"""Go live starts serving the agent on this server; the platform app's side (design/go-live-d353.md).

The app never starts a container. A person's ledger record says what should serve, the app writes that as a request into
the spool (`golive_spool.py`), and the host's deployer (`golive_deployer.py`, outside this container) serves it as the
agent's own container set and writes back what it read. The records, all made only by the current human workspace owner:

| Click | Ledger record (exact SpecRef) | Spool request |
|---|---|---|
| Go live (05.37) | `deliver` confirm | serve (the 05.44 export of the committed build) |
| Start (after a stop, or to allow a website) | `serving` confirm, with the websites | serve |
| Stop | `serving` reject | stop |
| Return to an earlier version (05.10) while serving, when that version was put live before | `serving` confirm of the restored build | serve |

The desired state of a version is its newest such record (the ledger's order). It is read again on every reconcile (each
live read, and right after each click), so a crash between the record and the spool is repaired by the next read: the
request id is derived from the record's event id, so the same record always names the same request. The receipt (05.52,
) is recorded only when the deployer's state answers THIS request: the same request id, the same export sha256 and
the same SpecRef, with the read-back receipt `check_receipt` accepts. A state file is never trusted for anything else.

An agent whose export names client credentials (the shop's key pair, a kept query's database login) gets them released from
the clicking person's own vault and sealed to the deployer (`golive_credentials.py`, `golive_seal.py`, design §8.1): the
sealed file `<id>.secrets` is written before the request, and only ciphertext is in the spool.

Without `AGENTOGAMI_GOLIVE_DIR` the app is what it was: the click is recorded and the package/receipt path stays.
Pattern: the durable intent and its read-back are reference's deletion outbox (reference-app
backend/app/services/stored_content_service.py:drain_deletion_outbox L810); the heartbeat is Hermes's (golive_spool.py).
"""

import asyncio
import contextlib
import fcntl
import hashlib
import json
import logging
import os
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, field_validator
from starlette.exceptions import HTTPException

from agentogami.contracts import GuardViolation, NotFound, Principal, PrincipalKind, Scope, SpecRef
from agentogami.hosts import golive_routes
from agentogami.kernel.events.registry import ShownFailureReason
from agentogami.hosts.golive_credentials import CredentialRefused
from agentogami.hosts.golive_spool import (DEPLOYER_FILE, DONE, ByokServe, GroupNotHeld, MAX_ORIGINS, REQUESTS, STATE, ServeRequest, ServeState,
                                         atomic_write, deployer_alive, read_json, read_reply, request_id_for, utc_now)
from agentogami.hosts.product_routes import ProductBody, read_body
from agentogami.hosts.widget_uploads import DESIGN_UPLOADS, TEAM_UPLOAD_WORDS, UPLOAD_WORDS
from agentogami.hosts.spec_approval import (DELIVER_SUBJECT, PUBLIC_LINK_SUBJECT, SERVING_SUBJECT, public_link_ref, record_spec_decision,
                                           spec_approval_state)

MAX_GID = 2**32 - 2
"""The largest group id a heartbeat may name (`gid_t` is 32 bits unsigned and 2**32 - 1 is the \"no change\" value of chown)."""

__all__ = ['GOLIVE_VAR', 'GoLive', 'LiveView', 'PUBLIC_LINK_NOTICE', 'PUBLIC_LINK_NOTICE_SHA256', 'PublicLinkBody', 'golive_for',
           'golive_router']

GOLIVE_VAR = 'AGENTOGAMI_GOLIVE_DIR'
EXPORT_CLIENT = 'agent'      # the project name inside the export the server serves (the person's name is the agent's)
logger = logging.getLogger(__name__)
# How long a Stop waits for `GoLive.before_stop` (a billing plugin's last usage read of the agent) before it is recorded anyway.
# REFERENCE-PARAMETERS "Usage report and start gate seams".
BEFORE_STOP_WAIT_S = 10.0
_HOOKS = '_golive_hooks'   # the kernel attribute that holds the app's Go live hooks (`GoLive._hooks`)

RequestId = Annotated[str, Field(strict=True, min_length=1, max_length=200)]

# What the Go live card of a customer agent says about its public link before the click (Studio's `card.golive.givesPublic`, in the
# person's language). A Go live request that carries this sentence's digest is the person's consent: the click also turns the
# public link on (`GoLive.link_at_golive`). Another digest, or none (an older Studio), turns nothing on. Changing the sentence
# changes the digest, so a card showing the old one no longer counts.
PUBLIC_LINK_NOTICE = ('Both turn on when it goes live: anyone who has the link can use it without signing in, and their chats '
                      'spend your budget. You can turn the link off at any time.')
PUBLIC_LINK_NOTICE_SHA256 = hashlib.sha256(PUBLIC_LINK_NOTICE.encode('utf-8')).hexdigest()


class _View(BaseModel):
    model_config = ConfigDict(extra='forbid', frozen=True)


class VersionView(_View):
    name: str
    version: str
    spec_hash: str


class RouteNote(_View):
    """The operator's own words for an exception (`golive.routes.yaml`): shown only to a person holding the operator scope."""
    label: str
    reason: str
    card: str


class RouteView(_View):
    """Where the serving version's model calls go, as the client may read it. `gateway`: the platform's own test service
    (no region, no name); `direct`: a named provider account in a region (phase 2). `models` are named in words. `exception` is
    operator scope only. `refused`: nothing serves yet, and a Go live of this agent would be refused for want of a route. `managed`: the
    gateway route is the server's own managed model services, not a test service (no region, no name): what serves runs there, or,
    before anything serves, a Go live of this customer agent would."""
    kind: Literal['gateway', 'direct'] = 'gateway'
    provider: str | None = None
    region: str | None = None
    scope: Literal['region', 'geo', 'stated'] | None = None
    models: dict[str, str] = {}
    exception: RouteNote | None = None
    refused: bool = False
    managed: bool = False


class LiveView(_View):
    """What the client sees about serving: only facts the deployer read back, and file names, never a secret."""
    configured: bool
    status: Literal['off', 'not_live', 'waiting', 'starting', 'live', 'failed', 'stopping', 'stopped']
    step: str | None = None
    reason: str | None = None
    deployer_running: bool = False
    version: VersionView | None = None       # the version the status is about
    current: bool = False                    # that version is the committed build
    audience: Literal['customer', 'internal'] | None = None
    chat_url: str | None = None
    # The agent's public chat page on this platform. `ready`: `chat_url` and `snippet` are the public ones. `off`: this server
    # publishes no chat page (no developer gateway settings). `restart_needed`: the agent was served before (or with another gateway
    # secret, or off the ingress): a Stop and a Start publishes it. `internal`: an internal agent has none. None: not live.
    public_chat: Literal['ready', 'off', 'restart_needed', 'internal'] | None = None
    # Whether the client has turned the public chat page and widget on (`agent_addresses.public_chat`), when `public_chat` is
    # `ready`: `off` (the default for an agent that went live after ) gives no `chat_url` and no `snippet`; the platform's door
    # answers 404. None: not a customer agent the platform publishes now.
    public_link: Literal['on', 'off'] | None = None
    # Before the Go live click of a customer agent on a platform that publishes public chat pages, and while the person has not
    # switched its link themselves: the digest of `PUBLIC_LINK_NOTICE`. Studio shows the notice on the Go live card and sends the
    # digest back with the click, which then also turns the public link on. None otherwise (nothing to consent to).
    public_link_notice: str | None = None
    # A team (internal) agent's team chat, Studio's `/workspaces/<id>/chat` for signed-in people of the agent's account. `ready`:
    # it answers there. `off`: this server publishes none (no developer gateway settings). `restart_needed`: the agent was served
    # before (or with another gateway secret, or off the ingress): a Start gives it one. None: not a live team agent. 
    # `off` also before Go live, for a team agent on a server without the gateway (the Go live card reads it).
    team_chat: Literal['ready', 'off', 'restart_needed'] | None = None
    api_url: str | None = None
    public_key: str | None = None
    snippet: str | None = None
    allowed_origins: list[str] = []
    # The starter questions as the deployer wrote them for the newest request it ran (empty: the page's one default). While that
    # request is `starting` or `failed` this is the list it tried, which a failed version never served: the version still serving may
    # offer an earlier one (the same is true of `allowed_origins`). When `live` it is what the page offers.
    starters: list[str] = []
    # Who may attach documents in the public chat, as the deployer wrote it for the newest request it ran (`off` when it wrote
    # nothing), and the same in one plain sentence for the person (hosts/widget_uploads.py UPLOAD_WORDS). A team agent: `signed_in`
    # (its team chat's members) once a Start served it with files, and `uploads_words` is TEAM_UPLOAD_WORDS; else `off` and none
    uploads: Literal['off', 'signed_in', 'anyone'] = 'off'
    uploads_words: str | None = None
    # A customer agent whose committed build the client approved with "visitors attach documents" (from their own words, on the build
    # card), while the client has not chosen who may attach themselves: Go live and Start serve it with `DESIGN_UPLOADS`, and the Go
    # live card says so. False otherwise (the client's own choice always wins).
    uploads_by_design: bool = False
    signed_identity: bool = False
    identity_secret_file: str | None = None
    staff_token_file: str | None = None
    local: bool = False                       # served on a stand-in model gateway: a test, not a deployment
    knowledge_chunks: int | None = None
    can_stop: bool = False
    can_start: bool = False
    # The model the owner chose in Models & Providers (own setting, else the saved default) is not the one the live version runs: it
    # applies at the next Refresh (nothing redeploys by itself). False when not live or when they are the same.
    model_change_pending: bool = False
    # Issue #80 gap 3: refreshing what a live agent knows is a Start of the build that is already live (`POST .../live/start`). The deployer
    # starts the new containers in the SAME Compose project, which replaces the running ones (the link answers 503 for about 20 s; it does
    # not keep the old version serving meanwhile), loads the knowledge, and on a failure brings the previous version back up and reloads
    # its knowledge (`golive_deployer._revert`). `can_refresh`: live on the committed build, so the click is valid now. `refresh`: one in
    # flight that the person asked for with the Refresh click (`StartBody.refresh`; a restart for another reason is never one) (`running`); one that failed and the previous version is serving again with its own knowledge (`reverted`); or one that failed
    # and the previous version is back but its knowledge could not be reloaded, so the index may hold some refreshed and some earlier
    # documents (`mixed`). None otherwise: a first Go live, a newer build, a plain failure, a failure that left nothing serving, or a
    # state from a deployer that does not report what it did (`ServeState.revert`): nothing is claimed that was not read back.
    can_refresh: bool = False
    refresh: Literal['running', 'reverted', 'mixed'] | None = None
    # review F2: while `version` (the committed build) is on its way and not live, an earlier version the person put live that
    # the deployer still serves (live_fact.earlier_live): the header and Home say live with it. None otherwise.
    still_serving: VersionView | None = None
    # The model route of the version serving (from the deployer's `state/<workspace>.route.json`), or, before anything
    # serves, whether a Go live would be refused for want of a route. None: nothing is claimed (an older deployer wrote no record).
    route: RouteView | None = None
    # Why the newest Go live's first chat failed, when its run named a fixed reason (`provider_auth`, the AI provider
    # refused the account or key the agent uses); kept by the deployer with the attempt (`ServeState.first_chat`). None otherwise.
    failure_reason: ShownFailureReason | None = None
    # A neutral code for the refusal the view's `reason` reports, so Studio words it in the person's language and offers its next step:
    # `plan_required` or `insufficient_credits` (the plan refused this Go live: the payment dialog's own codes), `capacity` (the server
    # has no room right now; its operator has been told). None for any other state.
    refusal_code: Literal['plan_required', 'insufficient_credits', 'capacity'] | None = None
    # Which part of the agent a packaging refusal is about, so Studio says it in plain words and keeps `reason` as a detail: `model`,
    # `connection`, `knowledge`, `skill`, `tool` (the export's part) or `package` (any other packaging refusal). None for any other state.
    refusal_cause: Literal['model', 'connection', 'knowledge', 'skill', 'tool', 'package'] | None = None


# The 402 codes a Go live can be refused with; any other (none, or a word Studio does not know) is kept as `plan_required`
PLAN_REFUSAL_CODES = ('plan_required', 'insufficient_credits')
# The causes a packaging refusal marker may name (`LiveView.refusal_cause`)
REFUSAL_CAUSES = ('model', 'connection', 'knowledge', 'skill', 'tool', 'package')


class StartBody(ProductBody):
    request_id: RequestId
    origins: Annotated[list[Annotated[str, StringConstraints(max_length=200)]], Field(max_length=MAX_ORIGINS)] = []
    # Issue #80 review: set only by Studio's "Refresh knowledge" click (and sent only then, so an older host never sees the field). It is kept
    # on the serving record's note and read by `view` for the refresh wording; the deployer is never told (the request's reason stays `start`).
    refresh: bool = False

    @field_validator('origins')
    @classmethod
    def _origins(cls, value):
        from agentogami.hosts.delivery import normalize_origin
        return list(dict.fromkeys(normalize_origin(item) for item in value))

    # The chat page's starter questions. Absent: keep what the last Start said (a Start that only adds a website must not
    # wipe them). [] clears them (the page offers its own one). The same limits the page reads and the delivery file loads with:
    # at most four, each one line, 1 to 120 characters (`delivery.normalize_starters`).
    starters: list[str] | None = None

    @field_validator('starters', mode='before')
    @classmethod
    def _starters(cls, value):
        from agentogami.hosts.delivery import normalize_starters
        return None if value is None else list(normalize_starters(value))

    # Who may attach documents in the public chat (hosts/widget_uploads.py): `off`, `signed_in` or `anyone`. Absent: keep what the
    # last Start said (none ever: `off`). A customer agent's choice only; the person reads it in plain words (`LiveView.uploads_words`).
    uploads: Literal['off', 'signed_in', 'anyone'] | None = None


class StopBody(ProductBody):
    request_id: RequestId


class PublicLinkBody(ProductBody):
    """The client's own switch of the public chat page and widget (anyone with the link can use the agent without signing in)."""
    request_id: RequestId
    on: bool


def _channels(audience: str) -> tuple[str, ...]:
    return ('authenticated_api', 'public_widget') if audience == 'customer' else ('authenticated_api',)


class GoLive:
    """The app's Go live entry. `root` is the spool (`AGENTOGAMI_GOLIVE_DIR`), None when this server does not serve agents."""

    def __init__(self, kernel, products, authority, root: Path | None, *, exporter=None, credentials=None, gateway=None):
        self.kernel, self.products, self.authority = kernel, products, authority
        self.root = None if root is None else Path(root)
        self._exporter = exporter
        self._credentials = credentials
        # The developer platform's settings (`hosts/developer_keys.py:GatewayConfig`), or None when this server has none
        self.gateway = gateway
        self._locks: dict[str, asyncio.Lock] = {}
        self._slots = asyncio.Lock()   # One plan-slot decision at a time in this process (`slot`)

    def _hooks(self) -> dict:
        """Where this app's Go live hooks live: on the kernel, so every Go live entry built for it (`golive_for` is called by
        several routers, each with an entry of its own) reads the one a host plugin set on `app.state.golive`; on this entry only
        when there is no kernel to hold them (a bare entry, as in a unit test)."""
        held = getattr(self.kernel, _HOOKS, None)
        if isinstance(held, dict):
            return held
        try:   # the kernel is a frozen dataclass: the hooks are not one of its fields, so they are set past the freeze
            object.__setattr__(self.kernel, _HOOKS, held := {})
        except (AttributeError, TypeError):
            held = self.__dict__.setdefault('_own_hooks', {})
        return held

    @property
    def before_stop(self) -> Callable[[str], Awaitable[None]] | None:
        """Called with the agent's id when its owner stops it, before the stop is recorded, while the agent still serves (a
        billing plugin's last read of the agent's usage). Bounded by BEFORE_STOP_WAIT_S; its failure never holds the stop. One
        per app: setting it on any entry sets it for every entry of the same kernel, so no route stops an agent around it (the
        Stop route Studio calls is mounted with an entry of its own, not `app.state.golive`)."""
        return self._hooks().get('before_stop')

    @before_stop.setter
    def before_stop(self, hook: Callable[[str], Awaitable[None]] | None) -> None:
        self._hooks()['before_stop'] = hook

    @property
    def credentials(self):
        """The 04.86 credential service of this deployment (the person's own sealed vault), built on first use."""
        if self._credentials is None:
            from types import SimpleNamespace
            from agentogami.hosts.credentials import CredentialService
            kernel = self.kernel
            self._credentials = CredentialService(
                SimpleNamespace(host=kernel.host, client=kernel.client, clock=kernel.clock), self.authority)
        return self._credentials

    @property
    def configured(self) -> bool:
        return self.root is not None

    @property
    def exporter(self):
        if self._exporter is None:
            from agentogami.hosts.client_export import ClientExport
            self._exporter = ClientExport(self.kernel, self.products)
        return self._exporter

    # -- the person --

    async def human(self, actor, wid):
        await asyncio.to_thread(self.products.owned, actor, wid)
        current = await self.authority.current(actor.client_id, actor.tenant_id, actor.subject_id)
        if (actor.kind is not PrincipalKind.USER or current is None
                or current.principal.kind is not PrincipalKind.USER or current.principal != actor):
            raise HTTPException(403, 'Going live requires the current human workspace owner.')

    # -- records --

    def _committed(self, actor, wid):
        """(SpecRef, audience) of the committed build, or (None, None) before any build."""
        from agentogami.hosts.committed_build import read_committed_build
        from agentogami.hosts.committed_build import WorkspaceError   # the recorded adapter re-exports it (05.49 ratchet)
        store = self.products.owned(actor, wid)
        with store.writer(wid):
            try:
                _, ref, manifest = read_committed_build(store, wid, actor, store.status(wid),
                                                        client_root=self.kernel.client.root)
            except WorkspaceError:
                return None, None
        return ref, (manifest.get('spec') or {}).get('audience', 'customer')

    @staticmethod
    def desired(store, wid, actor, ref):
        """(kind, event_id, order) of the newest person-made record about serving `ref`, or None."""
        with store.writer(wid):
            order = {event.get('event_id'): index for index, event in enumerate(store._events(wid))}
        found = []
        deliver = spec_approval_state(store, wid, actor, ref, subject=DELIVER_SUBJECT)
        if deliver.approved:
            found.append(('serve', deliver.event_id))
        serving = spec_approval_state(store, wid, actor, ref, subject=SERVING_SUBJECT)
        if serving.approved or serving.rejected:
            found.append(('serve' if serving.approved else 'stop', serving.event_id))
        ranked = [(kind, event, order[event]) for kind, event in found if event in order]
        return max(ranked, key=lambda item: item[2]) if ranked else None

    @staticmethod
    def _note(store, wid, event_id) -> dict:
        """What the person said with a serving record (reason, websites), kept beside its ledger result."""
        with store.writer(wid):
            event = next((item for item in store._events(wid) if item.get('event_id') == event_id), None)
            kept = store.recall_result(wid, ((event or {}).get('payload') or {}).get('request_id', '')) or {}
        note = kept.get('golive')
        return note if isinstance(note, dict) else {}

    def _record(self, actor, wid, ref, decision, request_id, note):
        store = self.products.owned(actor, wid)
        with store.writer(wid):
            self.products.owned(actor, wid)
            result = record_spec_decision(store, wid, actor, ref, decision=decision, request_id=request_id,
                                          subject=SERVING_SUBJECT)
            kept = store.recall_result(wid, request_id) or {}
            store.remember_result(wid, request_id, {**kept, 'golive': note})
        return result

    # -- the spool --

    def _paths(self, rid):
        requests = self.root / REQUESTS
        return requests / f'{rid}.json', requests / DONE / f'{rid}.json', requests / f'refused-{rid}.json'

    def _sent(self, rid) -> dict | None:
        pending, done, _ = self._paths(rid)
        return read_json(done) or read_json(pending)

    def _refusal_code(self, rid) -> str | None:
        """The neutral code a refusal marker keeps (a plan refusal's), or None."""
        found = read_json(self._paths(rid)[2]) or {}
        return found.get('code') if found.get('code') in PLAN_REFUSAL_CODES else None

    def _refusal_cause(self, rid) -> str | None:
        """The packaging cause a refusal marker keeps (`LiveView.refusal_cause`), or None."""
        found = read_json(self._paths(rid)[2]) or {}
        return found.get('cause') if found.get('cause') in REFUSAL_CAUSES else None

    def _refusal(self, rid) -> str | None:
        found = read_json(self._paths(rid)[2])
        if found:
            return str(found.get('reason'))[:1000]   # P58: the client reads the reason whole
        if (self.root / REQUESTS / 'refused' / f'{rid}.json').exists():   # the deployer could not read it as a request
            return ('The server could not read this request, so nothing changed: the version that is running is untouched. '
                    'Wait a minute and try again; if it happens again, ask the person who runs the server.')
        return None

    def refusal_for(self, actor, wid, ref) -> str | None:
        """The refusal marker of the newest serve request for `ref` (a packaging or precheck refusal), or None. Blocking."""
        if not self.configured or ref is None:
            return None
        desired = self.desired(self.products.owned(actor, wid), wid, actor, ref)
        return None if desired is None or desired[0] != 'serve' else self._refusal(request_id_for(wid, desired[1]))

    def _known(self, rid) -> bool:
        pending, done, marker = self._paths(rid)
        return (pending.exists() or done.exists() or marker.exists()
                or (self.root / REQUESTS / 'refused' / f'{rid}.json').exists())

    def _early_route_refusal(self, wid, audience) -> str | None:
        """The refusal sentence from a CURRENT heartbeat (the deployer is alive) that names the policy, else None:
        no heartbeat, a stale one, or one without `policy` (an older deployer) is no early check."""
        if not deployer_alive(self.root / STATE):
            return None
        return golive_routes.early_refusal(read_json(self.root / STATE / DEPLOYER_FILE), wid, audience)

    def _early_managed(self, wid, audience) -> bool:
        """Whether a CURRENT heartbeat says a Go live of this customer agent would serve on the server's managed model services."""
        return deployer_alive(self.root / STATE) and golive_routes.early_managed(read_json(self.root / STATE / DEPLOYER_FILE), wid, audience)

    def _route_view(self, wid, state, audience, operator) -> RouteView | None:
        """What the serving version is routed through, from the record the deployer published for it; before anything
        serves, `refused` when a Go live of this agent would be refused. A client reads no service name here and no exception."""
        if state is not None and state.kind == 'serve' and state.serving is not None:
            try:
                record = read_reply(golive_routes.RouteRecord, read_json(self.root / STATE / f'{wid}.route.json'))
            except ValidationError:
                return None
            from agentogami.hosts.model_words import model_words
            note = record.exception or {}
            models = dict(record.models)
            # An agent on its owner's own key: the rows the deployer rewrote to the egress proxy answer with the owner's model, so
            # every role on one of them (the main model, and a summarizer or judge on the same row) is shown as what is served, not
            # the model the build named. An older record without the rows names the main role's.
            sent = self._sent(state.serving_request_id) if state.serving_request_id else None
            own = (sent or {}).get('byok')
            if isinstance(own, dict) and 'main' in models:
                try:
                    chosen = ByokServe.model_validate(own)
                except ValidationError:
                    chosen = None
                if chosen is not None:
                    rows = set(record.own_key_rows) or {models['main'].partition(':')[0]}
                    served = f'{chosen.provider_id}:{chosen.model_id}'
                    models = {role: served if model.partition(':')[0] in rows else model for role, model in models.items()}
            return RouteView(kind=record.kind, provider=record.provider if record.kind == 'direct' else None, region=record.region,
                             scope=None if record.scope == 'none' else record.scope,
                             managed=record.kind == 'gateway' and record.policy == 'managed',
                             models={role: model_words(model) for role, model in models.items()},
                             exception=RouteNote(label=note.get('label', ''), reason=note.get('reason', ''), card=note.get('card', ''))
                             if operator and note else None)
        if audience is not None and self._early_route_refusal(wid, audience) is not None:
            return RouteView(kind='gateway', refused=True)
        if audience is not None and self._early_managed(wid, audience):
            return RouteView(kind='gateway', managed=True)
        return None

    def state_of(self, wid) -> ServeState | None:
        """The deployer's state for this workspace, or None (missing or not a state)."""
        if self.root is None:
            return None
        raw = read_json(self.root / STATE / f'{wid}.json')
        try:
            state = read_reply(ServeState, raw) if raw else None
        except ValidationError:
            return None
        return state if state is not None and state.workspace_id == wid else None

    def _write(self, rid, request: ServeRequest | None, data: bytes | None, refused: str | None,
               sealed: bytes | None = None, cause: str | None = None):
        requests = self.root / REQUESTS
        requests.mkdir(parents=True, exist_ok=True)
        with open(requests / '.app.lock', 'a') as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)    # one writer of a request, even with several app processes
            pending, _, marker = self._paths(rid)
            if self._known(rid):
                return
            if refused is not None:
                atomic_write(marker, json.dumps({'request_id': rid, 'reason': refused, 'at': utc_now(),
                                                 **({} if cause is None else {'cause': cause})}))
                return
            if sealed is not None:    # ciphertext only, sealed to the deployer (design §8.1 C3, C4)
                mode, group = self._secrets_access()
                if group is not None and not 0 <= group <= MAX_GID:
                    atomic_write(marker, json.dumps({'request_id': rid, 'at': utc_now(), 'reason': (
                        'The Go live deployer names a group this server cannot use. Ask the operator to restart the deployer, '
                        'then press Start.')}))
                    return
                try:
                    atomic_write(requests / f'{rid}.secrets', sealed, mode=mode, group=group)
                except GroupNotHeld:
                    atomic_write(marker, json.dumps({'request_id': rid, 'at': utc_now(), 'reason': (
                        'The Go live deployer runs as another user than this app and this app is not in its group, so it could not '
                        'be given the credentials. Ask the operator to add the deployer user\'s primary group to the app '
                        '(group_add), then press Start.')}))
                    return
                except PermissionError:
                    atomic_write(marker, json.dumps({'request_id': rid, 'at': utc_now(), 'reason': (
                        'This server could not write the credentials to its Go live folder (permission denied). Ask the operator '
                        'to check that the app may write to the requests folder, then press Start.')}))
                    return
            if data is not None:
                atomic_write(requests / f'{rid}.zip', data)
            atomic_write(pending, json.dumps(request.dump()))   # the JSON last: the deployer reads only a complete request

    def _secrets_access(self) -> tuple[int, int | None]:
        """(mode, group) of a sealed credentials file (P111, G2 run 8). It was always 0600 as the app's user, which the deployer, when it
        is another user (the app's container runs as uid 10001, the deployer as the operator), could not open: Go live failed for every
        agent with credentials. The deployer's heartbeat names its uid and primary group (the group the app's container carries as
        `group_add`, the same one it reads conversation results through, design §7): for another uid the file is 0640 in that group,
        readable by the deployer and nobody else; for the same uid it stays 0600. Never world-readable."""
        beat = read_json(self.root / STATE / DEPLOYER_FILE) or {}
        uid, gid = beat.get('uid'), beat.get('gid')
        if type(uid) is int and type(gid) is int and uid != os.geteuid():
            return 0o640, gid
        return 0o600, None

    async def _ensure(self, actor, wid, ref, desired, committed):
        """Write the request for the desired record unless it exists (idempotent: the id is the record's)."""
        kind, event_id, order = desired
        rid = request_id_for(wid, event_id)
        if self._known(rid):
            return rid
        store = self.products.owned(actor, wid)
        await asyncio.to_thread(self._mark_failed_starters, store, wid, await asyncio.to_thread(self.state_of, wid))
        note = await asyncio.to_thread(self._note, store, wid, event_id)
        reason = note.get('reason') if note.get('reason') in ('start', 'restore') else (
            'go_live' if kind == 'serve' else 'stop')
        fields = dict(request_id=rid, kind=kind, reason=reason, workspace_id=wid, spec_ref=ref, order=order,
                      requested_at=utc_now())
        if kind == 'stop':
            await asyncio.to_thread(self._write, rid, ServeRequest(**fields), None, None)
            return rid
        current, audience = committed
        if current != ref:
            await asyncio.to_thread(self._write, rid, None, None,
                                    'This version is no longer the current build. Press Go live on the current one.')
            return rid
        # The deployer's heartbeat says this server has no route for a customer agent: refuse before the export, so a
        # large package is not made for a request that cannot be served. The deployer still decides when the heartbeat is old or silent.
        early = await asyncio.to_thread(self._early_route_refusal, wid, audience)
        if early is not None:
            await asyncio.to_thread(self._write, rid, None, None, early)
            return rid
        # A Go live click made while this server did not serve agents was never checked against the plan (`slot`
        # holds nothing then), and switching serving on reads it as "serve". The first request of every serve record asks the
        # plan as a fresh click does; a refusal is this record's answer, and it no longer counts as a live agent
        # (`_live_others`).
        if await self._plan_refused(actor, wid, rid):
            return rid
        # An agent on its owner's own provider key goes live on it, through the platform's egress proxy; a missing key refuses
        # here, by name, before anything is packaged (hosts/byok_runtime.py)
        # ...and an agent on a managed model its owner chose goes live on that deploy row, as its Studio runs do; a model this
        # deployment does not serve refuses here, by name, before anything is packaged (the running version stays up)
        from agentogami.contracts import SpecRejected
        try:
            byok = await self._byok_serve(wid)
            main_model = None if byok is not None else await self._main_model(wid, ref)
        except SpecRejected as refused:
            reasons = refused.report.get('refusals') if isinstance(refused.report, dict) else None
            await asyncio.to_thread(self._write, rid, None, None,
                                    str(reasons[0] if reasons else 'The model settings of this agent cannot be used.')[:1000],
                                    cause='model')
            return rid
        from agentogami.hosts.client_export import ExportRefused
        try:
            data = await self.exporter.export(actor, wid, client=EXPORT_CLIENT, audience=audience,
                                              channels=_channels(audience), expected=ref,   # B3-08: the build the request names
                                              email_relay=True,   # This platform sends the served agent's email
                                              # the owner's managed model, only when it moves the main role: else the same call
                                              **({} if main_model is None else {'main_model': main_model}))
        except ExportRefused as refused:
            message = str(refused)
            if 'retry' in message:      # a build or knowledge changed during the export: the next read tries again
                raise HTTPException(409, 'The version changed while it was being packaged. Try again.') from None
            await asyncio.to_thread(self._write, rid, None, None, 'The agent could not be packaged: ' + message,
                                    cause=refused.part or 'package')
            return rid
        from agentogami.hosts.start_refusal import packaged_refusal
        unservable = await asyncio.to_thread(packaged_refusal, data)
        if unservable is not None:
            # The served host starts on the same check the export ran; nothing is sealed or deployed for a spec it refuses
            await asyncio.to_thread(self._write, rid, None, None, 'Go live stopped before anything started: ' + unservable,
                                    cause='package')
            return rid
        origins = tuple(note.get('origins') or ())
        if not origins:
            origins = await asyncio.to_thread(self._last_origins, store, wid)
        # The starter questions of this Start; a Start that did not name any keeps the newest ones a Start did. When no Start
        # ever named any, they come from the agent's own design (its approved test questions); a list cleared on purpose stays empty
        starters = await asyncio.to_thread(self._resolve_starters, store, wid, event_id, note)
        if starters is None and audience == 'customer':
            starters = await self._design_starters(actor, wid)
        starters = starters or None
        # A customer agent's owner's choice; a team chat's members always attach documents, which the deployer writes itself
        # When they never chose, the build the client approved says whether its visitors attach documents (from their own words)
        uploads = (await asyncio.to_thread(self._resolve_uploads, store, wid, event_id, note,
                                           by_design=await asyncio.to_thread(self._design_uploads, actor, wid, ref))
                   if audience == 'customer' else 'off')
        if self.gateway is not None and audience in ('customer', 'internal'):
            # The agent's public chat page is served from the platform's own origin, so the widget must accept a session from it;
            # So is a team agent's team chat (Studio's own page), and an internal agent names no website of its own
            origins = tuple(dict.fromkeys((*(origins if audience == 'customer' else ()), self.gateway.public_url)))
        sha = hashlib.sha256(data).hexdigest()
        try:
            sealed = await self._seal(actor, wid, rid, sha, data)
        except CredentialRefused as refused:
            await asyncio.to_thread(self._write, rid, None, None, str(refused)[:1000])   # P58
            return rid
        if sealed is False:
            return rid        # the deployer has not published its key yet: the next read tries again
        # A customer agent is given the sha256 of its gateway secret (never the secret); an internal one takes no developer key
        # A team agent is given it too, for its team chat only (it still takes no developer key: the gateway refuses one)
        digest = self.gateway.gateway_sha256(wid) if self.gateway is not None and audience in ('customer', 'internal') else None
        request = ServeRequest(**fields, audience=audience, export_sha256=sha, allowed_origins=origins, gateway_sha256=digest,
                               starters=starters if audience == 'customer' else None, byok=byok, main_model=main_model,
                               uploads=None if uploads == 'off' else uploads)
        await asyncio.to_thread(self._write, rid, request, data, None, sealed)
        return rid

    async def _byok_serve(self, wid):
        """The serve request's `byok` (golive_spool.ByokServe) for an agent whose model settings choose its owner's own key, else
        None. `SpecRejected` (ByokKeyUnavailable) when that key is missing or not allowed here."""
        host = getattr(self.kernel, 'host', None)
        if self.products is None or host is None or getattr(host, 'units', None) is None:
            return None
        from agentogami.hosts.byok_runtime import workspace_model_choices
        from agentogami.hosts.golive_spool import ByokServe
        found = await workspace_model_choices(self.products, host.settings.client_id, host.units).serve_route(wid)
        return None if found is None else ByokServe(**found)

    async def _model_change_pending(self, wid, state) -> bool:
        """Whether the model the agent's next Go live or Refresh would put it on differs from the one its live version was sent
        with (the serving request's `main_model` and `byok`). A projection: anything unreadable says False."""
        rid = None if state is None else state.serving_request_id
        sent = None if rid is None else await asyncio.to_thread(self._sent, rid)
        if not isinstance(sent, dict) or state.serving is None:
            return False
        from agentogami.contracts import SpecRejected
        try:
            byok = await self._byok_serve(wid)
            main = None if byok is not None else await self._main_model(wid, state.serving)
        except SpecRejected:
            return True      # the chosen model cannot be served: what runs is not what was chosen (a Refresh says why)
        except Exception:   # noqa: BLE001 - a view never fails on this line
            return False
        return (sent.get('main_model'), sent.get('byok')) != (main, None if byok is None else byok.model_dump(mode='json'))

    async def _main_model(self, wid, ref):
        """The deploy row (`provider:model`) the export of `ref` puts its main role on: the agent's effective managed choice (its own
        setting, else the tenant's saved default; hosts/byok_runtime.py, as for its Studio runs) when that is another row than the
        build's own; else None (the export is the build as it was). `SpecRejected` (named) for a model this deployment does not
        serve."""
        host = getattr(self.kernel, 'host', None)
        if self.products is None or host is None or getattr(host, 'units', None) is None:
            return None
        from agentogami.hosts.byok_runtime import workspace_model_choices
        chosen = await workspace_model_choices(self.products, host.settings.client_id, host.units).managed_main(wid)
        if chosen is None:
            return None
        from agentogami.kernel.compose.composer import with_main_model
        spec = await self.kernel._spec_routes.composer._snapshot(ref)
        moved = with_main_model(spec, self.kernel.client.deploy, chosen)
        return None if moved is spec else moved.models['main'].model

    async def _seal(self, actor, wid, rid, sha, data):
        """The sealed credential values this export needs (None when it needs none; False while the deployer's key is
        unknown). Released from the clicking person's own vault only (design §8.1 C1)."""
        from agentogami.hosts.golive_credentials import CredentialRetry, needs_of_zip, seal_credentials
        from agentogami.hosts.golive_seal import Sealer, deployer_key
        needs = await asyncio.to_thread(needs_of_zip, data)
        if not needs:
            return None
        key = await asyncio.to_thread(deployer_key, self.root / STATE)
        if key is None:
            return False
        await self.human(actor, wid)      # again, right before a value leaves the vault
        sealer = Sealer(key, request_id=rid, workspace_id=wid, export_sha256=sha)
        try:
            await seal_credentials(self.credentials, actor, needs, sealer)
        except CredentialRetry:
            raise HTTPException(409, 'A credential changed while it was being sent. Try again.') from None
        if all(need.relayed for need in needs):
            return None       # only sign-ins: nothing is sealed, the served agent asks the platform for each token
        return sealer.dump()

    def _last_origins(self, store, wid) -> tuple[str, ...]:
        """The websites named on the newest serving record of this workspace (any version), so Go live keeps them."""
        with store.writer(wid):
            events = [item for item in store._events(wid) if item.get('subject') == SERVING_SUBJECT]
        for event in reversed(events):
            note = self._note(store, wid, event.get('event_id'))
            if note.get('origins'):
                return tuple(note['origins'])
        return ()

    def _mark_failed_starters(self, store, wid, state) -> None:
        """The deployer's state says the request it ran last FAILED, and a new request is being written. Mark that request's own
        note, for good, so its starter list is never carried on by any later request (the state moves on at the next request, and a
        mark in the ledger does not). A request that is not a Start of this workspace (a Go live click) has no note and is left alone."""
        if state is None or state.status != 'failed':
            return
        with store.writer(wid):
            events = [item for item in store._events(wid) if item.get('subject') == SERVING_SUBJECT
                      and request_id_for(wid, item.get('event_id')) == state.request_id]
            for event in events:
                key = (event.get('payload') or {}).get('request_id', '')
                kept = store.recall_result(wid, key) or {}
                if isinstance(kept.get('golive'), dict) and not kept['golive'].get('starters_failed'):
                    store.remember_result(wid, key, {**kept, 'golive': {**kept['golive'], 'starters_failed': True}})

    async def _design_starters(self, actor, wid) -> tuple[str, ...]:
        """The chat page's starters when the owner named none: the owner's approved client questions of the agent's current test set
        (`report_card_routes.read_starters`, the ones Try offers), each one the page can take (`delivery.normalize_starter`); one it
        cannot take is left out, never rewritten. Empty when there are none or they cannot be read: the page then offers no starter."""
        if self.kernel is None:
            return ()
        from agentogami.hosts import report_card_routes
        from agentogami.hosts.delivery import MAX_STARTERS, normalize_starter
        try:
            found = await report_card_routes.read_starters(self.kernel, actor, wid)
        except Exception as failed:   # noqa: BLE001 - a starter is never a reason to stop Go live
            logger.warning('golive: the test questions of %s were not read for its starters: %s', wid, type(failed).__name__)
            return ()
        kept = []
        for text in found.questions:
            try:
                kept.append(normalize_starter(text))
            except ValueError:
                continue
        return tuple(dict.fromkeys(kept))[:MAX_STARTERS]

    def _resolve_starters(self, store, wid, event_id, note) -> tuple[str, ...] | None:
        """The starter questions this request carries. A Start that named them (an empty list included: it cleared them) carries
        its own. Any other request (a Start that only adds a website, Go live of this or a new build, a Start after a Stop) carries
        those of the newest earlier Start that named some and did not fail: one the app refused or moved aside, or one marked
        `starters_failed` (`_mark_failed_starters`). A list that only ever failed is never carried on. None when no Start named any."""
        if isinstance(note.get('starters'), list):
            return tuple(note['starters'])
        with store.writer(wid):
            events = list(store._events(wid))
        ids = [item.get('event_id') for item in events]
        earlier = events[:ids.index(event_id)] if event_id in ids else events
        for event in reversed([item for item in earlier if item.get('subject') == SERVING_SUBJECT]):
            kept = self._note(store, wid, event.get('event_id'))
            if (isinstance(kept.get('starters'), list) and not kept.get('starters_failed')
                    and self._refusal(request_id_for(wid, event.get('event_id'))) is None):
                return tuple(kept['starters'])
        return None

    def _resolve_uploads(self, store, wid, event_id, note, *, by_design: bool = False) -> str:
        """Who may attach documents, for this request: what the client chose (`_chosen_uploads`), else `DESIGN_UPLOADS` when the
        committed build they approved says its visitors attach documents (`by_design`), else `off`."""
        chosen = self._chosen_uploads(store, wid, event_id, note)
        return chosen if chosen is not None else DESIGN_UPLOADS if by_design else 'off'

    def _design_uploads(self, actor, wid, ref) -> bool:
        """Whether the committed build `ref` was approved with "visitors attach documents" (`visitor_documents` on in its manifest,
        which the build card showed with the client's words and its approval's digest binds; a version switch carries it). Anything
        unreadable is False: uploads then stay as the client left them."""
        root = getattr(getattr(self.kernel, 'client', None), 'root', None)
        if ref is None or root is None or self.products is None:
            return False
        from agentogami.hosts.committed_build import committed_manifest
        try:
            store = self.products.owned(actor, wid)
            with store.writer(wid):
                manifest = committed_manifest(store, wid, client_root=root)
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as failed:
            logger.warning('golive: the build of %s was not read for its visitors\' documents: %s', wid, type(failed).__name__)
            return False
        return (isinstance(manifest, dict) and manifest.get('visitor_documents') == 'on'
                and manifest.get('spec_ref') == ref.model_dump(mode='json'))

    def _chosen_uploads(self, store, wid, event_id, note) -> str | None:
        """Who may attach documents as the client chose it: what this Start said, else what the newest earlier Start that said it and
        was not refused said, else None (never chosen). The same carrying rule as the starter questions (`_resolve_starters`)."""
        if note.get('uploads') in ('off', 'signed_in', 'anyone'):
            return note['uploads']
        with store.writer(wid):
            events = list(store._events(wid))
        ids = [item.get('event_id') for item in events]
        earlier = events[:ids.index(event_id)] if event_id in ids else events
        for event in reversed([item for item in earlier if item.get('subject') == SERVING_SUBJECT]):
            kept = self._note(store, wid, event.get('event_id'))
            if (kept.get('uploads') in ('off', 'signed_in', 'anyone')
                    and self._refusal(request_id_for(wid, event.get('event_id'))) is None):
                return kept['uploads']
        return None

    def _receipt(self, actor, wid, ref, rid, state):
        """Record the 05.52 receipt when the deployer's state answers exactly this request."""
        from agentogami.hosts.delivery_receipt import record_receipt
        sent = self._sent(rid)
        if (state is None or state.status != 'live' or state.request_id != rid or state.serving != ref
                or state.receipt is None or not sent or sent.get('export_sha256') != state.export_sha256
                or sent.get('kind') != 'serve'):
            return
        store = self.products.owned(actor, wid)
        try:
            record_receipt(store, wid, actor, ref, state.receipt)   # the same receipt again is the same record
        except ValueError as refused:
            logger.warning('golive: the receipt of %s was not recorded: %s', rid, refused)

    # -- the reads and clicks --

    async def _reconcile(self, actor, wid, *, write=True):
        committed = await asyncio.to_thread(self._committed, actor, wid)
        ref = committed[0]
        state = await asyncio.to_thread(self.state_of, wid)
        store = self.products.owned(actor, wid)
        desired = await asyncio.to_thread(self.desired, store, wid, actor, ref) if ref is not None else None
        target = ref
        if desired is None and state is not None and state.spec_ref.client_id == actor.client_id:
            target = state.spec_ref    # an older version still serving (a newer build has not gone live)
            desired = await asyncio.to_thread(self.desired, store, wid, actor, target)
        rid = None
        if desired is not None and write:
            async with self._locks.setdefault(wid, asyncio.Lock()):
                rid = await self._ensure(actor, wid, target, desired, committed)
            state = await asyncio.to_thread(self.state_of, wid)
            await asyncio.to_thread(self._receipt, actor, wid, target, rid, state)
        elif desired is not None:
            rid = request_id_for(wid, desired[1])
        if (write and state is not None and state.status == 'live' and state.kind == 'serve' and state.request_id != rid
                and state.spec_ref.client_id == actor.client_id):
            # review R3-1: the state answers an EARLIER request (a version still served while a newer one is the target):
            # record that version's receipt too, under `_receipt`'s same checks (its request, export sha256, SpecRef, the
            # person's click), so Home's live fact (live_fact.earlier_live, which needs a recorded receipt) knows it is real.
            await asyncio.to_thread(self._receipt, actor, wid, state.spec_ref, state.request_id, state)
        return committed, target, desired, rid, state

    async def view(self, actor, wid, *, write=True) -> LiveView:
        await self.human(actor, wid)
        if not self.configured:
            # The header reads the host's one live fact here too: on a server that does not serve agents only a recorded
            # receipt that is not a local test makes it live (a click alone is a request nothing here will start).
            return LiveView(configured=False, status='live' if await asyncio.to_thread(self._live_off_server, actor, wid) else 'off')
        (ref, audience), target, desired, rid, state = await self._reconcile(actor, wid, write=write)
        alive = await asyncio.to_thread(deployer_alive, self.root / STATE)
        store = self.products.owned(actor, wid)
        delivered = False
        if ref is not None:
            from agentogami.hosts.delivery_receipt import delivered as was_delivered
            delivered = await asyncio.to_thread(was_delivered, store, wid, actor, ref)
        about = state if state is not None and state.request_id == rid else None
        public = {}
        from agentogami.kernel.runtime.inspection import OPERATOR_SCOPE
        public_operator = OPERATOR_SCOPE in actor.scopes
        if state is not None:
            # Round-3 review (f7): where this server keeps its secret files is the operator's, never a client's; the UI shows
            # them only in Advanced, and the host sends them only to a person holding the operator scope.
            operator = public_operator
            public = dict(chat_url=state.chat_url, api_url=state.api_url, public_key=state.public_key,
                          allowed_origins=list(state.allowed_origins), starters=list(state.starters), signed_identity=state.signed_identity,
                          uploads=state.uploads,
                          # A customer agent's owner chose who may attach; a team chat's members always may (once its image takes files)
                          uploads_words=(UPLOAD_WORDS[state.uploads] if state.audience == 'customer'
                                         else TEAM_UPLOAD_WORDS if state.uploads != 'off' else None),
                          identity_secret_file=state.identity_secret_file if operator else None,
                          staff_token_file=state.staff_token_file if operator else None, audience=state.audience)
            if not operator:
                # A client never sees this server's loopback addresses (they mean nothing outside it): the API address is the
                # public one once the agent has one, the chat page and the widget the public ones below, else none.
                public.update(chat_url=None, api_url=await self._public_api_url(actor, wid, state),
                              allowed_origins=[item for item in public['allowed_origins'] if item != state.api_url])
            if self.gateway is not None:     # the platform's own page is not one of the person's websites (Start sends them back)
                public['allowed_origins'] = [item for item in public['allowed_origins'] if item != self.gateway.public_url]
            chat, address = await self._public_chat(actor, wid, state, store)
            public['public_chat'] = chat
            if address is not None:
                public['public_link'] = 'on' if address.public_chat else 'off'
                # The link and the snippet only once the client turned them on (the door is shut until then)
                public['chat_url'] = self.gateway.chat_base(address.slug) + '/chat' if address.public_chat else None
            public['team_chat'] = await self._team_chat(actor, wid, state, store)
        if public.get('audience') is None and audience in ('customer', 'internal'):
            public['audience'] = audience     # Before anything serves, the build's own audience (the Go live card says what it gives)
        if public.get('team_chat') is None and public.get('audience') == 'internal' and self.gateway is None:
            # The server fact Settings reads after Go live, given before it too, so the Go live card
            # never promises a team chat this server cannot publish
            public['team_chat'] = 'off'
        if (not delivered and ref is not None and audience == 'customer' and self.gateway is not None and self.kernel is not None
                and await self._link_unchosen(actor, wid)):
            public['public_link_notice'] = PUBLIC_LINK_NOTICE_SHA256
        if (ref is not None and audience == 'customer' and await asyncio.to_thread(self._design_uploads, actor, wid, ref)
                and await asyncio.to_thread(self._chosen_uploads, store, wid, None, {}) is None):
            public['uploads_by_design'] = True
        refusal_kept, refusal_code, refusal_cause = False, None, None
        if desired is None:
            status, step, reason = ('not_live', None, None)
        elif (refusal := await asyncio.to_thread(self._refusal, rid)) is not None:
            # A refusal of a serve of the version that is live NOW leaves that version serving (the deployer did not
            # touch its state), so the view stays `live` and shows the refusal as a note. A newer build that is refused while an older one
            # serves keeps today's `failed`, with `still_serving` naming the earlier version.
            kept = (desired[0] == 'serve' and state is not None and state.kind == 'serve' and state.status == 'live'
                    and state.serving is not None and state.serving == target)
            status, step, reason = ('live', None, refusal + ' The previous version keeps serving.') if kept else ('failed', None, refusal)
            refusal_kept, refusal_code = kept, await asyncio.to_thread(self._refusal_code, rid)
            refusal_cause = await asyncio.to_thread(self._refusal_cause, rid)
        elif about is None:
            status, step, reason = ('starting', 'waiting for the server', None) if alive else (
                'waiting', None, 'The server\'s deployer is not running; your agent starts when it is.')
        else:
            status, step, reason = about.status, about.step, about.reason
            refusal_code = about.reason_code if status == 'failed' else None
            if status == 'starting' and not alive:
                status, reason = 'waiting', 'The server\'s deployer is not running; your agent starts when it is.'
        if desired is not None and desired[0] == 'stop' and status in ('starting', 'waiting'):
            status, step = 'stopping', None
        if status == 'failed' and write and rid is not None:
            await asyncio.to_thread(self._note_refusal, store, wid, rid, reason)   # (N2)
        shown = target
        serving_kind = desired[0] if desired is not None else None
        # Issue #80 gap 3: the build being served is the committed one (the deployer's `serving` is what runs NOW, whatever its newest request
        # is about), so another serve request for it is a refresh; a newer build or a first Go live (serving is another version or None) is not.
        same_build = (ref is not None and shown == ref and serving_kind == 'serve' and state is not None and state.kind == 'serve'
                      and state.serving == ref)
        refresh = None
        # only the person's own Refresh click makes a Start a refresh: a restart for another reason (a new allowed website, Start again)
        # keeps the plain Starting and failed wording
        asked = same_build and desired is not None and bool(
            (await asyncio.to_thread(self._note, store, wid, desired[1])).get('refresh') is True)
        if asked:
            if status in ('starting', 'waiting'):
                refresh = 'running'
            elif status == 'failed' and about is not None:    # only what the deployer says it did (`ServeState.revert`) is claimed
                refresh = {'untouched': 'reverted', 'restored': 'reverted', 'mixed': 'mixed'}.get(about.revert)
        if about is not None and about.status == 'failed' and about.serving is not None:
            reason = (reason or '') + (' The previous version is serving again, but its knowledge could not be reloaded, so it may hold some '
                                       'refreshed documents and some earlier ones.' if about.revert == 'mixed'
                                       else ' The previous version keeps serving.')
        local = bool(about and about.receipt and about.receipt.get('provider') == 'offline-smoke')
        snippet = None
        if public.get('public_key') and public.get('chat_url') and (status == 'live' or refresh is not None):
            base = public['chat_url'].rsplit('/chat', 1)[0]
            # Under a path the widget is told its address (`data-host`, ui/src/chat/widget.tsx); the script's origin alone is the
            # platform's, whose own /widget/ is not this agent's
            host = f' data-host="{base}"' if public.get('public_chat') == 'ready' else ''
            snippet = f'<script src="{base}/widget.js" data-key="{public["public_key"]}"{host} async></script>'
        still = None
        if status != 'live' and ref is not None:
            from agentogami.hosts.live_fact import earlier_live
            earlier = await asyncio.to_thread(earlier_live, store, wid, actor, ref, state)
            if earlier is not None:
                still = VersionView(name=earlier.name, version=earlier.version, spec_hash=earlier.spec_hash)
        pending = status == 'live' and await self._model_change_pending(wid, state)
        return LiveView(still_serving=still, configured=True, status=status, step=step, reason=reason, deployer_running=alive,
            model_change_pending=pending,
            version=None if shown is None else VersionView(name=shown.name, version=shown.version, spec_hash=shown.spec_hash),
            current=shown is not None and shown == ref, **{key: value for key, value in public.items() if value is not None},
            snippet=snippet, local=local,
            knowledge_chunks=None if about is None or about.knowledge is None else about.knowledge.chunks,
            can_stop=serving_kind == 'serve' and status in ('live', 'starting', 'waiting', 'failed'),
            can_start=ref is not None and delivered and (serving_kind != 'serve' or target != ref or status == 'failed'),
            can_refresh=same_build and delivered and status == 'live' and (about is not None or refusal_kept), refresh=refresh,
            route=await asyncio.to_thread(self._route_view, wid, state, audience, public_operator),
            failure_reason=(about.first_chat.reason if status == 'failed' and about is not None and about.first_chat is not None
                            else None), refusal_code=refusal_code, refusal_cause=refusal_cause)

    @staticmethod
    def _note_refusal(store, wid, rid, reason) -> None:
        """A Go live whose agent refused its spec (the deployer kept the served agent's line, or the precheck refused the
        export) is one `go_live` row of the attempts log with the stable code and the paths, once per request. A projection:
        a log that cannot be written never changes the view."""
        from agentogami.hosts.start_refusal import refusal_of
        found = refusal_of(reason)
        if found is None:
            return
        from agentogami.hosts.attempts import read_attempts, record_outcome
        try:
            rows, _ = read_attempts(store, wid)
            if not any(row.get('run_id') == 'golive:' + rid for row in rows):
                record_outcome(store, wid, tool='go_live', code=found[0], detail='refused at ' + found[1], run_id='golive:' + rid)
        except Exception:
            logging.getLogger(__name__).warning('the attempts log could not record a refused Go live', exc_info=True)

    def _live_off_server(self, actor, wid) -> bool:
        from agentogami.hosts.live_fact import live_fact
        ref, _ = self._committed(actor, wid)
        return live_fact(self.products.owned(actor, wid), wid, actor, ref).live

    async def _public_chat(self, actor, wid, state, store):
        """(`LiveView.public_chat`, the agent's slug when `ready`). Ready only on a platform whose gateway is mounted (its settings
        and this server serving agents), for a customer agent the deployer serves on the ingress with the platform's current gateway
        secret and a widget that accepts the platform's own page (the origin `_ensure` adds), which is live by the host's one live fact
        (live_fact.py, the person put it live and a receipt that is not a local test proves it). The address is made here as the
        Connect panel makes it (`ensure_address`), so the person gets the link without opening Connect."""
        if state.audience == 'internal':
            return 'internal', None
        if state.kind != 'serve' or state.serving is None or state.public_key is None:
            return None, None
        from agentogami.hosts.live_fact import live_fact
        try:
            fact = await asyncio.to_thread(live_fact, store, wid, actor, state.serving, serving=state, served_here=True)
        except (OSError, ValueError, KeyError):
            return None, None    # an unreadable record is not live (live_fact's callers' rule)
        if not fact.live:
            return None, None
        if self.gateway is None or self.kernel is None:
            return 'off', None
        from agentogami.hosts.golive_spool import UPSTREAM
        if (state.upstream is None or not UPSTREAM.fullmatch(state.upstream) or state.gateway_sha256 != self.gateway.gateway_sha256(wid)
                or self.gateway.public_url not in state.allowed_origins):
            return 'restart_needed', None
        from agentogami.hosts.developer_keys import slug_for
        from agentogami.kernel.policy.developer_keys import ensure_address
        async with self.kernel.host.units(Scope.system(actor.client_id)) as uow:
            found = await ensure_address(uow, client_id=actor.client_id, workspace_id=wid,
                                         make_slug=lambda: slug_for(state.serving.name))
        return 'ready', found

    async def _team_chat(self, actor, wid, state, store):
        """`LiveView.team_chat` for a team (internal) agent that is live by the host's one live fact: `ready` when the deployer
        serves it on the ingress with the platform's current gateway secret, a widget key and the platform's own page among its sites
        (the team door's own conditions, `agent_gateway.AgentGateway.team`); `off` on a server without the gateway; else
        `restart_needed`. None for any other agent."""
        if state.audience != 'internal' or state.kind != 'serve' or state.serving is None:
            return None
        from agentogami.hosts.live_fact import live_fact
        try:
            fact = await asyncio.to_thread(live_fact, store, wid, actor, state.serving, serving=state, served_here=True)
        except (OSError, ValueError, KeyError):
            return None
        if not fact.live:
            return None
        if self.gateway is None:
            return 'off'
        from agentogami.hosts.golive_spool import UPSTREAM
        if (state.upstream is None or not UPSTREAM.fullmatch(state.upstream) or state.public_key is None
                or state.gateway_sha256 != self.gateway.gateway_sha256(wid) or self.gateway.public_url not in state.allowed_origins):
            return 'restart_needed'
        return 'ready'

    async def set_public_link(self, actor, wid, body: 'PublicLinkBody', forget=None) -> 'LiveView':
        """The client's own click that turns the public chat page and widget on or off. Only the current human workspace owner
        (`human`; another person is the 404 of an unknown workspace, a service principal 403), only for a customer agent the server
        serves (a team agent has no public link: 409), recorded with who and when (`agent_addresses.public_chat_by`, `_at`). The
        door changes at once: `forget` is the app's one gateway's (`AgentGateway.forget`, from `app.state`; the route passes it, since
        every router builds its own `GoLive`), so the gateway reads the address again on the next visitor request."""
        await self.human(actor, wid)
        if not self.configured or self.gateway is None or self.kernel is None:
            raise HTTPException(409, 'This server publishes no public chat page.')
        state = await asyncio.to_thread(self.state_of, wid)
        if state is None or state.serving is None or state.kind != 'serve':
            raise HTTPException(409, 'Go live first: the public link belongs to a live agent.')
        if state.audience != 'customer':
            raise HTTPException(409, 'This agent is for your team: it has no public link. Your team uses its team chat.')
        from agentogami.hosts.developer_keys import slug_for
        from agentogami.kernel.policy.developer_keys import ensure_address, set_public_chat
        async with self.kernel.host.units(Scope.system(actor.client_id)) as uow:
            found = await ensure_address(uow, client_id=actor.client_id, workspace_id=wid,
                                         make_slug=lambda: slug_for(state.serving.name))
            await set_public_chat(uow, client_id=actor.client_id, workspace_id=wid, on=body.on, by=actor.subject_id,
                                  at=self.kernel.clock())
        logger.info('golive: public link turned %s by the owner (request %s)', 'on' if body.on else 'off', body.request_id[:40])
        if forget is not None:
            forget(found.slug)
        return await self.view(actor, wid)

    async def _link_unchosen(self, actor, wid) -> bool:
        """Whether the person has never switched this agent's public link themselves (no address yet, or none set by a person)."""
        from agentogami.kernel.policy.developer_keys import address_of
        async with self.kernel.host.units(Scope.system(actor.client_id)) as uow:
            found = await address_of(uow, actor.client_id, wid)
        return found is None or (found.public_chat_by is None and found.retired_at is None)

    async def link_at_golive(self, actor, wid, notice_sha256: str, request_id: str, forget=None) -> bool:
        """The person's Go live click of a customer agent carried their consent to the public link notice the card showed: record
        it and turn the public link on. Called only by the host route handling that click (`DesignerFlow.deliver`), after the Go live
        record. Only the current human workspace owner (`human`, as the switch); only the digest of `PUBLIC_LINK_NOTICE`; only for
        a customer agent whose committed build that person put live; only on a platform that publishes public chat pages; and never
        over the person's own choice (an address they switched themselves, on or off, stays as they left it). The consent is a
        `user_confirmed` of its own subject on the workspace ledger, bound to the build and the notice's digest
        (`public_link_ref`), then the address is switched on with who and when, as the switch records it. True when it turned on."""
        await self.human(actor, wid)
        if notice_sha256 != PUBLIC_LINK_NOTICE_SHA256:
            logger.info('golive: a Go live carried another notice digest; the public link stays off')
            return False
        if not self.configured or self.gateway is None or self.kernel is None:
            return False
        ref, audience = await asyncio.to_thread(self._committed, actor, wid)
        if ref is None or audience != 'customer':
            return False
        store = self.products.owned(actor, wid)
        from agentogami.hosts.delivery_receipt import delivered
        if not await asyncio.to_thread(delivered, store, wid, actor, ref):
            return False      # the consent goes with a Go live click of this exact build
        if not await self._link_unchosen(actor, wid):
            return False
        try:
            await asyncio.to_thread(record_spec_decision, store, wid, actor, public_link_ref(actor, ref, notice_sha256),
                                    decision='confirm', request_id='golive-link:' + request_id, subject=PUBLIC_LINK_SUBJECT)
        except ValueError:
            return False      # this request already belongs to another decision
        from agentogami.hosts.developer_keys import slug_for
        from agentogami.kernel.policy.developer_keys import ensure_address, set_public_chat
        async with self.kernel.host.units(Scope.system(actor.client_id)) as uow:
            found = await ensure_address(uow, client_id=actor.client_id, workspace_id=wid, make_slug=lambda: slug_for(ref.name))
            if found.public_chat_by is not None or found.retired_at is not None:
                return False  # the person switched it meanwhile: their choice stands
            await set_public_chat(uow, client_id=actor.client_id, workspace_id=wid, on=True, by=actor.subject_id,
                                  at=self.kernel.clock())
        logger.info('golive: public link turned on with the Go live click (request %s)', request_id[:40])
        if forget is not None:
            forget(found.slug)
        return True

    async def _public_api_url(self, actor, wid, state) -> str | None:
        """The agent's public API address (`<AGENTOGAMI_PUBLIC_URL>/agents/<slug>/v1`) when it is served for developers, else None."""
        if (self.gateway is None or self.kernel is None or state.kind != 'serve' or state.serving is None
                or state.upstream is None or state.audience == 'internal'
                or state.gateway_sha256 != self.gateway.gateway_sha256(wid)):
            return None
        from agentogami.kernel.policy.developer_keys import address_of
        async with self.kernel.host.units(Scope.system(actor.client_id)) as uow:
            found = await address_of(uow, actor.client_id, wid)
        return None if found is None else self.gateway.base_url(found.slug)

    async def after_deliver(self, actor, wid) -> None:
        """Right after the person's Go live click: write the request now (a failure here is repaired by the next read)."""
        if not self.configured:
            return
        served_before = await asyncio.to_thread(self.state_of, wid) is not None
        try:
            await self.view(actor, wid)
        except (HTTPException, OSError, ValueError, GuardViolation, NotFound) as error:
            logger.warning('golive: request after Go live deferred: %s', type(error).__name__)
        await self._first_notices(actor, wid, served_before)

    async def start(self, actor, wid, body: StartBody) -> LiveView:
        await self.human(actor, wid)
        if not self.configured:
            raise HTTPException(409, 'This server does not serve agents. Download the package instead.')
        async with self.slot(actor, wid):   # The plan's live agents, counted and decided with the record below, under one lock
            ref, _ = await asyncio.to_thread(self._committed, actor, wid)
            store = self.products.owned(actor, wid)
            from agentogami.hosts.delivery_receipt import delivered
            if ref is None or not await asyncio.to_thread(delivered, store, wid, actor, ref):
                raise HTTPException(409, 'Press Go live on this version first.')
            served_before = await asyncio.to_thread(self.state_of, wid) is not None
            try:
                await asyncio.to_thread(self._record, actor, wid, ref, 'confirm', 'golive-start:' + body.request_id,
                                        {'reason': 'start', 'origins': body.origins,
                                         **({} if body.starters is None else {'starters': body.starters}),
                                         **({} if body.uploads is None else {'uploads': body.uploads}),
                                         **({'refresh': True} if body.refresh else {})})
            except ValueError:
                raise HTTPException(409, 'This request already belongs to another decision.') from None
        await self._first_notices(actor, wid, served_before)
        return await self.view(actor, wid)

    async def _first_notices(self, actor, wid, served_before: bool) -> None:
        """An agent's first Go live switches its staff notices on when the owner's mail account cards name one
        address unambiguously (`live_notices.first_default`). It never blocks the start."""
        if served_before:
            return
        from agentogami.hosts.live_notices import NOTICES, Notices, first_default, mail_cards
        try:
            cards = await mail_cards(self.credentials, actor)
            await asyncio.to_thread(first_default, Notices(Path(self.products.root) / NOTICES), wid, cards, served_before=False)
        except Exception as error:   # noqa: BLE001 - a notice default never blocks Go live; the Studio says notices are off
            logger.warning('staff notices of %s: no default (%s)', wid, type(error).__name__)

    @contextlib.asynccontextmanager
    async def slot(self, actor, wid):
        """Hold the plan's live-agent slot decision (B4; review round 1, finding 2): inside the block, the person's OTHER agents
        that are serving or meant to serve are counted and checked against the plan, and the caller then records its own serve decision
        before the block ends. Two quick starts therefore cannot both pass on the same count: the second sees the first's record.
        The lock is this process's and the requests folder's `.app.lock` (the writer lock of `_write`, which is never taken inside the
        block), so several app processes agree too. Without billing (or a server that does not serve agents) it holds nothing."""
        billing = getattr(self.kernel, '_billing', None)
        if billing is None or not self.configured:
            yield
            return
        async with self._slot_lock():
            await billing.require_live_slot(actor, await asyncio.to_thread(self._live_others, actor, wid))
            yield

    @contextlib.asynccontextmanager
    async def _slot_lock(self):
        """This process's slot lock and the requests folder's `.app.lock` flock: one plan-slot decision at a time."""
        async with self._slots:
            requests = self.root / REQUESTS
            await asyncio.to_thread(requests.mkdir, parents=True, exist_ok=True)
            handle = await asyncio.to_thread(self._lock_requests, requests)
            try:
                yield
            finally:
                handle.close()          # releases the flock

    async def _plan_refused(self, actor, wid, rid) -> bool:
        """Ask the plan for the first request `rid` of a serve record. A 402 is written as the request's refusal marker
        INSIDE the slot lock (review F3), so the next agent's count already leaves this one out: two first requests racing for the
        last slot cannot both be refused. The marker is written without `_write`, whose flock this block already holds."""
        billing = getattr(self.kernel, '_billing', None)
        if billing is None or not self.configured:
            return False
        async with self._slot_lock():
            try:
                await billing.require_live_slot(actor, await asyncio.to_thread(self._live_others, actor, wid))
            except HTTPException as refused:
                if refused.status_code != 402:
                    raise
                detail = refused.detail if isinstance(refused.detail, dict) else {}
                reason = str(detail.get('message') or 'Your plan does not include another live agent.')[:1000]   # P58
                code = detail.get('code') if detail.get('code') in PLAN_REFUSAL_CODES else 'plan_required'
                await asyncio.to_thread(self._refuse_held, rid, reason, code)
                return True
        return False

    def _refuse_held(self, rid, reason, code=None):
        """The refusal marker of `rid`, for a caller that holds the requests folder's `.app.lock` (same rule as `_write`). `code`: the
        plan refusal's neutral code (PLAN_REFUSAL_CODES), which the view hands Studio."""
        if not self._known(rid):
            atomic_write(self._paths(rid)[2], json.dumps({'request_id': rid, 'reason': reason, 'at': utc_now(),
                                                          **({} if code is None else {'code': code})}))

    @staticmethod
    def _lock_requests(requests: Path):
        handle = open(requests / '.app.lock', 'a')
        fcntl.flock(handle, fcntl.LOCK_EX)
        return handle

    def _live_others(self, actor, wid) -> int:
        """How many of the person's OTHER agents the deployer is serving or is meant to serve right now (the plan's
        `live_agents`): the newest record the person made about the version (a Go live click or a start counts at once, before any
        request is spooled; a stop does not, and nor does a start the deployer answered `failed` with nothing left serving), else what
        the deployer's state says."""
        count = 0
        for row in self.products.list(actor):
            other = row['workspace_id']
            if other == wid:
                continue
            state = self.state_of(other)
            store = self.products.owned(actor, other)
            ref, _ = self._committed(actor, other)
            desired = self.desired(store, other, actor, ref) if ref is not None else None
            if desired is None and state is not None and state.spec_ref.client_id == actor.client_id:
                desired = self.desired(store, other, actor, state.spec_ref)
            # A serve record whose request this server refused (the plan, a package that could not be made) is not
            # meant to serve any more; what the deployer still serves for it counts below.
            if desired is not None and desired[0] == 'serve' and self._refusal(request_id_for(other, desired[1])) is not None:
                desired = None
            # A serve record whose own request the deployer answered `failed`, with no earlier version left running (`serving` is
            # None), serves nothing: it is not a live agent and holds no slot (the person may Start another agent, or this one
            # again, which is a new record). A failed request whose previous version still serves, a request not answered yet
            # (queued, waiting for the deployer, starting) and a state about an older request all still count.
            if (desired is not None and desired[0] == 'serve' and state is not None and state.status == 'failed'
                    and state.serving is None and state.request_id == request_id_for(other, desired[1])):
                desired = None
            if desired is not None:
                count += desired[0] == 'serve'
            elif state is not None and state.kind == 'serve' and state.serving is not None:
                count += 1
        return count

    async def stop(self, actor, wid, body: StopBody) -> LiveView:
        await self.human(actor, wid)
        if not self.configured:
            raise HTTPException(409, 'This server does not serve agents.')
        _, target, desired, _, _ = await self._reconcile(actor, wid, write=False)
        if desired is None or desired[0] != 'serve':
            return await self.view(actor, wid)       # nothing is meant to serve: a second click records nothing
        if self.before_stop is not None:
            try:
                await asyncio.wait_for(self.before_stop(wid), BEFORE_STOP_WAIT_S)
            except Exception as error:  # noqa: BLE001 - the hook's failure (or a timeout) never holds the person's stop
                logger.warning('golive: the before-stop step of %s did not finish (%s)', wid, type(error).__name__)
        try:
            await asyncio.to_thread(self._record, actor, wid, target, 'reject', 'golive-stop:' + body.request_id,
                                    {'reason': 'stop'})
        except ValueError:
            raise HTTPException(409, 'This request already belongs to another decision.') from None
        return await self.view(actor, wid)

    def _served_as(self, actor, wid, to: int) -> list[SpecRef]:
        """Every SpecRef version `to` has been committed as: its original build and each restore of it. A restore commits a build
        of its own (a request-specific version, so a new SpecRef), so what the person put live before is recorded on the
        original or on an earlier restore of it. Anything whose provenance cannot be read is left out."""
        from agentogami.hosts.committed_build import WorkspaceError, build_manifests, read_historical_build
        store = self.products.owned(actor, wid)
        found = []
        with store.writer(wid):
            try:
                original = read_historical_build(store, wid, actor, store.status(wid), to, client_root=self.kernel.client.root)
                found.append(SpecRef.model_validate(original['spec_ref']))
            except (WorkspaceError, ValueError, KeyError, TypeError):
                pass
            try:
                for manifest in build_manifests(store, wid):
                    restore = manifest.get('restore')
                    if isinstance(restore, dict) and restore.get('to') == to:
                        found.append(SpecRef.model_validate(manifest['spec_ref']))
            except (WorkspaceError, ValueError, KeyError, TypeError):
                pass
        return found

    async def after_restore(self, actor, wid, request_id: str, to: int, restored: SpecRef) -> None:
        """05.10 restore (rollback redeploys): a workspace that is serving serves the restored build
        `restored`, and only that one, and only when version `to` was put live before (B3-11): the person has a deliver
        or serving record for its original build or an earlier restore of it. Any other version is committed by the restore and
        goes through Go live as usual, with its own self-test and click. A build committed after the restore, or a replayed
        restore request, is never given a serving record here."""
        if not self.configured:
            return
        try:
            await self.human(actor, wid)
            state = await asyncio.to_thread(self.state_of, wid)
            if state is None or state.serving is None:
                return
            ref, _ = await asyncio.to_thread(self._committed, actor, wid)
            if ref is None or ref != restored:
                return
            store = self.products.owned(actor, wid)
            from agentogami.hosts.delivery_receipt import delivered
            for earlier in await asyncio.to_thread(self._served_as, actor, wid, to):
                if await asyncio.to_thread(delivered, store, wid, actor, earlier):
                    break
            else:
                return
            await asyncio.to_thread(self._record, actor, wid, ref, 'confirm', 'golive-restore:' + request_id,
                                    {'reason': 'restore'})
            await self.view(actor, wid)
        except (HTTPException, OSError, ValueError, GuardViolation, NotFound) as error:
            logger.warning('golive: serving the restored version deferred: %s', type(error).__name__)


def golive_for(kernel, products, authority, environ=None) -> GoLive:
    value = (os.environ if environ is None else environ).get(GOLIVE_VAR) or None
    gateway = None
    if value:    # The developer platform's settings matter only to a server that serves agents
        from agentogami.hosts.developer_keys import GatewayConfig
        gateway = GatewayConfig.from_environment(environ)
    return GoLive(kernel, products, authority, Path(value) if value else None, gateway=gateway)


def golive_router(golive: GoLive, authenticator):
    from agentogami.hosts.api import bearer
    actor = Annotated[Principal, Depends(bearer(authenticator))]
    router = APIRouter(prefix='/api/workspaces/{ws_id}/designer/live', tags=['designer'])

    async def guarded(call, *args):
        from agentogami.hosts.committed_build import WorkspaceError   # the recorded adapter re-exports it (05.49 ratchet)
        try:
            return await call(*args)
        except HTTPException:
            raise
        except (GuardViolation, NotFound, WorkspaceError):
            raise HTTPException(404, 'The agent is unavailable.') from None
        except (OSError, ValueError, KeyError, TypeError):
            raise HTTPException(409, 'Going live could not be read. Try again.') from None

    def body_of(model):
        async def body(request: Request, ws_id: str, principal: actor):
            await guarded(golive.human, principal, ws_id)
            return await read_body(request, model)
        return body

    @router.get('', response_model=LiveView)
    async def live(ws_id: str, principal: actor):
        return await guarded(golive.view, principal, ws_id)

    @router.post('/start', response_model=LiveView)
    async def start(ws_id: str, principal: actor, value: Annotated[StartBody, Depends(body_of(StartBody))]):
        return await guarded(golive.start, principal, ws_id, value)

    @router.post('/stop', response_model=LiveView)
    async def stop(ws_id: str, principal: actor, value: Annotated[StopBody, Depends(body_of(StopBody))]):
        return await guarded(golive.stop, principal, ws_id, value)

    @router.post('/public-link', response_model=LiveView)
    async def public_link(request: Request, ws_id: str, principal: actor,
                          value: Annotated[PublicLinkBody, Depends(body_of(PublicLinkBody))]):
        # The one gateway of this app (mount_gateway keeps it on app.state) forgets the slug, so the switch holds at once
        gateway = getattr(request.app.state, 'agent_gateway', None)
        return await guarded(golive.set_public_link, principal, ws_id, value, None if gateway is None else gateway.forget)

    return router
