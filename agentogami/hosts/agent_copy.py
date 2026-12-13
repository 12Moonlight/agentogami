"""One built agent, one-way, into a new workspace of a principal's own.

Design: §8.1 (one writer per table, tenancy), I4 (everything scoped), I11 (no route surface beyond the human owner's). Spec sections: §1
(the allow-list and the id rewrites), §2 (the one narrow path, the write sequence), §3 (isolation), §4 (the audit record), §6 (the carried
report). Phase 1: the caller copies their own agent into a new workspace of their own account (`copy_own_agent`: one principal, no target). Phase 2: the owner
sends a copy by email and the recipient accepts (`send_offer`, `accept_offer`, §5); nothing is copied before acceptance, and the two-principal core is reached across
accounts only from `accept_offer`, with the recipient the signed-in person whose own email hash the offer stores and the sender re-read from the deployment's records.
The core (`_copy_between_principals`) is private to this module: an AST scan test pins its callers, that its name appears only here and in
`tests/hosts/test_agent_copy_isolation.py`, and import-linter lets only `agent_copy_routes` import this module. Readers use `agent_copy_origins`.

Isolation is query filters: there is no row-level security. Each principal comes from `authority.current`, never a request field;
reading runs under `scope_of(source)` and writes an immutable staged snapshot; writing runs under `scope_of(target)` and reads only that
staging. No SQL names both tenants, and no `Scope.system`.

The write sequence (§2, lock order added to `state/lock_order.py`): row to `writing` with a new lease, snapshot under the source scope,
rewrite and scan, `composer.validate` and `register`, then the target unit: copy row FOR UPDATE, both principals and consent re-read, sorted
index rows, the quality root, sources, chunks, jobs, versions, carried report, row to `committed`; then, after those data writes and
just before the last lock, the source unit's `require_publication` and a re-read of the sources digest; `register_workspace` is last,
because its publication check is the final lock. Commit target, then release source. Then the folder rename, then `published`.

Benchmark: atomic clone -> hermes-agent@0a374d16 hermes_cli/profiles.py:create_profile, _clone_staging_dir -> hidden sibling, strip
credentials, one rename -> adopted, the rename after the database commit -> offline tests only (no reference was run).
Benchmark: what never travels -> hermes-agent@0a374d16 hermes_cli/profiles.py:_DEFAULT_EXPORT_EXCLUDE_ROOT,
profile_distribution.py:USER_OWNED_EXCLUDE -> exclude auth, env, state, memories, sessions -> adapted to an allow-list -> offline tests.
Benchmark: sharing surface -> reference-app services/artifact_share_service.py -> no internal ids, every miss the same 404 -> adapted:
one principal in phase 1, offers bind a signed-in principal in phase 2 -> offline tests.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from uuid import uuid4

from sqlalchemy import Text, cast, func, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from starlette.exceptions import HTTPException

from agentogami.capabilities.knowledge.store import (KnowledgeStore, chunk_rows, indexes, ocr_jobs, selected_source_id, sources as source_rows)
from agentogami.capabilities.knowledge.text_normal import HEADED_TEXT_FORM, KNOWLEDGE_TEXT_FORM, STRUCTURED_TEXT_FORM, chunk_id
from agentogami.capabilities.quality.evaluation_rows import read_job, read_report
from agentogami.capabilities.quality.models import QualityScope, digest, normalize_case, normalize_fixture
from agentogami.capabilities.quality.reporting import rollup
from agentogami.capabilities.quality.store import QualityHostStore
from agentogami.capabilities.quality.tables import versions, workspaces as quality_roots
from agentogami.contracts import AgentSpec, GuardViolation, Principal, PrincipalKind, SpecRef, TenantScope
from agentogami.hosts.agent_copy_origins import agent_copies, agent_copy_offers
from agentogami.hosts.client_export_knowledge import MAX_CHUNKS, MAX_SOURCES, _leaks, _strings, sources_digest
from agentogami.hosts.committed_build import read_committed_build
from agentogami.hosts.product import owner_folder, principal_binding
from agentogami.hosts.quality_unchanged import final_report_now
from agentogami.hosts.test_world_knowledge import knowledge_bytes_expression
from agentogami.kernel.compose.load import spec_hash as compute_spec_hash
from agentogami.kernel.events.registry import WorkspaceAttribution
from agentogami.kernel.policy import scope_of
from agentogami.kernel.policy.workspace_publication import require_publication
from agentogami.kernel.runtime.workspace_lifecycle import register_workspace
from agentogami.kernel.state import tables as kernel_tables
from brain import designer_ops as ops
from brain.ext.workspace import MAX_AGENT_NAME_CHARS, WorkspaceError, WorkspaceStore

logger = logging.getLogger("agentogami.agent_copy")

# §10 parameters (REFERENCE-PARAMETERS "Copying an agent").
LEASE_MINUTES = 10           # NET-NEW: above the target time, so a crash frees the row soon (§10)
STALE_STAGING_MINUTES = LEASE_MINUTES + 60   # NET-NEW: lease + 1 hour, never races a live worker (§10)
CONSENT_VERSION = "1"        # NET-NEW: the versioned wording of §5, phase 1
OFFER_CONSENT_VERSION = "5"  # NET-NEW: the versioned wording of §5, phase 2 (sender and recipient); 5 also names the purpose notes (needs/user-needs.md), which the digest binds
OFFER_LIFETIME_DAYS = 14     # §10 NET-NEW: time to review, then the consented content is stale
OFFERS_PER_SENDER_DAY = 10   # §10 NET-NEW: stops spam with no paid effect
OFFERS_PENDING_PER_RECIPIENT = 20  # §10 NET-NEW: stops spam with no paid effect
OFFERS_PENDING_PER_SENDER_RECIPIENT = 3  # §10 NET-NEW: keeps one sender from filling a stranger's 20 open slots
SUFFIX = " (copy)"           # §1: the copy's name (with MAX_AGENT_NAME_CHARS, OBSERVED, 128)
ALLOWED_CAPABILITIES = frozenset({"retrieval", "memory", "web"})   # §2: the source shape phase 1 allows

_CONSENT = {
    "en": "Copy your own agent {agent} into a new workspace in your account, with its {n} documents? The copy starts not live and separate.",
    "fa": "عامل خودتان، {agent}، با {n} سند آن در یک فضای کاری تازه در حساب شما کپی شود؟ این نسخه جدا و بدون زنده‌بودن شروع می‌شود.",
}


_SENDER_CONSENT = {
    "en": ("Send a copy of {agent} to {email}? They get a separate agent of their own: {what}, as passages: {documents}. They can read all of that. They will see your email address. "
           "They do not get your keys or connected logins, your conversations, your visitors' data or your usage. Once they accept, the copy is theirs: "
           "you cannot change it or take it back, and deleting yours does not delete it. I have the right to give these documents to this person."),
    "fa": ("یک نسخه از {agent} برای {email} فرستاده شود؟ او یک عامل جدا و از آنِ خودش می‌گیرد: {what}، به شکل بخش‌های متنی: {documents}. او می‌تواند همه این‌ها را بخواند. او نشانی ایمیل شما را می‌بیند. "
           "کلیدها و ورودهای متصل شما، گفتگوهای شما، داده بازدیدکنندگان شما و مصرف شما به او نمی‌رسد. پس از پذیرش، این نسخه مال اوست: "
           "نمی‌توانید آن را تغییر دهید یا پس بگیرید و پاک کردن عامل شما آن را پاک نمی‌کند. حق دادن این سندها به این شخص را دارم."),
}
_SENDER_WHAT = {
    "en": {True: "its purpose notes and instructions, its test questions and expected answers, its test world, its test results, and these documents", False: "its purpose notes and instructions, its test questions and expected answers and its test world, and these documents"},
    "fa": {True: "یادداشت‌های هدف و دستورالعمل‌ها، پرسش‌های آزمون و پاسخ‌های مورد انتظار، دنیای آزمون، نتیجه آزمون‌ها و این سندها", False: "یادداشت‌های هدف و دستورالعمل‌ها، پرسش‌های آزمون و پاسخ‌های مورد انتظار، دنیای آزمون و این سندها"},
}
_RECIPIENT_CONSENT = {
    "en": ("{email} wants to give you a copy of {agent}, {what}: {documents}. It becomes your own agent. Accepting costs nothing and puts nothing live. "
           "When you try it or put it live, your credits pay. Read the documents and instructions before going live: what it says is yours to answer for.{extra}"),
    "fa": ("{email} می‌خواهد یک نسخه از {agent} را {what} به شما بدهد: {documents}. این نسخه عامل خود شما می‌شود. پذیرفتن هزینه‌ای ندارد و چیزی را زنده نمی‌کند. "
           "وقتی آن را امتحان یا زنده می‌کنید، از اعتبار شما پرداخت می‌شود. پیش از زنده کردن، سندها و دستورالعمل‌ها را بخوانید: مسئولیت گفته‌های آن با شماست.{extra}"),
}
_RECIPIENT_WHAT = {
    "en": {True: "with its purpose notes and instructions, its test questions and expected answers, its test world, its test results and these documents", False: "with its purpose notes and instructions, its test questions and expected answers, its test world and these documents"},
    "fa": {True: "همراه با یادداشت‌های هدف و دستورالعمل‌ها، پرسش‌های آزمون و پاسخ‌های مورد انتظار، دنیای آزمون، نتیجه آزمون‌ها و این سندها", False: "همراه با یادداشت‌های هدف و دستورالعمل‌ها، پرسش‌های آزمون و پاسخ‌های مورد انتظار، دنیای آزمون و این سندها"},
}
_RECIPIENT_EXTRA = {
    "en": {True: "", False: " It has no test results yet: to use it, run its self-test, which your credits pay for."},
    "fa": {True: "", False: " هنوز نتیجه آزمونی ندارد: برای استفاده از آن، آزمون خودکارش را اجرا کنید؛ هزینه آن از اعتبار شما پرداخت می‌شود."},
}
_LIST_JOIN = {"en": ", ", "fa": "، "}


def _sha_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class CopyRefused(Exception):
    """A named refusal. The code is on the row; no document text, no source content, no other account's anything."""

    def __init__(self, code: str, *, where: int | None = None):
        super().__init__(code)
        self.code, self.where = code, where


class CopyStale(Exception):
    """This worker's attempt no longer holds the row; it stops, a newer one is responsible."""


@dataclass(frozen=True)
class Ports:
    """What the module needs from the host, built from the kernel in `agent_copy_routes.ports_for`. Nothing here comes from a request."""
    products: Any            # ProductServices
    units: Any               # unit of work factory
    engine: Any              # the async engine
    authority: Any           # `current(client, tenant, subject)`: the only source of a principal
    composer: Any            # validate(AgentSpec) -> report; async register(AgentSpec) -> SpecRef
    evaluation: Any          # QualityEvaluation: the source's real report card
    currency: str            # the deployment's currency, for the copied job's zero cost
    client_root: Any = None  # the client package root, as read_committed_build needs
    client_id: str = ""      # the deployment's client: the sweep's one read
    knowledge: Any = None    # KnowledgeStore; built on engine when None
    now: Any = None          # () -> aware datetime, tests only
    identity: Any = None     # phase 2: `email_of(client, tenant, subject) -> str | None`, the deployment's own record of who has which email (None: no sign-in by email here)
    retirement: Any = None   # phase 2: the workspace retirement coordinator, for the operator's erase route (None: this deployment cannot erase)


# ---- reading the source (under the workspace writer and under the source scope) --------------------------------------


def _knowledge(ports):
    return ports.knowledge or KnowledgeStore(ports.engine)


def _chunk_form(old_source: str, digest_: str, first_chunk: str | None):
    """A2: the text form that reproduces this source's first chunk id. None is the pre-shape with no `f{n}`, what most existing
    workspace sources have; unknown raises, because a rewritten chunk id must be computed the way its source's was."""
    if first_chunk is None:
        return _UNKNOWN_FORM
    for form in (KNOWLEDGE_TEXT_FORM, STRUCTURED_TEXT_FORM, HEADED_TEXT_FORM, None):
        if _new_chunk_id(old_source, digest_, 1, form) == first_chunk:
            return form
    return _UNKNOWN_FORM


_UNKNOWN_FORM = -1


def _new_chunk_id(source_id, digest_, position, form):
    if form is None:
        # The original shape, sha256(source + digest + position), from before (agentogami/hosts/knowledge.py history).
        return hashlib.sha256((source_id + digest_ + str(position)).encode()).hexdigest()
    return chunk_id(source_id, digest_, position, form)


@dataclass
class _Build:
    ref: SpecRef
    spec: AgentSpec
    manifest: dict
    status: dict
    draft: Any
    needs: bytes
    version_bytes: bytes
    provenance: dict


def _read_build(ports, source: Principal, wid: str) -> _Build:
    """The committed build, under the workspace writer, with the owner re-proved. A refusal here is named, never a workspace error."""
    store = ports.products.owned(source, wid)
    with store.writer(wid):
        ports.products.owned(source, wid)
        status = store.status(wid)
        try:
            _, ref, manifest = read_committed_build(store, wid, source, status, client_root=ports.client_root, refused=CopyRefused)
        except CopyRefused:
            raise CopyRefused("not_committed_build") from None
        except (WorkspaceError, OSError, ValueError, KeyError, TypeError):
            raise CopyRefused("not_committed_build") from None
        folder = store._find(wid)
        try:
            draft = ops.loads((folder / "design" / "agent-draft.json").read_text(encoding="utf-8"))
            needs = (folder / "needs" / "user-needs.md").read_bytes()
            version = status["spec_current"]
            version_bytes = (folder / "design" / "spec" / f"v{version}.json").read_bytes()
            provenance = store.spec_provenance(wid, version)
        except (OSError, KeyError, ValueError, TypeError):
            raise CopyRefused("not_committed_build") from None
    return _Build(ref=ref, spec=AgentSpec.model_validate(manifest["spec"]), manifest=manifest, status=status, draft=draft, needs=needs,
                  version_bytes=version_bytes, provenance=provenance)


def _draft_is_built(build: _Build) -> bool:
    """The draft travels (§1), so it must be exactly what was built: its stored hash is what the build recorded and its text still hashes to that value. A draft edited since the build
    is not what anyone consented to; the file alone is not trusted to say so."""
    try:
        hashed = compute_spec_hash(AgentSpec.model_validate(build.draft.spec))
    except (ValueError, TypeError):
        return False
    return build.draft.spec_hash == hashed and "sha256:" + hashed == build.manifest.get("source_hash")


def _shape_refusals(build: _Build) -> list[str]:
    spec, found = build.spec, [] if _draft_is_built(build) else ["draft_not_built"]
    if set(spec.capabilities) - ALLOWED_CAPABILITIES:
        found.append("capability_not_allowed")
    if spec.skills:
        found.append("skills_present")
    if spec.tools.modules:
        found.append("tools_present")
    if spec.mcp:
        found.append("mcp_present")
    if build.manifest.get("kept_queries"):
        found.append("kept_queries_present")
    return found


