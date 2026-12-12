"""05.18 private host routing over Composer's existing immutable snapshots.

Hermes@0a374d167 gateway/run.py:GatewayRunner.__init__ constructs shared services
once. reference stored_content_service.py:get_owned uses retained identity
before content lookup. Here the only run selector is the persisted client/hash;
no caller-supplied SpecRef becomes admission authority.
"""
from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from datetime import timedelta

from sqlalchemy import select

from agentogami.contracts import (
    TERMINAL_RUN_STATUSES, GuardViolation, IncompatibleContract, Limits, Scope, SpecRef, SpecRejected,
)
from agentogami.hosts.refusals import _refused_at
from agentogami.kernel.compose import load_profile
from agentogami.kernel.compose.load import spec_hash
from agentogami.kernel.policy.content import policy_content
from agentogami.kernel.policy.revisions import revision_of
from agentogami.kernel.policy.root import RootScopeBinding
from agentogami.kernel.runtime import Runtime
from agentogami.kernel.state import tables
from agentogami.kernel.state.erased import require_not_erased
from agentogami.kernel.state.request_keys import request_key_digest

_log = logging.getLogger(__name__)
# RF-18b: the session namespace of a trial run of an unbuilt draft (hosts/draft_trial.TRIAL_PREFIX; a test pins them equal).
TRIAL_PREFIX = "trial:"


def _ref_key(ref):
    return ref.client_id, ref.name, ref.version, ref.spec_hash


def _numbers(spec):
    numbers = load_profile(spec.profile).run_limits(spec)
    return numbers, Limits(model_requests=numbers.model_requests, tool_calls=numbers.tool_calls,
        active_time_s=float(numbers.active_time_s), policy_denials=numbers.max_policy_denials,
        spend=spec.budget.per_run_micro)




def _controls_refusal(draft, deployment, *, designed: bool = False) -> str:
    """The refusal names each task
    control that differs, with the deployment's value and the draft's.

    A designed agent (the designer's paths) is told the one operation that works, `remove_capability tasks`: tasks with
    the deployment's values would pass here and then be refused by every delivery door (`sandbox_service.refusal`: exec and
    tasks are the brain's own). Any other candidate (a stored run, generic routing) is told what is wrong and no operation."""
    mine, theirs = _task_controls(draft) or {}, _task_controls(deployment) or {}
    fields = sorted(key for key in set(mine) | set(theirs) if mine.get(key) != theirs.get(key))
    named = "; ".join(f"{key}: the deployment's is {theirs.get(key)!r}, the draft's {mine.get(key)!r}" for key in fields[:6])
    if draft is not None and designed:
        why = "a built agent has no tasks capability (tasks are the brain's own): send remove_capability tasks"
    elif draft is not None:
        why = "the candidate carries task controls of its own"
    else:
        why = ("the candidate has no tasks capability, and this deployment runs one without it only as a designed agent "
               "(assist, act, or operator with the code sandbox)")
    return "candidate task controls differ from deployment" + (f" ({named})" if named else "") + f": {why}"


def _designed_without_tasks(spec) -> bool:
    """A designed agent without tasks that this deployment may run (05.18): assist or act, or the operator a design with
    the code sandbox is built as (`buildspec_destination.derived_profile`). Without tasks its runtime gets no
    TaskStarter. Shared by the designed and the persisted-run allowances of `bounded`, so the two cannot drift."""
    profile = spec.profile.value
    return "tasks" not in spec.capabilities and (
        profile in ("assist", "act") or (profile == "operator" and "code_sandbox" in spec.capabilities))


def _task_controls(config):
    """A tasks configuration without `todo_tool` (the brain at p13 switches todo_write off; a designed agent's own tool list
    may differ), so the deployment's task controls are compared alone."""
    return None if config is None else {key: value for key, value in dict(config).items() if key != "todo_tool"}
