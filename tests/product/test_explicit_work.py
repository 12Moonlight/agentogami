"""T05.31: data recommendation never grants Work; one explicit retained start."""
import asyncio
import json
from types import SimpleNamespace

import pytest
from sqlalchemy import update

from test_chat_work_acceptance import (
    ALICE, BOB, _client, _completed, _rows, api_db, no_network, on_the_host,
    serving, settings_for,
)
from agentogami.hosts.worker import Worker
from agentogami.kernel.state import tables
from agentogami.testing.census.models import CensusTransport, Text, ToolCall


pytestmark = pytest.mark.usefixtures("studio_on_a_non_brain_client")  # A1-01: Studio's product layer on a client that is not the brain


async def bind_internal_agent(api, workspace):
    """Trusted internal fixture, independent of the incomplete customer catalog.

    Real Composer/policy registration and the existing sole binding writer;
    no admission, recommendation, mode, model request or result is fabricated.
    """
    from agentogami.contracts import AgentSpec
    from agentogami.hosts.auth import authenticator_for
    from agentogami.hosts.product import ProductServices
    auth = await authenticator_for(api.kernel)
    principal = auth.authenticate(SimpleNamespace(headers={"authorization": ALICE["Authorization"]}, query_params={}))
    products = ProductServices(api.kernel.client.root / "workspaces")
    raw = api.kernel.client.spec.model_dump(mode="json")
    raw.update(name="explicit-work-internal", version="fixture-v1", audience="internal")
    spec = AgentSpec.model_validate(raw)
    ref = await api.kernel._spec_routes.register(spec)
    store = products.owned(principal, workspace)
    manifest = {"spec_ref": ref.model_dump(mode="json"), "source_hash": ref.spec_hash,
                "spec": spec.model_dump(mode="json")}
    store.commit_agent_binding(workspace, expected_version=None, expected_agent_id=None,
        version=1, agent_id=spec.name, reason="build", spec_hash=ref.spec_hash,
        built={"fixture": "trusted-internal"}, key=f"internal-build:{ref.spec_hash}",
        spec_ref=manifest["spec_ref"], _kernel_manifest=manifest)
    return ref


@pytest.mark.postgres
def test_t0531_designed_start_snapshots_work_default_selection_and_exact_retry(api_db, tmp_path):
    from agentogami.contracts import Scope
    root = _client(tmp_path)

    async def scenario():
        async with serving(settings_for(api_db, tmp_path, root), root) as api:
            workspace = (await api.client.post("/api/workspaces", json={}, headers=ALICE)).json()["workspace_id"]
            ref = await bind_internal_agent(api, workspace)
            path = f"/api/workspaces/{workspace}/agent/runs"
            mode = f"/api/workspaces/{workspace}/sessions/agent:{workspace}/mode"
            body = {"input": "Keep immutable Work", "request_key": "designed-selected-once"}
            first = await api.client.post(path, headers=ALICE, json=body)
            assert first.status_code == 202, first.text
            async with api.host.units(Scope.system(api.kernel.spec_ref.client_id)) as uow:
                run = await uow.runs.get(first.json()["run_id"])
            # a built agent's try-out starts in Work, the mode its live chats run in (hosts/session_mode.py)
            assert run.mode == "work", "designed omitted mode must snapshot the agent Work default"
            assert run.spec_hash == ref.spec_hash
            assert (await api.client.put(mode, headers=ALICE, json={"selected_mode": "chat"})).status_code == 200
            replay = await api.client.post(path, headers=ALICE, json=body)
            assert replay.status_code == 202 and replay.json() == first.json(), replay.text
            changed = await api.client.post(path, headers=ALICE, json={**body, "mode": "chat"})
            assert changed.status_code == 409 and changed.json()["kind"] == "request_key_reused"
            await api.kernel.runtime.cancel(run.run_id, run.principal)
            for explicit, expected in ((None, "chat"), ("work", "work")):   # the saved selection, then a named mode
                payload = {"input": "Next turn", "request_key": f"designed-next-{expected}"}
                if explicit is not None:
                    payload["mode"] = explicit
                response = await api.client.post(path, headers=ALICE, json=payload)
                assert response.status_code == 202, response.text
                async with api.host.units(Scope.system(api.kernel.spec_ref.client_id)) as uow:
                    next_run = await uow.runs.get(response.json()["run_id"])
                assert next_run.mode == expected
                await api.kernel.runtime.cancel(next_run.run_id, next_run.principal)
            assert (await api.client.post(path, headers=BOB, json=body)).status_code == 404

    on_the_host(root, scenario())


