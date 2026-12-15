"""RF-05 (review findings B11 and F5): what the brain is told the platform cannot do must not contradict what the engine
can do. The `connections` playbook once said "Operations that change data are not made into tools yet" while the engine
builds approved connector writes (agentogami/connector_recipes.py, WR1 / (1)); the brain would have told a client "no"
to something the platform does.

Two halves, so a second wrong sentence cannot slip past a grep for the first:

1. CAPABILITY_FACTS: each fact is checked against the code itself (it fails when the engine changes, forcing the text to be
   revisited).
2. The text scan: every sentence of the core prompt, the six playbooks and the brain's NOT_USABLE facts that denies a
   capability (a write word with a negation, or "not yet" and its kin) must be on VERIFIED_DENIALS, each with the code fact
   that makes it true. A new denial fails here until someone checks it against the code and lists it.

The scan is sentence-level and word-list based on purpose: no natural-language engine. SK-A1 moved the scanner into product
code (`agentogami/capabilities/skills/lint.py`), where an owner's brain skill passes it before it can be used; this test imports
it, and VERIFIED_DENIALS stays here, for the repository's own texts only."""
from __future__ import annotations

import inspect
import re
from pathlib import Path

import pytest

from agentogami.capabilities.skills.lint import denials as _denials, sentences as _sentences
from agentogami.connector_recipes import WRITE_METHODS, CONNECTOR_WRITE_RULE, connector_writes, every_call, http_recipe
from agentogami.contracts import ApprovalWhen, EffectClass, ToolBinding
from brain import facts, kernel, prompt

REPO = Path(__file__).resolve().parents[3]
BRAIN = REPO / "clients" / "brain"


def _flat(text: str) -> str:
    return " ".join(text.split())


def _doc(name: str) -> str:
    for value in vars(kernel).values():
        if isinstance(value, ToolBinding) and value.spec.name == name:
            return _flat(inspect.getdoc(value.fn) or "")
    raise AssertionError(name)


def _playbook(name: str) -> str:
    return _flat((BRAIN / "skills" / name / "SKILL.md").read_text("utf-8"))


def _core() -> str:
    return _flat(prompt.render_static_prompt(prompt_version="p11", tools=kernel.prompt_tool_names()))


def _string_constants(path: Path) -> list[str]:
    """Every string literal of a module, each its own text (the words the brain reads in tool results and in its status line
    live in code, not in a text file)."""
    import ast
    tree = ast.parse(path.read_text("utf-8"))
    return [_flat(node.value) for node in ast.walk(tree) if isinstance(node, ast.Constant) and isinstance(node.value, str)
            and len(node.value) > 20]


def _texts() -> dict[str, str]:
    found = {"core": _core()}
    # RF-23: the p12 candidate's core, its extra playbook and its tool additions are scanned too (no Next moves any more)
    # WS-A: with the project tree's two reads, which a p12 process offers (this process runs p11)
    from brain import project_files
    found["core:p12"] = _flat(prompt.render_static_prompt(prompt_version="p12",
                                                          tools=[*kernel.prompt_tool_names(), *project_files.PROJECT_TOOLS]))
    from brain import trial_tools
    for binding in (project_files.project_list, project_files.project_read, trial_tools.try_draft):   # RF-18b: try_draft, p12 only
        found[f"tool:{binding.spec.name}"] = _flat(inspect.getdoc(binding.fn) or "")
    for name in kernel.P12_PLAYBOOKS:
        found[f"playbook:{name}"] = _playbook(name)
    for key, value in facts.NOT_USABLE.items():
        found[f"facts:{key}"] = _flat(value)
    for value in vars(kernel).values():
        if isinstance(value, ToolBinding):
            found[f"tool:{value.spec.name}"] = _doc(value.spec.name)
    for module in ("tool_text", "phases", "project_files"):
        for index, text in enumerate(_string_constants(BRAIN / "src" / "brain" / f"{module}.py")):
            found[f"module:{module}#{index}"] = text
    return found


# ---- half 1: the facts, read from the code ------------------------------------------------------------------------------

