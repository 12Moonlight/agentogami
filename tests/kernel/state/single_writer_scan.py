"""The static check behind the single-writer map (work item 02.13; state-events.md section 4 L45-L58 and
T02.13; design section 8.1 L775-798): kernel DML on a table appears only in its writer's package.

`scan_single_writer(root, writers)` reads every `.py` under `<root>/agentogami/kernel/` and returns one line
per violation, `path:line: <component> writes <table> (writer: <writer>)`, sorted by path and line. A
file's component is its first folder under `agentogami/kernel/`; a file directly in `agentogami/kernel/`
writes nothing (its component is `(kernel root)`), and neither does `state`, which has no table in the
map. `agentogami/kernel/state/migrations/` is not scanned: a revision is DDL, and may seed any table it
creates, while the map governs the code that runs against the finished schema.

It finds a write in four ways:

- SQLAlchemy Core DML on a table of `agentogami.kernel.state.tables`: `insert(t)`, `update(t)`, `delete(t)`
  (the PostgreSQL dialect's `insert` too, under any import alias), and `t.insert()`, `t.update()`,
  `t.delete()`, where `t` is `tables.runs`, `from ... tables import runs [as r]`, `tables.metadata.tables
  ["runs"]`, a module alias, or a name or attribute bound to one of those (`runs = tables.runs`,
  `for t in (tables.runs, tables.messages)`).
- Raw SQL in a string literal, wherever it sits (inside `text(...)` or not): `INSERT INTO <t>`,
  `UPDATE <t>`, `DELETE FROM <t>`, `MERGE INTO <t>`, in any case, with `ONLY` and a schema, quoted or not.
  An f-string is read with each `{...}` as a placeholder, so `f"UPDATE {schema}.runs"` names `runs`.
  Docstrings are not SQL and are skipped.
- Opaque SQL, as Hermes's gate treats it: a `text(...)` or `exec_driver_sql(...)` whose argument is not a
  string literal, an `execute(...)` whose argument is an f-string, a concatenation, a `.format()` or
  `.join()` result or a variable not bound to a call, and a SQLAlchemy `insert/update/delete` of
  something the scan cannot resolve to a table. It cannot say which table such a call writes, so it is a
  violation unless its line carries `# writer-check: <table>`; the table then counts as written, and
  must be the component's own. Literal SQL needs no hatch, and a non-writing statement that must be
  dynamic should be a literal with bind parameters instead.

Limits, by design: the scan is per file and flow-insensitive (a name bound to a table anywhere in the file
is that table everywhere in it), it follows no call into another module (a helper that takes a table as a
parameter is opaque at its `insert(table)`), and it covers DML only (DDL such as `TRUNCATE` belongs to
migrations). The kernel uses SQLAlchemy Core, so the ORM's `session.add` and `merge` are not looked for.

Pattern from hermes-agent@0a374d167 tests/hermes_state/test_no_locked_readers_gate.py:_scan_locked_readers
(L145-218), with changes: Hermes parses its own state files with `ast` and classifies each statement under
the writer lock by the first word of its SQL literal, counting a statement whose SQL is a variable or an
f-string as unproven (L170-179, L205-215: "silently skipping these is how 5 readers hid from the first
version of this gate"); this scan classifies by table instead of by verb, flags the unproven SQL the same
way, and walks a whole tree. The per-line hatch is Hermes's `scripts/check_config_yaml_writers.py`
(`# config-writer: ok`, L40 and L68-72), made to name the table.
"""

from __future__ import annotations

import ast
import hashlib
import re
from collections.abc import Mapping
from pathlib import Path, PurePosixPath
from typing import NamedTuple
from agentogami.kernel.state.writers import NAMESPACE_WRITERS, PRIVATE_TABLE_WRITERS

TABLES_MODULE = "agentogami.kernel.state.tables"
ROOT_COMPONENT = "(kernel root)"
HATCH = "# writer-check: <table>"
OPAQUE = "<opaque SQL>"

_MIGRATIONS = ("agentogami", "kernel", "state", "migrations")
# Fields that only some Python versions emit (3.12 type_params, 3.8+ type_comment); never part of a pin.
_UNSTABLE_FIELDS = frozenset({"type_params", "type_comment"})


def stable_ast_dump(node: ast.AST) -> str:
    """A Python-version-stable dump of an AST, for the digest pins (CI runs 3.10 to 3.13).

    `ast.dump` changes between versions: 3.12 adds empty `type_params`, 3.13 omits empty fields, and a
    later release adds fields. This keeps only node type and its fields, skips `None` and empty
    list values and the version-specific fields above, and renders a constant by its repr. Positions
    and formatting are never included. Two parses of the same code give the same dump on any version.
    """
    if isinstance(node, ast.Constant):
        return f"Constant({node.value!r})"
    if isinstance(node, ast.AST):
        parts = []
        for name in node._fields:
            if name in _UNSTABLE_FIELDS:
                continue
            value = getattr(node, name, None)
            if value is None or (isinstance(value, list) and not value):
                continue
            parts.append(f"{name}={stable_ast_dump(value)}")
        return f"{type(node).__name__}({','.join(parts)})"
    if isinstance(node, list):
        return "[" + ",".join(stable_ast_dump(item) for item in node) + "]"
    return repr(node)

