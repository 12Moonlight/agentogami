"""04.97 / quality sections4,5,8: private scoped scratch/replay host.

Installed through open_kernel(_test_world=). Target SpecRef, runtime, gateway and dispatch are kept;
only the trusted adapters switch. QualityHostStore is the sole quality writer.
"""
import asyncio
import inspect
from contextlib import asynccontextmanager, contextmanager
from types import SimpleNamespace
from uuid import uuid4
from weakref import WeakKeyDictionary

from sqlalchemy import select, text

from agentogami.adapters.sql import SqlHelper, SqlResult
from agentogami.adapters.sql.free import FreeSqlAccess
from agentogami.adapters.sql.tools import free_read, named_read

# The self-test world does not run free SQL in this slice. Its tool answers with this code, and a case whose run
# needed it is a world gap (`TestWorldHost.unread`): invalid, never a pass and never a failure of the agent.
FREE_SQL_GAP = 'the self-test world cannot run free SQL yet; try the agent on its real database'
# A self-test runs the agent's free SQL on the client's real database, through the delivered agent's own read path
# (hosts/kept_query_reads: the custody, the mark read again, the checker, the strict grant check, the caps). These codes are the
# platform's reasons a read did not run; a case that met one could not run (never the agent's failure). Any other code (the
# checker's refusal of the agent's own SQL, a timeout, a result too big) is the agent's to answer for, as when served.
from agentogami.adapters.sql import CONNECTION_FAILURES as _CONNECTION_FAILURES
FREE_SQL_NOT_RUN = {
    'free_sql_not_approved': "the access list is not the one the client approved on this build's card",
    'free_sql_not_dedicated': "the client's database is no longer marked as belonging only to them",
    'free_sql_postgres_only': 'free SQL runs on PostgreSQL only',
    'free_sql_visitor_refused': 'a website visitor cannot run free SQL',
    # review 1 (1): no catch-all here (`database_unavailable`, `rows_not_approved`): an unknown failure is the agent's (the
    # safe side); only a failure named by structure before the statement ran (the connection stage) could not run
    'driver_unavailable': "the client's database could not be reached",
    'credential_invalid': 'the stored database login is not usable',
    'credential_identity_changed': 'the stored database login changed',
    'credential_scope_unavailable': "the stored database login cannot read the approved schema",
    'credential_not_readonly': 'the stored database login can write or read past its own grants',
    'sign_in_needed': 'the stored database login needs a sign-in',
    # follow-up: the platform's set-up could not run the read (a grant the client gives the login), never the agent's SQL
    'credential_grant_missing': 'the stored database login lacks SELECT on an approved table or column',
    **{code: "the client's database could not be reached (" + code.removeprefix('database_').replace('_', ' ') + ')'
       for code in sorted(_CONNECTION_FAILURES)},
}
from agentogami.adapters.test_world.postgres import ScratchPostgres, validate_database
from agentogami.hosts.quality_authority import is_owner
from agentogami.adapters.test_world.replay import RecordedReads
from agentogami.capabilities.knowledge.store import KEYWORD_LEGACY, check_keyword
from agentogami.capabilities.retrieval.structure import KNOWLEDGE_TOOL_NAMES
from agentogami.capabilities.quality.models import (Answer, Criteria, QualityScope, WorldReservation, digest,
    normalize_fixture)
from agentogami.capabilities.quality.store import QualityHostStore, _scope, _world
from agentogami.capabilities.quality.tables import workspaces, worlds
from agentogami.contracts import (Allow, Ask, ApprovalStatus, EffectClass, GuardViolation,
    OperationStatus, PolicySpec, PrincipalKind, RunIdentity, RunStatus, Scope,
    SpecRef, SpecRejected, TenantScope, ToolBinding, ToolOutcome)
from agentogami.hosts.buildspec_candidate import kept_query_candidate
from agentogami.hosts.client_export import MEMORY_SCOPES
from agentogami.hosts.kept_queries import check_module_sources, query_source, verify_kept_sources
from agentogami.hosts.task_accounting import TERMINAL
from agentogami.kernel.compose.load import spec_hash
from agentogami.kernel.dispatch.capability import authorized_action
from agentogami.kernel.dispatch.namespaces import namespace_context
from agentogami.kernel.policy.authority import CurrentIdentity
from agentogami.kernel.policy.consume import current_requester
from agentogami.kernel.policy.evaluation import _evaluate
from agentogami.kernel.policy.revisions import current_revision
from agentogami.kernel.policy.scopes import scopes_for
from agentogami.kernel.runtime.compatibility import require_contract_origin
from agentogami.kernel.runtime.lease import RunLease
from agentogami.kernel.state import tables
from agentogami.kernel.state.repositories import ApprovalRepository, OperationRepository, run_from_row


def require_judge_provider(privacy, allowed, provider):
    """04.98 must call before judging, with the pinned fixture's trusted policy."""
    if (privacy not in {'normal', 'sensitive'} or type(provider) is not str or not provider
            or privacy == 'sensitive' and provider not in allowed):
        raise ValueError('judge_provider_not_allowed')


MADE_UP = 'synthetic:agentogami-demo-v1'   # the provenance of the platform's own made-up world (demo_fixture)
# P34 / a case whose own words are real (a customer's, from feedback; the client's rows, from real_data) is not the
# world's invented data, so the made-up world's judge grant does not cover it.
REAL_WORDS = frozenset({'feedback', 'real_data'})


def _plain_args(args):
    """A call's frozen arguments as plain JSON values (what a statement is bound from)."""
    from agentogami.capabilities.quality.models import plain
    return plain(dict(args))


def made_up(payload):
    """Whether a fixture (a FixturePayload or its dict) is the platform's own made-up world: its provenance, no copy of the
    client's real rows (`sample_rows`) and no pinned recording of the client's own reads (`query_samples`)."""
    get = payload.get if isinstance(payload, dict) else (lambda key: getattr(payload, key, None))
    return get('provenance') == MADE_UP and not get('sample_rows') and not get('query_samples')


def judge_providers(case, fixture):
    """P34 / the judge providers that may see `case` in `fixture`'s world: the fixture's own list (the client's policy
    for sensitive data). The made-up world lists the deployment's judge (hosts/brain_designer_tools.sample_world), since its
    rows are invented; a sensitive case of real words (`REAL_WORDS`) in that world gets no provider from it, so such a case
    needs a world that is not made up and lists a provider itself."""
    if case.privacy == 'sensitive' and case.source in REAL_WORDS and made_up(fixture):
        return ()
    # A world's `provenance` and `allowed_judge_providers` are the
    # brain's own text, so this list alone never lets a judge read a case the platform recorded as real: such a case is judged only
    # in a world the client approved on its card (`waits_for_world_approval`, checked by the judge, the critic and the admission).
    return tuple(fixture.allowed_judge_providers)


def never_judged(cases, fixture, provider):
    """P34: the cases among `cases` that answer or criteria need the judge for and that `provider` may never see in
    `fixture`'s world (sensitive data, a provider the world does not allow). The evaluation refuses them by name at admission
    (hosts/quality_evaluation.py) instead of leaving them undecided for ever."""
    return [case for case in cases if isinstance(case.expected, (Answer, Criteria))
            and 'sensitive' in (case.privacy, fixture.privacy) and provider not in judge_providers(case, fixture)]


def sample_world_of(provider):
    """The made-up world as get_sample_world stages it for this deployment (`demo_fixture`'s marks, the deployment's judge
    listed, hosts/brain_designer_tools.sample_world's `grant_judge`), for the checks before a self-test that ask whether ANY world
    the brain can stage would judge a case. Only the fields `never_judged` reads."""
    return SimpleNamespace(provenance=MADE_UP, sample_rows={}, query_samples=(), privacy='normal',
                           allowed_judge_providers=(provider,))


def never_judged_here(cases, current, provider):
    """The cases among `cases` that no test world this workspace can use would let
    `provider` judge: neither its current published world (`current`, a FixturePayload or None) nor the made-up world
    get_sample_world gives (`sample_world_of`). In practice a sensitive answer or criteria case of real words (REAL_WORDS) while the
    workspace holds no world of the client's real rows that lists the provider. The staging, the change card, read_agent_quality
    and the Next move read this; the admission keeps its own exact check on the world eval_run names (`never_judged`).
    A case the platform recorded as real (`recorded_real`) is never one of them: a world the client approves on its card
    judges it, so it waits for that approval (`waits_for_world_approval`) and is not "never judged"."""
    worlds = [world for world in (current, sample_world_of(provider)) if world is not None]
    return [case for case in cases if not recorded_real(case) and all(never_judged([case], world, provider) for world in worlds)]


def case_question(case, size=100):
    """A case's question as a model may read it in a refusal or a listing: whitespace collapsed, Unicode control and format
    characters dropped (as the change card's words are, quality/service._words), at most `size` characters."""
    import unicodedata
    text = ''.join(char for char in str(case.input) if char.isspace() or unicodedata.category(char) not in {'Cc', 'Cf'})
    words = ' '.join(text.split())
    return words[:size] + ('...' if len(words) > size else '')


# How many never-judged cases one refusal names (NET-NEW, docs/REFERENCE-PARAMETERS.md); the rest are counted.
NEVER_JUDGED_NAMED = 10


def never_judged_text(cases, provider, *, head='evaluation'):
    """The one refusal for cases no test world here lets the judge see (the admission's, the staging's and the change
    card's): each by id and question (at most NEVER_JUDGED_NAMED), and both ways out. P34's words are kept (the count, the
    judge provider, get_sample_world)."""
    from agentogami.capabilities.quality.models import digest
    named = '; '.join(f'{digest(case)} "{case_question(case, 57)}" ({case.source})' for case in cases[:NEVER_JUDGED_NAMED])
    more = f' and {len(cases) - NEVER_JUDGED_NAMED} more' if len(cases) > NEVER_JUDGED_NAMED else ''
    world = ('' if head != 'evaluation' else ' If this test world is not the one get_sample_world returns now, stage that one '
             'again (it allows the deployment judge).')
    return (f'{head}: {len(cases)} sensitive case(s) can never be judged: {named}{more}. The test world allows no sensitive '
            f'data to the judge provider {provider}, so their answers would stay undecided for ever.{world} For each case of '
            'real_data or feedback: if its data come from get_sample_world (its invented orders, customers and recorded reads are '
            'made-up data, not real data), stage it again with source scenario and privacy normal; otherwise take it out of the '
            "set: leave it out of a new set's cases, or, in a change of a published set, name it in payload removes by its id or "
            "its exact question. Real customer data enter a set only through propose_cases or a customer's feedback, and "
            'those cases are judged once the client approves, on its card (publish_quality_change, kind fixture), a test world '
            'that holds their real rows.')


# The marks a case of data the PLATFORM recorded as real carries (a propose_cases case from an approved real source, whose
# provenance is generation.source_provenance's; a case from a customer's feedback). The brain's own `source: real_data` on a case it
# wrote is its own label (a free-text provenance), not a platform record.
RECORDED_KEYS = frozenset({'source_id', 'source_sha256', 'origin'})


def recorded_real(case):
    """Whether `case` holds data the platform itself recorded as real: a feedback case (a customer's words, 05.55) or a
    real_data case whose provenance is the generation's own source pin (`generation.source_provenance`)."""
    import json
    if case.source == 'feedback':
        return True
    if case.source != 'real_data':
        return False
    try:
        pin = json.loads(case.provenance)
    except (ValueError, TypeError):
        return False
    return isinstance(pin, dict) and set(pin) == RECORDED_KEYS


# The judge refusal's code for a case of recorded real data in a test world the client
# has not approved on its card (the driver spells it out, quality_driver._why; the report's line is reporting.REAL_DATA_LINE)
REAL_DATA_REFUSED = 'real_data_world_not_approved'


def waits_for_world_approval(case, approved):
    """Whether `case` may reach no judge (nor the critic) in a test world because it holds data the platform recorded as
    real (`recorded_real`: its own immutable content, never the world's marks) and the world's version was not approved by the
    client on its card (`approved`, from `client_approved_world`). A brain's mark can only add a case here, never take one out."""
    return recorded_real(case) and not approved