def _connector_writes_exist():
    from agentogami.adapters.http import recipe, spec_import
    import json
    openapi = {"openapi": "3.0.3", "info": {"title": "Shop API"}, "servers": [{"url": "https://api.example.com/v1"}],
               "components": {"securitySchemes": {"key": {"type": "apiKey", "in": "header", "name": "X-Api-Key"}}},
               "security": [{"key": []}],
               "paths": {"/account": {"get": {"operationId": "getAccount"}},
                         "/orders": {"post": {"operationId": "createOrder", "requestBody": {"required": True, "content": {
                             "application/json": {"schema": {"type": "object", "required": ["sku"],
                                                            "properties": {"sku": {"type": "string"}}}}}}}}}}
    declaration = recipe.declaration_of(spec_import.from_openapi(json.dumps(openapi)), name="shop_api",
        owner={"client_id": "c", "tenant_id": "t", "subject_id": "s"}, operations=("get_account", "create_order"),
        probe="get_account")
    bindings = http_recipe(declaration)
    assert connector_writes(bindings) == {"create_order"}
    write = next(item for item in bindings if item.spec.name == "create_order")
    assert write.spec.effect is EffectClass.WRITE_UNSAFE and isinstance(write.spec.approval, ApprovalWhen)
    assert write.spec.approval.predicate is every_call   # asked on every call, never a session grant
    read = next(item for item in bindings if item.spec.name == "get_account")
    assert read.spec.effect is EffectClass.READ
    assert WRITE_METHODS == {"POST", "PUT", "PATCH", "DELETE"} and CONNECTOR_WRITE_RULE == "connector.write"
    # the brain's own tool takes the operation and says so
    doc = _doc("propose_connector")
    assert "operations" in doc and "POST, PUT, PATCH, DELETE" in doc and "approve" in doc
    from brain.connector_drafts import ConnectorArgs
    assert "operations" in ConnectorArgs.model_fields


def _custom_tools_may_write():
    from agentogami import custom_tools
    assert custom_tools.is_write({"effect": "write"}) and not custom_tools.is_write({"effect": "read"})
    doc = _doc("propose_domain_tool")
    assert "side_effects true" in doc and "approve" in doc


def _named_queries_are_read_only():
    # the engine's guard: every query runs in a READ ONLY transaction, and a login that can write is refused
    for name, transaction in (("postgres", "SET TRANSACTION READ ONLY"), ("mysql", "START TRANSACTION READ ONLY")):
        source = (REPO / "agentogami" / "adapters" / "sql" / f"{name}.py").read_text("utf-8")
        assert transaction in source and "credential_not_readonly" in source, name
    doc = _doc("propose_named_query")
    assert "read-only" in doc and "SELECT" in doc
    # Free SQL is the same tool's `tables` form; its checker refuses a write, a mutating WITH and an unapproved table
    from agentogami.adapters.sql.free import REFUSALS
    assert {"sql_write_refused", "sql_mutating_cte", "sql_table_not_approved"} <= set(REFUSALS)
    # the brain offers no tool that proposes SQL other than that one; RF-18's try_named_query runs a draft only as a named read
    assert [name for name in kernel.brain_tool_names() if "sql" in name or "query" in name] == ["try_named_query",
                                                                                                "propose_named_query"]


def _dry_runs_read_and_never_write():
    """RF-18 (owner decision 2026-11-14): try_named_query reads real rows only through the SQL kit's named read (a READ ONLY
    transaction whose login is proved unable to write, the tenant predicate, a row cap of at most 1,000); try_connector_read
    refuses an operation that is not a GET before anything is sent. Both are READs with no card
    (tests/hosts/test_brain_trials.py, test_brain_trials_dispatch.py)."""
    from agentogami.hosts import brain_trials
    from brain.trial_tools import TryQueryArgs, try_connector_read, try_named_query
    source = inspect.getsource(brain_trials)
    assert "helper.read(" in source and ".explore(" not in source and "driver.read" not in source
    assert brain_trials.MAX_TRY_ROWS == 1000
    from pydantic import ValidationError
    try:
        TryQueryArgs.model_validate({"credential": "c", "sql": "SELECT 1", "limit": 1001})
    except ValidationError:
        pass
    else:
        raise AssertionError("a try may ask for more than 1,000 rows")
    assert "if tool['method'] != 'GET':" in source
    # review finding 1: rows only on a login the client marked as theirs alone; finding 2: a read marks the run, nothing goes out
    assert "if dedicated is not True:" in source and source.count("mark_client_data_read(") >= 2
    from agentogami.capabilities.web import adapter as web
    assert "client_data_read(run)" in inspect.getsource(web.WebBackend.fetch)
    assert "client_data_read(run)" in inspect.getsource(web.WebBackend.search)
    for binding in (try_named_query, try_connector_read):
        assert binding.spec.effect is EffectClass.READ and binding.spec.untrusted is True


