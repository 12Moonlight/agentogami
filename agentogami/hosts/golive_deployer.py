"""The host's Go live deployer. A person's Go live in Studio starts the approved agent here, as its own
container set (one container per client, run by us; design/go-live-d353.md).

    python -m agentogami.hosts.golive_deployer --config golive.yaml [--once]

It runs on the host as the operator's user (the docker group, never sudo), OUTSIDE the platform app, which never gets the
Docker socket. It reads the spool (`golive_spool.py`): each workspace's newest request, written by the app only for a
person's ledger record (Go live, Start, Stop, restore). For a serve it:

1. writes `starting`, checks the export's sha256 and unpacks it safely (no absolute path, `..`, link, at most 4096 members
   and 25 MiB, `agent.yaml` at the root) into a new version folder;
2. refuses, by name, what this server cannot serve: an audience that differs from the request, a provider the operator did
   not configure (so an export can never send a provider key elsewhere), MCP connectors, a database behind an SSH route,
   a credentialed destination that is not on the operator's `reach` list, and the brain's sandbox (`exec`, `tasks`); an
   internal agent's own code sandbox (`code_sandbox`, S2 / ) is served with a sidecar container beside it from the
   operator's pinned `sandbox_image` (`hosts/sandbox_service.py`: no network, no env file, no key), and a customer agent
   with it, or the `operator` profile without it, is refused; a shop's key
   pair, a kept query's login or a connector recipe's key (W7a) is opened from `<id>.secrets` (sealed to this deployer,
   `golive_seal.py`, design §8.1);
3. rewrites the deploy files as the golden suite's deliver step does (`tools/brain_suite/adapters/deliver.py:deliver` L43):
   every provider's `base_url` from the operator's config, one staff token, the sealing key, and for a customer agent the
   public widget (`deploy/<env>.delivery.yaml`: its public key, the allowed websites, the session and identity secrets);
4. renders the Compose file from a FIXED template (`package.py:_compose` L275 hardening and services, plus a migrate step):
   project `<prefix>-<workspace>`, volumes per project, ONE published port, always on 127.0.0.1 (the chat page; nginx from
   `package.py:_nginx` L318 proxies `/api`, `/widget/`, `/v1/` to the app). The chat page's files are the version's own
   copy of the operator's `ui_dist`, made when it is served (P74: a platform upgrade that replaces `ui_dist` never breaks an
   agent already served). Only the app joins an operator network (the gateway, `reach`), under a project-unique service
   name, and it reaches its own database by a project-unique alias on the project's private network (P27: a shared
   network that holds another project's `postgres` or `app` never cross-wires names, in either direction). P81: a served agent
   keeps its two networks, `edge` (the chat page and the app's route out) and the internal `backend` (the app, its database and
   the migrate step), so no agent shares a network with another (full isolation, 2N networks), and each gets a fixed /28 of its
   own from a range the deployer owns (`subnet_range`, default 10.231.0.0/16: one /27 block per agent, first /28 for `edge`, second
   for `backend`, through Compose's `ipam.config.subnet`), because two default-sized networks per agent used up Docker's address
   pools at about 11 agents. The block is allocated once per workspace, kept in its `agent.json` (stable across every re-serve
   and Start) and free again when that record goes; a full range refuses the Go live by name. Nothing in a
   request names an image, a port, a volume, a network, a command or an environment value;
5. `docker compose up --wait`, then stores each credential in the agent's own vault through its staff API and tests it
   there (`tools/brain_suite/adapters/deliver.py:seed_credentials` L144; restarting the app when a shop value replaced an
   earlier one, since its WooCommerce host pins revisions at start), then `agentogami knowledge load` in a one-off container
   of the same project (a refresh on every Go live), then reads back the app's health, the running image digest, `/api/healthz` through the chat page, the
   chat page and (customer) the widget's public key, and only then writes `live` with a 05.52 receipt. The receipt's `timings` hold what
   each step took, as the deployer measured it (`started_at`, `steps`: `{step, seconds}` in the order they ran, `total_seconds`),
   and the log has the same on one line;
6. on any failure brings the previous version back (it keeps serving) and writes `failed` with one line of reason.

**Conversation reads (05.58).** The app has no staff token and cannot dial the served API (it is on this host's
`127.0.0.1`), so it asks here: `requests/cv-<id>.json` (a `ReadRequest`: a workspace, `list` or `detail`, filters). For a
workspace whose state is `live` and was written for the requesting client, `serve_reads` calls the served route with the staff
token (the way `_seed` and `_smoke` do) and writes the served JSON, already redacted by that route, to `state/cv-<id>.json`
(0640, group: the deployer's primary group, which the app's container carries as `group_add`). Customer text is never logged. The app says it has read it with `requests/cv-<id>.ack`, and the result is deleted at
once; anything older than `RESULT_TTL_S` is swept on every pass. A result over `MAX_RESULT_BYTES` is refused, never cut.

**After a reboot.** The served agent's long-running services carry `restart: unless-stopped` (`package.py:_hardened`, the
sidecar's in `sandbox_service.py:add_sidecar`) and the one-shot migrate step `restart: no`, so Docker brings back exactly the
containers that were up and no start-up step is needed here; a stopped agent has no containers (`down`), so it stays stopped
(tests/hosts/test_golive_reboot.py).

A stop is `docker compose down` (volumes kept: Start brings the conversations and knowledge back) and gives the agent's port
back (a port belongs to a serving agent; Start keeps the old one when it is still free, else takes another). Requests are processed one
at a time under an exclusive lock; the request moves to `requests/done/` only after its final state is written, so a crash
anywhere is repaired by processing it again (every step is idempotent). Secrets are generated here into
`<home>/<workspace>/secrets/` (0700, files 0600) and `app.env`/`db.env` (0600); a state names those files, never a value.
Provider keys stay in the operator's env file, which this module never reads.

Durable intent, a worker that drains it, and the effect confirmed by reading it back before the intent is retired:
reference-app backend/app/services/stored_content_service.py:drain_deletion_outbox (L810, `_delete_and_confirm` L827).
The heartbeat is Hermes's `gateway_state.json` (`gateway/status.py` L1303); run it like Hermes's gateway user unit
(`hermes_cli/gateway.py:generate_systemd_unit` L3237: `Restart=always`, `RestartSec=5`) or in tmux.
"""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import http.client
import ipaddress
import json
import logging
import os
import pwd
import re
import secrets
import shutil
import socket
import stat
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Annotated, Any

import yaml
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, field_validator, model_validator

from agentogami.adapters.code_sandbox.launcher import SidecarLimits
from agentogami.hosts import golive_routes
from agentogami.hosts.golive_credentials import CredentialRefused, Need, needs_of
from agentogami.hosts.golive_seal import MAX_SEALED_BYTES, SealRefused, load_or_create_key, open_sealed, public_key_of
from agentogami.hosts.sandbox_service import DEFAULT_LIMITS, PINNED_IMAGE, add_sidecar, has_code_sandbox, needs_sidecar, refusal
from agentogami.hosts.golive_spool import (ACK, DEPLOYER_FILE, DONE, MAX_HOOK_REQUEST_BYTES, MAX_READ_REQUEST_BYTES,
                                         MAX_RESULT_BYTES, READ, REQUESTS, RESULT_TTL_S, STATE, EraseAnswer, EraseRequest,
                                         FirstChat, Knowledge, ReadRequest, ReadResult, ServeRequest, ServeState, atomic_write,
                                         erase_answer_name, files_of, read_json, utc_now)

logger = logging.getLogger(__name__)

__all__ = ['DeployerConfig', 'Deployer', 'Refused', 'load_config', 'main']

# OBSERVED in this repo: the export's own bound (`client_export.render_project`: 25 MiB) and `package.up`'s timeouts.
MAX_EXPORT_BYTES = 25 * 1024 * 1024
MAX_MEMBERS = 4096        # NET-NEW: an export is the template, knowledge files and approved skills; far below this
MAX_UI_BYTES = MAX_EXPORT_BYTES   # NET-NEW (P74): a built chat page is well under 1 MiB; the export's own bound is the ceiling
MAX_UI_FILES = MAX_MEMBERS        # NET-NEW (P74): a built chat page is a handful of files
DEFAULT_SUBNET_RANGE = '10.231.0.0/16'   # NET-NEW (P81): a private range nothing else on the server's Docker uses; room for 2,048 agents
AGENT_BLOCK_PREFIX = 27                  # NET-NEW (P81): one /27 per agent, 32 addresses: a /28 for each of its two networks
NETWORK_PREFIX = 28                      # NET-NEW (P81): 14 addresses and a gateway; `edge` holds the app and the chat page, `backend` the app, its database and migrate
UP_TIMEOUT_S = 600        # OBSERVED: package.up's `start` step
STEP_TIMEOUT_S = 900      # OBSERVED: package.run_docker's default
POLL_S = 2.0              # NET-NEW: a person waits for Go live; two seconds between scans of a small folder
BEAT_S = 60.0             # OBSERVED: Hermes's housekeeping tick that restamps gateway_state.json (status.py L1345 note)
# NET-NEW, derived (H3 hold-out): the first chat waits as long as the served agent's own gateway may need for one answer when the
# provider stalls: an attempt that hears nothing is abandoned at the stale read (`gateway/model.py:STALE_READ_S`, 180 s for
# a small request) and retried once under the same read cap. 90 s, the wait before, ended the smoke before that retry could start.
SMOKE_WAIT_S = 2 * 180.0
APP_PORT, UI_PORT = 8000, 8080   # package.py
# W11b (H2-09): schedules.read/write, so the client's staff can ask a scheduling agent for a schedule (create_schedule)
STAFF_SCOPES = ('tools.read', 'tools.execute', 'tasks.read', 'tasks.write', 'credentials.write', 'memory.read',
                'memory.write', 'text.read', 'knowledge.read', 'schedules.read', 'schedules.write',
                'connectors.write')   # deliver.py:STAFF_SCOPES without the shop's; WR1: a connector recipe's writes
WIDGET_SCOPES = ('text.read', 'knowledge.read', 'tools.read')    # deliver.py:WIDGET_SCOPES without the shop's
VISITOR_ROLE = 'visitor'       # Client_export.exported_policy's role for public-widget visitors
SHOP_SCOPES = ('woocommerce.read', 'woocommerce.write')        # deliver.py:STAFF_SCOPES / WIDGET_SCOPES' shop scopes
# NET-NEW: a customer agent is reached through the platform's gateway and Cloudflare, which cuts a request that has been silent
# for 100 s (error 524). The agent's own answer deadline is 90 s, so a long run ends in the agent's own 202 `working` answer (the run goes on) and never in
# the cut. The delivery file's default is 120 s (hosts/delivery.py).
OPENAI_TIMEOUT_S = 90
ROUTE_ENV = 'route.env'       # phase 2: a routed version's own model-route key (`versions/<rid>/route.env`), 0600
BYOK_ENV = 'byok.env'         # an agent on its owner's own key: its egress token (`versions/<rid>/byok.env`), 0600, never a key
WEB_ENV = 'web.env'           # The platform's WaterCrawl key, address and search price; the app service's alone
SECRETS = '.secrets'           # `<id>.secrets`: the sealed credential values of one serve request (design §8.1 C4)
MAX_REVISION_WRITES = 64       # NET-NEW: a kept query pins its login's revision; a client rotates a login a few times
ORPHAN_SECRETS_S = 600         # NET-NEW: the app writes `<id>.secrets` a moment before `<id>.json`
_IDENTITY = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._@:+-]{0,127}$')   # a served client id, account or user (env-safe)
_ERROR = re.compile(r'^[a-z_]{1,40}$')
# `docker version --format {{.Server.Version}}`: `29.0.1`, `25.0.0`, `27.0.0-rc.1`. Anything else is not a version we can compare.
_ENGINE_VERSION = re.compile(r'(\d{1,3})\.\d{1,3}(?:\.\d{1,3})?(?:[-+][0-9A-Za-z.+~-]{1,40})?')
FAST_START_ENGINE = 25     # the first Docker Engine whose Compose file may carry `start_interval` in a health check
READ_POLL_S = 0.5              # NET-NEW: a person waits for a conversation list; the reads thread scans a small folder twice a second
READ_TIMEOUT_S = 6             # NET-NEW: under the app's 8 s wait (golive_reads.READ_WAIT_S): an answer later than that has no reader
READS_PASS_S = 30              # NET-NEW: one pass answers reads for at most this long; the rest wait for the next pass
MAX_READS_PER_PASS = 16        # NET-NEW: one pass never answers an unbounded flood; the rest wait for the next
RESULT_MODE = 0o640            # the customer's words: the deployer's user writes, and its primary group (the app's container carries it) reads

Docker = Callable[..., 'tuple[int, str]']
Http = Callable[..., 'tuple[int, Any]']


class _Deferred(Exception):
    """A request that could not be finished and must not be retired or answered with `failed`: it is processed again at the next pass."""


class Refused(Exception):
    """A named reason the request cannot be served; one line, never a value. `first_chat` ((B)): what the failed first chat's
    check kept of its run (`package.failed_run_facts`: the run id, the error's class name, 's reason code), for the attempt's state."""

    def __init__(self, reason: str, *, first_chat: dict | None = None):
        super().__init__(reason)
        self.first_chat = first_chat


class Capacity(Refused):
    """The server has no room for another live agent (every port or address block it keeps for them is held). The client reads
    CAPACITY_SENTENCE and the state's `reason_code` `capacity`; the reason itself is the operator's, written to the deployer's log."""


CAPACITY_SENTENCE = 'This service is at capacity right now. Its operator has been told; please try again shortly.'


def _run_docker(args: Sequence[str], *, timeout: float = STEP_TIMEOUT_S) -> tuple[int, str]:
    from agentogami.hosts.package import run_docker
    return run_docker(args, timeout=timeout)


def _http(method: str, url: str, *, headers: dict | None = None, body: dict | None = None,
          timeout: float = 10, limit: int = 1_000_000, error_body: bool = False) -> tuple[int, Any]:
    """`error_body` ('s rule routes only): an error reply's small JSON body is returned too (a refusal's `code`); every other
    caller keeps an error's body None."""
    request = urllib.request.Request(url, method=method, data=None if body is None else json.dumps(body).encode(),
                                     headers={'Content-Type': 'application/json', **(headers or {})})
    try:
        with _opener().open(request, timeout=timeout) as reply:
            raw = reply.read(limit + 1)
            if len(raw) > limit:       # 05.58: an answer over the bound is refused, never cut into a half document
                return 0, 'TooLarge'
            text = raw.decode('utf-8', 'replace')
            try:
                return reply.status, json.loads(text)
            except ValueError:
                return reply.status, text
    except urllib.error.HTTPError as error:
        if error_body:
            try:
                return error.code, json.loads(error.read(4096).decode('utf-8', 'replace'))
            except (ValueError, OSError):
                return error.code, None
        return error.code, None
    except (OSError, http.client.HTTPException) as error:   # a reply that is not HTTP (BadStatusLine) is a failed read, never a crash
        return 0, type(error).__name__


def _regular(path: Path) -> bool:
    """A regular file, not followed through a link (`lstat`)."""
    try:
        return stat.S_ISREG(path.lstat().st_mode)
    except OSError:
        return False


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect is an answer, not an instruction: the bearer token goes to the address it was meant for and nowhere else."""

    def redirect_request(self, *args, **kwargs):
        return None


def _opener() -> urllib.request.OpenerDirector:
    """No proxy (the environment's `http_proxy` would carry the token and the answer through a third party) and no redirect."""
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect)


def _primary_gid() -> int:
    """The deployer user's primary group from the account database. The process's own gid can differ (`sg docker -c`, a unit
    with `Group=`), and a result file must carry the group the operator names in the app's `group_add`."""
    return pwd.getpwuid(os.getuid()).pw_gid


def _port_free(port: int) -> bool:
    """Whether Docker could publish on this port now. The probe binds the way Docker does (SO_REUSEADDR): a port whose last
    connections are still closing after a Stop is free, a port something listens on is not."""
    with socket.socket() as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind(('127.0.0.1', port))
        except OSError:
            return False
    return True


class _Doc(BaseModel):
    model_config = ConfigDict(extra='forbid', frozen=True)


class ProviderRoute(_Doc):
    base_url: Annotated[str, StringConstraints(strict=True, pattern=r'^https?://[^\s]{1,400}$')]


class ByokEgressRoute(_Doc):
    """How a served agent that runs on its owner's own provider key reaches it: the platform app's address as the agent's container
    reaches it (`url`, no path; the egress proxy is `<url>/internal/byok-egress/<workspace>/<provider>`), and the operator's file
    holding the platform's developer-gateway secret (`AGENTOGAMI_SECRET_DEVELOPER_GATEWAY`), from which each agent's egress token is
    derived (`byok_egress.egress_token`). Only the token goes into the agent's env; the owner's key never leaves the platform app.
    No default: without it a serve request for such an agent is refused by name."""
    url: Annotated[str, StringConstraints(strict=True, pattern=r'^https?://[^\s/@?#]{1,253}$')]
    secret_file: Path


# W: what one web search is charged to a served agent's ledger, in micro-units of its budget currency. NET-NEW
# (REFERENCE-PARAMETERS "Web tools"): USD 0.01, a conservative upper bound until the WaterCrawl invoice gives the real price.
DEFAULT_WEB_SEARCH_COST_MICRO = 10_000