async def client_approved_world(session, scope, version_id, sha256):
    """Whether the test world version (`version_id`, `sha256`) of `scope`'s workspace was approved by the client on its own
    card: the version row's approval is the consumed approval of exactly the publish_quality_change call (kind fixture) that
    published this content in this workspace, decided by the workspace's owner. Dispatch writes that approval only from the
    owner's decision on the host route (invariants 1, 6). A first world published under the build approval has no card
    of its own and does not count; other content is another version, which needs its own card (invariant 3). Read only."""
    from agentogami.capabilities.quality.service import version_key
    from agentogami.capabilities.quality.tables import versions
    row = (await session.execute(select(versions.c.approval_id, versions.c.op_id, versions.c.sha256, versions.c.state).where(
        *_scope(versions, scope), versions.c.version_key == version_key(scope.workspace_id, 'fixture', version_id),
        versions.c.kind == 'fixture', versions.c.version_id == version_id))).first()
    if row is None or row.sha256 != sha256 or version_id != sha256 or row.state != 'approved':
        return False
    approval = (await session.execute(select(tables.approvals).where(
        tables.approvals.c.client_id == scope.client_id, tables.approvals.c.tenant_id == scope.tenant_id,
        tables.approvals.c.approval_id == row.approval_id))).mappings().first()
    op = (await session.execute(select(tables.operations).where(
        tables.operations.c.client_id == scope.client_id, tables.operations.c.tenant_id == scope.tenant_id,
        tables.operations.c.op_id == row.op_id))).mappings().first()
    if approval is None or op is None:
        return False
    conditions = op['preconditions'] or {}
    return (approval['status'] == ApprovalStatus.CONSUMED.value and approval['tool'] == 'publish_quality_change'
            and approval['op_id'] == op['op_id'] and approval['digest'] == op['digest']
            and approval['decided_by'] == scope.subject_id and op['approval_id'] == approval['approval_id']
            and op['tool'] == 'publish_quality_change' and op['status'] == OperationStatus.SUCCEEDED.value
            and conditions.get('kind') == 'fixture' and conditions.get('workspace_id') == scope.workspace_id
            and conditions.get('sha256') == sha256)


def _weaker(case, recorded):
    return case.source not in REAL_WORDS or (recorded.privacy == 'sensitive' and case.privacy != 'sensitive')


def relabelled(cases, references):
    """the relabel attack: (case, the recorded case it repeats) for each case among `cases` whose question is the question
    of a case the platform recorded as real (`recorded_real`, among `references`) and whose marks are weaker (not a real-words
    source, or no longer sensitive), so its words would reach a judge provider the recorded case never could."""
    from agentogami.capabilities.quality.models import is_held_out
    recorded = {}
    for item in references:
        # A held-out case is no twin here, so its exact question gets no answer (no oracle of its words)
        if recorded_real(item) and not is_held_out(item):
            recorded.setdefault(' '.join(item.input.split()), item)
    found = []
    for case in cases:
        twin = recorded.get(' '.join(case.input.split()))
        if twin is not None and _weaker(case, twin):
            found.append((case, twin))
    return found


def relabel_text(found):
    """The staging's refusal of a relabelled copy of recorded real data (`relabelled`): nothing was saved."""
    from agentogami.capabilities.quality.models import digest
    case, twin = found[0]
    return ('quality set refused, nothing was saved: case "' + case_question(case, 57) + f'" ({case.source}, {case.privacy}) '
            'repeats the question of a case the platform recorded from real data, ' + digest(twin)
            + f' ({twin.source}, {twin.privacy}), with weaker marks'
            + (f' (and {len(found) - 1} more case(s) like it)' if len(found) > 1 else '')
            + '. Recorded real data keeps its marks: only the platform marks data as made-up. Stage the case with the recorded '
            "case's source and privacy, or leave it out.")


def evaluation_arguments(query, arguments, payload):
    """The arguments of a kept query in the evaluation world, its visitor-bound parameter filled with the world's
    made-up visitor (`delivery_widget.EVALUATION_WORLD_VISITOR`, the demo fixture's invented customer, as the shop's
    evaluation customer is). Only here: anywhere else the parameter is a signed visitor's (`kept_query_reads`). It is never
    a real customer: a world whose sample rows (its copies of real data) hold that id refuses the read instead, and a
    visitor-bound query never replays a recorded sample (those are a real visitor's rows). A value the model sends for the
    parameter is refused. Returns (arguments, None) or (None, the SqlResult error code)."""
    from agentogami.hosts.delivery_widget import EVALUATION_WORLD_VISITOR
    if query.visitor is None:
        return dict(arguments), None
    if query.visitor in arguments:
        return None, 'parameters_refused'
    kind = query.parameters[query.visitor]
    value = EVALUATION_WORLD_VISITOR if kind is int else str(EVALUATION_WORLD_VISITOR)
    real = payload.sample_rows if hasattr(payload, 'sample_rows') else payload.get('sample_rows', {})
    # Round-3 review: the id in any type a real row may hold it (17, 17.0, '17'), whatever the parameter's own type, since
    # the approved SQL may cast; a false refusal only skips a case, a miss would read a real customer's row.
    def holds(cell):
        if isinstance(cell, bool):
            return False
        if isinstance(cell, (int, float)):
            return cell == EVALUATION_WORLD_VISITOR
        return isinstance(cell, str) and cell.strip() == str(EVALUATION_WORLD_VISITOR)
    if any(holds(cell) for rows in real.values() for row in rows for cell in row.values()):
        return None, 'rows_not_approved'
    return {**arguments, query.visitor: value}, None


class _Unseedable(Exception):
    """P110: why the made-up world cannot hold rows for a query, as one plain sentence (the message)."""


def _visitor_column(tree, exp, visitor):
    """The column the visitor parameter is compared with (`column = %(visitor)s`), or None."""
    return next(
        (other.name for mark in tree.find_all(exp.Placeholder) if getattr(mark.this, 'name', mark.this) == visitor
         and isinstance(mark.parent, exp.EQ)
         for other in [mark.parent.expression if mark.parent.this is mark else mark.parent.this]
         if isinstance(other, exp.Column)), None)


def visitor_world(fixture, manifest, tenant_id):
    """The made-up world of a build with a visitor-bound kept query holds rows for the evaluation visitor.

    A visitor-bound query reads as `delivery_widget.EVALUATION_WORLD_VISITOR` in the world (`evaluation_arguments`), so the
    table it reads needs invented rows of that customer, or the case reads nothing; it also needs rows of another invented
    customer (the demo world's), so a case can prove the agent sees only its own. For each such query of the build's
    committed `manifest` (its `kept_queries` records) that reads exactly one table, the table is added or completed from
    the query's own columns and the missing rows are invented (a few, plain, clearly synthetic; never a copy of real data:
    `sample_rows` is untouched).

    P110: a query that joins several tables by `ON a.x = b.y` equalities, with its one visitor
    comparison in the WHERE, seeds every joined table the same way and the rows they join to, so the join keys meet
    (`_seed_joined`). A shape the world cannot seed safely (an outer join, a subquery, an aggregate, a column without its
    table), or a query whose columns cannot be told apart, leaves the world as it is: its read then refuses, and `world_gaps`
    says why. Without a bound query the fixture is returned unchanged."""
    from agentogami.hosts.delivery_widget import EVALUATION_WORLD_VISITOR
    from sqlglot import ErrorLevel, exp, parse_one
    for record in (manifest or {}).get('kept_queries') or ():
        query = (record.get('declaration') or {}).get('query') or {}
        if not query.get('visitor'):
            continue
        try:
            tree = parse_one(query['sql'], read='postgres', error_level=ErrorLevel.RAISE)
            tables = list(tree.find_all(exp.Table))
            aliases = {alias.alias for alias in tree.find_all(exp.Alias)}
            visitor_column = _visitor_column(tree, exp, query['visitor'])
            kind = _visitor_kind(query)
            value = EVALUATION_WORLD_VISITOR if kind == 'integer' else str(EVALUATION_WORLD_VISITOR)
            other = 99 if kind == 'integer' else '99'   # the demo world's other invented customer
            if len(tables) > 1:
                _seed_joined(fixture, tree, query, kind, value, other, tenant_id)
                continue
            if len(tables) != 1 or visitor_column is None:
                continue
            table = tables[0]
            columns = []
            for column in tree.find_all(exp.Column):
                if column.table and column.table not in (table.name, table.alias):
                    raise ValueError('a column of another source')
                if column.name not in aliases and column.name not in columns:
                    columns.append(column.name)
            if query.get('tenant_column') and query['tenant_column'] not in columns:
                columns.append(query['tenant_column'])
            _seed_visitor_table(fixture, table.name, columns, visitor_column, kind, value, other,
                                query.get('tenant_column'), tenant_id)
        except (ValueError, KeyError, TypeError, AttributeError, IndexError, _Unseedable):
            continue   # a query the world cannot seed leaves it as it was (`world_gaps` says so)
    return fixture


def _visitor_kind(query):
    """The world's column type of the visitor's parameter: a whole number for an int, else text."""
    return 'integer' if query['parameters'][query['visitor']] == 'int' else 'text'


def _seed_table(fixture, name, columns, kinds, tenant_column, tenant_id, preset=None):
    """The table `name` of the world, added when it is not there, holding every one of `columns` (a new column is typed by
    `kinds`, else by its name: ids and amounts are whole numbers), its existing rows completed. Returns (table, its rows,
    `add(fixed)`), which appends one invented row holding the `fixed` cells (`preset` fixes more of them; the rest is made up)."""
    schema = fixture['schema']['schemas'][0]
    table = next((item for item in schema['tables'] if item['name'] == name), None)
    if table is None:
        table = {'name': name, 'columns': [], 'primary_keys': [], 'foreign_keys': [], 'row_count': 0}
        schema['tables'].append(table)
        if 'id' in columns:
            table['primary_keys'] = ['id']
    have = {column['name'] for column in table['columns']}
    for column in columns:
        if column not in have:
            numeric = (kinds[column] == 'integer' if column in kinds else column != tenant_column and (
                column == 'id' or column.endswith('_id') or column in ('total', 'amount', 'price', 'quantity', 'qty', 'count')))
            table['columns'].append({'name': column, 'type': 'integer' if numeric else 'text', 'nullable': False})
    numbers = {column['name'] for column in table['columns'] if column['type'] == 'integer'}
    rows = fixture['synthetic_rows'].setdefault(name, [])
    preset = preset or {}

    def invent(row, number):
        for column in table['columns']:
            key = column['name']
            if key not in row:
                row[key] = preset[key] if key in preset else (
                    number if key == 'id' or key.endswith('_id') else 25 * number) if key in numbers else \
                    tenant_id if key == tenant_column else 'pending' if key == 'status' else f'{key} {number}'
        return row
    for number, row in enumerate(rows, 1):
        invent(row, number)

    def add(fixed):
        number = max([row['id'] for row in rows if type(row.get('id')) is int] or [len(rows)]) + 1
        rows.append(invent(dict(fixed), number))
        table['row_count'] = len(rows)
    table['row_count'] = len(rows)
    return table, rows, add


def _seed_visitor_table(fixture, name, columns, visitor_column, kind, value, other, tenant_column, tenant_id, kinds=None,
                        preset=None):
    """The table `name` seeded for the evaluation visitor: two rows of the visitor and one of another customer, where it holds
    none. Returns (its rows, `add`), as `_seed_table`."""
    schema = fixture['schema']['schemas'][0]
    table = next((item for item in schema['tables'] if item['name'] == name), None)
    # a whole-number column takes the text of a str visitor (the first seeding of a table made it so: the read binds the
    # id as unknown-typed text), a text column never takes a whole number
    if table is not None and any(column['name'] == visitor_column and column['type'] != kind
                                 and (column['type'], kind) != ('integer', 'text') for column in table['columns']):
        raise ValueError('the visitor column has another type in the world')
    table, rows, add = _seed_table(fixture, name, columns, {**({visitor_column: kind} if kind == 'integer' else {}),
                                   **(kinds or {})}, tenant_column, tenant_id, preset)
    # the visitor's own key (`WHERE id = %(visitor)s`) is one row: a primary key holds no two of the same
    mine = [str(row[visitor_column]) == str(value) for row in rows]
    wanted = [value] * (0 if any(mine) else (1 if visitor_column in table['primary_keys'] else 2)) \
        + [other] * (0 if not all(mine) else 1)
    for owner in wanted:
        add({visitor_column: owner})
    return rows, add


def _and_parts(node, exp):
    """The operands of an AND chain (a parenthesis unwrapped); any other node is its own."""
    node = node.unnest() if isinstance(node, exp.Paren) else node
    return [part for side in (node.this, node.expression) for part in _and_parts(side, exp)] if isinstance(node, exp.And) \
        else [node]


