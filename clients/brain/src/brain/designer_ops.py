"""05.37 the typed-operation agent.yaml designer: pure rules, no I/O.

The designer never writes a whole spec. It sends a short list of TYPED OPERATIONS on the AgentSpec (`set_purpose`,
`add_capability`, `set_tool`, `add_knowledge`, `add_connection`, `set_guardrail`, `set_model`, `remove_capability`,
`record_setting`); each is applied to the current draft, the result is validated as an AgentSpec and by the
deployment's `compose.validate` against the capability catalog, and the batch lands whole or not at all. A refused
batch is a fix cycle and the draft stays as it was; from THREE failed cycles in a row the result states their reasons side
by side (made the block a fact). Every operation carries the EVIDENCE for the setting it derives (the client's words, a page or a test): the
accepted batch updates the evidence log, which becomes the Review your agent panel (hosts/brain_designer, step 4).

Product code imports only agentogami.api (the import contract), so this module is the pure half: the operation models, the
draft document, the log, the fix-cycle rules. Applying a batch to an AgentSpec (the catalog, 04.99's editor, the spec hash)
is the host's `hosts/brain_designer_ops`, handed to the destination.

Instructions and model-role edits go through 04.99's one candidate editor (`capabilities/quality/candidate.transform`,
InstructionsEdit / ModelRoleEdit): "typed candidate editing uses the one implementation owned by 04.99, never a second
designer implementation" (product-ux 05.37). The other operations are the designer's own.

Pattern from openclaw src/system-agent/operator-approval.ts:hashSystemAgentOperation (L9: typed operations on the agent
config, approval bound to the operation's hash): here the batch is hashed into its request digest and the resulting spec
hash is what the phases, the report card and the client's approval bind to. Fix-cycle bound (a phase is left only through its checks) and ("after 3 failed fix cycles it asks").
"""
from __future__ import annotations

import difflib
import hashlib
import json
import re
import unicodedata
from dataclasses import dataclass, field
from typing import Annotated, Any, Literal

from pydantic import (BaseModel, ConfigDict, Field, JsonValue, StrictBool, StrictFloat, StrictInt, StrictStr, StringConstraints,
    ValidationError, model_validator)


DRAFT_PATH = 'design/agent-draft.json'
MAX_FIX_CYCLES = 3                  # From three refused batches in a row the designer sees their reasons
MAX_OPS = 16                        # NET-NEW bound on one batch
MAX_APPLIED = 64                    # recent batch keys kept for replay
PURPOSE_CHARS = 16000               # P98: the purpose's own cap (SetPurpose.text); the evidence log keeps a purpose whole up to it
PURPOSE_HASH_CHARS = 16             # P97a: the hash a set_purpose names as its `base`: long enough to be exact, short enough to copy
NO_PURPOSE = 'The purpose of this agent has not been set yet.'   # a new draft's instructions (hosts/brain_designer_ops.new_draft)
TILES = ('purpose', 'knowledge', 'connections', 'actions', 'guardrails', 'model')

_Short = Annotated[str, StringConstraints(strict=True, min_length=1, max_length=200)]
# A recorded setting's value (the `assumed` list among them) is held only to what the evidence log stores, PURPOSE_CHARS
_Value = Annotated[str, StringConstraints(strict=True, max_length=PURPOSE_CHARS)]
# 05.60 / (a): one line, the failure in plain words, as the improvement history stores it (`history_why` makes it)
_Why = Annotated[str, StringConstraints(strict=True, strip_whitespace=True, min_length=1, max_length=200, pattern=r'^[^\r\n]+$')]
_Module = Annotated[str, StringConstraints(strict=True, pattern=r'^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$', max_length=200)]


class _M(BaseModel):
    # Not model-strict: tool arguments arrive as JSON, whose arrays become tuples. Every scalar below is strict itself.
    model_config = ConfigDict(extra='forbid', frozen=True, hide_input_in_errors=True)


class Evidence(_M):
    """Where a setting came from: the client's own words, a page that was read, or a test that ran."""
    kind: Literal['client_words', 'page', 'test']
    text: Annotated[str, StringConstraints(strict=True, min_length=1, max_length=500)]


class _Op(_M):
    evidence: Evidence
    # Optional and free text; a built agent's history keeps it as one line (`history_why`), and says when none was given
    why: Annotated[str, StringConstraints(strict=True, max_length=PURPOSE_CHARS)] | None = Field(default=None, description=(
        'The failure this change fixes, in plain words; a built agent\'s improvement history keeps it.'))


class _PurposeOp(_Op):
    # P97b: the brain's evidence was the client's own words on every change of run 6, so "the evidence is the client's words"
    # approves nothing. Removing a line an earlier fix added needs its own slot, filled on purpose.
    approved_by: Evidence | None = Field(default=None, description=(
        'Only when this change removes or rewrites a line an earlier fix added (a refusal names it): the client\'s own words '
        '(kind client_words) that approve removing it, and that speak of that line (not just "yes"). Never fill it to get past a refusal.'))

    @model_validator(mode='after')
    def approved_by_the_client(self):
        if self.approved_by is not None and self.approved_by.kind != 'client_words':
            raise ValueError('approved_by is the client\'s own words (kind client_words)')
        return self


class SetPurpose(_PurposeOp):
    op: Literal['set_purpose']
    text: Annotated[str, StringConstraints(strict=True, min_length=1, max_length=PURPOSE_CHARS)]
    # P97a (round 14, run 6): the brain replaced the whole instructions from an older copy and reverted a fix it had just made.
    # Once the agent is built, a replacement names the instructions it replaces, so a stale copy is refused.
    base: Annotated[str, StringConstraints(strict=True, min_length=1, max_length=64)] | None = Field(default=None, description=(
        'Once the agent is built: the hash of the current instructions (the last purpose_hash you were given, or the one a '
        'refusal names). Refused when it is missing or stale. Prefer edit_purpose, which needs no base.'))


class EditPurpose(_PurposeOp):
    """P97a: change a part of the instructions in place: `old` must be in the current instructions exactly once, and is replaced
    by `new`. Everything else stays as it is, so a fix made earlier is not rewritten by accident."""
    op: Literal['edit_purpose']
    old: Annotated[str, StringConstraints(strict=True, min_length=1, max_length=PURPOSE_CHARS)] = Field(description=(
        'Text copied exactly from the current instructions, long enough to occur there once. Refused when it is not found '
        'exactly once.'))
    new: Annotated[str, StringConstraints(strict=True, max_length=PURPOSE_CHARS)] = Field(description=(
        'What replaces it. An empty text removes `old`.'))

    @model_validator(mode='after')
    def changes_something(self):
        if self.old == self.new:
            raise ValueError('old and new are the same text: nothing to change')
        return self


class SetModel(_Op):
    op: Literal['set_model']
    role: _Short
    model: _Short
    # DECISION-NEEDED (sweep 1, P67): the brain may set this to any positive number, so "keep it short" can cut every answer off
    # mid-sentence. What is the least a role's output cap may be? No run measured it, so no floor is invented here (checked_bounded
    # in hosts/buildspec_destination.py lists the other numbers still open).
    max_output_tokens: Annotated[int, Field(strict=True, gt=0)]
    fallback: tuple[_Short, ...] = ()


class AddCapability(_Op):
    op: Literal['add_capability']
    capability: _Short
    config: dict[_Short, JsonValue] = Field(default_factory=dict)


class RemoveCapability(_Op):
    op: Literal['remove_capability']
    capability: _Short


class SetTool(_Op):
    op: Literal['set_tool']
    module: _Module
    present: StrictBool = True


_SourceName = Annotated[str, StringConstraints(strict=True, min_length=1, max_length=2048)]
MAX_AGENT_SOURCES = 100   # the 04.97 test world's knowledge_refs bound (hosts/test_world_knowledge.validate_refs)
MAX_PINNED = 20           # The pins one agent may list (retrieval/pinned.PINNED_DOCUMENTS, the documents an agent may read)


