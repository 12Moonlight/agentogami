"""The production kernel wiring: `open_kernel(host, client)` (work item 02.42 part 1; runtime-hosts.md section 4
"Ports injected by bootstrap"; design section 4.3 L311-319, section 4.4 L328-331, section 7.1, section 9.1;
the stage-2 integration review's C2-C10 and C13; rules 1 and 4).

`async with open_kernel(host, client) as kernel:` builds, once per process and on the ports `bootstrap` built,
the kernel the host serves, and yields it as a `Kernel` record. It works in this order, every step that holds
something registered for release on one `AsyncExitStack` the moment it is built:

1. **The HTTP client.** The one `httpx.AsyncClient` every provider client sends through, so they share one
   pool and are closed at the stop. `http_client=None` makes one, with the pool limits (1000 connections, 100
   kept alive) and the redirect following the SDKs' own clients have, and httpx's default timeout object, which
   the provider SDKs replace with their own (`Timeout(600, connect=5)`; `gateway/build.py:_provider_model`);
   a client given by the caller (the census transport of a test, or 02.01's reference kernel) is the caller's
   to close, and is left open. It is the one swap between a host and a test.
2. **One clock**, the wall clock unless given, for the budget, the composer (dispatch's kernel capability) and
   runtime: the lease runtime writes, the lease and deadline budget's `admit` checks, the day of a period row
   and the reason dispatch gives for a run out of time are read on the same time.
3. **The run limits.** `load_profile(spec.profile).run_limits(spec)`, and `Limits` from them with `spend` the
   budget's `per_run` in micro-units of its `currency` (`validate` refuses a spec without either, in
   every environment, so no default is invented here).
4. **The fence.** Budget's `fence` port is runtime's `fence`, looked up when budget calls it: a closure over the
   runtime made in step 10 breaks the construction cycle (budget, then compose, then runtime), as
   `tests/kernel/runtime/execute_harness.py:Rig.wired` does.
5. **The budget**, with the events' `emit`, the fence, the clock and the period allowances
   (`compose.period_allowances`: the spec's deployment day, the deploy file's principal day).
6. **The tools and the ceiling.** The spec's `ToolSpec`s (`compose.collect_bindings`) and the kernel's own
   `read_artifact` (04.37: compose serves it to every composition given the artifact store, which a host always
   passes), and the ceiling port built from the same parts as the root scope: every tool, the limits, depth 0 and
   the deadline counted from the clock's now.
7. **The composer**, with the host's secret resolver (`Host.secrets`), the ceiling, the HTTP client, the
   artifact store with the fence (the spill, 02.75, and the before-call audit, 02.73), the clock and the
   capability catalog (`agentogami.capabilities.catalog.CATALOG`, 04.01: the kernel cannot import capabilities,
   so the host hands compose their catalog, as it does `validate`). Then
   `register` writes the spec's snapshot and its policy revision; a database with no tables fails here, as
   `DatabaseNotMigrated`. One assemble checks the agent the runs will get: its provider keys resolve now (an
   unresolvable one stops the start, not the first run) and its kernel capability's spill is set.
8. **The root scope**, `policy.root.RootScopeBinding(spec.policy, tools, limits, deadline_s)`, after `register`:
   it fails closed on a policy with no revision.
9. **The deltas and the cursor stream**, one `DeltaChannel` and one `EventStream` on the host's units, which the
   SSE route (02.43) merges (spec 03 gives the stream its `open_operations`).
10. **The runtime**, with dispatch's real `PendingActions` and a boot sweep of changed tool versions (03.08).
11. **The outbox relay** (02.23), a task on the host's loop with `LogExporter` on `agentogami.events`, for as
    long as the block is open. It holds up to two connections of the pool (its advisory lock's and a unit's),
    and is stopped (its `stop` set, its task cancelled and awaited, even when the stopping task is itself
    cancelled meanwhile) before the engine is disposed.
12. **Release**: on exit, and on a start that fails part-way, everything built is released in reverse order:
    the relay stopped, the HTTP client closed (when this made it), no task left.

Before any of it, `open_kernel` refuses a spec `validate` refuses, with the whole report. A renewal not
shorter than the lease is refused earlier, by `HostSettings` itself (02.41 review F8), however the record is built.

`kernel_factory(client)` is the host's factory: `kernel_factory(client)(host)` is `open_kernel(host, client)`,
the `KernelFactory` shape that `__main__.serve` enters inside `bootstrap` (02.41's worker and scanner run on
`kernel.runtime`).

Pattern from hermes-agent@0a374d167 gateway/run.py:GatewayRunner.__init__ (L3472-3511: the runner builds its
stores, caches and registries once, at construction, before any message is served) and
gateway/platforms/api_server.py:connect and disconnect (L4479-4603: the server's background work is started
when it connects and stopped when it disconnects) (L38-134:
start the pollers after the startup checks, and on the way out stop each, the background runs drained, before
the database goes) and backend/app/observability/gauge_refresher.py:stop (L201-211: cancel the task and await
its exit), with changes: every step is registered on one exit stack as it is built, so a failed start releases
what was built (neither reference guards its start); the relay is stopped with an `asyncio.wait`, which never
swallows the cancel of the task that stops it; and the composition (budget, compose, runtime) follows
`Rig.wired`'s cycle break.
"""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import AsyncIterator, Callable
from contextlib import AbstractAsyncContextManager, AsyncExitStack, asynccontextmanager
from dataclasses import dataclass
from functools import partial
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx
from sqlalchemy import exc as sa_exc, text

from agentogami.capabilities.catalog import CATALOG
from agentogami.contracts import AgentSpec, Limits, Run, RunFence, RunScope, SpecRef, SpecRejected
from agentogami.hosts.bootstrap import Host
from agentogami.hosts.client import ClientFiles
from agentogami.hosts.plans import load_plans, with_plans
from agentogami.hosts.auth import Authenticator, authority_for
from agentogami.kernel.budget import Budget
from agentogami.kernel.compose import Composer, load_profile, period_allowances, validate
from agentogami.kernel.compose.load import spec_hash
from agentogami.kernel.compose.validation import _ActRequirements
from agentogami.kernel.dispatch import KernelToolCapability
from agentogami.kernel.dispatch.tool_context import _ClientDepsBinding
from agentogami.kernel.dispatch.pending_actions import PendingActions
from agentogami.kernel.dispatch.reconciliation import OperationRecovery
from agentogami.kernel.dispatch.resolution import OperatorQueue
from agentogami.kernel.compose.skill_pins import review_skill_pins, verified_skill_report
from agentogami.kernel.dispatch.artifact_spill import ArtifactSpill
from agentogami.kernel.events.deltas import DeltaChannel
from agentogami.kernel.events.exporters import LogExporter
from agentogami.kernel.events.outbox import emit
from agentogami.kernel.events.relay import OutboxRelay
from agentogami.kernel.events.stream import EventStream
from agentogami.kernel.events.tool_progress import set_preview_scrub
from agentogami.hosts.home_conversation import PUBLIC_SESSION_PREFIXES   # (defined with the reserved prefixes)
from agentogami.hosts.model_words import hide_providers
from agentogami.kernel.policy.root import RootScopeBinding
from agentogami.kernel.policy import principal_for
from agentogami.kernel.policy.authority import CurrentIdentity
from agentogami.kernel.runtime import Runtime
from agentogami.kernel.runtime.lease import RECOVER_GRACE_S
from agentogami.kernel.state import SqlUnitOfWork

__all__ = [
    "RELAY_TASK_NAME", "DatabaseNotMigrated", "Kernel", "KernelFactory", "kernel_factory", "open_kernel",
    "schema_is_behind",
]

logger = logging.getLogger("agentogami.hosts")

RELAY_TASK_NAME = "agentogami-outbox-relay"
EVENTS_LOGGER = "agentogami.events"  # the relay's exporter writes each event here, one JSON line at INFO
DEVELOPER_GATEWAY_DIGEST_VAR = "AGENTOGAMI_DEVELOPER_GATEWAY_SHA256"   # Written by the Go live deployer (hosts/developer_gateway.py)

# The SQLSTATEs of a database whose schema is behind the code: undefined_table (no migration ran) and
# undefined_column (an older head). PostgreSQL's errcodes, as `state.uow` reads them (`orig.sqlstate`).
_NOT_MIGRATED = frozenset({"42P01", "42703"})


def schema_is_behind(error: sa_exc.DBAPIError) -> bool:
    """Whether the database's own error says its schema is behind the code: a table or a column is missing (the
    `_NOT_MIGRATED` SQLSTATEs). `_register` and `agentogami inspect` (02.45) both read a missing schema this way."""
    return getattr(getattr(error, "orig", None), "sqlstate", None) in _NOT_MIGRATED


class DatabaseNotMigrated(Exception):
    """The database answers but has not been migrated to this release's head: `register`, the kernel's first
    write, found a table or a column missing. The message names the operator's step and nothing of the
    database."""

    def __init__(self) -> None:
        super().__init__(
            "the database is not migrated: run the kernel's migrations (alembic upgrade head) before the host starts"
        )


def owns_run_limits(products: Any, test_world: Any, evaluation_case: Any = None) -> bool:
    """Whether this kernel is the platform's own brain host, whose per-run spend limit and background-task limit the
    operator edits in the admin panel (`kernel/budget/caps.py`). The brain host is the one with the product layer (`products`); an
    evaluation or test-world kernel runs a target spec as written, and a served or exported agent's host (no product layer) runs its
    confirmed build's own limits: none of them reads the operator's saved row, and the admin routes show these limits as not used there."""
    return products is not None and test_world is None and evaluation_case is None


