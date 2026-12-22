"""T02.13: the single-writer map and the static check behind it (work item 02.13; state-events.md section
4 "Single-writer map" L45-L58, section 6 T02.13; design section 8.1 L775-798: "only the listed writer
writes it").

`agentogami.kernel.state.writers.WRITERS` tags each stage-2 table with the component that writes it, and
`single_writer_scan.py` proves that kernel DML on a table appears only in its writer's package. The first
test pins the map to the spec, the second runs the scan on the real tree, and the rest plant a violation
in a synthetic tree in `tmp_path` and demand that the scan reports it (Hermes's sabotage self-check: a
gate that has never been seen to fail may be reading nothing), and that a clean writer is not reported.
No database is needed.

Pattern from hermes-agent@0a374d167 tests/hermes_state/test_no_locked_readers_gate.py:
test_gate_detects_a_locked_reader (L242: a synthetic module with one innocent and several guilty
methods, and the exact set the gate must flag), with changes: one planted module per case, so a case
that fails names itself, and the clean cases sit beside the guilty ones.
"""

from __future__ import annotations

from pathlib import Path

import pytest

import single_writer_scan as scan
from agentogami.kernel.state import tables
from agentogami.kernel.state.writers import WRITERS

REPO = Path(__file__).resolve().parents[3]

# state-events.md section 4, the "Writer" column of the single-writer map (L47-L59), for the stage-2
# tables and migration 0002's (spec 03 section 4.1 L58-60, item 03.01). Design section 8.1 L779-791 says
# the same. `history_projections` (spec 04; state-events.md L60) comes with its own item.
EXPECTED_WRITERS = {
    "spec_snapshots": "compose",  # L47
    "run_requests": "runtime",  # L48
    "workspace_lifecycle": "runtime",  # D263/D272 scoped maintenance decision
    "erased_runs": "runtime",  # D272 0030 erased-run receipts
    "artifact_write_intents": "dispatch",  # D272 0030 private pending-write ownership
    "runs": "runtime",  # L49
    "run_segments": "runtime",  # L50
    "messages": "runtime",  # L51
    "message_tool_calls": "runtime",  # L52
    "budget_scopes": "budget",  # L53
    "budget_caps": "budget",  # migration 0043: the operator's caps
    "google_invites": "policy",  # migration 0044: the people the admin invited from the panel
    "account_members": "policy",  # migration 0065: the people invited into an account
    "agent_addresses": "policy",  # migration 0046: a live agent's public slug
    "developer_keys": "policy",  # migration 0046: the alk_ keys (sha256 only)
    "developer_key_days": "policy",  # migration 0046: the per-day request counts
    "approval_rules": "policy",  # migration 0058: the staff's approval rules
    "reservations": "budget",  # L54
    "outbox_events": "events",  # L55
    "event_sequences": "events",  # L56
    "policy_revisions": "policy",  # L57
    "artifacts": "dispatch",  # L58
    "attachment_sources": "dispatch",  # 04.39 / migration 0005
    "operations": "dispatch",  # L59; spec 03 L58
    "approvals": "policy",  # L59; spec 03 L59
    "session_grants": "policy",  # L59; spec 03 L60
    "history_projections": "context",  # spec 04 section 4.5, 04.70; design 8.1
}


def test_single_writer_map_matches_design() -> None:
    """The map equals the spec's table map for the stage-2 tables, and every table the metadata declares
    has exactly one writer: a table added to `tables.py` without a writer fails here, and so does a
    stale name left in the map."""
    assert dict(WRITERS) == EXPECTED_WRITERS
    assert set(tables.metadata.tables) == set(WRITERS), "a table without a writer, or a writer without a table"
    assert all(isinstance(writer, str) for writer in WRITERS.values()), "one writer per table, not a list"
    for writer in set(WRITERS.values()):
        assert (REPO / "agentogami" / "kernel" / writer / "__init__.py").is_file(), f"{writer!r} is no kernel package"
    # The scan reads `tables.runs` as the table `runs`: the module attribute is the table's name.
    for name, table in tables.metadata.tables.items():
        assert getattr(tables, name) is table, name
    with pytest.raises(TypeError):
        WRITERS["runs"] = "budget"  # type: ignore[index]  # read-only