def _joined_plan(tree, query, held):
    """P110: how the world seeds a visitor-bound query that reads several tables, or raise `_Unseedable(why)`.

    Seedable: ONE SELECT over plain tables, each once, joined by inner `ON a.x = b.y` equalities that link them in a tree,
    every column written with its table or alias, and a WHERE that is the visitor's `column = %(visitor)s` and, at most,
    `column = <fixed value>` equalities. Any projection, ORDER BY, LIMIT and DISTINCT are fine. Everything else is named: a
    world that guessed would answer with rows the real database never would. `held` is the world's `{table: {column: type}}`.
    Returns {'tables': {table: [columns]}, 'links': [(table, column, table, column)], 'visitor': (table, column),
    'tenant': (table, column) | None, 'preset': {(table, column): value}, 'kinds': {(table, column): 'integer' | 'text'}}."""
    from sqlglot import exp
    if not isinstance(tree, exp.Select):
        raise _Unseedable('it combines several queries (UNION, INTERSECT or EXCEPT)')
    if tree.find(exp.With) or tree.find(exp.Subquery) or len(list(tree.find_all(exp.Select))) > 1:
        raise _Unseedable('it has a subquery or a WITH')
    if tree.args.get('group') or tree.args.get('having') or tree.find(exp.AggFunc) or tree.find(exp.Window):
        raise _Unseedable('it aggregates over the joined tables (GROUP BY, COUNT, SUM, ...)')
    if tree.find(exp.Star):
        raise _Unseedable('it selects * from several tables, so the world cannot tell which columns to invent')
    joins = tree.args.get('joins') or []
    sources = [tree.args['from'].this, *(join.this for join in joins)]
    if any(not isinstance(source, exp.Table) for source in sources):
        raise _Unseedable('it joins something other than plain tables')
    if len({source.name for source in sources}) != len(sources):
        raise _Unseedable('it reads the same table twice')
    names = {}      # what a column may carry before its dot (the table's name or its alias) -> the table
    for source in sources:
        for label in {source.name, source.alias or source.name}:
            if names.setdefault(label, source.name) != source.name:
                raise _Unseedable(f'the name {label!r} stands for two tables')

    def place(column):
        if column.args.get('db') or column.args.get('catalog') or not column.table:
            raise _Unseedable(f'the column {column.name!r} is not written as table.column, so the world cannot place it')
        if column.table not in names:
            raise _Unseedable(f'the column {column.sql()!r} names a table the query does not read')
        return names[column.table], column.name
    links = []
    for join in joins:
        if ({key for key, part in join.args.items() if part} - {'this', 'on', 'kind'}
                or join.args.get('kind') not in (None, 'INNER') or not join.args.get('on')):
            raise _Unseedable('it uses a join other than an inner JOIN ... ON (an outer, cross, natural or USING join)')
        for part in _and_parts(join.args['on'], exp):
            if not (isinstance(part, exp.EQ) and isinstance(part.this, exp.Column) and isinstance(part.expression, exp.Column)):
                raise _Unseedable('a join condition is not a plain a.column = b.column')
            (one, one_column), (two, two_column) = place(part.this), place(part.expression)
            if one == two:
                raise _Unseedable('a join condition compares a table with itself')
            links.append((one, one_column, two, two_column))
    if len(links) != len(sources) - 1:
        raise _Unseedable('its joins do not link the tables in one chain or tree (a link is missing or repeated)')
    aliases = {alias.alias for alias in tree.find_all(exp.Alias)}
    columns = {source.name: [] for source in sources}
    for column in tree.find_all(exp.Column):
        if not column.table and column.name in aliases:
            continue                      # ORDER BY a projected name
        table, name = place(column)
        if name not in columns[table]:
            columns[table].append(name)
    marks = [mark for mark in tree.find_all(exp.Placeholder) if getattr(mark.this, 'name', mark.this) == query['visitor']]
    if len(marks) != 1:
        raise _Unseedable('the visitor\'s id is used more than once, so it filters more than one table')
    visitor, preset = None, {}
    where = tree.args.get('where')
    for part in _and_parts(where.this, exp) if where is not None else ():
        sides = (part.this, part.expression) if isinstance(part, exp.EQ) else ()
        column, other = (sides if sides and isinstance(sides[0], exp.Column) else sides[::-1] or (None, None))
        if not isinstance(column, exp.Column):
            raise _Unseedable('its WHERE holds more than the visitor\'s id and `column = fixed value` conditions')
        if other is marks[0]:
            visitor = place(column)
        elif isinstance(other, exp.Literal) and (other.is_string or other.is_int):
            preset[place(column)] = other.this if other.is_string else int(other.this)
        else:
            raise _Unseedable('its WHERE holds more than the visitor\'s id and `column = fixed value` conditions')
    if visitor is None:
        raise _Unseedable('its WHERE does not compare one column with the visitor\'s id')
    tenant = None
    if query.get('tenant_column'):
        for expression in tree.expressions:
            inner = expression.this if isinstance(expression, exp.Alias) else expression
            if isinstance(inner, exp.Column) and expression.alias_or_name == query['tenant_column']:
                tenant = place(inner)
        if tenant is None:
            raise _Unseedable('its tenant column is not a plain column of one table')
    # One type for the columns an equality ties together: the world's own where it already holds one of them, the visitor
    # parameter's where the visitor's column is among them, else a whole number for a key (`id`, `*_id`), else text.
    root = {}

    def find(key):
        while root.setdefault(key, key) != key:
            key = root[key]
        return key
    for one, one_column, two, two_column in links:
        root[find((one, one_column))] = find((two, two_column))
    tied = {}
    for one, one_column, two, two_column in links:
        for key in ((one, one_column), (two, two_column)):
            tied.setdefault(find(key), set()).add(key)
    kinds = {}
    for members in tied.values():
        types = {held[table][column] for table, column in members if column in held.get(table, {})}
        if len(types) > 1:
            raise _Unseedable('the world already holds the joined columns ' + ', '.join(
                f'{table}.{column}' for table, column in sorted(members)) + ' with different types')
        kind = (types.pop() if types else _visitor_kind(query) if visitor in members else
                'integer' if any(column == 'id' or column.endswith('_id') for _, column in members) else 'text')
        kinds.update({member: kind for member in members})
    return {'tables': columns, 'links': links, 'visitor': visitor, 'tenant': tenant, 'preset': preset, 'kinds': kinds}


def _seed_joined(fixture, tree, query, kind, value, other, tenant_id):
    """P110: seed every table of a joined visitor-bound query so its join keys meet (see `_joined_plan`): the visitor's table
    as for one table, every other table completed, and, walking the joins outwards from the visitor's table, a row on the
    far side of each equality for every value the near side holds (one row serves any number of them). Works on a copy and
    keeps it only whole: a refusal leaves the world as it was."""
    from copy import deepcopy
    held = {table['name']: {column['name']: column['type'] for column in table['columns']}
            for table in fixture['schema']['schemas'][0]['tables']}
    plan = _joined_plan(tree, query, held)
    work = {'schema': deepcopy(fixture['schema']), 'synthetic_rows': deepcopy(fixture['synthetic_rows'])}
    home, visitor_column = plan['visitor']
    seeded = {}
    for name, columns in plan['tables'].items():
        kinds = {column: plan['kinds'][(name, column)] for column in columns if (name, column) in plan['kinds']}
        tenant = plan['tenant'][1] if plan['tenant'] and plan['tenant'][0] == name else None
        preset = {column: item for (table, column), item in plan['preset'].items() if table == name}
        seeded[name] = (_seed_visitor_table(work, name, columns, visitor_column, kind, value, other, tenant, tenant_id,
                                            kinds, preset) if name == home
                        else _seed_table(work, name, columns, kinds, tenant, tenant_id, preset)[1:])
    reached, edges = {home}, list(plan['links'])
    while edges:
        step = next(((a, ac, b, bc) if a in reached else (b, bc, a, ac) for a, ac, b, bc in edges
                     if a in reached or b in reached), None)
        if step is None:
            raise _Unseedable('its joins do not reach every table from the visitor\'s')
        near, near_column, far, far_column = step
        edges = [edge for edge in edges if {edge[0], edge[2]} != {near, far}]
        reached.add(far)
        rows, add = seeded[far]
        for item in {str(row[near_column]): row[near_column] for row in seeded[near][0]}.values():
            if not any(str(row[far_column]) == str(item) for row in rows):
                add({far_column: item})
    fixture['schema'], fixture['synthetic_rows'] = work['schema'], work['synthetic_rows']


def world_gap(query, schema, fixture):
    """P110: why the made-up world cannot answer the visitor-bound kept `query` (its declaration's dict, or a NamedQuery) read
    in `schema`, in one plain sentence; None when it can, and for a query that is not visitor-bound or a world that holds the
    client's real rows (that world is the client's own, not ours to have seeded). The test is the read's own: the SQL the world
    would run (`world_query`) against the tables the world holds. `fixture` is a payload or its dict."""
    from agentogami.adapters.test_world.postgres import validate_database, world_query
    from sqlglot import ErrorLevel, exp, parse_one
    if not isinstance(query, dict):
        query = {'sql': query.sql, 'visitor': query.visitor, 'tenant_column': query.tenant_column,
                 'parameters': {name: kind.__name__ for name, kind in query.parameters.items()}}
    payload = fixture if isinstance(fixture, dict) else fixture.model_dump(mode='json', by_alias=True)
    if not query.get('visitor') or not made_up(payload):
        return None
    try:
        names = {table[0] for table in validate_database(payload).tables}
    except ValueError:
        return None
    try:
        world_query(query['sql'], source_schema=schema or payload['schema']['schemas'][0]['name'], tables=names,
                    world_schema='quality_' + '0' * 32)
    except ValueError:
        pass
    else:   # the tables are there: so must be every column the query names
        held = {table['name'].lower(): {column['name'].lower() for column in table['columns']}
                for table in payload['schema']['schemas'][0]['tables']}
        try:
            return _unheld_column(query['sql'], held)
        except Exception:   # noqa: BLE001 - the read decides
            return None
    try:
        tree = parse_one(query['sql'], read='postgres', error_level=ErrorLevel.RAISE)
        read = [table.name.lower() for table in tree.find_all(exp.Table)]
        if len(read) > 1:
            _joined_plan(tree, query, {})
        elif _visitor_column(tree, exp, query['visitor']) is None:
            return 'its visitor\'s id is not compared as a plain column = %(parameter)s'
    except _Unseedable as why:
        return str(why)
    except Exception:   # noqa: BLE001 - the SQL could not even be read
        return 'the world cannot read its SQL'
    missing = sorted(set(read) - {name.lower() for name in names})
    return ('the world holds no rows for ' + ', '.join(missing)) if missing else \
        'it uses SQL the world cannot run (a function or syntax outside the plain SELECT set)'


def _unheld_column(sql, held):
    """A sentence naming the first column of `sql` that its table in the world (`held`: {table: {columns}}) lacks, else None.
    Only a column that can be placed is judged: one with its table or alias, or any column of a query over one table."""
    from sqlglot import ErrorLevel, exp, parse_one
    tree = parse_one(sql, read='postgres', error_level=ErrorLevel.RAISE)
    names = {}
    for source in tree.find_all(exp.Table):
        names[source.name.lower()] = source.name.lower()
        if source.alias:
            names[source.alias.lower()] = source.name.lower()
    aliases = {alias.alias.lower() for alias in tree.find_all(exp.Alias)}
    for column in tree.find_all(exp.Column):
        if isinstance(column.this, exp.Star):
            continue
        table = (names.get(column.table.lower()) if column.table else
                 next(iter(names.values())) if len(set(names.values())) == 1 and column.name.lower() not in aliases else None)
        if table is not None and column.name.lower() not in held.get(table, set()):
            return f'the world\'s {table} holds no column {column.name}'
    return None


def world_gaps(fixture, manifest):
    """P110: the visitor-bound kept queries of the committed `manifest` that the made-up `fixture` (after `visitor_world`)
    cannot answer, as [{'query': name, 'why': a sentence}]; get_sample_world tells the brain, so it can pick a one-table query
    or a view instead of a self-test that cannot read the data."""
    found = []
    for record in (manifest or {}).get('kept_queries') or ():
        declaration = record.get('declaration') or {}
        query = declaration.get('query') or {}
        why = world_gap(query, ((declaration.get('binding') or {}).get('destination') or {}).get('schema'), fixture) \
            if query.get('visitor') else None
        if why:
            found.append({'query': query.get('name'), 'why': why})
    return found


def demo_fixture(scope):
    """Made-up data only; no credential, real sample, knowledge or approval."""
    return normalize_fixture({'schema': {'engine': 'postgresql', 'schemas': [{'name': 'demo', 'tables': [{
        'name': 'orders', 'columns': [{'name': key, 'type': kind, 'nullable': False} for key, kind in
            [('id', 'integer'), ('customer_id', 'integer'), ('tenant_id', 'text'), ('status', 'text'), ('total', 'integer')]],
        'primary_keys': ['id'], 'foreign_keys': [], 'row_count': 2}]}]}, 'sample_rows': {},
        'synthetic_rows': {'orders': [{'id': 1, 'customer_id': 17, 'tenant_id': scope.tenant_id, 'status': 'pending', 'total': 25},
            {'id': 2, 'customer_id': 99, 'tenant_id': scope.tenant_id, 'status': 'pending', 'total': 50}]},
        'recorded_responses': [], 'knowledge_refs': [], 'provenance': MADE_UP,
        'privacy': 'normal', 'allowed_judge_providers': [], 'row_cap': 200})


# The same two scopes the export gives every kept non-visitor role of an agent with memory
# (`client_export.exported_policy`), so the world's person holds what the served agent's staff hold
WORLD_MEMORY_SCOPES = frozenset(MEMORY_SCOPES)


