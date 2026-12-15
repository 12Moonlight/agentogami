"""The admin panel's "Brain skills" page,
server side. Mounted on the admin router (`admin_routes.py`), behind the same two dependencies as every admin write: a caller who is not an operator, and an operator of any other account, gets the admin area's 404 and nothing is written.

- `GET /api/admin/brain-skills`: the built-in playbooks (read only, with their pins), every kept version of the added skills,
  the set this server STARTED with (live now) and the saved set (waiting for the next start when it differs), the earlier sets
  (roll back), and the brain's skill list as it will be with the saved set, with its size against the budget.
- `POST /api/admin/brain-skills/validate {skill_md, files?}`: every check of `capabilities/skills/lint.py` on the pasted text,
  and the preview of the skill list with it; writes nothing. Each refusal names a file and a line in fixed words, never the
  matched text (which may be a credential).
- `POST /api/admin/brain-skills {skill_md, files?}`: keep one version (201), after the same checks (422 with the findings).
  Saving switches nothing on.
- `GET /api/admin/brain-skills/versions/{pin}`: one kept version's files (for an edit and a diff).
- `PUT /api/admin/brain-skills/set {pins, disabled, revision}`: switch on exactly these versions and off exactly these built-in
  playbooks; activate, retire, roll back and switching a built-in off are all this one save. A stale `revision` is 409 `stale`,
  a refused check 422 with the findings. It takes effect when the brain host next starts (Q2); the page says so.

**Who may write (Q3).** The two writes take a PERSON: an admin signed in with Google, on this request's own session cookie (no
`Authorization` header). The operator token reads and validates but cannot save or switch anything (403 `person_required`):
a token is a program's credential, and a skill changes the brain for every client. A cookie write also needs an `Origin` that
is exactly the deployment's `public_origin` (`google_signin.GoogleSignIn.authenticate`, the defence every admin write has
against a request from another site); without it the cookie authenticates nothing (401).

**Only on the brain host.** Elsewhere the routes are not mounted (`admin_routes.py`), so each path is the admin area's 404 and
a served agent's host never loads this module (tests/fixtures/served_host_modules.txt). No brain tool reaches
these routes or the store (tests/hosts/test_brain_skill_store.py checks the import graph and the census).

Errors are JSON `{"detail": "<plain sentence>", "code": "<code>"}` (the People page's shape), plus `findings` for a refused check.
Each write logs the action, the pin's prefix and the operator's subject, never skill text.

Benchmark: hermes-agent@0a374d16 `tools/skill_manager_tool.py:_add_description_prompt_preview` (show how the description will
read in the system prompt before it is kept) -> adopted: the validate route returns the skill list exactly as the brain will
carry it, with its size against the budget. `tools/write_approval.py` (writes staged for a human, off by default) -> our writes
are a human's only. The route shape, the 404 rule and the error body follow `admin_people.py`; the stale-save refusal
`kernel/budget/caps.py`.
"""
# No `from __future__ import annotations`: FastAPI resolves the `owner` dependency annotation of each route at definition.
import asyncio
import logging
import re
from typing import TYPE_CHECKING, Any, Final

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException

from agentogami.contracts import Principal, Scope

if TYPE_CHECKING:
    from agentogami.hosts.auth import Authenticator
    from agentogami.hosts.wiring import Kernel

__all__ = ["mount_brain_skills"]

logger = logging.getLogger(__name__)

_PIN: Final = re.compile(r"sha256:[0-9a-f]{64}")
_FRONT: Final = re.compile(r"\A﻿?---\s*\n(.*?)\n---", re.DOTALL)


def refusal(status: int, code: str, sentence: str, findings: Any = ()) -> JSONResponse:
    body: dict[str, Any] = {"detail": sentence, "code": code}
    if findings:
        body["findings"] = [finding.as_dict() for finding in findings]
    return JSONResponse(body, status_code=status)


def _name_of(skill_md: str) -> str | None:
    """The `name:` of the pasted frontmatter, or None (the checks then refuse the text with their own finding)."""
    from agentogami.capabilities.skills.loader import front_matter

    front = _FRONT.match(skill_md)
    if front is None:
        return None
    try:
        return front_matter(front.group(1)).get("name") or None
    except ValueError:
        return None