_DML = frozenset({"insert", "update", "delete"})
# Audited test_world_knowledge.py blob 092a36a867631975d5a32bdc557b3bf1db76b840
# (04.97; design 8.1). Pin all imports/helpers as well as the clone/copy body.
# Re-audit changed producer ASTs before updating this digest. Locations, comments
# and formatting are excluded by stable_ast_dump (version-stable; never ast.dump).
# Re-audit review M1 (from blob 4a4fe643): copy_knowledge gained the keyword-only `workspace_id` and one more
# filter on the source READ (`sources.c.workspace_id.is_not_distinct_from(workspace_id)`); the guard, the DDL and both
# INSERT ... FROM SELECT copies are byte-for-byte the audited ones, so only reads narrowed.
# Re-audit live round 2 (2026-11-18, from digest 54349187): `ocr_jobs` joined the two tuples (the clone and the per-pin copy), so the
# world has the table `list_knowledge` reads; it is the same generic clone and the same generic `INSERT ... FROM SELECT` of a pinned
# source's rows (ocr_jobs has the same four key columns), so there is still exactly two INSERT sites and nothing else changed.
# Re-audit live round 2 review (finding 1): the one added statement is the module constant `WORLD_KNOWLEDGE_TABLES = (...)`, a tuple of four
# names that `hosts/test_world` reads for its collision guard; `copy_knowledge` and its tail are byte-for-byte the audited ones above.
_SCRATCH_KNOWLEDGE_AST_SHA256 = '88576ee174c56780c97add80a0cb20e31c3e5a897b68e2123d8f94c44849fa25'
# Audited agentogami/hosts/quality_starter.py `Execution.execute(self, lease)` (04.98; review F1b): the whole
# method body, by stable_ast_dump without positions. Re-audit the method before updating this digest.
# Re-audit batch 3 (2026-10-28, from badd5e25): WR1 added the `_resuming` branch, which reattaches the paused
# world with `case.world.prepare`/`continue_world(lease, ...)`; W11c added the helper branch, which continues the
# world for a sub-agent's run and neither records its error nor sets the turn's gate. Neither adds SQL or rebinds
# `lease`; `case.target.runtime.execute(lease)` is still the one call, and it still only hands the Runtime the lease.
_STARTER_EXECUTE_AST_SHA256 = '23f8f79c1066c5d05b0438c889cfe7b161b7d2bdbe570a9b4eab31cfb840ad35'
# Audited agentogami/hosts/draft_trial.py `DraftTrial.drive(self, lease)` (RF-18b, manager decision 3/N4, 2026-11-16): the second
# run-lease call, a trial of an unbuilt draft in its own test-world kernel. The whole method, by stable_ast_dump without
# positions; `self.kernel.runtime.default.execute(lease)` only hands the trial kernel's Runtime the lease of the trial's held run.
# Re-audit the method before updating this digest.
_TRIAL_DRIVE_AST_SHA256 = 'cdc71229dcfd1dd4ee7f9a09b19a71341a4bcf3e99221b8bd3404309da1ce0fa'
# Audited agentogami/hosts/skill_eval.py `SkillEvalTrial.drive(self, lease)` (#208, PR #231, @12Moonlight / review @alexmofidi, 2026-12-22):
# the third run-lease call, a paired skill-evaluation trial in its own kernel. The whole method, by stable_ast_dump without
# positions; `self.kernel.runtime.default.execute(lease)` only hands the trial kernel's Runtime the lease of the held run.
# Re-audit the method before updating this digest.
_SKILL_EVAL_DRIVE_AST_SHA256 = 'c069b1839bbd3e99a1f77c253e80a75f89ecd7582ebc0f60a6b494bd78cfea38'
_SQL_SINKS = frozenset({"execute", "executemany", "exec_driver_sql"})
_HATCH = re.compile(r"#\s*writer-check:\s*([\w.-]+)")
_SQL_DML = re.compile(
    r"\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|MERGE\s+INTO)\s+(?:ONLY\s+)?"
    r'(?:(\{\}|"?[A-Za-z_]\w*"?)\s*\.\s*)?'  # retain the schema, never confuse capability/kernel names
    r'"?([A-Za-z_]\w*)"?',
    re.IGNORECASE,
)


def _capability_table(name: str | None) -> bool:
    """A hatch may name a capability namespace's table (`cap_tasks.tasks`), as it names a kernel one: the write then counts
    as that table's and must be its namespace writer's (NAMESPACE_WRITERS); anywhere else it is a violation like any
    foreign write. A capability cannot import the host schema that declares its tables (`.importlinter`,
    capabilities-import-no-host-or-runtime), so a writer it owns receives them as arguments, which the scan cannot read."""
    schema, dot, table = (name or "").partition(".")
    return bool(dot) and schema in NAMESPACE_WRITERS and bool(re.fullmatch(r"[a-z_][a-z0-9_]*", table))