def test_kernel_dml_only_in_writer_package() -> None:
    """No module under `agentogami/kernel/` writes a table whose writer is another component. The scan must
    have seen real DML: dispatch's `artifacts` insert is in the tree, so a scan that reads nothing fails; and
    so are 03.01's row writes of `operations` (dispatch) and `approvals` and `session_grants` (policy)."""
    violations = scan.scan_single_writer(REPO, WRITERS)
    assert violations == [], "kernel DML outside its table's writer package:\n" + "\n".join(violations)
    seen = {write.table for write in scan.find_writes(REPO, WRITERS)}
    assert {"artifacts", "attachment_sources", "operations", "approvals", "session_grants", "history_projections"} <= seen, f"the scan read no kernel DML: {seen}"
    # The scan reads policy's developer-key writes (a tuple-unpacked table alias hides a write from it: ratchet)
    assert {"agent_addresses", "developer_keys", "developer_key_days"} <= seen, f"the scan misses policy's developer-key DML: {seen}"


# --- the sabotage self-checks: each case plants one module in a synthetic kernel tree ---

OPAQUE = "<opaque SQL>"


def plant(root: Path, relpath: str, source: str) -> None:
    path = root / relpath
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(source, encoding="utf-8", newline="\n")


def report(relpath: str, line: int, table: str) -> str:
    """The line the scan must print for a write at `relpath:line` (the component is the first folder under
    `agentogami/kernel/`, or `(kernel root)` for a file directly in it)."""
    parts = relpath.split("/")
    component = parts[2] if len(parts) > 3 else "(kernel root)"
    return f"{relpath}:{line}: {component} writes {table} (writer: {EXPECTED_WRITERS[table]})"


def scanned(root: Path) -> list[str]:
    """The scan's output, with the opaque-SQL advice cut off, so a case compares `path:line: ... writes X`."""
    return [v.partition(" (writer: unknown)")[0] if OPAQUE in v else v for v in scan.scan_single_writer(root, WRITERS)]


BAD = "agentogami/kernel/budget/bad.py"
HEAD = "from sqlalchemy import delete, insert, text, update\nfrom agentogami.kernel.state import tables\n\n\n"
OPAQUE_REPORT = f"{BAD}:" + "{line}: budget writes " + OPAQUE

