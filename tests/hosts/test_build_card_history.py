"""P59: a decided build card stays in the design history as a read-only `build` part, beside its call.

The approved and the declined card of a `brain.build_agent` call are read from the operation the call admitted and its
approval (`workspace_transcripts._build_cards`). The projection itself (`_wire_transcript` given those cards) is pure, and
is pinned below: each card follows its own call, in order, once; a call with no decided card (a pending one, a session
grant, another run's card) has none; the build tool's payload stays withheld like every other tool payload. The Postgres
test at the end drives the real flows (approve, deny, pending) through the transcript route.
"""
import json
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic_ai.messages import ModelRequest, ModelResponse, ToolCallPart, ToolReturnPart, UserPromptPart

from agentogami.contracts import Principal, PrincipalKind
from agentogami.hosts import workspace_transcripts
from agentogami.hosts.workspace_transcripts import _build_record, _wire_transcript
from agentogami.testing.census.models import CensusTransport, Text, ToolCall
from agentogami.testing.db import run_async
from clients.brain.test_asgi_brain import brain_api_db, brain_client, _headers, _who  # noqa: F401
from test_api import api_db, no_network  # noqa: F401
from test_brain_mounting_union import _serve, _turn
from test_quality_native import approve_card, configured

BUILD = "brain.build_agent"
CANARY = "build-payload-canary-59a"
ARGS = {"workspace_id": "ws_123456789abc", "spec_hash": "sha256:" + "a" * 64}
APPROVED = {"decision": "approved", "purpose": "Answer shop questions", "knowledge_sources": ["Menu"], "connections": ["Shopify"],
            "per_run_cap": "USD 0.50", "decided_at": "2026-10-19T10:00:00+00:00"}
DECLINED = {**APPROVED, "decision": "declined", "purpose": "Answer every question", "knowledge_sources": [],
            "decided_at": "2026-10-19T11:00:00+00:00"}
ROWS = [("run_a", 0, ModelRequest(parts=[UserPromptPart(content="Build the shop bot")])),
        ("run_a", 1, ModelResponse(parts=[ToolCallPart(tool_name=BUILD, args=ARGS, tool_call_id="b1")])),
        ("run_a", 2, ModelRequest(parts=[ToolReturnPart(tool_name=BUILD, content=CANARY, tool_call_id="b1")])),
        ("run_b", 0, ModelRequest(parts=[UserPromptPart(content="Build it again, shorter")])),
        ("run_b", 1, ModelResponse(parts=[ToolCallPart(tool_name=BUILD, args=ARGS, tool_call_id="b2")])),
        ("run_b", 2, ModelRequest(parts=[ToolReturnPart(tool_name=BUILD, content="refused", tool_call_id="b2")])),
        ("run_c", 0, ModelRequest(parts=[UserPromptPart(content="And once more")])),
        # pending: its card is the live one that the client decides, not history
        ("run_c", 1, ModelResponse(parts=[ToolCallPart(tool_name=BUILD, args=ARGS, tool_call_id="b3")]))]
CARDS = {("run_a", "b1"): APPROVED, ("run_b", "b2"): DECLINED}


def builds(transcript):
    return [(message["role"], part) for message in transcript for part in message["parts"] if part["kind"] == "build"]


