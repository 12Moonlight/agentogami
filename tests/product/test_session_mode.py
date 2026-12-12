"""05.30 backend foundation: selected mode is product state, never a run."""

import asyncio
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import text

pytestmark = pytest.mark.usefixtures("studio_on_a_non_brain_client")  # A1-01: Studio's product layer on a client that is not the brain


_HOST_TESTS = str(Path(__file__).resolve().parents[1] / "hosts")
if _HOST_TESTS not in sys.path:
    sys.path.insert(0, _HOST_TESTS)

from test_api import ALICE, BOB, CAROL, api_client, api_db, no_network, on_the_host, serving  # noqa: E402,F401
from wiring_harness import settings_for  # noqa: E402

from agentogami.hosts.api import create_app  # noqa: E402
from brain.ext.workspace import AuthorityError, WorkspaceError, WorkspaceStore  # noqa: E402
from agentogami.hosts.auth import Authenticator, authenticator_for  # noqa: E402
from agentogami.hosts.product import ProductServices  # noqa: E402
from agentogami.testing.census.models import CensusTransport  # noqa: E402

import httpx  # noqa: E402


@pytest.mark.postgres
@pytest.mark.parametrize("namespace,initial", [("brain", "work"), ("agent", "work")])   # a built agent's try-out starts in Work, as its live chats run
def test_toggle_alone_starts_no_run(api_db, tmp_path: Path, namespace, initial) -> None:
    """T05.30a: toggle and a fresh app/store reload cannot admit any work."""
    root = api_client(tmp_path)
    census = CensusTransport("anthropic", [])

    async def scenario() -> None:
        async with serving(settings_for(api_db, tmp_path, root), root, model=census) as api:
            created = await api.client.post("/api/workspaces", json={}, headers=ALICE)
            assert created.status_code == 201, created.text
            ws_id = created.json()["workspace_id"]
            session_id = f"{namespace}:{ws_id}"
            endpoint = f"/api/workspaces/{ws_id}/sessions/{session_id}/mode"
            default = await api.client.get(endpoint, headers=ALICE)
            assert default.status_code == 200, default.text
            assert default.json() == {
                "session_id": session_id, "selected_mode": initial, "updated_at": None,
            }
            assert not list((root / "workspaces").rglob("session-modes")), "a default read must create nothing"
            for mode in ("chat", "work", "chat"):
                selected = await api.client.put(endpoint, json={"selected_mode": mode}, headers=ALICE)
                assert selected.status_code == 200, selected.text
                assert selected.json()["selected_mode"] == mode
                assert selected.json()["updated_at"]
            # A new service/store instance proves persistence across a host reload.
            old = api.client
            products = ProductServices(root / "workspaces")
            app = create_app(api.kernel, await authenticator_for(api.kernel), products=products)
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=old.base_url) as reloaded:
                assert (await reloaded.get(endpoint, headers=ALICE)).json() == selected.json()
            async with api.host.engine.connect() as connection:
                for table in ("runs", "run_requests", "reservations", "operations", "messages"):
                    assert (await connection.execute(text(f"SELECT count(*) FROM {table}"))).scalar_one() == 0, table
            assert census.requests == [], "a toggle must make no model request"
            if namespace == "agent":
                for foreign in (BOB, CAROL):
                    assert (await api.client.get(endpoint, headers=foreign)).status_code == 404
                    assert (await api.client.put(endpoint, json={"selected_mode": "work"}, headers=foreign)).status_code == 404
                other = (await api.client.post("/api/workspaces", json={}, headers=ALICE)).json()["workspace_id"]
                for invalid in (f"agent:{other}", "agent:ws_000000000000", f"agent:{ws_id}:extra", f"agentx:{ws_id}"):
                    invalid_path = f"/api/workspaces/{ws_id}/sessions/{invalid}/mode"
                    assert (await api.client.get(invalid_path, headers=ALICE)).status_code == 404
                    assert (await api.client.put(invalid_path, json={"selected_mode": "work"}, headers=ALICE)).status_code == 404

    on_the_host(root, scenario())