def _what_happens_to_client_data_is_said_truly():
    """RF-18 review finding 3: a try's rows and API answers are shown to the model and kept in the conversation's record (its
    events, a spilled file of a large result) until the workspace is deleted, as every tool result is. No text the brain reads
    may say they are not kept."""
    from agentogami.hosts import brain_trials
    for note in (brain_trials.ROWS_READ, brain_trials.API_READ):
        assert "kept in this conversation's record until the workspace is deleted" in note
        assert "saved as a file of this workspace" in note
    texts = [*_texts().values(), *_string_constants(REPO / "agentogami" / "hosts" / "brain_trials.py")]
    for text in texts:
        lowered = text.lower()
        # phases.py's module docstring says "dirty flags are not stored": about the phase machine, not the client's data
        assert "not kept" not in lowered and "kept nowhere" not in lowered and "rows are not stored" not in lowered, text[:200]


def _a_live_agent_on_this_server_has_its_writes_decided_in_the_studio_inbox():
    """RF-53: the hosted door (agent_gateway.py) still forwards no approval route to the public, and the client's staff
    decide a served agent's cards in the Studio's Inbox, through the deployer: the Studio's live Inbox routes, the deployer's
    `desk` and `decide` reads, and the served agent's staff desk. If any of them goes, the connections playbook's "Writes"
    paragraph must be revisited."""
    source = (REPO / "agentogami" / "hosts" / "agent_gateway.py").read_text("utf-8").lower()
    assert "approval" not in source, "the public gateway now mentions approvals: revisit the connections playbook's Writes text"
    from agentogami.hosts import agent_gateway
    assert not any("approval" in path.lower() for _, path in agent_gateway._FORWARDED.values())
    inbox = (REPO / "agentogami" / "hosts" / "live_inbox.py").read_text("utf-8")
    assert '@router.get("/live-inbox"' in inbox and '@router.post("/workspaces/{workspace_id}/live-approvals/{approval_id}"' in inbox
    from agentogami.hosts.golive_spool import ReadRequest
    assert {"desk", "decide"} <= set(ReadRequest.model_fields["op"].annotation.__args__)
    assert '@router.get("", summary="What waits on the client\'s staff")' in (
        REPO / "agentogami" / "hosts" / "staff_desk.py").read_text("utf-8")
    assert "liveInboxClient" in (REPO / "ui" / "src" / "screens" / "Inbox.tsx").read_text("utf-8")


def _web_search_is_capped_at_ten_a_run():
    from agentogami.capabilities.web.adapter import WEB_SEARCHES_PER_RUN
    assert WEB_SEARCHES_PER_RUN == 10


# The one way email leaves the engine: the email capability's approved send_email, through the SMTP adapter. These are its
# files; any other file named for a channel, or any other module importing a channel's client library, fails the fact.
_EMAIL_SEND_FILES = frozenset({"agentogami/capabilities/email", "agentogami/hosts/email.py", "agentogami/adapters/smtp.py",
                               "agentogami/testing/email_fixture.py", "agentogami/testing/email_lost_response.py",
                               "agentogami/testing/fakes/smtp.py",
                               # The same approved send_email of a Go live agent, carried to the platform that sends it
                               "agentogami/hosts/email_relay.py", "agentogami/hosts/email_platform.py"})