# (id, source after HEAD, expected reports as (line, table or OPAQUE)); HEAD is 4 lines, so code starts on line 5.
GUILTY = [
    pytest.param("insert(tables.attachment_sources)", [(5, "attachment_sources")], id="attachment-source-wrong-writer"),
    pytest.param("insert(tables.runs).values(status='x')", [(5, "runs")], id="core-insert"),
    pytest.param("update(tables.runs).values(status='x')", [(5, "runs")], id="core-update"),
    pytest.param("delete(tables.runs)", [(5, "runs")], id="core-delete"),
    pytest.param("tables.runs.update().values(status='x')", [(5, "runs")], id="table-method-update"),
    pytest.param("tables.runs.insert()", [(5, "runs")], id="table-method-insert"),
    pytest.param("tables.runs.delete()", [(5, "runs")], id="table-method-delete"),
    pytest.param(
        "from sqlalchemy.dialects.postgresql import insert as pg_insert\n"
        "pg_insert(tables.runs).on_conflict_do_nothing()",
        [(6, "runs")],
        id="postgres-dialect-insert",
    ),
    pytest.param(
        "from agentogami.kernel.state.tables import runs as r\ninsert(r)", [(6, "runs")], id="aliased-table-import"
    ),
    pytest.param("from agentogami.kernel.state.tables import messages\ndelete(messages)", [(6, "messages")], id="from-import"),
    pytest.param("from agentogami.kernel.state import tables as t\ndelete(t.runs)", [(6, "runs")], id="aliased-module"),
    pytest.param("import agentogami.kernel.state.tables\nupdate(agentogami.kernel.state.tables.runs)", [(6, "runs")], id="dotted"),
    pytest.param("insert(tables.metadata.tables['runs'])", [(5, "runs")], id="metadata-subscript"),
    pytest.param("runs = tables.runs\nupdate(runs)", [(6, "runs")], id="local-alias"),
    pytest.param(
        "for t in (tables.runs, tables.messages):\n    delete(t)", [(6, "messages"), (6, "runs")], id="loop-over-tables"
    ),
    pytest.param("text(\"UPDATE runs SET status = 'failed'\")", [(5, "runs")], id="raw-update"),
    pytest.param("text('insert into \"public\".\"runs\" (run_id) values (1)')", [(5, "runs")], id="raw-insert-quoted-schema"),
    pytest.param("text('DELETE FROM  public.runs WHERE true')", [(5, "runs")], id="raw-delete"),
    pytest.param("text('MERGE INTO runs USING t ON true')", [(5, "runs")], id="raw-merge"),
    pytest.param('SQL = """\nselect 1;\ndelete\n  from runs\n"""', [(7, "runs")], id="raw-multiline-without-text"),
    pytest.param(
        "text(f\"UPDATE runs SET status = '{status}'\")", [(5, "runs"), (5, OPAQUE)], id="f-string-names-the-table"
    ),
    pytest.param('text(f"UPDATE {table} SET x = 1")', [(5, OPAQUE)], id="f-string-opaque-table"),
    pytest.param("text(sql)", [(5, OPAQUE)], id="variable-in-text"),
    pytest.param("from sqlalchemy import text as sql_text\nsql_text(query)", [(6, OPAQUE)], id="aliased-text"),
    pytest.param("conn.exec_driver_sql(sql)", [(5, OPAQUE)], id="variable-in-exec-driver-sql"),
    pytest.param("session.execute('UPDATE ' + table + ' SET x = 1')", [(5, OPAQUE)], id="concatenation-in-execute"),
    pytest.param("session.execute(sql)", [(5, OPAQUE)], id="variable-in-execute"),
    pytest.param("runtime.execute(sql, params)", [(5, OPAQUE)], id="runtime-execute-with-more-than-a-lease"),
    pytest.param("async def f(uow, stmt):\n    runtime = uow.session\n    await runtime.execute(stmt)\n", [(7, OPAQUE)],
                 id="session-renamed-runtime"),
    pytest.param("async def f(self, stmt):\n    await self._runtime.execute(stmt)\n", [(6, OPAQUE)],
                 id="self-runtime-execute-statement"),
    pytest.param("async def f(case, lease):\n    await case.target.runtime.execute(lease)\n", [(6, OPAQUE)],
                 id="lease-call-outside-the-audited-site"),
    pytest.param("insert(table_by_name(name))", [(5, OPAQUE)], id="dml-on-an-unresolved-table"),
    pytest.param("text(sql)  # writer-check: runs", [(5, "runs")], id="hatch-names-another-components-table"),
    pytest.param("text(sql)  # writer-check: no_such_table", [(5, OPAQUE)], id="hatch-with-an-unknown-table"),
    pytest.param("text(sql)  # writer-check runs", [(5, OPAQUE)], id="hatch-without-the-colon"),
]


@pytest.mark.parametrize(("body", "expected"), GUILTY)
def test_single_writer_scan_reports_budget_writing_runs(tmp_path: Path, body: str, expected: list[tuple[int, str]]) -> None:
    """`runs` is runtime's. Budget writing it in any of these forms is reported as `path:line: budget writes
    runs (writer: runtime)`; SQL the scan cannot read is reported unless a hatch names the table."""
    plant(tmp_path, BAD, HEAD + body + "\n")
    want = [OPAQUE_REPORT.format(line=line) if table == OPAQUE else report(BAD, line, table) for line, table in expected]
    assert scanned(tmp_path) == want