class _SpecRoutes:
    """One deployment's cache and worker facade; no background tasks of its own."""

    def __init__(self, default, composer, spec, units, *, _target_ref=None):
        # 04.97 / only the trusted test-world host supplies this pin.
        # It cannot turn an unrelated default runtime into a target runtime.
        if _target_ref is not None and (type(_target_ref) is not SpecRef or _target_ref != default._spec_ref):
            raise SpecRejected({"refusals": ["pinned test world target differs from default runtime"]})
        self._target_ref = _target_ref
        self.default, self.composer, self.spec, self.units = default, composer, spec, units
        default._spec_isolated = True
        self._runtimes = {_ref_key(default._spec_ref): default}
        self._binding_lock = asyncio.Lock()
        self._research_plan = None
        self._persisted_assembly = ContextVar('persisted_spec_assembly', default=None)
        self._refused, self._warned, self.unassemblable = {}, set(), {}  # P113: spec_hash -> why, run ids named, last view
        self._approved_target = ContextVar('approved_designed_target', default=None)
        # The Studio host's `builder_runs.BuilderRunAuthority`, set by its wiring (None elsewhere), and the built agents its rule
        # covers by runtime key: a person who builds the agent runs its code sandbox here as its live team chat does.
        self._builder_runs, self._builder_specs = None, {}

    def __getattr__(self, name):
        return getattr(self.default, name)

    async def register(self, spec):
        if "woocommerce" in spec.capabilities and not getattr(self, "_woocommerce_configured", True):
            # D5: a deployment with no shop binding cannot compose this spec; say so before anything is written.
            raise SpecRejected({"refusals": ["capability woocommerce: this deployment has no WooCommerce shop configured "
                                             "(deploy/<env>.woocommerce.yaml names the shop and its credential references)"]})
        # Only the host's trusted deployment policy may accompany compilation.
        # Close this read unit BEFORE register obtains its exclusive policy lock.
        if spec.policy != self.spec.policy:
            raise SpecRejected({"refusals": ["candidate policy differs from trusted deployment policy"]})
        async with self.units(Scope.system(self.default._spec_ref.client_id)) as uow:
            revision = await revision_of(uow, uow.scope.client_id, spec.policy)
            if revision is None or revision.model_dump(mode="json")["content"] != policy_content(spec.policy):
                raise SpecRejected({"refusals": ["deployment policy is not already registered"]})
        self.bounded(spec)
        ref = await self.composer.register(spec)
        await self.runtime_for(ref)
        return ref

    @contextmanager
    def _approved(self, ref):
        # The caller has captured an exact consumed build, current committed
        # proof, or durable human restore intent. Copied child-task contexts
        # cannot borrow this allowance.
        token = self._approved_target.set((_ref_key(ref), asyncio.current_task()))
        try:
            yield
        finally:
            self._approved_target.reset(token)

    def _approved_spec(self, spec):
        allowed = self.__dict__.get('_approved_target')
        value = None if allowed is None else allowed.get()
        return value is not None and value == ((self.default._spec_ref.client_id,
            spec.name, spec.version, spec_hash(spec)), asyncio.current_task())

    def _pinned_helper(self, spec):
        """W11c: `spec` is a helper child this host pinned for an assembled designed parent (`_designed_children`)."""
        keys = self.__dict__.get('_helper_keys')
        return bool(keys) and (self.default._spec_ref.client_id, spec.name, spec.version, spec_hash(spec)) in keys

    async def _designed_children(self, ref, spec, *, _persisted_run=False):
        """W11c (design 10.4): the pinned plan of a designed parent with helpers that this host serves among
        other specs (the brain's host: a build, a self-test's inspection, a person's try-out), with each helper registered
        and assembled. Returns (plan, owner, {child ref: engine}), or None for any other spec. The children are derived
        from `spec` itself (`designed_delegation.designed_children`) and must equal the plan's exact pins."""
        plans = self.__dict__.get('_designed_plans')
        if plans is None:
            return None
        entry = plans.entry(ref, spec)
        if entry is None:
            return None
        plan, owner = entry
        if numbers_depth(spec) > plans.deployment_max_depth:
            raise SpecRejected({"refusals": ["candidate exceeds deployment max_depth"]})
        engines = {}
        helper_keys = self.__dict__.setdefault('_helper_keys', set())
        for child_ref, child in plan.inputs.specs.items():
            helper_keys.add(_ref_key(child_ref))
            self.bounded(child, _persisted_run=_persisted_run)
            if await self.composer.register(child) != child_ref:
                raise SpecRejected({"refusals": ["registered helper differs from its pinned snapshot"]})
            engines[child_ref] = (await self.composer.assemble(child_ref)).engine
        return plan, owner, engines

    def bounded(self, spec, *, _persisted_run=False, _preparing_target=False):
        target = self.__dict__.get('_target_ref')
        if target is not None:
            self._check_target(SpecRef(client_id=target.client_id, name=spec.name,
                version=spec.version, spec_hash=spec_hash(spec)))
        numbers, limits = _numbers(spec)
        maximum, ceiling = _numbers(self.spec)
        # Only callers that resolved an existing run's stored client/hash may
        # retain a pre-task ASSIST/ACT surface. This never authorizes registration,
        # changes the immutable snapshot, or attaches a TaskStarter.
        historical_taskless = _persisted_run and _designed_without_tasks(spec)   # review I1: a sandbox build's runs too
        designing = _preparing_target or self._approved_spec(spec) or self._pinned_helper(spec)
        designed_taskless = designing and _designed_without_tasks(spec)
        if self._research_plan is not None:
            plan = self._research_plan
            if (not historical_taskless and spec != plan.parent
                    and not any(spec == child for child in plan.inputs.specs.values())):
                raise SpecRejected({"refusals": ["candidate is outside pinned research deployment"]})
            if numbers.max_depth > plan.deployment_max_depth:
                raise SpecRejected({"refusals": ["candidate exceeds deployment max_depth"]})
        profiles = ("assist", "act", "research", "operator")
        if (profiles.index(spec.profile.value) > profiles.index(self.spec.profile.value)
                or spec.budget.currency != self.spec.budget.currency
                or numbers.deadline_s > maximum.deadline_s
                or any(getattr(limits, field) > getattr(ceiling, field)
                       for field in ("model_requests", "tool_calls", "active_time_s", "policy_denials", "spend"))):
            raise SpecRejected({"refusals": ["candidate exceeds trusted deployment run ceiling"]})
        # Task admission uses the deployment's existing controls and budget guard.
        # A candidate cannot install a second set of task control semantics.
        # An exact checked research leaf may omit tasks entirely; it receives
        # no TaskStarter below. Other candidates retain identical controls.
        taskless_pinned_child = (self._research_plan is not None
            and "tasks" not in spec.capabilities
            and any(spec == child for child in self._research_plan.inputs.specs.values()))
        # Whether todo_write is offered (`todo_tool`) is a tool-list choice of one spec, never a task control
        if (_task_controls(spec.capabilities.get("tasks")) != _task_controls(self.spec.capabilities.get("tasks"))
                and not taskless_pinned_child and not historical_taskless and not designed_taskless):
            raise SpecRejected({"refusals": [_controls_refusal(spec.capabilities.get("tasks"), self.spec.capabilities.get("tasks"),
                                                               designed=bool(designing))]})
        return numbers, limits

    async def ceiling(self, spec):
        from agentogami.contracts import RunScope
        ref = SpecRef(client_id=self.default._spec_ref.client_id, name=spec.name,
                      version=spec.version, spec_hash=spec_hash(spec))
        # Composer asks for the ceiling again during assembly. Carry only this
        # task's exact validated persisted snapshot, never an instance-wide
        # switch that a concurrent candidate could borrow.
        numbers, limits = self.bounded(spec,
            _persisted_run=self._persisted_assembly.get() == _ref_key(ref))
        tools, _ = self.composer._assembled_tools(ref)
        return RunScope(allowed_tools=frozenset(tool.name for tool in tools), limits=limits,
                        depth=0, deadline=self.clock() + timedelta(seconds=numbers.deadline_s))

    async def runtime_for(self, ref):
        # Candidate/workspace refs never inherit a cached historical exception.
        self._check_target(ref)
        self.bounded(await self.composer._snapshot(ref))
        return await self._runtime_for(ref)

    def _check_target(self, ref):
        target = self.__dict__.get('_target_ref')
        plan = self.__dict__.get('_research_plan')
        # W11c: a designed target's own helpers are part of the target (pinned by the host from the target itself)
        helper = plan is not None and getattr(plan, 'designed', False) and ref in plan.inputs.specs
        if target is not None and ref != target and not helper:
            raise SpecRejected({"refusals": ["candidate differs from pinned test world target"]})

    async def _runtime_for(self, ref, *, _persisted_run=False):
        # Persisted/approved allowances and cached surfaces never bypass the pin.
        self._check_target(ref)
        key = _ref_key(ref)
        if key in self._runtimes:
            return self._runtimes[key]
        async with self._binding_lock:
            if key in self._runtimes:
                return self._runtimes[key]
            spec = await self.composer._snapshot(ref)
            numbers, limits = self.bounded(spec, _persisted_run=_persisted_run)
            if self._builder_runs is not None:
                from agentogami.hosts.builder_runs import gives_builder_scopes
                if gives_builder_scopes(spec):
                    self._builder_specs[key] = spec
            token = self._persisted_assembly.set(_ref_key(ref) if _persisted_run else None)
            try:
                designed = await self._designed_children(ref, spec, _persisted_run=_persisted_run)
                assembled = await self.composer.assemble(ref)
                if designed is not None and designed[0].policy is None:
                    await designed[0].prepare(self.composer, assembled.engine, designed[2], owner=designed[1])
            finally:
                self._persisted_assembly.reset(token)
            tools, capability_of = self.composer._assembled_tools(ref)
            base = self.default
            runtime = Runtime(units=self.units, spec_ref=ref, core_release=base._core_release,
                root_scope=RootScopeBinding(spec.policy, tools, limits, float(numbers.deadline_s),
                                           capability_of=capability_of),
                reject_pending=base._reject_pending, currency=base._currency, emit=base._emit,
                assembler=self.composer, agent_check=base._agent_check, budget=base._budget,
                deltas=base._deltas, polling_tools=base._polling_tools, execute_tools=base._execute_tools, run_end=base._run_end,
                clock=base.clock, lease_s=base._lease.total_seconds(), scan_grace_s=base._scan_grace.total_seconds(),
                approval_binding=base._approval_binding, _close_refused=base._close_refused,
                _render_attachments=base._render_attachments, _continuation_note=base._continuation_note,
                _child_authorize=base._child_authorize, _run_spec_resolver=base._run_spec_resolver,
                _verification_status=self.composer.verification_status)
            runtime._spec_isolated = True
            if designed is not None and designed[0].runtime is None:
                # W11c: the parent's own runtime admits its children (ChildAdmissionAuthorization under the plan's pins)
                designed[0].bind(runtime, self._designed_plans.authority, routed_runtime=runtime, owner=designed[1])
            # One in-process signal map, including cancellation of descendant trees.
            runtime._held = base._held
            runtime._run_ownership = base._run_ownership
            runtime._workspace_hidden = base._workspace_hidden   
            runtime._principal_hidden = base._principal_hidden
            if base._task_starts is not None and "tasks" in spec.capabilities:
                from agentogami.hosts.task_starter import TaskStarter
                TaskStarter(runtime, authority=base._task_starts.authority, tools=tools,
                            controls=base._task_starts.controls, verification=base._task_starts.verification)
            if runtime._run_ownership is not None:
                runtime._run_ownership.install(runtime)
            self._runtimes[key] = runtime
            return runtime

    def evict(self, refs) -> int:
        """item 10: drop the cached runtimes and composer surfaces of `refs`, never the default
        deployment's own. Memory only, rebuildable on demand; returns how many runtimes were dropped."""
        default = _ref_key(self.default._spec_ref)
        dropped = 0
        for ref in refs:
            if _ref_key(ref) == default:
                continue
            if self._runtimes.pop(_ref_key(ref), None) is not None:
                dropped += 1
            plans = self.__dict__.get('_designed_plans')
            dropped_plan = None if plans is None else plans.drop(ref)
            if dropped_plan is not None:
                # W11c review 1: the parent's pinned sub-agents go with it (their runtimes, surfaces and allowance keys)
                helper_keys = self.__dict__.get('_helper_keys', set())
                for child_ref in dropped_plan.inputs.specs:
                    helper_keys.discard(_ref_key(child_ref))
                    self._runtimes.pop(_ref_key(child_ref), None)
                    self.composer.evict(child_ref)
            self.composer.evict(ref)
        return dropped

    def _refuse_trial(self, run):
        """RF-18b (manager decisions 3 and 4): a trial run of an unbuilt draft (session `trial:`) is resolved only by the routes of
        its own trial kernel (`open_kernel(_draft_trial=)`, which owns exactly that session). Any other host answers it as a run
        that is not there: it never composes the draft's spec, so never with live adapters, and no person resumes, continues,
        approves or reads it by id."""
        if run.session_id.startswith(TRIAL_PREFIX):
            trial = self.__dict__.get('_draft_trial')
            if trial is None or trial.session_id != run.session_id:
                from agentogami.contracts import NotFound
                raise NotFound('no owned run')

    async def _refuse_trial_id(self, run_id, actor):
        """`_refuse_trial` for the person's reads and stop of a run by id (the API's GET, events, inspect and cancel)."""
        from agentogami.contracts import NotFound
        from agentogami.kernel.policy import scope_of
        async with self.units(scope_of(actor)) as uow:
            await require_not_erased(uow, run_id)  # S5: the receipt wins before any `runs` decode
            try:
                run = await uow.runs.get(run_id)
            except NotFound:
                return   # the runtime's own answer follows
            self._refuse_trial(run)

    async def result(self, run_id, actor, *args, **kwargs):
        await self._refuse_trial_id(run_id, actor)
        return await self.default.result(run_id, actor, *args, **kwargs)

    async def inspect(self, run_id, actor, *args, **kwargs):
        await self._refuse_trial_id(run_id, actor)
        return await self.default.inspect(run_id, actor, *args, **kwargs)

    async def cancel(self, run_id, actor, *args, **kwargs):
        await self._refuse_trial_id(run_id, actor)
        return await self.default.cancel(run_id, actor, *args, **kwargs)

    async def _for_run(self, run_id, scope=None):
        async with self.units(scope or Scope.system(self.default._spec_ref.client_id)) as uow:
            await require_not_erased(uow, run_id)  # S8: resume/cancel/approval of an erased run, before any decode
            run = await uow.runs.get(run_id)
            self._refuse_trial(run)
            ref = await self.composer.resolve_run_spec(uow, run.client_id, run.spec_hash)
        return await self._runtime_for(ref, _persisted_run=True)

    async def _retained(self, runtime, call, *args, **kwargs):
        # Runtime execution and approval fidelity reassemble the stored spec.
        # Retain the exact trusted run identity across those awaits as well as
        # startup assembly; reset even on cancellation or refused recovery.
        token = self._persisted_assembly.set(_ref_key(runtime._spec_ref))
        try:
            with self._builder_running(runtime):
                return await call(*args, **kwargs)
        finally:
            self._persisted_assembly.reset(token)

    @contextmanager
    def _builder_running(self, runtime):
        """While a run of a built agent the builder rule covers is handled, the Studio host's authority answers its builder as
        `builder_runs.as_builder` (hosts/builder_runs.py); nothing on any other host or for any other agent."""
        spec = self._builder_specs.get(_ref_key(runtime._spec_ref))
        if self._builder_runs is None or spec is None:
            yield
            return
        with self._builder_runs.running(spec):
            yield

    async def _builder_principal(self, runtime, principal):
        """The principal a new run of `runtime`'s built agent is admitted with for the route's `principal`: widened by the
        builder rule (hosts/builder_runs.py) on the Studio host for an agent it covers, else `principal` itself."""
        spec = self._builder_specs.get(_ref_key(runtime._spec_ref))
        if self._builder_runs is None or spec is None:
            return principal
        return await self._builder_runs.principal(spec, principal)

    @asynccontextmanager
    async def _recovery_binding(self, spec_ref, run, operation, deps):
        """`Composer.recovery_binding` under the persisted-run allowance of `run`'s own stored spec, as `_retained` gives
        execution (review F2 of P113): the scanner calls `reconcile_admitted` outside `_retained`, so without it a
        historical taskless ASSIST/ACT run on a deployment that now has `tasks` was refused ("task controls differ") and
        its write was never looked up. The allowance never covers another snapshot than the run's own."""
        if (spec_ref.client_id, spec_ref.spec_hash) != (run.client_id, run.spec_hash):
            raise GuardViolation("recovery spec differs from admitted run")
        token = self._persisted_assembly.set(_ref_key(spec_ref))
        try:
            async with self.composer.recovery_binding(spec_ref, run, operation, deps) as binding:
                yield binding
        finally:
            self._persisted_assembly.reset(token)

    async def _start_authenticated(self, principal, session_id, input, request_key, supersede=False,
                                   *, mode="work", attachment_refs=(), _workspace=None, **private):
        from agentogami.hosts.workspace_sessions import owned_workspace, register_owned_workspace
        from agentogami.hosts.workspace_binding import binding_guard
        from agentogami.hosts.erased_replay import refuse_erased_start
        from agentogami.hosts.home_conversation import is_home_session
        # BF.1 (brain-first-studio §3.1): a `report:` session is the quality scanner's alone (BF.5 admits through
        # `_start_with_origin`), and a `home:` session is admitted only as the person's own Home turn: Chat mode, narrowed.
        if session_id.startswith(("report:", TRIAL_PREFIX)) or (session_id.startswith("home:") and not (
                is_home_session(principal, session_id) and mode == "chat" and private.get("_narrow") is not None
                and private.get("_narrow_tools") is not None)):
            from agentogami.contracts import NotFound
            raise NotFound("no owned session")
        # S5: an erased request key is answered from its receipt before any workspace filesystem lookup.
        await refuse_erased_start(self.units, principal, session_id, input, request_key, supersede,
            mode=None if private.get("_selected_mode") else mode, attachment_refs=attachment_refs)
        workspace = _workspace
        if session_id.startswith(('agent:', 'brain:', 'session_')):
            workspace = await owned_workspace(self._products, self.units, principal, session_id)
        if workspace is not None:
            async with binding_guard(self.units, principal, workspace.workspace_id) as binding_uow:
                workspace = await register_owned_workspace(self._products, self.units, principal,
                    workspace.workspace_id, binding_uow=binding_uow)
                return await self._start_bound(principal, session_id, input, request_key, supersede,
                    mode=mode, attachment_refs=attachment_refs, _workspace=workspace, **private)
        return await self._start_bound(principal, session_id, input, request_key, supersede,
            mode=mode, attachment_refs=attachment_refs, _workspace=workspace, **private)

    async def _start_bound(self, principal, session_id, input, request_key, supersede=False,
                          *, mode="work", attachment_refs=(), _workspace=None, **private):
        from agentogami.kernel.policy import scope_of
        from agentogami.hosts.workspace_sessions import owned_workspace
        runtime = self.default
        # Owner-bound namespaces are always selected at the host, including
        # ordinary question replies through POST /sessions/{id}/runs.
        if session_id.startswith("agent:"):
            from brain.ext.workspace import WorkspaceError  # 05.49: a designed-agent session exists only with the product layer
            workspace = await owned_workspace(self._products, self.units, principal, session_id)
            if workspace is None:
                raise WorkspaceError("unknown designed-agent session")
            _workspace = workspace
            def binding():
                store = self._products.owned(principal, workspace.workspace_id)
                with store.writer(workspace.workspace_id):
                    self._products.owned(principal, workspace.workspace_id)
                    from agentogami.hosts.committed_build import read_committed_build
                    try:
                        return read_committed_build(store, workspace.workspace_id, principal,
                            store.status(workspace.workspace_id), client_root=self.composer._client_root)
                    except WorkspaceError:
                        raise
                    except (OSError, ValueError, KeyError, TypeError, AttributeError):
                        raise WorkspaceError('committed build is unavailable or unsafe') from None
        # A replay uses the immutable original runtime even after a rebuild.
        # Runtime still compares the entire fingerprint and owner under reserve.
        async with self.units(scope_of(principal)) as uow:
            requests, runs = tables.run_requests, tables.runs
            prior = (await uow.session.execute(select(requests.c.run_id).where(
                requests.c.client_id == principal.client_id, requests.c.tenant_id == principal.tenant_id,
                requests.c.subject_id == principal.subject_id,
                requests.c.request_key == request_key_digest(request_key),
            ))).scalar_one_or_none()
            replayed = prior is not None
            if prior is None and session_id.startswith("session_"):
                prior = (await uow.session.execute(select(runs.c.run_id).where(
                    runs.c.client_id == principal.client_id, runs.c.tenant_id == principal.tenant_id,
                    runs.c.session_id == session_id,
                ).order_by(runs.c.created_at.desc(), runs.c.run_id.desc()).limit(1))).scalar_one_or_none()
            if prior is not None:
                await require_not_erased(uow, prior)  # S5: the receipt wins before the Run/spec decode
                stored = await uow.runs.get(prior)
                if (stored.principal.subject_id, stored.principal.kind) != (principal.subject_id, principal.kind):
                    from agentogami.contracts import NotFound
                    raise NotFound("no owned session")
                ref = await self.composer.resolve_run_spec(uow, stored.client_id, stored.spec_hash)
        if prior is not None:
            runtime = await self._runtime_for(ref, _persisted_run=True)
        elif session_id.startswith("agent:"):
            from agentogami.contracts import AgentSpec
            captured = await asyncio.to_thread(binding)
            _, ref, manifest = captured
            if await self.composer._snapshot(ref) != AgentSpec.model_validate(manifest['spec']):
                raise WorkspaceError('registered spec differs from committed build provenance')
            with self._approved(ref):
                runtime = await self.runtime_for(ref)
                # Assembly awaited outside the filesystem writer. Recheck both
                # owner and committed binding immediately before admission.
                if await asyncio.to_thread(binding) != captured:
                    raise WorkspaceError('workspace build changed during admission; retry')
                # The person's own built agent, which the route proved is theirs: the builder rule (hosts/builder_runs.py)
                principal = await self._builder_principal(runtime, principal)
                return await runtime._start_authenticated(principal, session_id, input, request_key, supersede,
                    mode=mode, attachment_refs=attachment_refs, _workspace=_workspace, **private)
        start = runtime._start_authenticated
        if prior is not None:
            if _workspace is not None:
                await asyncio.to_thread(self._products.owned, principal, _workspace.workspace_id)
                if not replayed:
                    from agentogami.hosts.workspace_binding import require_unretired
                    await asyncio.to_thread(require_unretired, self._products, principal, _workspace.workspace_id, ref)
            return await self._retained(runtime, start, principal, session_id, input, request_key, supersede,
                mode=mode, attachment_refs=attachment_refs, _workspace=_workspace, **private)
        return await start(principal, session_id, input, request_key, supersede,
            mode=mode, attachment_refs=attachment_refs, _workspace=_workspace, **private)

    async def _fence_recovered(self, uow, fence):
        await require_not_erased(uow, fence.run_id)
        run = await uow.runs.get(fence.run_id)
        self._refuse_trial(run)
        # A quarantined run's recovered generation is pure SQL and needs no spec (P113). Only a hash `_all` quarantined
        # (its pinned snapshot did not resolve or compose) goes spec-free: any other refusal, such as the pin or the
        # deployment ceiling, propagates as before.
        if run.spec_hash in self._refused:
            runtime = self.default.spec_free()
        else:
            ref = await self.composer.resolve_run_spec(uow, run.client_id, run.spec_hash)
            runtime = await self._runtime_for(ref, _persisted_run=True)
        return await self._retained(runtime, runtime._fence_recovered, uow, fence)

    async def _surface_for_run(self, uow, run):
        """This persisted run's assembled surface, one check: its registry resolves the run's tools and, its
        `exact_approval` names the tools approved only by their own exact card (never a session grant)."""
        self._refuse_trial(run)
        ref = await self.composer.resolve_run_spec(uow, run.client_id, run.spec_hash)
        await self._runtime_for(ref, _persisted_run=True)
        return self.composer._assembled_surface(ref)

    async def approvals_decided(self, run_id, scope):
        runtime = await self._for_run(run_id, scope)
        return await self._retained(runtime, runtime.approvals_decided, run_id, scope)

    async def resume(self, run_id, actor):
        from agentogami.kernel.policy import scope_of
        runtime = await self._resumable_for_run(run_id, scope_of(actor))
        return await self._retained(runtime, runtime.resume, run_id, actor)

    async def _resumable_for_run(self, run_id, scope):
        """`_for_run` for a resume: a run whose pinned spec this build cannot assemble is answered as a run another release
        wrote (`IncompatibleContract`, 409 `incompatible_contract`), never as a raw `SpecRejected` (design 12.6; root
        decision 2026-10-22, see ). Nothing is written. Only a quarantined hash is answered so: any other refusal (the
        pin, the deployment ceiling) propagates as before."""
        if await self._spec_hash_of(run_id, scope) in self._refused:
            raise IncompatibleContract("a pinned spec this release cannot assemble", "a spec this release assembles")
        return await self._for_run(run_id, scope)

    async def _spec_hash_of(self, run_id, scope=None):
        async with self.units(scope or Scope.system(self.default._spec_ref.client_id)) as uow:
            await require_not_erased(uow, run_id)
            run = await uow.runs.get(run_id)
            self._refuse_trial(run)
            return run.spec_hash

    async def _all(self):
        if self._target_ref is not None:
            return (self.default,)
        runs, ops = tables.runs, tables.operations
        # P26: only the specs that still have work. Every caller (claim, expired leases, reconciliation, the deadline and
        # approval sweeps) reads non-terminal runs, plus a cancelled run whose operation has an unknown outcome
        # (Runtime.reconciliation_candidates). Composing every spec that ever ran made an upgrade that changed a pinned
        # skill refuse to start over finished runs alone; a finished run's own spec is still composed on demand (_for_run).
        unresolved = select(ops.c.op_id).where(
            ops.c.run_id == runs.c.run_id, ops.c.client_id == runs.c.client_id, ops.c.tenant_id == runs.c.tenant_id,
            ops.c.status.in_(("admitted", "unknown"))).exists()
        async with self.units(Scope.system(self.default._spec_ref.client_id)) as uow:
            held = (await uow.session.execute(select(runs.c.spec_hash, runs.c.run_id).where(
                runs.c.client_id == uow.scope.client_id,
                runs.c.status.notin_(sorted(status.value for status in TERMINAL_RUN_STATUSES)) | unresolved,
                # RF-18b: a trial run's draft spec is composed only by its own trial kernel (`_refuse_trial`)
                ~runs.c.session_id.startswith(TRIAL_PREFIX, autoescape=True),
            ).order_by(runs.c.run_id))).all()
            by_hash = {}
            for digest, run_id in held:
                by_hash.setdefault(digest, []).append(str(run_id))
            refs = {}
            for digest in by_hash:
                if digest in self._refused:
                    continue  # this build cannot assemble it; the process's bytes do not change, so no second try
                try:
                    refs[digest] = await self.composer.resolve_run_spec(uow, uow.scope.client_id, digest)
                except SpecRejected as error:
                    self._refuse(digest, error)
        for digest, ref in refs.items():
            try:
                await self._runtime_for(ref, _persisted_run=True)
            except SpecRejected as error:
                self._refuse(digest, error)
        self.unassemblable = {digest: {"reason": reason, "runs": by_hash[digest]}
                              for digest, reason in self._refused.items() if digest in by_hash}
        for digest, entry in self.unassemblable.items():
            fresh = [run_id for run_id in entry["runs"] if run_id not in self._warned]
            if fresh:
                self._warned.update(fresh)
                _log.warning("run(s) %s are left as they are and not resumed: %s (spec %s)",
                             ", ".join(fresh), entry["reason"], digest[:12])
        return tuple(runtime for key, runtime in self._runtimes.items()
                     if key[3] not in self._refused)

    def _refuse(self, digest, error):
        """Remember that this build cannot assemble `digest`'s spec, and why: the refused paths, never a value."""
        # root decision 2026-10-22, see such a run is never resumed (a resume is 409 `incompatible_contract`), never
        # replayed and never deleted. If its worker died (lease expired) the scanner recovers it spec-free (`Runtime.recover`,
        # generation + 1: `interrupted`), its admitted writes become `unknown` with no lookup and no resend (I7), and it ends
        # `needs_reconciliation` when a write is unknown (`interrupted` otherwise). Cancel then ends it. It is named in a
        # warning and in `unassemblable`.
        self._refused[digest] = f"its pinned spec no longer assembles on this build ({_refused_at(error)})"

    async def _claim_for_worker(self, worker_id, n):
        return await self.claim(worker_id, n, _ordinary_only=True)

    async def claim(self, worker_id, n, *, _ordinary_only=False):
        leases = []
        for runtime in await self._all():
            if len(leases) == n:
                break
            leases.extend(await self._retained(runtime, runtime.claim, worker_id, n - len(leases),
                                               _ordinary_only=_ordinary_only))
        return leases

    async def _claim_child(self, worker_id, deps, child_id):
        runtime = await self._for_run(child_id, Scope(client_id=deps.identity.principal.client_id,
                                                     tenant_id=deps.identity.principal.tenant_id))
        # Existing claim_child still owns tree lock, parent fence, descendant
        # verification and slot accounting. Generic fence stays cross-spec.
        return await self._retained(runtime, runtime._claim_child, worker_id, deps, child_id)

    async def execute(self, lease):
        runtime = await self._for_run(lease.run_id, lease.scope)
        # Runtime execution delegation, not a SQL execute sink.
        drive_run = runtime.execute
        return await self._retained(runtime, drive_run, lease)

    async def run_body(self, lease, body):
        # The trusted host run body, routed to the run's own runtime like execute.
        runtime = await self._for_run(lease.run_id, lease.scope)
        return await self._retained(runtime, runtime.run_body, lease, body)

    async def renew(self, lease):
        return await (await self._for_run(lease.run_id, lease.scope)).renew(lease)

    async def release(self, lease):
        return await (await self._for_run(lease.run_id, lease.scope)).release(lease)

    async def _for_recovery(self, run_id):
        """The runtime that recovers `run_id`: its own, or, when its pinned spec cannot be assembled on this build (the
        quarantine of P113), the default runtime's spec-free view. Recovery is pure SQL and reads no spec: it ends a dead
        worker's lease and fences it (generation + 1), and never executes, resumes, looks up or resends anything. Only a
        hash `_all` quarantined goes spec-free; any other refusal (the pin, the deployment ceiling) propagates."""
        if await self._spec_hash_of(run_id) in self._refused:
            return self.default.spec_free()
        return await self._for_run(run_id)

    async def recover(self, run_id):
        runtime = await self._for_recovery(run_id)
        return await self._retained(runtime, runtime.recover, run_id)

    async def prepare_reconciliation(self, run_id):
        runtime = await self._for_recovery(run_id)
        return await self._retained(runtime, runtime.prepare_reconciliation, run_id)

    async def finish_reconciliation(self, fence):
        runtime = await self._for_recovery(fence.run_id)
        return await self._retained(runtime, runtime.finish_reconciliation, fence)

    async def _continue_fresh(self, run_id, actor, input, request_key):
        from agentogami.kernel.policy import scope_of
        from agentogami.contracts import NotFound
        from agentogami.kernel.runtime.workspace_reads import verified_workspace
        from agentogami.hosts.workspace_binding import binding_guard, require_unretired
        from agentogami.hosts.workspace_sessions import register_owned_workspace
        from agentogami.hosts.erased_replay import refuse_erased_fresh
        # S5: an erased source (or an erased fresh request key) is answered before any payload decode.
        await refuse_erased_fresh(self.units, actor, run_id, input, request_key)
        async with self.units(scope_of(actor)) as uow:
            source = await uow.runs.get(run_id)
            if (source.principal.subject_id, source.principal.kind) != (actor.subject_id, actor.kind):
                raise NotFound('no owned source run')
            if source.session_id.startswith(("home:", "report:", TRIAL_PREFIX)):   # RF-18b: a trial is never continued
                raise NotFound('no owned source run')   # BF.1: a fresh run would leave the Home cap and Chat mode behind
            workspace = await verified_workspace(uow, source)
        if workspace is not None:
            async with binding_guard(self.units, actor, workspace.workspace_id) as binding_uow:
                await register_owned_workspace(self._products, self.units, actor,
                    workspace.workspace_id, binding_uow=binding_uow)
                runtime = await self._for_run(run_id, scope_of(actor))
                async with self.units(scope_of(actor)) as uow:
                    requests = tables.run_requests
                    replay = (await uow.session.execute(select(requests.c.run_id).where(
                        requests.c.client_id == actor.client_id, requests.c.tenant_id == actor.tenant_id,
                        requests.c.subject_id == actor.subject_id,
                        requests.c.request_key == request_key_digest(request_key),
                    ))).scalar_one_or_none()
                await asyncio.to_thread(self._products.owned, actor, workspace.workspace_id)
                if replay is None:
                    await asyncio.to_thread(require_unretired, self._products, actor,
                                            workspace.workspace_id, runtime._spec_ref)
                # A fresh conversation of the person's own built agent keeps the builder rule (hosts/builder_runs.py)
                actor = await self._builder_principal(runtime, actor)
                return await self._retained(runtime, runtime._continue_fresh, run_id, actor, input, request_key)
        runtime = await self._for_run(run_id, scope_of(actor))
        return await self._retained(runtime, runtime._continue_fresh, run_id, actor, input, request_key)

    def _is_quarantined(self, digest):
        """True only for a spec hash `_all` quarantined (its pinned snapshot did not resolve or compose on this build): the
        one case recovery records an admitted write `unknown` with no binding (review F1/F2 of P113)."""
        return digest in self._refused

    def _quarantined(self):
        """The ids of the runs `_all` left as they are because their pinned spec no longer assembles (P113)."""
        return {run_id for entry in self.unassemblable.values() for run_id in entry["runs"]}

    async def expired_leases(self):
        found = [run for runtime in await self._all() for run in await runtime.expired_leases()]
        # P113 F4 (root decision 2026-10-22, see ): a quarantined `running` run whose lease ran out is handed to the
        # scanner's `recover` too (spec-free), or it stays `running` for good and holds its session, supersede and the
        # workspace's deletion.
        held = self._quarantined()
        if held:
            found.extend(run for run in await self.default.spec_free().expired_leases() if run in held and run not in found)
        return found

    async def reconciliation_candidates(self):
        found = [run for runtime in await self._all() for run in await runtime.reconciliation_candidates()]
        held = self._quarantined()
        if held:  # a recovered quarantined run whose writes are still to be marked unknown (never looked up or resent)
            found.extend(run for run in await self.default.spec_free().reconciliation_candidates()
                         if run in held and run not in found)
        return found

    async def sweep_deadlines(self):
        return [run for runtime in await self._all() for run in await runtime.sweep_deadlines()]

    async def sweep_approvals(self, **_):
        for runtime in await self._all():
            surface = self.composer._assembled_surface(runtime._spec_ref)
            registry = surface.registry
            await self._retained(runtime, runtime.sweep_approvals, tool_version=lambda name: (
                None if registry.resolve(name) is None else registry.resolve(name).version))