class Write(NamedTuple):
    path: str  # posix, relative to the scan root
    line: int
    component: str
    table: str | None  # None: SQL the scan cannot read, and no hatch names the table


def _dotted(node: ast.AST) -> str | None:
    """`a.b.c` for a chain of attributes on a name; None for anything else."""
    parts: list[str] = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    if not isinstance(node, ast.Name):
        return None
    parts.append(node.id)
    return ".".join(reversed(parts))


def _is_str(node: ast.AST) -> bool:
    return isinstance(node, ast.Constant) and isinstance(node.value, str)


class _Module:
    """What one file says about tables: its imports, the names it binds to tables, and the names it binds
    to the result of a call (a Core statement is built by a call, so `execute(stmt)` is not SQL text)."""

    def __init__(self, tree: ast.Module, package: tuple[str, ...], tables: frozenset[str]) -> None:
        self.tree = tree
        self.package = package
        self.tables = tables
        self.imports: dict[str, str] = {}  # local name -> the dotted name it stands for
        self.bound: dict[str, set[str]] = {}  # dotted name -> the tables it may hold
        self.call_vars: set[str] = set()
        self._read_imports(package)
        self._bind()

    def _read_imports(self, package: tuple[str, ...]) -> None:
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    root = alias.name.partition(".")[0]
                    self.imports[alias.asname or root] = alias.name if alias.asname else root
            elif isinstance(node, ast.ImportFrom):
                keep = len(package) - (node.level - 1) if node.level else 0
                base = ".".join([*package[: max(keep, 0)], *([node.module] if node.module else [])])
                for alias in node.names:
                    if alias.name != "*":
                        self.imports[alias.asname or alias.name] = f"{base}.{alias.name}"
                    elif base == TABLES_MODULE:
                        for name in (*self.tables, "metadata"):
                            self.imports[name] = f"{base}.{name}"

    def _bind(self) -> None:
        pairs: list[tuple[ast.expr, ast.expr]] = []  # (target, value) of each assignment and loop
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Assign):
                pairs += [(target, node.value) for target in node.targets]
                if isinstance(node.value, ast.Call):
                    self.call_vars.update(name for target in node.targets if (name := _dotted(target)))
            elif isinstance(node, ast.AnnAssign) and node.value is not None:
                pairs.append((node.target, node.value))
                if isinstance(node.value, ast.Call) and (name := _dotted(node.target)):
                    self.call_vars.add(name)
            elif isinstance(node, (ast.For, ast.AsyncFor, ast.comprehension)):
                pairs.append((node.target, node.iter))
                if isinstance(node.target, ast.Tuple):  # `for name, table in ((..., t1), (..., t2))`
                    pairs += [(element, node.iter) for element in node.target.elts]
        changed = True
        while changed:  # a name bound from a name bound to a table, in any order
            changed = False
            for target, value in pairs:
                found, name = self.tables_of(value), _dotted(target)
                if found and name and not found <= self.bound.get(name, set()):
                    self.bound.setdefault(name, set()).update(found)
                    changed = True

    def qualify(self, node: ast.AST) -> str | None:
        """The dotted name of `node` with its first segment replaced by what it was imported as."""
        dotted = _dotted(node)
        if dotted is None:
            return None
        root, dot, rest = dotted.partition(".")
        return self.imports.get(root, root) + dot + rest

    def tables_of(self, node: ast.AST) -> frozenset[str]:
        """The tables of the map that `node` evaluates to (a table, or a tuple or list of them)."""
        if isinstance(node, (ast.Tuple, ast.List, ast.Set)):
            return frozenset().union(*(self.tables_of(element) for element in node.elts))
        dotted = _dotted(node)
        if dotted is not None:
            if dotted in self.bound:
                return frozenset(self.bound[dotted])
            head, _, name = (self.qualify(node) or "").rpartition(".")
            if head in {"agentogami.hosts.task_schema", "agentogami.hosts.task_start_schema"}:
                return frozenset({"cap_tasks." + name})
            if head == "agentogami.hosts.trigger_schema":
                return frozenset({"cap_trg." + name})
            if head == "agentogami.hosts.credential_schema":
                return frozenset({"cap_credentials." + name})
            if head == "agentogami.hosts.verification_schema":
                return frozenset({"cap_ver." + name})
            if (head, name) in _IMPORTED_CAPABILITY_TABLES:
                return frozenset({_IMPORTED_CAPABILITY_TABLES[(head, name)]})
            for schema, component in NAMESPACE_WRITERS.items():
                if head == "agentogami." + component.replace("/", ".") + ".tables":
                    return frozenset({schema + "." + name})
            return frozenset({name}) if head == TABLES_MODULE and name in self.tables else frozenset()
        if isinstance(node, ast.Call) and self.qualify(node.func) == "sqlalchemy.Table" and node.args:
            schema = next((k.value.value for k in node.keywords if k.arg == "schema" and _is_str(k.value)), None)
            if _is_str(node.args[0]) and isinstance(schema,str) and schema.startswith("cap_"):
                return frozenset({schema + "." + node.args[0].value})
        mapping: ast.AST | None = None
        key: ast.AST | None = None
        if isinstance(node, ast.Subscript):  # tables.metadata.tables["runs"]
            mapping, key = node.value, node.slice
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "get" and node.args:
            mapping, key = node.func.value, node.args[0]  # tables.metadata.tables.get("runs")
        if mapping is not None and self.qualify(mapping) == f"{TABLES_MODULE}.metadata.tables":
            if isinstance(key, ast.Constant) and key.value in self.tables:
                return frozenset({key.value})
        return frozenset()

    def finds(self, lines: list[str]) -> set[tuple[int, str | None]]:
        """(line, table) for each write in the file; the table is None for SQL no hatch explains."""
        found: set[tuple[int, str | None]] = set()

        def opaque(node: ast.Call) -> None:
            hatch = _HATCH.search(lines[node.lineno - 1])
            table = hatch.group(1) if hatch else None
            # Only the bounded SQL-free state primitive may perform registered
            # capability DML on a dynamic table. A hatch elsewhere grants nothing.
            func=node.func if isinstance(node,ast.Call) else node
            primitive=(isinstance(func,ast.Attribute) and func.attr in {"insert","update"}
                       and _dotted(func.value) == "item.table")
            if table == "capability-store" and self.package == ("agentogami", "kernel", "state") and primitive:
                table = "<capability-store>"
            elif table not in self.tables and table not in PRIVATE_TABLE_WRITERS and not _capability_table(table):
                table = None
            found.add((node.lineno, table))

        for node in ast.walk(self.tree):
            if isinstance(node, ast.Attribute) and node.attr in _DML:  # runs.insert()
                targets=self.tables_of(node.value)
                found.update((node.lineno, table) for table in targets)
                if not targets and (_dotted(node.value) or "").endswith(".table"):
                    opaque(node)
            elif isinstance(node, ast.Call):
                qualified = self.qualify(node.func)  # `pg_insert` is `sqlalchemy.dialects.postgresql.insert`
                name = qualified.rpartition(".")[2] if qualified else getattr(node.func, "attr", None)
                sqlalchemy = (qualified or "").startswith("sqlalchemy.")
                if name in _DML and node.args:  # insert(runs)
                    tables = self.tables_of(node.args[0])
                    found.update((node.lineno, table) for table in tables)
                    if not tables and sqlalchemy:
                        opaque(node)
                elif ((name == "text" and sqlalchemy) or name in _SQL_SINKS) and node.args:
                    if self._is_opaque_sql(name, node.args[0]):
                        opaque(node)
        for line, table in self._sql_literals():
            found.add((line, table))
        return found

    def _is_opaque_sql(self, callee: str | None, arg: ast.expr) -> bool:
        if _is_str(arg):
            return False  # a literal: `_sql_literals` reads it
        if callee in ("text", "exec_driver_sql"):
            return True  # these take SQL text, and only a literal can be read
        if isinstance(arg, ast.Call):  # execute(select(...)) is a Core statement; "...".format(...) is text
            return isinstance(arg.func, ast.Attribute) and arg.func.attr in ("format", "join")
        if isinstance(arg, (ast.Name, ast.Attribute)):  # execute(stmt): fine if `stmt = <call>` was scanned
            return _dotted(arg) not in self.call_vars
        return True  # an f-string, a concatenation, a subscript, a conditional

    def _sql_literals(self) -> list[tuple[int, str]]:
        """(line, table) for each INSERT, UPDATE, DELETE or MERGE statement in a string, but not in a docstring."""
        skip: set[int] = set()
        for node in ast.walk(self.tree):
            if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and node.body:
                first = node.body[0]
                if isinstance(first, ast.Expr) and _is_str(first.value):
                    skip.add(id(first.value))
            elif isinstance(node, ast.JoinedStr):
                skip.update(id(part) for part in node.values)  # read once, as the whole f-string
        found: list[tuple[int, str]] = []
        for node in ast.walk(self.tree):
            if id(node) in skip:
                continue
            if isinstance(node, ast.JoinedStr):
                sql = "".join(part.value if isinstance(part, ast.Constant) else "{}" for part in node.values)
            elif isinstance(node, ast.Constant) and isinstance(node.value, str):
                sql = node.value
            else:
                continue
            for match in _SQL_DML.finditer(sql):
                schema=(match.group(1) or "").strip('"').lower()
                table = match.group(2).lower()
                if schema.startswith("cap_"):
                    found.append((node.lineno + sql.count("\n", 0, match.start()), schema + "." + table))
                elif table in self.tables:
                    found.append((node.lineno + sql.count("\n", 0, match.start()), table))
        return found