class AddKnowledge(_Op):
    op: Literal['add_knowledge']
    index: _Short
    # The agent reads only these sources of this workspace; a customer-facing agent with none reads nothing.
    # Shortened by the words `pinned` adds to the schema, so the tools block does not grow
    sources: tuple[_SourceName, ...] = Field(min_length=1, max_length=MAX_AGENT_SOURCES, description=(
        "Exactly the sources this agent may search: each the exact name of a source read into this workspace (a page's URL, "
        "a document's name) or its id. Leave out what it must not see."))
    # The short documents of `sources` the agent carries whole in its prompt, not only searched (the skill says which).
    pinned: tuple[_SourceName, ...] = Field(default=(), max_length=MAX_PINNED, exclude_if=lambda value: not value)


class AddConnection(_Op):
    op: Literal['add_connection']
    name: _Short
    allow: dict[_Short, dict[_Short, JsonValue]]


class AddMcpServer(_Op):
    """Item C: switch on an MCP server the client connected (propose_connector source mcp, then mcp_discover). The host
    classifies every tool: read-only only where the server said so, all others ask the client on each call. Nothing here
    sets an effect, scope or approval."""
    op: Literal['add_mcp_server']
    name: _Short
    tools: tuple[_Short, ...] | None = Field(default=None, max_length=40, description=(
        'The tools of the server the agent may use (at most 40), by the names mcp_discover listed; leave out for all of them.'))


class SetGuardrail(_Op):
    op: Literal['set_guardrail']
    setting: Literal['max_depth', 'model_requests', 'tool_calls', 'active_time_s', 'deadline',
                     'budget_per_run', 'budget_per_day', 'budget_currency']
    value: StrictStr | StrictInt | StrictFloat


class RecordSetting(_Op):
    """A derived setting that is not an AgentSpec field (the tone to keep, a business rule): logged with its evidence.
    The setting `name` (NAME_SETTING) is the agent's display name: see `design_name`."""
    op: Literal['record_setting']
    setting: _Short
    value: _Value
    tile: Literal['purpose', 'knowledge', 'connections', 'actions', 'guardrails', 'model'] = 'purpose'


class SetAudience(_Op):
    """Who the agent serves, set from the client's own words, so the one build card already shows it and
    the client's approval of that card is the confirmation: no extra question and no extra card. `internal` (staff only) reads the
    whole workspace, so it is set only from the client's own words (evidence kind client_words, which the destination checks
    against what they wrote); `customer` is the default and may be set from any evidence."""
    op: Literal['set_audience']
    audience: Literal['customer', 'internal']

    @model_validator(mode='after')
    def internal_is_the_clients_own_words(self):
        if self.audience == 'internal' and self.evidence.kind != 'client_words':
            raise ValueError('an internal audience is set only from the client\'s own words (evidence kind client_words)')
        return self


class SetSubagent(_Op):
    """W11c: a sub-agent the agent hands one separate lookup to (`present: false` removes it). The platform pins the
    sub-agent and fixes its limits (one level deep, a share of the agent's budget, the agent's own READ tools only: the agent
    itself makes every change, on the card the client or customer sees); the designer writes only what it is for and how it
    works. Use one only when one answer needs several separate lookups at once; most agents need none. ("Sub-agent", never
    "helper": a helper in the brain's words is a separate agent with its own conversation.)"""
    op: Literal['set_subagent']
    name: Annotated[str, StringConstraints(strict=True, pattern=r'^[a-z][a-z0-9-]{0,39}$')] = Field(description=(
        'Short lowercase name with dashes, such as product-finder.'))
    description: Annotated[str, StringConstraints(strict=True, max_length=300)] = Field(default='', description=(
        'One line: the separate lookup this sub-agent does, which the agent reads to pick it.'))
    instructions: Annotated[str, StringConstraints(strict=True, max_length=4000)] = Field(default='', description=(
        'How the sub-agent does that lookup: what to read, what to check, what to leave out.'))
    present: StrictBool = True

    @model_validator(mode='after')
    def described(self):
        if self.present and not (self.description.strip() and self.instructions.strip()):
            raise ValueError('a sub-agent needs its description and its instructions')
        return self


MAX_AGENT_SKILLS = 20       # NET-NEW: every skill's name and description is in the agent's prompt on every turn
SKILL_NAME = r'^[a-z0-9][a-z0-9._-]{0,63}$'     # = capabilities/skills/proposal.py:VALID_NAME_RE (Hermes skill_manager_tool.py)
_SkillFiles = dict[Annotated[str, StringConstraints(strict=True, min_length=1, max_length=512)],
                   Annotated[str, StringConstraints(strict=True, max_length=1024 * 1024)]]


class AddSkill(_Op):
    """A skill the agent loads when a task matches it (Hermes layout), written by the designer for THIS agent. The
    platform scans it, pins it by hash and shows it by name on the build card; the client's approval of the build is the approval.
    Adding a name that exists replaces it."""
    op: Literal['add_skill']
    name: Annotated[str, StringConstraints(strict=True, pattern=SKILL_NAME)] = Field(description=(
        'Lowercase letters, digits, dots, dashes and underscores, such as refund-playbook. It must be the `name` in SKILL.md.'))
    files: _SkillFiles = Field(min_length=1, max_length=256, description=(
        'path -> text. SKILL.md is required: frontmatter with `name` and `description` (when to use the skill, one or two '
        'sentences), then the steps. Optional text files under references/ (facts to read when needed), templates/ (text to '
        'fill in), assets/ (small data files) and scripts/ (code the agent runs in its code sandbox: only for an internal '
        'agent that has the code_sandbox capability). No keys, tokens or passwords: name the credential instead.'))


class RemoveSkill(_Op):
    op: Literal['remove_skill']
    name: Annotated[str, StringConstraints(strict=True, pattern=SKILL_NAME)]


# N1 (e2e golden bakery run 2): the agent was titled by its cut purpose line ("Answer bakery customers questions hours
# location") although the business name was in the client's first message, because nothing recorded a name. The designer
# names the agent with `record_setting` `name` (the business name or what the client calls it, with its evidence), the
# typed path's counterpart of propose_spec's `design_title`: display metadata only, never the spec's name or an
# instruction, and a person's own rename still wins (hosts/agent_home._display_name).
NAME_SETTING = 'name'


def design_name(state: 'DraftState | None') -> str | None:
    """The display name the designer recorded (the latest `name` entry of the evidence log), or None."""
    if state is None:
        return None
    found = next((entry.value for entry in reversed(state.evidence) if entry.setting == NAME_SETTING), '')
    return found.strip() or None


AUDIENCE_SETTING = 'audience'


def design_audience(state) -> tuple[str, str] | None:
    """The audience the designer set and the client's words behind it, (value, words), or None. The evidence log's latest
    `audience` entry, only while the draft's spec still says it; an `internal` one counts only when its evidence is the client's
    own words (the server-side recheck of reads it again here, whoever wrote the draft)."""
    entry = next((item for item in reversed(getattr(state, 'evidence', ()) or ()) if item.setting == AUDIENCE_SETTING), None)
    if entry is None or entry.value not in ('customer', 'internal'):
        return None
    if entry.value == 'internal' and entry.kind != 'client_words':
        return None
    if (getattr(state, 'spec', None) or {}).get('audience', 'customer') != entry.value:
        return None
    return entry.value, entry.evidence


# P116 (owner request 2026-10-23; quality.md §4): the self-test rigour. Standard is the default and records nothing; thorough (every
# build's self-test runs the whole set) is recorded with record_setting `self_test_rigour` only from the client's own words, and goes
# on the build card, whose one approval confirms it: no extra question. Not an agent setting: no case tests it.
RIGOUR_SETTING = 'self_test_rigour'