def test_a_hatch_may_name_a_capability_table_only_for_its_namespace_writer(tmp_path: Path) -> None:
    """The tasks capability's own writer receives its tables as arguments (it may not
    import the host schema), so its dynamic inserts name `cap_tasks.<table>`; the same hatch in a host is a foreign
    write, and an unknown namespace grants nothing."""
    body = "from sqlalchemy import insert\ninsert(schema['tasks'])  # writer-check: cap_tasks.tasks\n"
    plant(tmp_path, "agentogami/capabilities/tasks/host_rows.py", body)
    plant(tmp_path, "agentogami/kernel/runtime/ok.py", HEAD + "update(tables.runs)\n")
    assert scan.scan_single_writer(tmp_path, WRITERS) == []
    plant(tmp_path, "agentogami/hosts/borrowed.py", body)
    plant(tmp_path, "agentogami/capabilities/tasks/unknown.py",
          "from sqlalchemy import insert\ninsert(schema['x'])  # writer-check: cap_nowhere.x\n")
    assert scan.scan_single_writer(tmp_path, WRITERS) == [
        'agentogami/capabilities/tasks/unknown.py:2: capabilities/tasks writes <opaque SQL> (writer: unknown): '
        'name the table with "# writer-check: <table>"',
        "agentogami/hosts/borrowed.py:2: hosts writes cap_tasks.tasks (writer: capabilities/tasks)"]


def test_single_writer_scan_opaque_report_names_the_hatch(tmp_path: Path) -> None:
    plant(tmp_path, BAD, HEAD + "text(sql)\n")
    assert scan.scan_single_writer(tmp_path, WRITERS) == [
        f'{BAD}:5: budget writes {OPAQUE} (writer: unknown): name the table with "# writer-check: <table>"'
    ]


CLEAN = [
    ("agentogami/kernel/dispatch/attachments.py", HEAD + "insert(tables.attachment_sources)\n"),
    # runtime writes its own tables, in every form.
    ("agentogami/kernel/runtime/ok.py", HEAD + "update(tables.runs)\ntables.run_segments.insert()\ndelete(tables.messages)\n"),
    ("agentogami/kernel/runtime/sql.py", HEAD + "text(\"UPDATE runs SET status = 'x'\")\ntext('INSERT INTO message_tool_calls VALUES (1)')\n"),
    # A hatch that names the writer's own table clears dynamic SQL.
    ("agentogami/kernel/runtime/dynamic.py", HEAD + "text(f'UPDATE runs SET {cols}')  # writer-check: runs\ntext(sql)  # writer-check: run_requests\n"),
    # budget writes its own, including an upsert: `DO UPDATE SET` names no table.
    ("agentogami/kernel/budget/own.py", HEAD + "update(tables.budget_scopes)\ntext('INSERT INTO budget_scopes (k) VALUES (1) ON CONFLICT (k) DO UPDATE SET k = 2')\n"),
    # Any component reads any table (design section 8.1 L798).
    ("agentogami/kernel/budget/reads.py", HEAD + "stmt = select(tables.runs)\nsession.execute(stmt)\nsession.execute(select(tables.runs))\ntext('SELECT * FROM runs FOR UPDATE')\ntext('SELECT 1')\n"),
    # Words that are not DML: list.insert, dict.update, a table named in prose or in a docstring or comment.
    ("agentogami/kernel/budget/words.py", '"""Never UPDATE runs here: runtime owns it."""\n' + HEAD + 'names.insert(0, "runs")\nd.update({"runs": 1})\n# DELETE FROM runs would be wrong\ndef f():\n    """INSERT INTO runs is runtime\'s."""\n'),
    # A table that is not on the map is not this check's.
    ("agentogami/kernel/budget/elsewhere.py", HEAD + "text('UPDATE capability_notes SET x = 1')\n"),
    # Migrations are DDL (and the seed rows the schema needs): the revision files are the schema, not a writer.
    ("agentogami/kernel/state/migrations/versions/0002_x.py", "op.execute('UPDATE runs SET revision = 0')\nop.execute(f'DELETE FROM {name}')\n"),
]


def test_single_writer_scan_passes_a_clean_tree(tmp_path: Path) -> None:
    """Writers of their own tables, readers of anyone's, prose and migrations: none is a violation. The
    migration folder is skipped because a revision is DDL and may seed any table it creates."""
    for relpath, source in CLEAN:
        plant(tmp_path, relpath, source)
    assert scan.scan_single_writer(tmp_path, WRITERS) == []
    seen = {(write.path, write.table) for write in scan.find_writes(tmp_path, WRITERS)}
    assert ("agentogami/kernel/runtime/ok.py", "runs") in seen, "the clean writer was not even read"