def find_writes(root: Path | str, writers: Mapping[str, str]) -> list[Write]:
    """Every write the scan sees under `<root>/agentogami/kernel/` (migrations excepted), with the component
    that holds it and the table, if it can tell which: sorted by path and line, named tables first."""
    root = Path(root)
    kernel = root / "agentogami" / "kernel"
    if not kernel.is_dir():
        raise FileNotFoundError(f"{kernel} is not a directory: nothing to scan, and a scan of nothing passes")
    tables = frozenset(writers)
    writes: list[Write] = []
    paths = [*kernel.rglob("*.py"), *(root/"agentogami"/"capabilities").rglob("*.py"),
             *(root/"agentogami"/"hosts").rglob("*.py")]
    for path in sorted(paths, key=lambda p: p.relative_to(root).as_posix()):
        relpath = path.relative_to(root).as_posix()
        parts = PurePosixPath(relpath).parts
        if parts[: len(_MIGRATIONS)] == _MIGRATIONS:
            continue
        source = path.read_text(encoding="utf-8-sig")
        module = _Module(ast.parse(source, filename=relpath), parts[:-1], tables)
        component = (("capabilities/"+parts[2]) if parts[1] == "capabilities" and len(parts)>3 else
                     "hosts" if parts[1] == "hosts" else
                     parts[2] if parts[1] == "kernel" and len(parts)>3 else ROOT_COMPONENT)
        found = sorted(module.finds(source.splitlines()), key=lambda f: (f[0], f[1] is None, f[1] or ""))
        if relpath != "agentogami/kernel/state/namespaces.py":
            found=[(line,None if table == "<capability-store>" else table) for line,table in found]
        writes += [Write(relpath, line, component, table) for line, table in found]
    return writes