# The tools every call of which needs the person to be client staff NOW, whatever its arguments: each body re-reads the person's
# current record on every call and refuses anyone else (try_draft and try_agent: their person check, hosts/draft_trial.py;
# approve_scaffold_tool: hosts/quality.QualityHost). A run of a person who is not staff is not offered them (`staff_only_hidden`),
# so the model never tries one only to tell a customer about a staff rule. Not here, and left to their scopes: tools staff need only
# on some paths (run_code and the ws_ file tools), and a tool Chat mode drops (test_scaffold, an EXECUTE tool), since Chat's offer of
# Work (`context.work.work_candidates`) reads the person's scopes and would recommend Work for a tool hidden here.
STAFF_ONLY_TOOLS = frozenset({"try_draft", "try_agent", "approve_scaffold_tool"})


def staff_only_hidden(authority: Any, tools: Any) -> Callable[[Any], Any] | None:
    """Runtime's `_principal_hidden` port for an agent holding any of STAFF_ONLY_TOOLS: those names for a principal the
    authority's current record does not call client staff (fail closed: no record is not staff), nothing for staff. None when the
    agent holds none of them. It only shapes what a run is offered; every body keeps its own refusal, and dispatch refuses and
    records a call to a tool outside the run's scope."""
    held = STAFF_ONLY_TOOLS & frozenset(tool.name for tool in tools)
    if not held:
        return None

    async def hidden(principal: Any) -> frozenset[str]:
        # The same reading as the bodies' own check: the deployment's CURRENT record says client staff, else not staff
        current = await authority.current(principal.client_id, principal.tenant_id, principal.subject_id)
        return frozenset() if current is not None and current.client_staff is True else held
    return hidden


@dataclass(frozen=True)
class Kernel:
    """The kernel a host serves (see the module docstring): the ports `open_kernel` built and what they were
    built from. `spec_ref` is the registered spec runtime runs; `spill` the kernel capability's (never ``None``);
    `relay` the outbox relay its task runs; `deltas` and `events` what the SSE route (02.43) merges."""

    host: Host
    client: ClientFiles
    spec: AgentSpec
    spec_ref: SpecRef
    limits: Limits
    clock: Callable[[], datetime]
    http_client: httpx.AsyncClient
    budget: Budget
    composer: Composer
    spill: ArtifactSpill
    root_scope: RootScopeBinding
    deltas: DeltaChannel
    events: EventStream
    runtime: Runtime
    relay: OutboxRelay
    recovery: OperationRecovery
    act_requirements: _ActRequirements | None = None
    operator_queue: OperatorQueue | None = None
    _spec_routes: Any = None
    _products: Any = None
    _research_plan: Any = None
    _brain_services: Any = None
    _test_world: Any = None
    _knowledge: Any = None
    _woocommerce: Any = None
    _retirement_ports: Any = None  # S10: what the workspace deletion route proves (hosts/workspace_deletion.py)
    _code_sandbox: Any = None  # S1 / the host's code sandbox (a self-test case takes a fresh sidecar of it)
    _tool_runner: Any = None  # What runs a custom tool's code confined here (a self-test case or a trial takes the same)
    _quality_evaluation: Any = None  # W1: the wired QualityEvaluation (fence, tools, cap), which the Quality tab's start route admits through
    _identity: Any = None  # The live `IdentityRegistry` of the people who sign in with Google (None without identity.google)
    _dynamic_identity: Any = None  # The one derived identity source (widget visitors, developer keys) the authority reads; the API's authenticator reads it too
    _developer_gateway: Any = None  # The platform's developer-key assertion check (None unless the deployer configured it)
    _owner_access: Any = None  # the appliance owner's record (hosts/owner_access.py), the one the authority and the API both read
    _brain_skills: Any = None  # SK-A4: the `LoadedBrainSkills` this brain host started with (None on any other host)
    _billing: Any = None  # The host's billing object (`hosts/billing_port.py`), set by its `attach` after the kernel is built (None: no billing)
    _team_join_rule: Any = None  # Who may add people to an account (`hosts/team_join.py`), set by a host rule such as billing's (None: everyone)
    _email: Any = None  # The host's `EmailHost` (None where no agent may send); a Go live agent's holds its `relay`
    _platform_mail: Any = None  # The platform's relay that sends its Go live agents' email (hosts/email_platform.py), or None

    @property
    def dynamic_identity(self):
        """`(client_id, tenant_id, subject_id) -> CurrentIdentity | None` for the subjects no table names (a widget visitor, a
        developer key); the kernel's authority and the API's authenticator are both given this one object (`hosts/auth.py`)."""
        return self._dynamic_identity

    @property
    def developer_gateway(self):
        """The agent's check of the platform's developer-key assertion (`hosts/developer_gateway.py`), or `None`."""
        return self._developer_gateway

    @property
    def identity(self):
        """The host's one live list of the people who may sign in with Google (`hosts/identity_registry.py`), shared by
        the API's authenticator and the kernel's authority; `None` without `identity.google`."""
        return self._identity

    @property
    def knowledge(self):
        """05.38: the ingestion service of a spec that selected the knowledge capability, else `None`; the API mounts the
        ingest routes from it (`__main__.serve`)."""
        return None if self._knowledge is None else self._knowledge.service


KernelFactory = Callable[[Host], AbstractAsyncContextManager[Kernel]]
"""What `__main__.serve` enters inside `bootstrap`: the host's ports in, the kernel out (`kernel_factory`)."""


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def kernel_factory(
    client: ClientFiles, *, http_client: httpx.AsyncClient | None = None, clock: Callable[[], datetime] | None = None,
    client_deps: Any = None,
    products=None,
    _task_sandbox=None,
    _sql_exploration=False,
    _test_world=None,
    _knowledge_fetcher=None,
    _code_sandbox=None,
) -> KernelFactory:
    """The host's `KernelFactory` for `client`: `kernel_factory(client)(host)` is `open_kernel(host, client)`."""
    if type(_sql_exploration) is not bool:
        raise TypeError('SQL exploration requires an explicit trusted boolean')

    @asynccontextmanager
    async def factory(host: Host):
        from agentogami.hosts.services import ClientServices, brings_product_layer
        configured = products
        if configured is None and _test_world is None:
            if isinstance(client_deps, ClientServices):
                configured = client_deps.products
            elif brings_product_layer(client):  # 05.49, A1-01: the product layer is the service of the client whose entry asks for it
                from agentogami.hosts.product import open_product_services
                configured = await asyncio.to_thread(open_product_services, client)
        async with open_kernel(host, client, http_client=http_client, clock=clock,
                               client_deps=client_deps, products=configured, _task_sandbox=_task_sandbox,
                               _sql_exploration=_sql_exploration, _test_world=_test_world,
                               _knowledge_fetcher=_knowledge_fetcher, _code_sandbox=_code_sandbox) as kernel:
            yield kernel

    return factory


def scaffold_test_reviewers(spec, defaults=None):
    """A test_scaffold that asks (every run off the pure-tool workbench path) is decided by the reviewers of the task card
    (`policy.approvals.create_task`): the same people approve a task's execution scope and each test run on it. A deployment
    whose policy names test_scaffold itself keeps that rule, which asks on every run, and then its workbench refuses
    test_scaffold by name (hosts/task_execution.workbench_facts). Never a reviewer the policy does not already name. only
    the brain's own deployment (the one whose p13 policy dropped the rule; `brain.kernel` among its modules, as hosts/brain.py
    tells it): any other deployment without a test_scaffold rule keeps refusing a run that asks, as before ."""
    found = dict(defaults or {})
    approvals = spec.policy.approvals
    if ('brain.kernel' in spec.tools.modules and 'test_scaffold' not in approvals and 'test_scaffold' not in found
            and 'create_task' in approvals):
        found['test_scaffold'] = approvals['create_task']
    return found


