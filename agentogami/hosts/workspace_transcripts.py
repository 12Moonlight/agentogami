"""05.10/05.19/05.21 canonical designer transcript routes (design 4.4, 8.1).

The retained product owns authorization; kernel reads own persisted history.
Existing disclosure filtering is shared with the retained transcript routes.
"""

import asyncio
import json
import re
from typing import Annotated

from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict, JsonValue, ValidationError
from pydantic_ai.messages import RetryPromptPart, TextPart, ToolCallPart, ToolReturnPart, UserPromptPart

from agentogami.contracts import ApprovalStatus, Principal
from agentogami.hosts.admin_projection import admin_safe_transcript as _admin_safe_transcript
from agentogami.kernel.compose.questions import QuestionAnswer
from agentogami.kernel.events.answer_signal import split_signal
from agentogami.kernel.events.carried import is_carried
from agentogami.kernel.runtime.workspace_reads import read_workspace_transcript, require_brain_run
from agentogami.hosts.work_result import WorkspaceRunResult, workspace_run_result

# The build card's tool (build_approval.BUILD_TOOL; kept here so this route does not import the brain product).
BUILD_TOOL = "brain.build_agent"
# The Home hand-off card's tool; its returned cards become the `actions` part.
ACTIONS_TOOL = "offer_actions"
# The designer's optional checklist; each call's list becomes a `checklist` part (brain/checklist_tool.py).
CHECKLIST_TOOL = "update_checklist"


# Proof round 1 (bug 4): a message with files is one prompt, the typed words, a blank line and the rendered attachment blocks
# (kernel/runtime/lifecycle.py, `run.input + "\n\n" + render_attachment_blocks(...)`). Each block is one `untrusted_tool_result`
# wrapper (kernel/events/untrusted.py) whose content has every such token neutralised, so a block cannot hold another and the run of
# blocks at the very end of the prompt is matched exactly; its first content line names the file (attachment_rendering `header`).
_ATTACHED = re.compile(r'(?:\n\n<untrusted_tool_result source="attachment">\n(?:(?!untrusted_tool_result)[\s\S])*?\n</untrusted_tool_result>)+\Z')
_ATTACHED_NAME = re.compile(r'<untrusted_tool_result source="attachment">\n[^\n]*\n\nAttachment: ([^\n]*)\n')


def _typed_and_files(text):
    """(what the person typed, the names of the files they attached) of a person's prompt; files none when it carries no blocks."""
    found = _ATTACHED.search(text)
    if found is None:
        return text, []
    return text[:found.start()], _ATTACHED_NAME.findall(found.group(0))