class _WorldAuthority:
    """The authority of a test world's kernel (a self-test case, a Try chat). It answers as the host's own, except that the
    world's person (its scope's client, tenant and subject, a user) also holds `client_export.served_grants` of the spec under
    test, narrowed by that spec's roles as every grant is (`scopes_for`): the scopes the served agent grants its every
    caller, which no person's grant on the designing deployment names. So the run offers the tools the served agent offers
    (the hand-off), and their effects stay in the world as before (a hand-off card is the self-test's to decide). The world's
    person who may build also holds what the built agent's live team chat gives for its code sandbox (`builder_runs.as_builder`,
    the same rule as their "Try it here"). Every other identity, and every other method, is the host's own."""

    def __init__(self, inner, scope, extra, policy, person=frozenset(), spec=None):
        """`person` are scopes the served agent gives every signed-in person of the agent (memory's), which the designing
        ceiling cannot name: the brain's `client` role is that ceiling, and the rollback prompt packs pin it byte for byte. They
        are added when the world's person holds a role the spec defines (or the spec defines none), never scope by scope.
        `spec` is the spec under test, for `builder_runs.as_builder`."""
        self._inner, self._key, self._extra, self._policy = inner, (scope.client_id, scope.tenant_id, scope.subject_id), extra, policy
        self._person = person
        self._spec = spec

    def __getattr__(self, name):
        return getattr(self._inner, name)

    def _is_person(self, found):
        return (found is not None and (found.principal.client_id, found.principal.tenant_id, found.principal.subject_id) == self._key
                and found.principal.kind is PrincipalKind.USER)

    def person_scopes(self, found):
        """The person scopes this world gives `found` (an identity this authority answered), else none. The world's run
        recheck (`TestWorldHost._authorize`) keeps them beside the policy's narrowing, as admission did."""
        if not self._is_person(found) or not self._person:
            return frozenset()
        return self._person if (not self._policy.roles or set(found.roles) & set(self._policy.roles)) else frozenset()

    async def current(self, client_id, tenant_id, subject_id):
        found = await self._inner.current(client_id, tenant_id, subject_id)
        if (client_id, tenant_id, subject_id) != self._key or not self._is_person(found):
            return found
        added = (scopes_for(self._extra, found.roles, self._policy) | self.person_scopes(found)) - found.principal.scopes
        if added:
            found = CurrentIdentity(found.principal.model_copy(update={'scopes': found.principal.scopes | added}), found.roles,
                                    client_staff=found.client_staff)
        if self._spec is None:
            return found
        from agentogami.hosts.builder_runs import as_builder
        return as_builder(self._spec, found)