def test_approved_and_declined_cards_appear_in_order_beside_their_calls_and_a_pending_call_has_none():
    transcript = _wire_transcript(ROWS, None, None, CARDS)
    shown = builds(transcript)
    assert [part["decision"] for _role, part in shown] == ["approved", "declined"]
    assert [part["id"] for _role, part in shown] == ["run_a:1:0:build", "run_b:1:0:build"]
    assert all(role == "assistant" for role, _part in shown), "the card is the designer's record, never the client's"
    # Each card sits right after its own call; the pending call is a withheld tool part with nothing after it.
    flat = [(part["kind"], part.get("id")) for message in transcript for part in message["parts"]]
    assert flat[flat.index(("tool", "run_a:1:0")) + 1] == ("build", "run_a:1:0:build")
    assert flat[flat.index(("tool", "run_c:1:0")) + 1:] == [], "a pending call shows no card"
    assert shown[0][1]["purpose"] == "Answer shop questions" and shown[0][1]["per_run_cap"] == "USD 0.50"
    assert shown[1][1]["decided_at"] == "2026-10-19T11:00:00+00:00"
    # The build tool's payload is withheld like every tool payload, and the card carries none of it.
    tools = [part for message in transcript for part in message["parts"] if part["kind"] == "tool"]
    assert [part["name"] for part in tools] == [BUILD, BUILD, BUILD]
    for part in tools:
        assert part["args"] == {} and part["output"] is None and part["admin_withheld"]["never_reveal"] is True
    assert CANARY not in json.dumps(transcript) and "spec_hash" not in json.dumps([part for _r, part in shown])


def test_a_card_is_shown_once_even_when_its_call_is_repeated_and_other_runs_or_no_cards_show_none():
    repeated = [("run_a", 0, ModelResponse(parts=[ToolCallPart(tool_name=BUILD, args=ARGS, tool_call_id="b1"),
                                                  ToolCallPart(tool_name=BUILD, args=ARGS, tool_call_id="b1")]))]
    assert len(builds(_wire_transcript(repeated, None, None, {("run_a", "b1"): APPROVED}))) == 1
    assert builds(_wire_transcript(ROWS)) == [] and builds(_wire_transcript(ROWS, None, None, {})) == []
    # a card is keyed by its run and its call: another run's card with the same call id shows nowhere
    assert builds(_wire_transcript(ROWS, None, None, {("run_z", "b1"): APPROVED})) == []


def _decided(status="approved"):
    """The record of one decided card, from the operation and approval rows `_build_cards` reads."""
    card = {"purpose": "Answer shop questions", "knowledge_sources": ["Menu"], "connections": ["Shopify"],
            "per_run_budget": {"display": "USD 0.50"}, "self_test_cap": {"display": "USD 1.00"}}
    return _build_record({"op_id": "op-1", "description": json.dumps({"card": card})}, {
        "op_id": "op-1", "status": status, "decided_by": "owner-1",
        "decided_at": datetime(2026, 10, 19, 10, tzinfo=timezone.utc)})


def test_a_decided_card_does_not_say_who_decided_it():
    """Round-10 review (P59): `decided_by` was on the client's wire (the client knows who clicked) and on the operator's."""
    assert _decided() == {**APPROVED, "decision": "approved"} and "decided_by" not in _decided("denied")
    assert _decided("denied")["decision"] == "declined" and _decided("pending") is None


def _routes(monkeypatch, scopes):
    """The transcript routes over fake reads: the rows and two decided cards, nothing else (no database)."""
    async def rows(units, principal, workspace_id, subject_id=None):
        return "brain:ws_123456789abc", "run_c", ROWS

    async def nothing(*args, **kwargs):
        return {}

    async def cards(*args, **kwargs):
        return {("run_a", "b1"): _decided("approved"), ("run_b", "b2"): _decided("denied")}
    for name, fake in (("read_workspace_transcript", rows), ("_credential_requests", nothing),
                       ("_terminal_questions", nothing), ("_build_cards", cards)):
        monkeypatch.setattr(workspace_transcripts, name, fake)
    principal = Principal(client_id="c", tenant_id="c", subject_id="u1", kind=PrincipalKind.USER, scopes=scopes)
    store = SimpleNamespace(status=lambda workspace_id: {"principal": {"subject_id": "owner-1"}})
    products = SimpleNamespace(owned=lambda who, workspace_id: store, operator_owned=lambda who, workspace_id: store)
    authenticator = SimpleNamespace(authenticate=lambda request, allow_query_token=False: principal)
    app = FastAPI()
    app.include_router(workspace_transcripts.workspace_transcripts_router(
        SimpleNamespace(host=SimpleNamespace(units=None)), products, authenticator))
    return TestClient(app)