def _bounded_host_writes(root, writer):
    """Exact Core writes allowed in named private writers, never raw SQL.

    Hosts have no general capability or kernel write privilege. Task activation
    changes only state/reason/revision; immutable claim payload cannot be updated.
    Dynamic INSERTs are restricted to their private claim/occurrence constructor.
    Occurrences can advance only status, run binding and delivery state.
    Credential custody can rotate sealed material and record a probe; it cannot
    change owner/scope/ref or borrow generic namespace authority.
    """
    path = Path(root) / ("agentogami/hosts/" + writer + ".py")
    if not path.is_file():
        return set()
    tree = ast.parse(path.read_text(encoding="utf-8-sig"))
    module = _Module(tree, ("agentogami", "hosts"), frozenset())
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    allowed = {
        ("cap_tasks.tasks", "update"): {"state", "waiting_reason", "revision"},
        ("cap_tasks.starts", "update"): {"status", "run_id", "context_exhausted_generation", "retired_by", "retired_at", "retirement_reason"},
        ("cap_tasks.automatic_resumes", "insert"): {"client_id", "tenant_id", "task_id", "run_id", "generation", "authorization_op_id"},
        ("cap_tasks.automatic_resumes", "update"): {"explicit_subject_id"},
    }
    constructor_table, constructor = "cap_tasks.starts", "insert_claim"
    if writer == "trigger_rows":
        allowed = {("cap_trg.occurrences", "update"): {"status", "run_id", "delivery_status"}}
        constructor_table, constructor = "cap_trg.occurrences", "insert_occurrence"
    if writer == "credential_rows":
        allowed = {("cap_credentials.sealed", "update"): {
            "revision", "kind", "key_id", "nonce", "ciphertext", "destination", "verified_read_only_at", "last_test",
            "probe_generation", "last_tested_at", "success_proof", "entered_by", "entered_at", "dedicated", "dedicated_mark"}}
        constructor_table, constructor = "cap_credentials.sealed", "insert_sealed"
    if writer == "credential_invite_rows":
        # 05.56: a link changes only by being used or revoked; its owner, ref, need and expiry never change.
        allowed = {("cap_credentials.invites", "update"): {"used_at", "revoked_at"}}
        constructor_table, constructor = "cap_credentials.invites", "insert_invite"
    if writer == "pr_phases":
        allowed = {
            ("cap_exec.pr_phases", "insert"): {"client_id", "tenant_id", "op_id", "digest", "step", "state", "request"},
            ("cap_exec.pr_phases", "update"): {"state", "receipt"},
        }
        constructor_table, constructor = None, None
    result = set()
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not node.args:
            continue
        qualified = module.qualify(node.func) or ""
        verb = qualified.rpartition(".")[2]
        if not qualified.startswith("sqlalchemy.") or verb not in _DML:
            continue
        target = module.tables_of(node.args[0])
        if writer == "credential_rows" and verb == "delete":
            # The one delete custody owns: a pending pasted key's row, ended by its owner's Use or Delete click, in
            # `delete_pasted` and only with the statement itself filtering on that kind (no other credential is ever deleted here)
            if target == {"cap_credentials.sealed"} and _deletes_only_pasted(node, parents):
                result.add((node.lineno, "cap_credentials.sealed"))
            continue
        cursor = parents.get(node)
        values = None
        while isinstance(cursor, (ast.Attribute, ast.Call)):
            if isinstance(cursor, ast.Call) and isinstance(cursor.func, ast.Attribute) and cursor.func.attr == "values":
                values = cursor
                break
            cursor = parents.get(cursor)
        if values is None or values.args:
            continue
        for table in target:
            keys = {keyword.arg for keyword in values.keywords}
            if keys and None not in keys and keys <= allowed.get((table, verb), set()):
                result.add((node.lineno, table))
            elif table == constructor_table and verb == "insert" and len(values.keywords) == 1:
                keyword = values.keywords[0]
                owner = parents.get(node)
                while owner is not None and not isinstance(owner, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    owner = parents.get(owner)
                if (keyword.arg is None and isinstance(keyword.value, ast.Name) and keyword.value.id == "values"
                        and owner is not None and owner.name == constructor):
                    result.add((node.lineno, table))
    return result


def _deletes_only_pasted(node, parents):
    """Whether the delete `node` sits in `delete_pasted` and its own statement compares `<table>.c.kind == "pasted"`."""
    owner, statement = parents.get(node), node
    while owner is not None and not isinstance(owner, (ast.FunctionDef, ast.AsyncFunctionDef)):
        if isinstance(owner, (ast.Attribute, ast.Call)):
            statement = owner
        owner = parents.get(owner)
    if owner is None or owner.name != "delete_pasted":
        return False
    return any(isinstance(item, ast.Compare) and isinstance(item.left, ast.Attribute) and item.left.attr == "kind"
               and isinstance(item.ops[0], ast.Eq) and isinstance(item.comparators[0], ast.Constant)
               and item.comparators[0].value == "pasted" for item in ast.walk(statement))


# item 10 S6.3: the host-layer erasure custodians. Each deletes the rows of ONE retiring workspace from the
# capability tables it names, only after the retirement COMMIT (their tests prove it); none inserts or updates.
# The exemption is bounded three ways (S6.3 review F2): by module, by verb (DELETE alone: one insert or update
# in the module withdraws it) and by TABLE: only a delete whose target the scan resolves to a table in the
# module's own set below is exempt. A delete of a kernel table, of another capability's table or of a target
# the scan cannot resolve is a violation like anywhere else.
ERASURE_CUSTODIANS = {
    "task_erasure": frozenset({"cap_tasks.tasks", "cap_tasks.todos", "cap_tasks.links", "cap_tasks.workspaces",
        "cap_tasks.files", "cap_tasks.mutation_receipts", "cap_tasks.starts", "cap_tasks.automatic_resumes",
        "cap_ver.results"}),
    "exec_erasure": frozenset({"cap_exec.journal", "cap_exec.rpc", "cap_exec.pr_phases"}),
    "knowledge_erasure": frozenset({"cap_knowledge.chunks", "cap_knowledge.sources", "cap_knowledge.ingest_results"}),
    "trigger_erasure": frozenset({"cap_trg.schedules", "cap_trg.occurrences", "cap_trg.receipts"}),
    "credential_erasure": frozenset({"cap_credentials.sealed", "cap_credentials.invites"}),
}
# Tables a host imports from the capability that declares them (the scan names a Table imported from these
# modules by the schema it carries).
_IMPORTED_CAPABILITY_TABLES = {
    ("agentogami.capabilities.exec.journal", "journal"): "cap_exec.journal",
    ("agentogami.capabilities.exec.rpc", "rpc"): "cap_exec.rpc",
    ("agentogami.hosts.pr_phases", "phases"): "cap_exec.pr_phases",
    ("agentogami.capabilities.knowledge.store", "indexes"): "cap_knowledge.indexes",
    ("agentogami.capabilities.knowledge.store", "sources"): "cap_knowledge.sources",
    ("agentogami.capabilities.knowledge.store", "chunk_rows"): "cap_knowledge.chunks",
    ("agentogami.capabilities.knowledge.store", "ingest_results"): "cap_knowledge.ingest_results",
    ("agentogami.capabilities.knowledge.store", "ocr_jobs"): "cap_knowledge.ocr_jobs",
}


def _bounded_erasure_deletes(root, name, kernel_tables):
    path = Path(root) / ("agentogami/hosts/" + name + ".py")
    if not path.is_file():
        return set()
    source = path.read_text(encoding="utf-8-sig")
    tree = ast.parse(source)
    module = _Module(tree, ("agentogami", "hosts"), frozenset())
    verbs: dict[int, set[str]] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and node.args:
            qualified = module.qualify(node.func) or ""
            verb = qualified.rpartition(".")[2]
            if qualified.startswith("sqlalchemy.") and verb in _DML:
                verbs.setdefault(node.lineno, set()).add(verb)
    if any(verb != "delete" for found in verbs.values() for verb in found):
        return set()
    allowed = ERASURE_CUSTODIANS[name]
    return {(line, table) for line, table in _Module(tree, ("agentogami", "hosts"), kernel_tables).finds(
        source.splitlines()) if line in verbs and table in allowed}


def _bounded_scratch_knowledge_writes(root):
    """Prove only the existing checked scratch clone/copy, never production DML.

    Dynamic table lookup stays opaque elsewhere. Any AST change anywhere in the
    audited producer loses this proof; only its two proven INSERTs are exempted.
    """
    path = Path(root) / 'agentogami/hosts/test_world_knowledge.py'
    if not path.is_file():
        return set()
    tree = ast.parse(path.read_text(encoding='utf-8-sig'))
    canonical = stable_ast_dump(tree)
    if hashlib.sha256(canonical.encode('utf-8')).hexdigest() != _SCRATCH_KNOWLEDGE_AST_SHA256:
        return set()
    functions = [node for node in tree.body if isinstance(node, ast.AsyncFunctionDef)
                 and node.name == 'copy_knowledge']
    if len(functions) != 1:
        return set()
    function = functions[0]
    guard = ast.parse("if not re.fullmatch(r'quality_[0-9a-f]{32}', target_schema):\n"
                      "    raise ValueError('invalid_world_knowledge')").body[0]
    tail = ast.parse('''
metadata, translated = MetaData(), {}
for original in (indexes, sources, chunk_rows, ocr_jobs):
    clone = original.to_metadata(metadata, schema=target_schema,
        referred_schema_fn=lambda table, schema, constraint, referred: target_schema)
    clone.indexes.clear()
    translated[original.name] = clone
await connection.run_sync(lambda sync: metadata.create_all(sync))
for index in sorted(selected_indexes):
    await connection.execute(insert(translated['indexes']).from_select(
        tuple(indexes.c.keys()), select(*indexes.c).where(*scoped(indexes), indexes.c.name == index)))
for ref in refs:
    for original in (sources, chunk_rows, ocr_jobs):
        columns = [column for column in original.c if column.computed is None]
        await connection.execute(insert(translated[original.name]).from_select(
            [column.name for column in columns], select(*columns).where(*scoped(original),
                original.c.index_name == ref['index_name'], original.c.source_id == ref['source_id'])))
''').body
    if (len(function.body) < len(tail) + 2 or ast.dump(function.body[1]) != ast.dump(guard)
            or [ast.dump(node) for node in function.body[-len(tail):]] != [ast.dump(node) for node in tail]):
        return set()
    module = _Module(tree, ('agentogami', 'hosts'), frozenset())
    identities = {'re': 're', **{name: 'sqlalchemy.' + name for name in ('MetaData', 'insert', 'select')},
                  **{name: 'agentogami.capabilities.knowledge.store.' + name
                     for name in ('indexes', 'sources', 'chunk_rows', 'ocr_jobs')}}
    if any(module.imports.get(name) != identity for name, identity in identities.items()):
        return set()
    def protected_identity(value):
        return value is not None and any(value == identity or value.startswith(identity + '.')
            or identity.startswith(value + '.') for identity in identities.values())
    # Added aliases are unrecognized producer edits, even before a mutation.
    # Do not try to infer whether a later use preserves the trusted objects.
    if any(name not in identities and protected_identity(identity) for name, identity in module.imports.items()):
        return set()
    protected = {*identities, 'target_schema'}
    for node in ast.walk(tree):
        if isinstance(node, (ast.Assign, ast.AnnAssign, ast.NamedExpr)) and node.value is not None:
            if (isinstance(node.value, (ast.Name, ast.Attribute)) and protected_identity(module.qualify(node.value))
                    or any(module.qualify(child) == 're' for child in ast.walk(node.value))):
                return set()
        if isinstance(node, (ast.Name, ast.Attribute)) and isinstance(node.ctx, (ast.Store, ast.Del)):
            if (_dotted(node) or '').partition('.')[0] in protected:
                return set()
        if isinstance(node, ast.arg) and node.arg in protected:
            if node not in function.args.args or node.arg != 'target_schema':
                return set()
    sites = {(node.lineno, None) for statement in function.body[-len(tail):]
             for node in ast.walk(statement) if isinstance(node, ast.Call) and _dotted(node.func) == 'insert'}
    return sites if len(sites) == 2 else set()


def _bounded_starter_execute(root):
    """Prove only the one run-lease call in the quality starter's `Execution.execute(self, lease)`.

    `await case.target.runtime.execute(lease)` hands the kernel Runtime a run lease, never SQL, but the scan
    reads any `execute(<name>)` as opaque. No name or receiver heuristic: only this file, only a method
    `execute` of a class `Execution` whose parameters are exactly (self, lease), only the call
    `case.target.runtime.execute(lease)` with that parameter, which the method never rebinds. The whole method
    is also pinned by the digest of its AST, so any edit to it (a second call, a nested def or lambda, a rebound
    receiver) loses the proof until re-audited.
    """
    path = Path(root) / 'agentogami/hosts/quality_starter.py'
    if not path.is_file():
        return set()
    tree = ast.parse(path.read_text(encoding='utf-8-sig'))
    sites = set()
    for cls in ast.walk(tree):
        if not isinstance(cls, ast.ClassDef) or cls.name != 'Execution':
            continue
        for function in cls.body:
            if not isinstance(function, ast.AsyncFunctionDef) or function.name != 'execute':
                continue
            if hashlib.sha256(stable_ast_dump(function).encode('utf-8')).hexdigest() != _STARTER_EXECUTE_AST_SHA256:
                continue
            args = function.args
            if ([a.arg for a in args.args] != ['self', 'lease'] or args.posonlyargs or args.kwonlyargs
                    or args.vararg or args.kwarg):
                continue
            if any(isinstance(n, ast.Name) and n.id == 'lease' and not isinstance(n.ctx, ast.Load)
                   for n in ast.walk(function)):
                continue
            for node in ast.walk(function):
                if (isinstance(node, ast.Call) and _dotted(node.func) == 'case.target.runtime.execute'
                        and len(node.args) == 1 and not node.keywords
                        and isinstance(node.args[0], ast.Name) and node.args[0].id == 'lease'):
                    sites.add((node.lineno, None))
    return sites


def _bounded_trial_execute(path, class_name, digest):
    """Prove only the registered run-lease call in a host trial's `drive(self, lease)` (RF-18b N4 for `DraftTrial`, #208 for
    `SkillEvalTrial`), as `_bounded_starter_execute` proves the quality starter's: only the registered file, only a method
    `drive` of the registered class whose parameters are exactly (self, lease), only the call
    `self.kernel.runtime.default.execute(lease)` with that parameter, which the method never rebinds, and the whole method
    pinned by the digest of its AST. Any other site anywhere is opaque SQL again."""
    if not path.is_file():
        return set()
    tree = ast.parse(path.read_text(encoding='utf-8-sig'))
    sites = set()
    for cls in ast.walk(tree):
        if not isinstance(cls, ast.ClassDef) or cls.name != class_name:
            continue
        for function in cls.body:
            if not isinstance(function, ast.AsyncFunctionDef) or function.name != 'drive':
                continue
            if hashlib.sha256(stable_ast_dump(function).encode('utf-8')).hexdigest() != digest:
                continue
            args = function.args
            if ([a.arg for a in args.args] != ['self', 'lease'] or args.posonlyargs or args.kwonlyargs
                    or args.vararg or args.kwarg):
                continue
            if any(isinstance(n, ast.Name) and n.id in ('lease', 'self') and not isinstance(n.ctx, ast.Load)
                   for n in ast.walk(function)):
                continue
            for node in ast.walk(function):
                if (isinstance(node, ast.Call) and _dotted(node.func) == 'self.kernel.runtime.default.execute'
                        and len(node.args) == 1 and not node.keywords
                        and isinstance(node.args[0], ast.Name) and node.args[0].id == 'lease'):
                    sites.add((node.lineno, None))
    return sites if len(sites) == 1 else set()


def scan_single_writer(root: Path | str, writers: Mapping[str, str]) -> list[str]:
    """The violations under `root`, as `path:line: <component> writes <table> (writer: <writer>)`."""
    violations: list[str] = []
    bounded = {"agentogami/hosts/" + name + ".py": _bounded_host_writes(root, name)
               for name in ("task_starter_rows", "trigger_rows", "credential_rows", "credential_invite_rows", "pr_phases")}
    bounded.update({"agentogami/hosts/" + name + ".py": _bounded_erasure_deletes(root, name, frozenset(writers))
                    for name in ERASURE_CUSTODIANS})
    bounded['agentogami/hosts/test_world_knowledge.py'] = _bounded_scratch_knowledge_writes(root)
    bounded['agentogami/hosts/quality_starter.py'] = _bounded_starter_execute(root)
    for path, class_name, digest in (
        ('agentogami/hosts/draft_trial.py', 'DraftTrial', _TRIAL_DRIVE_AST_SHA256),
        ('agentogami/hosts/skill_eval.py', 'SkillEvalTrial', _SKILL_EVAL_DRIVE_AST_SHA256),
    ):
        bounded[path] = _bounded_trial_execute(Path(root) / path, class_name, digest)
    for write in find_writes(root, writers):
        if (write.line, write.table) in bounded.get(write.path, set()):
            continue
        where = f"{write.path}:{write.line}: {write.component} writes"
        if write.table is None:
            violations.append(f'{where} {OPAQUE} (writer: unknown): name the table with "{HATCH}"')
        else:
            if write.table in PRIVATE_TABLE_WRITERS:
                owner = PRIVATE_TABLE_WRITERS[write.table]
                if write.path != owner:
                    violations.append(f"{where} {write.table} (writer: {owner})")
                continue
            owner = ("private-pr-phases" if write.table == "cap_exec.pr_phases" else
                     "state" if write.table == "<capability-store>" else
                     writers.get(write.table, NAMESPACE_WRITERS.get(write.table.partition(".")[0])))
            if owner != write.component:
                violations.append(f"{where} {write.table} (writer: {owner or 'unknown'})")
    return violations
