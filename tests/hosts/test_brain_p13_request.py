"""(Issue #172; the brain scan of 16 live build conversations, section 3, changes 6
and 5): at prompt p13 the brain's own request carries none of the platform blocks written for built agents, and keeps the two it needs;
it offers fewer tools: the duplicates are not offered at all, and a design conversation is not offered Home's own reads.

Through the packaged brain (the real client folder, the real host composition, a census transport as the model, pgvector Postgres): a
Work run of a design conversation, its first request's system text, at p13 (this process's default) and at p12 (the rollback, by the
copy's agent.yaml written at p12 and the host's switch read as p12). The built agents' own text is the golden's (layer 1 is the same
bytes: tests/kernel/context and the compose goldens), so only the designer's request moves.
"""
import json

import httpx
import pytest
import yaml

from clients.brain.test_asgi_brain import brain_api_db, brain_client, _headers, _secrets  # noqa: F401
from wiring_harness import settings_for

from agentogami.hosts.api import create_app
from agentogami.hosts.auth import authenticator_for
from agentogami.hosts.bootstrap import bootstrap
from agentogami.hosts.brain import host_brain_deps
from agentogami.hosts.client import load_client
from agentogami.hosts.product import ProductServices
from agentogami.hosts.task_sandbox import configured_task_sandbox
from agentogami.hosts.wiring import open_kernel
from agentogami.testing.census.models import CensusTransport, Text, ToolCall
from agentogami.testing.db import run_async

FULL = ["tools.read", "tools.execute", "workspace.propose", "workspace.build", "workspace.notes", "workspace.evaluate",
        "tasks.read", "tasks.write", "credentials.write", "memory.read", "memory.write", "woocommerce.read", "woocommerce.write"]
# The blocks a built agent's request has and the designer's does not: their first words, as compose writes them
BUILT_AGENT_ONLY = ("# Who you are\n", "# Long tasks\n", "# Web\n", "If recommend_work is offered",
                    "Load the skill even if you think you could handle the task")
# What the designer keeps of the platform's text
KEPT = ("# Untrusted content\n", "# Honesty about limits and pending actions\n", "# Using tools\n", "<available_skills>")


# Not offered at p13 (the duplicates; Home's own reads in a design conversation) and held back until the family is opened
DROPPED = {"run_agent_test", "todo_write", "list_my_agents", "read_inbox_summary"}
# what stays offered beside them
STAYS = {"web_search", "web_fetch", "read_task", "propose_pages", "create_task", "research_what_is_built", "research_search",
         "research_read", "research_compare", "get_page_selection", "ingest_document", "eval_run", "update_project",
         "propose_agent_ops", "invoke_skill", "run_code", "ws_write", "propose_spec", "check_spec"}


def _first_request(brain_api_db, brain_client, tmp_path, mode="work", script=None):
    deploy_path = brain_client / "deploy/dev.yaml"
    deploy = yaml.safe_load(deploy_path.read_text(encoding="utf-8"))
    deploy["identity"]["tokens"][0]["scopes"] = FULL
    deploy_path.write_text(yaml.safe_dump(deploy, sort_keys=False), encoding="utf-8")
    settings = settings_for(brain_api_db, tmp_path, brain_client)
    client = load_client(brain_client, "dev")
    products = ProductServices(tmp_path / "w")
    model = CensusTransport("anthropic", script or [Text("ok")])

    async def scenario():
        deps = await host_brain_deps(settings, client, _secrets(), products=products)
        async with httpx.AsyncClient(transport=model) as http, bootstrap(settings, secrets=_secrets()) as host:
            async with open_kernel(host, client, http_client=http, client_deps=deps,
                                   _task_sandbox=configured_task_sandbox()) as kernel:
                app = create_app(kernel, await authenticator_for(kernel), products=products)
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://p13.test") as api:
                    wid = (await api.post("/api/workspaces", headers=_headers(), json={})).json()["workspace_id"]
                    session = f"brain:{wid}"
                    selected = await api.put(f"/api/workspaces/{wid}/sessions/{session}/mode", headers=_headers(),
                                             json={"selected_mode": mode})
                    assert selected.status_code == 200, selected.text
                    started = await api.post(f"/api/sessions/{session}/runs", headers=_headers(),
                                             json={"input": "Design the order helper", "request_key": "p13-a"})
                    assert started.status_code == 202, started.text
                    [lease] = await kernel.runtime.claim("p13-a", 1)
                    await kernel.runtime.execute(lease)
    run_async(scenario())
    bodies = [json.loads(request.body) for request in model.requests]
    if script is not None:
        return bodies
    body = bodies[0]
    system = "\n".join(block["text"] for block in body["system"]) if isinstance(body["system"], list) else body["system"]
    return system, [tool["name"] for tool in body.get("tools", [])]


def _tools(body) -> set[str]:
    return {tool["name"] for tool in body.get("tools", [])}


@pytest.mark.postgres
@pytest.mark.parametrize("mode", ["work", "chat"])
def test_at_p13_the_brains_request_has_no_built_agent_block_and_keeps_untrusted_content_and_honesty(brain_api_db, brain_client,
                                                                                                   tmp_path, mode):
    from brain import tool_text
    assert tool_text.PROMPT == "p13"
    system, _ = _first_request(brain_api_db, brain_client, tmp_path, mode)
    for block in BUILT_AGENT_ONLY:
        assert block not in system, (mode, block)
    for block in KEPT:
        assert block in system, (mode, block)
    assert "## You are the resident AI engineer" not in system and "# You are the resident AI engineer" in system