@asynccontextmanager
async def open_kernel(
    host: Host,
    client: ClientFiles,
    *,
    http_client: httpx.AsyncClient | None = None,
    clock: Callable[[], datetime] | None = None,
    client_deps: Any = None,
    _conditional_approval_defaults=None,
    _research=None,
    _research_plan=None,
    _task_sandbox=None,
    _sql_exploration=False,
    _pr_provision=None,
    _woocommerce=None,
    _test_world=None,
    _evaluation_case=None,
    _draft_trial=None,
    products=None,
    _knowledge_fetcher=None,
    _delivery=None,
    _scaffold_registration=False,
    _code_sandbox=None,
    _tool_runner=None,
    _budget_seams=None,
    _email_session=None,
    _email_owner=None,
    _routed_transport=None,
    _model_choices=None,
) -> AsyncIterator[Kernel]:
    """Build the kernel on `host` for `client`, run its relay while the block is open, and release everything in
    reverse order when it ends (see the module docstring).

    Raises, before anything is built: `TypeError` when the host holds no secret resolver, and `SpecRejected` with
    `validate`'s report. While building: `ProfileNotBuilt`, the resolver's `SecretUnavailable` for a provider key,
    `DatabaseNotMigrated`, and `StateUnavailable` from the store."""
    # 04.88/only trusted programmatic host configuration enables model
    # SQL exploration. AgentSpec and model arguments cannot request this port.
    if type(_sql_exploration) is not bool:
        raise TypeError('SQL exploration requires an explicit trusted boolean')
    if _evaluation_case is not None:
        from agentogami.hosts.quality_judge import QualityJudgeStarter
        from agentogami.hosts.quality_starter import QualityCaseStarter
        if (type(_evaluation_case) not in (QualityCaseStarter, QualityJudgeStarter)
                or _test_world is not _evaluation_case.world):
            raise TypeError('evaluation requires its exact trusted world host')
    if _draft_trial is not None:
        # A host-started run of an unbuilt draft, only as
        # its own exact trusted trial, only in its own made-up test world (the check below refuses every live adapter beside it),
        # never with an evaluation, and only with its own trial spec.
        from agentogami.hosts.draft_trial import DraftTrial
        if (type(_draft_trial) is not DraftTrial or _evaluation_case is not None or _test_world is None
                or _test_world is not _draft_trial.world):
            raise TypeError('a draft trial requires its exact trusted world host')
        _draft_trial.require_spec(client.spec)
    if _test_world is not None:
        from agentogami.hosts.test_world import TestWorldHost
        if type(_test_world) is not TestWorldHost:
            raise TypeError('test world requires an explicit trusted host adapter')
        if (any(value is not None for value in (_woocommerce, _task_sandbox, _pr_provision,
                _research, _research_plan, products, client_deps, _knowledge_fetcher)) or _sql_exploration):
            raise SpecRejected({'refusals': ['test world cannot retain live host adapters']})
        _test_world.validate_client(client)
    settings = host.settings
    if host.secrets is None:
        raise TypeError("open_kernel needs the host's secret resolver: bootstrap(settings, secrets=...)")
    from agentogami.hosts.services import ClientServices, HostBoundServices, brings_product_layer
    brain_services = client_deps if isinstance(client_deps, ClientServices) else None
    if brain_services is not None:
        if products is not None and products is not brain_services.products:
            raise ValueError("brain and kernel require the same trusted product services")
        products = brain_services.products
    if isinstance(client_deps, _ClientDepsBinding) and client_deps._for_host is not None:
        client_deps = client_deps._for_host(host.units)
        if not isinstance(client_deps, _ClientDepsBinding):
            raise TypeError("trusted client services must retain their explicit host binding")
    spec, deploy = client.spec, client.deploy
    set_preview_scrub(partial(hide_providers, providers=tuple(deploy.providers)))   # The tool previews name no provider
    from agentogami.kernel.compose.kept_queries import module_source_problem
    problem = module_source_problem(client.root, spec.tools.modules)
    if problem is not None:
        logger.warning("client %s: spec %s refused: generated module %s does not check: %s",
                       settings.client_id, spec.name, *problem)
        raise SpecRejected({'refusals': ['fixed query source changed']})
    if _task_sandbox is not None:
        from agentogami.hosts.task_sandbox import TaskSandboxHost
        if not isinstance(_task_sandbox, TaskSandboxHost):
            raise TypeError('task sandbox is an explicit trusted host configuration')
    # Validation needs only its inert execution declaration; no authority or
    # process is created until the admitted native call reaches the bound host.
    preflight_execution = (None if _task_sandbox is None else _task_sandbox.bind(
        units=host.units, fence=None, artifacts=host.artifacts, clock=clock,
        execution_scope=None, environment=deploy.environment))
    # Dispatch's resolver of a file of the run's own conversation, found under that run's person, client, tenant and session: a
    # designed tool's file input reads through it, and the code sandbox is given the same files in its `uploads/` folder
    from agentogami.kernel.dispatch.conversation_files import ConversationFiles
    conversation_files = ConversationFiles(units=host.units, store=host.artifacts)
    if _code_sandbox is not None:
        # S1 / a built agent's code sandbox, one binding beside the task sandbox's (hosts/code_sandbox.py).
        from agentogami.hosts.code_sandbox import CodeSandboxHost
        if not isinstance(_code_sandbox, CodeSandboxHost):
            raise TypeError('code sandbox is an explicit trusted host configuration')
        preflight_execution = _code_sandbox.bind(preflight_execution, deploy.environment, files=conversation_files)
    skill_roots = None
    if products is not None:
        # The brain host's designed skills are verified, and mounted into a built agent's
        # sandbox, from the agent's own workspace (hosts/skill_roots.py), never from a folder the workspaces share
        from agentogami.hosts.skill_roots import WorkspaceSkillRoots
        skill_roots = WorkspaceSkillRoots(products)
        if _code_sandbox is not None:
            _code_sandbox.with_skills(skill_roots.mount_for)
    brain_skills = brain_roots = None
    if products is not None and owns_run_limits(products, _test_world, _evaluation_case):
        # The skills the operator switched on in the admin panel join the brain's spec here, once per start,
        # before it is checked and registered; compose builds the brain from that spec (hosts/brain_skill_roots.py). They live
        # under the product layer's root, so the load needs that layer itself: `owns_run_limits` is already false without one.
        from agentogami.hosts.brain_skill_roots import BrainSkillRoots, is_added, load_brain_skills
        brain_skills = await load_brain_skills(host, client, products.root)
        spec = brain_skills.spec
        brain_roots = BrainSkillRoots(products.root, spec.name, [entry for entry in client.spec.skills if not is_added(entry)])

    def skill_root_for(of):
        found = None if skill_roots is None else skill_roots.root_for(of)
        return brain_roots.root_for(of) if found is None and brain_roots is not None else found
    from agentogami.hosts.requirements import profile_requirements
    requirements = profile_requirements(spec.profile)
    verdict = validate(spec, deploy, catalog=CATALOG, act_requirements=requirements,
                       execution=preflight_execution, _client_root=client.root)
    if spec.skills:
        own_root = skill_root_for(spec)
        reviews = await asyncio.to_thread(review_skill_pins, spec, root=client.root if own_root is None else own_root or None,
                                          env=deploy.environment, secrets=host.secrets)
        verdict = verified_skill_report(verdict, reviews)
    if not verdict.ok:
        raise SpecRejected(verdict.as_report())
    research = None
    if ("delegation" in spec.capabilities
            or spec.capabilities.get("deep_search", {}).get("allowed_specs")):
        from agentogami.hosts.delegation import _ResearchPlan
        if _research_plan is None:
            research = _ResearchPlan(settings.client_id, spec, _research, deploy)
        else:
            if type(_research_plan) is not _ResearchPlan:
                raise TypeError("invalid retained research plan")
            _research_plan.check_inputs(settings.client_id, spec, _research, deploy)
            research = _research_plan
    elif _research is not None or _research_plan is not None:
        raise SpecRejected({"refusals": ["research host inputs require enabled delegation"]})
    if ("tasks" in spec.capabilities and
            spec.capabilities["tasks"]["max_task_runs_per_deployment"] >= settings.claim_limit):
        raise ValueError("task run capacity must be below worker claim_limit")
    spend, currency = spec.budget.per_run_micro, spec.budget.currency
    if spend is None or currency is None:  # validate refuses both: never reached, never a default
        raise RuntimeError("validate passed a spec without budget.per_run or budget.currency")
    # /0030: this release stores request keys as digests; a pre-0030 schema still holds raw keys.
    await _require_digest_request_keys(host)
    async with AsyncExitStack() as stack:
        if _code_sandbox is not None:
            stack.push_async_callback(_code_sandbox.aclose)   # a launched sidecar is removed on every exit path
        research_owner = None
        if research is not None:
            research_owner = research.claim()
            stack.callback(research.release, research_owner)
        # 1. The one HTTP client (C3).
        if http_client is None:
            # Pattern from anthropic 0.117.0 _base_client.py:_DefaultAsyncHttpxClient (L1625-1629) and
            # _constants.py:DEFAULT_CONNECTION_LIMITS (L11), the same in openai 2.45.0 (_base_client.py L1421-1425,
            # _constants.py L11): before one client was shared, each SDK made its own with these pool limits and
            # followed redirects. No `timeout` (httpx's default object): an SDK adopts a client's timeout only when
            # it differs from that one (`AsyncAPIClient.__init__`, L1747), so each keeps its own.
            http_client = httpx.AsyncClient(
                limits=httpx.Limits(max_connections=1000, max_keepalive_connections=100), follow_redirects=True
            )
            stack.push_async_callback(http_client.aclose)
        # 2. The one clock (C6).
        now = _utc_now if clock is None else clock
        # 3. The run limits (C9).
        numbers = load_profile(spec.profile).run_limits(spec)
        limits = Limits(
            model_requests=numbers.model_requests, tool_calls=numbers.tool_calls,
            active_time_s=float(numbers.active_time_s), policy_denials=numbers.max_policy_denials, spend=spend,
        )
        deadline = timedelta(seconds=numbers.deadline_s)
        # 4. The fence: a closure over the runtime built in step 10 (Rig.wired's cycle break).
        runtime: Runtime | None = None

        async def fence(uow: SqlUnitOfWork, run_fence: RunFence) -> Run:
            if runtime is None:
                raise RuntimeError("budget fenced a run before open_kernel built the runtime")
            return await runtime.fence(uow, run_fence)

        async def progress_resume(*args):
            if runtime is None:
                raise RuntimeError("progress resumed before runtime bootstrap")
            return await runtime._resume_progress(*args)

        async def pr_recovered_fence(uow, run_fence):
            if routes is None:
                raise RuntimeError("PR recovery preceded routed runtime bootstrap")
            return await routes._fence_recovered(uow, run_fence)

        # 5. The budget.
        # The accounts the deployment's plans file puts on the paid plan have its day cap (`hosts/plans.py`).
        allowances = with_plans(period_allowances(spec, deploy), load_plans(client), client.env)
        budget = Budget(emit=emit, fence=fence, clock=now, allowances=allowances)
        if _budget_seams is not None:
            # A kernel the platform host opens beside its own (a quality case's) charges
            # and is gated exactly as the host's `Budget` is: `(start_gate, settlement_observer)` copied from it (`budget_seams`).
            budget._start_gate, budget._settlement_observer = _budget_seams[:2]
            if len(_budget_seams) > 2 and _budget_seams[2] is not None:
                # its usage is counted as the brain's own trying and grading (`UsageRollups.for_evaluation`)
                budget._usage_observer = _budget_seams[2].for_evaluation()
        # 6. The tools and the ceiling: the same parts as the root scope (C9). With the spec's tools, the kernel's own
        # `read_artifact` (04.37): the host always passes the artifact store (C8, checked by `_spill_of` below), so
        # compose serves it, and the root scope allows it (READ, no scope of its own).
        routes = None
        async def ceiling(of: AgentSpec) -> RunScope:
            if research is not None and of != spec:
                matches = [(ref, child) for ref, child in research.inputs.specs.items() if child == of]
                if len(matches) != 1:
                    raise SpecRejected({"refusals": ["child ceiling is outside exact pinned assembly"]})
                ref, child = matches[0]
                child_tools, _ = composer._assembled_tools(ref)
                child_numbers = load_profile(child.profile).run_limits(child)
                child_limits = Limits(model_requests=child_numbers.model_requests, tool_calls=child_numbers.tool_calls,
                    active_time_s=float(child_numbers.active_time_s), policy_denials=child_numbers.max_policy_denials,
                    spend=child.budget.per_run_micro)
                return RunScope(allowed_tools=frozenset(tool.name for tool in child_tools), limits=child_limits,
                    depth=0, deadline=now()+timedelta(seconds=child_numbers.deadline_s))
            if routes is not None:
                return await routes.ceiling(of)
            if of != spec or spec_hash(of) != spec_ref.spec_hash:
                raise SpecRejected({"refusals": ["host ceiling spec does not match the assembled tool authority"]})
            tools, _ = composer._assembled_tools(spec_ref)
            every_tool = frozenset(tool.name for tool in tools)
            return RunScope(allowed_tools=every_tool, limits=limits, depth=0, deadline=now() + deadline)

        # 7. The composer, the spec registered, and the agent the runs will get checked once.
        # 05.53: the public widget's visitors are customer identities derived from the delivery file (account, scopes, roles),
        # so the authority checks the WooCommerce capability and the approvals make for a visitor's run resolve. They are
        # never client staff. `_delivery` is the trusted programmatic override (tests); by default the client's own file.
        from agentogami.hosts.delivery import load_delivery
        delivery = _delivery if _delivery is not None else (
            None if getattr(client, 'root', None) is None else load_delivery(client))
        widget = None if delivery is None else delivery.widget
        dynamic = None
        if widget is not None:
            from agentogami.hosts.delivery_widget import widget_identity
            dynamic = lambda client_id, tenant_id, subject_id: (
                widget_identity(settings.client_id, widget, spec.policy, tenant_id, subject_id)
                if client_id == settings.client_id else None)
        # The platform's developer keys (only when the deployer wrote the gateway digest into this customer agent's env):
        # chained into the SAME `dynamic` source, after the widget's, so the API's authenticator and this authority agree on a key.
        developer_gateway = None
        if os.environ.get(DEVELOPER_GATEWAY_DIGEST_VAR):
            from agentogami.hosts.developer_gateway import DeveloperGateway
            developer_gateway = DeveloperGateway.from_environment(
                os.environ, client_id=settings.client_id, widget=widget, audience=spec.audience, policy=spec.policy)
        if developer_gateway is not None:
            widget_only = dynamic
            dynamic = lambda client_id, tenant_id, subject_id: (
                (widget_only(client_id, tenant_id, subject_id) if widget_only is not None else None)
                or developer_gateway.identity(client_id, tenant_id, subject_id))
        # The same source and the same precedence as the API's authenticator (`auth.authority_for`): the token table and the live
        # registry of Google people, so a person who signs in with Google alone is known to dispatch, approvals, memory,
        # triggers, tasks and recovery.
        # And the SAME live registry the API's authenticator reads (`authenticator_for` takes it from the kernel), so a
        # person the admin invites, removes or makes an admin from the panel is known to both at once, with no restart.
        identity_registry = None
        if deploy.identity.google is not None:   # a host without identity.google never loads the registry or the Google module
            from agentogami.hosts.identity_registry import open_registry
            identity_registry = await open_registry(host.units, deploy.identity, client_id=settings.client_id, policy=spec.policy,
                                                    production=deploy.environment == "prod")
        # The appliance's owner (hosts/owner_access.py): read once here, and the API's authenticator takes this same object
        # (`auth.authenticator_for`), so dispatch, memory and the credential reads know the owner the API signs in, and a key
        # the owner revokes is gone for both at once. Without it the owner's own chats failed (container proof 2026-11-29).
        owner_access = None
        if getattr(settings, 'owner_access', None) is not None and _test_world is None:
            from agentogami.hosts.owner_access import OwnerAccess
            from agentogami.hosts.settings import owner_identity_from_env
            owner_access = await asyncio.to_thread(OwnerAccess.open, settings.owner_access, client_id=settings.client_id,
                                                   policy=spec.policy, identity=owner_identity_from_env())
        authority = authority_for(deploy.identity, client_id=settings.client_id, policy=spec.policy, registry=identity_registry,
                                  dynamic=dynamic, owner=owner_access)
        if _test_world is not None:
            authority = _test_world.world_authority(authority, spec)   # A world offers the tools the served agent offers
        builder_runs = None
        if products is not None and _test_world is None:
            # Studio's host: the person who builds an internal agent with the code sandbox runs it in "Try it here" as the
            # agent's live team chat does (hosts/builder_runs.py); every other route and run reads the host's own authority
            from agentogami.hosts.builder_runs import BuilderRunAuthority
            authority = builder_runs = BuilderRunAuthority(authority)
        if brain_services is not None:
            client_deps = brain_services.bind_host(host.units, authority=authority, fence=fence,
                recovered_fence=pr_recovered_fence, clock=now)
        elif isinstance(client_deps, HostBoundServices):
            client_deps = client_deps.bind_host(host.units, authority=authority, fence=fence,
                recovered_fence=pr_recovered_fence, clock=now)
        skills = None
        # Per-person memory lives in the agent's own Postgres, so every host has it (a served agent, the exported
        # project, the appliance, the brain's try-out), not only a host with the product layer's file folders. Only a spec
        # that enables the `memory` capability ever binds it.
        from agentogami.capabilities.memory.pg_store import PgMemoryStore
        from agentogami.hosts.memory import MemoryHost
        folders = None
        if products is not None:
            from agentogami.hosts.session_search import SessionSearchHost
            client_deps = SessionSearchHost(products, units=host.units, fence=fence,
                authority=authority, clock=now).client_binding(client_deps)
            from agentogami.hosts.product import _MemoryFolders
            folders = _MemoryFolders(products)  # the brain's own runs keep their file folders; a try-out uses Postgres
        # A world kernel's memory is the world's own (`world:<case session>`, erased with the world)
        memory = (MemoryHost(folders, pg=PgMemoryStore(host.units), units=host.units, fence=fence, authority=authority,
                             clock=now, world=_test_world)
                  if products is not None or "memory" in spec.capabilities else None)
        if products is not None:
            from agentogami.hosts.skills import SkillHost
            skills = SkillHost(products, units=host.units, fence=fence, authority=authority, clock=now,
                artifacts=host.artifacts)
        from agentogami.hosts.tasks import TaskPreflight, task_tables
        from agentogami.hosts.triggers import TriggerPreflight
        from agentogami.hosts.trigger_schema import trigger_tables
        from agentogami.hosts.task_artifacts import GuardedTaskArtifacts
        task_controls = None
        if "tasks" in spec.capabilities:
            from agentogami.hosts.task_controls import TaskControls
            from agentogami.capabilities.tasks.descriptor import TasksConfig
            saved_runs = None
            if owns_run_limits(products, _test_world, _evaluation_case):
                # The operator's saved background-task limit (admin panel, Spending limits), read at each claim; kept
                # below the worker's claim limit like the file's value (the startup check above), whatever was saved.
                from agentogami.kernel.budget.caps import saved_task_runs

                async def saved_runs(uow):
                    saved = await saved_task_runs(uow, uow.scope.client_id)
                    return None if saved is None else min(saved, settings.claim_limit - 1)
            task_controls = TaskControls(authority=authority,
                config=TasksConfig.model_validate(dict(spec.capabilities["tasks"])), clock=now, saved_runs=saved_runs,
                hard_runs=settings.claim_limit - 1)
            budget._admission_guard = task_controls.admission_guard
        from agentogami.hosts.task_files import TaskFilePreflight
        from agentogami.hosts.verification import VerificationService
        from agentogami.hosts.verification_schema import verification_tables
        from agentogami.hosts.quality import QualityHost
        from agentogami.hosts.quality_generation import QualityGeneration
        from agentogami.hosts.quality_source_captures import QualitySourceCaptures
        from agentogami.hosts.quality_knowledge_sources import QualityKnowledgeSources
        from agentogami.capabilities.knowledge.store import KnowledgeStore
        from agentogami.hosts.quality_schema import quality_tables
        async def quality_snapshot(ref):
            return await composer._snapshot(ref)
        # Row samples are retained only for specs that can consume them (quality's propose_cases);
        # SqlTools and kept-query reads of any other spec never persist a sample.
        source_captures=(QualitySourceCaptures(products)
                         if products is not None and 'quality' in spec.capabilities else None)
        # One evaluation host serves the quality tools and the verification `eval` gate (04.93): the gate
        # reads the same stored 04.98 report card, never a second producer.
        quality_evaluation = None
        if products is not None and 'quality' in spec.capabilities:  # 05.49: the product layer's hosts load only with it
            from agentogami.hosts.quality_evaluation import QualityEvaluation, probe_mode
            named_cap = getattr(getattr(deploy, 'budget', None), 'self_test_cap', None)
            quality_evaluation = QualityEvaluation(units=host.units,fence=fence,recovered_fence=pr_recovered_fence,
                authority=authority,products=products,clock=now,snapshot=quality_snapshot,client_root=client.root,
                named_self_test_cap=None if named_cap is None else named_cap.model_dump(mode='json'),
                probe_mode=probe_mode())   # 'tasks' unless AGENTOGAMI_PLATFORM_ATTACK_CHECKS says otherwise
        verification = (VerificationService(units=host.units, fence=fence, authority=authority, artifacts=host.artifacts,
                                            evaluation=quality_evaluation)
                        if "ver" in spec.capabilities else None)
        quality = None
        if products is not None and 'quality' in spec.capabilities:
            scaffold_registration = None
            # W7b: a passing scaffold test registers the tool itself (hosts/custom_tools.stage), with no client
            # card, so no composition offers 04.95's approve_scaffold_tool; only its own tests still opt in to prove it.
            if _scaffold_registration is True and _task_sandbox is not None and 'exec' in spec.capabilities:
                from agentogami.hosts.scaffold_registration import ScaffoldRegistrationHost
                scaffold_registration = ScaffoldRegistrationHost(products,units=host.units,clock=now)
            quality = QualityHost(products, fence=fence, authority=authority, clock=now, units=host.units,
                generation=QualityGeneration(units=host.units,artifacts=host.artifacts,
                    knowledge=QualityKnowledgeSources(KnowledgeStore(host.engine))),
                evaluation=quality_evaluation, client_root=client.root, scaffold_registration=scaffold_registration)
        pr = None
        if _pr_provision is not None:
            from agentogami.hosts.pr_provision import ProvisionSource
            from agentogami.hosts.pr import PrService
            if (type(_pr_provision) is not ProvisionSource
                    or _pr_provision.scope.client_id != settings.client_id
                    or not {'exec', 'tasks', 'ver'} <= set(spec.capabilities)):
                raise SpecRejected({"refusals": ["PR provisioning requires its exact client and exec/tasks/ver capabilities"]})
            # Operator-file validation only. Startup never resolves the publishing
            # credential; each admitted fixed connector request does that itself.
            await asyncio.to_thread(_pr_provision.read)
            pr = PrService(units=host.units, fence=fence, recovered_fence=pr_recovered_fence,
                authority=authority, verification=verification, source=_pr_provision,
                http_client=http_client, secret=host.secrets.resolve, clock=now)
        from agentogami.hosts.task_artifacts import owned_artifact_writes
        # P22: an evaluation target is opened as a test world, which keeps no product layer (`products` stays None),
        # but its case runs carry the workspace origin of the evaluation, so a spilled result is an owned write into
        # that workspace's custody. The port takes the source kernel's own product services, for the write
        # alone: no tool, model or client code reaches them, and the target keeps no other host adapter.
        custody = products if _evaluation_case is None else _evaluation_case.products
        owned_writes = owned_artifact_writes(host.artifacts, custody)
        def task_execution_binding(service):
            if products is not None:
                from agentogami.hosts.scaffold_execution import ScaffoldExecution
                service.scaffold = ScaffoldExecution(products, client_root=client.root)
            bound = _task_sandbox.bind(units=host.units, fence=fence, artifacts=host.artifacts,
                clock=now, execution_scope=service, environment=deploy.environment, writes=owned_writes)
            return bound if _code_sandbox is None else _code_sandbox.bind(bound, deploy.environment, files=conversation_files)
        if skills is not None:
            skills.pr=pr
        from types import SimpleNamespace
        from agentogami.hosts.credentials import CredentialService
        from agentogami.hosts.custom_tools import CustomTools
        from agentogami.hosts.sql_tools import SqlTools
        # A custom tool's code runs only confined: the task sandbox's mechanism on the platform, the code-sandbox sidecar
        # in a delivered agent; with neither, every call is refused by name (hosts/custom_tool_sandbox.py)
        tool_runner = _tool_runner
        if tool_runner is None and (_task_sandbox is not None or _code_sandbox is not None):
            from agentogami.hosts.custom_tool_sandbox import runner_for   # loaded only by a host that has a sandbox
            tool_runner = runner_for(_task_sandbox, _code_sandbox)
        # A designed tool's file input is the text of a file of the calling run's own conversation (an upload or a pasted
        # block), found by `conversation_files` (above)
        if _test_world is None:
            credentials = CredentialService(SimpleNamespace(host=host, client=client, clock=now), authority)
            kept_queries = None
            if brings_product_layer(client) or any(m.startswith('agentogami_kept_') for m in spec.tools.modules):
                # 05.49: the kept-query host reads through the product layer's helpers: loaded only where one exists
                from agentogami.hosts.kept_query_reads import KeptQueryReads
                kept_queries = KeptQueryReads(credentials,
                    units=host.units, fence=fence, authority=authority, clock=now, client_root=client.root,
                    captures=source_captures)
            sql_tools = SqlTools(credentials=credentials, exploration=True,_captures=source_captures) if _sql_exploration else None
            # W7a ((2)): connector recipes' read tools resolve their owner's stored key host-side at each call
            from agentogami.hosts.http_recipes import RecipeTools
            http_recipes = RecipeTools(credentials, authority=authority, env=deploy.environment)
            # WR2: a custom tool that declares it writes reads its declared keys through the same key helper
            custom_tools = CustomTools(credentials=credentials, authority=authority, runner=tool_runner,
                                       files=conversation_files)
            # item C: MCP servers a client connected; their keys are read from the owner's custody at each request
            from agentogami.hosts.client_mcp import for_host
            from agentogami.hosts.client_mcp import workspace_owner
            # An agent served by this platform's Go live gets the tokens of its signed-in servers from the platform
            # (its export's deploy/<env>.mcp.yaml says `relay: platform`; hosts/mcp_token_relay.py): it holds no grant
            token_relay = None
            if products is None:
                from agentogami.hosts.client_mcp import load_token_relay
                if load_token_relay(client):
                    from agentogami.hosts.mcp_token_relay import TokenRelay
                    token_relay = TokenRelay()
            client_mcp = for_host(credentials, authority, platform=products is not None,
                                  # who owns the spec: the workspace's person on our platform, the deployment's accounts elsewhere
                                  spec_owner=(None if products is None else (lambda name: workspace_owner(products, name))),
                                  accounts=frozenset(token.account for token in deploy.identity.tokens), token_relay=token_relay)
        else:
            await _test_world.bind_host(host, client, authority=authority, fence=fence, clock=now)
            kept_queries, sql_tools = _test_world, None
            # A self-test's connector READ tools call the client's own API with the stored key of the world's
            # owner, exactly as the delivered agent will (only that owner's connectors). WR1: its WRITE tools reach only
            # the fake of the client's API built from the connector's declaration, never the live system
            from agentogami.hosts.http_recipes import RecipeTools
            world = _test_world.scope
            http_recipes = RecipeTools(CredentialService(SimpleNamespace(host=host, client=client, clock=now), authority),
                authority=authority, env=deploy.environment, owner=(world.client_id, world.tenant_id, world.subject_id),
                fake_writes=True)
            # WR2: a self-test's custom WRITE tools run with the network closed, against a stand-in, and read no key
            custom_tools = CustomTools(authority=authority, fake_writes=True, runner=tool_runner, files=conversation_files,
                                       owner=(world.client_id, world.tenant_id, world.subject_id))
            # item C: a self-test's reads reach the client's server with the owner's key; its writes reach only the stand-in
            # a self-test is the PLATFORM's (its target kernel has no products of its own): the operator's flag never applies
            from agentogami.hosts.client_mcp import for_host
            client_mcp = for_host(CredentialService(SimpleNamespace(host=host, client=client, clock=now), authority),
                authority, platform=True, owner=(world.client_id, world.tenant_id, world.subject_id), fake_writes=True)
            _woocommerce = _test_world.woocommerce
        # The mail account binder. Our platform: the workspace owner's cards; a deployment of its own: the person its
        # operator's deploy/<env>.email.yaml names; a self-test: a stand-in that records and never connects.
        # Built only where an agent may send: a spec that selects email, the designer's kernel (it composes what it designs), or
        # a trusted test owner; a served host whose agent does not email never loads it (the served-host allow-list).
        # An agent served by this platform's Go live sends through the platform: its export's email file says
        # `relay: platform`, and its host hands each admitted send to the platform over the deployer's spool
        # (hosts/email_relay.py); the platform, which holds the card, sends (hosts/email_platform.py).
        # An agent on a host of the client's own (the code export, the appliance) sends from the mail account the client
        # enters on that host; no password travels. The appliance names its owner in the file; with no file, nothing can send.
        email_host = None
        if 'email' not in spec.capabilities and brain_services is None and _email_owner is None:
            pass
        elif _test_world is None:
            from agentogami.hosts.email import RELAY, EmailHost, load_email_owner
            if products is not None and _email_owner is None:
                from agentogami.hosts.client_mcp import workspace_owner as _workspace_owner
                email_host = EmailHost(credentials, authority=authority, client_id=settings.client_id,
                                       spec_owner=lambda name: _workspace_owner(products, name), open_session=_email_session)
            else:
                # a trusted programmatic owner (a test's, like `_woocommerce`) or the operator's file
                email_owner = tuple(_email_owner) if _email_owner is not None else load_email_owner(client)
                if email_owner == RELAY:
                    from agentogami.hosts.email_relay import EmailRelay
                    email_host = EmailHost(None, authority=authority, client_id=settings.client_id, relay=EmailRelay())
                else:
                    email_host = EmailHost(credentials, authority=authority, client_id=settings.client_id,
                                           owner=None if email_owner is None else (settings.client_id, *email_owner),
                                           open_session=_email_session)
        else:
            from agentogami.hosts.email import EmailHost
            world = _test_world.scope
            email_host = EmailHost(None, authority=authority, client_id=settings.client_id, fake_writes=True,
                                   owner=(world.client_id, world.tenant_id, world.subject_id))
        # D5: the deployment's WooCommerce binding (deploy/<env>.woocommerce.yaml), for a spec that selects the capability
        # and for the designer's kernel (it composes the agents it designs). Never automatic.
        woo_built = None  # the host this function built from the deployment's file (a test's own is not this)
        if _test_world is None and _woocommerce is None:
            from agentogami.hosts.woocommerce_wiring import build_woocommerce_host, load_woocommerce, woocommerce_problems
            woo_file = load_woocommerce(client)
            # Only for the shipped descriptor: a catalog that carries its own (a test's host-bearing one) binds its own shop.
            shipped = CATALOG.get("woocommerce") == "agentogami.capabilities.woocommerce.descriptor:descriptor"
            problems = woocommerce_problems(spec, woo_file, client.env) if shipped else []
            if problems:
                raise SpecRejected({"refusals": problems})
            if woo_file is not None and shipped and ('woocommerce' in spec.capabilities or brain_services is not None):
                woo_built = _woocommerce = await build_woocommerce_host(host, client, woo_file, authority=authority, clock=now)
        # 04.96: a Woo READ is sampled only for a quality-enabled spec (source_captures is None otherwise).
        if (_test_world is None and source_captures is not None
                and getattr(_woocommerce, 'with_captures', None) is not None):
            from agentogami.hosts.woo_captures import WooCaptures
            _woocommerce = _woocommerce.with_captures(WooCaptures(source_captures, fence=fence))
        task_artifacts = GuardedTaskArtifacts(host.artifacts, units=host.units, fence=fence, writes=owned_writes)
        # 05.38: explicit trusted-host knowledge binding, only for a spec that selected knowledge or retrieval.
        local_retrieval = knowledge = None
        if _test_world is None:
            from agentogami.hosts.knowledge_wiring import build_knowledge_host
            fetcher, scraper = _knowledge_fetcher, None
            if fetcher is None and 'knowledge' in spec.capabilities:
                from agentogami.adapters.http.web import WebFetcher, create_web_client
                from agentogami.hosts.knowledge_wiring import page_scraper
                web = create_web_client()
                stack.push_async_callback(web.aclose)
                fetcher = WebFetcher(web)
                # A chosen page built by JavaScript is read by the WaterCrawl scrape, over the same guarded client
                scraper = page_scraper(web, deploy, secret=host.secrets.resolve)
            local_retrieval, knowledge = build_knowledge_host(host, spec, deploy, fence=fence, authority=authority,
                                                              fetcher=fetcher, scraper=scraper)
        from agentogami.hosts.spec_routing import DesignedPlans
        designed_plans = DesignedPlans(settings.client_id, deploy, research, authority)
        # phase 2: a direct route's model ids (`deploy/<env>.route.yaml`, written by the Go live deployer), checked
        # against this deploy file before anything is served
        # A refusal of either file is a `SpecRejected` whose start line is the loader's sentence (`DeployFileRefused`).
        from agentogami.hosts.route_models import load_route_models
        model_ids = load_route_models(client.root, client.env, deploy, spec)
        # The deployment's thinking level per model role (`deploy/<env>.thinking.yaml`), checked before anything is served
        from agentogami.hosts.thinking_levels import load_thinking_levels
        thinking = load_thinking_levels(client.root, client.env, deploy, spec)
        if thinking:   # The levels this start sends, one line (role names and levels only)
            logger.info('thinking: %s', ', '.join(f'{role}={level}' for role, level in sorted(thinking.items())))
        # Review item 7: ONE client for every direct route's model (no environment, no redirects), closed with the shared one; the
        # runtime assembles the agent at every run, so a client per model would be one per run that nobody closes
        routed_client = None
        from agentogami.kernel.gateway import provider_routes
        from agentogami.kernel.gateway.build import routed_http_client
        if any(provider_routes.direct_route(item.base_url) is not None for item in deploy.providers.values()):
            routed_client = routed_http_client(_routed_transport)
            stack.push_async_callback(routed_client.aclose)
        # Models & Providers: a workspace agent's saved model settings and the tenant's own provider keys, read at every assembly
        # (hosts/byok_runtime.py); only where workspaces exist (the Studio product layer), never in a delivered agent
        # A kernel the platform host opens beside its own (a try of a draft, a quality case) runs the agent on the same model
        # choice as the host's own runs (`_model_choices`, the host composer's hook), so what is tested is what runs.
        model_choices = _model_choices
        if products is not None:
            from agentogami.hosts.byok_runtime import workspace_model_choices
            model_choices = workspace_model_choices(products, settings.client_id, host.units, brain_name=spec.name)
            # ...and the daily usage rollups of every attempt this host's kernel settles (hosts/usage_ledger.py), zero-cost ones too
            from agentogami.hosts.usage_ledger import UsageRollups, provider_index
            budget._usage_observer = UsageRollups(settings.client_id, host.units, index=provider_index(deploy, model_ids),
                                                  settings_of=model_choices.settings)
            # ...and the tenant's saved embedding default makes its NEW knowledge indexes (an existing one keeps its model)
            if knowledge is not None:
                from agentogami.hosts.knowledge_wiring import tenant_new_index
                knowledge.service.new_index_for = tenant_new_index(model_choices.saved_embedding, deploy)
        # The operator's model route (hosts/operator_routes.py, the Operator area's Models and keys page): read once here, swapped
        # by the admin route after each save, and read at every assembly of the deployment's OWN specs only: the brain's (and its
        # registered research children's, which copy its models). A workspace agent carries its models in its build: None. Only on
        # the Studio host (the client brings the product layer; `create_app` may open it after this), never in a test world.
        route_for, own_refs = None, []
        if ((products is not None or brings_product_layer(client)) and _test_world is None and _evaluation_case is None):
            from agentogami.hosts import operator_routes
            active_route = await operator_routes.load(host.units, settings.client_id)
            operator_routes.attach(active_route, (spec, client.spec))
            stack.callback(operator_routes.detach, active_route)

            async def route_for(ref):
                return active_route.chains() if any(ref == own for own in own_refs) else None
        composer = Composer(
            client_id=settings.client_id, deploy=deploy, units=host.units, budget=budget, secrets=host.secrets,
            ceiling=ceiling, http_client=http_client, artifacts=host.artifacts, fence=fence, clock=now,
            _owned_writes=owned_writes,
            _progress_resume=progress_resume,
            _memory=memory,
            _kept_queries=kept_queries,
            _http_recipes=http_recipes,
            # WR1: only a self-test case (its trusted world host) vouches for the cards it decided
            _self_test_decisions=None if _evaluation_case is None else getattr(
                _evaluation_case, 'self_test_decision', None),
            # Every test-world kernel (a self-test case or its judge, a draft trial) is machine-paced: 5-minute cache markers
            _machine_paced=_test_world is not None,
            # W7b: a custom tool's code runs in its own process of this host, in every door and the self-test
            _custom_tools=custom_tools,
            _client_mcp=client_mcp,
            # S1 / the code sandbox's port for its reads; its EXECUTE tools go through `execution` (I14)
            _code_sandbox=None if _code_sandbox is None else _code_sandbox.port(files=conversation_files),
            _email=email_host,
            _dated=True,   # Built agents are told today's date (layer 7, context/today.py)
            # The public channels show text only, so their runs are not offered the question card: the chat page and
            # widget (`widget:`), `/v1` (`oai-`) and MCP (`mcp-`); Studio and the self-test keep it
            _text_only_sessions=PUBLIC_SESSION_PREFIXES,
            _model_ids=model_ids,
            _thinking=thinking,
            _routed_transport=_routed_transport,   # a test's census for a direct route's own client; None: httpx's own
            _routed_client=routed_client,
            _model_choice_for=model_choices,
            _route_for=route_for,
            _skill_root_for=None if skill_roots is None and brain_roots is None else skill_root_for,
            _sql_tools=sql_tools,
            _woocommerce=_woocommerce,
            _retrieval=local_retrieval if _test_world is None else _test_world.retrieval,
            _knowledge=knowledge,
            # Current trusted deployment membership, identical to auth's
            # resolved view, without reading token secrets a second time.
            authority=authority,
            capability_tables={"tasks": task_tables(), "trg": trigger_tables(), "ver": verification_tables(),
                               'quality': quality_tables()},
            _triggers=TriggerPreflight(units=host.units, fence=fence, authority=authority, clock=now),
            _verification=verification,
            _quality=quality,
            _pr=pr,
            _skills=skills,
            _tasks=TaskPreflight(units=host.units, budget=budget, fence=fence, authority=authority,
                                 clock=now, controls=task_controls,
                                 file_preflight=TaskFilePreflight(host.artifacts, authority=authority), blobs=task_artifacts),
            _task_artifacts=task_artifacts,
            _conditional_approval_defaults=scaffold_test_reviewers(spec, _conditional_approval_defaults),
            execution=preflight_execution,
            _task_execution_binding=None if _task_sandbox is None else task_execution_binding,
            catalog=CATALOG, client_root=client.root,
            client_deps=client_deps,
            act_requirements=requirements,
            # W11c: the host's own pinned plan, and a pinned plan per designed parent with helpers it serves
            _delegate_for=designed_plans,
            _deep_search_for=None if research is None else research.search_for,
            _web_child_refs=() if research is None else research.web_child_refs,
        )
        if quality is not None:
            from agentogami.hosts import quality_applicability
            async def tools_of(ref):
                # The agent a workspace built, as composed; looked up by name at each call.
                # P12: the committed build is assembled under its own committed-proof allowance (`routes`, bound below)
                return await quality_applicability.designed_tools(composer, ref, routes=routes)
            quality.tools_of = tools_of
            # The judge a self-test set gets when the designer names none (the deployment's own, never a target's)
            from agentogami.hosts.quality_judge import deployment_judge
            quality.judge = deployment_judge(client.deploy, client.spec)
            # Review 2 of fix/live-round1b: the loop this host serves on, where a change card's facts are read from dispatch's
            # preparation thread (as memory's per-run bind and the build destination keep theirs)
            quality.loop = asyncio.get_running_loop()
            if quality_evaluation is not None:
                quality_evaluation.tools_of = tools_of   # the admission re-derives applicability from it
                quality_evaluation.judge = quality.judge   # a new self-test is graded by the deployment's judge as served now
                # Production 2026-12-11: before a self-test starts, the room today's day rows have left for this person, and the
                # least one answer of the built agent needs (`quality_evaluation._admission` refuses a test that cannot finish one)
                from agentogami.hosts.account_day_limit import day_room
                from agentogami.kernel.compose.validation import answer_need
                quality_evaluation.day_room_of = lambda principal: day_room(host.units, principal, now(), budget.allowances)
                quality_evaluation.answer_need = lambda built: answer_need(built, client.deploy, client_root=client.root)
                quality_evaluation.start_gate_of = lambda: getattr(budget, '_start_gate', None)
        if quality is not None:
            from agentogami.hosts.quality_candidates import QualityCandidates
            quality.candidates = QualityCandidates(composer=composer, client=client)
        if research is not None:
            for expected, child in research.inputs.specs.items():
                if await _register(composer, child) != expected:
                    raise SpecRejected({"refusals": ["registered child differs from pinned snapshot"]})
        spec_ref = await _register(composer, spec)
        own_refs.extend([spec_ref, *(() if research is None else research.inputs.specs)])
        if brain_services is not None and brain_services.is_designer(spec):
            composer._designer_refs = frozenset({spec_ref})   # The brain's own spec, at prompt p13, is the resident designer
            composer._designer_unlisted = frozenset(brain_services.design_unlisted_tools)   # In scope, not listed
        children = {} if research is None else {ref: (await composer.assemble(ref)).engine for ref in research.inputs.specs}
        assembled = await composer.assemble(spec_ref)
        if research is not None:
            await research.prepare(composer, assembled.engine, children, owner=research_owner)
        spill = _spill_of(assembled)
        tools, capability_of = composer._assembled_tools(spec_ref)
        if brain_skills is not None:
            from agentogami.hosts.brain_skill_roots import with_tools
            brain_skills = with_tools(brain_skills, tools)   # the admin page's checks name only tools the brain holds
        # 8. The root scope, after register: it fails closed without the policy's revision.
        spend_source = None
        if owns_run_limits(products, _test_world, _evaluation_case):
            # The brain's own runs take their spend limit from the operator's saved row when there is one (admin panel,
            # Spending limits), read at each run start in the start's unit; the file's `budget.per_run` is the default. Only the
            # brain host does (`owns_run_limits`): an evaluation, test-world or customer-agent kernel runs its spec as written.
            from agentogami.hosts.home_conversation import HOME_TURN_SPEND_MICRO
            from agentogami.kernel.budget.caps import saved_per_run

            async def spend_source(uow):
                saved = await saved_per_run(uow, uow.scope.client_id, currency)
                # A limit saved under the old floor must not refuse every Home turn; below today's floor it is not in force.
                return None if saved is None or saved < HOME_TURN_SPEND_MICRO else saved
        root_scope = RootScopeBinding(spec.policy, tools, limits, float(numbers.deadline_s), capability_of=capability_of,
                                      spend_source=spend_source)
        # 9. The deltas and the cursor stream.
        deltas = DeltaChannel()
        events = EventStream(host.units)
        # 10. The runtime.
        runtime = Runtime(
            units=host.units, spec_ref=spec_ref, core_release=composer.core_release, root_scope=root_scope,
            reject_pending=PendingActions(), currency=currency, emit=emit, assembler=composer,
            agent_check=composer.check, budget=budget, deltas=deltas, polling_tools=composer.polling_tools,
            execute_tools=composer.execute_tools,
            run_end=composer.end_run, clock=now, lease_s=settings.lease_s,
            # H1-12: a host on the wall clock may share its database with hosts whose clocks differ; a host given one
            # clock (tests, the reference harness) has no other clock to differ from.
            scan_grace_s=RECOVER_GRACE_S if clock is None else 0.0,
            approval_binding=composer.approval_binding,
            _close_refused=PendingActions().close_refused,
            _render_attachments=composer._render_attachments,
            _continuation_note=composer.continuation_note,
            _run_spec_resolver=composer.resolve_run_spec,
            _verification_status=composer.verification_status,
        )
        from agentogami.hosts.home_conversation import HOME_ONLY_TOOLS
        runtime._workspace_hidden = HOME_ONLY_TOOLS   # A design conversation is not offered the Home hand-off card
        if brain_services is not None and brain_services.is_designer(spec):
            # Nor, at prompt p13, Home's own reads of the person's other agents (offered in Home, where they are its work)
            runtime._workspace_hidden = HOME_ONLY_TOOLS | frozenset(brain_services.design_hidden_tools)
            offered = brain_services.design_offered_tools
            if offered is not None:   # At p14, every held tool outside the pack's fixed list is hidden too (only takes away)
                runtime._workspace_hidden |= (frozenset(tool.name for tool in tools) - frozenset(offered)
                                              - frozenset(brain_services.design_unlisted_tools))
        runtime._principal_hidden = staff_only_hidden(authority, tools)   # A person who is not staff is not offered them
        if "tasks" in spec.capabilities:
            from agentogami.hosts.task_starter import TaskStarter
            TaskStarter(runtime, authority=authority, tools=tools, controls=task_controls,
                        verification=verification)
        from agentogami.hosts.quality_starter import EvaluationOwnership
        if _draft_trial is not None:
            await _draft_trial.mount(runtime, authority=authority)   # RF-18b: this kernel selects only its own trial session
        elif _evaluation_case is None:
            EvaluationOwnership().install(runtime)
        else:
            await _evaluation_case.mount(runtime,tools=tools,authority=authority)
        from agentogami.hosts.spec_routing import _SpecRoutes
        routes = _SpecRoutes(runtime, composer, spec, host.units,
            _target_ref=None if _test_world is None else _test_world.target_ref)
        routes._builder_runs = builder_runs
        if _draft_trial is not None:
            routes._draft_trial = _draft_trial   # RF-18b: the one trial session these routes may resolve (`_for_run`)
        if _test_world is None:
            routes._woocommerce_configured = _woocommerce is not None or CATALOG.get("woocommerce") != "agentogami.capabilities.woocommerce.descriptor:descriptor"  # D5: the clean refusal at a designed build
        if widget is not None and getattr(_woocommerce, '_bind_verified_customer', None) is not None:
            # 05.53 F6: the worker binds a signed visitor's verified customer around each segment of the visitor's run.
            from agentogami.hosts.delivery_widget import segment_binding
            routes._segment_binding = segment_binding(host.units, _woocommerce)
        if _test_world is not None and spec.audience == 'customer' and 'woocommerce' in spec.capabilities and getattr(_woocommerce, '_bind_verified_customer', None) is not None:
            # ladder: an evaluation world's runs are the owner's, but a customer agent's shop tools exist only for a bound
            # customer: the world's one made-up customer is bound around each segment (against scratch data only).
            from agentogami.hosts.delivery_widget import EVALUATION_WORLD_CUSTOMER, segment_binding
            routes._segment_binding = segment_binding(host.units, _woocommerce, customer=EVALUATION_WORLD_CUSTOMER)
        if quality is not None:
            quality.candidates.routes = routes
        routes._designed_plans = designed_plans
        if research is not None:
            routes._research_plan = research
            research.bind(runtime, authority, routed_runtime=routes, owner=research_owner)
        if brain_services is not None:
            brain_services.routes = routes
        recovery_factory = OperationRecovery if requirements is None else requirements.reconciler
        recovery = recovery_factory(
            host.units, settings.client_id, authority=composer._authority,
            bind=routes._recovery_binding, fence=routes._fence_recovered,
            deps=runtime._recovery_deps, budget=budget, spec_ref=spec_ref, clock=now,
            _run_spec_resolver=runtime._resolve_run_spec, _quarantined=routes._is_quarantined,
            **({} if _task_sandbox is None else {'_execution_recovery':
                _task_execution_recovery(host.units, routes._fence_recovered, now, _task_sandbox)}),
        )
        queue = None if requirements is None else requirements.operator_queue(
            host.units, composer._authority, clock=now)
        # 03.08: before the worker can claim, invalidate approvals against the
        # actual composed registry (including SDK/capability contributions).
        registry = composer._entry(assembled.engine).kernel.registry
        if knowledge is not None:
            knowledge.service.registry = registry  # ingest_document resolves artifacts through the composed registry
            if products is not None:   # a source the client removed leaves the workspace's draft in the same action
                from agentogami.hosts.knowledge_removal import removal_follower
                knowledge.service.removed = removal_follower(host.units, products)
        if "trg" in spec.capabilities:
            # W11b (H2-09): the served agent's schedules fire. The scheduler binds the native runtime (as the
            # 04.81 tests do; a hook set on the routing facade would shadow it) and the scanner's pass ticks it, so every
            # door that runs this host fires them: Go live's app container, the appliance, a code export.
            from agentogami.hosts.trigger_scheduler import TriggerScheduler
            TriggerScheduler(runtime, preflight=composer._triggers, registry=registry)
        await routes.sweep_deadlines()
        await routes.sweep_approvals()
        # 11. The outbox relay, stopped before the engine is disposed (bootstrap's block encloses this one).
        relay = OutboxRelay(host.units, LogExporter(logging.getLogger(EVENTS_LOGGER)), settings.client_id)
        stop = asyncio.Event()
        task = asyncio.get_running_loop().create_task(relay.run_relay(stop), name=RELAY_TASK_NAME)
        stack.push_async_callback(_stop_relay, stop, task)
        platform_mail = None
        if (products is not None and _test_world is None and email_host is not None and email_host.relay is None
                and email_host._spec_owner is not None):
            # This platform sends the email of the agents its Go live serves (only where it serves agents)
            from agentogami.hosts.email_platform import platform_mail_for
            platform_mail = platform_mail_for(email=email_host, products=products, composer=composer,
                                              client_id=settings.client_id, origin=None if deploy.identity.google is None
                                              else deploy.identity.google.public_origin)
            if platform_mail is not None:
                mail_stop = asyncio.Event()
                mail_task = asyncio.get_running_loop().create_task(platform_mail.run(mail_stop), name="platform-email")
                stack.push_async_callback(_stop_relay, mail_stop, mail_task)
        platform_tokens = None
        if products is not None and _test_world is None and brain_services is not None and client_mcp is not None:
            # This platform answers its Go live agents' asks for their signed-in MCP servers' tokens (hosts/mcp_token_platform.py)
            from agentogami.hosts.mcp_token_platform import platform_tokens_for
            platform_tokens = platform_tokens_for(products=products, composer=composer, credentials=credentials,
                                                  authority=authority, client_id=settings.client_id, client_root=client.root)
            if platform_tokens is not None:
                tokens_stop = asyncio.Event()
                tokens_task = asyncio.get_running_loop().create_task(platform_tokens.run(tokens_stop), name="platform-mcp-tokens")
                stack.push_async_callback(_stop_relay, tokens_stop, tokens_task)
        # 12. Bound and yielded; the stack releases in reverse.
        kernel = Kernel(
            host=host, client=client, spec=spec, spec_ref=spec_ref, limits=limits, clock=now,
            http_client=http_client, budget=budget, composer=composer, spill=spill, root_scope=root_scope,
            deltas=deltas, events=events, runtime=routes, relay=relay, recovery=recovery,
            act_requirements=requirements, operator_queue=queue,
            _spec_routes=routes,
            _products=products,
            _research_plan=research,
            _brain_services=brain_services,
            _test_world=_test_world,
            _knowledge=knowledge,
            _woocommerce=woo_built,
            # S10: the sandbox route's write port and the adapter's staging root, for the deletion route's port proof.
            _retirement_ports=SimpleNamespace(
                sandbox_writes=() if _task_sandbox is None else (owned_writes,),
                staging_root=None if _task_sandbox is None else _task_sandbox.options['staging_root']),
            _quality_evaluation=quality_evaluation,
            _identity=identity_registry,
            _dynamic_identity=dynamic,
            _developer_gateway=developer_gateway,
            _owner_access=owner_access,
            _code_sandbox=_code_sandbox,
            _tool_runner=tool_runner,
            _brain_skills=brain_skills,
            _email=email_host,
            _platform_mail=platform_mail,
        )
        if owns_run_limits(products, _test_world, _evaluation_case):
            # RF-18b (review round 1, I1): the brain host's scanner ends abandoned trials of unbuilt drafts (hosts/draft_trial.py)
            from agentogami.hosts.draft_trial import TrialSweep
            routes._trial_sweep = TrialSweep(kernel)
        # 98-W: the scanner's evaluation hook, only on a quality-enabled internal source kernel with
        # tasks (the driver needs TaskStarter); never on an evaluation's own target or test-world host.
        if (quality_evaluation is not None and _evaluation_case is None and _test_world is None
                and spec.audience == 'internal' and runtime._task_starts is not None):
            from agentogami.hosts.quality_scan import QualityEvaluationScan
            evaluations = QualityEvaluationScan(kernel, products=products)
            runtime._evaluation_scan = evaluations
            quality_evaluation.given_up = evaluations.given_up   # bakery review (D4a): a given-up job never blocks
            stack.push_async_callback(evaluations.stop)
            if quality is not None:
                # The independent case writer a staged set gets its cases from the client's own words from (the same source
                # kernel with tasks: its one request runs under the committed build's improvement task)
                from agentogami.hosts.quality_client_requests import ClientRequestWriter
                quality.client_requests = ClientRequestWriter(kernel, products)
                quality.gate_now = _gate_now(kernel, products, authority)   # The retire tool's result states the gate
                quality.sample_world_of = _sample_world_of(kernel, products)   # stage_quality_fixture's sample_world
        yield kernel