def _no_channel_adapter_exists_anywhere_in_the_engine():
    # the status line's Go live fact is the only door (a chat page and API): no file named for a messaging, phone or mail channel,
    # besides the email capability's outbound send, which is a tool an agent calls on a card, not a channel it answers on
    channel = re.compile(r"whatsapp|instagram|telegram|twilio|smtp|imap|sms|voice|slack|messenger|email|mailer", re.I)
    found = [str(path.relative_to(REPO)) for path in (REPO / "agentogami").rglob("*")
             if "__pycache__" not in path.parts and channel.search(path.name)
             and not any(str(path.relative_to(REPO)).startswith(allowed) for allowed in _EMAIL_SEND_FILES)]
    assert not found, found
    # and no module of the engine imports a client library of such a channel (the code, not only its file names); smtplib only in
    # the SMTP adapter, and nothing reads a mailbox (imaplib, poplib): an agent never answers by email
    libraries = re.compile(r"^\s*(?:import|from)\s+(smtplib|imaplib|poplib|twilio|telegram|slack_sdk|slack_bolt|discord|vonage|sendgrid)\b",
                           re.M)
    importing = [str(path.relative_to(REPO)) for path in (REPO / "agentogami").rglob("*.py") if libraries.search(path.read_text("utf-8"))]
    assert importing == ["agentogami/adapters/smtp.py", "agentogami/testing/fakes/smtp.py"], importing   # the adapter and its test fake
    from agentogami.capabilities.email.adapter import TOOL, make_parts
    from agentogami.capabilities.email.descriptor import EmailConfig
    [binding] = make_parts(object(), EmailConfig(account="a", allowed_recipients=("@example.com",))).tools
    assert binding.spec.name == TOOL and binding.spec.effect is EffectClass.WRITE_UNSAFE and isinstance(binding.spec.approval,
                                                                                                    ApprovalWhen)


def _email_sends_plain_text_from_this_platform_only():
    """Send_email's arguments are a recipient, a subject and a plain-text body (no attachment, no HTML); the
    code export carries the email capability (Go live relays through the platform, a download sends from the client's
    own SMTP account, entered in the container)."""
    from agentogami.capabilities.email.adapter import SendEmailArgs
    from agentogami.hosts import client_export
    assert set(SendEmailArgs.model_fields) == {"to", "subject", "body"}
    assert "email" in client_export._CAPABILITIES


def _the_workbench_is_cardless_offline_and_bounded():
    """RF-19 (B3): what the work-it-out-with-code playbook and the tool texts say of the workbench is what the code does: no card
    and no network (the fixed scope), files under work/, 25 MiB a file, 120 seconds a run, code reaches only the workbench's
    file tools, and a destructive command is refused (tests/kernel/runtime/test_workbench.py runs each against the sandbox)."""
    from agentogami.capabilities.tasks import workbench
    from agentogami.capabilities.tasks.workspace import MAX_FILE_BYTES
    from agentogami.capabilities.exec.runner import make_code_tool
    from agentogami.hosts.task_execution import TaskExecutionAuthority
    assert workbench.WALL_TIME_S == 120.0 and workbench.WORK_DIR == "work/" and MAX_FILE_BYTES == 25 * 1024 * 1024
    assert set(workbench.BRIDGE_TOOLS) == {"ws_read", "ws_write", "ws_edit", "ws_list", "ws_grep", "ws_glob"}
    authority = TaskExecutionAuthority(units=None, authority=None, clock=None)
    authority.image_digest = "sha256:" + "0" * 64
    run = type("Run", (), {"scope": type("Scope", (), {"model_dump": lambda self, mode: {"deadline": "2030-01-01T00:00:00+00:00"}})()})()
    task = {"task_id": "task_x", "revision": 0, "objective": workbench.OBJECTIVE}
    facts = authority.workbench_facts(run, task, {"task": "task_x", "code": "print(1)"}, "run_code", policy_revision=3)
    assert facts["grant"] == {"key": workbench.GRANT_KEY, "decision": workbench.GRANT_DECISION,
                              "policy_revision": 3}   # review M1: never a person
    assert facts["requires_approval"] is False and facts["egress_hosts"] == [] and facts["execution_scope"]["egress_hosts"] == []
    assert facts["execution_scope"]["credential_refs"] == [] and facts["execution_scope"]["package_index"] is None
    for args in ({"task": "task_x", "code": "print(1)", "installation": "op"}, {"task": "task_x", "argv": ["rm", "-rf", "work"]},
                 {"task": "task_x", "argv": ["python"], "egress_hosts": ["example.com:443"]}):
        with pytest.raises(Exception, match="workbench"):
            authority.workbench_facts(run, task, args, "run_code" if "code" in args else "run_in_sandbox", policy_revision=3)
    assert workbench.FOLDER_BYTES == 256 * 1024 * 1024   # review I3: the playbook's folder bound
    playbook = _playbook("work-it-out-with-code")
    for said in ("need no card", "no network, no credential and no package install", "Files go under work/",
                 "at most 25 MiB", "whole folder 256 MiB", "at most 120 seconds", "reaches only the workbench's file tools",
                 "is refused", "lasts only for that run: keep a result with ws_write"):   # round 2 R3: no scratch offers
        assert said in playbook, said
    assert "no card is needed: no network, no credentials" in _flat(inspect.getdoc(make_code_tool(timeout_s=60.0).fn))