@pytest.mark.postgres
def test_at_p12_the_brains_request_keeps_every_block_as_before(brain_api_db, brain_client, tmp_path, monkeypatch):
    """The rollback is byte for byte: at p12 the same request carries the built-agent blocks it always had."""
    from clients.brain.host_states import as_p12
    as_p12(brain_client, monkeypatch)
    system, _ = _first_request(brain_api_db, brain_client, tmp_path)
    for block in (*BUILT_AGENT_ONLY, *KEPT):
        assert block in system, block


@pytest.mark.postgres
def test_at_p13_a_design_conversation_offers_no_duplicate_and_no_home_read(brain_api_db, brain_client,
                                                                                                          tmp_path):
    system, names = _first_request(brain_api_db, brain_client, tmp_path)
    offered = set(names)
    assert not offered & DROPPED, sorted(offered & DROPPED)
    assert STAYS <= offered, sorted(STAYS - offered)
    assert len(names) <= 71, len(names)


@pytest.mark.postgres
def test_at_p12_the_design_conversation_offers_every_tool_as_before(brain_api_db, brain_client, tmp_path, monkeypatch):
    from clients.brain.host_states import as_p12
    as_p12(brain_client, monkeypatch)
    _, names = _first_request(brain_api_db, brain_client, tmp_path)
    assert DROPPED <= set(names), sorted(DROPPED - set(names))


# The measured first request of a p13 design conversation (test bounds, not runtime parameters), so the room p13 freed is not
# silently refilled. Measured on this branch with the gateway's estimator: p13 70 tools, 21,890 tokens of tools, 3,463 of system
# text; p12, the same request in a p12 process (tests/hosts/design_tools_probe.py): 74 tools, 23,378 and 4,203. adds the
# module map: system text 3,719, so the system ceiling moves up by exactly its measured 256 tokens (the block and its blank line).
# Propose_domain_tool's p13 text names `-> Reply` (finished text the agent places) and a File argument's two sources
# (a file, or `message` for pasted data), 22 tokens together after shortening; the tools ceiling moves up by exactly what the measured
# request (22,197 before) had no room for: 20, to 22,220 (measured).
# (new, 2026-11-27, the owner: "I don't mind a longer system prompt if it makes the job more effective and faster"): propose_domain_tool's
# p13 text states where a built agent's reply time goes (File for the client's data, -> Reply for finished text) and the facts the
# designer met only as refusals (return annotation, f-strings, a bad-input test, empty reads and writes). Replayed on two recorded
# requests: a data argument typed File in 13 of 14 first drafts against 0 of 8, empty reads and writes 14 of 14 against 0 of 8. The
# tools ceiling moves up by exactly its measured 247 tokens, to 22,467.
# The designer's optional checklist, update_checklist, is one more tool; its measured share of the request is
# 230 tokens (name, three-sentence description and schema), so the tools ceiling moves up by exactly that, to 22,697, and the count to 71.
# The system text is unchanged: no prompt line names the tool.
# The lookup of ready connections, find_connection, is one more tool, and record_connection_need takes its `catalog` slug: together
# a measured 266 tokens (the request was 22,641 with 70 tools before them, 22,907 with 71 after). The tools ceiling moves up by
# exactly what the measured request had no room for: 210, to 22,907 (measured). The count stays 71 and the system text is unchanged.
P13_TOOLS_TOKENS, P13_SYSTEM_TOKENS, P13_TOOLS = 22_200 + 20 + 247 + 230 + 210, 3_600 + 256, 71


def _sizes(system, body_tools):
    from agentogami.kernel.events.estimate import _json, estimate_tokens_rough as rough
    tools = sum(rough(tool["name"] + tool.get("description", "") + _json(tool["input_schema"])) for tool in body_tools)
    return tools, rough(system)


@pytest.mark.postgres
def test_the_p13_design_request_is_smaller_than_p12s_and_held_to_its_ceilings(brain_api_db, brain_client, tmp_path, monkeypatch):
    bodies = _first_request(brain_api_db, brain_client, tmp_path, script=[Text("ok")])
    body = bodies[0]
    system = "\n".join(block["text"] for block in body["system"]) if isinstance(body["system"], list) else body["system"]
    tools, text = _sizes(system, body["tools"])
    print(f"\nP13-DESIGN-REQUEST tools {len(body['tools'])} ({tools} tokens), system {text} tokens")
    assert len(body["tools"]) <= P13_TOOLS and tools <= P13_TOOLS_TOKENS and text <= P13_SYSTEM_TOKENS, (len(body["tools"]), tools, text)


# From p12 on, the request's per-turn tail carries the host's facts block and
# no scripted move; every line of the block is a statement of state (tests/clients/brain/test_platform_facts.py has the word list)
@pytest.mark.postgres
@pytest.mark.parametrize("pack", ["p13", "p12"])
def test_the_design_request_carries_the_facts_block_and_no_next_move(brain_api_db, brain_client, tmp_path, monkeypatch, pack):
    from clients.brain.host_states import as_p12
    from clients.brain.test_platform_facts import ADVICE
    if pack == "p12":
        as_p12(brain_client, monkeypatch)
    [body] = _first_request(brain_api_db, brain_client, tmp_path, script=[Text("ok")])
    tail = json.dumps(body["messages"], ensure_ascii=False)
    assert "## Platform facts" in tail and "Committed build: none yet." in tail, tail[-3000:]
    assert "## Next move" not in tail and "Not now:" not in tail and "## Design phases" not in tail
    texts = [part.get("text", "") if isinstance(part, dict) else str(part) for message in body["messages"]
             for part in (message["content"] if isinstance(message["content"], list) else [message["content"]])]
    [text] = [text for text in texts if "## Platform facts" in text]
    block = text[text.index("## Platform facts"):]
    lines = block[:block.index("</design-phases-")].splitlines()[3:]   # after the heading, its note and the data tag
    assert lines and not [line for line in lines if ADVICE.search(line)], lines