@dataclass
class _Knowledge:
    """The sources the spec lists, read under the source scope, in one snapshot when `connection` is a snapshot connection."""
    index: str | None = None
    model_id: str | None = None
    dimensions: int | None = None
    rows: list[dict] = field(default_factory=list)     # source rows, sorted by source_id
    counts: dict[str, int] = field(default_factory=dict)
    bytes: dict[str, int] = field(default_factory=dict)
    forms: dict[str, int | None] = field(default_factory=dict)
    first_chunks: dict[str, str] = field(default_factory=dict)

    def digest(self) -> str:
        return sources_digest(self.rows)


async def _read_knowledge(connection, ports, source: Principal, wid: str, spec: AgentSpec) -> tuple[_Knowledge, list[str]]:
    """Refusals are named; the query filters are the isolation: client, tenant, the spec's list and this workspace."""
    refusals: list[str] = []
    config = spec.capabilities.get("retrieval")
    if config is None:
        return _Knowledge(), refusals
    index, listed = config["index"], tuple(dict.fromkeys(config.get("sources") or ()))
    if not listed:
        return _Knowledge(index=index), ["sources_required"]
    if len(listed) > MAX_SOURCES:
        return _Knowledge(index=index), ["too_many_sources"]
    scope = TenantScope(client_id=source.client_id, tenant_id=source.tenant_id)
    where = (source_rows.c.client_id == scope.client_id, source_rows.c.tenant_id == scope.tenant_id, source_rows.c.index_name == index)
    row = (await connection.execute(select(indexes.c.model_id, indexes.c.dimensions).where(indexes.c.client_id == scope.client_id,
        indexes.c.tenant_id == scope.tenant_id, indexes.c.name == index))).mappings().first()
    if row is None:
        return _Knowledge(index=index), ["index_missing"]
    wanted = list(listed)
    rows = [dict(item) for item in (await connection.execute(select(source_rows.c.source_id, source_rows.c.kind, source_rows.c.source,
        source_rows.c.content_sha256, source_rows.c.status, source_rows.c.fetched_at, source_rows.c.anatomy, source_rows.c.workspace_id).where(
        *where, source_rows.c.source_id.in_(wanted)).order_by(source_rows.c.source_id))).mappings().all()]
    found = {item["source_id"]: item for item in rows}
    if set(found) != set(listed):
        refusals.append("source_not_listed_here")   # a listed id with no row of this tenant and index (an absent or foreign source)
    if any(item["workspace_id"] != wid for item in rows):
        refusals.append("source_of_other_workspace")
    if any(item["status"] != "ready" for item in rows):
        refusals.append("source_not_ready")
    pending = (await connection.execute(select(func.count()).select_from(ocr_jobs).where(ocr_jobs.c.client_id == scope.client_id,
        ocr_jobs.c.tenant_id == scope.tenant_id, ocr_jobs.c.index_name == index, ocr_jobs.c.source_id.in_(wanted),
        ocr_jobs.c.state.in_(("pending", "running"))))).scalar_one()
    if pending:
        refusals.append("ocr_pending")
    count_where = (chunk_rows.c.client_id == scope.client_id, chunk_rows.c.tenant_id == scope.tenant_id, chunk_rows.c.index_name == index,
                   chunk_rows.c.source_id.in_(wanted))
    totals = dict((await connection.execute(select(chunk_rows.c.source_id, func.count()).where(*count_where)
        .group_by(chunk_rows.c.source_id))).all())
    sizes = dict((await connection.execute(select(chunk_rows.c.source_id, knowledge_bytes_expression()).where(*count_where)
        .group_by(chunk_rows.c.source_id))).all())
    if sum(totals.values()) > MAX_CHUNKS:
        refusals.append("too_many_chunks")
    firsts = dict((await connection.execute(select(chunk_rows.c.source_id, chunk_rows.c.chunk_id).where(*count_where, chunk_rows.c.position == 1))).all())
    forms = {}
    for item in rows:
        form = _chunk_form(item["source_id"], item["content_sha256"], firsts.get(item["source_id"]))
        forms[item["source_id"]] = form
        if form == _UNKNOWN_FORM:
            refusals.append("chunk_form_unknown")
    knowledge = _Knowledge(index=index, model_id=row["model_id"], dimensions=row["dimensions"], rows=rows,
        counts={key: int(value) for key, value in totals.items()}, bytes={key: int(value) for key, value in sizes.items()},
        forms=forms, first_chunks=dict(firsts))
    return knowledge, refusals


def _embedding_refusal(spec: AgentSpec, knowledge: _Knowledge, verdict) -> list[str]:
    if knowledge.index is None:
        return []
    role = spec.models.get("embedding")
    if role is None:
        return ["embedding_model_mismatch"]
    # `openrouter:openai/text-embedding-3-small` against the index's bare `openai/text-embedding-3-small` (knowledge_wiring.new_index_size)
    if role.model.split(":", 1)[-1] != knowledge.model_id:
        return ["embedding_model_mismatch"]
    if not verdict.ok:
        return ["embedding_not_served"]
    return []


# ---- the carried report (§6) ----------------------------------------------------------------------------------------


@dataclass
class _Carry:
    """What travels for the self-test. `report` is None on the phase 2 path when a set and test world are portable but no report is (§6): the
    recipient then tests the copy with their own click (`copy-self-test`), and nothing about a report is carried."""
    evaluation_id: str | None
    report: dict | None
    report_sha256: str
    claim: Any
    set_row: dict
    fixture_row: dict
    case_rows: list[dict]


async def _carryable(session, ports, source: Principal, wid: str, build: _Build, knowledge: _Knowledge, *, allow_no_report: bool = False) -> tuple[_Carry | None, list[str]]:
    """Every rule of §6, read under the source scope. In phase 1 any failure refuses by name at Preview. With `allow_no_report` (the phase 2
    send, spec §6 "a self-test of a copy without a carried report"), a source whose report cannot carry may still travel with its test set and
    test world, when those pass the same privacy rules and the recipient can test it themselves; nothing about a report travels then."""
    scope = QualityScope(client_id=source.client_id, tenant_id=source.tenant_id, workspace_id=wid, subject_id=source.subject_id)
    carried, refusals = await _carried_report(session, ports, source, wid, build, knowledge, scope)
    if carried is not None or not allow_no_report:
        return carried, refusals
    testable = await _testable(session, scope, knowledge, build)
    return testable, [] if testable is not None else refusals


async def _carried_report(session, ports, source: Principal, wid: str, build: _Build, knowledge: _Knowledge, scope: QualityScope) -> tuple[_Carry | None, list[str]]:
    final = await final_report_now(session, scope, spec_ref=build.ref.model_dump(mode="json"))
    if final is None or final.get("no_result"):
        return None, ["no_carryable_report"]
    evaluation_id = final["evaluation_id"]
    try:
        report = await read_report(session, scope, evaluation_id)
        job = await read_job(session, scope, evaluation_id)
    except GuardViolation:
        return None, ["no_carryable_report"]
    body, claim = report.report, job.claim
    if report.phase != "completed" or body.get("recheck") or claim.recheck is not None:
        return None, ["no_carryable_report"]
    if any(case.get("result") == "invalid" for case in body.get("cases", ())):
        return None, ["no_carryable_report"]
    tiles = await ports.evaluation.configured_tiles(source, wid)
    card = await ports.evaluation.report_card(source, wid, evaluation_id, configured_tiles=tiles)
    if not card["gates"]["eligible"] or card["gates"]["accepted_exceptions"] or card["report_sha256"] != report.sha256:
        return None, ["no_carryable_report"]
    own = rollup(report, None, (), baseline_expected=False, configured_tiles=tiles, allow_shared=False)
    if not own["gates"]["eligible"] or own["gates"]["accepted_exceptions"]:
        return None, ["no_carryable_report"]
    set_row, fixture_row, cases = await _versions_of(session, scope, claim.request.set_version, claim.request.set_sha256, claim.request.fixture_version,
                                                     claim.request.fixture_sha256)
    if not _set_travels(set_row, fixture_row, cases, knowledge):
        return None, ["no_carryable_report"]
    return _Carry(evaluation_id=evaluation_id, report=body, report_sha256=report.sha256, claim=claim, set_row=set_row, fixture_row=fixture_row,
                  case_rows=cases), []


def _set_travels(set_row, fixture_row, cases, knowledge: _Knowledge) -> bool:
    """§6's privacy rules for what travels with a copy, report or no report: a test world with no sample data, a set with no sensitive or real-data
    case, and `knowledge_refs` that name exactly the spec's sources with today's counts."""
    if set_row is None or fixture_row is None or cases is None:
        return False
    fixture = fixture_row["payload"]
    if (fixture.get("sample_rows") or fixture.get("recorded_responses") or fixture.get("query_samples")
            or fixture.get("privacy") != "normal"):
        return False
    if any(row["payload"].get("privacy") == "sensitive" or row["payload"].get("source") == "real_data" for row in cases):
        return False
    expected = {(knowledge.index, item["source_id"]): item for item in knowledge.rows} if knowledge.index else {}
    refs = fixture.get("knowledge_refs") or ()
    if len(refs) != len(expected) or {(ref["index_name"], ref["source_id"]) for ref in refs} != set(expected):
        return False
    for ref in refs:
        item = expected[(ref["index_name"], ref["source_id"])]
        if (ref["content_sha256"] != item["content_sha256"] or ref["chunk_count"] != knowledge.counts.get(item["source_id"])
                or ref["byte_count"] != knowledge.bytes.get(item["source_id"])):
            return False
    return True


async def _testable(session, scope, knowledge: _Knowledge, build: _Build) -> _Carry | None:
    """§6, phase 2: the current approved set and test world (the pins `build_task.current_*_pin` read for the Quality tab's start), when they
    can travel. No report, so no evaluation id, claim or digest of one; the recipient's own click starts the self-test (`copy-self-test`)."""
    from agentogami.hosts.build_task import current_fixture_pin, current_set_pin
    set_pin = await current_set_pin(session, scope)
    fixture_pin = await current_fixture_pin(session, scope)
    if set_pin is None or fixture_pin is None:
        return None
    set_row, fixture_row, cases = await _versions_of(session, scope, set_pin.version_id, set_pin.sha256, fixture_pin.version_id, fixture_pin.sha256)
    if not _set_travels(set_row, fixture_row, cases, knowledge):
        return None
    return _Carry(evaluation_id=None, report=None, report_sha256="", claim=None, set_row=set_row, fixture_row=fixture_row, case_rows=cases)


async def _versions_of(session, scope, set_version, set_sha256, fixture_version, fixture_sha256):
    rows = (await session.execute(select(versions).where(versions.c.client_id == scope.client_id, versions.c.tenant_id == scope.tenant_id,
        versions.c.workspace_id == scope.workspace_id, versions.c.state == "approved"))).mappings().all()
    by_key = {(row["kind"], row["version_id"]): dict(row) for row in rows}
    set_row = by_key.get(("set", set_version))
    fixture_row = by_key.get(("fixture", fixture_version))
    if set_row is None or fixture_row is None or set_row["sha256"] != set_sha256 or fixture_row["sha256"] != fixture_sha256:
        return None, None, None
    cases = []
    for pin in set_row["payload"].get("cases", ()):
        case = by_key.get(("case", pin["version_id"]))
        if case is None:
            return None, None, None
        cases.append(case)
    return set_row, fixture_row, cases