RIGOUR_VALUES = ('thorough', 'standard')


def design_rigour(state) -> tuple[str, str] | None:
    """('thorough', the client's words) when the latest `self_test_rigour` entry that stands on the client's own words (evidence
    kind client_words) says thorough, else None (standard). An entry of any other kind is ignored, whatever it says: the brain can
    neither set nor drop what only the client's words may decide (the destination refuses to record one; this reads the log again
    whoever wrote the draft, as `design_audience` does)."""
    entry = next((item for item in reversed(getattr(state, 'evidence', ()) or ())
                  if item.setting == RIGOUR_SETTING and item.kind == 'client_words'), None)
    if entry is None or entry.value != 'thorough':
        return None
    return entry.value, entry.evidence


# Documents from visitors: when the client's own words say the people chatting will attach documents (an order confirmation, a
# form), record_setting `visitor_documents` on, with those words. It goes on the build card, whose one approval confirms it, and
# the engine applies it at the client's Go live (hosts/golive.py): the agent's chat takes visitors' documents without a switch to
# find. A choice the client makes in Settings always wins. Not an agent setting: no case tests it.
VISITOR_DOCUMENTS_SETTING = 'visitor_documents'
VISITOR_DOCUMENTS_VALUES = ('on', 'off')


def design_visitor_documents(state) -> tuple[str, str] | None:
    """('on', the client's words) when the latest `visitor_documents` entry that stands on the client's own words (evidence kind
    client_words) says on, else None. An entry of any other kind is ignored, as for `design_rigour`: the brain can neither set nor
    drop what only the client's words decide."""
    entry = next((item for item in reversed(getattr(state, 'evidence', ()) or ())
                  if item.setting == VISITOR_DOCUMENTS_SETTING and item.kind == 'client_words'), None)
    if entry is None or entry.value != 'on':
        return None
    return entry.value, entry.evidence


# The conditions and limits the brain put in the instructions that the client did not state, as
# the build card's "I assumed" list. Recorded with record_setting `assumed`, one condition per line; the latest entry is the list and
# an empty value clears it. The host puts it in the build manifest, so the client's one approval binds it: a changed list is
# a new card. Display words, never a setting a case tests.
ASSUMED_SETTING = 'assumed'


def design_assumptions(state) -> tuple[str, ...]:
    """The lines of the latest `assumed` entry (a leading list mark dropped, blank lines left out), or () when there is none."""
    entry = next((item for item in reversed(getattr(state, 'evidence', ()) or ()) if item.setting == ASSUMED_SETTING), None)
    if entry is None:
        return ()
    lines = (line.strip().lstrip('-*•').strip() for line in entry.value.splitlines())
    return tuple(line for line in lines if line)


# How the agent reads the documents of its last add_knowledge, when the platform decided it or the
# brain chose search: 'default' (all fit 's limits, so they are carried whole), 'too_long' (they do not, so they are searched) or
# 'chosen: <why>' (the brain sent pinned [] with its reason). Written by the host's add_knowledge with the knowledge entry; nothing
# for an explicit pin list or a design without documents. Goes on the build card, bound by its approval.
KNOWLEDGE_SEARCH_SETTING = 'knowledge_search'
SEARCH_CHOSEN = 'chosen: '


def design_knowledge_search(state) -> dict | None:
    """{'reason': 'default' | 'too_long'} or {'reason': 'chosen', 'why': ...} from the latest `knowledge_search` entry, only while it
    is newer than the latest knowledge entry (a later add_knowledge without one replaced it); None otherwise."""
    log = tuple(getattr(state, 'evidence', ()) or ())
    at = max((n for n, entry in enumerate(log) if entry.setting == KNOWLEDGE_SEARCH_SETTING), default=None)
    if at is None or any(entry.setting.startswith('knowledge.') for entry in log[at + 1:]):
        return None
    value = log[at].value
    if value in ('default', 'too_long'):
        return {'reason': value}
    if value.startswith(SEARCH_CHOSEN) and value[len(SEARCH_CHOSEN):].strip():
        return {'reason': 'chosen', 'why': value[len(SEARCH_CHOSEN):].strip()}
    return None


Operation = Annotated[SetPurpose | EditPurpose | SetAudience | SetModel | AddCapability | RemoveCapability | SetTool | AddKnowledge | AddConnection
                      | AddMcpServer | SetGuardrail | SetSubagent | AddSkill | RemoveSkill | RecordSetting, Field(discriminator='op')]


class OpsRequest(_M):
    ops: tuple[Operation, ...] = Field(min_length=1, max_length=MAX_OPS)


def _compact_top(schema):
    """The p12 request's own level without titles or class text (sent on every request); the operations keep theirs."""
    schema.pop('title', None)
    schema.pop('description', None)
    for prop in schema.get('properties', {}).values():
        prop.pop('title', None)


class OpsRequestP12(OpsRequest):
    """WS-C (docs/use-cases/CLAUDE-CODE-STUDY.md section 3.3, rule 10), prompt p12 only: the batch plus the record stamp the first
    change after a reset names (the host checks it before the batch is read: hosts/brain_resume.py). The destination reads the
    batch alone (`ops_of`), so the stamp never reaches the draft, its digest or its replay key."""
    model_config = ConfigDict(json_schema_extra=_compact_top)   # merged with _M's
    stamp: Annotated[str, StringConstraints(strict=True, max_length=64)] = ''


def ops_of(args: dict) -> OpsRequest:
    """The batch of a prepared propose_agent_ops call, p11's or p12's (WS-C: the stamp is not part of the batch)."""
    return OpsRequest.model_validate({key: value for key, value in args.items() if key != 'stamp'})


class EvidenceEntry(_M):
    """One row of the evidence log: a setting, its value, where it came from and which blueprint tile it belongs to."""
    setting: _Short
    # P98: the purpose row holds the whole purpose (the Review your agent panel shows it held to four lines, with Show more). Every other
    # value is at most 500 where it is made (`_Value`, and the host's own cuts).
    value: Annotated[str, StringConstraints(strict=True, max_length=PURPOSE_CHARS)]
    kind: Literal['client_words', 'page', 'test']
    evidence: Annotated[str, StringConstraints(strict=True, max_length=500)]
    tile: Literal['purpose', 'knowledge', 'connections', 'actions', 'guardrails', 'model']


MAX_ADDED_LINES = 20                                               # P97b: lines one fix stores (the first ones of a long rewrite)
ADDED_LINE_CHARS = 240                                             # P97b: a stored line is cut here (its head still identifies it)
_AddedLine = Annotated[str, StringConstraints(strict=True, min_length=1, max_length=ADDED_LINE_CHARS)]

# 05.60 / the improvement history. A prompt, guardrail or dial change made to a BUILT agent is recorded by the destination,
# never by the brain's own words alone: what changed, the one-line why and the case it fixes. The Versions tab and the brain's
# improvement step read it back (`group_by_version`, `history_text`); nothing writes a history by hand, so it cannot drift.
IMPROVEMENT_OPS = ('set_purpose', 'edit_purpose', 'set_guardrail', 'set_model')   # the prompt, the guardrails and the dials
MAX_HISTORY = 200                                                  # NET-NEW: the newest 200 changes of one agent
NO_WHY = 'not given'                                               # A history line whose change came without a why


def history_why(why: str | None) -> str:
    """The history line's why: the designer's why on one line, cut where `_Why` stores it (200), or NO_WHY."""
    text = ' '.join((why or '').split())
    return text[:200].rstrip() or NO_WHY


def part_of(op: 'Operation') -> str:
    """The part of the agent a change touches, in the history's words: the prompt, a guardrail (a run limit) or a dial (the
    money limits and the model)."""
    if isinstance(op, (SetPurpose, EditPurpose)):
        return 'prompt'
    if isinstance(op, SetGuardrail) and not op.setting.startswith('budget'):
        return 'guardrail'
    return 'dial'