def numbers_depth(spec):
    return load_profile(spec.profile).run_limits(spec).max_depth


class DesignedPlans:
    """W11c (design 10.4): the composer's delegate binding for a host (`Composer(_delegate_for=...)`).

    The host's own pinned plan (`research`: the dev research stack, or the designed parent an exported host serves) answers
    for its parent; any other designed parent with helpers gets a pinned plan of its own here, derived from the snapshot
    the composer is assembling, claimed once and kept until the route evicts it. Any other spec gets None, so compose
    refuses a delegating spec no plan pinned."""

    def __init__(self, client_id, deploy, research, authority):
        self.client_id, self.deploy, self.research, self.authority = client_id, deploy, research, authority
        self.deployment_max_depth = getattr(deploy.capabilities.get("delegation"), "max_depth", 0)
        self._plans = {}

    def entry(self, ref, spec):
        key = _ref_key(ref)
        if key in self._plans:
            return self._plans[key]
        if spec is None or "delegation" not in spec.capabilities:
            return None   # most specs: nothing to pin, and the delegation modules stay unloaded (served host allow-list)
        from agentogami.hosts.delegation import _ResearchPlan
        from agentogami.hosts.designed_delegation import is_designed_parent
        if (not is_designed_parent(spec)
                or (self.research is not None and ref == self.research.parent_ref)):
            return None
        plan = _ResearchPlan(self.client_id, spec, None, self.deploy)
        if plan.parent_ref != ref:
            raise SpecRejected({"refusals": ["designed parent differs from its snapshot"]})
        self._plans[key] = plan, plan.claim()
        return self._plans[key]

    def drop(self, ref):
        """Release and forget the plan of `ref`; returns it (its pinned children), else None."""
        found = self._plans.pop(_ref_key(ref), None)
        if found is None:
            return None
        found[0].release(found[1])
        return found[0]

    def __call__(self, ref, spec=None):
        if self.research is not None:
            found = self.research.tool_for(ref)
            if found is not None:
                return found
        entry = self.entry(ref, spec)
        return None if entry is None else entry[0].tool_for(ref)