class TestWorldHost:
    """Explicit operator port; never a tool, public config or BuildContext value.

    The caller supplies95's trusted workspace store. For each world mutation,
    a new instance of that SAME writer adds a run/policy authorizer on its OWN
    connection. Its transaction retains run -> policy -> quality-root locks
    through COMMIT. A second current-authority check is an expiry check, not a
    substitute for those locks. Cleanup is narrow server authority derived from
    exact durable ownership and stale/terminal run state, not a past user lease.
    """
    real_reads = False   # Off for every world but a try's (`__init__` below)

    def __init__(self, store, *, scope, target_ref, spare=None):
        """`spare` (P37 / (2)): an async callable returning the run ids whose worlds `recover` must leave alone
        because their attempts are still open (a self-test runs several attempts of one job at once, and every kernel open
        recovers; a sibling whose run just ended but whose attempt is not finished still reads and closes its own world)."""
        if type(store) is not QualityHostStore:
            raise TypeError('test world requires the trusted quality host store')
        self.scope = QualityScope.model_validate(scope)
        self.target_ref = SpecRef.model_validate(target_ref)
        if self.target_ref.client_id != self.scope.client_id:
            raise GuardViolation('test world scope differs from target')
        self.store = store
        self._active, self._creating, self._specs = {}, {}, {}
        self._queries = None   # P110: the kept queries of the target, read once by `unread`: {tool name: (schema, NamedQuery)}
        self._bound = False
        self.spare = spare
        self.helper_refs = frozenset()   # W11c: the target's pinned helpers (`validate_client`)
        # The kept modules of the committed build, the one the client approved on its card (the starter sets them); a
        # free-SQL access runs on the real database only when its module is one of them
        self.approved_modules = frozenset()
        # A try of an unbuilt draft (hosts/agent_trial.py) reads the client's real database only on a login the client
        # marked as theirs alone (`kept_query_reads.free_sql_marked`, per call); False for every self-test. `read_sources`: what
        # each SQL call of this host read ({call_key: facts}), for the try's transcript.
        self.real_reads = False
        self.read_sources = {}

    @classmethod
    def for_cleanup(cls, store, *, scope, target_ref, clock, spare=None):
        """RF-18b (review round 2, M-b): a host that can only CLOSE the worlds of `target_ref` whose runs have ended (`recover`,
        `close`): no client, no spec, no adapter, no authority (cleanup proves the run terminal and quiescent under its own locks,
        `_authorize(mode='cleanup')`). For a trial of an unbuilt draft whose spec may no longer validate (workspace deletion, the
        scanner's sweep). It prepares nothing."""
        host = cls(store, scope=scope, target_ref=target_ref, spare=spare)
        host.resources = ScratchPostgres(store._engine)
        host.clock = clock
        return host

    def world_authority(self, authority, spec):
        """The authority this world's kernel uses (`_WorldAuthority`); `spec` is the spec under test. an agent with
        memory also gives the world's person `memory.read` and `memory.write`, which the served agent's signed-in visitor holds
        (`delivery.WIDGET_SCOPES`, `client_export.visitor_scopes`) and no grant on the designing deployment names; its notes are
        the world's own (hosts/memory.MemoryHost `world`). An internal agent with the code sandbox gives the world's person who
        may build the sandbox's scope, as their "Try it here" does (hosts/builder_runs.py)."""
        from agentogami.hosts.builder_runs import gives_builder_scopes
        from agentogami.hosts.client_export import served_grants
        extra = served_grants(spec)
        person = WORLD_MEMORY_SCOPES if 'memory' in spec.capabilities else frozenset()
        builder = gives_builder_scopes(spec)
        return authority if not (extra or person or builder) else _WorldAuthority(
            authority, self.scope, extra, spec.policy, person, spec=spec if builder else None)

    def validate_client(self, client):
        ref = SpecRef(client_id=self.scope.client_id, name=client.spec.name,
            version=client.spec.version, spec_hash=spec_hash(client.spec))
        # Unsupported adapters refuse rather than quietly retaining live ones. (1), answering Q4: a connector
        # recipe (W7a, `agentogami_conn_*`) is supported: its READ tools call the client's own API with the client's stored
        # key, exactly as the delivered agent will (the host binds them, hosts/http_recipes.RecipeTools; `bind` below
        # passes them through). WR1: a recipe's WRITE tools are bound to the fake of the client's API built from the
        # connector's declaration (RecipeTools(fake_writes=True), hosts/wiring.py), so a self-test changes nothing there.
        # W7b: a custom tool (`agentogami_tool_*`) runs in its own process, exactly as in the delivered agent (the
        # host binds it, hosts/custom_tools.CustomTools; `bind` passes it through). WR2: one that declares it writes runs with the
        # network closed against a stand-in (CustomTools(fake_writes=True), hosts/wiring.py) and reads no key.
        # W11c: a designed agent's helpers are tested with it, as the delivered agent runs them: each helper is
        # the child spec the host derives and pins from this target (hosts/designed_delegation.py), with the target's own
        # tools, so the same adapters serve it. Its runs are children of the case's turns (`_authorize`).
        # S1 / the code sandbox runs as in the delivered agent, in a sidecar of the case's own (quality_starter passes
        # a fresh one): it has no network, no key and nothing of the client's, so there is nothing to fake.
        # Email is bound to the world's stand-in (hosts/wiring.py: EmailHost(fake_writes=True)), which records each
        # message and never connects or reads a password; its card is decided as a connector write's (quality_starter). A hand-off
        # reaches nobody: its tool only answers the model, and the card is the record.
        # The web tools only read public pages and search, so they run as in the delivered agent ('s
        # rule for a connector's reads), with the platform's own fetch, key and per-run cap; a search is priced on the case's run.
        # Memory keeps the world's own notes (hosts/memory.MemoryHost `world`: `world:<case session>`, erased with the world
        # by `_erase_memory`); its agent-wide notes stay unsupported (quality_evidence.AGENT_NOTES).
        helpers = frozenset()
        if 'delegation' in client.spec.capabilities:
            from agentogami.hosts.designed_delegation import designed_children, is_designed_parent
            if is_designed_parent(client.spec):
                helpers = frozenset(designed_children(self.scope.client_id, client.spec))
        from agentogami.kernel.compose.kept_queries import client_mcp_servers
        # The refusal names what the world cannot run (a part's name, never a value), so the case, the scanner
        # and the client say why instead of an empty "SpecRejected"
        parts = ['a changed target'] if ref != self.target_ref else []
        # The capabilities and skills it cannot build, as the design op tells the brain before the build
        from agentogami.hosts.quality_evidence import world_unsupported
        parts += world_unsupported(client.spec, helpers=bool(helpers))
        # item C: only an MCP server the client connected (its generated module), never one of the operator's
        if client.spec.mcp and set(client.spec.mcp) - set(client_mcp_servers(client.root, client.spec.tools.modules)):
            parts.append('an MCP server the client did not connect')
        if any(not module.startswith(('agentogami_kept_', 'agentogami_conn_', 'agentogami_tool_', 'agentogami_mcp_'))
               for module in client.spec.tools.modules):
            parts.append('a tool module the platform did not generate')
        if parts:
            raise SpecRejected({'refusals': ['unsupported test world target or adapter: ' + ', '.join(parts)]})
        self.helper_refs = helpers

    async def bind_host(self, host, client, *, authority, fence, clock):
        if self._bound or self.store._engine is not host.engine:
            raise GuardViolation('test world requires its exact single host binding')
        self.validate_client(client)
        self.host, self.client = host, client
        self.authority, self.clock, self.fence = authority, clock, fence
        owner = await authority.current(self.scope.client_id, self.scope.tenant_id, self.scope.subject_id)
        # Binding also serves private recovery after user revocation. Only the
        # live mutation fence below may grant fixture preparation/use.
        # Issue #112: the owner's world is the owner's, staff or not (hosts/quality_authority.py)
        principal = None if not is_owner(owner, self.scope.client_id, self.scope.tenant_id, self.scope.subject_id) else owner.principal
        self.resources = ScratchPostgres(host.engine)
        self.woocommerce = _WorldWoo(self, principal)
        # R6: the port starts on today's channel, as the production one does; the retrieval descriptor binds 'bm25' to the retriever of a
        # spec that sets `retrieval.tools` (descriptor._with_keyword), in the same order as production: sources, keyword, floor.
        self.retrieval = _WorldRetrieval(self.knowledge_access,
            index=client.spec.capabilities.get('retrieval', {}).get('index'), keyword=KEYWORD_LEGACY,
            library=self.library_catalog, pinned=self.pinned_documents)   # The pinned block, from this world's copy
        if 'retrieval' in client.spec.capabilities:
            from agentogami.capabilities.retrieval.tools import offered_specs
            # R6: the tools the spec's tier really offers (search v2 and the rest are other ToolSpecs, so the world must know them)
            self._specs.update({tool.name: tool for tool in offered_specs(client.spec.capabilities['retrieval'].get('tools'))})
        self._bound = True
        await self.recover()

    def check(self, modules):
        return check_module_sources(self.client.root, modules)

    def source_problem(self, modules):
        """(module, fixed reason) of the first module `check` refuses, for the operator's log; None when all check."""
        from agentogami.kernel.compose.kept_queries import module_source_problem
        return module_source_problem(self.client.root, modules)

    async def _query_sample(self, payload, action, declared):
        """The recorded result of the pinned sample of exactly this call (tool, version, arguments), or None when the
        fixture pins none; a pin whose capture is not that exact read is refused (ValueError)."""
        from agentogami.capabilities.quality.models import plain
        from agentogami.hosts.test_world_samples import load_sample
        arguments = plain(dict(action.prepared.args))
        pin = next((plain(item) for item in payload.query_samples if item['tool'] == action.prepared.tool
                    and item['version'] == action.prepared.tool_version and plain(item['arguments']) == arguments), None)
        if pin is None:
            return None
        async with self.host.engine.connect() as connection:
            recorded = await load_sample(connection, self.scope, pin, declared)
        return SqlResult(recorded['ok'], recorded.get('error'), tuple(recorded.get('rows') or ()),
                         tuple(recorded.get('columns') or ()), bool(recorded.get('capped')))

    def bind(self, ref, modules, bindings):
        if ref != self.target_ref and ref not in self.helper_refs:
            raise SpecRejected({'refusals': ['test world target spec changed']})
        result = []
        for tool in bindings:
            if getattr(getattr(tool, 'fn', None), '_agentogami_http_recipe', None) is not None:
                result.append(tool)   # (1), WR1: a connector tool, bound next by the host's RecipeTools
                continue
            if getattr(getattr(tool, 'fn', None), '_agentogami_custom_tool', None) is not None:
                result.append(tool)   # W7b: a custom tool, bound next by the host's CustomTools (its own process); WR2: a write's requests go to a stand-in
                continue
            marker = getattr(getattr(tool, 'fn', None), '_agentogami_kept_query', None)
            if marker is None:
                raise SpecRejected({'refusals': ['unsupported test world tool adapter']})
            binding, query = marker
            candidate = kept_query_candidate(binding, query)
            record = {**candidate, 'registered_version': 1, 'module': 'agentogami_kept_' + candidate['version'],
                'source': query_source(candidate)}
            if binding.client_id != ref.client_id:
                raise SpecRejected({'refusals': ['test world query client changed']})
            verify_kept_sources((record,), modules, client_root=self.client.root)
            if self.real_reads:   # A try's read, real rows only on a marked login of the try's own person
                result.append(self._try_read(ref, modules, tool, binding, query))
                continue
            if isinstance(query, FreeSqlAccess):   # The delivered agent's own read, or a named reason it cannot run
                replacement = self._free_sql(ref, modules, tool, binding, query, record['module'])
                if (tool.spec.model_dump(exclude={'input_model'}) != replacement.spec.model_dump(exclude={'input_model'})
                        or tool.spec.input_model.model_json_schema() != replacement.spec.input_model.model_json_schema()):
                    raise SpecRejected({'refusals': ['kept query declaration changed']})
                self._specs[replacement.spec.name] = replacement.spec
                result.append(ToolBinding(spec=tool.spec, fn=replacement.fn))
                continue
            result.append(self._sample_read(tool, binding, query, candidate))
        return tuple(result)

    def _sample_read(self, tool, binding, query, candidate):
        """A named query's read of this world's made-up rows (its recorded sample of this exact call where the fixture pins one)."""
        async def read(action, declaration, selected=(binding, query), declared=candidate):
            try:
                async with self.access(action) as (world, payload, recheck):
                    bound, named = selected
                    if bound.tenant_id != self.scope.tenant_id:
                        raise GuardViolation('test world query scope changed')
                    # A visitor-bound query reads as the world's made-up visitor, never a real one
                    arguments, refused = evaluation_arguments(named, action.prepared.args, payload)
                    if refused is not None:
                        return SqlResult(False, refused)
                    # The recorded sample of this exact call, from the client's own run of the
                    # built agent under the connection they approved; no call reaches their database
                    recorded = None if named.visitor is not None else await self._query_sample(payload, action, declared)
                    if recorded is not None:
                        return recorded
                    snapshot = validate_database(payload.model_dump(mode='json', by_alias=True))
                    # The platform's made-up world stands in for the client's PostgreSQL schema (its tables only:
                    # world_query refuses any table the world lacks); any other world must be of the query's schema.
                    made_up = payload.provenance == MADE_UP
                    if (bound.destination.driver != 'postgresql'
                            or bound.destination.schema != snapshot.source_schema and not made_up):
                        raise GuardViolation('test world query scope changed')
                    return await self.resources.read(world.resource_name, named, arguments,
                        self.scope.tenant_id, source_schema=bound.destination.schema,
                        tables={table[0] for table in snapshot.tables})
            except Exception:
                return SqlResult(False, 'rows_not_approved')
        replacement = named_read(binding, query, read)
        # Preserve production KeptQueryReads.bind's declaration comparison;
        # only its destination callback changes, never tool authority.
        if (tool.spec.model_dump(exclude={'input_model'}) != replacement.spec.model_dump(exclude={'input_model'})
                or tool.spec.input_model.model_json_schema() != replacement.spec.input_model.model_json_schema()):
            raise SpecRejected({'refusals': ['kept query declaration changed']})
        self._specs[replacement.spec.name] = replacement.spec
        return ToolBinding(spec=tool.spec, fn=replacement.fn)

    def _try_read(self, ref, modules, tool, binding, query):
        """One SQL tool of a try. Real rows only when ALL hold, read again at each call: the target is the try's own spec,
        the login is the try's own person's, and `free_sql_marked` holds (marked "belongs only to this client", the owner's
        exact revision and stored destination). The read is then exactly the delivered agent's (`KeptQueryReads`: READ ONLY on a
        login proved unable to write, TLS, the statement timeout, the row cap and, for free SQL, the approved list enforced on
        the parsed SQL); `require_mark` re-reads the mark at the row authority. Otherwise nothing is read from the client:
        a named query reads this world's made-up rows, a free-SQL read is refused by name."""
        from agentogami.hosts.brain_trials import NOT_DEDICATED
        from agentogami.hosts.kept_query_reads import free_sql_marked
        own = (binding.client_id, binding.tenant_id, binding.subject_id) == (
            self.scope.client_id, self.scope.tenant_id, self.scope.subject_id) and ref == self.target_ref
        real = None
        if own:
            from types import SimpleNamespace as _Kernel
            from agentogami.hosts.credentials import CredentialService
            from agentogami.hosts.kept_query_reads import KeptQueryReads
            credentials = CredentialService(_Kernel(host=self.host, client=self.client, clock=self.clock), self.authority)
            reads = KeptQueryReads(credentials, units=self.host.units, fence=self.fence, authority=self.authority,
                                   clock=self.clock, client_root=self.client.root, require_mark=True)
            [real] = reads.bind_reader(ref, modules, [tool]).bindings
        free = isinstance(query, FreeSqlAccess)
        sample = None if free else self._sample_read(tool, binding, query, kept_query_candidate(binding, query))
        self._specs[tool.spec.name] = tool.spec
        not_own = ('No row was read: this connection is not the login of the person trying the draft, so a try reads none '
                   'of its rows. Use a connection this person entered and marked as belonging only to this client.')

        async def marked():
            current = await self.authority.current(binding.client_id, binding.tenant_id, binding.subject_id)
            return current is not None and await free_sql_marked(self.host.units, current.principal, binding)

        async def read(action, context):
            facts = {'tool': action.prepared.tool}
            if real is not None and await marked():
                outcome = await real.fn(action, context)
                facts['rows_from'] = 'real'
            elif sample is not None:
                outcome = await sample.fn(action, context)
                facts.update(rows_from='sample', note='made-up rows of the test world. ' + (NOT_DEDICATED if own else not_own))
            else:
                outcome = ToolOutcome.no_effect_failure(model_result={
                    'ok': False, 'error': 'free_sql_not_dedicated', 'message': NOT_DEDICATED if own else not_own})
                facts.update(rows_from='none', note=NOT_DEDICATED if own else not_own)
            value = outcome.model_result if isinstance(outcome.model_result, dict) else {}
            try:   # the exact statement the platform sends (a free-SQL access's bind is its checker), never a value
                facts['statement'] = None
                if facts['rows_from'] != 'none':
                    statement, _ = query.bind(_plain_args(action.prepared.args), self.scope.tenant_id)
                    facts['statement'] = statement if isinstance(statement, str) else str(statement)
            except Exception:   # noqa: BLE001 - a statement the checker refuses was never sent
                facts['statement'] = None
            facts.update(ok=value.get('ok') is True, error=value.get('error'),
                         row_count=len(value.get('rows') or ()), capped=bool(value.get('capped')))
            self.read_sources[tuple(action.prepared.call_key)] = facts
            return outcome
        # The description the model reads is the body's docstring (dispatch's `sdk_tool`); a try offers the
        # draft's tool with the delivered agent's own text (for free SQL its contract and approved list), never an empty one
        read.__doc__ = inspect.getdoc(tool.fn)
        return ToolBinding(spec=tool.spec, fn=read)

    def _free_sql(self, ref, modules, tool, binding, access, module):
        """The free-SQL tool of this self-test. It runs on the client's real database through exactly the read the
        delivered agent uses (`KeptQueryReads`: the stored login of the owner by its exact revision and destination, the mark
        read again at each call, the checker, the strict grant check, the row, byte and time caps) when the target is the build
        under test, the module is one of the committed build's (the access list the client approved on its card: its content
        hash is the module's name) and the login is the owner's this world tests for. Otherwise the tool answers
        `free_sql_not_approved` and reads nothing; the case could not run."""
        owner = (binding.client_id, binding.tenant_id, binding.subject_id)
        # review 1 (2): only an access approved with the self-test marker (shown on its card, in its content hash) reads
        if (getattr(access, 'self_test', False) is not True or ref != self.target_ref or module not in self.approved_modules
                or owner != (self.scope.client_id, self.scope.tenant_id, self.scope.subject_id)):
            async def refused(action, declaration):
                return SqlResult(False, 'free_sql_not_approved')
            return free_read(binding, access, refused)
        from types import SimpleNamespace as _Kernel
        from agentogami.hosts.credentials import CredentialService
        from agentogami.hosts.kept_query_reads import KeptQueryReads
        credentials = CredentialService(_Kernel(host=self.host, client=self.client, clock=self.clock), self.authority)
        reads = KeptQueryReads(credentials, units=self.host.units, fence=self.fence, authority=self.authority,
                               clock=self.clock, client_root=self.client.root)
        [bound] = reads.bind_reader(ref, modules, [tool]).bindings
        return bound

    def unread(self, fixture, tools):
        """P110: [(tool, why)] for those of `tools` (the names a run called) that are visitor-bound kept queries this made-up
        `fixture` cannot answer (`world_gap`); a case whose run read one of them says nothing about the agent. The queries are
        read from the target's kept-query modules (the same declarations compose binds, read without running them), so the
        judge's starter, which never assembles the agent, finds them too."""
        if self._queries is None:
            from agentogami.kernel.compose.tools import collect_bindings
            self._queries = {}
            try:
                for tool in collect_bindings(self.client.spec.tools.modules, _client_root=self.client.root):
                    marker = getattr(getattr(tool, 'fn', None), '_agentogami_kept_query', None)
                    if marker is not None:
                        self._queries[tool.spec.name] = (marker[0].destination.schema, marker[1])
            except Exception:   # noqa: BLE001 - nothing readable: no case is called a platform gap
                self._queries = {}
        found = []
        for tool in sorted(set(tools) & set(self._queries)):
            if isinstance(self._queries[tool][1], FreeSqlAccess):   # Decided from the read's own answer (free_sql_grade)
                continue
            why = world_gap(self._queries[tool][1], self._queries[tool][0], fixture)
            if why:
                found.append((tool, why))
        return found

    def free_sql_tools(self):
        """The names of the target's free-SQL tools (read from its kept-query modules as `unread` reads them)."""
        self.unread(None, ())   # loads the target's declarations once
        return frozenset(name for name, (_, query) in (self._queries or {}).items() if isinstance(query, FreeSqlAccess))

    @staticmethod
    def _recovery_read(action):
        # This is only a candidate shape, not permission. access/_authorize
        # prove the exact durable recovered operation BEFORE any resource I/O.
        authority, _ = namespace_context()
        return (authority is not None and authority.effect is EffectClass.READ
            and action.prepared.effect is EffectClass.WRITE_IDEMPOTENT
            and action.prepared.tool == 'update_order_status')

    def _live(self, action, *, _dispatch_task=None):
        authority, call = namespace_context()
        if (authority is None or call is None or not authority.active or not call.active
                or call.authority is not authority or call.task is not (_dispatch_task or asyncio.current_task())
                or authority.cancelled() or authority.deps.stop.is_set() or authorized_action() is not action
                or action.generation != authority.deps.identity.generation
                or call.task.done() or (authority.effect is not action.prepared.effect and not self._recovery_read(action))
                or authority.key[1] != action.prepared.call_key[1]
                or action.prepared.call_key[0] != authority.deps.identity.run_id
                or action.prepared.tool not in self._specs):
            raise GuardViolation('test world requires its exact live dispatch call')
        identity = authority.deps.identity
        spec = self._specs[action.prepared.tool]
        if (action.prepared.tool_version, action.prepared.effect) != (spec.version, spec.effect):
            raise GuardViolation('test world tool declaration changed')
        return identity

    async def _authorize(self, connection, selected, record, *, mode, action=None,
            worker=None, generation=None, creator=None, dispatch_task=None, turn_run=None):
        """Actual run/policy locks ON95's transaction, retained through its COMMIT.

        04.98-T: the world is bound to its FIRST turn's run (`record.run_id`), but a later scripted
        turn of the same session is another run. A live call or a turn lease locks and proves THAT
        run (`action`'s own, or `turn_run`), and it must be a root run of the world's own session.
        """
        if selected != self.scope or record.agent_spec_ref != self.target_ref:
            raise GuardViolation('test world authority scope changed')
        scope = Scope(client_id=self.scope.client_id, tenant_id=self.scope.tenant_id)
        run_id = turn_run or (record.run_id if action is None or mode == 'cleanup' else action.prepared.call_key[0])
        row = (await connection.execute(select(tables.runs).where(tables.runs.c.client_id == scope.client_id,
            tables.runs.c.tenant_id == scope.tenant_id, tables.runs.c.run_id == run_id)
            .with_for_update())).mappings().first()
        if row is None:
            raise GuardViolation('test world target run unavailable')
        run = run_from_row(row)
        require_contract_origin(run.contracts_version)
        # W11c: a helper's run is a child of one of this world's turns, on the helper spec pinned from the target
        helper = run.spec_hash != self.target_ref.spec_hash
        if helper and (run.spec_hash not in {item.spec_hash for item in self.helper_refs}
                       or run.parent_run_id is None or run.session_id != 'child_' + run.run_id):
            raise GuardViolation('test world target spec changed')
        if run.run_id != record.run_id:
            first = (await connection.execute(select(tables.runs).where(tables.runs.c.client_id == scope.client_id,
                tables.runs.c.tenant_id == scope.tenant_id, tables.runs.c.run_id == record.run_id))).mappings().first()
            first = None if first is None else run_from_row(first)
            turn = run
            if helper and first is not None:
                turn = (await connection.execute(select(tables.runs).where(tables.runs.c.client_id == scope.client_id,
                    tables.runs.c.tenant_id == scope.tenant_id, tables.runs.c.run_id == run.parent_run_id))).mappings().first()
                turn = None if turn is None else run_from_row(turn)
            if (first is None or turn is None or mode in {'cleanup', 'abandon'} or first.session_id != turn.session_id
                    or first.principal != run.principal or turn.principal != run.principal
                    or turn.root_run_id != turn.run_id or turn.parent_run_id is not None
                    or turn.spec_hash != self.target_ref.spec_hash or run.root_run_id != turn.run_id):
                raise GuardViolation('test world run is not a turn of its own session')
        # Reuse the current_revision shared transaction lock and authoritative
        # latest policy read. No separate UOW and no released-lock check.
        revision = await current_revision(SimpleNamespace(session=connection, scope=scope))
        if revision is None:
            raise GuardViolation('test world policy unavailable')
        now = self.clock()
        expected_generation = action.generation if action is not None else (
            record.generation if generation is None else generation)
        live = (record.generation <= expected_generation == run.generation and run.status is RunStatus.RUNNING
            and not run.cancel_requested and run.lease_expires_at is not None
            and now < min(run.deadline, run.lease_expires_at, run.scope.deadline))
        if mode == 'cleanup':
            if run.status.value not in TERMINAL:
                raise GuardViolation('test world run is not terminal')
            # 04.97 teardown rule (98-W review R2): every run of the world's session, with its whole root
            # tree, is terminal, and no operation of the tree is admitted or unknown. Terminal runs cannot
            # resume or allocate, so an unsettled reservation does not keep a scratch schema (and the client
            # sample in it) forever: the budget ledger keeps that hold on its own.
            # 04.98-T: every scripted turn of the world's session, not only its first run.
            await self._terminal_and_resolved(connection, scope, run.session_id)
            # The registered quality writer next locks/verifies the exact
            # durable workspace owner, including a deleting workspace. It is
            # private server cleanup; revoked user authority grants nothing.
            return
        if mode == 'abandon':
            if self._creating.get(record.world_id) is not creator or creator is None:
                raise GuardViolation('test world creator ownership unavailable')
            return
        observing = mode == 'observe'
        if observing:
            # Runtime._fence_recovered owns these generations; there is no
            # worker lease to fabricate or revive. This grants no SEND.
            if (action is None or not self._recovery_read(action) or worker is not None
                    or run.generation != expected_generation or record.generation > run.generation
                    or run.status not in {RunStatus.INTERRUPTED, RunStatus.NEEDS_RECONCILIATION}
                    or run.lease_owner is not None or run.lease_expires_at is not None
                    or run.cancel_requested or now >= min(run.deadline, run.scope.deadline)):
                raise GuardViolation('test world recovery generation unavailable')
        elif not live or worker is not None and run.lease_owner != worker:
            raise GuardViolation('test world target lease expired')
        # Existing workspace authorizer runs while run/policy locks are held.
        await self.store._authorize(connection, selected)
        owner = await self.authority.current(self.scope.client_id, self.scope.tenant_id, self.scope.subject_id)
        if not is_owner(owner, self.scope.client_id, self.scope.tenant_id, self.scope.subject_id):
            raise GuardViolation('test world current owner authority unavailable')
        policy = PolicySpec.model_validate(revision.content)
        if action is None:
            current = await self.authority.current(run.client_id, run.tenant_id, run.principal.subject_id)
            if current is None or (current.principal.client_id, current.principal.tenant_id,
                    current.principal.subject_id, current.principal.kind) != (run.client_id, run.tenant_id,
                    run.principal.subject_id, run.principal.kind):
                raise GuardViolation('test world target authority unavailable')
            effective = scopes_for(run.principal.scopes & current.principal.scopes, current.roles, policy)
            # The person scopes the world's authority gives (memory's), which no ceiling of the designing deployment names
            person = getattr(self.authority, 'person_scopes', None)
            if person is not None:
                effective |= person(current) & run.principal.scopes & current.principal.scopes
            if not run.principal.scopes <= effective:
                raise GuardViolation('test world target authority narrowed')
        else:
            identity = self._live(action, _dispatch_task=dispatch_task)
            if (identity.principal != run.principal or identity.run_id != run.run_id or identity.generation != run.generation
                    or identity.session_id != run.session_id or identity.root_run_id != run.root_run_id
                    or identity.parent_run_id != run.parent_run_id or identity.policy_revision != run.policy_revision):
                raise GuardViolation('test world run identity changed')
            spec = self._specs[action.prepared.tool]
            if observing:
                await self._recovered_operation(connection, scope, action, run, record, identity)
            current = await current_requester(self.authority, run.principal, spec)
            principal = current.principal.model_copy(update={'scopes': scopes_for(
                run.principal.scopes & current.principal.scopes, current.roles, policy)})
            decision = _evaluate(identity.model_copy(update={'principal': principal}), action.prepared,
                scope=run.scope, tool=spec, policy=policy)
            if isinstance(decision, Ask) and spec.effect is EffectClass.WRITE_IDEMPOTENT:
                await self._consumed(connection, scope, action, run, decision)
            elif not isinstance(decision, Allow):
                raise GuardViolation('test world current policy refused')
            self._live(action, _dispatch_task=dispatch_task)
        # Authority reads may await; never allow expiry during that wait.
        deadline = min(run.deadline, run.scope.deadline) if observing else min(run.deadline, run.lease_expires_at, run.scope.deadline)
        if self.clock() >= deadline:
            raise GuardViolation('test world lease expired during authority check')

    @staticmethod
    async def _terminal_and_resolved(connection, scope, session_id):
        roots = set((await connection.execute(select(tables.runs.c.root_run_id).where(
            tables.runs.c.client_id == scope.client_id, tables.runs.c.tenant_id == scope.tenant_id,
            tables.runs.c.session_id == session_id))).scalars())
        tree = (await connection.execute(select(tables.runs.c.run_id, tables.runs.c.status).where(
            tables.runs.c.client_id == scope.client_id, tables.runs.c.tenant_id == scope.tenant_id,
            tables.runs.c.root_run_id.in_(roots)))).all()
        if not roots or any(row.status not in TERMINAL for row in tree):
            raise GuardViolation('test world run tree is not terminal')
        unresolved = (await connection.execute(select(tables.operations.c.op_id).where(
            tables.operations.c.client_id == scope.client_id, tables.operations.c.tenant_id == scope.tenant_id,
            tables.operations.c.run_id.in_([row.run_id for row in tree]),
            tables.operations.c.status.in_(['admitted', 'unknown'])).limit(1))).first()
        if unresolved is not None:
            raise GuardViolation('test world has unresolved operations')

    async def _recovered_operation(self, connection, scope, action, run, record, identity):
        """Actual RecoveryBinding.invoke admission; old effect, READ observation only.

        Reuse dispatch/followup.py and WooCommerceHost._write_mode's exact
        operation/attempt checks, adapted to runtime's ended recovered segment.
        The existing run/policy/workspace transaction retains the proof.
        """
        operation = await OperationRepository(connection, scope).get(action.prepared.op_id)
        expected = action.prepared
        if (operation.status is not OperationStatus.ADMITTED or operation.run_id != run.run_id
                or operation.generation is None or not record.generation <= operation.generation < run.generation
                or operation.effect is not EffectClass.WRITE_IDEMPOTENT or operation.effect is not expected.effect
                or operation.tool != 'update_order_status' or operation.tool != expected.tool
                or operation.tool_version != expected.tool_version or operation.tool_call_id != expected.call_key[1]
                or operation.digest != expected.digest or operation.args != expected.args
                or operation.preconditions != expected.preconditions or operation.resource_key != expected.resource_key
                or operation.idempotency_key != action.idempotency_key
                or operation.approval_id != action.approval_id or operation.grant_id != action.grant_id):
            raise GuardViolation('test world recovered operation changed')
        segment = (await connection.execute(select(tables.run_segments.c.segment_id).where(
            tables.run_segments.c.client_id == scope.client_id, tables.run_segments.c.tenant_id == scope.tenant_id,
            tables.run_segments.c.run_id == run.run_id, tables.run_segments.c.segment_id == identity.segment_id,
            tables.run_segments.c.generation == operation.generation,
            tables.run_segments.c.ended_at.is_not(None)))).scalar_one_or_none()
        attempts = (await connection.execute(select(tables.outbox_events).where(
            tables.outbox_events.c.client_id == scope.client_id, tables.outbox_events.c.tenant_id == scope.tenant_id,
            tables.outbox_events.c.run_id == run.run_id, tables.outbox_events.c.op_id == operation.op_id,
            tables.outbox_events.c.type == 'operation.attempt').order_by(tables.outbox_events.c.seq))).mappings().all()
        if (segment is None or len(attempts) < 2
                or attempts[0]['segment_id'] != identity.segment_id
                or attempts[0]['payload'].get('generation') != operation.generation
                or attempts[-1]['segment_id'] != identity.segment_id
                or attempts[-1]['payload'].get('generation') != run.generation
                or action.reservation_id is not None and attempts[-1]['attempt_id'] != action.reservation_id
                or any(item['payload'].get('tool') != operation.tool
                    or item['payload'].get('purpose', 'tool') != 'tool' for item in attempts)):
            raise GuardViolation('test world recovered attempt changed')

    async def _consumed(self, connection, scope, action, run, decision):
        """Read dispatch's actual consumed approval, never mint or consume one."""
        operation = await OperationRepository(connection, scope).get(action.prepared.op_id)
        if (operation.status is not OperationStatus.ADMITTED or operation.run_id != run.run_id
                or operation.digest != action.prepared.digest or operation.args != action.prepared.args
                or operation.tool != action.prepared.tool or operation.tool_version != action.prepared.tool_version
                or operation.resource_key != action.prepared.resource_key or operation.preconditions != action.prepared.preconditions
                or operation.idempotency_key != action.idempotency_key or operation.approval_id is None):
            raise GuardViolation('test world write admission changed')
        approval = await ApprovalRepository(connection, scope).get(operation.approval_id)
        if (approval.status is not ApprovalStatus.CONSUMED or approval.op_id != operation.op_id
                or approval.digest != operation.digest or approval.tool_version != operation.tool_version
                or approval.requested_by != run.principal.subject_id or approval.reviewers != decision.reviewers
                or not approval.decided_by):
            raise GuardViolation('test world write approval changed')
        reviewer = await self.authority.current(run.client_id, run.tenant_id, approval.decided_by)
        if (reviewer is None or reviewer.principal.kind is not PrincipalKind.USER or not reviewer.client_staff
                or not decision.reviewers.roles & reviewer.roles
                or decision.reviewers.not_requester and approval.decided_by == run.principal.subject_id):
            raise GuardViolation('test world current reviewer authority unavailable')

    def _store_for(self, record, **options):
        if options.get('action') is not None:
            # As in WooCommerceHost.invoke/recheck, the bounded I/O child may
            # use only its captured parent dispatch task and exact action.
            options['dispatch_task'] = asyncio.current_task()
        async def authorize(connection, scope):
            # reference run 9 (617986): `_prepare` bounds only its own outer connection, and the nested units this store
            # opens (`_guard`, `reserve_world`, `compare_world`) waited with no bound behind a stuck lock holder while
            # the outer one waited for them. Every unit's first step is this hook: the same 10 s as `_prepare` and
            # `ScratchPostgres.locked` (testing/db.py DROP_LOCK_TIMEOUT); the policy lock inside keeps 's 2 s.
            await connection.execute(text("SET LOCAL lock_timeout='10s'"))
            await self._authorize(connection, scope, record, **options)
        return QualityHostStore(self.store._engine, authorize=authorize)

    @asynccontextmanager
    async def _guard(self, record, *, mode, action=None, worker=None, generation=None, creator=None,
            turn_run=None):
        store = self._store_for(record, mode=mode, action=action, worker=worker,
            generation=generation, creator=creator, turn_run=turn_run)
        async with store._transaction(self.scope, deleting=mode in {'cleanup', 'abandon'}) as conn:
            row = (await conn.execute(select(worlds).where(*_scope(worlds, self.scope),
                worlds.c.world_id == record.world_id))).mappings().first()
            if row is None:
                raise GuardViolation('test world ownership unavailable')
            current = _world(row, self.scope)
            if current.model_dump(exclude={'revision', 'phase'}) != record.model_dump(exclude={'revision', 'phase'}):
                raise GuardViolation('test world ownership changed')
            async def recheck():
                await store._authorize(conn, self.scope)
            yield current, recheck

    @asynccontextmanager
    async def access(self, action):
        identity = self._live(action)
        observing = self._recovery_read(action)
        selected = self._active.get((identity.run_id, identity.generation))
        if observing:
            # A recovery generation has no worker prepare. Read its exact
            # canonical ready world, then authenticate it under _guard below.
            # Woo observation needs no fixture payload and cannot replay reads.
            async with self.store._engine.connect() as connection:
                rows = (await connection.execute(select(worlds).where(*_scope(worlds, self.scope),
                    worlds.c.run_id == identity.run_id, worlds.c.phase == 'ready').limit(2))).mappings().all()
            if len(rows) != 1:
                raise GuardViolation('test world recovery ownership unavailable')
            selected = _world(rows[0], self.scope), None
        if selected is None:
            raise GuardViolation('test world is not prepared for this run')
        record, payload = selected
        if observing:
            # Login rotation must COMMIT before a fresh scratch connection can
            # authenticate. Finish that fenced lock scope first, then reacquire
            # resource -> run/policy/workspace and prove authority again for the
            # actual observation. Never reacquire a resource lock while holding
            # the run lock after its transaction advisory lock was committed.
            async with self.resources.locked(record.resource_name) as conn:
                async with self._guard(record, mode='observe', action=action) as (current, recheck):
                    if current.phase != 'ready':
                        raise GuardViolation('test world is not ready')
                    await self.resources.reattach(conn, current.resource_name, before_commit=recheck)
        async with self.resources.locked(record.resource_name) as conn:
            async with self._guard(record, mode='observe' if observing else 'live', action=action) as (current, recheck):
                if current.phase != 'ready' or not await self.resources.exists(conn, current.resource_name):
                    raise GuardViolation('test world is not ready')
                yield current, payload, recheck
                self._live(action)

    async def prepare(self, lease, *, version_id, sha256):
        seed = self._reservation(lease, version_id, sha256)
        approved = await self._store_for(seed, mode='live', worker=lease.worker_id,
            generation=lease.generation).approved_fixture(
            self.scope, version_id, sha256)
        return await self._prepare(lease, seed, approved.payload)

    async def continue_world(self, lease, record):
        """The next scripted turn of the SAME session reaches the SAME ready scratch world (04.98-T).

        Nothing is created or rebuilt: the fixed resource is reattached for this later turn's real
        lease (run -> policy -> quality locks, current owner and target authority), exactly as a
        genuine new lease reattaches its own run's world, and the later run is registered beside the
        first so live calls find it. The world stays bound to its first turn's run.
        """
        if (type(lease) is not RunLease or (lease.client_id, lease.tenant_id) != (self.scope.client_id,
                self.scope.tenant_id) or record.scope != self.scope or record.agent_spec_ref != self.target_ref
                or record.phase != 'ready' or lease.run_id == record.run_id):
            raise GuardViolation('test world requires a later turn lease of its own ready world')
        options = dict(mode='live', worker=lease.worker_id, generation=lease.generation, turn_run=lease.run_id)
        # The frozen fixture payload this host already validated when it prepared the world.
        prepared = next((value for value in self._active.values() if value[0].world_id == record.world_id), None)
        if prepared is None:
            raise GuardViolation('test world is not prepared on this host')
        payload = prepared[1]
        async with self.resources.locked(record.resource_name) as connection:
            async with self._guard(record, **options) as (current, recheck):
                if current.phase != 'ready' or not await self.resources.exists(connection, current.resource_name):
                    raise GuardViolation('test world reattachment resource unavailable')
                await self.resources.reattach(connection, current.resource_name, before_commit=recheck)
        self._active[lease.run_id, lease.generation] = current, payload
        return current

    async def prepare_demo(self, lease, *, payload=None, knowledge_refs=()):
        """The made-up world, prepared for `lease`'s run. `knowledge_refs` (a trial of an unbuilt draft that reads documents,
        hosts/draft_trial.py) are the host-minted pins of the documents the draft may read in this world's own workspace
        (knowledge_scope.agent_knowledge_refs); `_prepare_serial` copies exactly those, and `copy_knowledge` refuses a pin of another
        workspace or a changed source. A `payload` never carries pins of its own."""
        payload = normalize_fixture(payload or demo_fixture(self.scope))
        if payload.sample_rows or payload.knowledge_refs or not payload.provenance.startswith('synthetic:'):
            raise GuardViolation('demo world requires explicitly synthetic data')
        if knowledge_refs:
            from agentogami.hosts.test_world_knowledge import validate_refs
            payload = normalize_fixture({**payload.model_dump(mode='json', by_alias=True),
                                         'knowledge_refs': [dict(ref) for ref in validate_refs(knowledge_refs)]})
        sha = digest(payload.model_dump(mode='json', by_alias=True))
        return await self._prepare(lease, self._reservation(lease, sha, sha), payload)

    def _reservation(self, lease, version, sha):
        if (type(lease) is not RunLease or (lease.client_id, lease.tenant_id)
                != (self.scope.client_id, self.scope.tenant_id)):
            raise GuardViolation('test world requires a real target host lease')
        return WorldReservation(world_id=uuid4().hex, agent_spec_ref=self.target_ref, run_id=lease.run_id,
            generation=lease.generation, fixture_version_id=version, fixture_sha256=sha,
            resource_name='quality_' + uuid4().hex)

    async def _prepare(self, lease, seed, payload):
        # A private, per-run PG lock serializes two trusted prepare calls across
        # processes. It is not a run lease or a dispatch admission replacement.
        # Every actual mutation still acquires run -> policy -> quality locks.
        async with self.host.engine.begin() as connection:
            await connection.execute(text("SET LOCAL lock_timeout='10s'"))
            key = digest(['quality-world-run', self.scope.client_id, self.scope.tenant_id, lease.run_id])
            await connection.execute(text('SELECT pg_advisory_xact_lock(hashtextextended(:key,0))'), {'key': key})
            return await self._prepare_serial(lease, seed, payload)

    async def _prepare_serial(self, lease, seed, payload):
        snapshot = validate_database(payload.model_dump(mode='json', by_alias=True))
        # All validation precedes DDL. Recorded reads cannot manufacture writes.
        RecordedReads(payload.model_dump(mode='json')['recorded_responses'], self.woocommerce.specs)
        from agentogami.hosts.test_world_knowledge import validate_refs, copy_knowledge, WORLD_KNOWLEDGE_TABLES
        refs = validate_refs(payload.model_dump(mode='json')['knowledge_refs'])
        if refs and {table[0] for table in snapshot.tables} & set(WORLD_KNOWLEDGE_TABLES):
            raise ValueError('unsupported_world_knowledge_tables')
        store = self._store_for(seed, mode='live', worker=lease.worker_id, generation=lease.generation)
        # Use95's existing canonical workspace writer/transaction, never an
        # alternate INSERT. Generation is the immutable creation fence. A
        # genuine new lease may reattach the SAME run's exact fixture/world;
        # WAITING_APPROVAL state is retained across the pause, not rebuilt.
        async with store._transaction(self.scope, create=True) as connection:
            rows = (await connection.execute(select(worlds).where(*_scope(worlds, self.scope),
                worlds.c.run_id == lease.run_id, worlds.c.phase != 'dropped').limit(2))).mappings().all()
            if len(rows) > 1:
                raise GuardViolation('test world run ownership is ambiguous')
            prior = None if not rows else _world(rows[0], self.scope)
            if prior is not None and (prior.phase != 'ready' or prior.agent_spec_ref != self.target_ref
                    or prior.fixture_version_id != seed.fixture_version_id or prior.fixture_sha256 != seed.fixture_sha256
                    or prior.generation > lease.generation):
                raise GuardViolation('test world frozen fixture or ownership changed')
        if prior is not None:
            async with self.resources.locked(prior.resource_name) as connection:
                async with self._guard(prior, mode='live', worker=lease.worker_id, generation=lease.generation) as (_, recheck):
                    if not await self.resources.exists(connection, prior.resource_name):
                        raise GuardViolation('test world reattachment resource unavailable')
                    await self.resources.reattach(connection, prior.resource_name, before_commit=recheck)
            self._active[lease.run_id, lease.generation] = prior, payload
            return prior
        record = await store.reserve_world(self.scope, seed)
        creator = asyncio.current_task()
        self._creating[record.world_id] = creator
        try:
            async with self.resources.locked(record.resource_name) as conn:
                async with self._guard(record, mode='live', worker=lease.worker_id, generation=lease.generation) as (current, recheck):
                    if current.phase != 'reserved':
                        raise GuardViolation('test world creation retired')
                    await self.resources.create(conn, record.resource_name, snapshot)
                    await copy_knowledge(conn, record.resource_name, self.scope, refs,
                                         workspace_id=self.scope.workspace_id)
                    # Commit resource DDL while the SAME95 transaction still
                    # retains run/policy/workspace locks, after its clock and
                    # owner recheck. Never release authority before this COMMIT.
                    await recheck()
                    await conn.commit()
            # Resource DDL/seed COMMIT precedes ready publication.
            async with self.resources.locked(record.resource_name) as conn:
                if not await self.resources.exists(conn, record.resource_name):
                    raise GuardViolation('test world creation unconfirmed')
                ready = await store.compare_world(self.scope, record, 'ready')
                if ready is None:
                    raise GuardViolation('test world creation retired')
            self._active[record.run_id, record.generation] = ready, payload
            return ready
        except BaseException:
            await self._drain(self._discard_reserved(record, creator))
            raise
        finally:
            self._creating.pop(record.world_id, None)

    @staticmethod
    async def _drain(operation):
        # Existing SQL supervisor: repeated parent cancellation cannot abandon
        # the owned teardown. No TaskGroup/asyncio.timeout (Python3.10).
        cleanup = asyncio.create_task(operation)
        cancelled = False
        while not cleanup.done():
            try:
                await asyncio.shield(cleanup)
            except asyncio.CancelledError:
                cancelled = True
        result = cleanup.result()
        if cancelled:
            raise asyncio.CancelledError
        return result

    async def _discard_reserved(self, record, creator):
        async with self.resources.locked(record.resource_name):
            async with self._guard(record, mode='abandon', creator=creator) as (current, recheck):
                if current.phase != 'reserved':
                    return False
            pending = await self._store_for(record, mode='abandon', creator=creator).compare_world(
                self.scope, current, 'cleanup_pending')
        if pending is None:
            return False
        return await self._drop_pending(pending, mode='abandon', creator=creator)

    async def _drop_pending(self, record, *, mode='cleanup', creator=None):
        try:
            async with self.resources.locked(record.resource_name) as conn:
                async with self._guard(record, mode=mode, creator=creator) as (current, recheck):
                    if current.phase != 'cleanup_pending':
                        return False
                    await self.resources.drop(conn, record.resource_name)
                    await self._erase_memory(conn, record)
                    await recheck()
                    await conn.commit()
            # DROP COMMIT has completed. Verify absence in a new transaction
            # before the canonical writer may durably assert dropped.
            async with self.resources.locked(record.resource_name) as conn:
                if await self.resources.exists(conn, record.resource_name):
                    return False
                dropped = await self._store_for(record, mode=mode, creator=creator).compare_world(
                    self.scope, current, 'dropped')
            if dropped is not None:
                for key, value in tuple(self._active.items()):
                    if value[0].world_id == record.world_id:
                        self._active.pop(key, None)
            return dropped is not None
        except Exception:
            # Never manufacture deletion after a failed/unknown commit.
            return False

    async def _erase_memory(self, conn, record):
        """The notes the world's session kept (`world:<session>`, hosts/memory.MemoryHost), erased in the drop's own
        transaction through the table's one writer, so they go exactly when the world goes: after a finished, cancelled or
        crashed run alike (every one reaches `_drop_pending`)."""
        from agentogami.capabilities.memory.pg_store import erase_world_rows
        session = (await conn.execute(select(tables.runs.c.session_id).where(
            tables.runs.c.client_id == self.scope.client_id, tables.runs.c.tenant_id == self.scope.tenant_id,
            tables.runs.c.run_id == record.run_id))).scalar_one_or_none()
        if session is not None:
            await erase_world_rows(conn, self.scope.client_id, self.scope.tenant_id, session)

    async def _close(self, record):
        try:
            async with self.resources.locked(record.resource_name):
                async with self._guard(record, mode='cleanup') as (current, recheck):
                    pass
                if current.phase != 'cleanup_pending':
                    current = await self._store_for(record, mode='cleanup').compare_world(
                        self.scope, current, 'cleanup_pending')
                    if current is None:
                        return False
            return await self._drop_pending(current)
        except GuardViolation:
            return False

    async def close(self, record):
        if record.scope != self.scope or record.agent_spec_ref != self.target_ref:
            raise GuardViolation('test world cleanup scope changed')
        return await self._drain(self._close(record))

    async def recover(self):
        # First startup may precede the quality writer's first reservation.
        # This is only a scoped read, not an alternate namespace writer. A
        # missing root has no world children (the canonical FK enforces it).
        async with self.store._engine.begin() as connection:
            root = (await connection.execute(select(workspaces).where(
                *_scope(workspaces, self.scope)))).mappings().first()
            if root is None:
                return 0
            if root['owner_subject_id'] != self.scope.subject_id:
                raise GuardViolation('test world recovery owner changed')
        cleaned = 0
        async def server_scope(connection, selected):
            # Private host enumeration only; the canonical writer verifies the
            # durable workspace owner on this same transaction. It conveys no
            # live run, mutation or former-user authority.
            if selected != self.scope:
                raise GuardViolation('test world recovery scope changed')
        recovery = QualityHostStore(self.store._engine, authorize=server_scope)
        after_world_id = None
        while True:
            page = await recovery.unfinished_worlds(self.scope, after_world_id=after_world_id)
            if not page:
                break
            for record in page:
                if record.agent_spec_ref != self.target_ref:
                    continue
                # P37: another open attempt's world; its own starter closes it. Read just before each close (round-7 review):
                # a sibling that bound its run after an earlier read, while this recovery paged, must not lose its world.
                if self.spare is not None and record.run_id in frozenset(await self.spare()):
                    continue
                if await self.close(record):
                    cleaned += 1
            # Advance over every observed record, including foreign targets and
            # refused closes. Retained first-page worlds must not starve recovery.
            after_world_id = page[-1].world_id
        return cleaned

    @asynccontextmanager
    async def knowledge_access(self, index, scope, embedder, floor, keyword):
        action = authorized_action()
        if action.prepared.tool not in KNOWLEDGE_TOOL_NAMES:   # R5: the one list (retrieval/structure.py), not a copy of it
            raise GuardViolation('test world requires its exact knowledge call')
        async with self.access(action) as (record, payload, recheck):
            if scope != TenantScope(client_id=self.scope.client_id, tenant_id=self.scope.tenant_id):
                raise GuardViolation('test world knowledge scope changed')
            if index not in {ref['index_name'] for ref in payload.knowledge_refs}:
                raise WorldKnowledgeNotPinned('test world knowledge index not pinned')
            from agentogami.capabilities.knowledge.store import KnowledgeStore, PgvectorRetriever
            translation = dict(self.host.engine.get_execution_options().get('schema_translate_map', {}))
            translation['cap_knowledge'] = record.resource_name
            engine = self.host.engine.execution_options(schema_translate_map=translation)
            yield PgvectorRetriever(KnowledgeStore(engine), index=index, embedder=embedder, floor=floor, keyword=keyword)


    async def library_catalog(self, identity, *, index, sources, keyword=KEYWORD_LEGACY):
        """The first page of the catalog of THIS world's
        pinned copy for the library card of the run `identity` names (runtime's own identity for the request tail, never a model
        argument), read as production's `WorkspaceRetriever.library_catalog` reads the live store: the agent's list narrows what it
        may read (`agent_source_ids`), and only pinned sources of the world's own workspace count, whatever else the world's schema
        holds. An empty catalog (so no card) for a run this host did not prepare a world for (a helper's run included), another
        tenant's run, or an index the world pins nothing of."""
        from agentogami.capabilities.knowledge.store import KnowledgeStore, PgvectorRetriever, Readable
        from agentogami.capabilities.retrieval.structure import Catalog
        from agentogami.hosts.knowledge_scope import agent_source_ids
        selected = self._active.get((identity.run_id, identity.generation)) if type(identity) is RunIdentity else None
        if selected is None or (identity.principal.client_id, identity.principal.tenant_id) != (
                self.scope.client_id, self.scope.tenant_id):
            return Catalog()
        record, payload = selected
        pinned = tuple(ref['source_id'] for ref in payload.knowledge_refs if ref['index_name'] == index)
        listed = agent_source_ids(self.client.spec.audience, sources)
        if listed is not None:
            pinned = tuple(source for source in pinned if source in set(listed))
        if not pinned:
            return Catalog()
        translation = dict(self.host.engine.get_execution_options().get('schema_translate_map', {}))
        translation['cap_knowledge'] = record.resource_name
        engine = self.host.engine.execution_options(schema_translate_map=translation)
        return await PgvectorRetriever(KnowledgeStore(engine), index=index, embedder=None,
            readable=Readable(self.scope.workspace_id, pinned), keyword=keyword).catalog(
            scope=TenantScope(client_id=self.scope.client_id, tenant_id=self.scope.tenant_id), offset=0)


    async def pinned_documents(self, identity, *, index, sources, pins, keyword=KEYWORD_LEGACY):
        """The agent's pinned documents in THIS world's copy, for the run `identity` names, read as `library_catalog` reads it:
        only sources the world pins (`knowledge_refs`) of its own workspace and on the agent's list, each only while its content is
        the pinned one. () for a run this host did not prepare a world for, another tenant's run, or nothing pinned here."""
        from agentogami.capabilities.knowledge.store import KnowledgeStore, PgvectorRetriever, Readable
        from agentogami.hosts.knowledge_scope import agent_source_ids
        selected = self._active.get((identity.run_id, identity.generation)) if type(identity) is RunIdentity else None
        if selected is None or not pins or (identity.principal.client_id, identity.principal.tenant_id) != (
                self.scope.client_id, self.scope.tenant_id):
            return ()
        record, payload = selected
        held = {ref['source_id'] for ref in payload.knowledge_refs if ref['index_name'] == index}
        listed = agent_source_ids(self.client.spec.audience, sources)
        readable = tuple(sorted(source for source in held if listed is None or source in set(listed)))
        if not readable:
            return ()
        translation = dict(self.host.engine.get_execution_options().get('schema_translate_map', {}))
        translation['cap_knowledge'] = record.resource_name
        engine = self.host.engine.execution_options(schema_translate_map=translation)
        return await PgvectorRetriever(KnowledgeStore(engine), index=index, embedder=None,
            readable=Readable(self.scope.workspace_id, readable), keyword=keyword).pinned_documents(
            scope=TenantScope(client_id=self.scope.client_id, tenant_id=self.scope.tenant_id), pins=pins)