def test_single_writer_scan_state_and_kernel_root_write_nothing(tmp_path: Path) -> None:
    """state holds no business rules (design section 4.3 L318) and has no table: its repositories only
    read. A file directly in `agentogami/kernel/` belongs to no component."""
    plant(tmp_path, "agentogami/kernel/state/repo.py", HEAD + "update(tables.runs)\n")
    plant(tmp_path, "agentogami/kernel/helpers.py", HEAD + "delete(tables.messages)\n")
    assert scanned(tmp_path) == [
        report("agentogami/kernel/helpers.py", 5, "messages"),
        report("agentogami/kernel/state/repo.py", 5, "runs"),
    ]


def test_single_writer_scan_reports_in_path_and_line_order(tmp_path: Path) -> None:
    plant(tmp_path, "agentogami/kernel/policy/b.py", HEAD + "delete(tables.runs)\n")
    plant(tmp_path, "agentogami/kernel/budget/a.py", HEAD + "update(tables.runs)\n\n\ndelete(tables.artifacts)\n")
    assert scanned(tmp_path) == [
        report("agentogami/kernel/budget/a.py", 5, "runs"),
        report("agentogami/kernel/budget/a.py", 8, "artifacts"),
        report("agentogami/kernel/policy/b.py", 5, "runs"),
    ]


@pytest.mark.parametrize(("extra", "table"), [
    ("", None),
    ("session.execute(sql)", None),
    ("from sqlalchemy import insert\nfrom agentogami.kernel.state import tables\ninsert(tables.runs)", "runs"),
])
def test_memory_file_port_does_not_exempt_sql_from_writer_scan(tmp_path: Path, extra: str, table: str | None) -> None:
    """Real file callbacks scan clean, but SQL added in that same module is still rejected."""
    relpath = "agentogami/capabilities/memory/adapter.py"
    source = (REPO / relpath).read_text(encoding="utf-8")
    (tmp_path / "agentogami/kernel").mkdir(parents=True)
    plant(tmp_path, relpath, source + extra + "\n")
    writes = scan.find_writes(tmp_path, WRITERS)
    expected = [(source.count("\n") + extra.count("\n") + 1, table)] if extra else []
    assert [(write.line, write.table) for write in writes] == expected
    assert len(scan.scan_single_writer(tmp_path, WRITERS)) == len(expected)


STARTER = REPO / "agentogami/hosts/quality_starter.py"
LEASE_SITE = "                    await case.target.runtime.execute(lease)\n"


def _starter_violations(tmp_path: Path, source: str, relpath: str = "agentogami/hosts/quality_starter.py") -> list[str]:
    (tmp_path / "agentogami/kernel").mkdir(parents=True)
    plant(tmp_path, relpath, source)
    return scan.scan_single_writer(tmp_path, WRITERS)


def test_quality_starter_lease_call_is_the_only_exempt_runtime_execute(tmp_path: Path) -> None:
    """The one `case.target.runtime.execute(lease)` in `Execution.execute(self, lease)` hands the Runtime a run
    lease. It is proven by exact site, not by name: the real file scans clean, and any change to the site loses it."""
    source = STARTER.read_text(encoding="utf-8")
    assert source.count(LEASE_SITE) == 1 and source.count("class Execution:\n") == 1
    assert _starter_violations(tmp_path, source) == []


