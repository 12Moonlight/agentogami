"""A live agent's visitors attach documents (the chat page and the widget; `WidgetConfig.uploads`).

**Needs security review.** This opens a way in on pages strangers can reach, so it reuses what Studio's paperclip already
proves and adds only the limits a stranger needs:

- **Off unless the agent's owner chose it.** `uploads: off` (the default) mounts no route: `POST /widget/v1/conversations/<id>/files` is
  the 404 of a path
  that does not exist, and a message that names a file is refused. `signed_in` lets only a visitor whose id the client's server
  signed (or a team member) attach; `anyone` lets every visitor of the allowed sites. The agent's owner reads the choice in plain words at Go
  live (`UPLOAD_WORDS`). A team (internal) agent's team chat is always `signed_in` (`TEAM_UPLOADS`, written by the deployer): it has
  no public door, and only the members the platform names beside the agent's own secret hold a session there.
- **The same pipeline as Studio's.** The upload is `AttachmentService.ingest` (kernel/dispatch/attachments.py): the same conversion
  (`attachment_conversion`, which also checks the file's bytes against its name), the same three stored forms and the same binding
  of the file to its uploader and its conversation (`attachment_sources.owner` and `.session_id`). A message names its files by
  reference (`attachment_refs`) and the runtime admits a reference only for that same visitor and conversation
  (`authorize_attachment_refs`), so another visitor's file, another conversation's and another agent's are the same 404 as one that
  never existed. The text reaches the model exactly as Studio's attached files do: wrapped as untrusted (`render_attachment_blocks`),
  and a write it asks for waits for its approval like any other. No file is ever run.
- **A visitor's limits are lower** (docs/REFERENCE-PARAMETERS.md "Visitor uploads"): one file a request, `VISITOR_FILE_BYTES` a
  file (counted while the body streams, so a chunked body is cut at the cap), `VISITOR_FILES_PER_MESSAGE` a message,
  `VISITOR_FILES_PER_CONVERSATION` a conversation, `VISITOR_FILES_PER_DAY` a day for the whole agent, a conversion of at most
  `VISITOR_CONVERSION_S`, and the delivery file's `limits.uploads` per address and minute (hosts/delivery_limits.py).
- **Files do not stay.** A visitor's "new conversation" deletes the files of the conversation it ends (`DELETE
  /widget/v1/conversations/<id>/files`),
  and the sweep (`VisitorFileSweep`) deletes every visitor file older than the retention time: the source row, its three artifact
  rows, their write intents and the bytes (kernel/dispatch/visitor_attachments.py, then the store's `erase_names`). The text a past
  answer read stays in that answer's stored model messages, which live and go with the agent's conversations as a whole.

Every refusal is logged with its reason (never the file's name or a byte of it).
"""

import asyncio
import logging
import time
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from typing import Annotated, Any, Literal

# No `from __future__ import annotations`: the routes' parameter types are local names FastAPI must read when the routes are made
from fastapi import Depends, Path, Request
from fastapi.responses import JSONResponse, Response
from starlette.datastructures import UploadFile
from starlette.exceptions import HTTPException
from starlette.formparsers import MultiPartException

from agentogami.contracts import GuardViolation, NotFound, Principal, Scope

__all__ = [
    "SWEEP_EVERY_S", "TEAM_UPLOADS", "TEAM_UPLOAD_WORDS", "UPLOAD_WORDS", "VISITOR_CHANNEL", "VISITOR_CONVERSION_S", "VISITOR_FILES_PER_CONVERSATION",
    "VISITOR_FILES_PER_DAY", "VISITOR_FILES_PER_MESSAGE", "VISITOR_FILE_BYTES", "VISITOR_FILE_RETENTION_S", "VisitorFileSweep",
    "add_upload_routes", "files_config", "may_upload",
]

logger = logging.getLogger(__name__)