def test_the_client_route_shows_the_card_without_who_decided_and_the_operator_route_only_what_the_admin_view_shows(monkeypatch):
    """Round-10 review (P59): the operator's transcript carries the decision and its time, and the facts the admin projection
    already shows elsewhere (the purpose, the knowledge sources, the connections: admin_projection `_ADMIN_DOCUMENTS`). Neither
    wire has `decided_by`; the spend caps are the client's card to read."""
    client = _routes(monkeypatch, ())
    mine = (client.get("/api/workspaces/ws_123456789abc/brain/transcript")).json()
    [first, second] = [part for message in mine["messages"] for part in message["parts"] if part["kind"] == "build"]
    assert first == {"kind": "build", "id": "run_a:1:0:build", **{**APPROVED, "decision": "approved"}}
    assert second["decision"] == "declined" and "decided_by" not in second and second["per_run_cap"] == "USD 0.50"
    operator = _routes(monkeypatch, ("operator",))
    theirs = operator.get("/api/admin/workspaces/ws_123456789abc/transcripts/brain").json()
    [first, second] = [part for message in theirs["messages"] for part in message["parts"] if part["kind"] == "build"]
    assert first == {"kind": "build", "id": "run_a:1:0:build", "decision": "approved", "purpose": "Answer shop questions",
                     "knowledge_sources": ["Menu"], "connections": ["Shopify"], "decided_at": "2026-10-19T10:00:00+00:00"}
    assert second["decision"] == "declined" and set(second) == set(first)
    assert "owner-1" not in json.dumps([first, second]) and "USD" not in json.dumps([first, second])


def _purpose(products, wid, text="Answer the shop's customers about hours and delivery"):
    products.store().write_file(wid, "needs/user-needs.md", f"{text}\n", authority="brain")


def _design(text):
    """A design of its own, so each build is a new build (a rebuild of the same design is a no-op): its saved text and hash."""
    import hashlib
    return json.dumps({"v": 1, "toggles": {}, "system_prompt": text, "dials": {"max_cost_usd": 0.5}})


def _build(wid, content):
    import hashlib
    return ToolCall(BUILD, {"workspace_id": wid, "spec_hash": "sha256:" + hashlib.sha256(content.encode()).hexdigest()})


async def _decide(api, kernel, run, decision, name):
    """The client's click on the one card `run` waits on: `approve` or `deny`, then the run resumes."""
    pending = [item for item in (await api.get("/api/approvals", headers=_headers())).json() if item["run_id"] == run]
    assert len(pending) == 1, (name, pending)
    decided = await api.post(f"/api/approvals/{pending[0]['approval_id']}", headers=_headers(),
                             json={"decision": decision, "revision": pending[0]["revision"]})
    assert decided.status_code == 200, decided.text
    [lease] = await kernel.runtime.claim("build-card-" + name, 1)
    await kernel.runtime.execute(lease)