class HistoryEntry(_M):
    """One change to a built agent: the part, what changed, why, and what it rests on (a failed case, the client's words or a page).
    `batch` groups the entries of one accepted batch; `before` and `after` are the draft's spec hash around it, so the Versions
    tab can find the build that carries the change."""
    seq: Annotated[int, Field(strict=True, ge=1)]
    batch: Annotated[int, Field(strict=True, ge=1)]
    part: Literal['prompt', 'guardrail', 'dial']
    setting: _Short
    what: Annotated[str, StringConstraints(strict=True, max_length=300)]
    why: _Why
    kind: Literal['client_words', 'page', 'test']
    case: Annotated[str, StringConstraints(strict=True, pattern=r'^[0-9a-f]{64}$')] | None = None
    evidence: Annotated[str, StringConstraints(strict=True, max_length=200)]
    before: _Short
    after: _Short
    # P97b: a prompt change also stores the lines it added to the instructions (`added_lines`), so a later change that removes one
    # is found (`dropped_fix_lines`). A history written before this field holds none, and is written as it was.
    added: tuple[_AddedLine, ...] = Field(default=(), max_length=MAX_ADDED_LINES, exclude_if=lambda value: not value)


class AppliedBatch(_M):
    key: Annotated[str, StringConstraints(strict=True, min_length=1, max_length=200)]
    request: Annotated[str, StringConstraints(strict=True, pattern=r'^[0-9a-f]{64}$')]
    result: str


class DraftState(_M):
    """The workspace's one designer draft (`design/agent-draft.json`): the spec, what it was made for and its log."""
    schema_: Literal[1] = Field(default=1, alias='schema')
    spec: dict[str, Any]
    spec_hash: str
    purpose_at: str | None = None        # the purpose reference at the last set_purpose (None: purpose not set yet)
    failed_cycles: int = 0
    blocked_at: str | None = None        # the purpose-needs reference when the third cycle failed (a client answer restarts the count)
    evidence: tuple[EvidenceEntry, ...] = ()
    applied: tuple[AppliedBatch, ...] = ()
    # Source id -> its name (page URL or document name) as the host read it when add_knowledge listed it; the build
    # card shows these names (a URL cannot live in the AgentSpec, which holds only the ids).
    knowledge_names: dict[str, str] = Field(default_factory=dict, exclude_if=lambda value: not value)
    # 05.60: the improvement history of a built agent (a draft that was never built holds none and is written as before)
    history: tuple[HistoryEntry, ...] = Field(default=(), exclude_if=lambda value: not value)
    # Round-14 review (7): the last batch was refused with "read the current instructions first" (its operation key, and the hash of
    # the instructions the refusal showed). A read-first refusal spends no cycle the first time; the next one right after it does,
    # and does not carry the text again while it is the one already shown. Any other outcome clears both.
    read_first_key: str | None = Field(default=None, exclude_if=lambda value: value is None)
    read_first_hash: str | None = Field(default=None, exclude_if=lambda value: value is None)

    model_config = ConfigDict(extra='forbid', frozen=True, strict=False, hide_input_in_errors=True, populate_by_name=True)


def dumps(state: DraftState) -> str:
    return json.dumps(state.model_dump(mode='json', by_alias=True), sort_keys=True, indent=2, ensure_ascii=False)


def loads(text: str) -> DraftState:
    return DraftState.model_validate_json(text)


class OpsRefused(Exception):
    """A batch the draft cannot take, with plain, bounded findings the designer can fix from."""

    def __init__(self, findings):
        self.findings = tuple(findings)
        super().__init__('; '.join(f['message'] for f in self.findings))


def _finding(index, op, rule, where, message, hint=None):
    found = {'op': index, 'kind': op, 'rule': rule, 'where': where, 'message': message}
    if hint:
        found['hint'] = hint
    return found


def request_digest(request: OpsRequest) -> str:
    """The identity of one batch of operations: what the idempotency key, the replay and the approval bind to."""
    return hashlib.sha256(json.dumps(request.model_dump(mode='json'), sort_keys=True, separators=(',', ':'),
        ensure_ascii=False).encode('utf-8')).hexdigest()


def _plain(error: ValidationError | list, limit: int = 3):
    """Pydantic's findings as where + message only: never the offending input, so nothing secret is echoed. The host passes
    the findings already worded by `agentogami.refusals.refusal_errors` (a name says which characters it may not hold)."""
    items = error if isinstance(error, list) else error.errors(include_url=False, include_input=False, include_context=False)
    return [('.'.join(str(part) for part in item['loc']) or 'spec', item['msg']) for item in items[:limit]]


def tile_of(setting: str) -> str:
    """The blueprint tile (hosts/blueprint BlueprintTile.key) a spec setting belongs to: the setting-to-tile map."""
    head = setting.split('.', 1)[0]
    if head == 'purpose':
        return 'purpose'
    if head in ('models',):
        return 'model'
    if head in ('knowledge',) or setting in ('capabilities.knowledge', 'capabilities.retrieval'):
        return 'knowledge'
    if head == 'mcp':
        return 'connections'
    if head in ('tools', 'capabilities'):
        return 'actions'
    return 'guardrails'


@dataclass(frozen=True)
class Defaults:
    """What the deployment supplies and the designer cannot choose: the embedding role a knowledge capability needs."""
    embedding_model: str | None = None
    embedding_max_output_tokens: int = 1
    # Tool modules this deployment trusts the designer to switch on. Validation imports a module, so a name the designer
    # invents is never imported; client-written tools take 05.20's scaffold path instead.
    tool_modules: tuple[str, ...] = ()
    # This workspace's knowledge sources, (index, source id, name), read by the host before the batch; add_knowledge
    # may name only these.
    knowledge_sources: tuple[tuple[str, str, str], ...] = ()
    # R7b (STUDY-2026-11 7.1): the size of each of those sources as the host read it, {source id: SourceFacts}. add_knowledge sets the
    # retrieval tier from it; a source without an entry has no size, and a batch whose sources lack one sets no tier (today's tools).
    knowledge_facts: dict = field(default_factory=dict)
    # The embedding model each of those indexes is pinned to, {index: model id} (`cap_knowledge.indexes.model_id`), read by the
    # host with the sources, and the `provider:model` role this deployment embeds each model with, {model id: role}. add_knowledge
    # gives the agent the role of ITS index's model: an agent on the old index keeps text-embedding-3-small after the brain moved to
    # bge-m3. No pins (a host that did not say): the deployment's `embedding_model`, as before.
    index_models: dict = field(default_factory=dict)
    embedding_roles: dict = field(default_factory=dict)
    # P66: the MCP servers this deployment is bound to (its deploy file's `mcp`), read by the host. add_connection may only
    # name one of these; None means the host did not say, and `compose.validate` stays the only check.
    mcp_servers: tuple[str, ...] | None = None
    # Item C: the MCP servers this workspace connected and listed, {name: {'module', 'modules', 'entries'}}, read by the host from
    # the connector drafts; add_mcp_server may name only these.
    mcp_staged: dict = field(default_factory=dict)
    # The folder add_skill lays a skill out in (the client root, where the pinned skills of every agent are read), set by the
    # host; None means this deployment holds no designed skills.
    skill_root: str | None = None
    # The deployment's own day spending limit (its spec's `budget.per_deployment_day`, in the budget's currency), set by the host: the
    # most a design's day limit may be (one above it is refused by name). None: the host did not say.
    day_budget: Any = None
    # The day limit a design saved without one takes (the host's default for designed agents, held to `day_budget`). None: nothing
    # is filled.
    day_budget_default: Any = None