def _sample_world_of(kernel, products):
    """`(identity, workspace_id) -> async reader`, the made-up world get_sample_world reads (the same reader, the same inputs),
    for stage_quality_fixture's `sample_world: true`. Imported at the first call, as `_gate_now`'s designer flow is."""
    def of(identity, workspace_id):
        from agentogami.hosts.brain_designer_tools import sample_world
        return sample_world(identity, workspace_id, units=kernel.host.units, products=products, kernel_of=lambda: kernel)
    return of


def _gate_now(kernel, products, authority):
    """`async (principal, workspace_id) -> str`, the test's gates the review card computes now (DesignerFlow.gate_now; a report). The
    designer flow is built at the first call, so a host that never retires a case never imports the brain's designer modules."""
    async def read(principal, workspace_id):
        from agentogami.hosts.brain_designer_facts import designer_flow_for
        return await designer_flow_for(kernel, products, authority).gate_now(principal, workspace_id)
    return read


def _task_execution_recovery(units, fence, clock, sandbox):
    from agentogami.hosts.execution import ExecutionRecovery
    return ExecutionRecovery(units, fence=fence, clock=clock, backend=sandbox.backend)


async def _require_digest_request_keys(host: Host) -> None:
    """Refuse to open on a schema before contract migration 0030, before any kernel write.

    This release hashes every request key (`request_keys.request_key_digest`). On a pre-0030 schema the stored
    keys are raw: a replay would miss and admit a second run, and 0030 would later hash the new digests again.
    `erased_runs` is created in the same transaction that converts the keys, so it exists only once the
    conversion has committed. The probe reads no rows; a missing relation is the existing `DatabaseNotMigrated`.
    """
    try:
        async with host.engine.connect() as connection:
            await connection.execute(text("SELECT 1 FROM erased_runs LIMIT 0"))
        return
    except sa_exc.ProgrammingError as error:
        if not schema_is_behind(error):
            raise
    raise DatabaseNotMigrated()


