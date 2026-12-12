"""The person who builds an agent runs its code sandbox in Studio, as the agent's live team chat does.

The rule, one place for both seams so they cannot drift: a run of a workspace's own built agent that Studio starts for a person
who may build (holds `workspace.build`; the route has already proved the workspace is theirs) holds the scopes the agent's live
team chat gives its members for the code sandbox, when the agent is internal and has the `code_sandbox` capability. Today that is
`tools.execute` (the sandbox's tools need it, capabilities/code_sandbox/tools.py), the same scope a team member of the live agent
holds by the product rule in hosts/golive_deployer.py (the team chat's scopes, capped by `delivery.TEAM_SCOPES`). The scope goes
through the spec's role ceiling (`scopes_for`), as every grant does.

Where it applies, and only there:

- "Try it here" (`POST /api/workspaces/{id}/agent/runs`, the session `agent:<workspace>`, and a fresh conversation continued
  from it): `hosts/spec_routing.py` widens the route's principal for the built agent's new run (`BuilderRunAuthority.principal`),
  and the Studio host's authority answers the same widened identity to every check made while that agent's runs are handled
  (`BuilderRunAuthority.running`), so the run's stored principal, dispatch's current authority and the owner checks that compare
  the two (session search, memory) agree.
- A self-test case: the test world's authority (`hosts/test_world._WorldAuthority`) gives the world's person the same scopes.

What it never does: change the person's grant or their record (`identity_registry` is untouched: the API's sign-in and every
other route read the person as they are), widen the person's designer run (the brain's own spec has no code sandbox, and its runs
are never handled under `running`), give anything to a person who may not build (a chat-only team member), to a customer agent
(validation refuses the sandbox there), or keep an EXECUTE tool in Chat mode (`root_scope` drops it, as before).

Imported only by the Studio host's wiring and the test world, never by a delivered agent's host.
"""
from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar

from agentogami.contracts import PrincipalKind
from agentogami.kernel.policy.authority import CurrentIdentity
from agentogami.kernel.policy.scopes import scopes_for

__all__ = ['BUILD_SCOPE', 'BuilderRunAuthority', 'as_builder', 'builder_scopes', 'gives_builder_scopes']

BUILD_SCOPE = 'workspace.build'
SANDBOX_SCOPE = 'tools.execute'   # the scope the code sandbox's own tools need (capabilities/code_sandbox/tools.py)


def gives_builder_scopes(spec) -> bool:
    """True for an agent whose builder holds the sandbox's scope on its Studio runs: internal, with the code sandbox."""
    return 'code_sandbox' in spec.capabilities and spec.audience == 'internal'


def builder_scopes(spec, found: CurrentIdentity | None) -> frozenset[str]:
    """The scopes the person `found` (a current identity) holds on a Studio run of the built agent `spec`, beyond their own
    record: the code sandbox's scope as the agent's live team chat gives it, through the spec's role ceiling. Empty for anyone
    but a person (a user) who may build, and for an agent that is not internal or has no code sandbox."""
    from agentogami.hosts.delivery import TEAM_SCOPES   # the live team chat's cap (golive_deployer), read where it is set
    if (found is None or found.principal.kind is not PrincipalKind.USER or BUILD_SCOPE not in found.principal.scopes
            or not gives_builder_scopes(spec)):
        return frozenset()
    return scopes_for(frozenset({SANDBOX_SCOPE}) & TEAM_SCOPES, found.roles, spec.policy)


def as_builder(spec, found: CurrentIdentity | None) -> CurrentIdentity | None:
    """`found` with `builder_scopes` added to its principal, the same roles and never client staff it was not; `found` itself
    when nothing is added."""
    added = builder_scopes(spec, found) - (frozenset() if found is None else found.principal.scopes)
    if not added:
        return found
    return CurrentIdentity(found.principal.model_copy(update={'scopes': found.principal.scopes | added}), found.roles,
                           client_staff=found.client_staff)


class BuilderRunAuthority:
    """The Studio host's authority: the host's own (`auth.authority_for`), except while a run of a built agent that
    `gives_builder_scopes` is handled (`running`), when a person who may build reads `as_builder`. Every other method and
    attribute is the host's own."""

    def __init__(self, inner):
        self._inner = inner
        self._running: ContextVar = ContextVar('builder_run_spec', default=None)

    def __getattr__(self, name):
        return getattr(self._inner, name)

    async def current(self, client_id, tenant_id, subject_id):
        found = await self._inner.current(client_id, tenant_id, subject_id)
        spec = self._running.get()
        return found if spec is None else as_builder(spec, found)

    @contextmanager
    def running(self, spec):
        """The checks made inside read the builder's widened identity, for `spec` (a built agent the rule covers; any other
        spec changes nothing)."""
        token = self._running.set(spec if spec is not None and gives_builder_scopes(spec) else None)
        try:
            yield
        finally:
            self._running.reset(token)

    async def principal(self, spec, principal):
        """The principal a new run of the built agent `spec` is admitted with, for the route's authenticated `principal`: the
        person's current record widened by `as_builder`, when that record is exactly `principal`; `principal` unchanged
        otherwise (no record, or a record that changed since the request was authenticated: fail closed)."""
        found = await self._inner.current(principal.client_id, principal.tenant_id, principal.subject_id)
        if found is None or found.principal != principal:
            return principal
        return as_builder(spec, found).principal