# docs/REFERENCE-PARAMETERS.md "Visitor uploads" (all NET-NEW; Studio's own limits are the ceiling each one is under).
VISITOR_FILE_BYTES = 5 * 1024 * 1024      # a fifth of Studio's 25 MiB: a visitor's document is a form, a CV or an invoice
VISITOR_FILES_PER_MESSAGE = 2             # half of Studio's 4
VISITOR_FILES_PER_CONVERSATION = 10       # what one visitor may leave in one conversation
VISITOR_FILES_PER_DAY = 200               # every visitor of the agent together, a day: bounds the conversion work and the disk
VISITOR_CONVERSION_S = 30.0               # a quarter of Studio's 120 s; 30 s was the reference's own timeout
VISITOR_FILE_RETENTION_S = 86_400         # a day, or the visitor token's life when that is longer
SWEEP_EVERY_S = 600.0                     # how often the sweep looks for files past their time
SWEEP_BATCH = 200                         # uploads deleted in one transaction of the sweep
_SWEEP_ROUNDS = 25                        # batches in one sweep at most; the next sweep goes on
VISITOR_CHANNEL = "widget:"               # the session names of the public chat channel (delivery_widget.visitor_session)
_DAY = timedelta(days=1)

# What the agent's owner reads at Go live and in Studio's Live panel, one sentence per choice.
UPLOAD_WORDS = {
    "off": "Visitors cannot attach files.",
    "signed_in": "Visitors your website has signed in can attach documents (PDF, Word, text) to their messages.",
    "anyone": "Anyone who uses the chat can attach documents (PDF, Word, text) to their messages.",
}
# A team agent's team chat takes its members' documents, always: `signed_in`, since only the members the platform names beside the
# agent's own secret hold a session there (delivery_widget.WidgetGate.team_member). Its owner reads this sentence instead of a choice.
TEAM_UPLOADS: Literal["signed_in"] = "signed_in"
TEAM_UPLOAD_WORDS = "Your team can attach documents (PDF, Word, text, CSV) to their messages in the team chat."
# A customer agent whose approved build says its visitors attach documents (the client's own words, on the build card) is served with
# this when the client has not chosen themselves (hosts/golive.py `_resolve_uploads`): a public chat's visitors are mostly not signed
# in, so `signed_in` would leave the design unusable on a website that signs nobody in.
DESIGN_UPLOADS: Literal["anyone"] = "anyone"
_TYPES = ("txt", "md", "csv", "json", "pdf", "docx")
TOO_LARGE = f"Each file must be at most {VISITOR_FILE_BYTES // (1024 * 1024)} MB."
SIGN_IN_FIRST = "Sign in to attach files."


def may_upload(mode: Literal["off", "signed_in", "anyone"], principal: Principal) -> bool:
    """Whether this visitor may attach a file under the agent's choice."""
    from agentogami.hosts.delivery_widget import USER_PREFIX
    return mode == "anyone" or (mode == "signed_in" and principal.subject_id.startswith(USER_PREFIX))


def files_config(mode: str) -> dict[str, Any] | None:
    """The `files` block of `GET /widget/v1/config` (None when uploads are off, so an agent without them answers as before)."""
    if mode == "off":
        return None
    return {"who": mode, "max_file_bytes": VISITOR_FILE_BYTES, "max_files": VISITOR_FILES_PER_MESSAGE, "types": list(_TYPES)}


def _parser():
    from agentogami.hosts.attachments import _BoundedFiles

    class VisitorFile(_BoundedFiles):
        """Studio's bounded multipart parser with the visitor's own byte cap, checked before each write."""
        spool_max_size = VISITOR_FILE_BYTES

        def on_part_data(self, data, start, end):
            if self._current_part.file is not None and self.file_bytes + (end - start) > VISITOR_FILE_BYTES:
                raise HTTPException(413, TOO_LARGE)
            super().on_part_data(data, start, end)

    return VisitorFile