@pytest.mark.postgres
@pytest.mark.parametrize("explicit,stored,expected", [
    (None, "chat", "chat"), ("chat", "work", "chat"), ("work", "chat", "work"),
])
def test_session_mode_native_start_snapshots_selection_only_when_mode_is_omitted(
    api_db, tmp_path, explicit, stored, expected,
):
    """05.30: owned brain selection is the default, never an override of explicit Chat."""
    root = api_client(tmp_path)

    async def scenario():
        async with serving(settings_for(api_db, tmp_path, root), root) as api:
            ws_id = (await api.client.post("/api/workspaces", json={}, headers=ALICE)).json()["workspace_id"]
            session = f"brain:{ws_id}"
            endpoint = f"/api/workspaces/{ws_id}/sessions/{session}/mode"
            assert (await api.client.put(endpoint, json={"selected_mode": stored}, headers=ALICE)).status_code == 200
            payload = {"input": "hello", "request_key": "snapshot-on-start"}
            if explicit is not None:
                payload["mode"] = explicit
            response = await api.client.post(f"/api/sessions/{session}/runs", json=payload, headers=ALICE)
            assert response.status_code == 202, response.text
            run_id = response.json()["run_id"]
            async with api.host.engine.connect() as connection:
                before = dict((await connection.execute(text("SELECT * FROM runs WHERE run_id=:r"),
                                                       {"r": run_id})).mappings().one())
            assert before["mode"] == expected
            changed = "work" if expected == "chat" else "chat"
            assert (await api.client.put(endpoint, json={"selected_mode": changed}, headers=ALICE)).status_code == 200
            async with api.host.engine.connect() as connection:
                after = dict((await connection.execute(text("SELECT * FROM runs WHERE run_id=:r"),
                                                      {"r": run_id})).mappings().one())
            assert after == before, "selection must never change an admitted run or its scope"
            refused = await api.client.post(f"/api/sessions/{session}/runs", json={**payload, "mode": "execute"}, headers=ALICE)
            assert refused.status_code == 422
            foreign = await api.client.post(f"/api/sessions/{session}/runs", json=payload, headers=BOB)
            assert foreign.status_code == 404

    on_the_host(root, scenario())


@pytest.mark.postgres
@pytest.mark.parametrize("initial", ["chat", "work"])
def test_selected_mode_retry_reuses_admitted_mode_and_preserves_full_body_conflicts(api_db, tmp_path, initial):
    root = api_client(tmp_path)

    async def scenario():
        async with serving(settings_for(api_db, tmp_path, root), root) as api:
            ws_id = (await api.client.post("/api/workspaces", json={}, headers=ALICE)).json()["workspace_id"]
            session = f"brain:{ws_id}"
            mode_path = f"/api/workspaces/{ws_id}/sessions/{session}/mode"
            start_path = f"/api/sessions/{session}/runs"
            assert (await api.client.put(mode_path, json={"selected_mode": initial}, headers=ALICE)).status_code == 200
            payload = {"input": "same user turn", "request_key": "selected-retry"}
            first = await api.client.post(start_path, json=payload, headers=ALICE)
            assert first.status_code == 202, first.text
            run_id = first.json()["run_id"]
            async with api.host.engine.connect() as conn:
                before = dict((await conn.execute(text("SELECT * FROM runs WHERE run_id=:r"), {"r": run_id})).mappings().one())
                request_before = dict((await conn.execute(text("SELECT * FROM run_requests WHERE run_id=:r"), {"r": run_id})).mappings().one())
            changed = "work" if initial == "chat" else "chat"
            assert (await api.client.put(mode_path, json={"selected_mode": changed}, headers=ALICE)).status_code == 200
            replay = await api.client.post(start_path, json=payload, headers=ALICE)
            assert replay.status_code == 202, replay.text
            assert replay.json() == first.json()
            for fields in ({"input": "different turn"}, {"supersede": True},
                           {"attachment_refs": ["a" * 32]}, {"mode": changed}):
                refused = await api.client.post(start_path, json={**payload, **fields}, headers=ALICE)
                assert refused.status_code == 409 and refused.json()["kind"] == "request_key_reused", refused.text
            sibling = (await api.client.post("/api/workspaces", json={}, headers=ALICE)).json()["workspace_id"]
            refused = await api.client.post(f"/api/sessions/brain:{sibling}/runs", json=payload, headers=ALICE)
            assert refused.status_code == 409 and refused.json()["kind"] == "request_key_reused", refused.text
            for foreign in (BOB, CAROL):
                assert (await api.client.post(start_path, json=payload, headers=foreign)).status_code == 404
            async with api.host.engine.connect() as conn:
                after = dict((await conn.execute(text("SELECT * FROM runs WHERE run_id=:r"), {"r": run_id})).mappings().one())
                request_after = dict((await conn.execute(text("SELECT * FROM run_requests WHERE run_id=:r"), {"r": run_id})).mappings().one())
                own = {"c": api.kernel.spec_ref.client_id}
                assert (await conn.execute(text("SELECT count(*) FROM run_requests WHERE client_id=:c"), own)).scalar_one() == 1
                assert (await conn.execute(text("SELECT count(*) FROM runs WHERE client_id=:c"), own)).scalar_one() == 1
            assert after == before and after["mode"] == initial
            assert request_after == request_before, "replay never rewrites the original fingerprint"

    on_the_host(root, scenario())


