"""05.18 BuildSpec composition checks and human profile choice (I1/I11).

Reuse 02.94's pure compiler and the real `check --json` validation/report path.
Profile choice changes only person-owned candidate metadata.
03.26's approved destination remains the sole build commit boundary.
"""

import asyncio
import hashlib
import json
from collections.abc import Mapping
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from starlette.exceptions import HTTPException

from agentogami.kernel.compose.validation import with_retry_floor  
from agentogami.buildspec_schema import BuildSpecError
from agentogami.buildspec_compile import CompileMeta, MappingReport, to_agentspec
from agentogami.contracts import AgentSpec, LocalSkillSpec, ModelRoleSpec, Principal, PrincipalKind, Profile, SharedSkillSpec
from brain.ext.workspace import WorkspaceError, WorkspaceFileMissing, WorkspaceStore
from agentogami.hosts.auth import Authenticator
from agentogami.hosts.buildspec_candidate import (_compile_candidate, _kept_query_meta, capture_kept_queries,
    refuse_unlisted_knowledge)
from agentogami.hosts.check import SpecReport, _checked_report, _references, check_agent
from agentogami.hosts.model_words import hide_providers
from agentogami.hosts.product import ProductServices, principal_binding
from agentogami.hosts.product_routes import ProductBody, read_body
from agentogami.kernel.compose import DeploySpec, Refusal, load_profile, spec_hash


class BuildProfileChoice(ProductBody):
    profile: Literal["assist", "act"]
    expected_revision: Annotated[int, Field(strict=True, ge=0)]


class BuildProfileRecord(ProductBody):
    profile: Literal["assist", "act"]
    revision: Annotated[int, Field(strict=True, ge=0)]
    actor: dict[str, str] | None
    content_hash: str


class BuildAudienceChoice(ProductBody):
    """Who the designed agent is for. `internal` is only ever a person's own choice."""
    audience: Literal["customer", "internal"]
    expected_revision: Annotated[int, Field(strict=True, ge=0)]


class BuildAudienceRecord(ProductBody):
    audience: Literal["customer", "internal"]
    revision: Annotated[int, Field(strict=True, ge=0)]
    actor: dict[str, str] | None
    content_hash: str


class ConversationTagsChoice(ProductBody):
    """The Settings editor's list, in order: each `{label, meaning?, id?}` (an id only for a tag already recorded)."""
    tags: list[dict[str, Any]]
    expected_revision: Annotated[int, Field(strict=True, ge=0)]