def merge_evidence(log: tuple[EvidenceEntry, ...], entries: tuple[EvidenceEntry, ...]) -> tuple[EvidenceEntry, ...]:
    """The log keeps the latest entry per setting, in the order each setting was last derived."""
    changed = {entry.setting for entry in entries}
    return tuple(entry for entry in log if entry.setting not in changed) + tuple(
        {entry.setting: entry for entry in entries}.values())


# Round-14 review (7): Persian is typed with Arabic letters (ي ك ى) as often as with Persian ones, and with or without the
# zero-width non-joiner, by the client, the brain and the model alike. Two texts that differ only so are the same text.
_PERSIAN = str.maketrans({'\u0643': '\u06a9', '\u064a': '\u06cc', '\u0649': '\u06cc', '\u2019': "'",
                         **{chr(0x6f0 + digit): str(digit) for digit in range(10)},
                         **{chr(0x660 + digit): str(digit) for digit in range(10)}})
_JOINERS = '\u200c'


def folded(text: str) -> tuple[str, list[tuple[int, int]]]:
    """`text` with each character cluster in NFKC, the Arabic yeh and kaf as the Persian ones, Persian and Arabic-Indic digits as
    ASCII and the zero-width non-joiner dropped, and for every folded character the span (start, end) of the source cluster it
    came from, so a match in the folded text maps back to exactly the original characters."""
    out, spans = [], []
    start = 0
    while start < len(text):
        end = start + 1
        while end < len(text) and unicodedata.combining(text[end]):
            end += 1
        for char in unicodedata.normalize('NFKC', text[start:end]).translate(_PERSIAN):
            if char not in _JOINERS:
                out.append(char)
                spans.append((start, end))
        start = end
    return ''.join(out), spans


def normalize(text: str) -> str:
    return re.sub(r'\s+', ' ', folded(text)[0]).strip().casefold()


def said_by_client(quote: str, *sources: str) -> bool:
    """Whether the evidence 'client words' really occur in what the client wrote (needs, their messages)."""
    wanted = normalize(quote)
    return bool(wanted) and any(wanted in normalize(source) for source in sources)


_EDGE = ' .!?\u061f\u2026:;,\u060c"\'\u00ab\u00bb()[]-\u2013\u2014'


def said_by_client_themselves(quote: str, *messages: str) -> bool:
    """Whether `quote` occurs verbatim in one of `messages`, the client's own prompts (never the needs file, which the brain
    wrote): the evidence that the client said it, for a setting only their word may set (an internal audience, thorough
    testing). Case, the marks around the quote and the spelling variants `normalize` folds do not matter.

    Before, the quote also had to be a whole sentence of theirs or six words of
    one (round-14 review (5): "staff" out of "not only my staff but customers too"). That length was form: the client's
    approval of the build card, which shows the audience and these words, is what confirms it; the evidence check
    here keeps only that the words are theirs."""
    wanted = normalize(quote).strip(_EDGE)
    return bool(wanted) and any(wanted in normalize(message) for message in messages)


def render_agent_yaml(state: DraftState) -> str:
    """The designer's full agent.yaml, for export (05.44) and the human reader."""
    import yaml
    return yaml.safe_dump(state.spec, sort_keys=False, allow_unicode=True)


# the fix-cycle count and the state transitions -----------------------------------------------------------------------
# The block after three refused batches ("Stop proposing: ask the
# client") became a fact. The designer sees how many batches in a row were refused and their reasons side by side, and decides
# itself. Nothing here sets an approval: every batch still passes the evidence check and the validation.
REFUSED_IN_A_ROW = ('{count} batches in a row were refused; nothing was changed. Their reasons side by side, oldest first, '
                    'are in reasons.')


def _reasons(findings) -> list[str]:
    return [f"{item.get('rule')}: {item.get('message')}" for item in findings if isinstance(item, dict)]


def refused_in_a_row(state: DraftState, findings) -> dict:
    """The fact a refused batch carries once `state` (already counted) has MAX_FIX_CYCLES or more refused batches in a row:
    the count and the reasons of the last MAX_FIX_CYCLES refused batches, oldest first (`findings` is this batch's). The earlier
    reasons come from the draft's ledger, read back to the last batch that landed; a read-first refusal is not in the ledger,
    so it shows only as the batch being refused now. Empty below the count."""
    if state.failed_cycles < MAX_FIX_CYCLES:
        return {}
    earlier: list[list[str]] = []
    for item in reversed(state.applied):
        try:
            body = json.loads(item.result)
        except ValueError:
            break
        if not isinstance(body, dict) or body.get('ok') is not False:
            break
        earlier.append(_reasons(body.get('refusals') or ()))
    batches = [*reversed(earlier[:MAX_FIX_CYCLES - 1]), _reasons(findings)]
    return {'refused_in_a_row': {'fact': REFUSED_IN_A_ROW.format(count=state.failed_cycles), 'reasons': batches}}


def after_failure(state: DraftState, needs_ref: str | None) -> DraftState:
    """One more failed fix cycle (a client answer since the last block starts the count again)."""
    count = 0 if state.failed_cycles >= MAX_FIX_CYCLES and state.blocked_at != needs_ref else state.failed_cycles
    count += 1
    return state.model_copy(update={'failed_cycles': count, 'blocked_at': needs_ref if count >= MAX_FIX_CYCLES else None,
                                    'read_first_key': None, 'read_first_hash': None})


def remember(state: DraftState, key: str, request: str, result: str) -> DraftState:
    ledger = (*[item for item in state.applied if item.key != key], AppliedBatch(key=key, request=request, result=result))
    return state.model_copy(update={'applied': ledger[-MAX_APPLIED:]})


def first_draft_batch(purpose: str, *, index: str, source: str | None = None) -> OpsRequest:
    """J20 / T05.37d: the typed batch that turns a confirmed purpose and a first ingested source into a tryable draft.

    Its evidence is the client's own purpose (the first line they confirmed) and the page that was read, so the draft's
    first log rows are real. The designer sends exactly this through `propose_agent_ops` and the draft is validated like any
    other batch; nothing about it is special-cased by the host."""
    first_line = next((line.strip() for line in purpose.splitlines() if line.strip()), purpose.strip())[:500]
    if not source:
        raise ValueError('a first draft reads the source that was ingested first (the agent reads only its list)')
    return OpsRequest.model_validate({'ops': [
        {'op': 'set_purpose', 'text': purpose.strip()[:16000], 'evidence': {'kind': 'client_words', 'text': first_line}},
        {'op': 'add_knowledge', 'index': index, 'sources': [source],
         'evidence': {'kind': 'page', 'text': source[:500]}}]})


# 04.96 coverage reads the evidence log (G1 / F7) ----------------------------------------------------------------
CASE_REF = re.compile(r'^case:([0-9a-f]{64})\b')   # the brain writes "case:<sha256> failed: ..."; text after the digest is fine


def coverage_inputs(state: DraftState) -> tuple[dict[str, str], dict[str, tuple[str, ...]]]:
    """(setting -> blueprint tile, approved-case digest -> the settings it tests), from the evidence log.

    A case is associated with a setting only when the log says so explicitly: an entry of kind `test` whose evidence begins
    with `case:<sha256 of that case>` (the brain adds what failed after it). 04.96's `coverage_report` then counts it only
    if the case is APPROVED and sits on the setting's own tile, so a forged digest or a case on another tile covers nothing."""
    # The display name, the audience, the self-test rigour, visitors' documents, the assumed list and the knowledge choice are not
    # behaviour: no case tests them, so they are never reported as untested settings.
    settings = {entry.setting: entry.tile for entry in state.evidence
                if entry.setting not in (NAME_SETTING, AUDIENCE_SETTING, RIGOUR_SETTING, VISITOR_DOCUMENTS_SETTING, ASSUMED_SETTING,
                                         KNOWLEDGE_SEARCH_SETTING)}
    cases: dict[str, list[str]] = {}
    for entry in state.evidence:
        match = CASE_REF.match(entry.evidence) if entry.kind == 'test' else None
        if match:
            cases.setdefault(match.group(1), []).append(entry.setting)
    return settings, {sha: tuple(names) for sha, names in cases.items()}