@pytest.mark.postgres
def test_selected_mode_concurrent_retry_uses_winning_reservation_mode(api_db, tmp_path, monkeypatch):
    from agentogami.kernel.runtime import Runtime
    root = api_client(tmp_path)

    async def scenario():
        async with serving(settings_for(api_db, tmp_path, root), root) as api:
            ws_id = (await api.client.post("/api/workspaces", json={}, headers=ALICE)).json()["workspace_id"]
            session = f"brain:{ws_id}"
            mode_path = f"/api/workspaces/{ws_id}/sessions/{session}/mode"
            start_path = f"/api/sessions/{session}/runs"
            assert (await api.client.put(mode_path, json={"selected_mode": "chat"}, headers=ALICE)).status_code == 200
            payload = {"input": "concurrent user turn", "request_key": "selected-concurrent"}
            reserved, retrying, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
            original = Runtime._reserve
            entries = 0
            async def held(runtime, uow, request, run_id, **kwargs):
                nonlocal entries
                if request.request_key != payload["request_key"]:
                    return await original(runtime, uow, request, run_id, **kwargs)
                entries += 1
                ordinal = entries
                if ordinal == 2:
                    retrying.set()
                result = await original(runtime, uow, request, run_id, **kwargs)
                if ordinal == 1:
                    assert result is None
                    reserved.set()
                    await release.wait()
                return result
            monkeypatch.setattr(Runtime, "_reserve", held)
            first = asyncio.create_task(api.client.post(start_path, json=payload, headers=ALICE))
            jobs = [first]
            try:
                await asyncio.wait_for(reserved.wait(), 15)
                assert (await api.client.put(mode_path, json={"selected_mode": "work"}, headers=ALICE)).status_code == 200
                second = asyncio.create_task(api.client.post(start_path, json=payload, headers=ALICE))
                jobs.append(second)
                # D263/D272 (70222047): admission for a workspace session holds the workspace binding guard, so the
                # second request waits behind the first and cannot reach `_reserve` while the first is in flight.
                # It then replays the winning reservation, which is what the final assertions prove.
                await asyncio.sleep(1)
                assert entries == 1 and not retrying.is_set(), "second admission overtook the binding guard"
                assert not first.done() and not second.done()
                release.set()
                responses = await asyncio.wait_for(asyncio.gather(*jobs), 15)
                assert [response.status_code for response in responses] == [202, 202], [response.text for response in responses]
                assert responses[0].json() == responses[1].json()
                assert entries == 2, "the retry replayed through _reserve"
                async with api.host.engine.connect() as conn:
                    own = {"c": api.kernel.spec_ref.client_id}
                    [run] = (await conn.execute(text("SELECT * FROM runs WHERE client_id=:c"), own)).mappings().all()
                    [request] = (await conn.execute(text("SELECT * FROM run_requests WHERE client_id=:c"), own)).mappings().all()
                assert run["mode"] == "chat" and run["run_id"] == request["run_id"] == responses[0].json()["run_id"]
            finally:
                release.set()
                await asyncio.gather(*jobs, return_exceptions=True)

    on_the_host(root, scenario())