class WorldKnowledgeNotPinned(GuardViolation):
    """Live round 3: the world holds no copy of the index a knowledge tool asked for (its fixture's `knowledge_refs` pins none of the
    built agent's documents). A GuardViolation as before, with its own class name so the run's failure says what it is: the case's
    evidence names a fault of the test world (hosts/quality_evidence.WORLD_UNPINNED), not a failure of the model service or the agent."""


class _WorldRetrieval:
    """Private retrieval-only capability port; no public host/lifecycle selectors."""
    __slots__ = ('__access', '__index', '__keyword', '__library', '__pinned')

    def __init__(self, access, *, index, keyword=KEYWORD_LEGACY, library=None, pinned=None):
        self.__access, self.__index, self.__keyword = access, index, check_keyword(keyword)
        self.__library, self.__pinned = library, pinned

    async def library(self, identity, *, index, sources):
        """The library card a built agent is shown in a test world, by the one renderer production uses, from the
        world's own pinned copy (`TestWorldHost.library_catalog`); None when it can read none of it. Compose joins it to layer 7
        exactly as it joins production's (`kernel/compose/composer._library_card`), so the spec, its hash and the world's fixture
        do not change."""
        if self.__library is None or self.__index is None or index != self.__index:
            return None
        from agentogami.capabilities.retrieval.library import render_library
        return render_library(await self.__library(identity, index=index, sources=sources, keyword=self.__keyword))

    async def pinned(self, identity, *, index, sources, pins):
        """The pinned block a built agent is shown in a test world, by the one renderer production uses, from the world's own
        copy (`TestWorldHost.pinned_documents`); None when none of it is readable there. The spec and its hash do not change."""
        if self.__pinned is None or self.__index is None or index != self.__index:
            return None
        from agentogami.capabilities.retrieval.pinned import render_pinned
        return render_pinned(await self.__pinned(identity, index=index, sources=sources, pins=pins, keyword=self.__keyword))

    def for_index(self, index, *, embedder):
        if self.__index is None or index != self.__index:
            raise GuardViolation('test world knowledge index undeclared')
        from agentogami.adapters.test_world.knowledge import WorldRetriever
        return WorldRetriever(self.__access, index=index, embedder=embedder, keyword=self.__keyword)