@pytest.mark.parametrize(("before", "after", "relpath"), [
    pytest.param(LEASE_SITE, LEASE_SITE, "agentogami/hosts/quality_other.py", id="other-file"),
    pytest.param("            async def execute(self,lease):\n", "            async def run(self,lease):\n",
                 "agentogami/hosts/quality_starter.py", id="other-function"),
    pytest.param("class Execution:\n", "class Execute:\n", "agentogami/hosts/quality_starter.py", id="other-class"),
    pytest.param("            async def execute(self,lease):\n", "            async def execute(self,stmt):\n",
                 "agentogami/hosts/quality_starter.py", id="other-parameter"),
    pytest.param(LEASE_SITE, "                    await case.target.runtime.execute(case.record)\n",
                 "agentogami/hosts/quality_starter.py", id="other-argument"),
    pytest.param(LEASE_SITE, "                    lease = case.record\n" + LEASE_SITE,
                 "agentogami/hosts/quality_starter.py", id="parameter-rebound"),
    pytest.param(LEASE_SITE, "                    await case.session.execute(lease)\n",
                 "agentogami/hosts/quality_starter.py", id="other-receiver"),
    pytest.param(LEASE_SITE, "                    await case.target.runtime.execute(lease); await case.uow.session.execute(case.stmt)\n",
                 "agentogami/hosts/quality_starter.py", id="second-call-on-the-same-line"),
    pytest.param(LEASE_SITE, LEASE_SITE + "                    async def inner(lease):\n"
                 "                        await case.target.runtime.execute(lease)\n"
                 "                    await inner(case.stmt)\n",
                 "agentogami/hosts/quality_starter.py", id="nested-async-def"),
    pytest.param(LEASE_SITE, LEASE_SITE + "                    f = lambda lease: case.target.runtime.execute(lease)\n"
                 "                    await f(case.stmt)\n",
                 "agentogami/hosts/quality_starter.py", id="lambda"),
    pytest.param(LEASE_SITE, "                    case.target.runtime = case.uow.session\n" + LEASE_SITE,
                 "agentogami/hosts/quality_starter.py", id="receiver-rebound"),
    pytest.param(LEASE_SITE, "                    case = case.other\n" + LEASE_SITE,
                 "agentogami/hosts/quality_starter.py", id="case-rebound"),
])
def test_quality_starter_lease_exemption_is_lost_when_the_site_changes(tmp_path: Path, before: str, after: str, relpath: str) -> None:
    source = STARTER.read_text(encoding="utf-8")
    assert source.count(before) == 1
    found = _starter_violations(tmp_path, source.replace(before, after), relpath)
    assert any(OPAQUE in line for line in found), found


def test_ast_pin_form_ignores_what_only_some_python_versions_emit() -> None:
    """The digest pins hash `stable_ast_dump`, never `ast.dump` (3.12 adds empty `type_params`, 3.13 omits
    empty fields). The same code gives one dump however a version spells its empty fields, and a real
    change still changes it."""
    import ast
    function = ast.parse("async def f(self, lease):\n    await x.execute(lease)\n").body[0]
    plain = scan.stable_ast_dump(function)
    function.type_params = []          # what 3.12 adds
    function.type_comment = None       # what older versions carry
    function.returns = None
    function.args.vararg = None
    assert scan.stable_ast_dump(function) == plain
    function.type_params = [ast.Name(id="T", ctx=ast.Load())]
    assert scan.stable_ast_dump(function) == plain, "version-specific fields are never part of a pin"
    changed = ast.parse("async def f(self, lease):\n    await x.execute(lease2)\n").body[0]
    assert scan.stable_ast_dump(changed) != plain
    assert scan.stable_ast_dump(ast.parse("x = 1")) != scan.stable_ast_dump(ast.parse("x = None"))
    assert scan.stable_ast_dump(ast.parse("x = ''")) != scan.stable_ast_dump(ast.parse("x = None"))


# RF-18b (manager decision 3, N4): the trial of an unbuilt draft drives its own held run in its own test-world kernel, the second
# audited run-lease call. Proven by exact site and digest like the starter's; an unregistered site is opaque SQL again.
TRIAL = REPO / "agentogami/hosts/draft_trial.py"
TRIAL_SITE = "        await self.kernel.runtime.default.execute(lease)\n"


def test_the_draft_trial_lease_call_is_the_second_exempt_runtime_execute(tmp_path: Path) -> None:
    source = TRIAL.read_text(encoding="utf-8")
    assert source.count(TRIAL_SITE) == 1 and source.count("class DraftTrial:\n") == 1
    assert _starter_violations(tmp_path, source, "agentogami/hosts/draft_trial.py") == []