@pytest.mark.parametrize("alias", ["directory", "directory-case", "directory-double-dot", "filename"])
def test_session_mode_trailing_dot_aliases_cannot_bypass_windows_path_authority(tmp_path, monkeypatch, alias):
    """Missing Windows components must not become a reserved path after mkdir."""
    store = WorkspaceStore(tmp_path)
    ws_id = store.create("owner")
    session_id = f"brain:{ws_id}"
    digest = hashlib.sha256(session_id.encode("utf-8")).hexdigest()[:32]
    component = {"directory": "session-modes.", "directory-case": "SESSION-MODES.",
                 "directory-double-dot": "session-modes..", "filename": "session-modes"}[alias]
    filename = digest + "." if alias == "filename" else digest
    relative = f"{component}/{filename}"
    workspace = store._find(ws_id)
    assert not (workspace / "session-modes").exists()
    content = json.dumps({"session_id": session_id, "selected_mode": "chat", "updated_at": "2026-10-14T00:00:00Z"})
    if os.name == "nt":
        resolutions = []
        real_resolve = Path.resolve

        def record_resolution(path, *args, **kwargs):
            resolutions.append(path)
            return real_resolve(path, *args, **kwargs)

        with monkeypatch.context() as observed:
            observed.setattr(Path, "resolve", record_resolution)
            with pytest.raises(WorkspaceError, match="trailing-dot"):
                store.write_file(ws_id, relative, content, "brain")
        assert resolutions == [], "reject ambiguous Windows spelling before filesystem resolution"
        assert not (workspace / "session-modes").exists()
        assert not (workspace / component).exists()
    elif alias == "filename":
        # POSIX does not normalize the spelling, but the reserved directory
        # still denies a generic brain write through the existing authority map.
        with pytest.raises(AuthorityError):
            store.write_file(ws_id, relative, content, "brain")
    else:
        # A trailing dot is a distinct, legal narrative component on POSIX.
        store.write_file(ws_id, relative, content, "brain")
        assert store.read_file(ws_id, relative) == content
        assert not (workspace / "session-modes").exists()
    selected = store.set_session_mode(ws_id, session_id, "chat")
    assert store.session_mode(ws_id, session_id) == selected


@pytest.mark.postgres
def test_session_mode_refuses_unowned_and_unassociated_sessions_before_io(api_db, tmp_path, monkeypatch):
    """Ownership and the canonical brain binding precede body and mode-file I/O."""
    root = api_client(tmp_path)

    async def scenario():
        async with serving(settings_for(api_db, tmp_path, root), root) as api:
            own = (await api.client.post("/api/workspaces", json={}, headers=ALICE)).json()["workspace_id"]
            other = (await api.client.post("/api/workspaces", json={}, headers=BOB)).json()["workspace_id"]
            sibling = (await api.client.post("/api/workspaces", json={}, headers=ALICE)).json()["workspace_id"]
            endpoint = f"/api/workspaces/{own}/sessions/brain:{own}/mode"
            assert (await api.client.put(endpoint, json={"selected_mode": "chat"}, headers=ALICE)).status_code == 200
            snapshot = {str(p): p.read_bytes() for p in (root / "workspaces").rglob("*") if p.is_file()}
            real_open = Path.open

            def no_mode_io(path, *args, **kwargs):
                assert "session-modes" not in path.parts, "refused scope reached a mode file"
                return real_open(path, *args, **kwargs)

            with monkeypatch.context() as guarded:
                guarded.setattr(Path, "open", no_mode_io)
                attacks = [
                    (endpoint, {}, 401), (endpoint, BOB, 404), (endpoint, CAROL, 404),
                    (f"/api/workspaces/{other}/sessions/brain:{other}/mode", ALICE, 404),
                    (f"/api/workspaces/{own}/sessions/brain:{sibling}/mode", ALICE, 404),
                    (f"/api/workspaces/{own}/sessions/brain:{other}/mode", ALICE, 404),
                    (f"/api/workspaces/{own}/sessions/arbitrary-kernel-session/mode", ALICE, 404),
                    (f"/api/workspaces/{own}/sessions/session_{'a' * 32}/mode", ALICE, 404),
                    (f"/api/workspaces/{own}/sessions/%2e%2e%5cstatus.json/mode", ALICE, 404),
                    (f"/api/workspaces/%2e%2e/sessions/brain:{own}/mode", ALICE, 404),
                ]
                for path, headers, expected in attacks:
                    assert (await api.client.get(path, headers=headers)).status_code == expected, path
                    # Invalid JSON proves scope refusal precedes reading/validating the body.
                    response = await api.client.put(path, content=b"{", headers={**headers, "Content-Type": "application/json"})
                    assert response.status_code == expected, (path, response.text)
                auth = await authenticator_for(api.kernel)
                alice = auth.authenticate(SimpleNamespace(headers=httpx.Headers(ALICE), query_params={}))
                token = "session-mode-other-client-test-token"
                foreign = Authenticator([(hashlib.sha256(token.encode()).digest(), alice.model_copy(update={"client_id": "foreign"}))])
                app = create_app(api.kernel, foreign)
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=api.client.base_url) as client:
                    headers = {"Authorization": "Bearer " + token}
                    assert (await client.get(endpoint, headers=headers)).status_code == 404
                    assert (await client.put(endpoint, content=b"{", headers=headers)).status_code == 404
            assert {str(p): p.read_bytes() for p in (root / "workspaces").rglob("*") if p.is_file()} == snapshot

    on_the_host(root, scenario())