class _WorldWoo:
    """Existing Woo ToolSpecs/filter; private verified customer -> scratch adapter."""
    def __init__(self, source, owner):
        self.source, self._owner = source, owner
        self.customer_facing = source.client.spec.audience != 'internal'
        self._probe = SimpleNamespace(shop='https://test-world.invalid', timeout_s=30.0)
        self._customers, self._write_calls = {}, WeakKeyDictionary()
        # Reuse production write-attempt/readback classification on actual
        # dispatch records. This facade exposes only the real host/clock.
        self._service = SimpleNamespace(_kernel=SimpleNamespace(host=source.host, clock=source.clock))
        from agentogami.capabilities.woocommerce.adapter import make_parts
        from agentogami.capabilities.woocommerce.descriptor import WooCommerceConfig
        options = source.client.spec.capabilities.get('woocommerce')
        # P94: the write window comes from the validated config, as the descriptor takes it, never from the raw spec dict: a
        # bare `woocommerce: {}` (P84) holds no `idempotency_window_s`, and reading the key raised KeyError at every case.
        self.specs = {} if options is None else {tool.spec.name: tool.spec for tool in make_parts(
            self, idempotency_window_s=WooCommerceConfig.model_validate(dict(options)).idempotency_window_s).tools}
        source._specs.update(self.specs)

    @contextmanager
    def _bind_verified_customer(self, identity, customer_id):
        if (type(identity) is not RunIdentity or type(customer_id) is not int or customer_id <= 0
                or (identity.principal.client_id, identity.principal.tenant_id)
                    != (self.source.scope.client_id, self.source.scope.tenant_id)):
            raise GuardViolation('test world requires exact verified customer admission')
        key = identity.model_dump_json()
        if key in self._customers:
            raise GuardViolation('test world customer admission already bound')
        token = customer_id, object()
        self._customers[key] = token
        try:
            yield
        finally:
            if self._customers.get(key) is token:
                self._customers.pop(key)

    def customer_for(self, identity):
        found = self._customers.get(identity.model_dump_json()) if type(identity) is RunIdentity else None
        return None if found is None else found[0]

    def sign_in_needed(self, identity):
        return False    # a world's runs are the owner's (one bound made-up customer), never a widget visitor's

    async def invoke(self, action):
        from agentogami.hosts.woocommerce import WooCommerceHost
        identity = self.source._live(action)
        dispatch_task = asyncio.current_task()
        name, args = action.prepared.tool, dict(action.prepared.args)
        customer = self.customer_for(identity)
        admission = self._customers.get(identity.model_dump_json())
        if (name not in self.specs or name in {'my_orders', 'get_order', 'get_customer', 'update_order_status'}
                and customer is None or name == 'list_customers' and identity.principal != self._owner):
            raise GuardViolation('test world customer authority unavailable')
        def live_customer():
            self.source._live(action, _dispatch_task=dispatch_task)
            if name != 'list_customers' and name != 'search_products' and (
                    admission is None or self._customers.get(identity.model_dump_json()) is not admission):
                raise GuardViolation('test world customer admission expired')
        async with self.source.access(action) as (record, payload, recheck):
            live_customer()
            if name != 'update_order_status':
                replay = RecordedReads(payload.model_dump(mode='json')['recorded_responses'], self.specs)
                return replay.read(name, self.specs[name].version, args, customer)
            first = self._write_calls.get(asyncio.current_task()) is not action
            self._write_calls[asyncio.current_task()] = action
            recovering = self.source._recovery_read(action)
            # access has already proved the current recovered run, exact old
            # operation and acknowledged attempt under retained locks. Its
            # READ namespace can only observe; ordinary live calls retain the
            # unmodified production first-attempt classification.
            mode = 'observe' if recovering else await WooCommerceHost._write_mode(self, action, identity)
            async def before_commit():
                live_customer()
                await recheck()
                live_customer()
            async def write():
                if recovering or not first or mode != 'first':
                    return await self.source.resources.observe_status(record.resource_name,
                        args['order_id'], args['status'], customer)
                return await self.source.resources.write_status(record.resource_name, action.idempotency_key,
                    args['order_id'], args['status'], customer, before_commit=before_commit)
            try:
                return await SqlHelper._deadline(SimpleNamespace(_spawn_io=lambda factory:
                    asyncio.create_task(factory())), write, int(self._probe.timeout_s * 1000))
            except Exception:
                return ToolOutcome.uncertain(model_result={'error': 'world_write_outcome_unknown'})