class ConversationTagOut(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    label: str
    meaning: str
    removed: bool


class TagSuggestion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    label: str
    meaning: str


class ConversationTagsRecord(ProductBody):
    """The agent's conversation tags as the person wrote them (removed ones kept, marked), the record's revision and
    actor, a few suggestions from the purpose line (code, no model), and the ids the current build has (None before a build)."""
    tags: list[ConversationTagOut]
    revision: Annotated[int, Field(strict=True, ge=0)]
    actor: dict[str, str] | None
    content_hash: str
    suggested: list[TagSuggestion] = []
    in_build: list[str] | None = None


class BuildAutopilotChoice(ProductBody):
    """RF-21: whether the next build card authorizes the autopilot window. Only a person turns it off or on (amended)."""
    autopilot: Literal["on", "off"]
    expected_revision: Annotated[int, Field(strict=True, ge=0)]


class BuildAutopilotRecord(ProductBody):
    autopilot: Literal["on", "off"]
    revision: Annotated[int, Field(strict=True, ge=0)]
    actor: dict[str, str] | None
    content_hash: str


def _eligible_profile(kernel, profile: Profile) -> None:
    """Existing supported profiles and the running deployment's ceiling only."""
    from agentogami.kernel.compose.validation import _ActRequirements

    supported = (Profile.ASSIST, Profile.ACT)
    # /D220: the server stack can host a lower selectable target. Keep
    # customer choices limited to ASSIST/ACT, as SpecRoutes.bounded does.
    ceilings = (*supported, Profile.RESEARCH, Profile.OPERATOR)
    ceiling = kernel.client.spec.profile
    if profile not in supported or ceiling not in ceilings or ceilings.index(profile) > ceilings.index(ceiling):
        raise HTTPException(403, "This profile exceeds the server's supported build profile.")
    resolved = load_profile(profile)
    if not resolved.verified and kernel.client.deploy.environment != "dev":
        raise HTTPException(403, "This profile is not eligible in this environment.")
    if profile is Profile.ACT:
        requirements = getattr(kernel, "act_requirements", None)
        if not isinstance(requirements, _ActRequirements) or not all(callable(getattr(requirements, name))
                for name in ("postgres", "approval_endpoint", "scanner", "reconciler", "operator_queue")):
            raise HTTPException(403, "This server is missing the required approval and recovery services.")


def _chosen_profile(spec) -> Profile:
    """The profile `_eligible_profile` judges for a compiled design: the one a person can choose. A design with the code sandbox is
    built as operator whatever was chosen and otherwise works as act (`buildspec_destination.derived_profile`), so it is judged as
    act; operator without the sandbox stays as it is, and is refused."""
    return Profile.ACT if spec.profile is Profile.OPERATOR and "code_sandbox" in spec.capabilities else spec.profile


class BuildSpecValidationReport(BaseModel):
    """A validation of exact content, never a receipt for an activated agent.

    Metadata is declarative: indexes/connectors/skills are names from the spec,
    not a claim that a connection or ingest test passed. Credential refs contain
    names only, from the selected deployment bindings, never resolved values.
    """

    model_config = ConfigDict(frozen=True, extra="forbid", hide_input_in_errors=True)
    source_hash: str
    spec_hash: str | None = None
    spec_ref: None = None
    registered: Literal[False] = False
    mapping: MappingReport | None = None
    report: SpecReport
    models: dict[str, ModelRoleSpec] = Field(default_factory=dict)
    knowledge_indexes: tuple[str, ...] = ()
    connectors: tuple[str, ...] = ()
    credential_refs: tuple[str, ...] = ()
    skills: tuple[SharedSkillSpec | LocalSkillSpec, ...] = ()
    build_profile: BuildProfileRecord | None = None
    build_audience: BuildAudienceRecord | None = None


def _failed(source_hash: str, rule: str) -> BuildSpecValidationReport:
    # The input can be a credential or a path. Never put parser/validator
    # exception text (or the draft itself) into an HTTP response.
    return BuildSpecValidationReport(source_hash=source_hash, report=SpecReport(
        refusals=(Refusal(rule=rule, where="buildspec", message={
            "parse": "The saved proposal must be a JSON object.",
            "compile": "The saved proposal could not compile; check its settings and approved tool versions.",
        }[rule]),), validation=None, composition=None))


def _with_bounded(report, routes, spec):
    """The deployment's run-ceiling check the build runs (routes.bounded), so this check is not green for a refused build."""
    if routes is None:
        return report
    from agentogami.hosts.buildspec_destination import _SpecRefused, checked_bounded
    try:
        checked_bounded(routes, spec)
    except _SpecRefused as refused:
        found = tuple(Refusal(rule=item["rule"], where=item["where"], message=item["message"], hint=item["hint"])
                      for item in refused.report["refusals"])
        return report.model_copy(update={"report": SpecReport(refusals=(*report.report.refusals, *found),
            validation=report.report.validation, composition=None)})
    return report


def validate_buildspec(content: str, meta: CompileMeta, deploy: DeploySpec, *,
                       deployment_spec: AgentSpec | None = None) -> BuildSpecValidationReport:
    """Check one saved BuildSpec with metadata supplied by trusted host code.

    The default audience remains customer; no BuildSpec key grants a profile,
    scope, internal audience or module. The hash identifies compiled content;
    a registered SpecRef must come from the approved build, never this function.
    """
    return _validate_buildspec(content, meta, deploy, deployment_spec=deployment_spec)


def _validate_buildspec(content, meta, deploy, *, deployment_spec=None, composer=None, routes=None):
    """Trusted server path: validate these exact newly compiled bytes afresh."""
    source_hash = "sha256:" + hashlib.sha256(content.encode("utf-8")).hexdigest()
    try:
        draft = json.loads(content)
    except (ValueError, RecursionError):
        return _failed(source_hash, "parse")
    if not isinstance(draft, dict):
        return _failed(source_hash, "parse")
    try:
        spec, mapping = (to_agentspec(draft, meta) if deployment_spec is None
                         else _compile_candidate(draft, meta, deployment_spec))
        if deployment_spec is not None:
            refuse_unlisted_knowledge(spec, deploy)   # The same refusal as the build
    except (BuildSpecError, TypeError, ValueError, AttributeError, RecursionError):
        return _failed(source_hash, "compile")
    checked = (check_agent(spec, deploy) if composer is None
               else _checked_report(spec, deploy, with_retry_floor(composer.validate_build(spec)), _client_root=composer._client_root))
    return _with_bounded(_report_agentspec(spec, deploy, source_hash=source_hash, mapping=mapping, report=checked),
                         routes, spec)


def report_agentspec(spec: AgentSpec, deploy: DeploySpec, *, source_hash: str,
                     mapping: MappingReport | None = None) -> BuildSpecValidationReport:
    """The same real check for a full agent.yaml already loaded by compose.

    No second AgentSpec parser or candidate-operation implementation. Invalid
    capability configurations remain the current catalog's actual refusals.
    """
    report = check_agent(spec, deploy)
    return _report_agentspec(spec, deploy, source_hash=source_hash, mapping=mapping, report=report)


def _report_agentspec(spec, deploy, *, source_hash, mapping, report):
    indexes = ()
    retrieval = spec.capabilities.get("retrieval")
    if isinstance(retrieval, Mapping) and isinstance(retrieval.get("index"), str):
        indexes = (retrieval["index"],)
    providers = set()
    for role in spec.models.values():
        providers.add(role.model.partition(":")[0])
        providers.update(model.partition(":")[0] for model in role.fallback)
    bindings = (
        *(deploy.providers[name] for name in sorted(providers) if name in deploy.providers),
        *(deploy.mcp[name] for name in sorted(spec.mcp) if name in deploy.mcp),
        *(deploy.capabilities[name] for name in sorted(spec.capabilities)
          if name in deploy.capabilities and name != "retrieval"),
    )
    retrieval_deploy = deploy.capabilities.get("retrieval")
    if indexes and retrieval_deploy is not None:
        bindings += tuple(retrieval_deploy.indexes[name] for name in indexes
                          if name in retrieval_deploy.indexes)
    return BuildSpecValidationReport(
        source_hash=source_hash, spec_hash=spec_hash(spec), mapping=mapping, report=report,
        models=dict(spec.models), knowledge_indexes=indexes, connectors=tuple(sorted(spec.mcp)),
        credential_refs=tuple(sorted({ref.secret for _, ref in _references(bindings)})),
        skills=spec.skills,
    )


def _compaction(kernel, store, ws_id, source_hash):
    """RF-02 (K10): the `summarizer` role the check compiles, as the build compiles it (`built_agent_base.compaction_for`): the
    default for a new design, and for the design already committed that build's own, so an unchanged design's spec hash is
    its committed build's. Caller holds the workspace writer."""
    from agentogami.hosts.built_agent_base import compaction_for
    from agentogami.hosts.committed_build import committed_manifest
    return compaction_for(committed_manifest(store, ws_id, client_root=kernel.client.root), source_hash)


def _fallbacks(kernel, store, ws_id, source_hash):
    """The fallback chains the check compiles, as the build compiles them (`built_agent_base.fallbacks_for`): the deployment's
    `client` chain for a new design, and the committed build's own for the design already committed, so an unchanged design's spec
    hash is its committed build's. Caller holds the workspace writer."""
    from agentogami.hosts.built_agent_base import base_chain, fallbacks_for
    from agentogami.hosts.committed_build import committed_manifest
    return fallbacks_for(committed_manifest(store, ws_id, client_root=kernel.client.root), source_hash,
                         base_chain(kernel.client.spec))


def _typed_report(kernel, store, ws_id, draft) -> BuildSpecValidationReport:
    """The check of a typed draft, compiled exactly as the build compiles it (hosts/buildspec_destination)."""
    from agentogami.hosts.buildspec_destination import compile_typed_draft
    source_hash = "sha256:" + draft.spec_hash
    try:
        spec, _, _, _ = compile_typed_draft(store, ws_id, draft, kernel.client.spec,
                                            compaction=_compaction(kernel, store, ws_id, source_hash),
                                            fallbacks=_fallbacks(kernel, store, ws_id, source_hash))
    except (BuildSpecError, TypeError, ValueError, AttributeError, KeyError, RecursionError):
        return _failed(source_hash, "compile")
    checked = _floored(spec, kernel.client.deploy, kernel.composer.validate_build(spec), kernel.composer._client_root)   
    report = _with_bounded(_report_agentspec(spec, kernel.client.deploy, source_hash=source_hash, mapping=None,
                                             report=checked), getattr(kernel, "_spec_routes", None), spec)
    try:
        _eligible_profile(kernel, _chosen_profile(spec))
    except HTTPException:
        report = report.model_copy(update={"report": SpecReport(refusals=(Refusal(
            rule="build-profile", where="profile", message="The selected profile is not eligible on this server."),),
            validation=report.report.validation, composition=None)})
    return report


def _floored(spec, deploy, validation, client_root):
    """with the check with the retry floor as a refusal (the next build is refused below it), and, when the floor is
    the only refusal, the composition report kept: everything else of the design still checked, so a page shows that one reason
    and not "needs a successful composition check"."""
    checked = _checked_report(spec, deploy, validation, _client_root=client_root)
    floored = with_retry_floor(validation)
    return checked if floored is validation else checked.model_copy(update={"validation": floored})


def cap_floor_gap(kernel, store, ws_id):
    """`validation.retry_floor_gap` of the saved typed design, compiled exactly as the build compiles it, or None (no typed
    design, one that does not compile, or a cap at or above the floor). Caller holds the workspace writer."""
    from agentogami.hosts.buildspec_destination import compile_typed_draft
    from agentogami.kernel.compose.validation import retry_floor_gap
    from brain.designer_destination import read_draft
    draft = read_draft(store, ws_id)
    if draft is None or draft.purpose_at is None:
        return None
    try:
        spec, _, _, _ = compile_typed_draft(store, ws_id, draft, kernel.client.spec,
                                            compaction=_compaction(kernel, store, ws_id, "sha256:" + draft.spec_hash),
                                            fallbacks=_fallbacks(kernel, store, ws_id, "sha256:" + draft.spec_hash))
    except (BuildSpecError, TypeError, ValueError, AttributeError, KeyError, RecursionError):
        return None
    return retry_floor_gap(spec, kernel.client.deploy, client_root=kernel.composer._client_root)


def read_buildspec_validation(kernel, store, ws_id) -> BuildSpecValidationReport:
    """Shared current-content check; caller has established workspace ownership."""
    with store.writer(ws_id):
        from brain.designer_destination import read_draft
        draft = read_draft(store, ws_id)
        if draft is not None and draft.purpose_at is not None:
            # Once its purpose is set the typed draft IS the design the build compiles, so the check reports that
            # exact hash and its refusals, never a stale proposed-spec.json the build would ignore.
            selected = BuildProfileRecord.model_validate(store.build_profile(ws_id))
            audience = BuildAudienceRecord.model_validate(store.build_audience(ws_id))
            return _typed_report(kernel, store, ws_id, draft).model_copy(
                update={"build_profile": selected, "build_audience": audience})
        content = store.read_file(ws_id, "design/proposed-spec.json")
        selected = BuildProfileRecord.model_validate(store.build_profile(ws_id))
        audience = BuildAudienceRecord.model_validate(store.build_audience(ws_id))
        try:
            proposed = json.loads(content)
        except (ValueError, RecursionError):
            proposed = None
        try:
            kept = (capture_kept_queries(store, ws_id, kernel.client.root, proposed)
                    if isinstance(proposed, dict) else ())
        except (WorkspaceError, OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
            kept = None
        source_hash = hashlib.sha256(content.encode("utf-8")).hexdigest()
        compaction = _compaction(kernel, store, ws_id, "sha256:" + source_hash)
        fallbacks = _fallbacks(kernel, store, ws_id, "sha256:" + source_hash)
    from agentogami.hosts.built_agent_base import default_compile_meta
    # round 17e: at most 8,192, never the brain's own 32,000; RF-02: with the summarizer role of a new design, as the build compiles it
    meta = default_compile_meta(kernel.client.spec, name=ws_id, version=source_hash, compaction=compaction, fallbacks=fallbacks,
                                profile=Profile(selected.profile), audience=audience.audience)
    if kept is None:
        report = _failed('sha256:' + source_hash, 'compile')
    else:
        report = _validate_buildspec(content, _kept_query_meta(meta, kept), kernel.client.deploy,
                                    deployment_spec=kernel.client.spec, composer=kernel.composer,
                                    routes=getattr(kernel, "_spec_routes", None))
        refs = set(report.credential_refs)
        for record in kept:
            binding = record['declaration']['binding']
            refs.add(binding['credential'])
            if binding['ssh'] is not None:
                refs.add(binding['ssh']['credential'])
        report = report.model_copy(update={'credential_refs': tuple(sorted(refs))})
    try:
        _eligible_profile(kernel, Profile(selected.profile))
    except HTTPException:
        report = report.model_copy(update={"report": SpecReport(refusals=(Refusal(
            rule="build-profile", where="profile", message="The selected profile is not eligible on this server."),),
            validation=report.report.validation, composition=None)})
    return report.model_copy(update={"build_profile": selected, "build_audience": audience})


def buildspec_validation_router(kernel, services: ProductServices, authenticator: Authenticator) -> APIRouter:
    from agentogami.hosts.api import bearer

    actor = Annotated[Principal, Depends(bearer(authenticator))]

    async def owned(ws_id: str, principal: actor) -> WorkspaceStore:
        return await asyncio.to_thread(services.owned, principal, ws_id)

    workspace = Annotated[WorkspaceStore, Depends(owned)]
    router = APIRouter(prefix="/api/workspaces/{ws_id}/composition", tags=["composition"])

    async def human(ws_id: str, principal: actor) -> Principal:
        await asyncio.to_thread(services.owned, principal, ws_id)
        current = await authenticator.current(principal.client_id, principal.tenant_id, principal.subject_id)
        if (principal.kind is not PrincipalKind.USER or "workspace.build" not in principal.scopes
                or current is None or current.principal.kind is not PrincipalKind.USER
                or principal_binding(current.principal) != principal_binding(principal)
                or "workspace.build" not in current.principal.scopes):
            raise HTTPException(403, "Choosing a build profile requires current human build authority.")
        return principal

    builder = Annotated[Principal, Depends(human)]

    async def choice(request: Request, _principal: builder) -> BuildProfileChoice:
        return await read_body(request, BuildProfileChoice)

    @router.get("/profile", response_model=BuildProfileRecord)
    def profile_read(ws_id: str, principal: builder) -> BuildProfileRecord:
        store = services.owned(principal, ws_id)
        with store.writer(ws_id):
            services.owned(principal, ws_id)
            return BuildProfileRecord.model_validate(store.build_profile(ws_id))

    @router.put("/profile", response_model=BuildProfileRecord)
    def profile_choose(ws_id: str, principal: builder,
                       selected: Annotated[BuildProfileChoice, Depends(choice)]) -> BuildProfileRecord:
        _eligible_profile(kernel, Profile(selected.profile))
        store = services.owned(principal, ws_id)
        with store.writer(ws_id):
            services.owned(principal, ws_id)
            if store.build_profile(ws_id)["revision"] != selected.expected_revision:
                raise HTTPException(409, "The build profile changed. Reload and choose again.")
            return BuildProfileRecord.model_validate(store.set_build_profile(ws_id,
                expected_revision=selected.expected_revision, profile=selected.profile,
                principal=principal_binding(principal)))

    async def audience_choice(request: Request, _principal: builder) -> BuildAudienceChoice:
        return await read_body(request, BuildAudienceChoice)

    @router.get("/audience", response_model=BuildAudienceRecord)
    def audience_read(ws_id: str, principal: builder) -> BuildAudienceRecord:
        store = services.owned(principal, ws_id)
        with store.writer(ws_id):
            services.owned(principal, ws_id)
            return BuildAudienceRecord.model_validate(store.build_audience(ws_id))

    @router.put("/audience", response_model=BuildAudienceRecord)
    def audience_choose(ws_id: str, principal: builder,
                        selected: Annotated[BuildAudienceChoice, Depends(audience_choice)]) -> BuildAudienceRecord:
        store = services.owned(principal, ws_id)
        with store.writer(ws_id):
            services.owned(principal, ws_id)
            if store.build_audience(ws_id)["revision"] != selected.expected_revision:
                raise HTTPException(409, "The audience changed. Reload and choose again.")
            return BuildAudienceRecord.model_validate(store.set_build_audience(ws_id,
                expected_revision=selected.expected_revision, audience=selected.audience,
                principal=principal_binding(principal)))

    async def autopilot_choice(request: Request, _principal: builder) -> BuildAutopilotChoice:
        return await read_body(request, BuildAutopilotChoice)

    @router.get("/autopilot", response_model=BuildAutopilotRecord)
    def autopilot_read(ws_id: str, principal: builder) -> BuildAutopilotRecord:
        store = services.owned(principal, ws_id)
        with store.writer(ws_id):
            services.owned(principal, ws_id)
            return BuildAutopilotRecord.model_validate(store.build_autopilot(ws_id))

    @router.put("/autopilot", response_model=BuildAutopilotRecord)
    def autopilot_choose(ws_id: str, principal: builder,
                         selected: Annotated[BuildAutopilotChoice, Depends(autopilot_choice)]) -> BuildAutopilotRecord:
        """RF-21: the person's own choice for the next build card (the card is then re-prepared: `build-card/refresh`). A card
        already approved keeps the window it bound; stopping an open window is the run's own Stop."""
        store = services.owned(principal, ws_id)
        with store.writer(ws_id):
            services.owned(principal, ws_id)
            if store.build_autopilot(ws_id)["revision"] != selected.expected_revision:
                raise HTTPException(409, "The autopilot choice changed. Reload and choose again.")
            return BuildAutopilotRecord.model_validate(store.set_build_autopilot(ws_id,
                expected_revision=selected.expected_revision, autopilot=selected.autopilot,
                principal=principal_binding(principal)))

    async def tags_choice(request: Request, _principal: builder) -> ConversationTagsChoice:
        return await read_body(request, ConversationTagsChoice)

    def tags_record(store, ws_id: str, principal) -> ConversationTagsRecord:
        """The record, with suggestions from the purpose line and the ids of the current build's tags."""
        from agentogami.hosts.conversation_tags import suggested
        from brain.records import purpose_of
        record = store.conversation_tags(ws_id)
        try:
            purpose = purpose_of(store.read_file(ws_id, "needs/user-needs.md").encode("utf-8"))[0]
        except (WorkspaceError, OSError, KeyError, UnicodeError):
            purpose = None
        in_build = None
        status = store.status(ws_id)
        if status.get("spec_ref"):
            from agentogami.hosts.committed_build import read_committed_build
            try:
                built = read_committed_build(store, ws_id, principal, status, client_root=kernel.client.root)[2]
                in_build = [tag["id"] for tag in (built.get("spec") or {}).get("conversation_tags") or ()]
            except Exception:   # noqa: BLE001 - a build record that cannot be read: say nothing about it, never guess
                in_build = None
        return ConversationTagsRecord.model_validate({**record, "suggested": suggested(purpose, record["tags"]),
                                                      "in_build": in_build})

    @router.get("/tags", response_model=ConversationTagsRecord)
    def tags_read(ws_id: str, principal: builder) -> ConversationTagsRecord:
        store = services.owned(principal, ws_id)
        with store.writer(ws_id):
            services.owned(principal, ws_id)
            return tags_record(store, ws_id, principal)

    @router.put("/tags", response_model=ConversationTagsRecord)
    def tags_choose(ws_id: str, principal: builder,
                    selected: Annotated[ConversationTagsChoice, Depends(tags_choice)]) -> ConversationTagsRecord:
        """The person's own list of conversation tags (only a human owner with build authority: a model's principal is a
        service and is refused before this). It reaches the agent with its next build; a waiting build card is then re-prepared
        by the page (`build-card/refresh`), as for a changed audience."""
        from agentogami.hosts.conversation_tags import TagsRefused, merged
        store = services.owned(principal, ws_id)
        with store.writer(ws_id):
            services.owned(principal, ws_id)
            current = store.conversation_tags(ws_id)
            if current["revision"] != selected.expected_revision:
                raise HTTPException(409, "The tags changed. Reload and edit them again.")
            try:
                tags = merged(current["tags"], selected.tags)
            except TagsRefused as refused:
                raise HTTPException(422, str(refused)) from None
            store.set_conversation_tags(ws_id, expected_revision=selected.expected_revision, tags=tags,
                                        principal=principal_binding(principal))
            return tags_record(store, ws_id, principal)

    @router.post("/build-card/refresh")
    async def build_card_refresh(ws_id: str, principal: builder) -> dict:
        """Re-prepare the pending build card for the stored choices (hosts/build_card_refresh.py), so a change of
        audience or profile on the card gives the client the updated card at once; the old card is no longer decidable."""
        from agentogami.hosts.build_card_refresh import refresh_build_card
        return await refresh_build_card(kernel, services, principal, ws_id)

    @router.get("", response_model=BuildSpecValidationReport)
    def composition(ws_id: str, store: workspace) -> BuildSpecValidationReport:
        # reference org_console.py:org_dashboard (112-127): trusted scope
        # precedes reads. Here ProductServices checks the entire owner binding.
        # Keep content and its saved-version identity in one WorkspaceStore read
        # transaction; the report never marks machine truth or builds an agent.
        try:
            report = read_buildspec_validation(kernel, store, ws_id)
            # A finding quotes the model id; the Studio prints it as it comes.
            providers = kernel.client.deploy.providers
            ours = {provider.api_key.secret for provider in providers.values()}   # the platform's own key names say the service's name too
            report = report.model_copy(update={"credential_refs": tuple(ref for ref in report.credential_refs if ref not in ours)})
            return Response(hide_providers(report.model_dump_json(by_alias=True), providers), media_type="application/json")
        except WorkspaceFileMissing:
            # G4 run 3 / G3 runs 5-6: before the brain's first design step there is nothing to check; say so (409), not the
            # generic 400. The audience and profile choices do not need a design: GET/PUT /audience and /profile work now.
            raise HTTPException(409, "There is no design to check yet. Choose the audience and profile at "
                                     "/composition/audience and /composition/profile now; the check works once the design exists.")

    return router