@pytest.mark.parametrize("session", ["arbitrary", "brain:ws_000000000000", "session_" + "a" * 32, "../status.json"])
def test_session_mode_store_refuses_unassociated_session_without_io(tmp_path, session):
    store = WorkspaceStore(tmp_path)
    ws_id = store.create("owner")
    for method, extra in ((store.session_mode, ()), (store.set_session_mode, ("chat",))):
        with pytest.raises(WorkspaceError, match="session"):
            method(ws_id, session, *extra)
    assert not list(tmp_path.rglob("session-modes"))


@pytest.mark.parametrize("mode", ["Chat", "execute", "", None, 1, {}])
def test_session_mode_typed_writer_rejects_invalid_choice_before_creating_file(tmp_path, mode):
    store = WorkspaceStore(tmp_path)
    ws_id = store.create("owner")
    with pytest.raises(WorkspaceError, match="mode"):
        store.set_session_mode(ws_id, f"brain:{ws_id}", mode)
    assert not list(tmp_path.rglob("session-modes"))


@pytest.mark.parametrize("authority", ["brain", "tools", "compaction", "engine"])
def test_session_mode_file_is_reserved_from_generic_writers_and_records_refusal(tmp_path, authority):
    store = WorkspaceStore(tmp_path)
    ws_id = store.create("owner")
    selected = store.set_session_mode(ws_id, f"brain:{ws_id}", "chat")
    [path] = list(tmp_path.rglob("session-modes/*"))
    with pytest.raises(AuthorityError):
        store.write_file(ws_id, f"session-modes/{path.name}", '{}', authority)
    assert store.session_mode(ws_id, f"brain:{ws_id}") == selected
    if authority != "engine":
        events, _ = store.hub.read(f"ws:{ws_id}", 0, timeout=0)
        assert any(event["event"] == "authority_violation" and event["data"]["path"] == f"session-modes/{path.name}"
                   for event in events)


@pytest.mark.parametrize("corruption", ["choice", "session", "extra", "timestamp", "null-time", "duplicate", "oversize", "json"])
def test_session_mode_reader_refuses_noncanonical_record_instead_of_defaulting(tmp_path, corruption):
    store = WorkspaceStore(tmp_path)
    ws_id = store.create("owner")
    session_id = f"brain:{ws_id}"
    record = store.set_session_mode(ws_id, session_id, "chat")
    [path] = list(tmp_path.rglob("session-modes/*"))
    if corruption in ("choice", "session", "extra", "timestamp", "null-time"):
        changes = {"choice": {"selected_mode": "execute"}, "session": {"session_id": "foreign"},
                   "extra": {"principal": "foreign"}, "timestamp": {"updated_at": "yesterday"},
                   "null-time": {"updated_at": None}}[corruption]
        data = json.dumps({**record, **changes}, sort_keys=True, separators=(",", ":")).encode()
    else:
        data = {"duplicate": json.dumps(record).replace('"chat"', '"work","selected_mode":"chat"').encode(),
                "oversize": b" " * 4096, "json": b"{"}[corruption]
    path.write_bytes(data)
    with pytest.raises(WorkspaceError, match="mode"):
        store.session_mode(ws_id, session_id)
    assert path.read_bytes() == data, "a failed read must never repair or rewrite the record"