@pytest.mark.postgres
def test_switch_to_work_and_run_starts_once_with_kept_input(api_db, tmp_path):
    root = _client(tmp_path)
    original = "Keep this exact request.\nPrepare the report."

    async def scenario():
        observed = []
        recommended = asyncio.Event()

        async def recommend(sent):
            body = json.loads(sent.body)
            observed.append(body)
            recommended.set()
            return ToolCall("recommend_work", {"required_capability": "tasks"})

        async def work(sent):
            body = json.loads(sent.body)
            observed.append(body)
            names = {item["name"] for item in body["tools"]}
            # W8: Work lists the Work tools and no recommend_work (it asks for what Work already holds).
            assert "recommend_work" not in names
            assert "create_task" in names
            return Text("Requested Work run completed.")

        model = CensusTransport("anthropic", [recommend, work])
        async with serving(settings_for(api_db, tmp_path, root), root, model=model) as api:
            worker = Worker(api.kernel.runtime, worker_id="explicit-work", claim_every_s=0.01)
            worker.start()
            try:
                created = await api.client.post("/api/workspaces", json={}, headers=ALICE)
                assert created.status_code == 201
                workspace = created.json()["workspace_id"]
                session = f"brain:{workspace}"
                path = f"/api/sessions/{session}/runs"
                mode_path = f"/api/workspaces/{workspace}/sessions/{session}/mode"
                upload = await api.client.post(f"/api/sessions/{session}/attachments", headers=ALICE,
                    files=[("files", ("facts.txt", b"Original authorized facts.", "text/plain"))])
                assert upload.status_code == 201, upload.text
                refs = [item["artifact_ref"] for item in upload.json()]
                chat_body = {"input": original, "request_key": "original-chat", "mode": "chat", "attachment_refs": refs}
                response = await api.client.post(path, headers=ALICE, json=chat_body)
                assert response.status_code == 202, response.text
                chat_id = response.json()["run_id"]
                await asyncio.wait_for(recommended.wait(), 15)
                definitions = {item["name"]: item for item in observed[0]["tools"]}
                assert "recommend_work" in definitions, "Chat needs a typed Work recommendation output"
                schema = definitions["recommend_work"]["input_schema"]
                assert schema["properties"]["required_capability"]["enum"] == ["tasks"]
                # W8: the Work-only tools are not listed in Chat (dispatch still refuses a call to one).
                assert not {"create_task", "ws_write"} & set(definitions)
                assert "not usable in chat mode" not in json.dumps(observed[0]["messages"])
                chat = await _completed(api, chat_id)
                assert chat["output"] == {"required_capability": "tasks"}
                result_path = f"/api/workspaces/{workspace}/brain/runs/{chat_id}"
                projected = await api.client.get(result_path, headers=ALICE)
                assert projected.status_code == 200, projected.text
                assert projected.json().get("original_request") == {
                    "run_id": chat_id, "session_id": session, "input": original, "mode": "chat", "attachment_refs": refs,
                }, "reload must recover only the authenticated original request"
                assert "original_request" not in chat, "plain RunResult stays compatible"
                assert (await api.client.get(result_path, headers=BOB)).status_code == 404
                other = (await api.client.post("/api/workspaces", json={}, headers=ALICE)).json()["workspace_id"]
                assert (await api.client.get(f"/api/workspaces/{other}/brain/runs/{chat_id}", headers=ALICE)).status_code == 404
                runs = await _rows(api, tables.runs)
                assert len(runs) == 1 and runs[0]["mode"] == "chat"
                assert len(model.requests) == 1, "recommendation cannot start or call another model"
                # A mode selection alone admits nothing. Human action then uses
                # a fresh key, retained across duplicate/lost-response retries.
                selected = await api.client.put(mode_path, headers=ALICE, json={"selected_mode": "work"})
                assert selected.status_code == 200
                assert len(await _rows(api, tables.runs)) == 1 and len(model.requests) == 1
                body = {**chat_body, "request_key": "explicit-work-once", "mode": "work"}
                left, right = await asyncio.gather(*[
                    api.client.post(path, headers=ALICE, json=body) for _ in range(2)])
                assert left.status_code == right.status_code == 202
                assert left.json() == right.json()
                work_id = left.json()["run_id"]
                assert work_id != chat_id
                assert (await _completed(api, work_id))["output"] == "Requested Work run completed."
                assert (await api.client.post(path, headers=ALICE, json=body)).json() == left.json()
                runs = await _rows(api, tables.runs)
                assert len(runs) == 2 and len(model.requests) == 2
                row = next(row for row in runs if row["run_id"] == work_id)
                assert row["mode"] == "work" and row["session_id"] == session
                assert (await api.client.get(f"/api/runs/{work_id}", headers=BOB)).status_code == 404
                assert original in json.dumps(observed[1]["messages"], ensure_ascii=False).replace("\\n", "\n")
                assert not any("plan has been approved" in json.dumps(body) for body in observed)
                # A stale admission reference is never an attachment-access grant.
                async with api.host.engine.begin() as connection:
                    await connection.execute(update(tables.attachment_sources).where(
                        tables.attachment_sources.c.artifact_id.in_(refs)).values(owner="revoked-owner"))
                assert (await api.client.get(result_path, headers=ALICE)).status_code == 404
            finally:
                await worker.stop()

    on_the_host(root, scenario())