class WebRoute(_Doc):
    """The platform's WaterCrawl account for the served agents that have the `web` capability. The key is read from
    `api_key_file` (the operator's file, never the export's) and written only into that agent's own `app.env`; `base_url` is
    an `https` address of a public host, else the service's own address; the key travels in clear to nowhere and to no private
    host. The price is what each search is charged in the agent's ledger."""
    api_key_file: Path
    base_url: Annotated[str, StringConstraints(strict=True, pattern=r'^https://[^\s]{1,400}$')] | None = None
    search_cost_micro: Annotated[int, Field(strict=True, ge=0)] = DEFAULT_WEB_SEARCH_COST_MICRO

    @field_validator('base_url')
    @classmethod
    def _public_origin(cls, value: str | None) -> str | None:
        """What the agent's own provider code accepts (`capabilities/web/provider.py:_open`): a public origin, no path, query or
        fragment, no credentials, no private or metadata address (`adapters.http.web.checked_url`)."""
        if value is None:
            return None
        from agentogami.adapters.http.web import WebAddressRefused, checked_url
        try:
            url = checked_url(value)
        except WebAddressRefused:
            raise ValueError('web.base_url: an https address of a public host, with no password or key in it') from None
        if url.path not in ('', '/') or url.query or url.fragment:
            raise ValueError('web.base_url: an origin only (https://host), no path, query or fragment')
        return value