@pytest.mark.parametrize(("before", "after", "relpath"), [
    pytest.param(TRIAL_SITE, TRIAL_SITE, "agentogami/hosts/draft_trial_other.py", id="third-file"),
    pytest.param(TRIAL_SITE, TRIAL_SITE + "        await self.kernel.runtime.default.execute(lease)\n",
                 "agentogami/hosts/draft_trial.py", id="third-site-in-the-method"),
    pytest.param("    async def drive(self, lease):\n", "    async def run(self, lease):\n",
                 "agentogami/hosts/draft_trial.py", id="other-function"),
    pytest.param("class DraftTrial:\n", "class DraftTrials2:\n", "agentogami/hosts/draft_trial.py", id="other-class"),
    pytest.param(TRIAL_SITE, "        await self.kernel.runtime.default.execute(self.record)\n",
                 "agentogami/hosts/draft_trial.py", id="other-argument"),
    pytest.param(TRIAL_SITE, "        lease = self.record\n" + TRIAL_SITE, "agentogami/hosts/draft_trial.py", id="parameter-rebound"),
    pytest.param(TRIAL_SITE, "        await self.kernel.session.execute(lease)\n", "agentogami/hosts/draft_trial.py",
                 id="other-receiver"),
])
def test_the_draft_trial_exemption_is_lost_when_the_site_changes_or_a_third_appears(tmp_path: Path, before: str, after: str,
                                                                                    relpath: str) -> None:
    source = TRIAL.read_text(encoding="utf-8")
    assert source.count(before) == 1
    found = _starter_violations(tmp_path, source.replace(before, after), relpath)
    assert any(OPAQUE in line for line in found), found


def test_a_third_run_lease_call_in_another_host_file_is_opaque_sql(tmp_path: Path) -> None:
    """A third `runtime.execute(lease)` site in any other host file fails the scan: only registered sites are exempt."""
    third = ("class Trial:\n    async def drive(self, lease):\n        await self.kernel.runtime.default.execute(lease)\n")
    found = _starter_violations(tmp_path, third, "agentogami/hosts/another_trial.py")
    assert any(OPAQUE in line for line in found), found


EVAL_PATH = "agentogami/hosts/skill_eval.py"
EVAL_SITE = "        await self.kernel.runtime.default.execute(lease)\n"


def test_the_skill_eval_drive_is_exempt(tmp_path: Path) -> None:
    source = (REPO / EVAL_PATH).read_text(encoding="utf-8")
    assert source.count(EVAL_SITE) == 1
    assert _starter_violations(tmp_path, source, EVAL_PATH) == []


@pytest.mark.parametrize("before,after,path", [
    (EVAL_SITE, EVAL_SITE, "agentogami/hosts/other.py"),
    (EVAL_SITE, EVAL_SITE * 2, EVAL_PATH),
    (EVAL_SITE, "        lease = self.record\n" + EVAL_SITE, EVAL_PATH),
    (EVAL_SITE, "        await self.kernel.session.execute(lease)\n", EVAL_PATH),
    (EVAL_SITE, "        await self.kernel.runtime.default.execute(self.record)\n", EVAL_PATH),
    (EVAL_SITE, EVAL_SITE.rstrip() + "; await self.kernel.session.execute(lease)\n", EVAL_PATH),
    ("class SkillEvalTrial:", "class OtherTrial:", EVAL_PATH),
    ("def drive(self, lease)", "def other(self, lease)", EVAL_PATH),
    ("def drive(self, lease)", "def drive(self, lease, other=None)", EVAL_PATH),
])
def test_only_the_skill_eval_drive_site_is_exempt(tmp_path: Path, before, after, path):
    source = (REPO / EVAL_PATH).read_text(encoding="utf-8")
    assert source.count(before) == 1
    found = _starter_violations(tmp_path, source.replace(before, after), path)
    assert any(OPAQUE in line for line in found), found


def test_skill_eval_drive_does_not_exempt_actual_sql(tmp_path: Path) -> None:
    source = (REPO / EVAL_PATH).read_text(encoding="utf-8")
    sql = '        await self.kernel.session.execute("DELETE FROM runs")\n'
    found = _starter_violations(tmp_path, source.replace(EVAL_SITE, EVAL_SITE + sql), EVAL_PATH)
    assert any(OPAQUE in line for line in found), found
    assert any("writes runs (writer: runtime)" in line for line in found), found