async def _erase_bytes(store: Any, names: list[str]) -> None:
    """Remove the blobs whose rows were deleted. A store without `erase_names` (a custom one) is left to its own sweep of
    unreferenced bytes; a failure is logged, and that sweep removes them later (no row names them any more)."""
    erase = getattr(store, "erase_names", None)
    if not names or erase is None:
        return
    try:
        await erase(names)
    except Exception as error:  # noqa: BLE001 - the rows are gone; the bytes are unreferenced and collected later
        logger.warning("visitor files: the bytes of %d blobs were not removed now: %s", len(names), type(error).__name__)


def add_upload_routes(router: Any, kernel: Any, widget: Any, *, visitor_dep: Any, rate: Callable[[str], Any],
                      clock: Callable[[], float] = time.time) -> None:
    """`POST` and `DELETE /widget/v1/conversations/{conversation_id}/files` on the widget's router (only when `widget.uploads` is
    not off). The conversation id is the page's own (16 to 32 hex characters, as a message's `conversation_id`): the first upload of
    a new conversation names it, and the message then continues it. It is in the path because the platform's door forwards no query
    string (hosts/agent_gateway.py)."""
    from agentogami.hosts.attachments import UploadSlots
    from agentogami.hosts.delivery_widget import _CONVERSATION, visitor_session
    from agentogami.hosts.task_artifacts import owned_artifact_writes
    from agentogami.kernel.dispatch.attachment_conversion import AttachmentConversionError, attachment_format
    from agentogami.kernel.dispatch.attachments import AttachmentService
    from agentogami.kernel.dispatch.visitor_attachments import channel_files_since, conversation_files, erase_visitor_files
    from agentogami.kernel.policy import scope_of

    service = AttachmentService(units=kernel.host.units, store=kernel.host.artifacts,
                                writes=owned_artifact_writes(kernel.host.artifacts, None))
    slots = UploadSlots()
    conversation_path = Annotated[str, Path(pattern=_CONVERSATION.pattern)]
    parser = _parser()

    def refuse(status: int, detail: str, why: str, request: Request, headers: dict | None = None) -> HTTPException:
        logger.warning("widget upload refused (%s): %s %s", why, request.method, request.url.path)
        return HTTPException(status, detail, headers=headers)

    @router.post("/conversations/{conversation_id}/files", status_code=201, summary="Attach one document to the conversation",
                 dependencies=[Depends(rate("uploads"))])
    async def upload(request: Request, principal: visitor_dep, conversation_id: conversation_path) -> JSONResponse:
        if not may_upload(widget.uploads, principal):
            raise refuse(403, SIGN_IN_FIRST, "not signed in", request)
        if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "multipart/form-data":
            raise refuse(422, "Choose a file using a multipart upload.", "not multipart", request)
        conversation = conversation_id
        session_id = visitor_session(principal, conversation)
        since = datetime.fromtimestamp(clock(), tz=timezone.utc) - _DAY
        async with kernel.host.units(scope_of(principal)) as uow:
            held = await conversation_files(uow, session_id)
            today = await channel_files_since(uow, VISITOR_CHANNEL, since)
        if held >= VISITOR_FILES_PER_CONVERSATION:
            raise refuse(422, f"This conversation already holds {VISITOR_FILES_PER_CONVERSATION} files. Start a new one to attach more.",
                         "conversation cap", request)
        if today >= VISITOR_FILES_PER_DAY:
            raise refuse(429, "Files cannot be attached right now. Try again later.", "day cap", request,
                         {"Retry-After": "3600"})
        if not slots.enter(principal):
            raise refuse(429, "Another upload is in progress. Try again in a moment.", "busy", request, {"Retry-After": "3"})
        form = None
        try:
            form = await parser(request.headers, request.stream(), max_files=1, max_fields=0).parse()
            files = form.multi_items()
            if len(files) != 1 or files[0][0] != "file" or not isinstance(files[0][1], UploadFile):
                raise refuse(422, "Choose one file.", "not one file", request)
            file = files[0][1]
            attachment_format(file.filename or "")
            if file.size is None or file.size > VISITOR_FILE_BYTES:
                raise refuse(413, TOO_LARGE, "too large", request)
            item = await service.ingest(principal, session_id, await file.read(), file.filename or "", workspace=None,
                                        timeout_s=VISITOR_CONVERSION_S)
        except AttachmentConversionError as refused:
            # The converter's messages are fixed sentences, never a byte of the document
            raise refuse(422, f"{refused}. Use txt, md, csv, json, PDF or DOCX with readable text.", "conversion", request) from None
        except NotFound:
            raise refuse(404, "not found", "not this visitor's conversation", request) from None
        except GuardViolation:
            raise refuse(403, "Upload refused.", "guard", request) from None
        except (MultiPartException, ValueError):
            raise refuse(422, "Upload incomplete. Choose the file again.", "incomplete", request) from None
        finally:
            slots.leave(principal)
            if form is not None:
                await form.close()
        return JSONResponse({"conversation_id": conversation, "file": {"ref": item.artifact_ref, "name": item.name}},
                            status_code=201)

    @router.delete("/conversations/{conversation_id}/files", status_code=204,
                   summary="Delete the files of one of this visitor's conversations", dependencies=[Depends(rate("uploads"))])
    async def forget(principal: visitor_dep, conversation_id: conversation_path) -> Response:
        """The page's "new conversation": the conversation it ends takes its files with it. Only this visitor's own files of that
        conversation; another visitor's conversation of the same id is a different session and is never touched."""
        session_id = visitor_session(principal, conversation_id)
        async with kernel.host.units(scope_of(principal)) as uow:
            names = await erase_visitor_files(uow, prefix=VISITOR_CHANNEL, owner=principal.subject_id, session_id=session_id,
                                              limit=VISITOR_FILES_PER_CONVERSATION)
        await _erase_bytes(kernel.host.artifacts, names)
        return Response(status_code=204)

    router.visitor_upload_slots = slots