def _the_project_tree_only_reads():
    """WS-A: project_list and project_read are READ tools that never ask, label their output untrusted, and change nothing."""
    from brain import project_files
    for binding in (project_files.project_list, project_files.project_read):
        assert binding.spec.effect is EffectClass.READ and binding.spec.approval.kind == "never" and binding.spec.untrusted
    assert "work/" in dict(project_files.TREE) and all(not path.startswith("work/") or path == "work/" for path in project_files.PATHS)


def _a_trial_runs_only_the_made_up_world():
    """RF-18b: try_draft runs a draft only in the made-up test world: a draft that names a connection, a query, a custom tool, an MCP
    server, the ingest of new documents or the shop is refused before anything runs, and the trial's session is never a person's.
    Search over the draft's own documents (`retrieval`) is tried, on its documents of the workspace pinned into that world
    (tests/hosts/test_draft_trial_documents.py)."""
    from types import SimpleNamespace as NS
    from agentogami.hosts.draft_trial import unsupported
    from agentogami.hosts.home_conversation import RESERVED_SESSION_PREFIXES
    def spec(**kw):
        return NS(tools=NS(modules=kw.get("modules", ())), mcp=kw.get("mcp", {}), capabilities=kw.get("capabilities", {}),
                  skills=kw.get("skills", ()))
    assert unsupported(spec()) == []
    for kind in ("agentogami_kept_x", "agentogami_conn_x", "agentogami_tool_x", "agentogami_mcp_x"):
        assert unsupported(spec(modules=(kind,))), kind
    for name in ("knowledge", "woocommerce", "code_sandbox", "delegation", "sql", "web"):
        assert unsupported(spec(capabilities={name: {}})), name
    assert unsupported(spec(capabilities={"retrieval": {}})) == []
    assert unsupported(spec(mcp={"x": {}})) and unsupported(spec(skills=("s",)))
    assert "trial:" in RESERVED_SESSION_PREFIXES


CAPABILITY_FACTS = {
    "a trial of the unbuilt draft runs only in the made-up world and is never a person's session": _a_trial_runs_only_the_made_up_world,
    "the project tree's two tools only read and change nothing": _the_project_tree_only_reads,
    "connector writes exist: an approved write is a tool the client's staff approve on every call": _connector_writes_exist,
    "a custom tool may change things when it declares side_effects true, and then asks the client each call": _custom_tools_may_write,
    "named SQL queries are read-only; no SQL writes exist": _named_queries_are_read_only,
    "the dry runs only read: real rows capped at 1,000 in a read-only transaction, and no connector write is sent": _dry_runs_read_and_never_write,
    "a try's rows and API answers are kept in the conversation's record; no text says otherwise": _what_happens_to_client_data_is_said_truly,
    "a run may search the web ten times": _web_search_is_capped_at_ten_a_run,
    "no messaging, phone or email channel adapter exists in the engine; email only leaves as an approved send_email":
        _no_channel_adapter_exists_anywhere_in_the_engine,
    "an email is plain text with no attachment, and the export carries the email capability":
        _email_sends_plain_text_from_this_platform_only,
    "the designer's workbench needs no card, has no network and is bounded": _the_workbench_is_cardless_offline_and_bounded,
    "a live agent on this server has its writes decided by the client's staff in the Studio's Inbox":
        _a_live_agent_on_this_server_has_its_writes_decided_in_the_studio_inbox,
}


@pytest.mark.parametrize("fact", sorted(CAPABILITY_FACTS))
def test_each_capability_fact_still_holds_in_the_code(fact):
    CAPABILITY_FACTS[fact]()


# ---- half 2: the text ---------------------------------------------------------------------------------------------------