def cited_case_ids(state) -> set[str]:
    """Round-14 review (3): the ids of the cases a fix of this draft cites: a history line's case and a `case:<id>` in the evidence
    log. These are the cases something rests on, so a rebuild's first test set keeps them (hosts/quality_carry)."""
    if state is None:
        return set()
    found = {entry.case for entry in getattr(state, 'history', ()) or () if entry.case}
    found |= set(coverage_inputs(state)[1])
    return found


# (Issue #172; brain scan section 2.1, refusal 5: six refusals in six runs) ------------------------------------------
_CASE_NUMBER = re.compile(r'^\s*(?:(?:case|test)\s*(?:no\.?\s*|number\s*)?#?|#)\s*(\d{1,4})\b', re.I)


def _plain_words(text: str) -> str:
    return ' '.join(text.split()).casefold().rstrip('?؟.!')


def resolve_case_evidence(request: OpsRequest, cases) -> OpsRequest:
    """`request` with each test evidence that names no case by its id resolved from `cases` ((id, question) of the current set, in
    read_agent_quality's order): its exact question, or its number in that list ("case 3", "test 3" or "#3"; a bare "3" is not one), becomes "case:<id> " before
    the brain's own words. Evidence that matches nothing stays as it was. Pure; the ids come from the platform's own records."""
    if not cases:
        return request
    by_question = {_plain_words(question): case_id for case_id, question in cases}
    ops_out, changed = [], False
    for op in request.ops:
        evidence = op.evidence
        if evidence.kind == 'test' and not CASE_REF.match(evidence.text):
            number = _CASE_NUMBER.match(evidence.text)
            found = by_question.get(_plain_words(evidence.text))
            if found is None and number is not None and 1 <= int(number.group(1)) <= len(cases):
                found = cases[int(number.group(1)) - 1][0]
            if found is not None:
                text = f'case:{found} {evidence.text}'[:500]
                op = op.model_copy(update={'evidence': evidence.model_copy(update={'text': text})})
                changed = True
        ops_out.append(op)
    return request.model_copy(update={'ops': ops_out}) if changed else request


# 05.60 / the improvement history ---------------------------------------------------------------------------
def history_findings(request: OpsRequest, *, case_required: bool = True) -> list[dict]:
    """(a) The refusals for a batch on a BUILT agent: a test as the evidence of a prompt, guardrail or dial change must name the
    case (`case:<sha256>`), so the history can say which case the change fixes. The client's own words or a page remain valid
    evidence (they asked for the change, or new material arrived). a missing `why` is no refusal (the history line says
    NO_WHY). Findings are in the fix cycle's own form; an empty list means the batch may go on."""
    found = []
    for index, op in enumerate(request.ops):
        if op.op not in IMPROVEMENT_OPS:
            continue
        if case_required and op.evidence.kind == 'test' and not CASE_REF.match(op.evidence.text):
            found.append(_finding(index, op.op, 'history', 'evidence.text',
                'A test as evidence must name the case it fixes as "case:<sha256>", so the history can say which one.',
                'Use the failed case\'s id from the self-test result, or the client\'s own words if they asked for it.'))
    return found


# P97a/b/c (round 14): read before you replace, keep an earlier fix's lines, find the build a change really went into --------
# Benchmark: Claude Code's Edit tool (closed source; its own tool text and the report, benchmark-repo
# stale-read guard specification line 325: a file read earlier is flagged as changed, not trusted)
# refuses an edit of a file that was not read and an old_string that is not found exactly once; Hermes
# tools/skill_manager_guards.py:_background_review_read_before_write_guard (hermes-agent@0a374d16: "Call skill_view(name) ... then
# retry the write using the content just returned") and tools/skill_manager_tool.py:_patch_skill (a unique old_string, a preview
# of the current content on a miss); opencode packages/core/src/tool/edit.ts (opencode@aec0b9a: StaleContentError "Read it again
# before editing", "Could not find oldString", "Found multiple exact matches", old == new refused, empty old refused).
# Changes: the thing replaced is the draft's one instructions text; a stale replacement names the current hash and carries the
# current text (the brain has no other way to read it); the guard also refuses a change that drops a line an earlier fix added.
def purpose_hash(text: str) -> str:
    """The hash a set_purpose names as its `base`: the first PURPOSE_HASH_CHARS hex digits of the sha256 of the instructions."""
    return hashlib.sha256(text.encode('utf-8')).hexdigest()[:PURPOSE_HASH_CHARS]


def current_purpose(text: str) -> dict:
    """What the brain is shown of the instructions it is about to change: the hash to name and the text itself."""
    return {'hash': purpose_hash(text), 'text': text}


# Ported from hermes-agent@0a374d16 tools/skill_manager_guards.py:_background_review_read_before_write_guard with changes (the refusal
# carries the current text and the hash to name; it applies to every replacement, not only a background curator's)
def read_findings(request: OpsRequest, current: str) -> list[dict]:
    """(P97a) The refusals for a batch on a BUILT agent that replaces the whole instructions from a copy it did not read: a
    set_purpose without `base`, with a stale one, or after another change to the instructions in the same batch. The first one
    carries the current instructions (`current`: hash and text). An empty list means the batch may go on.
    These are read-first refusals: nothing was wrong with the design, so the destination does not count them as a fix cycle."""
    if current == NO_PURPOSE:
        return []      # nothing was set yet, so there is nothing to read first
    found = []
    first = next((index for index, op in enumerate(request.ops) if op.op in ('set_purpose', 'edit_purpose')), None)
    for index, op in enumerate(request.ops):
        if op.op != 'set_purpose':
            continue
        now = purpose_hash(current)
        if index != first:
            message = ('set_purpose replaces the whole instructions, so it cannot follow another change to them in the same '
                       'batch.')
            hint = 'Send the whole replacement alone, or make every change with edit_purpose.'
        elif op.base is None:
            message = (f'set_purpose on a built agent must name the instructions it replaces: base is the hash of the current '
                       f'instructions, {now}.')
            hint = ('Read the current instructions (they are in this refusal) and send them again with base, or change a part '
                    'of them with edit_purpose {old, new}, which needs no base.')
        elif op.base != now:
            message = (f'set_purpose base {op.base[:64]!r} is not the current instructions: they are now {now} (the '
                       'instructions changed since you read them).')
            hint = ('Read the current instructions (they are in this refusal), keep what an earlier fix added, and send the '
                    'change again, with base, or with edit_purpose {old, new}.')
        else:
            continue
        found.append(_finding(index, op.op, 'read-first', 'base', message, hint))
    if found:
        found[0]['current'] = current_purpose(current)
    return found


class PatchMiss(ValueError):
    """An edit_purpose whose `old` is not in the current instructions exactly once: the brain edited from a copy it did not read
    (or an old one), so the refusal carries the current text and is no fix cycle."""


# Ported from opencode@aec0b9a packages/core/src/tool/edit.ts (the checks of `execute`: old equal to new, an empty oldString, no match,
# several matches) with changes (no replaceAll, the draft's one text, the refusal carries the current text; round-14 review (7):
# an `old` that differs from the text only in Persian letter forms, digit forms or the zero-width non-joiner is found by those
# folded forms and replaces exactly the original characters, when it is found once)
def _located(text: str, old: str) -> tuple[int, int]:
    """(start, end) of `old` in `text`: exactly once as written, else exactly once after folding both (`folded`), mapped back to the
    original characters. PatchMiss when it is found none or more than one time."""
    count = text.count(old)
    if count == 1:
        start = text.index(old)
        return start, start + len(old)
    if count == 0:
        flat, spans = folded(text)
        wanted = folded(old)[0]
        count = flat.count(wanted) if wanted else 0
        if count == 1:
            first = flat.index(wanted)
            last = first + len(wanted)
            # a match that starts or ends inside one source character (a ligature that folds to two letters) is no match
            if (first == 0 or spans[first - 1] != spans[first]) and (last == len(flat) or spans[last] != spans[last - 1]):
                return spans[first][0], spans[last - 1][1]
        if count == 0 or count == 1:
            raise PatchMiss('old was not found in the current instructions. It must match exactly, spaces and line breaks '
                            'included: copy it from the current text shown with this refusal.')
    raise PatchMiss(f'old was found {count} times in the current instructions. Include more of the text around it so it '
                    'occurs once.')