async def _register(composer: Composer, spec: AgentSpec) -> SpecRef:
    """`composer.register(spec)`, with a database whose schema is behind the code named as such."""
    try:
        return await composer.register(spec)
    except sa_exc.ProgrammingError as error:
        if not schema_is_behind(error):
            raise
    # Raised outside the `except` (bootstrap's pattern), so the driver's error, which names the schema's tables,
    # is not chained to it.
    raise DatabaseNotMigrated()


def _spill_of(agent: Any) -> ArtifactSpill:
    """The spill of the agent's kernel capability (C8: a host always passes the artifact store and the fence)."""
    [capability] = [cap for cap in agent.engine.root_capability.capabilities if isinstance(cap, KernelToolCapability)]
    if not isinstance(capability.spill, ArtifactSpill):
        raise RuntimeError("the kernel's spill is not set: the host passes the artifact store and runtime's fence")
    return capability.spill


async def _stop_relay(stop: asyncio.Event, task: asyncio.Task[None]) -> None:
    """Stop the relay: `stop` set, the task cancelled (a pass in flight releases its lock on the cancel) and
    awaited. `asyncio.wait` never raises the task's own end. A cancel of the caller while it waits is not
    swallowed, but the wait is finished first: the exit stack goes on to dispose the engine, and the relay must
    not be giving its lock back on a disposed engine. A relay that had already failed is logged by its error's
    type."""
    stop.set()
    task.cancel()
    try:
        await asyncio.wait({task})
    except asyncio.CancelledError:
        await asyncio.wait({task})  # the same wait again; the task's own cancel was sent above
        raise
    if not task.cancelled() and task.exception() is not None:
        logger.warning("outbox relay: it had stopped on its own (%s)", type(task.exception()).__name__)