def mount_brain_skills(router: APIRouter, kernel: "Kernel", authenticator: "Authenticator", owner: Any) -> None:
    """Add the Brain skills routes to the admin `router`; `owner` is its dependency for the deployment's own operator."""
    from agentogami.capabilities.skills.lint import CATALOG_CHAR_BUDGET, MAX_BRAIN_SKILLS, catalog_chars, lint_catalog, lint_skill
    from agentogami.capabilities.skills.loader import catalog_row
    from agentogami.hosts import brain_skill_store as store
    from agentogami.kernel.state import CLIENT_WIDE_TENANT

    def loaded():
        found = getattr(kernel, "_brain_skills", None)
        if found is None:
            raise HTTPException(404, "Not Found")   # not the brain host: the admin area's own answer
        return found

    def checks(found) -> "store.BrainSkillChecks":
        return store.BrainSkillChecks(known_tools=found.known_tools, built_ins=found.descriptions(), reserved=found.reserved,
                                      layout=found.server_check)

    def scope(principal: Principal) -> Scope:
        return Scope(client_id=principal.client_id, tenant_id=CLIENT_WIDE_TENANT)

    def person(request: Request, principal: Principal) -> JSONResponse | None:
        """None when this request is a signed-in admin's own (Google session cookie, no token); the refusal otherwise (Q3)."""
        google = getattr(authenticator, "google", None)
        if (google is None or request.headers.get("authorization")
                or google.authenticate(request, admin=True) != principal):
            return refusal(403, "person_required", "Saving or switching a brain skill needs an admin signed in with Google; "
                                                   "a token cannot do it.")
        return None

    async def body_of(request: Request, allowed: tuple[str, ...]) -> dict[str, Any] | JSONResponse:
        try:
            raw = await request.json()
        except ValueError:
            return refusal(422, "invalid", "The body must be a JSON object.")
        if not isinstance(raw, dict):
            return refusal(422, "invalid", "The body must be a JSON object.")
        for key in raw:
            if key not in allowed:
                return refusal(422, "invalid", f"{key!r} is not a field of this request.")
        return raw

    def files_of(raw: dict[str, Any]) -> tuple[str, dict[str, str]] | JSONResponse:
        skill_md, extra = raw.get("skill_md"), raw.get("files", {})
        if not isinstance(skill_md, str) or not skill_md.strip():
            return refusal(422, "invalid", "Paste the skill's SKILL.md text in skill_md.")
        if not isinstance(extra, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in extra.items()):
            return refusal(422, "invalid", "files must map each file's path to its text.")
        if "SKILL.md" in extra:
            return refusal(422, "invalid", "SKILL.md goes in skill_md, not in files.")
        name = _name_of(skill_md)
        return (name or "", {"SKILL.md": skill_md, **extra})

    def entries(found, current, revisions: dict[str, Any], *, candidate=None) -> list[tuple[str, str]]:
        """The skill list the brain will carry with `current` (and `candidate` in place of its own name's version)."""
        rows = [(name, description) for name, description in sorted(found.descriptions().items()) if name not in current.disabled]
        chosen = [revisions[pin] for pin in current.pins if pin in revisions]
        if candidate is not None:
            chosen = [item for item in chosen if item.name != candidate[0]] + [candidate]
        return rows + [(item[0], item[1]) if isinstance(item, tuple) else (item.name, item.description) for item in chosen]

    def preview(rows: list[tuple[str, str]]) -> dict[str, Any]:
        return {"lines": [catalog_row(name, description).strip() for name, description in sorted(rows)],
                "chars": catalog_chars(rows), "budget": CATALOG_CHAR_BUDGET, "count": len(rows), "max": MAX_BRAIN_SKILLS}

    def version(item, found, current) -> dict[str, Any]:
        return {"pin": item.pin, "name": item.name, "description": item.description, "files": sorted(item.files),
                "cautions": list(item.cautions), "created_by": item.created_by,
                "created_at": None if item.created_at is None else item.created_at.isoformat(),
                "live": item.pin in found.pins, "on": item.pin in current.pins}

    @router.get("/brain-skills")
    async def listing(principal: owner) -> JSONResponse:
        found = loaded()
        async with kernel.host.units(scope(principal)) as uow:
            current = await store.read_set(uow, client_id=principal.client_id)
            kept = await store.list_revisions(uow, client_id=principal.client_id)
        by_pin = {item.pin: item for item in kept}
        skills: dict[str, list[dict[str, Any]]] = {}
        for item in kept:
            skills.setdefault(item.name, []).append(version(item, found, current))
        return JSONResponse({
            "takes_effect": "next_start",
            "live": {"revision": found.set_revision, "pins": list(found.pins), "disabled": list(found.disabled),
                     "skipped": [{"name": name, "reason": reason} for name, reason in found.skipped]},
            "saved": current.summary(),
            "waiting": current.revision != found.set_revision,
            "history": list(current.history),
            "built_ins": [{"name": name, "description": description, "pin": pin, "on": name not in current.disabled,
                           "live": name not in found.disabled} for name, (description, pin) in sorted(found.built_ins.items())],
            "skills": [{"name": name, "versions": versions} for name, versions in sorted(skills.items())],
            "preview": preview(entries(found, current, by_pin)),
        }, headers={"Cache-Control": "no-store"})

    @router.get("/brain-skills/versions/{pin}")
    async def one_version(pin: str, principal: owner) -> JSONResponse:
        loaded()
        if not _PIN.fullmatch(pin):
            return refusal(404, "not_found", "There is no kept version with that pin.")
        try:
            async with kernel.host.units(scope(principal)) as uow:
                item = await store.read_revision(uow, client_id=principal.client_id, pin=pin)
        except store.SkillStoreRefused as refused:
            return refusal(404 if refused.code == "unknown" else 409, "not_found" if refused.code == "unknown" else refused.code,
                           str(refused))
        return JSONResponse({"pin": item.pin, "name": item.name, "description": item.description, "files": dict(item.files)},
                            headers={"Cache-Control": "no-store"})

    @router.post("/brain-skills/validate")
    async def validate(principal: owner, request: Request) -> JSONResponse:
        found = loaded()
        raw = await body_of(request, ("skill_md", "files"))
        if isinstance(raw, JSONResponse):
            return raw
        parsed = files_of(raw)
        if isinstance(parsed, JSONResponse):
            return parsed
        name, files = parsed
        verdict = lint_skill(name, files, known_tools=found.known_tools, taken_names=checks(found).taken())
        async with kernel.host.units(scope(principal)) as uow:
            current = await store.read_set(uow, client_id=principal.client_id)
            kept = {item.pin: item for item in await store.list_revisions(uow, client_id=principal.client_id)}
        rows = entries(found, current, kept, candidate=(verdict.name, verdict.description) if verdict.description else None)
        laid = await asyncio.to_thread(store.layout_findings, name, files) if verdict.ok else []
        if verdict.ok and not laid and found.server_check is not None:
            laid = await asyncio.to_thread(found.server_check, name, files)
        findings = list(verdict.findings) + laid + (lint_catalog(rows) if verdict.ok and not laid else [])
        return JSONResponse({"ok": not findings, "name": verdict.name, "description": verdict.description, "pin": verdict.pin,
                             "body_words": verdict.body_words, "findings": [finding.as_dict() for finding in findings],
                             "cautions": list(verdict.cautions), "preview": preview(rows)})

    @router.post("/brain-skills")
    async def save(principal: owner, request: Request) -> JSONResponse:
        found = loaded()
        if (refused := person(request, principal)) is not None:
            return refused
        raw = await body_of(request, ("skill_md", "files"))
        if isinstance(raw, JSONResponse):
            return raw
        parsed = files_of(raw)
        if isinstance(parsed, JSONResponse):
            return parsed
        name, files = parsed
        try:
            async with kernel.host.units(scope(principal)) as uow:
                current = await store.read_set(uow, client_id=principal.client_id)
                item = await store.save_revision(uow, checks(found), client_id=principal.client_id, name=name, files=files,
                                                 created_by=principal.subject_id)
        except store.SkillStoreRefused as refused:
            return refusal(422 if refused.code in ("refused", "invalid") else 409, refused.code, str(refused), refused.findings)
        logger.info("admin brain skills: kept version name=%s pin=%s by=%s", item.name, item.pin[:23], principal.subject_id)
        return JSONResponse(version(item, found, current), status_code=201)

    @router.put("/brain-skills/set")
    async def switch(principal: owner, request: Request) -> JSONResponse:
        found = loaded()
        if (refused := person(request, principal)) is not None:
            return refused
        raw = await body_of(request, ("pins", "disabled", "revision"))
        if isinstance(raw, JSONResponse):
            return raw
        pins, disabled, revision = raw.get("pins"), raw.get("disabled", []), raw.get("revision")
        if (not isinstance(pins, list) or not all(isinstance(pin, str) and _PIN.fullmatch(pin) for pin in pins)
                or not isinstance(disabled, list) or not all(isinstance(name, str) for name in disabled)
                or isinstance(revision, bool) or not isinstance(revision, int) or revision < 0):
            return refusal(422, "invalid", "Send pins (a list of version pins), disabled (built-in names) and the revision "
                                           "the set was read with.")
        try:
            async with kernel.host.units(scope(principal)) as uow:
                saved = await store.save_set(uow, checks(found), client_id=principal.client_id, pins=pins, disabled=disabled,
                                             revision=revision, updated_by=principal.subject_id)
        except store.SkillSetConflict:
            return refusal(409, "stale", "The skill set was changed by someone else since you loaded it: reload and try again.")
        except store.SkillStoreRefused as refused:
            return refusal(404 if refused.code == "unknown" else 422, refused.code, str(refused), refused.findings)
        logger.info("admin brain skills: set revision %d -> %d pins=%d disabled=%s by=%s", revision, saved.revision,
                    len(saved.pins), list(saved.disabled), principal.subject_id)
        return JSONResponse({**saved.summary(), "takes_effect": "next_start",
                             "waiting": saved.revision != found.set_revision})