def patch_purpose(text: str, old: str, new: str) -> str:
    """(P97a) `text` with `old` replaced by `new`, when `old` is in `text` exactly once; ValueError with the reason otherwise
    (`PatchMiss` when `old` is not found exactly once)."""
    if text == NO_PURPOSE:
        raise ValueError('the instructions are not set yet: use set_purpose first')
    start, end = _located(text, old)
    result = text[:start] + new + text[end:]
    if len(result) > PURPOSE_CHARS:
        raise ValueError(f'the instructions would be {len(result)} characters, over the {PURPOSE_CHARS} cap: shorten new, or '
                         'remove something that is no longer needed')
    if not result.strip():
        raise ValueError('the instructions would be empty')
    return result


_BULLET = re.compile(r'^(?:[-*\u2022]\s+|\d+[.)]\s+)')


def purpose_lines(text: str) -> list[str]:
    """(P97b) The lines of the instructions as a fix adds and drops them: each text line without its list marker, spaces
    collapsed, a heading (capital letters only) or a very short line left out, a repeated line once."""
    lines = []
    for raw in text.splitlines():
        line = re.sub(r'\s+', ' ', _BULLET.sub('', raw.strip())).strip()
        if len(line) >= 12 and not line.isupper() and line not in lines:
            lines.append(line)
    return lines


KEEP_SHARE = 0.9    # P97b: a line is kept while one line of the new instructions holds this share of its words

# Round-14 review (6): nine words in ten still pass a one-word flip in a long line ("never" -> "always", 30 days -> 14 days,
# "do not refund" -> "do refund"), and that one word is the whole rule. A word that says not, never, only, always or how many
# must be there exactly: a line whose signs changed is a different line, which the drop-guard then reports as dropped.
_SIGNS = frozenset({
    'not', 'no', 'never', 'none', 'nothing', 'nobody', 'nowhere', 'neither', 'nor', 'cannot', 'without', 'unless', 'except',
    'only', 'always', 'once', 'twice', 'half', 'double',
    'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen',
    'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty', 'thirty', 'forty', 'fifty', 'sixty',
    'seventy', 'eighty', 'ninety', 'hundred', 'thousand', 'million',
    # Persian: no, not (the verb prefix is handled in `_is_sign`), never, nothing, without, only, always, and the numbers
    'نه', 'نیست', 'نیستند', 'نباید',
    'نکن', 'نکنید', 'نشود', 'هرگز', 'نگو', 'نگویید', 'نده', 'ندهید', 'نشو',
    'هیچ', 'بدون', 'فقط', 'تنها',
    'همیشه', 'صفر', 'یک', 'دو', 'سه',
    'چهار', 'پنج', 'شش', 'هفت', 'هشت',
    'ده', 'بیست', 'سی', 'چهل', 'پنجاه',
    'شصت', 'هفتاد', 'هشتاد', 'نود',
    'صد', 'هزار'})
_TOKEN = re.compile(r"\w+(?:'\w+)*|[.!?\u061f;:]")
_BOUNDARY = frozenset('.!?\u061f;:')


def _tokens(text: str) -> tuple[str, ...]:
    """The words of `text` in order, folded (`normalize`), with each sentence end as its own token."""
    return tuple(_TOKEN.findall(normalize(text)))


def _is_sign(token: str) -> bool:
    return (token in _SIGNS or token.endswith("n't") or token.startswith(('نمی', 'هیچ'))   # the Persian "not" and "no" prefixes
            or any(char.isdigit() for char in token))


class _Line:
    """One line of instructions as the drop-guard compares it: its tokens in order, and the set of its words."""
    __slots__ = ('tokens', 'share')

    def __init__(self, text: str):
        self.tokens = _tokens(text)
        self.share = frozenset(token for token in self.tokens if token not in _BOUNDARY)


def _signs_kept(line: _Line, other: _Line) -> bool:
    """Whether `other`, where it holds `line`, says the same not/never/only/always and the same numbers. Compared along the words
    the two share: a sign of `line` that is gone or replaced, or a sign put in between its words ("do refund" -> "do not refund"),
    is a change. More sentences before or after it, a clause added after it, and a whole sentence added in the middle, are not."""
    if not any(_is_sign(token) for token in (*line.tokens, *other.tokens)):
        return True
    matcher = difflib.SequenceMatcher(None, line.tokens, other.tokens, autojunk=False)
    blocks = [block for block in matcher.get_matching_blocks()
              if any(token not in _BOUNDARY for token in line.tokens[block.a:block.a + block.size])]   # a matched full stop is no word
    if not blocks:
        return False
    first, last = blocks[0].b, blocks[-1].b + blocks[-1].size
    clause = other.tokens[:first]
    if any(_is_sign(token) for token in clause[max((n + 1 for n, token in enumerate(clause) if token in _BOUNDARY), default=0):]):
        return False        # "Answer ..." -> "Do not answer ...": a sign in front of it, in its own sentence, turns it
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == 'equal':
            continue
        if any(_is_sign(token) for token in line.tokens[i1:i2]):
            return False
        inside = other.tokens[max(j1, first):min(j2, last)]
        if tag in ('insert', 'replace') and any(_is_sign(token) for token in inside) and not any(token in _BOUNDARY for token in inside):
            return False
    return True


def _holds(line: _Line, lines: list[_Line]) -> bool:
    """Whether one of `lines` holds `line`: nine in ten of its words and the same signs, so a line that was only extended or
    moved still holds it, and a line that was rewritten into other words (or had its not/never/number turned) does not."""
    return bool(line.share) and any(len(line.share & other.share) >= KEEP_SHARE * len(line.share) and _signs_kept(line, other)
                                    for other in lines)


def added_lines(before: str, after: str) -> tuple[str, ...]:
    """(P97b) The lines `after` has that no line of `before` holds (a line that was only moved or joined is not new), at most
    MAX_ADDED_LINES, each cut at ADDED_LINE_CHARS: what a fix added, for the history."""
    held = [_Line(line) for line in purpose_lines(before)]
    return tuple(line[:ADDED_LINE_CHARS] for line in purpose_lines(after) if not _holds(_Line(line), held))[:MAX_ADDED_LINES]


def dropped_fix_lines(history: tuple[HistoryEntry, ...], before: str, after: str) -> list[tuple[HistoryEntry, str]]:
    """(P97b) The lines an earlier fix added that the instructions `before` a change hold and the instructions `after` it do not,
    oldest first: (the history entry that added it, the line). A line that was extended, moved or joined to another line is still
    held; one that was rewritten into other words, had its not/never/only/always or a number turned, or was removed, is dropped."""
    then = [_Line(line) for line in purpose_lines(before)]
    now = [_Line(line) for line in purpose_lines(after)]
    found = []
    for entry in sorted(history, key=lambda item: item.seq):
        if entry.part != 'prompt':
            continue
        for line in entry.added:
            words = _Line(line)
            if _holds(words, then) and not _holds(words, now) and (entry, line) not in found:
                found.append((entry, line))
    return found