# Every denial sentence found today, checked against the code (RF-05, 2026-11-13). The key is the whole normalised sentence, as
# `_sentences` cuts it (equality, not a substring: a wrong clause cannot ride behind a verified one); the value is why it is true.
VERIFIED_DENIALS = {
    # step 2: a custom tool runs only in a sandbox with no network, and one that changes things is refused before any key
    # is read (hosts/custom_tools.CustomTools.call, `sandbox_no_network`); connector writes still run (step 5 of the playbook)
    "A tool that changes things in the client's system or calls it does not run yet:":
        "hosts/custom_tools.CustomTools.call refuses a write when its runner has no network (sandbox_no_network)",
    # reworded it (propose_cases makes real-data cases; "recorded real WooCommerce reads" led a live brain to mark the made-up
    # world's recorded reads as real data); the same code fact
    "Choosing cases Use client uploads first, then ingested knowledge with exact page citations, then propose_cases over approved task-scoped bounded real SQL samples and the shop's captured real reads (HTTP sources are not available).":
        "a case's real-data sample comes only from upload, sql, knowledge or woocommerce sources: hosts/quality_generation.py:165 refuses other kinds",
    "The platform's own cases about tool results, approvals and budget say nothing about an agent whose tools only read:":
        'about the test report for an agent with only read tools, not about the platform',
    'When it says not available yet:':
        "the status line's own Go live fact decides (phases.py); the playbook only repeats it",
    'Go live is not available on this server yet, so promise no chat page, snippet or API.':
        "the status line's own Go live fact decides (phases.py); the playbook only repeats it",
    # The sentence lost "and, for a database, its exact destination" (the card asks the client for the address)
    'the non-secret service, kind and scope (read only unless the need is a write).':
        "a credential card's scope: read unless the need is a write (record_connection_need)",
    'By default it only reads and gets no key.':
        'a custom tool reads unless its manifest says side_effects true (agentogami/custom_tools.py)',
    'a fixed read-only query the client approves. --- # Named queries The agent reads a database through fixed queries the client approves, or, for a team agent, through its own SELECTs over exactly the tables and columns the client approved (see the last section).':
        'named and free SQL are read-only (the named-queries fact; READ ONLY transactions in adapters/sql;  free SQL '
        'reads only the approved list, adapters/sql/free.py)',
    "The connection must exist and pass test_connection (see the connections playbook). introspect_database shows the tables, keys and the tenant column. 2. propose_named_query with the connection's credential ref, a name, ONE read-only SELECT (or WITH) with named binds like %(floor)s declared with their types, and the tenant column.":
        'named SQL queries are read-only (the named-queries fact; READ ONLY transactions in adapters/sql)',
    'For an agent that only reads:':
        'about an agent whose tools are all reads, not about the platform',
    'say it cannot change anything and where the person can.':
        'about an agent whose tools are all reads, not about the platform',
    'You cannot take or change orders.':
        'an example instruction for a shop agent with no write tool',
    'The agent runs it with terminal from the read-only folder under /skills/ in its sandbox, which has Python 3 with numpy and pandas, no network and no keys.':
        "a skill's own folder is mounted read-only in the sandbox: a different thing from a connector",
    'each optional part is usable, needs configuration, planned or unavailable, plus the research snapshot.':
        'status words of the module cards (research_what_is_built), decided per card',
    'ask which system holds them, then name the non-secret service, kind, scope (read-only unless a write is the need) and, for a database, its exact destination.':
        "a credential card's scope: read unless the need is a write (record_connection_need)",
    # P13's text of the same tool (the address is the client's, on the card)
    'ask which system holds them, then name the non-secret service, kind and scope (read-only unless a write is the need);':
        "a credential card's scope: read unless the need is a write (record_connection_need)",
    'do not call it for one, and end your turn after you ask them to attach them in the chat with "Attach files" ("پیوست فایل") and "Add to my agent\'s knowledge" ("به دانش دستیارم اضافه شود") ticked (unticked, you only read it).':
        'about the upload checkbox, not a platform capability',
    'a tool is read-only only when the server says so, every other tool asks the client in plain words on each call.':
        'an MCP tool is read only when the server says so; every other one asks on each call',
    'By default it only reads (side_effects false) and gets no key.':
        'a custom tool reads unless its manifest says side_effects true (agentogami/custom_tools.py)',
    'Ask the read-only critic why the cases of one FINISHED evaluation failed.':
        'the critic changes nothing: it reads one finished evaluation',
    "Propose a fixed read-only query on one of the client's stored database connections (the credential ref from record_connection_need;":
        'named SQL queries are read-only (the named-queries fact; READ ONLY transactions in adapters/sql)',
    "Propose a fixed read-only query on one of the client's stored database connections;":
        'named SQL queries are read-only (the named-queries fact; READ ONLY transactions in adapters/sql)',
    'workspace_id, name, status (draft, building, ready = built but not live yet, live, needs_you, unavailable), committed version, live_version (the version that serves;':
        "the build card's own fact, about a version",
    'attach them in the chat with "Attach files" ("پیوست فایل") and "Add to my agent\'s knowledge" ("به دانش دستیارم اضافه شود") ticked (unticked, you only read it).':
        'about the upload checkbox, not a platform capability',
    'the default stays 8,192 (`kernel.BRAIN_MAX_OUTPUT_TOKENS`), and the platform has no signal for "writes files" (a built agent has no file tool and G4\'s hands files over as text), so the designer says so with `set_model`, and the text of `propose_agent_ops` below is where it is told.':
        "a note on the platform's output signal, not a denial of a capability",
    'purpose not yet confirmed by the client':
        "a status fact about the client's own confirmation",
    'exact specification not yet approved by the client':
        "a status fact about the client's own approval",
    'source not yet added or skipped by the client:':
        'a status fact about a source',
    'not available yet (agents are not served here).':
        "the status line's own Go live fact decides (phases.py)",
    # WS-A: each project tree tool says what it is not for; both are EffectClass.READ (brain/project_files.py), and the workbench
    # files have their own tools (capabilities/tasks/workbench.py FILE_TOOLS)
    'Not for workbench files (ws_list), and not a way to change anything.':
        'project_list is a READ tool (brain/project_files.py); workbench files are listed by ws_list',
    'Not for workbench files (ws_read), and not a way to change anything.':
        'project_read is a READ tool (brain/project_files.py); workbench files are read by ws_read',
}