class VisitorFileSweep:
    """Deletes every visitor file older than the retention time, in bounded batches (the module docstring). `run(stop)` sweeps every
    `SWEEP_EVERY_S` until `stop` is set; `sweep()` is one pass and returns how many blobs it removed the rows of."""

    def __init__(self, kernel: Any, widget: Any, *, clock: Callable[[], float] = time.time) -> None:
        self.kernel, self.widget, self.clock = kernel, widget, clock
        self.retention_s = max(VISITOR_FILE_RETENTION_S, int(widget.session_ttl_s))

    async def sweep(self) -> int:
        from agentogami.kernel.dispatch.visitor_attachments import erase_visitor_files
        cutoff = datetime.fromtimestamp(self.clock() - self.retention_s, tz=timezone.utc)
        scope = Scope(client_id=self.kernel.host.settings.client_id, tenant_id=self.widget.account)
        removed = 0
        for _ in range(_SWEEP_ROUNDS):
            async with self.kernel.host.units(scope) as uow:
                names = await erase_visitor_files(uow, prefix=VISITOR_CHANNEL, before=cutoff, limit=SWEEP_BATCH)
            await _erase_bytes(self.kernel.host.artifacts, names)
            removed += len(names)
            if not names:
                break
        if removed:
            logger.info("visitor files: removed %d blobs past their retention", removed)
        return removed

    async def run(self, stop: asyncio.Event) -> None:
        while not stop.is_set():
            try:
                await self.sweep()
            except Exception as error:  # noqa: BLE001 - the next pass tries again
                logger.warning("visitor files: the sweep failed: %s", type(error).__name__)
            try:
                await asyncio.wait_for(stop.wait(), timeout=SWEEP_EVERY_S)
            except asyncio.TimeoutError:
                pass