def protected_lines(history: tuple[HistoryEntry, ...], instructions: str) -> tuple[str, ...]:
    """Round-14 review (6): the lines earlier fixes added that `instructions` still hold, oldest first: what the next change must
    keep (the drop-guard refuses a change that removes one), and what the critic is told so it does not propose one away."""
    now = [_Line(line) for line in purpose_lines(instructions)]
    found = []
    for entry in sorted(history, key=lambda item: item.seq):
        if entry.part == 'prompt':
            found += [line for line in entry.added if line not in found and _holds(_Line(line), now)]
    return tuple(found)


_STOP = frozenset({'the', 'and', 'for', 'that', 'with', 'this', 'are', 'was', 'but', 'you', 'your', 'our', 'can', 'will',
                   'not', 'from', 'have', 'has', 'its', 'any', 'all', 'into', 'out', 'too', 'one', 'who', 'when', 'then',
                   'و', 'به', 'از', 'که', 'را', 'با', 'این',
                   'آن', 'در', 'برای', 'هم', 'یا'})


def names_the_line(words: str, line: str) -> bool:
    """Round-14 review (6): whether the client's `words` are about this `line`: they share at least two of its content words (or
    its only one). "Yes, go ahead" approves nothing in particular, so it approves no removal."""
    def content(text):
        return {token for token in _tokens(text) if len(token) >= 3 and token not in _STOP}
    wanted, said = content(line), content(words)
    return bool(wanted) and len(wanted & said) >= min(2, len(wanted))


MAX_DROP_FINDINGS = 3


def _fix_source(entry: 'HistoryEntry') -> str:
    """The earlier fix a line came from, as the designer is told it: its case and why, the client's request, or its why."""
    if entry.case:
        return f'case:{entry.case[:12]} ("{entry.why}")'
    if entry.kind == 'client_words':
        return f'the client\'s request ("{entry.evidence}")'
    return f'"{entry.why}"'


# What the designer is told when a change removes lines earlier fixes added (p13, p13l, p14: it informs, never stops)
REMOVED_FIX_LINES_NOTE = ('These lines were added by earlier fixes and this change removed them: the failures they fixed are no '
                          'longer covered by them.')


def removed_fix_lines(dropped: list[tuple['HistoryEntry', str]]) -> list[dict]:
    """The lines a change removed that earlier fixes added, each with the fix it came from, at most MAX_DROP_FINDINGS (the
    rest counted in the last), for the reply of a change that lands."""
    shown = [{'line': line, 'fix': _fix_source(entry), **({'case': entry.case} if entry.case else {})}
             for entry, line in dropped[:MAX_DROP_FINDINGS]]
    if len(dropped) > MAX_DROP_FINDINGS:
        shown[-1]['more'] = len(dropped) - MAX_DROP_FINDINGS
    return shown


def drop_findings(index: int, op: 'Operation', dropped: list[tuple[HistoryEntry, str]]) -> list[dict]:
    """(P97b) The refusal for a prompt change that removes lines earlier fixes added: one finding per line, the line and the case
    it came from named, at most MAX_DROP_FINDINGS (the last says how many more). The caller refuses only when the operation has no
    `approved_by` that names the line (the destination has checked those words are the client's; `names_the_line` that they are
    about this line)."""
    found = []
    for entry, line in dropped[:MAX_DROP_FINDINGS]:
        source = _fix_source(entry)
        item = _finding(index, op.op, 'drop-guard', 'purpose',
            f'This change removes the line "{line}", added by an earlier fix for {source}, and that fix would stop working.'
            + ('' if op.approved_by is None else ' approved_by does not speak of this line.'),
            'Keep the line (send the change again with it in place). If the client now wants it gone or replaced, set '
            'approved_by to their own words that say so and name what they want gone.')
        item.update({'line': line, 'case': entry.case})
        found.append(item)
    if len(dropped) > MAX_DROP_FINDINGS:
        found[-1]['message'] += f' {len(dropped) - MAX_DROP_FINDINGS} more earlier lines would also be removed.'
    return found


def landed_keys(state: DraftState) -> frozenset[str]:
    """WS-C: the operation keys of the batches the ledger records as landed (a refused batch is in `applied` too, never here)."""
    return frozenset(item.key for item in state.applied if _landed_hash(item.result))


def _landed_hash(result: str) -> str | None:
    """The draft hash after a batch the ledger recorded as landed, from its stored result."""
    try:
        stored = json.loads(result)
    except ValueError:
        return None
    found = stored.get('spec_hash') if isinstance(stored, dict) and stored.get('ok') else None
    return found if isinstance(found, str) and found else None


def hash_chain(state: DraftState) -> tuple[str, ...]:
    """(P97c) The spec hashes the draft went through, oldest first: the landed batches of the ledger (`applied`: every batch, also
    one that changed no prompt, guardrail or dial and so left no history line) with the history's own before and after hashes
    joined in, where the ledger no longer reaches back (it keeps the newest MAX_APPLIED batches)."""
    chain: list[str] = []
    for item in state.applied:
        landed = _landed_hash(item.result)
        if landed and (not chain or chain[-1] != landed):
            chain.append(landed)
    position = None
    for entry in sorted(state.history, key=lambda item: item.seq):
        for hash_ in (entry.before, entry.after):
            if hash_ in chain:
                position = chain.index(hash_)
            else:
                position = 0 if position is None else position + 1
                chain.insert(position, hash_)
    return tuple(chain)


_CARRY = object()


def group_by_version(entries: tuple[HistoryEntry, ...], built: dict[str, int],
                     chain: tuple[str, ...] = ()) -> list[tuple[int | None, list[HistoryEntry]]]:
    """(b) The history by version, oldest first. `built` maps a draft's spec hash to the version built from it.

    P97c: `chain` is the draft's hash chain (`hash_chain`). A batch belongs to the first build whose hash comes at or after the
    batch's own result in the chain. A later batch that changed the knowledge, not the prompt, leaves a build at a hash no history
    line has, and the old rule (a build at exactly the batch's `after` hash) then put the change into the NEXT build (run 6: v2's
    language fix listed under v3). A batch no build follows is `(None, ...)`: not built yet. A rollback changes which version is
    live and nothing here, so it never loses a line. For a hash the chain lacks (or with no chain) the old rule stands: a batch is
    built when its own hash is, and otherwise rolls into the next built batch (a round is often fixed in several batches before
    one build)."""
    batches: dict[int, list[HistoryEntry]] = {}
    for entry in sorted(entries, key=lambda item: item.seq):
        batches.setdefault(entry.batch, []).append(entry)
    ordered = [batch for _, batch in sorted(batches.items())]
    place: dict[str, int] = {}
    for position, hash_ in enumerate(chain):
        place.setdefault(hash_, position)
    builds = sorted((place[hash_], version) for hash_, version in built.items() if hash_ in place)
    versions: list = []
    cursor = 0
    for batch in ordered:
        after = batch[0].after
        if after in place:
            at = next((i for i in range(cursor, len(chain)) if chain[i] == after), place[after])
            cursor = at
            versions.append(next((version for index, version in builds if index >= at), None))
        else:
            versions.append(built.get(after, _CARRY))
    following = None
    for number in range(len(versions) - 1, -1, -1):
        if versions[number] is _CARRY:
            versions[number] = following
        else:
            following = versions[number]
    grouped: dict[int | None, list[HistoryEntry]] = {}
    for batch, version in zip(ordered, versions):
        grouped.setdefault(version, []).extend(batch)
    out = [(version, grouped[version]) for version in sorted(key for key in grouped if key is not None)]
    return out + ([(None, grouped[None])] if None in grouped else [])


def lines_for(entries: tuple[HistoryEntry, ...], setting: str) -> list[HistoryEntry]:
    """The history lines of one part (a setting), oldest first: what a change to that part must read first (c)."""
    return [entry for entry in sorted(entries, key=lambda item: item.seq) if entry.setting == setting]