def _is_verified(sentence: str) -> bool:
    return sentence in VERIFIED_DENIALS


def test_no_playbook_or_prompt_sentence_denies_a_capability_the_code_has_unless_it_is_verified():
    unverified = [(where, sentence) for where, text in _texts().items() for sentence in _denials(text)
                  if not _is_verified(sentence)]
    assert not unverified, ("a sentence denies a capability: check it against the code, then list it in VERIFIED_DENIALS "
                            "or reword it:\n" + "\n".join(f"{where}: {sentence}" for where, sentence in unverified))


def test_the_connections_playbook_says_writes_exist_who_decides_on_each_door_and_the_live_server_limit():
    body = _playbook("connections")
    assert "not made into tools" not in body
    for needed in ("operations", "POST, PUT, PATCH, DELETE", "list in operations the reads you want and the write",
                   "waits for a person's approval", "never sent again", "an anonymous one too", "only the client's staff decide",
                   "made-up copy of the API", "in Studio the client's staff, on the appliance and in an exported agent the people "
                   "who run it", "decide a live agent's writes in the Studio's Inbox, under Live agents",
                   "needs a Stop and a Start first",
                   "before they choose a write for a live agent"):
        assert needed in body, needed
    # step 2: the designed-tool door's truth changed (its sandbox has no network): a designed tool that changes things
    # or calls out does not run, and writes go through a connector, where the approval rule above applies
    assert "calls it does not run yet: use a connector for that (step 5)" in body
    # the live-server sentence is tied to the status line's own Go live fact, which must still say this
    assert any("Go live on this server: chat page and API" in text for text in _string_constants(BRAIN / "src" / "brain" / "phases.py"))
    assert '"Go live on this server: chat page and API"' in body


MISSED_BEFORE = (
    # the old playbook sentence, and a copy hidden behind a verified clause (a semicolon before a lowercase word)
    "Operations that change data are not made into tools yet; say so plainly if the client needs one.",
    "By default it only reads; connector writes are not made into tools yet.",
    "By default it only reads and gets no key; connector writes are not made into tools yet.",
    # the five sentences the first review's author ran past the old scan
    "Connectors are read-only.",
    "The agent can't create or update records in the client's API.",
    "Connector tools are limited to GET requests.",
    "The engine cannot write to the client's system yet.",
    "A connector can only look things up; it never sends a change.",
    # the same wrong claim in other words
    "The agent cannot change anything in their shop; writes are unavailable.",
    "A connector is read-only, so the agent can't update the customer's record.",
    "The agent can only look things up; it cannot send an order to the API.",
    "Connectors only GET data for now.",
    "The platform cannot create records in a client's system.",
)