def test_session_mode_atomic_replace_failure_preserves_prior_selection(tmp_path, monkeypatch):
    """Existing WorkspaceStore atomic replacement supplies the write precaution."""
    store = WorkspaceStore(tmp_path)
    ws_id = store.create("owner")
    session_id = f"brain:{ws_id}"
    prior = store.set_session_mode(ws_id, session_id, "chat")
    real_replace = os.replace

    def fail_mode_replace(source, target):
        if "session-modes" in Path(target).parts:
            raise OSError("injected before rename")
        return real_replace(source, target)

    with monkeypatch.context() as fault:
        fault.setattr(os, "replace", fail_mode_replace)
        with pytest.raises(OSError, match="before rename"):
            store.set_session_mode(ws_id, session_id, "work")
    assert store.session_mode(ws_id, session_id) == prior
    assert WorkspaceStore(tmp_path).session_mode(ws_id, session_id) == prior


@pytest.mark.parametrize("operation", ["read", "write"])
def test_session_mode_fixed_path_refuses_contained_directory_alias(tmp_path, operation):
    store = WorkspaceStore(tmp_path)
    ws_id = store.create("owner")
    workspace = store._find(ws_id)
    target = workspace / "narrative-modes"
    target.mkdir()
    alias = workspace / "session-modes"
    if os.name == "nt":
        subprocess.run(["cmd", "/c", "mklink", "/J", str(alias), str(target)], check=True, capture_output=True)
    else:
        alias.symlink_to(target, target_is_directory=True)
    with pytest.raises(WorkspaceError, match="alias"):
        if operation == "read":
            store.session_mode(ws_id, f"brain:{ws_id}")
        else:
            store.set_session_mode(ws_id, f"brain:{ws_id}", "chat")
    assert list(target.iterdir()) == []


@pytest.mark.postgres
def test_session_mode_http_validation_and_toggle_leave_admitted_run_unchanged(api_db, tmp_path):
    """Real authenticated start persists its own immutable mode; selection is separate."""
    root = api_client(tmp_path)
    census = CensusTransport("anthropic", [])

    async def scenario():
        async with serving(settings_for(api_db, tmp_path, root), root, model=census) as api:
            ws_id = (await api.client.post("/api/workspaces", json={}, headers=ALICE)).json()["workspace_id"]
            session_id = f"brain:{ws_id}"
            endpoint = f"/api/workspaces/{ws_id}/sessions/{session_id}/mode"
            selected = await api.client.put(endpoint, json={"selected_mode": "chat"}, headers=ALICE)
            assert selected.status_code == 200
            started = await api.client.post(f"/api/sessions/{session_id}/runs", headers=ALICE,
                                           json={"input": "Keep this admission", "request_key": "mode-immutable", "mode": "chat"})
            assert started.status_code == 202, started.text
            run_id = started.json()["run_id"]
            async with api.host.engine.connect() as connection:
                before = (await connection.execute(text("SELECT * FROM runs WHERE run_id=:r"), {"r": run_id})).mappings().one()
            assert before["mode"] == "chat"
            changed = await api.client.put(endpoint, json={"selected_mode": "work"}, headers=ALICE)
            assert changed.status_code == 200 and changed.json()["selected_mode"] == "work"
            for payload in ({"selected_mode": "execute"}, {"selected_mode": None}, {"selected_mode": 1},
                            {"selected_mode": {}}, {"selected_mode": "chat", "submitted-key-marker": "submitted-value-marker"}):
                refused = await api.client.put(endpoint, json=payload, headers=ALICE)
                assert refused.status_code == 422, refused.text
                assert "submitted-key-marker" not in refused.text and "submitted-value-marker" not in refused.text
            assert (await api.client.get(endpoint, headers=ALICE)).json() == changed.json()
            async with api.host.engine.connect() as connection:
                after = (await connection.execute(text("SELECT * FROM runs WHERE run_id=:r"), {"r": run_id})).mappings().one()
                assert dict(after) == dict(before)
                for table in ("reservations", "operations"):
                    assert (await connection.execute(text(f"SELECT count(*) FROM {table} WHERE run_id=:r"), {"r": run_id})).scalar_one() == 0
            assert census.requests == []

    on_the_host(root, scenario())