class Reach(_Doc):
    """One outside service a served agent may use (design §8.1 C9): its host and the Docker network that reaches it."""
    host: Annotated[str, StringConstraints(strict=True, pattern=r'^[A-Za-z0-9](?:[A-Za-z0-9.:-]{0,251}[A-Za-z0-9])?$')]
    network: Annotated[str, StringConstraints(strict=True, pattern=r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$')]


_MEMORY = re.compile(r'^([1-9][0-9]{0,6})([mg])$')
MIN_SERVICE_MEMORY = 64 << 20     # the code sandbox's own floor (adapters/code_sandbox/launcher.py SidecarLimits.memory_bytes)
MAX_SERVICE_CPUS = 64.0           # NET-NEW: a ceiling no single server here comes near; above it is a typo, not a limit
MAX_SERVICE_MEMORY = 1 << 40      # NET-NEW: 1 TiB, the same kind of ceiling for memory
MIN_DB_MEMORY = 128 << 20         # NET-NEW: a served agent's Postgres (docs/REFERENCE-PARAMETERS.md, "Go live deployer: per-agent limits")


class ServiceLimits(_Doc):
    """One service's ceiling: `memory` as `<whole number>m` (MiB) or `<whole number>g` (GiB), at least 64m; `cpus` a number of
    CPUs above 0, at most 64; memory at most 1024g. At least one of them. Written as Compose's own service keys (`mem_limit`, `memswap_limit` the same: no swap beyond
    it, and `cpus`), which `docker compose` applies without swarm, as the code sandbox's sidecar has them (sandbox_service.add_sidecar)."""
    model_config = ConfigDict(extra='forbid', frozen=True, strict=True)
    memory: Annotated[str, StringConstraints(strict=True, max_length=9)] | None = None
    cpus: Annotated[float, Field(gt=0, le=MAX_SERVICE_CPUS, allow_inf_nan=False)] | None = None

    @field_validator('memory')
    @classmethod
    def _amount(cls, value: str | None) -> str | None:
        if value is None:
            return None
        found = _MEMORY.fullmatch(value)
        if found is None:
            raise ValueError('memory: a whole number of MiB or GiB, such as 448m or 1g')
        amount = int(found[1]) << (20 if found[2] == 'm' else 30)
        if not MIN_SERVICE_MEMORY <= amount <= MAX_SERVICE_MEMORY:
            raise ValueError('memory: at least 64m and at most 1024g')
        return value

    @model_validator(mode='after')
    def _some(self) -> ServiceLimits:
        if self.memory is None and self.cpus is None:
            raise ValueError('a service limit names memory, cpus or both')
        return self

    @property
    def memory_bytes(self) -> int | None:
        if self.memory is None:
            return None
        found = _MEMORY.fullmatch(self.memory)
        return int(found[1]) << (20 if found[2] == 'm' else 30)

    def compose(self) -> dict:
        """The Compose keys of these limits (nothing for an unset one)."""
        keys: dict = {}
        if self.memory_bytes is not None:
            keys.update(mem_limit=self.memory_bytes, memswap_limit=self.memory_bytes)
        if self.cpus is not None:
            keys['cpus'] = self.cpus
        return keys


class AgentLimits(_Doc):
    """DevOps 2026-11-05: the ceilings of each served agent's containers, so a few agents beside the platform cannot take a small
    server's memory. `app` covers the agent's app and its migrate step (one after the other), `db` its database, `ui` its chat-page
    server; the code sandbox has its own (`sandbox_limits`). Unset: no limit, as before. Suggested values: docs/REFERENCE-PARAMETERS.md,
    "Go live deployer: per-agent limits"."""
    model_config = ConfigDict(extra='forbid', frozen=True, strict=True)
    app: ServiceLimits | None = None
    db: ServiceLimits | None = None
    ui: ServiceLimits | None = None

    @model_validator(mode='after')
    def _database_floor(self) -> AgentLimits:
        if self.db is not None and self.db.memory_bytes is not None and self.db.memory_bytes < MIN_DB_MEMORY:
            raise ValueError('db memory: at least 128m (Postgres)')
        return self


class LimitsRefused(ValueError):
    """The operator's limits do not fit this server (one line naming the key, never a value of another key)."""


class DeployerConfig(_Doc):
    """The operator's file. Every value is the operator's: there is no default port range, image or provider route."""
    spool: Path
    home: Path
    image: Annotated[str, StringConstraints(strict=True, pattern=r'^[a-z0-9][a-z0-9._/:@-]{0,255}$')]
    env: Annotated[str, StringConstraints(strict=True, pattern=r'^[a-z][a-z0-9_-]{0,31}$')]
    ui_dist: Path
    ports: tuple[Annotated[int, Field(ge=1024, le=65535)], Annotated[int, Field(ge=1024, le=65535)]]
    project_prefix: Annotated[str, StringConstraints(strict=True, pattern=r'^[a-z][a-z0-9-]{0,19}$')]
    providers: Annotated[dict[Annotated[str, StringConstraints(pattern=r'^[a-z0-9_-]{1,64}$')], ProviderRoute],
                         Field(min_length=1)]
    provider_label: Annotated[str, StringConstraints(strict=True, pattern=r'^[a-z0-9][a-z0-9_-]{0,39}$')]
    provider_env_file: Path | None = None
    byok_egress: ByokEgressRoute | None = None    # agents on their owner's own key (`ByokEgressRoute`); None: refused by name
    network: Annotated[str, StringConstraints(strict=True, pattern=r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$')] | None = None
    # The internal Docker network the platform app's gateway reaches each customer agent's chat-page container on
    # (`docker network create --internal agentogami-ingress`, created by the operator). Only that container joins it, under the
    # alias `<project_prefix>-<id>-ui`; the agent's app, database and migrate step never do (P81). No default: absent = the agent
    # is served without a developer address (its state has no `upstream`).
    ingress_network: Annotated[str, StringConstraints(strict=True, pattern=r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$')] | None = None
    # P81 (round-16 review): the range the deployer hands each served agent's two networks from, one /27 block per agent (see the
    # module docstring). A private IPv4 range the operator owns: nothing else on this host may use an address in it.
    subnet_range: Annotated[str, StringConstraints(strict=True, max_length=18)] = DEFAULT_SUBNET_RANGE
    extra_origins: Annotated[tuple[str, ...], Field(max_length=8)] = ()
    web: WebRoute | None = None   # no route: an agent with `web` reads pages and says search is not set up
    smoke_chat: bool = False      # a smoke chat is a model call: off unless the operator accepts its cost
    reach: Annotated[tuple[Reach, ...], Field(max_length=32)] = ()   # no default: no credentialed agent goes live without it
    # S2 / the code sandbox's sidecar image (hosts/sandbox_service.py), pinned by digest, built from
    # deploy/code-sandbox/. No default: an internal agent with the capability is refused by name without it.
    sandbox_image: Annotated[str, StringConstraints(strict=True, pattern=PINNED_IMAGE)] | None = None
    sandbox_limits: SidecarLimits | None = None   # else sandbox_service.DEFAULT_LIMITS
    limits: AgentLimits | None = None             # DevOps 2026-11-05: per-agent container ceilings; None = none, as before

    @field_validator('extra_origins', mode='before')
    @classmethod
    def _origins(cls, value: Any) -> Any:
        from agentogami.hosts.delivery import normalize_origin
        return tuple(normalize_origin(item) for item in value) if isinstance(value, (list, tuple)) else value

    @model_validator(mode='after')
    def _range(self) -> DeployerConfig:
        if self.ports[0] > self.ports[1]:
            raise ValueError('ports: the first port is above the last')
        return self

    @field_validator('subnet_range')
    @classmethod
    def _range_is_ours_to_give(cls, value: str) -> str:
        try:
            block = ipaddress.ip_network(value, strict=True)
        except ValueError:
            raise ValueError('subnet_range: an IPv4 network such as 10.231.0.0/16') from None
        if block.version != 4 or not block.is_private or block.prefixlen > AGENT_BLOCK_PREFIX or block.prefixlen < 8:
            raise ValueError(f'subnet_range: a private IPv4 range of /8 to /{AGENT_BLOCK_PREFIX}, which holds at least one agent\'s block')
        return str(block)


def load_config(path: Path) -> DeployerConfig:
    raw = yaml.safe_load(Path(path).read_text(encoding='utf-8'))
    if not isinstance(raw, dict):
        raise ValueError('the deployer config must be a mapping')
    config = DeployerConfig.model_validate(raw)
    check_limits(config)
    return config


def check_limits(config: DeployerConfig, cpus: int | None = None) -> None:
    """Round 2 (G): a service's `cpus` above this server's CPUs is refused here, at the deployer's start, with one line: Docker
    itself would refuse it only at an agent's `up`, as that agent's failure."""
    have = cpus if cpus is not None else (os.cpu_count() or 1)
    limits = config.limits
    for name in ('app', 'db', 'ui'):
        chosen = None if limits is None else getattr(limits, name)
        if chosen is not None and chosen.cpus is not None and chosen.cpus > have:
            raise LimitsRefused(f'limits.{name}.cpus: at most {have}, the CPUs of this server')


# ---- the export ------------------------------------------------------------------------------------------------------


def unpack(archive: Path, target: Path) -> None:
    """Unpack the export into the new folder `target`: regular files only, no member outside it, bounded."""
    total = 0
    with zipfile.ZipFile(archive) as bundle:
        members = bundle.infolist()
        if len(members) > MAX_MEMBERS:
            raise Refused('the export has too many files')
        root = target.resolve()
        for member in members:
            name = member.filename
            kind = stat.S_IFMT(member.external_attr >> 16)
            if (name.startswith(('/', '\\')) or '\\' in name or re.match(r'^[A-Za-z]:', name)
                    or any(part in ('', '.', '..') for part in name.rstrip('/').split('/'))):
                raise Refused('the export holds a path outside its folder')
            if kind not in (0, stat.S_IFREG, stat.S_IFDIR):
                raise Refused('the export holds a link or a special file')
            destination = (root / name).resolve()
            if root not in destination.parents:
                raise Refused('the export holds a path outside its folder')
            total += member.file_size
            if total > MAX_EXPORT_BYTES:
                raise Refused('the export is larger than 25 MiB')
        target.mkdir(parents=True)
        for member in members:
            destination = root / member.filename
            if member.is_dir():
                destination.mkdir(parents=True, exist_ok=True)
                continue
            destination.parent.mkdir(parents=True, exist_ok=True)
            with bundle.open(member) as source, open(destination, 'wb') as sink:
                shutil.copyfileobj(source, sink, 1 << 20)
            os.chmod(destination, 0o644)
    for folder in [root, *[p for p in root.rglob('*') if p.is_dir()]]:
        os.chmod(folder, 0o755)


def _yaml(path: Path) -> dict:
    try:
        value = yaml.safe_load(path.read_text(encoding='utf-8'))
    except (OSError, UnicodeDecodeError, yaml.YAMLError):
        raise Refused(f'{path.name} of the export is not readable') from None
    if not isinstance(value, dict):
        raise Refused(f'{path.name} of the export is not a mapping')
    return value


def main_rows(agent: dict, role: str = 'main') -> set[str]:
    """The provider rows that `role`'s model and its fallbacks name in an agent.yaml (`provider:model` ids)."""
    models = agent.get('models') if isinstance(agent.get('models'), dict) else {}
    item = models.get(role) if isinstance(models.get(role), dict) else {}
    named = (item.get('model'), *(item.get('fallback') or ()))
    return {model.partition(':')[0] for model in named if isinstance(model, str) and ':' in model}


def check_project(project: Path, request: ServeRequest, config: DeployerConfig) -> tuple[dict, dict, tuple[Need, ...]]:
    """(agent.yaml, deploy/<env>.yaml, the credentials it needs) of an export this server can serve, or `Refused`."""
    if not (project / 'agent.yaml').is_file():
        raise Refused('the export has no agent.yaml at its root')
    agent = _yaml(project / 'agent.yaml')
    if agent.get('audience', 'customer') != request.audience:
        raise Refused('the export is for another audience than the one asked for')
    deploy_path = project / 'deploy' / f'{config.env}.yaml'
    if not deploy_path.is_file():
        raise Refused(f'the export has no deploy/{config.env}.yaml')
    deploy = _yaml(deploy_path)
    if any(path.name.endswith('.route.yaml') for path in (project / 'deploy').iterdir()):
        # phase 2 (review of bc09e177): only this deployer writes a route's model ids (`_route_rows`, after these checks); an
        # export carrying its own would make the version read as routed, or the served host send ids nobody configured
        raise Refused('the export carries a model route file, which only this server writes; export it again')
    sandbox = refusal(agent, request.audience, door='a served agent does not have here; use the export')
    if sandbox is not None:
        raise Refused(sandbox)    # exec and tasks (the brain's own), a customer agent with code, the operator profile alone
    if needs_sidecar(agent) and config.sandbox_image is None:
        # S2 / an internal agent's private code sandbox is served with a sidecar from the operator's pinned image;
        # So is an agent with a custom tool, whose code runs only there
        raise Refused('this agent ' + ('runs code' if has_code_sandbox(agent) else "has its own tool, whose code runs only")
                      + ' in the code sandbox, and this server has no code sandbox image configured (sandbox_image in the '
                      'deployer config); ask the operator')
    report = read_json(project / 'export-report.json', limit=1 << 20) or {}
    if report.get('spec_ref') != request.spec_ref.model_dump(mode='json'):
        # B3-08, defence in depth: the request names the version the person clicked, and the export's own report names the
        # build it packaged (client_export.py). Anything else is never served under that request and its receipt.
        raise Refused('the export is of another version than the one asked for')
    inventory = report.get('inventory') or {}
    if inventory.get('connectors') or deploy.get('mcp'):
        raise Refused('this agent uses an MCP connector, whose credentials Go live cannot carry yet; use the export')
    needs = _needs(project)
    if needs and not (project / 'deploy' / f'{config.env}.woocommerce.yaml').exists() and any(
            need.purpose == 'shop' for need in needs):
        raise Refused(f'the export has no deploy/{config.env}.woocommerce.yaml')
    for need in needs:
        if need.purpose == 'mcp' and _private_host(need.host):
            raise Refused(f'this agent\'s MCP server {need.host} is on a private address, which a served agent does not '
                          'reach on this server; use the export on the client\'s own network')
    reach = {item.host.lower() for item in config.reach}
    outside = sorted({host for need in needs for host in need.hosts if host.lower() not in reach})
    if outside:
        raise Refused('this agent reaches ' + _listed(outside) + ', which is not on this server\'s list of '
                      'services a live agent may reach (reach: in the deployer config)')
    # Bakery review: the deploy file's own capabilities name a host and a credential (an HTTP knowledge index: `host` and
    # `credential`; the web reader: its base URL and key, kernel/compose/deploy.py HttpRetrievalIndexSpec, WebDeploySpec).
    # Only the providers are rewritten from the config, and every key of the provider env file reaches the container, so
    # such an export could send an operator key to a host it names. The platform's exports carry none (`capabilities: {}`:
    # the agent's own knowledge is its spec's `retrieval` over its own Postgres); delegation names no host.
    outside = sorted(set(deploy.get('capabilities') or {}) - {'delegation'})
    if outside:
        raise Refused('the deploy file of this agent names an outside service this server did not configure: '
                      + _listed(map(str, outside)) + '; use the export')
    unknown = set(deploy.get('providers') or {}) - set(config.providers)
    if request.byok is not None:
        # The rows of an own-key agent's main model are rewritten to the platform's egress proxy (`Deployer._byok_rows`), so this
        # server needs no provider of their names; every other row still needs one.
        unknown -= main_rows(agent)
    unknown = sorted(unknown)
    if unknown:
        # The client reads the reason; the operator reads the name in the log.
        logger.warning('go live refused: model providers not configured on this server: %r', _listed(unknown)[:1000])
        raise Refused('a model service this agent uses is not configured on this server')
    return agent, deploy, needs


def _private_host(host: str) -> bool:
    """Item C: whether `host` is a name or address only a private network has (the guard refuses it at connect time too)."""
    from agentogami.adapters.http.mcp_guard import check_ip
    from agentogami.adapters.http.web import WebAddressRefused
    name = host.lower().strip('[]')
    if name in ('localhost', 'metadata', 'metadata.google.internal', 'metadata.goog') or '.' not in name and ':' not in name:
        return True
    try:
        ipaddress.ip_address(name)
    except ValueError:
        return name.endswith(('.local', '.internal', '.lan', '.localdomain'))
    try:
        check_ip(name, False)
    except WebAddressRefused:
        return True
    return False


def _listed(names, shown: int = 8) -> str:
    """P58: the names a refusal lists, never cut mid-name at a character count: the first few, then how many more there are."""
    names = list(names)
    return ', '.join(names[:shown]) + (f' and {len(names) - shown} more' if len(names) > shown else '')


def _needs(project: Path) -> tuple[Need, ...]:
    """`golive_credentials.needs_of` over the unpacked folder (the app runs the same parser on the ZIP it wrote)."""
    root = project.resolve()
    names = [path.relative_to(root).as_posix() for path in root.rglob('*') if path.is_file()]

    def read(name: str) -> str | None:
        path = root / name
        if not path.is_file() or path.stat().st_size > (1 << 20):
            return None
        return path.read_text(encoding='utf-8', errors='replace')
    try:
        return needs_of(read, names)
    except CredentialRefused as refused:
        raise Refused(str(refused)) from None


def secret_variable(name: str) -> str:
    from agentogami.adapters.secrets import variable_for
    from agentogami.contracts import SecretRef
    return variable_for(SecretRef(secret=name))


# ---- the deployer ----------------------------------------------------------------------------------------------------


class _StepTimes:
    """What each step of one serve took, in the order the steps ran. The state file names only the step in progress and the next
    write replaces it, so a Go live left no record of where its time went. The deployer measures these from its own clock, as the
    steps run (a step that does not run has no entry), and `_serve` writes them into the receipt with the live state."""

    def __init__(self, clock: Callable[[], float]):
        self._clock, self._open = clock, None
        self._began = clock()
        self.started_at = utc_now()
        self.steps: list[dict] = []

    def begin(self, step: str) -> None:
        """`step` starts now; the one before it, if any, ended now."""
        self._close()
        self._open = (step, self._clock())

    def _close(self) -> None:
        if self._open is not None:
            step, began = self._open
            self.steps.append({'step': step, 'seconds': round(self._clock() - began, 2)})
            self._open = None

    def dump(self) -> dict:
        self._close()
        return {'started_at': self.started_at, 'steps': self.steps, 'total_seconds': round(self._clock() - self._began, 2)}


class Deployer:
    def __init__(self, config: DeployerConfig, *, docker: Docker = _run_docker, http: Http = _http,
                 port_free: Callable[[int], bool] = _port_free, log: Callable[[str], None] | None = None,
                 routes_file: Path | None = None, deployments_file: Path | None = None,
                 clock: Callable[[], float] = time.monotonic):
        self.config, self.docker, self.http, self.port_free = config, docker, http, port_free
        self.clock = clock                               # the step times of a serve (`_StepTimes`); a test moves it by hand
        self._times: _StepTimes | None = None            # the serve in progress; None between serves
        # The agentogami release each server image digest carries (`_image_release`): an image never changes under its digest, and
        # reading it starts a whole container, so the deployer asks once per digest for as long as it runs.
        self._releases: dict[str, str] = {}
        self._fast_start_engine: bool | None = None      # whether this Docker server takes `start_interval` (`_fast_start`); None: not read yet
        self.routes_file = routes_file     # `golive.routes.yaml` beside the config; None, like no file, reads as `policy: managed`
        # phase 2: `golive.deployments.yaml`, beside the routes file unless named; None: no direct route
        self.deployments_file = deployments_file if deployments_file is not None else (
            None if routes_file is None else Path(routes_file).with_name(golive_routes.DEPLOYMENTS_FILE))
        self._routes_lock = threading.Lock()   # one lock for the heartbeat thread and the serve loop: one change, one log line
        self._routes_seen: tuple[str, str | None] | None = None
        self._deployments_seen: tuple | None = None
        self._deferred: set[str] = set()                 # requests whose refusal could not be written: logged once, refused again next pass
        self._audiences: dict[str, str | None] = {}       # the early read's answer per request: an archive is not hashed again at every retry
        self.log = log or (lambda line: print(line, file=sys.stderr, flush=True))
        self.requests = config.spool / REQUESTS
        self.done = self.requests / DONE
        self.state_dir = config.spool / STATE
        for folder in (self.requests, self.done, self.state_dir):
            folder.mkdir(parents=True, exist_ok=True)
        config.home.mkdir(parents=True, exist_ok=True)
        os.chmod(config.home, 0o700)
        self._lock = None
        self._reads_lock = threading.Lock()   # reads are answered one at a time (the reads thread; a test calls `serve_reads` itself)
        self._stopping = threading.Event()    # set when `run` ends: the reads thread stops with it
        self._result_group = _primary_gid()   # the group of every read result (the app's container is added to it)
        # design §8.1 C3: the key the app seals credential values to; the private half never leaves this home
        self._credential_key = load_or_create_key(config.home / '.credential_key')

    # -- the loop --

    def lock(self) -> None:
        """One deployer per home: a second one exits instead of racing the first."""
        handle = open(self.config.home / '.deployer.lock', 'w')
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            handle.close()
            raise SystemExit('another Go live deployer is running on this home') from None
        self._lock = handle

    def routes(self) -> golive_routes.Reading:
        """The routes file as it reads NOW (it is re-read at every heartbeat and every serve, so an edit needs no
        restart). Whenever its sha256 changes, or it becomes unusable, one line goes to the log: the policy, then the workspace, client,
        label and card of each exception. The last-seen state is kept under the one lock that the heartbeat thread and the serve loop both
        take, with the read inside it, so one change logs exactly one line however many readers meet it."""
        with self._routes_lock:
            try:
                reading = golive_routes.read_routes(self.routes_file, self.config.env)
            except Exception:       # `read_routes` never raises; whatever it did, a routes read never ends the heartbeat or the loop
                reading = golive_routes.Reading(problem='it could not be read', fingerprint='unreadable')
            seen = (reading.fingerprint, reading.problem)
            if seen != self._routes_seen:
                self._routes_seen = seen
                self.log(reading.line())
            return reading

    def deployments(self) -> golive_routes.Deployments:
        """phase 2: `golive.deployments.yaml` as it reads NOW, with the routes file's rules: re-read at every heartbeat and
        serve, and logged when what it says changes (its sha256, its problem, or which routes its checks refuse: a key file's mode can
        change without the file), under the same lock."""
        with self._routes_lock:
            try:
                reading = golive_routes.read_deployments(self.deployments_file)
            except Exception:       # `read_deployments` never raises; whatever it did, no direct route holds
                reading = golive_routes.Deployments(problem='it could not be read', fingerprint='unreadable')
            seen = (reading.fingerprint, reading.problem, tuple(sorted(reading.refused.items())))
            if seen != self._deployments_seen:
                self._deployments_seen = seen
                for line in reading.lines():
                    self.log(line)
            return reading

    def heartbeat(self) -> None:
        reading = self.routes()
        assigned = self.deployments()
        atomic_write(self.state_dir / DEPLOYER_FILE, json.dumps({
            'schema': 1, 'pid': os.getpid(), 'credential_key': public_key_of(self._credential_key),
            # P111: who reads a sealed credentials file. The app (another uid) hands it over in this group, 0640
            'uid': os.getuid(), 'gid': self._result_group, 'updated_at': utc_now(),
            # The policy as it reads now and the workspaces named by an exception, for Studio's early refusal.
            # No path, no key, no client id (the deployer matches the client itself); an unusable file publishes `client` and none
            'policy': reading.policy, 'exceptions': sorted(reading.exceptions),
            # phase 2: each assigned workspace whose route is usable, with its kind and region only (no path, key or account)
            'deployments': assigned.heartbeat(),
            # what else refuses a customer serve whatever the policy: a deployments file that is there but unusable, and the
            # workspaces assigned to a route the checks refused (workspace ids only)
            'deployments_usable': assigned.usable, 'assigned_refused': assigned.refused_assignments(),
            # How many agents it can serve in all, as two counts and no address: the ports of the range and the /27 blocks of the subnet range
            # (the operator's overview shows the smaller). An older deployer has none, and the overview then shows no capacity.
            'capacity': self.capacity()}))

    def capacity(self) -> dict[str, int]:
        return {'ports': self.config.ports[1] - self.config.ports[0] + 1,
                'blocks': 2 ** (AGENT_BLOCK_PREFIX - ipaddress.ip_network(self.config.subnet_range).prefixlen)}

    def _beat_forever(self) -> None:
        while True:          # a long `compose up` must not look like a dead deployer (the app's 120 s staleness)
            time.sleep(BEAT_S)
            try:
                self.heartbeat()
            except Exception as error:   # a failed beat is retried a minute later; the thread never dies (not on a routes read either)
                self.log(f'golive: the heartbeat could not be written ({type(error).__name__})')

    def run(self, *, once: bool = False) -> None:
        if self.routes().forbidden:      # A test policy on production would serve customers on the gateway
            raise SystemExit(f'golive deployer: {golive_routes.ROUTES_FILE} is refused: {golive_routes.FORBIDDEN}')
        self.lock()
        threading.Thread(target=self._beat_forever, name='golive-heartbeat', daemon=True).start()
        # Reads are answered on their own thread only: a slow served agent or a stuck read can never hold `tick()` (Go live), and
        # `compose up` never holds a read. `--once` drains the Go live queue and does not answer reads.
        threading.Thread(target=self._reads_forever, name='golive-reads', daemon=True).start()
        try:
            while True:
                self.heartbeat()
                self.tick()
                if once:
                    return
                time.sleep(POLL_S)
        finally:
            self._stopping.set()

    # -- conversation reads (05.58, the module docstring) --

    def _reads_forever(self) -> None:
        while not self._stopping.wait(READ_POLL_S):
            try:
                self.serve_reads()
            except Exception as error:   # a bad read never stops the thread; only the kind of failure is logged
                self.log(f'golive: a conversation read failed unexpectedly: {type(error).__name__}')

    def serve_reads(self) -> int:
        """Sweep what is finished or stale, then answer each waiting read once. Returns how many were answered."""
        with self._reads_lock:
            self._sweep_reads()
            answered, deadline = 0, time.monotonic() + READS_PASS_S
            for path in sorted(self.requests.glob('cv-*.json'))[:MAX_READS_PER_PASS]:
                if time.monotonic() > deadline:
                    break
                if not _regular(path):
                    continue         # a directory, a FIFO, a link: not a request, never opened for reading
                if (self.requests / f'{path.stem}{ACK}').exists():
                    _unlink(path)    # the app gave up before it was answered
                    continue
                self._answer_read(path)
                answered += 1
            return answered

    def _sweep_reads(self) -> None:
        """A read result is deleted as soon as the app has said it read it, and in any case after `RESULT_TTL_S`. Only regular files
        are touched (a directory or FIFO an app-side process left in the spool is not ours to open or remove), and a failure to
        remove one file never stops the pass."""
        now = time.time()

        def old(path: Path) -> bool:
            try:
                return now - path.lstat().st_mtime > RESULT_TTL_S
            except OSError:
                return False

        def drop(path: Path) -> None:
            try:
                if _regular(path):
                    path.unlink()
            except OSError:
                pass
        for ack in self.requests.glob(f'cv-*{ACK}'):
            drop(self.state_dir / f'{ack.stem}.json')      # read, or given up on: the customer's text goes now
            # The ack stays while its request is still queued (the next pass drops that request) and then goes with it.
            if not (self.requests / f'{ack.stem}.json').exists() or old(ack):
                drop(ack)
        for folder in (self.state_dir, self.requests):
            for stale in (*folder.glob('cv-*.json'), *folder.glob('.cv-*.tmp')):   # results, requests, and half-written temp files
                if old(stale):
                    drop(stale)

    def _answer_read(self, path: Path) -> None:
        rid = path.stem
        try:
            # A webhook start carries the outside system's data, so it alone may be larger than a read's ids and filters
            request = ReadRequest.model_validate(read_json(path, limit=MAX_HOOK_REQUEST_BYTES) or {})
            if request.request_id != rid:
                raise ValueError('request id differs from its file name')
            if request.op not in ('hook', 'token_done') and path.stat().st_size > MAX_READ_REQUEST_BYTES:
                raise ValueError('a read is ids and filters only')
        except (ValidationError, ValueError):
            self.log(f'golive: {path.name} is not a valid read')
            if READ.fullmatch(rid):
                self._write_read(rid, {'outcome': 'refused', 'reason': 'bad_request'})
            _unlink(path)
            return
        try:
            result = self._read_live(request)
        except Exception as error:     # never a conversation's text: the kind of failure only
            self.log(f'golive: {rid} could not be read: {type(error).__name__}')
            result = {'outcome': 'refused', 'reason': 'unavailable'}
        self._write_read(rid, result)
        _unlink(path)                  # the request goes after its result: a crash between the two answers it again

    def _write_read(self, rid: str, result: dict) -> None:
        document = ReadResult.model_validate({'schema': 1, 'request_id': rid, **result}).dump()
        blob = json.dumps(document)
        if len(blob.encode('utf-8')) > MAX_RESULT_BYTES:
            blob = json.dumps(ReadResult.model_validate(
                {'schema': 1, 'request_id': rid, 'outcome': 'refused', 'reason': 'too_large'}).dump())
        atomic_write(self.state_dir / f'{rid}.json', blob, mode=RESULT_MODE, group=self._result_group)

    def _read_live(self, request: ReadRequest) -> dict:
        """The served route's answer to this read, or a named refusal. The staff token is read here and goes only into the
        request header to this agent's own loopback port (as `_seed` does); it is in no result and no log."""
        wid = request.workspace_id
        try:
            state = ServeState.model_validate(read_json(self.state_dir / f'{wid}.json') or {})
        except ValidationError:
            return {'outcome': 'refused', 'reason': 'not_live'}
        if state.workspace_id != wid or state.kind != 'serve' or state.status != 'live':
            return {'outcome': 'refused', 'reason': 'not_live'}
        if state.spec_ref.client_id != request.client_id:
            return {'outcome': 'refused', 'reason': 'other_client'}      # another client's workspace is never read here
        agent = self._agent(wid)
        port = agent.get('port')
        if type(port) is not int:
            return {'outcome': 'refused', 'reason': 'not_live'}
        try:
            token = (self._folder(wid) / 'secrets' / 'staff_token').read_text(encoding='utf-8').strip()
        except OSError:
            return {'outcome': 'refused', 'reason': 'unavailable'}
        if request.op == 'decide':
            return self._decide_live(request, port, token)
        if request.op in ('rules', 'rule_add', 'rule_change'):
            return self._rules_live(request, port, token)
        if request.op == 'hook':
            return self._hook_live(request, port, token)
        if request.op in ('outbox', 'outbox_done'):
            return self._relay_live(request, port, token)
        if request.op in ('token_asks', 'token_done'):
            return self._token_live(request, port, token)
        if request.op == 'calls':
            return self._calls_live(request, port, token)
        if request.op == 'desk':
            path = '/api/staff-desk'
        elif request.op in ('list', 'numbers'):
            query = urllib.parse.urlencode([(key, str(value)) for key, value in request.query.dump().items()])
            path = ('/api/conversations' if request.op == 'list' else '/api/conversations/numbers') + (f'?{query}' if query else '')
        else:
            path = '/api/conversations/' + (request.session_id or '')      # a handle: `cv_` and 32 hex digits, nothing to quote
        status, body = self.http('GET', f'http://127.0.0.1:{port}{path}', headers={'Authorization': 'Bearer ' + token},
                                 timeout=READ_TIMEOUT_S)
        if status == 404 and request.op == 'desk':
            return {'outcome': 'refused', 'reason': 'not_supported'}      # served before RF-53: its build has no staff desk
        if status == 404 and request.op in ('list', 'numbers'):
            # P77: the list route never answers 404 itself, so a 404 means this agent was served before 05.58 (its build has no
            # such route). A detail's 404 is the route's own "no such conversation" and stays an answer (the Studio purges by it).
            return {'outcome': 'refused', 'reason': 'not_supported'}
        if status == 422 and request.op == 'list' and request.query.outcome in ('solved', 'unhappy'):
            return {'outcome': 'refused', 'reason': 'not_supported'}      # Served before the inbox's two lists
        if status == 404:
            return {'outcome': 'ok', 'http_status': 404}
        if status == 0 and body == 'TooLarge':
            return {'outcome': 'refused', 'reason': 'too_large'}
        if status != 200 or not isinstance(body, dict):
            return {'outcome': 'refused', 'reason': 'unavailable'}
        return {'outcome': 'ok', 'http_status': 200, 'body': body}

    def _calls_live(self, request: ReadRequest, port: int, token: str) -> dict:
        """The tool calls of one turn (`/api/conversations/{handle}/turns/{run}/calls`), with the staff token. The handle and
        the run id are checked shapes (nothing to quote). The route's own 404 (no such conversation or turn) is an answer; the
        framework's 404 is a build served before the route (`not_supported`)."""
        path = f'/api/conversations/{request.session_id}/turns/{request.run_id}/calls'
        status, body = self.http('GET', f'http://127.0.0.1:{port}{path}', headers={'Authorization': 'Bearer ' + token},
                                 timeout=READ_TIMEOUT_S, error_body=True)
        if status == 404 and (not isinstance(body, dict) or body.get('detail') == 'Not Found'):
            return {'outcome': 'refused', 'reason': 'not_supported'}
        if status == 404:
            return {'outcome': 'ok', 'http_status': 404}
        if status == 0 and body == 'TooLarge':
            return {'outcome': 'refused', 'reason': 'too_large'}
        if status != 200 or not isinstance(body, dict):
            return {'outcome': 'refused', 'reason': 'unavailable'}
        return {'outcome': 'ok', 'http_status': 200, 'body': body}

    def _decide_live(self, request: ReadRequest, port: int, token: str) -> dict:
        """RF-53: one staff decision, sent once to the served agent's own decision route with the staff token; the
        served route checks the revision, the digest shown, the expiry and the card's state again. Its answer is returned as
        it came (200 with the decided card; 409, 403 or 404 with no body); nothing is retried here: a lost answer is a
        timeout, and the card's revision makes a second decision a 409, never a second effect."""
        body = {'decision': request.decision, 'revision': request.revision, 'digest': request.digest,
                **({} if request.note is None else {'note': request.note})}
        status, answer = self.http('POST', f'http://127.0.0.1:{port}/api/approvals/{request.approval_id}',
                                   headers={'Authorization': 'Bearer ' + token}, body=body, timeout=READ_TIMEOUT_S)
        if status == 200 and isinstance(answer, dict):
            return {'outcome': 'ok', 'http_status': 200, 'body': answer}
        if status in (403, 404, 409):
            return {'outcome': 'ok', 'http_status': status}
        if status == 422:
            return {'outcome': 'refused', 'reason': 'not_supported'}     # a build whose decision route takes no digest yet
        return {'outcome': 'refused', 'reason': 'unavailable'}

    def _rules_live(self, request: ReadRequest, port: int, token: str) -> dict:
        """The served agent's approval rules (`/api/staff-desk/rules`), with the staff token, sent once. Its answer is
        returned with its status: 200 or 201 with the rule list or rule, 404, 409 or 422 (a refusal's `code`) as they came; a
        build served before has no such route, so its 404 with the framework's own detail is `not_supported`."""
        base = f'http://127.0.0.1:{port}/api/staff-desk/rules'
        headers = {'Authorization': 'Bearer ' + token}
        if request.op == 'rules':
            status, answer = self.http('GET', base, headers=headers, timeout=READ_TIMEOUT_S, error_body=True)
        elif request.op == 'rule_add':
            status, answer = self.http('POST', base, headers=headers, body=request.rule.model_dump(mode='json'),
                                       timeout=READ_TIMEOUT_S, error_body=True)
        else:
            status, answer = self.http('POST', f'{base}/{request.rule_id}', headers=headers, error_body=True,
                                       body={'state': request.rule_state, 'revision': request.revision}, timeout=READ_TIMEOUT_S)
        if status == 404 and (not isinstance(answer, dict) or answer.get('detail') == 'Not Found'):
            return {'outcome': 'refused', 'reason': 'not_supported'}
        if status in (200, 201) and isinstance(answer, dict):
            return {'outcome': 'ok', 'http_status': status, 'body': answer}
        if status in (403, 404, 409, 422):
            body = {'code': answer['code']} if isinstance(answer, dict) and isinstance(answer.get('code'), str) else None
            return {'outcome': 'ok', 'http_status': status, **({} if body is None else {'body': body})}
        return {'outcome': 'refused', 'reason': 'unavailable'}

    def _hook_live(self, request: ReadRequest, port: int, token: str) -> dict:
        """One accepted webhook delivery, sent once to the served agent's `POST /api/hook-starts` with the staff token. The
        agent starts its work under the request key of the trigger and the delivery id, so a second send of the same delivery (a
        lost answer, the sender's retry) is the same run, never a second one. 202 with the run id; 409 (the agent refuses it: a
        customer agent, a conflicting body) as it came; 404 is a build from before the route."""
        status, answer = self.http('POST', f'http://127.0.0.1:{port}/api/hook-starts', headers={'Authorization': 'Bearer ' + token},
                                   body=request.hook.model_dump(mode='json'), timeout=READ_TIMEOUT_S)
        if status == 202 and isinstance(answer, dict):
            return {'outcome': 'ok', 'http_status': 202, 'body': answer}
        if status == 409:
            return {'outcome': 'ok', 'http_status': 409}
        if status == 404:
            return {'outcome': 'refused', 'reason': 'not_supported'}
        return {'outcome': 'refused', 'reason': 'unavailable'}

    def _relay_live(self, request: ReadRequest, port: int, token: str) -> dict:
        """The served agent's email outbox (`/api/email-relay/outbox`), with the staff token, sent once: the sends it
        waits on (`outbox`), or the platform's answer for one of them (`outbox_done`). Nothing is retried here: a lost answer
        is the agent's `unknown`, and the platform's ledger makes a second answer for one key a 404, never a second email. A
        build served before has no such route (`not_supported`). The sends' text is never logged."""
        base = f'http://127.0.0.1:{port}/api/email-relay/outbox'
        headers = {'Authorization': 'Bearer ' + token}
        if request.op == 'outbox':
            status, answer = self.http('GET', base, headers=headers, timeout=READ_TIMEOUT_S)
            if status == 404:
                return {'outcome': 'refused', 'reason': 'not_supported'}
        else:
            status, answer = self.http('POST', f'{base}/{request.relay_key}', headers=headers,
                                       body=request.relay.model_dump(mode='json'), timeout=READ_TIMEOUT_S)
        if status == 200 and isinstance(answer, dict):
            return {'outcome': 'ok', 'http_status': 200, 'body': answer}
        if status in (403, 404, 422):
            return {'outcome': 'ok', 'http_status': status}
        return {'outcome': 'refused', 'reason': 'unavailable'}

    def _token_live(self, request: ReadRequest, port: int, token: str) -> dict:
        """A live agent's sign-in to an MCP server (`hosts/mcp_token_relay.py`), with the staff token, sent once: the asks it waits
        on (`token_asks`), or the platform's answer for one (`token_done`). The token comes sealed to this deployer, bound to this
        request, the workspace and the ask (`mcp_token_platform`); it is opened in memory and goes only into the request body to
        this agent's own loopback port. It is in no result, file or log line. A build served before has no such route."""
        base = f'http://127.0.0.1:{port}/api/mcp-token/asks'
        headers = {'Authorization': 'Bearer ' + token}
        if request.op == 'token_asks':
            status, answer = self.http('GET', base, headers=headers, timeout=READ_TIMEOUT_S)
            if status == 404:
                return {'outcome': 'refused', 'reason': 'not_supported'}
        else:
            from agentogami.hosts.golive_seal import TOKEN_KIND, TOKEN_REF, token_binding
            done = request.token
            body = {'outcome': done.outcome, 'message': done.message}
            if done.outcome == 'token':
                try:
                    opened = open_sealed(done.sealed.encode('ascii'), self._credential_key, request_id=request.request_id,
                                         workspace_id=request.workspace_id, export_sha256=token_binding(request.token_key),
                                         expected={TOKEN_REF: TOKEN_KIND})
                except (SealRefused, UnicodeEncodeError):
                    self.log(f'golive: the sign-in answer {request.request_id} does not open for its request')
                    return {'outcome': 'refused', 'reason': 'bad_request'}
                body = {'outcome': 'token', 'token': opened[TOKEN_REF], 'expires_in': done.expires_in}
            status, answer = self.http('POST', f'{base}/{request.token_key}', headers=headers, body=body, timeout=READ_TIMEOUT_S)
        if status == 200 and isinstance(answer, dict):
            return {'outcome': 'ok', 'http_status': 200, 'body': answer}
        if status in (403, 404, 422):
            return {'outcome': 'ok', 'http_status': status}
        return {'outcome': 'refused', 'reason': 'unavailable'}

    def pending(self) -> list[ServeRequest]:
        """Each workspace's newest valid request; older ones are retired as superseded, invalid ones as refused."""
        found: dict[str, ServeRequest] = {}
        self._sweep_secrets()
        for path in sorted(self.requests.glob('gl-*.json')):
            try:
                request = ServeRequest.model_validate(read_json(path) or {})
                if request.request_id != path.stem:
                    raise ValueError('request id differs from its file name')
            except (ValidationError, ValueError):
                self.log(f'golive: {path.name} is not a valid request; moved aside')
                self._retire(path.stem, folder='refused')
                continue
            agent = self._agent(request.workspace_id)
            # design §8.1 C5: a request runs once. One already retired, or the last one this workspace ran, never runs again
            # (its sealed credentials are deleted unread).
            if (request.order < agent.get('last_order', -1) or (self.done / path.name).exists()
                    or request.request_id == agent.get('last_request')):
                self._retire(request.request_id)
                continue
            current = found.get(request.workspace_id)
            if current is None or request.order > current.order:
                if current is not None:
                    self._retire(current.request_id)
                found[request.workspace_id] = request
            else:
                self._retire(request.request_id)
        return sorted(found.values(), key=lambda item: item.requested_at)

    def tick(self) -> list[str]:
        handled = self.erase_pending()      # Before any serve, so an erased workspace's queued request is never run
        for request in self.pending():
            try:
                self.process(request)
            except _Deferred:
                continue
            except Exception as error:   # one bad request never stops the queue; it is reported, never retried blindly
                self.log(f'golive: {request.request_id} failed unexpectedly: {type(error).__name__}')
                self._failed(request, 'the server could not finish going live; try again', self._agent(request.workspace_id))
                self._retire(request.request_id)
            handled.append(request.request_id)
        return handled

    # -- a workspace erased on the platform --

    def erase_pending(self) -> list[str]:
        """Answer each erase request this deployer has not answered yet. A request is the app's file: it is never moved (the
        download builder reads it too). An erase that cannot finish is left for the next pass, unanswered."""
        handled = []
        for path in sorted(self.requests.glob('er-*.json')):
            try:
                request = EraseRequest.model_validate(read_json(path, limit=MAX_READ_REQUEST_BYTES) or {})
                if request.request_id != path.stem:
                    raise ValueError('request id differs from its file name')
            except (ValidationError, ValueError):
                if path.stem not in self._deferred:
                    self.log(f'golive: {path.name} is not a valid erase request; left alone')
                    self._deferred.add(path.stem)
                continue
            answer = self.state_dir / erase_answer_name(request.request_id, 'deployer')
            if answer.exists():
                continue
            try:
                removed = self._erase(request.workspace_id)
            except Refused as refused:
                self.log(f'golive: {request.workspace_id} could not be erased yet: {refused}')
                continue
            atomic_write(answer, json.dumps(EraseAnswer(request_id=request.request_id, workspace_id=request.workspace_id,
                                                        by='deployer', removed=removed, erased_at=utc_now()).dump()))
            self.log(f'golive: {request.workspace_id} erased')
            handled.append(request.request_id)
        return handled

    def _erase(self, wid: str) -> dict:
        """Take the agent down with its volumes (its own database), verify no volume of its project is left, then remove its
        folder, route, state and every request file of it. Each part tolerates being done already (a crash, a retry)."""
        folder, project = self._folder(wid), self._project_name(wid)
        removed = {'versions': 0, 'volumes': 0, 'volumes_checked': 0, 'folder': 0, 'spool_files': 0}
        versions = folder / 'versions'
        if versions.is_dir() and not versions.is_symlink():
            for version in sorted(versions.iterdir()):
                if (version / 'compose.yaml').is_file():
                    code, text = self._compose(version, 'down', '-v', '--remove-orphans')
                    if code != 0:
                        raise Refused('the agent could not be taken down: ' + _tail(text))
                    removed['versions'] += 1
        listing = ['volume', 'ls', '-q', '--filter', f'label=com.docker.compose.project={project}']
        code, text = self.docker(listing)
        if code != 0:
            raise Refused('the agent\'s volumes could not be listed: ' + _tail(text))
        left = text.split()
        if left:
            code, text = self.docker(['volume', 'rm', *left])
            code, text = self.docker(listing)
            if code != 0 or text.split():
                raise Refused('a volume of the agent is still there')
            removed['volumes'] = len(left)
        removed['volumes_checked'] = 1
        _unlink(self._route_path(wid))
        if folder.is_symlink():
            folder.unlink()
        elif folder.exists():
            shutil.rmtree(folder)
            removed['folder'] = 1
        for place in (self.requests, self.done, self.requests / 'refused'):
            for path in files_of(place, 'gl-', wid):
                for file in (path.with_suffix('.zip'), self.requests / f'{path.stem}{SECRETS}', path):
                    if file.exists():
                        file.unlink()
                        removed['spool_files'] += 1
        _unlink(self.state_dir / f'{wid}.json')
        return removed

    # -- files --

    def _folder(self, wid: str) -> Path:
        return self.config.home / wid

    def _agent(self, wid: str) -> dict:
        return read_json(self._folder(wid) / 'agent.json') or {}

    def _save_agent(self, wid: str, agent: dict) -> None:
        folder = self._folder(wid)
        folder.mkdir(mode=0o700, exist_ok=True)
        atomic_write(folder / 'agent.json', json.dumps(agent, sort_keys=True), mode=0o600)

    def _retire(self, request_id: str, folder: str = DONE) -> None:
        self._deferred.discard(request_id)
        self._audiences.pop(request_id, None)
        target = self.requests / folder
        target.mkdir(exist_ok=True)
        for suffix in ('.zip', '.json'):   # the JSON last: the app reads `done/<id>.json` as "finished"
            source = self.requests / f'{request_id}{suffix}'
            if source.exists():
                os.replace(source, target / source.name)
        _unlink(self.requests / f'{request_id}{SECRETS}')   # never moved: the sealed values end with their request (C4)

    def _sweep_secrets(self) -> None:
        """Sealed files whose request is gone (retired, or never written after a crash of the app) are deleted."""
        now = time.time()
        for path in self.requests.glob(f'gl-*{SECRETS}'):
            rid = path.name[:-len(SECRETS)]
            if (self.requests / f'{rid}.json').exists():
                continue
            try:
                old = now - path.stat().st_mtime > ORPHAN_SECRETS_S
            except OSError:
                continue
            if old or (self.done / f'{rid}.json').exists() or (self.requests / 'refused' / f'{rid}.json').exists():
                _unlink(path)

    def _project_name(self, wid: str) -> str:
        return f'{self.config.project_prefix}-{wid}'

    def _names(self, wid: str) -> tuple[str, str]:
        """(the app's service name, its database's alias): unique to this agent, so on an operator network that also holds
        another project's `app` or `postgres` no name resolves to the wrong container (P27)."""
        base = f'{self.config.project_prefix}-{wid.removeprefix("ws_")}'
        return f'{base}-app', f'{base}-db'

    def _ui_name(self, wid: str) -> str:
        """The chat-page container's alias on the ingress network, unique to this agent (`<prefix>-<id>-ui`)."""
        return f'{self.config.project_prefix}-{wid.removeprefix("ws_")}-ui'

    def _upstream(self, wid: str) -> str:
        return f'http://{self._ui_name(wid)}:{UI_PORT}'

    def _write_state(self, state: dict) -> None:
        atomic_write(self.state_dir / f"{state['workspace_id']}.json", json.dumps(ServeState.model_validate(state).dump()))

    def _base_state(self, request: ServeRequest, agent: dict) -> dict:
        return {'schema': 1, 'workspace_id': request.workspace_id, 'request_id': request.request_id, 'kind': request.kind,
                'spec_ref': request.spec_ref.model_dump(mode='json'), 'serving': agent.get('serving'),
                'serving_request_id': agent.get('serving_request_id'), 'export_sha256': request.export_sha256,
                'audience': request.audience or agent.get('audience'), **self._public(request.workspace_id, agent),
                'updated_at': utc_now()}

    def _public(self, wid: str, agent: dict) -> dict:
        port = agent.get('port')
        if port is None:
            return {}
        folder = self._folder(wid) / 'secrets'
        customer = agent.get('audience') == 'customer'
        team = bool(agent.get('team')) and not customer     # An internal agent's team chat has a widget key, no public page
        return {'chat_url': f'http://127.0.0.1:{port}/chat' if customer else None,
                'api_url': f'http://127.0.0.1:{port}',
                'public_key': agent.get('public_key') if customer or team else None,
                'allowed_origins': tuple(agent.get('allowed_origins') or ()), 'signed_identity': customer,
                'starters': tuple(agent.get('starters') or ()) if customer else (),
                'uploads': (agent.get('uploads') or 'off') if customer or team else 'off',
                'identity_secret_file': str(folder / 'identity_secret') if customer else None,
                'staff_token_file': str(folder / 'staff_token'),
                'upstream': agent.get('upstream'), 'gateway_sha256': agent.get('gateway_sha256'), 'mcp': bool(agent.get('mcp'))}

    def _starting(self, request, agent, step):
        self.heartbeat()
        if self._times is not None:
            self._times.begin(step)
        self._write_state({**self._base_state(request, agent), 'status': 'starting', 'step': step})

    def _failed(self, request, reason, agent, revert=None, first_chat=None, code=None):
        try:   # Only names and codes are kept; anything else is dropped, never a reason for the state not to be written
            first_chat = None if not first_chat else FirstChat.model_validate(first_chat).model_dump(mode='json')
        except ValueError:
            first_chat = None
        self._write_state({**self._base_state(request, agent), 'status': 'failed', 'reason': reason[:1000],
                           **({} if revert is None else {'revert': revert}),     # P58: the client reads why going live failed, whole
                           # Nothing serves after a revert to `down`, so its port may go to another agent
                           **({'chat_url': None, 'api_url': None} if revert == 'down' else {}),
                           # Kept with the attempt, so the cause outlives the served agent's container and its log
                           **({} if not first_chat else {'first_chat': first_chat}),
                           **({} if code is None else {'reason_code': code})})

    # -- one request --

    def process(self, request: ServeRequest) -> None:
        if request.kind == 'stop':
            self._stop(request)
        else:
            try:
                self._serve(request)
            finally:
                self._times = None
        agent = self._agent(request.workspace_id)
        agent['last_order'], agent['last_request'] = request.order, request.request_id
        self._save_agent(request.workspace_id, agent)
        self._retire(request.request_id)

    def _on_ingress(self, request: ServeRequest) -> bool:
        """A version's chat-page container joins the ingress network only when the operator configured one and the platform asked
        for it (it sent the gateway's digest): a customer agent's developer address and public chat, or an internal agent's team
        chat. An internal agent still takes no developer key and has no public door: the platform's gateway refuses both."""
        return bool(self.config.ingress_network and request.gateway_sha256 and request.audience in ('customer', 'internal'))

    @staticmethod
    def _team(request: ServeRequest) -> bool:
        """An internal agent the platform sent its gateway's digest is served with a team chat."""
        return request.audience == 'internal' and bool(request.gateway_sha256)

    def _compose(self, version: Path, *args: str, timeout: float = STEP_TIMEOUT_S) -> tuple[int, str]:
        wid = version.parent.parent.name
        app = self._names(wid)[0]
        args = tuple(app if arg == 'app' else arg for arg in args)    # `app` names the agent's own app service
        return self.docker(['compose', '-p', self._project_name(wid), '-f', str(version / 'compose.yaml'), *args],
                           timeout=timeout)

    def _start_failure(self, version: Path, text: str) -> str:
        """Why `compose up` failed. "unhealthy" says nothing when the app printed why it would not start, and the
        container's log goes with the version, so the end of the app's log is read now, before the revert: its refused-spec line
        becomes the reason (paths only, `start_refusal.served_refusal`; no other log line is ever kept). Otherwise Docker's line."""
        from agentogami.hosts.start_refusal import LOG_LINES, served_refusal
        try:
            _, logs = self._compose(version, 'logs', '--no-color', '--tail', str(LOG_LINES), 'app')
        except Exception:      # a log that cannot be read leaves Docker's own line
            logs = ''
        found = served_refusal(logs)
        if found is not None:
            self.log(f'golive: {version.parent.parent.name} {found[:300]}')
            return found
        return 'the agent did not start: ' + _tail(text)

    def _stop(self, request: ServeRequest) -> None:
        wid = request.workspace_id
        agent = self._agent(wid)
        serving = agent.get('serving_request_id')
        self._starting(request, agent, 'stopping')
        if serving and (self._folder(wid) / 'versions' / serving / 'compose.yaml').exists():
            code, text = self._compose(self._folder(wid) / 'versions' / serving, 'down', '--remove-orphans')
            if code != 0:
                self._failed(request, 'the agent could not be stopped: ' + _tail(text), agent)
                return
        agent.update(serving=None, serving_request_id=None, upstream=None, gateway_sha256=None, mcp=False)
        self._save_agent(wid, agent)
        _unlink(self._route_path(wid))         # Nothing serves, so no route is claimed
        # Nothing listens on its loopback port now, and the port may go to another agent before this one Starts again
        self._write_state({**self._base_state(request, agent), 'status': 'stopped', 'chat_url': None, 'api_url': None})

    def _early_audience(self, request: ServeRequest) -> str | None:
        """The audience the export's root `agent.yaml` says (`customer` when it names none), read BEFORE
        anything is unpacked or written. Only what `_prepare` itself checks first: a regular file that is no link, at most MAX_EXPORT_BYTES,
        and its sha256; then `agent.yaml` alone through `ZipFile.getinfo`, at most EARLY_READ_BYTES, read capped at that size. None when
        any of it fails (a bad zip, no root `agent.yaml`, non-UTF-8 text, bad YAML, a non-mapping): such an export is read as a customer
        agent. An unexpected exception is the caller's to catch."""
        rid = request.request_id
        if rid not in self._audiences:      # an archive never changes under its request id; the answer is kept until the request is retired
            self._audiences[rid] = self._read_audience(request)
        return self._audiences[rid]

    def _read_audience(self, request: ServeRequest) -> str | None:
        archive = self.requests / f'{request.request_id}.zip'
        if not _regular(archive) or archive.stat().st_size > MAX_EXPORT_BYTES:
            return None
        if hashlib.sha256(archive.read_bytes()).hexdigest() != request.export_sha256:
            return None
        try:
            with zipfile.ZipFile(archive) as bundle:
                info = bundle.getinfo('agent.yaml')
                if info.file_size > golive_routes.EARLY_READ_BYTES:
                    return None
                with bundle.open(info) as member:
                    raw = member.read(golive_routes.EARLY_READ_BYTES + 1)
            if len(raw) > golive_routes.EARLY_READ_BYTES:
                return None
            value = yaml.safe_load(raw.decode('utf-8'))
        except (zipfile.BadZipFile, KeyError, UnicodeDecodeError, yaml.YAMLError):
            return None
        audience = value.get('audience', 'customer') if isinstance(value, dict) else None
        return audience if isinstance(audience, str) else None

    def _route_gate(self, request: ServeRequest) -> tuple[golive_routes.RouteRecord | None, str, golive_routes.Route | None]:
        """(spec §3 item 1, C1): (the route record this serve will carry, the policy read) when the serve may go on, or (None, policy)
        when it is refused. `policy: test` serves everything. Under `managed` (no routes file) every serve goes on, on the gateway route,
        recorded as the server's managed model services. Under `client`, an exception for this workspace AND this client serves it on
        the gateway; so does a serve that is internal on both sides (the request and `agent.yaml`). Everything else is a customer agent with
        no route and is refused. The whole check is wrapped: whatever goes wrong inside it is a refusal, and never an exception that
        `tick` would answer by writing `failed` over a live agent's state.

        phase 2: a workspace assigned in `golive.deployments.yaml` is served on its direct route (the third value), whatever
        the policy and the audiences say, and an exception for it is logged unused; an assignment whose route the checks refused, or
        whose route is another client's account, is refused here like a serve with no route."""
        policy, wid = 'client', request.workspace_id
        try:
            reading = self.routes()
            policy = reading.policy
            deployments = self.deployments()
            if not deployments.usable and not (reading.usable and policy == 'test') and golive_routes.routed(
                    request.audience, self._early_audience(request) if request.audience == 'internal' else None):
                # Review of bc09e177 (spec section 1's rule for an unusable operator file): a present but unusable deployments file
                # refuses every customer serve on a `client` or `managed` server, an exception included: in a switch-card window the
                # workspace has both, and a broken file must never put it back on the gateway (nor on the managed route, which is the
                # same gateway). Internal agents and `test` servers keep phase 1.
                self.log(f'golive: {wid} refused: the deployments file is not usable, so no customer serve goes on (policy {policy})')
                return None, policy, None
            assigned = deployments.assignments.get(wid)
            if assigned is not None:
                route = deployments.routes.get(assigned)
                if route is None:
                    self.log(f'golive: {wid} refused: it is assigned to {assigned}, which is refused')
                    return None, policy, None
                if route.spec.client_id != request.spec_ref.client_id:
                    self.log(f'golive: {wid} refused: route {assigned} is for another client than this workspace\'s')
                    return None, policy, None
                if reading.usable and reading.covers(wid, request.spec_ref.client_id) is not None:
                    self.log(f'golive: {wid} its exception is unused: the workspace is assigned to route {assigned}')
                return route.record(policy), policy, route
            if reading.usable and policy == 'test':
                return golive_routes.gateway_record('test'), policy, None
            found = reading.covers(wid, request.spec_ref.client_id)
            if found is not None:
                return golive_routes.gateway_record(policy, {
                    'label': found.label, 'reason': found.reason, 'card': found.card}), policy, None
            if reading.usable and policy == 'managed':
                return golive_routes.gateway_record('managed'), policy, None
            if not golive_routes.routed(request.audience, self._early_audience(request) if request.audience == 'internal' else None):
                return golive_routes.gateway_record(policy), policy, None
        except Exception as error:
            self.log(f'golive: {wid} the model route could not be checked ({type(error).__name__})')
        return None, policy, None

    def _refuse_route(self, request: ServeRequest, policy: str) -> None:
        """The refusal is the app's own format (`requests/refused-<rid>.json`: `{request_id, reason, at}`), which `process` then retires
        with the request to `done/`. `state/<workspace>.json` is not touched: a live agent keeps serving, and the app reads this as a note."""
        try:
            atomic_write(self.requests / f'refused-{request.request_id}.json', json.dumps({
                'request_id': request.request_id, 'reason': golive_routes.REFUSAL, 'at': utc_now()}))
        except OSError as error:
            # Not `failed` (`tick` would write it over a live agent's state) and not retired (nobody would know it was refused): the
            # request stays where it is and is refused again at the next pass.
            if request.request_id not in self._deferred:
                self._deferred.add(request.request_id)
                self.log(f'golive: {request.workspace_id} the refusal could not be written ({type(error).__name__}); will retry')
            raise _Deferred from None
        self.log(f'golive: {request.workspace_id} refused: no model route (policy {policy})')

    def _serve(self, request: ServeRequest) -> None:
        wid, config = request.workspace_id, self.config
        route, policy, direct = self._route_gate(request)
        if route is None:
            self._refuse_route(request, policy)
            return
        _unlink(self.requests / f'refused-{request.request_id}.json')   # a refusal left by a write that failed after its replace must not shadow this serve
        agent = self._agent(wid)
        previous = agent.get('serving_request_id')
        self._times = times = _StepTimes(self.clock)
        self._starting(request, agent, 'unpacking')
        version = self._folder(wid) / 'versions' / request.request_id
        # Bakery review: a version folder that is already there is a crash replay. `_prepare` replaces it, but containers the
        # crashed run started keep the old (now deleted) folder bind-mounted at /client, and an unchanged Compose file makes
        # `up` keep them; so a replay recreates them on the new folder.
        replay = version.exists()
        try:
            agent, needs, values = self._prepare(request, agent, version, route, direct)
        except Capacity as full:
            # The operator's line (what is full, and for which request); the client is told the service is full, in its own words
            self.log(f'golive: {wid} refused: the server is at capacity ({full}); request {request.request_id}')
            self._failed(request, CAPACITY_SENTENCE, agent, revert='untouched', code='capacity')
            return
        except Refused as refused:
            self._failed(request, str(refused), agent, revert='untouched')   # nothing running was changed yet
            return
        self._starting(request, agent, 'starting the agent')
        loaded = False
        try:
            code, text = self._compose(version, 'up', '-d', '--wait', '--remove-orphans',
                                       *(['--force-recreate'] if replay else []), timeout=UP_TIMEOUT_S)
            if code != 0:
                raise Refused(self._start_failure(version, text))
            stored = []
            if any(not need.relayed for need in needs):
                self._starting(request, agent, 'storing its credentials')
                stored = self._seed(agent, version, needs, values)
            values = None
            knowledge = None
            if (version / 'project' / 'knowledge').is_dir():
                self._starting(request, agent, 'loading knowledge')
                loaded = True
                knowledge = self._load_knowledge(version, agent)
            self._starting(request, agent, 'checking')
            receipt = self._read_back(request, agent, version)
            receipt['checks'] += stored
            receipt['timings'] = times.dump()     # from what ran: the receipt is written only for a Go live that went through every step
        except Exception as error:
            # Issue #80 review: any failure after `up` brings the previous version back, not only a refusal (a malformed load answer or a
            # reply that is not HTTP used to reach `tick`'s generic handler with the new containers still running), and the state says
            # what the revert did.
            if not isinstance(error, Refused):
                self.log(f'golive: {wid} failed unexpectedly: {type(error).__name__}')
            outcome = self._revert(request, agent, previous, version, reload_knowledge=loaded)
            self._failed(request, str(error) if isinstance(error, Refused) else 'the server could not finish going live; try again',
                         self._agent(wid), revert=outcome, first_chat=getattr(error, 'first_chat', None))
            return
        on_ingress = self._on_ingress(request)
        agent.update(serving=request.spec_ref.model_dump(mode='json'), serving_request_id=request.request_id,
                     upstream=self._upstream(wid) if on_ingress else None,
                     gateway_sha256=request.gateway_sha256 if on_ingress else None,
                     mcp=on_ingress and request.audience == 'customer')    # phase 2: `_rewrite_deploy` wrote `mcp: true` for exactly the customer agents; on the ingress is who can reach it
        self._save_agent(wid, agent)
        self._publish_route(wid, version)      # before the state: a reader that sees `live` finds the serving version's route
        self._write_state({**self._base_state(request, agent), 'status': 'live',
                           'knowledge': None if knowledge is None else Knowledge(**knowledge).model_dump(),
                           'receipt': receipt})
        self.log(f"golive: {wid} live in {receipt['timings']['total_seconds']} s: "
                 + ', '.join(f"{item['step']} {item['seconds']}" for item in receipt['timings']['steps']))
        self._prune(wid, keep={request.request_id, previous})

    def _prepare(self, request: ServeRequest, agent: dict, version: Path, route: golive_routes.RouteRecord | None = None,
                 direct: golive_routes.Route | None = None) -> tuple[dict, tuple[Need, ...], dict]:
        """(the agent's record, the credentials it needs, their values opened in memory) for a version written to disk."""
        config, wid = self.config, request.workspace_id
        archive = self.requests / f'{request.request_id}.zip'
        if not archive.is_file() or archive.is_symlink() or archive.stat().st_size > MAX_EXPORT_BYTES:
            raise Refused('the export of this version is missing')
        if hashlib.sha256(archive.read_bytes()).hexdigest() != request.export_sha256:
            raise Refused('the export of this version does not match its request')
        folder = self._folder(wid)
        folder.mkdir(mode=0o700, exist_ok=True)
        os.chmod(folder, 0o700)       # the agent's own folder: its env files and secrets live here
        if version.exists():
            shutil.rmtree(version)    # a crash left it half written: start the version again
        version.mkdir(parents=True)
        project = version / 'project'
        unpack(archive, project)
        exported, deploy, needs = check_project(project, request, config)
        if direct is not None:     # phase 2: every provider row from the route, before anything of this version is written
            self._route_rows(request, project, deploy, direct)
        byok_token, own_key_rows = self._byok_rows(request, project, deploy) if request.byok is not None else (None, frozenset())
        route = (route or golive_routes.RouteRecord()).model_copy(update={'models': golive_routes.agent_models(exported),
                                                                           'own_key_rows': sorted(own_key_rows)})
        atomic_write(version / 'route.json', json.dumps(route.dump()))      # This version's own route record
        if needs_sidecar(exported):
            (project / 'skills').mkdir(exist_ok=True, mode=0o755)   # the sidecar's read-only /skills: its source always exists
            os.chmod(project / 'skills', 0o755)
        self._copy_ui(version)        # P74: before anything of this version is saved or opened
        if self._times is not None:
            self._times.begin('reading the image release')
        self._same_release(project)
        if self._times is not None:
            self._times.begin('preparing the files')
        opened = self._open_credentials(request, needs)
        client, account, user = self._identity(wid, needs)
        sdir = folder / 'secrets'
        sdir.mkdir(mode=0o700, parents=True, exist_ok=True)
        team = self._team(request)
        values = self._secrets(sdir, request.audience, team=team)
        port = self._allocate_port(wid, agent.get('port'))     # Kept while no other serving agent holds it
        subnet = agent.get('subnet') or self._allocate_subnet(wid)    # P81: once per workspace, kept in its record like its port
        public_key = agent.get('public_key') or 'gl' + secrets.token_hex(12)
        own = f'http://127.0.0.1:{port}'
        origins = tuple(dict.fromkeys((own, *config.extra_origins, *request.allowed_origins)))
        # Who may attach documents: a customer agent's owner chose it; a team chat's members always may (hosts/widget_uploads.py)
        from agentogami.hosts.widget_uploads import TEAM_UPLOADS
        uploads = (request.uploads or 'off') if request.audience == 'customer' else TEAM_UPLOADS if team else 'off'
        agent = {**agent, 'port': port, 'subnet': subnet, 'public_key': public_key, 'audience': request.audience, 'account': account,
                 'team': team, 'allowed_origins': list(origins) if request.audience == 'customer' or team else [],
                 'starters': list(request.starters or ()) if request.audience == 'customer' else [],   # Written into the delivery file below
                 'uploads': uploads}
        self._save_agent(wid, agent)
        shop = any(need.purpose == 'shop' for need in needs)
        self._rewrite_deploy(project, deploy, request.audience, account, public_key, origins, user=user, shop=shop,
                             starters=request.starters or (), routed=direct is not None, team=team, own_key_rows=own_key_rows,
                             uploads=None if uploads == 'off' else uploads)
        self._env_files(folder, wid, values, client=client, web='web' in (exported.get('capabilities') or {}),
                        gateway_sha256=request.gateway_sha256 if request.audience == 'customer' or team else None)
        if direct is not None:
            atomic_write(version / ROUTE_ENV, f'{secret_variable(golive_routes.ROUTE_KEY_SECRET)}={self._route_key(wid, direct)}\n',
                         mode=0o600)
        if byok_token is not None:
            from agentogami.hosts.byok_egress import EGRESS_TOKEN_SECRET
            atomic_write(version / BYOK_ENV, f'{secret_variable(EGRESS_TOKEN_SECRET)}={byok_token}\n', mode=0o600)
        networks = sorted({item.network for item in config.reach for need in needs for host in need.hosts
                           if item.host.lower() == host.lower()} - {config.network})
        compose = self.compose_doc(wid, project, port, networks=networks, subnet=subnet, ingress=self._on_ingress(request))
        atomic_write(version / 'compose.yaml', yaml.safe_dump(compose, sort_keys=False))
        atomic_write(version / 'nginx.conf', _nginx(self._names(wid)[0]))
        return agent, needs, opened

    def _copy_ui(self, version: Path) -> None:
        """P74: the version's own copy of the operator's `ui_dist`, in `<version>/ui`, which the chat page mounts read-only.
        A bind mount of the operator's folder dies with it when a platform upgrade replaces that folder (the running chat
        page then answers nothing while the API stays up); a copy changes only when this agent is served again. Regular
        files only (a link or a special file is refused), bounded, written beside the target and renamed into place (the
        way Hermes stages a copied tree, `pm/install.py:_copy_verified_source`, then moves it in); a missing or empty
        folder is refused by name."""
        source, stage = self.config.ui_dist, version / 'ui.part'
        if not source.is_dir():
            raise Refused('the chat page files of this server (ui_dist in the deployer config) are missing; ask the operator')
        files = size = 0
        shutil.rmtree(stage, ignore_errors=True)
        try:
            for base, dirs, names in os.walk(source):
                here = stage / Path(base).relative_to(source)
                here.mkdir(parents=True, exist_ok=True)
                os.chmod(here, 0o755)
                for name in sorted((*dirs, *names)):
                    path = Path(base) / name
                    kind = stat.S_IFMT(path.lstat().st_mode)
                    if kind == stat.S_IFDIR:
                        continue                  # walked next
                    if kind != stat.S_IFREG:
                        raise Refused('the chat page files of this server (ui_dist) hold a link or a special file; ask the operator')
                    files, size = files + 1, size + path.stat().st_size
                    if files > MAX_UI_FILES or size > MAX_UI_BYTES:
                        raise Refused('the chat page files of this server (ui_dist) are larger than 25 MiB; ask the operator')
                    shutil.copyfile(path, here / name)
                    os.chmod(here / name, 0o644)
            if not files:
                raise Refused('the chat page files of this server (ui_dist) are empty; ask the operator')
            os.replace(stage, version / 'ui')
        except OSError:
            shutil.rmtree(stage, ignore_errors=True)
            raise Refused('the chat page files of this server (ui_dist) could not be copied; ask the operator') from None
        except BaseException:
            shutil.rmtree(stage, ignore_errors=True)
            raise

    def _open_credentials(self, request: ServeRequest, needs: tuple[Need, ...]) -> dict:
        """The sealed values of THIS request (design §8.1 C3, C4), opened in memory; never written anywhere. A sign-in (`relayed`)
        has none: the served agent asks the platform for each token."""
        needs = tuple(need for need in needs if not need.relayed)
        if not needs:
            return {}
        path = self.requests / f'{request.request_id}{SECRETS}'
        try:
            if path.is_symlink() or not path.is_file() or path.stat().st_size > MAX_SEALED_BYTES:
                raise Refused('the credentials of this version did not arrive with it; press Start to send them again')
            return open_sealed(path.read_bytes(), self._credential_key, request_id=request.request_id,
                               workspace_id=request.workspace_id, export_sha256=request.export_sha256,
                               expected={need.ref: need.kind for need in needs})
        except SealRefused:
            raise Refused('the credentials sent with this version do not open for it; press Start to send them '
                          'again') from None
        except OSError:
            raise Refused('the credentials of this version could not be read; press Start to send them again') from None

    def _identity(self, wid: str, needs: tuple[Need, ...]) -> tuple[str, str, str]:
        """(client id, account, staff user) of the served agent (design §8.1 C8): the owner of its kept queries and
        connector recipes (W7a; needs_of refused more than one), else the agent's own project name."""
        owners = {need.owner for need in needs if need.owner is not None}
        if not owners:
            name = self._project_name(wid)
            return name, name, 'staff'
        [owner] = owners            # needs_of refused more than one
        if not all(_IDENTITY.fullmatch(part) for part in owner):
            raise Refused('the identity a kept query was approved under cannot name a served agent here')
        return owner

    def _fast_start(self) -> bool:
        """Whether the Docker server this deployer talks to is Docker Engine 25 or later, which takes `start_interval` in a health
        check (the file then starts faster: `package.HEALTH_START_INTERVAL`). An older engine refuses a Compose file that has it, so
        a server whose version cannot be read, or is older, gets the file as it always was. The version is read through `docker`
        once per deployer; a read that failed is tried again at the next serve and never kept as an answer."""
        if self._fast_start_engine is None:
            code, text = self.docker(['version', '--format', '{{.Server.Version}}'], timeout=30)
            line = text.strip().splitlines()[-1].strip() if code == 0 and text.strip() else ''
            found = _ENGINE_VERSION.fullmatch(line)
            if found is None:
                return False
            self._fast_start_engine = int(found.group(1)) >= FAST_START_ENGINE
            self.log(f'golive: docker engine {line}: health checks '
                     + ('probe every second while a service starts' if self._fast_start_engine else 'keep their own interval'))
        return self._fast_start_engine

    def _same_release(self, project: Path) -> None:
        """Every package pins one agentogami release; the image that serves it must be that release."""
        from agentogami.hosts.package import PackageError, _pinned_release
        try:
            pinned = _pinned_release(project)
        except PackageError as refused:
            raise Refused(refused.message) from None
        found = self._image_release()
        if found != pinned:
            raise Refused(f'the agent pins agentogami {pinned}, but this server serves agentogami {found}')

    def _image_release(self) -> str:
        """The agentogami release the configured server image carries. Printing it starts a whole container, which took seconds of
        every Go live, and an image's release cannot change while its digest stays the same: it is read once per digest and kept for
        as long as this deployer runs. A new image under the same name has a new digest and is read again. A digest that cannot be read
        is no key, so the container is started as before; an answer that could not be read is never kept."""
        code, digest = self.docker(['image', 'inspect', '--format', '{{.Id}}', self.config.image])
        digest = digest.strip()
        key = digest if code == 0 and re.fullmatch(r'sha256:[0-9a-f]{64}', digest) else None
        if key is not None and key in self._releases:
            return self._releases[key]
        code, found = self.docker(['run', '--rm', '--network', 'none', '--entrypoint', 'python', self.config.image, '-c',
                                   'import agentogami; print(agentogami.__version__)'], timeout=120)
        found = found.strip().splitlines()[-1].strip() if found.strip() else ''
        if code != 0 or not re.fullmatch(r'[0-9A-Za-z.+-]{1,40}', found):
            raise Refused('the agentogami release of the server image could not be read')
        if key is not None:
            self._releases[key] = found
        return found

    def _secrets(self, sdir: Path, audience: str, *, team: bool = False) -> dict:
        """The agent's own secrets, generated once and kept across versions (a new version keeps its sessions and keys). a team
        chat has a session secret and no identity secret (the platform names its members; no client server signs one)."""
        names = ['staff_token', 'sealing_key', 'db_password'] + (
            ['widget_session', 'identity_secret'] if audience == 'customer' else ['widget_session'] if team else [])
        values = {}
        for name in names:
            path = sdir / name
            if not path.exists():
                value = ('akt-live-' + secrets.token_hex(24)) if name == 'staff_token' else secrets.token_hex(32)
                atomic_write(path, value, mode=0o600)
            values[name] = path.read_text(encoding='utf-8').strip()
        return values

    def _held_ports(self, wid: str) -> set[int]:
        """The ports other workspaces hold now. A port belongs to an agent that is serving (its record names the version it
        serves); a stopped agent, or one whose first Go live failed, gives it back, and a removed record holds nothing. Requests run
        one at a time under the deployer's lock, so the serve in progress is the only one choosing."""
        held = set()
        for other in self.config.home.iterdir():
            if other.is_dir() and other.name != wid:
                record = read_json(other / 'agent.json') or {}
                port = record.get('port')
                if isinstance(port, int) and (record.get('serving_request_id') or record.get('serving')):
                    held.add(port)
        return held

    def _allocate_port(self, wid: str, own: Any = None) -> int:
        """This workspace's port: the one its record names while no other serving agent holds it (stable across re-serves and a
        Start when it is still free), else the lowest free port of the range."""
        taken = self._held_ports(wid)
        if isinstance(own, int) and own not in taken:
            return own
        for port in range(self.config.ports[0], self.config.ports[1] + 1):
            if port not in taken and self.port_free(port):
                return port
        raise Capacity('every port this server keeps for live agents is in use')

    def _allocate_subnet(self, wid: str) -> str:
        """P81: this workspace's /27 block of `subnet_range`, the lowest that no other workspace's record holds (the way a port is
        taken: read from the records, under the one deployer's lock), so two agents never share an address and a record that goes
        gives its block back. The Go live is refused by name when every block is taken."""
        taken = []
        for other in self.config.home.iterdir():
            if other.is_dir() and other.name != wid:
                held = (read_json(other / 'agent.json') or {}).get('subnet')
                if isinstance(held, str):
                    try:
                        taken.append(ipaddress.ip_network(held))
                    except ValueError:
                        continue
        for block in ipaddress.ip_network(self.config.subnet_range).subnets(new_prefix=AGENT_BLOCK_PREFIX):
            if not any(block.overlaps(held) for held in taken):
                return str(block)
        raise Capacity(f'every address block this server keeps for live agents is in use (subnet_range {self.config.subnet_range}: '
                      f'{len(taken)} agents); ask the operator to widen it or retire an agent')

    def _rewrite_deploy(self, project: Path, deploy: dict, audience: str, account: str, public_key: str,
                        origins: tuple[str, ...], *, user: str = 'staff', shop: bool = False,
                        starters: tuple[str, ...] = (), routed: bool = False, team: bool = False,
                        own_key_rows: frozenset[str] = frozenset(), uploads: str | None = None) -> None:
        """deliver.py's rewrite: providers from the config, one staff token, the sealing key, the public widget; with a shop,
        its scopes (deliver.py:STAFF_SCOPES, WIDGET_SCOPES L25-L27) and the account and user that own its key pair."""
        env, config = self.config.env, self.config
        agent = _yaml(project / 'agent.yaml')
        for name, provider in (deploy.get('providers') or {}).items():
            # phase 2: a routed version's rows are the route's (`_route_rows`), never the gateway's; the rows `_byok_rows` wrote
            # (this request's own, never an export's) are the egress proxy's
            if not routed and name not in own_key_rows:
                provider['base_url'] = config.providers[name].base_url
        deploy['credentials'] = {'active_key_id': 'v1', 'keys': {'v1': {'secret': 'live_sealing_key'}}}
        declared = list(((agent.get('policy') or {}).get('roles') or {}).keys())
        roles = [role for role in declared if role != VISITOR_ROLE][:1] or ['client']   # staff never holds the visitor's
        deploy['identity'] = {'tokens': [{'token': {'secret': 'live_staff_token'}, 'account': account, 'user': user,
                                          'scopes': [*STAFF_SCOPES, *(SHOP_SCOPES if shop else ())], 'roles': roles,
                                          'client_staff': True}]}
        state = deploy.get('state') if isinstance(deploy.get('state'), dict) else {}
        deploy['state'] = {**state, 'postgres_dsn': {'secret': 'postgres_dsn'}}
        channels = [item for item in (deploy.get('channels') or ['authenticated_api'])
                    if item in ('authenticated_api', 'public_widget')]
        if audience == 'customer':
            if 'public_widget' not in channels:
                channels.append('public_widget')
            delivery = {'openai': True, 'openai_timeout_s': OPENAI_TIMEOUT_S, 'mcp': True, 'widget': {
                'public_key': public_key, 'allowed_origins': list(origins), 'account': account,
                'scopes': _visitor_grant(project, shop), 'roles': [VISITOR_ROLE] if VISITOR_ROLE in declared else [],
                'session_secret': {'secret': 'live_widget_session'},
                'identity_secret': {'secret': 'live_identity_secret'}}}
            title = _widget_title(project)
            if title is not None:
                delivery['widget']['title'] = title
            if starters:      # The agent's questions; none written means the page offers none
                delivery['widget']['starters'] = list(starters)
            if uploads:       # Who may attach documents (hosts/widget_uploads.py); none written means no one
                delivery['widget']['uploads'] = uploads
            purpose = _agent_purpose(project)
            if purpose is not None:
                delivery['agent_purpose'] = purpose      # phase 2: the MCP card's one line (hosts/delivery_mcp.py)
        else:
            channels = [item for item in channels if item != 'public_widget'] or ['authenticated_api']
            delivery = {'openai': True}
            if team:
                # The team chat. The members the platform names hold the staff's role and scopes without `credentials.write`
                # (`delivery.TEAM_SCOPES` caps it) and are never client staff; no identity secret, no starters, no public page.
                from agentogami.hosts.delivery import TEAM_SCOPES
                staff = deploy['identity']['tokens'][0]
                delivery['widget'] = {'public_key': public_key, 'allowed_origins': list(origins), 'account': account,
                                      'scopes': [scope for scope in staff['scopes'] if scope in TEAM_SCOPES],
                                      'roles': list(staff['roles']), 'session_secret': {'secret': 'live_widget_session'},
                                      'team': True}
                title = _widget_title(project)
                if title is not None:
                    delivery['widget']['title'] = title
                if uploads:   # The members attach documents (widget_uploads.TEAM_UPLOADS: only they hold a session here)
                    delivery['widget']['uploads'] = uploads
        deploy['channels'] = channels
        (project / 'deploy' / f'{env}.yaml').write_text(
            yaml.safe_dump(deploy, sort_keys=False, allow_unicode=True, width=10_000), encoding='utf-8')
        (project / 'deploy' / f'{env}.delivery.yaml').write_text(yaml.safe_dump(delivery, sort_keys=False), encoding='utf-8')
        if shop:     # the export leaves the owner out (client_export.render_project); the served owner is the staff identity
            path = project / 'deploy' / f'{env}.woocommerce.yaml'
            path.write_text(yaml.safe_dump({**_yaml(path), 'account': account, 'user': user}, sort_keys=False),
                            encoding='utf-8')

    def _route_rows(self, request: ServeRequest, project: Path, deploy: dict, direct: golive_routes.Route) -> None:
        """phase 2 (spec §2, test 14): every provider row of the export, rewritten from the route: its endpoint, the agent's
        own key reference (`model_route_key`, in this version's `route.env`), the anthropic wire, no `unbilled_errors_source` (it is
        anthropic's), and each model's row with the route's terms. Every model the export names (each role's main model and fallbacks,
        the embedding, the summarizer, a judge row) must be one the route maps, else the serve is refused: the client reads the roles,
        the operator reads the models by name. The route's model ids go to `deploy/<env>.route.yaml`, which the served host reads
        (`hosts/route_models.py`), so the deploy file's schema and the spec are unchanged (the contracts stay 9.1.0)."""
        env, wid = self.config.env, request.workspace_id
        agent = _yaml(project / 'agent.yaml')
        roles: dict[str, list[str]] = {}
        for role, item in (agent.get('models') or {}).items():
            if isinstance(item, dict):
                for model in (item.get('model'), *(item.get('fallback') or ())):
                    if isinstance(model, str):
                        roles.setdefault(model, []).append(str(role))
        for role, model in (deploy.get('roles') or {}).items():
            if isinstance(model, str):
                roles.setdefault(model, []).append(str(role))
        named = set(roles)
        for name, provider in (deploy.get('providers') or {}).items():
            for model in (provider.get('models') or {}):
                named.add(f'{name}:{model}')
        missing = sorted(model for model in named if model not in direct.spec.models)
        if missing:
            self.log(f'golive: {wid} route {direct.name} maps no model for: ' + _listed(missing))
            where = sorted({role for model in missing for role in roles.get(model, ['another'])})
            raise Refused(f'this agent\'s model route has no model for the role(s) {_listed(where)}; ask the operator')
        if any('embedding' in used for used in roles.values()):     # spec §9 Q3: Mantle and Foundry serve no embeddings
            self.log(f'golive: {wid} route {direct.name} refused: a direct route serves no embedding role')
            raise Refused('this agent\'s model route serves no embeddings (the embedding role); ask the operator')
        ids: dict[str, dict[str, str]] = {}
        providers = {}
        for model in sorted(named):
            name, _, key = model.partition(':')
            row = direct.spec.models[model]
            providers.setdefault(name, {'wire': 'anthropic', 'base_url': direct.base_url,
                                        'api_key': {'secret': golive_routes.ROUTE_KEY_SECRET}, 'server': 'gateway',
                                        'unbilled_errors_source': None, 'models': {}})['models'][key] = row.row()
            ids.setdefault(name, {})[key] = row.model_id
        deploy['providers'] = providers
        (project / 'deploy' / f'{env}.route.yaml').write_text(yaml.safe_dump({'models': ids}, sort_keys=True), encoding='utf-8')
        report_path = project / 'export-report.json'
        report = read_json(report_path, limit=1 << 20) or {}
        from agentogami.hosts.model_words import model_words
        report.setdefault('inventory', {})['model_route'] = {
            str(role): {'model': model_words(item.get('model')), 'kind': 'direct', 'region': direct.spec.region}
            for role, item in (agent.get('models') or {}).items() if isinstance(item, dict) and isinstance(item.get('model'), str)}
        report_path.write_text(json.dumps(report), encoding='utf-8')

    def _byok_rows(self, request: ServeRequest, project: Path, deploy: dict) -> tuple[str, frozenset[str]]:
        """An agent that runs on its owner's own provider key (`request.byok`): every provider row that serves its main role (the
        model and its fallbacks) is rewritten to the platform's egress proxy for this workspace and that provider, with the agent's
        egress token as its key reference (`byok_egress_token`, in this version's `byok.env`), zero prices (the owner's provider
        bills the owner) and the owner's model id for each of the row's models (`deploy/<env>.route.yaml`, merged with a direct
        route's ids). No row of a main-role model stays on the platform's keys, so the agent's chain has no platform link. The other
        rows (the embedding, which the knowledge index is bound to) stay the platform's, as in Studio. Returns the egress token and
        the rows rewritten; the owner's key itself never reaches the deployer or the agent."""
        byok, wid, env = request.byok, request.workspace_id, self.config.env
        route = self.config.byok_egress
        if route is None:
            self.log(f'golive: {wid} refused: it runs on its owner\'s own key and this server has no byok_egress')
            raise Refused('this agent runs on your own provider key, which this server cannot serve yet; ask the operator')
        agent = _yaml(project / 'agent.yaml')
        chat = main_rows(agent)
        providers = deploy.get('providers') if isinstance(deploy.get('providers'), dict) else {}
        if not chat or not chat <= set(providers):
            raise Refused('this agent\'s main model is not in its export; build it again')
        if chat & main_rows(agent, 'embedding'):
            self.log(f'golive: {wid} refused: its embedding shares a provider row with its main model on its owner\'s key')
            raise Refused('this agent\'s embedding model shares a provider with its chat model, which runs on your own key; '
                          'choose another embedding model and build it again')
        try:
            master = route.secret_file.read_text(encoding='utf-8').strip()
        except (OSError, UnicodeDecodeError):
            master = ''
        if not master or any(ord(char) <= 32 for char in master):
            raise Refused('the egress secret of this server (byok_egress.secret_file in the deployer config) cannot be read; '
                          'ask the operator')
        from agentogami.hosts.byok_egress import EGRESS_PATH, EGRESS_TOKEN_SECRET, egress_token
        route_file = project / 'deploy' / f'{env}.route.yaml'
        ids = (_yaml(route_file).get('models') or {}) if route_file.is_file() else {}
        for name in sorted(chat):
            row = providers[name]
            currency = 'USD'
            rows = {}
            for model, spec in (row.get('models') or {}).items():
                spec = dict(spec) if isinstance(spec, dict) else {}
                prices = spec.get('prices') if isinstance(spec.get('prices'), dict) else {}
                currency = str(prices.get('currency') or currency)
                spec['prices'] = {'currency': currency, 'input': 0, 'output': 0, 'cache_read': 0, 'cache_write': 0}
                spec['price_source'] = 'the owner\'s own provider account bills these calls'
                if byok.window is not None:
                    spec['window'] = byok.window
                if byok.max_output is not None:
                    spec['max_output'] = byok.max_output
                if spec.get('cache') == 'on':    # checked on the platform's route, not on the owner's: markers only where `auto` sends them
                    spec['cache'] = 'auto'
                spec.pop('cache_checked', None)
                rows[model] = spec
            providers[name] = {'wire': byok.wire, 'base_url': f'{route.url}{EGRESS_PATH}/{wid}/{byok.provider_id}',
                               'api_key': {'secret': EGRESS_TOKEN_SECRET}, 'server': 'gateway', 'unbilled_errors_source': None,
                               'models': rows}
            ids[name] = {model: byok.model_id for model in rows}
        deploy['providers'] = providers
        route_file.write_text(yaml.safe_dump({'models': ids}, sort_keys=True), encoding='utf-8')
        if byok.max_output is not None:
            # The rewritten rows allow the owner's output limit, so no role on them may ask for more, or the served host refuses its
            # own spec (models.<role>.max_output_tokens over the row's max_output). Each such role asks for the smaller of its
            # build's limit and the owner's, as a Studio run does (`composer.with_main_model`).
            models = agent.get('models') if isinstance(agent.get('models'), dict) else {}
            capped = False
            for role, item in models.items():
                limit = item.get('max_output_tokens') if isinstance(item, dict) else None
                if (isinstance(limit, int) and not isinstance(limit, bool) and limit > byok.max_output
                        and main_rows(agent, role) & chat):
                    item['max_output_tokens'] = byok.max_output
                    capped = True
            if capped:
                (project / 'agent.yaml').write_text(yaml.safe_dump(agent, sort_keys=False, allow_unicode=True), encoding='utf-8')
        self.log(f'golive: {wid} runs its main model on its owner\'s {byok.provider_id} key through the egress proxy')
        return egress_token(master, wid), frozenset(chat)

    def _route_key(self, wid: str, direct: golive_routes.Route) -> str:
        """The route's key from the operator's key file, read without following a link and only from a regular file nobody else may
        read; one line naming the route when it cannot be (never the path or the value)."""
        path = direct.spec.api_key_file
        key = ''
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            try:
                info = os.fstat(fd)
                if stat.S_ISREG(info.st_mode) and not info.st_mode & 0o077 and info.st_size <= 64 * 1024:
                    key = os.read(fd, 64 * 1024).decode('utf-8').strip()
            finally:
                os.close(fd)
        except (OSError, UnicodeDecodeError):
            key = ''
        if not key or any(ord(char) <= 32 or ord(char) == 127 for char in key):
            self.log(f'golive: {wid} route {direct.name} refused: its key file cannot be read')
            raise Refused('the model route key of this server cannot be read; ask the operator')
        return key

    def _web_env(self) -> dict[str, str]:
        """The platform's WaterCrawl key, address and search price for one served agent's own `app.env`. They come
        from this deployer's config and key file, never from an export (an export's own web section is refused), and never
        into a state, a request, a compose file or a command line. A key file that cannot be read refuses the Go live by name."""
        route = self.config.web
        if route is None:
            return {}
        try:
            key = route.api_key_file.read_text(encoding='utf-8').strip()
        except (OSError, UnicodeDecodeError):
            key = ''
        if not key or any(ord(char) <= 32 for char in key):
            raise Refused('the web search key of this server (web.api_key_file in the deployer config) cannot be read; ask the operator')
        env = {secret_variable('WATERCRAWL_API_KEY'): key, 'AGENTOGAMI_WEB_SEARCH_COST_MICRO': str(route.search_cost_micro)}
        if route.base_url:
            env[secret_variable('WATERCRAWL_BASE_URL')] = route.base_url
        return env

    def _env_files(self, folder: Path, wid: str, values: dict, *, client: str | None = None, web: bool = False,
                   gateway_sha256: str | None = None) -> None:
        dsn = f"postgresql+psycopg://agentogami:{values['db_password']}@{self._names(wid)[1]}:5432/agentogami"
        env = {'AGENTOGAMI_DATABASE_URL': dsn, secret_variable('postgres_dsn'): dsn,
               'AGENTOGAMI_CLIENT_ID': client or self._project_name(wid), 'AGENTOGAMI_CLIENT_ROOT': '/client',
               'AGENTOGAMI_ENV': self.config.env, 'AGENTOGAMI_BIND': '0.0.0.0', 'AGENTOGAMI_PORT': str(APP_PORT),
               'AGENTOGAMI_ARTIFACTS_DIR': '/data/artifacts', 'AGENTOGAMI_TRUST_PROXY': '1',
               secret_variable('live_staff_token'): values['staff_token'],
               secret_variable('live_sealing_key'): values['sealing_key']}
        if gateway_sha256 is not None:    # The sha256 of this agent's gateway secret, never the secret (hosts/developer_gateway.py)
            env['AGENTOGAMI_DEVELOPER_GATEWAY_SHA256'] = gateway_sha256
        if 'widget_session' in values:
            env[secret_variable('live_widget_session')] = values['widget_session']
        if 'identity_secret' in values:
            env[secret_variable('live_identity_secret')] = values['identity_secret']
        atomic_write(folder / 'app.env', ''.join(f'{key}={value}\n' for key, value in env.items()), mode=0o600)
        # The platform's WaterCrawl key lives in its own file, read by the app service alone (the migrate step copies the
        # app's settings, and it has no use for a search key). A later version without web removes a stale file.
        web_env = self._web_env() if web else {}
        if web_env:
            atomic_write(folder / WEB_ENV, ''.join(f'{key}={value}\n' for key, value in web_env.items()), mode=0o600)
        else:
            (folder / WEB_ENV).unlink(missing_ok=True)
        atomic_write(folder / 'db.env', f"POSTGRES_PASSWORD={values['db_password']}\n", mode=0o600)

    def compose_doc(self, wid: str, project: Path, port: int, *, networks: Sequence[str] = (), subnet: str | None = None,
                    ingress: bool = False) -> dict:
        """package.py's hardened services with a migrate step; the ONE published port is the chat page, on 127.0.0.1."""
        from agentogami.hosts.package import _compose
        config, folder = self.config, self._folder(wid)
        doc = _compose(self._project_name(wid), config.image, fast_start=self._fast_start())
        name, db = self._names(wid)
        doc['services'] = {(name if key == 'app' else key): value for key, value in doc['services'].items()}
        app = doc['services'][name]
        app.pop('build', None)
        # phase 2: a routed version (its project has `deploy/<env>.route.yaml`) gets its own `route.env` and never the shared
        # provider file or the gateway's network, so it cannot reach the gateway with a key
        # An agent on its owner's own key has the route file for its chat rows' model ids too, and its own `byok.env` (the egress
        # token); its other rows stay the platform's, so it keeps the shared provider file and the gateway's network unless it is
        # also on a direct route.
        byok = (project.parent / BYOK_ENV).is_file()
        routed = (project / 'deploy' / f'{config.env}.route.yaml').is_file() and (
            not byok or (project.parent / ROUTE_ENV).is_file())
        shared = [str(project.parent / ROUTE_ENV)] if routed else [str(config.provider_env_file)] if config.provider_env_file else []
        if byok:
            shared.append(str(project.parent / BYOK_ENV))
        env_files = [str(folder / 'app.env'), *shared]
        app_files = [env_files[0], *([str(folder / WEB_ENV)] if (folder / WEB_ENV).is_file() else []), *env_files[1:]]
        if subnet is not None:    # P81: this agent's two networks get a fixed /28 each of its own block, not two default-sized pools
            edge, backend = list(ipaddress.ip_network(subnet).subnets(new_prefix=NETWORK_PREFIX))[:2]
            doc['networks']['edge'] = {**doc['networks']['edge'], 'ipam': {'config': [{'subnet': str(edge)}]}}
            doc['networks']['backend'] = {**doc['networks']['backend'], 'ipam': {'config': [{'subnet': str(backend)}]}}
        # item C: a served agent is on OUR platform, so a connected MCP server is reached on public addresses only. Compose's
        # `environment` wins over `env_file`, so no key of the operator's provider file can turn the private-network flag on.
        app.update(pull_policy='never', env_file=app_files, working_dir='/client',
                   environment={**(app.get('environment') or {}), 'AGENTOGAMI_MCP_ALLOW_PRIVATE_NETWORK': '0'},
                   command=['python', '-m', 'agentogami.hosts'],
                   volumes=['data:/data', f'{project}:/client:ro'],
                   depends_on={'postgres': {'condition': 'service_healthy'},
                               'migrate': {'condition': 'service_completed_successfully'}})
        if config.network and not routed:
            app['networks'] = [*app['networks'], 'gateway']
            doc['networks']['gateway'] = {'external': True, 'name': config.network}
        for index, network in enumerate(networks, 1):   # design §8.1 C9: only the operator's networks of the hosts it needs
            app['networks'] = [*app['networks'], f'reach{index}']
            doc['networks'][f'reach{index}'] = {'external': True, 'name': network}
        migrate = {key: value for key, value in app.items() if key not in ('healthcheck', 'depends_on', 'restart')}
        migrate.update(env_file=env_files, command=['sh', '-c', f'agentogami migrate --env {config.env} && agentogami migrate --contract --env {config.env}'],
                       restart='no', depends_on={'postgres': {'condition': 'service_healthy'}},
                       networks=['backend'])      # P27: the database only; never an operator network
        doc['services']['migrate'] = migrate
        if needs_sidecar(_yaml(project / 'agent.yaml')):   # S2 / after migrate is copied from the app: it needs no sandbox
            add_sidecar(doc, name, config.sandbox_image, skills=f'{project}/skills',
                        limits=config.sandbox_limits or DEFAULT_LIMITS)
        postgres = doc['services']['postgres']
        postgres.update(pull_policy='never', env_file=[str(folder / 'db.env')],
                        networks={'backend': {'aliases': [db]}})
        ui = doc['services']['ui']
        ui.update(depends_on={name: {'condition': 'service_healthy'}})
        if ingress:   # ONLY the chat-page container joins the platform's ingress network, under an alias of this agent's own
            ui['networks'] = {'edge': {}, 'ingress': {'aliases': [self._ui_name(wid)]}}
            doc['networks']['ingress'] = {'external': True, 'name': config.ingress_network}
        ui.update(pull_policy='never', ports=[f'127.0.0.1:{port}:{UI_PORT}'],
                  volumes=[f'{project.parent / "ui"}:/usr/share/nginx/html:ro',      # P74: this version's own copy (`_copy_ui`)
                           f'{project.parent / "nginx.conf"}:/etc/nginx/conf.d/default.conf:ro'])
        limits = config.limits
        if limits is not None:     # DevOps 2026-11-05: the operator's ceilings (AgentLimits); the migrate step runs as the app does
            for service, chosen in ((app, limits.app), (migrate, limits.app), (postgres, limits.db), (ui, limits.ui)):
                if chosen is not None:
                    service.update(chosen.compose())
        return doc

    def _seed(self, agent: dict, version: Path, needs: tuple[Need, ...], values: dict) -> list[str]:
        """Store each credential in the served agent's own vault through its staff API, then test it there (design §8.1
        C6, C7; deliver.py:seed_credentials L144). A value is only ever in a request body to 127.0.0.1, never logged. A sign-in
        (`relayed`) is not stored there: the served agent asks the platform for each token."""
        needs = tuple(need for need in needs if not need.relayed)
        base = f"http://127.0.0.1:{agent['port']}"
        token = (self._folder(version.parent.parent.name) / 'secrets' / 'staff_token').read_text(encoding='utf-8').strip()
        auth = {'Authorization': 'Bearer ' + token}
        status, listing = self.http('GET', base + '/api/credentials', headers=auth)
        rows = listing.get('credentials') if isinstance(listing, dict) else None
        if status != 200 or not isinstance(rows, list):
            raise Refused(f'the agent\'s credential store did not answer ({status})')
        current = {row.get('ref'): row for row in rows if isinstance(row, dict)}
        revisions, restart = {}, False
        for need in needs:
            row = current.get(need.ref)
            have = row.get('revision') if row is not None else None
            if have is not None and type(have) is not int:
                raise Refused(f'the agent\'s credential store answered oddly for {need.ref}')
            if need.revision is None:
                writes = 1
            elif have is None:
                writes = need.revision + 1
            elif have > need.revision:
                raise Refused(f'the served agent already holds a newer {need.label[4:]} than this version was built with; '
                              'build the agent again')
            else:
                writes = need.revision - have
                if writes == 0 and (row.get('kind') != need.kind or row.get('destination') != need.destination):
                    raise Refused(f'the served agent holds {need.label[4:]} for another destination; build the agent again')
            if writes > MAX_REVISION_WRITES:
                raise Refused(f'{need.label} has been changed too many times to be stored here')
            for _ in range(writes):
                status, _ = self.http('PUT', f'{base}/api/credentials/{need.ref}', headers=auth, body={
                    'value': values[need.ref], 'kind': need.kind, 'expected_revision': have,
                    'destination': need.destination})
                if status != 204:
                    raise Refused(f'the agent did not store {need.label[4:]} ({status})')
                have = 0 if have is None else have + 1
            if writes and need.purpose == 'shop' and row is not None:
                restart = True     # its WooCommerce host pinned the earlier revision at start; a connector reads per call
            revisions[need.ref] = have
        marks = [need for need in needs if need.free_sql]
        if marks:
            # A free-SQL access rereads "this database belongs only to this client" at each call, from the served
            # agent's own copy of the login. Go live checked the owner's mark on the platform (seal_credentials); the deployer
            # carries it to that copy, at the exact revision it stored, through the agent's staff API like the value itself.
            status, listing = self.http('GET', base + '/api/credentials', headers=auth)
            rows = {row.get('ref'): row for row in (listing.get('credentials') if isinstance(listing, dict) else None) or ()
                    if isinstance(row, dict)}
            for need in marks:
                row = rows.get(need.ref) or {}
                if row.get('dedicated') is True:
                    continue
                mark = row.get('dedicated_mark')
                status, _ = self.http('POST', f'{base}/api/credentials/{need.ref}/dedicated', headers=auth, body={
                    'dedicated': True, 'expected_revision': revisions[need.ref],
                    'expected_mark': mark if type(mark) is int else 0})
                if status != 204:
                    raise Refused(f'the agent did not mark {need.label[4:]} as belonging only to this client ({status})')
        if restart:
            for args in (('restart', 'app'), ('up', '-d', '--wait', '--no-recreate', '--remove-orphans')):
                code, text = self._compose(version, *args, timeout=UP_TIMEOUT_S)
                if code != 0:
                    raise Refused('the agent did not restart with its new credentials: ' + _tail(text))
        for need in needs:
            if not need.test:
                continue
            status, result = self.http('POST', f'{base}/api/credentials/{need.ref}/test'
                                               f'?expected_revision={revisions[need.ref]}'
                                               + ('&free_sql=true' if need.free_sql else ''), headers=auth)
            if status != 200 or not isinstance(result, dict) or result.get('ok') is not True:
                error = result.get('error') if isinstance(result, dict) else None
                error = error if isinstance(error, str) and _ERROR.fullmatch(error) else str(status)
                raise Refused(f'{need.label} did not pass its test on the served agent ({error})')
        return ['credentials stored and tested: ' + ', '.join(need.ref for need in needs)] + (
            ['marked as belonging only to this client: ' + ', '.join(need.ref for need in marks)] if marks else [])

    def _load_knowledge(self, version: Path, agent: dict) -> dict:
        code, text = self._compose(version, 'run', '--rm', '--no-deps', '-T', 'app', 'agentogami', 'knowledge', 'load',
                                   '--env', self.config.env, '--tenant', agent['account'], '--json')
        if code != 0:
            raise Refused('the knowledge could not be loaded: ' + _tail(text))
        found = _last_json(text)
        loaded = (found or {}).get('indexes') if isinstance(found, dict) else None
        if not isinstance(loaded, list):
            raise Refused('the knowledge load did not say what it loaded')
        try:
            return {'indexes': len(loaded), 'chunks': sum(int(item.get('embedded', item.get('chunks', 0)))
                                                           for item in loaded if isinstance(item, dict))}
        except (TypeError, ValueError):
            raise Refused('the knowledge load did not say what it loaded') from None

    def _read_back(self, request: ServeRequest, agent: dict, version: Path) -> dict:
        """Health, digest, the page, the API and the widget, read back before anything says live."""
        code, container = self._compose(version, 'ps', '-q', 'app')
        container = container.strip().splitlines()[-1] if container.strip() else ''
        if code != 0 or not re.fullmatch(r'[0-9a-f]{12,64}', container):
            raise Refused('the agent container was not found')
        code, health = self.docker(['inspect', '--format', '{{.State.Health.Status}}', container])
        if code != 0 or health.strip() != 'healthy':
            raise Refused(f'the agent is {health.strip() or "not answering"}, not healthy')
        code, digest = self.docker(['image', 'inspect', '--format', '{{.Id}}', self.config.image])
        digest = digest.strip()
        if code != 0 or not re.fullmatch(r'sha256:[0-9a-f]{64}', digest):
            raise Refused('the agent image digest could not be read back')
        code, running = self.docker(['inspect', '--format', '{{.Image}}', container])
        if code != 0 or running.strip() != digest:
            raise Refused('the running agent is not the configured image')
        base = f"http://127.0.0.1:{agent['port']}"
        status, body = self.http('GET', base + '/api/healthz')
        if status != 200 or not isinstance(body, dict) or body.get('status') != 'ok':
            raise Refused(f'the agent health check answered {status} through the chat page')
        checks = ['container healthy', 'image digest matches', 'health ok through the chat page']
        if request.audience == 'customer':
            status, page = self.http('GET', base + '/chat')
            if status != 200 or '<html' not in str(page).lower():
                raise Refused(f'the chat page answered {status}')
            status, widget = self.http('GET', base + '/widget/v1/config', headers={'Origin': base})
            if status != 200 or not isinstance(widget, dict) or widget.get('public_key') != agent['public_key']:
                raise Refused('the chat widget does not answer with this agent\'s public key')
            checks += ['chat page loads', 'widget answers with its public key']
            if agent.get('starters'):    # A page that does not show the person's questions (an older image) is not live with them
                if widget.get('starters') != list(agent['starters']):
                    raise Refused('the chat widget does not offer the starter questions that were set')
                checks.append('widget offers the starter questions')
            if (agent.get('uploads') or 'off') != 'off':    # Files were turned on: an image that does not take them is not live
                if (widget.get('files') or {}).get('who') != agent['uploads']:
                    raise Refused('the chat widget does not take the files that were turned on')
                checks.append('widget takes files as chosen')
        elif agent.get('team'):
            # The team chat's channel answers with this agent's key (its sessions need the platform's secret, which is not here)
            status, widget = self.http('GET', base + '/widget/v1/config', headers={'Origin': base})
            if status != 200 or not isinstance(widget, dict) or widget.get('public_key') != agent['public_key']:
                raise Refused('the team chat does not answer with this agent\'s key')
            checks.append('team chat answers with its key')
            if (agent.get('uploads') or 'off') != 'off':
                # Nobody chose files here, so an image whose team chat takes none (an older one) is never refused for it: the agent
                # goes live as it is, and its record says what it really does (the live view then promises nothing)
                if (widget.get('files') or {}).get('who') == agent['uploads']:
                    checks.append('team chat takes its members\' documents')
                else:
                    agent['uploads'] = 'off'
                    checks.append('team chat takes no documents on this image')
        smoke = 'no model call (smoke_chat is off)'
        if self.config.smoke_chat:
            kept: dict = {}
            ok, smoke = self._smoke(base, agent, request.audience, request.workspace_id, facts=kept)
            if not ok:
                raise Refused('the first chat failed: ' + smoke, first_chat=kept or None)
            checks.append('a first chat completed')
        return {'schema': 1, 'status': 'smoke_passed', 'client': request.spec_ref.name,
                'environment': self.config.env, 'image': {'ref': self.config.image, 'digest': digest, 'base': self.config.image},
                'health': {'service': 'app', 'status': 'healthy'},
                'steps': {'built': True, 'booted': True, 'smoke_passed': True}, 'smoke': smoke,
                'checks': checks, 'provider': self.config.provider_label,
                'note': 'Served on this server by the Go live deployer.', 'created_at': utc_now()}

    def _smoke(self, base: str, agent: dict, audience: str, wid: str, facts: dict | None = None) -> tuple[bool, str]:
        """(ok, one line). An internal agent's chat runs as its staff, whose token also reads the failed run's events ((B):
        `facts` gets its id, error class and reason); a customer agent's runs as a widget visitor, whose API says only that it failed."""
        if audience != 'customer':
            from agentogami.hosts import package
            return package.smoke_chat(base, (self._folder(wid) / 'secrets' / 'staff_token').read_text().strip(), wait_s=SMOKE_WAIT_S,
                                      facts=facts)
        status, session = self.http('POST', base + '/widget/v1/session', headers={'Origin': base},
                                    body={'public_key': agent['public_key']})
        if status != 201 or not isinstance(session, dict) or 'token' not in session:
            return False, f'the widget session answered {status}'
        # The visitor's session route answers, but the chat itself runs under a check session minted
        # with the agent's own widget secret, which the agent names apart: no list or number of its visitors' conversations counts it
        from agentogami.hosts.delivery_widget import check_token
        secret = (self._folder(wid) / 'secrets' / 'widget_session').read_text(encoding='utf-8')
        auth = {'Origin': base, 'Authorization': 'Bearer ' + check_token(secret, agent['public_key'], base, now=time.time())}
        status, started = self.http('POST', base + '/widget/v1/messages', headers=auth,
                                    body={'input': 'Hello', 'request_key': 'golive-smoke-' + secrets.token_hex(6)})
        if status != 202 or not isinstance(started, dict) or 'run_id' not in started:
            return False, f'the first message answered {status}'
        deadline = time.monotonic() + SMOKE_WAIT_S
        while time.monotonic() < deadline:
            status, result = self.http('GET', base + f"/widget/v1/runs/{started['run_id']}", headers=auth)
            state = result.get('state') if isinstance(result, dict) else None
            if state == 'done':
                return True, 'a first chat through the widget completed'
            if state == 'failed':
                return False, 'the run ended failed'    # Issue #124: a fixed sentence; the widget says nothing more, and a provider's words never reach Studio
            time.sleep(1)
        return False, f'the first chat did not finish in {SMOKE_WAIT_S:.0f} s'

    def _revert(self, request, agent, previous, version, *, reload_knowledge) -> str:
        """A failed version never serves: the previous one comes back (with its own knowledge), or nothing stays up. Returns what happened
        (`ServeState.revert`): `restored`, `mixed` (back, but its knowledge could not be reloaded after the failed load began) or `down`."""
        wid = request.workspace_id
        old = self._folder(wid) / 'versions' / previous if previous else None
        if old is not None and previous != request.request_id and (old / 'compose.yaml').exists():
            self._use_current_image(wid, agent, old)
            code, text = self._compose(old, 'up', '-d', '--wait', '--remove-orphans', timeout=UP_TIMEOUT_S)
            if code != 0:
                self.log(f'golive: {wid} the previous version did not come back: {_tail(text)}')   # Issue #124: it used to be discarded
            else:
                self._publish_route(wid, old)     # The record is always the SERVING version's
                if not reload_knowledge:
                    return 'restored'        # the failed version never began loading: the index was not touched
                if (old / 'project' / 'knowledge').is_dir():
                    try:
                        self._load_knowledge(old, agent)
                        return 'restored'
                    except Exception as error:     # never an exception out of a revert: the previous version is up either way
                        self.log(f'golive: {wid} previous version is back but its knowledge reload failed ({type(error).__name__})')
                return 'mixed'
        self._compose(version, 'down', '--remove-orphans')
        agent = self._agent(wid)
        agent.update(serving=None, serving_request_id=None, upstream=None, gateway_sha256=None, mcp=False)
        self._save_agent(wid, agent)
        _unlink(self._route_path(wid))         # Nothing serves, so no route is claimed
        return 'down'

    def _route_path(self, wid: str) -> Path:
        return self.state_dir / f'{wid}.route.json'

    def _publish_route(self, wid: str, version: Path) -> None:
        """(spec §3, I2): `state/<workspace>.route.json` is a copy of the route record of the version that serves now. A version served
        by an earlier deployer has none, and then nothing is claimed: the published record goes."""
        record = version / 'route.json'
        if _regular(record):
            atomic_write(self._route_path(wid), record.read_bytes())
        else:
            _unlink(self._route_path(wid))

    def _use_current_image(self, wid: str, agent: dict, old: Path) -> None:
        """Issue #124 ((5)): "the previous version" is its CONTENT, served on the configured image. The failed version's
        `migrate` may have moved the agent's one database forward (forward-only), and an older image's `migrate` refuses that
        schema, so the previous Compose file, which pins the older image, could never come back. When it names another image,
        `compose.yaml` of the old folder is rendered again by `compose_doc`:

        - kept from the old version: its project (`project/`, so its agent files, knowledge and delivery file as the forward serve
          rewrote them), its own `ui/` copy and `nginx.conf` (neither is touched), the names of its operator networks (`reach1..n`),
          whether its chat page joined the ingress network (and only while the operator still configures one), the agent's port and
          subnet from its record, and the app's `env_file` list as the old file had it (so the previous version neither gains nor
          loses `web.env`, because of the failed version; a `web.env` the failed version removed is written again from the
          operator's key);
        - from the current `compose_doc` and config: the image, the hardening, the mounts, the networks' layout, the sandbox
          sidecar, the operator's limits and the provider settings.

        The forward serve's release check holds too (`_same_release`). When the re-render cannot be made (that check refuses,
        or the old file is not one this deployer wrote), the reason is logged by name and the old file is left untouched: it runs
        exactly as before this fix, the old image with the pin accepted at its own serve, and the revert is `down` only if that
        `up` fails as well."""
        try:
            doc = yaml.safe_load((old / 'compose.yaml').read_text(encoding='utf-8'))
            name, folder = self._names(wid)[0], self._folder(wid)
            old_app = doc['services'][name]
            if old_app['image'] == self.config.image:
                return
            self._same_release(old / 'project')
            networks = [doc['networks'][f'reach{index}']['name'] for index in range(1, len(doc['networks']) + 1)
                        if f'reach{index}' in doc['networks']]
            kept = [str(item) for item in old_app['env_file']]
            if str(folder / WEB_ENV) in kept and not (folder / WEB_ENV).is_file():     # the failed version had no web and removed it
                web_env = self._web_env()
                if not web_env:
                    raise Refused('the web search key of this server is no longer configured')
                atomic_write(folder / WEB_ENV, ''.join(f'{key}={value}\n' for key, value in web_env.items()), mode=0o600)
            rendered = self.compose_doc(wid, old / 'project', agent['port'], networks=networks, subnet=agent.get('subnet'),
                                        ingress='ingress' in doc['networks'] and bool(self.config.ingress_network))
            rendered['services'][name]['env_file'] = kept
            atomic_write(old / 'compose.yaml', yaml.safe_dump(rendered, sort_keys=False))
        except Exception as error:     # never an exception out of a revert: the old file runs as it was
            self.log(f'golive: {wid} the previous version cannot be rendered for the configured image, so it starts as it was: '
                     f'{error if isinstance(error, Refused) else type(error).__name__}')

    def _prune(self, wid: str, keep: set) -> None:
        versions = self._folder(wid) / 'versions'
        for folder in versions.iterdir() if versions.is_dir() else ():
            if folder.name not in keep:
                shutil.rmtree(folder, ignore_errors=True)


def _nginx(app: str) -> str:
    """package.py's nginx, proxying to the agent's own project-unique app service (P27)."""
    from agentogami.hosts.package import _nginx as package_nginx
    text = package_nginx()
    if 'proxy_pass http://app:' not in text:
        raise Refused('the chat page template changed; the deployer cannot point it at the agent')
    return text.replace('proxy_pass http://app:', f'proxy_pass http://{app}:')


def _visitor_grant(project: Path, shop: bool) -> list[str]:
    """What a public-widget visitor is granted (the host's record; the spec's `visitor` role still narrows it):
    the export's `visitor_scopes`, within what a widget may ever grant (`delivery.WIDGET_SCOPES`), and never `tools.read`,
    which only reads scoped to the whole account (a kept query) need, not the visitor's own. An export made before keeps the earlier grant, still without `tools.read`."""
    from agentogami.hosts.delivery import WIDGET_SCOPES as GRANTABLE
    listed = ((read_json(project / 'export-report.json', limit=1 << 20) or {}).get('inventory') or {}).get('visitor_scopes')
    if isinstance(listed, list):
        grant = {str(scope) for scope in listed} & GRANTABLE
    else:
        grant = {*WIDGET_SCOPES, *(SHOP_SCOPES if shop else ())}
    return sorted(grant - {'tools.read'})


WIDGET_TITLE_CHARS = 80   # delivery.WidgetConfig.title's bound


def _widget_title(project: Path) -> str | None:
    """Bakery run 2 (f6, N1): the chat page shows the name the person gave the agent (`export-report.json` inventory
    `agent_display_name`), not the spec name. One line, at most WIDGET_TITLE_CHARS, cut at a word; None without one."""
    name = ((read_json(project / 'export-report.json', limit=1 << 20) or {}).get('inventory') or {}).get('agent_display_name')
    text = ' '.join(''.join(char if char.isprintable() else ' ' for char in name).split()) if isinstance(name, str) else ''
    if len(text) > WIDGET_TITLE_CHARS:
        cut = text[:WIDGET_TITLE_CHARS + 1]
        text = cut.rsplit(' ', 1)[0] if ' ' in cut else cut[:WIDGET_TITLE_CHARS]
        text = text.rstrip(' ,;:-\u2013\u2014\u060c\u061b')
    return text or None


AGENT_PURPOSE_CHARS = 280   # delivery.DeliveryConfig.agent_purpose's bound (NET-NEW, REFERENCE-PARAMETERS "Developer platform")


def _agent_purpose(project: Path) -> str | None:
    """phase 2: the one line the agent's MCP card (`agent://card`) tells about what it is for: the export report's inventory
    `agent_purpose` when it has one (the export does not write it yet: an agent without it has a card without a purpose). One line of
    printable text, cut at a word to AGENT_PURPOSE_CHARS; None without one."""
    value = ((read_json(project / 'export-report.json', limit=1 << 20) or {}).get('inventory') or {}).get('agent_purpose')
    text = ' '.join(''.join(char if char.isprintable() else ' ' for char in value).split()) if isinstance(value, str) else ''
    if len(text) > AGENT_PURPOSE_CHARS:
        cut = text[:AGENT_PURPOSE_CHARS + 1]
        text = cut.rsplit(' ', 1)[0] if ' ' in cut else cut[:AGENT_PURPOSE_CHARS]
        text = text.rstrip(' ,;:-\u2013\u2014\u060c\u061b')
    return text or None


def _unlink(path: Path) -> None:
    try:
        path.unlink()
    except FileNotFoundError:
        pass


def _tail(text: str) -> str:
    """The last line of a docker message, without anything that looks like an assignment of a value."""
    lines = [line.strip() for line in (text or '').splitlines() if line.strip()]
    last = lines[-1] if lines else 'no message'
    return re.sub(r'([A-Z][A-Z0-9_]{2,})=\S+', r'\1=…', last)[:1000]   # P58: it is the reason the client reads


def _last_json(text: str) -> Any:
    for line in reversed((text or '').splitlines()):
        line = line.strip()
        if line.startswith('{'):
            try:
                return json.loads(line)
            except ValueError:
                continue
    try:
        start = text.index('{')
        return json.loads(text[start:])
    except (ValueError, AttributeError):
        return None


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog='python -m agentogami.hosts.golive_deployer',
                                     description='Serve the agents a person put live in Studio.')
    parser.add_argument('--config', type=Path, required=True)
    parser.add_argument('--once', action='store_true', help='process the queue once and exit')
    args = parser.parse_args(argv)
    try:
        config = load_config(args.config)
    except LimitsRefused as error:
        print(f'golive deployer: the config is refused: {error}', file=sys.stderr)
        return 2
    except ValidationError as error:
        # each refused key and why, never the value it held (pydantic's own messages name no input)
        found = '; '.join(f"{'.'.join(str(part) for part in item['loc'])}: {item['msg']}"
                          for item in error.errors(include_url=False, include_input=False, include_context=False))
        print(f'golive deployer: the config is refused: {found}', file=sys.stderr)
        return 2
    except (OSError, ValueError) as error:
        print(f'golive deployer: the config is refused: {type(error).__name__}', file=sys.stderr)
        return 2
    routes_file = Path(args.config).absolute().parent / golive_routes.ROUTES_FILE    # Beside the config
    if golive_routes.read_routes(routes_file, config.env).forbidden:
        print(f'golive deployer: {golive_routes.ROUTES_FILE} is refused: {golive_routes.FORBIDDEN}', file=sys.stderr)
        return 2
    # phase 2: `golive.deployments.yaml` is read beside it (Deployer's default for a routes file)
    Deployer(config, routes_file=routes_file).run(once=args.once)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