def _travel_digest(build: _Build, knowledge: _Knowledge, carry: _Carry | None) -> str:
    body = {"spec_hash": build.ref.spec_hash, "draft_spec_hash": build.draft.spec_hash, "sources": sorted((item["source"], item["content_sha256"]) for item in knowledge.rows),
            "needs_sha256": hashlib.sha256(build.needs).hexdigest(), "skill_pins": [],
            "set_sha256": None if carry is None else carry.set_row["sha256"],
            "fixture_sha256": None if carry is None else carry.fixture_row["sha256"],
            "report_sha256": None if carry is None else carry.report_sha256}
    return hashlib.sha256(json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


def consent_text(language: str, agent: str, documents: int) -> str:
    return _CONSENT[language].format(agent=agent, n=documents)


def sender_consent_text(language: str, *, agent: str, email: str, documents: list[str], with_results: bool) -> str:
    """§5, phase 2: the sender's words. `email` is the recipient's address they typed, shown back to them; `documents` are the names that go."""
    return _SENDER_CONSENT[language].format(agent=agent, email=email, what=_SENDER_WHAT[language][with_results],
                                            documents=_document_list(language, documents))


def _document_list(language: str, documents: list[str]) -> str:
    return _LIST_JOIN[language].join(documents) if documents else {"en": "none", "fa": "هیچ"}[language]


def recipient_consent_text(language: str, *, sender_email: str, agent: str, documents: list[str], with_results: bool) -> str:
    """§5, phase 2: the recipient's words. `sender_email` is the sender's own address, resolved server-side at the time it is shown."""
    return _RECIPIENT_CONSENT[language].format(email=sender_email, agent=agent, what=_RECIPIENT_WHAT[language][with_results],
        documents=_document_list(language, documents), extra=_RECIPIENT_EXTRA[language][with_results])


async def _lifecycle_active(session, source: Principal, wid: str) -> bool:
    table = kernel_tables.workspace_lifecycle
    row = (await session.execute(select(table.c.state, table.c.owner_subject_id).where(table.c.client_id == source.client_id,
        table.c.tenant_id == source.tenant_id, table.c.workspace_id == wid))).first()
    return row is not None and row[0] == "active" and row[1] == source.subject_id


@dataclass
class _Preview:
    build: _Build
    knowledge: _Knowledge
    carry: _Carry | None
    refusals: list[str]
    agent_name: str

    @property
    def documents(self) -> int:
        return len(self.knowledge.rows)

    @property
    def document_names(self) -> list[str]:
        names = {item["source_id"]: item.get("name") for item in self.build.manifest.get("knowledge_sources") or ()}
        return [names.get(item["source_id"]) or item["source"] for item in self.knowledge.rows]

    @property
    def with_results(self) -> bool:
        return self.carry is not None and self.carry.report is not None

    def view(self, language: str) -> dict:
        text = consent_text(language, self.agent_name, self.documents)
        return {"refusals": list(dict.fromkeys(self.refusals)), "ok": not self.refusals, "agent": self.agent_name,
                "spec_hash": self.build.ref.spec_hash, "sources_digest": self.knowledge.digest(),
                "travel_digest": _travel_digest(self.build, self.knowledge, self.carry),
                "counts": {"documents": self.documents, "passages": sum(self.knowledge.counts.values())},
                "consent": {"version": CONSENT_VERSION, "language": language, "text": text,
                            "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest()}}


async def _preview(ports, source: Principal, wid: str, *, snapshot=None, allow_no_report: bool = False) -> _Preview:
    build = await asyncio.to_thread(_read_build, ports, source, wid)
    refusals = _shape_refusals(build)
    if not await _in_session(ports, source, _lifecycle_active, wid):
        refusals.append("workspace_not_active")
    connection = snapshot
    if connection is None:
        async with ports.engine.connect() as fresh:
            knowledge, found = await _read_knowledge(fresh, ports, source, wid, build.spec)
    else:
        knowledge, found = await _read_knowledge(connection, ports, source, wid, build.spec)
    refusals.extend(found)
    verdict = await _validated(ports, build.spec)
    refusals.extend(_embedding_refusal(build.spec, knowledge, verdict))
    carry = None
    if "not_committed_build" not in refusals:
        async with ports.units(scope_of(source)) as uow:
            carry, found = await _carryable(uow.session, ports, source, wid, build, knowledge, allow_no_report=allow_no_report)
        refusals.extend(found)
    agent = _agent_name(build.status, wid, ports, source)
    return _Preview(build=build, knowledge=knowledge, carry=carry, refusals=refusals, agent_name=agent)


async def _in_session(ports, principal, fn, *args):
    async with ports.units(scope_of(principal)) as uow:
        return await fn(uow.session, principal, *args)


async def _validated(ports, spec):
    return await asyncio.to_thread(ports.composer.validate, spec)


def _agent_name(status: dict, wid: str, ports, source: Principal) -> str:
    from agentogami.hosts.agent_home import _display_name
    return status.get("agent_name") or _display_name(ports.products, source, wid, default=wid)


def _new_name(agent: str) -> str:
    return agent[:MAX_AGENT_NAME_CHARS - len(SUFFIX)] + SUFFIX


# ---- public entries (one principal: spec A1; `agent_copy_routes` may import exactly these three and `Ports`) ----------------


async def _human_owner(ports, actor: Principal, wid: str):
    """The current human owner of `wid`, or a refusal. A foreign or absent workspace is `products.owned`'s same 404."""
    store = await asyncio.to_thread(ports.products.owned, actor, wid)
    current = await ports.authority.current(actor.client_id, actor.tenant_id, actor.subject_id)
    if (actor.kind is not PrincipalKind.USER or current is None or current.principal.kind is not PrincipalKind.USER
            or current.principal != actor):
        raise HTTPException(403, "Copying an agent requires the current human workspace owner.")
    return store, current


async def check_owner(ports: Ports, actor: Principal, wid: str) -> None:
    """Refuse, before any body is read, anyone who is not the current human owner of `wid`."""
    await _human_owner(ports, actor, wid)


async def preview_own_agent(ports: Ports, actor: Principal, wid: str, *, language: str = "en") -> dict:
    """The source rules (§2) and the carry rules (§6), as a read. Writes nothing."""
    await _human_owner(ports, actor, wid)
    try:
        return (await _preview(ports, actor, wid)).view(language)
    except CopyRefused as reason:
        return {"ok": False, "refusals": [reason.code], "agent": None, "spec_hash": None, "sources_digest": None, "travel_digest": None,
                "counts": {"documents": 0, "passages": 0}, "consent": None}


async def copy_own_agent(ports: Ports, actor: Principal, wid: str, *, request_key: str, spec_hash: str, sources_digest: str,
                         travel_digest: str, consent_sha256: str, language: str) -> dict:
    """Copy the caller's own agent into a new workspace of the caller's own account. One principal, no target: the only public way in."""
    return await _copy_between_principals(ports, source=actor, target=actor, workspace_id=wid, request_key=request_key, spec_hash=spec_hash,
        sources_digest=sources_digest, travel_digest=travel_digest, consent_sha256=consent_sha256, language=language)


_OFFER_MISSING = "unknown offer"
_OFFER_NOT_FOUND = HTTPException(404, _OFFER_MISSING)
_CLEARED_OFFER_FIELDS = {"agent_name": None, "document_names": None, "recipient_email_sha256": None}   # a closed offer keeps ids, hashes, the masked hint and its dates: no name, no address
_SENDER_SAFE_CODES = frozenset({"draft_not_built", "rewrite_failed", "source_changed", "secret_in_text", "residue_detected", "workspace_not_active", "sender_unavailable", "no_carryable_report", "source_erased",
                                "not_committed_build", "skills_present", "tools_present", "mcp_present", "kept_queries_present", "source_not_ready", "ocr_pending", "embedding_not_served", "embedding_model_mismatch", "offer_expired"})
_RECIPIENT_SAFE_CODES = frozenset({"in_progress", "index_pinned_to_other_model", "consent_changed", "recipient_cannot_build", "offer_expired",
                                   "offer_revoked", "offer_declined", "offer_failed", "offer_being_accepted", "offer_unavailable", "offer_limit"})


def _email_digest(email: str) -> str:
    return hashlib.sha256(email.encode("utf-8")).hexdigest()


def _email_hint(email: str) -> str:
    """For the sender's own list: the address they typed, masked, so a row is recognisable without keeping the address (§4 "no email")."""
    local, _, domain = email.partition("@")
    return (local[:1] or "") + "***@" + domain


async def _now(ports):
    return await _db_now(ports)


def _email_of(ports, principal) -> str | None:
    """The address the deployment's own sign-in record holds for this exact person, or None. Never from a field a browser sent."""
    if ports.identity is None:
        return None
    return ports.identity.email_of(principal.client_id, principal.tenant_id, principal.subject_id)


def _plain_email(value) -> str | None:
    """The typed address in the sign-in list's own form, or None. Nothing about it is looked up: the same work for anyone."""
    from agentogami.kernel.compose.deploy import plain_email
    try:
        return plain_email(value)
    except (ValueError, TypeError):
        return None


def _offer_view(preview: _Preview, language: str, *, email: str, sender_email: str | None) -> dict:
    text = None
    if sender_email is not None and not preview.refusals:
        text = sender_consent_text(language, agent=preview.agent_name, email=email, documents=preview.document_names, with_results=preview.with_results)
    view = preview.view(language)
    if text is None:
        return {**view, "consent": None, "with_results": preview.with_results, "documents": preview.document_names, "ok": False,
                "refusals": list(dict.fromkeys([*view["refusals"], *([] if sender_email is not None else ["sender_email_unknown"])]))}
    return {**view, "with_results": preview.with_results, "documents": preview.document_names,
            "consent": {"version": OFFER_CONSENT_VERSION, "language": language, "text": text, "sha256": _sha_text(text)}}


async def preview_offer(ports: Ports, actor: Principal, wid: str, *, email: str, language: str = "en") -> dict:
    """§5, phase 2: the sender's consent screen for this exact address. Computed the same way for an address with or without an account."""
    await _human_owner(ports, actor, wid)
    clean = _plain_email(email)
    if clean is None:
        return {"ok": False, "refusals": ["invalid_email"], "agent": None, "spec_hash": None, "sources_digest": None, "travel_digest": None,
                "counts": {"documents": 0, "passages": 0}, "consent": None, "with_results": False, "documents": []}
    try:
        preview = await _preview(ports, actor, wid, allow_no_report=True)
    except CopyRefused as reason:
        return {"ok": False, "refusals": [reason.code], "agent": None, "spec_hash": None, "sources_digest": None, "travel_digest": None,
                "counts": {"documents": 0, "passages": 0}, "consent": None, "with_results": False, "documents": []}
    return _offer_view(preview, language, email=clean, sender_email=_email_of(ports, actor))


async def _lock_offer_limits(conn, actor, digest_):
    """One sender and one recipient address at a time, in a fixed order, so the two counts below cannot be raced past (§10)."""
    keys = sorted((f"agent-copy-offer:sender:{actor.client_id}:{actor.tenant_id}:{actor.subject_id}", f"agent-copy-offer:recipient:{actor.client_id}:{digest_}"))
    for key in keys:
        await conn.execute(select(func.pg_advisory_xact_lock(func.hashtextextended(key, 0))))


async def send_offer(ports: Ports, actor: Principal, wid: str, *, email: str, request_key: str, spec_hash: str, sources_digest: str, travel_digest: str,
                     consent_sha256: str, language: str, rights_confirmed: bool) -> dict:
    """§2 and §5, phase 2: record the sender's consent to offer this agent to whoever signs in with `email`. Nothing is copied and the address is never
    looked up here, so the answer is the same for an unknown email (§3): every outcome below depends only on the sender and on what they sent."""
    await _human_owner(ports, actor, wid)
    clean = _plain_email(email)
    if clean is None:
        raise CopyRefused("invalid_email")
    if not rights_confirmed:
        raise CopyRefused("rights_not_confirmed")
    sender_email = _email_of(ports, actor)
    if sender_email is None:
        raise CopyRefused("sender_email_unknown")
    if clean == sender_email:
        raise CopyRefused("own_email")
    preview = await _preview(ports, actor, wid, allow_no_report=True)
    if preview.refusals:
        raise CopyRefused(preview.refusals[0])
    if preview.build.ref.spec_hash != spec_hash or preview.knowledge.digest() != sources_digest or _travel_digest(preview.build, preview.knowledge, preview.carry) != travel_digest:
        raise CopyRefused("source_changed")
    text = sender_consent_text(language, agent=preview.agent_name, email=clean, documents=preview.document_names, with_results=preview.with_results)
    if _sha_text(text) != consent_sha256:
        raise CopyRefused("consent_changed")
    digest_ = _email_digest(clean)
    key = hashlib.sha256(json.dumps([actor.tenant_id, request_key]).encode()).hexdigest()
    offer_id = uuid4().hex
    async with ports.engine.begin() as conn:
        await _lock_offer_limits(conn, actor, digest_)
        existing = (await conn.execute(select(agent_copy_offers).where(agent_copy_offers.c.client_id == actor.client_id, agent_copy_offers.c.source_tenant_id == actor.tenant_id,
            agent_copy_offers.c.source_subject_id == actor.subject_id, agent_copy_offers.c.request_key_sha256 == key))).mappings().first()
        if existing is not None:
            # A closed offer has dropped its address hash; the consent hash binds the address, so the retry is still proved to be the same request.
            if existing["recipient_email_sha256"] not in (None, digest_) or existing["travel_digest"] != travel_digest or existing["sender_consent_sha256"] != consent_sha256:
                raise CopyRefused("request_key_used")
            return {"offer_id": existing["offer_id"], "state": existing["state"], "expires_at": existing["expires_at"].isoformat()}
        now = (await conn.execute(select(func.now()))).scalar_one()
        sent_today = (await conn.execute(select(func.count()).select_from(agent_copy_offers).where(agent_copy_offers.c.client_id == actor.client_id,
            agent_copy_offers.c.source_tenant_id == actor.tenant_id, agent_copy_offers.c.source_subject_id == actor.subject_id,
            agent_copy_offers.c.created_at > now - func.make_interval(0, 0, 0, 1)))).scalar_one()
        pending_for_recipient = (await conn.execute(select(func.count()).select_from(agent_copy_offers).where(agent_copy_offers.c.client_id == actor.client_id,
            agent_copy_offers.c.recipient_email_sha256 == digest_, agent_copy_offers.c.state == "pending", agent_copy_offers.c.expires_at > now))).scalar_one()
        from_this_sender = (await conn.execute(select(func.count()).select_from(agent_copy_offers).where(agent_copy_offers.c.client_id == actor.client_id, agent_copy_offers.c.recipient_email_sha256 == digest_,
            agent_copy_offers.c.source_tenant_id == actor.tenant_id, agent_copy_offers.c.source_subject_id == actor.subject_id, agent_copy_offers.c.state == "pending", agent_copy_offers.c.expires_at > now))).scalar_one()
        if sent_today >= OFFERS_PER_SENDER_DAY or pending_for_recipient >= OFFERS_PENDING_PER_RECIPIENT or from_this_sender >= OFFERS_PENDING_PER_SENDER_RECIPIENT:
            raise CopyRefused("offer_limit")
        expires = now + func.make_interval(0, 0, 0, OFFER_LIFETIME_DAYS)
        await conn.execute(pg_insert(agent_copy_offers).values(client_id=actor.client_id, tenant_id="*", offer_id=offer_id, state="pending", request_key_sha256=key,  # writer-check: agent_copy_offers
            source_tenant_id=actor.tenant_id, source_subject_id=actor.subject_id, source_workspace_id=wid, source_spec_hash=spec_hash, source_sources_digest=sources_digest,
            travel_digest=travel_digest, with_results=preview.with_results, recipient_email_sha256=digest_, recipient_hint=_email_hint(clean), agent_name=preview.agent_name,
            document_names=preview.document_names, language=language, sender_consent_version=OFFER_CONSENT_VERSION, sender_consent_sha256=consent_sha256, sender_consented_at=func.now(),
            expires_at=expires))
        expires_at = (await conn.execute(select(agent_copy_offers.c.expires_at).where(agent_copy_offers.c.client_id == actor.client_id, agent_copy_offers.c.offer_id == offer_id))).scalar_one()
    return {"offer_id": offer_id, "state": "pending", "expires_at": expires_at.isoformat()}


def _well_formed_offer_id(offer_id) -> bool:
    """Ported with changes (a value longer than any real id never reaches the database). The offer id is 32 hex characters."""
    return isinstance(offer_id, str) and 0 < len(offer_id) <= 64


async def _load_offer(conn, client_id, offer_id):
    row = (await conn.execute(select(agent_copy_offers).where(agent_copy_offers.c.client_id == client_id, agent_copy_offers.c.offer_id == offer_id))).mappings().first()
    return None if row is None else dict(row)


async def _received(ports, actor: Principal, offer_id: str):
    """The offer if its recipient address is this signed-in person's, re-read from the deployment's own records; any other case is the same 404."""
    if actor.kind is not PrincipalKind.USER:
        raise _OFFER_NOT_FOUND
    current = await ports.authority.current(actor.client_id, actor.tenant_id, actor.subject_id)
    if current is None or current.principal != actor:
        raise _OFFER_NOT_FOUND
    email = _email_of(ports, actor)
    if email is None or not _well_formed_offer_id(offer_id):
        raise _OFFER_NOT_FOUND
    async with ports.engine.connect() as conn:
        row = await _load_offer(conn, actor.client_id, offer_id)
    if row is None:
        raise _OFFER_NOT_FOUND
    # An open offer is matched by the address; a closed one has dropped its hash, so only the person it was closed for (who accepted, declined or began to accept) still sees its state.
    decided = row["recipient_tenant_id"] == actor.tenant_id and row["recipient_subject_id"] == actor.subject_id
    if row["recipient_email_sha256"] != _email_digest(email) and not (row["recipient_email_sha256"] is None and decided):
        raise _OFFER_NOT_FOUND
    return row


async def _sent(ports, actor: Principal, offer_id: str):
    """The offer if this signed-in person sent it; any other case is the same 404."""
    if actor.kind is not PrincipalKind.USER or not _well_formed_offer_id(offer_id):
        raise _OFFER_NOT_FOUND
    async with ports.engine.connect() as conn:
        row = await _load_offer(conn, actor.client_id, offer_id)
    if row is None or row["source_tenant_id"] != actor.tenant_id or row["source_subject_id"] != actor.subject_id:
        raise _OFFER_NOT_FOUND
    return row


def _effective_state(row, now) -> str:
    """An open offer past its time reads as expired from the moment it passes, whether or not a sweep has written that yet."""
    return "expired" if row["state"] == "pending" and row["expires_at"] <= now else row["state"]


async def _sender_of(ports, row) -> Principal | None:
    """The sender as a current principal, or None when they no longer hold that identity."""
    current = await ports.authority.current(row["client_id"], row["source_tenant_id"], row["source_subject_id"])
    return None if current is None or current.principal.kind is not PrincipalKind.USER else current.principal


async def _source_still_offered(ports, row) -> tuple[Principal | None, bool]:
    """The sender, and whether the source they offered still exists under them: both re-read, never the row's word."""
    sender = await _sender_of(ports, row)
    if sender is None:
        return None, False
    try:
        await asyncio.to_thread(ports.products.owned, sender, row["source_workspace_id"])
    except HTTPException:
        return sender, False
    return sender, True


async def my_offers(ports: Ports, actor: Principal) -> dict:
    """§4: "in phase 2 each party sees only its own offers". Received: open offers addressed to this person's address (agent and document count only until
    they open it). Sent: every offer this person sent, with the state and the masked address."""
    await sweep_offers(ports)
    now = await _now(ports)
    email = _email_of(ports, actor)
    digest_ = None if email is None else _email_digest(email)
    async with ports.engine.connect() as conn:
        received = [] if digest_ is None else (await conn.execute(select(agent_copy_offers).where(agent_copy_offers.c.client_id == actor.client_id,
            agent_copy_offers.c.recipient_email_sha256 == digest_, agent_copy_offers.c.state.in_(("pending", "accepting"))).order_by(agent_copy_offers.c.created_at.desc()))).mappings().all()
        sent = (await conn.execute(select(agent_copy_offers).where(agent_copy_offers.c.client_id == actor.client_id, agent_copy_offers.c.source_tenant_id == actor.tenant_id,
            agent_copy_offers.c.source_subject_id == actor.subject_id).order_by(agent_copy_offers.c.created_at.desc()).limit(50))).mappings().all()
        accepted_copies = [row["copy_id"] for row in sent if row["state"] == "accepted" and row["copy_id"]]
        lost = set() if not accepted_copies else set((await conn.execute(select(agent_copies.c.copy_id).where(agent_copies.c.client_id == actor.client_id,
            agent_copies.c.copy_id.in_(accepted_copies), agent_copies.c.state == "failed"))).scalars().all())
    return {"received": [{"offer_id": row["offer_id"], "agent": row["agent_name"], "documents": len(row["document_names"] or ()), "state": _effective_state(row, now),
                          "expires_at": row["expires_at"].isoformat()} for row in received if _effective_state(row, now) in ("pending", "accepting")],
            "sent": [{"offer_id": row["offer_id"], "agent": row["agent_name"], "recipient": row["recipient_hint"], "state": "failed" if row["copy_id"] in lost else _effective_state(row, now),
                      "expires_at": row["expires_at"].isoformat(), "created_at": row["created_at"].isoformat(), "refusal_code": _sender_code(row, lost)} for row in sent]}


def _sender_code(row, lost) -> str | None:
    """What the sender may read of a closed offer: a reason about their own agent is named; a reason about the recipient's account is only "not delivered"."""
    if row["copy_id"] in lost:
        return "not_delivered"
    code = row["refusal_code"]
    return None if code is None else code if code in _SENDER_SAFE_CODES else "not_delivered"


async def view_offer(ports: Ports, actor: Principal, offer_id: str, *, language: str = "en") -> dict:
    """The recipient's consent screen, built from the offer's own snapshot (agent, documents, results) and the sender's current address."""
    await sweep_offers(ports)
    row = await _received(ports, actor, offer_id)
    now = await _now(ports)
    state = _effective_state(row, now)
    if state not in ("pending", "accepting"):
        return {"offer_id": offer_id, "state": state, "available": False, "consent": None, "agent": None, "documents": [], "expires_at": row["expires_at"].isoformat()}
    sender, source_there = await _source_still_offered(ports, row)
    sender_email = None if sender is None else _email_of(ports, sender)
    if not source_there or sender_email is None:
        return {"offer_id": offer_id, "state": state, "available": False, "consent": None, "agent": row["agent_name"], "documents": [],
                "expires_at": row["expires_at"].isoformat()}
    text = recipient_consent_text(language, sender_email=sender_email, agent=row["agent_name"], documents=row["document_names"] or [], with_results=row["with_results"])
    return {"offer_id": offer_id, "state": state, "available": True, "agent": row["agent_name"], "documents": row["document_names"] or [], "with_results": row["with_results"],
            "expires_at": row["expires_at"].isoformat(), "consent": {"version": OFFER_CONSENT_VERSION, "language": language, "text": text, "sha256": _sha_text(text)}}


async def _close_offer(ports, offer_id, client_id, state, code=None):
    """Move an offer that is not yet `accepted` to a closed state, once, keeping ids and hashes only."""
    async with ports.engine.begin() as conn:
        await conn.execute(update(agent_copy_offers).where(agent_copy_offers.c.client_id == client_id, agent_copy_offers.c.offer_id == offer_id,  # writer-check: agent_copy_offers
            agent_copy_offers.c.state.in_(("pending", "accepting"))).values(state=state, refusal_code=code, updated_at=func.now(), **_CLEARED_OFFER_FIELDS))


async def _idle_accepting(conn, locked):
    """Whether an `accepting` offer has no live work holding its copy row, so it may be closed. Read under the offer's lock, without locking the copy row (the lock order)."""
    return not _work_is_live(await _offer_copy(conn, locked), (await conn.execute(select(func.now()))).scalar_one())


async def decline_offer(ports: Ports, actor: Principal, offer_id: str) -> dict:
    """The recipient says no. Nothing is copied; the row is closed. A closed offer answers its state, so a repeat of the same click is a no-op. An `accepting` offer with no live work may also be declined."""
    await _received(ports, actor, offer_id)
    was_accepting = None
    async with ports.engine.begin() as conn:
        locked = (await conn.execute(select(agent_copy_offers).where(agent_copy_offers.c.client_id == actor.client_id, agent_copy_offers.c.offer_id == offer_id).with_for_update())).mappings().one()
        closable = locked["state"] == "pending" or (locked["state"] == "accepting" and locked["recipient_tenant_id"] == actor.tenant_id and locked["recipient_subject_id"] == actor.subject_id
                                                     and await _idle_accepting(conn, locked))
        if not closable:
            return {"offer_id": offer_id, "state": locked["state"]}
        now = (await conn.execute(select(func.now()))).scalar_one()
        state = "expired" if locked["expires_at"] <= now else "declined"
        await conn.execute(update(agent_copy_offers).where(agent_copy_offers.c.client_id == actor.client_id, agent_copy_offers.c.offer_id == offer_id).values(  # writer-check: agent_copy_offers
            state=state, recipient_tenant_id=actor.tenant_id, recipient_subject_id=actor.subject_id, updated_at=func.now(), **_CLEARED_OFFER_FIELDS))
        was_accepting = dict(locked) if locked["state"] == "accepting" else None
    if was_accepting is not None:
        await _fail_idle_copy(ports, was_accepting, "offer_" + state)
    return {"offer_id": offer_id, "state": state}


async def revoke_offer(ports: Ports, actor: Principal, offer_id: str) -> dict:
    """The sender takes an offer back before it is accepted: `pending`, or `accepting` with no live work holding its copy row (a crash left it). While work runs, or once accepted, the copy is theirs to finish (§5)."""
    await _sent(ports, actor, offer_id)
    was_accepting = None
    async with ports.engine.begin() as conn:
        locked = (await conn.execute(select(agent_copy_offers).where(agent_copy_offers.c.client_id == actor.client_id, agent_copy_offers.c.offer_id == offer_id).with_for_update())).mappings().one()
        if locked["state"] == "accepted":
            raise CopyRefused("already_accepted")
        if locked["state"] == "accepting" and not await _idle_accepting(conn, locked):
            raise CopyRefused("offer_being_accepted")
        if locked["state"] not in ("pending", "accepting"):
            return {"offer_id": offer_id, "state": locked["state"]}
        now = (await conn.execute(select(func.now()))).scalar_one()
        state = "expired" if locked["expires_at"] <= now else "revoked"
        await conn.execute(update(agent_copy_offers).where(agent_copy_offers.c.client_id == actor.client_id, agent_copy_offers.c.offer_id == offer_id).values(  # writer-check: agent_copy_offers
            state=state, updated_at=func.now(), **_CLEARED_OFFER_FIELDS))
        was_accepting = dict(locked) if locked["state"] == "accepting" else None
    if was_accepting is not None:
        await _fail_idle_copy(ports, was_accepting, "offer_" + state)
    return {"offer_id": offer_id, "state": state}


async def _accept_begin(ports, actor, offer_id, *, consent_sha256):
    """Under the offer's own lock: a pending offer becomes `accepting` for this recipient, or a repeat of the click by the same person continues. Past its time an open offer closes, unless live
    work holds its copy row. A retry whose consent differs (another language) restarts the consent when nothing is running, so the words last read are the ones recorded. Everything else refuses."""
    closed, restarted = None, False
    async with ports.engine.begin() as conn:
        locked = (await conn.execute(select(agent_copy_offers).where(agent_copy_offers.c.client_id == actor.client_id, agent_copy_offers.c.offer_id == offer_id).with_for_update())).mappings().one()
        state = locked["state"]
        now = (await conn.execute(select(func.now()))).scalar_one()
        where = (agent_copy_offers.c.client_id == actor.client_id, agent_copy_offers.c.offer_id == offer_id)
        live = state == "accepting" and _work_is_live(await _offer_copy(conn, locked), now)
        if state in ("pending", "accepting") and locked["expires_at"] <= now and not live:
            await conn.execute(update(agent_copy_offers).where(*where).values(state="expired", updated_at=func.now(), **_CLEARED_OFFER_FIELDS))  # writer-check: agent_copy_offers
            closed = dict(locked)
            state = None   # closed in this commit; the refusal follows it
        elif state == "pending":
            await conn.execute(update(agent_copy_offers).where(*where).values(  # writer-check: agent_copy_offers
                state="accepting", recipient_tenant_id=actor.tenant_id, recipient_subject_id=actor.subject_id, recipient_consent_version=OFFER_CONSENT_VERSION,
                recipient_consent_sha256=consent_sha256, recipient_consented_at=func.now(), updated_at=func.now()))
        elif state == "accepting":
            if locked["recipient_tenant_id"] != actor.tenant_id or locked["recipient_subject_id"] != actor.subject_id:
                raise CopyRefused("offer_being_accepted")
            if locked["recipient_consent_sha256"] != consent_sha256:
                if live:
                    raise CopyRefused("offer_being_accepted")
                await conn.execute(update(agent_copy_offers).where(*where).values(recipient_consent_sha256=consent_sha256, recipient_consented_at=func.now(), updated_at=func.now()))  # writer-check: agent_copy_offers
                restarted = True
        else:
            raise CopyRefused({"accepted": "offer_accepted", "declined": "offer_declined", "revoked": "offer_revoked", "expired": "offer_expired", "failed": "offer_failed"}.get(state, "offer_unavailable"))
    if state is None:
        await _fail_idle_copy(ports, closed, "offer_expired")
        raise CopyRefused("offer_expired")
    if restarted:   # the copy row records the words last read; only when no attempt holds it (separate from the offer's lock: the lock order)
        key = _copy_key(locked["source_tenant_id"], "offer:" + offer_id)
        async with ports.engine.begin() as conn:
            await conn.execute(update(agent_copies).where(agent_copies.c.client_id == actor.client_id, agent_copies.c.actor_subject_id == locked["source_subject_id"],  # writer-check: agent_copies
                agent_copies.c.source_tenant_id == locked["source_tenant_id"], agent_copies.c.request_key_sha256 == key, agent_copies.c.state == "writing",
                (agent_copies.c.lease_until.is_(None) | (agent_copies.c.lease_until <= func.now()))).values(recipient_consent_sha256=consent_sha256, recipient_consented_at=func.now(), updated_at=func.now()))


async def accept_offer(ports: Ports, actor: Principal, offer_id: str, *, consent_sha256: str, language: str) -> dict:
    """§2, phase 2: the one entry that reaches the two-principal core across accounts. The recipient is the signed-in person, read from their own session
    and matched against the offer's stored address hash; the sender is re-read from the deployment's own records. Nothing in the request names either."""
    row = await _received(ports, actor, offer_id)
    if row["state"] == "accepted":
        return await _resume_accepted(ports, actor, row)
    if actor.tenant_id == row["source_tenant_id"] and actor.subject_id == row["source_subject_id"]:
        raise HTTPException(404, _OFFER_MISSING)    # an offer to your own address is not a path into your own account
    if "workspace.build" not in actor.scopes:
        raise CopyRefused("recipient_cannot_build")
    sender, source_there = await _source_still_offered(ports, row)
    sender_email = None if sender is None else _email_of(ports, sender)
    if row["state"] in ("pending", "accepting") and (not source_there or sender_email is None):
        await _close_offer(ports, offer_id, actor.client_id, "failed", "sender_unavailable")
        raise CopyRefused("offer_unavailable")
    if row["state"] in ("pending", "accepting"):
        text = recipient_consent_text(language, sender_email=sender_email, agent=row["agent_name"], documents=row["document_names"] or [], with_results=row["with_results"])
        if _sha_text(text) != consent_sha256:
            raise CopyRefused("consent_changed")
    await _accept_begin(ports, actor, offer_id, consent_sha256=consent_sha256)
    try:
        return await _copy_between_principals(ports, source=sender, target=actor, workspace_id=row["source_workspace_id"], request_key="offer:" + offer_id, spec_hash=row["source_spec_hash"],
            sources_digest=row["source_sources_digest"], travel_digest=row["travel_digest"], consent_sha256=row["sender_consent_sha256"], language=row["language"],
            offer_id=offer_id, recipient_consent_sha256=consent_sha256, sender_consent_version=row["sender_consent_version"], allow_no_report=True,
            sender_consented_at=row["sender_consented_at"], offer_agent_name=row["agent_name"])
    except CopyRefused as refused:
        if refused.code != "in_progress":
            await _close_offer(ports, offer_id, actor.client_id, "failed", refused.code)
        if refused.code in _RECIPIENT_SAFE_CODES:
            raise
        logger.info("offer refused at accept: %s", refused.code)   # the real code is on the offer and copy rows, for the sender and the operator
        raise CopyRefused("offer_unavailable") from None
    except HTTPException:
        await _close_offer(ports, offer_id, actor.client_id, "failed", "sender_unavailable")
        raise CopyRefused("offer_unavailable") from None


async def _resume_accepted(ports, actor, row):
    """A repeat of an accepted offer by the same person: the copy they already have, or the last step of a crash."""
    if row["recipient_tenant_id"] != actor.tenant_id or row["recipient_subject_id"] != actor.subject_id or row["copy_id"] is None:
        raise _OFFER_NOT_FOUND
    copy = await _load_row(ports, row["copy_id"])
    if copy["state"] == "published":
        return _result(copy)
    if copy["state"] == "failed":
        raise CopyRefused("offer_unavailable")   # the raw code stays on the row, for the operator
    return _result(await _resume_committed(ports, ports.products.store(), copy))


ERASE_REASON = "^[a-z][a-z0-9_]{2,63}$"


async def erase_copy(ports: Ports, operator: Principal, copy_id: str, *, reason: str) -> dict:
    """§4: erase one copy under a legal order. The route's `deployment_operator` gate and this row are the whole authority: the copy's own row names
    the exact target, the target owner and that it landed; the operator names neither. A `failed` row whose data landed first gets an empty workspace
    shell from the row so the coordinator can erase it. No admin route copies an agent or reads either side; this one only ends one."""
    if ports.retirement is None:
        raise CopyRefused("erase_unavailable")
    service = ports.retirement() if callable(ports.retirement) else ports.retirement
    if service is None:
        raise CopyRefused("erase_unavailable")
    if not isinstance(copy_id, str) or not copy_id:
        raise _OFFER_NOT_FOUND
    async with ports.engine.connect() as conn:
        row = (await conn.execute(select(agent_copies).where(agent_copies.c.client_id == operator.client_id, agent_copies.c.copy_id == copy_id))).mappings().first()
    if row is None or row["state"] not in ("published", "failed"):
        raise _OFFER_NOT_FOUND
    if row["erased_at"] is not None:
        return {"copy_id": copy_id, "state": "erased", "workspace_id": row["target_workspace_id"]}
    target = _target_principal(row)
    workspace_id = row["target_workspace_id"]
    if row["state"] == "failed":
        async with ports.units(scope_of(target)) as uow:
            lifecycle = kernel_tables.workspace_lifecycle
            landed = (await uow.session.execute(select(lifecycle.c.state).where(lifecycle.c.client_id == target.client_id, lifecycle.c.tenant_id == target.tenant_id,
                lifecycle.c.workspace_id == workspace_id))).first()
        if landed is None:   # nothing landed for this copy (a refusal before step 4 commits): there is nothing to erase, and the audit row says so
            async with ports.engine.begin() as conn:
                await conn.execute(update(agent_copies).where(agent_copies.c.client_id == operator.client_id, agent_copies.c.copy_id == copy_id, agent_copies.c.erased_at.is_(None)).values(  # writer-check: agent_copies
                    erase_reason=reason, erased_at=func.now(), erased_by_subject_id=operator.subject_id, updated_at=func.now()))
            return {"copy_id": copy_id, "state": "erased", "workspace_id": workspace_id}
        store = ports.products.store(create=True)
        await asyncio.to_thread(store.restore_import_shell, owner_folder(target), workspace_id, principal_binding(target))
    async with ports.engine.begin() as conn:   # the reason is on the row before anything is erased; `erased_at` only after the receipt
        await conn.execute(update(agent_copies).where(agent_copies.c.client_id == operator.client_id, agent_copies.c.copy_id == copy_id).values(  # writer-check: agent_copies
            erase_reason=reason, erased_by_subject_id=operator.subject_id, updated_at=func.now()))
    receipt = await service.erase_copied_workspace(target, workspace_id)
    if receipt.state != "erased":
        raise CopyRefused("erase_incomplete")
    async with ports.engine.begin() as conn:
        await conn.execute(update(agent_copies).where(agent_copies.c.client_id == operator.client_id, agent_copies.c.copy_id == copy_id, agent_copies.c.erased_at.is_(None)).values(  # writer-check: agent_copies
            erased_at=func.now(), updated_at=func.now()))
    return {"copy_id": copy_id, "state": "erased", "workspace_id": workspace_id}


async def close_offers_for_workspace(uow, workspace) -> None:
    """§4, must-fix 4: in the retirement's decide transaction, open offers of this workspace close, so the names they carry go with it. Rows a target unit holds right now are skipped
    (retirement holds the lifecycle lock and the target unit waits for it, so waiting here would deadlock); that acceptance ends itself, or the sweep does."""
    held = (await uow.session.execute(select(agent_copy_offers.c.offer_id).where(agent_copy_offers.c.client_id == workspace.client_id, agent_copy_offers.c.source_tenant_id == workspace.tenant_id,
        agent_copy_offers.c.source_workspace_id == workspace.workspace_id, agent_copy_offers.c.state.in_(("pending", "accepting"))).with_for_update(skip_locked=True))).scalars().all()
    if held:
        await uow.session.execute(update(agent_copy_offers).where(agent_copy_offers.c.client_id == workspace.client_id, agent_copy_offers.c.offer_id.in_(held)).values(  # writer-check: agent_copy_offers
            state="failed", refusal_code="source_erased", updated_at=func.now(), **_CLEARED_OFFER_FIELDS))


async def sweep_offers(ports: Ports) -> dict:
    """§10: open offers past their lifetime are closed (the consented content is stale), so their names stop being kept. An `accepting` offer past its time closes too, unless live work holds its
    copy row. Idempotent. Called at start-up and whenever anyone lists offers."""
    async with ports.engine.begin() as conn:
        now = await _db_now(ports)
        result = await conn.execute(update(agent_copy_offers).where(agent_copy_offers.c.client_id == ports.client_id, agent_copy_offers.c.state == "pending",  # writer-check: agent_copy_offers
            agent_copy_offers.c.expires_at <= now).values(state="expired", updated_at=func.now(), **_CLEARED_OFFER_FIELDS))
        expired = result.rowcount
        accepting = [dict(row) for row in (await conn.execute(select(agent_copy_offers).where(agent_copy_offers.c.client_id == ports.client_id, agent_copy_offers.c.state == "accepting",
            agent_copy_offers.c.expires_at <= now))).mappings()]
    for row in accepting:
        async with ports.engine.begin() as conn:
            locked = (await conn.execute(select(agent_copy_offers).where(agent_copy_offers.c.client_id == row["client_id"], agent_copy_offers.c.offer_id == row["offer_id"]).with_for_update())).mappings().one()
            if locked["state"] != "accepting" or not await _idle_accepting(conn, locked):
                continue
            await conn.execute(update(agent_copy_offers).where(agent_copy_offers.c.client_id == row["client_id"], agent_copy_offers.c.offer_id == row["offer_id"]).values(  # writer-check: agent_copy_offers
                state="expired", updated_at=func.now(), **_CLEARED_OFFER_FIELDS))
        await _fail_idle_copy(ports, row, "offer_expired")
        expired += 1
    return {"expired": expired, "source_gone": await _close_offers_of_retired_sources(ports), "copies_failed": await _fail_copies_of_closed_offers(ports)}


async def _close_offers_of_retired_sources(ports) -> int:
    """What `close_offers_for_workspace` skipped because a target unit held the row: an open offer whose source is no longer active closes here, once nothing is running on it."""
    lifecycle = kernel_tables.workspace_lifecycle
    joined = agent_copy_offers.join(lifecycle, (lifecycle.c.client_id == agent_copy_offers.c.client_id) & (lifecycle.c.tenant_id == agent_copy_offers.c.source_tenant_id)
                                    & (lifecycle.c.workspace_id == agent_copy_offers.c.source_workspace_id))
    async with ports.engine.connect() as conn:
        rows = [dict(row) for row in (await conn.execute(select(agent_copy_offers).select_from(joined).where(agent_copy_offers.c.client_id == ports.client_id,
            agent_copy_offers.c.state.in_(("pending", "accepting")), lifecycle.c.state != "active"))).mappings()]
    closed = 0
    for row in rows:
        async with ports.engine.begin() as conn:
            locked = (await conn.execute(select(agent_copy_offers).where(agent_copy_offers.c.client_id == row["client_id"], agent_copy_offers.c.offer_id == row["offer_id"]).with_for_update())).mappings().one()
            if locked["state"] not in ("pending", "accepting") or (locked["state"] == "accepting" and not await _idle_accepting(conn, locked)):
                continue
            await conn.execute(update(agent_copy_offers).where(agent_copy_offers.c.client_id == row["client_id"], agent_copy_offers.c.offer_id == row["offer_id"]).values(  # writer-check: agent_copy_offers
                state="failed", refusal_code="source_erased", updated_at=func.now(), **_CLEARED_OFFER_FIELDS))
        await _fail_idle_copy(ports, row, "source_erased")
        closed += 1
    return closed


async def _fail_copies_of_closed_offers(ports) -> int:
    """A copy row whose offer has closed and whose lease is dead can never finish (`_accept_begin` refuses, and the target unit checks the offer): it ends here. An own-account copy has no offer and is not touched."""
    async with ports.engine.connect() as conn:
        idle = [dict(row) for row in (await conn.execute(select(agent_copies).where(agent_copies.c.client_id == ports.client_id, agent_copies.c.state == "writing",
            agent_copies.c.lease_until.is_(None) | (agent_copies.c.lease_until <= func.now())))).mappings()]
        failed = 0
        for row in idle:
            closed = (await conn.execute(select(agent_copy_offers.c.offer_id).where(agent_copy_offers.c.client_id == row["client_id"], agent_copy_offers.c.source_tenant_id == row["source_tenant_id"],
                agent_copy_offers.c.source_subject_id == row["source_subject_id"], agent_copy_offers.c.source_workspace_id == row["source_workspace_id"],
                agent_copy_offers.c.state.in_(("declined", "revoked", "expired", "failed"))))).scalars().all()
            if not any(_copy_key(row["source_tenant_id"], "offer:" + offer_id) == row["request_key_sha256"] for offer_id in closed):
                continue
            async with ports.engine.begin() as writer:
                result = await writer.execute(update(agent_copies).where(agent_copies.c.client_id == row["client_id"], agent_copies.c.copy_id == row["copy_id"], agent_copies.c.state == "writing",  # writer-check: agent_copies
                    agent_copies.c.lease_until.is_(None) | (agent_copies.c.lease_until <= func.now())).values(state="failed", refusal_code="offer_closed", lease_until=None, lease_owner=None, updated_at=func.now()))
            failed += result.rowcount
    return failed


async def sweep(ports: Ports) -> dict:
    """Start-up sweep (§2, §8): finish a `committed` row, fail one whose staging is lost (it stays visible on the Copies page), and
    remove attempt folders nobody can use. Idempotent; no model call, no secrets."""
    store: WorkspaceStore | None = ports.products.store()
    summary = {"published": 0, "failed": 0, "removed": 0}
    if store is None:
        return summary
    async with ports.engine.connect() as conn:
        rows = [dict(row) for row in (await conn.execute(select(agent_copies).where(agent_copies.c.client_id == ports.client_id))).mappings()]
    by_copy = {row["copy_id"]: row for row in rows}
    for row in rows:
        if row["state"] != "committed":
            continue
        staging = store.copy_staging_root() / f"{row['copy_id']}.{row['attempt']}"
        try:
            await _resume_committed(ports, store, row)
            summary["published"] += 1
        except CopyRefused:
            summary["failed"] += 1
    now = await _db_now(ports)
    for folder in store.import_staging_folders():
        copy_id, _, attempt = folder.name.rpartition(".")
        row = by_copy.get(copy_id)
        stale = row is None or row["state"] in ("published", "failed") or str(row["attempt"]) != attempt
        if not stale and row["state"] == "writing" and row["lease_until"] is not None:
            stale = (now - row["lease_until"]).total_seconds() > STALE_STAGING_MINUTES * 60
        if stale:
            store.discard_import_staging(folder)
            summary["removed"] += 1
    return summary


# ---- the two-principal core (private; its name stays in this file and one test file: spec A1) --------------------------


async def _copy_between_principals(ports: Ports, *, source: Principal, target: Principal, workspace_id: str, request_key: str, spec_hash: str,
                                   sources_digest: str, travel_digest: str, consent_sha256: str, language: str, offer_id: str | None = None,
                                   recipient_consent_sha256: str | None = None, sender_consent_version: str = CONSENT_VERSION, allow_no_report: bool = False,
                                   sender_consented_at=None, offer_agent_name: str | None = None) -> dict:
    wid = workspace_id
    store, current = await _human_owner(ports, source, wid)
    target_current = await ports.authority.current(target.client_id, target.tenant_id, target.subject_id)
    if target.kind is not PrincipalKind.USER or target_current is None or target_current.principal != target:
        raise HTTPException(404, "unknown workspace")
    if source.client_id != target.client_id:
        raise HTTPException(404, "unknown workspace")
    row = await _reserve_row(ports, store, source=source, target=target, wid=wid, role=",".join(sorted(current.roles)) or "owner",
                             request_key=request_key, spec_hash=spec_hash, sources_digest=sources_digest, travel_digest=travel_digest,
                             consent_sha256=consent_sha256, sender_consent_version=sender_consent_version, sender_consented_at=sender_consented_at,
                             recipient_consent_sha256=recipient_consent_sha256 if offer_id is not None else (consent_sha256 if source == target else None),
                             recipient_consent_version=(OFFER_CONSENT_VERSION if offer_id is not None else (CONSENT_VERSION if source == target else None)))
    if row["sender_consent_sha256"] != consent_sha256 or row["source_spec_hash"] != spec_hash or row["source_sources_digest"] != sources_digest \
            or row["travel_digest"] != travel_digest or row["source_workspace_id"] != wid:
        raise CopyRefused("request_key_used")
    if row["state"] == "published":
        return _result(row)
    if row["state"] == "failed":
        raise CopyRefused(row["refusal_code"] or "failed")
    if row["state"] == "committed":
        finished = await _resume_committed(ports, store, row)
        return _result(finished)
    try:
        attempt, owner = await _begin_attempt(ports, row["copy_id"])
    except CopyStale:
        raise CopyRefused("in_progress") from None
    staging: Path = await asyncio.to_thread(store.open_import_staging, row["copy_id"], attempt)
    planned = None
    try:
        planned = await _plan(ports, store, source, target, wid, staging=staging, row=row, consent_sha256=consent_sha256, language=language,
                              check_consent=offer_id is None, allow_no_report=allow_no_report, offer_path=offer_id is not None, offer_agent_name=offer_agent_name)
        await _target_unit(ports, source, target, wid, row=row, attempt=attempt, owner=owner, plan=planned, staging=staging, offer_id=offer_id)
    except CopyStale:
        await asyncio.to_thread(_discard_quietly, store, staging)
        raise CopyRefused("in_progress") from None
    except CopyRefused as refused:
        await _mark_failed(ports, row["copy_id"], refused.code, attempt, owner=owner)
        await asyncio.to_thread(_discard_quietly, store, staging)
        raise
    except HTTPException:   # the source owner went away during the read: a named end, never a row left `writing` for ever
        await _mark_failed(ports, row["copy_id"], "sender_unavailable", attempt, owner=owner)
        await asyncio.to_thread(_discard_quietly, store, staging)
        raise CopyRefused("sender_unavailable") from None
    except BaseException as failure:
        await _after_failure(ports, store, row["copy_id"], attempt, owner, staging)
        # After the snapshot (step 2) a retry cannot repair an unnamed failure across accounts: the offer closes, named. A commit whose answer was lost left the row `committed` and is not touched.
        if offer_id is not None and planned is not None and isinstance(failure, Exception):
            current = await _load_row(ports, row["copy_id"])
            if current["state"] == "writing" and current["attempt"] == attempt:
                await _mark_failed(ports, row["copy_id"], "copy_failed", attempt)
                raise CopyRefused("copy_failed") from None
        raise
    # Committed: only the rename and the row are left. A failure now keeps the staged tree, so the retry or the sweep finishes step 5 (§2 crash and retry).
    return _result(await _resume_committed(ports, store, await _load_row(ports, row["copy_id"])))


async def _after_failure(ports, store, copy_id, attempt, owner, staging):
    """An unnamed failure or a cancellation, possibly around a COMMIT: only the row says what happened. Still `writing` with this attempt
    means nothing landed, so the lease is freed and the attempt's folder goes. `committed` means the target's rows exist and the
    folder is the copy's only tree, for the retry or the sweep. If the row cannot be read the folder stays too: the sweep decides."""
    try:
        current = await _load_row(ports, copy_id)
        if current["state"] == "writing" and current["attempt"] == attempt:
            await _release_attempt(ports, copy_id, attempt, owner)
            await asyncio.to_thread(_discard_quietly, store, staging)
    except BaseException:
        logger.warning("agent copy outcome unread; its staging is kept for the sweep")


def _discard_quietly(store, staging):
    try:
        store.discard_import_staging(staging)
    except (WorkspaceError, OSError):
        logger.warning("agent copy staging could not be removed")


def _result(row) -> dict:
    return {"copy_id": row["copy_id"], "state": row["state"], "workspace_id": row["target_workspace_id"], "counts": row["counts"],
            "published_at": row["published_at"].isoformat() if row["published_at"] else None}


async def _db_now(ports):
    if ports.now is not None:
        return ports.now()
    async with ports.engine.connect() as conn:
        return (await conn.execute(select(func.now()))).scalar_one()


def _copy_key(source_tenant: str, request_key: str) -> str:
    return hashlib.sha256(json.dumps([source_tenant, request_key]).encode()).hexdigest()


async def _offer_copy(conn, row):
    """The copy row an offer's acceptance reserved, if any: the same key `_reserve_row` writes."""
    found = (await conn.execute(select(agent_copies).where(agent_copies.c.client_id == row["client_id"], agent_copies.c.actor_subject_id == row["source_subject_id"],
        agent_copies.c.source_tenant_id == row["source_tenant_id"], agent_copies.c.request_key_sha256 == _copy_key(row["source_tenant_id"], "offer:" + row["offer_id"])))).mappings().first()
    return None if found is None else dict(found)


def _work_is_live(copy, now) -> bool:
    return copy is not None and copy["state"] == "writing" and copy["lease_until"] is not None and copy["lease_until"] > now


async def _fail_idle_copy(ports, row, code):
    """Close the copy row of an offer that has just been closed, unless a live attempt still holds it: then the target unit's offer check refuses that attempt. Separate from the offer's own
    transaction, which holds the offer row: the lock order is copy row, then offer row (`state/lock_order.py`), never the reverse."""
    key = _copy_key(row["source_tenant_id"], "offer:" + row["offer_id"])
    async with ports.engine.begin() as conn:
        await conn.execute(update(agent_copies).where(agent_copies.c.client_id == row["client_id"], agent_copies.c.actor_subject_id == row["source_subject_id"],  # writer-check: agent_copies
            agent_copies.c.source_tenant_id == row["source_tenant_id"], agent_copies.c.request_key_sha256 == key, agent_copies.c.state == "writing",
            (agent_copies.c.lease_until.is_(None) | (agent_copies.c.lease_until <= func.now()))).values(state="failed", refusal_code=code, lease_until=None, lease_owner=None, updated_at=func.now()))


async def _reserve_row(ports, store, *, source, target, wid, role, request_key, spec_hash, sources_digest, travel_digest, consent_sha256,
                       sender_consent_version=CONSENT_VERSION, recipient_consent_sha256=None, recipient_consent_version=None, sender_consented_at=None):
    # A subject id repeats across accounts: the source tenant is part of the stored key, so uq_agent_copies_request is per account.
    key = _copy_key(source.tenant_id, request_key)
    existing = await _row_by_key(ports, source, key)
    if existing is not None:
        return existing
    copy_id = uuid4().hex
    target_ws = await asyncio.to_thread(store.reserve_workspace_id)
    values = dict(client_id=source.client_id, tenant_id="*", copy_id=copy_id, state="writing", attempt=0, request_key_sha256=key,
        actor_subject_id=source.subject_id, actor_role=role, source_tenant_id=source.tenant_id, source_subject_id=source.subject_id,
        source_workspace_id=wid, source_spec_hash=spec_hash, source_sources_digest=sources_digest, target_tenant_id=target.tenant_id,
        target_subject_id=target.subject_id, target_workspace_id=target_ws, travel_digest=travel_digest, job_run_id=f"copy-job-{uuid4().hex}",
        quality_op_id=f"copy-quality-{uuid4().hex}", report_sha256="", counts={}, sender_consent_version=sender_consent_version,
        sender_consent_sha256=consent_sha256, sender_consented_at=func.now() if sender_consented_at is None else sender_consented_at,
        recipient_consent_version=recipient_consent_version,
        recipient_consent_sha256=recipient_consent_sha256,
        recipient_consented_at=func.now() if recipient_consent_sha256 is not None else None)
    async with ports.engine.begin() as conn:
        # The unique key on (client, actor, request digest) makes a racing start read the same row; ON CONFLICT reads it back.
        statement = pg_insert(agent_copies).values(**values).on_conflict_do_nothing(constraint="uq_agent_copies_request")  # writer-check: agent_copies
        await conn.execute(statement)
    row = await _row_by_key(ports, source, key)
    if row is None:
        raise GuardViolation("agent copy row vanished")
    return row


async def _row_by_key(ports, source, key):
    async with ports.engine.connect() as conn:
        row = (await conn.execute(select(agent_copies).where(agent_copies.c.client_id == source.client_id,
            agent_copies.c.actor_subject_id == source.subject_id, agent_copies.c.source_tenant_id == source.tenant_id,
            agent_copies.c.request_key_sha256 == key))).mappings().first()
    return None if row is None else dict(row)


async def _load_row(ports, copy_id):
    async with ports.engine.connect() as conn:
        row = (await conn.execute(select(agent_copies).where(agent_copies.c.copy_id == copy_id))).mappings().one()
    return dict(row)


async def _begin_attempt(ports, copy_id):
    """Step 1. Row to `writing`, `attempt + 1`, new lease; a live lease elsewhere answers "in progress"."""
    owner = uuid4().hex
    async with ports.engine.begin() as conn:
        row = (await conn.execute(select(agent_copies).where(agent_copies.c.copy_id == copy_id).with_for_update())).mappings().one()
        now = (await conn.execute(select(func.now()))).scalar_one()
        if row["state"] not in ("writing",):
            raise CopyStale()
        if row["lease_until"] is not None and row["lease_until"] > now:
            raise CopyRefused("in_progress")
        attempt = row["attempt"] + 1
        await conn.execute(update(agent_copies).where(agent_copies.c.copy_id == copy_id).values(state="writing", attempt=attempt, lease_owner=owner,  # writer-check: agent_copies
            lease_until=func.now() + func.make_interval(0, 0, 0, 0, 0, LEASE_MINUTES), updated_at=func.now()))
    return attempt, owner


async def _release_attempt(ports, copy_id, attempt, owner):
    """A transient failure frees the lease at once, so the same key may retry without waiting out the ten minutes. Never touches a
    newer attempt: the `attempt` and owner filters make it a no-op for a stale worker."""
    async with ports.engine.begin() as conn:
        await conn.execute(update(agent_copies).where(agent_copies.c.copy_id == copy_id, agent_copies.c.state == "writing",  # writer-check: agent_copies
            agent_copies.c.attempt == attempt, agent_copies.c.lease_owner == owner).values(lease_until=None, lease_owner=None, updated_at=func.now()))


async def _mark_failed(ports, copy_id, code, attempt, owner=None, state="writing"):
    where = [agent_copies.c.copy_id == copy_id, agent_copies.c.attempt == attempt, agent_copies.c.state == state]
    if owner is not None:
        where.append(agent_copies.c.lease_owner == owner)
    async with ports.engine.begin() as conn:
        await conn.execute(update(agent_copies).where(*where).values(state="failed", refusal_code=code, lease_until=None, lease_owner=None,  # writer-check: agent_copies
                                                                     updated_at=func.now()))


# ---- step 2 and 3: snapshot under the source scope, rewrite, scan, validate, register ------------------------------------


@dataclass
class _Plan:
    index_rows: list            # (index, model_id, dimensions, source rows, chunk path, jobs)
    quality_scope: QualityScope
    version_rows: list
    job: dict
    report: dict
    report_sha256: str
    target_spec_hash: str
    sender_consent_sha256: str
    recipient_consent_sha256: str | None
    counts: dict
    sources_digest: str
    source_listed: list
    source_index: str | None


async def _plan(ports, store, source, target, wid, *, staging: Path, row, consent_sha256, language, check_consent=True, allow_no_report=False, offer_path=False, offer_agent_name=None) -> _Plan:
    """Steps 2 and 3: an immutable snapshot of the source (build under the writer, knowledge in one REPEATABLE READ with vectors as text), the
    id rewrites, the scans, `composer.validate` and `composer.register`, and the staged workspace tree, all before any target row exists."""
    async with ports.engine.connect() as snapshot:
        await snapshot.execution_options(isolation_level="REPEATABLE READ")
        preview = await _preview(ports, source, wid, snapshot=snapshot, allow_no_report=allow_no_report)
        if preview.refusals:
            raise CopyRefused(preview.refusals[0])
        build, knowledge, carry = preview.build, preview.knowledge, preview.carry
        if build.ref.spec_hash != row["source_spec_hash"] or knowledge.digest() != row["source_sources_digest"]:
            raise CopyRefused("source_changed")
        if _travel_digest(build, knowledge, carry) != row["travel_digest"]:
            raise CopyRefused("source_changed")
        target_ws = row["target_workspace_id"]
        # The phase 1 screen is recomputed here. Across accounts the two screens were checked when the offer was sent and accepted, and the
        # travel digest above is what both consents bind; the sender's name and document list are the offer's own snapshot.
        if check_consent and _sha_text(consent_text(language, preview.agent_name, preview.documents)) != consent_sha256:
            raise CopyRefused("consent_changed")
        mapping, old_chunk_ids = await _stream_snapshot(snapshot, source, knowledge, target_ws, staging)
    # §1: the staged tree, the spec rewrite and the scans, with the source connection closed.
    try:
        rewritten = _rewrite(preview, row, target, mapping, old_chunk_ids, ports.currency, agent_name=offer_agent_name)
    except (KeyError, ValueError, TypeError):   # pydantic's ValidationError is a ValueError: what cannot be rewritten is a named refusal, never an unnamed error on every retry
        logger.warning("agent copy refused: the build could not be rewritten")
        raise CopyRefused("rewrite_failed") from None
    try:
        await _validate_and_register(ports, rewritten.spec, target_ws)
        await asyncio.to_thread(store.stage_import, staging, target_ws, owner_folder(target), status=rewritten.status, files=rewritten.files)
    except (CopyRefused, CopyStale):
        raise
    except Exception:
        if not offer_path:
            raise
        logger.warning("agent copy offer failed after its snapshot")
        raise CopyRefused("copy_failed") from None
    # A fsync of the staged files is inside stage_import. The chunk rows stay in `<staging>/chunks.jsonl`.
    return _Plan(index_rows=rewritten.index_rows, quality_scope=rewritten.quality_scope, version_rows=rewritten.version_rows, job=rewritten.job,
                       report=rewritten.report, report_sha256=rewritten.report_sha256, target_spec_hash=rewritten.target_spec_hash,
                       sender_consent_sha256=consent_sha256, recipient_consent_sha256=row.get("recipient_consent_sha256"), counts=rewritten.counts, sources_digest=knowledge.digest(),
                       source_listed=[item["source_id"] for item in knowledge.rows], source_index=knowledge.index)


async def _validate_and_register(ports, spec, target_ws):
    """Step 3: `validate` on the rewritten spec, then `register` in its own idempotent unit (an abandoned attempt leaves only an unreachable
    snapshot keyed by hash; a retry re-registers the same hash at no cost)."""
    verdict = await asyncio.to_thread(ports.composer.validate, spec)
    if not verdict.ok:
        logger.warning("agent copy refused: rewritten spec not valid on this deployment")
        raise CopyRefused("validation_failed")
    await ports.composer.register(spec)


async def _stream_snapshot(connection, source, knowledge, target_ws, staging):
    """Write one index's chunks to `<staging>/chunks.jsonl`, scanning for secrets as they pass (refusal names the source by number only). Each
    line is the chunk's row with the embedding as pgvector text and lexical as tsvector text, or null: `import_copied` writes them unchanged."""
    path = staging / "chunks.jsonl"
    mapping: dict[str, dict] = {}
    if knowledge.index is None:
        path.write_text("", encoding="utf-8")
        return mapping, {}
    rows = {item["source_id"]: item for item in knowledge.rows}
    for number, item in enumerate(knowledge.rows, 1):
        value = item["source"] if item["kind"] == "page" else hashlib.sha256(item["source_id"].encode()).hexdigest()[:32]
        selection_kind = "pages" if item["kind"] == "page" else "document"
        new_id = selected_source_id({"kind": selection_kind, "workspace_id": target_ws}, value)
        mapping[item["source_id"]] = {"new_id": new_id, "kind": selection_kind, "value": value, "number": number}
        if _leaks(item["source"], url=item["kind"] == "page") or any(_leaks(text) for text in _strings(item.get("anatomy"))):
            raise CopyRefused("secret_in_text", where=number)
    columns = (chunk_rows.c.source_id, chunk_rows.c.chunk_id, chunk_rows.c.position, chunk_rows.c.total, chunk_rows.c.text, cast(chunk_rows.c.embedding, Text).label("embedding"),
               cast(chunk_rows.c.lexical, Text).label("lexical"), chunk_rows.c.section_id, chunk_rows.c.start_char, chunk_rows.c.end_char, chunk_rows.c.page_from, chunk_rows.c.page_to)
    statement = select(*columns).where(chunk_rows.c.client_id == source.client_id, chunk_rows.c.tenant_id == source.tenant_id,
        chunk_rows.c.index_name == knowledge.index, chunk_rows.c.source_id.in_([item["source_id"] for item in knowledge.rows])).order_by(
        chunk_rows.c.source_id, chunk_rows.c.position)
    old_ids: dict[str, str] = {}
    seen: dict[str, int] = {}
    buffer: list[str] = []

    def write(lines):
        with open(path, "a", encoding="utf-8") as stream:
            stream.write("".join(lines))

    async with connection.stream(statement) as streamed:
        async for chunk in streamed.mappings():
            key = chunk["source_id"]
            expected = seen.get(key, 0) + 1
            if chunk["position"] != expected or chunk["total"] != knowledge.counts[key]:
                raise CopyRefused("source_changed")   # a torn read; REPEATABLE READ should prevent it, the check costs nothing
            seen[key] = expected
            if _leaks(chunk["text"]):
                raise CopyRefused("secret_in_text", where=mapping[key]["number"])
            new_chunk = _new_chunk_id(mapping[key]["new_id"], rows[key]["content_sha256"], chunk["position"], knowledge.forms[key])
            old_ids[chunk["chunk_id"]] = new_chunk
            buffer.append(json.dumps({"chunk_id": new_chunk, "source_id": mapping[key]["new_id"], "position": chunk["position"], "total": chunk["total"], "text": chunk["text"],
                "embedding": chunk["embedding"], "lexical": chunk["lexical"], "section_id": chunk["section_id"], "start_char": chunk["start_char"],
                "end_char": chunk["end_char"], "page_from": chunk["page_from"], "page_to": chunk["page_to"]}, ensure_ascii=False, separators=(",", ":")) + "\n")
            if len(buffer) >= 200:
                await asyncio.to_thread(write, buffer)
                buffer = []
    if buffer:
        await asyncio.to_thread(write, buffer)
    if {key: seen.get(key, 0) for key in rows} != knowledge.counts:
        raise CopyRefused("source_changed")
    await asyncio.to_thread(_fsync_file, path)
    return mapping, old_ids


def _fsync_file(path):
    with open(path, "rb") as stream:
        os.fsync(stream.fileno())


@dataclass
class _Rewritten:
    spec: AgentSpec
    target_spec_hash: str
    status: dict
    files: dict
    index_rows: list
    quality_scope: QualityScope
    version_rows: list
    job: dict
    report: dict
    report_sha256: str
    counts: dict


def _map_leaves(value, replace):
    """Whole JSON string values and object keys mapped through `replace`; no substring is ever touched (§1 "Residue check")."""
    if isinstance(value, dict):
        return {replace(key) if isinstance(key, str) else key: _map_leaves(item, replace) for key, item in value.items()}
    if isinstance(value, list):
        return [_map_leaves(item, replace) for item in value]
    if isinstance(value, str):
        return replace(value)
    return value


def _residue(value, old_ids) -> bool:
    """Whether any whole JSON string value or key is an old id (§1: whole values only, never substrings of prose)."""
    if isinstance(value, dict):
        return any((key in old_ids) or _residue(item, old_ids) for key, item in value.items())
    if isinstance(value, list):
        return any(_residue(item, old_ids) for item in value)
    return isinstance(value, str) and value in old_ids


def _rewrite(preview: _Preview, row, target: Principal, mapping: dict, old_chunks: dict, currency: str, *, agent_name: str | None = None) -> _Rewritten:
    """Every §1 id rewrite, applied once, then the residue check and the `_text_leak` scan of spec, needs and cases."""
    build, knowledge, carry = preview.build, preview.knowledge, preview.carry
    target_ws, source_ws = row["target_workspace_id"], row["source_workspace_id"]
    old_to_new_source = {old: info["new_id"] for old, info in mapping.items()}
    if carry is None:
        raise CopyRefused("no_carryable_report")
    cross_account = row["source_tenant_id"] != target.tenant_id or row["source_subject_id"] != target.subject_id

    def _mapped_sources(listed):
        return sorted(old_to_new_source[item] for item in (listed or ()))

    def _replace_ids(value):
        if value == source_ws:
            return target_ws
        return old_to_new_source.get(value, value)

    # --- the draft (§1): `spec` rewritten, hash recomputed; evidence, applied, history, failed_cycles, read_first_* dropped.
    draft_spec = _map_leaves(build.draft.spec, _replace_ids)
    if draft_spec.get("capabilities", {}).get("retrieval", {}).get("sources") is not None:
        draft_spec["capabilities"]["retrieval"]["sources"] = _mapped_sources(build.draft.spec["capabilities"]["retrieval"]["sources"])
    new_draft_hash = compute_spec_hash(AgentSpec.model_validate(draft_spec))
    new_source = "sha256:" + new_draft_hash
    draft = ops.DraftState(spec=draft_spec, spec_hash=new_draft_hash, purpose_at=build.draft.purpose_at,
                           knowledge_names={old_to_new_source[key]: value for key, value in build.draft.knowledge_names.items()
                                            if key in old_to_new_source})

    # --- the built spec and manifest (§1): name and sources rewritten; version from the draft hash.
    spec_doc = _map_leaves(build.manifest["spec"], _replace_ids)
    spec_doc["name"], spec_doc["version"] = target_ws, new_draft_hash
    retrieval = spec_doc.get("capabilities", {}).get("retrieval")
    if retrieval is not None:
        retrieval["sources"] = _mapped_sources(build.manifest["spec"]["capabilities"]["retrieval"].get("sources"))
    spec = AgentSpec.model_validate(spec_doc)
    target_spec_hash = compute_spec_hash(spec)
    ref = SpecRef(client_id=target.client_id, name=target_ws, version=new_draft_hash, spec_hash=target_spec_hash)
    binding = principal_binding(target)
    manifest = {key: value for key, value in build.manifest.items() if key not in ("audience_from_words", "self_test_rigour_words",
                                                                              "visitor_documents_words")}   # the owner's chat words: conversations never travel (§1)
    manifest.update(source_hash=new_source, spec_ref=ref.model_dump(mode="json"), spec=spec.model_dump(mode="json"),
        metadata={**build.manifest["metadata"], "name": target_ws, "version": new_draft_hash})
    for key in ("build_profile", "build_audience", "build_autopilot"):
        if manifest.get(key) is not None:
            manifest[key] = _choice_record(manifest[key], binding, target_ws)
    if manifest.get("knowledge_sources"):
        manifest["knowledge_sources"] = [{"source_id": old_to_new_source[item["source_id"]], "name": item.get("name", "")}
                                         for item in manifest["knowledge_sources"]]
    encoded = json.dumps(manifest, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    manifest_digest = hashlib.sha256(encoded.encode()).hexdigest()
    version = 1
    agent_id = f"agent_{target_ws}_{version}"
    receipt_key = f"copy:{row['copy_id']}"
    built = {"built": True, "agent_id": agent_id, "spec_version": version, "spec_ref": ref.model_dump(mode="json")}
    receipt = {"version": version, "agent_id": agent_id, "spec_hash": new_source, "spec_ref": ref.model_dump(mode="json"),
               "manifest_sha256": "sha256:" + manifest_digest}
    status = {"schema": 1, "workspace_id": target_ws, "user_id": owner_folder(target), "stage": "understand", "gates": {},
              "dirty": {"needs": False, "design": False, "build": False, "eval": False},
              "spec_current": version, "built_specs": {new_source: built}, "client_agent_id": agent_id,
              "spec_ref": ref.model_dump(mode="json"), "spec_manifest": "sha256:" + manifest_digest,
              "build_keys": {receipt_key: receipt}, "principal": binding, "updated_at": _utc_stamp(),
              "agent_name": _new_name(agent_name if agent_name is not None else preview.agent_name), **_plain_choices(build.status, binding)}   # an offer's name is what both people consented to
    provenance = {**build.provenance, "version": version, "proposal_hash": new_source}
    files = {"needs/user-needs.md": build.needs, "design/agent-draft.json": ops.dumps(draft), "design/spec/v1.json": build.version_bytes,
             "design/spec/current": json.dumps({"version": version, "reason": "build"}), "design/spec-provenance/v1.json": json.dumps(provenance, indent=2),
             f"design/spec-provenance/k-{manifest_digest[:16]}.json": encoded}
    _scan_build(spec, build.needs, manifest, draft, status, source_ws, knowledge, mapping, old_chunks, row["source_tenant_id"], row["source_subject_id"], target)

    # --- knowledge rows and the one job per index and kind (§1, "Job row in full").
    index_rows = []
    if knowledge.index is not None:
        rows = [{"source_id": info["new_id"], "kind": item["kind"], "source": item["source"], "content_sha256": item["content_sha256"], "status": "ready",
                 "fetched_at": item["fetched_at"], "workspace_id": target_ws, "anatomy": item["anatomy"]} for item, info in ((item, mapping[item["source_id"]]) for item in knowledge.rows)]
        jobs = _job_rows(row, target, target_ws, knowledge, mapping, currency)
        index_rows.append((knowledge.index, knowledge.model_id, knowledge.dimensions, rows, jobs))

    # --- quality versions and the carried report (§1, §6).
    quality_scope = QualityScope(client_id=target.client_id, tenant_id=target.tenant_id, workspace_id=target_ws, subject_id=target.subject_id)
    version_rows, job, report, report_sha256, changed = _carried(carry, row, quality_scope, ref, knowledge.index, old_to_new_source, old_chunks, currency, cross_account)
    old_for_report = changed | {source_ws} | set(old_to_new_source) | set(old_chunks) | {f"{knowledge.index}/{chunk}" for chunk in old_chunks}
    if row["source_tenant_id"] != target.tenant_id:
        old_for_report.add(row["source_tenant_id"])
    if row["source_subject_id"] != target.subject_id:
        old_for_report.add(row["source_subject_id"])
    if any(_residue(item["payload"], old_for_report) for item in version_rows) or (report is not None and _residue(report, old_for_report)):
        raise CopyRefused("no_carryable_report")
    counts = {"documents": len(knowledge.rows), "passages": sum(knowledge.counts.values()), "cases": len(carry.case_rows)}
    return _Rewritten(spec=spec, target_spec_hash=target_spec_hash, status=status, files=files, index_rows=index_rows, quality_scope=quality_scope,
                      version_rows=version_rows, job=job, report=report, report_sha256=report_sha256, counts=counts)


def _utc_stamp():
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _choice_record(record, binding, wid):
    """The manifest's choice records, re-bound to the new workspace and owner; the digest is the store's formula (build_profile/_audience)."""
    updated = {key: value for key, value in record.items() if key != "content_hash"}
    if updated.get("revision", 0) > 0:
        updated["actor"] = binding
    payload = {"workspace_id": wid, **updated}
    digest_value = hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()
    return {**updated, "content_hash": "sha256:" + digest_value}


def _plain_choices(status, binding) -> dict:
    """`status.json` holds the two choices without their content hash (the store derives it), with the recipient as the actor. A choice the
    source never made stays absent: the store's default record is not written."""
    found = {}
    for key in ("build_profile", "build_audience", "build_autopilot"):
        record = status.get(key)
        if record is not None:
            found[key] = {**record, "actor": binding if record.get("revision", 0) > 0 else None}
    return found


def _scan_build(spec, needs, manifest, draft, status, source_ws, knowledge, mapping, old_chunks, source_tenant, source_subject, target: Principal) -> None:
    """The residue check (§1) and `_text_leak` of the spec and needs. A hit in spec, draft or manifest refuses the copy."""
    old: set[str] = {source_ws}
    if source_tenant != target.tenant_id:
        old.add(source_tenant)
    if source_subject != target.subject_id:
        old.add(source_subject)
    old.update(mapping)
    old.update(old_chunks)
    old.update(f"{knowledge.index}/{chunk}" for chunk in old_chunks)
    if _residue(manifest, old) or _residue(json.loads(ops.dumps(draft)), old) or _residue(spec.model_dump(mode="json"), old):
        raise CopyRefused("residue_detected")
    if _leaks(spec.instructions) or any(_leaks(text) for text in _strings(draft.spec)) or any(_leaks(text) for text in _strings(draft.knowledge_names)):
        raise CopyRefused("secret_in_text", where=0)
    try:
        needs_text = needs.decode("utf-8")
    except UnicodeDecodeError:
        needs_text = ""
    if needs_text and _leaks(needs_text):
        raise CopyRefused("secret_in_text", where=0)


def _job_rows(row, target, target_ws, knowledge, mapping, currency) -> list[dict]:
    """One complete job per index and kind (§1). `created_at` is explicit and strictly increasing, because `blueprint._knowledge` reads two
    equal stamps as ambiguous."""
    groups: dict[str, list[dict]] = {}
    for item in knowledge.rows:
        groups.setdefault(mapping[item["source_id"]]["kind"], []).append(item)
    jobs = []
    from datetime import datetime, timedelta, timezone
    base = datetime.now(timezone.utc)
    for offset, (kind, items) in enumerate(sorted(groups.items())):
        values = [mapping[item["source_id"]]["value"] for item in items]
        selection = {"principal": target.model_dump(mode="json"), "scope": None, "model_id": knowledge.model_id, "dimensions": knowledge.dimensions,
                     "kind": kind, "sources": values, "workspace_id": target_ws}
        job_id = hashlib.sha256(f"{row['copy_id']}\n{knowledge.index}\n{kind}".encode()).hexdigest()
        jobs.append({"job_id": job_id, "index_name": knowledge.index, "pages_read": len(values), "pages_skipped": [],
                     "chunks": sum(knowledge.counts[item["source_id"]] for item in items), "tokens": 0,
                     "cost": {"amount": 0, "currency": currency, "usage_complete": True}, "state": "complete",
                     "owner_subject_id": target.subject_id, "run_id": row["job_run_id"], "attempt_ids": [], "selection": selection,
                     "created_at": base + timedelta(microseconds=offset)})
    return jobs


def _map_provenance(text, index, old_chunks, old_sources, cross_account=False):
    """A case's `provenance` if it is the JSON a source-pinned case carries; else the text as is. `source_id` and any nested `origin` are mapped.
    Spec §6, phase 2 only: across accounts a `source_id` outside the knowledge map is a sender's upload id, so it is replaced by a value derived
    from it and naming nothing of the sender (`upload:<32 hex>`), never left in the recipient's case."""
    try:
        parsed = json.loads(text)
    except (ValueError, TypeError):
        return text
    if not isinstance(parsed, dict):
        return text

    def walk(value):
        if isinstance(value, dict):
            out = {}
            for key, item in value.items():
                if key == "source_id" and isinstance(item, str):
                    prefix, separator, tail = item.rpartition("/")
                    if separator and prefix == index and tail in old_chunks:
                        out[key] = f"{index}/{old_chunks[tail]}"
                    elif separator and prefix == index:
                        raise CopyRefused("no_carryable_report")
                    elif item in old_sources:
                        out[key] = old_sources[item]
                    elif cross_account:
                        # An uploaded file's id (generation_sources.upload_cases, review M4): no such file travels, so no sender id may either.
                        out[key] = "upload:" + hashlib.sha256(item.encode("utf-8")).hexdigest()[:32]
                    else:
                        out[key] = item
                elif key == "origin" and isinstance(item, str):
                    out[key] = _map_provenance(item, index, old_chunks, old_sources, cross_account)
                else:
                    out[key] = walk(item)
            return out
        return value
    return json.dumps(walk(parsed), sort_keys=True, separators=(",", ":"))


def _carried(carry: _Carry, row, scope: QualityScope, ref: SpecRef, index, old_sources, old_chunks, currency, cross_account=False):
    """Cases, set, fixture and report rewritten with new digests; a `carried` marker added; the job marked `completed` and never driven."""
    op_id, marker = row["quality_op_id"], row["quality_op_id"]
    version_rows, case_map = [], {}
    for case_row in carry.case_rows:
        payload = json.loads(json.dumps(case_row["payload"]))
        if isinstance(payload.get("provenance"), str):
            payload["provenance"] = _map_provenance(payload["provenance"], index, old_chunks, old_sources, cross_account)
        if any(_leaks(str(text)) for text in (payload.get("input"), payload.get("turns"), payload.get("expected"))):
            raise CopyRefused("secret_in_text", where=0)
        canonical_case = normalize_case(payload).model_dump(mode="json")
        version = digest(canonical_case)
        case_map[case_row["version_id"]] = version
        version_rows.append(_version_row(scope, "case", version, canonical_case, op_id))
    manifest = json.loads(json.dumps(carry.set_row["payload"]))
    manifest["cases"] = [{"version_id": case_map[pin["version_id"]], "sha256": case_map[pin["version_id"]]} for pin in manifest["cases"]]
    set_digest = digest(manifest)
    version_rows.append(_version_row(scope, "set", set_digest, manifest, op_id))
    fixture = json.loads(json.dumps(carry.fixture_row["payload"]))
    fixture["knowledge_refs"] = [{**ref_item, "source_id": old_sources[ref_item["source_id"]]} for ref_item in fixture.get("knowledge_refs", ())]
    if cross_account and fixture.get("synthetic_rows"):
        # A test world's synthetic rows name their tenant (`demo_fixture`): §1 rebinds tenant and subject ids to the recipient's, whole values only.
        rebind = {row["source_tenant_id"]: scope.tenant_id, row["source_subject_id"]: scope.subject_id}
        fixture["synthetic_rows"] = _map_leaves(fixture["synthetic_rows"], lambda value: rebind.get(value, value))
    fixture = normalize_fixture(fixture).model_dump(mode="json", by_alias=True)
    fixture_digest = digest(fixture)
    version_rows.append(_version_row(scope, "fixture", fixture_digest, fixture, op_id))
    # A case digest the safety pack owns is its own id and unchanged (case_map has only the workspace's cases; the safety cases are platform's).
    def mapped_case(value):
        return case_map.get(value, value)
    changed = {old for old, new in case_map.items() if old != new}   # §1: only ids whose value changed count as residue
    if carry.report is None:
        return version_rows, None, None, "", changed
    body = _rewritten_report(carry.report, row, scope, ref, set_digest, fixture_digest, mapped_case, currency, carry)
    report_sha = digest(body)
    claim = {"scope": scope.model_dump(mode="json"), "request": {"workspace_id": scope.workspace_id, "task": None, "set_version": set_digest,
        "set_sha256": set_digest, "fixture_version": fixture_digest, "fixture_sha256": fixture_digest, "agent_version": ref.model_dump(mode="json"),
        "total_limits": _limits(carry.claim.request.total_limits), "case_limits": _limits(carry.claim.request.case_limits)},
        "op_id": op_id, "idempotency_key": op_id, "digest": hashlib.sha256(op_id.encode()).hexdigest(),
        "approval_id": marker, "run_id": row["job_run_id"], "generation": 0, "task_revision": 0,
        "schedule": [mapped_case(value) for value in carry.claim.schedule],
        # The platform classes the original's self-test withheld travel with its schedule (absent when none, as before)
        **({"withheld": list(carry.claim.withheld)} if getattr(carry.claim, "withheld", ()) else {}),
        **({"withheld_cases": [mapped_case(value) for value in carry.claim.withheld_cases]}
           if getattr(carry.claim, "withheld_cases", ()) else {})}
    job = {"op_id": op_id, "evaluation_id": _evaluation_id(row), "idempotency_key": op_id, "digest": claim["digest"], "claim": claim,
           "claim_sha256": digest(claim), "revision": 0, "phase": "completed"}
    report = {"op_id": op_id, "evaluation_id": job["evaluation_id"], "phase": "completed", "report": body, "report_sha256": report_sha}
    return version_rows, job, report, report_sha, changed


def _limits(limits):
    return None if limits is None else limits.model_dump(mode="json")


def _evaluation_id(row):
    return hashlib.sha256(f"copy-evaluation:{row['copy_id']}".encode()).hexdigest()[:32]


def _version_row(scope, kind, version, payload, op_id):
    return {"version_key": digest([scope.workspace_id, kind, version]), "version_id": version, "revision": 0, "kind": kind, "payload": payload,
            "sha256": digest(payload), "approval_id": op_id, "op_id": op_id, "state": "approved"}


def _rewritten_report(body, row, scope, ref, set_digest, fixture_digest, mapped_case, currency, carry):
    out = json.loads(json.dumps(body))
    pins_old = out["pins"]
    out["pins"] = {"scope": scope.model_dump(mode="json"), "agent_spec_ref": ref.model_dump(mode="json"), "set_sha256": set_digest,
                   "fixture_version_id": fixture_digest, "fixture_sha256": fixture_digest}
    out["baseline_pins"] = out["baseline_totals"] = out["comparison"] = None
    out.pop("recheck", None)
    usage = out.get("usage") or {}
    out["usage"] = {"settled": {**(usage.get("settled") or {}), "amount": 0, "currency": (usage.get("settled") or {}).get("currency", currency)},
                    "held": {**(usage.get("held") or {}), "amount": 0, "currency": (usage.get("held") or {}).get("currency", currency)}}
    for name in ("cases", "failures"):
        rows = []
        for case in out.get(name, ()) or ():
            case = {**case, "id": mapped_case(case["id"]), "run_id": None, "world_id": None, "event_ids": [], "evidence": [], "baseline": "absent"}
            case.pop("confirmation", None)
            rows.append(case)
        out[name] = rows
    regressions = out.get("regressions")
    if isinstance(regressions, list):
        out["regressions"] = [mapped_case(item) if isinstance(item, str) else item for item in regressions]
    if isinstance(out.get("own_safety_withheld"), list):   # The ids of the client's withheld cases follow the copy's case ids
        out["own_safety_withheld"] = [{**item, "id": mapped_case(item["id"])} for item in out["own_safety_withheld"]]
    out["carried"] ={"copy_id": row["copy_id"], "completed_at": body.get("completed_at")}
    return out


# ---- step 4: the target unit ----------------------------------------------------------------------------------------------


async def _target_unit(ports, source: Principal, target: Principal, wid: str, *, row, attempt, owner, plan: _Plan, staging: Path, offer_id: str | None = None):
    """Step 4, one transaction on the target scope, with the source unit's publication lock held through the target's commit (§2). Across
    accounts the offer's row is the second lock (after the copy's): still `accepting`, for this recipient, or nothing lands."""
    target_ws = row["target_workspace_id"]
    source_scope = TenantScope(client_id=source.client_id, tenant_id=source.tenant_id)
    source_attribution = WorkspaceAttribution(client_id=source.client_id, tenant_id=source.tenant_id, workspace_id=wid,
                                              subject_id=source.subject_id, kind="user")
    target_attribution = WorkspaceAttribution(client_id=target.client_id, tenant_id=target.tenant_id, workspace_id=target_ws,
                                              subject_id=target.subject_id, kind="user")
    async with ports.units(scope_of(source)) as source_uow:
        async with ports.units(scope_of(target)) as target_uow:
            connection = await target_uow.session.connection()
            current = (await connection.execute(select(agent_copies).where(agent_copies.c.copy_id == row["copy_id"]).with_for_update())).mappings().one()
            if current["state"] != "writing" or current["attempt"] != attempt or current["lease_owner"] != owner:
                raise CopyStale()
            if offer_id is not None:
                offer = (await connection.execute(select(agent_copy_offers).where(agent_copy_offers.c.client_id == current["client_id"],
                    agent_copy_offers.c.offer_id == offer_id).with_for_update())).mappings().one()
                if (offer["state"] != "accepting" or offer["recipient_tenant_id"] != target.tenant_id or offer["recipient_subject_id"] != target.subject_id
                        or offer["source_tenant_id"] != source.tenant_id or offer["source_subject_id"] != source.subject_id or offer["source_workspace_id"] != wid):
                    raise CopyRefused("offer_changed")
                # A pending offer past its expiry never gets here: expiry is checked under the row's lock before `accepting` is written (`_accept_begin`).
            try:
                await _human_owner(ports, source, wid)
            except HTTPException:
                raise CopyRefused("sender_unavailable") from None
            refreshed = await ports.authority.current(target.client_id, target.tenant_id, target.subject_id)
            if refreshed is None or refreshed.principal != target:
                raise CopyRefused("recipient_changed")
            if current["sender_consent_sha256"] != plan.sender_consent_sha256 or current["recipient_consent_sha256"] != plan.recipient_consent_sha256:
                raise CopyRefused("consent_changed")
            knowledge = _knowledge(ports)
            scope = TenantScope(client_id=target.client_id, tenant_id=target.tenant_id)
            chunks_path = staging / "chunks.jsonl"
            for index, model_id, dimensions, source_rows_new, jobs in sorted(plan.index_rows, key=lambda item: item[0]):
                try:
                    await knowledge.import_copied(index, scope=scope, model_id=model_id, dimensions=dimensions, rows=source_rows_new,
                                                  chunks=_chunk_stream(chunks_path), jobs=jobs, connection=connection)
                except ValueError as reason:
                    if "pinned" in str(reason):
                        raise CopyRefused("index_pinned_to_other_model") from None
                    raise
            await QualityHostStore(ports.engine, authorize=_never_authorize).import_copied(plan.quality_scope, versions_rows=plan.version_rows,
                job=plan.job, report=plan.report, connection=connection)
            await connection.execute(update(agent_copies).where(agent_copies.c.copy_id == row["copy_id"]).values(state="committed", target_spec_hash=plan.target_spec_hash,  # writer-check: agent_copies
                report_sha256=plan.report_sha256, counts=plan.counts, updated_at=func.now()))
            if offer_id is not None:
                await connection.execute(update(agent_copy_offers).where(agent_copy_offers.c.client_id == current["client_id"], agent_copy_offers.c.offer_id == offer_id).values(  # writer-check: agent_copy_offers
                    state="accepted", copy_id=row["copy_id"], updated_at=func.now(), **_CLEARED_OFFER_FIELDS))
            # After the data writes, and before the last lock, the source unit: lifecycle held, digest re-read.
            await require_publication(source_uow, [source_attribution])
            where = (source_rows.c.client_id == source_scope.client_id, source_rows.c.tenant_id == source_scope.tenant_id,
                     source_rows.c.index_name == plan.source_index)
            found = [] if plan.source_index is None else [dict(item) for item in (await (await source_uow.session.connection()).execute(select(
                source_rows.c.source_id, source_rows.c.kind, source_rows.c.source, source_rows.c.content_sha256).where(*where, source_rows.c.source_id.in_(plan.source_listed))
            )).mappings().all()]
            if (plan.source_index is not None and sources_digest(found) != plan.sources_digest):
                raise CopyRefused("source_changed")
            await register_workspace(target_uow, target_attribution)


async def _chunk_stream(path):
    def read_lines(stream):
        return stream.readlines(1 << 22)
    with open(path, "r", encoding="utf-8") as stream:
        while True:
            lines = await asyncio.to_thread(read_lines, stream)
            if not lines:
                return
            for line in lines:
                yield json.loads(line)


async def _never_authorize(conn, scope):
    raise GuardViolation("import_copied writes on its caller's connection and never asks")


# ---- steps 5 and 6: publication ---------------------------------------------------------------------------------------------


async def _resume_committed(ports, store, row):
    """Steps 5 and 6 of a committed row. Lost staging is §2's named end: the row becomes `failed`, its rows stay unreachable, the Copies page lists it."""
    staging = store.copy_staging_root() / f"{row['copy_id']}.{row['attempt']}"
    try:
        return await _finish(ports, store, row, staging)
    except WorkspaceError:
        await _mark_failed(ports, row["copy_id"], "staging_lost", row["attempt"], state="committed")
        logger.warning("agent copy lost its staging")
        raise CopyRefused("staging_lost") from None


async def _finish(ports, store, row, staging: Path):
    """Step 5 then 6. A `committed` row with staging lost and no folder raises WorkspaceError; the caller decides: the sweep marks failed."""
    await asyncio.to_thread(store.publish_import, staging, owner_folder(_target_principal(row)), row["target_workspace_id"])
    async with ports.engine.begin() as conn:
        await conn.execute(update(agent_copies).where(agent_copies.c.copy_id == row["copy_id"], agent_copies.c.state == "committed").values(  # writer-check: agent_copies
            state="published", published_at=func.now(), lease_owner=None, lease_until=None, updated_at=func.now()))
    await asyncio.to_thread(_discard_quietly, store, staging)
    return await _load_row(ports, row["copy_id"])


def _target_principal(row):
    return Principal(client_id=row["client_id"], tenant_id=row["target_tenant_id"], subject_id=row["target_subject_id"], kind=PrincipalKind.USER, scopes=frozenset())


__all__ = ["Ports", "CopyRefused", "check_owner", "preview_own_agent", "copy_own_agent", "sweep", "sweep_offers", "preview_offer", "send_offer", "my_offers", "view_offer", "accept_offer",
           "decline_offer", "revoke_offer", "erase_copy", "ERASE_REASON", "close_offers_for_workspace"]