class BrainTranscript(BaseModel):
    """Read-only designer projection; the run ID comes from verified persisted roots."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    session_id: str | None
    latest_run_id: str | None
    messages: list[dict[str, JsonValue]]


def _stored_cards(content):
    """The cards a completed `offer_actions` return holds that are still valid cards, at most `MAX_ACTION_CARDS` (§3.3: "validated
    again at read time"): an invalid or foreign shape is dropped, and nothing but the validated fields reaches the wire."""
    from brain.home_tools import MAX_ACTION_CARDS, StartBuild
    try:
        value = json.loads(content) if isinstance(content, str) else content
    except ValueError:
        return []
    stored = value.get("cards") if isinstance(value, dict) else None
    shown = []
    for item in stored if isinstance(stored, list) else ():
        try:
            shown.append(StartBuild.model_validate(item).model_dump(mode="json"))
        except ValidationError:
            continue
    return shown[:MAX_ACTION_CARDS]


def _wire_transcript(rows, credential_requests=None, questions=None, builds=None, woken=frozenset(), records=(), person=True):
    """`person` (all but the operator's transcript): a person's message with files shows what they typed and names the files
    (`attachments`); the file text the model was given stays in its history only (proof round 1, bug 4).
    `questions` is `{run_id: the run's terminal question}` (`_terminal_questions`): each such run's accepted
    `final_result` call gets its card as a visible `question` part beside it, in the brain's own message (P29).
    `builds` is `{(run_id, tool_call_id): the decided card}` (`_build_cards`): each such `brain.build_agent` call gets its
    card as a read-only `build` part right after its tool part, shown once (P59).
    `records` are the host's record lines (`ledger_records`, `reading_records`): each is its own message, placed before the
    first stored message that is later than its record, the rest at the end."""
    messages = []
    from datetime import datetime
    waiting = sorted(records, key=lambda item: datetime.fromisoformat(item["at"]))
    last = None
    calls = {}
    homes = {}   # a `final_result` call's own message parts, where its question card belongs (not the reply's)
    asked = dict(questions or {})
    built = dict(builds or {})
    shown = set()
    offered = {}   # an `offer_actions` call's own message parts, where its cards belong
    listed = {}   # An `update_checklist` call's own message parts and the checklist part shown after it
    for run_id, idx, message in rows:
        at = _message_time(message) or last
        last = at
        while waiting and at is not None and datetime.fromisoformat(waiting[0]["at"]) < at:
            messages.append({"role": "assistant", "parts": [waiting.pop(0)]})
        parts = []
        notes = _operating_notes(message)
        for part_idx, part in enumerate(message.parts):
            if is_carried(message, part_idx):
                continue   # The platform's copy of a failed turn's words; the thread shows them where the client wrote them
            if part_idx in notes:
                continue   # The designer's note to the platform about the call it makes next, never a message to the person
            if isinstance(part, (UserPromptPart, TextPart)):
                content = part.content
                text = content if isinstance(content, str) else "\n".join(p for p in content if isinstance(p, str))
                if run_id in woken and isinstance(part, UserPromptPart) and text in _platform_events():
                    # RF-21: the input of a run the host started for the autopilot window is a platform event, never the
                    # client's words: Studio shows it as the designer continuing by itself (so is the turn after a build)
                    parts.append({"kind": "event", "event": _platform_events()[text], "id": f"{run_id}:{idx}:{part_idx}"})
                    continue
                if isinstance(part, TextPart):
                    # The model's own answer signal line stays in its history; a person reads the text without it, as
                    # the live stream and the stored answer show it (a person's own words stay as they wrote them)
                    text = split_signal(text)[0]
                files = []
                if person and isinstance(part, UserPromptPart):
                    text, files = _typed_and_files(text)
                parts.append({"kind": "text", "text": text, "id": f"{run_id}:{idx}:{part_idx}", **({"attachments": files} if files else {})})
            elif isinstance(part, ToolCallPart):
                tool = {"kind": "tool", "name": part.tool_name, "args": part.args or {},
                    "id": f"{run_id}:{idx}:{part_idx}", "state": "pending", "output": None,
                    "error": None, "compacted": False}
                calls[(run_id, part.tool_call_id)] = tool
                if part.tool_name == "final_result":
                    homes[(run_id, part.tool_call_id)] = parts
                if part.tool_name == ACTIONS_TOOL:
                    offered[(run_id, part.tool_call_id)] = (parts, tool)
                parts.append(tool)
                key = (run_id, part.tool_call_id)
                if part.tool_name == CHECKLIST_TOOL:
                    # The call carries the whole list and is stored before it runs, so its list shows while it runs; the
                    # designer's working note, never a platform fact (Studio labels it so)
                    from brain.checklist_tool import shown_items
                    items = shown_items(part.args or {}, None)
                    if items is not None:
                        checklist = {"kind": "checklist", "id": f"{tool['id']}:checklist", "items": items}
                        parts.append(checklist)
                        listed[key] = (parts, checklist)
                if part.tool_name == BUILD_TOOL and key in built and key not in shown:
                    shown.add(key)   # P59: the card of this call, decided; a repeated call shows it once
                    parts.append({"kind": "build", "id": f"{tool['id']}:build", **built[key]})
            elif isinstance(part, (ToolReturnPart, RetryPromptPart)):
                tool = calls.get((run_id, part.tool_call_id))
                if tool is not None and tool["name"] == part.tool_name:
                    failed = isinstance(part, RetryPromptPart)
                    tool["state"] = "error" if failed else "completed"
                    tool["error" if failed else "output"] = (part.content if isinstance(part.content, str)
                        else json.dumps(part.content, ensure_ascii=True, default=str))
                    # P29: the answered or superseded card stays in the history. The run's recorded outcome says it was
                    # a card (the client saw it); the tool part itself stays withheld below like every tool payload.
                    if not failed and tool["name"] == "final_result" and run_id in asked:
                        homes[(run_id, part.tool_call_id)].append(
                            {"kind": "question", "id": f"{tool['id']}:question", "questions": asked.pop(run_id)})
                    if not failed and tool["name"] == ACTIONS_TOOL and (run_id, part.tool_call_id) in offered:
                        cards = _stored_cards(part.content)
                        home, call = offered.pop((run_id, part.tool_call_id))
                        if cards:   # a part with no valid card left is not shown
                            home.insert(home.index(call) + 1, {"kind": "actions", "id": f"{tool['id']}:actions", "cards": cards})
                    if (run_id, part.tool_call_id) in listed:
                        from brain.checklist_tool import shown_items
                        home, checklist = listed.pop((run_id, part.tool_call_id))
                        if failed or shown_items(tool["args"], tool["output"]) is None:
                            home.remove(checklist)   # a refused or failed call showed the client nothing
                    request = (credential_requests or {}).get((run_id, part.tool_call_id))
                    args = tool["args"]
                    if isinstance(args, str):
                        from brain.records import _bounded_json
                        try:
                            args = _bounded_json(args)
                        except ValueError:
                            args = None
                    if request is not None and tool["name"] == "record_connection_need":
                        from brain.connection_destination import asked_need   # a ready connection's card is the entry's
                        args = asked_need(args, request["need"])
                    if (not failed and request is not None and tool["name"] == "record_connection_need"
                            and args == request["need"] and part.content == request["output"]):
                        parts.append({"kind": "credential_request", "id": f"{run_id}:{idx}:{part_idx}:credential",
                            "need": request.get("card", request["need"])})   # With the host's destination of a key
        if parts:
            messages.append({"role": "user" if message.kind == "request" else "assistant", "parts": parts})
    messages.extend({"role": "assistant", "parts": [item]} for item in waiting)
    return _admin_safe_transcript(messages)


def _operating_notes(message) -> frozenset[int]:
    """The text parts of a model reply that come before its first tool call and name one of the reply's own tools (final
    end-to-end test of 2026-12-11: "Hand-off: call get_page_selection first.", shown to the person as a designer bubble). The person never
    sees a tool name (the prompt's own rule), so such text is the model's note to the platform about the call it makes next. Text
    after a call, or in a reply that makes none, is the model's answer and is never left out here."""
    import re
    if getattr(message, "kind", None) != "response":
        return frozenset()
    calls = [index for index, part in enumerate(message.parts) if isinstance(part, ToolCallPart)]
    if not calls:
        return frozenset()
    names = {message.parts[index].tool_name for index in calls}
    named = re.compile(r"(?<![\w.])(?:" + "|".join(re.escape(name) for name in sorted(names)) + r")(?![\w])")
    return frozenset(index for index, part in enumerate(message.parts[:calls[0]])
                     if isinstance(part, TextPart) and named.search(part.content or ""))


def _message_time(message):
    """When a stored message was made (its own timestamp, else its first part's), in UTC, or None."""
    from datetime import timezone
    found = getattr(message, "timestamp", None) or next(
        (part.timestamp for part in message.parts if getattr(part, "timestamp", None) is not None), None)
    if found is None:
        return None
    return (found if found.tzinfo else found.replace(tzinfo=timezone.utc)).astimezone(timezone.utc)


# The person's decisions on serving that the conversation keeps a line for: (ledger subject, decision, request prefix) -> line.
# A Go live click on a second version is a switch; Start again, Stop and going back are the live view's own requests (hosts/golive.py).
_SERVING_LINES = (("serving", "reject", "golive-stop:", "stop"), ("serving", "confirm", "golive-start:", "start"),
                  ("serving", "confirm", "golive-restore:", "restore"))


def _version_number(spec):
    import re
    version = (spec or {}).get("spec_ref", {}).get("version") if isinstance(spec, dict) else None
    found = re.fullmatch(r"v?(\d{1,9})", version) if isinstance(version, str) else None
    return int(found.group(1)) if found else None


def _record_line(event_id, record, at, *, version=None, count=None, of=None):
    """One line; `at` is a datetime or the ledger's own UTC stamp (`YYYY-MM-DDTHH:MM:SSZ`), sent as ISO 8601 in UTC. `of` (a
    self-test's line only) is the number `count` is out of."""
    from datetime import datetime, timezone
    if isinstance(at, str):
        at = datetime.strptime(at, "%Y-%m-%dT%H:%M:%SZ")
    when = (at if at.tzinfo else at.replace(tzinfo=timezone.utc)).astimezone(timezone.utc).isoformat()
    return {"kind": "record", "id": f"record:{event_id}", "record": record, "at": when, "version": version, "count": count,
            **({"of": of} if of is not None else {})}


def ledger_records(store, workspace_id, principal):
    """A record line for each of the person's verified decisions on serving: Go live (the first version) or a switch (a later
    one), Stop, Start again and going back to a version. Verified exactly as `spec_approval_state` reads a decision: the ledger event,
    its finished result kept by the one producer (`record_spec_decision`) with the same event, decision and subject, and the owner
    bound in it. Anything else (an event written past the producer, an unfinished one, another owner's) makes no line. Blocking."""
    from agentogami.hosts.product import principal_binding
    from agentogami.hosts.spec_approval import DELIVER_SUBJECT
    owner = principal_binding(principal)
    lines, delivered = [], set()
    with store.writer(workspace_id):
        for event in store._events(workspace_id):
            decision = {"user_confirmed": "confirm", "user_rejected": "reject"}.get(event.get("type"))
            payload = event.get("payload") or {}
            request_id, subject = payload.get("request_id"), event.get("subject")
            if decision is None or not isinstance(request_id, str) or subject not in (DELIVER_SUBJECT, "serving"):
                continue
            kept = store.recall_result(workspace_id, request_id) or {}
            spec = kept.get("_spec")
            if (kept.get("_pending") is not False or kept.get("subject") != subject or kept.get("decision") != decision
                    or kept.get("event_id") != event.get("event_id") or not isinstance(spec, dict) or spec.get("owner") != owner
                    or spec.get("subject_ref") != payload.get("subject_ref")):
                continue
            if subject == DELIVER_SUBJECT:
                if decision != "confirm":
                    continue
                record = "switch" if delivered - {payload.get("subject_ref")} else "go_live"
                delivered.add(payload.get("subject_ref"))
            else:
                record = next((line for want_subject, want, prefix, line in _SERVING_LINES
                               if want == decision and request_id.startswith(prefix)), None)
                if record is None:
                    continue
            lines.append(_record_line(event["event_id"], record, event["at"], version=_version_number(spec)))
    return lines


def reading_records(rows):
    """A record line for each reading that read something (`blueprint_jobs` rows, the engine's ingest results): pages from a
    site, or a document, with the engine's own page count. A reading still going, failed or that read nothing makes no line."""
    lines = []
    for row in rows:
        if row.get("state") not in ("complete", "partial") or not row.get("pages_read") or row.get("created_at") is None:
            continue
        kind = "document_read" if (row.get("selection") or {}).get("kind") == "document" else "pages_read"
        lines.append(_record_line(f"read:{row['job_id']}", kind, row["created_at"], count=int(row["pages_read"])))
    return lines


def evaluation_records(rows):
    """A record line for each self-test the engine finished: `rows` are this workspace's stored reports `(evaluation_id, phase,
    report)`, the engine's own results (invariant 2). The line counts the questions that passed of all the report's questions, as
    the test report does; a report in which no question was graded gives no counts (never "0 of N passed"). A report with no
    completion stamp makes no line. Walk of 2026-12-14: the designer's "The self-test is queued... Results aren't available yet"
    stayed the last word after the test had passed; this line, after that message, says what the engine found."""
    from datetime import datetime
    lines = []
    for evaluation_id, _phase, report in rows:
        report = report if isinstance(report, dict) else {}
        try:
            at = datetime.fromisoformat(report.get("completed_at"))
        except (TypeError, ValueError):
            continue
        cases = [case for case in report.get("cases") or () if isinstance(case, dict)]
        passed = sum(case.get("result") == "passed" for case in cases)
        graded = passed + sum(case.get("result") == "failed" for case in cases)
        lines.append(_record_line(f"eval:{evaluation_id}", "self_test", at, count=passed if graded else None,
                                  of=len(cases) if graded else None))
    return lines


async def _evaluation_rows(kernel, principal, workspace_id):
    """This workspace's stored self-test reports, read as `brain._latest_evaluation` reads them (the client, tenant and workspace)."""
    from sqlalchemy import select
    from agentogami.capabilities.quality.tables import evaluation_reports as reports
    async with kernel.host.engine.connect() as conn:
        return (await conn.execute(select(reports.c.evaluation_id, reports.c.phase, reports.c.report).where(
            reports.c.client_id == principal.client_id, reports.c.tenant_id == principal.tenant_id,
            reports.c.workspace_id == workspace_id))).all()


async def _record_lines(kernel, products, principal, workspace_id):
    """Every record line of this workspace for its owner. A part that cannot be read leaves its lines out: the conversation is
    never lost for a record line."""
    import logging
    lines = []
    try:
        lines += await asyncio.to_thread(ledger_records, products.owned(principal, workspace_id), workspace_id, principal)
    except Exception:   # noqa: BLE001 - a projection: the thread shows without its lines
        logging.getLogger(__name__).warning("transcript: ledger record lines unavailable", exc_info=True)
    if getattr(kernel, "knowledge", None) is not None:
        try:
            from agentogami.hosts.brain_knowledge_cards import knowledge_indexes, own_jobs
            lines += reading_records(await own_jobs(kernel, principal, workspace_id, knowledge_indexes(kernel)))
        except Exception:   # noqa: BLE001 - as above
            logging.getLogger(__name__).warning("transcript: reading record lines unavailable", exc_info=True)
    if getattr(getattr(kernel, "host", None), "engine", None) is not None:
        try:
            lines += evaluation_records(await _evaluation_rows(kernel, principal, workspace_id))
        except Exception:   # noqa: BLE001 - as above
            logging.getLogger(__name__).warning("transcript: self-test record lines unavailable", exc_info=True)
    return lines


def _platform_events():
    """{the host's own input text: the transcript's event for it}: the autopilot's wake (RF-21), the turn after a build and
    the turn on a live agent's new raised answers."""
    from agentogami.hosts.autopilot import WAKE_INPUT
    from agentogami.hosts.improve_after_build import BUILT_INPUT, EVENT
    from agentogami.hosts import improve_on_feedback as feedback_wake
    return {WAKE_INPUT: "autopilot_wake", BUILT_INPUT: EVENT, feedback_wake.RAISED_INPUT: feedback_wake.EVENT}


async def _woken_runs(kernel, principal, rows):
    """RF-21: the runs in `rows` the host admitted for the autopilot window: origin `unclassified` in their own admission (a
    person's message is always `authenticated_human`), so text alone never makes a person's message look like an event."""
    from sqlalchemy import select
    from agentogami.kernel.policy import scope_of
    from agentogami.kernel.state import tables
    from agentogami.kernel.state.repositories import in_scope
    events_of = _platform_events()
    # only a run whose request is exactly the host's event text can be one; nothing else is read
    ids = sorted({run_id for run_id, _, message in rows if any(isinstance(part, UserPromptPart)
                                                                and isinstance(part.content, str) and part.content in events_of
                                                                for part in message.parts)})
    if not ids:
        return frozenset()
    events = tables.outbox_events
    async with kernel.host.units(scope_of(principal)) as uow:
        found = (await uow.session.execute(select(events.c.run_id, events.c.payload).where(*in_scope(events, uow.scope),
            events.c.type == "run.admitted", events.c.run_id.in_(ids)))).all()
    return frozenset(run_id for run_id, payload in found if (payload or {}).get("origin") == "unclassified")


async def _terminal_questions(kernel, principal, rows):
    """`{run_id: questions}` for the runs in `rows` that completed with the typed terminal question.

    This is the run's own recorded outcome, read and redacted as `GET /api/runs/{id}` shows it, so a card appears in
    the history exactly where the live Studio showed one: a `final_result` call of a run that ended any other way
    (a limit, a stop, a failure) is not a card the person ever saw.
    """
    from sqlalchemy import select
    from agentogami.contracts import RunStatus
    from agentogami.kernel.events.redact import redact_result
    from agentogami.kernel.policy import scope_of
    from agentogami.kernel.state import tables
    from agentogami.kernel.state.repositories import in_scope

    run_ids = {row[0] for row in rows}
    if not run_ids:
        return {}
    runs = tables.runs
    async with kernel.host.units(scope_of(principal)) as uow:
        found = (await uow.session.execute(select(runs.c.run_id, runs.c.result).where(
            *in_scope(runs, uow.scope), runs.c.run_id.in_(run_ids), runs.c.status == RunStatus.COMPLETED.value,
        ))).all()
    cards = {}
    for run_id, result in found:
        try:
            cards[run_id] = QuestionAnswer.model_validate(redact_result(result)).model_dump(mode="json")["questions"]
        except ValidationError:
            continue
    return cards


async def _credential_requests(kernel, products, principal, workspace_id, rows):
    """Project only successful owned destination receipts, never model prose.

    Canonical history proves the call/result pair; the single-writer operation
    and workspace journal independently prove that this exact request landed.
    """
    from sqlalchemy import select
    from brain.connection_destination import CARD_KEYS, asked_need
    from brain.records import _bounded_json
    from agentogami.kernel.policy import scope_of
    from agentogami.kernel.dispatch.receipt import receipt_parts
    from agentogami.kernel.state import tables
    from agentogami.kernel.state.repositories import in_scope

    run_ids = {row[0] for row in rows}
    if not run_ids:
        return {}
    operations = tables.operations
    async with kernel.host.units(scope_of(principal)) as uow:
        written = (await uow.session.execute(select(operations).where(
            *in_scope(operations, uow.scope), operations.c.run_id.in_(run_ids),
            operations.c.tool == "record_connection_need", operations.c.tool_version == "1",
            operations.c.status == "succeeded", operations.c.effect == "write_idempotent",
            operations.c.resource_key == f"brain:workspace:{workspace_id}:connections.md",
        ))).mappings().all()

    def verified():
        store = products.owned(principal, workspace_id)
        result = {}
        with store.writer(workspace_id):
            for row in written:
                try:
                    receipt, output = receipt_parts(row["receipt"])
                except (ValueError, KeyError, TypeError, AttributeError):
                    continue
                if not isinstance(receipt, dict) or receipt.get("path") != "connections.md":
                    continue
                if store._brain_note_receipt(workspace_id, row["idempotency_key"], receipt.get("request")) != receipt:
                    continue
                try:
                    if output != receipt["model_result"]:
                        continue
                    body = _bounded_json(output)
                    need = asked_need(row["args"], body.get("credential_card"))
                except (ValueError, KeyError, TypeError, AttributeError):
                    continue
                # A ready connection's card also says what comes next (`next`); a request of the designer's own does not
                extra = set(body) - CARD_KEYS
                if (need is None or body.get("status") != "credential_required" or body.get("untrusted") is not True
                        or body.get("credential_card") != need or extra - ({"next"} if need.get("catalog") else set())):
                    continue
                key = (row["run_id"], row["tool_call_id"])
                if key in result:
                    result[key] = None  # ambiguous producers grant nothing
                else:
                    result[key] = {"need": need, "output": output}
        return _with_destinations(kernel, principal, result)
    return await asyncio.to_thread(verified)


def _with_destinations(kernel, principal, requests):
    """Each API key card shows where its key is sent: the origin of the connector that names the ref now (the lookup its
    test and its storing use), as the card's `destination`. The host adds it; the model's request never carries one. Blocking."""
    from agentogami.hosts import http_recipes
    root = getattr(getattr(kernel, "client", None), "root", None)
    shown = {}
    for request in requests.values():
        need = (request or {}).get("need") or {}
        if need.get("kind") != "http" or need.get("destination") is not None:
            continue
        ref = need["ref"]
        if ref not in shown:
            try:   # A connector's, an MCP server's or a custom tool's (`http_recipes.card_destination`)
                shown[ref] = http_recipes.card_destination(root, principal, ref)
            except ValueError:
                shown[ref] = None
        if shown[ref] is not None:
            request["card"] = {**need, "destination": shown[ref]}
    return requests


async def _mark_withdrawn(kernel, products, principal, workspace_id, messages):
    """Each card of a key the draft no longer uses (hosts/withdrawn_cards.py) carries `withdrawn: true`, so Studio shows it
    as no longer part of the agent instead of asking for the key. Derived on each read: a connector that comes back clears it."""
    from agentogami.hosts.brain_designer_facts import needs_use
    cards = [part for message in messages for part in message.get("parts", ()) if part.get("kind") == "credential_request"]
    needs = {part["need"]["ref"]: part["need"] for part in cards}   # the latest canonical request, as the Review card reads it
    withdrawn = (await needs_use(kernel, products, principal, workspace_id, needs)).withdrawn
    for part in cards:
        if part["need"]["ref"] in withdrawn:
            part["withdrawn"] = True


async def _build_cards(kernel, principal, workspace_id, rows):
    """P59: `{(run_id, tool_call_id): card}` for each `brain.build_agent` call of `rows` whose build card was decided: approved
    (given, consumed or not yet) or declined (denied). A card still pending is not history (the live card shows it), a build
    under a session grant has no card, and a call whose key matches more than one operation shows nothing.

    The card is the operation's own description, the text the card showed (a pending card is re-prepared in place, a decided
    one never is), and the approval is the decision. Operations: the `build_approval.py` query (the build tool, its version
    and resource, the approval it carries), with the status left open because a declined card's operation is rejected.
    """
    from sqlalchemy import select
    from agentogami.kernel.policy import scope_of
    from agentogami.kernel.state import tables
    from agentogami.kernel.state.repositories import in_scope

    run_ids = {row[0] for row in rows}
    if not run_ids:
        return {}
    ops, approvals = tables.operations, tables.approvals
    async with kernel.host.units(scope_of(principal)) as uow:
        calls = (await uow.session.execute(select(ops).where(*in_scope(ops, uow.scope), ops.c.run_id.in_(run_ids),
            ops.c.tool == BUILD_TOOL, ops.c.tool_version == "1", ops.c.resource_key == f"brain:workspace:{workspace_id}",
            ops.c.approval_id.is_not(None), ops.c.grant_id.is_(None)))).mappings().all()
        decided = {}
        if calls:
            ids = list({call["approval_id"] for call in calls})
            decided = {row["approval_id"]: row for row in (await uow.session.execute(select(approvals).where(
                *in_scope(approvals, uow.scope), approvals.c.approval_id.in_(ids)))).mappings().all()}
    found = {}
    for call in calls:
        found.setdefault((call["run_id"], call["tool_call_id"]), []).append(_build_record(call, decided.get(call["approval_id"])))
    return {key: records[0] for key, records in found.items() if len(records) == 1 and records[0] is not None}


def _build_record(call, approval):
    """The history record of one decided build card, or None when `approval` is not the decision on this call's card."""
    if approval is None or approval["op_id"] != call["op_id"] or approval["decided_at"] is None:
        return None
    if approval["status"] == ApprovalStatus.DENIED.value:
        decision = "declined"
    elif approval["status"] in (ApprovalStatus.APPROVED.value, ApprovalStatus.CONSUMED.value):
        decision = "approved"
    else:
        return None
    try:
        described = json.loads(call["description"])
    except (TypeError, ValueError):
        described = None
    card = described.get("card") if isinstance(described, dict) else None
    card = card if isinstance(card, dict) else {}
    return {"decision": decision, "purpose": _text(card.get("purpose")),
        "knowledge_sources": _names(card.get("knowledge_sources")), "connections": _names(card.get("connections")),
        "per_run_cap": _shown_amount(card.get("per_run_budget")),
        # not the self-test's ceiling: the live card folds it into its self-test details beside what a test usually costs, so it is
        # never read as the price; the record has no such details (walk of 2026-12-14: "Self-test spending limit USD 34.11")
        # the day's limit the card showed; absent when it showed none (a card made before it, or a spec without one)
        **({"per_day_cap": per_day} if (per_day := _shown_amount(card.get("per_day_budget"))) else {}),
        "decided_at": approval["decided_at"].isoformat()}   # no `decided_by` on either wire (round-10 review)


# Round-10 review (P59): what the operator's transcript shows of a decided card: the decision and its time, and the card facts
# the admin projection already shows elsewhere (hosts/admin_projection.py `_ADMIN_DOCUMENTS`: needs/user-needs.md is the
# purpose, resources/knowledge-manifest.md the knowledge sources, connections.md the connection names). Not the spend caps.
_ADMIN_BUILD_FIELDS = ("decision", "purpose", "knowledge_sources", "connections", "decided_at")


def _text(value):
    text = value.strip() if isinstance(value, str) else ""
    return text or None


def _names(value):
    return [item for item in value if isinstance(item, str)] if isinstance(value, list) else []


def _shown_amount(value):
    return _text(value.get("display")) if isinstance(value, dict) else None


def workspace_transcripts_router(kernel, products, authenticator):
    from agentogami.hosts.api import bearer

    actor = Annotated[Principal, Depends(bearer(authenticator))]
    router = APIRouter(prefix="/api")

    @router.get("/workspaces/{workspace_id}/brain/runs/{run_id}", response_model=WorkspaceRunResult,
                response_model_exclude_unset=True)
    async def brain_result(workspace_id: str, run_id: str, principal: actor):
        await asyncio.to_thread(products.owned, principal, workspace_id)
        await require_brain_run(kernel.host.units, principal, workspace_id, run_id)
        return await workspace_run_result(kernel, principal, workspace_id, run_id)

    @router.get("/workspaces/{workspace_id}/brain/transcript", response_model=BrainTranscript)
    async def transcript(workspace_id: str, principal: actor):
        await asyncio.to_thread(products.owned, principal, workspace_id)
        session_id, latest_run_id, rows = await read_workspace_transcript(kernel.host.units, principal, workspace_id)
        requests = await _credential_requests(kernel, products, principal, workspace_id, rows)
        questions = await _terminal_questions(kernel, principal, rows)
        builds = await _build_cards(kernel, principal, workspace_id, rows)
        woken = await _woken_runs(kernel, principal, rows)
        records = await _record_lines(kernel, products, principal, workspace_id) if session_id is not None else []
        messages = _wire_transcript(rows, requests, questions, builds, woken, records)
        await _mark_withdrawn(kernel, products, principal, workspace_id, messages)
        return BrainTranscript(session_id=session_id, latest_run_id=latest_run_id, messages=messages)

    @router.get("/admin/workspaces/{workspace_id}/transcripts/brain")
    async def admin_transcript(workspace_id: str, principal: actor):
        def owner():
            store = products.operator_owned(principal, workspace_id)
            return store.status(workspace_id)["principal"]["subject_id"]
        subject_id = await asyncio.to_thread(owner)
        session_id, _latest_run_id, rows = await read_workspace_transcript(kernel.host.units, principal, workspace_id, subject_id=subject_id)
        # Compatibility: resident means an in-memory agent; false renders "durable only".
        questions = await _terminal_questions(kernel, principal, rows)
        builds = {key: {field: card[field] for field in _ADMIN_BUILD_FIELDS}
                  for key, card in (await _build_cards(kernel, principal, workspace_id, rows)).items()}
        return {"subject_id": subject_id, "resident": False, "session_id": session_id,
                "messages": _wire_transcript(rows, None, questions, builds, person=False)}

    return router