@pytest.mark.postgres
def test_the_approved_and_the_declined_build_cards_are_in_the_history_and_a_pending_one_appears_once_decided(
        brain_api_db, brain_client, tmp_path):
    """The real flows: one build approved, one declined, one left pending. The history shows the two decided cards in
    order and not the pending one; once that one is approved it appears once, after the other two."""
    settings, client, products = configured(brain_api_db, tmp_path, brain_client)
    wid = products.create(_who(settings.client_id))
    _purpose(products, wid)
    designs = [_design("Answer the supplied case."), _design("Answer briefly."), _design("Answer in one sentence.")]
    model = CensusTransport("anthropic", [_build(wid, designs[0]), Text("Built."), _build(wid, designs[1]), Text("Not built."),
                                          _build(wid, designs[2]), Text("Built too.")])

    async def scenario():
        async with _serve(settings, client, products, model) as (api, kernel):
            mode = await api.put(f"/api/workspaces/{wid}/sessions/brain:{wid}/mode", headers=_headers(),
                                 json={"selected_mode": "work"})
            assert mode.status_code == 200, mode.text
            chosen = await api.put(f"/api/workspaces/{wid}/composition/profile", headers=_headers(),
                                   json={"profile": "act", "expected_revision": 0})
            assert chosen.status_code == 200, chosen.text
            products.store().write_file(wid, "design/proposed-spec.json", designs[0], authority="brain")
            approved = await _turn(api, kernel, wid, "build-approved")
            await approve_card(api, kernel, approved, "build-approved")
            products.store().write_file(wid, "design/proposed-spec.json", designs[1], authority="brain")
            declined = await _turn(api, kernel, wid, "build-declined")
            await _decide(api, kernel, declined, "deny", "build-declined")
            products.store().write_file(wid, "design/proposed-spec.json", designs[2], authority="brain")
            pending = await _turn(api, kernel, wid, "build-pending")

            transcript = (await api.get(f"/api/workspaces/{wid}/brain/transcript", headers=_headers())).json()
            shown = [part for message in transcript["messages"] for part in message["parts"] if part["kind"] == "build"]
            assert [part["decision"] for part in shown] == ["approved", "declined"], "a pending card is not history"
            assert [part["id"].split(":")[0] for part in shown] == [approved, declined]
            assert shown[0]["purpose"] == "Answer the shop's customers about hours and delivery"
            assert shown[0]["decided_at"] and "decided_by" not in shown[0], "the client knows who decided; the wire does not say"
            assert all("spec_hash" not in part and "args" not in part for part in shown)

            await approve_card(api, kernel, pending, "build-pending")
            again = (await api.get(f"/api/workspaces/{wid}/brain/transcript", headers=_headers())).json()
            shown = [part for message in again["messages"] for part in message["parts"] if part["kind"] == "build"]
            assert [part["decision"] for part in shown] == ["approved", "declined", "approved"]
            assert [part["id"].split(":")[0] for part in shown] == [approved, declined, pending]

    run_async(scenario())


def test_a_decided_card_keeps_the_daily_spending_limit_it_showed_so_settings_can_name_it():
    """Final pass (row B11): the daily limit on the build card was shown nowhere after the click. The record carries it, as the card's own
    display text (additive: a record without one has none)."""
    with_day = {"purpose": "x", "per_run_budget": {"display": "USD 0.50"}, "per_day_budget": {"display": "USD 5.00"}}
    shown = _build_record({"op_id": "op-1", "description": json.dumps({"card": with_day})}, {
        "op_id": "op-1", "status": "approved", "decided_by": "o", "decided_at": datetime(2026, 10, 19, 10, tzinfo=timezone.utc)})
    assert shown["per_day_cap"] == "USD 5.00"
    card = {"purpose": "x", "per_run_budget": {"display": "USD 0.50"}}
    older = _build_record({"op_id": "op-1", "description": json.dumps({"card": card})}, {
        "op_id": "op-1", "status": "approved", "decided_by": "o", "decided_at": datetime(2026, 10, 19, 10, tzinfo=timezone.utc)})
    assert "per_day_cap" not in older


def test_a_decided_card_does_not_show_the_self_test_ceiling_bare_beside_the_agents_limits():
    """Walk of 2026-12-14: the decided card showed "Self-test spending limit USD 34.11" under the per-answer and daily limits, to a
    client whose account is in credits. The live card keeps that ceiling folded in its self-test details, beside what a test usually
    costs, so it is never read as the price; the record has no such details, so it leaves the ceiling out. The limits the client set
    for the agent stay."""
    card = {"purpose": "x", "per_run_budget": {"display": "USD 0.80"}, "per_day_budget": {"display": "USD 5.00"},
            "self_test_cap": {"amount": 34_110_000, "currency": "USD", "display": "USD 34.11"}}
    shown = _build_record({"op_id": "op-1", "description": json.dumps({"card": card})}, {
        "op_id": "op-1", "status": "approved", "decided_by": "o", "decided_at": datetime(2026, 10, 19, 10, tzinfo=timezone.utc)})
    assert "self_test_cap" not in shown and "34.11" not in json.dumps(shown)
    assert (shown["per_run_cap"], shown["per_day_cap"]) == ("USD 0.80", "USD 5.00")