TRUE_AND_NOT_FLAGGED = (
    # the two the first review found flagged although they are true: a write waits for a person
    "No key reaches the code, and writes wait for a card.",
    "A tool never changes data unless staff approve it.",
)


@pytest.mark.parametrize("text", MISSED_BEFORE)
def test_the_denial_scan_catches_the_old_sentence_and_every_reworded_or_hidden_copy(text):
    flagged = [sentence for sentence in _denials(text) if not _is_verified(sentence)]
    assert flagged, text


@pytest.mark.parametrize("text", TRUE_AND_NOT_FLAGGED)
def test_a_true_sentence_that_says_a_write_waits_for_a_person_is_not_a_denial(text):
    assert not list(_denials(text)), text


def test_a_verified_denial_matches_the_whole_sentence_not_a_part_of_it():
    # the loophole: an allow-listed fragment must not carry a different clause along with it
    assert _is_verified("By default it only reads and gets no key.")
    assert not _is_verified("By default it only reads and gets no key; connector writes are not made into tools yet.")
    assert all(not _is_verified(sentence) for sentence in _sentences("By default it only reads; connector writes are not made into tools yet."))


def test_every_built_in_playbook_and_linked_file_reaches_the_designer_whole():
    # a playbook cut to its first 1,500 characters was followed as if it were the whole: every SKILL.md and linked file
    # the brain ships, in every profile, is under the result limit of the tool that returns it, with room for the label
    from pydantic_ai.messages import ToolReturnPart
    from agentogami.capabilities.skills.loader import INVOKE_SKILL, SKILL_VIEW
    from agentogami.kernel.dispatch.spill import result_limit, result_tokens
    seen = 0
    for path in sorted((BRAIN / "skills").rglob("*.md")):
        spec = INVOKE_SKILL if path.name == "SKILL.md" else SKILL_VIEW
        part = ToolReturnPart(tool_name=spec.name, content=path.read_text("utf-8"), tool_call_id="call-1")
        assert result_tokens(part, untrusted=spec.untrusted) + 1_500 <= result_limit(spec), path
        seen += 1
    assert seen >= 20


# ---- SK-A1: the six built-in playbooks pass the skill lint an owner's brain skill passes ----------------------------------

# The two older playbooks are longer than the 900-word bound the two ones keep (test_prompt_p11.py); they are listed here,
# not edited (SK-A1 scope): a later item trims them. Nothing else may differ from an owner's skill.
KNOWN_LONG_PLAYBOOKS = {
    "test-an-agent": "written before the  bound; its procedure carries the  case rules the test above requires",
    "connections": "written before the  bound; it carries the WR1 write rules test_the_connections_playbook_... requires",
}


def test_the_six_playbooks_pass_the_skill_lint_except_the_two_known_long_ones():
    from agentogami.capabilities.skills.lint import lint_catalog, lint_skill
    from agentogami.testing.brain_census import CLASSES
    entries = []
    for name in kernel.P12_PLAYBOOKS:   # RF-23: and p12's after-a-self-test
        text = (BRAIN / "skills" / name / "SKILL.md").read_text("utf-8")
        verdict = lint_skill(name, {"SKILL.md": text}, known_tools=frozenset(CLASSES), verified_denials=VERIFIED_DENIALS)
        rules = {finding.rule for finding in verdict.findings}
        assert rules == ({"body_words"} if name in KNOWN_LONG_PLAYBOOKS else set()), (name, verdict.findings)
        entries.append((verdict.name, verdict.description))
    assert lint_catalog(entries) == []
    # without the allow-list a built-in's verified denials would be refused, as an owner's skill's are
    text = (BRAIN / "skills" / "named-queries" / "SKILL.md").read_text("utf-8")
    assert {f.rule for f in lint_skill("named-queries", {"SKILL.md": text}, known_tools=frozenset(CLASSES)).findings} == {"denial"}
